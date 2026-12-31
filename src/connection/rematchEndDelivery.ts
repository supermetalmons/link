import type { MoveDelivery, RejectedQueue } from "./moveDelivery.ts";
import { isMoveHistoryPrefix } from "@mons/shared/game-sessions";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import type { InviteMetadataSnapshot } from "@mons/shared/invite-metadata";
import {
  INVITE_NOT_FOUND,
  MOVE_CONFLICT,
  MOVE_AUTH_CHANGED,
  SNAPSHOT_UNAVAILABLE,
  BASELINE_CONFLICT,
} from "./moveFailure.ts";
import {
  includeConfirmed,
  type ResultCheckpoint,
  type RoundRecovery,
} from "./moveJournal.ts";
import {
  coversCheckpoint,
  mergeCheckpoint,
  reconcileRound,
  retainEvidence,
  sameRoundPlayers,
  strongestRecovery,
  type RoundState,
} from "./roundReconciliation.ts";
import {
  matchesRemoval,
  sameAction,
  supersededBy,
  setEndCheckpoint,
  isPendingRematchEnd,
  isUnconditionalRematchEnd,
  readScopedRematchEnd,
  rematchEndDeliveryStorageKey,
  storedRematchEndOperationId,
  type PendingRematchEnd,
  type RematchEndScope,
  type RematchEndRemoval,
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
export type RematchEndResult =
  void | "superseded" | "deferred" | { unverified: unknown };
type Dependencies = {
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  isAuthorized: () => boolean;
  isOnline: () => boolean;
  findMoves: (record: PendingRematchEnd) => MoveDelivery | undefined;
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
  INVITE_NOT_FOUND,
  "unauthenticated",
  "permission-denied",
  "invalid-argument",
  "not-found",
  "failed-precondition",
  MOVE_AUTH_CHANGED,
  SNAPSHOT_UNAVAILABLE,
  MOVE_CONFLICT,
  BASELINE_CONFLICT,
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

function resumedPlay(
  record: PendingRematchEnd,
  prior: ResultCheckpoint,
  next: Progress,
  actorOnly = false,
) {
  const host = record.actorUid === prior.hostPlayerId;
  const own = host ? "hostMoves" : "guestMoves";
  const other = host ? "guestMoves" : "hostMoves";
  return (
    !isMoveHistoryPrefix(next[own], record.queuedThrough ?? prior[own]) ||
    (!actorOnly && next[other] !== prior[other])
  );
}

type RoundPlayers = Pick<MatchSyncSnapshot, "hostPlayerId" | "guestPlayerId">;

function matchesPlayers(
  record: PendingRematchEnd,
  { hostPlayerId: hostId, guestPlayerId: guestId }: RoundPlayers,
) {
  return (
    !record.opponentUid ||
    inviteMatchesPlayers(
      { hostId, guestId },
      record.actorUid,
      record.opponentUid,
    )
  );
}

function matchesRound(
  record: PendingRematchEnd,
  snapshot: MatchSyncSnapshot,
  actorUid: string,
) {
  const prior = record.checkpoint;
  return (
    record.inviteId === snapshot.inviteId &&
    record.matchId === snapshot.matchId &&
    record.actorUid === actorUid &&
    matchesPlayers(record, snapshot) &&
    (!prior ||
      (sameRoundPlayers(snapshot, prior) &&
        snapshot.revision >= prior.revision))
  );
}

function matchesMoves(record: PendingRematchEnd, moves: MoveDelivery) {
  return (
    record.loginUid === moves.scope.loginUid &&
    record.inviteId === moves.scope.inviteId &&
    record.matchId === moves.scope.matchId &&
    record.actorUid === moves.scope.playerId &&
    (!record.checkpoint ||
      !moves.lastProgress ||
      sameRoundPlayers(record.checkpoint, moves.lastProgress))
  );
}

type Decision = ReturnType<typeof reconcileRound>;

function checkEndResult(
  record: PendingRematchEnd,
  snapshot: MatchSyncSnapshot,
  state: RoundState | undefined,
  moves: MoveDelivery,
) {
  const evidence: RoundState = {
    observedRevision: -1,
    progress: null,
    recovery: null,
    ...state,
  };
  retainEvidence(evidence, record.checkpoint);
  return reconcileRound(snapshot, evidence, moves, "result");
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
  if (approved < target) {
    if (cancelPending && invite.guestId) {
      const own =
        actorUid === invite.hostId
          ? invite.hostRematches
          : actorUid === invite.guestId
            ? invite.guestRematches
            : undefined;
      if ((own?.indices.at(-1) ?? 0) > target) return "superseded";
    }
    return "wait";
  }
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
  private storageState: "unread" | "ready" | "restored" = "unread";
  private pendingRemoval: RematchEndRemoval | null;
  private record: PendingRematchEnd | null = null;
  private inFlight: { record: PendingRematchEnd; resume: boolean } | null =
    null;
  private pendingSave: { initial: boolean; replacing?: string } | null = null;
  private timer: { id: Timer; reason: "error" | "unpaired" } | null = null;
  private failedChecks = 0;
  private failedWrites = 0;
  private verifiedInviteRevision = -1;
  private paused = false;
  private waiting = false;

  constructor(
    scope: RematchEndScope,
    dependencies: Dependencies,
    pendingRemoval: RematchEndRemoval | null = null,
  ) {
    this.scope = { ...scope };
    this.dependencies = dependencies;
    this.key = rematchEndDeliveryStorageKey(scope);
    this.pendingRemoval = pendingRemoval;
    this.attach();
  }

  attach(invite?: InviteMetadataSnapshot) {
    if (this.storageReady) return;
    try {
      const storage = this.dependencies.storage;
      if (!storage) return;
      const text = storage.getItem(this.key);
      this.storageState = "ready";
      const saved = readScopedRematchEnd(this.key, text);
      if (
        saved &&
        (matchesRemoval(saved, this.pendingRemoval) || this.playedPast(saved))
      )
        this.removeStored(saved.operationId);
      else if (saved && this.record) this.restorePending(this.record, saved);
      else if (saved) {
        this.record = saved;
        this.storageState = "restored";
        if (!saved.cancelPending)
          this.dependencies.findMoves(saved)?.verifyBeforeClose();
      }
      if (text === "") this.pendingRemoval = "";
    } catch (error) {
      this.report(error);
      return;
    }
    if (invite && this.record) this.observeInvite(invite, "attempt");
    return this.record;
  }

  private playedPast(saved: PendingRematchEnd) {
    const prior = saved.checkpoint;
    if (!prior) return false;
    const next = this.dependencies.findMoves(saved)?.lastProgress;
    return (
      !!next &&
      sameRoundPlayers(next, prior) &&
      coversCheckpoint(next, prior) &&
      resumedPlay(saved, prior, next, true)
    );
  }

  private restorePending(local: PendingRematchEnd, saved: PendingRematchEnd) {
    const current = local.checkpoint;
    const prior = saved.checkpoint;
    if (
      !sameAction(saved, local) ||
      (current && prior && !sameRoundPlayers(current, prior))
    )
      return;
    if (!this.inFlight && !this.failedWrites)
      local.operationId = saved.operationId;
    else if (local.operationId !== saved.operationId)
      this.pendingSave = { initial: true, replacing: saved.operationId };
    if (saved.inviteRevision !== undefined)
      local.inviteRevision = Math.max(
        local.inviteRevision ?? 0,
        saved.inviteRevision,
      );
    if (!prior) return;
    const queuedThrough =
      local.queuedThrough &&
      isMoveHistoryPrefix(saved.queuedThrough ?? "", local.queuedThrough)
        ? local.queuedThrough
        : saved.queuedThrough;
    local.afterSurrender = true;
    setEndCheckpoint(
      local,
      mergeCheckpoint(prior, current ?? prior),
      queuedThrough,
    );
  }

  get storageReady() {
    return this.storageState !== "unread";
  }

  invalidateEmpty() {
    if (!this.retained) this.storageState = "unread";
  }

  recheck() {
    this.invalidateEmpty();
    this.attach();
  }

  get pending(): Readonly<PendingRematchEnd> | null {
    return this.record;
  }

  allowsSurrender(
    matchId: string,
    actorUid: string,
    invite: InviteMetadataSnapshot,
  ) {
    const replaced = (record: PendingRematchEnd) =>
      rematchEndDeliveryStorageKey(record) === this.key &&
      record.matchId === matchId &&
      record.actorUid === actorUid &&
      !!record.opponentUid &&
      (record.inviteRevision ?? 0) > invite.revision &&
      !inviteMatchesPlayers(invite, actorUid, record.opponentUid);
    if (this.record && replaced(this.record)) return false;
    try {
      const text = this.dependencies.storage?.getItem(this.key);
      return !text || !storedRematchEndOperationId(text, replaced);
    } catch (error) {
      this.report(error);
      return false;
    }
  }

  closeFor(
    matchId: string,
    actorUid: string | null,
    players?: RoundPlayers | null,
  ): Readonly<PendingRematchEnd> | null {
    const record = this.record;
    return record?.matchId === matchId &&
      record.actorUid === actorUid &&
      !record.cancelPending &&
      (!players || matchesPlayers(record, players))
      ? record
      : null;
  }

  get retained(): Readonly<PendingRematchEnd> | null {
    return this.record ?? this.inFlight?.record ?? null;
  }

  get needsResult() {
    return this.record?.afterSurrender === true;
  }

  rejectMoves(
    matchId: string,
    actorUid: string,
    source: RejectedQueue,
    players: RoundPlayers | null,
  ) {
    if (source === "stored" && this.storageState !== "restored") return;
    if (source === "local" && this.storageState === "restored") return;
    if (isUnconditionalRematchEnd(this.closeFor(matchId, actorUid, players)))
      this.confirm();
  }

  confirmMoves(moves: MoveDelivery) {
    const record = this.record;
    if (this.waiting && moves.lastProgress) return this.checkpoint(moves);
    const prior = record?.checkpoint;
    if (!prior || !matchesMoves(record, moves)) return;
    const next = includeConfirmed(prior, record.actorUid, moves.confirmedMoves);
    if (next === prior) return;
    if (!this.waiting && resumedPlay(record, prior, next))
      return this.confirm();
    this.saveCheckpoint(record, next);
  }

  recordIncomplete(
    snapshot: MatchSyncSnapshot,
    actorUid: string,
    moves: MoveDelivery | null | undefined,
    state: RoundState | undefined,
    recovery: RoundRecovery | null,
  ) {
    const record = this.record;
    const prior = record?.checkpoint;
    const { hostPlayerId, guestPlayerId, revision } = snapshot;
    if (
      !record?.afterSurrender ||
      !guestPlayerId ||
      !record.opponentUid ||
      !matchesRound(record, snapshot, actorUid)
    )
      return;
    const progress = this.progressFor(record, moves) ?? prior;
    const confirmed =
      !progress && moves && matchesMoves(record, moves)
        ? moves.confirmedMoves
        : "";
    const observed = {
      hostPlayerId,
      guestPlayerId,
      revision,
      recovery,
      hostMoves: actorUid === hostPlayerId ? confirmed : "",
      guestMoves: actorUid === guestPlayerId ? confirmed : "",
    };
    this.saveCheckpoint(record, mergeCheckpoint(progress, observed), state);
  }

  private progressFor(record: PendingRematchEnd, moves?: MoveDelivery | null) {
    const old = record.checkpoint;
    const point = moves?.lastProgress;
    if (
      !point ||
      !record.opponentUid ||
      !matchesMoves(record, moves) ||
      !matchesPlayers(record, point)
    )
      return;
    const next = includeConfirmed(point, record.actorUid, moves.confirmedMoves);
    return old && !this.waiting && resumedPlay(record, old, next) ? old : next;
  }

  checkpoint(moves: MoveDelivery, state?: RoundState) {
    const record = this.record;
    if (!record?.afterSurrender) return;
    const point = this.progressFor(record, moves);
    if (point) this.saveCheckpoint(record, point, state);
  }

  private saveCheckpoint(
    record: PendingRematchEnd,
    point: ResultCheckpoint,
    state?: RoundState,
  ) {
    const old = record.checkpoint;
    const recovery = strongestRecovery(state?.recovery, point.recovery);
    const revision = Math.max(
      point.revision,
      state?.observedRevision ?? 0,
      recovery && recovery !== "finish" ? recovery.verifyAfter : 0,
    );
    const next = mergeCheckpoint(
      old,
      mergeCheckpoint(state?.retained, { ...point, revision, recovery }),
    );
    if (
      old &&
      old.revision === next.revision &&
      old.hostMoves === next.hostMoves &&
      old.guestMoves === next.guestMoves &&
      old.recovery === next.recovery
    )
      return;
    setEndCheckpoint(record, next);
    this.persist(record, "progress");
  }

  observeRound(
    snapshot: MatchSyncSnapshot,
    state: RoundState | undefined,
    moves: MoveDelivery,
    read = false,
    decision?: Decision,
  ) {
    const record = this.record;
    if (!record || record.cancelPending) return "wait";
    if (
      isUnconditionalRematchEnd(record) &&
      !record.afterSurrender &&
      !moves.needsResultCheck
    )
      return "ready";
    if (!matchesRound(record, snapshot, moves.scope.playerId)) return "wait";
    if (this.waiting) {
      this.checkpoint(moves, state);
      return "wait";
    }
    const result = decision ?? checkEndResult(record, snapshot, state, moves);
    if (result.kind === "wait" || result.kind === "stale" || !result.game) {
      if (read)
        this.recordIncomplete(
          snapshot,
          record.actorUid,
          moves,
          state,
          result.kind === "wait" ? result.recovery : null,
        );
      else this.checkpoint(moves, state);
      return "wait";
    }
    const finished = result.kind === "finish";
    if (
      (!finished && read) ||
      (record.checkpoint &&
        resumedPlay(record, record.checkpoint, result.progress, finished))
    ) {
      this.confirm();
      return "superseded";
    }
    if (!finished) {
      this.checkpoint(moves, state);
      return "wait";
    }
    if (moves.needsResultCheck && !moves.confirmFinal(snapshot, result))
      return "wait";
    this.ready(record);
    return "ready";
  }

  private ready(record: PendingRematchEnd) {
    if (!record.afterSurrender) return;
    this.waiting = false;
    delete record.afterSurrender;
    delete record.checkpoint;
    delete record.queuedThrough;
    this.persist(record, "progress");
    this.resumeDeferred(true);
  }

  observeInvite(
    invite: InviteMetadataSnapshot,
    source: "update" | "attempt",
  ): EndStep {
    const record = this.record;
    const previous = this.verifiedInviteRevision;
    if (!record || !this.reconcilePlayers(invite, "attempt")) return "wait";
    const step = decideEnd(record, invite);
    if (step === "withdraw" && record.cancelPending === undefined) {
      record.cancelPending = true;
      this.persist(record, "cancellation");
    }
    if (
      step === "superseded" ||
      (step === "settled" &&
        (record.cancelPending ||
          (source === "update" &&
            this.dependencies.findMoves(record)?.hasPendingMoves === false)))
    )
      this.confirm(step);
    else if (
      source === "update" &&
      this.verifiedInviteRevision > previous &&
      (step === "settled" || this.failedChecks)
    )
      this.refresh();
    return step;
  }

  reconcilePlayers(
    invite: Pick<InviteMetadataSnapshot, "hostId" | "guestId" | "revision">,
    source: "update" | "attempt" = "update",
  ) {
    const record = this.record;
    if (!record) return true;
    if (record.opponentUid) {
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
    }
    if (!invite.guestId || invite.revision <= this.verifiedInviteRevision)
      return true;
    this.verifiedInviteRevision = invite.revision;
    if (source === "update" && this.failedChecks) {
      this.resetPairWait();
      this.pump();
    }
    return true;
  }

  accept(
    record: PendingRematchEnd,
    outcome?: Promise<SurrenderOutcome>,
  ): boolean {
    const pending = { ...record };
    if (outcome) {
      pending.afterSurrender = true;
      const moves = this.dependencies.findMoves(record);
      const point = this.progressFor(record, moves);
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
    this.verifiedInviteRevision = -1;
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

  private persist(
    record: PendingRematchEnd,
    update?: "retry" | "revision" | "progress" | "cancellation",
  ): void {
    const save = this.pendingSave;
    const initial = !update || !!save?.initial;
    let legacyId = update === "cancellation" ? record.operationId : null;
    this.pendingSave = null;
    try {
      const { storage } = this.dependencies;
      if (!storage || !this.storageReady)
        throw new Error("rematch-end-storage-unavailable");
      if (update) {
        const stored = readScopedRematchEnd(
          this.key,
          storage.getItem(this.key),
        );
        if (!stored && !initial) return;
        if (
          record.cancelPending &&
          stored &&
          stored.cancelPending === undefined &&
          sameAction(stored, record)
        ) {
          legacyId = stored.operationId;
          if (!this.inFlight && !this.failedWrites)
            record.operationId = stored.operationId;
        } else if (stored) {
          if (
            stored.operationId !== record.operationId &&
            !(
              initial &&
              (save?.replacing === stored.operationId ||
                supersededBy(stored, record))
            )
          )
            return;
          if (
            update === "revision" &&
            (stored.inviteRevision ?? 0) >= (record.inviteRevision ?? 0)
          )
            return;
        }
      }
      storage.setItem(
        this.key,
        JSON.stringify({ version: 1, record } satisfies StoredRematchEnd),
      );
      this.pendingRemoval = null;
    } catch (error) {
      if (legacyId) this.removeStored(legacyId);
      if (initial || !legacyId) {
        this.pendingSave = save ?? { initial };
        if (initial) this.clearSettledStorage();
      }
      this.report(error);
    }
  }

  refresh() {
    this.paused = false;
    if (this.record && this.pendingSave) this.persist(this.record, "retry");
    this.resetPairWait();
    this.resumeDeferred();
  }

  resumeDeferred(freshResult = false) {
    if (freshResult) this.resetPairWait();
    if (this.inFlight) this.inFlight.resume = true;
    else this.pump();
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

  confirm(outcome: "settled" | "superseded" = "superseded") {
    const record = this.record;
    if (!record) return;
    this.pendingRemoval ??= this.pendingSave?.replacing ?? null;
    this.record = null;
    this.waiting = false;
    this.pendingSave = null;
    this.clearRetryTimer();
    if (this.storageReady) this.storageState = "ready";
    if (this.storageReady || outcome !== "settled")
      this.removeStored(record.cancelPending ? record : record.operationId);
    this.dependencies.onSettled({ ...record });
    if (!this.inFlight) this.dependencies.onIdle?.();
  }

  clearSettledStorage() {
    if (this.pendingRemoval !== null) this.removeStored(this.pendingRemoval);
    return this.pendingRemoval;
  }

  private removeStored(target: RematchEndRemoval): void {
    const { storage } = this.dependencies;
    if (!storage) {
      if (typeof target !== "string") this.pendingRemoval ??= target;
      return;
    }
    try {
      const text = storage.getItem(this.key);
      const storedId = storedRematchEndOperationId(
        text,
        (saved) =>
          rematchEndDeliveryStorageKey(saved) === this.key &&
          (matchesRemoval(saved, target) ||
            matchesRemoval(saved, this.pendingRemoval)),
      );
      if (storedId !== null) {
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
      this.pendingRemoval ??= target;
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
    void this.send(record);
  }

  private async send(record: PendingRematchEnd) {
    this.inFlight = { record, resume: false };
    const current = () =>
      this.record === record &&
      !this.paused &&
      this.dependencies.isAuthorized();
    try {
      const outcome = await this.dependencies.submit({ ...record });
      if (!current()) return;
      if (outcome === "deferred") return;
      if (typeof outcome === "object") this.defer("verify", outcome.unverified);
      else this.confirm(outcome ?? "settled");
    } catch (error) {
      if (current()) this.defer("write", error);
    } finally {
      const { resume } = this.inFlight;
      this.inFlight = null;
      if (!this.record) this.dependencies.onIdle?.();
      else if (resume || this.record !== record) this.pump();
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
