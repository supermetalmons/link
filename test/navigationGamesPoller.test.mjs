import { createTimerHandle } from "./fixtures/timerHandle.mjs";
import {
  canonicalNavigationGame,
  required,
} from "./fixtures/canonicalData.mjs";
import {
  createTestConnection,
  createTestSessionAuth,
  createTestSessionUser,
} from "./fixtures/connection.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { startNavigationGamesPolling } from "../src/connection/navigationGamesPoller.ts";

test("navigation reads and polls send a positive, bounded page size", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { navigationClient } = createTestConnection({
    sessionAuth: createTestSessionAuth(createTestSessionUser("viewer")),
  });
  /** @type {Request[]} */
  const requests = [];
  /** @type {typeof fetch} */
  const read = async (input, init) => {
    requests.push(new Request(input, init));
    return Response.json({
      ok: true,
      items: [],
      nextCursor: null,
      hasMore: false,
    });
  };
  t.mock.method(globalThis, "fetch", read);
  const nextBody = () => required(requests.shift()).json();
  const update = t.mock.fn();
  const stop = navigationClient.subscribeProfileGames(0.5, update);
  t.after(stop);
  for (const delay of [0, 5_000]) {
    t.mock.timers.tick(delay);
    await new Promise(setImmediate);
    assert.deepEqual(await nextBody(), { limit: 40, cursor: null });
  }
  assert.equal(update.mock.callCount(), 2);
  for (const [size, limit] of /** @type {const} */ ([
    [0.5, 40],
    [0, 40],
    [-1, 40],
    [NaN, 40],
    [Infinity, 40],
    [1, 1],
    [3.9, 3],
    [101, 100],
  ])) {
    await navigationClient.getProfileGamesPage(size);
    assert.deepEqual(await nextBody(), { limit, cursor: null });
  }
  assert.equal(requests.length, 0);
});

test("navigation uses the current session and keeps an empty profile history empty", async (t) => {
  const user = (/** @type {string} */ uid) =>
    createTestSessionUser(uid, { getIdToken: async () => `token-${uid}` });
  const sessionAuth = createTestSessionAuth(user("first"));
  const { navigationClient } = createTestConnection({ sessionAuth });
  const game = canonicalNavigationGame();
  /** @type {Request[]} */
  const requests = [];
  /** @type {typeof fetch} */
  const readHistory = async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    return Response.json({
      ok: true,
      items:
        request.headers.get("Authorization") === "Bearer token-first"
          ? [game]
          : [],
      nextCursor: null,
      hasMore: false,
    });
  };
  t.mock.method(globalThis, "fetch", readHistory);
  assert.deepEqual((await navigationClient.getProfileGamesPage(10)).items, [
    game,
  ]);
  sessionAuth.emit(user("second"));
  assert.deepEqual((await navigationClient.getProfileGamesPage(10)).items, []);
  assert.deepEqual(
    requests.map((r) => r.headers.get("Authorization")),
    ["Bearer token-first", "Bearer token-second"],
  );
  for (const request of requests) {
    assert.equal(request.method, "POST");
    assert.equal(new URL(request.url).pathname, "/navigation/games/read");
    assert.deepEqual(await request.json(), { limit: 10, cursor: null });
  }
});

/** @template T @param {() => Promise<T>} load */
function harness(load) {
  let visible = true;
  let active = true;
  let invalidation = () => {};
  let visibility = () => {};
  /** @type {Map<ReturnType<typeof createTimerHandle>, {callback: () => void; delay: number}>} */
  const timers = new Map();
  /** @type {T[]} */
  const updates = [];
  /** @type {Array<unknown>} */
  const errors = [];
  const stop = startNavigationGamesPolling({
    addInvalidationListener(listener) {
      invalidation = listener;
      return () => {
        invalidation = () => {};
      };
    },
    addVisibilityListener(listener) {
      visibility = listener;
      return () => {
        visibility = () => {};
      };
    },
    clearTimer(id) {
      timers.delete(id);
    },
    intervalMs: 5_000,
    isActive: () => active,
    isVisible: () => visible,
    load,
    maxConsecutiveFailures: 3,
    onError: (error) => errors.push(error),
    onUpdate: (value) => updates.push(value),
    setTimer(callback, delay) {
      const id = createTimerHandle();
      timers.set(id, { callback, delay });
      return id;
    },
  });
  return {
    errors,
    invalidate: () => invalidation(),
    /**
     * @param {boolean} value
     */
    setActive(value) {
      active = value;
    },
    /**
     * @param {boolean} value
     */
    setVisible(value) {
      visible = value;
      visibility();
    },
    stop,
    timers,
    updates,
    async runNext() {
      const entry = timers.entries().next().value;
      assert.ok(entry);
      timers.delete(entry[0]);
      entry[1].callback();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test("navigation polling refreshes immediately, pauses while hidden, and resumes", async () => {
  let reads = 0;
  const polling = harness(async () => ++reads);
  assert.equal(required([...polling.timers.values()][0]).delay, 0);
  await polling.runNext();
  assert.deepEqual(polling.updates, [1]);
  assert.equal(required([...polling.timers.values()][0]).delay, 5_000);

  polling.setVisible(false);
  assert.equal(polling.timers.size, 0);
  polling.setVisible(true);
  assert.equal(required([...polling.timers.values()][0]).delay, 0);
  await polling.runNext();
  assert.deepEqual(polling.updates, [1, 2]);

  polling.stop();
  assert.equal(polling.timers.size, 0);
});

test("navigation polling never overlaps and stops after three later failures", async () => {
  /** @type {PromiseWithResolvers<string>} */
  const { promise: firstResponse, resolve: resolveFirst } =
    Promise.withResolvers();
  let attempts = 0;
  const polling = harness(() => {
    attempts += 1;
    if (attempts === 1) {
      return firstResponse;
    }
    return Promise.reject(new Error(`failure-${attempts}`));
  });
  const firstTimer = polling.timers.entries().next().value;
  polling.timers.delete(required(firstTimer)[0]);
  required(firstTimer)[1].callback();
  polling.invalidate();
  assert.equal(attempts, 1);
  required(resolveFirst)("first");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(required([...polling.timers.values()][0]).delay, 0);
  await polling.runNext();
  await polling.runNext();
  await polling.runNext();
  assert.equal(attempts, 4);
  assert.equal(polling.errors.length, 1);
  assert.equal(polling.timers.size, 0);
});

test("navigation polling stops after three initial failures and a fresh subscription retries", async () => {
  let attempts = 0;
  const polling = harness(async () => {
    attempts += 1;
    throw new Error(`failure-${attempts}`);
  });

  await polling.runNext();
  assert.equal(polling.errors.length, 0);
  await polling.runNext();
  assert.equal(polling.errors.length, 0);
  await polling.runNext();
  assert.equal(attempts, 3);
  assert.equal(polling.errors.length, 1);
  assert.equal(polling.timers.size, 0);
  polling.stop();

  const reopened = harness(async () => "reopened");
  await reopened.runNext();
  assert.deepEqual(reopened.updates, ["reopened"]);
  reopened.stop();
});
