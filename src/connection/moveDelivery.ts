import {
  initialMoves,
  reduceMoves,
  type VerifiedProgress,
  type MoveEvent,
  type MoveState,
} from "./moveState.ts";
import {
  MOVE_CONFLICT,
  MOVE_FINISHED,
  MOVE_AUTH_CHANGED,
  SNAPSHOT_UNAVAILABLE,
  BASELINE_CONFLICT,
  INVITE_NOT_FOUND,
  coversMovePosition,
  extendsHistory,
  moveDeliveryStorageKey,
  MoveDeliveryError,
  MoveJournalStore,
  pendingCountAt,
  type RejectedMove,
  positionAfter,
  positionOf,
  readMoveJournal,
  type JournalRead,
  sameState,
  validState,
  type MoveDeliveryScope,
  type MoveDeliveryState,
  type MoveDeliveryStorage,
  type MoveOutcome,
  type ResultCheckpoint,
  type RoundRecovery,
  type StoredMoves,
} from "./moveJournal.ts";
import {
  countMoveHistory,
  isMoveHistoryPrefix,
  MAX_MATCH_MOVE_PREVIOUS_STATES,
  moveBatchFits,
  moveBatchHistory,
  type MoveBatch,
  type SubmitMoveResponse,
} from "@mons/shared/game-sessions";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import { hasVerifiedMatchPositions } from "../game/historicalMatchModels.ts";
import {
  resolveRound,
  type AcceptedRound,
  matchesBaseline,
  matchesResultScope,
  matchesRoundPlayers,
  sameRoundPlayers,
  reconcileJournal,
  verifiesReplacementPair,
  type InMemoryJournal,
  type RoundState,
} from "./roundReconciliation.ts";

export {
  moveDeliveryStorageKey,
  MoveDeliveryError,
  type MoveDeliveryScope,
  type MoveDeliveryState,
  type MoveDeliveryStorage,
};

type Timer = ReturnType<typeof setTimeout> | number;
type JournalSource = "initial" | "attach" | "outcome" | MatchSyncSnapshot;

const SNAPSHOT_BEHIND = "move-delivery-snapshot-behind";
const MOVE_BLOCKED = "match-move-blocked";
const DELIVERY_UNAVAILABLE = "move-delivery-unavailable";
const MAX_INCOMPLETE_DETACHED_READS = 3;
type DetachedMatchRead =
  | {
      kind: "snapshot";
      snapshot: MatchSyncSnapshot;
      retained?: ResultCheckpoint | undefined;
    }
  | { kind: "retry"; retryAfterMs: number | undefined }
  | { kind: "missing" }
  | { kind: "unavailable" };

export type RejectedQueue = "local" | "stored" | "both";

type MoveDeliveryDependencies = {
  endStorage?: (
    mode: "cached" | "refresh",
    players?: RejectedMove["players"] | null,
  ) => "unread" | "closing" | "ready";
  storage: MoveDeliveryStorage | null;
  rejectedTargets?: RejectedMove[] | undefined;
  isAuthorized: () => boolean;
  isCurrentBoard?: () => boolean;
  isOnline: () => boolean;
  submit: (
    request: MoveBatch,
    options: { signal: AbortSignal; timeoutMs: number },
  ) => Promise<SubmitMoveResponse>;
  read: (options: {
    signal: AbortSignal;
    timeoutMs: number;
  }) => Promise<MoveDeliveryState | null>;
  readDetachedMatch?: (signal: AbortSignal) => Promise<DetachedMatchRead>;
  onError: (error: Error, kind: "storage" | "paused" | "conflict") => void;
  onRemoteAdvance: () => void;
  onStorageBlocked?: (block: NonNullable<MoveDelivery["storageBlock"]>) => void;
  onConfirmed?: (delivery: MoveDelivery, final?: MatchSyncSnapshot) => void;
  onDetachedDrain?: () => void;
  onRejected?: (
    source: RejectedQueue,
    players: RejectedMove["players"] | null,
  ) => void;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => Timer;
  clearTimer?: (timer: Timer) => void;
  retryWindowMs?: number;
  attemptTimeoutMs?: number;
  verificationWindowMs?: number;
  recoveryDelayMs?: number;
};

type Attempt = {
  players: RejectedMove["players"] | null;
  count: number;
  request: MoveBatch;
  target: MoveDeliveryState;
  controller: AbortController;
};

type Barrier = {
  target: MoveDeliveryState;
  waitForReadmission: boolean;
  resolve: () => void;
  reject: (error: Error) => void;
};

function errorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error
    ? String(error.code)
    : "unavailable";
}

export function requiresMoveSnapshot(error: unknown): boolean {
  return (
    error instanceof MoveDeliveryError &&
    (error.code === SNAPSHOT_BEHIND || error.code === BASELINE_CONFLICT)
  );
}

function moveOutcome(error: Error): MoveOutcome | undefined {
  if (error.message === MOVE_FINISHED) return "finished";
  const code = errorCode(error);
  if (code === "invalid-argument" && error.message === "invalid-request")
    return "move";
  if (code !== "failed-precondition") return;
  switch (error.message) {
    case "match-state-game-variant-conflict":
      return "variant";
    case "match-invalid":
      return "invalid";
    case "match-move-illegal":
    case "match-move-unapproved":
    case "match-state-ambiguous-pair":
    case "match-state-revision-changed":
      return "move";
  }
}

function terminalError(error: unknown): boolean {
  if (error instanceof Error && error.message === MOVE_BLOCKED) return false;
  return [
    "invalid-argument",
    "permission-denied",
    "not-found",
    "unauthenticated",
    "failed-precondition",
  ].includes(errorCode(error));
}

export class MoveDelivery {
  readonly scope: MoveDeliveryScope;
  private moves: MoveState;
  private readonly dependencies: MoveDeliveryDependencies;
  private readonly store: MoveJournalStore;
  private readonly attempts = new Set<Attempt>();
  private readonly barriers = new Set<Barrier>();
  private timer: Timer | null = null;
  private windowStartedAt: number | null = null;
  private retryAt = 0;
  private failures = 0;
  private incompleteDetachedReads = 0;
  private storageWait: "moves" | "finish" | "end" | "pair" | null = null;
  private admissionError: MoveDeliveryError | null = null;
  private lastAttemptCount = -1;
  private retryError: Error | null = null;
  private reading: { controller: AbortController; task: Promise<void> } | null =
    null;
  private storageFailureReported = false;
  private confirmationRevision = 0;
  private suspended = false;

  static restore(
    scope: MoveDeliveryScope,
    dependencies: MoveDeliveryDependencies,
  ): MoveDelivery | null | undefined {
    const read = readMoveJournal(
      dependencies,
      moveDeliveryStorageKey(scope),
      (error) =>
        dependencies.onError(
          error instanceof Error ? error : new Error(String(error)),
          "storage",
        ),
    );
    if (!read) return undefined;
    return read.stored
      ? new this(scope, read.stored.confirmed, dependencies, read)
      : null;
  }

  constructor(
    scope: MoveDeliveryScope,
    initial: MoveDeliveryState & { gameVariant?: string },
    dependencies: MoveDeliveryDependencies,
    restored?: JournalRead,
  ) {
    const { loginUid, inviteId, matchId, playerId } = scope;
    this.scope = { loginUid, inviteId, matchId, playerId };
    this.dependencies = dependencies;
    this.store = new MoveJournalStore(moveDeliveryStorageKey(scope), (error) =>
      this.reportStorageError(error),
    );
    this.store.rejectedTargets = dependencies.rejectedTargets;
    this.moves = initialMoves(initial, initial.gameVariant || undefined);
    this.bindStorage("initial", 0, restored);
  }

  private transition(event: MoveEvent) {
    const next = reduceMoves(this.moves, event);
    if (next === this.moves) return false;
    if (
      next.confirmed !== this.moves.confirmed &&
      !sameState(next.confirmed, this.moves.confirmed)
    )
      this.confirmationRevision++;
    this.moves = next;
    if (event.type === "replace" || event.type === "finish")
      this.retryError = null;
    return true;
  }

  private get pendingVerification() {
    const requirement = this.moves.requirement;
    return requirement?.kind === "pair" ? requirement.held : undefined;
  }

  private get paused() {
    const requirement = this.moves.requirement;
    return (
      this.admissionError ??
      (requirement?.kind === "conflict" ? requirement.error : this.retryError)
    );
  }

  get hasPendingMoves(): boolean {
    return this.moves.pending.length > 0;
  }

  get hasStoredJournal() {
    return this.store.hasRecord || !!this.storageWait;
  }

  get storageBlock() {
    return this.storageWait === "pair" ? null : this.storageWait;
  }

  get needsStorageRead() {
    return !!this.storageWait;
  }

  private get awaitingJournal() {
    return !!this.storageWait && this.storageWait !== "end";
  }

  get isFinished(): boolean {
    return this.moves.requirement?.kind === "finished";
  }

  get needsResultCheck(): boolean {
    return (
      this.moves.requirement?.kind === "finished" &&
      this.moves.requirement.legacy
    );
  }

  private actorIn(snapshot: MatchSyncSnapshot) {
    return this.scope.playerId === snapshot.hostPlayerId
      ? snapshot.hostMatch
      : snapshot.guestMatch;
  }

  clearLegacyFinish(snapshot: MatchSyncSnapshot): boolean {
    if (!this.needsResultCheck || !matchesRoundPlayers(snapshot, this))
      return false;
    const actor = this.actorIn(snapshot);
    if (!actor || !hasVerifiedMatchPositions(snapshot) || !this.retireIfIdle())
      return false;
    this.confirmAll(actor, actor.gameVariant);
    return true;
  }

  get isConflicted(): boolean {
    return this.moves.requirement?.kind === "conflict";
  }

  private get rejection() {
    const requirement = this.moves.requirement;
    return requirement?.kind === "conflict" ? requirement.reason : undefined;
  }

  private get keepJournal() {
    return this.hasPendingMoves || this.isFinished || !!this.rejection;
  }

  get awaitingCorrection() {
    return !!this.storageWait || !!this.rejectedBaseline?.invalid;
  }

  get rejectedBaseline() {
    if (!this.isConflicted && !this.pendingVerification) return undefined;
    const kind = this.pendingVerification?.reason ?? this.rejection;
    return {
      position: this.moves.confirmed,
      variant: kind === "variant" ? this.moves.variant : undefined,
      invalid: !!this.pendingVerification || kind === "invalid",
    };
  }

  private get blocked() {
    return !!this.admissionError || this.isFinished || this.isConflicted;
  }

  get canEnqueue(): boolean {
    return !this.blocked && !this.needsStorageRead && !this.needsVerification;
  }

  get confirmationVersion(): number {
    return this.confirmationRevision;
  }

  get latest(): MoveDeliveryState {
    return this.moves.latest;
  }

  get confirmedMoves() {
    return this.moves.confirmed.flatMovesString;
  }

  get rejectedTargets() {
    return this.store.rejectedTargets;
  }

  get deferredFinish() {
    return this.isFinished && (!this.store.hasRecord || this.store.dirty)
      ? this.stored(true)
      : undefined;
  }

  get resultCheckpoint() {
    return this.hasPendingMoves || this.rejection
      ? this.moves.checkpoint
      : null;
  }

  get lastProgress() {
    return this.moves.checkpoint;
  }

  preparePair(
    snapshot: MatchSyncSnapshot,
    observedRevision: number,
    recovering = false,
  ): boolean {
    this.checkStorage();
    const prior = this.moves.checkpoint;
    if (
      prior &&
      !sameRoundPlayers(snapshot, prior) &&
      !this.replacePair(snapshot, prior, observedRevision)
    )
      return false;
    if (!this.bindStorage(snapshot, observedRevision)) return false;
    if (
      recovering &&
      this.hasPendingMoves &&
      !this.confirmedMoves &&
      !this.pendingVerification
    ) {
      const actor = this.actorIn(snapshot);
      if (
        actor &&
        !actor.flatMovesString &&
        actor.fen !== this.moves.confirmed.fen
      ) {
        this.retireAttempts();
        this.transition({ type: "verify", stored: this.stored() });
      }
    }
    return true;
  }

  prepareFinal(snapshot: MatchSyncSnapshot, round: RoundState) {
    const { decision } = resolveRound(snapshot, round, this, "final");
    if (this.storageBlock)
      this.dependencies.onStorageBlocked?.(this.storageBlock);
    return !!decision && this.confirmFinal(snapshot, decision);
  }

  confirmFinal(
    snapshot: MatchSyncSnapshot,
    decision: AcceptedRound | { kind: "stale" | "wait" },
  ) {
    if (decision.kind !== "finish") return false;
    if (!this.hasPendingMoves && !this.isConflicted && !this.needsResultCheck)
      return true;
    const actor = this.actorIn(snapshot);
    if (!actor || !this.acceptResult(actor)) return false;
    this.recordProgress(snapshot, decision.progress);
    return true;
  }

  private replacePair(
    snapshot: MatchSyncSnapshot,
    prior: ResultCheckpoint,
    observedRevision: number,
  ) {
    const actor = this.actorIn(snapshot);
    if (this.keepJournal || this.store.dirty) this.cancelDelivery();
    else if (!this.retireIfIdle()) return false;
    if (
      !actor ||
      !validState(actor) ||
      snapshot.revision < observedRevision ||
      !verifiesReplacementPair(snapshot, prior, this.scope)
    ) {
      if (this.hasPendingMoves && !this.needsPair) this.waitForHistory();
      return false;
    }
    this.replacePosition(actor, actor.gameVariant, true);
    return true;
  }

  private replacePosition(
    actor: MoveDeliveryState,
    variant: string,
    resetPair = false,
  ) {
    if (this.hasPendingMoves) {
      this.archiveUndelivered("conflict");
      this.rejectBarriers(new MoveDeliveryError(MOVE_CONFLICT));
      this.dependencies.onRejected?.("both", this.moves.checkpoint);
    }
    this.confirmAll(actor, variant, resetPair);
  }

  admit() {
    this.admissionError = null;
    this.incompleteDetachedReads = 0;
    if (this.hasPendingMoves && this.needsPair) {
      this.cancelReads();
      this.clearRetryTimer();
      this.retryError = null;
    }
  }

  attach() {
    return this.bindStorage("attach");
  }

  private checkStorage(outcome?: MoveOutcome) {
    if (!this.store.revalidate(outcome)) this.releaseStorage();
  }

  private releaseStorage() {
    this.store.unbind();
    this.storageWait = "moves";
  }

  get waitingForResult(): boolean {
    return !!this.resultCheckpoint?.recovery;
  }

  get needsPair() {
    return (
      this.waitingForResult ||
      (this.hasPendingMoves && this.moves.requirement?.kind === "pair")
    );
  }

  verifyBeforeClose() {
    this.transition({ type: "verify" });
  }

  requirePairForEnd() {
    if (!this.hasPendingMoves) return;
    if (this.attempts.size) this.cancelDelivery();
    if (!this.needsPair) this.waitForHistory();
  }

  waitForHistory(snapshot?: MatchSyncSnapshot) {
    if (this.hasPendingMoves) {
      this.clearRetryTimer();
      this.cancelReads();
    }
    if (snapshot) this.recordProgress(snapshot, "stale");
    else {
      this.transition({ type: "verify" });
      this.persist("checkpoint");
    }
  }

  get resultRevision(): number | null {
    return this.resultCheckpoint?.revision ?? null;
  }

  recordProgress(
    snapshot: MatchSyncSnapshot,
    progress?: VerifiedProgress | "stale",
  ) {
    const valid =
      progress === "stale" ? matchesRoundPlayers : matchesResultScope;
    if (!valid(snapshot, this)) return;
    const held = this.pendingVerification;
    if (
      !this.transition({
        type: "progress",
        snapshot,
        ...(progress && { progress }),
      })
    )
      return;
    const verified = held && !this.pendingVerification;
    if (
      verified &&
      progress &&
      progress !== "stale" &&
      progress.correctedVariant
    ) {
      const actor = this.actorIn(snapshot);
      if (actor && !coversMovePosition(actor, this.moves.confirmed))
        return this.replacePosition(actor, progress.correctedVariant);
    }
    if (this.keepJournal) this.persist(verified ? "full" : "checkpoint");
    else if (progress && progress !== "stale" && this.store.hasRecord)
      this.persist();
  }

  waitForResult(
    snapshot: MatchSyncSnapshot,
    recovery: RoundRecovery = "finish",
  ) {
    if (
      this.isFinished ||
      !this.dependencies.isAuthorized() ||
      !matchesRoundPlayers(snapshot, this)
    )
      return;
    if (!this.waitingForResult) {
      this.cancelDelivery();
      if (!this.keepJournal) return;
      if (!requiresMoveSnapshot(this.retryError)) this.retryAt = 0;
    }
    if (!this.transition({ type: "progress", snapshot, recovery })) return;
    this.persist("checkpoint");
    this.scheduleRefresh();
  }

  private get savedCheckpoint() {
    return (
      this.moves.checkpoint && {
        ...this.moves.checkpoint,
        ...(this.isFinished && { recovery: "finish" as const }),
        ...(this.moves.requirement?.kind === "pair" && {
          awaitingHistory: true as const,
        }),
      }
    );
  }

  resumeDetachedRecovery(): void {
    if (this.needsPair && this.needsSnapshotRead()) void this.refresh();
  }

  canAcceptResult(remote: MoveDeliveryState): boolean {
    return (
      this.dependencies.isAuthorized() &&
      validState(remote) &&
      isMoveHistoryPrefix(
        this.moves.confirmed.flatMovesString,
        remote.flatMovesString,
      )
    );
  }

  acceptResult(remote: MoveDeliveryState): boolean {
    if (!this.canAcceptResult(remote)) return false;
    this.cancelDelivery();
    const undelivered =
      this.hasPendingMoves && !coversMovePosition(remote, this.latest);
    if (undelivered) this.archiveUndelivered();
    this.transition({ type: "finish", position: remote, undelivered });
    this.settleConfirmation();
    if (undelivered) this.rejectBarriers(new MoveDeliveryError(MOVE_FINISHED));
    return true;
  }

  prepareAction(): boolean {
    this.checkStorage();
    if (this.store.bound) return true;
    const retryingJournal = this.storageWait;
    const verifyingPair = this.needsPair;
    const ready = this.attach();
    if (this.storageBlock) {
      this.dependencies.onStorageBlocked?.(this.storageBlock);
      return false;
    }
    if (!this.isCurrentBoard) return ready || this.hasPendingMoves;
    if (verifyingPair && this.needsPair) return ready;
    if (ready ? this.store.bound && !this.canEnqueue : !retryingJournal)
      this.dependencies.onRemoteAdvance();
    return ready;
  }

  readyForSurrender() {
    return this.prepareAction() && this.canEnqueue && !this.hasPendingMoves;
  }

  enqueue(moveFen: string, fen: string): MoveDeliveryState {
    if (!this.prepareAction() || !this.canEnqueue) {
      if (this.isFinished) throw new MoveDeliveryError(MOVE_FINISHED);
      if (this.needsPair || !this.paused)
        throw new MoveDeliveryError(MOVE_BLOCKED);
      throw this.paused;
    }
    this.transition({ type: "queue", move: { moveFen, fen } });
    this.persist();
    if (this.paused && !this.suspended) this.resume();
    else this.pump();
    return this.latest;
  }

  acceptLiveAdvance(
    displayed: MoveDeliveryState,
    remote: MoveDeliveryState,
  ): boolean {
    const advancesDisplay = extendsHistory(remote, displayed);
    const confirmsPosition =
      this.retryError instanceof MoveDeliveryError &&
      this.retryError.code === SNAPSHOT_BEHIND &&
      !this.hasPendingMoves &&
      sameState(remote, this.moves.confirmed) &&
      (advancesDisplay || sameState(remote, displayed));
    if (
      (!advancesDisplay && !confirmsPosition) ||
      this.isFinished ||
      this.waitingForResult ||
      this.isConflicted ||
      !this.dependencies.isAuthorized() ||
      !validState(remote)
    )
      return false;
    if (confirmsPosition) {
      this.cancelDelivery();
      this.confirmAll(remote);
      return advancesDisplay;
    }
    if (sameState(this.moves.confirmed, remote)) return !this.hasPendingMoves;
    if (!extendsHistory(remote, this.latest)) return false;
    this.cancelDelivery();
    this.confirmAll(remote);
    return true;
  }

  checkBaseline(remote: MoveDeliveryState, readRevision?: number): boolean {
    if (extendsHistory(this.moves.confirmed, remote)) {
      if (
        readRevision !== undefined &&
        this.confirmationRevision !== readRevision
      )
        return false;
      const error = new MoveDeliveryError(SNAPSHOT_BEHIND);
      this.pauseForRetry(error);
      throw error;
    }
    if (!coversMovePosition(remote, this.moves.confirmed))
      this.baselineConflict();
    return true;
  }

  reconcile(
    remote: MoveDeliveryState,
    readRevision?: number,
  ): MoveDeliveryState {
    if (this.waitingForResult) return this.latest;
    if (!validState(remote)) return this.conflict();
    this.incompleteDetachedReads = 0;
    if (!this.checkBaseline(remote, readRevision)) return this.latest;
    const latest = this.latest;
    if (coversMovePosition(remote, latest)) {
      const advanced = remote.flatMovesString !== latest.flatMovesString;
      this.confirmAll(remote);
      if (advanced) this.dependencies.onRemoteAdvance();
      return { ...this.moves.confirmed };
    }
    const advanced = this.confirm(remote);
    this.retryError = null;
    if (advanced) this.pump();
    return this.latest;
  }

  resumeVerifiedMoves(remote: MoveDeliveryState): void {
    this.reconcile(remote);
    if (this.hasPendingMoves && !this.suspended) this.resume();
  }

  resume(): void {
    this.suspended = false;
    this.restart(false);
  }

  private restart(detachedPairVerified: boolean): void {
    if (this.blocked || !this.dependencies.isAuthorized()) return;
    if (this.needsPair) return this.resumeDetachedRecovery();
    if (!this.needsStorageRead && this.needsVerification)
      return this.scheduleRefresh();
    this.retryError = null;
    this.windowStartedAt = null;
    this.retryAt = 0;
    this.failures = 0;
    this.clearRetryTimer();
    this.pump(detachedPairVerified);
  }

  suspend(): void {
    this.checkStorage();
    this.suspended = true;
    this.clearRetryTimer();
    this.cancelReads();
  }

  retireIfIdle(): boolean {
    if (
      (this.awaitingJournal && !this.isCurrentBoard) ||
      (this.store.dirty && (!this.isFinished || this.store.hasRecord)) ||
      (this.rejection && !this.store.hasRecord) ||
      this.hasPendingMoves ||
      this.barriers.size ||
      this.attempts.size
    )
      return false;
    this.cancelDelivery();
    return true;
  }

  wake(round?: RoundState) {
    if (this.hasPendingMoves) return void this.refresh();
    this.checkStorage();
    if (
      !this.store.bound &&
      (round || this.keepJournal || this.awaitingJournal)
    ) {
      const final = round?.progress?.final;
      if (!final) this.prepareAction();
      else if (!this.prepareFinal(final, round) && !this.storageBlock)
        this.dependencies.onRemoteAdvance();
      if (!round && this.store.bound) {
        if (this.hasPendingMoves) return void this.refresh();
        this.dependencies.onDetachedDrain?.();
      }
      return;
    }
    if (!this.store.dirty) return;
    this.persist();
    if (!this.store.dirty && !this.isCurrentBoard)
      this.dependencies.onDetachedDrain?.();
  }

  resetAfterConflict(
    remote: MoveDeliveryState & { gameVariant?: string },
    correctedVariant?: string,
  ): void {
    if (!this.isConflicted || this.waitingForResult || !validState(remote))
      return;
    if (
      !matchesBaseline(
        remote,
        this.moves.confirmed,
        !!correctedVariant && !!this.rejectedBaseline?.variant,
      )
    )
      this.baselineConflict();
    if (this.hasPendingMoves) this.archiveUndelivered("conflict");
    this.cancelDelivery();
    this.confirmAll(remote, correctedVariant || remote.gameVariant);
  }

  pause(
    reason:
      | typeof MOVE_AUTH_CHANGED
      | typeof SNAPSHOT_UNAVAILABLE
      | typeof INVITE_NOT_FOUND = MOVE_AUTH_CHANGED,
  ): void {
    const error = new MoveDeliveryError(reason);
    if (this.admissionError) return this.rejectBarriers(error);
    if (reason !== MOVE_AUTH_CHANGED) this.admissionError = error;
    this.cancelDelivery();
    this.stop(error);
  }

  async refresh(): Promise<void> {
    if (!this.dependencies.isAuthorized()) {
      this.pause();
      return;
    }
    if (this.admissionError || !this.prepareAction()) return;
    return this.reconcileFromServer("refresh");
  }

  private incompleteDetachedRead(): void {
    if (++this.incompleteDetachedReads >= MAX_INCOMPLETE_DETACHED_READS)
      this.pause(SNAPSHOT_UNAVAILABLE);
  }

  private applyDetachedRead(
    result: DetachedMatchRead | undefined,
    readRevision: number,
  ): MoveDeliveryState | null {
    if (result?.kind === "retry") {
      if (result.retryAfterMs) {
        this.retryAt = this.now() + result.retryAfterMs;
        this.clearRetryTimer();
      }
      if (this.needsPair) this.incompleteDetachedRead();
      return null;
    }
    if (readRevision !== this.confirmationRevision) return null;
    if (result?.kind === "missing" || result?.kind === "unavailable") {
      this.pause(
        result.kind === "missing" ? INVITE_NOT_FOUND : SNAPSHOT_UNAVAILABLE,
      );
      return null;
    }
    const snapshot = result?.snapshot;
    if (!snapshot || !matchesRoundPlayers(snapshot, this)) {
      this.incompleteDetachedRead();
      return null;
    }
    const actor = this.actorIn(snapshot);
    const retained = result.retained;
    const state = retained && {
      retained,
      observedRevision: -1,
      progress: null,
      recovery: null,
    };
    const { decision, observedRevision } = resolveRound(
      snapshot,
      state,
      this,
      "detached",
    );
    if (!decision) {
      this.incompleteDetachedRead();
      return null;
    }
    if (actor && decision.kind === "play" && decision.game) {
      this.recordProgress(snapshot, decision.progress);
      return actor;
    }
    if (actor && decision.kind === "finish" && this.acceptResult(actor)) {
      this.recordProgress(snapshot, decision.progress);
      this.dependencies.onConfirmed?.(this, snapshot);
    } else {
      const observed = { ...snapshot, revision: observedRevision };
      if (decision.kind === "wait")
        this.waitForResult(observed, decision.recovery);
      else this.recordProgress(observed, "stale");
      this.incompleteDetachedRead();
    }
    return null;
  }

  private requireDetachedPair() {
    if (!this.resultCheckpoint || this.needsPair || this.isCurrentBoard)
      return false;
    this.waitForHistory();
    return true;
  }

  private async reconcileFromServer(
    reason: "refresh" | "retry" | "conflict" | "verify",
  ): Promise<void> {
    if (!this.needsSnapshotRead()) return;
    if (this.reading) return this.reading.task;
    this.requireDetachedPair();
    const detached = !this.isCurrentBoard;
    if (detached && this.needsVerification && this.retryAt > this.now())
      return this.scheduleRefresh();
    const controller = new AbortController();
    const { signal } = controller;
    const current = () => !signal.aborted && this.dependencies.isAuthorized();
    const verify = reason === "verify" && !this.needsPair;
    const deadline = verify
      ? this.now() + (this.dependencies.verificationWindowMs ?? 3500)
      : 0;
    let verified = false;
    const task = (async () => {
      do {
        const revision = this.confirmationRevision;
        try {
          const timeoutMs = verify
            ? Math.min(1200, deadline - this.now())
            : reason === "conflict"
              ? 1200
              : (this.dependencies.attemptTimeoutMs ?? 20000);
          let remote = this.needsPair
            ? null
            : await this.dependencies.read({ signal, timeoutMs });
          if (!current()) return;
          if (this.requireDetachedPair())
            return this.reconcileFromServer(verify ? "retry" : "refresh");
          if (!remote && !verify) {
            if (!this.needsVerification) this.conflict();
            if (this.isCurrentBoard) return this.dependencies.onRemoteAdvance();
            if (!this.hasPendingMoves) return;
            const result = await this.dependencies.readDetachedMatch?.(signal);
            if (!current() || this.isCurrentBoard || !this.hasPendingMoves)
              return;
            remote = this.applyDetachedRead(result, revision);
            if (!remote) return;
            verified = true;
          }
          if (remote) this.reconcile(remote, revision);
        } catch (error) {
          if (!current() || this.isConflicted) return;
          if (this.needsPair) {
            if (!this.isCurrentBoard) this.incompleteDetachedRead();
            return;
          }
          if (!verify && !requiresMoveSnapshot(this.retryError)) {
            if (reason === "conflict") this.backOff();
            else
              this.pauseForRetry(
                error instanceof Error ? error : new Error(String(error)),
              );
          }
        }
        if (
          !verify ||
          !this.hasPendingMoves ||
          revision !== this.confirmationRevision ||
          !current()
        )
          return;
        const delay = Math.min(350, deadline - this.now());
        if (delay > 0)
          await new Promise<void>((resolve) =>
            (this.dependencies.setTimer || setTimeout)(resolve, delay),
          );
        if (current() && this.requireDetachedPair())
          return this.reconcileFromServer("retry");
      } while (current() && this.hasPendingMoves && this.now() < deadline);
      if (current() && this.hasPendingMoves && !this.paused)
        this.pauseForRetry(new MoveDeliveryError(DELIVERY_UNAVAILABLE));
    })();
    this.reading = { controller, task };
    try {
      await task;
    } finally {
      if (this.reading?.controller === controller) this.reading = null;
      if (!signal.aborted) {
        if (this.needsVerification) this.scheduleRefresh();
        else if (reason === "refresh" && !this.paused) this.restart(verified);
        else if (reason === "retry" || verified || (verify && !this.paused))
          this.pump(verified);
      }
    }
  }

  private get needsVerification() {
    return this.needsPair || requiresMoveSnapshot(this.retryError);
  }

  flush(options?: { waitForReadmission?: boolean }): Promise<void> {
    if (this.admissionError && this.hasPendingMoves)
      return Promise.reject(this.admissionError);
    if (!this.prepareAction())
      return Promise.reject(new MoveDeliveryError(DELIVERY_UNAVAILABLE));
    return this.flushPrepared(options);
  }

  flushPrepared({ waitForReadmission = false } = {}): Promise<void> {
    if (this.isFinished)
      return Promise.reject(new MoveDeliveryError(MOVE_FINISHED));
    if (this.isConflicted) return Promise.reject(this.paused);
    if (!this.hasPendingMoves) return Promise.resolve();
    const target = this.latest;
    if (!this.dependencies.isAuthorized())
      return Promise.reject(new MoveDeliveryError(MOVE_AUTH_CHANGED));
    if (!this.isCurrentBoard && !this.needsPair) this.waitForHistory();
    if (this.needsPair) this.resumeDetachedRecovery();
    else if (this.paused && !this.suspended) this.resume();
    else this.pump();
    return new Promise<void>((resolve, reject) => {
      this.barriers.add({ target, waitForReadmission, resolve, reject });
    });
  }

  private now(): number {
    return (this.dependencies.now || Date.now)();
  }

  private confirmAll(
    position: MoveDeliveryState,
    variant = this.moves.variant,
    resetPair = false,
  ): void {
    this.transition({ type: "replace", position, variant, resetPair });
    this.settleConfirmation();
  }

  private confirm(position: MoveDeliveryState): boolean {
    try {
      if (!this.transition({ type: "ack", position })) return false;
    } catch {
      return this.conflict();
    }
    this.settleConfirmation();
    return true;
  }

  private settleConfirmation(): void {
    this.windowStartedAt = this.hasPendingMoves ? this.now() : null;
    this.failures = 0;
    if (!this.paused && !this.needsPair) {
      this.retryAt = 0;
      this.clearRetryTimer();
    }
    this.retireCoveredAttempts(this.moves.confirmed);
    this.dependencies.onConfirmed?.(this);
    this.persist();
    this.resolveBarriers();
    if (!this.hasPendingMoves && !this.isCurrentBoard)
      this.dependencies.onDetachedDrain?.();
  }

  private buildRequest() {
    const { confirmed, pending, latest, variant } = this.moves;
    const { inviteId, matchId, playerId } = this.scope;
    const base = countMoveHistory(confirmed.flatMovesString);
    const request: MoveBatch = {
      inviteId,
      matchId,
      playerId,
      confirmed,
      actions: pending
        .slice(0, MAX_MATCH_MOVE_PREVIOUS_STATES)
        .map(({ moveFen, fen }) => [moveFen, fen]),
      ...(variant && { gameVariant: variant }),
    };
    const { actions } = request;
    while (!moveBatchFits(request, base))
      actions.length = Math.floor(actions.length / 2);
    const target =
      actions.length === pending.length
        ? latest
        : {
            fen: actions.at(-1)![1],
            flatMovesString: moveBatchHistory(request),
          };
    return { request, target, count: base + actions.length };
  }

  private pump(detachedPairVerified = false): void {
    if (this.admissionError || this.suspended || this.reading) return;
    if (
      !this.store.bound &&
      this.hasPendingMoves &&
      this.dependencies.isOnline()
    ) {
      if (!this.prepareAction()) return;
      if (this.needsPair) return this.resumeDetachedRecovery();
    }
    if (!this.canEnqueue || this.retryError) return;
    if (!this.dependencies.isAuthorized()) {
      this.pause();
      return;
    }
    if (!this.hasPendingMoves) {
      this.windowStartedAt = null;
      this.clearRetryTimer();
      this.resolveBarriers();
      return;
    }
    if (!this.dependencies.isOnline() || this.attempts.size >= 2) return;
    this.windowStartedAt ??= this.now();
    const remaining =
      (this.dependencies.retryWindowMs ?? 60_000) -
      (this.now() - this.windowStartedAt);
    if (remaining <= 0) {
      if (detachedPairVerified)
        this.pauseForRetry(new MoveDeliveryError(DELIVERY_UNAVAILABLE));
      else void this.reconcileFromServer("verify");
      return;
    }
    const { request, target, count } = this.buildRequest();
    for (const attempt of this.attempts) if (attempt.count >= count) return;
    if (this.retryAt > this.now() && count <= this.lastAttemptCount) {
      this.schedule(Math.min(this.retryAt - this.now(), remaining), () =>
        this.pump(),
      );
      return;
    }
    if (
      this.resultCheckpoint &&
      !detachedPairVerified &&
      !this.isCurrentBoard
    ) {
      void this.reconcileFromServer("retry");
      return;
    }
    this.clearRetryTimer();
    this.lastAttemptCount = count;
    const attempt: Attempt = {
      players: this.moves.checkpoint,
      count,
      request,
      target,
      controller: new AbortController(),
    };
    this.attempts.add(attempt);
    void this.runAttempt(
      attempt,
      Math.min(remaining, this.dependencies.attemptTimeoutMs ?? 20_000),
    );
  }

  private acknowledge(attempt: Attempt, response: SubmitMoveResponse) {
    const superseded = response.outcome === "superseded";
    const position = superseded ? positionOf(response) : attempt.target;
    const end = this.dependencies.endStorage?.("refresh", attempt.players);
    this.checkStorage();
    const restored = this.attach();
    if (this.isFinished || this.isConflicted || this.waitingForResult) return;
    const wait =
      !restored ||
      this.pendingVerification ||
      (end === "unread" && !this.isCurrentBoard) ||
      (end === "closing" && this.needsPair);
    if (!wait || !this.moves.checkpoint) {
      if (!superseded) this.confirm(position);
      else if (!coversMovePosition(this.moves.confirmed, position))
        this.reconcile(position);
      return;
    }

    // The reply proves this prefix. Only a matching pair can release the close.
    this.transition({
      type: "deferAck",
      playerId: this.scope.playerId,
      moves: position.flatMovesString,
    });
    this.retireCoveredAttempts(position);
    this.persist("checkpoint");
    if (extendsHistory(this.latest, position)) this.cancelReads();
    if (!restored && this.isCurrentBoard) this.dependencies.onRemoteAdvance();
    else if (!this.reading) this.scheduleRefresh();
  }

  private async runAttempt(attempt: Attempt, timeoutMs: number): Promise<void> {
    let active = false;
    try {
      const response = await this.dependencies.submit(attempt.request, {
        signal: attempt.controller.signal,
        timeoutMs,
      });
      active = this.attempts.delete(attempt);
      if (!active || this.isConflicted) return;
      this.acknowledge(attempt, response);
    } catch (cause) {
      active ||= this.attempts.delete(attempt);
      if (
        !active ||
        coversMovePosition(this.moves.confirmed, attempt.target) ||
        this.isConflicted
      )
        return;
      if (!this.dependencies.isAuthorized()) return this.pause();
      if (attempt.controller.signal.aborted) return;
      const error = cause instanceof Error ? cause : new Error(String(cause));
      const outcome = moveOutcome(error);
      const end = this.dependencies.endStorage?.("refresh", attempt.players);
      this.checkStorage(outcome);
      if (outcome)
        return this.recordOutcome(attempt, error, outcome, end === "unread");
      if (
        errorCode(error) === "failed-precondition" &&
        error.message === "match-move-unpaired"
      ) {
        this.cancelDelivery();
        this.waitForHistory();
        if (this.isCurrentBoard) this.dependencies.onRemoteAdvance();
        else this.scheduleRefresh();
        return;
      }
      const canRetryMove = !this.paused && !this.needsPair;
      if (error.message === "authentication-changed") {
        if (canRetryMove) this.retryAt = 0;
        return;
      }
      if (error.message === "move-chain-conflict") {
        await this.reconcileFromServer("conflict");
      } else if (terminalError(cause)) {
        this.block(error);
      } else if (canRetryMove) {
        this.backOff();
        if (!this.isCurrentBoard && !this.store.bound) this.attach();
      }
    } finally {
      if (active) this.pump();
    }
  }

  private rememberRejection({ players, request, target }: Attempt) {
    if (this.store.bound || !players) return;
    const { hostPlayerId, guestPlayerId } = players;
    const base = request.confirmed;
    const rejected = (this.store.rejectedTargets ??= []);
    if (
      rejected.some(
        (prior) =>
          sameRoundPlayers(prior.players, players) &&
          sameState(prior.base, base) &&
          sameState(prior.target, target),
      )
    )
      return;
    rejected.push({ players: { hostPlayerId, guestPlayerId }, base, target });
  }

  private backOff(): void {
    this.failures++;
    this.retryAt = this.now() + Math.min(700 + this.failures * 350, 3000);
  }

  private conflict(): never {
    const error = new MoveDeliveryError(MOVE_CONFLICT);
    this.block(error);
    throw error;
  }

  private cancelDelivery(): void {
    this.retireAttempts();
    this.cancelReads();
  }

  private retireCoveredAttempts(position: MoveDeliveryState) {
    for (const attempt of this.attempts) {
      if (!coversMovePosition(position, attempt.target)) continue;
      this.attempts.delete(attempt);
      attempt.controller.abort();
    }
  }

  private retireAttempts(): void {
    this.clearRetryTimer();
    for (const attempt of this.attempts) attempt.controller.abort();
    this.attempts.clear();
  }

  private cancelReads() {
    this.reading?.controller.abort();
    this.reading = null;
  }

  private archiveUndelivered(
    reason: "conflict" | "finished" = "finished",
    record: StoredMoves | StoredMoves[] = this.stored(),
  ): void {
    this.store.archive(reason, record);
  }

  private recordOutcome(
    attempt: Attempt,
    error: Error,
    outcome: MoveOutcome,
    endUnread: boolean,
  ): void {
    const reason = outcome === "finished" ? null : outcome;
    const source = this.store.hasRecord ? "both" : "local";
    this.archiveUndelivered(reason ? "conflict" : "finished");
    this.cancelDelivery();
    if (reason) {
      this.rememberRejection(attempt);
      this.transition({ type: "reject", reason, error });
    } else this.transition({ type: "finish", undelivered: true });
    if (this.store.bound) this.persist();
    else this.bindStorage("outcome");
    if (endUnread && this.store.bound) this.releaseStorage();
    this.stop(error, reason ? source : undefined);
    if (!reason) this.dependencies.onRemoteAdvance();
    if (!this.isCurrentBoard) this.dependencies.onDetachedDrain?.();
  }

  private baselineConflict(): never {
    const error = new MoveDeliveryError(BASELINE_CONFLICT);
    this.pauseForRetry(error);
    throw error;
  }

  private block(error: Error) {
    this.transition({ type: "reject", error });
    this.stop(error, this.store.bound ? "both" : "local");
  }

  private stop(error: Error, source?: RejectedQueue): void {
    if (!source && !this.admissionError) this.retryError = error;
    this.clearRetryTimer();
    for (const attempt of this.attempts) attempt.controller.abort();
    this.rejectBarriers(error);
    if (source) this.dependencies.onRejected?.(source, this.moves.checkpoint);
    this.dependencies.onError(error, source ? "conflict" : "paused");
  }

  private rejectBarriers(error: Error): void {
    const exhausted =
      error instanceof MoveDeliveryError &&
      error.code === SNAPSHOT_UNAVAILABLE &&
      this.incompleteDetachedReads >= MAX_INCOMPLETE_DETACHED_READS;
    for (const barrier of this.barriers) {
      if (exhausted && barrier.waitForReadmission) continue;
      this.barriers.delete(barrier);
      barrier.reject(error);
    }
  }

  private pauseForRetry(error: Error): void {
    this.retryError = error;
    this.clearRetryTimer();
    for (const attempt of this.attempts) attempt.controller.abort();
    this.dependencies.onError(error, "paused");
    this.scheduleRefresh();
  }

  private get isCurrentBoard(): boolean {
    return this.dependencies.isCurrentBoard?.() ?? true;
  }

  private needsSnapshotRead(): boolean {
    return (
      !this.suspended &&
      !this.admissionError &&
      (this.needsPair
        ? this.hasPendingMoves &&
          !this.isCurrentBoard &&
          this.dependencies.isOnline() &&
          this.dependencies.isAuthorized()
        : this.hasPendingMoves || this.isCurrentBoard)
    );
  }

  private scheduleRefresh() {
    if (!this.needsSnapshotRead()) return;
    const delay = Math.max(
      this.dependencies.recoveryDelayMs ?? 15000,
      this.retryAt - this.now(),
    );
    this.schedule(delay, () => void this.refresh());
  }

  private schedule(delay: number, run: () => void) {
    if (this.timer !== null) return;
    this.timer = (this.dependencies.setTimer || setTimeout)(
      () => {
        this.timer = null;
        run();
      },
      Math.min(delay, 2147483647),
    );
  }

  private resolveBarriers(): void {
    for (const barrier of this.barriers) {
      if (coversMovePosition(this.moves.confirmed, barrier.target)) {
        this.barriers.delete(barrier);
        barrier.resolve();
      }
    }
  }

  private clearRetryTimer(): void {
    if (this.timer !== null) {
      (this.dependencies.clearTimer || clearTimeout)(this.timer);
      this.timer = null;
    }
  }

  private journalState(): InMemoryJournal {
    return {
      confirmed: this.moves.confirmed,
      pending: this.moves.pending,
      rejected:
        this.rejection ??
        (this.moves.requirement?.kind === "pair" ? "invalid" : undefined),
      checkpoint: this.moves.checkpoint,
      finished: this.isFinished,
    };
  }

  private restoreOutcome(
    stored: StoredMoves,
    checkpoint: StoredMoves["checkpoint"],
    outcome?: MoveOutcome,
  ): StoredMoves {
    if (outcome === "finished")
      return { ...stored, pending: [], finished: true };
    if (outcome) return { ...stored, pending: [], rejected: outcome };
    const rejected =
      checkpoint &&
      this.rejectedTargets?.some(
        ({ players, base, target }) =>
          sameRoundPlayers(players, checkpoint) &&
          (sameState(stored.confirmed, base) || pendingCountAt(stored, base)) &&
          pendingCountAt(stored, target),
      );
    return rejected ? { ...stored, pending: [] } : stored;
  }

  private bindStorage(
    origin: JournalSource,
    observedRevision = 0,
    read?: JournalRead,
  ): boolean {
    if (this.store.bound) return true;
    const result = read ?? this.store.read(this.dependencies);
    const end = this.dependencies.endStorage?.("cached");
    if (!result) {
      if (
        this.storageWait === "pair" ||
        (!this.storageWait && end === "closing")
      )
        this.storageWait = "moves";
      return !this.storageWait;
    }
    if (!result.storage || (end === "unread" && origin !== "outcome")) {
      this.storageWait = result.stored?.finished
        ? "finish"
        : result.stored || this.keepJournal || this.isConflicted
          ? "moves"
          : "end";
      if (this.hasPendingMoves) this.requirePairForEnd();
      return false;
    }
    this.storageWait = null;
    const { stored, checkpoint } = result;
    if (!stored) {
      this.store.bind(result);
      if (this.keepJournal) this.persist();
      return true;
    }
    // A cached position predating a live send cannot resolve competing queues.
    const snapshot =
      typeof origin === "object" &&
      !(
        this.attempts.size &&
        origin.revision === this.moves.checkpoint?.revision
      )
        ? origin
        : undefined;
    const live = origin === "initial" ? null : this.journalState();
    const saved = this.restoreOutcome(stored, checkpoint, result.outcome);
    const plan =
      snapshot && snapshot.revision < observedRevision
        ? "wait"
        : reconcileJournal(live, saved, checkpoint, snapshot);
    if (plan === "wait") {
      this.storageWait = "pair";
      this.requirePairForEnd();
      return false;
    }

    this.store.bind(result);
    if (saved !== stored)
      this.archiveUndelivered(saved.finished ? "finished" : "conflict", stored);
    if (
      !saved.finished &&
      (saved !== stored || stored.rejected) &&
      plan !== "superseded"
    )
      this.dependencies.onRejected?.("stored", checkpoint ?? null);
    if (plan === "superseded") {
      if (saved.pending.length) this.archiveUndelivered("conflict", saved);
      const actor = snapshot && this.actorIn(snapshot);
      if (actor && !this.lastProgress && !this.hasPendingMoves)
        this.replacePosition(actor, actor.gameVariant, true);
      else this.persist();
      return true;
    }
    this.applyJournal(plan, saved, origin);
    if (saved !== stored || (live && (!stored.finished || live.finished))) {
      if (!this.pendingVerification) this.persist();
      else if (live?.checkpoint?.recovery || live?.rejected)
        this.persist("checkpoint");
    }
    return true;
  }

  private applyJournal(
    plan: InMemoryJournal,
    stored: StoredMoves,
    origin: JournalSource,
  ) {
    const initial = origin === "initial";
    const { confirmed, pending, finished, rejected } = plan;
    const changed =
      !initial &&
      (confirmed !== this.moves.confirmed || pending !== this.moves.pending);
    const target = changed ? positionAfter(confirmed, pending) : null;
    const displaced =
      target &&
      this.hasPendingMoves &&
      !coversMovePosition(target, this.latest);
    const displacedSaved =
      target &&
      stored.pending.length &&
      !coversMovePosition(
        target,
        positionAfter(stored.confirmed, stored.pending),
      );
    if (displaced && displacedSaved)
      this.archiveUndelivered("conflict", [this.stored(), stored]);
    else if (displaced) this.archiveUndelivered("conflict");
    else if (displacedSaved) this.archiveUndelivered("conflict", stored);
    const cancel =
      !initial &&
      !!(stored.rejected || finished || displaced) &&
      (this.hasPendingMoves || this.barriers.size > 0);
    if (
      !initial &&
      (rejected || finished || changed) &&
      (cancel || plan.checkpoint?.recovery || !this.attempts.size)
    ) {
      // Keep the detached read that supplied this snapshot alive through its restart.
      if (typeof origin === "object" && !this.isCurrentBoard)
        this.retireAttempts();
      else this.cancelDelivery();
    }
    const previous = this.moves.checkpoint;
    this.transition({ type: "restore", plan, stored, initial });
    if (cancel) {
      this.rejectBarriers(
        new MoveDeliveryError(
          this.isFinished && !this.needsResultCheck
            ? MOVE_FINISHED
            : MOVE_CONFLICT,
        ),
      );
      this.dependencies.onRejected?.("local", previous);
    } else if (target && this.barriers.size) {
      for (const barrier of this.barriers) barrier.target = target;
    }
  }

  private persist(mode: "full" | "checkpoint" = "full"): void {
    if (this.awaitingJournal) return;
    this.store.save(
      this.stored(false),
      this.savedCheckpoint,
      mode,
      this.pendingVerification?.stored,
    );
  }

  private stored(inline = this.store.inline): StoredMoves {
    const checkpoint = inline && this.savedCheckpoint;
    return {
      version: 1,
      scope: this.scope,
      confirmed: this.moves.confirmed,
      pending: this.moves.pending,
      ...(this.moves.variant ? { gameVariant: this.moves.variant } : {}),
      ...(this.isFinished ? { finished: true } : {}),
      ...(this.rejection && { rejected: this.rejection }),
      ...(checkpoint && { checkpoint }),
    };
  }

  private reportStorageError(error: unknown): void {
    if (this.storageFailureReported) return;
    this.storageFailureReported = true;
    this.dependencies.onError(
      error instanceof Error ? error : new Error(String(error)),
      "storage",
    );
  }
}
