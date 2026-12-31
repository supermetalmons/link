import {
  canEnqueue,
  checkMoveBaseline,
  deliveryPhase,
  needsPair,
  needsVerification,
  pauseError,
  waitingForResult,
  type DeliveryState,
  type Pause,
} from "./moveDeliveryState.ts";
import {
  bindJournal,
  type JournalEffect,
  type JournalEvent,
  type EndStorage,
} from "./moveStorage.ts";
import {
  MOVE_CONFLICT,
  MOVE_AUTH_CHANGED,
  MOVE_BLOCKED,
  MOVE_FINISHED,
  INVITE_NOT_FOUND,
  SNAPSHOT_UNAVAILABLE,
  DELIVERY_UNAVAILABLE,
  MoveDeliveryError,
  requiresMoveSnapshot,
  type AdmissionFailure,
  type PairReadFailure,
  type SubmissionFailure,
} from "./moveFailure.ts";
import {
  sameState,
  coversMovePosition,
  extendsHistory,
  validState,
  positionOf,
  type MoveDeliveryState,
  type MoveDeliveryScope,
  type RejectedMove,
} from "./moveJournal.ts";
import {
  keepJournal,
  reduceMoves,
  type InternalMoveEvent,
  type MoveEvent,
  type MoveState,
} from "./moveState.ts";

import {
  countMoveHistory,
  MAX_MATCH_MOVE_PREVIOUS_STATES,
  moveBatchFits,
  moveBatchHistory,
  type MoveBatch,
  type SubmitMoveResponse,
} from "@mons/shared/game-sessions";

const MAX_INCOMPLETE_DETACHED_READS = 3;
export type ReadReason = "refresh" | "retry" | "conflict" | "verify";
type Replacement = Extract<MoveEvent, { type: "replace" }>;
type Confirmation =
  | (Extract<MoveEvent, { type: "ack" }> & { now: number; bound: boolean })
  | Replacement
  | Extract<MoveEvent, { type: "finish" }>;
export type DeliveryEvent =
  | JournalEvent
  | Extract<MoveEvent, { type: "verify" | "waitForResult" }>
  | { type: "holdForEnd"; sending: boolean }
  | { type: "waitForHistory" }
  | (Extract<MoveEvent, { type: "progress" }> & {
      actor: MoveDeliveryState | null;
      recorded: boolean;
    })
  | (Extract<MoveEvent, { type: "queue" }> & { prepared: boolean })
  | (Replacement & { reason: "pair" | "conflict" | "live" | "legacy" })
  | { type: "finish"; position: MoveDeliveryState }
  | {
      type: "snapshot";
      position: MoveDeliveryState;
      readRevision: number | undefined;
      now: number;
      bound: boolean;
    }
  | {
      type: "receipt";
      response: SubmitMoveResponse;
      target: MoveDeliveryState;
      playerId: string;
      end: EndStorage;
      restored: boolean;
      currentBoard: boolean;
      reading: boolean;
      bound: boolean;
      now: number;
    }
  | { type: "storageChanged" }
  | { type: "admit" }
  | { type: "suspend" }
  | { type: "resume"; authorized: boolean }
  | {
      type: "readFailed";
      reason: ReadReason;
      currentBoard: boolean;
      now: number;
      error: Error;
    }
  | {
      type: "readSettled";
      reason: ReadReason;
      verifiedPair: boolean;
      authorized: boolean;
    }
  | { type: "verificationExpired" }
  | { type: "stop"; reason: AdmissionFailure | typeof MOVE_AUTH_CHANGED }
  | { type: "incomplete" }
  | {
      type: "pairUnavailable";
      failure: PairReadFailure | undefined;
      readRevision: number;
      now: number;
    }
  | {
      type: "pump";
      now: number;
      windowMs: number;
      attemptMs: number;
      scope: MoveDeliveryScope;
      authorized: boolean;
      online: boolean;
      currentBoard: boolean;
      verifiedPair: boolean;
      inFlight: readonly number[];
    }
  | { type: "retry"; error: Error }
  | { type: "conflict"; error: Error; bound: boolean }
  | {
      type: "submissionFailed";
      failure: SubmissionFailure;
      now: number;
      bound: boolean;
      recorded: boolean;
      endUnread: boolean;
      currentBoard: boolean;
      rejected: RejectedMove | null;
    };

export type DeliveryEffect =
  | JournalEffect
  | { type: "cancelTimer" | "cancelRead" | "abortRequests" }
  | {
      type:
        | "scheduleRefresh"
        | "resumePair"
        | "remoteAdvance"
        | "drainDetached"
        | "attach";
    }
  | { type: "pump"; verifiedPair: boolean }
  | { type: "notifyConfirmed" | "resolveBarriers" | "resume" }
  | { type: "retireCovered"; position: MoveDeliveryState }
  | { type: "retryLater"; delay: number }
  | { type: "read"; reason: ReadReason }
  | { type: "submit"; batch: Submission; timeoutMs: number }
  | { type: "rememberRejection"; rejected: RejectedMove }
  | { type: "saveOutcome"; endUnread: boolean }
  | { type: "report"; error: Error; source?: "local" | "both" };

type Transition = {
  state: DeliveryState;
  effects: readonly DeliveryEffect[];
  error?: Error;
};

function next(state: DeliveryState, ...effects: DeliveryEffect[]): Transition {
  return { state, effects };
}

function update(state: DeliveryState, event: InternalMoveEvent): DeliveryState {
  return withMoves(state, reduceMoves(state.moves, event));
}

function withMoves(state: DeliveryState, moves: MoveState): DeliveryState {
  if (moves === state.moves) return state;
  const advanced =
    moves.confirmed !== state.moves.confirmed &&
    !sameState(moves.confirmed, state.moves.confirmed);
  return {
    ...state,
    moves,
    confirmationVersion: state.confirmationVersion + Number(advanced),
  };
}

function backOff(state: DeliveryState, now: number) {
  const failures = state.failures + 1;
  return {
    ...state,
    failures,
    retryAt: now + Math.min(700 + failures * 350, 3000),
  };
}

function retry(state: DeliveryState, error: Error) {
  const pause: Pause = requiresMoveSnapshot(error)
    ? { kind: "snapshot", error }
    : { kind: "retry", error };
  return next(
    { ...state, pause },
    { type: "abortRequests" },
    { type: "report", error },
    { type: "scheduleRefresh" },
  );
}

function stop(
  state: DeliveryState,
  reason: AdmissionFailure | typeof MOVE_AUTH_CHANGED,
  exhausted = false,
) {
  const error = new MoveDeliveryError(reason);
  const reject: DeliveryEffect = {
    type: "rejectBarriers",
    error,
    preserveReadmission:
      exhausted ||
      (reason === SNAPSHOT_UNAVAILABLE &&
        state.admission.kind === "required" &&
        state.admission.exhausted),
  };
  if (state.admission.kind === "required") return next(state, reject);
  return next(
    reason === MOVE_AUTH_CHANGED
      ? { ...state, pause: { kind: "retry", error } }
      : { ...state, admission: { kind: "required", error, exhausted } },
    { type: "cancelDelivery" },
    reject,
    { type: "report", error },
  );
}

function conflict(state: DeliveryState, error: Error, bound: boolean) {
  return next(
    update(state, { type: "reject", error }),
    { type: "abortRequests" },
    { type: "rejectBarriers", error },
    { type: "report", error, source: bound ? "both" : "local" },
  );
}

function incompletePair(state: DeliveryState): Transition {
  if (state.admission.kind === "required") return next(state);
  const incomplete = state.admission.incomplete + 1;
  if (incomplete >= MAX_INCOMPLETE_DETACHED_READS)
    return stop(state, SNAPSHOT_UNAVAILABLE, true);
  return next({ ...state, admission: { kind: "open", incomplete } });
}

function pairUnavailable(
  state: DeliveryState,
  {
    failure,
    readRevision,
    now,
  }: Extract<DeliveryEvent, { type: "pairUnavailable" }>,
): Transition {
  if (state.admission.kind === "required") return next(state);
  if (failure?.kind === "retry") {
    const delay = failure.retryAfterMs;
    const pending = delay ? { ...state, retryAt: now + delay } : state;
    const result = needsPair(state) ? incompletePair(pending) : next(pending);
    return delay && result.state.admission.kind === "open"
      ? next(result.state, { type: "cancelTimer" })
      : result;
  }
  if (readRevision !== state.confirmationVersion) return next(state);
  if (!failure) return incompletePair(state);
  return stop(
    state,
    failure.kind === "missing" ? INVITE_NOT_FOUND : SNAPSHOT_UNAVAILABLE,
  );
}

function failedSubmission(
  state: DeliveryState,
  event: Extract<DeliveryEvent, { type: "submissionFailed" }>,
): Transition {
  const { failure, now, bound, recorded, endUnread, currentBoard, rejected } =
    event;
  switch (failure.kind) {
    case "outcome": {
      const { error, outcome } = failure;
      const finished = outcome === "finished";
      const moves = finished
        ? update(state, { type: "finish", undelivered: true })
        : update(state, { type: "reject", reason: outcome, error });
      const effects: DeliveryEffect[] = [
        {
          type: "archive",
          reason: finished ? "finished" : "conflict",
          local: state.moves,
        },
        { type: "cancelDelivery" },
      ];
      if (!finished && !bound && rejected)
        effects.push({ type: "rememberRejection", rejected });
      effects.push(
        { type: "saveOutcome", endUnread },
        { type: "rejectBarriers", error },
      );
      if (finished)
        effects.push({ type: "report", error }, { type: "remoteAdvance" });
      else
        effects.push({
          type: "report",
          error,
          source: recorded ? "both" : "local",
        });
      effects.push({ type: "drainDetached" });
      return {
        state: finished ? { ...moves, pause: { kind: "retry", error } } : moves,
        effects,
      };
    }
    case "unpaired":
      return next(
        update(state, { type: "verify" }),
        { type: "cancelDelivery" },
        { type: "saveCheckpoint" },
        currentBoard ? { type: "remoteAdvance" } : { type: "scheduleRefresh" },
      );
    case "chainConflict":
      return next(state, { type: "read", reason: "conflict" });
    case "terminal":
      return conflict(state, failure.error, bound);
    case "authenticationChanged":
    case "transient":
      if (pauseError(state) || needsPair(state)) return next(state);
      if (failure.kind === "authenticationChanged")
        return next({ ...state, retryAt: 0 });
      return !currentBoard && !bound
        ? next(backOff(state, now), { type: "attach" })
        : next(backOff(state, now));
  }
}

export type Submission = {
  request: MoveBatch;
  target: MoveDeliveryState;
  count: number;
};

function buildRequest(moves: MoveState, scope: MoveDeliveryScope): Submission {
  const { confirmed, pending, latest, variant } = moves;
  const { inviteId, matchId, playerId } = scope;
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

function pump(
  state: DeliveryState,
  event: Extract<DeliveryEvent, { type: "pump" }>,
): Transition {
  if (state.suspended || deliveryPhase(state) !== "ready") return next(state);
  if (!event.authorized) return stop(state, MOVE_AUTH_CHANGED);
  if (!state.moves.pending.length)
    return next(
      { ...state, windowStartedAt: null },
      { type: "cancelTimer" },
      { type: "resolveBarriers" },
    );
  if (!event.online || event.inFlight.length >= 2) return next(state);
  const { now, verifiedPair } = event;
  const windowStartedAt = state.windowStartedAt ?? now;
  const active =
    state.windowStartedAt === null ? { ...state, windowStartedAt } : state;
  const remaining = event.windowMs - (now - windowStartedAt);
  if (remaining <= 0)
    return verifiedPair
      ? retry(active, new MoveDeliveryError(DELIVERY_UNAVAILABLE))
      : next(active, { type: "read", reason: "verify" });
  const batch = buildRequest(state.moves, event.scope);
  if (event.inFlight.some((count) => count >= batch.count)) return next(active);
  if (state.retryAt > now && batch.count <= state.lastAttemptCount)
    return next(active, {
      type: "retryLater",
      delay: Math.min(state.retryAt - now, remaining),
    });
  if (state.moves.checkpoint && !verifiedPair && !event.currentBoard)
    return next(active, { type: "read", reason: "retry" });
  return next(
    { ...active, lastAttemptCount: batch.count },
    { type: "cancelTimer" },
    { type: "submit", batch, timeoutMs: Math.min(remaining, event.attemptMs) },
  );
}

function confirmed(state: DeliveryState, change: Confirmation): Transition {
  const moves = reduceMoves(state.moves, change);
  if (moves instanceof MoveDeliveryError)
    return {
      ...conflict(state, moves, change.type === "ack" && change.bound),
      error: moves,
    };
  const changed = withMoves(state, moves);
  if (changed === state) return next(state);
  const pending = changed.moves.pending.length > 0;
  const settled = {
    ...changed,
    windowStartedAt: pending && change.type === "ack" ? change.now : null,
    failures: 0,
    pause: change.type === "ack" ? state.pause : null,
  };
  const effects: DeliveryEffect[] = [];
  if (!pauseError(settled) && !needsPair(settled)) {
    settled.retryAt = 0;
    effects.push({ type: "cancelTimer" });
  }
  effects.push(
    { type: "retireCovered", position: settled.moves.confirmed },
    { type: "notifyConfirmed" },
    { type: "save" },
    { type: "resolveBarriers" },
  );
  if (!pending) effects.push({ type: "drainDetached" });
  return { state: settled, effects };
}

function replace(
  state: DeliveryState,
  event: Extract<DeliveryEvent, { type: "replace" }>,
): Transition {
  const effects: DeliveryEffect[] = [];
  if (
    state.moves.pending.length &&
    (event.reason === "pair" || event.reason === "conflict")
  ) {
    effects.push({ type: "archive", reason: "conflict", local: state.moves });
    if (event.reason === "pair")
      effects.push(
        { type: "rejectBarriers", error: new MoveDeliveryError(MOVE_CONFLICT) },
        {
          type: "rejectMoves",
          source: "both",
          checkpoint: state.moves.checkpoint,
        },
      );
  }
  if (event.reason === "live" || event.reason === "conflict")
    effects.push({ type: "cancelDelivery" });
  const result = confirmed(state, event);
  return next(result.state, ...effects, ...result.effects);
}

function snapshot(
  state: DeliveryState,
  position: MoveDeliveryState,
  now: number,
  bound: boolean,
  readRevision?: number,
): Transition {
  if (waitingForResult(state)) return next(state);
  if (!validState(position)) {
    const error = new MoveDeliveryError(MOVE_CONFLICT);
    return { ...conflict(state, error, bound), error };
  }
  if (state.admission.kind === "open" && state.admission.incomplete)
    state = { ...state, admission: { kind: "open", incomplete: 0 } };
  const baseline = checkMoveBaseline(state, position, readRevision);
  if (baseline === "stale") return next(state);
  if (baseline !== "accepted")
    return { ...retry(state, baseline), error: baseline };
  const { latest } = state.moves;
  if (coversMovePosition(position, latest)) {
    const result = confirmed(state, {
      type: "replace",
      position,
      variant: state.moves.variant,
    });
    if (position.flatMovesString === latest.flatMovesString) return result;
    return next(result.state, ...result.effects, { type: "remoteAdvance" });
  }
  const result = confirmed(state, { type: "ack", position, now, bound });
  if (result.error) return result;
  const active = result.state.pause
    ? { ...result.state, pause: null }
    : result.state;
  return result.state === state
    ? next(active)
    : next(active, ...result.effects, { type: "pump", verifiedPair: false });
}

function receipt(
  state: DeliveryState,
  event: Extract<DeliveryEvent, { type: "receipt" }>,
): Transition {
  const { moves } = state;
  if (
    moves.requirement?.kind === "finished" ||
    moves.requirement?.kind === "conflict" ||
    waitingForResult(state)
  )
    return next(state);
  const { response, target, restored, end, currentBoard, now, bound } = event;
  const superseded = response.outcome === "superseded";
  const position = superseded ? positionOf(response) : target;
  const hold =
    !restored ||
    (moves.requirement?.kind === "pair" && moves.requirement.held) ||
    (end === "unread" && !currentBoard) ||
    (end === "closing" && needsPair(state));
  if (!hold || !moves.checkpoint) {
    if (!superseded)
      return confirmed(state, { type: "ack", position, now, bound });
    if (coversMovePosition(moves.confirmed, position)) return next(state);
    return snapshot(state, position, now, bound);
  }
  // The receipt proves a prefix, but closing still requires a verified pair.
  const deferred = update(state, {
    type: "deferAck",
    playerId: event.playerId,
    moves: position.flatMovesString,
  });
  const effects: DeliveryEffect[] = [
    { type: "retireCovered", position },
    { type: "saveCheckpoint" },
  ];
  const cancel = extendsHistory(moves.latest, position);
  if (cancel) effects.push({ type: "cancelRead" });
  if (!restored && currentBoard) effects.push({ type: "remoteAdvance" });
  else if (cancel || !event.reading) effects.push({ type: "scheduleRefresh" });
  return { state: deferred, effects };
}

function progress(
  state: DeliveryState,
  event: Extract<DeliveryEvent, { type: "progress" | "waitForResult" }>,
): Transition {
  const effects: DeliveryEffect[] = [];
  const entering = event.recovery && !waitingForResult(state);
  if (entering) {
    effects.push({ type: "cancelDelivery" });
    if (!keepJournal(state.moves)) return { state, effects };
  }
  const changed = update(state, event);
  if (changed === state) return { state, effects };
  if (event.recovery) {
    effects.push({ type: "saveCheckpoint" }, { type: "scheduleRefresh" });
    return {
      state:
        entering && state.pause?.kind !== "snapshot"
          ? { ...changed, retryAt: 0 }
          : changed,
      effects,
    };
  }
  const previous = state.moves.requirement;
  const released =
    previous?.kind === "pair" &&
    previous.held &&
    changed.moves.requirement === null;
  const verified = event.progress !== "stale" && event.progress;
  if (
    released &&
    verified &&
    verified.correctedVariant &&
    event.actor &&
    !coversMovePosition(event.actor, changed.moves.confirmed)
  )
    return replace(changed, {
      type: "replace",
      reason: "pair",
      position: event.actor,
      variant: verified.correctedVariant,
      resetPair: false,
    });
  if (keepJournal(changed.moves))
    effects.push(released ? { type: "save" } : { type: "saveCheckpoint" });
  else if (verified && event.recorded) effects.push({ type: "save" });
  return { state: changed, effects };
}

function waitForHistory(state: DeliveryState, cancelSending = false) {
  const effects: DeliveryEffect[] = [];
  if (cancelSending) effects.push({ type: "cancelDelivery" });
  else if (state.moves.pending.length)
    effects.push({ type: "cancelTimer" }, { type: "cancelRead" });
  if (!state.storageWait) effects.push({ type: "saveCheckpoint" });
  return next(update(state, { type: "verify" }), ...effects);
}

function holdForEnd(state: DeliveryState, sending: boolean) {
  if (!state.moves.pending.length) return next(state);
  if (!needsPair(state)) return waitForHistory(state, sending);
  return sending ? next(state, { type: "cancelDelivery" }) : next(state);
}

function journal(state: DeliveryState, event: JournalEvent): Transition {
  const binding = bindJournal(state.moves, state.storageWait, event);
  switch (binding.kind) {
    case "unread":
      return next({ ...state, storageWait: binding.wait });
    case "blocked":
      return holdForEnd({ ...state, storageWait: binding.wait }, event.sending);
    case "bound":
      return {
        state: { ...withMoves(state, binding.moves), storageWait: null },
        effects: binding.effects,
      };
    case "superseded": {
      const replacement = replace(
        { ...state, storageWait: null },
        {
          type: "replace",
          reason: "pair",
          resetPair: true,
          position: binding.position,
          variant: binding.variant,
        },
      );
      return next(
        replacement.state,
        ...binding.effects,
        ...replacement.effects,
      );
    }
  }
}

function restart(
  active: DeliveryState,
  authorized: boolean,
  verifiedPair: boolean,
): Transition {
  if (!authorized) return next(active);
  switch (deliveryPhase(active)) {
    case "readmission":
    case "finished":
    case "conflict":
      return next(active);
    case "result":
    case "pair":
      return next(active, { type: "resumePair" });
    case "snapshot":
      return next(active, { type: "scheduleRefresh" });
  }
  return next(
    {
      ...active,
      pause: null,
      windowStartedAt: null,
      retryAt: 0,
      failures: 0,
    },
    { type: "cancelTimer" },
    { type: "pump", verifiedPair },
  );
}

export function reduceDelivery(
  state: DeliveryState,
  event: DeliveryEvent,
): Transition {
  switch (event.type) {
    case "queue": {
      if (!event.prepared || !canEnqueue(state)) {
        const paused = pauseError(state);
        const error =
          state.moves.requirement?.kind === "finished"
            ? new MoveDeliveryError(MOVE_FINISHED)
            : needsPair(state) || !paused
              ? new MoveDeliveryError(MOVE_BLOCKED)
              : paused;
        return { ...next(state), error };
      }
      const moves = reduceMoves(state.moves, event);
      if (moves instanceof MoveDeliveryError)
        return { ...next(state), error: moves };
      return next(
        withMoves(state, moves),
        { type: "save" },
        state.pause && !state.suspended
          ? { type: "resume" }
          : { type: "pump", verifiedPair: false },
      );
    }
    case "verify":
      return next(update(state, event));
    case "holdForEnd":
      return holdForEnd(state, event.sending);
    case "waitForHistory":
      return waitForHistory(state);
    case "waitForResult":
    case "progress":
      return progress(state, event);
    case "replace":
      return replace(state, event);
    case "finish": {
      const undelivered =
        !!state.moves.pending.length &&
        !coversMovePosition(event.position, state.moves.latest);
      const result = confirmed(state, {
        type: "finish",
        position: event.position,
        undelivered,
      });
      const effects: DeliveryEffect[] = [{ type: "cancelDelivery" }];
      if (undelivered)
        effects.push({
          type: "archive",
          reason: "finished",
          local: state.moves,
        });
      effects.push(...result.effects);
      if (undelivered)
        effects.push({
          type: "rejectBarriers",
          error: new MoveDeliveryError(MOVE_FINISHED),
        });
      return { state: result.state, effects };
    }
    case "snapshot":
      return snapshot(
        state,
        event.position,
        event.now,
        event.bound,
        event.readRevision,
      );
    case "receipt":
      return receipt(state, event);
    case "storageChanged":
      return next({ ...state, storageWait: "moves" });
    case "journal":
      return journal(state, event);
    case "suspend":
      return next(
        { ...state, suspended: true },
        { type: "cancelTimer" },
        { type: "cancelRead" },
      );
    case "admit": {
      const admitted: DeliveryState = {
        ...state,
        admission: { kind: "open", incomplete: 0 },
      };
      return state.moves.pending.length && needsPair(state)
        ? next(
            { ...admitted, pause: null },
            { type: "cancelRead" },
            { type: "cancelTimer" },
          )
        : next(admitted);
    }
    case "resume":
      return restart({ ...state, suspended: false }, event.authorized, false);
    case "readFailed":
      if (needsPair(state))
        return event.currentBoard ? next(state) : incompletePair(state);
      if (event.reason === "verify" || state.pause?.kind === "snapshot")
        return next(state);
      return event.reason === "conflict"
        ? next(backOff(state, event.now))
        : retry(state, event.error);
    case "verificationExpired":
      return pauseError(state) || !state.moves.pending.length
        ? next(state)
        : retry(state, new MoveDeliveryError(DELIVERY_UNAVAILABLE));
    case "readSettled":
      if (needsVerification(state))
        return next(state, { type: "scheduleRefresh" });
      if (event.reason === "refresh" && !pauseError(state))
        return restart(state, event.authorized, event.verifiedPair);
      if (
        event.reason === "retry" ||
        event.verifiedPair ||
        (event.reason === "verify" && !pauseError(state))
      )
        return next(state, { type: "pump", verifiedPair: event.verifiedPair });
      return next(state);
    case "stop":
      return stop(state, event.reason);
    case "pump":
      return pump(state, event);
    case "pairUnavailable":
      return pairUnavailable(state, event);
    case "incomplete":
      return incompletePair(state);
    case "retry":
      return retry(state, event.error);
    case "conflict":
      return conflict(state, event.error, event.bound);
    case "submissionFailed":
      return failedSubmission(state, event);
  }
}
