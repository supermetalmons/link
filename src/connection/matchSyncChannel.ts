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
const REPAIR_RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 30_000] as const;

type MatchRead = "refresh" | "recovery";

type MatchSyncChannelDependencies = SnapshotChannelContext<MatchSyncUpdate> & {
  inviteId: string;
  matchId: string;
  requiredPlayerIds: () => Iterable<string>;
  needsBoardRepair?: () => boolean;
  needsLocalRetry?: () => boolean;
  awaitingCorrection?: () => boolean;
  onRepairStalled?: (stalled: boolean) => void;
  initialSnapshot?: MatchSyncSnapshot;
  readMatches: (signal: AbortSignal) => Promise<ReadMatchSyncResponse>;
  onSnapshot: (
    snapshot: MatchSyncSnapshot,
    retry?: boolean,
    unsealed?: MatchSyncSnapshot,
  ) => void;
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
    read?: MatchRead,
    retryLocal?: () => boolean,
  ): MatchSyncSnapshot | null {
    // Pin a reachable revision if even the replay buffer falls behind live play.
    if (read && this.needsRepair) this.repairCheckpoint ??= this.target;

    const { revision } = update;
    const previous = this.latest;
    if (previous && revision < previous.revision) return null;
    if (previous && revision === previous.revision) {
      if (
        "type" in update ||
        this.needsRepair ||
        previous.hostPlayerId !== update.hostPlayerId ||
        previous.guestPlayerId !== update.guestPlayerId
      )
        return null;
      const fillsGap =
        (!previous.hostMatch && update.hostMatch) ||
        (!previous.guestMatch && update.guestMatch);
      if (read !== "refresh" && !fillsGap && !retryLocal?.()) return null;
      if (fillsGap)
        this.latest = {
          ...previous,
          hostMatch: previous.hostMatch ?? update.hostMatch,
          guestMatch: previous.guestMatch ?? update.guestMatch,
        };
      return this.latest;
    }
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
  readonly acceptRecovery: (
    snapshot: MatchSyncSnapshot,
    readRevision: number,
  ) => void;
  readonly retryRepair: () => void;
  private stalled = false;

  get repairStalled() {
    return this.stalled;
  }

  constructor(dependencies: MatchSyncChannelDependencies) {
    const state = new MatchSyncState(dependencies.initialSnapshot);
    const now = dependencies.now ?? (() => performance.now());
    let repeats = 0;
    let retryAt = 0;
    let retrying = false;
    const missingPlayer = () => {
      const snapshot = state.latest;
      if (!snapshot) return false;
      for (const id of dependencies.requiredPlayerIds()) {
        if (
          id === snapshot.hostPlayerId
            ? !snapshot.hostMatch
            : id !== snapshot.guestPlayerId || !snapshot.guestMatch
        )
          return true;
      }
      return false;
    };
    const waitingForCorrection = () =>
      !state.needsRepair &&
      !!state.latest?.guestPlayerId &&
      dependencies.awaitingCorrection?.() === true;
    const setStalled = (next: boolean) => {
      if (this.stalled === next) return;
      this.stalled = next;
      dependencies.onRepairStalled?.(next);
    };
    const reset = () => {
      repeats = 0;
      retryAt = 0;
      retrying = false;
      setStalled(false);
    };
    const backOff = (threshold: number, retry: boolean) => {
      if (retry) {
        retrying = false;
        repeats = threshold - 1;
      }
      if (++repeats < threshold) return;
      const index = Math.min(
        repeats - threshold,
        REPAIR_RETRY_DELAYS_MS.length - 1,
      );
      retryAt = now() + REPAIR_RETRY_DELAYS_MS[index]!;
      setStalled(waitingForCorrection());
    };
    const matches = (value: Pick<MatchSyncSnapshot, "inviteId" | "matchId">) =>
      value.inviteId === dependencies.inviteId &&
      value.matchId === dependencies.matchId;
    const deliver = (
      update: MatchSyncSnapshot | MatchSyncUpdate,
      read?: MatchRead,
      unsealed?: MatchSyncSnapshot,
    ) => {
      const value =
        "type" in update && update.type === "snapshot"
          ? update.snapshot
          : update;
      if (!matches(value)) return;
      const previous = state.latest;
      const snapshot = state.accept(value, read, dependencies.needsLocalRetry);
      const unchanged = snapshot !== null && snapshot === previous;
      const retry = read === "refresh" && retrying;
      if (snapshot)
        dependencies.onSnapshot(
          snapshot,
          retry && unchanged,
          state.needsRepair ? undefined : unsealed,
        );
      if (!this.isActive()) return;
      const missing = !state.needsRepair && missingPlayer();
      if ((!missing && !waitingForCorrection()) || (snapshot && !unchanged)) {
        const delayed = retryAt > 0;
        reset();
        if (!read && delayed) this.scheduleRefresh();
      } else if (read === "refresh" && (retry || unchanged || missing))
        backOff(missing ? 4 : 2, retry);
    };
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
      httpRetryDelayMs: () => Math.max(0, retryAt - now()),
      captureGeneration: () => state.latest?.revision ?? -1,
      parseMessage: (message, first) => {
        if (!isMatchSyncUpdate(message)) return null;
        if (message.type === "snapshot")
          return matches(message.snapshot) ? message : null;
        return !first && matches(message) ? message : null;
      },
      needsHttpRefresh: (reading) => {
        if (reading || !dependencies.isVisible()) return false;
        return (
          state.needsRepair ||
          dependencies.needsBoardRepair?.() ||
          missingPlayer()
        );
      },
      retryAfterMs: (error) =>
        error instanceof MatchSyncApiError ? (error.retryAfterMs ?? 0) : 0,
      readError: (error) => {
        if (retrying) {
          retrying = false;
          if (waitingForCorrection()) setStalled(true);
        }
        return error instanceof MatchSyncApiError
          ? error
          : new MatchSyncApiError("match-sync-unavailable");
      },
      channelError: () =>
        new MatchSyncApiError("match-sync-channel-unavailable"),
      onSnapshot: (update, response, delivery) => {
        if (!response) return deliver(update);
        const current =
          delivery.requestGeneration === (state.latest?.revision ?? -1);
        deliver(
          update,
          current ? "refresh" : "recovery",
          current && response.unsealed ? response.snapshot : undefined,
        );
      },
    });
    this.acceptRecovery = (snapshot, readRevision) => {
      if (!this.isActive() || snapshot.revision < readRevision) return;
      deliver(snapshot, "recovery");
      if (this.isActive() && dependencies.needsBoardRepair?.())
        this.scheduleRefresh();
    };
    this.retryRepair = () => {
      if (
        !this.isActive() ||
        !dependencies.isOnline() ||
        !this.stalled ||
        !waitingForCorrection()
      )
        return;
      reset();
      retrying = true;
      if (!this.readingSnapshot) this.requestRefresh();
    };
  }
}
