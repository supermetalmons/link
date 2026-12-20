import {
  MATCH_SYNC_MAX_MESSAGE_BYTES,
  MATCH_SYNC_REFRESH_MS,
  MATCH_SYNC_SOCKET_PROTOCOL,
  applyMatchSyncDelta,
  isMatchSyncUpdate,
  type MatchSyncDelta,
  type MatchSyncRevision,
  type MatchSyncUpdate,
  type MatchSyncSnapshot,
  type ReadMatchSyncResponse,
} from "@mons/shared/match-sync";
import {
  MatchSyncApiError,
  getMatchSyncSocketUrl,
} from "../services/matchSyncApi";
import {
  SnapshotChannel,
  type SnapshotChannelContext,
} from "./snapshotChannel";

const MAX_BUFFERED_DELTAS = 64;

type MatchSyncChannelDependencies = SnapshotChannelContext<MatchSyncUpdate> & {
  inviteId: string;
  matchId: string;
  requiredPlayerIds: () => Iterable<string>;
  initialSnapshot?: MatchSyncSnapshot;
  readMatches: (signal: AbortSignal) => Promise<ReadMatchSyncResponse>;
  onSnapshot: (snapshot: MatchSyncSnapshot) => void;
};

class MatchSyncState {
  private readonly pending = new Map<number, MatchSyncDelta>();
  private target: number;
  private repairCheckpoint: number | undefined;
  latest: MatchSyncSnapshot | null;

  constructor(initial?: MatchSyncSnapshot) {
    this.latest = initial ?? null;
    this.target = initial?.revision ?? 0;
  }

  get needsRepair(): boolean {
    return this.target > (this.latest?.revision ?? 0);
  }

  accept(
    update: MatchSyncSnapshot | MatchSyncDelta | MatchSyncRevision,
    readRevision?: number,
  ): MatchSyncSnapshot | null {
    // Pin a reachable revision if even the replay buffer falls behind live play.
    if (readRevision !== undefined && this.needsRepair)
      this.repairCheckpoint ??= this.target;

    const { revision } = update;
    if (
      this.latest &&
      (revision < this.latest.revision ||
        (revision === this.latest.revision && readRevision !== revision))
    )
      return null;
    this.target = Math.max(this.target, revision);

    if ("type" in update) {
      if (update.type === "revision") return null;
      if (!this.latest || update.baseRevision > this.latest.revision) {
        if (!this.pending.has(revision)) this.pending.set(revision, update);
        if (this.pending.size > MAX_BUFFERED_DELTAS)
          this.pending.delete(Math.min(...this.pending.keys()));
        return null;
      }
      const next = applyMatchSyncDelta(this.latest, update);
      if (!next) return null;
      this.latest = next;
    } else {
      this.latest = update;
      for (const key of this.pending.keys())
        if (key <= revision) this.pending.delete(key);
    }
    this.replay();
    if (this.latest.revision < (this.repairCheckpoint ?? this.target))
      return null;
    this.repairCheckpoint = this.needsRepair ? this.target : undefined;
    return this.latest;
  }

  private replay(): void {
    while (this.latest && this.latest.revision < this.target) {
      const delta = this.pending.get(this.latest.revision + 1);
      if (!delta) break;
      this.pending.delete(delta.revision);
      const next = applyMatchSyncDelta(this.latest, delta);
      if (!next) break;
      this.latest = next;
    }
  }
}

export class MatchSyncChannel extends SnapshotChannel<
  MatchSyncSnapshot,
  ReadMatchSyncResponse,
  MatchSyncUpdate
> {
  constructor(dependencies: MatchSyncChannelDependencies) {
    const state = new MatchSyncState(dependencies.initialSnapshot);
    const matches = (value: Pick<MatchSyncSnapshot, "inviteId" | "matchId">) =>
      value.inviteId === dependencies.inviteId &&
      value.matchId === dependencies.matchId;
    super({
      ...dependencies,
      ...(state.latest ? { initialSnapshotAccepted: true } : {}),
      socketUrl: getMatchSyncSocketUrl(
        dependencies.inviteId,
        dependencies.matchId,
      ),
      socketProtocol: MATCH_SYNC_SOCKET_PROTOCOL,
      maxMessageBytes: MATCH_SYNC_MAX_MESSAGE_BYTES,
      refreshMs: MATCH_SYNC_REFRESH_MS,
      readSnapshot: dependencies.readMatches,
      captureGeneration: () => state.latest?.revision ?? -1,
      parseMessage: (message, first) => {
        if (!isMatchSyncUpdate(message)) return null;
        if (message.type === "snapshot")
          return matches(message.snapshot) ? message : null;
        return !first && matches(message) ? message : null;
      },
      needsHttpRefresh: (reading) => {
        if (reading || !dependencies.isVisible()) return false;
        if (state.needsRepair) return true;
        const snapshot = state.latest;
        if (!snapshot) return false;
        return Array.from(dependencies.requiredPlayerIds()).some((playerId) => {
          const match =
            playerId === snapshot.hostPlayerId
              ? snapshot.hostMatch
              : playerId === snapshot.guestPlayerId
                ? snapshot.guestMatch
                : null;
          return match === null;
        });
      },
      retryAfterMs: (error) =>
        error instanceof MatchSyncApiError ? (error.retryAfterMs ?? 0) : 0,
      readError: (error) =>
        error instanceof MatchSyncApiError
          ? error
          : new MatchSyncApiError("match-sync-unavailable"),
      channelError: () =>
        new MatchSyncApiError("match-sync-channel-unavailable"),
      onSnapshot: (update, response, delivery) => {
        const value =
          "type" in update && update.type === "snapshot"
            ? update.snapshot
            : update;
        if (!matches(value)) return;
        const snapshot = state.accept(
          value,
          response ? delivery.requestGeneration : undefined,
        );
        if (snapshot) dependencies.onSnapshot(snapshot);
      },
    });
  }
}
