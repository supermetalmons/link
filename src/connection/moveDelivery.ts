import {
  appendHistory,
  coversMovePosition,
  extendsHistory,
  moveDeliveryStorageKey,
  MoveDeliveryError,
  positionAfter,
  positionOf,
  readRoundCheckpoint,
  readStoredMoves,
  sameState,
  validState,
  type MoveDeliveryScope,
  type MoveDeliveryState,
  type MoveDeliveryStorage,
  type PendingMove,
  type StoredMoves,
} from "./moveJournal.ts";
import {
  countMoveHistory,
  isMoveHistoryPrefix,
  isSubmitMoveRequest,
  MAX_MATCH_MOVE_PREVIOUS_STATES,
  MAX_MATCH_MOVE_REQUEST_BYTES,
  type MovePreviousState,
  type SubmitMoveRequest,
  type SubmitMoveResponse,
} from "@mons/shared/game-sessions";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import {
  reconcileRound,
  matchesResultScope,
  matchesRoundPlayers,
  preservesHistories,
  type ResultCheckpoint,
  type RoundRecovery,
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
const MAX_INCOMPLETE_DETACHED_READS = 3;
type DetachedMatchRead =
  | { kind: "snapshot"; snapshot: MatchSyncSnapshot }
  | { kind: "retry"; retryAfterMs: number | undefined }
  | { kind: "missing" }
  | { kind: "unavailable" };

type MoveDeliveryDependencies = {
  storage: MoveDeliveryStorage | null;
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
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => Timer;
  clearTimer?: (timer: Timer) => void;
  retryWindowMs?: number;
  attemptTimeoutMs?: number;
  verificationWindowMs?: number;
  recoveryDelayMs?: number;
};

type Attempt = {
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
    (error.code === "move-delivery-snapshot-behind" ||
      error.code === "move-delivery-baseline-conflict")
  );
}

function terminalError(error: unknown): boolean {
  if (error instanceof Error && error.message === "match-move-blocked")
    return false;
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
  private confirmed: MoveDeliveryState;
  private pending: PendingMove[] = [];
  private gameVariant: string | undefined;
  private readonly dependencies: MoveDeliveryDependencies;
  private readonly key: string;
  private readonly attempts = new Set<Attempt>();
  private readonly barriers = new Set<Barrier>();
  private timer: Timer | null = null;
  private windowStartedAt: number | null = null;
  private retryAt = 0;
  private failures = 0;
  private incompleteDetachedReads = 0;
  private lastAttemptCount = -1;
  private paused: Error | null = null;
  private conflicted = false;
  private verifying = false;
  private readController = new AbortController();
  private reconciliation: Promise<void> | null = null;
  private storageFailureReported = false;
  private confirmationRevision = 0;
  private generation = 0;
  private suspended = false;
  private awaitingHistory = false;
  private checkpoint: ResultCheckpoint | null = null;
  private finished = false;

  static restore(
    scope: MoveDeliveryScope,
    dependencies: MoveDeliveryDependencies,
  ): MoveDelivery | null {
    try {
      const stored = readStoredMoves(
        dependencies.storage,
        moveDeliveryStorageKey(scope),
      );
      return stored
        ? new this(scope, stored.confirmed, dependencies, stored)
        : null;
    } catch (error) {
      dependencies.onError(
        error instanceof Error ? error : new Error(String(error)),
        "storage",
      );
      return null;
    }
  }

  constructor(
    scope: MoveDeliveryScope,
    initial: MoveDeliveryState & { gameVariant?: string },
    dependencies: MoveDeliveryDependencies,
    stored?: StoredMoves,
  ) {
    const { loginUid, inviteId, matchId, playerId } = scope;
    this.scope = { loginUid, inviteId, matchId, playerId };
    this.dependencies = dependencies;
    this.key = moveDeliveryStorageKey(scope);
    try {
      stored ??= readStoredMoves(dependencies.storage, this.key);
    } catch (error) {
      this.reportStorageError(error);
    }
    this.confirmed = positionOf(stored?.confirmed ?? initial);
    this.gameVariant =
      stored?.gameVariant ?? (initial.gameVariant || undefined);
    this.pending = stored?.pending ?? [];
    this.finished = stored?.finished === true;
    if (this.hasPendingMoves && !this.finished) {
      try {
        const text = dependencies.storage?.getItem(`${this.key}:result`);
        if (text) {
          const { awaitingHistory, ...checkpoint } = readRoundCheckpoint(
            text,
            this.key,
          );
          this.awaitingHistory = !!awaitingHistory;
          this.checkpoint = checkpoint;
        }
      } catch (error) {
        this.reportStorageError(error);
      }
    }
  }

  get hasPendingMoves(): boolean {
    return this.pending.length > 0;
  }

  get isConflicted(): boolean {
    return this.conflicted;
  }

  private get requiresReadmission(): boolean {
    return (
      this.paused instanceof MoveDeliveryError &&
      (this.paused.code === "invite-not-found" ||
        this.paused.code === "move-snapshot-unavailable")
    );
  }

  get canEnqueue(): boolean {
    return (
      !this.finished &&
      !this.waitingForResult &&
      !this.conflicted &&
      !this.requiresReadmission &&
      !requiresMoveSnapshot(this.paused)
    );
  }

  get confirmationVersion(): number {
    return this.confirmationRevision;
  }

  get latest(): MoveDeliveryState {
    return positionAfter(this.confirmed, this.pending);
  }

  get confirmedMoves() {
    return this.confirmed.flatMovesString;
  }

  get resultCheckpoint() {
    return this.hasPendingMoves ? this.checkpoint : null;
  }

  attach() {
    this.incompleteDetachedReads = 0;
    if (this.needsPair) {
      this.cancelReads();
      this.clearRetryTimer();
      this.paused = null;
    }
  }

  get waitingForResult(): boolean {
    return !!this.resultCheckpoint?.recovery;
  }

  get needsPair() {
    return (
      this.hasPendingMoves && (this.awaitingHistory || this.waitingForResult)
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
      this.awaitingHistory = true;
      this.persistCheckpoint();
    }
  }

  get resultRevision(): number | null {
    return this.resultCheckpoint?.revision ?? null;
  }

  recordProgress(
    snapshot: MatchSyncSnapshot,
    progress?: Pick<ResultCheckpoint, "hostMoves" | "guestMoves"> | "stale",
  ) {
    const { hostPlayerId, guestPlayerId } = snapshot;
    const revision =
      progress === "stale"
        ? Math.max(snapshot.revision, this.resultRevision ?? 0)
        : snapshot.revision;
    if (!guestPlayerId || !matchesResultScope({ ...snapshot, revision }, this))
      return;
    const prior = this.resultCheckpoint;
    let confirmed = progress === "stale" ? undefined : progress;
    if (confirmed && prior && !preservesHistories(prior, confirmed))
      confirmed = undefined;
    const waiting =
      !confirmed &&
      this.hasPendingMoves &&
      (progress === "stale" || this.awaitingHistory);
    if (
      !confirmed &&
      this.checkpoint?.revision === revision &&
      waiting === this.awaitingHistory
    )
      return;
    this.awaitingHistory = waiting;
    this.checkpoint = {
      hostPlayerId,
      guestPlayerId,
      revision,
      recovery: confirmed ? null : (this.checkpoint?.recovery ?? null),
      hostMoves: confirmed?.hostMoves ?? this.checkpoint?.hostMoves ?? "",
      guestMoves: confirmed?.guestMoves ?? this.checkpoint?.guestMoves ?? "",
    };
    if (this.hasPendingMoves) this.persistCheckpoint();
  }

  waitForResult(
    snapshot: MatchSyncSnapshot,
    recovery: RoundRecovery = "finish",
  ): void {
    const { hostPlayerId, guestPlayerId } = snapshot;
    if (
      this.finished ||
      !this.dependencies.isAuthorized() ||
      !guestPlayerId ||
      !matchesRoundPlayers(snapshot, this)
    )
      return;
    const revision = Math.max(snapshot.revision, this.resultRevision ?? 0);
    if (!this.waitingForResult) {
      this.retireGeneration();
      if (!this.hasPendingMoves) return;
      if (!requiresMoveSnapshot(this.paused)) this.retryAt = 0;
    } else if (this.checkpoint?.recovery === "finish") recovery = "finish";
    if (
      revision === this.resultRevision &&
      this.checkpoint?.recovery === recovery
    )
      return;
    this.checkpoint = {
      hostPlayerId,
      guestPlayerId,
      revision,
      recovery,
      hostMoves: this.checkpoint?.hostMoves ?? "",
      guestMoves: this.checkpoint?.guestMoves ?? "",
    };
    this.persistCheckpoint();
    this.scheduleRefresh();
  }

  private persistCheckpoint(): void {
    try {
      const storage = this.dependencies.storage;
      if (!storage || !this.checkpoint) return;
      if (this.hasPendingMoves)
        storage.setItem(
          `${this.key}:result`,
          JSON.stringify({
            version: 1,
            scope: this.scope,
            ...this.checkpoint,
            ...(this.awaitingHistory && { awaitingHistory: true }),
          }),
        );
      else storage.removeItem(`${this.key}:result`);
    } catch (error) {
      this.reportStorageError(error);
    }
  }

  resumeDetachedRecovery(): void {
    if (this.needsPair && this.dependencies.isAuthorized()) void this.refresh();
  }

  canAcceptResult(remote: MoveDeliveryState): boolean {
    return (
      this.dependencies.isAuthorized() &&
      validState(remote) &&
      isMoveHistoryPrefix(
        this.confirmed.flatMovesString,
        remote.flatMovesString,
      )
    );
  }

  acceptResult(remote: MoveDeliveryState): void {
    if (!this.canAcceptResult(remote)) return;
    this.retireGeneration();
    const undelivered =
      this.hasPendingMoves && !coversMovePosition(remote, this.latest);
    if (undelivered) {
      this.archiveUndelivered();
      this.finished = true;
    }
    this.confirmAll(remote);
    this.checkpoint = null;
    if (undelivered)
      this.rejectBarriers(new MoveDeliveryError("match-move-finished"));
  }

  enqueue(moveFen: string, fen: string): MoveDeliveryState {
    if (!this.canEnqueue) {
      if (this.finished) throw new MoveDeliveryError("match-move-finished");
      if (this.waitingForResult)
        throw new MoveDeliveryError("match-move-blocked");
      throw this.paused;
    }
    const target = {
      fen,
      flatMovesString: appendHistory(this.latest.flatMovesString, moveFen),
    };
    if (!moveFen || moveFen.includes("-") || !validState(target)) {
      throw new MoveDeliveryError("invalid-move-output");
    }
    this.pending.push({ moveFen, fen });
    this.persist();
    if (this.paused && !this.suspended) this.resume();
    else this.pump();
    return target;
  }

  acceptLiveAdvance(
    displayed: MoveDeliveryState,
    remote: MoveDeliveryState,
  ): boolean {
    const advancesDisplay = extendsHistory(remote, displayed);
    const confirmsPosition =
      this.paused instanceof MoveDeliveryError &&
      this.paused.code === "move-delivery-snapshot-behind" &&
      !this.hasPendingMoves &&
      sameState(remote, this.confirmed) &&
      (advancesDisplay || sameState(remote, displayed));
    if (
      (!advancesDisplay && !confirmsPosition) ||
      this.finished ||
      this.waitingForResult ||
      this.conflicted ||
      !this.dependencies.isAuthorized() ||
      !validState(remote)
    )
      return false;
    if (confirmsPosition) {
      this.retireGeneration();
      this.paused = null;
      return advancesDisplay;
    }
    if (sameState(this.confirmed, remote)) return !this.hasPendingMoves;
    if (!extendsHistory(remote, this.latest)) return false;
    this.retireGeneration();
    this.confirmAll(remote);
    return true;
  }

  checkBaseline(remote: MoveDeliveryState, readRevision?: number): boolean {
    if (extendsHistory(this.confirmed, remote)) {
      if (
        readRevision !== undefined &&
        this.confirmationRevision !== readRevision
      )
        return false;
      const error = new MoveDeliveryError("move-delivery-snapshot-behind");
      this.conflicted = false;
      this.pauseForRetry(error);
      throw error;
    }
    if (!coversMovePosition(remote, this.confirmed)) this.baselineConflict();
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
      return { ...this.confirmed };
    }
    const advanced = this.confirm(remote);
    this.conflicted = false;
    this.paused = null;
    if (advanced) this.pump();
    return this.latest;
  }

  resumeVerifiedMoves(remote: MoveDeliveryState): void {
    this.reconcile(remote);
    if (this.hasPendingMoves && !this.suspended) this.resume();
  }

  resume(): void {
    this.suspended = false;
    if (this.needsPair) return this.resumeDetachedRecovery();
    if (
      this.conflicted ||
      this.finished ||
      this.requiresReadmission ||
      !this.dependencies.isAuthorized()
    )
      return;
    if (requiresMoveSnapshot(this.paused)) return this.scheduleRefresh();
    this.paused = null;
    this.windowStartedAt = null;
    this.retryAt = 0;
    this.failures = 0;
    this.clearRetryTimer();
    this.pump();
  }

  suspend(): void {
    this.suspended = true;
    this.clearRetryTimer();
    this.cancelReads();
  }

  resetAfterConflict(remote: MoveDeliveryState): void {
    if (!this.conflicted || this.waitingForResult || !validState(remote))
      return;
    if (!coversMovePosition(remote, this.confirmed)) this.baselineConflict();
    try {
      this.dependencies.storage?.setItem(
        `${this.key}:conflict`,
        JSON.stringify(this.stored()),
      );
    } catch (error) {
      this.reportStorageError(error);
    }
    this.retireGeneration();
    this.confirmationRevision++;
    this.confirmed = positionOf(remote);
    this.pending = [];
    this.conflicted = false;
    this.paused = null;
    this.windowStartedAt = null;
    this.persist();
  }

  pause(
    reason:
      | "move-authentication-changed"
      | "move-snapshot-unavailable"
      | "invite-not-found" = "move-authentication-changed",
  ): void {
    const error = new MoveDeliveryError(reason);
    if (this.requiresReadmission) return this.rejectBarriers(error);
    this.retireGeneration();
    this.stop(error, false);
  }

  async refresh(): Promise<void> {
    if (!this.dependencies.isAuthorized()) {
      this.pause();
      return;
    }
    return this.reconcileFromServer("refresh");
  }

  private incompleteDetachedRead(): void {
    if (++this.incompleteDetachedReads >= MAX_INCOMPLETE_DETACHED_READS)
      this.pause("move-snapshot-unavailable");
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
        result.kind === "missing"
          ? "invite-not-found"
          : "move-snapshot-unavailable",
      );
      return null;
    }
    const snapshot = result?.snapshot;
    if (!snapshot || !matchesRoundPlayers(snapshot, this)) {
      this.incompleteDetachedRead();
      return null;
    }
    const actor =
      snapshot.hostPlayerId === this.scope.playerId
        ? snapshot.hostMatch
        : snapshot.guestMatch;
    const decision = reconcileRound(snapshot, undefined, this);
    if (actor && decision.kind === "play" && decision.game) {
      this.recordProgress(snapshot, decision.progress);
      return actor;
    }
    if (actor && decision.kind === "finish") this.acceptResult(actor);
    else {
      if (decision.kind === "wait")
        this.waitForResult(snapshot, decision.recovery);
      else this.recordProgress(snapshot, "stale");
      this.incompleteDetachedRead();
    }
    return null;
  }

  private async reconcileFromServer(
    reason: "refresh" | "conflict",
  ): Promise<void> {
    if (!this.needsSnapshotRead()) return;
    if (this.reconciliation) return this.reconciliation;
    if (
      !this.isCurrentBoard &&
      (this.needsPair || requiresMoveSnapshot(this.paused)) &&
      this.retryAt > this.now()
    )
      return this.scheduleRefresh();
    const readRevision = this.confirmationRevision;
    const { signal } = this.readController;
    const reconciliation = (async () => {
      try {
        let remote = this.needsPair
          ? null
          : await this.dependencies.read({
              signal,
              timeoutMs:
                reason === "conflict"
                  ? 1200
                  : (this.dependencies.attemptTimeoutMs ?? 20_000),
            });
        if (signal.aborted || !this.dependencies.isAuthorized()) return;
        if (!remote) {
          if (!this.needsPair && !requiresMoveSnapshot(this.paused))
            this.conflict();
          if (this.isCurrentBoard) return this.dependencies.onRemoteAdvance();
          if (!this.hasPendingMoves) return;
          const result = await this.dependencies.readDetachedMatch?.(signal);
          if (
            signal.aborted ||
            !this.dependencies.isAuthorized() ||
            this.isCurrentBoard ||
            !this.hasPendingMoves
          )
            return;
          remote = this.applyDetachedRead(result, readRevision);
          if (!remote) return;
        }
        this.reconcile(remote, readRevision);
      } catch (error) {
        if (this.needsPair) {
          if (
            !signal.aborted &&
            this.dependencies.isAuthorized() &&
            !this.isCurrentBoard
          )
            this.incompleteDetachedRead();
          return;
        }
        if (
          signal.aborted ||
          this.conflicted ||
          requiresMoveSnapshot(this.paused)
        )
          return;
        if (reason === "conflict") this.backOff();
        else if (this.dependencies.isAuthorized())
          this.pauseForRetry(
            error instanceof Error ? error : new Error(String(error)),
          );
      }
    })();
    this.reconciliation = reconciliation;
    try {
      await reconciliation;
    } finally {
      if (this.reconciliation === reconciliation) this.reconciliation = null;
      if (!signal.aborted) {
        if (this.needsPair || requiresMoveSnapshot(this.paused))
          this.scheduleRefresh();
        else if (reason === "refresh" && !this.paused) this.resume();
      }
    }
  }

  flush({ waitForReadmission = false } = {}): Promise<void> {
    if (this.finished)
      return Promise.reject(new MoveDeliveryError("match-move-finished"));
    const target = this.latest;
    if (coversMovePosition(this.confirmed, target)) return Promise.resolve();
    if (this.conflicted || this.requiresReadmission)
      return Promise.reject(this.paused);
    if (!this.dependencies.isAuthorized())
      return Promise.reject(
        new MoveDeliveryError("move-authentication-changed"),
      );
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

  private confirmAll(state: MoveDeliveryState): void {
    if (!sameState(this.confirmed, state)) this.confirmationRevision++;
    this.confirmed = positionOf(state);
    this.pending = [];
    this.conflicted = false;
    this.paused = null;
    this.settleConfirmation();
  }

  private confirm(state: MoveDeliveryState): boolean {
    if (coversMovePosition(this.confirmed, state)) return false;
    const count =
      countMoveHistory(state.flatMovesString) -
      countMoveHistory(this.confirmed.flatMovesString);
    if (count <= 0 || count > this.pending.length) this.conflict();
    const checkpoint = positionAfter(
      this.confirmed,
      this.pending.slice(0, count),
    );
    if (!sameState(checkpoint, state)) this.conflict();
    this.pending.splice(0, count);
    this.confirmed = positionOf(state);
    this.confirmationRevision++;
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
      if (!coversMovePosition(this.confirmed, attempt.target)) continue;
      this.attempts.delete(attempt);
      attempt.controller.abort();
    }
    this.persist();
    this.resolveBarriers();
  }

  private buildRequest(): MoveDeliveryRequest | null {
    const { flatMovesString: history, fen } = this.confirmed;
    const base = countMoveHistory(history);
    const batch = this.pending.slice(0, MAX_MATCH_MOVE_PREVIOUS_STATES);
    while (batch.length) {
      const request: MoveDeliveryRequest = {
        inviteId: this.scope.inviteId,
        matchId: this.scope.matchId,
        playerId: this.scope.playerId,
        previousFlatMovesString: history,
        ...positionAfter(this.confirmed, batch),
        previousStates: [
          { moveCount: base, fen },
          ...batch.slice(0, -1).map((move, index) => ({
            moveCount: base + index + 1,
            fen: move.fen,
          })),
        ],
        ...(this.gameVariant ? { gameVariant: this.gameVariant } : {}),
      };
      if (isSubmitMoveRequest(request)) return request;
      if (
        new TextEncoder().encode(JSON.stringify(request)).byteLength <=
        MAX_MATCH_MOVE_REQUEST_BYTES
      )
        throw new MoveDeliveryError("invalid-move-batch");
      batch.length = Math.floor(batch.length / 2);
    }
    return null;
  }

  private pump(): void {
    if (
      this.finished ||
      this.needsPair ||
      this.paused ||
      this.suspended ||
      this.verifying ||
      this.reconciliation
    )
      return;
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
      void this.verifyAfterWindow();
      return;
    }
    let request: MoveDeliveryRequest | null;
    try {
      request = this.buildRequest();
    } catch (error) {
      this.stop(error as Error, true);
      return;
    }
    if (!request) {
      this.stop(new MoveDeliveryError("move-batch-too-large"), true);
      return;
    }
    const count = countMoveHistory(request.flatMovesString);
    if (
      [...this.attempts].some(
        (attempt) => countMoveHistory(attempt.target.flatMovesString) >= count,
      )
    ) {
      return;
    }
    if (this.retryAt > this.now() && count <= this.lastAttemptCount) {
      this.scheduleRetry(Math.min(this.retryAt - this.now(), remaining));
      return;
    }
    this.clearRetryTimer();
    this.lastAttemptCount = count;
    const attempt: Attempt = {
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
      if (!active || this.conflicted || attempt.generation !== this.generation)
        return;
      if (response.outcome === "superseded") {
        const remote = {
          fen: response.fen,
          flatMovesString: response.flatMovesString,
        };
        if (!coversMovePosition(this.confirmed, remote)) this.reconcile(remote);
      } else {
        this.confirm(attempt.target);
      }
    } catch (error) {
      active ||= this.attempts.delete(attempt);
      if (
        !active ||
        coversMovePosition(this.confirmed, attempt.target) ||
        this.conflicted ||
        attempt.generation !== this.generation
      )
        return;
      if (!this.dependencies.isAuthorized()) {
        this.pause();
        return;
      }
      if (attempt.controller.signal.aborted) return;
      if (error instanceof Error && error.message === "match-move-finished") {
        this.finish(error);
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

  private backOff(): void {
    this.failures++;
    this.retryAt = this.now() + Math.min(700 + this.failures * 350, 3000);
  }

  private async verifyAfterWindow(): Promise<void> {
    if (this.verifying || this.paused) return;
    this.verifying = true;
    const { signal } = this.readController;
    const startedAt = this.now();
    const windowMs = this.dependencies.verificationWindowMs ?? 3500;
    try {
      while (
        this.hasPendingMoves &&
        this.dependencies.isAuthorized() &&
        this.now() - startedAt < windowMs &&
        !signal.aborted
      ) {
        try {
          const readRevision = this.confirmationRevision;
          const remote = await this.dependencies.read({
            signal,
            timeoutMs: Math.min(1200, windowMs - (this.now() - startedAt)),
          });
          if (signal.aborted || !this.dependencies.isAuthorized()) return;
          if (remote) this.reconcile(remote, readRevision);
          if (!this.hasPendingMoves || this.conflicted) return;
          if (this.confirmationRevision !== readRevision) return;
        } catch {
          if (signal.aborted || this.conflicted) return;
        }
        const remaining = windowMs - (this.now() - startedAt);
        if (remaining > 0) {
          await new Promise<void>((resolve) =>
            (this.dependencies.setTimer || setTimeout)(
              resolve,
              Math.min(350, remaining),
            ),
          );
        }
      }
      if (!signal.aborted && this.hasPendingMoves && !this.paused) {
        this.pauseForRetry(new MoveDeliveryError("move-delivery-unavailable"));
      }
    } finally {
      if (!signal.aborted) {
        this.verifying = false;
        if (!this.paused) this.pump();
      }
    }
  }

  private conflict(): never {
    const error = new MoveDeliveryError("move-delivery-conflict");
    this.stop(error, true);
    throw error;
  }

  private retireGeneration(): void {
    this.generation++;
    this.clearRetryTimer();
    for (const attempt of this.attempts) attempt.controller.abort();
    this.attempts.clear();
    this.cancelReads();
  }

  private cancelReads(): void {
    if (!this.verifying && !this.reconciliation) return;
    this.readController.abort();
    this.readController = new AbortController();
    this.verifying = false;
    this.reconciliation = null;
  }

  private archiveUndelivered(): void {
    try {
      this.dependencies.storage?.setItem(
        `${this.key}:finished`,
        JSON.stringify(this.stored()),
      );
    } catch (storageError) {
      this.reportStorageError(storageError);
    }
  }

  private finish(error: Error): void {
    this.archiveUndelivered();
    this.retireGeneration();
    this.finished = true;
    this.pending = [];
    this.persist();
    this.stop(error, false);
    this.dependencies.onRemoteAdvance();
  }

  private baselineConflict(): never {
    const error = new MoveDeliveryError("move-delivery-baseline-conflict");
    this.conflicted = false;
    this.pauseForRetry(error);
    throw error;
  }

  private stop(error: Error, conflict: boolean): void {
    this.paused = error;
    this.conflicted ||= conflict;
    this.clearRetryTimer();
    for (const attempt of this.attempts) attempt.controller.abort();
    this.rejectBarriers(error);
    this.dependencies.onError(error, conflict ? "conflict" : "paused");
  }

  private rejectBarriers(error: Error): void {
    const exhausted =
      error instanceof MoveDeliveryError &&
      error.code === "move-snapshot-unavailable" &&
      this.incompleteDetachedReads >= MAX_INCOMPLETE_DETACHED_READS;
    for (const barrier of this.barriers) {
      if (exhausted && barrier.waitForReadmission) continue;
      this.barriers.delete(barrier);
      barrier.reject(error);
    }
  }

  private pauseForRetry(error: Error): void {
    this.paused = error;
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
      !this.requiresReadmission &&
      (this.needsPair
        ? this.hasPendingMoves &&
          !this.isCurrentBoard &&
          this.dependencies.isOnline() &&
          this.dependencies.isAuthorized()
        : this.hasPendingMoves || this.isCurrentBoard)
    );
  }

  private scheduleRefresh(): void {
    if (this.timer !== null || !this.needsSnapshotRead()) return;
    const delay = Math.max(
      this.dependencies.recoveryDelayMs ?? 15_000,
      this.retryAt - this.now(),
    );
    this.timer = (this.dependencies.setTimer || setTimeout)(
      () => {
        this.timer = null;
        void this.refresh();
      },
      Math.min(delay, 2_147_483_647),
    );
  }

  private resolveBarriers(): void {
    for (const barrier of this.barriers) {
      if (coversMovePosition(this.confirmed, barrier.target)) {
        this.barriers.delete(barrier);
        barrier.resolve();
      }
    }
  }

  private scheduleRetry(delayMs: number): void {
    if (this.timer !== null) return;
    this.timer = (this.dependencies.setTimer || setTimeout)(() => {
      this.timer = null;
      this.pump();
    }, delayMs);
  }

  private clearRetryTimer(): void {
    if (this.timer !== null) {
      (this.dependencies.clearTimer || clearTimeout)(this.timer);
      this.timer = null;
    }
  }

  private persist(): void {
    try {
      const { storage } = this.dependencies;
      if (!storage) throw new Error("move-storage-unavailable");
      if (!this.hasPendingMoves && !this.finished) storage.removeItem(this.key);
      else storage.setItem(this.key, JSON.stringify(this.stored()));
      this.persistCheckpoint();
    } catch (error) {
      this.reportStorageError(error);
    }
  }

  private stored(): StoredMoves {
    return {
      version: 1,
      scope: this.scope,
      confirmed: {
        fen: this.confirmed.fen,
        flatMovesString: this.confirmed.flatMovesString,
      },
      pending: this.pending.map(({ moveFen, fen }) => ({ moveFen, fen })),
      ...(this.gameVariant ? { gameVariant: this.gameVariant } : {}),
      ...(this.finished ? { finished: true } : {}),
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
