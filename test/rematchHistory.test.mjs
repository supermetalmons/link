import { canonicalMatch, required } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { MAX_MATCH_SCORE_BATCH } from "@mons/shared/game-sessions";
import { createRematchHistory } from "../src/game/rematchHistory.ts";

/** @typedef {import("@mons/shared/game-sessions").HistoricalMatchPair} MatchPair */
/** @returns {MatchPair} */
const pair = (matchId = "match", emojiId = 1) => ({
  matchId,
  hostPlayerId: "host",
  guestPlayerId: "guest",
  hostMatch: canonicalMatch({ emojiId, fen: "host-fen" }),
  guestMatch: canonicalMatch({ color: "black", emojiId: 2, fen: "guest-fen" }),
});

/** @returns {PromiseWithResolvers<MatchPair | null>} */
const deferred = () => Promise.withResolvers();
/** @returns {PromiseWithResolvers<import("@mons/shared/game-sessions").ReadMatchScoresResponse["scores"]>} */
const deferredScores = () => Promise.withResolvers();
const score = (matchId = "match", white = 1) => ({ matchId, white, black: 2 });
const flush = () => new Promise((resolve) => setImmediate(resolve));

/**
 * @typedef {Parameters<typeof createRematchHistory>[0]} Dependencies
 * @param {Dependencies["loadMatchPair"]} [load]
 * @param {Dependencies["loadScores"]} [loadScores]
 * @param {Dependencies["scoreFromPair"]} [scoreFromPair]
 */
function harness(
  load = async (matchId) => pair(matchId),
  loadScores = async () => [],
  scoreFromPair = (value) => ({
    white: required(value.hostMatch).emojiId,
    black: 2,
  }),
) {
  let now = 1000;
  let session = 0;
  let archiveScoreChanges = 0;
  let nextTimerId = 0;
  /**
   * @type {string[]}
   */
  const reads = [];
  /** @type {string[][]} */
  const batches = [];
  /** @type {Map<number, { callback: () => void, delay: number }>} */
  const timers = new Map();
  const history = createRematchHistory({
    loadScores: (ids) => {
      batches.push([...ids]);
      return loadScores(ids);
    },
    loadMatchPair: (matchId) => {
      reads.push(matchId);
      return load(matchId);
    },
    scoreFromPair,
    getSelectedScore: () => undefined,
    onArchiveScoreChanged: () => archiveScoreChanges++,
    createSessionGuard: () => {
      const expected = session;
      return () => expected === session;
    },
    now: () => now,
    setTimeout: (callback, delay) => {
      const id = ++nextTimerId;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
  });
  return {
    history,
    archiveScoreChanges: () => archiveScoreChanges,
    reads,
    batches,
    timers,
    advance: (/** @type {number} */ ms) => {
      now += ms;
    },
    invalidateSession: () => {
      session++;
    },
    runTimer: async () => {
      const [id, timer] = required(timers.entries().next().value);
      timers.delete(id);
      timer.callback();
      await flush();
    },
  };
}

test("a late proposal cannot replace an archived pair, its points or its verified seat", async () => {
  const archived = pair("match", 7);
  const confirmed = /** @type {const} */ ({
    white: 7,
    black: 2,
    hostColor: "white",
  });
  const h = harness(
    async () => archived,
    undefined,
    (value) =>
      value === archived
        ? confirmed
        : { white: 3, black: 2, hostColor: "black" },
  );
  h.history.seedProvisional("match", pair(), { white: 3, black: 2 });
  assert.equal(h.history.isProvisional("match"), true);
  assert.equal(await h.history.load("match"), archived);
  assert.equal(h.history.isProvisional("match"), false);
  assert.deepEqual(h.history.getScore("match"), confirmed);

  h.history.seedProvisional("match", pair("match", 9), { white: 9, black: 2 });
  h.history.seedProvisional("match", null, { white: 3, black: 2 });
  assert.equal(await h.history.load("match"), archived);
  assert.deepEqual(h.history.getScore("match"), confirmed);
  assert.equal(h.history.needsScoreRetry("match"), false);
  assert.deepEqual(h.reads, ["match"]);
  assert.equal(h.history.setScore("match", confirmed), false);
  h.history.deleteScore("match");
  assert.equal(h.history.getScore("match"), undefined);
});

test("a late proposal keeps a confirmed summary and supplies the missing archive locally", async () => {
  const confirmed = /** @type {const} */ ({
    white: 3,
    black: 5,
    hostColor: "white",
  });
  const h = harness(
    async () => null,
    async () => [{ matchId: "match", ...confirmed }],
  );
  const preload = () => h.history.prefetchScores("live", ["match"], () => {});
  assert.equal(await preload(), true);
  const seed = pair();
  h.history.seedProvisional("match", seed, { white: 3, black: 4 });
  assert.equal(await h.history.load("match"), seed);
  assert.equal(h.history.isProvisional("match"), true);
  assert.deepEqual(h.history.getScore("match"), confirmed);
  assert.equal(h.history.needsScoreRetry("match"), false);
  assert.equal(await preload(), false);
  assert.deepEqual(h.batches, [["match"]]);
});

test("a proposal without a complete matching pair keeps the live points retryable", async () => {
  for (const seed of [null, { ...pair(), guestMatch: null }, pair("other")]) {
    const h = harness(undefined, async () => [score("match", 5)]);
    h.history.seedProvisional("match", seed, { white: 4, black: 2 });
    assert.equal(h.history.getCachedPair("match"), null);
    assert.equal(h.history.isProvisional("match"), false);
    assert.deepEqual(h.history.getScore("match"), { white: 4, black: 2 });
    assert.equal(h.history.needsScoreRetry("match"), true);
    await h.history.prefetchScores("live", ["match"], () => {});
    assert.deepEqual(h.history.getScore("match"), { white: 5, black: 2 });
    assert.equal(h.history.needsScoreRetry("match"), false);
  }
});

test("archive misses retain provisional history, expire after 3 seconds, and allow forced reads", async () => {
  const h = harness(async () => {
    throw new Error("unavailable");
  });
  const seed = pair();
  h.history.seedProvisional("match", seed, { white: 1, black: 2 });
  assert.equal(await h.history.load("match"), seed);
  h.advance(2999);
  assert.equal(h.history.hasRecentMiss("match"), true);
  assert.equal(await h.history.load("match"), seed);
  assert.equal(h.reads.length, 1);
  h.advance(1);
  assert.equal(h.history.hasRecentMiss("match"), false);
  assert.equal(await h.history.load("match"), seed);
  assert.equal(h.reads.length, 2);
  assert.equal(await h.history.load("match", { forceRefresh: true }), seed);
  assert.equal(h.reads.length, 3);
  assert.equal(await h.history.load("missing"), null);
  assert.equal(await h.history.load("missing"), null);
  assert.equal(h.reads.length, 4);
});

for (const scoreFirst of [false, true]) {
  test(`a summary arriving ${scoreFirst ? "before" : "after"} an overlapping archive miss allows immediate selection`, async () => {
    const archive = deferred();
    const summary = deferredScores();
    let reads = 0;
    const h = harness(
      async () => (++reads === 1 ? archive.promise : pair()),
      () => summary.promise,
    );
    const preload = h.history.prefetchScores("live", ["match"], () => {});
    const selection = h.history.load("match");
    if (scoreFirst) {
      summary.resolve([score()]);
      await preload;
    }
    archive.resolve(null);
    assert.equal(await selection, null);
    if (!scoreFirst) {
      assert.equal(h.history.hasRecentMiss("match"), true);
      summary.resolve([score()]);
      await preload;
    }
    assert.equal(h.history.hasRecentMiss("match"), false);
    assert.deepEqual(await h.history.load("match"), pair());
    assert.deepEqual(h.reads, ["match", "match"]);
  });
}

test("a summary confirming different seats during a history read keeps the archive retryable", async () => {
  const pending = deferred();
  const older = pair();
  const newer = {
    ...older,
    hostMatch: older.guestMatch,
    guestMatch: older.hostMatch,
  };
  const confirmed = /** @type {const} */ ({
    white: 3,
    black: 5,
    hostColor: "black",
  });
  let reads = 0;
  const h = harness(
    () => (++reads === 1 ? pending.promise : Promise.resolve(newer)),
    async () => [{ matchId: "match", ...confirmed }],
    (value) => ({ ...confirmed, hostColor: required(value.hostMatch).color }),
  );
  const loading = h.history.load("match");
  await h.history.prefetchScores("live", ["match"], () => {});
  pending.resolve(older);
  assert.equal(await loading, null);
  assert.equal(h.history.getCachedPair("match"), null);
  assert.equal(h.history.hasRecentMiss("match"), false);
  assert.deepEqual(h.history.getScore("match"), confirmed);
  assert.equal(await h.history.load("match"), newer);
  assert.equal(h.archiveScoreChanges(), 0);
  assert.equal(reads, 2);
});

test("a matching summary during a history read accepts the first archive", async () => {
  const pending = deferred();
  const h = harness(
    () => pending.promise,
    async () => [score()],
  );
  const loading = h.history.load("match");
  await h.history.prefetchScores("live", ["match"], () => {});
  const archived = pair();
  pending.resolve(archived);
  assert.equal(await loading, archived);
  assert.equal(await h.history.load("match"), archived);
  assert.deepEqual(h.reads, ["match"]);
  assert.equal(h.archiveScoreChanges(), 0);
});

test("attaching matching history preserves the newer summary's place in request order", async () => {
  const matching = deferred();
  const stale = deferred();
  let reads = 0;
  const h = harness(
    () => (++reads === 1 ? matching.promise : stale.promise),
    async () => [score("match", 5)],
  );
  const first = h.history.load("match");
  const second = h.history.load("match", { forceRefresh: true });
  await h.history.prefetchScores("live", ["match"], () => {});
  const latest = pair("match", 5);
  matching.resolve(latest);
  assert.equal(await first, latest);
  stale.resolve(pair("match", 4));
  assert.equal(await second, latest);
  assert.equal(h.history.getCachedPair("match"), latest);
  assert.deepEqual(h.history.getScore("match"), { white: 5, black: 2 });
});

test("a previous score does not disable the cooldown for a later archive failure", async () => {
  const h = harness(
    async () => null,
    async () => [score()],
  );
  await h.history.prefetchScores("live", ["match"], () => {});
  assert.equal(await h.history.load("match"), null);
  assert.equal(await h.history.load("match"), null);
  assert.deepEqual(h.reads, ["match"]);
});

test("a late score makes an unplayable archive immediately retryable", async () => {
  const summary = deferredScores();
  const unusable = pair();
  const playable = pair("match", 7);
  let archived = unusable;
  const h = harness(
    async () => archived,
    () => summary.promise,
    (value) => (value === unusable ? null : { white: 7, black: 2 }),
  );
  const preload = h.history.prefetchScores("live", ["match"], () => {});
  assert.equal(await h.history.load("match"), null);
  assert.equal(h.history.getCachedPair("match"), null);
  assert.equal(h.history.hasRecentMiss("match"), true);
  archived = playable;
  summary.resolve([score("match", 7)]);
  assert.equal(await preload, true);
  assert.deepEqual(h.history.getScore("match"), { white: 7, black: 2 });
  assert.equal(await h.history.load("match"), playable);
  assert.deepEqual(h.reads, ["match", "match"]);
});

test("unplayable refreshes cannot replace provisional or confirmed archives", async () => {
  const seed = pair("match", 3);
  const archived = pair("match", 7);
  const unusable = pair();
  let result = unusable;
  const h = harness(
    async () => result,
    undefined,
    (value) => {
      if (value === unusable) throw new Error("invalid replay");
      return { white: 7, black: 2 };
    },
  );
  h.history.seedProvisional("match", seed, { white: 3, black: 2 });
  const refresh = () => h.history.load("match", { forceRefresh: true });
  assert.equal(await refresh(), seed);
  assert.equal(h.history.getCachedPair("match"), seed);
  assert.equal(h.history.isProvisional("match"), true);
  assert.deepEqual(h.history.getScore("match"), { white: 3, black: 2 });
  result = archived;
  assert.equal(await refresh(), archived);
  result = unusable;
  assert.equal(await refresh(), archived);
  assert.equal(h.history.getCachedPair("match"), archived);
  assert.equal(h.history.isProvisional("match"), false);
  assert.deepEqual(h.history.getScore("match"), { white: 7, black: 2 });
});

test("archive refresh uses existing delays and stops after authoritative data arrives", async () => {
  /** @type {MatchPair | null} */
  let archived = null;
  const h = harness(async () => archived);
  /** @type {MatchPair[]} */
  const refreshed = [];
  /** @type {unknown[]} */
  const errors = [];
  h.history.seedProvisional("match", pair(), { white: 1, black: 2 });
  h.history.refreshArchive("match", {
    isCurrent: () => true,
    onRefresh: (/** @type {MatchPair} */ value) => refreshed.push(value),
    onError: (error) => errors.push(error),
  });
  assert.equal(required([...h.timers.values()][0]).delay, 250);
  await h.runTimer();
  assert.equal(required([...h.timers.values()][0]).delay, 3000);
  archived = pair("match", 7);
  await h.runTimer();
  assert.deepEqual(refreshed, [archived]);
  assert.deepEqual(errors, []);
  assert.equal(h.timers.size, 0);
});

test("a late archive correction updates scores after leaving the round without repainting the board", async () => {
  const pending = deferred();
  const h = harness(
    () => pending.promise,
    undefined,
    (value) => ({
      white: 3,
      black: 5,
      hostColor: required(value.hostMatch).color,
    }),
  );
  const initial = pair();
  h.history.seedProvisional("match", initial, { white: 3, black: 5 });
  let displayed = true;
  h.history.refreshArchive("match", {
    isCurrent: () => displayed,
    onRefresh: () => assert.fail("left archive repainted the current board"),
    onError: (error) =>
      assert.fail(error instanceof Error ? error : String(error)),
  });
  await h.runTimer();
  displayed = false;
  pending.resolve({
    ...initial,
    hostMatch: initial.guestMatch,
    guestMatch: initial.hostMatch,
  });
  await flush();
  assert.deepEqual(h.history.getScore("match"), {
    white: 3,
    black: 5,
    hostColor: "black",
  });
  assert.equal(h.archiveScoreChanges(), 1);
  await h.history.load("match", { forceRefresh: true });
  assert.equal(h.archiveScoreChanges(), 1);
  assert.equal(h.timers.size, 0);
});

test("reset alone cancels queued refreshes and rejects in-flight archive results", async () => {
  const pending = deferred();
  const h = harness(() => pending.promise);
  /** @type {MatchPair[]} */
  const refreshed = [];
  h.history.seedProvisional("match", pair(), { white: 3, black: 4 });
  const options = {
    isCurrent: () => true,
    onRefresh: (/** @type {MatchPair} */ value) => refreshed.push(value),
    onError: (/** @type {unknown} */ error) =>
      assert.fail(error instanceof Error ? error : String(error)),
  };
  h.history.refreshArchive("match", options);
  await h.runTimer();
  h.history.refreshArchive("match", options);
  const queued = required([...h.timers.values()][0]);
  h.history.reset();
  assert.equal(h.timers.size, 0);
  queued.callback();
  pending.resolve(pair("match", 7));
  await flush();
  assert.equal(h.reads.length, 1);
  assert.deepEqual(refreshed, []);
  assert.equal(h.history.getCachedPair("match"), null);
  assert.equal(h.history.getScore("match"), undefined);
  assert.equal(h.archiveScoreChanges(), 0);
  assert.equal(h.history.isProvisional("match"), false);
  assert.equal(h.history.hasRecentMiss("match"), false);
  assert.equal(h.timers.size, 0);
});

test("score prefetch batches unique missing archives with at most two reads in flight", async () => {
  /** @type {ReturnType<typeof deferredScores>[]} */
  const requests = [];
  const h = harness(undefined, () => {
    const request = deferredScores();
    requests.push(request);
    return request.promise;
  });
  let changed = 0;
  const onChange = () => changed++;
  h.history.setScore("cached", { white: 9, black: 2 });
  const ids = Array.from({ length: MAX_MATCH_SCORE_BATCH * 2 + 1 }, (_, i) =>
    String(i),
  );
  const series = ["live", "cached", "0", ...ids];
  const prefetch = h.history.prefetchScores("live", series, onChange);
  assert.equal(h.history.prefetchScores("live", series, onChange), prefetch);
  assert.deepEqual(h.batches, [
    ids.slice(0, MAX_MATCH_SCORE_BATCH),
    ids.slice(MAX_MATCH_SCORE_BATCH, -1),
  ]);
  required(requests[0]).resolve(
    required(h.batches[0]).map((id) => score(id, 3)),
  );
  await flush();
  assert.deepEqual(h.batches[2], ids.slice(-1));
  assert.equal(changed, 1);
  required(requests[1]).resolve(
    required(h.batches[1]).map((id) => score(id, 4)),
  );
  required(requests[2]).resolve([score(required(ids.at(-1)), 5)]);
  assert.equal(await prefetch, true);
  assert.equal(changed, 3);
  assert.deepEqual(h.history.getScore(required(ids.at(-1))), {
    white: 5,
    black: 2,
  });
  assert.equal(await h.history.prefetchScores("live", series, onChange), false);
  assert.equal(h.batches.length, 3);
  assert.deepEqual(h.reads, []);
});

test("queued batches skip scores confirmed by archive selections while earlier batches load", async () => {
  const gate = Promise.withResolvers();
  const h = harness(undefined, async (ids) => {
    await gate.promise;
    return ids.map((id) => score(id, 5));
  });
  const ids = Array.from({ length: MAX_MATCH_SCORE_BATCH * 3 + 2 }, (_, i) =>
    String(i),
  );
  const prefetch = h.history.prefetchScores("live", ids, () => {});
  assert.equal(h.batches.length, 2);
  const selected = ids.slice(MAX_MATCH_SCORE_BATCH * 2, -1);
  for (const id of selected) await h.history.load(id);
  gate.resolve(undefined);
  assert.equal(await prefetch, true);
  assert.deepEqual(h.batches.slice(2), [ids.slice(-1)]);
  assert.deepEqual(h.reads, selected);
  for (const id of selected)
    assert.deepEqual(h.history.getScore(id), { white: 1, black: 2 });
});

test("only the replacement prefetch reads a queued round after a provisional score arrives", async () => {
  const initial = deferredScores();
  const correction = deferredScores();
  const ids = Array.from({ length: MAX_MATCH_SCORE_BATCH * 2 + 1 }, (_, i) =>
    String(i),
  );
  const last = required(ids.at(-1));
  const h = harness(undefined, (batch) =>
    batch.includes(last) ? correction.promise : initial.promise,
  );
  const original = h.history.prefetchScores("live", ids, assert.fail);
  h.history.seedProvisional(last, pair(last, 4), { white: 4, black: 2 });
  const retry = () => h.history.prefetchScores("live", [last], () => {});
  const replacement = retry();
  assert.equal(retry(), replacement);
  assert.equal(h.batches.length, 2);
  initial.resolve([]);
  await flush();
  assert.deepEqual(h.batches.slice(2), [[last]]);
  assert.equal(retry(), replacement);
  correction.resolve([score(last, 5)]);
  assert.equal(await original, false);
  assert.equal(await replacement, true);
  assert.deepEqual(h.history.getScore(last), { white: 5, black: 2 });
  assert.equal(h.history.needsScoreRetry(last), false);
});

test("archive selections deduplicate independently of pending summaries and stale sessions", async () => {
  const first = deferred();
  const second = deferred();
  const summaries = deferredScores();
  let next = first;
  const h = harness(
    () => next.promise,
    () => summaries.promise,
  );
  const prefetch = h.history.prefetchScores("live", ["match"], assert.fail);
  assert.deepEqual(h.reads, []);
  const oldSelection = h.history.load("match");
  assert.deepEqual(h.reads, ["match"]);

  h.invalidateSession();
  next = second;
  const current = h.history.load("match");
  first.resolve(pair());
  summaries.resolve([score()]);
  assert.equal(await prefetch, false);
  assert.equal(await oldSelection, null);
  const repeated = h.history.load("match");
  assert.deepEqual(h.reads, ["match", "match"]);
  const archived = pair("match", 7);
  second.resolve(archived);
  assert.equal(await current, archived);
  assert.equal(await repeated, archived);
  assert.equal(h.history.getCachedPair("match"), archived);
  assert.deepEqual(h.history.getScore("match"), { white: 7, black: 2 });
});

test("overlapping series share in-flight scores without accepting unrelated rows", async () => {
  const older = deferredScores();
  const newer = deferredScores();
  const h = harness(undefined, (ids) =>
    ids.includes("a") ? older.promise : newer.promise,
  );
  const onChange = () => {};
  const first = h.history.prefetchScores("live-a", ["a"], onChange);
  const second = h.history.prefetchScores("live-b", ["a", "b"], onChange);
  const repeated = h.history.prefetchScores("live-b", ["b"], onChange);
  assert.deepEqual(h.batches, [["a"], ["b"]]);
  older.resolve([score("a"), score("b"), score("other")]);
  assert.equal(await first, true);
  assert.equal(h.history.getScore("b"), undefined);
  assert.equal(h.history.getScore("other"), undefined);
  assert.equal(h.history.prefetchScores("live-b", ["b"], onChange), repeated);
  newer.resolve([score("b", 5)]);
  assert.equal(await second, true);
  assert.deepEqual(h.history.getScore("b"), { white: 5, black: 2 });
});

test("a growing series shares both read slots and resumes after a failed batch", async () => {
  const first = deferredScores();
  const second = deferredScores();
  const ids = Array.from({ length: MAX_MATCH_SCORE_BATCH * 2 }, (_, i) =>
    String(i),
  );
  const h = harness(undefined, (batch) => {
    if (batch.includes("0")) return first.promise;
    if (batch.includes("next")) return Promise.resolve([score("next", 5)]);
    return second.promise;
  });
  const preload = h.history.prefetchScores("live", ids, () => {});
  const extended = h.history.prefetchScores(
    "new-live",
    [...ids, "next"],
    () => {},
  );
  const queued = h.history.prefetchScores("new-live", ["next"], () => {});
  assert.equal(h.batches.length, 2);
  first.reject(new Error("unavailable"));
  assert.equal(await queued, true);
  assert.deepEqual(h.batches.slice(2), [["next"]]);
  assert.deepEqual(h.history.getScore("next"), { white: 5, black: 2 });
  second.resolve([]);
  assert.equal(await preload, false);
  assert.equal(await extended, true);
});

for (const reset of [true, false]) {
  test(`a ${reset ? "cache reset" : "session change"} stops old batches and preserves a new request for the same IDs`, async () => {
    /** @type {ReturnType<typeof deferredScores>[]} */
    const requests = [];
    const h = harness(undefined, () => {
      const request = deferredScores();
      requests.push(request);
      return request.promise;
    });
    let changed = 0;
    const onChange = () => changed++;
    const ids = Array.from({ length: MAX_MATCH_SCORE_BATCH * 2 + 1 }, (_, i) =>
      String(i),
    );
    const old = h.history.prefetchScores("live", ids, assert.fail);
    const queued = h.history.prefetchScores("live", ["stale"], assert.fail);
    if (reset) h.history.reset();
    else h.invalidateSession();
    const current = h.history.prefetchScores("live", ids, onChange);
    assert.equal(h.batches.length, 2);
    required(requests[0]).resolve([score("0", 10)]);
    required(requests[1]).resolve([]);
    assert.equal(await old, false);
    assert.equal(await queued, false);
    assert.equal(h.history.getScore("0"), undefined);
    assert.equal(h.history.prefetchScores("live", ids, onChange), current);
    assert.equal(h.batches.length, 4);
    required(requests[2]).resolve([score("0", 3)]);
    required(requests[3]).resolve([]);
    await flush();
    assert.equal(h.batches.length, 5);
    required(requests[4]).resolve([score(required(ids.at(-1)), 5)]);
    assert.equal(await current, true);
    assert.deepEqual(h.history.getScore("0"), { white: 3, black: 2 });
    assert.equal(changed, 2);
  });
}

test("failed and partial summaries retry only missing scores without blocking archive selection", async () => {
  let attempts = 0;
  const h = harness(undefined, async () => {
    if (++attempts === 1) throw new Error("unavailable");
    return attempts === 2 ? [score("a")] : [score("b")];
  });
  const load = () =>
    h.history.prefetchScores("live", ["a", "b", "c"], () => {});
  const retryDelay = () => h.history.scoreRetryDelay(["a", "b", "c"]);
  assert.equal(await load(), false);
  assert.equal(retryDelay(), 3000);
  assert.deepEqual(h.reads, []);
  assert.equal(h.history.hasRecentMiss("c"), false);
  assert.deepEqual(await h.history.load("c"), pair("c"));
  h.advance(2999);
  assert.equal(await load(), false);
  assert.equal(retryDelay(), 1);
  h.advance(1);
  assert.equal(await load(), true);
  assert.equal(retryDelay(), 3000);
  assert.equal(await load(), false);
  h.advance(3000);
  assert.equal(await load(), true);
  assert.equal(retryDelay(), null);
  assert.deepEqual(h.batches, [["a", "b", "c"], ["a", "b"], ["b"]]);
  assert.deepEqual(h.reads, ["c"]);
});

test("a missed summary keeps the provisional score and can be corrected without opening the archive", async () => {
  let available = false;
  const h = harness(undefined, async () => (available ? [score("a", 3)] : []));
  h.history.seedProvisional("a", pair("a", 5), { white: 5, black: 2 });
  let changed = 0;
  const load = () => h.history.prefetchScores("live", ["a"], () => changed++);
  assert.equal(await load(), false);
  assert.deepEqual(h.history.getScore("a"), { white: 5, black: 2 });
  assert.equal(h.history.needsScoreRetry("a"), true);
  available = true;
  assert.equal(await load(), false);
  h.advance(3000);
  assert.equal(await load(), true);
  assert.equal(h.history.isProvisional("a"), true);
  assert.deepEqual(h.history.getScore("a"), { white: 3, black: 2 });
  assert.equal(h.history.needsScoreRetry("a"), false);
  assert.equal(await load(), false);
  assert.equal(changed, 1);
  assert.deepEqual(h.batches, [["a"], ["a"]]);
  assert.deepEqual(h.reads, []);
});

test("a provisional score keeps live points and the recovered seat while the summary is pending or missing", async () => {
  const pending = deferredScores();
  const h = harness(
    async () => null,
    () => pending.promise,
    () => ({ white: 3, black: 4, hostColor: "white" }),
  );
  const seed = pair();
  const live = { white: 3, black: 5 };
  const expected = { ...live, hostColor: "white" };
  h.history.seedProvisional("match", seed, live);
  assert.deepEqual(h.history.getScore("match"), expected);
  const preload = h.history.prefetchScores("live", ["match"], assert.fail);
  assert.deepEqual(h.history.getScore("match"), expected);
  pending.resolve([]);
  assert.equal(await preload, false);
  assert.equal(h.history.needsScoreRetry("match"), true);
  assert.equal(await h.history.load("match"), seed);
  assert.deepEqual(h.history.getScore("match"), expected);
});

test("a confirmed seat correction updates a provisional score with unchanged points", async () => {
  const live = { white: 3, black: 5 };
  const h = harness(
    undefined,
    async () => [{ matchId: "match", ...live, hostColor: "black" }],
    () => ({ ...live, hostColor: "white" }),
  );
  h.history.seedProvisional("match", pair(), live);
  assert.equal(h.history.getScore("match")?.hostColor, "white");
  let changes = 0;
  const load = () =>
    h.history.prefetchScores("live", ["match"], () => changes++);
  assert.equal(await load(), true);
  assert.equal(h.history.needsScoreRetry("match"), false);
  assert.deepEqual(h.history.getScore("match"), {
    ...live,
    hostColor: "black",
  });
  assert.equal(await load(), false);
  assert.equal(changes, 1);
  assert.deepEqual(h.reads, []);
});

test("a matching summary confirms a provisional score without publishing a change or caching the archive", async () => {
  const h = harness(
    async () => pair("match", 4),
    async () => [score("match", 3)],
  );
  h.history.seedProvisional("match", pair("match", 3), { white: 3, black: 2 });
  const load = () => h.history.prefetchScores("live", ["match"], assert.fail);
  assert.equal(h.history.needsScoreRetry("match"), true);
  assert.equal(await load(), false);
  assert.equal(h.history.needsScoreRetry("match"), false);
  h.advance(3000);
  assert.equal(await load(), false);
  assert.deepEqual(h.batches, [["match"]]);
  assert.equal(h.history.isProvisional("match"), true);
  assert.deepEqual(await h.history.load("match"), pair("match", 4));
  assert.equal(h.history.isProvisional("match"), false);
  assert.deepEqual(h.history.getScore("match"), { white: 4, black: 2 });
});

test("late summaries cannot replace newer scores from local play or a selected archive", async () => {
  const pending = deferredScores();
  const h = harness(
    async (id) => pair(id, 5),
    () => pending.promise,
  );
  const load = h.history.prefetchScores("live", ["a", "b"], assert.fail);
  h.history.seedProvisional("a", pair("a", 3), { white: 4, black: 2 });
  await h.history.load("b");
  pending.resolve([score("a", 1), score("b", 2)]);
  assert.equal(await load, false);
  assert.deepEqual(h.history.getScore("a"), { white: 4, black: 2 });
  assert.deepEqual(h.history.getScore("b"), { white: 5, black: 2 });
  assert.deepEqual(h.reads, ["b"]);
});

for (const newerFirst of [true, false]) {
  test(`the newer archive keeps its score and seat when it resolves ${newerFirst ? "first" : "last"}`, async () => {
    const older = deferred();
    const newer = deferred();
    const original = pair("match", 3);
    const updated = {
      ...original,
      hostMatch: original.guestMatch,
      guestMatch: original.hostMatch,
    };
    const latest = /** @type {const} */ ({
      white: 3,
      black: 5,
      hostColor: "black",
    });
    let reads = 0;
    const h = harness(
      () => (++reads === 1 ? older.promise : newer.promise),
      undefined,
      (value) =>
        value === updated ? latest : { white: 3, black: 4, hostColor: "white" },
    );
    const first = h.history.load("match");
    const second = h.history.load("match", { forceRefresh: true });
    if (newerFirst) {
      newer.resolve(updated);
      assert.equal(await second, updated);
    }
    older.resolve(original);
    assert.equal(await first, newerFirst ? updated : original);
    if (!newerFirst) {
      newer.resolve(updated);
      assert.equal(await second, updated);
    }
    assert.equal(h.history.getCachedPair("match"), updated);
    assert.deepEqual(h.history.getScore("match"), latest);
    assert.equal(h.archiveScoreChanges(), newerFirst ? 1 : 2);
  });
}

test("a newer archive miss cannot suppress the only successful read", async () => {
  const older = deferred();
  let reads = 0;
  const h = harness(async () => (++reads === 1 ? older.promise : null));
  const first = h.history.load("match");
  assert.equal(await h.history.load("match", { forceRefresh: true }), null);
  const archived = pair("match", 5);
  older.resolve(archived);
  assert.equal(await first, archived);
  assert.equal(h.history.hasRecentMiss("match"), false);
  assert.equal(h.history.getCachedPair("match"), archived);
  assert.deepEqual(h.history.getScore("match"), { white: 5, black: 2 });
});

test("an overlapping older archive miss cannot reinstate provisional data after archival succeeds", async () => {
  const older = deferred();
  let calls = 0;
  const archived = pair("match", 7);
  const h = harness(() =>
    ++calls === 1 ? older.promise : Promise.resolve(archived),
  );
  h.history.seedProvisional("match", pair(), { white: 1, black: 2 });
  const first = h.history.load("match");
  assert.equal(await h.history.load("match"), archived);
  older.resolve(null);
  assert.equal(await first, archived);
  assert.equal(h.history.isProvisional("match"), false);
  assert.equal(h.history.getCachedPair("match"), archived);
});
