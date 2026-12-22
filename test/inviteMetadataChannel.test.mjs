import { createTimerHandle } from "./fixtures/timerHandle.mjs";
import { required } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";
import { INVITE_METADATA_MAX_MESSAGE_BYTES } from "@mons/shared/invite-metadata";

registerTypeScriptTestHooks();

const { InviteMetadataChannel } =
  await import("../src/connection/inviteMetadataChannel.ts");
const { InviteMetadataApiError } =
  await import("../src/services/inviteMetadataApi.ts");
/** @param {number} [revision] @param {Partial<import("@mons/shared/invite-metadata").InviteMetadataSnapshot>} [changes] @returns {import("@mons/shared/invite-metadata").InviteMetadataSnapshot} */
const snapshot = (revision = 1, changes = {}) => ({
  inviteId: "invite",
  revision,
  hostId: "host",
  guestId: null,
  hostColor: "white",
  hostRematches: { state: "open", indices: [] },
  guestRematches: { state: "open", indices: [] },
  automatchStateHint: null,
  eventId: null,
  eventOwned: false,
  ...changes,
});
/** @param {number} [revision] @param {Partial<import("@mons/shared/invite-metadata").InviteMetadataSnapshot>} [changes] @param {Partial<import("@mons/shared/invite-metadata").InviteMetadataViewer>} [viewer] @returns {import("@mons/shared/invite-metadata").ReadInviteMetadataResponse} */
const response = (revision = 1, changes = {}, viewer = {}) => ({
  ok: true,
  snapshot: snapshot(revision, changes),
  viewer: {
    role: "host",
    actorUid: "host",
    automatchOperationId: null,
    ...viewer,
  },
});
const frame = (revision = 1, changes = {}) => ({
  schemaVersion: 1,
  type: "snapshot",
  snapshot: snapshot(revision, changes),
});
const flush = () => new Promise((resolve) => setImmediate(resolve));
/**
 * @template [T=import("@mons/shared/invite-metadata").ReadInviteMetadataResponse]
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
/** @param {Partial<Pick<ConstructorParameters<typeof InviteMetadataChannel>[0], "initialSnapshot" | "getProtocols" | "readMetadata" | "onSnapshot" | "needsHttpRefresh">> & {online?: boolean; visible?: boolean; createError?: boolean; paired?: boolean; wakeOnSubscribe?: boolean}} [options] */
function harness({
  initialSnapshot,
  needsHttpRefresh,
  getProtocols,
  readMetadata = async () => response(),
  createError = false,
  wakeOnSubscribe = false,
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
   * @type {{ snapshot: import("@mons/shared/invite-metadata").InviteMetadataSnapshot; viewer: import("@mons/shared/invite-metadata").InviteMetadataViewer | undefined; }[]}
   */
  const snapshots = [];
  /** @type {Array<InstanceType<typeof InviteMetadataApiError>>} */
  const errors = [];
  /**
   * @type {{ now: number; signal: AbortSignal; }[]}
   */
  const reads = [];
  const channel = new InviteMetadataChannel({
    inviteId: "invite",
    ...(initialSnapshot === undefined ? {} : { initialSnapshot }),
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
    ...(needsHttpRefresh && { needsHttpRefresh }),
    readMetadata(signal) {
      reads.push({ now, signal });
      return readMetadata(signal);
    },
    isActive: () => active,
    isOnline: () => online,
    isVisible: () => visible,
    addWakeListener(listener) {
      wake = listener;
      if (wakeOnSubscribe) listener();
      return () => {
        wake = null;
      };
    },
    onSnapshot(value, viewer) {
      snapshots.push({ snapshot: value, viewer });
      onSnapshot?.(value, viewer);
    },
    onError: (error) => {
      assert.ok(error instanceof InviteMetadataApiError);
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

test("starts pending-lobby HTTP and metadata sockets asynchronously and delivers equal-revision viewers", async () => {
  const h = harness();
  assert.equal(h.reads.length, 0);
  assert.equal(h.snapshots.length, 0);
  await h.tick();
  assert.equal(h.reads.length, 1);
  assert.deepEqual(required(h.sockets[0]).protocols, [
    "mons-invite-metadata-v1",
    "mons-data-v1",
  ]);
  assert.equal(
    required(h.sockets[0]).url,
    "wss://api.mons.link/invites/invite/metadata/socket",
  );
  required(h.sockets[0]).receive(frame());
  assert.equal(h.snapshots.length, 1);
  h.channel.requestRefresh();
  await flush();
  assert.equal(h.snapshots.length, 2);
  assert.deepEqual(required(h.snapshots[1]).viewer, response().viewer);
  await h.tick(5_000);
  assert.equal(h.reads.length, 2);
  h.channel.stop();
});

test("a synchronous wake on subscription leaves startup and later refreshes intact", async () => {
  for (const seed of [{}, { initialSnapshot: snapshot() }]) {
    const h = harness({ ...seed, wakeOnSubscribe: true });
    const initialReads = seed.initialSnapshot ? 0 : 1;
    await h.tick();
    assert.equal(h.sockets.length, 1);
    assert.equal(h.reads.length, initialReads);
    required(h.sockets[0]).receive(frame());
    h.wake();
    await h.tick();
    assert.equal(h.sockets.length, 1);
    assert.equal(h.reads.length, initialReads + 1);
    h.channel.stop();
    assert.equal(h.timers.size, 0);
    assert.equal(h.listenerCount(), 0);
  }
});

test("bootstrap metadata seeds its revision without a duplicate read or callback", async () => {
  const h = harness({ initialSnapshot: snapshot(3) });
  await h.tick();
  assert.equal(h.reads.length, 0);
  assert.equal(h.snapshots.length, 0);
  required(h.sockets[0]).receive(frame(2));
  required(h.sockets[0]).receive(frame(3));
  await h.tick(5_000);
  assert.equal(h.reads.length, 0);
  assert.equal(h.snapshots.length, 0);
  required(h.sockets[0]).receive(frame(4));
  assert.equal(required(h.snapshots[0]).snapshot.revision, 4);
  h.channel.stop();
});

test("seeded metadata refreshes when the socket stays silent or the page wakes", async () => {
  const h = harness({ initialSnapshot: snapshot() });
  await h.tick(4_999);
  assert.equal(h.reads.length, 0);
  await h.tick(1);
  assert.equal(h.reads.length, 1);
  required(h.sockets[0]).receive(frame());
  h.wake();
  await flush();
  assert.equal(h.reads.length, 2);
  h.channel.stop();
});

test("a pending switch survives a duplicate frame and a failed refresh on a healthy socket", async () => {
  let switching = false;
  let reads = 0;
  const h = harness({
    initialSnapshot: snapshot(),
    needsHttpRefresh: () => switching,
    readMetadata: async () => {
      if (++reads === 1) throw new InviteMetadataApiError("http-503", 503);
      return response();
    },
    onSnapshot: () => {
      switching = false;
    },
  });
  await h.tick();
  required(h.sockets[0]).receive(frame());
  switching = true;
  h.channel.scheduleRefresh(7_000);
  required(h.sockets[0]).receive(frame());
  h.wake();
  await h.tick(6_999);
  assert.equal(h.reads.length, 0);
  await h.tick(1);
  assert.equal(h.reads.length, 1);
  await h.tick(5_000);
  assert.equal(h.reads.length, 2);
  assert.deepEqual(required(h.snapshots[0]).viewer, response().viewer);
  await h.tick(5_000);
  assert.equal(h.reads.length, 2);
  h.channel.scheduleRefresh();
  h.channel.stop();
  await h.tick(5_000);
  assert.equal(h.reads.length, 2);
});

test("coalesces reads while retaining a refresh requested during a read", async () => {
  const first = deferred();
  const second = deferred();
  let calls = 0;
  const h = harness({
    readMetadata: () => (++calls === 1 ? first.promise : second.promise),
  });
  await h.tick();
  for (let i = 0; i < 10; i++) h.channel.requestRefresh();
  assert.equal(calls, 1);
  first.resolve(response());
  await flush();
  assert.equal(calls, 2);
  second.resolve(response(2, { guestId: "guest" }));
  await flush();
  assert.equal(required(h.snapshots.at(-1)).snapshot.guestId, "guest");
  assert.equal(calls, 2);
  h.channel.stop();
});

test("drops stale HTTP and socket snapshots while preserving newer full metadata", async () => {
  const read = deferred();
  const h = harness({ readMetadata: () => read.promise });
  await h.tick();
  required(h.sockets[0]).receive(
    frame(3, {
      guestId: "guest",
      hostRematches: { state: "open", indices: [1, 2] },
      guestRematches: { state: "open", indices: [1, 2] },
    }),
  );
  read.resolve(response(2));
  await flush();
  required(h.sockets[0]).receive(frame(1));
  assert.equal(h.snapshots.length, 1);
  assert.equal(required(h.snapshots[0]).snapshot.revision, 3);
  assert.equal(h.errors.length, 0);
  h.channel.stop();
});

test("fallback reads every five seconds only until a valid socket snapshot", async () => {
  const h = harness();
  await h.tick(5_000);
  assert.deepEqual(
    h.reads.map((read) => read.now),
    [0, 5_000],
  );
  required(h.sockets[0]).receive(frame(2));
  await h.tick(10_000);
  assert.equal(h.reads.length, 2);
  required(h.sockets[0]).fail();
  await flush();
  assert.equal(h.reads.length, 3);
  await h.tick(500);
  required(h.sockets[1]).receive(frame(2));
  await h.tick(5_000);
  assert.equal(h.reads.length, 3);
  h.channel.stop();
});

test("backs off failing HTTP reads through 5/10/20/30 seconds despite faster socket retries", async () => {
  const h = harness({
    createError: true,
    readMetadata: async () => {
      throw new InviteMetadataApiError("http-503", 503);
    },
  });
  await h.tick(65_000);
  assert.deepEqual(
    h.reads.map((read) => read.now),
    [0, 5_000, 15_000, 35_000, 65_000],
  );
  assert.ok(h.errors.some((error) => error.code === "http-503"));
  h.channel.stop();
});

test("honors Retry-After across wake and reconnect then resumes ordinary recovery", async () => {
  let calls = 0;
  const h = harness({
    createError: true,
    readMetadata: async () => {
      if (++calls === 1)
        throw new InviteMetadataApiError("http-429", 429, 60_000);
      return response(2);
    },
  });
  await h.tick(5_000);
  h.wake();
  h.channel.requestRefresh();
  await h.tick(54_999);
  assert.equal(h.reads.length, 1);
  await h.tick(1);
  assert.equal(h.reads.length, 2);
  assert.equal(required(h.snapshots[0]).snapshot.revision, 2);
  h.channel.stop();
});

for (const failure of [
  null,
  new InviteMetadataApiError("http-503", 503),
  new InviteMetadataApiError("http-429", 429, 75_000),
]) {
  test(`a pending metadata read returning ${failure?.code ?? "success"} preserves the longest rematch retry deadline`, async () => {
    const pending = deferred();
    let reads = 0;
    let delayAtDelivery = 0;
    const h = harness({
      needsHttpRefresh: () => true,
      readMetadata: () =>
        ++reads === 1 ? pending.promise : Promise.resolve(response(2)),
      onSnapshot: () => {
        delayAtDelivery = h.channel.retryDelayMs;
      },
    });
    await h.tick();
    assert.equal(h.reads.length, 1);
    h.channel.scheduleRefresh(60_000);
    await h.tick(1_000);
    h.wake();
    if (failure) pending.reject(failure);
    else pending.resolve(response());
    await h.tick();
    const remaining = Math.max(59_000, failure?.retryAfterMs ?? 0);
    assert.equal(h.channel.retryDelayMs, remaining);
    assert.equal(h.snapshots.length, failure ? 0 : 1);
    if (failure) assert.equal(h.errors[0], failure);
    else assert.equal(delayAtDelivery, remaining);
    await h.tick(remaining - 1);
    assert.equal(h.reads.length, 1);
    await h.tick(1);
    assert.equal(h.reads.length, 2);
    assert.equal(h.channel.retryDelayMs, 0);
    assert.equal(required(h.snapshots.at(-1)).snapshot.revision, 2);
    h.channel.stop();
  });
}

test("hidden and offline pages suspend fallback and wake refreshes even a healthy socket", async () => {
  const h = harness();
  await h.tick();
  required(h.sockets[0]).receive(frame());
  h.wake();
  await flush();
  assert.equal(h.reads.length, 2);
  h.setVisible(false);
  h.wake();
  required(h.sockets[0]).fail();
  await flush();
  const before = h.reads.length;
  await h.tick(35_000);
  assert.equal(h.reads.length, before);
  h.setOnline(false);
  h.wake();
  assert.equal(h.timers.size, 0);
  await h.tick(30_000);
  assert.equal(h.reads.length, before);
  h.setOnline(true);
  h.setVisible(true);
  h.wake();
  await h.tick();
  assert.equal(h.reads.length, before + 1);
  h.channel.stop();
});

test("reconnects with refreshed auth and bounds token acquisition plus initial snapshot to ten seconds", async () => {
  /** @type {PromiseWithResolvers<string[]>} */
  const first = deferred();
  /** @type {Array<boolean>} */
  const refreshes = [];
  const h = harness({
    getProtocols: (force) => {
      refreshes.push(force);
      return refreshes.length === 1
        ? first.promise
        : Promise.resolve([
            "mons-invite-metadata-v1",
            "bearer.fresh.payload.signature",
            "mons-data-v1",
          ]);
    },
  });
  await h.tick(10_000);
  assert.equal(h.sockets.length, 0);
  await h.tick(500);
  assert.deepEqual(refreshes, [false, true]);
  assert.equal(h.sockets.length, 1);
  first.resolve([
    "mons-invite-metadata-v1",
    "bearer.stale.payload.signature",
    "mons-data-v1",
  ]);
  await flush();
  assert.equal(h.sockets.length, 1);
  required(h.sockets[0]).receive(frame());
  assert.equal(
    h.errors.filter((error) => error.code === "metadata-channel-unavailable")
      .length,
    1,
  );
  h.channel.stop();
});

test("heartbeats ping every thirty seconds, require pong within ten and recover with HTTP", async () => {
  const h = harness();
  await h.tick();
  const socket = h.sockets[0];
  required(socket).receive(frame());
  await h.tick(30_000);
  assert.deepEqual(required(socket).sent, ["ping"]);
  required(socket).receive("pong");
  await h.tick(30_000);
  assert.deepEqual(required(socket).sent, ["ping", "ping"]);
  required(socket).receive(frame(2));
  await h.tick(10_000);
  assert.equal(required(socket).closes, 1);
  assert.equal(h.reads.length, 2);
  h.channel.stop();
});

test("rejects a first snapshot received after its deadline before delayed timeout callbacks", async () => {
  const h = harness({ readMetadata: () => new Promise(() => {}) });
  await h.tick();
  h.elapseWithoutTimers(10_000);
  required(h.sockets[0]).receive(frame());
  assert.equal(h.snapshots.length, 0);
  assert.equal(required(h.sockets[0]).closes, 1);
  assert.equal(required(h.errors[0]).code, "metadata-channel-unavailable");
  h.channel.stop();
});

test("rejects malformed, oversized, foreign and caller-specific frames without exposing native errors", async () => {
  for (const bad of [
    "bad json",
    "x".repeat(INVITE_METADATA_MAX_MESSAGE_BYTES + 1),
    frame(1, { inviteId: "other" }),
    { ...frame(), viewer: response().viewer },
    { ...frame(), schemaVersion: 2 },
  ]) {
    const h = harness({ readMetadata: () => new Promise(() => {}) });
    await h.tick();
    required(h.sockets[0]).receive(bad);
    assert.equal(h.snapshots.length, 0);
    assert.equal(required(h.sockets[0]).closes, 1);
    assert.equal(required(h.errors[0]).message, "metadata-channel-unavailable");
    h.channel.stop();
  }
  const h = harness({
    getProtocols: () => Promise.reject(new Error("secret-bearer-token")),
  });
  await h.tick();
  assert.equal(required(h.errors[0]).message, "metadata-channel-unavailable");
  h.channel.stop();
});

test("context replacement or stop releases requests, callbacks, sockets, timers and listeners", async () => {
  for (const invalidate of [
    (/** @type {ReturnType<typeof harness>} */ h) => h.channel.stop(),
    (/** @type {ReturnType<typeof harness>} */ h) => h.setActive(false),
  ]) {
    const request = deferred();
    const h = harness({ readMetadata: () => request.promise });
    await h.tick();
    const socket = h.sockets[0];
    const lateMessage = required(socket).onmessage;
    const lateClose = required(socket).onclose;
    invalidate(h);
    required(lateMessage)({ data: JSON.stringify(frame()) });
    required(lateClose)();
    request.resolve(response());
    await flush();
    assert.equal(h.snapshots.length, 0);
    assert.equal(h.errors.length, 0);
    h.channel.stop();
    h.channel.stop();
    assert.equal(required(h.reads[0]).signal.aborted, true);
    assert.equal(h.timers.size, 0);
    assert.equal(h.listenerCount(), 0);
    assert.equal(required(socket).closes, 1);
    assert.equal(required(socket).onmessage, null);
  }
});

test("synchronous navigation during a snapshot callback cannot restart timers or apply late HTTP", async () => {
  const request = deferred();
  /** @type {ReturnType<typeof harness> | undefined} */
  let h;
  h = harness({
    readMetadata: () => request.promise,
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
