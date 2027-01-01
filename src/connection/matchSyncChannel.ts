import {
  MATCH_SYNC_MAX_MESSAGE_BYTES,
  MATCH_SYNC_REFRESH_MS,
  materializeMatch,
  isMatchSyncUpdate,
  type MatchSyncUpdate,
  type MatchSyncSnapshot,
  type ReadMatchSyncResponse,
} from "@mons/shared/match-sync";
import {
  MatchSyncApiError,
  getMatchSyncSocketUrl,
  matchSocketProtocol,
} from "../services/matchSyncApi";
import {
  SnapshotChannel,
  type SnapshotChannelContext,
} from "./snapshotChannel";
import { LiveRoundSync, type MatchRead } from "./liveRoundSync";

const REPAIR_RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 30_000] as const;

type MatchSyncChannelDependencies = SnapshotChannelContext<MatchSyncUpdate> & {
  inviteId: string;
  matchId: string;
  requiredPlayerIds: (snapshot?: MatchSyncSnapshot) => Iterable<string>;
  needsBoardRepair?: () => boolean;
  needsLocalRetry?: () => boolean;
  awaitingCorrection?: () => boolean;
  onRepairStalled?: (stalled: boolean) => void;
  initialSnapshot?: MatchSyncSnapshot;
  sync?: LiveRoundSync;
  readMatches: (signal: AbortSignal) => Promise<ReadMatchSyncResponse>;
  onSnapshot: (
    snapshot: MatchSyncSnapshot,
    retry?: boolean,
    unsealed?: MatchSyncSnapshot,
  ) => void;
};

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
    const state = dependencies.sync ?? new LiveRoundSync();
    if (dependencies.initialSnapshot && !state.needsRepair)
      state.seed(dependencies.initialSnapshot);
    const now = dependencies.now ?? (() => performance.now());
    let repeats = 0;
    let retryAt = 0;
    let retrying = false;
    const missingPlayer = (snapshot = state.latest) => {
      if (!snapshot) return false;
      for (const id of dependencies.requiredPlayerIds(snapshot)) {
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
      (state.awaitingProof ||
        (!state.needsRepair && !!state.latest?.guestPlayerId)) &&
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
          ? materializeMatch(update.snapshot)
          : update;
      if (!matches(value)) return;
      const previous = state.latest;
      const previousTarget = state.target;
      const snapshot = state.accept(
        value,
        read,
        dependencies.needsLocalRetry,
        unsealed,
      );
      const unchanged = snapshot !== null && snapshot === previous;
      const retry = read === "refresh" && retrying;
      if (snapshot)
        dependencies.onSnapshot(
          snapshot,
          retry && unchanged,
          state.needsRepair ? undefined : unsealed,
        );
      if (!this.isActive()) return;
      const advanced =
        state.target > previousTarget ||
        (snapshot && !unchanged && state.latest === snapshot);
      const missing = state.needsRepair
        ? !("type" in value) &&
          value.revision === state.target &&
          missingPlayer(value)
        : missingPlayer();
      if (
        (!missing && !state.awaitingProof && !waitingForCorrection()) ||
        advanced
      ) {
        const delayed = retryAt > 0;
        reset();
        if (!read && delayed) this.scheduleRefresh();
      } else if (
        read === "refresh" &&
        (retry || unchanged || missing || state.awaitingProof)
      )
        backOff(missing ? 4 : 2, retry);
    };
    super({
      ...dependencies,
      ...(state.latest ? { initialSnapshotAccepted: true } : {}),
      socketUrl: getMatchSyncSocketUrl(
        dependencies.inviteId,
        dependencies.matchId,
      ),
      socketProtocol: matchSocketProtocol(),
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
