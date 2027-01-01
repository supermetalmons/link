import { canonicalMatch, required } from "./fixtures/canonicalData.mjs";
import {
  canonicalScoreMatchPair,
  manaTurn,
} from "./fixtures/completedMatchPair.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  countMoveHistory,
  isMoveCommand,
  moveBatchHistory,
  prepareMoveBatch,
  MAX_MATCH_MOVE_PREVIOUS_STATES,
  MAX_MATCH_MOVE_REQUEST_BYTES,
} from "@mons/shared/game-sessions";
import { MAX_MATCH_FEN_BYTES } from "@mons/shared/match-protocol";
import {
  MoveDelivery,
  MoveDeliveryError,
  moveDeliveryStorageKey,
} from "../src/connection/moveDelivery.ts";
import { matchesResultScope } from "../src/connection/roundReconciliation.ts";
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

/** @param {{ start?: typeof initial, online?: boolean, storageFailure?: boolean, records?: Map<string, string>, ignoreAbort?: boolean, retryWindowMs?: number, attemptTimeoutMs?: number, verificationWindowMs?: number, submit?: Dependencies["submit"], readDetachedMatch?: Dependencies["readDetachedMatch"] }} [options] */
function harness({
  start = initial,
  online = true,
  storageFailure = false,
  records = new Map(),
  ignoreAbort = false,
  retryWindowMs = 60_000,
  attemptTimeoutMs = 20_000,
  verificationWindowMs = 3500,
  submit,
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
        assert.ok(prepareMoveBatch(request));
        if (submit) return submit(request, options);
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
    h.requests.map(({ request }) => moveBatchHistory(request)),
    ["a", "a-b"],
  );
  h.acknowledge(1);
  await settle();
  assert.equal(h.requests.length, 3);
  assert.equal(required(h.requests[0]).signal.aborted, true);
  assert.equal(required(h.requests[0]).active, false);
  assert.equal(required(h.requests[1]).signal.aborted, false);
  assert.equal(
    required(h.requests[2]).request.confirmed.flatMovesString,
    "a-b",
  );
  assert.equal(moveBatchHistory(required(h.requests[2]).request), "a-b-z-c");
  assert.equal(required(h.requests[2]).request.confirmed.fen, "b-fen");
  assert.deepEqual(required(h.requests[2]).request.actions, [
    ["z", "a-fen"],
    ["c", "c-fen"],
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
    h.requests.slice(2).map(({ request }) => moveBatchHistory(request)),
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
    required(h.requests[2]).request.confirmed.flatMovesString,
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
  assert.equal(required(h.requests[2]).request.confirmed.flatMovesString, "a");
  assert.equal(moveBatchHistory(required(h.requests[2]).request), "a-b-c");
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
    required(h.requests[4]).request.confirmed.flatMovesString,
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

test("offline journals split at 64 actions and drain the remaining suffix", async (t) => {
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
    required(h.requests[0]).request.actions.length,
    MAX_MATCH_MOVE_PREVIOUS_STATES,
  );
  assert.equal(
    countMoveHistory(moveBatchHistory(required(h.requests[0]).request)),
    64,
  );
  h.acknowledge(0);
  await settle();
  assert.equal(h.requests.length, 2);
  assert.equal(required(h.requests[1]).request.actions.length, 6);
  assert.equal(
    countMoveHistory(required(h.requests[1]).request.confirmed.flatMovesString),
    64,
  );
  assert.equal(
    countMoveHistory(moveBatchHistory(required(h.requests[1]).request)),
    70,
  );
  assert.equal(completed.state, "pending");
  h.acknowledge(1);
  await completed.done;
  assert.equal(completed.state, "fulfilled");
  assert.equal(h.outbox.hasPendingMoves, false);
  assert.equal(h.records.size, 0);
});

test("large escaped FENs split at the v2 wire limit without counting the confirmed FEN", async (t) => {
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
    const command = await required(prepareMoveBatch(request)).command();
    assert.equal(command.actions.length, 10);
    assert.ok(
      Buffer.byteLength(JSON.stringify(command)) <=
        MAX_MATCH_MOVE_REQUEST_BYTES,
    );
    assert.ok(isMoveCommand(command));
    h.acknowledge(index);
    await settle();
  }
  await completed.done;
  assert.equal(completed.state, "fulfilled");
  assert.equal(h.requests.length, 2);
  assert.equal(countMoveHistory(h.outbox.latest.flatMovesString), 20);
  assert.deepEqual(h.errors, []);
});

test("an unreadable primary journal leaves live delivery available without claiming the slot", async () => {
  const h = harness();
  const dependencies = h.outbox["dependencies"];
  const storage = required(dependencies.storage);
  storage.getItem = () => {
    throw new Error("storage-unavailable");
  };
  const delivery = new MoveDelivery(scope, initial, dependencies);
  assert.equal(delivery.preparePair(terminalSnapshots().playing, 0), true);
  delivery.enqueue("a", "next-fen");
  assert.equal(h.requests.length, 1);
  h.acknowledge(0);
  await delivery.flush();
  assert.equal(h.records.size, 0);
  assert.equal(h.errors.length, 1);
});

test("a fresh offline move replaces a malformed primary journal and survives reload", () => {
  const key = moveDeliveryStorageKey(scope);
  for (const raw of [
    "{",
    JSON.stringify({ version: 1, scope, pending: "invalid" }),
  ]) {
    const records = new Map([[key, raw]]);
    const h = harness({ online: false, records });
    assert.equal(h.errors.length, 1);
    assert.equal(records.get(key), raw);
    const target = h.outbox.enqueue("a", "next-fen");
    const reload = harness({ online: false, records });
    assert.deepEqual(reload.outbox.latest, target);
    assert.equal(reload.outbox.hasPendingMoves, true);
    assert.deepEqual(reload.errors, []);
  }
});

test("recovering storage preserves unresolved work until the pair is verified", () => {
  const h = harness({ online: false });
  const dependencies = h.outbox["dependencies"];
  const storage = required(dependencies.storage);
  let available = false;
  const create = () =>
    new MoveDelivery(scope, initial, {
      ...dependencies,
      get storage() {
        return available ? storage : null;
      },
    });
  const retained = create();
  retained.enqueue("a", "next-fen");
  available = true;
  const read = storage.getItem;
  storage.getItem = () => {
    throw new Error("storage-unavailable");
  };
  retained.attach();
  assert.equal(h.records.size, 0);
  storage.getItem = read;
  const saved = { version: 1, scope, confirmed: initial, pending: [] };
  for (const previous of [
    { pending: [{ moveFen: "b", fen: "other" }] },
    { finished: true },
  ]) {
    const raw = JSON.stringify({ ...saved, ...previous });
    h.records.set(h.key, raw);
    retained.attach();
    assert.equal(h.records.get(h.key), raw);
  }
  assert.equal(retained.isFinished, true);
  assert.equal(retained.canEnqueue, false);
  available = false;
  const pending = create();
  pending.enqueue("a", "next-fen");
  const rejected = JSON.stringify({ ...saved, rejected: "invalid" });
  h.records.set(h.key, rejected);
  available = true;
  pending.attach();
  assert.equal(h.records.get(h.key), rejected);
  assert.equal(pending.needsPair, true);
  assert.equal(pending.hasPendingMoves, true);
  assert.equal(pending.rejectedBaseline?.invalid, true);
});

test("storage recovery requires the full pending history, final position and matching players", () => {
  const first = { moveFen: "a", fen: "first" };
  const second = { moveFen: "b", fen: "second" };
  const end = { flatMovesString: "a-b", fen: second.fen };
  const { playing } = terminalSnapshots();
  const checkpoint = {
    hostPlayerId: playing.hostPlayerId,
    guestPlayerId: playing.guestPlayerId,
    hostMoves: "x",
    guestMoves: "",
    revision: 1,
    recovery: null,
  };
  const saved = {
    version: 1,
    scope,
    confirmed: initial,
    pending: [first, second],
    checkpoint,
  };
  for (const [journal, reusable] of /** @type {const} */ ([
    [saved, true],
    [{ ...saved, pending: [first] }, true],
    [{ ...saved, pending: [first, { ...second, fen: "other" }] }, false],
    [{ ...saved, pending: [first, { ...second, moveFen: "z" }] }, false],
    [
      { ...saved, pending: [first, second, { moveFen: "z", fen: "first" }] },
      false,
    ],
    [
      { ...saved, checkpoint: { ...checkpoint, hostPlayerId: "different" } },
      false,
    ],
    [{ ...saved, checkpoint: { ...checkpoint, hostMoves: "y" } }, false],
  ])) {
    const h = harness({ online: false });
    const dependencies = h.outbox["dependencies"];
    let available = false;
    const retained = new MoveDelivery(scope, end, {
      ...dependencies,
      get storage() {
        return available ? dependencies.storage : null;
      },
    });
    retained.recordProgress(
      { ...playing, revision: 3 },
      {
        hostMoves: "x",
        guestMoves: end.flatMovesString,
      },
    );
    const original = JSON.stringify(journal);
    h.records.set(h.key, original);
    available = true;
    if (journal.pending.length > 2) {
      assert.throws(() => retained.enqueue("c", "third"), /match-move-blocked/);
      assert.equal(retained.latest.flatMovesString, "a-b-z");
      assert.equal(retained.needsPair, true);
      assert.equal(h.records.get(h.key), original);
      continue;
    }
    if (!reusable) {
      assert.throws(() => retained.enqueue("c", "third"), /match-move-blocked/);
      assert.deepEqual(retained.latest, end);
      assert.equal(h.records.get(h.key), original);
      continue;
    }
    retained.enqueue("c", "third");
    assert.deepEqual(h.stored().confirmed, end);
    assert.deepEqual(h.stored().pending, [{ moveFen: "c", fen: "third" }]);
  }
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
  assert.equal(h.outbox.retireIfIdle(), true);
});

test("a detached acknowledgement saves an offline move after a quota failure", async (t) => {
  const h = harness();
  t.after(() => h.outbox.pause());
  h.outbox.enqueue("a", "a-fen");
  h.setOnline(false);
  t.mock.method(
    h.records,
    "set",
    () => {
      throw new Error("storage-quota-exceeded");
    },
    { times: 1 },
  );
  const latest = h.outbox.enqueue("b", "b-fen");
  h.setCurrentBoard(false);
  h.acknowledge(0);
  await settle();
  const reload = harness({ online: false, records: h.records });
  assert.deepEqual(reload.outbox.latest, latest);
  assert.equal(reload.outbox.confirmedMoves, "a");
});

test("a detached wake saves an offline move before the history read completes", (t) => {
  const { playing, scored, last } = terminalSnapshots();
  const h = harness({
    start: playing.guestMatch,
    online: false,
    readDetachedMatch: () => new Promise(() => {}),
  });
  t.after(() => h.outbox.pause());
  h.outbox.recordProgress(playing);
  const writes = t.mock.method(h.records, "set", () => {
    throw new Error("storage-quota-exceeded");
  });
  const latest = h.outbox.enqueue(last, scored.guestMatch.fen);
  writes.mock.restore();
  assert.equal(h.records.has(h.key), false);
  h.setCurrentBoard(false);
  h.setOnline(true);
  h.outbox.wake();

  const reload = harness({ online: false, records: new Map(h.records) });
  assert.deepEqual(reload.outbox.latest, latest);
  assert.equal(reload.outbox.needsPair, true);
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
    required(restored.requests[0]).request.confirmed.flatMovesString,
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
    assert.equal(
      required(h.requests[0]).request.confirmed.flatMovesString,
      "a",
    );
    assert.equal(moveBatchHistory(required(h.requests[0]).request), "a-b");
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
    assert.equal(moveBatchHistory(required(h.requests[0]).request), "a-b");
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
      assert.equal(moveBatchHistory(required(h.requests[0]).request), "a-b");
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
  assert.equal(moveBatchHistory(required(h.requests[1]).request), "a");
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
  assert.equal(
    required(h.requests[1]).request.confirmed.flatMovesString,
    "a-b",
  );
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

for (const remote of [null, { fen: "", flatMovesString: "" }]) {
  test(`a ${remote ? "malformed" : "missing"} player snapshot keeps the pending journal until a verified reset`, async (t) => {
    const h = harness();
    t.after(() => h.outbox.pause());
    h.outbox.enqueue("a", "a-fen");
    const saved = h.stored();
    const barrier = observe(h.outbox.flush());
    const refresh = h.outbox.refresh();
    required(h.reads[0]).resolve(remote);
    await refresh;
    await barrier.done;
    assert.equal(barrier.error?.code, "move-delivery-conflict");
    assert.equal(required(h.requests[0]).signal.aborted, true);
    assert.equal(h.outbox.isConflicted, true);
    assert.throws(
      () => h.outbox.resetAfterConflict({ ...initial, fen: "wrong-opening" }),
      { code: "move-delivery-baseline-conflict" },
    );
    assert.deepEqual(h.stored(), saved);
    assert.equal(h.records.has(`${h.key}:conflict`), false);
    h.outbox.resetAfterConflict(initial);
    assert.equal(h.outbox.canEnqueue, true);
    assert.deepEqual(
      JSON.parse(required(h.records.get(`${h.key}:conflict`))),
      saved,
    );
  });
}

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

test("a flush observes a submission that fails before returning a promise", async () => {
  const error = Object.assign(new Error("rejected"), {
    code: "permission-denied",
  });
  const h = harness({
    online: false,
    submit() {
      throw error;
    },
  });
  h.outbox.enqueue("a", "a-fen");
  h.setOnline(true);
  const flushed = observe(h.outbox.flush());
  await settle();
  assert.equal(h.outbox.isConflicted, true);
  assert.equal(flushed.state, "rejected");
  assert.equal(flushed.error, error);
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

test("a detached partial acknowledgement preserves flush targets and the pending read's Retry-After", async (t) => {
  const pair = Promise.withResolvers();
  const read = t.mock.fn(async () => {
    await pair.promise;
    return { kind: /** @type {const} */ ("retry"), retryAfterMs: 60_000 };
  });
  const h = harness({ readDetachedMatch: read });
  t.after(() => h.outbox.pause());
  h.outbox.recordProgress(terminalSnapshots().playing);
  h.outbox.enqueue("a", "a-fen");
  const first = observe(h.outbox.flush());
  h.outbox.enqueue("b", "b-fen");
  const both = observe(h.outbox.flush());
  h.setCurrentBoard(false);
  h.outbox.wake();
  h.acknowledge(0);
  await settle();
  assert.equal(first.state, "fulfilled");
  assert.equal(both.state, "pending");
  pair.resolve(undefined);
  await settle();
  await h.clock.advance(59_999);
  assert.equal(read.mock.callCount(), 1);
  await h.clock.advance(1);
  assert.equal(read.mock.callCount(), 2);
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
  assert.equal(moveBatchHistory(required(h.requests[0]).request), "a-b");
  h.acknowledge(0);
  await completed.done;
  assert.equal(completed.state, "fulfilled");
});

test("a new move resumes a transiently paused queue and cancels its scheduled refresh", async (t) => {
  const h = harness({ online: false });
  t.after(() => h.outbox.pause());
  h.outbox.enqueue("a", "a-fen");
  const barrier = observe(h.outbox.flush());
  h.setOnline(true);
  const refresh = h.outbox.refresh();
  required(h.reads[0]).reject(new Error("unavailable"));
  await refresh;
  assert.equal(h.clock.timers.size, 1);
  assert.equal(h.outbox.canEnqueue, true);
  h.outbox.enqueue("b", "b-fen");
  assert.equal(h.clock.timers.size, 0);
  assert.equal(h.requests.length, 1);
  assert.equal(moveBatchHistory(required(h.requests[0]).request), "a-b");
  h.acknowledge(0);
  await barrier.done;
  assert.equal(barrier.state, "fulfilled");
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
  const wake = h.outbox.refresh();
  await settle();
  assert.equal(h.reads.length, 1);
  required(h.reads[0]).resolve(initial);
  await settle();
  await h.clock.advance(10);
  await wake;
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

for (const verificationWindowMs of [3500, 200]) {
  for (const alreadyQueued of [false, true]) {
    const move = alreadyQueued ? "a pending suffix" : "a new move";
    test(`confirmation between probes releases ${move} without cooldown (${verificationWindowMs} ms window)`, async (t) => {
      const h = harness({ retryWindowMs: 1000, verificationWindowMs });
      t.after(() => h.outbox.pause());
      const first = h.outbox.enqueue("a", "a-fen");
      if (alreadyQueued) h.outbox.enqueue("b", "b-fen");
      const sent = h.requests.length;
      await h.clock.advance(1000);
      for (const request of h.requests)
        request.reject(new Error("unavailable"));
      await settle();
      required(h.reads[0]).resolve(initial);
      await settle();
      await h.clock.advance(100);
      h.outbox.resumeVerifiedMoves(first);
      if (!alreadyQueued) h.outbox.enqueue("b", "b-fen");

      await h.clock.advance(350);
      assert.equal(h.reads.length, 1);
      assert.deepEqual(h.errors, []);
      assert.equal(h.requests.length, sent + 1);
      const { request } = required(h.requests[sent]);
      assert.deepEqual(request.confirmed, first);
      assert.deepEqual(request.actions, [["b", "b-fen"]]);
      h.acknowledge(sent);
      await settle();
      assert.equal(h.outbox.hasPendingMoves, false);
      assert.equal(h.clock.timers.size, 0);
    });
  }
}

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
  assert.equal(required(h.requests[2]).request.confirmed.flatMovesString, "a");
  assert.equal(moveBatchHistory(required(h.requests[2]).request), "a-b");
  assert.deepEqual(h.errors, []);
  assert.equal(completed.state, "pending");
  h.acknowledge(2);
  await completed.done;
  assert.equal(completed.state, "fulfilled");
});

function terminalSnapshots() {
  const players = {
    inviteId: scope.inviteId,
    matchId: scope.matchId,
    hostPlayerId: "opponent",
    guestPlayerId: scope.playerId,
  };
  const playing = {
    ...players,
    ...canonicalScoreMatchPair({ completed: false }),
    revision: 1,
  };
  const scored = { ...players, ...canonicalScoreMatchPair(), revision: 3 };
  const disputed = {
    ...scored,
    guestMatch: canonicalMatch({ ...scored.guestMatch, status: "surrendered" }),
    revision: 2,
  };
  const surrendered = {
    ...playing,
    guestMatch: canonicalMatch({
      ...playing.guestMatch,
      status: "surrendered",
    }),
    revision: 3,
  };
  const last = required(scored.guestMatch.flatMovesString.split("-").at(-1));
  return { playing, scored, disputed, surrendered, last };
}

test("a partial pair retires a pending single-player read without confirming its move", async (t) => {
  const { playing, scored, last } = terminalSnapshots();
  const h = harness({ start: playing.guestMatch, ignoreAbort: true });
  t.after(() => h.outbox.pause());
  const target = h.outbox.enqueue(last, scored.guestMatch.fen);
  const flush = observe(h.outbox.flush());
  const refresh = h.outbox.refresh();
  const read = required(h.reads[0]);
  h.outbox.waitForHistory({ ...playing, guestMatch: null });
  read.resolve(target);
  await refresh;
  assert.equal(read.signal.aborted, true);
  assert.equal(flush.state, "pending");
  assert.equal(h.outbox.hasPendingMoves, true);
  h.outbox.acceptResult(scored.guestMatch);
  await flush.done;
  assert.equal(flush.state, "fulfilled");
});

for (const reason of ["network unavailable", "authentication-changed"]) {
  test(`a late submit failure (${reason}) preserves the detached pair's Retry-After`, async (t) => {
    const { playing, scored, last } = terminalSnapshots();
    let reads = 0;
    const h = harness({
      start: playing.guestMatch,
      readDetachedMatch: async () =>
        ++reads === 1
          ? { kind: "retry", retryAfterMs: 60_000 }
          : { kind: "snapshot", snapshot: scored },
    });
    t.after(() => h.outbox.pause());
    h.outbox.enqueue(last, scored.guestMatch.fen);
    const flush = observe(h.outbox.flush());
    h.outbox.waitForHistory({ ...playing, guestMatch: null });
    h.setCurrentBoard(false);
    await h.outbox.refresh();
    await h.clock.advance(1_000);
    required(h.requests[0]).reject(new Error(reason));
    await settle();
    await h.clock.advance(2_000);
    await h.outbox.refresh();
    await h.clock.advance(56_999);
    assert.equal(reads, 1);
    assert.equal(flush.state, "pending");
    await h.clock.advance(1);
    assert.equal(reads, 2);
    assert.equal(flush.state, "fulfilled");
    assert.equal(h.requests.length, 1);
  });
}

test("a late acknowledgement leaves the detached pair retry scheduled for the remaining move", async (t) => {
  const { hostMatch, guestMatch } = manaTurn(4);
  const next = manaTurn(3).hostMatch;
  const snapshot = {
    inviteId: scope.inviteId,
    matchId: scope.matchId,
    hostPlayerId: scope.playerId,
    guestPlayerId: "opponent",
    revision: 2,
    hostMatch,
    guestMatch,
  };
  const pair = Promise.withResolvers();
  let reads = 0;
  const h = harness({
    start: manaTurn(5).hostMatch,
    readDetachedMatch: async () => {
      reads++;
      await pair.promise;
      return { kind: "snapshot", snapshot };
    },
  });
  t.after(() => h.outbox.pause());
  h.outbox.enqueue(hostMatch.flatMovesString, hostMatch.fen);
  h.outbox.enqueue(required(next.flatMovesString.split("-").at(-1)), next.fen);
  const flush = observe(h.outbox.flush());
  required(h.requests[1]).reject(new Error("network unavailable"));
  await settle();
  assert.equal(h.clock.timers.size, 1);
  h.outbox.waitForHistory({ ...snapshot, guestMatch: null });
  h.setCurrentBoard(false);
  h.outbox.resumeDetachedRecovery();
  h.acknowledge(0);
  await settle();
  await h.clock.advance(30_000);
  assert.equal(reads, 1);
  assert.equal(h.requests.length, 2);
  assert.equal(flush.state, "pending");
  pair.resolve(undefined);
  await settle();
  assert.equal(h.requests.length, 3);
  assert.equal(
    h.requests[2]?.request.confirmed.flatMovesString,
    hostMatch.flatMovesString,
  );
  h.acknowledge(2);
  await flush.done;
  assert.equal(flush.state, "fulfilled");
});

test("a terminal repair settles only covered moves and ignores late replies and reads", async (t) => {
  const h = harness({ ignoreAbort: true });
  t.after(() => h.outbox.pause());
  const first = h.outbox.enqueue("a", "a-fen");
  const accepted = observe(h.outbox.flush());
  const last = h.outbox.enqueue("b", "b-fen");
  const rejected = observe(h.outbox.flush());
  const pending = h.records.get(h.key);
  const refresh = h.outbox.refresh();
  h.outbox.waitForResult(terminalSnapshots().disputed);
  h.outbox.resume();
  await h.outbox.refresh();
  assert.equal(h.reads.length, 1);
  assert.equal(h.requests.length, 2);
  assert.equal(h.outbox.canEnqueue, false);
  h.setLogin("other");
  h.outbox.acceptResult(first);
  assert.equal(h.records.get(h.key), pending);
  h.setLogin(scope.loginUid);
  h.outbox.acceptResult(first);
  await Promise.all([accepted.done, rejected.done]);
  assert.equal(accepted.state, "fulfilled");
  assert.equal(required(rejected.error).message, "match-move-finished");
  assert.equal(h.records.get(`${h.key}:finished`), pending);
  h.acknowledge(1);
  required(h.reads[0]).resolve(last);
  await refresh;
  await settle();
  assert.deepEqual(h.outbox.latest, first);
  assert.equal(h.outbox.canEnqueue, false);
  assert.equal(h.outbox.hasPendingMoves, false);
  assert.deepEqual(h.errors, []);
});

test("detaching a pending result reads one verified pair for all outstanding flushes", async () => {
  const { playing, scored, disputed, last } = terminalSnapshots();
  const reply = Promise.withResolvers();
  let checks = 0;
  const h = harness({
    start: playing.guestMatch,
    ignoreAbort: true,
    readDetachedMatch: async () => {
      checks++;
      await reply.promise;
      return { kind: "snapshot", snapshot: scored };
    },
  });
  const target = h.outbox.enqueue(last, scored.guestMatch.fen);
  const first = observe(h.outbox.flush());
  h.outbox.waitForResult(disputed);
  const pending = h.records.get(h.key);
  h.setCurrentBoard(false);
  h.outbox.resumeDetachedRecovery();
  const second = observe(h.outbox.flush());
  const wake = h.outbox.refresh();
  h.acknowledge(0);
  await settle();
  assert.equal(first.state, "pending");
  assert.equal(h.records.get(h.key), pending);
  assert.equal(checks, 1);
  reply.resolve(undefined);
  await Promise.all([first.done, second.done, wake]);
  assert.equal(first.state, "fulfilled");
  assert.equal(second.state, "fulfilled");
  assert.equal(h.outbox.resultRevision, null);
  assert.deepEqual(h.outbox.latest, target);
  assert.equal(h.records.size, 0);
  assert.equal(h.requests.length, 1);
  assert.equal(h.reads.length, 0);
  assert.equal(h.clock.timers.size, 0);
});

test("an active checkpoint follows verified progress without holding delivery", async () => {
  const { playing, scored, last } = terminalSnapshots();
  const h = harness({ start: playing.guestMatch });
  const moves = {
    hostMoves: playing.hostMatch.flatMovesString,
    guestMoves: playing.guestMatch.flatMovesString,
  };
  h.outbox.recordProgress(playing, moves);
  assert.equal(h.records.size, 0);
  h.outbox.enqueue(last, scored.guestMatch.fen);
  assert.equal(h.requests.length, 1);
  h.outbox.recordProgress({ ...playing, revision: 5 }, moves);
  h.outbox.recordProgress(
    { ...playing, revision: 6 },
    { ...moves, hostMoves: "" },
  );
  h.outbox.recordProgress(
    { ...playing, revision: 7 },
    { ...moves, guestMoves: "" },
  );
  const restored = harness({ records: new Map(h.records) });
  assert.equal(restored.outbox.resultRevision, 7);
  assert.equal(restored.outbox.resultCheckpoint?.hostMoves, moves.hostMoves);
  assert.equal(restored.outbox.resultCheckpoint?.guestMoves, moves.guestMoves);
  assert.equal(restored.outbox.waitingForResult, false);
  assert.equal(restored.outbox.canEnqueue, true);
  h.acknowledge(0);
  await h.outbox.flush();
  assert.equal(h.records.size, 0);
});

test("a failed journal read cannot drop a detached surrender on reload", (t) => {
  const { playing, scored, surrendered, last } = terminalSnapshots();
  const h = harness({ start: playing.guestMatch, online: false });
  h.outbox.recordProgress(playing);
  h.outbox.enqueue(last, scored.guestMatch.fen);
  h.setCurrentBoard(false);
  t.mock.method(h.records, "get", () => {
    throw new Error("storage-unavailable");
  });
  h.outbox.waitForResult({ ...surrendered, hostMatch: null });

  const reload = harness({ records: new Map(h.records) });
  assert.equal(reload.outbox.resultRevision, surrendered.revision);
  assert.equal(reload.outbox.waitingForResult, true);
  assert.equal(reload.outbox.canEnqueue, false);
});

test("a partial acknowledgement saves newer history after a failed checkpoint write", async (t) => {
  const { playing } = terminalSnapshots();
  const h = harness();
  t.after(() => h.outbox.pause());
  h.outbox.recordProgress(playing);
  h.outbox.enqueue("a", "a-fen");
  h.outbox.enqueue("b", "b-fen");
  h.setCurrentBoard(false);
  const writes = t.mock.method(h.records, "set", () => {
    throw new Error("storage-quota-exceeded");
  });
  h.outbox.waitForHistory({ ...playing, guestMatch: null, revision: 5 });
  writes.mock.restore();
  h.acknowledge(0);
  await settle();

  const reload = harness({ records: new Map(h.records) });
  assert.equal(reload.outbox.confirmedMoves, "a");
  assert.equal(reload.outbox.resultRevision, 5);
  assert.equal(reload.outbox.needsPair, true);
});

test("an acknowledgement saves an offline move after a failed result checkpoint update", async (t) => {
  const { hostMatch, guestMatch } = manaTurn(5);
  const first = manaTurn(4).hostMatch;
  const second = manaTurn(3).hostMatch;
  const pair = {
    inviteId: scope.inviteId,
    matchId: scope.matchId,
    hostPlayerId: scope.playerId,
    guestPlayerId: "opponent",
    revision: 1,
    hostMatch,
    guestMatch,
  };
  const progress = {
    hostMoves: hostMatch.flatMovesString,
    guestMoves: guestMatch.flatMovesString,
  };
  const h = harness({ start: hostMatch });
  t.after(() => h.outbox.pause());
  h.outbox.recordProgress(pair, progress);
  h.outbox.enqueue(first.flatMovesString, first.fen);
  h.outbox.waitForResult(pair, { verifyAfter: pair.revision });
  await settle();
  const writes = t.mock.method(h.records, "set", () => {
    throw new Error("storage-quota-exceeded");
  });
  h.outbox.recordProgress({ ...pair, revision: 2 }, progress);
  h.outbox.resumeVerifiedMoves(hostMatch);
  h.setOnline(false);
  h.outbox.enqueue(
    required(second.flatMovesString.split("-").at(-1)),
    second.fen,
  );
  writes.mock.restore();
  h.setCurrentBoard(false);
  h.acknowledge(h.requests.length - 1);
  await settle();

  const reload = harness({ records: new Map(h.records), online: false });
  assert.equal(reload.outbox.confirmedMoves, first.flatMovesString);
  assert.equal(reload.outbox.latest.flatMovesString, second.flatMovesString);
  assert.equal(reload.outbox.waitingForResult, false);
});

test("a weaker score dispute cannot lower the saved verification revision", () => {
  const { playing, scored, last } = terminalSnapshots();
  const original = harness({ start: playing.guestMatch, online: false });
  original.outbox.enqueue(last, scored.guestMatch.fen);
  original.outbox.waitForResult({ ...scored, revision: 7 }, { verifyAfter: 7 });
  const restored = harness({
    records: new Map(original.records),
    online: false,
  });
  restored.outbox.waitForResult(scored, { verifyAfter: 3 });
  assert.equal(restored.outbox.resultRevision, 7);
  assert.deepEqual(restored.outbox.resultCheckpoint?.recovery, {
    verifyAfter: 7,
  });
});

test("restored result waits retain the ordered players and revision without rewriting queued moves", async () => {
  const { playing, scored, disputed, surrendered, last } = terminalSnapshots();
  const original = harness({ start: playing.guestMatch, online: false });
  original.outbox.enqueue(last, scored.guestMatch.fen);
  const pending = required(original.records.get(original.key));
  original.outbox.waitForResult(disputed);
  original.outbox.waitForResult({ ...disputed, revision: 4 });
  original.outbox.waitForResult(disputed);
  original.outbox.waitForResult({
    ...disputed,
    hostPlayerId: "other",
    revision: 99,
  });
  const h = harness({
    records: new Map(original.records),
    readDetachedMatch: async () => ({
      kind: "snapshot",
      snapshot: { ...surrendered, revision: 4 },
    }),
  });
  assert.equal(h.outbox.resultRevision, 4);
  assert.equal(h.outbox.canEnqueue, false);
  assert.equal(matchesResultScope(scored, h.outbox), false);
  assert.equal(matchesResultScope({ ...scored, revision: 4 }, h.outbox), true);
  h.outbox.reconcile(scored.guestMatch);
  h.outbox.resume();
  await h.outbox.refresh();
  assert.equal(h.records.get(h.key), pending);
  assert.equal(h.outbox.hasPendingMoves, true);
  h.setCurrentBoard(false);
  await assert.rejects(h.outbox.flush(), /match-move-finished/);
  assert.equal(h.outbox.resultRevision, null);
  const restored = harness({ records: new Map(h.records) });
  assert.equal(restored.outbox.resultCheckpoint, null);
  assert.deepEqual(restored.outbox.lastProgress, {
    hostPlayerId: surrendered.hostPlayerId,
    guestPlayerId: surrendered.guestPlayerId,
    hostMoves: surrendered.hostMatch.flatMovesString,
    guestMoves: surrendered.guestMatch.flatMovesString,
    revision: 4,
    recovery: "finish",
  });
  assert.equal(h.records.get(`${h.key}:finished`), pending);
  assert.equal(h.requests.length, 0);
  assert.equal(h.reads.length, 0);
});

test("invalid and unrelated result markers cannot replace or disable a valid move journal", () => {
  const h = harness({ online: false });
  const target = h.outbox.enqueue("a", "a-fen");
  const pending = required(h.records.get(h.key));
  const marker = {
    version: 1,
    scope,
    hostPlayerId: "opponent",
    guestPlayerId: scope.playerId,
    revision: 3,
  };
  for (const invalid of [
    null,
    { ...marker, version: 2 },
    { ...marker, scope: { ...scope, loginUid: "other" } },
    { ...marker, guestPlayerId: "other" },
    { ...marker, hostPlayerId: scope.playerId },
    { ...marker, hostPlayerId: "" },
    { ...marker, revision: -1 },
    { ...marker, revision: 1.5 },
    { ...marker, recovery: "invalid" },
    { ...marker, awaitingHistory: "yes" },
    { ...marker, recovery: { verifyAfter: -1 } },
    { ...marker, recovery: { verifyAfter: 4 } },
    { ...marker, recovery: { verifyAfter: "1" } },
    { ...marker, hostMoves: 123 },
    { ...marker, extra: true },
  ]) {
    const records = new Map(h.records);
    records.set(`${h.key}:result`, JSON.stringify(invalid));
    const restored = harness({ online: false, records });
    assert.equal(required(restored.errors[0]).kind, "storage");
    assert.equal(restored.outbox.waitingForResult, false);
    assert.deepEqual(restored.outbox.latest, target);
    assert.equal(records.get(h.key), pending);
  }
});

test("a failed journal cleanup leaves the result wait in place on reload", () => {
  const { playing, scored, disputed, last } = terminalSnapshots();
  const h = harness({ start: playing.guestMatch, online: false });
  h.outbox.enqueue(last, scored.guestMatch.fen);
  h.outbox.waitForResult(disputed);
  const failed = harness({ records: new Map(h.records), storageFailure: true });
  failed.outbox.acceptResult(scored.guestMatch);
  assert.equal(required(failed.errors[0]).kind, "storage");
  assert.deepEqual(failed.records, h.records);
  const restored = harness({ records: failed.records });
  assert.equal(restored.outbox.resultRevision, disputed.revision);
  assert.equal(restored.outbox.hasPendingMoves, true);
});

for (const { gaps, resolves } of [
  { gaps: 0, resolves: true },
  { gaps: 0, resolves: false },
  { gaps: 1, resolves: true },
  { gaps: 2, resolves: false },
]) {
  test(`a dispute first seen after detaching ${resolves ? "retries until confirmed" : "stops after three reads"} without a wake (${gaps} incomplete reads first)`, async () => {
    const { playing, scored, disputed, last } = terminalSnapshots();
    const replies = [
      ...Array.from({ length: gaps }, () => ({ ...playing, guestMatch: null })),
      disputed,
    ];
    let checks = 0;
    const h = harness({
      start: playing.guestMatch,
      readDetachedMatch: async () => ({
        kind: "snapshot",
        snapshot: replies[checks++] ?? (resolves ? scored : disputed),
      }),
    });
    h.outbox.suspend();
    h.outbox.enqueue(last, scored.guestMatch.fen);
    const flush = observe(h.outbox.flush());
    assert.throws(
      () => h.outbox.reconcile({ ...playing.guestMatch, fen: "other" }),
      /baseline-conflict/,
    );
    h.setCurrentBoard(false);
    h.outbox.resume();
    await h.clock.advance(15_000);
    required(h.reads[0]).resolve(null);
    await settle();
    assert.equal(flush.state, "pending");
    assert.equal(checks, 1);
    await h.clock.advance(60_000);
    assert.equal(checks, resolves ? gaps + 2 : 3);
    assert.equal(h.reads.length, 1);
    assert.equal(h.clock.timers.size, 0);
    assert.equal(h.outbox.hasPendingMoves, !resolves);
    if (resolves) assert.equal(flush.state, "fulfilled");
    else
      assert.equal(required(flush.error).message, "move-snapshot-unavailable");
  });
}

test("a missing solo wake response after navigation cannot cancel a committed move", async (t) => {
  const { playing, scored, last } = terminalSnapshots();
  const h = harness({
    start: playing.guestMatch,
    readDetachedMatch: async () => ({ kind: "snapshot", snapshot: scored }),
  });
  t.after(() => h.outbox.pause());
  h.outbox.recordProgress(playing, {
    hostMoves: playing.hostMatch.flatMovesString,
    guestMoves: playing.guestMatch.flatMovesString,
  });
  h.outbox.enqueue(last, scored.guestMatch.fen);
  const flush = observe(h.outbox.flush());
  const wake = h.outbox.refresh();
  h.setCurrentBoard(false);
  required(h.reads[0]).resolve(null);
  await wake;
  await settle();
  assert.equal(flush.state, "fulfilled");
  assert.equal(h.outbox.hasPendingMoves, false);
  assert.deepEqual(h.errors, []);
  assert.equal(h.requests.length, 1);
});

test("detached verification at the retry limit submits only the unconfirmed suffix after partial progress", async (t) => {
  const start = manaTurn(5);
  const { hostMatch, guestMatch } = manaTurn(4);
  const next = manaTurn(3).hostMatch;
  const snapshot = {
    inviteId: scope.inviteId,
    matchId: scope.matchId,
    hostPlayerId: scope.playerId,
    guestPlayerId: "opponent",
    revision: 2,
    hostMatch,
    guestMatch,
  };
  let checks = 0;
  const h = harness({
    start: start.hostMatch,
    retryWindowMs: 1_400,
    readDetachedMatch: async () => {
      checks++;
      return { kind: "snapshot", snapshot };
    },
  });
  t.after(() => h.outbox.pause());
  h.outbox.recordProgress(
    { ...snapshot, revision: 1, hostMatch: start.hostMatch },
    {
      hostMoves: "",
      guestMoves: guestMatch.flatMovesString,
    },
  );
  h.outbox.enqueue(hostMatch.flatMovesString, hostMatch.fen);
  h.outbox.enqueue(required(next.flatMovesString.split("-").at(-1)), next.fen);
  const flush = observe(h.outbox.flush());
  h.setCurrentBoard(false);
  for (const request of h.requests)
    request.reject(new Error("network unavailable"));
  await settle();
  await h.clock.advance(1_400);
  assert.equal(checks, 1);
  assert.equal(h.requests.length, 3);
  assert.equal(
    required(h.requests[2]).request.confirmed.flatMovesString,
    hostMatch.flatMovesString,
  );
  assert.equal(
    moveBatchHistory(required(h.requests[2]).request),
    next.flatMovesString,
  );
  assert.deepEqual(h.errors, []);
  h.acknowledge(2);
  await flush.done;
  assert.equal(flush.state, "fulfilled");
});

for (const lateDetach of [false, true])
  test(`an unchanged detached pair respects the retry window and cooldown (detach ${lateDetach ? "during" : "before"} verification)`, async (t) => {
    const { playing, scored, last } = terminalSnapshots();
    let checks = 0;
    const h = harness({
      start: playing.guestMatch,
      retryWindowMs: 1_050,
      readDetachedMatch: async () => {
        checks++;
        return { kind: "snapshot", snapshot: playing };
      },
    });
    t.after(() => h.outbox.pause());
    h.outbox.recordProgress(playing, {
      hostMoves: playing.hostMatch.flatMovesString,
      guestMoves: playing.guestMatch.flatMovesString,
    });
    h.outbox.enqueue(last, scored.guestMatch.fen);
    const flush = observe(h.outbox.flush());
    if (!lateDetach) h.setCurrentBoard(false);
    required(h.requests[0]).reject(new Error("network unavailable"));
    await settle();
    await h.clock.advance(1_050);
    if (lateDetach) {
      const [read] = h.reads;
      assert.ok(read);
      h.setCurrentBoard(false);
      read.resolve(playing.guestMatch);
      await settle();
    }
    assert.equal(checks, 1);
    assert.equal(h.requests.length, 1);
    assert.equal(flush.state, "pending");
    await h.clock.advance(14_999);
    assert.equal(checks, 1);
    assert.equal(h.requests.length, 1);
    await h.clock.advance(1);
    assert.equal(checks, 2);
    assert.equal(h.requests.length, 2);
    h.acknowledge(1);
    await flush.done;
    assert.equal(flush.state, "fulfilled");
    assert.equal(h.clock.timers.size, 0);
  });

for (const replaced of [false, true]) {
  test(`a detached wake during submission cannot pre-approve a retry with the ${replaced ? "replacement" : "original"} opponent`, async (t) => {
    const { playing, scored, last } = terminalSnapshots();
    let checks = 0;
    const h = harness({
      start: playing.guestMatch,
      readDetachedMatch: async () => ({
        kind: "snapshot",
        snapshot:
          ++checks > 1 && replaced
            ? { ...playing, hostPlayerId: "another-player" }
            : playing,
      }),
    });
    t.after(() => h.outbox.pause());
    h.outbox.recordProgress(playing, {
      hostMoves: playing.hostMatch.flatMovesString,
      guestMoves: playing.guestMatch.flatMovesString,
    });
    h.outbox.enqueue(last, scored.guestMatch.fen);
    h.setCurrentBoard(false);
    await h.outbox.refresh();
    assert.equal(checks, 1);
    assert.equal(h.requests.length, 1);
    required(h.requests[0]).reject(new Error("network unavailable"));
    await settle();
    await h.clock.advance(1_050);
    assert.equal(checks, 2);
    assert.equal(h.requests.length, replaced ? 1 : 2);
    assert.equal(h.outbox.needsPair, replaced);
  });
}

for (const timing of ["before", "during"]) {
  test(`leaving ${timing} final verification requires the original pair to confirm a move`, async (t) => {
    const { playing, scored, last } = terminalSnapshots();
    let checks = 0;
    const h = harness({
      start: playing.guestMatch,
      retryWindowMs: 20,
      readDetachedMatch: async () => ({
        kind: "snapshot",
        snapshot:
          ++checks === 1 ? { ...scored, hostPlayerId: "replacement" } : scored,
      }),
    });
    t.after(() => h.outbox.pause());
    h.outbox.recordProgress(playing, {
      hostMoves: playing.hostMatch.flatMovesString,
      guestMoves: playing.guestMatch.flatMovesString,
    });
    h.outbox.enqueue(last, scored.guestMatch.fen);
    const flush = observe(h.outbox.flush());
    if (timing === "before") h.setCurrentBoard(false);
    await h.clock.advance(20);
    required(h.requests[0]).reject(new Error("upstream-unavailable"));
    await settle();
    if (timing === "during") {
      h.setCurrentBoard(false);
      required(h.reads[0]).resolve(scored.guestMatch);
      await settle();
    }
    assert.equal(h.reads.length, timing === "before" ? 0 : 1);
    assert.equal(flush.state, "pending");
    assert.equal(h.outbox.hasPendingMoves, true);
    await h.clock.advance(30_000);
    assert.equal(checks, 2);
    assert.equal(flush.state, "fulfilled");
    assert.equal(h.requests.length, 1);
    assert.equal(h.clock.timers.size, 0);
  });
}

test("a detached flush retires a single-player wake read before verifying the pair", async (t) => {
  const { playing, scored, last } = terminalSnapshots();
  const gate = Promise.withResolvers();
  const h = harness({
    start: playing.guestMatch,
    ignoreAbort: true,
    readDetachedMatch: async () => {
      await gate.promise;
      return { kind: "snapshot", snapshot: scored };
    },
  });
  t.after(() => h.outbox.pause());
  h.outbox.recordProgress(playing, {
    hostMoves: playing.hostMatch.flatMovesString,
    guestMoves: playing.guestMatch.flatMovesString,
  });
  h.outbox.enqueue(last, scored.guestMatch.fen);
  const wake = h.outbox.refresh();
  const read = required(h.reads[0]);
  h.setCurrentBoard(false);
  const flush = observe(h.outbox.flush());
  read.resolve(scored.guestMatch);
  await wake;
  assert.equal(read.signal.aborted, true);
  assert.equal(flush.state, "pending");
  gate.resolve(undefined);
  await settle();
  assert.equal(flush.state, "fulfilled");
});

test("an incomplete detached read requires the pair on the next wake", async (t) => {
  const { playing, scored, last } = terminalSnapshots();
  let checks = 0;
  const h = harness({
    start: playing.guestMatch,
    readDetachedMatch: async () => ({
      kind: "snapshot",
      snapshot: ++checks === 1 ? { ...playing, hostMatch: null } : scored,
    }),
  });
  t.after(() => h.outbox.pause());
  h.outbox.suspend();
  h.outbox.enqueue(last, scored.guestMatch.fen);
  const flush = observe(h.outbox.flush());
  assert.throws(() => h.outbox.reconcile(initial), /snapshot-behind/);
  h.setCurrentBoard(false);
  h.outbox.resume();
  await h.clock.advance(15_000);
  required(h.reads[0]).resolve(null);
  await settle();
  assert.equal(checks, 1);
  assert.equal(flush.state, "pending");
  assert.equal(h.outbox.needsPair, true);
  await h.outbox.refresh();
  assert.equal(h.reads.length, 1);
  assert.equal(checks, 2);
  assert.equal(flush.state, "fulfilled");
  assert.equal(h.requests.length, 0);
});

test("a detached result honors retry deadlines and the latest incomplete revision across wakes", async () => {
  const { playing, scored, disputed, last } = terminalSnapshots();
  let checks = 0;
  const h = harness({
    start: playing.guestMatch,
    readDetachedMatch: async () => {
      if (++checks === 1) return { kind: "retry", retryAfterMs: 45_000 };
      const snapshot =
        checks === 2
          ? { ...scored, revision: 5, hostMatch: null }
          : { ...scored, revision: 5 };
      return { kind: "snapshot", snapshot };
    },
  });
  h.outbox.enqueue(last, scored.guestMatch.fen);
  h.outbox.waitForResult(disputed);
  h.setCurrentBoard(false);
  h.setOnline(false);
  const flushed = observe(h.outbox.flush());
  assert.equal(checks, 0);
  h.setOnline(true);
  await h.outbox.refresh();
  await h.outbox.refresh();
  await h.clock.advance(44_999);
  assert.equal(checks, 1);
  await h.clock.advance(1);
  assert.equal(h.outbox.resultRevision, 5);
  assert.equal(matchesResultScope(scored, h.outbox), false);
  assert.equal(flushed.state, "pending");
  await h.clock.advance(15_000);
  assert.equal(flushed.state, "fulfilled");
  assert.equal(h.clock.timers.size, 0);
  assert.equal(h.records.size, 0);
});

test("detached repair ignores stale, incomplete, conflicting, or unrelated pairs and bounds retries", async () => {
  const { playing, scored, disputed, last } = terminalSnapshots();
  for (const snapshot of [
    { ...scored, revision: 1 },
    { ...scored, inviteId: "other" },
    { ...scored, matchId: scope.matchId + "1" },
    { ...scored, hostPlayerId: "other" },
    { ...scored, hostPlayerId: scope.playerId, guestPlayerId: "opponent" },
    { ...scored, hostMatch: null },
    { ...playing, revision: 3 },
    disputed,
  ]) {
    let checks = 0;
    const h = harness({
      start: playing.guestMatch,
      readDetachedMatch: async () => {
        checks++;
        return { kind: "snapshot", snapshot };
      },
    });
    h.outbox.enqueue(last, scored.guestMatch.fen);
    const pending = required(h.records.get(h.key));
    h.outbox.waitForResult(disputed);
    h.setCurrentBoard(false);
    const flushed = observe(h.outbox.flush());
    await settle();
    await h.clock.advance(60_000);
    assert.equal(checks, 3);
    assert.equal(required(flushed.error).message, "move-snapshot-unavailable");
    assert.equal(h.clock.timers.size, 0);
    assert.equal(h.records.get(h.key), pending);
    assert.equal(h.outbox.waitingForResult, true);
    assert.equal(h.reads.length, 0);
    assert.equal(h.requests.length, 1);
    h.setCurrentBoard(true);
    h.outbox.acceptResult(scored.guestMatch);
    await h.outbox.flush();
    assert.equal(h.records.size, 0);
  }
});

test("changing accounts cancels a resignation waiting for readmission", async () => {
  const h = harness({
    readDetachedMatch: async () => ({ kind: "retry", retryAfterMs: undefined }),
  });
  h.outbox.enqueue("a", "a-fen");
  const resignation = observe(h.outbox.flush({ waitForReadmission: true }));
  h.setCurrentBoard(false);
  h.outbox.requirePairForEnd();
  await h.outbox.refresh();
  await h.clock.advance(60_000);
  assert.equal(resignation.state, "pending");
  assert.equal(h.clock.timers.size, 0);
  h.setLogin("other");
  await h.outbox.refresh();
  await settle();
  assert.equal(
    required(resignation.error).message,
    "move-authentication-changed",
  );
  assert.equal(h.outbox.hasPendingMoves, true);
});

test("readmission and authentication changes retire late detached results", async () => {
  const { playing, scored, disputed, last } = terminalSnapshots();
  for (const changingUser of [true, false]) {
    const reply = Promise.withResolvers();
    /** @type {AbortSignal[]} */
    const reads = [];
    const h = harness({
      start: playing.guestMatch,
      readDetachedMatch: async (signal) => {
        reads.push(signal);
        await reply.promise;
        return { kind: "snapshot", snapshot: scored };
      },
    });
    h.outbox.enqueue(last, scored.guestMatch.fen);
    h.outbox.waitForResult(disputed);
    h.setCurrentBoard(false);
    const wake = h.outbox.refresh();
    if (changingUser) {
      h.setLogin("other");
      await h.outbox.refresh();
      h.setLogin(scope.loginUid);
    } else {
      h.outbox.suspend();
      h.setCurrentBoard(true);
      h.outbox.resume();
    }
    assert.equal(required(reads[0]).aborted, true);
    reply.resolve(undefined);
    await wake;
    assert.equal(h.outbox.waitingForResult, true);
    assert.equal(h.outbox.hasPendingMoves, true);
    assert.equal(h.clock.timers.size, 0);
  }
});

test("a verified result can correct a confirmed position without acknowledging an incorrect pending position", async () => {
  const { playing, scored, disputed, surrendered, last } = terminalSnapshots();
  for (const correctBaseline of [true, false]) {
    const snapshot = correctBaseline ? surrendered : scored;
    const h = harness({
      start: {
        ...playing.guestMatch,
        fen: correctBaseline ? "stale-position" : playing.guestMatch.fen,
      },
      readDetachedMatch: async () => ({ kind: "snapshot", snapshot }),
    });
    h.outbox.enqueue(
      last,
      correctBaseline ? scored.guestMatch.fen : "incorrect",
    );
    const pending = required(h.records.get(h.key));
    h.outbox.waitForResult(disputed);
    assert.equal(h.outbox.canAcceptResult(initial), false);
    h.setCurrentBoard(false);
    await assert.rejects(h.outbox.flush(), /match-move-finished/);
    assert.equal(h.records.get(`${h.key}:finished`), pending);
    assert.equal(h.outbox.latest.fen, snapshot.guestMatch.fen);
  }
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
    { ...stored, rejected: "move" },
    { ...stored, checkpoint: null },
    {
      ...stored,
      checkpoint: {
        hostPlayerId: "other",
        guestPlayerId: "unrelated",
        revision: 3,
      },
    },
    { ...stored, pending: [], rejected: "other" },
    { ...stored, pending: [], rejected: "move", finished: true },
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

for (const reason of [
  "match-move-illegal",
  "match-state-game-variant-conflict",
  "match-move-unapproved",
  "match-invalid",
]) {
  test(`a definitive ${reason} rejection quarantines the optimistic branch and ignores late replies`, async (t) => {
    const h = harness({ ignoreAbort: true });
    t.after(() => h.outbox.pause());
    h.outbox.enqueue("a", "a-fen");
    h.acknowledge(0);
    await settle();
    h.outbox.enqueue("b", "bad-fen");
    h.outbox.enqueue("c", "next-fen");
    const stored = h.stored();
    const done = observe(h.outbox.flush());
    required(h.requests[2]).reject(
      Object.assign(new Error(reason), { code: "failed-precondition" }),
    );
    await done.done;
    assert.equal(done.error?.message, reason);
    assert.equal(h.outbox.confirmedMoves, "a");
    assert.equal(h.outbox.canEnqueue, false);
    assert.deepEqual(h.stored(), {
      ...stored,
      pending: [],
      rejected:
        reason === "match-invalid"
          ? "invalid"
          : reason === "match-state-game-variant-conflict"
            ? "variant"
            : "move",
    });
    assert.deepEqual(
      JSON.parse(required(h.records.get(`${h.key}:conflict`))),
      stored,
    );
    const reload = harness({ records: h.records });
    assert.equal(reload.outbox.hasPendingMoves, false);
    assert.equal(reload.outbox.canEnqueue, false);
    assert.equal(reload.outbox.confirmedMoves, "a");
    assert.equal(
      !!reload.outbox.rejectedBaseline?.invalid,
      reason === "match-invalid",
    );
    assert.deepEqual(reload.outbox.rejectedBaseline, h.outbox.rejectedBaseline);
    h.acknowledge(1);
    await settle();
    assert.equal(h.outbox.confirmedMoves, "a");
    h.outbox.resetAfterConflict({
      fen: "a-fen",
      flatMovesString: "a",
      gameVariant: "SwappedManaRows",
    });
    assert.equal(h.records.has(h.key), false);
    assert.deepEqual(
      JSON.parse(required(h.records.get(`${h.key}:conflict`))),
      stored,
    );
    h.outbox.enqueue("replacement", "replacement-fen");
    assert.equal(
      moveBatchHistory(required(h.requests[3]).request),
      "a-replacement",
    );
    assert.equal(
      required(h.requests[3]).request.gameVariant,
      "SwappedManaRows",
    );
    h.acknowledge(3);
    await h.outbox.flush();
  });
}

test("a late rejection of a delivered prefix cannot roll back the accepted batch", async () => {
  const h = harness({ ignoreAbort: true });
  h.outbox.enqueue("a", "a-fen");
  h.outbox.enqueue("b", "b-fen");
  h.acknowledge(1);
  await h.outbox.flush();
  required(h.requests[0]).reject(
    Object.assign(new Error("match-move-illegal"), {
      code: "failed-precondition",
    }),
  );
  await settle();
  assert.equal(h.outbox.confirmedMoves, "a-b");
  assert.equal(h.outbox.canEnqueue, true);
  assert.equal(h.records.size, 0);
  assert.deepEqual(h.errors, []);
});

test("seeded overlapping replies and retries preserve the exact takeback suffix", async () => {
  const actions = [
    { moveFen: "a", fen: "after-a" },
    { moveFen: "b", fen: "after-b" },
    { moveFen: "z", fen: "after-a" },
    { moveFen: "z", fen: initial.fen },
    { moveFen: "a", fen: "after-a" },
    { moveFen: "z", fen: initial.fen },
  ];
  const positions = [initial];
  for (const { moveFen, fen } of actions) {
    const previous = required(positions.at(-1)).flatMovesString;
    positions.push({
      fen,
      flatMovesString: previous ? previous + "-" + moveFen : moveFen,
    });
  }

  for (let seed = 1; seed <= 32; seed++) {
    let state = seed;
    const random = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    const h = harness({ ignoreAbort: true });
    const trace = `seed ${seed}`;
    let queued = 0;
    let confirmed = 0;
    let failures = 0;
    while (confirmed < actions.length || h.requests.some((r) => r.active)) {
      const before = h.requests.length;
      const replies = h.requests.filter((r) => r.active);
      if (
        queued < actions.length &&
        (queued < 2 || queued === confirmed || random() < 0.5)
      ) {
        const action = required(actions[queued++]);
        h.outbox.enqueue(action.moveFen, action.fen);
      } else if (!replies.length) {
        assert.equal(h.clock.timers.size, 1, trace);
        await h.clock.advance(3000);
        assert.equal(h.requests.length, before + 1, trace);
      } else {
        const reply = required(replies[Math.floor(random() * replies.length)]);
        const index = h.requests.indexOf(reply);
        if (reply.signal.aborted) {
          if (random() < 0.5) h.acknowledge(index);
          else reply.reject(new MoveDeliveryError("match-move-finished"));
        } else if (failures < 2 && random() < 0.4) {
          failures++;
          reply.reject(new Error("unavailable"));
        } else {
          const target = countMoveHistory(moveBatchHistory(reply.request));
          assert.ok(target > confirmed, trace);
          confirmed = target;
          h.acknowledge(index, random() < 0.5 ? "applied" : "already-applied");
        }
        await settle();
      }
      const base = required(positions[confirmed]);
      const latest = required(positions[queued]);
      const pending = actions.slice(confirmed, queued);
      for (const { request } of h.requests.slice(before)) {
        assert.equal(
          request.confirmed.flatMovesString,
          base.flatMovesString,
          trace,
        );
        assert.equal(moveBatchHistory(request), latest.flatMovesString, trace);
      }
      assert.ok(h.requests.length <= queued + failures, trace);
      assert.ok(
        h.requests.filter((r) => r.active && !r.signal.aborted).length <= 2,
        trace,
      );
      assert.deepEqual(h.outbox.latest, latest, trace);
      assert.equal(h.outbox.confirmedMoves, base.flatMovesString, trace);
      if (pending.length) {
        assert.deepEqual(h.stored().confirmed, base, trace);
        assert.deepEqual(h.stored().pending, pending, trace);
      } else assert.equal(h.records.size, 0, trace);
    }
    const sent = h.requests.length;
    assert.equal(h.clock.timers.size, 0, trace);
    await h.clock.advance(60_000);
    assert.equal(h.requests.length, sent, trace);
    assert.deepEqual(h.reads, [], trace);
    assert.deepEqual(h.errors, [], trace);
  }
});
