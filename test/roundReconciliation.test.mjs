import assert from "node:assert/strict";
import test from "node:test";
import { Game } from "mons-rules";
import { reconcileRound } from "../src/connection/roundReconciliation.ts";
import {
  canonicalScoreMatchPair,
  manaTurn,
} from "./fixtures/completedMatchPair.mjs";
import {
  harness,
  response,
  settle,
  snapshot,
} from "./fixtures/inviteSession.ts";
import { whiteOpening } from "./support/matchScenarios.ts";

const players = {
  inviteId: "invite",
  matchId: "invite",
  hostPlayerId: "host",
  guestPlayerId: "guest",
};
const playing = canonicalScoreMatchPair({ completed: false });
const scored = canonicalScoreMatchPair();
const opening = { ...players, ...playing, revision: 1 };
const partial = { ...players, ...scored, hostMatch: null, revision: 2 };
const conflict = {
  ...players,
  ...scored,
  revision: 3,
  guestMatch: {
    ...scored.guestMatch,
    status: /** @type {const} */ ("surrendered"),
  },
};
const stalePosition = {
  ...players,
  ...scored,
  revision: 4,
  guestMatch: { ...scored.guestMatch, fen: playing.guestMatch.fen },
};
const corrected = {
  ...opening,
  revision: 5,
  guestMatch: {
    ...playing.guestMatch,
    status: /** @type {const} */ ("surrendered"),
  },
};

test("match-invalid holds a conflicting opponent position across reconnect and reload", async (t) => {
  const hostMatch = whiteOpening(["l10,5;l9,4"]);
  const other = whiteOpening(["l10,5;l9,5"]);
  let attempts = 0;
  const records = new Map();
  const create = () => {
    const h = harness({
      records,
      readMatch: () => hostMatch,
      submitMove: async () => {
        attempts++;
        throw Object.assign(new Error("match-invalid"), {
          code: "failed-precondition",
        });
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    const services = h.instance["services"];
    const bootstrap = services.readGameBootstrapViaApi;
    services.readGameBootstrapViaApi = async (...args) => {
      const result = await bootstrap(...args);
      const guest = result.match.guestMatch;
      assert.ok(guest);
      return {
        ...result,
        match: { ...result.match, guestMatch: { ...guest, fen: other.fen } },
      };
    };
    return h;
  };
  const h = create();
  await h.connect();
  h.instance.sendMove("z", whiteOpening([]).fen, "invite");
  await settle();
  assert.equal(h.events.bootstrapReads.length, 2);
  assert.equal(h.instance.canSendMove("invite"), false);
  h.instance.detachFromMatchSession();
  const reload = create();
  await reload.connect();
  assert.equal(reload.instance.canSendMove("invite"), false);
  const channel = reload.events.matches.at(-1)?.options;
  const initial = channel?.initialSnapshot;
  assert.ok(channel && initial?.guestMatch);
  const play = t.mock.method(Game.prototype, "playFen");
  channel.onSnapshot({ ...initial, revision: 2 });
  assert.equal(play.mock.callCount(), 0);
  assert.equal(channel.awaitingCorrection?.(), true);
  assert.equal(reload.instance.canSendMove("invite"), false);
  channel.onSnapshot({
    ...initial,
    revision: 3,
    guestMatch: { ...initial.guestMatch, fen: whiteOpening([]).fen },
  });
  assert.equal(reload.instance.canSendMove("invite"), true);
  assert.equal(channel.awaitingCorrection?.(), false);
  assert.equal(attempts, 1);
});

test("only a newer verified position can clear a suspected score, and it cannot clear a timer claim", () => {
  const start = reconcileRound(opening);
  assert.equal(start.kind, "play");
  const invalid = {
    ...partial,
    hostMatch: playing.hostMatch,
    guestMatch: {
      ...scored.guestMatch,
      flatMovesString: scored.guestMatch.flatMovesString + "-l1,9;l1,8",
    },
  };
  const suspect = reconcileRound(invalid);
  assert.equal(suspect.kind, "wait");
  assert.deepEqual(suspect.recovery, { verifyAfter: 2 });
  const state = {
    progress: start.progress,
    observedRevision: invalid.revision,
    recovery: suspect.recovery,
  };
  for (const frame of [
    opening,
    { ...opening, revision: 2 },
    { ...opening, revision: 3, hostMatch: null },
  ])
    assert.equal(reconcileRound(frame, state).kind, "wait");
  const fresh = { ...opening, revision: 3 };
  assert.equal(reconcileRound(fresh, state).kind, "play");
  assert.equal(
    reconcileRound(fresh, { ...state, recovery: "finish" }).kind,
    "wait",
  );
});

/** @template T @param {T[]} values @returns {T[][]} */
function orders(values) {
  if (!values.length) return [[]];
  return values.flatMap((value, index) =>
    orders(values.filter((_, i) => i !== index)).map((rest) => [
      value,
      ...rest,
    ]),
  );
}

for (const final of [corrected, { ...players, ...scored, revision: 5 }]) {
  test(`all delivery orders converge on the verified ${final.guestMatch.status === "surrendered" ? "surrender" : "score"}`, () => {
    const start = reconcileRound(opening);
    assert.equal(start.kind, "play");
    for (const sequence of orders([partial, conflict, stalePosition, final])) {
      /** @type {import("../src/connection/roundReconciliation.ts").RoundState} */
      const state = {
        observedRevision: 1,
        progress: start.progress,
        recovery: null,
      };
      for (const frame of sequence) {
        const decision = reconcileRound(frame, Object.freeze({ ...state }));
        if (frame === final) {
          assert.equal(decision.kind, "finish");
          assert.equal(decision.game.gameModel.toFen(), final.guestMatch.fen);
          state.progress = decision.progress;
          state.recovery = null;
        } else {
          assert.equal(decision.kind, state.progress?.final ? "stale" : "wait");
          if (decision.kind === "wait") state.recovery = decision.recovery;
        }
        state.observedRevision = Math.max(
          state.observedRevision,
          frame.revision,
        );
      }
      assert.equal(state.progress?.final, final);
      assert.equal(state.recovery, null);
    }
  });
}

test("stale readmission cannot acknowledge a pending move even if it echoes the actor's entire history", async (t) => {
  const h = harness({ submitMove: async () => new Promise(() => {}) });
  t.after(() => h.instance.detachFromMatchSession());
  const services = h.instance["services"];
  const bootstrap = services.readGameBootstrapViaApi;
  const before = manaTurn(5);
  const after = manaTurn(4);
  let pair = {
    hostMatch: before.hostMatch,
    guestMatch: before.guestMatch,
    revision: 10,
  };
  services.readGameBootstrapViaApi = async (...args) => {
    const value = await bootstrap(...args);
    return { ...value, match: { ...value.match, ...pair } };
  };
  await h.connect();
  h.instance.sendMove(
    after.hostMatch.flatMovesString,
    after.hostMatch.fen,
    "invite",
  );
  pair = { ...pair, hostMatch: after.hostMatch, revision: 5 };
  await h.connect();
  assert.equal(h.events.deliveries[0]?.hasPendingMoves, true);
  const channel = h.events.matches.at(-1)?.options;
  assert.ok(channel);
  channel.onSnapshot({
    ...players,
    guestMatch: before.guestMatch,
    revision: 11,
    hostMatch: { ...before.hostMatch, status: "surrendered" },
  });
  await settle();
  assert.equal(h.currentMatch()?.status, "surrendered");
  assert.equal(h.events.deliveries[0]?.hasPendingMoves, false);
});

for (const { kind, missing, shorter, split, acknowledged, detached } of [
  { kind: "partial", missing: true },
  { kind: "older" },
  { kind: "snapshot predating a move acknowledgement", shorter: true },
  {
    kind: "leave after a shorter partial reload",
    shorter: true,
    missing: true,
    detached: true,
    acknowledged: true,
  },
  { kind: "split repair", split: true },
  { kind: "already delivered", acknowledged: true },
  { kind: "leave after partial reload", missing: true, detached: true },
  {
    kind: "leave after stale reload with move delivered",
    acknowledged: true,
    detached: true,
  },
]) {
  test(`the first verified pair after reload settles a queued turn-ending move (${kind})`, async (t) => {
    const moves = [3, 4, 5, 6].map((c) => `l10,${c};l9,${c}`);
    const lastMove = "l10,7;l9,7";
    const earlier = whiteOpening(moves.slice(0, -1));
    const before = whiteOpening(moves);
    const after = whiteOpening([...moves, lastMove]);
    const delayedEcho = shorter && !missing;
    const original = harness({
      initial: response(snapshot({ revision: 10 })),
      readMatch: () => (delayedEcho ? earlier : before),
      submitMove: async ({ inviteId, matchId, playerId, flatMovesString }) =>
        flatMovesString === before.flatMovesString
          ? {
              ok: true,
              inviteId,
              matchId,
              actorUid: playerId,
              outcome: "applied",
            }
          : new Promise(() => {}),
    });
    await original.connect();
    if (delayedEcho) {
      original.instance.sendMove("l10,6;l9,6", before.fen, "invite");
      await settle();
      assert.equal(original.events.deliveries[0]?.hasPendingMoves, false);
    }
    original.instance.sendMove(lastMove, after.fen, "invite");
    const pair = original.events.matches[0]?.options.initialSnapshot;
    assert.ok(pair);
    const records = new Map(original.records);
    original.instance.detachFromMatchSession();

    /** @type {string[]} */
    const sent = [];
    const h = harness({
      records,
      submitMove: async ({ inviteId, matchId, playerId, flatMovesString }) => {
        sent.push(flatMovesString);
        return {
          ok: true,
          inviteId,
          matchId,
          actorUid: playerId,
          outcome: "applied",
        };
      },
    });
    t.after(() => {
      h.authChange(null);
      h.instance.detachFromMatchSession();
    });
    const services = h.instance["services"];
    const bootstrap = services.readGameBootstrapViaApi;
    const initial = {
      ...pair,
      revision: (missing && !shorter) || delayedEcho ? 10 : 9,
    };
    if (shorter) initial.hostMatch = earlier;
    if (missing) initial.guestMatch = null;
    services.readGameBootstrapViaApi = async (...args) => ({
      ...(await bootstrap(...args)),
      match: initial,
    });
    await h.connect();
    const channel = h.events.matches[0]?.options;
    assert.ok(channel);
    assert.equal(channel.needsBoardRepair?.(), true);
    h.wake();
    await settle();
    assert.equal(h.events.matchReads.length, 1);
    assert.equal(sent.length, 0);
    assert.equal(h.events.deliveries[0]?.hasPendingMoves, true);
    const fresh = {
      ...pair,
      hostMatch: acknowledged ? after : before,
      revision: missing ? 10 : 11,
    };
    if (detached) {
      const gate = Promise.withResolvers();
      const read = t.mock.method(services, "readMatchSyncViaApi", async () => {
        await gate.promise;
        return { ok: true, snapshot: fresh };
      });
      h.instance.detachFromMatchSession();
      await settle();
      assert.equal(read.mock.callCount(), 1);
      assert.equal(sent.length, 0);
      assert.equal(h.events.deliveries[0]?.hasPendingMoves, true);
      gate.resolve(undefined);
    } else {
      if (split) {
        channel.onSnapshot({ ...fresh, hostMatch: null });
        assert.equal(sent.length, 0);
      }
      channel.onSnapshot(fresh);
    }
    await settle();
    assert.equal(h.events.deliveries[0]?.hasPendingMoves, false);
    if (!detached) {
      channel.onSnapshot(fresh);
      await settle();
      assert.equal(h.currentMatch()?.fen, after.fen);
    }
    assert.deepEqual(sent, acknowledged ? [] : [after.flatMovesString]);
  });
}

test("the first verified bootstrap after a disputed score adopts another device's move", async (t) => {
  const original = harness({ submitMove: async () => new Promise(() => {}) });
  await original.connect();
  const local = whiteOpening(["l10,5;l9,4"]);
  original.instance.sendMove(local.flatMovesString, local.fen, "invite");
  const channel = original.events.matches[0]?.options;
  assert.ok(channel?.initialSnapshot?.guestMatch);
  channel.onSnapshot({
    ...channel.initialSnapshot,
    revision: 2,
    guestMatch: {
      ...channel.initialSnapshot.guestMatch,
      fen: scored.guestMatch.fen,
    },
  });
  assert.equal(original.instance.isAwaitingMatchResult(), true);
  const records = new Map(original.records);
  original.authChange(null);
  original.instance.detachFromMatchSession();

  const remote = whiteOpening(["l10,6;l9,6"]);
  const h = harness({
    records,
    initial: response(snapshot({ revision: 3 })),
    readMatch: () => remote,
  });
  t.after(() => h.instance.detachFromMatchSession());
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.deepEqual(h.events.updates, ["invite"]);
  assert.equal(h.currentMatch()?.flatMovesString, remote.flatMovesString);
  assert.equal(h.events.deliveries[0]?.isConflicted, false);
  assert.equal(h.instance.canSendMove("invite"), true);
});

function pendingMoveSession(initial = response()) {
  const ack = Promise.withResolvers();
  const original = harness({
    initial,
    async submitMove({ inviteId, matchId, playerId }) {
      await ack.promise;
      return {
        ok: true,
        inviteId,
        matchId,
        actorUid: playerId,
        outcome: "applied",
      };
    },
  });
  return { original, ack };
}

async function liveWinningEnd(queueEnd = true) {
  const initial = response(snapshot({ hostColor: "black" }));
  const { original, ack } = pendingMoveSession(initial);
  const before = canonicalScoreMatchPair({
    hostColor: "black",
    completed: false,
  });
  const final = canonicalScoreMatchPair({ hostColor: "black" });
  const services = original.instance["services"];
  const bootstrap = services.readGameBootstrapViaApi;
  services.readGameBootstrapViaApi = async (...args) => ({
    ...(await bootstrap(...args)),
    match: { ...players, ...before, revision: 10 },
  });
  await original.connect();
  const move = final.hostMatch.flatMovesString.split("-").at(-1);
  assert.ok(move);
  original.instance.sendMove(move, final.hostMatch.fen, "invite");
  void original.instance.finishMatch().catch(() => {});
  if (queueEnd) assert.equal(original.instance.sendEndMatchIndicator(), true);
  await settle();
  return { original, initial, before, final, ack };
}

async function pendingOpening(resign = true) {
  const { original, ack } = pendingMoveSession();
  await original.connect();
  const channel = original.events.matches[0]?.options;
  assert.ok(channel?.initialSnapshot);
  const moved = whiteOpening(["l10,5;l9,4"]);
  original.instance.sendMove(moved.flatMovesString, moved.fen, "invite");
  if (resign) {
    assert.equal(original.instance.surrender(), true);
    void original.instance.finishMatch().catch(() => {});
  }
  await settle();
  return { original, channel, pair: channel.initialSnapshot, moved, ack };
}

test("a partial replacement guest snapshot sets the minimum revision for readmission", async (t) => {
  const { original, channel, pair } = await pendingOpening(false);
  assert.ok(pair.guestMatch);
  channel.onSnapshot({
    ...pair,
    revision: 10,
    guestMatch: { ...pair.guestMatch, status: "surrendered" },
  });
  const saved = new Map(original.records);
  original.instance.detachFromMatchSession();

  const h = harness({
    records: new Map(saved),
    initial: response(snapshot({ guestId: "replacement", revision: 11 })),
  });
  t.after(() => h.instance.detachFromMatchSession());
  const api = h.instance["services"];
  const bootstrap = api.readGameBootstrapViaApi;
  api.readGameBootstrapViaApi = async (...args) => {
    const result = await bootstrap(...args);
    const changes =
      h.events.bootstrapReads.length === 1
        ? { guestMatch: null }
        : { revision: 10 };
    return { ...result, match: { ...result.match, ...changes } };
  };
  await h.connect();
  assert.equal(h.instance.canSendMove("invite"), false);
  await h.connect();
  assert.equal(h.instance.canSendMove("invite"), false);
  assert.deepEqual(h.records, saved);
  const current = h.events.matches.at(-1)?.options;
  assert.ok(current?.initialSnapshot);
  assert.equal(current.needsBoardRepair?.(), true);
  current.onSnapshot({ ...current.initialSnapshot, revision: 11 });
  assert.equal(h.instance.canSendMove("invite"), true);
  assert.equal(current.needsBoardRepair?.(), false);
});

for (const before of [true, false]) {
  test(`an empty opening snapshot missing the guest ${before ? "before" : "after"} End Match blocks a late acknowledgement`, async (t) => {
    const { original: h, channel, pair, moved, ack } = await pendingOpening();
    t.after(() => {
      h.authChange(null);
      h.instance.detachFromMatchSession();
    });
    const end = t.mock.method(h.instance["services"], "endRematchViaApi");
    const partial = { ...pair, guestMatch: null, revision: 2 };
    if (before) channel.onSnapshot(partial);
    assert.equal(h.instance.sendEndMatchIndicator(), true);
    if (!before) channel.onSnapshot(partial);
    ack.resolve(undefined);
    await settle();
    assert.equal(end.mock.callCount(), 0);
    assert.ok(h.pendingEnd());
    channel.onSnapshot({ ...pair, hostMatch: moved, revision: 3 });
    await settle();
    assert.equal(end.mock.callCount(), 1);
    assert.equal(h.pendingEnd(), null);
  });
}

test("a queued resignation survives the background retry limit and precedes End Match on reconnect", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { original: h, pair, moved, ack } = await pendingOpening();
  t.after(() => {
    h.authChange(null);
    h.instance.detachFromMatchSession();
  });
  const api = h.instance["services"];
  const retry = t.mock.method(api, "submitMoveViaApi");
  const read = t.mock.method(api, "readMatchSyncViaApi", async () => {
    throw new TypeError("fetch failed");
  });
  const end = api.endRematchViaApi;
  /** @type {number[]} */
  const surrendersAtEnd = [];
  api.endRematchViaApi = (...args) => {
    surrendersAtEnd.push(h.events.surrenders.length);
    return end(...args);
  };
  assert.equal(h.instance.sendEndMatchIndicator(), true);
  h.instance.detachFromMatchSession();
  await settle();
  ack.resolve(undefined);
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(15_000);
    await settle();
  }
  assert.equal(read.mock.callCount(), 3);
  assert.equal(h.events.surrenders.length, 0);
  assert.deepEqual(surrendersAtEnd, []);
  assert.ok(h.pendingEnd());

  const bootstrap = api.readGameBootstrapViaApi;
  api.readGameBootstrapViaApi = async (...args) => ({
    ...(await bootstrap(...args)),
    match: { ...pair, hostMatch: moved, revision: 2 },
  });
  await h.connect();
  assert.equal(retry.mock.callCount(), 0);
  assert.equal(h.events.surrenders.length, 1);
  assert.deepEqual(surrendersAtEnd, [1]);
  assert.equal(h.currentMatch()?.status, "surrendered");
  assert.equal(h.pendingEnd(), null);
});

/**
 * @param {import("node:test").TestContext} t
 * @param {Map<string, string>} records
 * @param {import("@mons/shared/match-sync").MatchSyncSnapshot} match
 */
async function reloadPendingMove(t, records, match, initial = response()) {
  const h = harness({
    initial,
    records,
    submitMove: async ({ inviteId, matchId, playerId }) => ({
      ok: true,
      inviteId,
      matchId,
      actorUid: playerId,
      outcome: "applied",
    }),
  });
  t.after(() => {
    h.authChange(null);
    h.instance.detachFromMatchSession();
  });
  const api = h.instance["services"];
  const submit = t.mock.method(api, "submitMoveViaApi");
  const end = t.mock.method(api, "endRematchViaApi");
  const bootstrap = api.readGameBootstrapViaApi;
  api.readGameBootstrapViaApi = async (...args) => ({
    ...(await bootstrap(...args)),
    match,
  });
  await h.connect();
  const channel = h.events.matches[0]?.options;
  assert.ok(channel);
  return { h, channel, submit, end };
}

for (const ending of [true, false]) {
  test(`a first move on partial reload ${ending ? "waits for the guest before ending" : "can retry without End Match"}`, async (t) => {
    const { original, pair, moved } = await pendingOpening(ending);
    if (ending) assert.equal(original.instance.sendEndMatchIndicator(), true);
    const records = new Map(original.records);
    original.authChange(null);
    original.instance.detachFromMatchSession();
    const { h, channel, submit, end } = await reloadPendingMove(t, records, {
      ...pair,
      guestMatch: null,
    });
    assert.equal(submit.mock.callCount(), ending ? 0 : 1);
    assert.equal(end.mock.callCount(), 0);
    assert.equal(Boolean(h.pendingEnd()), ending);
    channel.onSnapshot({ ...pair, hostMatch: moved, revision: 2 });
    await settle();
    assert.equal(submit.mock.callCount(), ending ? 0 : 1);
    assert.equal(end.mock.callCount(), ending ? 1 : 0);
    assert.equal(h.pendingEnd(), null);
  });
}

async function queuedWinningEnd(partial = false) {
  const { original, initial, before, final } = await liveWinningEnd();
  const channel = original.events.matches[0]?.options;
  assert.ok(channel);
  if (partial)
    channel.onSnapshot({
      ...players,
      ...before,
      hostMatch: null,
      revision: 11,
    });
  const records = new Map(original.records);
  original.authChange(null);
  original.instance.detachFromMatchSession();
  return { initial, records, before, final };
}

test("a verified reconnect keeps the winning move in flight while End Match waits", async (t) => {
  const { original: h, ack } = await liveWinningEnd();
  t.after(() => {
    h.authChange(null);
    h.instance.detachFromMatchSession();
  });
  const api = h.instance["services"];
  const retry = t.mock.method(api, "submitMoveViaApi");
  const end = t.mock.method(api, "endRematchViaApi");
  await h.connect();
  assert.equal(retry.mock.callCount(), 0);
  assert.equal(end.mock.callCount(), 0);
  ack.resolve(undefined);
  await settle();
  assert.equal(end.mock.callCount(), 1);
  assert.equal(h.pendingEnd(), null);
});

for (const scenario of [
  "navigation",
  "stale reconnect",
  "partial reconnect before the click",
  "partial update before the click",
  "partial update before an offline click",
  "partial update after the click",
]) {
  test(`End Match waits for both players with a winning move in flight (${scenario})`, async (t) => {
    const offline = scenario === "partial update before an offline click";
    const partialReconnect = scenario === "partial reconnect before the click";
    const queued =
      !partialReconnect && !scenario.startsWith("partial update before");
    const { original: h, final, ack } = await liveWinningEnd(queued);
    t.after(() => {
      h.authChange(null);
      h.instance.detachFromMatchSession();
    });
    const api = h.instance["services"];
    const end = t.mock.method(api, "endRematchViaApi");
    api.readMatchSnapshotViaApi = async (request) => ({
      ok: true,
      ...request,
      match: final.hostMatch,
    });
    const single = t.mock.method(api, "readMatchSnapshotViaApi");
    const verified = {
      ...players,
      ...final,
      revision: partialReconnect ? 12 : 11,
    };
    api.didReceiveMatchUpdates = ({ snapshot }) =>
      reconcileRound(snapshot).kind === "finish";
    const gate = Promise.withResolvers();
    const pair = t.mock.method(api, "readMatchSyncViaApi", async () => {
      await gate.promise;
      return { ok: true, snapshot: verified };
    });
    if (scenario === "navigation") h.instance.detachFromMatchSession();
    else if (scenario.startsWith("partial update")) {
      const channel = h.events.matches[0]?.options;
      assert.ok(channel?.initialSnapshot);
      channel.onSnapshot({
        ...channel.initialSnapshot,
        hostMatch: null,
        revision: 11,
      });
    } else {
      const { hostMatch, guestMatch } = manaTurn(3);
      const bootstrap = api.readGameBootstrapViaApi;
      api.readGameBootstrapViaApi = async (...args) => ({
        ...(await bootstrap(...args)),
        match: partialReconnect
          ? { ...players, hostMatch, guestMatch: null, revision: 11 }
          : { ...players, hostMatch, guestMatch, revision: 8 },
      });
      h.instance.connectToGame("login", "invite", false);
      if (partialReconnect) {
        await settle();
        assert.equal(h.events.matches.length, 1);
        assert.equal(h.events.matches[0]?.refreshes, 1);
        assert.equal(h.events.deliveries[0]?.resultRevision, 11);
      }
    }
    if (offline) Object.assign(api.navigator, { onLine: false });
    if (!queued) assert.equal(h.instance.sendEndMatchIndicator(), true);
    await settle();
    if (!offline) h.wake();
    await settle();
    assert.equal(end.mock.callCount(), 0);
    assert.equal(single.mock.callCount(), 0);
    ack.resolve(undefined);
    await settle();
    if (offline) {
      Object.assign(api.navigator, { onLine: true });
      h.wake();
      await settle();
    }
    assert.ok(h.pendingEnd());
    assert.equal(end.mock.callCount(), 0);
    if (scenario === "navigation") {
      assert.equal(pair.mock.callCount(), 1);
      gate.resolve(undefined);
    } else {
      const channel = h.events.matches.at(-1)?.options;
      assert.ok(channel);
      assert.equal(channel.needsBoardRepair?.(), true);
      channel.onSnapshot(verified);
    }
    await settle();
    assert.equal(end.mock.callCount(), 1);
    assert.equal(h.pendingEnd(), null);
  });
}

for (const missing of [true, false]) {
  test(`a ${missing ? "partial" : "stale"} bootstrap waits for a verified pair before retrying a winning move and End Match`, async (t) => {
    const { initial, records, before, final } = await queuedWinningEnd();
    const pair = { ...players, ...before, revision: 10 };
    const { h, channel, submit, end } = await reloadPendingMove(
      t,
      records,
      missing ? { ...pair, guestMatch: null } : { ...pair, revision: 9 },
      initial,
    );
    assert.equal(channel.needsBoardRepair?.(), true);
    assert.equal(submit.mock.callCount(), 0);
    assert.equal(end.mock.callCount(), 0);
    assert.ok(h.pendingEnd());
    const verified = missing ? pair : { ...players, ...final, revision: 11 };
    channel.onSnapshot(verified);
    await settle();
    channel.onSnapshot(verified);
    await settle();
    assert.equal(submit.mock.callCount(), missing ? 1 : 0);
    assert.equal(end.mock.callCount(), 1);
    assert.equal(h.pendingEnd(), null);
  });
}

for (const saved of ["partial", "complete", "legacy"]) {
  test(`a background wake verifies both players before releasing End Match (${saved} journal)`, async (t) => {
    const { initial, records, final } = await queuedWinningEnd(
      saved === "partial",
    );
    if (saved === "legacy")
      for (const key of records.keys())
        if (key.endsWith(":result")) records.delete(key);
    const h = harness({
      initial,
      records,
      submitMove: async () => new Promise(() => {}),
    });
    const api = h.instance["services"];
    const submit = t.mock.method(api, "submitMoveViaApi");
    const end = t.mock.method(api, "endRematchViaApi");
    const gate = Promise.withResolvers();
    const read = t.mock.method(api, "readMatchSyncViaApi", async () => {
      await gate.promise;
      return { ok: true, snapshot: { ...players, ...final, revision: 11 } };
    });
    h.wake();
    await settle();
    assert.equal(read.mock.callCount(), 1);
    assert.equal(end.mock.callCount(), 0);
    gate.resolve(undefined);
    await settle();
    assert.equal(submit.mock.callCount(), 0);
    assert.equal(end.mock.callCount(), 1);
    assert.equal(h.pendingEnd(), null);
  });
}

for (const cold of [true, false]) {
  test(`a ${cold ? "historical" : "live"} result confirmed repeatedly only runs the expected completion effects`, async (t) => {
    const h = harness();
    t.after(() => h.instance.detachFromMatchSession());
    const services = h.instance["services"];
    const bootstrap = services.readGameBootstrapViaApi;
    services.readGameBootstrapViaApi = async (...args) => {
      const value = await bootstrap(...args);
      return { ...value, match: cold ? corrected : opening };
    };
    const track = t.mock.method(h.instance["wagerClient"], "trackMatchEnd");
    const navigation = t.mock.fn();
    h.instance["navigationGamesRefreshListeners"].add(navigation);
    await h.connect();
    const channel = h.events.matches[0]?.options;
    assert.ok(channel);
    if (!cold) {
      const render = services.didReceiveMatchUpdates;
      services.didReceiveMatchUpdates = () => false;
      channel.onSnapshot({ ...corrected, revision: 4 });
      assert.equal(navigation.mock.callCount(), 0);
      services.didReceiveMatchUpdates = render;
    }
    channel.onSnapshot(corrected);
    channel.onSnapshot({ ...corrected, revision: 6 });
    await h.connect();
    assert.equal(track.mock.callCount(), 1);
    assert.equal(navigation.mock.callCount(), cold ? 0 : 1);
  });
}
