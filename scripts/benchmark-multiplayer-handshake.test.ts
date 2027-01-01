import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { GAME_SOCKET_PROTOCOL } from "@mons/shared/game-socket";
import { compactMove, MATCH_MOVE_PATH } from "@mons/shared/game-sessions";
import { moveDeliveryStorageKey } from "../src/connection/moveDelivery.ts";
import {
  ExpectedUploads,
  instrument,
  matchUpdateBytes,
} from "./benchmark-multiplayer.ts";

const matchUrl = "https://example.test/invites/game/matches/game";
const gameUrl = "wss://example.test/invites/game/matches/game/live";
const snapshotUrl = matchUrl + "/snapshot";
const target = { inviteId: "game", matchId: "game", playerId: "host" };
const journalKey = moveDeliveryStorageKey({ ...target, loginUid: "host" });
const command = await compactMove(
  { ...target, previousFlatMovesString: "", flatMovesString: "x", fen: "møve" },
  "start",
);
const post = { method: "POST", body: JSON.stringify(command) };
const moveUrl = new URL(MATCH_MOVE_PATH, matchUrl);
const result = {
  ok: true,
  inviteId: "game",
  matchId: "game",
  actorUid: "host",
  outcome: "applied",
};
const move = (id = "1", body = command) =>
  JSON.stringify({ type: "move", id, command: body });
const reply = (id = "1", body: unknown = result) =>
  JSON.stringify({ type: "move-result", id, result: body });

function matchSnapshot(revision: number) {
  return JSON.stringify({
    channel: "matches",
    message: {
      type: "snapshot",
      schemaVersion: 1,
      snapshot: {
        inviteId: "game",
        matchId: "game",
        revision,
        hostPlayerId: "host",
        guestPlayerId: "guest",
        hostMatch: null,
        guestMatch: null,
      },
    },
  });
}

class Socket extends EventTarget {
  url: string;
  protocol: string;
  sent = 0;

  constructor(url = gameUrl, protocol: string = GAME_SOCKET_PROTOCOL) {
    super();
    this.url = url;
    this.protocol = protocol;
  }

  send(_data: string) {
    this.sent++;
  }

  snapshot(channel: string) {
    this.receive(
      channel === "matches"
        ? matchSnapshot(7)
        : JSON.stringify({ channel, message: { type: "snapshot" } }),
    );
  }

  receive(data: string) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

const snapshotBody = JSON.stringify({
  ok: true,
  snapshot: JSON.parse(matchSnapshot(8)).message.snapshot,
});

function instrumentPage(
  fault: Parameters<typeof instrument>[0]["fault"],
  fetcher: typeof fetch = async () => new Response(snapshotBody),
  previous?: Record<string, string>,
) {
  const storage: Record<string, string> = {
    [journalKey]: JSON.stringify({ pending: [{ moveFen: "x", fen: "møve" }] }),
    ...previous,
  };
  const events = new EventTarget();
  const window = {
    WebSocket: Socket,
    storage,
    fetch: fetcher,
    addEventListener: events.addEventListener.bind(events),
    pagehide: () => events.dispatchEvent(new Event("pagehide")),
    gameWelcome: null as string[] | null,
  };
  runInNewContext(`(${instrument})(options)`, {
    window,
    performance,
    Request,
    TextEncoder,
    URL,
    WebSocket: Socket,
    sessionStorage: Object.assign(storage, {
      getItem: (key: string) => storage[key] ?? null,
      setItem: (key: string, value: string) => (storage[key] = value),
    }),
    document: { querySelector: () => null },
    MutationObserver: class {
      observe() {}
    },
    options: {
      actor: { ...target, journalKey },
      fault,
      movePath: MATCH_MOVE_PATH,
      matchUrl,
      gameProtocol: GAME_SOCKET_PROTOCOL,
    },
  });
  return window as typeof window &
    Pick<Window, "observeMove" | "delivery" | "moveConfirmed">;
}

test("benchmark waits for four distinct snapshots on one game socket before injecting faults", () => {
  const window = instrumentPage("send");
  for (const wrong of [
    new window.WebSocket(gameUrl + "-other"),
    new window.WebSocket(gameUrl, "other"),
  ]) {
    for (const channel of ["metadata", "matches", "wagers", "reaction"])
      wrong.snapshot(channel);
    assert.equal(window.gameWelcome, null);
  }

  const socket = new window.WebSocket();
  socket.snapshot("matches");
  socket.snapshot("metadata");
  socket.snapshot("matches");
  socket.snapshot("wagers");
  const partial = new window.WebSocket();
  partial.snapshot("reaction");
  assert.equal(window.gameWelcome, null);
  socket.send(move());
  assert.equal(socket.sent, 1);

  socket.snapshot("reaction");
  assert.ok(window.gameWelcome);
  partial.send(move());
  assert.equal(partial.sent, 1);
  socket.send(move());
  assert.equal(socket.sent, 1);
  socket.dispatchEvent(new Event("close"));
  assert.equal(window.gameWelcome, null);
});

function delta(revision: number, fen = "møve") {
  return JSON.stringify({
    channel: "matches",
    message: {
      type: "delta",
      schemaVersion: 2,
      inviteId: "game",
      matchId: "game",
      baseRevision: revision - 1,
      revision,
      host: { playerId: "host", from: 0, append: "x", fen },
      guest: null,
    },
  });
}

function connectedViewer(
  fault: Parameters<typeof instrumentPage>[0] = null,
  fetcher?: typeof fetch,
) {
  const page = instrumentPage(fault, fetcher);
  const socket = new page.WebSocket();
  for (const channel of ["metadata", "matches", "wagers", "reaction"])
    socket.snapshot(channel);
  return { page, socket };
}

test("only the current command's reply can consume the dropped acknowledgement", () => {
  const { page, socket } = connectedViewer("ack");
  let delivered = 0;
  socket.addEventListener("message", () => delivered++);
  let bytes = 0;
  const receive = (data: string) => {
    socket.receive(data);
    bytes += Buffer.byteLength(data);
    assert.equal(page.delivery.ackBytes, bytes);
  };
  page.observeMove("#destination");
  receive(reply());
  socket.send(move());
  receive(reply("other"));
  receive(reply("1", { ...result, actorUid: "guest" }));
  assert.equal(page.delivery.dropped, false);
  assert.equal(page.delivery.ack, 0);
  receive(reply());
  assert.equal(page.delivery.dropped, true);
  assert.equal(page.delivery.ack, 0);
  assert.equal(delivered, 3);
  receive(reply());
  assert.equal(page.delivery.ack, 0);
  page.observeMove("#next");
  socket.send(move("2"));
  receive(reply());
  assert.equal(page.delivery.ack, 0);
  receive(reply("2"));
  assert.ok(page.delivery.ack > 0);
  assert.equal(delivered, 6);
});

test("both transports reject malformed replies and other players or matches", async () => {
  for (const wrong of [
    null,
    { ...result, ok: false },
    { ...result, outcome: "unknown" },
    { ...result, actorUid: "guest" },
    { ...result, inviteId: "other" },
    { ...result, matchId: "game1" },
    { ...result, extra: "møve" },
  ]) {
    const { page, socket } = connectedViewer(null, async () =>
      Response.json(wrong),
    );
    socket.send(move());
    socket.receive(reply("1", wrong));
    assert.equal(page.delivery.ack, 0);
    await page.fetch(moveUrl, post);
    assert.equal(page.delivery.ack, 0);
  }
  for (const wrong of [
    { ...command, playerId: "guest" },
    { ...command, inviteId: "other" },
    { ...command, matchId: "game1" },
    { ...command, actions: [["y", "møve"]] as typeof command.actions },
    { ...command, actions: [["x", "other"]] as typeof command.actions },
  ]) {
    const { page, socket } = connectedViewer(null, async () =>
      Response.json(result),
    );
    socket.send(move("1", wrong));
    socket.receive(reply());
    await page.fetch(moveUrl, { ...post, body: JSON.stringify(wrong) });
    assert.equal(page.delivery.ack, 0);
    assert.equal(
      page.delivery.upload,
      Buffer.byteLength(move("1", wrong)) +
        Buffer.byteLength(JSON.stringify(wrong)),
    );
  }
});

test("HTTP fallback must retry the original command, including after a dropped send", async () => {
  for (const fault of ["send", "ack"] as const) {
    const { page, socket } = connectedViewer(fault, async () =>
      Response.json({
        ...result,
        outcome: fault === "ack" ? "already-applied" : "applied",
      }),
    );
    socket.send(move());
    if (fault === "ack") socket.receive(reply());
    assert.equal(page.delivery.dropped, true);
    assert.equal(page.delivery.ack, 0);
    const changed = JSON.stringify({ ...command, base: 1 });
    await page.fetch(moveUrl, { ...post, body: changed });
    assert.equal(page.delivery.ack, 0);
    await page.fetch(moveUrl, post);
    assert.equal(page.delivery.replayed, fault === "ack");
    assert.ok(page.delivery.ack > 0);
    assert.equal(
      page.delivery.upload,
      (fault === "ack" ? Buffer.byteLength(move()) : 0) +
        Buffer.byteLength(changed) +
        Buffer.byteLength(post.body),
    );
    assert.equal(page.moveConfirmed(), false);
    delete page.storage[journalKey];
    assert.equal(page.moveConfirmed(), true);
  }
});

test("upload totals span actions and include only transmitted commands in each mode", async () => {
  for (const [fault, ws, http] of [
    [null, 2, 0],
    ["send", 1, 1],
    ["ack", 2, 1],
    ["update", 2, 0],
  ] as const) {
    const { page, socket } = connectedViewer(fault === "update" ? null : fault);
    const expected = new ExpectedUploads();
    page.observeMove("#first");
    socket.send(move());
    socket.send("ping");
    socket.receive(reply());
    if (http) await page.fetch(moveUrl, post);
    expected.add(page.delivery, fault);
    expected.verify(page.delivery.totals);
    page.observeMove("#next");
    socket.send(move("2"));
    expected.add(page.delivery, null);
    expected.verify(page.delivery.totals);
    assert.deepEqual(
      { ...page.delivery.totals },
      {
        ws,
        http,
        upload:
          ws * Buffer.byteLength(move()) + http * Buffer.byteLength(post.body),
      },
    );
    assert.throws(
      () => expected.verify({ ...page.delivery.totals, upload: 1 }),
      /upload bytes/,
    );
  }
});

test("late uploads invalidate a sample even across observations and on non-senders", async () => {
  for (const transport of ["ws", "http"]) {
    for (const sender of [true, false]) {
      const { page, socket } = connectedViewer(null, async () => {
        throw Error("offline");
      });
      const expected = new ExpectedUploads();
      if (sender) {
        socket.send(move());
        expected.add(page.delivery, null);
      }
      expected.verify(page.delivery.totals);
      if (transport === "ws") socket.send(move("late"));
      else
        await assert.rejects(page.fetch(new Request(moveUrl, post)), /offline/);
      assert.throws(
        () => expected.verify(page.delivery.totals),
        /cumulative .* move count/,
      );
      page.observeMove("#next");
      socket.send(move("2"));
      expected.add(page.delivery, null);
      assert.throws(
        () => expected.verify(page.delivery.totals),
        /cumulative .* move count/,
      );
    }
  }
});

test("reload excludes the unsent frame and catches fallback racing navigation or arriving after recovery", async () => {
  for (const race of [false, true]) {
    const { page, socket } = connectedViewer("reload");
    const expected = new ExpectedUploads();
    socket.send(move());
    assert.equal(page.delivery.dropped, true);
    expected.verify(page.delivery.totals);
    if (race) await page.fetch(moveUrl, post);
    page.pagehide();
    const restored = instrumentPage(
      "reload",
      async () => Response.json(result),
      page.storage,
    );
    await restored.fetch(moveUrl, post);
    expected.add(restored.delivery, "reload");
    if (!race) {
      expected.verify(restored.delivery.totals);
      assert.equal(
        restored.delivery.totals.upload,
        Buffer.byteLength(post.body),
      );
      await restored.fetch(moveUrl, post);
    }
    assert.throws(
      () => expected.verify(restored.delivery.totals),
      /cumulative HTTP move count/,
    );
  }
});

test("reload permits one restored socket command and retains intervening snapshot reads", async () => {
  const { page, socket } = connectedViewer("reload");
  socket.send(move());
  await page.fetch(snapshotUrl);
  page.pagehide();
  const restored = instrumentPage("reload", undefined, page.storage);
  const resumed = new restored.WebSocket();
  for (const channel of ["metadata", "matches", "wagers", "reaction"])
    resumed.snapshot(channel);
  resumed.send(move());
  const expected = new ExpectedUploads();
  expected.add(restored.delivery, "reload");
  expected.verify(restored.delivery.totals);
  assert.equal(resumed.sent, 1);
  assert.equal(restored.delivery.totals.upload, Buffer.byteLength(move()));
  assert.equal(restored.delivery.snapshots.attempts, 1);
});

test("success requires a saved move at send and a cleared journal after acknowledgement", async () => {
  for (const transport of ["socket", "http"]) {
    for (const persisted of [false, true]) {
      const page = instrumentPage(
        transport === "http" ? "reload" : null,
        async () => Response.json(result),
      );
      if (!persisted) delete page.storage[journalKey];
      if (transport === "http") {
        await page.fetch(moveUrl, post);
      } else {
        const socket = new page.WebSocket();
        for (const channel of ["metadata", "matches", "wagers", "reaction"])
          socket.snapshot(channel);
        socket.send(move());
        socket.receive(reply());
      }
      assert.equal(page.moveConfirmed(), false);
      delete page.storage[journalKey];
      assert.equal(page.moveConfirmed(), persisted);
    }
  }
});

function viewers(dropUpdate = false, spectatorFetch?: typeof fetch) {
  const sender = connectedViewer();
  const opponent = connectedViewer();
  const spectator = connectedViewer(
    dropUpdate ? "update" : null,
    spectatorFetch,
  );
  return {
    sender,
    opponent,
    spectator,
    move(revision: number, data = delta(revision)) {
      for (const { page, socket } of [sender, opponent, spectator]) {
        page.observeMove("#destination");
        socket.receive(data);
      }
    },
    hint(revision = 8, matchId = "game") {
      spectator.socket.receive(
        JSON.stringify({
          channel: "matches",
          message: {
            type: "revision",
            schemaVersion: 2,
            inviteId: "game",
            matchId,
            revision,
          },
        }),
      );
    },
    bytes(action: number, expectedUpdate?: "snapshot" | "delta") {
      return matchUpdateBytes(
        action,
        [sender.page.delivery, opponent.page.delivery, spectator.page.delivery],
        dropUpdate ? spectator.page.delivery : undefined,
        expectedUpdate,
      );
    },
  };
}

test("benchmark measures a dropped spectator delta and one successful post-hint snapshot", async () => {
  const run = viewers(true);
  let delivered = 0;
  run.spectator.socket.addEventListener("message", () => delivered++);
  run.move(8);
  assert.equal(delivered, 0);
  run.hint();
  await run.spectator.page.fetch(snapshotUrl);
  assert.equal(run.bytes(1), Buffer.byteLength(delta(8)));
  assert.equal(delivered, 1);
  assert.equal(
    run.spectator.page.delivery.snapshots.recoveryBytes,
    Buffer.byteLength(snapshotBody),
  );
  await run.opponent.page.fetch(snapshotUrl);
  assert.throws(() => run.bytes(1), /snapshot attempt count/);
});

test("snapshot-only delivery repairs a dropped spectator update at its own revision", async () => {
  const run = viewers(true);
  run.move(8, matchSnapshot(8));
  run.hint();
  await run.spectator.page.fetch(snapshotUrl);
  assert.equal(run.bytes(1, "snapshot"), Buffer.byteLength(matchSnapshot(8)));
});

test("identical deltas cannot hide an HTTP repair on any board", async () => {
  const unusable = delta(8).replace('"from":0', '"from":1');
  for (const role of ["sender", "opponent", "spectator"] as const) {
    const run = viewers();
    run.move(8, unusable);
    await run[role].page.fetch(snapshotUrl);
    assert.throws(() => run.bytes(1), /snapshot attempt count/);
  }
});

test("snapshot attempts persist between moves and exclude startup and unrelated reads", async () => {
  const startup = instrumentPage(null);
  await startup.fetch(snapshotUrl);
  assert.equal(startup.delivery.snapshots.attempts, 0);
  const run = viewers();
  run.move(8);
  for (const url of [
    "https://example.test/matches/snapshot",
    snapshotUrl.replace("/matches/game/", "/matches/game1/"),
    snapshotUrl.replace("example.test", "other.test"),
  ])
    await run.opponent.page.fetch(url);
  assert.equal(run.bytes(1), Buffer.byteLength(delta(8)));
  await run.opponent.page.fetch(new Request(snapshotUrl));
  run.move(9);
  assert.throws(() => run.bytes(2), /snapshot attempt count/);
});

test("a dropped delta requires a successful snapshot requested after the matching hint", async () => {
  const run = viewers(true);
  run.move(8);
  run.hint(7);
  run.hint(8, "game1");
  const reading = run.spectator.page.fetch(new URL(snapshotUrl));
  run.hint();
  await reading;
  assert.throws(() => run.bytes(1), /after the revision hint/);
});

test("snapshot retries count even when the first request failed before a response", async () => {
  for (const networkFailure of [false, true]) {
    let attempt = 0;
    const run = viewers(true, async () => {
      if (++attempt > 1) return new Response(snapshotBody);
      if (networkFailure) throw Error("offline");
      return new Response(null, { status: 503 });
    });
    run.move(8);
    run.hint();
    const first = run.spectator.page.fetch(snapshotUrl);
    if (networkFailure) await assert.rejects(first, /offline/);
    else assert.equal((await first).status, 503);
    assert.throws(() => run.bytes(1), /after the revision hint/);
    await run.spectator.page.fetch(snapshotUrl);
    assert.throws(() => run.bytes(1), /snapshot attempt count/);
  }
});

test("benchmark rejects sender snapshots, missing updates and mismatched spectator deltas", () => {
  const valid = {
    initialRevision: 7,
    updateCount: 1,
    update: delta(8),
    snapshots: { attempts: 0, recoveryBytes: 0 },
  };
  const snapshot = { ...valid, update: matchSnapshot(8) };
  assert.throws(
    () => matchUpdateBytes(1, [snapshot, valid, valid]),
    /move delta/,
  );
  assert.throws(
    () => matchUpdateBytes(1, [valid, { ...valid, updateCount: 0 }, valid]),
    /one match update/,
  );
  for (const fen of ["different length", "møva"]) {
    const spectator = { ...valid, update: delta(8, fen) };
    assert.throws(
      () => matchUpdateBytes(1, [valid, valid, spectator]),
      /differs between viewers/,
    );
  }
});

test("the local rollback protocol requires a full snapshot at the next revision on every board", () => {
  const run = viewers();
  run.move(8, matchSnapshot(8));
  assert.throws(() => run.bytes(1), /move delta/);
  assert.equal(run.bytes(1, "snapshot"), Buffer.byteLength(matchSnapshot(8)));
  run.move(9);
  assert.throws(() => run.bytes(2, "snapshot"), /move snapshot/);
  run.move(10, matchSnapshot(9));
  assert.throws(() => run.bytes(3, "snapshot"), /next match revision/);
  run.move(11, matchSnapshot(11));
  run.spectator.page.delivery.update = matchSnapshot(11).replace(
    '"guest"',
    '"other"',
  );
  assert.throws(() => run.bytes(4, "snapshot"), /differs between viewers/);
});

test("benchmark rejects duplicates even if a late frame arrives between observations", () => {
  for (const extra of [delta(8), matchSnapshot(8)]) {
    const run = viewers();
    run.move(8);
    assert.equal(run.bytes(1), Buffer.byteLength(delta(8)));
    run.sender.socket.receive(extra);
    assert.throws(() => run.bytes(1), /one match update/);
    run.move(9);
    assert.throws(() => run.bytes(2), /one match update/);
  }
});

test("benchmark rejects the previous delta replayed in place of the next action", () => {
  const run = viewers();
  run.move(8);
  run.bytes(1);
  run.move(8);
  assert.throws(() => run.bytes(2), /next match revision/);
});
