import { createTimerHandle } from "./fixtures/timerHandle.mjs";
import { required } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";
import { MATCH_SYNC_MAX_MESSAGE_BYTES } from "@mons/shared/match-sync";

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
/** @param {Partial<Pick<ConstructorParameters<typeof MatchSyncChannel>[0], "initialSnapshot" | "getProtocols" | "requiredPlayerIds" | "readMatches" | "onSnapshot">> & {online?: boolean; visible?: boolean; createError?: boolean; paired?: boolean}} [options] */
function harness({
  initialSnapshot,
  getProtocols,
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
    matchId: "invite",
    requiredPlayerIds,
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
    onSnapshot(value) {
      snapshots.push(value);
      onSnapshot?.(value);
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

test("recovers a lost final update or a mismatched append from a full read", async () => {
  for (const update of [
    hint(),
    { ...delta(), host: { ...delta().host, playerId: "other" } },
    { ...delta(), host: { ...delta().host, from: 1 } },
  ]) {
    const repair = deferred();
    const h = harness({
      initialSnapshot: snapshot(),
      readMatches: () => repair.promise,
    });
    await h.tick();
    const socket = required(h.sockets[0]);
    socket.receive(frame());
    socket.receive(update);
    await h.tick();
    assert.deepEqual(h.snapshots, []);
    assert.equal(h.reads.length, 1);
    repair.resolve(response(2));
    await h.tick(5_000);
    assert.deepEqual(h.snapshots, [snapshot(2)]);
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
  const h = await gapHarness();
  h.socket.receive({ ...move(4), host: { ...move(4).host, from: 0 } });
  h.socket.receive(move(5));
  required(h.repairs[0]).resolve(response(2, { hostMatch: hostAt(2) }));
  await h.tick();
  assert.deepEqual(h.snapshots, []);
  h.socket.receive(frame(4, { hostMatch: hostAt(4) }));
  await h.tick(2_000);
  assert.deepEqual(h.snapshots, [snapshot(5, { hostMatch: hostAt(5) })]);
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
