import { createTimerHandle } from "./fixtures/timerHandle.mjs";
import { required } from "./fixtures/canonicalData.mjs";
import { manaTurn } from "./fixtures/completedMatchPair.mjs";
import { roundWire, record } from "./support/gameData.ts";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";
import { Game } from "mons-rules";
import { LiveRoundSync } from "../src/connection/liveRoundSync.ts";
import { RoundReplay } from "../src/connection/matchCompletion.ts";
import {
  MATCH_SYNC_MAX_MESSAGE_BYTES,
  materializeMatch,
} from "@mons/shared/match-sync";

registerTypeScriptTestHooks();

const { MatchSyncChannel } =
  await import("../src/connection/matchSyncChannel.ts");
const { MatchSyncApiError } = await import("../src/services/matchSyncApi.ts");
/** @param {"white" | "black"} color @param {Partial<import("@mons/shared/game-sessions").GameSessionMatch>} [changes] @returns {import("@mons/shared/game-sessions").GameSessionMatch} */
const match = (color, changes = {}) => ({
  schemaVersion: 1,
  version: 2,
  color,
  emojiId: 1,
  aura: "none",
  gameVariant: "Classic",
  fen: "initial",
  status: "active",
  flatMovesString: "",
  timer: { state: "idle" },
  ...changes,
});
/** @param {number} [revision] @param {Partial<import("@mons/shared/match-sync").MatchSyncSnapshot>} [changes] @returns {import("@mons/shared/match-sync").MatchSyncSnapshot} */
const snapshot = (revision = 1, changes = {}) => ({
  inviteId: "invite",
  matchId: "invite",
  revision,
  hostPlayerId: "host",
  guestPlayerId: "guest",
  hostMatch: match("white"),
  guestMatch: match("black"),
  ...changes,
});
/** @param {number} [revision] @param {Partial<import("@mons/shared/match-sync").MatchSyncSnapshot>} [changes] @returns {import("@mons/shared/match-sync").ReadMatchSyncResponse} */
const response = (revision = 1, changes = {}) => ({
  ok: true,
  snapshot: snapshot(revision, changes),
});
const frame = (revision = 1, changes = {}) => ({
  schemaVersion: 1,
  type: "snapshot",
  snapshot: snapshot(revision, changes),
});
const flush = () => new Promise((resolve) => setImmediate(resolve));
/**
 * @template [T=import("@mons/shared/match-sync").ReadMatchSyncResponse]
 * @returns {PromiseWithResolvers<T>}
 */
const deferred = () => {
  return Promise.withResolvers();
};

/**
 * @typedef {{
 *   url: string; protocols: string[] | undefined; readyState: 0 | 1 | 2 | 3;
 *   onopen: (() => void) | null; onmessage: ((event: {data: unknown}) => void) | null;
 *   onclose: (() => void) | null; onerror: (() => void) | null;
 *   closes: number; sent: Array<Parameters<WebSocket["send"]>[0]>;
 *   send(value: Parameters<WebSocket["send"]>[0]): void; close(): void;
 *   receive(value: unknown): void; fail(): void;
 * }} HarnessSocket
 */
/** @param {Partial<Pick<ConstructorParameters<typeof MatchSyncChannel>[0], "initialSnapshot" | "sync" | "getProtocols" | "requiredPlayerIds" | "readMatches" | "onSnapshot" | "needsBoardRepair" | "awaitingCorrection" | "onRepairStalled">> & {online?: boolean; visible?: boolean; createError?: boolean; paired?: boolean}} [options] */
function harness({
  initialSnapshot,
  sync,
  getProtocols,
  needsBoardRepair,
  awaitingCorrection,
  onRepairStalled,
  requiredPlayerIds = () => ["host", "guest"],
  readMatches = async () => response(),
  createError = false,
  onSnapshot,
  online = true,
  visible = true,
} = {}) {
  let now = 0;
  let active = true;
  /**
   * @type {(() => void) | null}
   */
  let wake;
  /** @type {Map<ReturnType<typeof createTimerHandle>, { callback: () => void; at: number }>} */
  const timers = new Map();
  /** @type {HarnessSocket[]} */
  const sockets = [];
  /**
   * @type {import("@mons/shared/match-sync").MatchSyncSnapshot[]}
   */
  const snapshots = [];
  /** @type {Array<InstanceType<typeof MatchSyncApiError>>} */
  const errors = [];
  /**
   * @type {{ now: number; signal: AbortSignal; }[]}
   */
  const reads = [];
  const channel = new MatchSyncChannel({
    inviteId: "invite",
    ...(initialSnapshot === undefined ? {} : { initialSnapshot }),
    ...(sync && { sync }),
    matchId: "invite",
    requiredPlayerIds,
    ...(needsBoardRepair && { needsBoardRepair }),
    ...(awaitingCorrection && { awaitingCorrection }),
    ...(onRepairStalled && { onRepairStalled }),
    createSocket(url, protocols) {
      if (createError) throw new Error("secret-token-in-error");
      /** @type {HarnessSocket} */
      const socket = {
        url,
        protocols,
        readyState: 0,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        closes: 0,
        sent: [],
        send(value) {
          this.sent.push(value);
        },
        close() {
          this.closes++;
          this.readyState = 3;
        },
        receive(value) {
          this.readyState = 1;
          this.onmessage?.({
            data: typeof value === "string" ? value : JSON.stringify(value),
          });
        },
        fail() {
          this.readyState = 3;
          this.onclose?.();
        },
      };
      sockets.push(socket);
      return socket;
    },
    ...(getProtocols === undefined ? {} : { getProtocols }),
    readMatches(signal) {
      reads.push({ now, signal });
      return readMatches(signal);
    },
    isActive: () => active,
    isOnline: () => online,
    isVisible: () => visible,
    addWakeListener(listener) {
      wake = listener;
      return () => {
        wake = null;
      };
    },
    onSnapshot(value, retry, unsealed) {
      snapshots.push(value);
      onSnapshot?.(value, retry, unsealed);
    },
    onError: (error) => {
      assert.ok(error instanceof MatchSyncApiError);
      errors.push(error);
    },
    setTimer(callback, delayMs) {
      const id = createTimerHandle();
      timers.set(id, { callback, at: now + delayMs });
      return id;
    },
    clearTimer: (timer) => timers.delete(timer),
    random: () => 1,
    now: () => now,
  });
  return {
    channel,
    timers,
    sockets,
    snapshots,
    errors,
    reads,
    wake: () => wake?.(),
    listenerCount: () => (wake ? 1 : 0),
    setActive: (/** @type {boolean} */ value) => {
      active = value;
    },
    setOnline: (/** @type {boolean} */ value) => {
      online = value;
    },
    setVisible: (/** @type {boolean} */ value) => {
      visible = value;
    },
    elapseWithoutTimers: (/** @type {number} */ ms) => {
      now += ms;
    },
    async tick(ms = 0) {
      const end = now + ms;
      await flush();
      while (true) {
        const entry = [...timers.entries()].sort(
          (a, b) => a[1].at - b[1].at,
        )[0];
        if (!entry || entry[1].at > end) break;
        const [id, timer] = entry;
        timers.delete(id);
        now = timer.at;
        timer.callback();
        await flush();
      }
      now = end;
    },
  };
}

test("hydrates one pair through Cloudflare and polls each second until a socket snapshot arrives", async () => {
  const h = harness();
  assert.equal(h.reads.length, 0);
  await h.tick(1_000);
  assert.deepEqual(
    h.reads.map((read) => read.now),
    [0, 1_000],
  );
  assert.equal(
    required(h.sockets[0]).url,
    "wss://api.mons.link/invites/invite/matches/invite/socket",
  );
  assert.deepEqual(required(h.sockets[0]).protocols, [
    "mons-match-sync-v2",
    "mons-data-v1",
  ]);
  assert.deepEqual(h.snapshots[0], snapshot());
  required(h.sockets[0]).receive(frame(2));
  await h.tick(9_000);
  assert.equal(h.reads.length, 2);
  required(h.sockets[0]).fail();
  await flush();
  assert.equal(h.reads.length, 3);
  await h.tick(500);
  required(h.sockets[1]).receive(frame(3));
  await h.tick(2_000);
  assert.equal(h.reads.length, 3);
  h.channel.stop();
});

test("a complete bootstrap seed avoids initial HTTP and rejects older socket data", async () => {
  const h = harness({ initialSnapshot: snapshot(4) });
  await h.tick();
  assert.equal(h.reads.length, 0);
  assert.equal(h.snapshots.length, 0);
  required(h.sockets[0]).receive(frame(3));
  required(h.sockets[0]).receive(frame(4));
  await h.tick(5_000);
  assert.equal(h.reads.length, 0);
  assert.equal(h.snapshots.length, 0);
  required(h.sockets[0]).receive(frame(5));
  assert.equal(required(h.snapshots[0]).revision, 5);
  h.channel.stop();
});

test("seeded matches retain HTTP fallback for missing records, silent sockets, and failures", async () => {
  const missing = harness({
    initialSnapshot: snapshot(2, { guestMatch: null }),
  });
  await missing.tick();
  assert.equal(missing.reads.length, 1);
  missing.channel.stop();

  const lostGuest = harness({
    initialSnapshot: snapshot(),
    readMatches: async () => response(2),
  });
  await lostGuest.tick();
  required(lostGuest.sockets[0]).receive(frame(2, { guestMatch: null }));
  await lostGuest.tick();
  assert.equal(lostGuest.reads.length, 1);
  assert.deepEqual(lostGuest.snapshots.at(-1), snapshot(2));
  lostGuest.channel.stop();

  const silent = harness({ initialSnapshot: snapshot() });
  await silent.tick(999);
  assert.equal(silent.reads.length, 0);
  await silent.tick(1);
  assert.equal(silent.reads.length, 1);
  silent.channel.stop();

  const failed = harness({ initialSnapshot: snapshot() });
  await failed.tick();
  required(failed.sockets[0]).fail();
  await flush();
  assert.equal(failed.reads.length, 1);
  failed.channel.stop();
});

test("drops stale HTTP and duplicate or stale socket revisions without reversing a pair", async () => {
  const read = deferred();
  const h = harness({ readMatches: () => read.promise });
  await h.tick();
  const latest = snapshot(4, {
    hostMatch: match("white", { flatMovesString: "a-b" }),
    guestMatch: match("black", { status: "surrendered" }),
  });
  required(h.sockets[0]).receive({
    schemaVersion: 1,
    type: "snapshot",
    snapshot: latest,
  });
  read.resolve(response(3));
  await flush();
  required(h.sockets[0]).receive(frame(2));
  required(h.sockets[0]).receive(frame(4));
  assert.deepEqual(h.snapshots, [latest]);
  assert.equal(h.errors.length, 0);
  h.channel.stop();
});

test("coalesces pending reads and permits same-revision HTTP hydration after a required actor changes", async () => {
  const first = deferred();
  const second = deferred();
  const requiredPlayers = new Set(["host"]);
  let calls = 0;
  const h = harness({
    requiredPlayerIds: () => requiredPlayers,
    readMatches: () => (++calls === 1 ? first.promise : second.promise),
  });
  await h.tick();
  required(h.sockets[0]).receive(frame(2));
  requiredPlayers.add("guest");
  for (let index = 0; index < 10; index++) h.channel.refresh();
  assert.equal(calls, 1);
  first.resolve(response(1));
  await flush();
  assert.equal(calls, 2);
  second.resolve(response(2));
  await flush();
  assert.deepEqual(
    h.snapshots.map((value) => value.revision),
    [2, 2],
  );
  h.channel.stop();
});

test("keeps one-second recovery for expected missing records even with a healthy socket", async () => {
  let value = response(1, { hostMatch: null, guestMatch: null });
  const h = harness({ readMatches: async () => value });
  await h.tick();
  required(h.sockets[0]).receive(
    frame(1, { hostMatch: null, guestMatch: null }),
  );
  await flush();
  const initialReads = h.reads.length;
  await h.tick(2_000);
  assert.equal(h.reads.length, initialReads + 2);
  assert.equal(h.errors.length, 0);
  value = response(2, { guestMatch: null });
  await h.tick(1_000);
  assert.equal(required(required(h.snapshots.at(-1)).hostMatch).color, "white");
  assert.equal(required(h.snapshots.at(-1)).guestMatch, null);
  value = response(3);
  await h.tick(1_000);
  const completedReads = h.reads.length;
  await h.tick(2_000);
  assert.equal(h.reads.length, completedReads);
  assert.deepEqual(h.snapshots.at(-1), snapshot(3));
  h.channel.stop();
});

test("an unjoined lobby does not poll for a guest without an ID", async () => {
  const emptyGuest = { guestPlayerId: null, guestMatch: null };
  const h = harness({
    requiredPlayerIds: () => ["host"],
    readMatches: async () => response(1, emptyGuest),
  });
  await h.tick();
  required(h.sockets[0]).receive(frame(2, emptyGuest));
  await h.tick(3_000);
  assert.equal(h.reads.length, 1);
  assert.equal(h.errors.length, 0);
  h.channel.stop();
});

test("preserves HTTP failure backoff and Retry-After despite rapid socket retries", async () => {
  let attempts = 0;
  const h = harness({
    createError: true,
    readMatches: async () => {
      attempts++;
      throw new MatchSyncApiError("http-429", 429, attempts === 1 ? 20_000 : 0);
    },
  });
  await h.tick(19_999);
  h.wake();
  await flush();
  assert.deepEqual(
    h.reads.map((read) => read.now),
    [0],
  );
  await h.tick(10_001);
  assert.deepEqual(
    h.reads.map((read) => read.now),
    [0, 20_000, 30_000],
  );
  h.channel.stop();
});

test("hidden and offline pages stop repeated fallback and recover immediately when visible and online", async () => {
  const h = harness();
  await h.tick();
  h.setVisible(false);
  h.wake();
  await h.tick(3_000);
  assert.equal(h.reads.length, 1);
  h.setVisible(true);
  h.wake();
  await flush();
  assert.equal(h.reads.length, 2);
  required(h.sockets[0]).receive(frame(2));
  h.setOnline(false);
  h.wake();
  assert.equal(required(h.sockets[0]).closes, 1);
  await h.tick(3_000);
  assert.equal(h.reads.length, 2);
  h.setOnline(true);
  h.wake();
  await h.tick();
  assert.equal(h.reads.length, 3);
  assert.equal(h.sockets.length, 2);
  h.channel.stop();
});

test("refreshes socket authentication on reconnect and recovers if a heartbeat expires", async () => {
  /** @type {Array<boolean>} */
  const refreshes = [];
  const h = harness({
    getProtocols: async (force) => {
      refreshes.push(force);
      return [
        "mons-match-sync-v2",
        "bearer.header.payload.signature",
        "mons-data-v1",
      ];
    },
  });
  await h.tick();
  required(h.sockets[0]).receive(frame(2));
  await h.tick(30_000);
  assert.deepEqual(required(h.sockets[0]).sent, ["ping"]);
  await h.tick(10_000);
  assert.equal(required(h.sockets[0]).closes, 1);
  await h.tick(500);
  assert.deepEqual(refreshes, [false, true]);
  assert.ok(h.reads.length > 1);
  required(h.sockets[1]).receive(frame(3));
  h.channel.stop();
});

test("rejects foreign, malformed, private and oversized frames", async () => {
  for (const bad of [
    "bad json",
    "x".repeat(MATCH_SYNC_MAX_MESSAGE_BYTES + 1),
    frame(1, { inviteId: "other", matchId: "other" }),
    frame(1, { matchId: "invite1" }),
    frame(1, { hostMatch: { ...match("white"), sessionCreation: {} } }),
    frame(1, { guestPlayerId: null }),
    { ...frame(), viewer: { actorUid: "host" } },
    { ...frame(), schemaVersion: 2 },
  ]) {
    const h = harness({ readMatches: () => new Promise(() => {}) });
    await h.tick();
    required(h.sockets[0]).receive(bad);
    assert.equal(h.snapshots.length, 0);
    assert.equal(required(h.sockets[0]).closes, 1);
    assert.equal(
      required(h.errors[0]).message,
      "match-sync-channel-unavailable",
    );
    h.channel.stop();
  }
});

test("stopping a context aborts reads and releases sockets, callbacks, timers and wake listeners", async () => {
  const request = deferred();
  const h = harness({ readMatches: () => request.promise });
  await h.tick();
  const socket = h.sockets[0];
  const lateMessage = required(socket).onmessage;
  const lateClose = required(socket).onclose;
  h.channel.stop();
  h.channel.stop();
  required(lateMessage)({ data: JSON.stringify(frame()) });
  required(lateClose)();
  request.resolve(response());
  await flush();
  assert.equal(h.snapshots.length, 0);
  assert.equal(h.errors.length, 0);
  assert.equal(required(h.reads[0]).signal.aborted, true);
  assert.equal(h.timers.size, 0);
  assert.equal(h.listenerCount(), 0);
  assert.equal(required(socket).closes, 1);
  assert.equal(required(socket).onmessage, null);
});

test("navigation inside pair delivery cannot revive timers or accept a late HTTP response", async () => {
  const request = deferred();
  /** @type {ReturnType<typeof harness> | undefined} */
  let h;
  h = harness({
    readMatches: () => request.promise,
    onSnapshot: () => required(h).channel.stop(),
  });
  await h.tick();
  required(h.sockets[0]).receive(frame(2));
  request.resolve(response(3));
  await flush();
  assert.equal(h.snapshots.length, 1);
  assert.equal(h.timers.size, 0);
  assert.equal(h.channel.signal.aborted, true);
});

const opening = snapshot(1, {
  hostMatch: record("white"),
  guestMatch: record("black"),
});
const { guestMatch: white, hostMatch: black } = manaTurn(4);
const hint = (revision = 2) => ({
  schemaVersion: 2,
  type: "revision",
  inviteId: "invite",
  matchId: "invite",
  revision,
});
const delta = (revision = 2) => ({
  ...hint(revision),
  type: "delta",
  baseRevision: revision - 1,
  host: { playerId: "host", from: 0, append: "a-b", fen: "next" },
  guest: null,
});

const ended = snapshot(1, {
  guestMatch: match("black", { status: "surrendered" }),
});

/** @param {Parameters<typeof harness>[0]} [options] */
async function stalledHarness(options = {}) {
  let awaiting = true;
  /** @type {boolean[]} */
  const stalls = [];
  /** @type {number[]} */
  const retries = [];
  const h = harness({
    initialSnapshot: ended,
    readMatches: async () => response(1, ended),
    needsBoardRepair: () => awaiting,
    awaitingCorrection: () => awaiting,
    onRepairStalled: (value) => stalls.push(value),
    ...options,
    onSnapshot(pair, retry) {
      if (retry) retries.push(pair.revision);
      options.onSnapshot?.(pair, retry);
    },
  });
  await h.tick();
  if (!options.createError)
    required(h.sockets[0]).receive(frame(1, options.initialSnapshot ?? ended));
  if (!stalls.length) await h.tick(1_000);
  assert.equal(h.reads.length, 2);
  assert.deepEqual(stalls, [true]);
  return {
    ...h,
    stalls,
    retries,
    acceptResult() {
      awaiting = false;
    },
  };
}

for (const createError of [false, true]) {
  test(`unchanged complete results back off with ${createError ? "no socket" : "a healthy socket"}`, async () => {
    const h = await stalledHarness({ createError });
    for (const delay of [5_000, 10_000, 20_000, 30_000, 30_000]) {
      const count = h.reads.length;
      h.wake();
      assert.equal(h.channel.retryDelayMs, delay);
      await h.tick(delay - 1);
      assert.equal(h.reads.length, count);
      await h.tick(1);
      assert.equal(h.reads.length, count + 1);
    }
    assert.deepEqual(h.stalls, [true]);
    assert.deepEqual(h.retries, []);
    h.channel.stop();
    h.channel.retryRepair();
    await h.tick(60_000);
    assert.equal(h.reads.length, 7);
    assert.equal(h.timers.size, 0);
  });
}

test("a complete ongoing pair backs off only while awaiting a confirmed result", async () => {
  const h = await stalledHarness({
    initialSnapshot: snapshot(),
    readMatches: async () => response(),
  });
  assert.equal(h.channel.retryDelayMs, 5_000);
  h.channel.stop();
  const ordinary = harness({
    initialSnapshot: ended,
    needsBoardRepair: () => true,
    awaitingCorrection: () => false,
    onRepairStalled: () => assert.fail("ordinary repair must stay fast"),
    readMatches: async () => response(1, ended),
  });
  await ordinary.tick();
  required(ordinary.sockets[0]).receive(frame(1, ended));
  await ordinary.tick(5_000);
  assert.equal(ordinary.reads.length, 6);
  ordinary.channel.stop();
});

test("a rejected bootstrap still backs off when the socket welcomes the same revision", async () => {
  let pending = false;
  /** @type {boolean[]} */
  const stalled = [];
  const h = harness({
    initialSnapshot: ended,
    needsBoardRepair: () => pending,
    awaitingCorrection: () => pending,
    onRepairStalled: (value) => stalled.push(value),
    readMatches: async () => response(1, ended),
  });
  pending = true;
  await h.tick();
  const socket = required(h.sockets[0]);
  socket.receive(frame(1, ended));
  await h.tick(2_000);
  assert.deepEqual(stalled, [true]);
  assert.equal(h.channel.retryDelayMs, 5_000);
  socket.receive(hint(2));
  assert.deepEqual(stalled, [true, false]);
  assert.equal(h.channel.retryDelayMs, 0);
  await h.tick(1_000);
  assert.equal(h.reads.length, 3);
  h.channel.stop();
});

test("offline and detached retry attempts leave the current stall untouched", async () => {
  const h = await stalledHarness();
  h.setOnline(false);
  h.wake();
  h.channel.retryRepair();
  h.setOnline(true);
  h.setActive(false);
  h.channel.retryRepair();
  await h.tick(5_000);
  assert.deepEqual(h.stalls, [true]);
  assert.deepEqual(h.retries, []);
  assert.equal(h.reads.length, 2);
  h.channel.stop();
});

test("a higher socket revision restores fast missing-player repair and clears a stall once", async () => {
  const partial = snapshot(2, {
    hostMatch: null,
    guestMatch: ended.guestMatch,
  });
  let current = ended;
  const h = await stalledHarness({
    readMatches: async () => response(current.revision, current),
  });
  current = partial;
  required(h.sockets[0]).receive(frame(2, partial));
  assert.deepEqual(h.stalls, [true, false]);
  assert.equal(h.channel.retryDelayMs, 0);
  await h.tick(3_000);
  assert.equal(h.reads.length, 5);
  assert.deepEqual(h.stalls, [true, false]);
  h.acceptResult();
  current = { ...ended, revision: 2 };
  await h.tick(3_000);
  assert.equal(h.reads.length, 6);
  assert.deepEqual(h.snapshots.at(-1), current);
  h.channel.stop();
});

for (const ending of [false, true]) {
  test(`unchanged partial ${ending ? "results" : "positions"} slow down until the missing seat arrives`, async () => {
    const partial = snapshot(2, {
      hostMatch: null,
      guestMatch: ending ? ended.guestMatch : match("black"),
    });
    /** @type {boolean[]} */
    const stalls = [];
    const h = harness({
      initialSnapshot: partial,
      readMatches: async () => response(2, partial),
      awaitingCorrection: () => ending,
      onRepairStalled: (value) => stalls.push(value),
    });
    await h.tick();
    const socket = required(h.sockets[0]);
    socket.receive(frame(2, partial));
    await h.tick(3_000);
    assert.deepEqual(
      h.reads.map(({ now }) => now),
      [0, 1_000, 2_000, 3_000],
    );
    for (const delay of [5_000, 10_000, 20_000, 30_000, 30_000]) {
      const count = h.reads.length;
      socket.receive("pong");
      socket.receive(frame(2, partial));
      h.wake();
      await h.tick(delay - 1);
      assert.equal(h.reads.length, count);
      await h.tick(1);
      assert.equal(h.reads.length, count + 1);
    }
    assert.deepEqual(stalls, ending ? [true] : []);
    socket.receive(frame(2, { hostMatch: match("white") }));
    assert.equal(h.channel.retryDelayMs, 0);
    assert.deepEqual(h.snapshots.at(-1), {
      ...partial,
      hostMatch: match("white"),
    });
    assert.deepEqual(stalls, ending ? [true, false] : []);
    const completed = h.reads.length;
    await h.tick(5_000);
    assert.equal(h.reads.length, completed);
    h.channel.stop();
  });
}

test("a manual partial result retry and newer revision respect the server cooldown", async () => {
  let revision = 1;
  const partial = { hostMatch: null, guestMatch: ended.guestMatch };
  let fail = false;
  const h = harness({
    initialSnapshot: snapshot(revision, partial),
    awaitingCorrection: () => true,
    readMatches: async () => {
      if (fail) throw new MatchSyncApiError("http-429", 429, 15_000);
      return response(revision, partial);
    },
  });
  await h.tick();
  const socket = required(h.sockets[0]);
  socket.receive(frame(revision, partial));
  await h.tick(3_000);
  assert.equal(h.channel.retryDelayMs, 5_000);
  fail = true;
  h.channel.retryRepair();
  await h.tick();
  assert.equal(h.errors.length, 1);
  fail = false;
  socket.receive(frame(++revision, partial));
  h.wake();
  await h.tick(14_999);
  assert.equal(h.reads.length, 5);
  await h.tick(1_001);
  assert.equal(h.reads.length, 7);
  h.channel.stop();
});

test("manual repair redelivers the exact pair once and can surface a second failed replay", async () => {
  const h = await stalledHarness();
  h.channel.retryRepair();
  h.channel.retryRepair();
  await h.tick();
  assert.equal(h.reads.length, 3);
  assert.deepEqual(h.retries, [1]);
  assert.deepEqual(h.stalls, [true, false, true]);
  h.channel.retryRepair();
  h.acceptResult();
  await h.tick(6_000);
  assert.deepEqual(h.stalls, [true, false, true, false]);
  assert.deepEqual(h.retries, [1, 1]);
  assert.equal(h.reads.length, 4);
  h.channel.stop();
});

test("manual repair preserves Retry-After and reports a failed network retry", async () => {
  let count = 0;
  const h = await stalledHarness({
    readMatches: async () => {
      if (++count === 3) throw new MatchSyncApiError("http-429", 429, 15_000);
      return response(1, ended);
    },
  });
  h.channel.retryRepair();
  await h.tick();
  assert.deepEqual(h.stalls, [true, false, true]);
  assert.deepEqual(h.retries, []);
  h.channel.retryRepair();
  h.wake();
  await h.tick(14_999);
  assert.equal(h.reads.length, 3);
  h.acceptResult();
  await h.tick(1);
  assert.equal(h.reads.length, 4);
  assert.deepEqual(h.retries, [1]);
  h.channel.stop();
});

test("manual repair shares an in-flight read without a trailing request", async () => {
  const read = deferred();
  let count = 0;
  const h = await stalledHarness({
    readMatches: () =>
      ++count === 3 ? read.promise : Promise.resolve(response(1, ended)),
  });
  await h.tick(5_000);
  assert.equal(h.reads.length, 3);
  h.channel.retryRepair();
  h.acceptResult();
  read.resolve(response(1, ended));
  await h.tick(5_000);
  assert.equal(h.reads.length, 3);
  assert.deepEqual(h.retries, [1]);
  assert.deepEqual(h.stalls, [true, false]);
  h.channel.stop();
});

test("a newer socket result supersedes an in-flight manual repair", async () => {
  const read = deferred();
  let count = 0;
  const h = await stalledHarness({
    readMatches: () =>
      ++count === 3 ? read.promise : Promise.resolve(response(1, ended)),
  });
  h.channel.retryRepair();
  await h.tick();
  h.acceptResult();
  required(h.sockets[0]).receive(frame(2));
  read.resolve(response(1, ended));
  await h.tick(2_000);
  assert.deepEqual(h.snapshots.at(-1), snapshot(2));
  assert.deepEqual(h.retries, []);
  assert.deepEqual(h.stalls, [true, false]);
  assert.equal(h.reads.length, 3);
  h.channel.stop();
});

test("an acknowledged claim refreshes past a stale read and stops when its final pair arrives", async () => {
  let awaiting = false;
  const ended = response(2, {
    hostMatch: match("white", { timer: { state: "finished" } }),
  });
  let reads = 0;
  const h = harness({
    initialSnapshot: snapshot(),
    needsBoardRepair: () => awaiting,
    readMatches: async () => (++reads === 1 ? response() : ended),
    onSnapshot: (pair) => {
      if (pair.hostMatch?.timer.state === "finished") awaiting = false;
    },
  });
  await h.tick();
  required(h.sockets[0]).receive(frame());
  awaiting = true;
  h.channel.requestRefresh();
  await h.tick();
  assert.equal(reads, 1);
  await h.tick(4_000);
  assert.equal(reads, 2);
  assert.equal(awaiting, false);
  assert.deepEqual(h.snapshots.at(-1), ended.snapshot);
  h.channel.stop();
});

test("a rejected claim recovery read schedules another snapshot even with a healthy socket", async () => {
  let awaiting = false;
  const h = harness({
    initialSnapshot: snapshot(),
    needsBoardRepair: () => awaiting,
    readMatches: async () => response(3),
    onSnapshot: (value) => {
      awaiting = value.revision === 2;
    },
  });
  await h.tick();
  required(h.sockets[0]).receive(frame());
  h.channel.acceptRecovery(snapshot(2), 1);
  assert.equal(awaiting, true);
  assert.equal(h.reads.length, 0);
  await h.tick(4000);
  assert.equal(h.reads.length, 1);
  assert.equal(awaiting, false);
  assert.deepEqual(h.snapshots, [snapshot(2), snapshot(3)]);
  h.channel.stop();
});

test("claim recovery advances the live revision once and ignores stale reads and stopped channels", async () => {
  const h = harness({ initialSnapshot: snapshot() });
  await h.tick();
  const socket = required(h.sockets[0]);
  socket.receive(frame());
  h.channel.acceptRecovery(snapshot(9, { matchId: "other" }), 1);
  h.channel.acceptRecovery(snapshot(2), 1);
  socket.receive(frame(2));
  socket.receive(delta(3));
  h.channel.acceptRecovery(snapshot(2), 1);
  h.channel.stop();
  h.channel.acceptRecovery(snapshot(4), 3);
  assert.deepEqual(h.snapshots, [
    snapshot(2),
    snapshot(3, {
      hostMatch: match("white", { flatMovesString: "a-b", fen: "next" }),
    }),
  ]);
  assert.equal(h.reads.length, 0);
});

for (const first of ["claim", "ordinary"]) {
  test(`a partial socket update overtaking the ${first} read accepts the complete pair once`, async () => {
    const repair = deferred();
    const h = harness({
      initialSnapshot: snapshot(),
      readMatches: () => repair.promise,
    });
    await h.tick();
    const socket = required(h.sockets[0]);
    socket.receive(frame());
    if (first === "ordinary") {
      h.channel.requestRefresh();
      await h.tick();
    }
    const ended = snapshot(3, {
      hostMatch: match("white", { timer: { state: "finished" } }),
    });
    const partial = { ...ended, revision: 2, guestMatch: null };
    socket.receive(frame(2, partial));
    await h.tick();
    assert.equal(h.reads.length, 1);
    if (first === "claim") h.channel.acceptRecovery(ended, 1);
    repair.resolve(response(3, ended));
    await h.tick();
    if (first === "ordinary") h.channel.acceptRecovery(ended, 1);
    socket.receive(frame(2, partial));
    await h.tick(2_000);
    assert.deepEqual(h.snapshots, [partial, ended]);
    assert.equal(h.reads.length, 1);
    h.channel.stop();
  });
}

test("recovery at the same revision only fills a missing seat for the original players", () => {
  const known = match("white", { status: "surrendered" });
  const partial = snapshot(2, { hostMatch: known, guestMatch: null });
  const h = harness({ initialSnapshot: partial, visible: false });
  h.channel.acceptRecovery(snapshot(2, { guestPlayerId: "other" }), 1);
  h.channel.acceptRecovery(partial, 1);
  assert.deepEqual(h.snapshots, []);
  h.channel.acceptRecovery(snapshot(2), 1);
  h.channel.acceptRecovery(snapshot(2), 1);
  assert.deepEqual(h.snapshots, [snapshot(2, { hostMatch: known })]);
  h.channel.stop();
});

test("refresh and late claim reads cannot rewrite an existing match revision", async () => {
  const original = snapshot(2);
  const changed = { ...original, guestMatch: null };
  const h = harness({
    initialSnapshot: original,
    visible: false,
    readMatches: async () => ({ ok: true, snapshot: changed }),
  });
  await h.tick();
  h.channel.acceptRecovery(changed, 1);
  assert.deepEqual(h.snapshots, []);
  h.channel.requestRefresh();
  await h.tick();
  assert.deepEqual(h.snapshots, [original]);
  h.channel.stop();
});

test("a socket requires a full match welcome even with a bootstrap pair", async () => {
  for (const update of [hint(), delta()]) {
    const h = harness({ initialSnapshot: snapshot() });
    await h.tick();
    const socket = required(h.sockets[0]);
    socket.receive(update);
    await h.tick();
    assert.equal(socket.closes, 1);
    assert.equal(h.reads.length, 1);
    h.channel.stop();
  }
});

test("applies consecutive host and guest tails once, preserving earlier snapshots", async () => {
  const initialSnapshot = snapshot();
  const h = harness({ initialSnapshot });
  await h.tick();
  const socket = required(h.sockets[0]);
  socket.receive(frame());
  socket.receive(delta());
  socket.receive(delta());
  socket.receive({
    ...delta(3),
    host: { playerId: "host", from: 3, append: "c", fen: "later" },
    guest: { playerId: "guest", from: 0, append: "x", fen: "reply" },
  });
  socket.receive(hint(3));
  socket.receive(delta());
  socket.receive(frame(2));
  await h.tick(2_000);
  assert.deepEqual(initialSnapshot, snapshot());
  assert.deepEqual(h.snapshots, [
    snapshot(2, {
      hostMatch: match("white", { flatMovesString: "a-b", fen: "next" }),
    }),
    snapshot(3, {
      hostMatch: match("white", { flatMovesString: "a-b-c", fen: "later" }),
      guestMatch: match("black", { flatMovesString: "x", fen: "reply" }),
    }),
  ]);
  assert.equal(h.reads.length, 0);
  assert.equal(socket.closes, 0);
  h.channel.stop();
});

test("coalesces gaps, ignores stale repairs and retries until the highest revision arrives", async () => {
  const first = deferred();
  let calls = 0;
  const h = harness({
    initialSnapshot: snapshot(),
    readMatches: () =>
      ++calls === 1 ? first.promise : Promise.resolve(response(6)),
  });
  await h.tick();
  const socket = required(h.sockets[0]);
  socket.receive(frame());
  socket.receive(delta(4));
  await h.tick();
  socket.receive(delta(5));
  socket.receive(hint(6));
  socket.receive(delta(2));
  socket.receive(frame(4));
  await h.tick(1_000);
  assert.equal(calls, 1);
  first.resolve(response(5));
  await h.tick(999);
  assert.deepEqual(h.snapshots, []);
  assert.equal(calls, 1);
  await h.tick(1);
  socket.receive(hint(6));
  await h.tick(5_000);
  assert.deepEqual(h.snapshots, [snapshot(6)]);
  assert.equal(calls, 2);
  assert.equal(socket.closes, 0);
  h.channel.stop();
});

test("an unsealed read behind a newer revision hint cannot reopen a finished journal", async () => {
  const repair = deferred();
  let reads = 0;
  /** @type {number[]} */
  const verified = [];
  const h = harness({
    initialSnapshot: snapshot(),
    readMatches: async () => {
      reads++;
      if (reads === 1) return response(2);
      if (reads === 2) return repair.promise;
      return { ...response(4), unsealed: true };
    },
    onSnapshot(_pair, _retry, unsealed) {
      if (unsealed) verified.push(unsealed.revision);
    },
  });
  await h.tick();
  const socket = required(h.sockets[0]);
  socket.receive(frame());
  socket.receive(hint(3));
  await h.tick(1_000);
  assert.equal(reads, 2);
  socket.receive(hint(4));
  repair.resolve({ ...response(3), unsealed: true });
  await h.tick();
  assert.deepEqual(h.snapshots, [snapshot(3)]);
  assert.deepEqual(verified, []);
  await h.tick(1_000);
  assert.deepEqual(verified, [4]);
  h.channel.stop();
});

test("recovers a lost final update or a mismatched append from a full read", async () => {
  const final = snapshot(2, {
    hostMatch: { ...record("white"), status: "surrendered" },
    guestMatch: record("black"),
  });
  for (const update of [
    hint(),
    { ...delta(), host: { ...delta().host, playerId: "other" } },
    { ...delta(), host: { ...delta().host, from: 1 } },
  ]) {
    const repair = deferred();
    const h = harness({
      initialSnapshot: opening,
      readMatches: () => repair.promise,
    });
    await h.tick();
    const socket = required(h.sockets[0]);
    socket.receive(frame(1, opening));
    socket.receive(update);
    await h.tick();
    assert.deepEqual(h.snapshots, []);
    assert.equal(h.reads.length, 1);
    repair.resolve(response(2, final));
    await h.tick(5_000);
    assert.deepEqual(h.snapshots, [final]);
    assert.equal(socket.closes, 0);
    assert.equal(h.reads.length, 1);
    h.channel.stop();
  }
});

test("a live repair overtaking its HTTP read delivers a revision once", async () => {
  const repair = deferred();
  const h = harness({
    initialSnapshot: snapshot(),
    readMatches: () => repair.promise,
  });
  await h.tick();
  const socket = required(h.sockets[0]);
  socket.receive(frame());
  socket.receive(hint(2));
  await h.tick();
  assert.equal(h.reads.length, 1);
  socket.receive(delta());
  const hostMatch = match("white", { flatMovesString: "a-b", fen: "next" });
  repair.resolve(response(2, { hostMatch }));
  await h.tick(2_000);
  assert.deepEqual(h.snapshots, [snapshot(2, { hostMatch })]);
  assert.equal(h.reads.length, 1);
  h.channel.stop();
});

const hostAt = (revision = 1) =>
  match("white", {
    flatMovesString: Array(revision - 1)
      .fill("a")
      .join("-"),
    fen: `position-${revision}`,
  });
const move = (revision = 2) => ({
  ...delta(revision),
  host: {
    playerId: "host",
    from: hostAt(revision - 1).flatMovesString.length,
    append: "a",
    fen: hostAt(revision).fen,
  },
});

async function gapHarness() {
  const repairs = [deferred(), deferred(), deferred()];
  let reads = 0;
  const h = harness({
    initialSnapshot: snapshot(),
    readMatches: () => required(repairs[reads++]).promise,
  });
  await h.tick();
  const socket = required(h.sockets[0]);
  socket.receive(frame());
  socket.receive(move(3));
  await h.tick();
  return { ...h, socket, repairs };
}

test("a hidden match buffers a gap until one wake read can replay the missing moves", async () => {
  let current = response();
  const h = harness({
    initialSnapshot: snapshot(),
    readMatches: async () => current,
  });
  await h.tick();
  const socket = required(h.sockets[0]);
  socket.receive(frame());
  h.setVisible(false);
  h.wake();
  for (let revision = 3; revision <= 12; revision++) {
    socket.receive(move(revision));
    await h.tick(80);
  }
  assert.equal(h.reads.length, 0);
  assert.deepEqual(h.snapshots, []);

  current = response(2, { hostMatch: hostAt(2) });
  h.setVisible(true);
  h.wake();
  await h.tick();
  assert.deepEqual(h.snapshots, [snapshot(12, { hostMatch: hostAt(12) })]);
  await h.tick(2_000);
  assert.equal(h.reads.length, 1);
  assert.equal(socket.closes, 0);
  h.channel.stop();
});

test("a stale repair finishing while hidden waits for visibility and connectivity before retrying", async () => {
  const h = await gapHarness();
  h.setVisible(false);
  h.wake();
  required(h.repairs[0]).resolve(response());
  await h.tick();
  h.socket.receive(hint(5));
  h.socket.receive(move(4));
  await h.tick(2_000);
  assert.deepEqual(h.snapshots, []);
  assert.equal(h.reads.length, 1);

  h.setOnline(false);
  h.wake();
  h.setVisible(true);
  h.wake();
  await h.tick();
  assert.equal(h.reads.length, 1);
  h.setOnline(true);
  h.wake();
  await h.tick();
  assert.equal(h.reads.length, 2);
  required(h.repairs[1]).resolve(response(5, { hostMatch: hostAt(5) }));
  await h.tick();
  assert.deepEqual(h.snapshots, [snapshot(5, { hostMatch: hostAt(5) })]);
  h.channel.stop();
});

test("a hidden match still applies live moves and honors explicit reads", async () => {
  const h = harness({
    initialSnapshot: snapshot(),
    readMatches: async () => response(5, { hostMatch: hostAt(5) }),
  });
  await h.tick();
  const socket = required(h.sockets[0]);
  socket.receive(frame());
  h.setVisible(false);
  h.wake();
  socket.receive(move(3));
  socket.receive(move(2));
  socket.receive(move(4));
  await h.tick();
  assert.deepEqual(h.snapshots, [
    snapshot(3, { hostMatch: hostAt(3) }),
    snapshot(4, { hostMatch: hostAt(4) }),
  ]);
  assert.equal(h.reads.length, 0);
  h.channel.requestRefresh();
  await h.tick();
  assert.equal(h.reads.length, 1);
  assert.deepEqual(h.snapshots.at(-1), snapshot(5, { hostMatch: hostAt(5) }));
  h.channel.stop();
});

test("a trailing HTTP repair catches continuous moves after a lost delta in one delivery", async () => {
  const h = await gapHarness();
  for (let revision = 4; revision <= 40; revision++) {
    h.socket.receive(move(revision));
    await h.tick(10);
  }
  assert.deepEqual(h.snapshots, []);
  const base = response(2, { hostMatch: hostAt(2) });
  required(h.repairs[0]).resolve(base);
  await h.tick();
  assert.deepEqual(base.snapshot, snapshot(2, { hostMatch: hostAt(2) }));
  assert.deepEqual(h.snapshots, [snapshot(40, { hostMatch: hostAt(40) })]);
  for (let revision = 41; revision <= 80; revision++) {
    h.socket.receive(move(revision));
    await h.tick(10);
  }
  await h.tick(2_000);
  assert.equal(h.snapshots.length, 41);
  assert.deepEqual(h.snapshots.at(-1), snapshot(80, { hostMatch: hostAt(80) }));
  assert.equal(h.reads.length, 1);
  h.channel.stop();
});

test("a late delta fills a gap below a newer hint and replays out-of-order moves once", async () => {
  const h = await gapHarness();
  h.socket.receive(hint(6));
  h.socket.receive(move(6));
  h.socket.receive(move(4));
  h.socket.receive(move(4));
  required(h.repairs[0]).resolve(response(2, { hostMatch: hostAt(2) }));
  await h.tick();
  assert.deepEqual(h.snapshots, []);
  h.socket.receive(move(5));
  h.socket.receive(move(5));
  h.socket.receive(frame(4));
  await h.tick(2_000);
  assert.deepEqual(h.snapshots, [snapshot(6, { hostMatch: hostAt(6) })]);
  assert.equal(h.reads.length, 1);
  h.channel.stop();
});

test("a delayed base delta beats the in-flight repair without a duplicate delivery", async () => {
  const h = await gapHarness();
  h.socket.receive(move(4));
  h.socket.receive({ ...move(3), host: { ...move(3).host, from: 0 } });
  h.socket.receive(move(2));
  required(h.repairs[0]).resolve(response(4));
  await h.tick(2_000);
  assert.deepEqual(h.snapshots, [snapshot(4, { hostMatch: hostAt(4) })]);
  assert.equal(h.reads.length, 1);
  h.channel.stop();
});

test("an invalid buffered append stops replay until a full socket snapshot covers it", async () => {
  const repair = deferred();
  const h = harness({
    initialSnapshot: opening,
    readMatches: () => repair.promise,
  });
  await h.tick();
  const socket = required(h.sockets[0]);
  socket.receive(frame(1, opening));
  const host = {
    playerId: "host",
    from: 0,
    append: white.flatMovesString,
    fen: white.fen,
  };
  socket.receive({ ...delta(3), host });
  socket.receive({ ...delta(4), host });
  socket.receive({
    ...delta(5),
    host: null,
    guest: {
      playerId: "guest",
      from: 0,
      append: black.flatMovesString,
      fen: black.fen,
    },
  });
  repair.resolve(response(2, { ...opening, revision: 2 }));
  await h.tick();
  assert.deepEqual(h.snapshots, []);
  const hostMatch = { ...white, version: 2 };
  const guestMatch = { ...black, version: 2 };
  socket.receive(
    frame(4, { hostMatch, guestMatch: { ...record("black"), fen: black.fen } }),
  );
  assert.deepEqual(h.snapshots, []);
  socket.receive(frame(4, { hostMatch, guestMatch: record("black") }));
  await h.tick(2_000);
  assert.deepEqual(h.snapshots, [snapshot(5, { hostMatch, guestMatch })]);
  assert.equal(h.reads.length, 1);
  h.channel.stop();
});

test("continuous bursts larger than the buffer still advance through trailing HTTP repairs", async () => {
  const h = await gapHarness();
  for (let revision = 4; revision <= 128; revision++)
    h.socket.receive(move(revision));
  required(h.repairs[0]).resolve(response(2, { hostMatch: hostAt(2) }));
  await h.tick();
  for (let revision = 129; revision <= 228; revision++) {
    h.socket.receive(move(revision));
    await h.tick(10);
  }
  assert.deepEqual(
    h.reads.map((read) => read.now),
    [0, 1_000],
  );
  for (let revision = 229; revision <= 256; revision++)
    h.socket.receive(move(revision));
  required(h.repairs[1]).resolve(response(128, { hostMatch: hostAt(128) }));
  await h.tick(1_000);
  assert.deepEqual(h.snapshots, [snapshot(128, { hostMatch: hostAt(128) })]);
  h.socket.receive(move(257));
  h.socket.receive(move(258));
  required(h.repairs[2]).resolve(response(256, { hostMatch: hostAt(256) }));
  await h.tick(2_000);
  assert.deepEqual(
    h.snapshots.at(-1),
    snapshot(258, { hostMatch: hostAt(258) }),
  );
  assert.equal(h.snapshots.length, 2);
  assert.equal(h.reads.length, 3);
  h.channel.stop();
});

const start = roundWire(opening, "");
const whiteTurn = white.flatMovesString + "|";
const moved = roundWire(
  { ...opening, revision: 2, hostMatch: { ...white, version: 2 } },
  whiteTurn,
);
const replied = roundWire(
  {
    ...opening,
    revision: 3,
    hostMatch: { ...white, version: 2 },
    guestMatch: { ...black, version: 2 },
  },
  whiteTurn + black.flatMovesString,
);
const welcome = { schemaVersion: 3, type: "snapshot", snapshot: start };
const orderedStep = (revision = 2) => ({
  ...hint(revision),
  type: "delta",
  schemaVersion: 3,
  baseRevision: revision - 1,
  from: revision === 2 ? 0 : 5,
  playerId: revision === 2 ? "host" : "guest",
  append: revision === 2 ? whiteTurn : black.flatMovesString,
  checkpoint: revision === 2 ? white.fen : black.fen,
});

test("a v3 welcome upgrades a v2 bootstrap and shares one verification per move with the board", async (t) => {
  const replay = new RoundReplay();
  const play = t.mock.method(Game.prototype, "playFen");
  const h = harness({
    initialSnapshot: opening,
    sync: new LiveRoundSync({ replay }),
    onSnapshot: (pair) => assert.equal(replay.inspect(pair).phase, "ongoing"),
  });
  await h.tick();
  const socket = required(h.sockets[0]);
  socket.receive(welcome);
  socket.receive(orderedStep());
  socket.receive(orderedStep());
  socket.receive(orderedStep(3));
  await h.tick(2000);
  assert.deepEqual(h.snapshots, [
    materializeMatch(moved),
    materializeMatch(replied),
  ]);
  assert.deepEqual(
    play.mock.calls.map((call) => call.arguments[0]),
    [...white.flatMovesString.split("-"), black.flatMovesString],
  );
  assert.equal(h.reads.length, 0);
  h.channel.stop();
});

test("a lost ordered append is repaired over HTTP before applying buffered actions", async () => {
  const repair = deferred();
  const h = harness({
    initialSnapshot: materializeMatch(start),
    readMatches: () => repair.promise,
  });
  await h.tick();
  const socket = required(h.sockets[0]);
  socket.receive(welcome);
  socket.receive(orderedStep(3));
  await h.tick(1000);
  assert.equal(h.reads.length, 1);
  assert.deepEqual(h.snapshots, []);
  repair.resolve({ ok: true, snapshot: materializeMatch(moved) });
  await h.tick(2000);
  assert.deepEqual(h.snapshots, [materializeMatch(replied)]);
  assert.equal(h.reads.length, 1);
  h.channel.stop();
});

for (const fault of ["turn", "checkpoint", "input"]) {
  test(`an incorrect ordered ${fault} can be repaired at the same revision without exposing the bad delta`, async () => {
    const repair = deferred();
    const h = harness({
      initialSnapshot: materializeMatch(start),
      readMatches: () => repair.promise,
    });
    await h.tick();
    const socket = required(h.sockets[0]);
    socket.receive(welcome);
    const broken = orderedStep();
    if (fault === "turn") broken.append = whiteTurn.slice(0, -1);
    if (fault === "checkpoint") broken.checkpoint = start.checkpoint.white;
    if (fault === "input") broken.append = "z";
    socket.receive(broken);
    await h.tick();
    assert.equal(h.reads.length, 1);
    assert.deepEqual(h.snapshots, []);
    repair.resolve({ ok: true, snapshot: materializeMatch(moved) });
    await h.tick();
    assert.deepEqual(h.snapshots, [materializeMatch(moved)]);
    socket.receive(orderedStep(3));
    await h.tick(2000);
    assert.deepEqual(h.snapshots, [
      materializeMatch(moved),
      materializeMatch(replied),
    ]);
    assert.equal(h.reads.length, 1);
    h.channel.stop();
  });
}

test("an invalid buffered checkpoint stops replay until a full snapshot replaces the bad delta", async () => {
  const repair = deferred();
  const h = harness({
    initialSnapshot: materializeMatch(start),
    readMatches: () => repair.promise,
  });
  await h.tick();
  const socket = required(h.sockets[0]);
  socket.receive(welcome);
  socket.receive({ ...orderedStep(3), checkpoint: start.checkpoint.black });
  await h.tick();
  repair.resolve({ ok: true, snapshot: materializeMatch(moved) });
  await h.tick();
  assert.deepEqual(h.snapshots, []);
  socket.receive({ ...welcome, snapshot: replied });
  await h.tick(2000);
  assert.deepEqual(h.snapshots, [materializeMatch(replied)]);
  assert.equal(h.reads.length, 1);
  h.channel.stop();
});

test("an ordered same-revision upgrade fills only missing seats and preserves accepted metadata", async () => {
  const pending = deferred();
  const h = harness({
    initialSnapshot: { ...opening, guestMatch: null },
    readMatches: () => pending.promise,
  });
  await h.tick();
  const socket = required(h.sockets[0]);
  socket.receive({ ...welcome, snapshot: { ...moved, revision: 1 } });
  assert.deepEqual(h.snapshots, []);
  socket.receive({
    ...welcome,
    snapshot: {
      ...start,
      hostMatch: {
        ...start.hostMatch,
        version: 1,
        emojiId: 2,
        aura: "rainbow",
      },
    },
  });
  socket.receive(orderedStep());
  assert.deepEqual(h.snapshots, [
    materializeMatch(start),
    materializeMatch(moved),
  ]);
  h.channel.stop();
  pending.resolve(response());
});

const badFull = { ...moved, actions: whiteTurn.slice(0, -1) };
const surrender = roundWire(
  {
    ...opening,
    revision: 2,
    hostMatch: { ...white, version: 2, status: "surrendered" },
  },
  whiteTurn,
  { winner: "black", reason: "surrender" },
);

test("an unverified bootstrap cannot seed a delta or exclude a corrected welcome", async () => {
  const pending = deferred();
  const h = harness({
    initialSnapshot: materializeMatch(badFull),
    readMatches: () => pending.promise,
  });
  await h.tick();
  assert.equal(h.reads.length, 1);
  const socket = required(h.sockets[0]);
  socket.receive({ ...welcome, snapshot: moved });
  socket.receive(orderedStep(3));
  pending.resolve({ ok: true, snapshot: materializeMatch(badFull) });
  await h.tick(2000);
  assert.deepEqual(h.snapshots, [
    materializeMatch(moved),
    materializeMatch(replied),
  ]);
  assert.equal(h.reads.length, 1);
  h.channel.stop();
});

test("repeated malformed full reads back off and a corrected same-revision socket replaces them", async () => {
  const h = harness({
    initialSnapshot: materializeMatch(start),
    readMatches: async () => ({
      ok: true,
      snapshot: materializeMatch(badFull),
    }),
  });
  await h.tick();
  const socket = required(h.sockets[0]);
  socket.receive({ ...welcome, snapshot: badFull });
  await h.tick(2000);
  assert.equal(h.reads.length, 2);
  assert.ok(h.channel.retryDelayMs > 0);
  assert.deepEqual(h.snapshots, []);
  socket.receive({ ...welcome, snapshot: moved });
  socket.receive({ ...welcome, snapshot: badFull });
  await h.tick(7000);
  assert.deepEqual(h.snapshots, [materializeMatch(moved)]);
  assert.equal(h.reads.length, 2);
  h.channel.stop();
});

test("manual repair can settle a disputed ending after repeated invalid reads", async () => {
  const invalid = { ...surrender, actions: badFull.actions };
  let waiting = true;
  let reply = invalid;
  const h = harness({
    initialSnapshot: materializeMatch(start),
    awaitingCorrection: () => waiting,
    readMatches: async () => ({ ok: true, snapshot: materializeMatch(reply) }),
    onSnapshot: () => {
      waiting = false;
    },
  });
  await h.tick();
  const socket = required(h.sockets[0]);
  socket.receive({ ...welcome, snapshot: invalid });
  await h.tick(1000);
  assert.equal(h.reads.length, 2);
  assert.equal(h.channel.repairStalled, true);
  reply = moved;
  h.channel.retryRepair();
  await h.tick();
  assert.equal(h.reads.length, 3);
  assert.equal(h.channel.repairStalled, true);
  assert.deepEqual(h.snapshots, []);
  reply = surrender;
  h.channel.retryRepair();
  await h.tick(5000);
  assert.deepEqual(h.snapshots, [materializeMatch(surrender)]);
  assert.equal(h.reads.length, 4);
  assert.equal(h.channel.repairStalled, false);
  h.channel.stop();
});

test("an active copy cannot displace a disputed ending at the revision being repaired", async () => {
  const pending = deferred();
  const h = harness({
    initialSnapshot: materializeMatch(start),
    readMatches: () => pending.promise,
  });
  await h.tick();
  const socket = required(h.sockets[0]);
  socket.receive({
    ...welcome,
    snapshot: { ...surrender, actions: badFull.actions },
  });
  await h.tick();
  socket.receive({ ...welcome, snapshot: moved });
  socket.receive(orderedStep());
  assert.deepEqual(h.snapshots, []);
  pending.resolve({ ok: true, snapshot: materializeMatch(surrender) });
  await h.tick(2000);
  assert.deepEqual(h.snapshots, [materializeMatch(surrender)]);
  assert.equal(h.reads.length, 1);
  h.channel.stop();
});

test("a bad HTTP base cannot release a buffered append before a verified replacement", async () => {
  const h = harness({
    initialSnapshot: materializeMatch(start),
    readMatches: async () => ({
      ok: true,
      snapshot: materializeMatch(badFull),
    }),
  });
  await h.tick();
  const socket = required(h.sockets[0]);
  socket.receive(welcome);
  socket.receive(orderedStep(3));
  await h.tick();
  assert.deepEqual(h.snapshots, []);
  socket.receive({ ...welcome, snapshot: moved });
  await h.tick(2000);
  assert.deepEqual(h.snapshots, [materializeMatch(replied)]);
  assert.equal(h.reads.length, 1);
  h.channel.stop();
});

test("an invalid buffered actor or offset holds the trusted base and target revision", async () => {
  for (const change of [{ playerId: "host" }, { from: 0 }]) {
    const repair = deferred();
    const rejected = /** @type {unknown[]} */ ([]);
    const h = harness({
      initialSnapshot: materializeMatch(start),
      readMatches: () => repair.promise,
      sync: new LiveRoundSync({
        onWait: (wait) => {
          if (wait.kind === "history")
            rejected.push([wait.source, wait.revision]);
        },
      }),
    });
    await h.tick();
    const socket = required(h.sockets[0]);
    socket.receive(welcome);
    socket.receive({ ...orderedStep(3), ...change });
    await h.tick();
    repair.resolve({ ok: true, snapshot: materializeMatch(moved) });
    await h.tick();
    assert.deepEqual(rejected, [
      [materializeMatch(start), 3],
      [materializeMatch(moved), 3],
    ]);
    assert.deepEqual(h.snapshots, []);
    socket.receive({ ...welcome, snapshot: replied });
    assert.deepEqual(h.snapshots, [materializeMatch(replied)]);
    h.channel.stop();
  }
});

for (const kind of [
  "snapshot",
  "delta",
  "buffered delta",
  "legacy offset",
  "gap",
])
  test(`an invalid legacy read leaves the revision open for correction after a ${kind}`, async () => {
    const repair = deferred();
    const h = harness({
      initialSnapshot: materializeMatch(start),
      readMatches: () => repair.promise,
    });
    await h.tick();
    const socket = required(h.sockets[0]);
    socket.receive(welcome);
    if (kind === "buffered delta") socket.receive(orderedStep(3));
    if (kind === "gap") socket.receive(hint(2));
    else if (kind === "legacy offset")
      socket.receive({ ...delta(), host: { ...delta().host, from: 1 } });
    else
      socket.receive(
        kind === "snapshot"
          ? { ...welcome, snapshot: badFull }
          : { ...orderedStep(), append: badFull.actions },
      );
    await h.tick();
    repair.resolve(
      response(2, {
        ...opening,
        revision: 2,
        hostMatch: { ...white, fen: start.checkpoint.white },
      }),
    );
    await h.tick();
    assert.deepEqual(h.snapshots, []);
    socket.receive({ ...welcome, snapshot: moved });
    await h.tick(2000);
    assert.deepEqual(h.snapshots, [
      materializeMatch(kind === "buffered delta" ? replied : moved),
    ]);
    h.channel.stop();
  });

for (const receipt of [
  "partial legacy",
  "disputed ordered",
  "inconsistent legacy",
]) {
  test(`newer active data cannot displace a disputed ending (${receipt})`, async () => {
    const repair = deferred();
    const h = harness({
      initialSnapshot: materializeMatch(start),
      readMatches: () => repair.promise,
    });
    await h.tick();
    const socket = required(h.sockets[0]);
    socket.receive({
      ...welcome,
      snapshot:
        receipt === "disputed ordered"
          ? { ...surrender, actions: badFull.actions }
          : badFull,
    });
    await h.tick();
    if (receipt !== "disputed ordered")
      socket.receive(
        frame(2, {
          hostMatch: { ...white, status: "surrendered" },
          guestMatch:
            receipt === "partial legacy"
              ? null
              : match("black", { fen: black.fen }),
        }),
      );
    socket.receive({ ...welcome, snapshot: { ...moved, revision: 3 } });
    assert.deepEqual(h.snapshots, []);
    const final = materializeMatch({ ...surrender, revision: 3 });
    repair.resolve({ ok: true, snapshot: final });
    await h.tick(2000);
    assert.deepEqual(h.snapshots, [final]);
    assert.equal(h.reads.length, 1);
    h.channel.stop();
  });
}
for (const gap of ["hint", "rejected snapshot"]) {
  test(`an ending inside a gap survives a newer ${gap} until a verified result arrives`, async () => {
    const repair = deferred();
    const sync = new LiveRoundSync();
    const h = harness({
      sync,
      initialSnapshot: materializeMatch(start),
      readMatches: () => repair.promise,
    });
    await h.tick();
    const socket = required(h.sockets[0]);
    socket.receive(welcome);
    const hinted = gap === "hint";
    socket.receive(
      hinted ? hint(3) : { ...welcome, snapshot: { ...badFull, revision: 3 } },
    );
    await h.tick();
    socket.receive(
      hinted
        ? { ...welcome, snapshot: surrender }
        : frame(2, {
            hostMatch: { ...white, status: "surrendered" },
            guestMatch: null,
          }),
    );
    socket.receive({ ...welcome, snapshot: { ...moved, revision: 3 } });
    assert.equal(sync.awaitingResult, true);
    assert.deepEqual(h.snapshots, []);
    const final = materializeMatch({ ...surrender, revision: 3 });
    repair.resolve({ ok: true, snapshot: final });
    await h.tick(2000);
    assert.deepEqual(h.snapshots, [final]);
    assert.equal(h.reads.length, 1);
    h.channel.stop();
  });
}

test("an unverified score still permits newer verified play", async () => {
  const pending = deferred();
  const h = harness({
    initialSnapshot: materializeMatch(start),
    readMatches: () => pending.promise,
  });
  await h.tick();
  const socket = required(h.sockets[0]);
  socket.receive({
    ...welcome,
    snapshot: { ...moved, result: { reason: "score", winner: "white" } },
  });
  await h.tick();
  socket.receive({ ...welcome, snapshot: moved });
  assert.deepEqual(h.snapshots, []);
  socket.receive({ ...welcome, snapshot: replied });
  assert.deepEqual(h.snapshots, [materializeMatch(replied)]);
  h.channel.stop();
  pending.resolve(response());
});
