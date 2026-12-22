import { canonicalMatch, required } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  countMoveHistory,
  isSubmitMoveRequest,
  MAX_MATCH_MOVE_PREVIOUS_STATES,
  MAX_MATCH_MOVE_REQUEST_BYTES,
} from "@mons/shared/game-sessions";
import { MAX_MATCH_FEN_BYTES } from "@mons/shared/match-protocol";
import {
  MoveDelivery,
  MoveDeliveryError,
  moveDeliveryStorageKey,
} from "../src/connection/moveDelivery.ts";
import { beginMoveRecovery } from "../src/connection/moveRecovery.ts";

/**
 * @typedef {ConstructorParameters<typeof MoveDelivery>[2]} Dependencies
 * @typedef {Parameters<Dependencies["submit"]>[0]} SubmitRequest
 * @typedef {Awaited<ReturnType<Dependencies["submit"]>>} SubmitResponse
 * @typedef {Awaited<ReturnType<Dependencies["read"]>>} ReadResponse
 */
/** @template Data, Value @typedef {Data & { signal: AbortSignal, timeoutMs: number, active: boolean, resolve(value: Value): void, reject(error: unknown): void }} PendingRequest */
const scope = {
  loginUid: "original-login",
  playerId: "actor",
  inviteId: "abcdefghijk",
  matchId: "abcdefghijk",
};
const initial = { fen: "initial-fen", flatMovesString: "" };
const settle = async () => {
  await setImmediate();
  await setImmediate();
};

function fakeClock() {
  let now = 0;
  let nextId = 0;
  /** @type {Map<number, { callback: () => void, at: number }>} */
  const timers = new Map();
  return {
    now: () => now,
    /** @param {() => void} callback @param {number} delayMs */
    setTimer(callback, delayMs) {
      assert.ok(delayMs >= 0);
      const id = ++nextId;
      timers.set(id, { callback, at: now + delayMs });
      return id;
    },
    clearTimer: (
      /** @type {Parameters<NonNullable<Dependencies["clearTimer"]>>[0]} */ id,
    ) => typeof id === "number" && timers.delete(id),
    /**
     * @param {number} milliseconds
     */
    async advance(milliseconds) {
      const end = now + milliseconds;
      let steps = 0;
      while (true) {
        const next = [...timers]
          .filter(([, timer]) => timer.at <= end)
          .sort((left, right) => left[1].at - right[1].at)[0];
        if (!next) break;
        assert.ok(++steps < 1000, "timer loop did not settle");
        timers.delete(next[0]);
        now = next[1].at;
        next[1].callback();
        await settle();
      }
      now = end;
      await settle();
    },
    timers,
  };
}

/** @param {{ start?: typeof initial, online?: boolean, storageFailure?: boolean, records?: Map<string, string>, ignoreAbort?: boolean, retryWindowMs?: number, attemptTimeoutMs?: number, verificationWindowMs?: number, readDetachedMatch?: Dependencies["readDetachedMatch"] }} [options] */
function harness({
  start = initial,
  online = true,
  storageFailure = false,
  records = new Map(),
  ignoreAbort = false,
  retryWindowMs = 60_000,
  attemptTimeoutMs = 20_000,
  verificationWindowMs = 3500,
  readDetachedMatch,
} = {}) {
  const clock = fakeClock();
  /** @type {PendingRequest<{ request: SubmitRequest, authorizedUid: string }, SubmitResponse>[]} */
  const requests = [];
  /** @type {PendingRequest<{}, ReadResponse>[]} */
  const reads = [];
  /** @type {({ error: Error; kind: "storage" | "paused" | "conflict"; })[]} */
  const errors = [];
  /**
   * @type {boolean[]}
   */
  const advances = [];
  let loginUid = scope.loginUid;
  let currentBoard = true;
  let maximumActive = 0;
  /**
   * @template Data, Value
   * @param {PendingRequest<Data, Value>[]} list
   * @param {Data} data
   * @param {Parameters<Dependencies["read"]>[0]} options
   * @returns {Promise<Value>}
   */
  const pending = (list, data, options) =>
    new Promise((resolve, reject) => {
      /** @type {PendingRequest<Data, Value>} */
      const entry = {
        ...data,
        ...options,
        active: true,
        resolve(value) {
          if (!entry.active) return;
          entry.active = false;
          options.signal.removeEventListener("abort", cancel);
          resolve(value);
        },
        reject(error) {
          if (!entry.active) return;
          entry.active = false;
          options.signal.removeEventListener("abort", cancel);
          reject(error);
        },
      };
      const cancel = () => {
        if (!ignoreAbort)
          entry.reject(new MoveDeliveryError("request-aborted"));
      };
      options.signal.addEventListener("abort", cancel, { once: true });
      list.push(entry);
      if (options.signal.aborted) cancel();
      maximumActive = Math.max(
        maximumActive,
        requests.filter((request) => request.active).length,
      );
    });
  /** @type {NonNullable<Dependencies["storage"]>} */
  const storage = {
    getItem: (key) => records.get(key) ?? null,
    setItem: (key, value) => {
      if (storageFailure) throw new Error("storage-quota-exceeded");
      records.set(key, value);
    },
    removeItem: (key) => {
      if (storageFailure) throw new Error("storage-unavailable");
      records.delete(key);
    },
  };
  const outbox = new MoveDelivery(
    scope,
    { ...start, gameVariant: "Classic" },
    {
      storage,
      isAuthorized: () => loginUid === scope.loginUid,
      isCurrentBoard: () => currentBoard,
      isOnline: () => online,
      submit: (request, options) => {
        assert.equal(loginUid, scope.loginUid);
        assert.ok(isSubmitMoveRequest(request));
        return pending(requests, { request, authorizedUid: loginUid }, options);
      },
      read: (options) => pending(reads, {}, options),
      ...(readDetachedMatch && { readDetachedMatch }),
      onError: (error, kind) => errors.push({ error, kind }),
      onRemoteAdvance: () => advances.push(true),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      retryWindowMs,
      attemptTimeoutMs,
      verificationWindowMs,
    },
  );
  return {
    outbox,
    clock,
    requests,
    reads,
    errors,
    advances,
    records,
    key: moveDeliveryStorageKey(scope),
    setOnline: (/** @type {boolean} */ value) => {
      online = value;
    },
    setLogin: (/** @type {string} */ value) => {
      loginUid = value;
    },
    setCurrentBoard: (/** @type {boolean} */ value) => {
      currentBoard = value;
    },
    maximumActive: () => maximumActive,
    stored: () =>
      JSON.parse(required(records.get(moveDeliveryStorageKey(scope)))),
    /**
     * @param {number} index
     */
    /** @param {number} index @param {Exclude<SubmitResponse["outcome"], "superseded">} [outcome] */
    acknowledge(index, outcome = "applied") {
      const entry = required(requests[index]);
      entry.resolve({
        ok: true,
        inviteId: scope.inviteId,
        matchId: scope.matchId,
        actorUid: scope.playerId,
        outcome,
      });
    },
  };
}

/** @param {MoveDelivery} delivery */
function recover(delivery) {
  return beginMoveRecovery(scope.loginUid, scope.inviteId, {
    deliveries: new Map([[moveDeliveryStorageKey(scope), delivery]]),
    confirmedSurrenders: new Set(),
    getDelivery: () => delivery,
  });
}

/** @param {Promise<unknown>} promise */
function observe(promise) {
  /** @type {{ state: "pending" | "fulfilled" | "rejected", error?: Error & { code?: string } }} */
  const outcome = { state: "pending" };
  return Object.assign(outcome, {
    done: promise.then(
      () => {
        outcome.state = "fulfilled";
      },
      (error) => {
        assert.ok(error instanceof Error);
        outcome.state = "rejected";
        outcome.error = error;
      },
    ),
  });
}

test("two in-flight attempts coalesce later inputs and cancel the confirmed predecessor", async (t) => {
  const h = harness();
  t.after(() => h.outbox.pause());
  for (const [move, fen] of /** @type {const} */ ([
    ["a", "a-fen"],
    ["b", "b-fen"],
    ["z", "a-fen"],
    ["c", "c-fen"],
  ])) {
    h.outbox.enqueue(move, fen);
  }
  const completed = observe(h.outbox.flush());
  assert.equal(h.requests.length, 2);
  assert.deepEqual(
    h.requests.map(({ request }) => request.flatMovesString),
    ["a", "a-b"],
  );
  h.acknowledge(1);
  await settle();
  assert.equal(h.requests.length, 3);
  assert.equal(required(h.requests[0]).signal.aborted, true);
  assert.equal(required(h.requests[0]).active, false);
  assert.equal(required(h.requests[1]).signal.aborted, false);
  assert.equal(required(h.requests[2]).request.previousFlatMovesString, "a-b");
  assert.equal(required(h.requests[2]).request.flatMovesString, "a-b-z-c");
  assert.deepEqual(required(h.requests[2]).request.previousStates, [
    { moveCount: 2, fen: "b-fen" },
    { moveCount: 3, fen: "a-fen" },
  ]);
  h.acknowledge(2);
  await completed.done;
  assert.equal(completed.state, "fulfilled");
  assert.equal(h.outbox.hasPendingMoves, false);
  assert.deepEqual(h.outbox.latest, {
    fen: "c-fen",
    flatMovesString: "a-b-z-c",
  });
  assert.equal(h.maximumActive(), 2);
  assert.equal(h.records.size, 0);
  assert.deepEqual(h.errors, []);
});

test("a cumulative acknowledgement frees both slots even if an obsolete request ignores cancellation", async (t) => {
  const h = harness({ ignoreAbort: true });
  t.after(() => h.outbox.pause());
  h.outbox.enqueue("a", "a-fen");
  h.outbox.enqueue("b", "b-fen");
  const earlier = observe(h.outbox.flush());
  h.outbox.enqueue("c", "c-fen");
  h.acknowledge(1, "already-applied");
  await earlier.done;
  assert.equal(earlier.state, "fulfilled");
  const first = required(h.requests[0]);
  assert.equal(first.signal.aborted, true);
  const latest = h.outbox.enqueue("d", "d-fen");
  const later = observe(h.outbox.flush());
  assert.deepEqual(
    h.requests.slice(2).map(({ request }) => request.flatMovesString),
    ["a-b-c", "a-b-c-d"],
  );
  const revision = h.outbox.confirmationVersion;
  first.resolve({
    ok: true,
    inviteId: scope.inviteId,
    matchId: scope.matchId,
    actorUid: scope.playerId,
    outcome: "superseded",
    fen: "other-fen",
    flatMovesString: "a-other",
  });
  await settle();
  assert.equal(h.outbox.confirmationVersion, revision);
  assert.deepEqual(h.outbox.latest, latest);
  assert.equal(later.state, "pending");
  assert.equal(required(h.requests[2]).signal.aborted, false);
  assert.equal(required(h.requests[3]).signal.aborted, false);
  h.acknowledge(3);
  await later.done;
  assert.equal(later.state, "fulfilled");
  assert.equal(required(h.requests[2]).signal.aborted, true);
  required(h.requests[2]).reject(new MoveDeliveryError("match-move-finished"));
  await settle();
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.advances, []);
  assert.equal(h.records.size, 0);
  assert.equal(h.clock.timers.size, 0);
});

test("live echoes preserve pending moves until an authorized extension covers the whole local history", async (t) => {
  const h = harness({ ignoreAbort: true });
  t.after(() => h.outbox.pause());
  const first = h.outbox.enqueue("a", "a-fen");
  const displayed = h.outbox.enqueue("b", "b-fen");
  const flushed = observe(h.outbox.flush());
  const remote = { fen: "a-fen", flatMovesString: "a-b-z" };
  const stored = h.stored();
  for (const incoming of [
    initial,
    first,
    displayed,
    { ...displayed, fen: "other" },
    { ...remote, fen: " " },
    { ...remote, flatMovesString: "a-bb-z" },
  ]) {
    assert.equal(h.outbox.acceptLiveAdvance(displayed, incoming), false);
  }
  assert.equal(h.outbox.acceptLiveAdvance(first, displayed), false);
  assert.equal(
    h.outbox.acceptLiveAdvance(first, {
      ...remote,
      flatMovesString: "a-other",
    }),
    false,
  );
  h.setLogin("other");
  assert.equal(h.outbox.acceptLiveAdvance(displayed, remote), false);
  h.setLogin(scope.loginUid);
  assert.deepEqual(h.stored(), stored);
  assert.equal(h.outbox.confirmationVersion, 0);
  assert.equal(flushed.state, "pending");
  assert.ok(h.requests.every(({ signal }) => !signal.aborted));

  const refreshing = h.outbox.refresh();
  assert.equal(h.outbox.acceptLiveAdvance(displayed, remote), true);
  await flushed.done;
  assert.equal(flushed.state, "fulfilled");
  assert.ok(h.requests.every(({ signal }) => signal.aborted));
  assert.equal(h.records.size, 0);
  assert.equal(h.outbox.acceptLiveAdvance(remote, remote), false);
  assert.equal(h.outbox.confirmationVersion, 1);
  assert.deepEqual(h.outbox.latest, remote);

  h.outbox.enqueue("c", "c-fen");
  required(h.reads[0]).reject(new Error("late read failed"));
  await refreshing;
  h.acknowledge(0);
  h.acknowledge(1);
  await settle();
  assert.equal(
    required(h.requests[2]).request.previousFlatMovesString,
    "a-b-z",
  );
  assert.equal(required(h.requests[2]).signal.aborted, false);
  h.acknowledge(2);
  await h.outbox.flush();
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.advances, []);
});

test("a matching live snapshot can restore a board already superseded by a receipt", async (t) => {
  const h = harness();
  t.after(() => h.outbox.pause());
  const displayed = h.outbox.enqueue("a", "a-fen");
  const remote = { flatMovesString: "a-b", fen: "b-fen" };
  required(h.requests[0]).resolve({
    ok: true,
    inviteId: scope.inviteId,
    matchId: scope.matchId,
    actorUid: scope.playerId,
    outcome: "superseded",
    ...remote,
  });
  await h.outbox.flush();
  assert.throws(() => h.outbox.reconcile(initial), /snapshot-behind/);
  assert.equal(h.outbox.acceptLiveAdvance(displayed, remote), true);
  assert.equal(h.outbox.canEnqueue, true);
  assert.equal(h.clock.timers.size, 0);
  assert.equal(h.outbox.acceptLiveAdvance(remote, remote), false);
  assert.equal(h.outbox.confirmationVersion, 1);
  assert.deepEqual(h.advances, [true]);
});

test("an exact live snapshot clears a stale read without replaying a move", async (t) => {
  const base = { fen: "a-fen", flatMovesString: "a" };
  const h = harness({ start: base, ignoreAbort: true });
  t.after(() => h.outbox.pause());
  assert.throws(() => h.outbox.reconcile(initial), /snapshot-behind/);
  for (const remote of [
    initial,
    { ...base, fen: "other" },
    { ...base, flatMovesString: "z" },
  ]) {
    assert.equal(h.outbox.acceptLiveAdvance(base, remote), false);
    assert.equal(h.outbox.canEnqueue, false);
  }
  h.setLogin("other");
  assert.equal(h.outbox.acceptLiveAdvance(base, base), false);
  assert.equal(h.outbox.canEnqueue, false);
  h.setLogin(scope.loginUid);

  await h.clock.advance(15_000);
  const read = required(h.reads[0]);
  assert.equal(h.outbox.acceptLiveAdvance(base, base), false);
  assert.equal(h.outbox.canEnqueue, true);
  assert.equal(h.outbox.confirmationVersion, 0);
  assert.equal(read.signal.aborted, true);
  h.outbox.enqueue("b", "b-fen");
  read.resolve(initial);
  await settle();
  assert.equal(required(h.requests[0]).signal.aborted, false);
  h.acknowledge(0);
  await h.outbox.flush();
  assert.equal(h.clock.timers.size, 0);
  assert.deepEqual(h.advances, []);
});

test("a live echo cannot clear a conflicting baseline", (t) => {
  const h = harness();
  t.after(() => h.outbox.pause());
  assert.throws(
    () => h.outbox.reconcile({ ...initial, fen: "other" }),
    /baseline-conflict/,
  );
  assert.equal(h.outbox.acceptLiveAdvance(initial, initial), false);
  assert.equal(h.outbox.canEnqueue, false);
});

test("snapshots release only covered attempts and send the queued suffix immediately", async (t) => {
  const h = harness({ ignoreAbort: true });
  t.after(() => h.outbox.pause());
  const first = h.outbox.enqueue("a", "a-fen");
  const earlier = observe(h.outbox.flush());
  h.outbox.enqueue("b", "b-fen");
  const latest = h.outbox.enqueue("c", "c-fen");
  const later = observe(h.outbox.flush());
  assert.deepEqual(h.outbox.reconcile(first), latest);
  assert.equal(required(h.requests[0]).signal.aborted, true);
  assert.equal(required(h.requests[1]).signal.aborted, false);
  assert.equal(required(h.requests[2]).request.previousFlatMovesString, "a");
  assert.equal(required(h.requests[2]).request.flatMovesString, "a-b-c");
  await earlier.done;
  assert.equal(earlier.state, "fulfilled");
  assert.equal(later.state, "pending");
  assert.deepEqual(h.outbox.reconcile(latest), latest);
  assert.equal(required(h.requests[1]).signal.aborted, true);
  assert.equal(required(h.requests[2]).signal.aborted, true);
  await later.done;
  assert.equal(later.state, "fulfilled");
  assert.equal(h.records.size, 0);
  const revision = h.outbox.confirmationVersion;
  h.outbox.enqueue("d", "d-fen");
  h.outbox.enqueue("e", "e-fen");
  assert.equal(h.requests.length, 5);
  assert.equal(
    required(h.requests[4]).request.previousFlatMovesString,
    "a-b-c",
  );
  h.acknowledge(0);
  h.acknowledge(1);
  h.acknowledge(2);
  await settle();
  assert.equal(h.outbox.confirmationVersion, revision);
  assert.equal(h.requests.length, 5);
  h.acknowledge(4);
  await settle();
  assert.equal(h.outbox.hasPendingMoves, false);
  assert.deepEqual(h.errors, []);
});

test("offline journals split at 64 checkpoints and drain the remaining suffix", async (t) => {
  const h = harness({ online: false });
  t.after(() => h.outbox.pause());
  for (let index = 0; index < 70; index++)
    h.outbox.enqueue(`m${index}`, `f${index}`);
  assert.equal(h.requests.length, 0);
  assert.equal(h.stored().pending.length, 70);
  const completed = observe(h.outbox.flush());
  h.setOnline(true);
  h.outbox.resume();
  assert.equal(
    required(h.requests[0]).request.previousStates.length,
    MAX_MATCH_MOVE_PREVIOUS_STATES,
  );
  assert.equal(
    countMoveHistory(required(h.requests[0]).request.flatMovesString),
    64,
  );
  h.acknowledge(0);
  await settle();
  assert.equal(h.requests.length, 2);
  assert.equal(required(h.requests[1]).request.previousStates.length, 6);
  assert.equal(required(h.requests[1]).request.previousStates[0].moveCount, 64);
  assert.equal(
    countMoveHistory(required(h.requests[1]).request.flatMovesString),
    70,
  );
  assert.equal(completed.state, "pending");
  h.acknowledge(1);
  await completed.done;
  assert.equal(completed.state, "fulfilled");
  assert.equal(h.outbox.hasPendingMoves, false);
  assert.equal(h.records.size, 0);
});

test("large escaped FEN checkpoints split below the complete 1 MiB envelope", async (t) => {
  const largeFen = "\u0000".repeat(MAX_MATCH_FEN_BYTES);
  const h = harness({
    online: false,
    start: { fen: largeFen, flatMovesString: "" },
  });
  t.after(() => h.outbox.pause());
  for (let index = 0; index < 20; index++)
    h.outbox.enqueue(`m${index}`, largeFen);
  h.setOnline(true);
  h.outbox.resume();
  const completed = observe(h.outbox.flush());
  for (let index = 0; h.outbox.hasPendingMoves; index++) {
    assert.ok(index < 20);
    const { request } = required(h.requests[index]);
    assert.ok(request.previousStates.length < 20);
    assert.ok(
      Buffer.byteLength(JSON.stringify(request)) <=
        MAX_MATCH_MOVE_REQUEST_BYTES,
    );
    assert.ok(isSubmitMoveRequest(request));
    h.acknowledge(index);
    await settle();
  }
  await completed.done;
  assert.equal(completed.state, "fulfilled");
  assert.ok(h.requests.length > 1);
  assert.equal(countMoveHistory(h.outbox.latest.flatMovesString), 20);
  assert.deepEqual(h.errors, []);
});

test("storage failures report once while the in-memory journal remains deliverable", async (t) => {
  const h = harness({ storageFailure: true });
  t.after(() => h.outbox.pause());
  h.outbox.enqueue("a", "a-fen");
  h.outbox.enqueue("b", "b-fen");
  assert.deepEqual(h.outbox.latest, { fen: "b-fen", flatMovesString: "a-b" });
  assert.equal(h.errors.length, 1);
  assert.equal(required(h.errors[0]).kind, "storage");
  const completed = observe(h.outbox.flush());
  h.acknowledge(1);
  await completed.done;
  h.acknowledge(0);
  await settle();
  assert.equal(completed.state, "fulfilled");
  assert.equal(h.outbox.hasPendingMoves, false);
  assert.equal(h.errors.length, 1);
});

test("authentication pause retains pending actions and dispatch resumes only for the original login", async (t) => {
  const h = harness();
  t.after(() => h.outbox.pause());
  h.outbox.enqueue("a", "a-fen");
  const completed = observe(h.outbox.flush());
  h.setLogin("another-login");
  h.outbox.pause();
  await settle();
  assert.equal(completed.state, "rejected");
  assert.equal(
    required(completed.error).message,
    "move-authentication-changed",
  );
  assert.equal(required(h.requests[0]).signal.aborted, true);
  assert.equal(h.stored().pending.length, 1);
  h.outbox.resume();
  await h.clock.advance(60_000);
  assert.equal(h.requests.length, 1);
  h.setLogin(scope.loginUid);
  h.outbox.resume();
  const resumed = observe(h.outbox.flush());
  assert.equal(h.requests.length, 2);
  assert.deepEqual(
    required(h.requests[1]).request,
    required(h.requests[0]).request,
  );
  assert.equal(required(h.requests[1]).authorizedUid, scope.loginUid);
  h.acknowledge(1, "already-applied");
  await resumed.done;
  assert.equal(resumed.state, "fulfilled");
  assert.equal(h.outbox.hasPendingMoves, false);
});

test("partial same-match recovery retains the optimistic suffix and disregards an older read revision", async (t) => {
  const h = harness({ online: false });
  t.after(() => h.outbox.pause());
  h.outbox.enqueue("a", "a-fen");
  h.outbox.enqueue("b", "b-fen");
  const readRevision = h.outbox.confirmationVersion;
  const latest = h.outbox.reconcile({ fen: "a-fen", flatMovesString: "a" });
  assert.deepEqual(latest, { fen: "b-fen", flatMovesString: "a-b" });
  assert.deepEqual(h.stored().confirmed, {
    fen: "a-fen",
    flatMovesString: "a",
  });
  assert.deepEqual(h.stored().pending, [{ moveFen: "b", fen: "b-fen" }]);
  assert.deepEqual(h.outbox.reconcile(initial, readRevision), latest);
  assert.equal(h.outbox.isConflicted, false);
  assert.deepEqual(h.errors, []);
  const restored = harness({
    records: h.records,
    start: initial,
    online: false,
  });
  t.after(() => restored.outbox.pause());
  assert.deepEqual(restored.outbox.latest, latest);
  assert.deepEqual(
    restored.outbox.reconcile({ fen: "a-fen", flatMovesString: "a" }),
    latest,
  );
  restored.setOnline(true);
  restored.outbox.resume();
  assert.equal(
    required(restored.requests[0]).request.previousFlatMovesString,
    "a",
  );
  restored.acknowledge(0);
  await settle();
  assert.equal(restored.outbox.hasPendingMoves, false);
});

test("a current snapshot behind the confirmed baseline pauses without archiving or discarding actions", async (t) => {
  const base = { fen: "a-fen", flatMovesString: "a" };
  const h = harness({ online: false, start: base });
  t.after(() => h.outbox.pause());
  h.outbox.enqueue("b", "b-fen");
  const completed = observe(h.outbox.flush());
  assert.throws(
    () => h.outbox.reconcile(initial),
    /move-delivery-snapshot-behind/,
  );
  await settle();
  assert.equal(completed.state, "pending");
  assert.equal(h.outbox.isConflicted, false);
  assert.equal(h.outbox.hasPendingMoves, true);
  assert.equal(h.records.has(`${h.key}:conflict`), false);
  h.outbox.resetAfterConflict(initial);
  assert.deepEqual(h.outbox.latest, { fen: "b-fen", flatMovesString: "a-b" });
  assert.throws(
    () => h.outbox.enqueue("c", "c-fen"),
    /move-delivery-snapshot-behind/,
  );
  h.outbox.reconcile(base);
  h.setOnline(true);
  h.outbox.resume();
  h.acknowledge(0);
  await completed.done;
  assert.equal(completed.state, "fulfilled");
  assert.equal(h.outbox.hasPendingMoves, false);
});

for (const [code, snapshot] of Object.entries({
  "move-delivery-snapshot-behind": initial,
  "move-delivery-baseline-conflict": { fen: "other-fen", flatMovesString: "a" },
})) {
  test(`${code} survives reconnect release, another cancellation and failed refresh`, async (t) => {
    const base = { fen: "a-fen", flatMovesString: "a" };
    const h = harness({ online: false, start: base });
    t.after(() => h.outbox.pause());
    const latest = h.outbox.enqueue("b", "b-fen");
    const earlier = observe(h.outbox.flush());
    const recovery = recover(h.outbox);
    recovery.beforeRead();
    h.setOnline(true);
    assert.throws(
      () =>
        recovery.reconcile(
          scope.matchId,
          scope.playerId,
          canonicalMatch(snapshot),
        ),
      { code },
    );
    recovery.release();
    assert.equal(h.requests.length, 0);
    assert.equal(h.outbox.acceptLiveAdvance(latest, latest), false);
    assert.equal(h.outbox.acceptLiveAdvance(base, base), false);
    assert.equal(h.outbox.canEnqueue, false);
    assert.throws(() => h.outbox.enqueue("c", "c-fen"), { code });

    const replacement = recover(h.outbox);
    replacement.beforeRead();
    await h.clock.advance(15_000);
    const wake = h.outbox.refresh();
    assert.equal(h.reads.length, 0);
    await wake;
    replacement.release();
    const later = observe(h.outbox.flush());
    assert.equal(h.requests.length, 0);
    await h.clock.advance(15_000);
    assert.equal(h.reads.length, 1);
    required(h.reads[0]).reject(new Error("unavailable"));
    await settle();
    assert.throws(() => h.outbox.enqueue("c", "c-fen"), { code });
    assert.deepEqual(h.outbox.latest, latest);
    assert.equal(earlier.state, "pending");
    assert.equal(later.state, "pending");
    assert.equal(h.requests.length, 0);

    await h.clock.advance(15_000);
    required(h.reads[1]).resolve(base);
    await settle();
    assert.equal(h.outbox.canEnqueue, true);
    assert.equal(h.requests.length, 1);
    assert.equal(required(h.requests[0]).request.previousFlatMovesString, "a");
    assert.equal(required(h.requests[0]).request.flatMovesString, "a-b");
    h.acknowledge(0);
    await Promise.all([earlier.done, later.done]);
    assert.equal(earlier.state, "fulfilled");
    assert.equal(later.state, "fulfilled");
    assert.equal(h.records.size, 0);
    assert.equal(h.clock.timers.size, 0);
  });
}

for (const phase of ["before", "during", "after"]) {
  test(`queued moves survive a missing or stale refresh ${phase} admission`, async (t) => {
    const base = { fen: "a-fen", flatMovesString: "a" };
    const h = harness({ start: base, online: false, ignoreAbort: true });
    t.after(() => h.outbox.pause());
    const latest = h.outbox.enqueue("b", "b-fen");
    const completed = observe(h.outbox.flush());
    assert.throws(() => h.outbox.reconcile(initial), /snapshot-behind/);
    h.setOnline(true);
    await h.clock.advance(15_000);
    const read = required(h.reads[0]);
    if (phase === "before") {
      read.resolve(null);
      await settle();
      assert.deepEqual(h.advances, [true]);
      assert.equal(h.outbox.canEnqueue, false);
      assert.equal(h.clock.timers.size, 1);
    }
    const recovery = recover(h.outbox);
    recovery.beforeRead();
    if (phase !== "before") assert.equal(read.signal.aborted, true);
    if (phase === "during") {
      read.resolve(null);
      await settle();
    }
    recovery.reconcile(scope.matchId, scope.playerId, canonicalMatch(base));
    recovery.release();
    if (phase === "after") read.resolve(initial);
    await settle();
    assert.equal(completed.state, "pending");
    assert.equal(h.outbox.canEnqueue, true);
    assert.equal(h.records.has(`${h.key}:conflict`), false);
    assert.deepEqual(h.outbox.latest, latest);
    assert.equal(required(h.requests[0]).request.flatMovesString, "a-b");
    assert.equal(required(h.requests[0]).signal.aborted, false);
    h.acknowledge(0);
    await completed.done;
    assert.equal(completed.state, "fulfilled");
    assert.equal(h.clock.timers.size, 0);
  });
}

test("a detached board stops polling unless it still has pending moves", async (t) => {
  const base = { fen: "a-fen", flatMovesString: "a" };
  for (const pending of [false, true]) {
    const h = harness({ start: base, online: false });
    t.after(() => h.outbox.pause());
    if (pending) h.outbox.enqueue("b", "b-fen");
    assert.throws(
      () => h.outbox.reconcile({ ...base, fen: "other" }),
      /baseline-conflict/,
    );
    h.setOnline(true);
    assert.equal(h.clock.timers.size, 1);
    h.setCurrentBoard(false);
    await h.clock.advance(15_000);
    assert.equal(h.reads.length, pending ? 1 : 0);
    if (pending) {
      required(h.reads[0]).resolve(null);
      await settle();
      assert.deepEqual(h.advances, []);
      assert.equal(h.outbox.isConflicted, false);
      await h.clock.advance(15_000);
      required(h.reads[1]).resolve(base);
      await settle();
      assert.equal(required(h.requests[0]).request.flatMovesString, "a-b");
      h.acknowledge(0);
      await h.outbox.flush();
    }
    assert.equal(h.outbox.hasPendingMoves, false);
    assert.equal(h.clock.timers.size, 0);
  }
});

test("admission cancels an in-flight verification without losing queued moves", async (t) => {
  const h = harness({ ignoreAbort: true, retryWindowMs: 20 });
  t.after(() => h.outbox.pause());
  h.outbox.enqueue("a", "a-fen");
  const completed = observe(h.outbox.flush());
  await h.clock.advance(20);
  required(h.requests[0]).reject(new Error("unavailable"));
  await settle();
  const read = required(h.reads[0]);
  const recovery = recover(h.outbox);
  recovery.beforeRead();
  assert.equal(read.signal.aborted, true);
  recovery.reconcile(scope.matchId, scope.playerId, canonicalMatch(initial));
  recovery.release();
  read.resolve({ fen: "other-fen", flatMovesString: "other" });
  await settle();
  assert.equal(completed.state, "pending");
  assert.equal(required(h.requests[1]).request.flatMovesString, "a");
  h.acknowledge(1);
  await completed.done;
  assert.equal(completed.state, "fulfilled");
  assert.deepEqual(h.errors, []);
});

for (const timing of ["before", "after"]) {
  test(`a partial acknowledgement ${timing} a rate limit preserves the detached retry deadline`, async (t) => {
    const limited = Promise.withResolvers();
    const h = harness({
      start: { fen: "a-fen", flatMovesString: "a" },
      ignoreAbort: true,
      readDetachedMatch: async () => {
        await limited.promise;
        return { kind: "retry", retryAfterMs: 60_000 };
      },
    });
    t.after(() => h.outbox.pause());
    h.outbox.enqueue("b", "b-fen");
    h.outbox.suspend();
    h.outbox.enqueue("c", "c-fen");
    assert.throws(() => h.outbox.reconcile(initial), /snapshot-behind/);
    h.outbox.resume();
    h.setCurrentBoard(false);
    await h.clock.advance(15_000);
    required(h.reads[0]).resolve(null);
    await settle();
    if (timing === "before") h.acknowledge(0);
    await settle();
    limited.resolve(undefined);
    await settle();
    if (timing === "after") h.acknowledge(0);
    await settle();
    void h.outbox.refresh();
    await h.clock.advance(59_999);
    assert.equal(h.reads.length, 1);
    await h.clock.advance(1);
    assert.equal(h.reads.length, 2);
  });
}

test("a late acknowledgement during a stale refresh keeps recovery scheduled", async (t) => {
  const base = { fen: "a-fen", flatMovesString: "a" };
  const h = harness({ start: base, ignoreAbort: true });
  t.after(() => h.outbox.pause());
  const accepted = h.outbox.enqueue("b", "b-fen");
  const recovery = recover(h.outbox);
  recovery.beforeRead();
  h.outbox.enqueue("c", "c-fen");
  assert.throws(
    () =>
      recovery.reconcile(
        scope.matchId,
        scope.playerId,
        canonicalMatch(initial),
      ),
    /move-delivery-snapshot-behind/,
  );
  recovery.release();
  await h.clock.advance(15_000);
  h.acknowledge(0);
  await settle();
  required(h.reads[0]).resolve(base);
  await settle();
  assert.equal(h.requests.length, 1);
  await h.clock.advance(15_000);
  required(h.reads[1]).resolve(accepted);
  await settle();
  assert.equal(required(h.requests[1]).request.previousFlatMovesString, "a-b");
  h.acknowledge(1);
  await h.outbox.flush();
});

test("a valid refresh cannot release a pending reconnect's suspension", async (t) => {
  const h = harness({ online: false });
  t.after(() => h.outbox.pause());
  h.outbox.enqueue("a", "a-fen");
  const refreshing = h.outbox.refresh();
  const recovery = recover(h.outbox);
  recovery.beforeRead();
  h.setOnline(true);
  required(h.reads[0]).resolve(initial);
  await refreshing;
  assert.equal(h.requests.length, 0);
  recovery.release();
  assert.equal(h.requests.length, 1);
  h.acknowledge(0);
  await h.outbox.flush();
});

test("a divergent branch archives pending state on reset and ignores late pre-reset acknowledgements", async (t) => {
  const h = harness({ ignoreAbort: true });
  t.after(() => h.outbox.pause());
  h.outbox.enqueue("a", "a-fen");
  const completed = observe(h.outbox.flush());
  const remote = { fen: "different-fen", flatMovesString: "other" };
  assert.throws(() => h.outbox.reconcile(remote), /move-delivery-conflict/);
  await completed.done;
  assert.equal(completed.state, "rejected");
  assert.equal(h.outbox.isConflicted, true);
  assert.equal(h.outbox.canEnqueue, false);
  const previousRecord = h.stored();
  h.outbox.resetAfterConflict(remote);
  assert.equal(h.outbox.canEnqueue, true);
  assert.deepEqual(
    JSON.parse(required(h.records.get(`${h.key}:conflict`))),
    previousRecord,
  );
  assert.equal(h.records.has(h.key), false);
  h.outbox.enqueue("next", "next-fen");
  assert.equal(h.requests.length, 2);
  h.acknowledge(0);
  await settle();
  assert.deepEqual(h.outbox.latest, {
    fen: "next-fen",
    flatMovesString: "other-next",
  });
  assert.equal(h.outbox.hasPendingMoves, true);
  h.acknowledge(1);
  await settle();
  assert.equal(h.outbox.hasPendingMoves, false);
  assert.equal(h.outbox.isConflicted, false);
});

test("equal history with a different checkpoint FEN is a conflict, not a partial acknowledgement", (t) => {
  const h = harness({ online: false });
  t.after(() => h.outbox.pause());
  h.outbox.enqueue("a", "a-fen");
  h.outbox.enqueue("b", "b-fen");
  assert.throws(
    () => h.outbox.reconcile({ fen: "wrong-a-fen", flatMovesString: "a" }),
    /move-delivery-conflict/,
  );
  assert.equal(h.outbox.isConflicted, true);
  assert.equal(h.stored().pending.length, 2);
});

test("a flush barrier waits only for actions accepted before that barrier", async (t) => {
  const h = harness();
  t.after(() => h.outbox.pause());
  h.outbox.enqueue("a", "a-fen");
  const earlier = observe(h.outbox.flush());
  h.outbox.enqueue("b", "b-fen");
  const later = observe(h.outbox.flush());
  h.acknowledge(0);
  await earlier.done;
  assert.equal(earlier.state, "fulfilled");
  assert.equal(later.state, "pending");
  assert.equal(h.outbox.hasPendingMoves, true);
  assert.equal(h.stored().pending.length, 1);
  h.acknowledge(1);
  await later.done;
  assert.equal(later.state, "fulfilled");
});

test("hydration suspension keeps barriers and pending actions while blocking new dispatch", async (t) => {
  const h = harness({ online: false });
  t.after(() => h.outbox.pause());
  h.outbox.enqueue("a", "a-fen");
  const completed = observe(h.outbox.flush());
  h.outbox.suspend();
  h.setOnline(true);
  assert.equal(h.outbox.canEnqueue, true);
  h.outbox.enqueue("b", "b-fen");
  await settle();
  assert.equal(h.requests.length, 0);
  assert.equal(completed.state, "pending");
  h.outbox.reconcile(initial);
  h.outbox.resume();
  assert.equal(h.requests.length, 1);
  assert.equal(required(h.requests[0]).request.flatMovesString, "a-b");
  h.acknowledge(0);
  await completed.done;
  assert.equal(completed.state, "fulfilled");
});

test("transient exhaustion retains journal and barriers and recovers after cooldown without a new online event", async (t) => {
  const h = harness({
    retryWindowMs: 20,
    attemptTimeoutMs: 20,
    verificationWindowMs: 10,
  });
  t.after(() => h.outbox.pause());
  h.outbox.enqueue("a", "a-fen");
  const completed = observe(h.outbox.flush());
  await h.clock.advance(20);
  required(h.requests[0]).reject(
    Object.assign(new Error("upstream-unavailable"), { code: "unavailable" }),
  );
  await settle();
  assert.equal(h.reads.length, 1);
  required(h.reads[0]).resolve(initial);
  await settle();
  await h.clock.advance(10);
  assert.equal(h.outbox.hasPendingMoves, true);
  assert.equal(h.stored().pending.length, 1);
  assert.equal(completed.state, "pending");
  await h.clock.advance(14_999);
  assert.equal(h.requests.length, 1);
  await h.clock.advance(1);
  for (const read of h.reads.filter((entry) => entry.active))
    read.resolve(initial);
  await settle();
  assert.equal(h.requests.length, 2);
  assert.deepEqual(
    required(h.requests[1]).request,
    required(h.requests[0]).request,
  );
  h.acknowledge(1, "already-applied");
  await completed.done;
  assert.equal(completed.state, "fulfilled");
  assert.equal(h.outbox.hasPendingMoves, false);
  assert.equal(h.records.has(h.key), false);
});

test("permanent submission errors reject barriers and never auto-resume", async (t) => {
  const h = harness();
  t.after(() => h.outbox.pause());
  h.outbox.enqueue("a", "a-fen");
  const completed = observe(h.outbox.flush());
  required(h.requests[0]).reject(
    Object.assign(new Error("participant-required"), {
      code: "permission-denied",
    }),
  );
  await completed.done;
  assert.equal(completed.state, "rejected");
  assert.equal(h.outbox.isConflicted, true);
  assert.equal(h.stored().pending.length, 1);
  await h.clock.advance(120_000);
  assert.equal(h.requests.length, 1);
  assert.equal(h.reads.length, 0);
});

test("regular acknowledgements keep a continuously nonempty journal healthy beyond 60 seconds", async (t) => {
  const h = harness();
  t.after(() => h.outbox.pause());
  h.outbox.enqueue("m0", "f0");
  h.outbox.enqueue("m1", "f1");
  for (let round = 0; round < 15; round++) {
    await h.clock.advance(5000);
    h.outbox.enqueue(`m${round + 2}`, `f${round + 2}`);
    const earliest = h.requests.findIndex((request) => request.active);
    assert.ok(earliest >= 0);
    h.acknowledge(earliest);
    await settle();
    assert.equal(h.outbox.hasPendingMoves, true);
    assert.equal(h.reads.length, 0);
    assert.deepEqual(h.errors, []);
  }
  assert.equal(h.clock.now(), 75_000);
  const completed = observe(h.outbox.flush());
  while (h.outbox.hasPendingMoves) {
    const latest = h.requests.findLastIndex((request) => request.active);
    assert.ok(latest >= 0);
    h.acknowledge(latest);
    await settle();
  }
  for (let index = 0; index < h.requests.length; index++) h.acknowledge(index);
  await completed.done;
  assert.equal(completed.state, "fulfilled");
  assert.equal(countMoveHistory(h.outbox.latest.flatMovesString), 17);
  assert.equal(h.maximumActive(), 2);
});

test("partial verification progress resumes the unacknowledged suffix without entering cooldown", async (t) => {
  const h = harness({
    retryWindowMs: 20,
    attemptTimeoutMs: 20,
    verificationWindowMs: 10,
  });
  t.after(() => h.outbox.pause());
  h.outbox.enqueue("a", "a-fen");
  h.outbox.enqueue("b", "b-fen");
  const completed = observe(h.outbox.flush());
  await h.clock.advance(20);
  for (const request of h.requests) {
    request.reject(
      Object.assign(new Error("upstream-unavailable"), { code: "unavailable" }),
    );
  }
  await settle();
  assert.equal(h.reads.length, 1);
  required(h.reads[0]).resolve({ fen: "a-fen", flatMovesString: "a" });
  await settle();
  assert.equal(h.requests.length, 3);
  assert.equal(required(h.requests[2]).request.previousFlatMovesString, "a");
  assert.equal(required(h.requests[2]).request.flatMovesString, "a-b");
  assert.deepEqual(h.errors, []);
  assert.equal(completed.state, "pending");
  h.acknowledge(2);
  await completed.done;
  assert.equal(completed.state, "fulfilled");
});

test("a confirmed finished match archives undelivered actions and survives reload without reporting delivery", async (t) => {
  const h = harness();
  t.after(() => h.outbox.pause());
  h.outbox.enqueue("a", "a-fen");
  h.outbox.enqueue("b", "b-fen");
  const confirmationVersion = h.outbox.confirmationVersion;
  const completed = observe(h.outbox.flush());
  required(h.requests[0]).reject(
    Object.assign(new Error("match-move-finished"), {
      code: "failed-precondition",
    }),
  );
  await completed.done;
  await settle();
  assert.equal(completed.state, "rejected");
  assert.equal(required(completed.error).message, "match-move-finished");
  assert.equal(h.outbox.confirmationVersion, confirmationVersion);
  assert.equal(h.outbox.hasPendingMoves, false);
  assert.equal(h.outbox.canEnqueue, false);
  assert.throws(() => h.outbox.enqueue("c", "c-fen"), /match-move-finished/);
  const later = observe(h.outbox.flush());
  await later.done;
  assert.equal(later.state, "rejected");
  assert.equal(required(later.error).message, "match-move-finished");
  assert.ok(h.records.size > 0);
  assert.ok(
    [...h.records.values()].some((value) => {
      const record = /** @type {unknown} */ (JSON.parse(value));
      return (
        record !== null &&
        typeof record === "object" &&
        "pending" in record &&
        Array.isArray(record.pending) &&
        record.pending
          .map((/** @type {unknown} */ move) => {
            assert.ok(
              move !== null &&
                typeof move === "object" &&
                "moveFen" in move &&
                typeof move.moveFen === "string",
            );
            return move.moveFen;
          })
          .join("-") === "a-b"
      );
    }),
  );
  await h.clock.advance(60_000);
  assert.equal(h.requests.length, 2);
  assert.equal(h.reads.length, 0);
  const restored = harness({ records: h.records });
  t.after(() => restored.outbox.pause());
  assert.throws(
    () => restored.outbox.enqueue("c", "c-fen"),
    /match-move-finished/,
  );
  const restoredBarrier = observe(restored.outbox.flush());
  await restoredBarrier.done;
  assert.equal(restoredBarrier.state, "rejected");
  assert.equal(required(restoredBarrier.error).message, "match-move-finished");
  assert.equal(restored.requests.length, 0);
});

test("blank positions never enter the move queue or the journal", () => {
  const h = harness();
  for (const fen of ["", " ", "\t\n", "\u00a0"]) {
    assert.throws(() => h.outbox.enqueue("a", fen), /invalid-move-output/);
  }
  assert.deepEqual(h.outbox.latest, initial);
  assert.equal(h.requests.length, 0);
  assert.equal(h.records.size, 0);
});

test("restoration accepts canonical journals and rejects malformed data without rewriting it", () => {
  const key = moveDeliveryStorageKey(scope);
  const stored = {
    version: 1,
    scope,
    confirmed: { ...initial },
    pending: [{ moveFen: "a", fen: "next-fen" }],
  };
  const raw = JSON.stringify(stored);
  const h = harness({ online: false, records: new Map([[key, raw]]) });
  assert.equal(h.records.get(key), raw);
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.outbox.latest, { flatMovesString: "a", fen: "next-fen" });
  h.outbox.enqueue("b", "last-fen");
  assert.deepEqual(h.stored().confirmed, initial);
  assert.deepEqual(h.stored().pending, [
    { moveFen: "a", fen: "next-fen" },
    { moveFen: "b", fen: "last-fen" },
  ]);
  for (const invalid of [
    null,
    { ...stored, scope: { ...scope, loginUid: "other" } },
    { ...stored, pending: [{ moveFen: "a-b", fen: "next-fen" }] },
    { ...stored, confirmed: { ...initial, fen: "  " } },
    { ...stored, pending: [{ moveFen: "a", fen: " \t" }] },
    {
      ...stored,
      pending: [
        { moveFen: "a", fen: "\n" },
        { moveFen: "b", fen: "last-fen" },
      ],
    },
    { ...stored, confirmed: { ...initial, retained: true } },
    { ...stored, pending: [{ moveFen: "a", fen: "next-fen", retained: true }] },
    { ...stored, finished: false },
    { ...stored, gameVariant: 1 },
    { ...stored, extra: true },
  ]) {
    const bytes = JSON.stringify(invalid);
    const failed = harness({ online: false, records: new Map([[key, bytes]]) });
    assert.equal(failed.outbox.hasPendingMoves, false);
    assert.deepEqual(failed.outbox.latest, initial);
    assert.equal(failed.errors.length, 1);
    assert.equal(required(failed.errors[0]).kind, "storage");
    assert.equal(failed.records.get(key), bytes);
  }
});
