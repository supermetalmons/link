import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { compactMove } from "@mons/shared/game-sessions";
import { GameSocketHandshake } from "@mons/shared/game-socket";
import { createGameRoom } from "./support/gameRoom.ts";
import { guestId, hostId, inviteId, record } from "./support/gameData.ts";

const live = `matches/${inviteId}/live`;

/** @param {import("node:test").TestContext} t @param {import("./support/gameRoom.ts").GameRoomOptions} [options] */
async function fixture(t, options = {}) {
  const room = createGameRoom({ healthyCoreSockets: true, ...options });
  t.after(room.dispose);
  /** @type {Parameters<import("playwright").BrowserContext["routeWebSocket"]>[1]} */
  let route = () => assert.fail("Missing socket route");
  await room.installSockets({
    async routeWebSocket(_, handler) {
      route = handler;
    },
  });
  /** @param {string} path @param {string} [invite] */
  function open(path, invite = inviteId) {
    /** @type {string[]} */
    const frames = [];
    /** @type {unknown[]} */
    const closeReplies = [];
    let close = () => {};
    /** @type {(data: string) => void} */
    let receive = () => {};
    const ready = route({
      url: () => `wss://api.mons.link/invites/${invite}/${path}`,
      onClose: (handler) => {
        close = () => handler(1000, "leaving");
      },
      onMessage: (handler) => {
        receive = handler;
      },
      send: (value) => frames.push(value.toString()),
      protocols: () => [],
      connectToServer: () => assert.fail("Unexpected server connection"),
      async close(options) {
        closeReplies.push(options);
      },
      async [Symbol.asyncDispose]() {
        await this.close();
      },
    });
    return {
      ready,
      closeReplies,
      close: () => close(),
      /** @param {string} data */
      receive: (data) => receive(data),
      take: () =>
        frames
          .splice(0)
          .map((frame) => (frame === "pong" ? frame : JSON.parse(frame))),
    };
  }
  return {
    ...room.controls({ evaluate: () => assert.fail("Unexpected page access") }),
    open,
    dispose: room.dispose,
  };
}

test("live and legacy subscriptions each receive one copy of their channels", async (t) => {
  const room = await fixture(t);
  const next = room.nextMatchSocket();
  const first = room.open(live);
  const second = room.open(live);
  const legacy = [
    "metadata/socket",
    `matches/${inviteId}/socket`,
    "wagers/socket",
  ].map((path) => room.open(path));
  await Promise.all([
    room.coreSocketsReady,
    next,
    first.ready,
    second.ready,
    ...legacy.map((peer) => peer.ready),
  ]);
  const welcome = first.take();
  assert.deepEqual(
    welcome.map((frame) => frame.channel),
    ["metadata", "matches", "wagers", "reaction"],
  );
  assert.deepEqual(second.take(), welcome);
  assert.deepEqual(
    legacy.map((peer) => peer.take()),
    [[welcome[0].message], [welcome[1].message], []],
  );
  room.publishMetadata({ revision: 2 });
  room.publishMatch({ revision: 3 });
  await room.publishWagers({ revision: 4 });
  const updates = first.take();
  assert.deepEqual(
    updates.map((frame) => [frame.channel, frame.message.snapshot.revision]),
    [
      ["metadata", 2],
      ["matches", 3],
      ["wagers", 4],
    ],
  );
  assert.deepEqual(second.take(), updates);
  assert.deepEqual(
    legacy.map((peer) => peer.take()),
    updates.map((frame) => [frame.message]),
  );
  for (const peer of legacy) peer.close();
  await room.legacyClosed;
  second.close();
  second.close();
  room.publishMatch({ revision: 5 });
  const latest = first.take();
  assert.deepEqual(
    latest.map((frame) => frame.message.snapshot.revision),
    [5],
  );
  for (const peer of [...legacy, second]) {
    assert.deepEqual(peer.take(), []);
    assert.deepEqual(peer.closeReplies, [{ code: 1000, reason: "leaving" }]);
  }
  const returning = room.open(live);
  await returning.ready;
  assert.deepEqual(returning.take(), [
    updates[0],
    latest[0],
    updates[2],
    welcome[3],
  ]);
  assert.deepEqual(first.take(), []);
});

test("a returning legacy wager socket gets the last publication and keeps the room subscribed", async (t) => {
  const room = await fixture(t);
  const metadata = room.open("metadata/socket");
  const match = room.open(`matches/${inviteId}/socket`);
  const wagers = room.open("wagers/socket");
  await room.coreSocketsReady;
  assert.deepEqual(wagers.take(), []);
  await room.publishWagers({ revision: 4 });
  const published = wagers.take();
  assert.equal(published[0].snapshot.revision, 4);
  wagers.close();
  const returning = room.open("wagers/socket");
  await returning.ready;
  assert.deepEqual(returning.take(), published);

  const retired = t.mock.fn();
  const closed = room.legacyClosed.then(retired);
  metadata.close();
  match.close();
  await setImmediate();
  assert.equal(retired.mock.callCount(), 0);
  returning.close();
  await closed;
  assert.equal(retired.mock.callCount(), 1);
});

test("rematches keep invite broadcasts shared and match updates scoped to the joined round", async (t) => {
  const room = await fixture(t);
  const old = room.open(live);
  const foreign = room.open(live, "another-invite");
  const oldMatch = room.open(`matches/${inviteId}/socket`);
  await Promise.all([old.ready, foreign.ready, oldMatch.ready]);
  old.take();
  oldMatch.take();
  const ready = room.nextMatchSocket();
  const rematch = room.publishNextRematch();
  const next = room.open(`matches/${inviteId}1/live`);
  await Promise.all([next.ready, ready, rematch]);
  assert.equal(next.take()[1].message.snapshot.matchId, inviteId + "1");
  assert.deepEqual(
    old.take().map((frame) => frame.channel),
    ["metadata"],
  );
  room.publishMetadata({ revision: 3 });
  room.publishMatch({ revision: 2 });
  await room.publishWagers({ revision: 2 });
  assert.deepEqual(
    old.take().map((frame) => frame.channel),
    ["metadata", "wagers"],
  );
  assert.deepEqual(
    next.take().map((frame) => frame.channel),
    ["metadata", "matches", "wagers"],
  );
  assert.deepEqual(oldMatch.take(), []);
  assert.deepEqual(foreign.take(), []);
});

function openingMove() {
  return compactMove(
    {
      inviteId,
      matchId: inviteId,
      playerId: hostId,
      previousFlatMovesString: "",
      flatMovesString: "a",
      fen: "fen-a",
    },
    "start",
  );
}

test("a live socket rejects moves for a different invite, round, or player", async (t) => {
  const onMove = t.mock.fn();
  const room = await fixture(t, { onMove });
  const sender = room.open(live);
  await sender.ready;
  sender.take();
  const move = await openingMove();
  function expectDenied(/** @type {typeof move} */ command) {
    sender.receive(JSON.stringify({ type: "move", id: "request", command }));
    assert.deepEqual(sender.take(), [
      {
        type: "move-result",
        id: "request",
        result: {
          ok: false,
          error: "permission-denied",
          message: "permission-denied",
        },
      },
    ]);
  }
  expectDenied({ ...move, inviteId: "OtherInvite", matchId: "OtherInvite" });
  expectDenied({ ...move, playerId: guestId });
  const nextRound = { ...move, matchId: inviteId + "1" };
  expectDenied(nextRound);
  await room.publishNextRematch({ notify: false });
  expectDenied(nextRound);
  assert.equal(room.moveAttempts.length, 4);
  assert.equal(onMove.mock.callCount(), 0);
});

test("a denied spectator move remains visible in the attempt log", async (t) => {
  const onMove = t.mock.fn();
  const room = await fixture(t, { spectator: true, onMove });
  const spectator = room.open(live);
  await spectator.ready;
  spectator.take();
  const command = await openingMove();
  spectator.receive(JSON.stringify({ type: "move", id: "request", command }));
  assert.equal(spectator.take()[0].result.error, "permission-denied");
  assert.deepEqual(room.moveAttempts, [command]);
  assert.equal(onMove.mock.callCount(), 0);
});

test("closing a waiting socket prevents a late welcome and replies stay with the sender", async (t) => {
  const result = /** @type {const} */ ({
    ok: false,
    error: "aborted",
    message: "move-chain-conflict",
  });
  const room = await fixture(t, { paired: false, onMove: () => result });
  const canceled = room.open(live);
  const sender = room.open(live);
  const other = room.open(live);
  canceled.close();
  await canceled.ready;
  assert.deepEqual(canceled.closeReplies, [{ code: 1000, reason: "leaving" }]);
  room.publishMetadata({ guestId, revision: 2 });
  room.publishMatch({ guestPlayerId: guestId, guestMatch: record("black") });
  await Promise.all([sender.ready, other.ready]);
  const welcome = sender.take();
  const handshake = new GameSocketHandshake(inviteId, inviteId, {
    hostId,
    guestId,
  });
  for (const frame of welcome) assert(handshake.accept(frame));
  assert(handshake.complete);
  assert.deepEqual(other.take(), welcome);
  const command = await openingMove();
  sender.receive("ping");
  sender.receive(JSON.stringify({ type: "move", id: "request", command }));
  assert.deepEqual(sender.take(), [
    "pong",
    { type: "move-result", id: "request", result },
  ]);
  assert.deepEqual(room.moveAttempts, [command]);
  assert.deepEqual(other.take(), []);
  room.publishMatch({ revision: 2 });
  assert.deepEqual(canceled.take(), []);
  assert.equal(other.take().length, 1);
  room.dispose();
  room.publishMatch({ revision: 3 });
  assert.deepEqual(other.take(), []);
});
