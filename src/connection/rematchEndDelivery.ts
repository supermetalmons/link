import type { MoveDelivery } from "./moveDelivery.ts";
import { isMoveHistoryPrefix } from "@mons/shared/game-sessions";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import type { InviteMetadataSnapshot } from "@mons/shared/invite-metadata";
import {
  includeConfirmed,
  type ResultCheckpoint,
  type RoundRecovery,
} from "./moveJournal.ts";
import { isCompletedMatchPair } from "./matchCompletion.ts";
import {
  reconcileRound,
  preservesHistories,
  sameRoundPlayers,
  strongestRecovery,
  type RoundState,
} from "./roundReconciliation.ts";
import {
  setEndCheckpoint,
  isPendingRematchEnd,
  isUnconditionalRematchEnd,
  readScopedRematchEnd,
  rematchEndDeliveryStorageKey,
  storedRematchEndOperationId,
  type PendingRematchEnd,
  type RematchEndScope,
  type StoredRematchEnd,
} from "./rematchEndRecord.ts";
import {
  getLatestApprovedRematchIndex,
  inviteMatchesPlayers,
  isPendingRematchForActor,
  rematchSeriesEnded,
  parseInviteMatchIndex,
  selectInviteMatch,
} from "@mons/shared/rematches";
export {
  rematchEndDeliveryStorageKey,
  readPendingRematchEnd,
  isUnconditionalRematchEnd,
  REMATCH_END_STORAGE_PREFIX,
  type PendingRematchEnd,
} from "./rematchEndRecord.ts";

type Timer = ReturnType<typeof setTimeout> | number;
export type SurrenderOutcome = "ended" | "cancelled" | { unverified: unknown };
export type RematchEndResult = void | { unverified: unknown };
type Dependencies = {
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  isAuthorized: () => boolean;
  isOnline: () => boolean;
  submit: (record: PendingRematchEnd) => Promise<RematchEndResult>;
  onError: (error: Error) => void;
  onSettled: (record: PendingRematchEnd) => void;
  onIdle?: () => void;
  setTimer?: (callback: () => void, delayMs: number) => Timer;
  clearTimer?: (timer: Timer) => void;
};

const PAUSE = new Set([
  "http-401",
  "http-403",
  "http-404",
  "invite-not-found",
  "unauthenticated",
  "permission-denied",
  "invalid-argument",
  "not-found",
  "failed-precondition",
  "move-authentication-changed",
  "move-snapshot-unavailable",
  "move-delivery-conflict",
  "move-delivery-baseline-conflict",
]);
const MAX_CHECKS = 4;

function cooldown(error: unknown) {
  if (!error || typeof error !== "object") return 0;
  const code = "code" in error ? error.code : undefined;
  if (PAUSE.has(String(code))) return null;
  const minimum =
    code === "http-429" || code === "resource-exhausted" ? 60_000 : 0;
  const delay = "retryAfterMs" in error ? error.retryAfterMs : undefined;
  return typeof delay === "number" && Number.isFinite(delay)
    ? Math.min(2_147_483_647, Math.max(minimum, delay))
    : minimum;
}

type Progress = Pick<ResultCheckpoint, "revision" | "hostMoves" | "guestMoves">;
function covers(next: Progress, prior: Progress) {
  return next.revision >= prior.revision && preservesHistories(prior, next);
}

function resumedPlay(
  record: PendingRematchEnd,
  prior: ResultCheckpoint,
  next: Progress,
  finished = false,
) {
  const host = record.actorUid === prior.hostPlayerId;
  const own = host ? "hostMoves" : "guestMoves";
  const other = host ? "guestMoves" : "hostMoves";
  return (
    !isMoveHistoryPrefix(next[own], record.queuedThrough ?? prior[own]) ||
    (!finished && next[other] !== prior[other])
  );
}

function endCheckpoint(record: PendingRematchEnd, moves?: MoveDelivery) {
  const point = moves?.lastProgress;
  if (
    !point ||
    !record.opponentUid ||
    record.matchId !== moves.scope.matchId ||
    record.actorUid !== moves.scope.playerId
  )
    return;
  const { hostPlayerId: hostId, guestPlayerId: guestId } = point;
  if (
    inviteMatchesPlayers(
      { hostId, guestId },
      record.actorUid,
      record.opponentUid,
    )
  )
    return includeConfirmed(point, record.actorUid, moves.confirmedMoves);
}

function evaluateRound(
  record: PendingRematchEnd,
  snapshot: MatchSyncSnapshot,
  state: RoundState | undefined,
  moves: MoveDelivery,
  read: boolean,
) {
  const { hostPlayerId: hostId, guestPlayerId: guestId } = snapshot;
  if (
    record.matchId !== snapshot.matchId ||
    record.actorUid !== moves.scope.playerId ||
    (record.opponentUid &&
      !inviteMatchesPlayers(
        { hostId, guestId },
        record.actorUid,
        record.opponentUid,
      ))
  )
    return "wait";
  if (!record.afterSurrender)
    return isCompletedMatchPair(snapshot) ? "ready" : "superseded";
  const prior = record.checkpoint;
  if (
    prior &&
    (!sameRoundPlayers(snapshot, prior) || snapshot.revision < prior.revision)
  )
    return "wait";
  const result = reconcileRound(snapshot, state, moves, "result");
  if (result.kind === "wait" || result.kind === "stale" || !result.game)
    return read
      ? { recovery: result.kind === "wait" ? result.recovery : null }
      : "wait";
  if (prior && !preservesHistories(prior, result.progress)) return "wait";
  const finished = result.kind === "finish";
  if (
    !finished &&
    (prior?.recovery === "finish" ||
      (prior?.recovery && snapshot.revision <= prior.recovery.verifyAfter))
  )
    return "wait";
  if (prior && resumedPlay(record, prior, result.progress, finished))
    return "superseded";
  return finished ? "ready" : read ? "superseded" : "wait";
}

type EndStep =
  "wait" | "verify" | "send" | "withdraw" | "settled" | "superseded";

function decideEnd(
  record: PendingRematchEnd,
  invite: InviteMetadataSnapshot,
): EndStep {
  if (rematchSeriesEnded(invite)) return "settled";
  const { inviteId, matchId, actorUid, cancelPending } = record;
  if (
    cancelPending !== false &&
    isPendingRematchForActor(invite, actorUid, inviteId, matchId)
  )
    return "withdraw";
  const target = parseInviteMatchIndex(inviteId, matchId)!;
  const approved = getLatestApprovedRematchIndex(invite);
  if (approved < target) return "wait";
  if (approved > target || cancelPending) return "superseded";
  if (!isUnconditionalRematchEnd(record))
    return selectInviteMatch(inviteId, invite, actorUid).matchId === matchId
      ? "verify"
      : "superseded";
  return record.afterSurrender ? "verify" : "send";
}

export class RematchEndDelivery {
  readonly scope: RematchEndScope;
  private readonly dependencies: Dependencies;
  private readonly key: string;
  private record: PendingRematchEnd | null = null;
  private inFlight: PendingRematchEnd | null = null;
  private pendingRemoval: string | null = null;
  private pendingSave: "initial" | "progress" | null = null;
  private timer: { id: Timer; reason: "error" | "unpaired" } | null = null;
  private failedChecks = 0;
  private failedWrites = 0;
  private paused = false;
  private waiting = false;

  constructor(scope: RematchEndScope, dependencies: Dependencies) {
    this.scope = { ...scope };
    this.dependencies = dependencies;
    this.key = rematchEndDeliveryStorageKey(scope);
    try {
      const text = dependencies.storage?.getItem(this.key);
      this.record = readScopedRematchEnd(this.key, text);
      if (text === "") this.pendingRemoval = "";
    } catch (error) {
      this.report(error);
    }
  }

  get pending(): PendingRematchEnd | null {
    return this.record ? { ...this.record } : null;
  }

  get retained(): Readonly<PendingRematchEnd> | null {
    return this.record ?? this.inFlight;
  }

  get needsResult() {
    return this.record?.afterSurrender === true;
  }

  rejectMoves(matchId: string, actorUid: string) {
    const record = this.record;
    if (
      record?.matchId === matchId &&
      record.actorUid === actorUid &&
      isUnconditionalRematchEnd(record)
    )
      this.confirm();
  }

  confirmMoves(moves: MoveDelivery) {
    const record = this.record;
    const prior = record?.checkpoint;
    if (
      !record ||
      !prior ||
      record.matchId !== moves.scope.matchId ||
      record.actorUid !== moves.scope.playerId ||
      (moves.lastProgress && !sameRoundPlayers(prior, moves.lastProgress))
    )
      return;
    const next = includeConfirmed(prior, record.actorUid, moves.confirmedMoves);
    if (next === prior) return;
    if (!this.waiting && resumedPlay(record, prior, next))
      return this.confirm();
    setEndCheckpoint(record, next);
    this.persist(record, "progress");
  }

  recordIncompleteRead(
    snapshot: MatchSyncSnapshot,
    actorUid: string,
    recovery: RoundRecovery | null,
  ) {
    const record = this.record;
    const prior = record?.checkpoint;
    if (
      !record ||
      !prior ||
      record.actorUid !== actorUid ||
      snapshot.inviteId !== record.inviteId ||
      snapshot.matchId !== record.matchId ||
      !sameRoundPlayers(snapshot, prior) ||
      snapshot.revision < prior.revision
    )
      return;
    const strongest = strongestRecovery(prior.recovery, recovery);
    if (snapshot.revision === prior.revision && strongest === prior.recovery)
      return;
    record.checkpoint = {
      ...prior,
      revision: snapshot.revision,
      recovery: strongest,
    };
    this.persist(record, "progress");
  }

  checkpoint(moves: MoveDelivery, state: RoundState) {
    const record = this.record;
    if (!record?.afterSurrender) return;
    const old = record.checkpoint;
    const next = endCheckpoint(record, moves);
    if (!next || (old && !sameRoundPlayers(old, next))) return;
    const point =
      old &&
      (!covers(next, old) || (!this.waiting && resumedPlay(record, old, next)))
        ? old
        : next;
    const revision = Math.max(point.revision, state.observedRevision);
    const recovery = strongestRecovery(
      old?.recovery,
      state.recovery ?? point.recovery,
    );
    if (
      old &&
      old.revision === revision &&
      preservesHistories(point, old) &&
      old.recovery === recovery
    )
      return;
    setEndCheckpoint(record, { ...point, revision, recovery });
    this.persist(record, "progress");
  }

  observeRound(
    snapshot: MatchSyncSnapshot,
    state: RoundState | undefined,
    moves: MoveDelivery,
    read = false,
  ) {
    const record = this.record;
    if (!record || record.cancelPending) return "wait";
    if (isUnconditionalRematchEnd(record) && !record.afterSurrender)
      return "ready";
    const step = this.waiting
      ? "wait"
      : evaluateRound(record, snapshot, state, moves, read);
    if (typeof step === "object") {
      this.recordIncompleteRead(snapshot, record.actorUid, step.recovery);
      return "wait";
    }
    if (step === "superseded") this.confirm();
    else if (step === "ready") this.ready(record);
    else if (!read && state) this.checkpoint(moves, state);
    return step;
  }

  private ready(record: PendingRematchEnd) {
    this.waiting = false;
    delete record.afterSurrender;
    delete record.checkpoint;
    delete record.queuedThrough;
    record.cancelPending = false;
    this.persist(record, "progress");
    this.resetPairWait();
    this.pump();
  }

  observeInvite(
    invite: InviteMetadataSnapshot,
    source: "update" | "attempt",
    drained = false,
  ): EndStep {
    const record = this.record;
    if (!record || !this.reconcilePlayers(invite, "attempt")) return "wait";
    const step = decideEnd(record, invite);
    if (step === "withdraw") this.rememberCancellation(record.operationId);
    if (
      step === "superseded" ||
      (step === "settled" && (drained || record.cancelPending))
    )
      this.confirm();
    else if (source === "update" && (step === "settled" || this.failedChecks))
      this.refresh();
    return step;
  }

  reconcilePlayers(
    invite: Pick<InviteMetadataSnapshot, "hostId" | "guestId" | "revision">,
    source: "update" | "attempt" = "update",
  ) {
    const record = this.record;
    if (!record?.opponentUid) return true;
    const lastRevision = record.inviteRevision ?? 0;
    if (!invite.guestId || invite.revision < lastRevision) return false;
    if (!inviteMatchesPlayers(invite, record.actorUid, record.opponentUid)) {
      if (invite.revision > lastRevision) this.confirm();
      return false;
    }
    if (invite.revision > lastRevision) {
      record.inviteRevision = invite.revision;
      this.persist(record, "revision");
    }
    if (source === "update" && this.failedChecks) {
      this.resetPairWait();
      this.pump();
    }
    return true;
  }

  accept(
    record: PendingRematchEnd,
    outcome?: Promise<SurrenderOutcome>,
    moves?: MoveDelivery,
  ): boolean {
    const pending = { ...record };
    if (outcome) {
      pending.afterSurrender = true;
      const point = endCheckpoint(record, moves);
      if (point)
        setEndCheckpoint(pending, point, moves?.latest.flatMovesString);
    }
    if (
      !isPendingRematchEnd(pending) ||
      rematchEndDeliveryStorageKey(pending) !== this.key ||
      !this.dependencies.isAuthorized()
    ) {
      return false;
    }
    if (this.record) {
      this.refresh();
      return true;
    }
    this.persist(pending);
    this.record = pending;
    this.paused = false;
    this.failedChecks = 0;
    this.failedWrites = 0;
    if (outcome) {
      this.waiting = true;
      void outcome.then((result) => {
        if (this.record !== pending || !this.waiting) return;
        if (result === "cancelled") return this.confirm();
        if (result === "ended") return this.ready(pending);
        this.waiting = false;
        this.defer("verify", result.unverified);
      });
    } else this.pump();
    return true;
  }

  rememberCancellation(operationId: string): void {
    const record = this.record;
    if (
      !record ||
      record.operationId !== operationId ||
      record.cancelPending !== undefined
    )
      return;
    record.cancelPending = true;
    this.persist(record, "cancellation");
  }

  private persist(
    record: PendingRematchEnd,
    update?: "initial" | "revision" | "progress" | "cancellation",
  ): void {
    const initial = !update || this.pendingSave === "initial";
    this.pendingSave = null;
    try {
      const { storage } = this.dependencies;
      if (!storage) throw new Error("rematch-end-storage-unavailable");
      if (update) {
        const stored = readScopedRematchEnd(
          this.key,
          storage.getItem(this.key),
        );
        if (stored ? stored.operationId !== record.operationId : !initial)
          return;
        if (
          update === "revision" &&
          stored &&
          (stored.inviteRevision ?? 0) >= (record.inviteRevision ?? 0)
        )
          return;
      }
      storage.setItem(
        this.key,
        JSON.stringify({ version: 1, record } satisfies StoredRematchEnd),
      );
      this.pendingRemoval = null;
    } catch (error) {
      if (update === "cancellation") this.removeStored(record.operationId);
      else if (this.dependencies.storage) {
        this.pendingSave = initial ? "initial" : "progress";
        if (initial) this.clearSettledStorage();
      }
      this.report(error);
    }
  }

  refresh() {
    this.paused = false;
    if (this.record && this.pendingSave)
      this.persist(this.record, this.pendingSave);
    this.resetPairWait();
    this.pump();
  }

  private resetPairWait() {
    if (this.timer?.reason !== "error" || this.failedChecks >= MAX_CHECKS)
      this.failedChecks = 0;
    if (this.timer?.reason === "unpaired") this.clearRetryTimer();
  }

  pause() {
    this.paused = true;
    this.failedChecks = 0;
    this.clearRetryTimer();
  }

  confirm() {
    const record = this.record;
    if (!record) return;
    this.record = null;
    this.waiting = false;
    this.pendingSave = null;
    this.clearRetryTimer();
    this.removeStored(record.operationId);
    this.dependencies.onSettled({ ...record });
    if (!this.inFlight) this.dependencies.onIdle?.();
  }

  clearSettledStorage(): boolean {
    if (this.pendingRemoval !== null) this.removeStored(this.pendingRemoval);
    return this.pendingRemoval === null;
  }

  private removeStored(operationId: string): void {
    const { storage } = this.dependencies;
    if (!storage) return;
    try {
      const text = storage.getItem(this.key);
      const storedId = storedRematchEndOperationId(text);
      if (
        storedId !== null &&
        (storedId === operationId || storedId === this.pendingRemoval)
      ) {
        this.pendingRemoval = storedId;
        try {
          storage.removeItem(this.key);
        } catch (error) {
          // Older tabs also treat an empty entry as a settled operation.
          if (text) {
            storage.setItem(this.key, "");
            this.pendingRemoval = "";
          }
          throw error;
        }
      }
      this.pendingRemoval = null;
    } catch (error) {
      this.pendingRemoval ??= operationId;
      this.report(error);
    }
  }

  private pump() {
    const record = this.record;
    if (
      !record ||
      this.waiting ||
      this.inFlight ||
      this.timer ||
      this.paused ||
      this.failedChecks >= MAX_CHECKS ||
      !this.dependencies.isAuthorized() ||
      !this.dependencies.isOnline()
    )
      return;
    this.inFlight = record;
    void this.send(record);
  }

  private async send(record: PendingRematchEnd) {
    const current = () =>
      this.record === record &&
      !this.paused &&
      this.dependencies.isAuthorized();
    try {
      const outcome = await this.dependencies.submit({ ...record });
      if (!current()) return;
      if (outcome) this.defer("verify", outcome.unverified);
      else this.confirm();
    } catch (error) {
      if (current()) this.defer("write", error);
    } finally {
      this.inFlight = null;
      if (this.record) this.pump();
      else this.dependencies.onIdle?.();
    }
  }

  private defer(kind: "verify" | "write", error: unknown) {
    const verify = kind === "verify";
    if (!verify) {
      this.failedChecks = 0;
      this.report(error);
    }
    const delay = cooldown(error);
    if (delay === null || this.paused) return this.pause();
    const count = verify ? ++this.failedChecks : ++this.failedWrites;
    const retry =
      verify && count >= MAX_CHECKS
        ? 0
        : Math.min(60_000, 1_000 * 2 ** (count - 1));
    if (!delay && !retry) return;
    const id = (this.dependencies.setTimer || setTimeout)(
      () => {
        this.timer = null;
        this.pump();
      },
      Math.max(delay, retry),
    );
    this.timer = { id, reason: verify && !delay ? "unpaired" : "error" };
  }

  private clearRetryTimer(): void {
    if (this.timer === null) return;
    (this.dependencies.clearTimer || clearTimeout)(this.timer.id);
    this.timer = null;
  }

  private report(error: unknown): void {
    this.dependencies.onError(
      error instanceof Error ? error : new Error(String(error)),
    );
  }
}
