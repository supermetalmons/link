import assert from "node:assert/strict";
import test from "node:test";
import {
  classifySubmissionFailure,
  MoveDeliveryError,
} from "../src/connection/moveFailure.ts";
import {
  canEnqueue,
  deliveryPhase,
  initialDelivery,
} from "../src/connection/moveDeliveryState.ts";
import { reduceDelivery } from "../src/connection/moveMachine.ts";
import { storedMoves } from "../src/connection/moveStorage.ts";

/** @typedef {import("../src/connection/moveMachine.ts").DeliveryEvent} Event */
/** @typedef {ReturnType<typeof initialDelivery>} State */
/** @typedef {ReturnType<typeof reduceDelivery>} Change */

const scope = {
  loginUid: "owner",
  inviteId: "abcdefghijk",
  matchId: "abcdefghijk",
  playerId: "host",
};
const opening = { fen: "start", flatMovesString: "" };
const first = { fen: "second", flatMovesString: "a" };
const pair = {
  inviteId: scope.inviteId,
  matchId: scope.matchId,
  revision: 5,
  hostPlayerId: "host",
  guestPlayerId: "guest",
  hostMatch: null,
  guestMatch: null,
};

/** @type {Extract<Event,{type:"pump"}>} */
const send = {
  type: "pump",
  scope,
  now: 100,
  windowMs: 60_000,
  attemptMs: 20_000,
  authorized: true,
  online: true,
  currentBoard: true,
  verifiedPair: false,
  inFlight: [],
};
/** @type {Extract<Event,{type:"receipt"}>} */
const ack = {
  type: "receipt",
  response: {
    ok: true,
    inviteId: scope.inviteId,
    matchId: scope.matchId,
    actorUid: scope.playerId,
    outcome: "applied",
  },
  target: first,
  playerId: scope.playerId,
  end: "ready",
  bound: true,
  restored: true,
  currentBoard: true,
  reading: false,
  now: 110,
};
/** @type {Extract<Event,{type:"submissionFailed"}>} */
const failed = {
  type: "submissionFailed",
  failure: { kind: "transient" },
  now: 130,
  bound: true,
  recorded: true,
  endUnread: false,
  currentBoard: true,
  rejected: null,
};
/** @type {Extract<Event,{type:"journal"}>} */
const journal = {
  type: "journal",
  origin: "attach",
  observedRevision: 0,
  read: null,
  end: "ready",
  sending: false,
  flushing: false,
  currentBoard: true,
  rejectedTargets: undefined,
};
/** @type {Extract<Event,{type:"queue"}>} */
const queue = {
  type: "queue",
  move: { moveFen: "a", fen: first.fen },
  prepared: true,
};
const pending = reduceDelivery(initialDelivery(opening), queue).state;

/** @param {Change} change */
function effects(change) {
  return change.effects.map((effect) => effect.type);
}

/** @param {State} state @param {Event[]} events */
function steps(state, ...events) {
  return events.reduce(
    (current, event) => reduceDelivery(current, event).state,
    state,
  );
}

test("the transport decoder distinguishes rejection, recovery and retry, retaining original errors", () => {
  for (const [code, message, expected] of /** @type {const} */ ([
    ["failed-precondition", "match-state-game-variant-conflict", "variant"],
    ["failed-precondition", "match-invalid", "invalid"],
    ["failed-precondition", "match-move-illegal", "move"],
    ["failed-precondition", "match-move-unapproved", "move"],
    ["failed-precondition", "match-state-ambiguous-pair", "move"],
    ["failed-precondition", "match-state-revision-changed", "move"],
    ["invalid-argument", "invalid-request", "move"],
    ["failed-precondition", "match-move-finished", "finished"],
    ["failed-precondition", "match-move-unpaired", "unpaired"],
    ["failed-precondition", "match-move-blocked", "transient"],
    ["failed-precondition", "new-precondition", "terminal"],
    ["invalid-argument", "invalid-move-request", "terminal"],
    ["permission-denied", "participant-required", "terminal"],
    ["not-found", "missing", "terminal"],
    ["unauthenticated", "authentication-required", "terminal"],
    ["unauthenticated", "authentication-changed", "authenticationChanged"],
    ["aborted", "move-chain-conflict", "chainConflict"],
    ["unavailable", "match-invalid", "transient"],
    ["unavailable", "match-move-illegal", "transient"],
    ["resource-exhausted", "busy", "transient"],
  ])) {
    const error = Object.assign(new Error(message), { code });
    const result = classifySubmissionFailure(error);
    assert.equal(
      result.kind === "outcome" ? result.outcome : result.kind,
      expected,
      message,
    );
    if ("error" in result) assert.equal(result.error, error);
  }
  assert.equal(
    classifySubmissionFailure(new Error("match-move-finished")).kind,
    "outcome",
  );
  assert.equal(
    classifySubmissionFailure(new MoveDeliveryError("match-move-finished"))
      .kind,
    "outcome",
  );
});

test("invalid input leaves the queue untouched and an impossible acknowledgement blocks delivery", () => {
  const invalid = reduceDelivery(pending, {
    ...queue,
    move: { moveFen: "bad-input", fen: "invalid" },
  });
  assert.equal(invalid.error?.message, "invalid-move-output");
  assert.equal(invalid.state, pending);
  assert.deepEqual(invalid.effects, []);

  const conflicting = reduceDelivery(pending, {
    ...ack,
    target: { ...first, fen: "different" },
  });
  assert.equal(conflicting.error?.message, "move-delivery-conflict");
  assert.equal(deliveryPhase(conflicting.state), "conflict");
  assert.equal(conflicting.state.moves.pending, pending.moves.pending);
  assert.deepEqual(effects(conflicting), [
    "abortRequests",
    "rejectBarriers",
    "report",
  ]);
});

test("a rejection archives the old queue before saving its verified baseline and failing dependents", () => {
  const error = new Error("original transport error");
  const change = reduceDelivery(pending, {
    ...failed,
    failure: { kind: "outcome", outcome: "invalid", error },
  });
  assert.equal(deliveryPhase(change.state), "conflict");
  assert.deepEqual(effects(change), [
    "archive",
    "cancelDelivery",
    "saveOutcome",
    "rejectBarriers",
    "report",
    "drainDetached",
  ]);
  assert.deepEqual(change.effects[4], {
    type: "report",
    error,
    source: "both",
  });
  assert.deepEqual(change.effects[0], {
    type: "archive",
    reason: "conflict",
    local: pending.moves,
  });
  assert.equal(pending.moves.pending.length, 1);
  assert.deepEqual(storedMoves(scope, change.state.moves, false), {
    version: 1,
    scope,
    confirmed: opening,
    pending: [],
    rejected: "invalid",
  });
  assert.deepEqual(reduceDelivery(change.state, send).effects, []);
  assert.deepEqual(reduceDelivery(change.state, ack).effects, []);
});

test("terminal transport errors keep the pending history, finished replies request the verified result", () => {
  const error = new Error("original");
  const blocked = reduceDelivery(pending, {
    ...failed,
    failure: { kind: "terminal", error },
  });
  assert.equal(deliveryPhase(blocked.state), "conflict");
  assert.equal(blocked.state.moves.pending, pending.moves.pending);
  assert.deepEqual(effects(blocked), [
    "abortRequests",
    "rejectBarriers",
    "report",
  ]);
  const ended = reduceDelivery(pending, {
    ...failed,
    failure: { kind: "outcome", outcome: "finished", error },
  });
  assert.equal(deliveryPhase(ended.state), "finished");
  assert.equal(ended.state.moves.pending.length, 0);
  assert.equal(storedMoves(scope, ended.state.moves, false).finished, true);
  assert.deepEqual(effects(ended), [
    "archive",
    "cancelDelivery",
    "saveOutcome",
    "rejectBarriers",
    "report",
    "remoteAdvance",
    "drainDetached",
  ]);
});

test("a receipt confirms only its own prefix and later takebacks still need delivery", () => {
  const queued = steps(pending, {
    ...queue,
    move: { moveFen: "undo", fen: opening.fen },
  });
  const change = reduceDelivery(queued, ack);
  assert.deepEqual(change.state.moves.confirmed, first);
  assert.deepEqual(change.state.moves.latest, {
    fen: opening.fen,
    flatMovesString: "a-undo",
  });
  assert.equal(change.state.confirmationVersion, 1);
  assert.deepEqual(effects(change), [
    "cancelTimer",
    "retireCovered",
    "notifyConfirmed",
    "save",
    "resolveBarriers",
  ]);
  assert.equal(change.state.windowStartedAt, ack.now);
  assert.deepEqual(reduceDelivery(change.state, ack), {
    state: change.state,
    effects: [],
  });
  const stale = {
    type: "snapshot",
    position: opening,
    now: 200,
    readRevision: 0,
    bound: true,
  };
  const ignored = reduceDelivery(change.state, { ...stale, type: "snapshot" });
  assert.equal(ignored.state, change.state);
  assert.equal(ignored.error, undefined);
  const behind = reduceDelivery(change.state, {
    ...stale,
    type: "snapshot",
    readRevision: 1,
  });
  assert.equal(deliveryPhase(behind.state), "snapshot");
  assert.equal(behind.error?.message, "move-delivery-snapshot-behind");
  assert.deepEqual(effects(behind), [
    "abortRequests",
    "report",
    "scheduleRefresh",
  ]);
});

test("a move receipt during End Match can advance a checkpoint without resolving its barrier", () => {
  const waiting = steps(
    pending,
    { type: "progress", snapshot: pair, actor: null, recorded: true },
    { type: "verify" },
  );
  const deferred = reduceDelivery(waiting, { ...ack, end: "closing" });
  assert.equal(deliveryPhase(deferred.state), "pair");
  assert.equal(deferred.state.moves.checkpoint?.hostMoves, "a");
  assert.equal(deferred.state.confirmationVersion, 0);
  assert.deepEqual(deferred.state.moves.confirmed, opening);
  assert.deepEqual(effects(deferred), [
    "retireCovered",
    "saveCheckpoint",
    "scheduleRefresh",
  ]);
  const result = steps(deferred.state, {
    type: "waitForResult",
    snapshot: pair,
    recovery: "finish",
  });
  assert.equal(deliveryPhase(result), "result");
  assert.deepEqual(reduceDelivery(result, ack).effects, []);
  const done = reduceDelivery(result, {
    type: "finish",
    position: first,
  });
  assert.ok(effects(done).includes("resolveBarriers"));
  assert.ok(!effects(done).includes("rejectBarriers"));
});

test("pump suppresses duplicate sends and limits distinct requests to two in flight", () => {
  const sent = reduceDelivery(pending, send);
  assert.deepEqual(effects(sent), ["cancelTimer", "submit"]);
  assert.deepEqual(
    reduceDelivery(sent.state, { ...send, inFlight: [1] }).effects,
    [],
  );
  const second = steps(sent.state, {
    ...queue,
    move: { moveFen: "b", fen: "third" },
  });
  const sendingBoth = reduceDelivery(second, { ...send, inFlight: [1] });
  assert.deepEqual(effects(sendingBoth), ["cancelTimer", "submit"]);
  const third = steps(sendingBoth.state, {
    ...queue,
    move: { moveFen: "c", fen: "fourth" },
  });
  assert.deepEqual(
    reduceDelivery(third, { ...send, inFlight: [1, 2] }).effects,
    [],
  );
  assert.deepEqual(effects(reduceDelivery(third, { ...send, inFlight: [2] })), [
    "cancelTimer",
    "submit",
  ]);
});

test("new moves bypass backoff within a bounded retry window", () => {
  const sent = reduceDelivery(pending, send);
  const retry = reduceDelivery(sent.state, failed);
  assert.equal(retry.state.retryAt, 1180);
  assert.deepEqual(reduceDelivery(retry.state, { ...send, now: 180 }).effects, [
    { type: "retryLater", delay: 1000 },
  ]);
  const newer = steps(retry.state, {
    ...queue,
    move: { moveFen: "b", fen: "third" },
  });
  assert.deepEqual(effects(reduceDelivery(newer, { ...send, now: 180 })), [
    "cancelTimer",
    "submit",
  ]);
  const elapsed = reduceDelivery(retry.state, { ...send, now: 60_100 });
  assert.deepEqual(elapsed.effects, [{ type: "read", reason: "verify" }]);
  const expired = reduceDelivery(elapsed.state, {
    type: "verificationExpired",
  });
  assert.equal(deliveryPhase(expired.state), "retry");
  assert.equal(canEnqueue(expired.state), true);
  assert.deepEqual(reduceDelivery(expired.state, send).effects, []);
  assert.ok(!effects(expired).includes("rejectBarriers"));
});

test("an unchanged detached pair after the retry window cools down instead of starting another read", () => {
  const started = steps(
    pending,
    { type: "progress", snapshot: pair, actor: null, recorded: true },
    send,
  );
  const retry = reduceDelivery(started, { ...send, currentBoard: false });
  assert.deepEqual(retry.effects, [{ type: "read", reason: "retry" }]);
  const expired = reduceDelivery(started, {
    ...send,
    now: 60_100,
    verifiedPair: true,
    currentBoard: false,
  });
  assert.equal(deliveryPhase(expired.state), "retry");
  assert.deepEqual(effects(expired), [
    "abortRequests",
    "report",
    "scheduleRefresh",
  ]);
});

test("a chain conflict checks the server before retrying and failed reads respect backoff", () => {
  const sent = steps(pending, send);
  const check = reduceDelivery(sent, {
    ...failed,
    failure: { kind: "chainConflict" },
  });
  assert.deepEqual(check.effects, [{ type: "read", reason: "conflict" }]);
  const error = new Error("offline");
  const failure = reduceDelivery(check.state, {
    type: "readFailed",
    reason: "conflict",
    currentBoard: true,
    error,
    now: 200,
  });
  assert.equal(failure.state.failures, 1);
  assert.deepEqual(failure.effects, []);
  const settled = reduceDelivery(failure.state, {
    type: "readSettled",
    reason: "conflict",
    authorized: true,
    verifiedPair: false,
  });
  assert.deepEqual(settled.effects, []);
  assert.deepEqual(
    reduceDelivery(settled.state, { ...send, now: 250 }).effects,
    [{ type: "retryLater", delay: 1000 }],
  );
  const repeated = steps(settled.state, ...Array(10).fill(failed));
  assert.equal(repeated.retryAt - failed.now, 3000);
  assert.equal(steps(repeated, ack).failures, 0);
});

test("unpaired moves wait for verified histories and preserve a detached retry deadline", () => {
  for (const currentBoard of [true, false]) {
    const waiting = reduceDelivery(pending, {
      ...failed,
      currentBoard,
      failure: { kind: "unpaired" },
    });
    assert.equal(deliveryPhase(waiting.state), "pair");
    assert.deepEqual(effects(waiting), [
      "cancelDelivery",
      "saveCheckpoint",
      currentBoard ? "remoteAdvance" : "scheduleRefresh",
    ]);
    const delayed = steps(waiting.state, {
      type: "pairUnavailable",
      failure: { kind: "retry", retryAfterMs: 44_000 },
      readRevision: 0,
      now: 1000,
    });
    const resumed = reduceDelivery(delayed, {
      type: "resume",
      authorized: true,
    });
    assert.deepEqual(effects(resumed), ["resumePair"]);
    assert.equal(resumed.state.retryAt, 45_000);
    assert.deepEqual(reduceDelivery(resumed.state, send).effects, []);
  }
});

test("replacing a pair cancels dependents of the archived branch before confirming the new position", () => {
  const previous = steps(pending, {
    type: "progress",
    snapshot: pair,
    actor: null,
    recorded: true,
  });
  const held = reduceDelivery(previous, { type: "holdForEnd", sending: true });
  assert.equal(deliveryPhase(held.state), "pair");
  assert.deepEqual(effects(held), ["cancelDelivery", "saveCheckpoint"]);
  const next = reduceDelivery(held.state, {
    type: "replace",
    reason: "pair",
    position: { fen: "guest-replaced", flatMovesString: "" },
    resetPair: true,
    variant: "Classic",
  });
  assert.equal(next.state.moves.checkpoint, null);
  assert.equal(next.state.moves.pending.length, 0);
  assert.equal(next.state.confirmationVersion, 1);
  assert.deepEqual(effects(next), [
    "archive",
    "rejectBarriers",
    "rejectMoves",
    "cancelTimer",
    "retireCovered",
    "notifyConfirmed",
    "save",
    "resolveBarriers",
    "drainDetached",
  ]);
  assert.deepEqual(next.effects[2], {
    type: "rejectMoves",
    source: "both",
    checkpoint: previous.moves.checkpoint,
  });
});

test("missing or unavailable pairs require readmission only for the current confirmation", () => {
  const current = steps(pending, ack, queue, { type: "verify" });
  for (const kind of /** @type {const} */ (["missing", "unavailable"])) {
    const stale = reduceDelivery(current, {
      type: "pairUnavailable",
      failure: { kind },
      readRevision: 0,
      now: 150,
    });
    assert.equal(stale.state, current);
    assert.deepEqual(stale.effects, []);
    const blocked = reduceDelivery(current, {
      type: "pairUnavailable",
      failure: { kind },
      readRevision: 1,
      now: 160,
    });
    assert.equal(deliveryPhase(blocked.state), "readmission");
    assert.deepEqual(effects(blocked), [
      "cancelDelivery",
      "rejectBarriers",
      "report",
    ]);
    assert.ok(blocked.state.admission.kind === "required");
    assert.equal(
      blocked.state.admission.error.code,
      kind === "missing" ? "invite-not-found" : "move-snapshot-unavailable",
    );
    assert.equal(blocked.state.admission.exhausted, false);
  }
});

test("a late failure cannot shorten a pair cooldown, and exhaustion preserves readmission barriers", () => {
  let state = steps(
    pending,
    { type: "progress", snapshot: pair, actor: null, recorded: true },
    { type: "verify" },
    {
      type: "pairUnavailable",
      failure: { kind: "retry", retryAfterMs: 60_000 },
      readRevision: 0,
      now: 1000,
    },
  );
  for (const failure of /** @type {const} */ ([
    { kind: "transient" },
    { kind: "authenticationChanged" },
  ])) {
    const late = reduceDelivery(state, { ...failed, failure });
    assert.equal(late.state.retryAt, 61_000);
    assert.deepEqual(late.effects, []);
  }
  state = steps(state, { type: "incomplete" });
  const exhausted = reduceDelivery(state, { type: "incomplete" });
  assert.equal(deliveryPhase(exhausted.state), "readmission");
  assert.ok(
    exhausted.effects.some(
      (e) => e.type === "rejectBarriers" && e.preserveReadmission,
    ),
  );
  const restored = steps(
    exhausted.state,
    { type: "suspend" },
    { type: "storageChanged" },
    journal,
    { type: "resume", authorized: true },
  );
  assert.equal(deliveryPhase(restored), "readmission");
  assert.deepEqual(reduceDelivery(restored, send).effects, []);
  assert.equal(
    reduceDelivery(restored, queue).error?.message,
    "match-move-blocked",
  );
  assert.equal(deliveryPhase(steps(restored, { type: "admit" })), "pair");
});

test("journal divergence needs a pair before either branch can overwrite the other", () => {
  const storage = {
    getItem() {
      throw new Error("storage access during reduction");
    },
    setItem() {
      throw new Error("storage access during reduction");
    },
    removeItem() {
      throw new Error("storage access during reduction");
    },
  };
  const stored = storedMoves(scope, initialDelivery(opening).moves, false);
  stored.pending = [{ moveFen: "other", fen: "other-fen" }];
  const result = reduceDelivery(pending, {
    ...journal,
    read: { storage, stored },
  });
  assert.equal(result.state.storageWait, "pair");
  assert.deepEqual(effects(result), ["cancelTimer", "cancelRead"]);
  assert.equal(deliveryPhase(result.state), "pair");
  assert.equal(result.state.moves.pending, pending.moves.pending);
  assert.deepEqual(reduceDelivery(result.state, send).effects, []);
  assert.equal(stored.pending.length, 1);
  const accepted = reduceDelivery(initialDelivery(opening), {
    ...journal,
    origin: "initial",
    read: { storage, stored },
  });
  assert.deepEqual(effects(accepted), ["bind"]);
  assert.equal(accepted.state.moves.latest.fen, "other-fen");
});
