import { compactMove, isSocketMoveCommand } from "@mons/shared/game-sessions";
import assert from "node:assert/strict";
import test from "node:test";
import { APPLICATION_DATA_SOCKET_PROTOCOL } from "@mons/shared/data-contract";
import { canonicalMatch, required } from "./fixtures/canonicalData.mjs";
import { createTimerHandle } from "./fixtures/timerHandle.mjs";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";

registerTypeScriptTestHooks();

const { GameSocket } = await import("../src/connection/gameSocket.ts");
const { MoveDelivery } = await import("../src/connection/moveDelivery.ts");
const { submitMoveViaApi } = await import("../src/services/gameplayApi.ts");
const { InviteWagersChannel } =
  await import("../src/connection/inviteWagersChannel.ts");
const { InviteMetadataChannel } =
  await import("../src/connection/inviteMetadataChannel.ts");
const { MatchSyncChannel } =
  await import("../src/connection/matchSyncChannel.ts");
const { InviteReactionChannel } =
  await import("../src/connection/inviteReactionChannel.ts");
const { createGameSocketProtocols, createMatchSyncSocketProtocols } =
  await import("../src/services/matchSyncApi.ts");

const inviteId = "invite";
const matchId = "invite1";
const matches = {
  inviteId,
  matchId,
  revision: 1,
  hostPlayerId: "host",
  guestPlayerId: "guest",
  hostMatch: canonicalMatch({ color: "white" }),
  guestMatch: canonicalMatch({ color: "black", emojiId: 2 }),
};
/** @type {import("@mons/shared/invite-metadata").InviteMetadataSnapshot} */
const metadata = {
  inviteId,
  revision: 1,
  hostId: "host",
  guestId: "guest",
  hostColor: "white",
  hostRematches: { state: "open", indices: [1] },
  guestRematches: { state: "open", indices: [1] },
  automatchStateHint: null,
  eventId: null,
  eventOwned: false,
};
const wagers = { inviteId, revision: 1, wagers: {} };
const reaction = {
  uuid: "00000000-0000-4000-8000-000000000001",
  matchId: inviteId,
  kind: "yo",
  variation: 1,
};
/** @param {...string} actors */
function welcomeFor(...actors) {
  const players = Object.fromEntries(
    actors.map((actorUid) => [
      actorUid,
      {
        actorUid,
        matchId,
        emojiId: actorUid === "host" ? 1 : 2,
        aura: "none",
        revision: 0,
      },
    ]),
  );
  return {
    channel: "reaction",
    message: {
      schemaVersion: 2,
      type: "snapshot",
      reactions: { guest: reaction },
      presentation: { matchId, players },
    },
  };
}
const welcome = welcomeFor("host", "guest");
const update = {
  channel: "reaction",
  message: {
    schemaVersion: 2,
    type: "reaction",
    senderUid: "host",
    reaction: { ...reaction, matchId },
  },
};
/** @param {string} channel @param {unknown} value */
const frame = (channel, value) => ({
  channel,
  message: { schemaVersion: 1, type: "snapshot", snapshot: value },
});
const initial = [
  frame("metadata", metadata),
  frame("matches", matches),
  frame("wagers", wagers),
  welcome,
];

/**
 * @typedef {ConstructorParameters<typeof GameSocket>[0]} Dependencies
 * @typedef {ReturnType<Dependencies["createSocket"]> & {url:string, protocols?:string[] | undefined, closed:boolean, sent:unknown[], receive:(frame: unknown)=>void, fail:()=>void}} TestSocket
 */
function harness({
  uncertain = false,
  authenticated = true,
  paired = true,
  waitingMatch = false,
  tokenLifetimeMs = 90_000,
  stallMatchRead = false,
  stallMatchRenewal = false,
  protocol = "mons-game-v2",
} = {}) {
  let now = 0;
  let active = true;
  let online = true;
  /** @type {Map<ReturnType<typeof createTimerHandle>, {callback:()=>void, at:number}>} */
  const timers = new Map();
  /** @type {Set<()=>void>} */
  const wake = new Set();
  /** @type {TestSocket[]} */
  const sockets = [];
  /** @type {string[]} */
  const deliveries = [];
  /** @type {string[]} */
  const reads = [];
  /** @type {boolean[]} */
  const auth = [];
  /** @type {Omit<Dependencies,"hostId"|"guestId"> & {isVisible:()=>boolean, onError:(error:unknown)=>void}} */
  const shared = {
    inviteId,
    matchId,
    canActAs: (playerId) => playerId === "host",
    createSocket(url, protocols) {
      /** @type {TestSocket} */
      const socket = {
        url,
        protocols,
        protocol: url.endsWith("/live") ? protocol : (protocols?.[0] ?? ""),
        readyState: 1,
        closed: false,
        sent: [],
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send(value) {
          this.sent.push(value);
        },
        close() {
          this.closed = true;
        },
        receive(value) {
          if (this.onmessage)
            Reflect.apply(this.onmessage, this, [
              {
                data: typeof value === "string" ? value : JSON.stringify(value),
              },
            ]);
        },
        fail() {
          if (this.onclose) Reflect.apply(this.onclose, this, []);
        },
      };
      sockets.push(socket);
      return socket;
    },
    getTokenRemainingMs: (token) =>
      token === "header.payload.signature" ? tokenLifetimeMs - now : 90_000,
    isActive: () => active,
    isOnline: () => online,
    isVisible: () => true,
    onError: () => {},
    addWakeListener(listener) {
      wake.add(listener);
      return () => wake.delete(listener);
    },
    setTimer(callback, delayMs) {
      const id = createTimerHandle();
      timers.set(id, { callback, at: now + delayMs });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    random: () => 1,
    now: () => now,
  };
  const matchRenewal = Promise.withResolvers();
  let accessToken = "header.payload.signature";
  /** @param {boolean} force */
  const token = (force) => {
    if (force) accessToken = "renewed.payload.signature";
    return accessToken;
  };
  const game = new GameSocket({
    ...shared,
    hostId: "host",
    guestId: paired ? "guest" : null,
    ...(authenticated
      ? {
          getProtocols: async (force) => {
            auth.push(force);
            return createGameSocketProtocols(token(force));
          },
        }
      : {}),
  });
  const subscribeMatches = (seeded = true) =>
    new MatchSyncChannel({
      ...shared,
      feed: game.feed("matches"),
      ...(authenticated
        ? {
            getProtocols: async (force) => {
              const protocols = createMatchSyncSocketProtocols(token(force));
              if (force && stallMatchRenewal) await matchRenewal.promise;
              return protocols;
            },
          }
        : {}),
      ...(seeded
        ? {
            initialSnapshot: paired
              ? matches
              : { ...matches, guestPlayerId: null, guestMatch: null },
          }
        : {}),
      requiredPlayerIds: () => (paired ? ["host", "guest"] : []),
      onSnapshot: (value) => deliveries.push("matches" + value.revision),
      readMatches: async (signal) => {
        reads.push("matches");
        if (stallMatchRead)
          return new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            }),
          );
        return { ok: true, snapshot: matches };
      },
    });
  const channels = [
    new InviteMetadataChannel({
      ...shared,
      feed: game.feed("metadata"),
      initialSnapshot: paired ? metadata : { ...metadata, guestId: null },
      onSnapshot: (value) => {
        deliveries.push("metadata" + value.revision);
        if (!paired && value.guestId) {
          game.pair(value.guestId);
          paired = true;
          if (!waitingMatch) channels.push(subscribeMatches(false));
        }
      },
      readMetadata: async () => {
        reads.push("metadata");
        return {
          ok: true,
          snapshot: metadata,
          viewer: {
            actorUid: "guest",
            role: "guest",
            automatchOperationId: null,
          },
        };
      },
    }),
    ...(paired || waitingMatch ? [subscribeMatches()] : []),
    new InviteWagersChannel({
      ...shared,
      feed: game.feed("wagers"),
      captureGeneration: () => 7,
      needsHttpRefresh: () => uncertain,
      onSnapshot: (value, delivery) => {
        deliveries.push(
          "wagers" +
            value.revision +
            "-" +
            delivery.source +
            "-" +
            delivery.requestGeneration,
        );
        if (delivery.source === "http") uncertain = false;
      },
      readWagers: async () => {
        reads.push("wagers");
        return { ok: true, snapshot: wagers };
      },
    }),
    new InviteReactionChannel({
      ...shared,
      feed: game.feed("reaction"),
      canConnect: () => paired,
      onInitialSnapshot: () => deliveries.push("initial"),
      onReaction: (_, sender) => deliveries.push(sender),
      onPresentationSnapshot: () => deliveries.push("presentation"),
      onPresentation: () => deliveries.push("appearance-update"),
      onError: () => reads.push("presentation"),
    }),
  ];
  return {
    game,
    sockets,
    channels,
    subscribeMatches,
    deliveries,
    reads,
    auth,
    releaseMatchRenewal: () => matchRenewal.resolve(null),
    async advance(ms = 0) {
      now += ms;
      for (const [id, timer] of timers) {
        if (timer.at > now) continue;
        timers.delete(id);
        timer.callback();
      }
      await new Promise((resolve) => setImmediate(resolve));
    },
    setOnline(value = true) {
      online = value;
      for (const listener of wake) listener();
    },
    stop() {
      active = false;
      for (const channel of channels) channel.stop();
      assert.equal(timers.size, 0);
      assert.equal(wake.size, 0);
      assert.ok(sockets.every((socket) => socket.closed));
    },
  };
}

test("a paired match starts with one socket, no extra reads, and independent revisions", async () => {
  const h = harness();
  await h.advance();
  assert.equal(h.sockets.length, 1);
  const socket = required(h.sockets[0]);
  assert.equal(
    socket.url,
    "wss://api.mons.link/invites/invite/matches/invite1/live",
  );
  assert.deepEqual(socket.protocols, [
    "mons-game-v2",
    "bearer.header.payload.signature",
    APPLICATION_DATA_SOCKET_PROTOCOL,
  ]);
  for (const value of initial) socket.receive(value);
  socket.receive(frame("metadata", { ...metadata, revision: 9 }));
  socket.receive(frame("matches", { ...matches, revision: 2 }));
  socket.receive(frame("wagers", { ...wagers, revision: 3 }));
  socket.receive(frame("wagers", wagers));
  socket.receive(update);
  assert.deepEqual(h.deliveries, [
    "wagers1-socket-7",
    "presentation",
    "initial",
    "metadata9",
    "matches2",
    "wagers3-socket-7",
    "host",
  ]);
  await h.advance(30_000);
  assert.deepEqual(socket.sent, ["ping"]);
  socket.receive("pong");
  assert.deepEqual(h.reads, []);
  required(h.channels[0]).stop();
  assert.equal(socket.closed, false);
  socket.receive(frame("metadata", { ...metadata, revision: 10 }));
  assert.equal(h.deliveries.at(-1), "host");
  h.stop();
});

test("a late match observer takes a fresh shared snapshot without a parallel socket", async () => {
  const h = harness();
  required(h.channels[1]).stop();
  await h.advance();
  const previous = required(h.sockets[0]);
  for (const value of initial) previous.receive(value);
  h.channels.push(h.subscribeMatches());
  assert.equal(previous.closed, true);
  await h.advance();
  const current = required(h.sockets[1]);
  assert.ok(current.url.endsWith("/live"));
  for (const value of initial) current.receive(value);
  previous.receive(frame("matches", { ...matches, revision: 9 }));
  current.receive(frame("matches", { ...matches, revision: 2 }));
  assert.equal(h.deliveries.at(-1), "matches2");
  assert.deepEqual(h.reads, []);
  h.stop();
});

test("an uncertain wager still starts HTTP reconciliation immediately", async () => {
  const h = harness({ uncertain: true });
  await h.advance();
  assert.deepEqual(h.reads, ["wagers"]);
  assert.deepEqual(h.deliveries, ["wagers1-http-7"]);
  h.stop();
});

test("pairing switches pending observers in place and preserves their revisions", async () => {
  const h = harness({ paired: false });
  await h.advance();
  assert.equal(h.sockets.length, 2);
  assert.deepEqual(h.reads, ["wagers"]);
  const legacy = required(
    h.sockets.find((value) => value.url.includes("/metadata/socket")),
  );
  legacy.receive(frame("metadata", { ...metadata, revision: 2 }).message);
  assert.ok(h.sockets.every((socket) => !socket.closed));
  await h.advance();
  const live = required(h.sockets.at(-1));
  assert.ok(live.url.endsWith("/live"));
  for (const value of initial) live.receive(value);
  assert.deepEqual(
    h.sockets.filter((socket) => !socket.closed),
    [live],
  );
  assert.deepEqual(h.deliveries, [
    "wagers1-http-7",
    "metadata2",
    "matches1",
    "presentation",
    "initial",
  ]);
  assert.deepEqual(h.reads, ["wagers"]);
  h.stop();
});

for (const outcome of ["ready", "stalled"]) {
  test(`a waiting host keeps receiving matches during a ${outcome} shared upgrade`, async () => {
    const h = harness({ paired: false, waitingMatch: true });
    await h.advance();
    const old = required(
      h.sockets.find((socket) =>
        socket.url.endsWith("/matches/invite1/socket"),
      ),
    );
    old.receive(
      frame("matches", { ...matches, guestPlayerId: null, guestMatch: null })
        .message,
    );
    const metadataSocket = required(
      h.sockets.find((socket) => socket.url.endsWith("/metadata/socket")),
    );
    metadataSocket.receive(
      frame("metadata", { ...metadata, revision: 2 }).message,
    );
    await h.advance();
    const live = required(h.sockets.at(-1));
    assert.ok(live.url.endsWith("/live"));
    for (const value of initial)
      if (value.channel !== "matches") live.receive(value);
    assert.equal(old.closed, false);
    const stale = required(old.onmessage);
    old.receive(frame("matches", { ...matches, revision: 3 }).message);
    assert.equal(h.deliveries.at(-1), "matches3");
    if (outcome === "ready") {
      live.receive(frame("matches", { ...matches, revision: 2 }));
      assert.equal(old.closed, true);
      Reflect.apply(stale, old, [
        {
          data: JSON.stringify(
            frame("matches", { ...matches, revision: 9 }).message,
          ),
        },
      ]);
      live.receive(frame("matches", { ...matches, revision: 4 }));
      assert.deepEqual(
        h.sockets.filter((socket) => !socket.closed),
        [live],
      );
    } else {
      await h.advance(10_000);
      assert.equal(live.closed, true);
      assert.equal(old.closed, false);
      assert.equal(
        h.sockets.filter((socket) =>
          socket.url.endsWith("/matches/invite1/socket"),
        ).length,
        1,
      );
      assert.ok(!h.reads.includes("matches"));
      old.receive(frame("matches", { ...matches, revision: 4 }).message);
    }
    assert.deepEqual(
      h.deliveries.filter((text) => text.startsWith("matches")),
      ["matches3", "matches4"],
    );
    h.stop();
  });
}

async function hostNearRenewal({ stallMatchRenewal = false } = {}) {
  const h = harness({
    paired: false,
    waitingMatch: true,
    tokenLifetimeMs: 32_000,
    stallMatchRead: true,
    stallMatchRenewal,
  });
  await h.advance();
  const matchSockets = () =>
    h.sockets.filter((s) => s.url.endsWith("/matches/invite1/socket"));
  const old = required(matchSockets()[0]);
  assert.deepEqual(
    old.protocols,
    createMatchSyncSocketProtocols("header.payload.signature"),
  );
  const meta = required(
    h.sockets.find((s) => s.url.endsWith("/metadata/socket")),
  );
  old.receive(
    frame("matches", { ...matches, guestPlayerId: null, guestMatch: null })
      .message,
  );
  meta.receive(frame("metadata", { ...metadata, guestId: null }).message);
  const pair = async () => {
    meta.receive(frame("metadata", { ...metadata, revision: 2 }).message);
    required(h.channels[1]).refresh();
    await h.advance();
  };
  return { h, old, pair, matchSockets };
}

for (const outcome of ["succeeds", "times out"]) {
  test(`a waiting host receives the guest during token renewal when the shared upgrade ${outcome}`, async () => {
    const { h, old, pair, matchSockets } = await hostNearRenewal();
    await h.advance(1_000);
    await pair();
    assert.ok(h.reads.includes("matches"));
    await h.advance(1_000);
    assert.deepEqual(h.auth, [false, true]);
    const live = required(h.sockets.at(-1));
    assert.ok(live.url.endsWith("/live"));
    assert.equal(old.closed, false);
    old.receive(frame("matches", { ...matches, revision: 2 }).message);
    assert.equal(h.deliveries.at(-1), "matches2");
    if (outcome === "succeeds") {
      for (const value of initial) live.receive(value);
      assert.equal(old.closed, true);
      assert.equal(matchSockets().length, 1);
      assert.deepEqual(
        h.sockets.filter((s) => !s.closed),
        [live],
      );
      live.receive(frame("matches", { ...matches, revision: 3 }));
    } else {
      await h.advance(10_000);
      assert.equal(live.closed, true);
      assert.equal(old.closed, true);
      assert.equal(matchSockets().length, 2);
      const renewed = required(matchSockets()[1]);
      assert.deepEqual(
        renewed.protocols,
        createMatchSyncSocketProtocols("renewed.payload.signature"),
      );
      renewed.receive(frame("matches", { ...matches, revision: 3 }).message);
      assert.equal(h.sockets.filter((s) => !s.closed).length, 4);
    }
    assert.deepEqual(
      h.deliveries.filter((item) => item.startsWith("matches")),
      ["matches2", "matches3"],
    );
    h.stop();
  });
}

for (const sharedFirst of [true, false]) {
  test(`pairing during an in-flight match renewal handles the ${sharedFirst ? "shared" : "legacy"} socket winning`, async () => {
    const { h, old, pair, matchSockets } = await hostNearRenewal({
      stallMatchRenewal: true,
    });
    await h.advance(2_000);
    assert.equal(old.closed, true);
    assert.equal(matchSockets().length, 1);
    await pair();
    const live = required(h.sockets.at(-1));
    assert.deepEqual(
      live.protocols,
      createGameSocketProtocols("renewed.payload.signature"),
    );
    if (!sharedFirst) {
      h.releaseMatchRenewal();
      await h.advance();
      const renewed = required(matchSockets()[1]);
      renewed.receive(frame("matches", { ...matches, revision: 2 }).message);
      assert.equal(h.deliveries.at(-1), "matches2");
    }
    for (const value of initial) live.receive(value);
    if (sharedFirst) {
      h.releaseMatchRenewal();
      await h.advance();
    }
    assert.equal(matchSockets().length, sharedFirst ? 1 : 2);
    assert.deepEqual(
      h.sockets.filter((socket) => !socket.closed),
      [live],
    );
    live.receive(frame("matches", { ...matches, revision: 3 }));
    assert.equal(h.deliveries.at(-1), "matches3");
    h.stop();
  });
}

test("an incomplete appearance welcome falls back without publishing partial state", async () => {
  const pending = {
    ...metadata,
    guestRematches: { state: "open", indices: [] },
  };
  const hostOnly = welcomeFor("host");
  const hostMatch = frame("matches", { ...matches, guestMatch: null });
  const guestUpdate = {
    channel: "reaction",
    message: {
      schemaVersion: 2,
      type: "presentation",
      presentation: {
        ...welcome.message.presentation.players.guest,
        revision: 1,
      },
    },
  };
  for (const frames of [
    [...initial.slice(0, 3), welcomeFor()],
    [...initial.slice(0, 3), hostOnly],
    [welcomeFor("guest"), ...initial.slice(0, 3)],
    [frame("metadata", pending), frame("matches", matches), hostOnly],
    [hostOnly, hostMatch, frame("metadata", metadata)],
    [hostOnly, guestUpdate, hostMatch, frame("metadata", metadata)],
  ]) {
    const h = harness();
    await h.advance();
    const live = required(h.sockets[0]);
    for (const value of frames) live.receive(value);
    assert.equal(live.closed, true);
    assert.ok(!h.deliveries.includes("appearance-update"));
    assert.ok(!h.deliveries.includes("presentation"));
    assert.ok(!h.deliveries.includes("initial"));
    await h.advance();
    assert.ok(h.reads.includes("presentation"));
    const legacy = required(
      h.sockets.find((socket) => socket.url.includes("/reactions/socket")),
    );
    legacy.receive(welcome.message);
    assert.deepEqual(h.deliveries.slice(-2), ["presentation", "initial"]);
    h.stop();
  }
});

test("an early one-sided welcome waits for the matching proposal and survives acceptance", async () => {
  const h = harness();
  await h.advance();
  const live = required(h.sockets[0]);
  live.receive(welcomeFor("guest"));
  live.receive(frame("matches", { ...matches, hostMatch: null, revision: 2 }));
  assert.deepEqual(h.deliveries, ["matches2"]);
  live.receive(
    frame("metadata", {
      ...metadata,
      hostRematches: { state: "open", indices: [] },
      revision: 2,
    }),
  );
  assert.deepEqual(h.deliveries, [
    "matches2",
    "metadata2",
    "presentation",
    "initial",
  ]);
  live.receive(frame("wagers", wagers));
  live.receive(frame("matches", { ...matches, revision: 3 }));
  live.receive(frame("metadata", { ...metadata, revision: 3 }));
  await h.advance(30_000);
  assert.deepEqual(live.sent, ["ping"]);
  assert.equal(h.sockets.length, 1);
  assert.ok(!h.reads.includes("presentation"));
  h.stop();
});

test("a selected data epoch instead of the game subprotocol falls back before delivery", async () => {
  const h = harness({ protocol: APPLICATION_DATA_SOCKET_PROTOCOL });
  await h.advance();
  const socket = required(h.sockets[0]);
  socket.receive(welcome);
  assert.equal(socket.closed, true);
  assert.deepEqual(h.deliveries, []);
  await h.advance();
  assert.equal(h.sockets.length, 5);
  h.stop();
});

test("a partial welcome times out and switches all feeds to legacy sockets and HTTP", async () => {
  const h = harness();
  await h.advance();
  const socket = required(h.sockets[0]);
  for (const value of initial.slice(0, 3)) socket.receive(value);
  await h.advance(10_000);
  assert.equal(socket.closed, true);
  assert.deepEqual(
    new Set(h.reads),
    new Set(["matches", "metadata", "wagers", "presentation"]),
  );
  assert.equal(h.sockets.length, 5);
  assert.ok(h.sockets.slice(1).every((value) => !value.url.endsWith("/live")));
  required(
    h.sockets.find((value) => value.url.includes("/wagers/socket")),
  ).receive(frame("wagers", { ...wagers, revision: 5 }).message);
  assert.equal(h.deliveries.at(-1), "wagers5-socket-7");
  h.stop();
});

test("invalid frame targets and reaction ordering close the shared socket before delivery", async () => {
  for (const invalid of [
    frame("matches", { ...matches, matchId: inviteId }),
    frame("matches", { ...matches, hostPlayerId: "other" }),
    frame("metadata", { ...metadata, guestId: "other" }),
    frame("wagers", { ...wagers, inviteId: "other" }),
    {
      ...welcome,
      message: {
        ...welcome.message,
        presentation: { matchId: inviteId, players: {} },
      },
    },
    {
      ...welcome,
      message: { ...welcome.message, reactions: { other: reaction } },
    },
    {
      ...welcome,
      message: {
        ...welcome.message,
        reactions: { host: { ...reaction, matchId: "other" } },
      },
    },
    update,
  ]) {
    const h = harness();
    await h.advance();
    const socket = required(h.sockets[0]);
    socket.receive(invalid);
    assert.equal(socket.closed, true);
    assert.deepEqual(h.deliveries, []);
    h.stop();
  }
});

test("renewal and transient close reconnect once, then use legacy on rejected upgrade", async () => {
  const h = harness();
  await h.advance();
  const socket = required(h.sockets[0]);
  for (const value of initial) socket.receive(value);
  await h.advance(60_000);
  assert.equal(socket.closed, true);
  assert.deepEqual(h.auth, [false, true]);
  const renewed = required(h.sockets[1]);
  for (const value of initial) renewed.receive(value);
  assert.equal(h.deliveries.filter((value) => value === "initial").length, 1);
  assert.ok(h.deliveries.includes("guest"));
  renewed.fail();
  await h.advance(500);
  assert.equal(h.sockets.length, 3);
  required(h.sockets[2]).fail();
  await h.advance();
  assert.equal(h.sockets.length, 7);
  h.stop();
});

test("an anonymous observer reconnects after offline and discards stale frames", async () => {
  const h = harness({ authenticated: false });
  await h.advance();
  const socket = required(h.sockets[0]);
  assert.deepEqual(socket.protocols, [
    "mons-game-v2",
    APPLICATION_DATA_SOCKET_PROTOCOL,
  ]);
  const stale = required(socket.onmessage);
  socket.receive(welcomeFor("guest"));
  assert.deepEqual(h.deliveries, []);
  h.setOnline(false);
  assert.equal(socket.closed, true);
  h.setOnline();
  await h.advance();
  assert.equal(h.sockets.length, 2);
  h.deliveries.length = 0;
  Reflect.apply(stale, socket, [{ data: JSON.stringify(welcome) }]);
  const current = required(h.sockets[1]);
  current.receive(frame("metadata", metadata));
  current.receive(frame("matches", matches));
  assert.deepEqual(h.deliveries, []);
  current.receive(welcome);
  assert.deepEqual(h.deliveries, ["presentation", "initial"]);
  h.stop();
});

test("shared match updates use the same revision recovery as the individual socket", async () => {
  const h = harness();
  await h.advance();
  const socket = required(h.sockets[0]);
  for (const value of initial) socket.receive(value);
  const revision = {
    schemaVersion: 2,
    type: "revision",
    inviteId,
    matchId,
    revision: 2,
  };
  const delta = {
    channel: "matches",
    message: {
      ...revision,
      type: "delta",
      baseRevision: 1,
      host: { playerId: "host", from: 0, append: "a", fen: "later" },
      guest: null,
    },
  };
  socket.receive(delta);
  socket.receive(delta);
  socket.receive({ channel: "matches", message: revision });
  await h.advance();
  assert.deepEqual(h.reads, []);
  assert.equal(h.deliveries.at(-1), "matches2");
  assert.equal(h.deliveries.filter((value) => value === "matches2").length, 1);
  socket.receive({ channel: "matches", message: { ...revision, revision: 3 } });
  await h.advance();
  assert.deepEqual(h.reads, ["matches"]);
  socket.receive(frame("matches", { ...matches, revision: 3 }));
  await h.advance(2_000);
  assert.equal(h.deliveries.at(-1), "matches3");
  assert.deepEqual(h.reads, ["matches"]);
  assert.equal(socket.closed, false);
  h.stop();
});

const makeCommand = () =>
  compactMove(
    {
      inviteId,
      matchId,
      playerId: "host",
      previousFlatMovesString: "",
      flatMovesString: "a",
      fen: "fen-a",
    },
    "start",
  );

test("stopping the shared socket settles moves and rejects late subscribers", async () => {
  const h = harness();
  await h.advance();
  const socket = required(h.sockets[0]);
  for (const value of initial) socket.receive(value);
  const signal = new AbortController().signal;
  const command = await makeCommand();
  const pending = h.game.submitMove(command, signal, 5000);
  assert.equal(socket.sent.length, 1);
  h.game.stop();
  h.game.stop();
  assert.equal(socket.closed, true);
  assert.equal(await pending, null);
  assert.equal(h.game.canSubmitMove(command), false);
  assert.equal(await h.game.submitMove(command, signal, 5000), null);
  h.stop();
  const unexpected = () =>
    assert.fail("Stopped game socket received a listener");
  assert.equal(
    h.game.feed("matches")({
      onAttach: unexpected,
      onMessage: unexpected,
      onReconnect: unexpected,
    }),
    null,
  );
});

test("only a ready authenticated game socket accepts its players' commands and correlates reordered replies", async () => {
  const command = await makeCommand();
  const signal = new AbortController().signal;
  for (const authenticated of [false, true]) {
    const h = harness({ authenticated });
    await h.advance();
    const socket = required(h.sockets[0]);
    const send = (input = command) => h.game.submitMove(input, signal, 5000);
    assert.equal(await send(), null);
    for (const value of initial) socket.receive(value);
    assert.equal(await send({ ...command, playerId: "spectator" }), null);
    assert.equal(await send({ ...command, playerId: "guest" }), null);
    assert.equal(await send({ ...command, matchId: "other" }), null);
    if (!authenticated) {
      assert.equal(await send(), null);
      assert.equal(socket.sent.length, 0);
      h.stop();
      continue;
    }
    const first = send();
    const second = send({
      ...command,
      actions: [...command.actions, ["b", "fen-b"]],
    });
    assert.equal(await send(), null);
    const frames = socket.sent.map((text) => {
      const value = /** @type {unknown} */ (JSON.parse(String(text)));
      assert.ok(isSocketMoveCommand(value));
      return value;
    });
    assert.equal(frames.length, 2);
    assert.deepEqual(required(frames[0]).command, command);
    const a = required(frames[0]).id;
    const b = required(frames[1]).id;
    assert.notEqual(a, b);
    const accepted = {
      ok: true,
      inviteId,
      matchId,
      actorUid: "host",
      outcome: "applied",
    };
    const conflict = {
      ok: false,
      error: "aborted",
      message: "move-chain-conflict",
    };
    socket.receive({ type: "move-result", id: b, result: accepted });
    socket.receive({ type: "move-result", id: b, result: conflict });
    socket.receive({ type: "move-result", id: a, result: conflict });
    assert.deepEqual(await first, conflict);
    assert.deepEqual(await second, accepted);
    h.stop();
  }
});

test("a cumulative socket reply cancels the earlier command before its HTTP fallback", async (t) => {
  const h = harness();
  t.after(() => h.stop());
  await h.advance();
  const socket = required(h.sockets[0]);
  for (const value of initial) socket.receive(value);
  const fallback = t.mock.method(globalThis, "fetch", async () =>
    assert.fail("unexpected HTTP retry"),
  );
  const bothSent = Promise.withResolvers();
  socket.send = (data) => {
    socket.sent.push(data);
    if (socket.sent.length === 2) bothSent.resolve(null);
  };
  const outbox = new MoveDelivery(
    { inviteId, matchId, loginUid: "host", playerId: "host" },
    { fen: "start", flatMovesString: "" },
    {
      storage: { getItem: () => null, setItem() {}, removeItem() {} },
      isAuthorized: () => true,
      isOnline: () => true,
      submit: (request, options) =>
        submitMoveViaApi(request, async () => "token", {
          ...options,
          socket: h.game,
        }),
      read: async () => assert.fail("unexpected snapshot"),
      onError: (error, kind) => {
        if (kind !== "paused") assert.fail(error);
      },
      onRemoteAdvance: () => assert.fail("unexpected advance"),
    },
  );
  t.after(() => outbox.pause());
  outbox.enqueue("a", "next");
  outbox.enqueue("b", "end");
  const confirmed = outbox.flush();
  await bothSent.promise;
  const commands = socket.sent.map((data) => {
    const frame = /** @type {unknown} */ (JSON.parse(String(data)));
    assert.ok(isSocketMoveCommand(frame));
    return frame;
  });
  const cumulative = required(
    commands.find(({ command }) => command.actions.length === 2),
  );
  socket.receive({
    type: "move-result",
    id: cumulative.id,
    result: {
      ok: true,
      inviteId,
      matchId,
      actorUid: "host",
      outcome: "applied",
    },
  });
  await confirmed;
  await h.advance(1500);
  assert.equal(fallback.mock.callCount(), 0);
  assert.equal(outbox.hasPendingMoves, false);
  assert.deepEqual(outbox.latest, { fen: "end", flatMovesString: "a-b" });
});

test("lost replies, cancellation and disconnect release pending commands exactly once", async () => {
  const command = await makeCommand();
  const h = harness();
  await h.advance();
  const socket = required(h.sockets[0]);
  for (const value of initial) socket.receive(value);
  const cancel = new AbortController();
  const signal = new AbortController().signal;
  const timedOut = h.game.submitMove(command, signal, 5000);
  const cancelled = h.game.submitMove(command, cancel.signal, 5000);
  cancel.abort();
  assert.equal(await cancelled, null);
  await h.advance(1500);
  assert.equal(await timedOut, null);
  const disconnected = h.game.submitMove(command, signal, 5000);
  socket.receive({
    type: "move-result",
    id: "1",
    result: {
      ok: true,
      inviteId,
      matchId,
      actorUid: "host",
      outcome: "applied",
    },
  });
  socket.fail();
  assert.equal(await disconnected, null);
  assert.equal(socket.sent.length, 3);
  h.stop();
});
