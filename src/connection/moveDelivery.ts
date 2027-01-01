import {
  createMoveReader,
  type MoveReadDependencies,
  type DetachedPair,
  type MoveTimer,
} from "./moveReader.ts";
import {
  savedCheckpoint,
  storedMoves,
  type JournalSource,
  type RejectedQueue,
  type EndStorage,
} from "./moveStorage.ts";
import {
  keepJournal,
  rejectionOf,
  type VerifiedProgress,
} from "./moveState.ts";
import {
  initialDelivery,
  canEnqueue,
  needsPair,
  waitingForResult,
  pauseError,
  checkMoveBaseline,
  resultCheckpoint,
  type DeliveryState,
} from "./moveDeliveryState.ts";
import {
  reduceDelivery,
  type DeliveryEvent,
  type DeliveryEffect,
  type Submission,
} from "./moveMachine.ts";
import {
  classifySubmissionFailure,
  SNAPSHOT_BEHIND,
  DELIVERY_UNAVAILABLE,
  MOVE_CONFLICT,
  MOVE_FINISHED,
  MOVE_AUTH_CHANGED,
  SNAPSHOT_UNAVAILABLE,
  BASELINE_CONFLICT,
  INVITE_NOT_FOUND,
  MoveDeliveryError,
  type MoveOutcome,
} from "./moveFailure.ts";
import {
  coversMovePosition,
  extendsHistory,
  moveDeliveryStorageKey,
  MoveJournalStore,
  type RejectedMove,
  readMoveJournal,
  type JournalRead,
  sameState,
  validState,
  type MoveDeliveryScope,
  type MoveDeliveryState,
  type MoveDeliveryStorage,
  type ResultCheckpoint,
  type RoundRecovery,
} from "./moveJournal.ts";
import {
  isMoveHistoryPrefix,
  type MoveBatch,
  type SubmitMoveResponse,
} from "@mons/shared/game-sessions";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import { hasVerifiedMatchPositions } from "../game/historicalMatchModels.ts";
import { gameModelFromFen } from "../game/gameVariants.ts";
import {
  resolveRound,
  type AcceptedRound,
  matchesBaseline,
  matchesResultScope,
  matchesRoundPlayers,
  sameRoundPlayers,
  verifiesReplacementPair,
  type RoundState,
} from "./roundReconciliation.ts";

export {
  moveDeliveryStorageKey,
  MoveDeliveryError,
  type MoveDeliveryScope,
  type MoveDeliveryState,
  type MoveDeliveryStorage,
};

export type { RejectedQueue };

type MoveDeliveryDependencies = MoveReadDependencies & {
  endStorage?: (
    mode: "cached" | "refresh",
    players?: RejectedMove["players"] | null,
  ) => EndStorage;
  storage: MoveDeliveryStorage | null;
  rejectedTargets?: RejectedMove[] | undefined;
  submit: (
    request: MoveBatch,
    options: { signal: AbortSignal; timeoutMs: number },
  ) => Promise<SubmitMoveResponse>;
  onError: (error: Error, kind: "storage" | "paused" | "conflict") => void;
  onStorageBlocked?: (block: NonNullable<MoveDelivery["storageBlock"]>) => void;
  onPendingMovesRestored?: (delivery: MoveDelivery) => void;
  onConfirmed?: (delivery: MoveDelivery, final?: MatchSyncSnapshot) => void;
  onDetachedDrain?: () => void;
  onRejected?: (
    source: RejectedQueue,
    players: RejectedMove["players"] | null,
  ) => void;
  retryWindowMs?: number;
  recoveryDelayMs?: number;
};

type Attempt = Submission & {
  players: RejectedMove["players"] | null;
  controller: AbortController;
};

type Barrier = {
  target: MoveDeliveryState;
  waitForReadmission: boolean;
  resolve: () => void;
  reject: (error: Error) => void;
};

export class MoveDelivery {
  readonly scope: MoveDeliveryScope;
  private state: DeliveryState;
  private readonly dependencies: MoveDeliveryDependencies;
  private readonly store: MoveJournalStore;
  private readonly attempts = new Set<Attempt>();
  private readonly barriers = new Set<Barrier>();
  private timer: MoveTimer | null = null;
  private readonly reader: ReturnType<typeof createMoveReader>;
  private storageFailureReported = false;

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
    this.state = initialDelivery(initial, initial.gameVariant || undefined);
    this.reader = createMoveReader(dependencies, {
      state: () => this.state,
      transition: (event) => this.transition(event),
      waitForHistory: () => this.waitForHistory(),
      scheduleRefresh: () => this.scheduleRefresh(),
      conflict: () => this.conflict(),
      reconcile: (position, revision) => this.reconcile(position, revision),
      acceptPair: (pair) => this.applyDetachedRead(pair),
    });
    this.bindStorage("initial", 0, restored);
  }

  private get moves() {
    return this.state.moves;
  }

  private get admissionError() {
    return this.state.admission.kind === "required"
      ? this.state.admission.error
      : null;
  }

  private transition(event: DeliveryEvent) {
    const { state, effects, error } = reduceDelivery(this.state, event);
    this.state = state;
    let read: Promise<void> | undefined;
    for (const effect of effects) {
      if (effect.type === "read") read = this.reader.read(effect.reason);
      else this.applyEffect(effect);
    }
    if (error) throw error;
    return read;
  }

  private applyEffect(effect: Exclude<DeliveryEffect, { type: "read" }>): void {
    switch (effect.type) {
      case "cancelTimer":
        return this.clearRetryTimer();
      case "cancelRead":
        return this.reader.cancel();
      case "cancelDelivery":
        return this.cancelDelivery();
      case "abortRequests":
        this.clearRetryTimer();
        for (const attempt of this.attempts) attempt.controller.abort();
        return;
      case "scheduleRefresh":
        return this.scheduleRefresh();
      case "resumePair":
        return this.resumeDetachedRecovery();
      case "remoteAdvance":
        return this.dependencies.onRemoteAdvance();
      case "drainDetached":
        if (!this.isCurrentBoard) this.dependencies.onDetachedDrain?.();
        return;
      case "attach":
        this.attach();
        return;
      case "pump":
        return this.pump(effect.verifiedPair);
      case "retryLater":
        return this.schedule(effect.delay, () => this.pump());
      case "submit": {
        const attempt = {
          ...effect.batch,
          players: this.moves.checkpoint,
          controller: new AbortController(),
        };
        this.attempts.add(attempt);
        void this.runAttempt(attempt, effect.timeoutMs);
        return;
      }
      case "notifyConfirmed":
        return this.dependencies.onConfirmed?.(this);
      case "retireCovered":
        return this.retireCoveredAttempts(effect.position);
      case "resume":
        return this.resume();
      case "resolveBarriers":
        return this.resolveBarriers();
      case "bind":
        return this.store.bind(effect.read);
      case "retireAttempts":
        return this.retireAttempts();
      case "rejectMoves":
        return this.dependencies.onRejected?.(effect.source, effect.checkpoint);
      case "retarget":
        for (const barrier of this.barriers) barrier.target = effect.target;
        return;
      case "save":
        return this.persist();
      case "archive": {
        if (!effect.local)
          return this.store.archive(effect.reason, effect.stored);
        const record = storedMoves(this.scope, effect.local, this.store.inline);
        return this.store.archive(
          effect.reason,
          effect.stored ? [record, effect.stored] : record,
        );
      }
      case "rememberRejection":
        return this.rememberRejection(effect.rejected);
      case "saveOutcome":
        if (this.store.bound) this.persist();
        else this.bindStorage("outcome");
        if (effect.endUnread && this.store.bound) this.releaseStorage();
        return;
      case "saveCheckpoint":
        return this.persist("checkpoint");
      case "rejectBarriers":
        return this.rejectBarriers(effect.error, effect.preserveReadmission);
      case "report":
        if (effect.source)
          this.dependencies.onRejected?.(effect.source, this.moves.checkpoint);
        return this.dependencies.onError(
          effect.error,
          effect.source ? "conflict" : "paused",
        );
      default: {
        const unreachable: never = effect;
        throw new Error(`Unknown move effect ${unreachable}`);
      }
    }
  }

  private get pendingVerification() {
    const requirement = this.moves.requirement;
    return requirement?.kind === "pair" ? requirement.held : undefined;
  }

  private get paused() {
    return pauseError(this.state);
  }

  get hasPendingMoves(): boolean {
    return this.moves.pending.length > 0;
  }

  get hasStoredJournal() {
    return this.store.hasRecord || !!this.state.storageWait;
  }

  get storageBlock() {
    return this.state.storageWait === "pair" ? null : this.state.storageWait;
  }

  get needsStorageRead() {
    return !!this.state.storageWait;
  }

  private get awaitingJournal() {
    return !!this.state.storageWait && this.state.storageWait !== "end";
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
    this.transition({
      type: "replace",
      reason: "legacy",
      position: actor,
      variant: actor.gameVariant,
    });
    return true;
  }

  get isConflicted(): boolean {
    return this.moves.requirement?.kind === "conflict";
  }

  private get rejection() {
    return rejectionOf(this.moves);
  }

  private get keepJournal() {
    return keepJournal(this.moves);
  }

  get awaitingCorrection() {
    return !!this.state.storageWait || !!this.rejectedBaseline?.invalid;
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

  get canEnqueue(): boolean {
    return canEnqueue(this.state);
  }

  get confirmationVersion(): number {
    return this.state.confirmationVersion;
  }

  get latest(): MoveDeliveryState {
    return this.moves.latest;
  }

  get confirmedMoves() {
    return this.moves.confirmed.flatMovesString;
  }

  get confirmedVariant() {
    return gameModelFromFen(this.moves.confirmed.fen)?.variant;
  }

  adoptCorrection(snapshot: MatchSyncSnapshot, variant: string) {
    const actor = this.actorIn(snapshot);
    if (!actor || sameState(actor, this.moves.confirmed)) return;
    if (actor.flatMovesString || this.latest.flatMovesString) {
      const previous = this.confirmedVariant;
      if (!previous || previous === variant) return;
    }
    this.cancelDelivery();
    this.transition({
      type: "replace",
      reason: "pair",
      position: actor,
      variant,
      resetPair: false,
    });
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
    return resultCheckpoint(this.moves);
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
    this.transition({
      type: "replace",
      reason: "pair",
      position: actor,
      variant: actor.gameVariant,
      resetPair: true,
    });
    return true;
  }

  admit() {
    this.transition({ type: "admit" });
  }

  attach() {
    return this.bindStorage("attach");
  }

  private checkStorage(outcome?: MoveOutcome) {
    if (!this.store.revalidate(outcome)) this.releaseStorage();
  }

  private releaseStorage() {
    this.store.unbind();
    this.transition({ type: "storageChanged" });
  }

  get waitingForResult() {
    return waitingForResult(this.state);
  }

  get needsPair() {
    return needsPair(this.state);
  }

  verifyBeforeClose() {
    this.transition({ type: "verify" });
  }

  requirePairForEnd() {
    this.transition({ type: "holdForEnd", sending: this.attempts.size > 0 });
  }

  waitForHistory(snapshot?: MatchSyncSnapshot) {
    if (!snapshot) {
      this.transition({ type: "waitForHistory" });
      return;
    }
    if (this.hasPendingMoves) {
      this.clearRetryTimer();
      this.reader.cancel();
    }
    this.recordProgress(snapshot, "stale");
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
    this.transition({
      type: "progress",
      snapshot,
      ...(progress && { progress }),
      actor: this.actorIn(snapshot),
      recorded: this.store.hasRecord,
    });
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
    this.transition({ type: "waitForResult", snapshot, recovery });
  }

  resumeDetachedRecovery(): void {
    if (this.needsPair && this.reader.canRead()) void this.refresh();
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
    this.transition({ type: "finish", position: remote });
    return true;
  }

  prepareAction(): boolean {
    this.checkStorage();
    if (this.store.bound) return true;
    const retryingJournal = this.state.storageWait;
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
    this.transition({
      type: "queue",
      move: { moveFen, fen },
      prepared: this.prepareAction(),
    });
    return this.latest;
  }

  acceptLiveAdvance(
    displayed: MoveDeliveryState,
    remote: MoveDeliveryState,
  ): boolean {
    const advancesDisplay = extendsHistory(remote, displayed);
    const confirmsPosition =
      this.state.pause?.kind === "snapshot" &&
      this.state.pause.error.code === SNAPSHOT_BEHIND &&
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
    if (!confirmsPosition) {
      if (sameState(this.moves.confirmed, remote)) return !this.hasPendingMoves;
      if (!extendsHistory(remote, this.latest)) return false;
    }
    this.transition({
      type: "replace",
      reason: "live",
      position: remote,
      variant: this.moves.variant,
    });
    return advancesDisplay;
  }

  checkBaseline(remote: MoveDeliveryState, readRevision?: number): boolean {
    const baseline = checkMoveBaseline(this.state, remote, readRevision);
    if (baseline === "stale") return false;
    if (baseline === "accepted") return true;
    this.pauseForRetry(baseline);
    throw baseline;
  }

  reconcile(
    remote: MoveDeliveryState,
    readRevision?: number,
  ): MoveDeliveryState {
    this.transition({
      type: "snapshot",
      position: remote,
      readRevision,
      now: this.now(),
      bound: this.store.bound,
    });
    return this.hasPendingMoves ? this.latest : { ...this.latest };
  }

  resumeVerifiedMoves(remote: MoveDeliveryState): void {
    this.reconcile(remote);
    if (this.hasPendingMoves && !this.state.suspended) this.resume();
  }

  resume(): void {
    this.transition({
      type: "resume",
      authorized: this.dependencies.isAuthorized(),
    });
  }

  suspend(): void {
    this.checkStorage();
    this.transition({ type: "suspend" });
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
    this.transition({
      type: "replace",
      reason: "conflict",
      position: remote,
      variant: correctedVariant || remote.gameVariant,
    });
  }

  pause(
    reason:
      | typeof MOVE_AUTH_CHANGED
      | typeof SNAPSHOT_UNAVAILABLE
      | typeof INVITE_NOT_FOUND = MOVE_AUTH_CHANGED,
  ): void {
    this.transition({ type: "stop", reason });
  }

  async refresh(): Promise<void> {
    if (!this.dependencies.isAuthorized()) {
      this.pause();
      return;
    }
    if (this.admissionError || !this.prepareAction()) return;
    return this.reader.read("refresh");
  }

  private applyDetachedRead({
    snapshot,
    retained,
  }: DetachedPair): MoveDeliveryState | null {
    if (!matchesRoundPlayers(snapshot, this)) {
      this.transition({ type: "incomplete" });
      return null;
    }
    const actor = this.actorIn(snapshot);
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
      this.transition({ type: "incomplete" });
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
      this.transition({ type: "incomplete" });
    }
    return null;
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
    return new Promise<void>((resolve, reject) => {
      const barrier = { target, waitForReadmission, resolve, reject };
      this.barriers.add(barrier);
      try {
        if (!this.isCurrentBoard && !this.needsPair) this.waitForHistory();
        if (this.needsPair) this.resumeDetachedRecovery();
        else if (this.paused && !this.state.suspended) this.resume();
        else this.pump();
      } catch (error) {
        this.barriers.delete(barrier);
        reject(error);
      }
    });
  }

  private now(): number {
    return (this.dependencies.now || Date.now)();
  }

  private pump(detachedPairVerified = false): void {
    if (this.admissionError || this.state.suspended || this.reader.busy) return;
    if (
      !this.store.bound &&
      this.hasPendingMoves &&
      this.dependencies.isOnline()
    ) {
      if (!this.prepareAction()) return;
      if (this.needsPair) return this.resumeDetachedRecovery();
    }
    this.transition({
      type: "pump",
      scope: this.scope,
      now: this.now(),
      online: this.dependencies.isOnline(),
      currentBoard: this.isCurrentBoard,
      authorized: this.dependencies.isAuthorized(),
      attemptMs: this.dependencies.attemptTimeoutMs ?? 20_000,
      windowMs: this.dependencies.retryWindowMs ?? 60_000,
      verifiedPair: detachedPairVerified,
      inFlight: Array.from(this.attempts, (a) => a.count),
    });
  }

  private acknowledge(attempt: Attempt, response: SubmitMoveResponse) {
    const end =
      this.dependencies.endStorage?.("refresh", attempt.players) ?? "ready";
    this.checkStorage();
    const restored = this.attach();
    this.transition({
      type: "receipt",
      response,
      target: attempt.target,
      playerId: this.scope.playerId,
      end,
      restored,
      currentBoard: this.isCurrentBoard,
      reading: this.reader.busy,
      bound: this.store.bound,
      now: this.now(),
    });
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
      const failure = classifySubmissionFailure(cause);
      const end = this.dependencies.endStorage?.("refresh", attempt.players);
      this.checkStorage(
        failure.kind === "outcome" ? failure.outcome : undefined,
      );
      const read = this.transition({
        type: "submissionFailed",
        failure,
        now: this.now(),
        bound: this.store.bound,
        recorded: this.store.hasRecord,
        endUnread: end === "unread",
        currentBoard: this.isCurrentBoard,
        rejected: attempt.players && {
          players: attempt.players,
          base: attempt.request.confirmed,
          target: attempt.target,
        },
      });
      if (read) await read;
    } finally {
      if (active) this.pump();
    }
  }

  private rememberRejection({ players, base, target }: RejectedMove) {
    const { hostPlayerId, guestPlayerId } = players;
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

  private conflict(): void {
    const error = new MoveDeliveryError(MOVE_CONFLICT);
    this.transition({ type: "conflict", error, bound: this.store.bound });
  }

  private cancelDelivery(): void {
    this.retireAttempts();
    this.reader.cancel();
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

  private baselineConflict(): never {
    const error = new MoveDeliveryError(BASELINE_CONFLICT);
    this.pauseForRetry(error);
    throw error;
  }

  private rejectBarriers(error: Error, preserveReadmission = false): void {
    for (const barrier of this.barriers) {
      if (preserveReadmission && barrier.waitForReadmission) continue;
      this.barriers.delete(barrier);
      barrier.reject(error);
    }
  }

  private pauseForRetry(error: Error): void {
    this.transition({ type: "retry", error });
  }

  private get isCurrentBoard(): boolean {
    return this.dependencies.isCurrentBoard?.() ?? true;
  }

  private scheduleRefresh() {
    if (!this.reader.canRead()) return;
    const delay = Math.max(
      this.dependencies.recoveryDelayMs ?? 15000,
      this.state.retryAt - this.now(),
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

  private bindStorage(
    origin: JournalSource,
    observedRevision = 0,
    read?: JournalRead,
  ): boolean {
    if (this.store.bound) return true;
    this.transition({
      type: "journal",
      origin,
      observedRevision,
      read: read ?? this.store.read(this.dependencies),
      end: this.dependencies.endStorage?.("cached") ?? "ready",
      rejectedTargets: this.rejectedTargets,
      sending: !!this.attempts.size,
      flushing: !!this.barriers.size,
      currentBoard: this.isCurrentBoard,
    });
    if (origin !== "initial" && this.store.bound && this.hasPendingMoves)
      this.dependencies.onPendingMovesRestored?.(this);
    return !this.needsStorageRead;
  }

  private persist(mode: "full" | "checkpoint" = "full"): void {
    if (this.awaitingJournal) return;
    this.store.save(
      this.stored(false),
      savedCheckpoint(this.moves),
      mode,
      this.pendingVerification?.stored,
    );
  }

  private stored(inline = this.store.inline) {
    return storedMoves(this.scope, this.moves, inline);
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
