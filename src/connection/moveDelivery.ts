import { applicationStorageKey } from "../session/applicationDataStorage.ts";
import {
  countMoveHistory,
  isMoveFen,
  isMoveHistoryPrefix,
  isSubmitMoveRequest,
  MAX_MATCH_MOVE_PREVIOUS_STATES,
  MAX_MATCH_MOVE_REQUEST_BYTES,
  type MovePreviousState,
  type SubmitMoveRequest,
  type SubmitMoveResponse,
} from "@mons/shared/game-sessions";
import { isMatchHistoryWithinLimits } from "@mons/shared/match-protocol";

export type MoveDeliveryScope = {
  loginUid: string;
  inviteId: string;
  matchId: string;
  playerId: string;
};

export type MoveDeliveryState = {
  fen: string;
  flatMovesString: string;
};

export type MoveDeliveryRequest = Omit<SubmitMoveRequest, "previousStates"> & {
  previousStates: [MovePreviousState, ...MovePreviousState[]];
};

type PendingMove = { moveFen: string; fen: string };
type StoredMoves = {
  version: 1;
  scope: MoveDeliveryScope;
  confirmed: MoveDeliveryState;
  pending: PendingMove[];
  gameVariant?: string;
  finished?: true;
};

export type MoveDeliveryStorage = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem"
>;

type Timer = ReturnType<typeof setTimeout> | number;
const MAX_INCOMPLETE_DETACHED_READS = 3;
type DetachedMatchRead =
  | { kind: "snapshot"; match: MoveDeliveryState | null }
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
  resolve: () => void;
  reject: (error: Error) => void;
};

export class MoveDeliveryError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = "MoveDeliveryError";
    this.code = code;
  }
}

type MoveScopeFields = { [Key in keyof MoveDeliveryScope]?: unknown };
type StoredMoveFields = {
  version?: unknown;
  scope?: unknown;
  confirmed?: unknown;
  pending?: unknown;
  gameVariant?: unknown;
  finished?: unknown;
};

export function moveDeliveryStorageKey(scope: MoveDeliveryScope): string {
  return storedMoveScopeKey(scope);
}

function storedMoveScopeKey(scope: MoveScopeFields): string {
  return `${applicationStorageKey("pending-moves:")}${JSON.stringify([
    scope.loginUid,
    scope.inviteId,
    scope.matchId,
    scope.playerId,
  ])}`;
}

function validState(value: unknown): value is MoveDeliveryState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as { fen?: unknown; flatMovesString?: unknown };
  return (
    isMoveFen(state.fen) && isMatchHistoryWithinLimits(state.flatMovesString)
  );
}

function validStoredState(value: unknown): value is MoveDeliveryState {
  return validState(value) && Object.keys(value).length === 2;
}

function validStoredScope(value: unknown): value is MoveDeliveryScope {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== 4
  )
    return false;
  const fields = value as MoveScopeFields;
  return [
    fields.loginUid,
    fields.inviteId,
    fields.matchId,
    fields.playerId,
  ].every(
    (field) =>
      typeof field === "string" && field !== "" && field === field.trim(),
  );
}

function hasPendingMoveRecords(
  value: StoredMoveFields,
): value is StoredMoveFields & { pending: PendingMove[] } {
  return (
    Array.isArray(value.pending) &&
    !value.pending.some((entry: unknown) => {
      const move = entry as
        { moveFen?: unknown; fen?: unknown } | null | undefined;
      return (
        !move ||
        typeof move !== "object" ||
        Array.isArray(move) ||
        Object.keys(move).length !== 2 ||
        typeof move.moveFen !== "string" ||
        !move.moveFen ||
        move.moveFen.includes("-") ||
        !isMoveFen(move.fen)
      );
    })
  );
}

function appendHistory(history: string, move: string): string {
  return history ? `${history}-${move}` : move;
}

function positionOf({
  fen,
  flatMovesString,
}: MoveDeliveryState): MoveDeliveryState {
  return { fen, flatMovesString: flatMovesString ?? "" };
}

function positionAfter(
  base: MoveDeliveryState,
  moves: readonly PendingMove[],
): MoveDeliveryState {
  const last = moves.at(-1);
  if (!last) return positionOf(base);
  return {
    fen: last.fen,
    flatMovesString: appendHistory(
      base.flatMovesString,
      moves.map((move) => move.moveFen).join("-"),
    ),
  };
}

function sameState(
  first: MoveDeliveryState,
  second: MoveDeliveryState,
): boolean {
  return (
    first.flatMovesString === second.flatMovesString && first.fen === second.fen
  );
}

function extendsHistory(
  state: MoveDeliveryState,
  base: MoveDeliveryState,
): boolean {
  return (
    state.flatMovesString.length > base.flatMovesString.length &&
    isMoveHistoryPrefix(base.flatMovesString, state.flatMovesString)
  );
}

function covers(state: MoveDeliveryState, base: MoveDeliveryState): boolean {
  return sameState(state, base) || extendsHistory(state, base);
}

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
  private finished = false;

  constructor(
    scope: MoveDeliveryScope,
    initial: MoveDeliveryState & { gameVariant?: string },
    dependencies: MoveDeliveryDependencies,
  ) {
    this.scope = { ...scope };
    this.confirmed = positionOf(initial);
    this.gameVariant = initial.gameVariant || undefined;
    this.dependencies = dependencies;
    this.key = moveDeliveryStorageKey(scope);
    this.restore();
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

  enqueue(moveFen: string, fen: string): MoveDeliveryState {
    if (!this.canEnqueue) {
      if (this.finished) throw new MoveDeliveryError("match-move-finished");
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

  reconcile(
    remote: MoveDeliveryState,
    readRevision?: number,
  ): MoveDeliveryState {
    if (!validState(remote)) return this.conflict();
    this.incompleteDetachedReads = 0;
    if (extendsHistory(this.confirmed, remote)) {
      if (
        readRevision !== undefined &&
        this.confirmationRevision !== readRevision
      )
        return this.latest;
      const error = new MoveDeliveryError("move-delivery-snapshot-behind");
      this.conflicted = false;
      this.pauseForRetry(error);
      throw error;
    }
    if (!covers(remote, this.confirmed)) return this.baselineConflict();
    const latest = this.latest;
    if (covers(remote, latest)) {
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

  resume(): void {
    this.suspended = false;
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
    if (!this.conflicted || !validState(remote)) return;
    if (!covers(remote, this.confirmed)) this.baselineConflict();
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
    if (this.requiresReadmission) return;
    this.retireGeneration();
    this.stop(new MoveDeliveryError(reason), false);
  }

  async refresh(): Promise<void> {
    if (!this.dependencies.isAuthorized()) {
      this.pause();
      return;
    }
    return this.reconcileFromServer("refresh");
  }

  private async reconcileFromServer(
    reason: "refresh" | "conflict",
  ): Promise<void> {
    if (!this.needsSnapshotRead()) return;
    if (this.reconciliation) return this.reconciliation;
    if (
      !this.isCurrentBoard &&
      requiresMoveSnapshot(this.paused) &&
      this.retryAt > this.now()
    )
      return this.scheduleRefresh();
    const readRevision = this.confirmationRevision;
    const { signal } = this.readController;
    const reconciliation = (async () => {
      try {
        let remote = await this.dependencies.read({
          signal,
          timeoutMs:
            reason === "conflict"
              ? 1200
              : (this.dependencies.attemptTimeoutMs ?? 20_000),
        });
        if (signal.aborted || !this.dependencies.isAuthorized()) return;
        if (!remote) {
          if (!requiresMoveSnapshot(this.paused)) this.conflict();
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
          if (result?.kind === "retry") {
            if (result.retryAfterMs) {
              this.retryAt = this.now() + result.retryAfterMs;
              this.clearRetryTimer();
            }
            return;
          }
          if (readRevision !== this.confirmationRevision) return;
          if (result?.kind === "missing") return this.pause("invite-not-found");
          if (result?.kind === "unavailable")
            return this.pause("move-snapshot-unavailable");
          if (!result?.match) {
            if (++this.incompleteDetachedReads >= MAX_INCOMPLETE_DETACHED_READS)
              this.pause("move-snapshot-unavailable");
            return;
          }
          remote = result.match;
        }
        this.reconcile(remote, readRevision);
      } catch (error) {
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
        if (requiresMoveSnapshot(this.paused)) this.scheduleRefresh();
        else if (reason === "refresh" && !this.paused) this.resume();
      }
    }
  }

  flush(): Promise<void> {
    if (this.finished)
      return Promise.reject(new MoveDeliveryError("match-move-finished"));
    const target = this.latest;
    if (covers(this.confirmed, target)) return Promise.resolve();
    if (this.conflicted || this.requiresReadmission)
      return Promise.reject(this.paused);
    if (!this.dependencies.isAuthorized())
      return Promise.reject(
        new MoveDeliveryError("move-authentication-changed"),
      );
    if (this.paused && !this.suspended) this.resume();
    else this.pump();
    return new Promise<void>((resolve, reject) => {
      this.barriers.add({ target, resolve, reject });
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
    if (covers(this.confirmed, state)) return false;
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
    if (!this.paused) {
      this.retryAt = 0;
      this.clearRetryTimer();
    }
    for (const attempt of this.attempts) {
      if (!covers(this.confirmed, attempt.target)) continue;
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
        if (!covers(this.confirmed, remote)) this.reconcile(remote);
      } else {
        this.confirm(attempt.target);
      }
    } catch (error) {
      active ||= this.attempts.delete(attempt);
      if (
        !active ||
        covers(this.confirmed, attempt.target) ||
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
      if (
        error instanceof Error &&
        error.message === "authentication-changed"
      ) {
        this.retryAt = 0;
        return;
      }
      if (error instanceof Error && error.message === "move-chain-conflict") {
        await this.reconcileFromServer("conflict");
      } else if (terminalError(error)) {
        this.stop(
          error instanceof Error ? error : new Error(String(error)),
          true,
        );
      } else {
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

  private finish(error: Error): void {
    try {
      this.dependencies.storage?.setItem(
        `${this.key}:finished`,
        JSON.stringify(this.stored()),
      );
    } catch (storageError) {
      this.reportStorageError(storageError);
    }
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
    for (const barrier of this.barriers) barrier.reject(error);
    this.barriers.clear();
    this.dependencies.onError(error, conflict ? "conflict" : "paused");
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
      (this.hasPendingMoves || this.isCurrentBoard)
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
      if (covers(this.confirmed, barrier.target)) {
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

  private restore(): void {
    try {
      const text = this.dependencies.storage?.getItem(this.key);
      if (!text) return;
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new MoveDeliveryError("invalid-stored-moves");
      }
      const value = parsed as StoredMoveFields;
      if (
        Object.keys(value).some(
          (key) =>
            ![
              "version",
              "scope",
              "confirmed",
              "pending",
              "gameVariant",
              "finished",
            ].includes(key),
        ) ||
        value.version !== 1 ||
        !validStoredScope(value.scope) ||
        storedMoveScopeKey(value.scope) !== this.key ||
        !validStoredState(value.confirmed) ||
        !hasPendingMoveRecords(value) ||
        (Object.hasOwn(value, "gameVariant") &&
          typeof value.gameVariant !== "string") ||
        (Object.hasOwn(value, "finished") && value.finished !== true)
      ) {
        throw new MoveDeliveryError("invalid-stored-moves");
      }
      if (!validState(positionAfter(value.confirmed, value.pending)))
        throw new MoveDeliveryError("invalid-stored-moves");
      this.confirmed = positionOf(value.confirmed);
      this.pending = value.pending.map((move) => ({ ...move }));
      this.finished = value.finished === true;
      if (typeof value.gameVariant === "string")
        this.gameVariant = value.gameVariant;
    } catch (error) {
      this.reportStorageError(error);
    }
  }

  private persist(): void {
    try {
      if (!this.dependencies.storage)
        throw new Error("move-storage-unavailable");
      if (!this.hasPendingMoves && !this.finished) {
        this.dependencies.storage.removeItem(this.key);
        return;
      }
      this.dependencies.storage.setItem(
        this.key,
        JSON.stringify(this.stored()),
      );
    } catch (error) {
      this.reportStorageError(error);
    }
  }

  private stored(): StoredMoves {
    return {
      version: 1,
      scope: {
        loginUid: this.scope.loginUid,
        inviteId: this.scope.inviteId,
        matchId: this.scope.matchId,
        playerId: this.scope.playerId,
      },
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
