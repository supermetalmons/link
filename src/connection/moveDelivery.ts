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
  readMoveJournal,
  type JournalRead,
  sameState,
  validState,
  type MoveDeliveryScope,
  type MoveDeliveryState,
  type MoveDeliveryStorage,
  type ResultCheckpoint,
  type RoundRecovery,
  type StoredMoves,
} from "./moveJournal.ts";
import {
  countMoveHistory,
  isMoveHistoryPrefix,
  MAX_MATCH_MOVE_PREVIOUS_STATES,
  MAX_MATCH_MOVE_REQUEST_BYTES,
  type MovePreviousState,
  type SubmitMoveRequest,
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

export type MoveDeliveryRequest = Omit<SubmitMoveRequest, "previousStates"> & {
  previousStates: [MovePreviousState, ...MovePreviousState[]];
};

type Timer = ReturnType<typeof setTimeout> | number;
type JournalSource = "initial" | "attach" | MatchSyncSnapshot;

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

type MoveDeliveryDependencies = {
  readonly endStorage?: "unread" | "closing" | "ready";
  storage: MoveDeliveryStorage | null;
  rejectedTargets?: RejectedMove[] | undefined;
  isAuthorized: () => boolean;
  isCurrentBoard?: () => boolean;
  isOnline: () => boolean;
  submit: (
    request: MoveDeliveryRequest,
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
  onRejected?: (source: "live" | "stored") => void;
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
  request: MoveDeliveryRequest;
  target: MoveDeliveryState;
  controller: AbortController;
  generation: number;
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

function rejectionReason(error: Error): StoredMoves["rejected"] {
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
  private generation = 0;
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

  private get permission() {
    if (this.admissionError) return "readmission";
    if (this.isFinished || this.isConflicted) return "blocked";
    if (this.needsPair) return "pair";
    if (this.storageWait) return "journal";
    return requiresMoveSnapshot(this.retryError) ? "snapshot" : "ready";
  }

  get canEnqueue(): boolean {
    return this.permission === "ready";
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
    if (this.keepJournal || this.store.dirty) this.retireGeneration();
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
      this.dependencies.onRejected?.("live");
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

  get waitingForResult(): boolean {
    return !!this.resultCheckpoint?.recovery;
  }

  get needsPair() {
    return (
      this.waitingForResult ||
      (this.hasPendingMoves && this.moves.requirement?.kind === "pair")
    );
  }

  requirePairForEnd() {
    if (!this.hasPendingMoves) return;
    if (this.attempts.size) this.retireGeneration();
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
      this.retireGeneration();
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
    if (this.needsPair && this.dependencies.isAuthorized()) void this.refresh();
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
    this.retireGeneration();
    const undelivered =
      this.hasPendingMoves && !coversMovePosition(remote, this.latest);
    if (undelivered) this.archiveUndelivered();
    this.transition({ type: "finish", position: remote, undelivered });
    this.settleConfirmation();
    if (undelivered) this.rejectBarriers(new MoveDeliveryError(MOVE_FINISHED));
    return true;
  }

  prepareAction(): boolean {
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
      this.retireGeneration();
      this.confirmAll(remote);
      return advancesDisplay;
    }
    if (sameState(this.moves.confirmed, remote)) return !this.hasPendingMoves;
    if (!extendsHistory(remote, this.latest)) return false;
    this.retireGeneration();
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
    if (!this.dependencies.isAuthorized()) return;
    switch (this.permission) {
      case "pair":
        return this.resumeDetachedRecovery();
      case "snapshot":
        return this.scheduleRefresh();
      case "ready":
      case "journal":
        break;
      default:
        return;
    }
    this.retryError = null;
    this.windowStartedAt = null;
    this.retryAt = 0;
    this.failures = 0;
    this.clearRetryTimer();
    this.pump(detachedPairVerified);
  }

  suspend(): void {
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
    this.retireGeneration();
    return true;
  }

  wake(round?: RoundState) {
    if (this.hasPendingMoves) return void this.refresh();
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
    this.retireGeneration();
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
    this.retireGeneration();
    this.stop(error, false);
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

  flush({ waitForReadmission = false } = {}): Promise<void> {
    if (this.admissionError && this.hasPendingMoves)
      return Promise.reject(this.admissionError);
    if (!this.prepareAction())
      return Promise.reject(new MoveDeliveryError(DELIVERY_UNAVAILABLE));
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
    for (const attempt of this.attempts) {
      if (!coversMovePosition(this.moves.confirmed, attempt.target)) continue;
      this.attempts.delete(attempt);
      attempt.controller.abort();
    }
    this.dependencies.onConfirmed?.(this);
    this.persist();
    this.resolveBarriers();
    if (!this.hasPendingMoves && !this.isCurrentBoard)
      this.dependencies.onDetachedDrain?.();
  }

  private buildRequest(): MoveDeliveryRequest {
    const { confirmed, pending, latest, variant } = this.moves;
    const { inviteId, matchId, playerId } = this.scope;
    const base = countMoveHistory(confirmed.flatMovesString);
    let count = Math.min(pending.length, MAX_MATCH_MOVE_PREVIOUS_STATES);
    while (count) {
      const target =
        count === pending.length
          ? latest
          : positionAfter(confirmed, pending.slice(0, count));
      const request: MoveDeliveryRequest = {
        inviteId,
        matchId,
        playerId,
        ...target,
        previousFlatMovesString: confirmed.flatMovesString,
        previousStates: [{ moveCount: base, fen: confirmed.fen }],
        ...(variant && { gameVariant: variant }),
      };
      for (let i = 1; i < count; i++)
        request.previousStates.push({
          moveCount: base + i,
          fen: pending[i - 1]!.fen,
        });
      // One bounded action always fits. The transport validates every request before sending.
      if (
        count === 1 ||
        new TextEncoder().encode(JSON.stringify(request)).length <=
          MAX_MATCH_MOVE_REQUEST_BYTES
      )
        return request;
      count = Math.floor(count / 2);
    }
    throw new MoveDeliveryError("move-batch-too-large");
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
    let request: MoveDeliveryRequest;
    try {
      request = this.buildRequest();
    } catch (error) {
      this.stop(error as Error, true);
      return;
    }
    const count =
      request.previousStates[0].moveCount + request.previousStates.length;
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
      target: { fen: request.fen, flatMovesString: request.flatMovesString },
      controller: new AbortController(),
      generation: this.generation,
    };
    this.attempts.add(attempt);
    void this.runAttempt(
      attempt,
      Math.min(remaining, this.dependencies.attemptTimeoutMs ?? 20_000),
    );
  }

  private async runAttempt(attempt: Attempt, timeoutMs: number): Promise<void> {
    let active = false;
    try {
      const response = await this.dependencies.submit(attempt.request, {
        signal: attempt.controller.signal,
        timeoutMs,
      });
      active = this.attempts.delete(attempt);
      if (
        !active ||
        this.isConflicted ||
        attempt.generation !== this.generation
      )
        return;
      if (response.outcome === "superseded") {
        const remote = {
          fen: response.fen,
          flatMovesString: response.flatMovesString,
        };
        if (!coversMovePosition(this.moves.confirmed, remote))
          this.reconcile(remote);
      } else {
        this.confirm(attempt.target);
      }
    } catch (error) {
      active ||= this.attempts.delete(attempt);
      if (
        !active ||
        coversMovePosition(this.moves.confirmed, attempt.target) ||
        this.isConflicted ||
        attempt.generation !== this.generation
      )
        return;
      if (!this.dependencies.isAuthorized()) {
        this.pause();
        return;
      }
      if (attempt.controller.signal.aborted) return;
      if (error instanceof Error && error.message === MOVE_FINISHED) {
        this.finish(error);
        return;
      }
      if (
        error instanceof Error &&
        errorCode(error) === "failed-precondition" &&
        error.message === "match-move-unpaired"
      ) {
        this.retireGeneration();
        this.waitForHistory();
        if (this.isCurrentBoard) this.dependencies.onRemoteAdvance();
        else this.scheduleRefresh();
        return;
      }
      const reason = error instanceof Error && rejectionReason(error);
      if (reason) {
        this.archiveUndelivered("conflict");
        this.retireGeneration();
        this.rememberRejection(attempt);
        this.transition({ type: "reject", reason, error });
        this.persist();
        this.stop(error, true);
        if (!this.isCurrentBoard) this.dependencies.onDetachedDrain?.();
        return;
      }
      const canRetryMove = !this.paused && !this.needsPair;
      if (
        error instanceof Error &&
        error.message === "authentication-changed"
      ) {
        if (canRetryMove) this.retryAt = 0;
        return;
      }
      if (error instanceof Error && error.message === "move-chain-conflict") {
        await this.reconcileFromServer("conflict");
      } else if (terminalError(error)) {
        this.stop(
          error instanceof Error ? error : new Error(String(error)),
          true,
        );
      } else if (canRetryMove) {
        this.backOff();
      }
    } finally {
      if (active) this.pump();
    }
  }

  private rememberRejection({ players, request, target }: Attempt) {
    if (this.store.bound || !players) return;
    const { hostPlayerId, guestPlayerId } = players;
    const base = {
      fen: request.previousStates[0].fen,
      flatMovesString: request.previousFlatMovesString,
    };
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
    this.stop(error, true);
    throw error;
  }

  private retireGeneration(): void {
    this.retireAttempts();
    this.cancelReads();
  }

  private retireAttempts(): void {
    this.generation++;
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

  private finish(error: Error): void {
    this.archiveUndelivered();
    this.retireGeneration();
    this.transition({ type: "finish", undelivered: true });
    this.persist();
    this.stop(error, false);
    this.dependencies.onRemoteAdvance();
    if (!this.isCurrentBoard) this.dependencies.onDetachedDrain?.();
  }

  private baselineConflict(): never {
    const error = new MoveDeliveryError(BASELINE_CONFLICT);
    this.pauseForRetry(error);
    throw error;
  }

  private stop(error: Error, conflict: boolean): void {
    if (conflict) {
      if (!this.isConflicted) this.transition({ type: "reject", error });
    } else if (!this.admissionError) this.retryError = error;
    this.clearRetryTimer();
    for (const attempt of this.attempts) attempt.controller.abort();
    this.rejectBarriers(error);
    if (conflict) this.dependencies.onRejected?.("live");
    this.dependencies.onError(error, conflict ? "conflict" : "paused");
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

  private bindStorage(
    origin: JournalSource,
    observedRevision = 0,
    read?: JournalRead,
  ): boolean {
    if (this.store.bound) return true;
    const result = read ?? this.store.read(this.dependencies);
    const end = this.dependencies.endStorage;
    if (!result) {
      if (
        this.storageWait === "pair" ||
        (!this.storageWait && end === "closing")
      )
        this.storageWait = "moves";
      return !this.storageWait;
    }
    if (!result.storage || end === "unread") {
      this.storageWait = result.stored?.finished
        ? "finish"
        : result.stored || this.keepJournal || this.isConflicted
          ? "moves"
          : "end";
      if (this.hasPendingMoves) this.requirePairForEnd();
      return false;
    }
    this.storageWait = null;
    const { storage, stored, checkpoint } = result;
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
    const saved =
      checkpoint &&
      this.rejectedTargets?.some(
        ({ players, base, target }) =>
          sameRoundPlayers(players, checkpoint) &&
          (sameState(stored.confirmed, base) || pendingCountAt(stored, base)) &&
          pendingCountAt(stored, target),
      )
        ? { ...stored, pending: [] }
        : stored;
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
    if (saved !== stored) {
      this.archiveUndelivered("conflict", stored);
      if (plan !== "superseded") this.dependencies.onRejected?.("stored");
    }
    if (plan === "superseded") {
      if (saved.pending.length) this.archiveUndelivered("conflict", saved);
      const actor = snapshot && this.actorIn(snapshot);
      if (actor && !this.lastProgress && !this.hasPendingMoves)
        this.replacePosition(actor, actor.gameVariant, true);
      else this.persist();
      return true;
    }
    this.applyJournal(plan, saved, origin);
    if (
      saved !== stored ||
      (live && storage && (!stored.finished || live.finished))
    ) {
      if (!this.pendingVerification) this.persist();
      else if (
        live?.checkpoint?.recovery ||
        (live?.rejected && !checkpoint?.awaitingHistory)
      )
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
    if (!initial && (rejected || finished || changed)) {
      // Keep the detached read that supplied this snapshot alive through its restart.
      if (typeof origin === "object" && !this.isCurrentBoard)
        this.retireAttempts();
      else this.retireGeneration();
    }
    this.transition({ type: "restore", plan, stored, initial });
    if (cancel) {
      this.rejectBarriers(
        new MoveDeliveryError(
          this.isFinished && !this.needsResultCheck
            ? MOVE_FINISHED
            : MOVE_CONFLICT,
        ),
      );
      this.dependencies.onRejected?.("live");
    } else if (target && this.barriers.size) {
      for (const barrier of this.barriers) barrier.target = target;
    }
  }

  private persist(mode: "full" | "checkpoint" = "full"): void {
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
