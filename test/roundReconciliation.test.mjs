import assert from "node:assert/strict";
import test from "node:test";
import { Game } from "mons-rules";
import { moveBatchHistory } from "@mons/shared/game-sessions";
import {
  moveDeliveryStorageKey,
  readMoveJournal,
} from "../src/connection/moveJournal.ts";
import {
  reconcileJournal,
  reconcileRound,
} from "../src/connection/roundReconciliation.ts";
import {
  canonicalScoreMatchPair,
  manaTurn,
} from "./fixtures/completedMatchPair.mjs";
import { required } from "./fixtures/canonicalData.mjs";
import {
  harness,
  response,
  settle,
  snapshot,
} from "./fixtures/inviteSession.ts";
import { claimedTurn, whiteOpening } from "./support/matchScenarios.ts";
import { record, roundWire } from "./support/gameData.ts";
import { materializeMatch } from "@mons/shared/match-sync";
import { orders } from "./support/recoveryOrders.ts";
import { createTestSession } from "./fixtures/gameSession.mjs";
import { getTrustedGameFromMatchPair } from "../src/game/historicalMatchModels.ts";
import { resignationOutcome } from "../src/game/roundResult.ts";

const { MatchSyncChannel } =
  await import("../src/connection/matchSyncChannel.ts");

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

/** @typedef {import("node:test").TestContext} TestContext */
/** @typedef {ReturnType<typeof harness>} Session */
const firstMove = "l10,5;l9,4";
const hostOpening = whiteOpening([firstMove]);
const startFen = whiteOpening([]).fen;

test("journal verification keeps the strongest rejection in either arrival order", () => {
  const scope = {
    loginUid: "login",
    inviteId: "invite",
    matchId: "invite",
    playerId: "host",
  };
  const queue = {
    confirmed: { fen: startFen, flatMovesString: "" },
    pending: [],
  };
  const checks = /** @type {const} */ (["move", "invalid", "variant"]);
  for (const [i, memory] of checks.entries()) {
    for (const [j, stored] of checks.entries()) {
      const live = {
        ...queue,
        rejected: memory,
        checkpoint: null,
        finished: false,
      };
      const saved = {
        ...queue,
        version: /** @type {const} */ (1),
        scope,
        rejected: stored,
      };
      const decision = reconcileJournal(live, saved, undefined);
      assert.ok(typeof decision === "object");
      assert.equal(decision.rejected, checks[Math.max(i, j)]);
    }
  }
});

/** @param {TestContext} t @param {Parameters<typeof harness>[0]} options */
function recoverySession(t, options, storage = "blocked") {
  const h = harness(options);
  t.after(() => {
    h.authChange(null);
    h.instance.detachFromMatchSession();
  });
  const restoreStorage =
    storage === "enabled"
      ? () => {}
      : h.blockStorage(storage === "missing" ? "missing" : "blocked");
  return {
    ...h,
    api: h.services,
    restoreStorage,
    async open() {
      h.instance.connectToGame("login", "invite", false);
      await settle();
    },
  };
}

/** @param {Session} h */
function initialPair(h) {
  const channel = h.events.matches.at(-1)?.options;
  const pair = channel?.initialSnapshot;
  assert.ok(channel && pair?.guestMatch);
  return { channel, pair, guest: pair.guestMatch };
}

/** @param {Session} h @param {number} revision */
function correctGuest(h, revision) {
  const { channel, pair, guest } = initialPair(h);
  const next = { ...pair, revision, guestMatch: { ...guest, fen: startFen } };
  channel.onSnapshot(next);
  return next;
}

/** @param {TestContext} t @param {Session} h */
function holdNextMove(t, h) {
  const ack = Promise.withResolvers();
  const api = h.services;
  api.submitMoveViaApi = async ({ inviteId, matchId, playerId }) => {
    await ack.promise;
    return {
      ok: true,
      inviteId,
      matchId,
      actorUid: playerId,
      outcome: "applied",
    };
  };
  return { ack, submit: t.mock.method(api, "submitMoveViaApi") };
}

/** @param {TestContext} t @param {Session} h @param {import("@mons/shared/match-sync").MatchSyncSnapshot} pair */
async function checkOfflineUndo(t, h, pair) {
  h.setOnline(false);
  h.matchClient.sendMove("z", startFen, "invite");
  await settle();
  const initial = response(
    snapshot({ guestId: pair.guestPlayerId, revision: pair.revision }),
  );
  const { submit } = await reloadPendingMove(
    t,
    new Map(h.records),
    pair,
    initial,
  );
  assert.equal(submit.mock.callCount(), 1);
  const request = required(submit.mock.calls[0]).arguments[0];
  assert.equal(request.confirmed.flatMovesString, firstMove);
  assert.deepEqual(request.actions, [["z", startFen]]);
}

/** @param {TestContext} t @param {Map<string,string>} records */
async function rejectOnConflictingBoard(
  t,
  records,
  { storage = "blocked", input = "z", guestId = "guest" } = {},
) {
  const other = whiteOpening(["l10,5;l9,5"]);
  const state = { corrected: false, attempts: 0 };
  const create = (journal = records, access = storage) => {
    const h = recoverySession(
      t,
      {
        initial: response(snapshot({ guestId })),
        records: journal,
        readMatch: () => hostOpening,
        submitMove: async () => {
          state.attempts++;
          throw Object.assign(new Error("match-invalid"), {
            code: "failed-precondition",
          });
        },
      },
      access,
    );
    h.setBootstrapMatch((pair) => {
      if (state.corrected) return pair;
      const guest = pair.guestMatch;
      assert.ok(guest);
      return { ...pair, guestMatch: { ...guest, fen: other.fen } };
    });
    return h;
  };
  const h = create();
  await h.open();
  assert.equal(h.events.errors.length, storage === "enabled" ? 0 : 1);
  h.matchClient.sendMove(input, whiteOpening([firstMove, input]).fen, "invite");
  await settle();
  assert.equal(h.events.bootstrapReads.length, 2);
  assert.equal(h.matchClient.canSendMove("invite"), false);
  h.instance.detachFromMatchSession();
  await settle();
  return { h, create, state };
}

for (const [recovery, storage, lostAck] of /** @type {const} */ ([
  ["reload", "enabled"],
  ["reconnect with blocked storage", "blocked"],
  ["reconnect with missing storage", "missing"],
  ["reconnect with restored storage", "restored"],
  ["storage recovery after a lost opening acknowledgement", "restored", true],
])) {
  test(`match-invalid holds a conflicting opponent position across ${recovery}`, async (t) => {
    const previous = lostAck ? await pendingOpening(false) : null;
    const records = new Map(previous?.original.records);
    previous?.original.authChange(null);
    previous?.original.instance.detachFromMatchSession();
    const { h, create, state } = await rejectOnConflictingBoard(t, records, {
      storage,
    });
    if (storage === "restored") h.restoreStorage();
    const reopened = storage === "enabled" ? create() : h;
    await reopened.connect();
    assert.equal(reopened.matchClient.canSendMove("invite"), false);
    if (storage === "restored") {
      const interrupted = create(new Map(records), "enabled");
      await interrupted.connect();
      assert.equal(interrupted.matchClient.canSendMove("invite"), false);
      interrupted.instance.detachFromMatchSession();
    }
    const { channel, pair } = initialPair(reopened);
    const play = t.mock.method(Game.prototype, "playFen");
    channel.onSnapshot({ ...pair, revision: 2 });
    assert.equal(play.mock.callCount(), 0);
    assert.equal(channel.awaitingCorrection?.(), true);
    assert.equal(reopened.matchClient.canSendMove("invite"), false);
    const verified = correctGuest(reopened, 3);
    assert.equal(reopened.matchClient.canSendMove("invite"), true);
    assert.equal(channel.awaitingCorrection?.(), false);
    assert.equal(state.attempts, 1);
    if (storage === "restored") {
      await checkOfflineUndo(t, reopened, verified);
      assert.equal(state.attempts, 1);
    } else {
      reopened.instance.detachFromMatchSession();
      await settle();
      assert.equal(reopened.writes.counts().moves, 0);
    }
  });
}

/** @param {TestContext} t */
async function reopenWithHiddenRejection(t, offline = false) {
  const records = new Map();
  const { create, state } = await rejectOnConflictingBoard(t, records, {
    storage: "enabled",
  });
  const h = create(records, "blocked");
  if (offline) h.setOnline(false);
  await h.open();
  return { h, state, create };
}

test("a recovered rejection blocks another takeback on the inconsistent board", async (t) => {
  const { h, state } = await reopenWithHiddenRejection(t);
  h.restoreStorage();
  h.matchClient.sendMove("z", startFen, "invite");
  await settle();
  assert.equal(state.attempts, 1);
  assert.equal(h.matchClient.canSendMove("invite"), false);
});

test("a live correction clears the recovered rejection immediately", async (t) => {
  const { h, state } = await reopenWithHiddenRejection(t);
  h.restoreStorage();
  correctGuest(h, 3);
  assert.equal(h.matchClient.canSendMove("invite"), true);
  assert.equal(state.attempts, 1);
});

test("a weaker rejection received while detached cannot clear a stored invalid position", async (t) => {
  const { h } = await reopenWithHiddenRejection(t);
  const late = Promise.withResolvers();
  const submit = t.mock.method(h.api, "submitMoveViaApi", () => late.promise);
  h.matchClient.sendMove("z", startFen, "invite");
  await settle();
  assert.equal(submit.mock.callCount(), 1);
  h.instance.detachFromMatchSession();
  await settle();
  late.reject(
    Object.assign(new Error("match-move-illegal"), {
      code: "failed-precondition",
    }),
  );
  await settle();
  h.restoreStorage();
  await h.connect();
  const { channel, pair } = initialPair(h);
  channel.onSnapshot({ ...pair, revision: 3 });
  assert.equal(submit.mock.callCount(), 1);
  assert.equal(h.matchClient.canSendMove("invite"), false);
  assert.equal(channel.awaitingCorrection?.(), true);
  correctGuest(h, 4);
  assert.equal(h.matchClient.canSendMove("invite"), true);
});

for (const reason of ["match-move-illegal", "match-move-finished"]) {
  test(`a detached ${reason} is saved on wake when storage returns`, async (t) => {
    const h = recoverySession(t, {});
    const { submit, ack } = holdNextMove(t, h);
    await h.open();
    h.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
    await settle();
    const delivery = h.events.deliveries.at(-1);
    assert.ok(delivery);
    h.instance.detachFromMatchSession();
    await settle();
    ack.reject(
      Object.assign(new Error(reason), { code: "failed-precondition" }),
    );
    await settle();
    h.restoreStorage();
    h.wake();
    await settle();

    const journal = readMoveJournal(
      { storage: h.storage },
      moveDeliveryStorageKey(delivery.scope),
      (error) => assert.fail(String(error)),
    );
    assert.ok(journal?.stored);
    assert.deepEqual(journal.stored.pending, []);
    if (reason === "match-move-illegal")
      assert.equal(journal.stored.rejected, "move");
    else assert.equal(journal.stored.finished, true);
    assert.equal(submit.mock.callCount(), 1);
  });
}

test("an offline takeback queued before storage returns cannot overwrite a saved rejection", async (t) => {
  const {
    h: offline,
    create,
    state,
  } = await reopenWithHiddenRejection(t, true);
  offline.matchClient.sendMove("z", startFen, "invite");
  await settle();
  assert.equal(offline.events.deliveries.at(-1)?.hasPendingMoves, true);
  offline.restoreStorage();
  const { channel, pair } = initialPair(offline);
  channel.onSnapshot({ ...pair, revision: 2 });
  assert.equal(offline.matchClient.canSendMove("invite"), false);

  const reload = create(new Map(offline.records));
  await reload.open();
  const live = initialPair(reload);
  live.channel.onSnapshot({ ...live.pair, revision: 3 });
  await settle();
  assert.equal(state.attempts, 1);
  assert.equal(reload.matchClient.canSendMove("invite"), false);

  const { ack, submit } = holdNextMove(t, offline);
  offline.setOnline(true);
  correctGuest(offline, 4);
  await settle();
  assert.equal(submit.mock.callCount(), 1);
  assert.equal(
    moveBatchHistory(required(submit.mock.calls[0]).arguments[0]),
    firstMove + "-z",
  );
  ack.resolve(undefined);
  await settle();
  assert.equal(offline.events.deliveries.at(-1)?.hasPendingMoves, false);
});

async function savedUndo({ queuedOpening = false, ending = "none" } = {}) {
  const original = harness({
    readMatch: () => (queuedOpening ? whiteOpening([]) : hostOpening),
    submitMove: async () => new Promise(() => {}),
  });
  await original.connect();
  if (queuedOpening)
    original.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
  const { channel, pair, guest } = initialPair(original);
  const terminal = {
    ...pair,
    revision: 10,
    guestMatch: { ...guest, status: /** @type {const} */ ("surrendered") },
  };
  original.matchClient.sendMove("z", startFen, "invite");
  if (ending === "partial")
    channel.onSnapshot({ ...terminal, hostMatch: null });
  if (ending === "complete" || ending === "legacy")
    channel.onSnapshot(terminal);
  const records = new Map(original.records);
  original.authChange(null);
  original.instance.detachFromMatchSession();
  if (ending === "legacy")
    for (const key of records.keys())
      if (key.endsWith(":result")) records.delete(key);
  return { records, terminal };
}

/** @param {Storage} storage @param {string} prefix */
function failNextRead(storage, prefix, count = 1) {
  const { getItem } = storage;
  storage.getItem = (key) => {
    if (!key.includes(prefix)) return getItem(key);
    if (--count === 0) storage.getItem = getItem;
    throw new Error("storage-unavailable");
  };
}

test("a late undo reply cannot release a queued resignation or erase a restored partial result", async (t) => {
  const { records, terminal } = await savedUndo({ ending: "partial" });
  const h = recoverySession(t, { records, readMatch: () => hostOpening });
  const { ack, submit } = holdNextMove(t, h);
  await h.open();
  h.matchClient.sendMove("z", startFen, "invite");
  assert.equal(h.matchClient.surrender(), true);
  await settle();
  assert.equal(submit.mock.callCount(), 1);

  h.restoreStorage();
  const { channel, pair } = initialPair(h);
  channel.onSnapshot({ ...pair, revision: 2 });
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  ack.resolve(undefined);
  await settle();
  assert.equal(h.events.surrenders.length, 0);

  const reload = recoverySession(
    t,
    {
      records: new Map(records),
      readMatch: () => hostOpening,
    },
    "enabled",
  );
  const retry = holdNextMove(t, reload);
  await reload.connect();
  assert.equal(reload.matchClient.canSendMove("invite"), false);
  assert.equal(reload.matchClient.isAwaitingMatchResult(), true);
  const final = { ...terminal, hostMatch: whiteOpening([firstMove, "z"]) };
  initialPair(reload).channel.onSnapshot(final);
  channel.onSnapshot(final);
  await settle();
  assert.equal(h.events.surrenders.length, 0);
  assert.equal(h.writes.counts().surrenders, 0);
  assert.equal(retry.submit.mock.callCount(), 0);
  assert.equal(reload.board()?.verifiedResult?.revision, final.revision);
});

test("a single failed admission read cannot erase a saved finish", async (t) => {
  const { records, terminal } = await savedUndo({ ending: "complete" });
  const h = recoverySession(
    t,
    { records, readMatch: () => hostOpening },
    "enabled",
  );
  failNextRead(h.storage, "pending-moves:");
  await h.open();
  assert.equal(h.matchClient.canSendMove("invite"), false);
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  initialPair(h).channel.onSnapshot(terminal);
  assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  assert.equal(h.matchClient.canSendMove("invite"), false);
});

test("an unreadable End Match cannot let an older winner bypass a saved finish", async (t) => {
  const { records, terminal } = await savedUndo({ ending: "complete" });
  const h = recoverySession(
    t,
    {
      records,
      initial: response(snapshot({ revision: 2 })),
      readMatch: () => ({ ...hostOpening, status: "surrendered" }),
    },
    "enabled",
  );
  const storage = h.storage;
  const { getItem } = storage;
  storage.getItem = (key) => {
    if (key.includes("pending-rematch-ends:")) throw new Error("unavailable");
    return getItem(key);
  };
  await h.open();
  assert.equal(h.events.updates.length, 0);
  storage.getItem = getItem;
  h.wake();
  await settle();
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  initialPair(h).channel.onSnapshot(terminal);
  assert.equal(h.board()?.verifiedResult?.revision, terminal.revision);
  assert.equal(h.currentMatch()?.status, "active");
});

test("a corrected final replaces the displayed surrender even when the move history is identical", async (t) => {
  const { records, terminal } = await savedUndo({ ending: "complete" });
  const h = recoverySession(t, {
    records,
    initial: response(snapshot({ revision: 2 })),
    readMatch: () => ({ ...hostOpening, status: "surrendered" }),
  });
  await h.open();
  assert.equal(h.currentMatch()?.status, "surrendered");
  h.restoreStorage();
  initialPair(h).channel.onSnapshot(terminal);
  await settle();
  const pair = h.matchClient.getCachedHistoricalMatchPair("invite");
  assert.equal(pair?.hostMatch?.status, "active");
  assert.equal(pair?.guestMatch?.status, "surrendered");
  assert.equal(h.currentMatch()?.status, "active");
});

for (const trigger of [
  "reconnect",
  "wake",
  "snapshot",
  "End Match",
  "Play Again",
]) {
  test(`a newer saved finish displaces an older displayed winner on ${trigger}`, async (t) => {
    const { records, terminal } = await savedUndo({ ending: "complete" });
    const h = recoverySession(t, {
      records,
      initial: response(snapshot({ revision: 2 })),
      readMatch: () => ({ ...hostOpening, status: "surrendered" }),
    });
    const end = t.mock.method(h.api, "endRematchViaApi");
    const propose = t.mock.method(h.api, "proposeRematchViaApi");
    await h.open();
    assert.equal(h.board()?.verifiedResult?.revision, 2);
    const { channel, pair } = initialPair(h);
    const verify = () => h.board()?.verifiedResult;
    const moves = h.events.deliveries.at(-1);
    assert.ok(moves);
    h.restoreStorage();
    if (trigger === "reconnect") await h.open();
    if (trigger === "wake") h.wake();
    if (trigger === "snapshot") channel.onSnapshot({ ...pair, revision: 3 });
    if (trigger === "End Match")
      assert.equal(h.matchClient.sendEndMatchIndicator(), false);
    if (trigger === "Play Again")
      assert.equal(h.matchClient.sendRematchProposal(), false);
    await settle();
    assert.equal(end.mock.callCount(), 0);
    assert.equal(propose.mock.callCount(), 0);
    const journal = readMoveJournal(
      { storage: h.storage },
      moveDeliveryStorageKey(moves.scope),
      (error) => assert.fail(String(error)),
    );
    assert.equal(journal?.checkpoint?.revision, terminal.revision);
    assert.equal(verify()?.revision, undefined);
    assert.equal(h.matchClient.isAwaitingMatchResult(), true);
    const current = initialPair(h).channel;
    current.onSnapshot({ ...pair, revision: terminal.revision - 1 });
    assert.equal(verify()?.revision, undefined);
    current.onSnapshot(terminal);
    await settle();
    assert.equal(verify()?.revision, terminal.revision);
    assert.equal(h.currentMatch()?.status, "active");
    assert.equal(h.matchClient.isAwaitingMatchResult(), false);
    assert.equal(h.matchClient.sendEndMatchIndicator(), true);
    await settle();
    assert.equal(end.mock.callCount(), 1);
  });
}

for (const { trigger, moves } of [
  { trigger: "wake" },
  { trigger: "move preparation" },
  { trigger: "wake", moves: true },
  { trigger: "move preparation", moves: true },
]) {
  test(`an empty ${moves ? "move journal" : "End Match"} lookup releases the blocked board on ${trigger} without another snapshot`, async (t) => {
    const records = new Map();
    if (moves) {
      const old = recoverySession(
        t,
        { records, surrender: () => new Promise(() => {}) },
        "enabled",
      );
      await old.open();
      assert.equal(old.matchClient.surrender(), true);
      assert.equal(old.matchClient.sendEndMatchIndicator(), true);
      assert.ok(old.pendingEnd()?.checkpoint);
    }
    const h = recoverySession(t, { records: new Map(records) }, "enabled");
    h.setOnline(false);
    const restore = blockReads(
      h,
      moves ? "pending-moves:" : "pending-rematch-ends:",
    );
    await h.open();
    assert.equal(h.matchClient.canSendMove("invite"), false);
    restore();
    if (trigger === "wake") h.wake();
    else assert.equal(h.matchClient.prepareMove("invite"), true);
    await settle();
    assert.equal(h.events.bootstrapReads.length, 1);
    assert.equal(h.currentMatch()?.flatMovesString, "");
    assert.equal(h.matchClient.canSendMove("invite"), true);
    h.setOnline(true);
    const { submit, ack } = holdNextMove(t, h);
    h.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
    await settle();
    assert.equal(submit.mock.callCount(), 1);
    ack.resolve(undefined);
    await settle();
  });
}

for (const action of ["queued undo", "resignation"]) {
  test(`a failed End Match lookup during storage recovery cannot release a ${action} past a saved finish`, async (t) => {
    const { records, terminal } = await savedUndo({ ending: "complete" });
    const h = recoverySession(t, { records, readMatch: () => hostOpening });
    const { submit } = holdNextMove(t, h);
    await h.open();
    if (action === "queued undo") {
      h.setOnline(false);
      h.matchClient.sendMove("z", startFen, "invite");
      assert.equal(h.currentMatch()?.flatMovesString, firstMove + "-z");
      h.setOnline(true);
    }
    h.restoreStorage();
    failNextRead(h.storage, "pending-rematch-ends:");
    if (action === "queued undo") h.wake();
    else assert.equal(h.matchClient.surrender(), false);
    await settle();
    assert.equal(submit.mock.callCount(), 0);
    assert.equal(h.events.surrenders.length, 0);

    h.wake();
    await settle();
    assert.equal(h.matchClient.isAwaitingMatchResult(), true);
    initialPair(h).channel.onSnapshot(terminal);
    assert.equal(h.matchClient.isAwaitingMatchResult(), false);
    assert.equal(h.matchClient.canSendMove("invite"), false);
    assert.equal(submit.mock.callCount(), 0);
    assert.equal(h.events.surrenders.length, 0);
  });
}

/** @param {TestContext} t @param {string} ending */
async function reconnectAfterFinish(t, ending, guestId = "guest") {
  const { records, terminal } = await savedUndo({ ending });
  const { h, state } = await rejectOnConflictingBoard(t, records, {
    guestId,
    input: "l10,6;l9,6",
  });
  state.corrected = true;
  h.restoreStorage();
  const submit = t.mock.method(h.api, "submitMoveViaApi");
  await h.connect();
  const { channel, pair } = initialPair(h);
  assert.equal(h.matchClient.canSendMove("invite"), false);
  channel.onSnapshot({ ...pair, revision: 3 });
  assert.equal(h.matchClient.canSendMove("invite"), false);
  assert.equal(submit.mock.callCount(), 0);
  return { h, channel, pair, terminal };
}

for (const ending of ["complete", "partial"]) {
  test(`a saved ${ending} surrender survives a rejection while storage is blocked`, async (t) => {
    const { h, channel, terminal } = await reconnectAfterFinish(t, ending);
    assert.equal(h.matchClient.isAwaitingMatchResult(), true);
    channel.onSnapshot({ ...terminal, revision: 9 });
    assert.equal(h.matchClient.isAwaitingMatchResult(), true);
    channel.onSnapshot(terminal);
    assert.equal(h.matchClient.isAwaitingMatchResult(), false);
    assert.equal(h.matchClient.canSendMove("invite"), false);
  });
}

test("a saved legacy finish requires explicit room confirmation after a rejection", async (t) => {
  const { h, channel, pair } = await reconnectAfterFinish(t, "legacy");
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  h.api.readMatchSyncViaApi = async (_id, _round, _provider, options) => {
    assert.equal(options?.checkResult, true);
    return { ok: true, snapshot: { ...pair, revision: 4 }, unsealed: true };
  };
  const result = await channel.readMatches(new AbortController().signal);
  channel.onSnapshot(result.snapshot, false, result.snapshot);
  assert.equal(h.matchClient.canSendMove("invite"), true);
});

test("a saved surrender with a replacement guest requires a current pair before storing a new takeback", async (t) => {
  const { h, channel, pair } = await reconnectAfterFinish(
    t,
    "complete",
    "other",
  );
  assert.equal(pair.guestPlayerId, "other");
  const next = { ...pair, revision: 11 };
  channel.onSnapshot(next);
  assert.equal(h.matchClient.canSendMove("invite"), true);
  await checkOfflineUndo(t, h, next);
});

test("a saved pending undo survives a rejection and holds End Match until acknowledged", async (t) => {
  const { records } = await savedUndo();
  const { h, state, create } = await rejectOnConflictingBoard(t, records, {
    input: "l10,6;l9,6",
  });
  h.restoreStorage();
  const { submit, ack } = holdNextMove(t, h);
  const end = t.mock.method(h.api, "endRematchViaApi");
  await h.connect();
  assert.equal(submit.mock.callCount(), 0);
  assert.equal(h.matchClient.canSendMove("invite"), false);
  const interrupted = create(new Map(records), "enabled");
  await interrupted.open();
  assert.equal(state.attempts, 1);
  assert.equal(interrupted.matchClient.canSendMove("invite"), false);
  interrupted.instance.detachFromMatchSession();
  h.instance.detachFromMatchSession();
  await settle();

  state.corrected = true;
  await h.connect();
  const { channel, pair } = initialPair(h);
  channel.onSnapshot({ ...pair, revision: 3 });
  assert.equal(h.matchClient.sendEndMatchIndicator(), true);
  await settle();
  assert.equal(end.mock.callCount(), 0);
  assert.ok(h.pendingEnd());
  assert.equal(submit.mock.callCount(), 1);
  assert.equal(
    moveBatchHistory(required(submit.mock.calls[0]).arguments[0]),
    firstMove + "-z",
  );
  ack.resolve(undefined);
  await settle();
  assert.equal(end.mock.callCount(), 1);
  assert.equal(h.pendingEnd(), null);
});

/** @param {TestContext} t */
async function offlineOpening(t, revision = 1) {
  const original = recoverySession(
    t,
    { initial: response(snapshot({ revision })) },
    "enabled",
  );
  original.setOnline(false);
  await original.open();
  original.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
  assert.equal(original.events.deliveries.at(-1)?.hasPendingMoves, true);
  return original.records;
}

for (const { reason, leave } of [
  { reason: "match-move-illegal" },
  { reason: "match-invalid" },
  { reason: "match-move-illegal", leave: true },
]) {
  test(`a saved move rejected with ${reason} stays retired after ${leave ? "navigation" : "reconnect"} while storage was unavailable`, async (t) => {
    const h = recoverySession(t, { records: new Map(await offlineOpening(t)) });
    const { submit, ack } = holdNextMove(t, h);
    await h.open();
    h.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
    await settle();
    ack.reject(
      Object.assign(new Error(reason), { code: "failed-precondition" }),
    );
    await settle();
    assert.equal(h.events.bootstrapReads.length, 2);
    assert.equal(h.matchClient.canSendMove("invite"), true);
    if (leave) {
      h.instance.detachFromMatchSession();
      await settle();
      assert.equal(h.writes.counts().moves, 0);
    }
    const retry = holdNextMove(t, h);
    h.restoreStorage();
    h.wake();
    await settle();
    await h.open();
    assert.equal(submit.mock.callCount(), 1);
    assert.equal(retry.submit.mock.callCount(), 0);
    assert.equal(h.matchClient.canSendMove("invite"), true);
    assert.equal(h.currentMatch()?.flatMovesString, "");
    const delivery = h.events.deliveries.at(-1);
    assert.ok(delivery);
    assert.equal(h.records.has(moveDeliveryStorageKey(delivery.scope)), false);
    h.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
    await settle();
    assert.equal(retry.submit.mock.callCount(), 1);
    retry.ack.resolve(undefined);
    await settle();
    assert.equal(h.currentMatch()?.flatMovesString, firstMove);
  });
}

test("a deliberate retry made before storage returns survives removal of the old rejected branch", async (t) => {
  const old = recoverySession(t, {}, "enabled");
  old.setOnline(false);
  await old.open();
  old.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
  old.matchClient.sendMove("z", startFen, "invite");
  const h = recoverySession(t, { records: new Map(old.records) });
  const first = holdNextMove(t, h);
  await h.open();
  h.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
  await settle();
  first.ack.reject(
    Object.assign(new Error("match-invalid"), { code: "failed-precondition" }),
  );
  await settle();
  const retry = holdNextMove(t, h);
  h.setOnline(false);
  h.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
  h.restoreStorage();
  h.setOnline(true);
  await h.open();
  assert.deepEqual(
    retry.submit.mock.calls.map(({ arguments: [call] }) =>
      moveBatchHistory(call),
    ),
    [firstMove],
  );
  retry.ack.resolve(undefined);
  await settle();
  assert.equal(h.currentMatch()?.flatMovesString, firstMove);
});

for (const reason of ["match-move-illegal", "match-invalid"]) {
  test(`a detached ${reason} cannot replay the same move from storage`, async (t) => {
    const h = recoverySession(t, { records: new Map(await offlineOpening(t)) });
    const { submit, ack } = holdNextMove(t, h);
    await h.open();
    h.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
    await settle();
    assert.equal(submit.mock.callCount(), 1);
    h.instance.detachFromMatchSession();
    ack.reject(
      Object.assign(new Error(reason), { code: "failed-precondition" }),
    );
    await settle();
    h.restoreStorage();
    h.wake();
    await settle();
    assert.equal(submit.mock.callCount(), 1);
    const reload = recoverySession(
      t,
      { records: new Map(h.records) },
      "enabled",
    );
    const replay = holdNextMove(t, reload);
    await reload.connect();
    assert.equal(replay.submit.mock.callCount(), 0);
    assert.equal(reload.matchClient.canSendMove("invite"), true);
  });
}

for (const saved of ["opening", "empty", "finish"]) {
  test(`a detached wake retries a failed End Match lookup (${saved})`, async (t) => {
    const h = recoverySession(
      t,
      saved === "opening"
        ? { records: new Map(await offlineOpening(t)) }
        : saved === "finish"
          ? {
              records: (await savedUndo({ ending: "complete" })).records,
              readMatch: () => hostOpening,
            }
          : {},
    );
    const { submit, ack } = holdNextMove(t, h);
    await h.open();
    const { channel, pair } = initialPair(h);
    const gate = Promise.withResolvers();
    const read = t.mock.method(h.api, "readMatchSyncViaApi", async () => {
      await gate.promise;
      return { ok: true, snapshot: { ...pair, revision: 3 } };
    });
    h.restoreStorage();
    failNextRead(h.storage, "pending-rematch-ends:");
    channel.onSnapshot({ ...pair, revision: 2 });
    h.instance.detachFromMatchSession();
    await settle();
    assert.equal(read.mock.callCount(), 0);
    h.wake();
    await settle();
    assert.equal(submit.mock.callCount(), 0);
    assert.equal(read.mock.callCount(), Number(saved === "opening"));
    gate.resolve(undefined);
    ack.resolve(undefined);
    await settle();
    assert.deepEqual(
      submit.mock.calls.map((call) => moveBatchHistory(call.arguments[0])),
      saved === "opening" ? [firstMove] : [],
    );
    assert.equal(h.writes.counts().moves, 0);
  });
}

const otherOpening = whiteOpening(["l10,6;l9,6"]);

for (const [scenario, attempts] of /** @type {const} */ ([
  ["first", [hostOpening, otherOpening]],
  ["last", [otherOpening, hostOpening]],
  [
    "during a long outage",
    [
      hostOpening,
      ...[3, 4, 5, 6, 7].flatMap((i) =>
        [-1, 0, 1].map((offset) => whiteOpening([`l10,${i};l9,${i + offset}`])),
      ),
    ],
  ],
])) {
  test(`a saved opening rejected ${scenario} stays retired across multiple rejections`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const h = recoverySession(t, { records: new Map(await offlineOpening(t)) });
    await h.open();
    const { pair } = initialPair(h);
    for (const move of attempts) {
      t.mock.timers.tick(3000);
      const { submit, ack } = holdNextMove(t, h);
      h.matchClient.sendMove(move.flatMovesString, move.fen, "invite");
      await settle();
      assert.equal(submit.mock.callCount(), 1);
      if (move === attempts.at(-1)) h.instance.detachFromMatchSession();
      ack.reject(
        Object.assign(new Error("match-move-illegal"), {
          code: "failed-precondition",
        }),
      );
      await settle();
    }
    const retry = holdNextMove(t, h);
    h.api.readMatchSyncViaApi = async () => ({ ok: true, snapshot: pair });
    h.restoreStorage();
    h.wake();
    await settle();
    assert.equal(retry.submit.mock.callCount(), 0);
    await h.open();
    assert.equal(retry.submit.mock.callCount(), 0);
    h.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
    await settle();
    assert.equal(retry.submit.mock.callCount(), 1);
    retry.ack.resolve(undefined);
    await settle();
  });
}

/** @param {ReturnType<typeof recoverySession>} h */
function queueOpeningEnd(h, undo = false) {
  h.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
  if (undo) h.matchClient.sendMove("z", startFen, "invite");
  assert.equal(h.matchClient.surrender(), true);
  assert.equal(h.matchClient.sendEndMatchIndicator(), true);
}

/** @param {TestContext} t */
async function endWithFullMoveStorage(t, inline = false) {
  const original = recoverySession(t, {}, "enabled");
  original.setOnline(false);
  await original.open();
  const storage = original.storage;
  const { setItem } = storage;
  let full = false;
  storage.setItem = (key, text) => {
    if (
      key.includes("pending-moves:") &&
      (full || (inline && key.endsWith(":result")))
    )
      throw new Error("quota");
    setItem(key, text);
  };
  queueOpeningEnd(original);
  full = true;
  return original;
}

for (const longer of ["saved", "local"]) {
  test(`restoring End Match preserves the ${longer} queued takeback`, async (t) => {
    const saved = recoverySession(t, {}, "enabled");
    saved.setOnline(false);
    await saved.open();
    queueOpeningEnd(saved, longer === "saved");
    const local = recoverySession(t, { records: new Map(saved.records) });
    local.setOnline(false);
    await local.open();
    queueOpeningEnd(local, longer === "local");
    local.restoreStorage();
    local.wake();
    await settle();
    assert.equal(
      local.pendingEnd()?.operationId,
      saved.pendingEnd()?.operationId,
    );
    assert.equal(local.pendingEnd()?.queuedThrough, firstMove + "-z");
  });
}

for (const { scenario, repeat, delayed, disputed, failedReads } of [
  { scenario: "one failed read", failedReads: 1 },
  { scenario: "two failed reads during admission", failedReads: 2 },
  { scenario: "unavailable storage" },
  { scenario: "a disputed bootstrap and a failed move lookup", disputed: true },
  { scenario: "a second pending resignation", repeat: true, delayed: true },
  { scenario: "a second confirmed resignation", repeat: true },
]) {
  test(`the saved End Match checkpoint prevents stale replay after ${scenario}`, async (t) => {
    const original = await endWithFullMoveStorage(t);
    const { pair, channel, guest } = initialPair(original);
    const final = {
      ...pair,
      revision: 3,
      guestMatch: { ...guest, status: /** @type {const} */ ("surrendered") },
    };
    channel.onSnapshot({ ...final, hostMatch: null });
    const saved = original.pendingEnd();
    assert.equal(saved?.checkpoint?.recovery, "finish");
    const h = recoverySession(t, {
      records: new Map(original.records),
      surrender: () => (delayed ? new Promise(() => {}) : {}),
    });
    if (failedReads) {
      h.restoreStorage();
      failNextRead(h.storage, "pending-rematch-ends:", failedReads);
    }
    if (disputed)
      servePair(h, whiteOpening([]), { ...guest, fen: scored.guestMatch.fen });
    const { submit } = holdNextMove(t, h);
    const end = t.mock.method(h.api, "endRematchViaApi");
    await h.open();
    if (repeat) {
      h.setOnline(false);
      assert.equal(h.matchClient.surrender(), true);
      assert.equal(h.matchClient.sendEndMatchIndicator(), true);
      await settle();
      h.setOnline(true);
    }
    assert.equal(submit.mock.callCount(), 0);
    h.restoreStorage();
    if (disputed) {
      assert.equal(h.matchClient.isAwaitingMatchResult(), true);
      failNextRead(h.storage, "pending-moves:");
    }
    h.wake();
    await settle();
    assert.equal(submit.mock.callCount(), 0);
    const live = initialPair(h);
    live.channel.onSnapshot(live.pair);
    await settle();
    assert.equal(submit.mock.callCount(), 0);
    assert.equal(h.matchClient.prepareMove("invite"), false);
    assert.equal(end.mock.callCount(), 0);
    live.channel.onSnapshot(final);
    await settle();
    assert.equal(submit.mock.callCount(), 0);
    assert.equal(end.mock.callCount(), 1);
    assert.equal(
      end.mock.calls[0]?.arguments[0].operationId,
      saved.operationId,
    );
    assert.equal(h.pendingEnd(), null);
  });
}

test("returning to an invite restores the saved close before selecting a pending proposal", async (t) => {
  const original = recoverySession(t, {}, "enabled");
  original.setOnline(false);
  await original.open();
  original.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
  assert.equal(original.matchClient.sendEndMatchIndicator(), true);
  const h = recoverySession(
    t,
    { records: new Map(original.records) },
    "enabled",
  );
  h.setOnline(false);
  const restore = blockReads(h, "pending-rematch-ends:");
  await h.open();
  h.instance.detachFromMatchSession();
  await settle();
  assert.equal(h.writes.counts().moves, 1);

  restore();
  h.setResponse(
    response(
      snapshot({
        revision: 4,
        hostRematches: { state: "open", indices: [1] },
      }),
    ),
  );
  await h.connect();
  assert.deepEqual(
    h.events.bootstrapReads.map((read) => read.selection),
    ["current", "approved"],
  );
  assert.equal(h.context()?.matchId, "invite");
  assert.equal(h.events.ui.includes("pending-rematch"), false);
  assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), true);
});

for (const { timing, offline, detached, onlyEndHidden } of [
  { timing: "on click" },
  { timing: "while offline", offline: true },
  { timing: "after leaving", offline: true, detached: true },
  { timing: "with only the End Match lookup blocked", onlyEndHidden: true },
  {
    timing: "with only the End Match lookup blocked while offline",
    onlyEndHidden: true,
    offline: true,
  },
]) {
  test(`a fresh close survives restoration of an obsolete resignation ${timing}`, async (t) => {
    const original = recoverySession(
      t,
      { surrender: () => new Promise(() => {}) },
      "enabled",
    );
    await original.open();
    assert.equal(original.matchClient.surrender(), true);
    assert.equal(original.matchClient.sendEndMatchIndicator(), true);
    const saved = original.pendingEnd();
    assert.ok(saved?.afterSurrender);
    const h = recoverySession(t, {
      records: new Map(original.records),
      initial: response(snapshot({ revision: 5 })),
      readMatch: () => ({ ...hostOpening, status: "surrendered" }),
    });
    const end = t.mock.method(h.api, "endRematchViaApi");
    let restore = h.restoreStorage;
    if (onlyEndHidden) {
      h.restoreStorage();
      restore = blockReads(h, "pending-rematch-ends:");
    }
    await h.open();
    assert.equal(
      h.board()?.verifiedResult?.hostMatch?.flatMovesString,
      firstMove,
    );
    if (offline) h.setOnline(false);
    else if (!onlyEndHidden) restore();
    if (onlyEndHidden) assert.equal(h.matchClient.sendRematchProposal(), false);
    assert.equal(h.matchClient.sendEndMatchIndicator(false), true);
    const accepted = h.writes.pendingEnd(
      saved.loginUid,
      saved.inviteId,
    )?.operationId;
    assert.ok(accepted);
    assert.notEqual(accepted, saved.operationId);
    if (detached) h.instance.detachFromMatchSession();
    if (offline || onlyEndHidden) {
      await settle();
      assert.equal(end.mock.callCount(), 0);
      restore();
      h.wake();
    }
    if (offline) {
      await settle();
      assert.equal(end.mock.callCount(), 0);
      assert.equal(h.pendingEnd()?.operationId, accepted);
      h.setOnline(true);
      h.wake();
    }
    await settle();
    assert.equal(end.mock.callCount(), 1);
    assert.equal(end.mock.calls[0]?.arguments[0].operationId, accepted);
    assert.equal(h.pendingEnd(), null);
    if (!detached)
      assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), true);
  });
}

/** @param {TestContext} t */
async function savedEndWithLaterJournal(t) {
  const original = recoverySession(t, {}, "enabled");
  original.setOnline(false);
  await original.open();
  queueOpeningEnd(original, true);
  const storage = original.storage;
  const { setItem } = storage;
  storage.setItem = (key, text) => {
    if (key.includes("pending-rematch-ends:")) throw new Error("quota");
    setItem(key, text);
  };
  const { pair, channel, guest } = initialPair(original);
  const final = {
    ...pair,
    revision: 10,
    hostMatch: hostOpening,
    guestMatch: { ...guest, status: /** @type {const} */ ("surrendered") },
  };
  channel.onSnapshot(final);
  await settle();
  assert.equal(original.pendingEnd()?.checkpoint?.revision, 1);
  const close = new Map(
    [...original.records].filter(([key]) =>
      key.includes("pending-rematch-ends:"),
    ),
  );
  assert.equal(close.size, 1);
  return { records: new Map(original.records), close, pair, guest, final };
}

for (const mode of [
  "resignation",
  "ready",
  "stale result",
  "exhausted checks",
]) {
  test(`background verification settles a legacy finished journal and close (${mode})`, async (t) => {
    const exhausted = mode === "exhausted checks";
    if (exhausted) t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const { records, final, close } = await savedEndWithLaterJournal(t);
    for (const key of records.keys())
      if (key.endsWith(":result")) records.delete(key);
    if (mode === "ready" || exhausted) {
      for (const [key, text] of close) {
        const saved = JSON.parse(text);
        delete saved.record.afterSurrender;
        delete saved.record.checkpoint;
        delete saved.record.queuedThrough;
        records.set(key, JSON.stringify(saved));
      }
    }
    const h = recoverySession(
      t,
      { records, readMatch: () => hostOpening },
      "enabled",
    );
    const saved = h.pendingEnd();
    assert.ok(saved);
    const end = t.mock.method(h.api, "endRematchViaApi");
    const read = t.mock.method(h.api, "readMatchSyncViaApi", async () => ({
      ok: true,
      snapshot: exhausted
        ? {
            ...final,
            revision: 2,
            guestMatch: { ...final.guestMatch, status: "active" },
          }
        : final,
    }));
    if (exhausted) {
      await h.open();
      for (const delay of [1000, 2000, 4000, 8000]) {
        t.mock.timers.tick(delay);
        await settle();
      }
      assert.equal(read.mock.callCount(), 4);
      assert.equal(end.mock.callCount(), 0);
      initialPair(h).channel.onSnapshot(final);
      await settle();
      assert.equal(h.board()?.verifiedResult?.revision, final.revision);
      assert.equal(end.mock.callCount(), 1);
    } else if (mode === "stale result") {
      read.mock.mockImplementationOnce(async () => ({
        ok: true,
        snapshot: { ...final, hostMatch: whiteOpening([]) },
      }));
      h.wake();
      await settle();
      assert.equal(end.mock.callCount(), 0);
      assert.equal(h.pendingEnd()?.operationId, saved.operationId);
    }
    h.wake();
    await settle();
    h.wake();
    await settle();
    assert.equal(
      read.mock.callCount(),
      exhausted ? 4 : mode === "stale result" ? 2 : 1,
    );
    assert.equal(end.mock.callCount(), 1);
    assert.equal(
      end.mock.calls[0]?.arguments[0].operationId,
      saved.operationId,
    );
    assert.equal(h.pendingEnd(), null);
  });
}

test("a verified result observed during a blocked lookup constrains the next winner", async (t) => {
  const { close, pair, final } = await savedEndWithLaterJournal(t);
  const h = recoverySession(t, { records: close }, "enabled");
  const end = t.mock.method(h.api, "endRematchViaApi");
  const restore = blockReads(h);
  await h.open();
  const { channel } = initialPair(h);
  channel.onSnapshot(final);
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  restore();
  channel.onSnapshot({
    ...pair,
    revision: 11,
    hostMatch: { ...whiteOpening([]), status: "surrendered" },
  });
  await settle();
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  assert.equal(end.mock.callCount(), 0);
  channel.onSnapshot({ ...final, revision: 12 });
  await settle();
  assert.equal(h.currentMatch()?.flatMovesString, firstMove);
  assert.equal(end.mock.callCount(), 1);
});

for (const source of ["partial result", "recent finish"]) {
  for (const events of orders(["wake", "readmission", "conflicting winner"])) {
    test(`a saved close respects a ${source} through ${events.join(" → ")}`, async (t) => {
      const { close, pair, final } = await savedEndWithLaterJournal(t);
      const h = recoverySession(t, { records: close });
      const end = t.mock.method(h.api, "endRematchViaApi");
      h.setOnline(false);
      const partial = source === "partial result";
      if (partial) h.restoreStorage();
      const restore = partial ? blockReads(h) : h.restoreStorage;
      await h.open();
      initialPair(h).channel.onSnapshot(
        partial ? { ...final, hostMatch: null } : final,
      );
      await settle();
      if (!partial) {
        h.instance.detachFromMatchSession();
        await settle();
        assert.equal(h.writes.counts().moves, 0);
      }
      const stale = { ...pair, revision: 2 };
      h.setBootstrapMatch(stale);
      h.api.readMatchSyncViaApi = async () => ({ ok: true, snapshot: stale });
      if (!partial) await h.open();
      const saved = h.pendingEnd();
      assert.ok(saved);
      restore();
      h.setOnline(true);
      for (const event of events) {
        if (event === "wake") h.wake();
        else if (event === "readmission") await h.open();
        else
          initialPair(h).channel.onSnapshot({
            ...pair,
            revision: partial ? 3 : 11,
            hostMatch: { ...whiteOpening([]), status: "surrendered" },
          });
        await settle();
        assert.equal(end.mock.callCount(), 0, event);
        assert.equal(h.matchClient.canSendMove("invite"), false, event);
        assert.equal(h.matchClient.isAwaitingMatchResult(), true, event);
        assert.equal(h.pendingEnd()?.operationId, saved.operationId, event);
      }
      initialPair(h).channel.onSnapshot({ ...final, revision: 12 });
      await settle();
      assert.equal(h.matchClient.isAwaitingMatchResult(), false);
      assert.equal(h.currentMatch()?.flatMovesString, firstMove);
      assert.equal(h.currentMatch()?.status, "active");
      assert.equal(end.mock.callCount(), 1);
      assert.equal(
        end.mock.calls[0]?.arguments[0].operationId,
        saved.operationId,
      );
      assert.equal(h.pendingEnd(), null);
    });
  }
}

for (const events of orders(["wake", "snapshot", "ack"])) {
  test(`empty storage preserves a move before resignation through ${events.join(" → ")}`, async (t) => {
    const h = recoverySession(t, {});
    const { submit, ack } = holdNextMove(t, h);
    const end = t.mock.method(h.api, "endRematchViaApi");
    await h.open();
    const { channel, pair } = initialPair(h);
    h.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
    await settle();
    assert.equal(h.matchClient.surrender(), true);
    const completion = h.matchClient.finishMatch();
    assert.equal(h.matchClient.sendEndMatchIndicator(), true);
    await settle();
    h.restoreStorage();
    let confirmed = false;
    for (const event of events) {
      if (event === "wake") h.wake();
      else if (event === "snapshot")
        channel.onSnapshot({ ...pair, revision: 2 });
      else {
        ack.resolve(undefined);
        confirmed = true;
      }
      await settle();
      assert.equal(submit.mock.callCount(), 1, event);
      assert.equal(h.events.surrenders.length, Number(confirmed), event);
      assert.ok(end.mock.callCount() <= Number(confirmed), event);
    }
    await completion;
    assert.equal(end.mock.callCount(), 1);
    assert.equal(h.pendingEnd(), null);
  });
}

/** @param {ReturnType<typeof recoverySession>} h */
function observeResultControls(h) {
  const session = createTestSession();
  session.openInvite(false);
  session.beginConnection(true);
  session.boardView.installLiveMatch("invite");
  session.completeConnection();
  const controls = { waiting: false, retry: false };
  session.bindControls({
    getCurrentSessionId: () => 1,
    isAwaitingMatchResult: () => h.matchClient.isAwaitingMatchResult(),
    isSeriesEnded: () => false,
    updateGameControlsContext(context, facts) {
      controls.waiting = context.isAwaitingMatchResult;
      controls.retry = controls.waiting && facts.matchRepairStalled;
    },
  });
  h.api.didDeferMatchResult = () => session.deferResult();
  h.api.setMatchRepairStalled = (stalled) =>
    session.setMatchRepairStalled(stalled);
  const receive = h.api.didReceiveMatchUpdates;
  h.api.didReceiveMatchUpdates = (update, active) => {
    if (!receive(update, active)) return false;
    session.finishRound(
      resignationOutcome(
        update.snapshot.hostMatch?.status === "surrendered" ? "white" : "black",
      ),
    );
    session.confirmResult();
    return true;
  };
  return { session, controls };
}

test("an unchanged winner stays visible while only the End Match key is unreadable", async (t) => {
  const h = recoverySession(
    t,
    {
      initial: response(snapshot({ revision: 5 })),
      readMatch: () => ({ ...hostOpening, status: "surrendered" }),
    },
    "enabled",
  );
  const end = t.mock.method(h.api, "endRematchViaApi");
  const restore = blockReads(h, "pending-rematch-ends:");
  const { session } = observeResultControls(h);
  await h.open();
  assert.equal(session.isGameOver, true);
  const { channel, pair } = initialPair(h);
  channel.onSnapshot({ ...pair, revision: 6 });
  assert.equal(session.isGameOver, true);
  assert.equal(h.matchClient.sendRematchProposal(), false);
  assert.equal(h.matchClient.sendEndMatchIndicator(false), true);
  await settle();
  assert.equal(end.mock.callCount(), 0);
  restore();
  h.wake();
  await settle();
  assert.equal(end.mock.callCount(), 1);
});

for (const terminalAtStart of [false, true]) {
  const actions = terminalAtStart
    ? ["End Match", "Play Again"]
    : ["move", "surrender"];
  for (const trigger of ["snapshot", "wake", ...actions]) {
    test(`a partially readable stored finish reaches the retry UI from a ${terminalAtStart ? "finished" : "playing"} board on ${trigger}`, async (t) => {
      const { records, terminal } = await savedUndo({ ending: "complete" });
      const h = recoverySession(t, {
        records,
        readMatch: () =>
          terminalAtStart
            ? { ...hostOpening, status: "surrendered" }
            : hostOpening,
      });
      const { session, controls } = observeResultControls(h);
      const reads = t.mock.method(h.api, "readMatchSyncViaApi");
      await h.open();
      assert.equal(session.isGameOver, terminalAtStart);
      h.restoreStorage();
      const restore = blockReads(h, ":result");
      const { channel, pair } = initialPair(h);
      if (trigger === "snapshot") channel.onSnapshot({ ...pair, revision: 3 });
      if (trigger === "wake") h.wake();
      if (trigger === "move")
        assert.equal(h.matchClient.prepareMove("invite"), false);
      if (trigger === "surrender")
        assert.equal(h.matchClient.surrender(), false);
      if (trigger === "End Match")
        assert.equal(h.matchClient.sendEndMatchIndicator(), false);
      if (trigger === "Play Again")
        assert.equal(h.matchClient.sendRematchProposal(), false);
      assert.equal(session.isGameOver, false);
      assert.deepEqual(controls, { waiting: true, retry: true });
      h.matchClient.retryMatchResult();
      await settle();
      assert.equal(reads.mock.callCount(), 0);
      assert.deepEqual(controls, { waiting: true, retry: true });
      restore();
      h.matchClient.retryMatchResult();
      assert.deepEqual(controls, { waiting: true, retry: false });
      channel.onSnapshot(terminal);
      await settle();
      assert.equal(session.isGameOver, true);
      assert.deepEqual(controls, { waiting: false, retry: false });
    });
  }
}

/** @param {ReturnType<typeof recoverySession>} h */
async function openWithHealthySocket(h) {
  /** @type {import("../src/connection/socketChannel.ts").SocketFeedListener<import("@mons/shared/match-sync").MatchSyncUpdate> | undefined} */
  let feed;
  h.api.MatchSyncChannel = class extends MatchSyncChannel {
    /** @param {ConstructorParameters<typeof MatchSyncChannel>[0]} options */
    constructor(options) {
      super({
        ...options,
        now: () => Date.now(),
        feed(listener) {
          feed = listener;
          listener.onAttach();
          return () => {};
        },
      });
    }
  };
  await h.open();
  /** @param {import("@mons/shared/match-sync").MatchSyncUpdate} update */
  const send = (update) => {
    assert.ok(feed);
    feed.onMessage(update, () => true);
  };
  /** @param {import("@mons/shared/match-sync").MatchSyncSnapshot} snapshot */
  const emit = (snapshot) =>
    send({ schemaVersion: 1, type: "snapshot", snapshot });
  return Object.assign(emit, { send });
}

/** @param {number} revision @returns {import("@mons/shared/match-sync").MatchSyncRevision} */
function revisionHint(revision) {
  return {
    schemaVersion: 2,
    type: "revision",
    inviteId: "invite",
    matchId: "invite",
    revision,
  };
}

/** @param {TestContext} t @param {ReturnType<typeof recoverySession>} h @param {"reload" | "detach" | "reconnect" | "End Match"} action */
async function checkHeldUndo(t, h, action) {
  const reload = action === "reload";
  const next = reload
    ? recoverySession(t, { records: new Map(h.records) }, "enabled")
    : h;
  const { submit, ack } = holdNextMove(t, next);
  const end = t.mock.method(next.api, "endRematchViaApi");
  let pair = {
    ...players,
    hostMatch: hostOpening,
    guestMatch: record("black"),
    revision: 4,
  };
  next.api.readMatchSyncViaApi = async () => ({ ok: true, snapshot: pair });
  if (action === "End Match")
    assert.equal(next.matchClient.sendEndMatchIndicator(), true);
  if (reload || action === "reconnect") {
    next.setBootstrapMatch(pair);
    await next.connect();
  }
  if (!reload) next.instance.detachFromMatchSession();
  await settle();
  assert.equal(submit.mock.callCount(), 0);
  assert.equal(end.mock.callCount(), 0);
  pair = { ...pair, revision: 7 };
  if (reload) initialPair(next).channel.onSnapshot(pair);
  else next.wake();
  await settle();
  assert.equal(submit.mock.callCount(), 1);
  assert.deepEqual(required(submit.mock.calls[0]).arguments[0].actions, [
    ["z", startFen],
  ]);
  assert.equal(end.mock.callCount(), 0);
  ack.resolve(undefined);
  await settle();
  assert.equal(end.mock.callCount(), Number(action === "End Match"));
}

for (const action of /** @type {const} */ ([
  "reload",
  "detach",
  "storage recovery",
])) {
  test(`a hint after an incomplete bootstrap holds a saved undo through ${action}`, async (t) => {
    const { records } = await savedUndo();
    const h = recoverySession(
      t,
      { records },
      action === "storage recovery" ? "blocked" : "enabled",
    );
    const incomplete = {
      ...players,
      revision: 3,
      hostMatch: hostOpening,
      guestMatch: null,
    };
    h.setBootstrapMatch(incomplete);
    h.api.readMatchSyncViaApi = () => new Promise(() => {});
    const emit = await openWithHealthySocket(h);
    emit(incomplete);
    emit.send(revisionHint(7));
    await settle();
    if (action === "storage recovery") {
      h.restoreStorage();
      h.wake();
      await settle();
    }
    await checkHeldUndo(t, h, action === "detach" ? "detach" : "reload");
  });
}

for (const trigger of ["wake", "partial update", "reconnect", "End Match"])
  test(`a saved undo discovered after a revision gap stays queued through ${trigger}`, async (t) => {
    const { records } = await savedUndo();
    const h = recoverySession(t, { readMatch: () => hostOpening }, "enabled");
    const initial = {
      ...players,
      hostMatch: hostOpening,
      guestMatch: record("black"),
      revision: 3,
    };
    h.setBootstrapMatch(initial);
    h.api.readMatchSyncViaApi = () => new Promise(() => {});
    const emit = await openWithHealthySocket(h);
    if (trigger === "partial update")
      emit({ ...initial, revision: 7, guestMatch: null });
    else emit.send(revisionHint(7));
    await settle();
    for (const [key, value] of records) h.records.set(key, value);
    if (trigger === "reconnect" || trigger === "End Match") {
      await checkHeldUndo(t, h, trigger);
    } else {
      h.wake();
      await settle();
      await checkHeldUndo(t, h, "reload");
    }
  });

for (const result of ["surrender", "timer", "score"])
  test(`a saved undo found during ${result} recovery stays guarded when leaving before reconnect`, async (t) => {
    const { records } = await savedUndo();
    const h = recoverySession(t, { records, readMatch: () => hostOpening });
    h.api.readMatchSyncViaApi = () => new Promise(() => {});
    const emit = await openWithHealthySocket(h);
    t.after(pauseBootstrap(h));
    const pair = { ...required(h.board()?.snapshot), revision: 4 };
    const guest = required(pair.guestMatch);
    const corrected = { ...pair, guestMatch: { ...guest }, revision: 5 };
    if (result === "surrender") {
      corrected.guestMatch.status = "surrendered";
      emit({ ...pair, guestMatch: corrected.guestMatch, hostMatch: null });
      emit.send(revisionHint(5));
    } else if (result === "timer") {
      corrected.guestMatch.timer = { state: "finished" };
      required(h.board()).confirmTimerClaim({
        ...pair,
        guestMatch: corrected.guestMatch,
      });
    } else {
      emit.send({
        type: "snapshot",
        schemaVersion: 3,
        snapshot: roundWire(pair, firstMove, {
          winner: "black",
          reason: "score",
        }),
      });
    }
    assert.equal(h.matchClient.isAwaitingMatchResult(), true);
    const { submit, ack } = holdNextMove(t, h);
    const end = t.mock.method(h.api, "endRematchViaApi");
    h.restoreStorage();
    if (result === "surrender")
      assert.equal(h.matchClient.sendEndMatchIndicator(), true);
    else h.wake();
    await settle();
    const delivery = required(h.events.deliveries.at(-1));
    assert.equal(delivery.hasPendingMoves, true);
    const saved = readMoveJournal(
      { storage: h.storage },
      moveDeliveryStorageKey(delivery.scope),
      (error) => assert.fail(String(error)),
    );
    assert.equal(saved?.checkpoint?.revision, result === "surrender" ? 5 : 4);
    assert.deepEqual(
      saved?.checkpoint?.recovery,
      result === "score" ? { verifyAfter: 4 } : "finish",
    );
    let repair = { ...pair, revision: result === "score" ? 4 : 5 };
    h.api.readMatchSyncViaApi = async () => ({ ok: true, snapshot: repair });
    h.instance.detachFromMatchSession();
    await settle();
    assert.equal(submit.mock.callCount(), 0);
    assert.equal(end.mock.callCount(), 0);
    repair = corrected;
    h.wake();
    await settle();
    assert.equal(submit.mock.callCount(), Number(result === "score"));
    ack.resolve(undefined);
    await settle();
    assert.equal(delivery.hasPendingMoves, false);
    assert.equal(end.mock.callCount(), Number(result === "surrender"));
  });

for (const incomplete of [false, true])
  test(`End Match restored after a hint waits for a current resignation (incomplete bootstrap=${incomplete})`, async (t) => {
    const original = recoverySession(
      t,
      { readMatch: () => hostOpening, surrender: () => new Promise(() => {}) },
      "enabled",
    );
    await original.connect();
    assert.equal(original.matchClient.surrender(), true);
    assert.equal(original.matchClient.sendEndMatchIndicator(), true);
    await settle();
    const h = recoverySession(t, {}, "enabled");
    h.setOnline(false);
    const pair = {
      ...players,
      hostMatch: hostOpening,
      guestMatch: record("black"),
      revision: 3,
    };
    h.setBootstrapMatch(incomplete ? { ...pair, guestMatch: null } : pair);
    const emit = await openWithHealthySocket(h);
    emit.send(revisionHint(7));
    for (const [key, value] of original.records) h.records.set(key, value);
    h.wake();
    await settle();
    assert.equal(h.pendingEnd()?.checkpoint?.revision, 7);
    const hostMatch = {
      ...hostOpening,
      status: /** @type {const} */ ("surrendered"),
    };
    let revision = 4;
    h.api.readMatchSyncViaApi = async () => ({
      ok: true,
      snapshot: { ...pair, hostMatch, revision },
    });
    const end = t.mock.method(h.api, "endRematchViaApi");
    h.instance.detachFromMatchSession();
    h.setOnline(true);
    h.wake();
    await settle();
    assert.equal(end.mock.callCount(), 0);
    revision = 7;
    h.wake();
    await settle();
    assert.equal(end.mock.callCount(), 1);
  });

test("a hint from a replacement guest cannot advance the previous guest's saved move checkpoint", async (t) => {
  const { records } = await savedUndo();
  const h = recoverySession(
    t,
    {
      initial: response(snapshot({ guestId: "replacement", revision: 3 })),
      records,
      readMatch: () => hostOpening,
    },
    "enabled",
  );
  h.setBootstrapMatch((pair) => ({ ...pair, guestMatch: null }));
  h.api.readMatchSyncViaApi = () => new Promise(() => {});
  const emit = await openWithHealthySocket(h);
  const delivery = required(h.events.deliveries.at(-1));
  const previous = required(delivery.lastProgress);
  assert.equal(previous.guestPlayerId, "guest");
  emit.send(revisionHint(7));
  assert.equal(h.board()?.state.catchUpTo, 7);
  assert.deepEqual(delivery.lastProgress, previous);
});

test("a detached undo resumes on a corrected checkpoint at the same revision", async (t) => {
  const h = recoverySession(t, { readMatch: () => hostOpening }, "enabled");
  h.setOnline(false);
  await h.connect();
  const { pair } = initialPair(h);
  const { submit, ack } = holdNextMove(t, h);
  h.matchClient.sendMove("z", startFen, "invite");
  h.instance.detachFromMatchSession();
  const valid = roundWire({ ...pair, revision: 3 }, firstMove);
  const invalid = {
    ...valid,
    checkpoint: {
      ...valid.checkpoint,
      black: whiteOpening(["l10,5;l9,5"]).fen,
    },
  };
  let snapshot = materializeMatch(invalid);
  h.api.readMatchSyncViaApi = async () => ({ ok: true, snapshot });
  h.setOnline(true);
  h.wake();
  await settle();
  assert.equal(submit.mock.callCount(), 0);
  snapshot = materializeMatch(valid);
  h.wake();
  await settle();
  assert.equal(submit.mock.callCount(), 1);
  assert.deepEqual(required(submit.mock.calls[0]).arguments[0].actions, [
    ["z", startFen],
  ]);
  ack.resolve(undefined);
  await settle();
});

for (const ordered of [false, true])
  test(`a verified ${ordered ? "ordered" : "legacy"} opening replaces the provisional position before the first move`, async (t) => {
    const h = recoverySession(t, {}, "enabled");
    const pair = {
      ...players,
      revision: 1,
      hostMatch: whiteOpening([]),
      guestMatch: record("black"),
    };
    h.setBootstrapMatch({
      ...pair,
      hostMatch: { ...hostOpening, flatMovesString: "" },
      guestMatch: null,
    });
    h.api.readMatchSyncViaApi = () => new Promise(() => {});
    const emit = await openWithHealthySocket(h);
    assert.equal(h.matchClient.canSendMove("invite"), false);
    if (ordered)
      emit.send({
        schemaVersion: 3,
        type: "snapshot",
        snapshot: roundWire(pair, ""),
      });
    else emit({ ...pair, revision: 2 });
    assert.equal(h.currentMatch()?.fen, startFen);
    assert.equal(h.matchClient.canSendMove("invite"), true);
    const { submit, ack } = holdNextMove(t, h);
    h.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
    await settle();
    assert.deepEqual(required(submit.mock.calls[0]).arguments[0].confirmed, {
      fen: startFen,
      flatMovesString: "",
    });
    ack.resolve(undefined);
    await settle();
  });

test("an incomplete opening blocks competing moves until the same revision verifies", async (t) => {
  const h = recoverySession(t, {}, "enabled");
  h.api.readMatchSyncViaApi = () => new Promise(() => {});
  const emit = await openWithHealthySocket(h);
  const pair = { ...required(h.board()?.snapshot), revision: 2 };
  const submit = t.mock.method(h.api, "submitMoveViaApi");
  emit({ ...pair, guestMatch: null });
  assert.equal(h.matchClient.prepareMove("invite"), false);
  h.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
  await settle();
  assert.equal(submit.mock.callCount(), 0);
  const other = whiteOpening(["l10,5;l9,5"]);
  emit.send({
    schemaVersion: 3,
    type: "snapshot",
    snapshot: roundWire({ ...pair, hostMatch: other }, other.flatMovesString),
  });
  assert.equal(h.currentMatch()?.fen, other.fen);
  assert.equal(h.matchClient.canSendMove("invite"), true);
});

test("the first repair after a same-login replacement checks both confirmed histories", async (t) => {
  const h = recoverySession(t, {}, "enabled");
  t.after(h.instance.subscribeToAuthChanges(() => {}));
  h.api.readMatchSyncViaApi = () => new Promise(() => {});
  const emit = await openWithHealthySocket(h);
  const initial = required(h.board()?.snapshot);
  emit({ ...initial, revision: 2, hostMatch: hostOpening });
  h.authChange({ uid: "login", generation: "replacement" });
  await settle();
  assert.equal(h.board()?.progress, null);
  emit.send(revisionHint(4));
  emit({ ...initial, revision: 4, hostMatch: whiteOpening(["l10,5;l9,5"]) });
  assert.equal(h.matchClient.canSendMove("invite"), false);
  const hostMatch = whiteOpening([firstMove, "l9,4;l8,5"]);
  emit({ ...initial, revision: 4, hostMatch });
  assert.equal(h.currentMatch()?.fen, hostMatch.fen);
  assert.equal(h.matchClient.canSendMove("invite"), true);
});

for (const gap of [
  "a hint",
  "a buffered move",
  "a rejected position",
  "a rejected result",
])
  test(`same-login replacement during ${gap} preserves the confirmed prefix and blocks competing moves`, async (t) => {
    const h = recoverySession(t, { readMatch: () => hostOpening }, "enabled");
    t.after(h.instance.subscribeToAuthChanges(() => {}));
    h.api.readMatchSyncViaApi = () => new Promise(() => {});
    const submit = t.mock.method(h.api, "submitMoveViaApi");
    const emit = await openWithHealthySocket(h);
    const initial = required(h.board()?.snapshot);
    const second = "l9,4;l8,5";
    const hostMatch = whiteOpening([firstMove, second]);
    const current = { ...initial, revision: 3, hostMatch };
    const publish = (/** @type {typeof initial} */ pair) =>
      emit.send({
        schemaVersion: 3,
        type: "snapshot",
        snapshot: roundWire(pair, required(pair.hostMatch).flatMovesString),
      });
    publish(initial);
    if (gap === "a hint") emit.send(revisionHint(3));
    else if (gap === "a buffered move")
      emit.send({
        ...revisionHint(3),
        type: "delta",
        schemaVersion: 3,
        baseRevision: 2,
        playerId: "host",
        from: 1,
        append: second,
        checkpoint: hostMatch.fen,
      });
    else
      emit.send({
        schemaVersion: 3,
        type: "snapshot",
        snapshot: roundWire(
          { ...current, revision: 2 },
          hostMatch.flatMovesString + "|",
          gap === "a rejected result"
            ? { reason: "score", winner: "white" }
            : null,
        ),
      });
    await settle();
    assert.equal(h.matchClient.canSendMove("invite"), false);
    h.authChange({ uid: "login", generation: "replacement" });
    await settle();
    assert.equal(h.matchClient.canSendMove("invite"), false);
    h.matchClient.sendMove(second, hostMatch.fen, "invite");
    await settle();
    assert.equal(submit.mock.callCount(), 0);
    publish({ ...current, hostMatch: whiteOpening(["l10,5;l9,5"]) });
    assert.equal(h.matchClient.canSendMove("invite"), false);
    publish(current);
    assert.equal(h.matchClient.canSendMove("invite"), true);
    assert.equal(h.currentMatch()?.fen, hostMatch.fen);
    assert.equal(h.board()?.progress?.hostMoves, hostMatch.flatMovesString);
  });

for (const ordered of [false, true])
  for (const reason of /** @type {const} */ (["timer", "surrender"]))
    test(`a ${ordered ? "v3" : "v2"} ${reason} repair that fills the missing seat behind a hint still holds the result`, async (t) => {
      const h = recoverySession(t, {}, "enabled");
      const emit = await openWithHealthySocket(h);
      const pair = required(h.board()?.snapshot);
      const guest = { ...required(pair.guestMatch) };
      if (reason === "timer") guest.timer = { state: "finished" };
      else guest.status = "surrendered";
      const final = { ...pair, revision: 2, guestMatch: guest };
      const result = /** @type {const} */ ({
        reason,
        winner: reason === "timer" ? "black" : "white",
      });
      const wire = roundWire(final, "", result);
      const gate = Promise.withResolvers();
      h.api.readMatchSyncViaApi = async () => {
        await gate.promise;
        return { ok: true, snapshot: ordered ? materializeMatch(wire) : final };
      };
      emit({ ...pair, revision: 2, guestMatch: null });
      await settle();
      emit.send(revisionHint(3));
      gate.resolve(undefined);
      await settle();
      assert.equal(h.matchClient.isAwaitingMatchResult(), true);
      emit({ ...pair, revision: 3 });
      assert.equal(h.matchClient.canSendMove("invite"), false);
      emit.send({
        type: "snapshot",
        schemaVersion: 3,
        snapshot: { ...wire, revision: 3 },
      });
      assert.equal(h.board()?.verifiedResult?.revision, 3);
      assert.equal(h.matchClient.isAwaitingMatchResult(), false);
    });

for (const ordered of [false, true])
  test(`trailing ${ordered ? "ordered" : "legacy"} repairs advance the board but keep input blocked until caught up`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const h = recoverySession(t, {}, "enabled");
    const emit = await openWithHealthySocket(h);
    const initial = required(h.board()?.snapshot);
    const moves = [firstMove, "l9,4;l8,5", "l8,5;l7,4", "l7,4;l6,5"];
    let repair = initial;
    h.api.readMatchSyncViaApi = async () => ({ ok: true, snapshot: repair });
    for (const revision of [2, 3, 4, 5]) {
      const hostMatch = whiteOpening(moves.slice(0, revision - 1));
      const pair = { ...initial, hostMatch, revision };
      repair = ordered
        ? materializeMatch(roundWire(pair, hostMatch.flatMovesString))
        : pair;
      emit.send(revisionHint(revision + 1));
      if (revision > 2) t.mock.timers.tick(1_000);
      await settle();
      const displayed = revision === 2 ? initial : pair;
      assert.equal(h.board()?.progress?.revision, displayed.revision);
      assert.equal(
        h.currentMatch()?.flatMovesString,
        displayed.hostMatch?.flatMovesString,
      );
      assert.equal(h.matchClient.canSendMove("invite"), false);
    }
    emit({ ...initial, revision: 6, hostMatch: whiteOpening(moves) });
    assert.equal(h.board()?.progress?.revision, 6);
    assert.equal(h.matchClient.canSendMove("invite"), true);
  });

test("a trailing repair cannot release End Match when a queued move is acknowledged", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const h = recoverySession(t, {}, "enabled");
  const emit = await openWithHealthySocket(h);
  const initial = required(h.board()?.snapshot);
  const { ack, submit } = holdNextMove(t, h);
  const end = t.mock.method(h.api, "endRematchViaApi");
  h.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
  await settle();
  let repair = { ...initial, revision: 2, hostMatch: hostOpening };
  h.api.readMatchSyncViaApi = async () => ({ ok: true, snapshot: repair });
  emit.send(revisionHint(3));
  await settle();
  assert.equal(h.matchClient.sendEndMatchIndicator(), true);
  repair = {
    ...repair,
    revision: 3,
    hostMatch: whiteOpening([firstMove, "l9,4;l8,5"]),
  };
  emit.send(revisionHint(4));
  t.mock.timers.tick(1_000);
  await settle();
  ack.resolve(undefined);
  await settle();
  assert.equal(end.mock.callCount(), 0);
  assert.equal(h.events.deliveries.at(-1)?.needsPair, true);
  assert.equal(h.matchClient.canSendMove("invite"), false);
  emit({ ...repair, revision: 4 });
  await settle();
  assert.equal(submit.mock.callCount(), 1);
  assert.equal(end.mock.callCount(), 1);
});

for (const result of [false, true])
  test(`a replacement session verifies the old timer claim against ${result ? "a partial ending" : "an active board"}`, async (t) => {
    const h = recoverySession(t, {}, "enabled");
    t.after(h.instance.subscribeToAuthChanges(() => {}));
    h.api.readMatchSyncViaApi = () => new Promise(() => {});
    const emit = await openWithHealthySocket(h);
    const initial = required(h.board()?.snapshot);
    required(h.board()).confirmTimerClaim();
    h.authChange({ uid: "login", generation: "replacement" });
    await settle();
    emit.send(revisionHint(3));
    const final = {
      ...initial,
      revision: 3,
      guestMatch: {
        ...required(initial.guestMatch),
        timer: /** @type {const} */ ({ state: "finished" }),
      },
    };
    emit(result ? { ...final, hostMatch: null } : { ...initial, revision: 3 });
    assert.equal(h.matchClient.canSendMove("invite"), false);
    h.setBootstrapMatch({ ...initial, revision: 3 });
    await h.open();
    assert.equal(h.matchClient.canSendMove("invite"), !result);
    if (result) {
      emit(final);
      assert.equal(h.board()?.verifiedResult?.revision, 3);
    }
  });

for (const partial of [true, false])
  test(`a same-login replacement preserves a ${partial ? "partial" : "complete"} timer win read across reconnect`, async (t) => {
    const h = recoverySession(t, {}, "enabled");
    t.after(h.instance.subscribeToAuthChanges(() => {}));
    const { hostMatch, guestMatch, ended } = claimedTurn();
    const active = { ...players, hostMatch, guestMatch, revision: 1 };
    const final = { ...active, hostMatch: ended, revision: 3 };
    h.setBootstrapMatch(active);
    const emit = await openWithHealthySocket(h);
    const read = Promise.withResolvers();
    h.api.claimMatchVictoryByTimerViaApi = async (
      _request,
      _token,
      options,
    ) => {
      options?.assertCanSend?.();
      throw new Error("lost-claim");
    };
    h.api.readMatchSyncViaApi = () => read.promise;
    const claim = h.matchClient.claimVictoryByTimer();
    await settle();
    h.api.readMatchSyncViaApi = () => new Promise(() => {});
    await h.connect();
    read.resolve({
      ok: true,
      snapshot: partial ? { ...final, guestMatch: null } : final,
    });
    await assert.rejects(claim, /lost-claim/);
    assert.equal(h.matchClient.isAwaitingMatchResult(), true);

    h.authChange({ uid: "login", generation: "replacement" });
    h.setBootstrapMatch({ ...active, revision: 4 });
    await h.connect();
    assert.equal(h.matchClient.isAwaitingMatchResult(), true);
    assert.equal(h.matchClient.canSendMove("invite"), false);
    assert.equal(h.matchClient.surrender(), false);
    assert.equal(h.events.surrenders.length, 0);
    emit({ ...final, revision: 4 });
    assert.equal(h.board()?.verifiedResult?.revision, 4);
    assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  });

for (const { kind, score, target } of [
  { kind: "partial", score: partial, target: 3 },
  { kind: "trailing", score: scored, target: 4 },
  { kind: "verified", score: scored, target: 3 },
])
  test(`a replacement session handles a ${kind} score independently of a timer claim`, async (t) => {
    const h = recoverySession(t, {}, "enabled");
    t.after(h.instance.subscribeToAuthChanges(() => {}));
    h.api.readMatchSyncViaApi = () => new Promise(() => {});
    const emit = await openWithHealthySocket(h);
    emit({ ...opening, revision: 2 });
    required(h.board()).confirmTimerClaim();
    h.authChange({ uid: "login", generation: "replacement" });
    await settle();
    emit.send(revisionHint(target));
    emit({ ...players, ...score, revision: 3 });
    assert.equal(h.matchClient.canSendMove("invite"), false);
    h.setBootstrapMatch({ ...opening, revision: target });
    await h.connect();
    assert.equal(h.matchClient.canSendMove("invite"), kind === "trailing");
    emit({ ...opening, revision: 5 });
    assert.equal(h.matchClient.canSendMove("invite"), kind !== "verified");
  });

for (const replacement of [false, true])
  test(`a reconnect shows verified progress below a hint until the board catches up (replacement=${replacement})`, async (t) => {
    const h = recoverySession(t, {}, "enabled");
    t.after(h.instance.subscribeToAuthChanges(() => {}));
    h.api.readMatchSyncViaApi = () => new Promise(() => {});
    const emit = await openWithHealthySocket(h);
    const initial = required(h.board()?.snapshot);
    emit.send(revisionHint(5));
    if (replacement) {
      h.authChange({ uid: "login", generation: "replacement" });
      await settle();
    }
    const prefix = { ...initial, revision: 3, hostMatch: hostOpening };
    h.setBootstrapMatch(prefix);
    await h.open();
    assert.equal(h.board()?.progress?.revision, 3);
    assert.equal(h.currentMatch()?.fen, hostOpening.fen);
    assert.equal(h.matchClient.canSendMove("invite"), false);
    emit({ ...prefix, revision: 4 });
    assert.equal(h.matchClient.canSendMove("invite"), false);
    emit({ ...prefix, revision: 5 });
    assert.equal(h.matchClient.canSendMove("invite"), true);
  });

for (const ending of [false, true])
  test(`missing seats retry four times and restart on a newer partial ${ending ? "surrender" : "move"}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const h = recoverySession(t, {}, "enabled");
    const emit = await openWithHealthySocket(h);
    const initial = required(h.board()?.snapshot);
    const guest = required(initial.guestMatch);
    const partial = {
      ...initial,
      revision: 2,
      hostMatch: ending ? null : whiteOpening([firstMove]),
      guestMatch: ending
        ? { ...guest, status: /** @type {const} */ ("surrendered") }
        : null,
    };
    let requests = 0;
    h.api.readMatchSyncViaApi = async () => {
      requests++;
      return { ok: true, snapshot: partial };
    };
    emit(partial);
    await settle();
    for (const [i, delay] of [1000, 1000, 1000, 5000, 10000, 20000].entries()) {
      t.mock.timers.tick(delay - 1);
      await settle();
      assert.equal(requests, i + 1);
      t.mock.timers.tick(1);
      await settle();
      assert.equal(requests, i + 2);
    }
    emit(partial);
    t.mock.timers.tick(1000);
    await settle();
    assert.equal(requests, 7);
    emit({ ...partial, revision: 3 });
    t.mock.timers.tick(1000);
    await settle();
    assert.equal(requests, 8);
    assert.equal(h.matchClient.canSendMove("invite"), false);
  });

for (const blocked of [false, true]) {
  test(`a corrected socket result at the bootstrap revision settles a saved finish with ${blocked ? "restored" : "readable"} storage`, async (t) => {
    const { records, terminal } = await savedUndo({ ending: "legacy" });
    const h = recoverySession(
      t,
      {
        records,
        initial: response(snapshot({ revision: terminal.revision })),
        readMatch: () => hostOpening,
      },
      "enabled",
    );
    const restore = blocked ? blockReads(h, ":result") : undefined;
    const emit = await openWithHealthySocket(h);
    assert.equal(h.matchClient.isAwaitingMatchResult(), true);
    assert.equal(h.board()?.verifiedResult, null);
    restore?.();
    emit(terminal);
    await settle();
    assert.equal(h.board()?.verifiedResult?.revision, terminal.revision);
    assert.equal(h.matchClient.isAwaitingMatchResult(), false);
    assert.equal(h.matchClient.canSendMove("invite"), false);
  });
}

for (const trigger of ["socket echo", "local retry"]) {
  test(`paired startup recovers a missing End Match lookup on ${trigger}`, async (t) => {
    const h = recoverySession(t, {}, "enabled");
    const restore = blockReads(h, "pending-rematch-ends:");
    const reads = t.mock.method(h.api, "readMatchSyncViaApi");
    const { controls } = observeResultControls(h);
    const emit = await openWithHealthySocket(h);
    const pair = h.board()?.snapshot;
    assert.ok(pair);
    assert.equal(h.matchClient.canSendMove("invite"), false);
    assert.deepEqual(controls, { waiting: true, retry: true });
    restore();
    if (trigger === "socket echo") emit(pair);
    else h.matchClient.retryMatchResult();
    await settle();
    assert.equal(h.events.updates.length, 1);
    assert.equal(h.matchClient.canSendMove("invite"), true);
    assert.deepEqual(controls, { waiting: false, retry: false });
    assert.equal(reads.mock.callCount(), 0);
  });
}

for (const protocol of ["legacy", "ordered"]) {
  for (const committed of [true, false]) {
    test(`${protocol} recovery settles a restored move ${committed ? "included in" : "superseded by"} a final before its reply`, async (t) => {
      const initial = response(snapshot({ revision: 8 }));
      const h = recoverySession(
        t,
        { initial, records: new Map(await offlineOpening(t, 8)) },
        "enabled",
      );
      const { ack, submit } = holdNextMove(t, h);
      await h.open();
      const { channel, pair, guest } = initialPair(h);
      assert.equal(submit.mock.callCount(), 1);
      const final = {
        ...pair,
        revision: 9,
        hostMatch: committed ? hostOpening : pair.hostMatch,
        guestMatch: { ...guest, status: /** @type {const} */ ("surrendered") },
        ...(protocol === "ordered" && {
          ordered: {
            actions: committed ? firstMove : "",
            count: committed ? 1 : 0,
            next: /** @type {const} */ ("white"),
            result: /** @type {const} */ ({
              winner: "white",
              reason: "surrender",
            }),
          },
        }),
      };
      channel.onSnapshot(final);
      await settle();
      assert.equal(h.board()?.verifiedResult?.revision, 9);
      assert.equal(
        h.currentMatch()?.flatMovesString,
        committed ? firstMove : "",
      );
      assert.equal(h.matchClient.canSendMove("invite"), false);
      ack.resolve(undefined);
      await settle();
      assert.equal(submit.mock.callCount(), 1);
      assert.equal(h.board()?.verifiedResult?.revision, 9);
      assert.equal(h.events.deliveries.at(-1)?.hasPendingMoves, false);
    });
  }
}

test("a recovered queue waits for a current pair and releases input after confirmation", async (t) => {
  const records = new Map(await offlineOpening(t, 8));
  const h = recoverySession(t, { records }, "enabled");
  const restore = blockReads(h, ":result");
  const { submit, ack } = holdNextMove(t, h);
  await h.open();
  const { channel, pair } = initialPair(h);
  restore();
  h.matchClient.retryMatchResult();
  await settle();
  assert.equal(channel.needsBoardRepair?.(), true);
  assert.equal(h.matchClient.canSendMove("invite"), false);
  assert.equal(submit.mock.callCount(), 0);
  channel.onSnapshot({ ...pair, revision: 9 });
  await settle();
  assert.equal(submit.mock.callCount(), 1);
  ack.resolve(undefined);
  await settle();
  assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  assert.equal(h.matchClient.canSendMove("invite"), true);
  assert.equal(channel.needsBoardRepair?.(), false);
});

test("takeback preparation during a transient checkpoint failure preserves the original move retry", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const records = new Map(await offlineOpening(t));
  /** @type {string[]} */
  const submitted = [];
  const h = recoverySession(
    t,
    {
      records,
      submitMove: async (request) => {
        const { inviteId, matchId, playerId } = request;
        submitted.push(moveBatchHistory(request));
        if (submitted.length === 1) throw new Error("network-unavailable");
        return {
          ok: true,
          inviteId,
          matchId,
          actorUid: playerId,
          outcome: "applied",
        };
      },
    },
    "enabled",
  );
  const restore = blockReads(h);
  const emit = await openWithHealthySocket(h);
  const pair = h.board()?.snapshot;
  assert.ok(pair);
  emit(pair);
  h.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
  await settle();
  assert.deepEqual(submitted, [firstMove]);
  restore();
  failNextRead(h.storage, ":result");
  assert.equal(h.matchClient.prepareMove("invite"), false);
  h.matchClient.prepareMove("invite");
  await settle();
  t.mock.timers.tick(120_000);
  await settle();
  assert.deepEqual(submitted, [firstMove, firstMove]);
  assert.equal(h.events.deliveries.at(-1)?.hasPendingMoves, false);
  assert.equal(h.matchClient.canSendMove("invite"), true);
});

for (const first of ["network", "storage"]) {
  test(`Retry stays available when ${first} access recovers first`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const { records, terminal } = await savedUndo({ ending: "complete" });
    const h = recoverySession(t, { records, readMatch: () => hostOpening });
    const { controls } = observeResultControls(h);
    const partial = { ...terminal, hostMatch: null, revision: 2 };
    const read = t.mock.method(h.api, "readMatchSyncViaApi", async () => ({
      ok: true,
      snapshot: partial,
    }));
    const emit = await openWithHealthySocket(h);
    emit(partial);
    for (let i = 0; i < 18; i++) {
      t.mock.timers.tick(1000);
      await settle();
    }
    assert.deepEqual(controls, { waiting: true, retry: true });
    const before = read.mock.callCount();
    h.restoreStorage();
    const restore = blockReads(h, ":result");
    if (first === "network") {
      emit(terminal);
      for (let i = 0; i < 120; i++) {
        t.mock.timers.tick(1000);
        await settle();
      }
      assert.equal(read.mock.callCount(), before);
      assert.deepEqual(controls, { waiting: true, retry: true });
      restore();
      h.matchClient.retryMatchResult();
    } else {
      h.wake();
      await settle();
      restore();
      h.matchClient.retryMatchResult();
      await settle();
      assert.deepEqual(controls, { waiting: true, retry: true });
      read.mock.mockImplementation(async () => ({
        ok: /** @type {const} */ (true),
        snapshot: terminal,
      }));
      h.matchClient.retryMatchResult();
    }
    await settle();
    assert.deepEqual(controls, { waiting: false, retry: false });
  });
}

for (const blocked of ["move lookup", "server result"]) {
  test(`healthy socket snapshot budget while waiting for ${blocked}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const local = blocked === "move lookup";
    const { records, close, pair, final } = await savedEndWithLaterJournal(t);
    if (!local) for (const key of close.keys()) records.delete(key);
    const h = recoverySession(t, { records }, "enabled");
    const restore = local ? blockReads(h) : () => {};
    const { controls } = observeResultControls(h);
    const read = t.mock.method(h.api, "readMatchSyncViaApi", async () => ({
      ok: true,
      snapshot: pair,
    }));
    const end = t.mock.method(h.api, "endRematchViaApi");
    const emit = await openWithHealthySocket(h);
    emit(pair);
    await settle();
    for (let i = 0; i < 120; i++) {
      t.mock.timers.tick(1000);
      await settle();
    }
    const count = read.mock.callCount();
    if (local) {
      assert.equal(count, 0);
      assert.equal(h.events.bootstrapReads.length, 1);
      assert.equal(h.events.matchReads.length, 1);
    } else {
      assert.ok(
        count > 0 && count <= 7,
        `${count} repair reads in two minutes`,
      );
      assert.deepEqual(controls, { waiting: true, retry: true });
    }
    assert.equal(end.mock.callCount(), 0);
    assert.equal(h.matchClient.canSendMove("invite"), false);
    restore();
    emit(final);
    await settle();
    assert.equal(h.matchClient.isAwaitingMatchResult(), false);
    assert.deepEqual(controls, { waiting: false, retry: false });
    assert.equal(end.mock.callCount(), Number(local));
  });
}

for (const disputed of [false, true]) {
  test(`a failed move lookup during End Match restoration cannot release an older winner${disputed ? " after a disputed bootstrap" : ""}`, async (t) => {
    const { records, pair, guest, final } = await savedEndWithLaterJournal(t);
    const h = recoverySession(t, { records });
    if (disputed)
      servePair(h, whiteOpening([]), { ...guest, fen: scored.guestMatch.fen });
    const end = t.mock.method(h.api, "endRematchViaApi");
    await h.open();
    assert.equal(h.matchClient.isAwaitingMatchResult(), disputed);
    h.restoreStorage();
    failNextRead(h.storage, "pending-moves:");
    initialPair(h).channel.onSnapshot({
      ...pair,
      revision: 2,
      hostMatch: { ...whiteOpening([]), status: "surrendered" },
    });
    await settle();
    assert.equal(end.mock.callCount(), 0);
    assert.equal(h.board()?.verifiedResult?.revision, undefined);
    assert.equal(h.pendingEnd()?.afterSurrender, true);
    initialPair(h).channel.onSnapshot(final);
    await settle();
    assert.equal(end.mock.callCount(), 1);
    assert.equal(h.pendingEnd(), null);
    assert.equal(h.currentMatch()?.status, "active");
  });
}

for (const { phase, active, checkpoint } of [
  { phase: "reconnect", active: true },
  { phase: "reconnect" },
  { phase: "startup" },
  { phase: "reconnect", checkpoint: true },
  { phase: "startup", checkpoint: true },
  { phase: "background recovery", checkpoint: true },
]) {
  test(`${phase} holds a restored End Match and stale ${active ? "play" : "finish"} until the ${checkpoint ? "result checkpoint" : "move journal"} is readable`, async (t) => {
    const { records, pair, final } = await savedEndWithLaterJournal(t);
    const h = recoverySession(t, { records });
    const end = t.mock.method(h.api, "endRematchViaApi");
    const { submit } = holdNextMove(t, h);
    if (phase === "reconnect") await h.open();
    h.restoreStorage();
    const restore = blockReads(h, checkpoint ? ":result" : "pending-moves:");
    const older = {
      ...pair,
      revision: 2,
      hostMatch: active
        ? hostOpening
        : { ...hostOpening, status: /** @type {const} */ ("surrendered") },
    };
    h.setBootstrapMatch(older);
    h.api.readMatchSyncViaApi = async () => ({ ok: true, snapshot: older });
    const background = phase === "background recovery";
    if (background) {
      h.wake();
      await settle();
    } else await h.open();
    assert.equal(end.mock.callCount(), 0);
    assert.equal(h.pendingEnd()?.afterSurrender, true);
    assert.equal(h.board()?.verifiedResult?.revision, undefined);
    if (!background) assert.equal(h.matchClient.prepareMove("invite"), false);
    restore();
    h.api.readMatchSyncViaApi = async () => ({ ok: true, snapshot: final });
    if (background) h.wake();
    else initialPair(h).channel.onSnapshot(final);
    await settle();
    assert.equal(submit.mock.callCount(), 0);
    assert.equal(end.mock.callCount(), 1);
    assert.equal(h.pendingEnd(), null);
  });
}

/** @param {TestContext} t */
async function hiddenEndAfterPartialResult(t) {
  const original = recoverySession(
    t,
    { surrender: () => new Promise(() => {}) },
    "enabled",
  );
  await original.open();
  assert.equal(original.matchClient.surrender(), true);
  assert.equal(original.matchClient.sendEndMatchIndicator(), true);
  const { channel, pair, guest } = initialPair(original);
  const final = {
    ...pair,
    revision: 3,
    guestMatch: { ...guest, status: /** @type {const} */ ("surrendered") },
  };
  channel.onSnapshot({ ...final, hostMatch: null });
  const h = recoverySession(t, { records: new Map(original.records) });
  await h.open();
  return { h, pair, final };
}

for (const failedRead of [false, true]) {
  test(`a missing guest during End Match restoration cannot release a queued takeback${failedRead ? " after a failed journal read" : ""}`, async (t) => {
    const { h, pair, final } = await hiddenEndAfterPartialResult(t);
    const { submit } = holdNextMove(t, h);
    const end = t.mock.method(h.api, "endRematchViaApi");
    h.setOnline(false);
    h.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
    h.matchClient.sendMove("z", startFen, "invite");
    assert.equal(h.currentMatch()?.flatMovesString, firstMove + "-z");
    h.setOnline(true);
    h.restoreStorage();
    if (failedRead) failNextRead(h.storage, "pending-moves:");
    const { channel } = initialPair(h);
    channel.onSnapshot({
      ...pair,
      revision: 2,
      guestPlayerId: null,
      guestMatch: null,
    });
    await settle();
    assert.equal(submit.mock.callCount(), 0);
    assert.equal(end.mock.callCount(), 0);
    assert.equal(h.events.bootstrapReads.length, 1);
    channel.onSnapshot(final);
    await settle();
    assert.equal(submit.mock.callCount(), 0);
    assert.equal(end.mock.callCount(), 1);
    assert.equal(h.pendingEnd(), null);
  });
}

for (const trigger of [
  "wake",
  "snapshot",
  "missing guest",
  "input",
  "input after a failed wake",
]) {
  test(`a recovered End Match without queued moves blocks stale play on ${trigger}`, async (t) => {
    const { h, pair } = await hiddenEndAfterPartialResult(t);
    h.restoreStorage();
    if (trigger === "input after a failed wake") {
      failNextRead(h.storage, "pending-rematch-ends:");
      h.wake();
    }
    if (trigger === "wake") h.wake();
    if (trigger === "snapshot")
      initialPair(h).channel.onSnapshot({ ...pair, revision: 2 });
    if (trigger === "missing guest") {
      const live = initialPair(h);
      live.channel.onSnapshot({
        ...pair,
        revision: 2,
        guestPlayerId: null,
        guestMatch: null,
      });
      assert.equal(h.matchClient.prepareMove("invite"), false);
      live.channel.onSnapshot({ ...pair, revision: 3 });
    }
    if (trigger.startsWith("input"))
      assert.equal(h.matchClient.prepareMove("invite"), false);
    await settle();
    assert.equal(h.matchClient.isAwaitingMatchResult(), true);
    assert.equal(h.matchClient.canSendMove("invite"), false);
    assert.equal(h.pendingEnd()?.checkpoint?.revision, 3);
  });
}

test("same-login replacement keeps a restored checkpoint until the board catches up", async (t) => {
  const original = recoverySession(
    t,
    {
      initial: response(snapshot({ revision: 5 })),
      readMatch: () => hostOpening,
      surrender: () => new Promise(() => {}),
    },
    "enabled",
  );
  await original.open();
  assert.equal(original.matchClient.surrender(), true);
  assert.equal(original.matchClient.sendEndMatchIndicator(), true);
  assert.equal(original.pendingEnd()?.checkpoint?.hostMoves, firstMove);
  const h = recoverySession(t, { records: new Map(original.records) });
  t.after(h.instance.subscribeToAuthChanges(() => {}));
  h.api.readMatchSyncViaApi = () => new Promise(() => {});
  await h.open();
  const { channel, pair } = initialPair(h);
  h.restoreStorage();
  h.wake();
  await settle();
  assert.equal(h.matchClient.canSendMove("invite"), false);
  h.authChange({ uid: "login", generation: "replacement" });
  await settle();
  channel.onSnapshot({ ...pair, revision: 2 });
  assert.equal(h.matchClient.prepareMove("invite"), false);
  channel.onSnapshot({ ...pair, revision: 6, hostMatch: hostOpening });
  assert.equal(h.matchClient.canSendMove("invite"), true);
});

for (const inline of [false, true]) {
  for (const wake of [false, true]) {
    test(`a stale ${wake ? "wake" : "reload"} preserves the disputed result and ${inline ? "inline" : "split"} move journal`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
      const original = await endWithFullMoveStorage(t, inline);
      const { pair, channel, guest } = initialPair(original);
      channel.onSnapshot({
        ...pair,
        revision: 3,
        guestMatch: { ...guest, fen: scored.guestMatch.fen },
      });
      channel.onSnapshot({ ...pair, revision: 4, guestMatch: null });
      const expected = original.pendingEnd()?.checkpoint;
      assert.equal(expected?.revision, 4);
      assert.deepEqual(expected.recovery, { verifyAfter: 3 });

      const stale = recoverySession(
        t,
        { records: new Map(original.records) },
        "enabled",
      );
      const { submit } = holdNextMove(t, stale);
      if (wake) stale.wake();
      else await stale.open();
      await settle();
      assert.equal(submit.mock.callCount(), 0);
      const checkpoint = stale.events.deliveries[0]?.resultCheckpoint;
      assert.equal(checkpoint?.revision, expected.revision);
      assert.deepEqual(checkpoint.recovery, expected.recovery);

      const fresh = recoverySession(
        t,
        {
          records: new Map(stale.records),
          initial: response(snapshot({ revision: 5 })),
        },
        "enabled",
      );
      const retry = holdNextMove(t, fresh);
      await fresh.open();
      assert.deepEqual(fresh.events.errors, []);
      assert.equal(retry.submit.mock.callCount(), 1);
      assert.equal(fresh.currentMatch()?.flatMovesString, firstMove);
      retry.ack.resolve(undefined);
      await settle();
    });
  }
}

/** @param {Session} h */
function blockReads(h, fragment = "pending-moves:") {
  const storage = h.storage;
  const { getItem } = storage;
  storage.getItem = (key) => {
    if (key.includes(fragment)) throw new Error("storage-unavailable");
    return getItem(key);
  };
  return () => {
    storage.getItem = getItem;
  };
}

for (const trigger of ["snapshot", "move preparation", "wake"]) {
  test(`a verified takeback retires a saved opening when reads recover before a ${trigger}`, async (t) => {
    const records = new Map(await offlineOpening(t));
    const remote = whiteOpening([firstMove, "z"]);
    const h = recoverySession(
      t,
      {
        records,
        initial: response(snapshot({ revision: 4 })),
        readMatch: () => remote,
      },
      "enabled",
    );
    const restore = blockReads(h);
    const { submit } = holdNextMove(t, h);
    await h.open();
    restore();
    const { channel, pair } = initialPair(h);
    if (trigger === "move preparation")
      assert.equal(h.matchClient.prepareMove("invite"), true);
    else if (trigger === "wake") h.wake();
    else channel.onSnapshot({ ...pair, revision: 5 });
    await settle();
    assert.equal(submit.mock.callCount(), 0);
    assert.equal(h.currentMatch()?.flatMovesString, remote.flatMovesString);
    const reload = await reloadPendingMove(t, new Map(records), {
      ...pair,
      hostMatch: whiteOpening([]),
      revision: 1,
    });
    assert.equal(reload.submit.mock.callCount(), 0);
    assert.equal(h.matchClient.canSendMove("invite"), true);
  });
}

for (const saved of [false, true]) {
  test(`wake saves the pending undo before acknowledgement when reads recover (${saved ? "saved opening" : "empty storage"})`, async (t) => {
    const records = saved ? new Map(await offlineOpening(t)) : new Map();
    const h = recoverySession(t, { records }, "enabled");
    const read = t.mock.method(h.storage, "getItem", () => {
      throw new Error("storage-unavailable");
    });
    const { submit, ack } = holdNextMove(t, h);
    h.setOnline(false);
    await h.open();
    h.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
    h.matchClient.sendMove("z", startFen, "invite");
    read.mock.restore();
    h.setOnline(true);
    h.wake();
    await settle();
    const target = firstMove + "-z";
    assert.equal(
      moveBatchHistory(required(submit.mock.calls[0]).arguments[0]),
      target,
    );
    const reload = await reloadPendingMove(
      t,
      new Map(records),
      initialPair(h).pair,
    );
    assert.equal(reload.submit.mock.callCount(), 1);
    assert.equal(
      moveBatchHistory(required(reload.submit.mock.calls[0]).arguments[0]),
      target,
    );
    ack.resolve(undefined);
    await settle();
  });
}

for (const ending of ["complete", "partial", "none"]) {
  test(`an unreadable checkpoint blocks stale play across reconnect until storage recovers (${ending})`, async (t) => {
    const { records, terminal } = await savedUndo({
      ending,
      queuedOpening: true,
    });
    const h = recoverySession(t, { records }, "enabled");
    const storage = h.storage;
    const { getItem } = storage;
    let failed = false;
    storage.getItem = (key) => {
      failed ||= key.endsWith(":result");
      if (failed) throw new Error("storage-unavailable");
      return getItem(key);
    };
    const { submit, ack } = holdNextMove(t, h);
    await h.open();
    assert.equal(failed, true);
    assert.equal(h.matchClient.canSendMove("invite"), false);
    h.instance.detachFromMatchSession();
    await settle();
    await h.open();
    if (ending === "complete")
      assert.equal(h.matchClient.isAwaitingMatchResult(), true);
    h.matchClient.sendMove(
      otherOpening.flatMovesString,
      otherOpening.fen,
      "invite",
    );
    await settle();
    assert.equal(submit.mock.callCount(), 0);
    assert.equal(h.matchClient.canSendMove("invite"), false);
    const { channel, pair } = initialPair(h);
    assert.equal(channel.awaitingCorrection?.(), true);
    const reads = h.events.bootstrapReads.length;
    h.wake();
    await settle();
    assert.equal(h.events.bootstrapReads.length, reads);
    storage.getItem = getItem;
    channel.onSnapshot({ ...pair, revision: 3 });
    await settle();
    if (ending === "none") {
      assert.equal(submit.mock.callCount(), 1);
      assert.equal(
        moveBatchHistory(required(submit.mock.calls[0]).arguments[0]),
        firstMove + "-z",
      );
      ack.resolve(undefined);
      await settle();
      assert.equal(h.matchClient.canSendMove("invite"), true);
    } else {
      assert.equal(h.matchClient.isAwaitingMatchResult(), true);
      channel.onSnapshot(terminal);
      await settle();
      assert.equal(h.matchClient.isAwaitingMatchResult(), false);
      assert.equal(h.matchClient.canSendMove("invite"), false);
      assert.equal(submit.mock.callCount(), 0);
    }
    assert.equal(channel.awaitingCorrection?.(), false);
  });
}

test("a failed checkpoint lookup cannot apply the previous guest's finish to a replacement", async (t) => {
  const { records } = await savedUndo({ ending: "complete" });
  const h = recoverySession(
    t,
    {
      records,
      initial: response(snapshot({ guestId: "replacement", revision: 12 })),
    },
    "enabled",
  );
  const restore = blockReads(h, ":result");
  await h.open();
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  assert.equal(h.matchClient.canSendMove("invite"), false);
  const { channel, pair } = initialPair(h);
  restore();
  channel.onSnapshot({ ...pair, revision: 12 });
  await settle();
  assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  assert.equal(h.matchClient.canSendMove("invite"), true);
  assert.equal(h.currentMatch()?.flatMovesString, "");
});

for (const ending of ["legacy", "partial", "read-only partial"]) {
  test(`an unverified ${ending} finish cannot release Play Again after canceling an offline surrender`, async (t) => {
    const readOnly = ending === "read-only partial";
    const { records, terminal } = await savedUndo({
      ending: readOnly ? "partial" : ending,
      queuedOpening: true,
    });
    const h = recoverySession(t, { records });
    h.setOnline(false);
    await h.open();
    const propose = t.mock.method(h.api, "proposeRematchViaApi");
    const move = ending === "legacy" ? hostOpening : otherOpening;
    h.matchClient.sendMove(move.flatMovesString, move.fen, "invite");
    assert.equal(h.matchClient.surrender(), true);
    void h.matchClient.finishMatch().catch(() => {});
    assert.equal(h.matchClient.sendRematchProposal(), true);
    await settle();
    h.restoreStorage();
    if (readOnly)
      t.mock.method(h.storage, "setItem", () => {
        throw new Error("storage-quota-exceeded");
      });
    h.setOnline(true);
    const { channel, pair } = initialPair(h);
    channel.onSnapshot({ ...pair, revision: 3 });
    assert.equal(h.matchClient.isAwaitingMatchResult(), true);
    await settle();
    assert.equal(h.events.surrenders.length, 0);
    assert.equal(propose.mock.callCount(), 0);
    assert.equal(h.context()?.matchId, "invite");
    assert.equal(h.matchClient.sendRematchProposal(), false);
    assert.equal(h.matchClient.sendEndMatchIndicator(), false);
    if (readOnly) {
      const reload = await reloadPendingMove(t, new Map(records), pair);
      assert.equal(reload.h.matchClient.isAwaitingMatchResult(), true);
      assert.equal(reload.h.matchClient.canSendMove("invite"), false);
      assert.equal(reload.submit.mock.callCount(), 0);
    }
    initialPair(h).channel.onSnapshot(terminal);
    await settle();
    assert.equal(h.matchClient.sendRematchProposal(), true);
    await settle();
    assert.equal(propose.mock.callCount(), 1);
    assert.equal(h.context()?.matchId, "invite1");
  });
}

/** @param {Session} h */
function confirmGuestSurrender(h) {
  const { channel, pair, guest } = initialPair(h);
  const terminal = {
    ...pair,
    revision: 5,
    guestMatch: { ...guest, status: /** @type {const} */ ("surrendered") },
  };
  channel.onSnapshot(terminal);
  return { channel, pair, terminal };
}

test("a repeated surrender retires a newly readable opening without updating the board twice", async (t) => {
  const records = new Map(await offlineOpening(t));
  const h = recoverySession(t, { records });
  await h.open();
  const { channel, pair, terminal } = confirmGuestSurrender(h);
  const updates = h.events.updates.length;
  h.restoreStorage();
  channel.onSnapshot(terminal);
  await settle();
  assert.equal(h.events.updates.length, updates);
  const reload = await reloadPendingMove(t, new Map(records), pair);
  assert.equal(reload.submit.mock.callCount(), 0);
  assert.equal(reload.h.matchClient.canSendMove("invite"), false);
  assert.equal(h.events.deliveries[0]?.hasPendingMoves, false);
});

test("a repeated partial surrender keeps a newly readable takeback blocked across reload", async (t) => {
  const { records, terminal } = await savedUndo({ queuedOpening: true });
  const h = recoverySession(t, { records });
  h.setOnline(false);
  await h.open();
  h.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
  const { channel, pair } = initialPair(h);
  const ending = { ...terminal, revision: 5 };
  const incomplete = { ...ending, hostMatch: null };
  channel.onSnapshot(incomplete);
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  h.restoreStorage();
  channel.onSnapshot(incomplete);
  const reload = await reloadPendingMove(t, new Map(records), pair);
  assert.equal(reload.submit.mock.callCount(), 0);
  assert.equal(reload.h.matchClient.isAwaitingMatchResult(), true);
  reload.channel.onSnapshot(ending);
  await settle();
  assert.equal(reload.h.matchClient.isAwaitingMatchResult(), false);
  assert.equal(reload.h.matchClient.canSendMove("invite"), false);
  assert.equal(reload.submit.mock.callCount(), 0);
});

test("wake reconciles a saved opening against the confirmed surrender without readmission", async (t) => {
  const records = new Map(await offlineOpening(t));
  const h = recoverySession(t, { records });
  await h.open();
  const { pair, terminal } = confirmGuestSurrender(h);
  await settle();
  h.setBootstrapMatch({ ...terminal, revision: 6, hostMatch: null });
  const submit = t.mock.method(h.api, "submitMoveViaApi");
  const propose = t.mock.method(h.api, "proposeRematchViaApi");
  h.restoreStorage();
  h.wake();
  await settle();
  assert.equal(h.events.bootstrapReads.length, 1);
  assert.equal(h.context()?.matchId, "invite");
  const reload = await reloadPendingMove(t, new Map(records), pair);
  assert.equal(reload.submit.mock.callCount(), 0);
  assert.equal(reload.h.matchClient.canSendMove("invite"), false);
  assert.equal(h.matchClient.sendRematchProposal(), true);
  await settle();
  assert.equal(submit.mock.callCount(), 0);
  assert.equal(propose.mock.callCount(), 1);
  assert.equal(h.context()?.matchId, "invite1");
});

for (const conflicting of [false, true]) {
  test(`a matching partial update retires a saved opening before reload (conflicting move: ${conflicting})`, async (t) => {
    const records = new Map(await offlineOpening(t));
    const h = recoverySession(t, { records });
    const submit = t.mock.method(h.api, "submitMoveViaApi");
    h.setOnline(false);
    await h.open();
    if (conflicting)
      h.matchClient.sendMove(
        otherOpening.flatMovesString,
        otherOpening.fen,
        "invite",
      );
    const { channel, pair, terminal } = confirmGuestSurrender(h);
    await settle();
    h.restoreStorage();
    h.setOnline(true);
    channel.onSnapshot({ ...terminal, revision: 6, hostMatch: null });
    await settle();
    assert.equal(submit.mock.callCount(), 0);
    const reload = await reloadPendingMove(t, new Map(records), pair);
    assert.equal(reload.submit.mock.callCount(), 0);
    assert.equal(reload.h.matchClient.canSendMove("invite"), false);
  });
}

test("deferred End Match resumes once when a partial echo covers the hint", async (t) => {
  const h = recoverySession(t, {}, "enabled");
  h.api.readMatchSyncViaApi = () => new Promise(() => {});
  const emit = await openWithHealthySocket(h);
  const initial = required(h.board()?.snapshot);
  const final = {
    ...initial,
    revision: 5,
    guestMatch: {
      ...required(initial.guestMatch),
      status: /** @type {const} */ ("surrendered"),
    },
  };
  emit.send({
    type: "snapshot",
    schemaVersion: 3,
    snapshot: roundWire(final, "", { reason: "surrender", winner: "white" }),
  });
  const end = t.mock.method(h.api, "endRematchViaApi");
  assert.equal(h.matchClient.sendEndMatchIndicator(), true);
  emit.send(revisionHint(7));
  await settle();
  assert.equal(end.mock.callCount(), 0);
  assert.ok(h.pendingEnd());
  emit({ ...final, revision: 6, hostMatch: null });
  await settle();
  assert.equal(end.mock.callCount(), 0);
  emit({ ...final, revision: 7, hostMatch: null });
  await settle();
  assert.equal(end.mock.callCount(), 1);
  assert.equal(h.pendingEnd(), null);
  emit({ ...final, revision: 8, hostMatch: null });
  await settle();
  assert.equal(end.mock.callCount(), 1);
});

for (const before of [true, false])
  test(`a final under repair stays guarded when the login is replaced ${before ? "before" : "after"} a hint and then reconnects`, async (t) => {
    const h = recoverySession(t, {}, "enabled");
    t.after(h.instance.subscribeToAuthChanges(() => {}));
    h.api.readMatchSyncViaApi = () => new Promise(() => {});
    const emit = await openWithHealthySocket(h);
    const initial = required(h.board()?.snapshot);
    const final = {
      ...initial,
      revision: 5,
      guestMatch: {
        ...required(initial.guestMatch),
        status: /** @type {const} */ ("surrendered"),
      },
    };
    emit(final);
    if (!before) emit.send(revisionHint(7));
    h.authChange({ uid: "login", generation: "replacement" });
    await settle();
    if (before) emit.send(revisionHint(7));
    h.setBootstrapMatch({ ...final, revision: 6 });
    await h.open();
    assert.equal(h.board()?.verifiedResult?.revision, 5);
    assert.equal(h.matchClient.sendRematchProposal(), false);
    emit({ ...final, revision: 7 });
    assert.equal(h.board()?.verifiedResult?.revision, 7);
    assert.equal(h.matchClient.sendRematchProposal(), true);
  });

test("a partial echo cannot clear evidence of a conflicting surrender", async (t) => {
  const h = recoverySession(t, {}, "enabled");
  h.api.readMatchSyncViaApi = () => new Promise(() => {});
  const emit = await openWithHealthySocket(h);
  const pair = required(h.board()?.snapshot);
  const final = {
    ...pair,
    revision: 5,
    guestMatch: {
      ...required(pair.guestMatch),
      status: /** @type {const} */ ("surrendered"),
    },
  };
  emit(final);
  emit({
    ...pair,
    revision: 6,
    hostMatch: { ...required(pair.hostMatch), status: "surrendered" },
    guestMatch: null,
  });
  emit({ ...final, revision: 7, hostMatch: null });
  assert.equal(h.board()?.verifiedResult?.revision, 5);
  assert.equal(h.matchClient.sendRematchProposal(), false);
  assert.equal(h.matchClient.sendEndMatchIndicator(), false);
  emit({ ...final, revision: 7 });
  assert.equal(h.board()?.verifiedResult?.revision, 7);
  assert.equal(h.matchClient.sendRematchProposal(), true);
});

for (const action of ["Play Again", "End Match"]) {
  /** @param {TestContext} t @param {ReturnType<typeof recoverySession>} h */
  async function clickOnce(t, h) {
    const rematch = action === "Play Again";
    const request = t.mock.method(
      h.api,
      rematch ? "proposeRematchViaApi" : "endRematchViaApi",
    );
    assert.equal(
      rematch
        ? h.matchClient.sendRematchProposal()
        : h.matchClient.sendEndMatchIndicator(),
      true,
    );
    await settle();
    assert.equal(request.mock.callCount(), 1);
  }

  for (const scenario of ["live", "reconnect", "hint after a pending move"])
    test(`${action} remains available after repeated partial echoes of a verified result (${scenario})`, async (t) => {
      const h = recoverySession(t, {}, "enabled");
      h.api.readMatchSyncViaApi = () => new Promise(() => {});
      const emit = await openWithHealthySocket(h);
      const initial = required(h.board()?.snapshot);
      const hinted = scenario === "hint after a pending move";
      if (hinted) {
        h.api.submitMoveViaApi = () => new Promise(() => {});
        h.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
        await settle();
      }
      const final = {
        ...initial,
        revision: 5,
        guestMatch: {
          ...required(initial.guestMatch),
          status: /** @type {const} */ ("surrendered"),
        },
      };
      emit.send({
        schemaVersion: 3,
        type: "snapshot",
        snapshot: roundWire(final, "", {
          winner: "white",
          reason: "surrender",
        }),
      });
      if (hinted) emit.send(revisionHint(7));
      emit({ ...final, revision: 6, hostMatch: null });
      if (scenario === "reconnect") {
        h.setBootstrapMatch({ ...final, revision: 6, guestMatch: null });
        await h.open();
      } else emit({ ...final, revision: 7, hostMatch: null });
      await settle();
      assert.equal(h.board()?.verifiedResult?.revision, 5);
      assert.equal(h.board()?.state.observedRevision, 5);
      await clickOnce(t, h);
    });

  for (const [storage, reconnect] of /** @type {const} */ ([
    ["blocked", false],
    ["missing", false],
    ["enabled", false],
    ["restored", false],
    ["restored", true],
  ])) {
    test(`${action} accepts a confirmed surrender after a partial ${reconnect ? "reconnect" : "snapshot"} with ${storage} storage`, async (t) => {
      const h = recoverySession(
        t,
        storage === "restored"
          ? { records: new Map(await offlineOpening(t)) }
          : {},
        storage,
      );
      const submit = t.mock.method(h.api, "submitMoveViaApi");
      await h.open();
      const { channel, terminal } = confirmGuestSurrender(h);
      if (reconnect) {
        h.setBootstrapMatch({ ...terminal, revision: 6, guestMatch: null });
        await h.open();
      } else {
        channel.onSnapshot({ ...terminal, revision: 6, hostMatch: null });
        await settle();
      }
      assert.equal(
        h.matchClient.getCachedHistoricalMatchPair("invite")?.guestMatch
          ?.status,
        "surrendered",
      );
      if (storage === "restored") h.restoreStorage();
      await clickOnce(t, h);
      assert.equal(submit.mock.callCount(), 0);
      assert.equal(h.events.bootstrapReads.length, reconnect ? 2 : 1);
    });
  }

  test(`${action} preserves a confirmed surrender when a conflicting saved opening becomes readable`, async (t) => {
    const records = new Map(await offlineOpening(t));
    const h = recoverySession(t, { records }, "enabled");
    const restore = blockReads(h);
    h.setOnline(false);
    await h.open();
    h.matchClient.sendMove(
      otherOpening.flatMovesString,
      otherOpening.fen,
      "invite",
    );
    const { pair } = confirmGuestSurrender(h);
    await settle();
    restore();
    h.setOnline(true);
    await clickOnce(t, h);
    assert.equal(h.events.deliveries[0]?.isFinished, true);
    const reload = await reloadPendingMove(t, new Map(records), pair);
    assert.equal(reload.submit.mock.callCount(), 0);
    assert.equal(reload.h.events.deliveries[0]?.isFinished, true);
    assert.equal(reload.h.matchClient.canSendMove("invite"), false);
  });
}

test("Play Again survives a saved opening becoming readable after a confirmed surrender", async (t) => {
  const h = recoverySession(t, { records: new Map(await offlineOpening(t)) });
  await h.open();
  const { channel, pair, guest } = initialPair(h);
  const terminal = {
    ...pair,
    revision: 3,
    guestMatch: { ...guest, status: /** @type {const} */ ("surrendered") },
  };
  channel.onSnapshot(terminal);
  await settle();
  const submit = t.mock.method(h.api, "submitMoveViaApi");
  const propose = t.mock.method(h.api, "proposeRematchViaApi");
  const accepted = t.mock.fn();
  h.restoreStorage();
  assert.equal(h.matchClient.sendRematchProposal(accepted), true);
  await settle();
  assert.equal(accepted.mock.callCount(), 1);
  assert.equal(submit.mock.callCount(), 0);
  assert.equal(propose.mock.callCount(), 1);
  assert.equal(h.events.bootstrapReads.length, 1);
  assert.equal(h.context()?.matchId, "invite1");
});

/** @param {TestContext} t */
async function openDivergentBoard(t, revision = 1) {
  const prior = await offlineOpening(t, revision);
  const h = recoverySession(t, {
    records: new Map(prior),
    readMatch: () => otherOpening,
  });
  await h.open();
  return { ...h, prior };
}

for (const partialFirst of [false, true]) {
  test(`a detached undo resolves divergent storage before End Match after a ${partialFirst ? "partial" : "complete"} first snapshot`, async (t) => {
    const h = await openDivergentBoard(t);
    const { submit, ack } = holdNextMove(t, h);
    const read = t.mock.method(h.api, "readMatchSyncViaApi");
    if (partialFirst) {
      const { pair } = initialPair(h);
      read.mock.mockImplementationOnce(async () => ({
        ok: true,
        snapshot: { ...pair, guestMatch: null },
      }));
    }
    const end = t.mock.method(h.api, "endRematchViaApi");
    h.setOnline(false);
    h.matchClient.sendMove("z", startFen, "invite");
    assert.equal(h.matchClient.sendEndMatchIndicator(), true);
    await settle();
    h.instance.detachFromMatchSession();
    await settle();
    h.restoreStorage();
    h.setOnline(true);
    h.wake();
    await settle();
    assert.equal(read.mock.callCount(), 1);
    if (partialFirst) {
      assert.equal(submit.mock.callCount(), 0);
      assert.equal(end.mock.callCount(), 0);
      h.wake();
      await settle();
      assert.equal(read.mock.callCount(), 2);
    }
    assert.equal(submit.mock.callCount(), 1);
    assert.equal(
      moveBatchHistory(required(submit.mock.calls[0]).arguments[0]),
      otherOpening.flatMovesString + "-z",
    );
    assert.equal(end.mock.callCount(), 0);
    ack.resolve(undefined);
    await settle();
    assert.equal(end.mock.callCount(), 1);
    assert.equal(h.events.deliveries.at(-1)?.hasPendingMoves, false);
  });
}

/** @param {Session} h */
function pauseBootstrap(h) {
  const bootstrap = h.services.readGameBootstrapViaApi;
  const gate = Promise.withResolvers();
  h.services.readGameBootstrapViaApi = async (...args) => {
    await gate.promise;
    return bootstrap(...args);
  };
  return () => gate.resolve(undefined);
}

test("input previews use memory and sending a move checks the journal once", async (t) => {
  const h = recoverySession(t, {}, "enabled");
  const { ack, submit } = holdNextMove(t, h);
  await h.connect();
  const delivery = required(h.events.deliveries[0]);
  const key = moveDeliveryStorageKey(delivery.scope);
  const reads = t.mock.method(h.storage, "getItem");
  const queueReads = () =>
    reads.mock.calls.filter((call) => call.arguments[0] === key).length;

  assert.equal(h.matchClient.canSendMove("invite"), true);
  assert.equal(h.matchClient.canSendMove("invite"), true);
  assert.equal(queueReads(), 0);
  h.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
  assert.equal(queueReads(), 1);
  assert.equal(submit.mock.callCount(), 1);

  ack.resolve(undefined);
  await settle();
  assert.equal(queueReads(), 2);
  assert.equal(h.records.has(key), false);
});

test("resigning checks the pending queue once before waiting for delivery", async (t) => {
  const { original: h, ack } = await pendingOpening(false);
  t.after(() => h.instance.detachFromMatchSession());
  const key = moveDeliveryStorageKey(required(h.events.deliveries[0]).scope);
  const reads = t.mock.method(h.storage, "getItem");
  assert.equal(h.matchClient.surrender(), true);
  assert.equal(
    reads.mock.calls.filter(({ arguments: [name] }) => name === key).length,
    1,
  );
  assert.equal(h.events.surrenders.length, 0);

  ack.resolve(undefined);
  await settle();
  assert.equal(h.events.surrenders.length, 1);
});

test("move eligibility does not read restored storage or start recovery", async (t) => {
  const h = await openDivergentBoard(t, 4);
  h.restoreStorage();
  const reads = t.mock.method(h.storage, "getItem");
  assert.equal(h.matchClient.canSendMove("invite"), true);
  assert.equal(h.matchClient.canSendMove("invite"), true);
  assert.equal(h.matchClient.prepareMove("another-match"), false);
  await settle();
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(h.events.bootstrapReads.length, 1);
  assert.deepEqual(h.records, h.prior);
  assert.equal(h.matchClient.prepareMove("invite"), false);
  assert.equal(h.matchClient.canSendMove("invite"), false);
  await settle();
  assert.ok(reads.mock.callCount() > 0);
  assert.equal(h.events.bootstrapReads.length, 2);
  assert.equal(h.matchClient.canSendMove("invite"), false);
});

test("a second storage outage cannot unblock a conflicting opening during readmission", async (t) => {
  const h = await openDivergentBoard(t, 4);
  const resume = pauseBootstrap(h);
  const { submit, ack } = holdNextMove(t, h);
  h.restoreStorage();
  assert.equal(h.matchClient.prepareMove("invite"), false);
  const restore = blockReads(h);
  h.matchClient.sendMove("z", startFen, "invite");
  assert.equal(h.matchClient.surrender(), false);
  await settle();
  assert.equal(submit.mock.callCount(), 0);
  assert.equal(h.events.surrenders.length, 0);
  assert.deepEqual(h.records, h.prior);
  resume();
  await settle();
  assert.equal(h.matchClient.canSendMove("invite"), false);
  restore();
  const { channel, pair } = initialPair(h);
  channel.onSnapshot({ ...pair, revision: 5 });
  assert.equal(h.matchClient.canSendMove("invite"), true);
  h.matchClient.sendMove("z", startFen, "invite");
  await settle();
  assert.equal(submit.mock.callCount(), 1);
  assert.equal(
    moveBatchHistory(required(submit.mock.calls[0]).arguments[0]),
    otherOpening.flatMovesString + "-z",
  );
  ack.resolve(undefined);
  await settle();
});

test("surrender waits for a resolved opening before showing a result or allowing End Match", async (t) => {
  const h = await openDivergentBoard(t);
  const resume = pauseBootstrap(h);
  const end = t.mock.method(h.api, "endRematchViaApi");
  h.restoreStorage();
  assert.equal(h.matchClient.surrender(), false);
  assert.equal(h.currentMatch()?.status, "active");
  await settle();
  assert.equal(h.matchClient.sendEndMatchIndicator(), false);
  resume();
  await settle();
  assert.equal(h.events.surrenders.length, 0);
  assert.equal(end.mock.callCount(), 0);
  assert.equal(h.matchClient.surrender(), true);
  await h.matchClient.finishMatch();
  assert.equal(h.events.surrenders.length, 1);
  assert.equal(h.matchClient.sendEndMatchIndicator(), true);
  await settle();
  assert.equal(end.mock.callCount(), 1);
});

for (const timing of ["immediately", "after settling"]) {
  for (const action of ["End Match", "Rematch"]) {
    test(`discarding an offline surrender blocks ${action} ${timing} until the board recovers`, async (t) => {
      const records = new Map(await offlineOpening(t));
      const h = recoverySession(t, { records });
      h.setOnline(false);
      await h.open();
      const onAccepted = t.mock.fn();
      const rematch = action === "Rematch";
      const send = () =>
        rematch
          ? h.matchClient.sendRematchProposal(onAccepted)
          : h.matchClient.sendEndMatchIndicator();
      const request = t.mock.method(
        h.api,
        rematch ? "proposeRematchViaApi" : "endRematchViaApi",
      );
      const submit = t.mock.method(h.api, "submitMoveViaApi");
      h.matchClient.sendMove(
        otherOpening.flatMovesString,
        otherOpening.fen,
        "invite",
      );
      await settle();
      assert.equal(h.matchClient.surrender(), true);
      void h.matchClient.finishMatch().catch(() => {});
      await settle();
      assert.equal(h.currentMatch()?.status, "surrendered");
      h.setOnline(true);
      h.restoreStorage();
      const { channel, pair } = initialPair(h);
      const resume = pauseBootstrap(h);
      channel.onSnapshot({ ...pair, revision: 3 });
      if (timing === "after settling") await settle();
      const accepted = send();
      await settle();
      resume();
      await settle();
      assert.equal(accepted, false);
      assert.equal(onAccepted.mock.callCount(), 0);
      assert.equal(request.mock.callCount(), 0);
      assert.equal(h.context()?.matchId, "invite");
      assert.equal(h.events.surrenders.length, 0);
      assert.equal(submit.mock.callCount(), 0);
      // The delayed bootstrap is still at revision 1. Only a current pair can restore input.
      assert.equal(h.matchClient.canSendMove("invite"), false);
      initialPair(h).channel.onSnapshot({ ...pair, revision: 3 });
      assert.equal(h.currentMatch()?.status, "active");
      assert.equal(h.currentMatch()?.flatMovesString, "");
      assert.equal(h.matchClient.canSendMove("invite"), true);
      assert.equal(h.matchClient.surrender(), true);
      await h.matchClient.finishMatch();
      assert.equal(h.events.surrenders.length, 1);
      assert.equal(send(), true);
      await settle();
      assert.equal(request.mock.callCount(), 1);
      if (rematch) {
        assert.equal(onAccepted.mock.callCount(), 1);
        assert.equal(h.context()?.matchId, "invite1");
      }
    });
  }
}

/** @param {ReturnType<typeof recoverySession>} h @param {typeof hostOpening} host @param {typeof hostOpening} guest */
function servePair(h, host, guest) {
  h.setBootstrapMatch((pair) => ({
    ...pair,
    hostMatch: host,
    guestMatch: guest,
  }));
}

function swappedOpening() {
  const game = new Game({ variant: "SwappedManaRows" });
  const host = {
    ...whiteOpening([]),
    fen: game.toFen(),
    gameVariant: game.variant,
  };
  const guest = { ...host, color: /** @type {const} */ ("black") };
  return { game, host, guest };
}

const rejectVariant = async () => {
  throw Object.assign(new Error("match-state-game-variant-conflict"), {
    code: "failed-precondition",
  });
};

for (const pending of [true, false]) {
  test(`a variant correction keeps the confirmed moves after a ${pending ? "pending" : "rejected"} command`, async (t) => {
    const h = recoverySession(t, { readMatch: () => hostOpening }, "enabled");
    h.api.readMatchSyncViaApi = () => new Promise(() => {});
    const emit = await openWithHealthySocket(h);
    const initial = required(h.board()?.snapshot);
    const end = t.mock.method(h.api, "endRematchViaApi");
    const old = pending ? holdNextMove(t, h) : null;
    if (!old) h.api.submitMoveViaApi = rejectVariant;
    const move = "l9,4;l8,5";
    h.matchClient.sendMove(move, whiteOpening([firstMove, move]).fen, "invite");
    await settle();
    if (old) assert.equal(h.matchClient.sendEndMatchIndicator(), true);
    const { host, guest, game } = swappedOpening();
    assert.equal(game.playFen(firstMove).kind, "complete");
    const hostMatch = {
      ...host,
      flatMovesString: firstMove,
      fen: game.toFen(),
    };
    const corrected = { ...initial, hostMatch, guestMatch: guest, revision: 3 };
    emit({ ...corrected, guestMatch: { ...guest, fen: startFen } });
    assert.equal(h.matchClient.canSendMove("invite"), false);
    emit.send({
      schemaVersion: 3,
      type: "snapshot",
      snapshot: roundWire(corrected, firstMove),
    });
    old?.ack.resolve(undefined);
    await settle();
    assert.equal(h.matchClient.canSendMove("invite"), true);
    assert.equal(h.currentMatch()?.fen, hostMatch.fen);
    assert.equal(h.pendingEnd(), null);
    assert.equal(end.mock.callCount(), 0);
    if (old) {
      assert.equal(old.submit.mock.callCount(), 1);
      assert.ok([...h.records.keys()].some((key) => key.endsWith(":conflict")));
    }
    const { submit, ack } = holdNextMove(t, h);
    assert.equal(game.playFen(move).kind, "complete");
    h.matchClient.sendMove(move, game.toFen(), "invite");
    await settle();
    const request = required(submit.mock.calls[0]).arguments[0];
    assert.equal(request.gameVariant, game.variant);
    assert.deepEqual(request.confirmed, {
      fen: hostMatch.fen,
      flatMovesString: firstMove,
    });
    assert.deepEqual(request.actions, [[move, game.toFen()]]);
    ack.resolve(undefined);
    await settle();
  });
}

test("late storage archives moves from a different variant after the same confirmed opening move", async (t) => {
  const original = recoverySession(
    t,
    { readMatch: () => hostOpening },
    "enabled",
  );
  original.setOnline(false);
  await original.open();
  const second = "l9,4;l8,5";
  original.matchClient.sendMove(
    second,
    whiteOpening([firstMove, second]).fen,
    "invite",
  );
  const records = new Map(original.records);
  const { game, host, guest } = swappedOpening();
  assert.equal(game.playFen(firstMove).kind, "complete");
  const hostMatch = { ...host, flatMovesString: firstMove, fen: game.toFen() };
  const h = recoverySession(t, { records, readMatch: () => hostMatch });
  servePair(h, hostMatch, guest);
  const submit = t.mock.method(h.api, "submitMoveViaApi");
  await h.open();
  const { channel, pair } = initialPair(h);
  h.restoreStorage();
  channel.onSnapshot({ ...pair, revision: 2, guestMatch: null });
  assert.equal(h.matchClient.canSendMove("invite"), false);
  channel.onSnapshot({ ...pair, revision: 3 });
  await settle();
  assert.equal(h.matchClient.canSendMove("invite"), true);
  assert.equal(h.currentMatch()?.fen, hostMatch.fen);
  assert.equal(submit.mock.callCount(), 0);
  assert.ok([...records.keys()].some((key) => key.endsWith(":conflict")));
  assert.equal(game.playFen(second).kind, "complete");
  h.matchClient.sendMove(second, game.toFen(), "invite");
  await settle();
  const request = required(submit.mock.calls[0]).arguments[0];
  assert.equal(request.gameVariant, game.variant);
  assert.equal(request.confirmed.fen, hostMatch.fen);
});

test("reloading a saved Classic move on a verified SwappedManaRows opening restores input without replay", async (t) => {
  const { host, guest } = swappedOpening();
  const records = new Map(await offlineOpening(t));
  const h = recoverySession(t, { records, readMatch: () => host }, "enabled");
  servePair(h, host, guest);
  const submit = t.mock.method(h.api, "submitMoveViaApi");
  await h.connect();
  assert.equal(h.matchClient.canSendMove("invite"), true);
  assert.equal(h.currentMatch()?.fen, host.fen);
  assert.equal(submit.mock.callCount(), 0);
  assert.ok([...records.keys()].some((key) => key.endsWith(":conflict")));
});

test("a detached opening correction cancels the old move and its End Match in one read", async (t) => {
  const records = new Map(await offlineOpening(t));
  const h = recoverySession(t, { records }, "enabled");
  h.setOnline(false);
  await h.connect();
  const { host, guest } = swappedOpening();
  const { pair } = initialPair(h);
  const read = t.mock.method(h.api, "readMatchSyncViaApi", async () => ({
    ok: true,
    snapshot: { ...pair, revision: 5, hostMatch: host, guestMatch: guest },
  }));
  const submit = t.mock.method(h.api, "submitMoveViaApi");
  const end = t.mock.method(h.api, "endRematchViaApi");
  assert.equal(h.matchClient.sendEndMatchIndicator(), true);
  await settle();
  h.instance.detachFromMatchSession();
  await settle();
  h.setOnline(true);
  h.wake();
  await settle();
  h.wake();
  await settle();
  assert.equal(read.mock.callCount(), 1);
  assert.equal(submit.mock.callCount(), 0);
  assert.equal(end.mock.callCount(), 0);
  assert.equal(h.pendingEnd(), null);
  assert.equal(h.events.deliveries.at(-1)?.hasPendingMoves, false);
});

for (const stage of ["new", "queued", "rejected", "corrected"]) {
  test(`a saved Classic move cannot block a verified SwappedManaRows opening (${stage})`, async (t) => {
    const { game, host, guest } = swappedOpening();
    const records = new Map(await offlineOpening(t));
    const swapped = stage === "new" || stage === "queued";
    const h = recoverySession(t, {
      records,
      submitMove: rejectVariant,
      readMatch: () => (swapped ? host : whiteOpening([])),
    });
    if (swapped) servePair(h, host, guest);
    await h.open();
    if (stage === "rejected") {
      h.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
      await settle();
      assert.equal(h.matchClient.canSendMove("invite"), false);
    }
    h.setOnline(false);
    const { submit, ack } = holdNextMove(t, h);
    assert.equal(game.playFen(firstMove).kind, "complete");
    if (stage === "queued")
      h.matchClient.sendMove(firstMove, game.toFen(), "invite");
    h.restoreStorage();
    const { channel, pair } = initialPair(h);
    channel.onSnapshot({ ...pair, revision: 2, guestMatch: null });
    assert.equal(h.matchClient.canSendMove("invite"), false);
    channel.onSnapshot({
      ...pair,
      revision: 3,
      hostMatch: host,
      guestMatch: guest,
    });
    assert.equal(h.currentMatch()?.gameVariant, game.variant);
    h.setOnline(true);
    h.wake();
    await settle();
    assert.equal(h.matchClient.canSendMove("invite"), true);
    if (stage !== "queued") {
      assert.equal(h.currentMatch()?.fen, host.fen);
      assert.equal(submit.mock.callCount(), 0);
      h.matchClient.sendMove(firstMove, game.toFen(), "invite");
      await settle();
    }
    assert.equal(submit.mock.callCount(), 1);
    const request = required(submit.mock.calls[0]).arguments[0];
    assert.equal(request.gameVariant, game.variant);
    assert.equal(request.confirmed.fen, host.fen);
    assert.deepEqual(request.actions, [[firstMove, game.toFen()]]);
    ack.resolve(undefined);
    await settle();
    assert.equal(h.events.deliveries.at(-1)?.hasPendingMoves, false);
  });
}

test("a rejected Classic opening in memory cannot block a saved move on the corrected board", async (t) => {
  const { game, host, guest } = swappedOpening();
  const original = recoverySession(t, {}, "enabled");
  servePair(original, host, guest);
  original.setOnline(false);
  await original.open();
  assert.equal(game.playFen(firstMove).kind, "complete");
  original.matchClient.sendMove(firstMove, game.toFen(), "invite");
  const h = recoverySession(t, {
    records: new Map(original.records),
    submitMove: rejectVariant,
  });
  await h.open();
  h.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
  await settle();
  assert.equal(h.matchClient.canSendMove("invite"), false);
  h.instance.detachFromMatchSession();
  await settle();
  servePair(h, host, guest);
  h.restoreStorage();
  const { submit, ack } = holdNextMove(t, h);
  await h.connect();
  assert.equal(submit.mock.callCount(), 1);
  const request = required(submit.mock.calls[0]).arguments[0];
  assert.equal(request.gameVariant, game.variant);
  assert.deepEqual(request.actions, [[firstMove, game.toFen()]]);
  ack.resolve(undefined);
  await settle();
});

for (const gameVariant of ["SwappedManaRows", "Classic"]) {
  test(`a discarded Classic opening cannot relabel a verified SwappedManaRows undo (stored ${gameVariant})`, async (t) => {
    const records = new Map(await offlineOpening(t));
    const game = new Game({ variant: "SwappedManaRows" });
    const guest = {
      ...whiteOpening([]),
      color: /** @type {const} */ ("black"),
      fen: game.toFen(),
      gameVariant,
    };
    assert.equal(game.playFen(otherOpening.flatMovesString).kind, "complete");
    const host = {
      ...otherOpening,
      fen: game.toFen(),
      gameVariant,
    };
    const h = recoverySession(t, { records, readMatch: () => host });
    servePair(h, host, guest);
    const { submit, ack } = holdNextMove(t, h);
    await h.open();
    h.setOnline(false);
    h.matchClient.sendMove("z", guest.fen, "invite");
    h.restoreStorage();
    const { channel, pair } = initialPair(h);
    channel.onSnapshot({ ...pair, revision: 3 });
    h.setOnline(true);
    h.wake();
    await settle();
    assert.equal(submit.mock.callCount(), 1);
    const request = required(submit.mock.calls[0]).arguments[0];
    assert.equal(moveBatchHistory(request), host.flatMovesString + "-z");
    assert.equal(h.currentMatch()?.gameVariant, gameVariant);
    assert.equal(request.gameVariant, game.variant);
    ack.resolve(undefined);
    await settle();
  });
}

for (const first of ["snapshot", "takeback"]) {
  test(`a verified opening supersedes a divergent offline move when storage returns before a ${first}`, async (t) => {
    const h = await openDivergentBoard(t, 4);
    const { records, prior } = h;
    const { submit, ack } = holdNextMove(t, h);
    h.restoreStorage();
    if (first === "takeback") {
      h.matchClient.sendMove("z", startFen, "invite");
      assert.equal(
        h.currentMatch()?.flatMovesString,
        otherOpening.flatMovesString,
      );
      await settle();
    }
    const { channel, pair, guest } = initialPair(h);
    channel.onSnapshot({ ...pair, revision: 3 });
    assert.equal(h.matchClient.canSendMove("invite"), false);
    assert.equal(channel.awaitingCorrection?.(), true);
    channel.onSnapshot({ ...pair, revision: 5, guestMatch: null });
    assert.equal(h.matchClient.canSendMove("invite"), false);
    assert.deepEqual(records, prior);
    channel.onSnapshot({
      ...pair,
      revision: 6,
      guestMatch: { ...guest, fen: hostOpening.fen },
    });
    assert.equal(h.matchClient.canSendMove("invite"), false);
    assert.deepEqual(records, prior);
    channel.onSnapshot({ ...pair, revision: 7 });
    assert.equal(h.matchClient.canSendMove("invite"), true);
    assert.equal(channel.awaitingCorrection?.(), false);
    assert.equal(submit.mock.callCount(), 0);
    assert.ok([...records.keys()].some((key) => key.endsWith(":conflict")));
    h.matchClient.sendMove("z", startFen, "invite");
    await settle();
    assert.equal(submit.mock.callCount(), 1);
    const request = required(submit.mock.calls[0]).arguments[0];
    assert.equal(
      request.confirmed.flatMovesString,
      otherOpening.flatMovesString,
    );
    assert.deepEqual(request.actions, [["z", startFen]]);
    ack.resolve(undefined);
    await settle();
    assert.equal(h.events.deliveries.at(-1)?.hasPendingMoves, false);
  });
}

test("a verified common position retires two competing offline moves without replaying either", async (t) => {
  const records = new Map(await offlineOpening(t));
  const h = recoverySession(t, { records });
  const { submit } = holdNextMove(t, h);
  h.setOnline(false);
  await h.open();
  h.matchClient.sendMove(
    otherOpening.flatMovesString,
    otherOpening.fen,
    "invite",
  );
  h.restoreStorage();
  const { channel, pair } = initialPair(h);
  channel.onSnapshot({ ...pair, revision: 3 });
  h.setOnline(true);
  h.wake();
  await settle();
  assert.equal(h.currentMatch()?.flatMovesString, "");
  assert.equal(h.matchClient.canSendMove("invite"), true);
  assert.equal(submit.mock.callCount(), 0);
  assert.equal(h.events.deliveries.at(-1)?.hasPendingMoves, false);
  const archive = [...records].find(([key]) => key.endsWith(":conflict"));
  assert.ok(archive);
  const [local, saved] = JSON.parse(archive[1]);
  assert.equal(local.pending[0].moveFen, otherOpening.flatMovesString);
  assert.equal(saved.pending[0].moveFen, firstMove);
});

for (const trigger of ["snapshot", "wake"]) {
  test(`a verified saved opening preserves its queued undo on ${trigger}`, async (t) => {
    const { records } = await savedUndo({ queuedOpening: true });
    let remote = whiteOpening([]);
    const h = recoverySession(t, { records, readMatch: () => remote });
    h.setOnline(false);
    const { submit, ack } = holdNextMove(t, h);
    await h.open();
    h.matchClient.sendMove(
      otherOpening.flatMovesString,
      otherOpening.fen,
      "invite",
    );
    h.restoreStorage();
    const { channel, pair } = initialPair(h);
    remote = hostOpening;
    if (trigger === "snapshot") {
      channel.onSnapshot({ ...pair, revision: 2, hostMatch: hostOpening });
      await settle();
      assert.equal(h.currentMatch()?.flatMovesString, firstMove + "-z");
    }
    h.setOnline(true);
    h.wake();
    await settle();
    assert.equal(h.currentMatch()?.flatMovesString, firstMove + "-z");
    assert.equal(submit.mock.callCount(), 1);
    const request = required(submit.mock.calls[0]).arguments[0];
    assert.equal(request.confirmed.flatMovesString, firstMove);
    assert.deepEqual(request.actions, [["z", startFen]]);
    ack.resolve(undefined);
    await settle();
    assert.equal(h.events.deliveries.at(-1)?.hasPendingMoves, false);
  });
}

for (const queuedOpening of [false, true]) {
  const scenario = queuedOpening ? "queued surrender" : "live board";
  test(`storage restores the pending undo during recovery (${scenario})`, async (t) => {
    const { records } = await savedUndo({ queuedOpening });
    let remote = queuedOpening ? whiteOpening([]) : hostOpening;
    const h = recoverySession(
      t,
      { records, readMatch: () => remote },
      "missing",
    );
    const { submit, ack } = holdNextMove(t, h);
    h.setOnline(false);
    await h.open();
    if (queuedOpening) {
      h.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
      assert.equal(h.matchClient.surrender(), true);
    }
    const { channel, pair } = initialPair(h);
    h.restoreStorage();
    remote = hostOpening;
    channel.onSnapshot({ ...pair, revision: 3, hostMatch: remote });
    await settle();
    assert.equal(h.events.surrenders.length, 0);
    assert.equal(submit.mock.callCount(), 0);
    const target = firstMove + "-z";
    assert.equal(h.currentMatch()?.flatMovesString, target);
    h.setOnline(true);
    h.wake();
    await settle();
    assert.equal(submit.mock.callCount(), 1);
    assert.equal(
      moveBatchHistory(required(submit.mock.calls[0]).arguments[0]),
      target,
    );
    assert.equal(h.events.surrenders.length, 0);
    ack.resolve(undefined);
    await settle();
    assert.equal(h.events.surrenders.length, queuedOpening ? 1 : 0);
  });
}

test("a saved partial surrender blocks the pending undo on an older bootstrap", async (t) => {
  const { records } = await savedUndo({ ending: "partial" });
  const h = recoverySession(
    t,
    { records, readMatch: () => whiteOpening([]) },
    "missing",
  );
  const submit = t.mock.method(h.api, "submitMoveViaApi");
  h.setOnline(false);
  await h.open();
  const { channel, pair } = initialPair(h);
  h.restoreStorage();
  channel.onSnapshot({ ...pair, revision: 3 });
  await settle();
  assert.equal(h.events.surrenders.length, 0);
  assert.equal(submit.mock.callCount(), 0);
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  assert.equal(h.matchClient.canSendMove("invite"), false);
});

test("a pending surrender still blocks play when the saved move has already landed", async (t) => {
  const { original, pair, channel, moved } = await pendingOpening(false);
  assert.ok(pair.guestMatch);
  const guestMatch = {
    ...pair.guestMatch,
    status: /** @type {const} */ ("surrendered"),
  };
  channel.onSnapshot({ ...pair, revision: 7, hostMatch: null, guestMatch });
  const records = new Map(original.records);
  original.authChange(null);
  original.instance.detachFromMatchSession();
  const h = recoverySession(t, { records, readMatch: () => moved }, "missing");
  const submit = t.mock.method(h.api, "submitMoveViaApi");
  await h.open();
  assert.equal(h.matchClient.canSendMove("invite"), true);
  h.restoreStorage();
  h.matchClient.sendMove("z", startFen, "invite");
  await settle();
  assert.equal(submit.mock.callCount(), 0);
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  assert.equal(h.matchClient.canSendMove("invite"), false);
  const live = initialPair(h);
  live.channel.onSnapshot({ ...live.pair, revision: 7, guestMatch });
  assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  assert.equal(h.matchClient.canSendMove("invite"), false);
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
    reconcileRound(fresh, state, {
      scope: { ...players, playerId: players.hostPlayerId },
      resultCheckpoint: { ...players, ...start.progress, recovery: "finish" },
      confirmedMoves: fresh.hostMatch.flatMovesString,
      hasPendingMoves: false,
      needsPair: true,
    }).kind,
    "wait",
  );
  assert.equal(
    reconcileRound(fresh, { ...state, recovery: "finish" }).kind,
    "wait",
  );
});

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
  const before = manaTurn(5);
  const after = manaTurn(4);
  let pair = {
    hostMatch: before.hostMatch,
    guestMatch: before.guestMatch,
    revision: 10,
  };
  h.setBootstrapMatch((original) => ({ ...original, ...pair }));
  await h.connect();
  h.matchClient.sendMove(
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
      submitMove: async (request) =>
        moveBatchHistory(request) === before.flatMovesString
          ? {
              ok: true,
              inviteId: request.inviteId,
              matchId: request.matchId,
              actorUid: request.playerId,
              outcome: "applied",
            }
          : new Promise(() => {}),
    });
    await original.connect();
    if (delayedEcho) {
      original.matchClient.sendMove("l10,6;l9,6", before.fen, "invite");
      await settle();
      assert.equal(original.events.deliveries[0]?.hasPendingMoves, false);
    }
    original.matchClient.sendMove(lastMove, after.fen, "invite");
    const pair = original.events.matches[0]?.options.initialSnapshot;
    assert.ok(pair);
    const records = new Map(original.records);
    original.instance.detachFromMatchSession();

    /** @type {string[]} */
    const sent = [];
    const h = harness({
      records,
      submitMove: async (request) => {
        const { inviteId, matchId, playerId } = request;
        sent.push(moveBatchHistory(request));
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
    const services = h.services;
    const initial = {
      ...pair,
      revision: (missing && !shorter) || delayedEcho ? 10 : 9,
    };
    if (shorter) initial.hostMatch = earlier;
    if (missing) initial.guestMatch = null;
    h.setBootstrapMatch(initial);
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
  original.matchClient.sendMove(local.flatMovesString, local.fen, "invite");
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
  assert.equal(original.matchClient.isAwaitingMatchResult(), true);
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
  assert.equal(h.matchClient.canSendMove("invite"), true);
});

function pendingMoveSession(initial = response(), records = new Map()) {
  const ack = Promise.withResolvers();
  const original = harness({
    initial,
    records,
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

async function liveWinningEnd(
  queueEnd = true,
  records = new Map(),
  outage = "",
) {
  const initial = response(snapshot({ hostColor: "black" }));
  const { original, ack } = pendingMoveSession(initial, records);
  const before = canonicalScoreMatchPair({
    hostColor: "black",
    completed: false,
  });
  const final = canonicalScoreMatchPair({ hostColor: "black" });
  original.setBootstrapMatch({ ...players, ...before, revision: 10 });
  const restore =
    outage === "missing storage" && original.blockStorage("missing");
  if (restore) {
    original.instance.connectToGame("login", "invite", false);
    await settle();
  } else await original.connect();
  const { setItem } = original.storage;
  if (outage === "storage quota")
    original.storage.setItem = () => {
      throw new Error("quota");
    };
  const move = final.hostMatch.flatMovesString.split("-").at(-1);
  assert.ok(move);
  original.matchClient.sendMove(move, final.hostMatch.fen, "invite");
  void original.matchClient.finishMatch().catch(() => {});
  if (queueEnd)
    assert.equal(original.matchClient.sendEndMatchIndicator(), true);
  await settle();
  if (restore) restore();
  original.storage.setItem = setItem;
  return { original, initial, before, final, ack };
}

async function pendingOpening(resign = true) {
  const { original, ack } = pendingMoveSession();
  await original.connect();
  const channel = original.events.matches[0]?.options;
  assert.ok(channel?.initialSnapshot);
  const moved = whiteOpening(["l10,5;l9,4"]);
  original.matchClient.sendMove(moved.flatMovesString, moved.fen, "invite");
  if (resign) {
    assert.equal(original.matchClient.surrender(), true);
    void original.matchClient.finishMatch().catch(() => {});
  }
  await settle();
  return { original, channel, pair: channel.initialSnapshot, moved, ack };
}

/** @param {TestContext} t @param {Awaited<ReturnType<typeof pendingOpening>>} opening */
async function clearOpeningOnAnotherPage(t, { original, moved }) {
  const other = recoverySession(
    t,
    {
      records: original.records,
      readMatch: () => moved,
    },
    "enabled",
  );
  other.setOnline(false);
  await other.connect();
  other.instance.detachFromMatchSession();
  await settle();
  assert.equal(original.records.size, 0);
}

test("a detached acknowledgement retires immediately after another page clears the journal", async (t) => {
  const opening = await pendingOpening(false);
  const { original, ack } = opening;
  original.instance.detachFromMatchSession();
  await clearOpeningOnAnotherPage(t, opening);
  ack.resolve(undefined);
  await settle();
  assert.equal(original.writes.counts().moves, 0);
  assert.equal(original.writes.counts().recent, 1);
});

test("an undo queued after another page clears the journal keeps the original players", async (t) => {
  const opening = await pendingOpening(false);
  const { original } = opening;
  t.after(() => original.instance.detachFromMatchSession());
  await clearOpeningOnAnotherPage(t, opening);
  original.setOnline(false);
  original.matchClient.sendMove("z", startFen, "invite");
  assert.equal(original.currentMatch()?.flatMovesString, firstMove + "-z");
  const scope = required(original.events.deliveries[0]).scope;
  const saved = readMoveJournal(
    { storage: original.storage },
    moveDeliveryStorageKey(scope),
    (error) => assert.fail(String(error)),
  );
  assert.equal(saved?.checkpoint?.hostPlayerId, "host");
  assert.equal(saved?.checkpoint?.guestPlayerId, "guest");
  const replacement = recoverySession(
    t,
    {
      initial: response(snapshot({ guestId: "replacement", revision: 3 })),
      records: new Map(original.records),
    },
    "enabled",
  );
  const retry = holdNextMove(t, replacement);
  await replacement.connect();
  assert.equal(retry.submit.mock.callCount(), 0);
  assert.equal(replacement.currentMatch()?.flatMovesString, "");
});

for (const event of [
  "undo",
  "socket echo",
  "rejection with an unreadable checkpoint",
]) {
  test(`a stale ${event} preserves the replacement guest's opening`, async (t) => {
    const { original, ack, channel, pair, moved } = await pendingOpening(false);
    t.after(() => original.instance.detachFromMatchSession());
    const other = recoverySession(
      t,
      {
        initial: response(snapshot({ guestId: "replacement", revision: 3 })),
        records: original.records,
      },
      "enabled",
    );
    other.setOnline(false);
    await other.connect();
    other.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
    assert.equal(other.currentMatch()?.flatMovesString, firstMove);
    const saved = new Map(original.records);
    original.setOnline(false);
    if (event === "undo")
      original.matchClient.sendMove("z", startFen, "invite");
    else if (event === "socket echo") {
      channel.onSnapshot({ ...pair, revision: 2, hostMatch: moved });
      ack.resolve(undefined);
    } else {
      original.instance.detachFromMatchSession();
      const restore = blockReads(original, ":result");
      ack.reject(revisionChangedError());
      await settle();
      restore();
    }
    await settle();
    for (const [key, value] of saved)
      assert.equal(original.records.get(key), value);
  });
}

test("a saved partial result blocks resignation until the current pair confirms the ending", async (t) => {
  const { original, ack, channel, pair, moved } = await pendingOpening();
  t.after(() => original.instance.detachFromMatchSession());
  const other = recoverySession(t, { records: original.records }, "enabled");
  other.setOnline(false);
  await other.connect();
  const final = {
    ...pair,
    revision: 10,
    hostMatch: moved,
    guestMatch: {
      ...required(pair.guestMatch),
      status: /** @type {const} */ ("surrendered"),
    },
  };
  initialPair(other).channel.onSnapshot({ ...final, hostMatch: null });
  ack.resolve(undefined);
  await settle();
  assert.equal(original.events.surrenders.length, 0);
  original.wake();
  channel.onSnapshot(final);
  await settle();
  assert.equal(original.events.surrenders.length, 0);
  assert.equal(original.writes.counts().surrenders, 0);
  assert.equal(original.board()?.verifiedResult?.revision, final.revision);
});

test("a live acknowledgement before wake leaves a saved undo and close waiting for both players", async (t) => {
  const { original, ack, pair, moved, channel } = await pendingOpening(false);
  t.after(() => {
    original.setOnline(false);
    original.instance.detachFromMatchSession();
  });
  const other = recoverySession(t, { records: original.records }, "enabled");
  other.setOnline(false);
  await other.connect();
  other.matchClient.sendMove("z", startFen, "invite");
  assert.equal(other.currentMatch()?.flatMovesString, firstMove + "-z");
  const saved = saveCloseAndLeave(other);
  const undo = holdNextMove(t, original);
  const close = t.mock.method(original.services, "endRematchViaApi");
  ack.resolve(undefined);
  await settle();
  original.wake();
  await settle();
  assert.equal(channel.needsBoardRepair?.(), true);
  assert.equal(undo.submit.mock.callCount(), 0);
  assert.equal(close.mock.callCount(), 0);

  channel.onSnapshot({ ...pair, revision: 2, hostMatch: moved });
  await settle();
  assert.equal(undo.submit.mock.callCount(), 1);
  assert.deepEqual(undo.submit.mock.calls[0]?.arguments[0].actions, [
    ["z", startFen],
  ]);
  assert.equal(close.mock.callCount(), 0);
  undo.ack.resolve(undefined);
  await settle();
  assert.equal(close.mock.callCount(), 1);
  assert.equal(
    close.mock.calls[0]?.arguments[0].operationId,
    saved.operationId,
  );
});

for (const { revision, duringToken, failedRead, opening } of [
  { revision: 3, opening: true },
  { revision: 3, opening: true, duringToken: true },
  { revision: 1 },
  { revision: 3 },
  { revision: 3, duringToken: true },
  { revision: 3, duringToken: true, failedRead: true },
]) {
  const phase = duringToken ? "authentication" : "move delivery";
  const source = opening ? "opening" : "close";
  const outcome = revision > 1 ? "cancels" : "preserves";
  test(`a guest's saved ${source} at revision ${revision} ${outcome} a resignation during ${phase}${failedRead ? " after a failed lookup" : ""}`, async (t) => {
    const { original, ack } = await pendingOpening();
    t.after(() => original.instance.detachFromMatchSession());
    const token = Promise.withResolvers();
    if (duringToken) {
      const send = original.services.surrenderMatchViaApi;
      const waiting = t.mock.fn();
      original.services.surrenderMatchViaApi = async (...args) => {
        waiting();
        await token.promise;
        args[2]?.assertCanSend?.();
        return send(...args);
      };
      ack.resolve(undefined);
      await settle();
      assert.equal(waiting.mock.callCount(), 1);
    }
    const initial = response(snapshot({ guestId: "replacement", revision }));
    const other = recoverySession(
      t,
      { initial, records: original.records },
      "enabled",
    );
    other.setOnline(false);
    await other.connect();
    const saved = opening ? null : saveCloseAndLeave(other);
    if (saved) assert.equal(saved.opponentUid, "replacement");
    else {
      other.matchClient.sendMove(firstMove, hostOpening.fen, "invite");
      assert.equal(other.currentMatch()?.flatMovesString, firstMove);
      assert.equal(original.pendingEnd(), null);
    }
    assert.equal(original.events.surrenders.length, 0);
    const close = t.mock.method(original.services, "endRematchViaApi");
    const retry = holdNextMove(t, original);
    const resume = pauseBootstrap(original);
    t.after(resume);
    if (revision > 1) original.setResponse(initial);
    if (failedRead) failNextRead(original.storage, "pending-rematch-ends:");
    if (duringToken) token.resolve(undefined);
    else ack.resolve(undefined);
    await settle();
    assert.equal(original.events.surrenders.length, revision > 1 ? 0 : 1);
    assert.equal(close.mock.callCount(), 0);
    assert.equal(original.pendingEnd()?.operationId, saved?.operationId);
    resume();
    await settle();
    assert.equal(original.writes.counts().surrenders, 0);
    if (revision > 1) {
      assert.equal(original.matchClient.getOpponentId(), "replacement");
      assert.equal(original.currentMatch()?.status, "active");
      assert.equal(close.mock.callCount(), Number(!!saved));
      assert.equal(
        close.mock.calls[0]?.arguments[0].operationId,
        saved?.operationId,
      );
      assert.equal(retry.submit.mock.callCount(), Number(!!opening));
      retry.ack.resolve(undefined);
      await settle();
      assert.equal(original.events.surrenders.length, 0);
      assert.equal(original.pendingEnd(), null);
    }
  });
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
  h.setBootstrapMatch((original) =>
    h.events.bootstrapReads.length === 1
      ? { ...original, guestMatch: null }
      : { ...original, revision: 10 },
  );
  await h.connect();
  assert.equal(h.matchClient.canSendMove("invite"), false);
  await h.connect();
  assert.equal(h.matchClient.canSendMove("invite"), false);
  assert.deepEqual(h.records, saved);
  const current = h.events.matches.at(-1)?.options;
  assert.ok(current?.initialSnapshot);
  assert.equal(current.needsBoardRepair?.(), true);
  current.onSnapshot({ ...current.initialSnapshot, revision: 11 });
  assert.equal(h.matchClient.canSendMove("invite"), true);
  assert.equal(current.needsBoardRepair?.(), false);
});

for (const action of ["End Match", "Play Again"]) {
  for (const before of [true, false]) {
    test(`an empty opening snapshot missing the guest ${before ? "before" : "after"} ${action} blocks a late acknowledgement`, async (t) => {
      const { original: h, channel, pair, moved, ack } = await pendingOpening();
      t.after(() => {
        h.authChange(null);
        h.instance.detachFromMatchSession();
      });
      const end = action === "End Match";
      const request = t.mock.method(
        h.services,
        end ? "endRematchViaApi" : "proposeRematchViaApi",
      );
      const partial = { ...pair, guestMatch: null, revision: 2 };
      if (before) channel.onSnapshot(partial);
      assert.equal(
        end
          ? h.matchClient.sendEndMatchIndicator()
          : h.matchClient.sendRematchProposal(),
        true,
      );
      if (!before) channel.onSnapshot(partial);
      ack.resolve(undefined);
      await settle();
      assert.equal(h.events.surrenders.length, 0);
      assert.equal(request.mock.callCount(), 0);
      if (end) assert.ok(h.pendingEnd());
      channel.onSnapshot({ ...pair, hostMatch: moved, revision: 3 });
      await settle();
      assert.equal(h.events.surrenders.length, 1);
      assert.equal(request.mock.callCount(), 1);
      assert.equal(h.pendingEnd(), null);
    });
  }
}

for (const trigger of ["partial snapshot", "wake"]) {
  test(`a conflicting journal discovered on ${trigger} holds End Match past the winning acknowledgement`, async (t) => {
    const initial = response(snapshot({ hostColor: "black" }));
    const before = canonicalScoreMatchPair({
      hostColor: "black",
      completed: false,
    });
    const final = canonicalScoreMatchPair({ hostColor: "black" });
    const prior = recoverySession(t, { initial }, "enabled");
    servePair(prior, before.hostMatch, before.guestMatch);
    prior.setOnline(false);
    await prior.open();
    const game = Game.fromFen(before.hostMatch.fen);
    assert.ok(game);
    const other = "l1,9;l2,10";
    assert.equal(game.playFen(other).kind, "complete");
    prior.matchClient.sendMove(other, game.toFen(), "invite");
    const h = recoverySession(
      t,
      { initial, records: new Map(prior.records) },
      "enabled",
    );
    const restore = blockReads(h);
    servePair(h, before.hostMatch, before.guestMatch);
    const { ack, submit } = holdNextMove(t, h);
    const end = t.mock.method(h.api, "endRematchViaApi");
    await h.open();
    const move = final.hostMatch.flatMovesString.split("-").at(-1);
    assert.ok(move);
    h.matchClient.sendMove(move, final.hostMatch.fen, "invite");
    assert.equal(h.matchClient.sendEndMatchIndicator(), true);
    await settle();
    restore();
    const { channel, pair } = initialPair(h);
    if (trigger === "wake") {
      t.after(pauseBootstrap(h));
      h.wake();
    } else channel.onSnapshot({ ...pair, revision: 2, guestMatch: null });
    ack.resolve(undefined);
    await settle();
    assert.equal(end.mock.callCount(), 0);
    assert.ok(h.pendingEnd());
    h.api.didReceiveMatchUpdates = ({ snapshot }) =>
      reconcileRound(snapshot).kind === "finish";
    channel.onSnapshot({ ...pair, ...final, revision: 3 });
    await settle();
    assert.equal(submit.mock.callCount(), 1);
    assert.equal(end.mock.callCount(), 1);
    assert.equal(h.pendingEnd(), null);
  });
}

test("an older End Match checkpoint cannot hide the opponent's move confirmed while detached", async (t) => {
  const { guestMatch: white, hostMatch: black } = manaTurn(4);
  const moves = white.flatMovesString.split("-");
  const last = moves.pop();
  assert.ok(last);
  const h = recoverySession(
    t,
    {
      readMatch: () => whiteOpening(moves),
      surrender: () => new Promise(() => {}),
    },
    "enabled",
  );
  holdNextMove(t, h);
  const end = t.mock.method(h.api, "endRematchViaApi");
  await h.open();
  const { pair } = initialPair(h);
  const stale = { ...pair, hostMatch: white, revision: 2 };
  const newer = { ...stale, guestMatch: black, revision: 3 };
  h.api.readMatchSyncViaApi = async () => ({ ok: true, snapshot: newer });
  h.matchClient.sendMove(last, white.fen, "invite");
  assert.equal(h.matchClient.surrender(), true);
  assert.equal(h.matchClient.sendEndMatchIndicator(), true);
  const retained = h.pendingEnd()?.checkpoint;
  assert.ok(retained);
  await settle();
  h.instance.detachFromMatchSession();
  await settle();
  assert.equal(
    h.events.deliveries[0]?.lastProgress?.guestMoves,
    black.flatMovesString,
  );
  assert.equal(h.pendingEnd()?.checkpoint?.guestMoves, black.flatMovesString);
  const earlier = {
    retained,
    observedRevision: -1,
    recovery: null,
    progress: null,
  };
  assert.equal(
    reconcileRound(stale, earlier, h.events.deliveries[0]).kind,
    "stale",
  );

  h.setBootstrapMatch(stale);
  await h.open();
  const { channel, guest } = initialPair(h);
  channel.onSnapshot({
    ...stale,
    revision: 4,
    guestMatch: { ...guest, status: "surrendered" },
  });
  await settle();
  assert.equal(end.mock.callCount(), 0);
  assert.ok(h.pendingEnd());
  channel.onSnapshot({
    ...newer,
    revision: 5,
    guestMatch: { ...black, status: "surrendered" },
  });
  await settle();
  assert.equal(end.mock.callCount(), 1);
  assert.equal(h.pendingEnd(), null);
});

test("a verified background ending releases End Match without another resignation or read", async (t) => {
  const { original: h, pair, moved, ack } = await pendingOpening();
  const api = h.services;
  const guest = pair.guestMatch;
  assert.ok(guest);
  let reads = 0;
  api.readMatchSyncViaApi = async () => {
    if (++reads > 1) throw new TypeError("fetch failed");
    return {
      ok: true,
      snapshot: {
        ...pair,
        revision: 3,
        hostMatch: moved,
        guestMatch: { ...guest, status: "surrendered" },
      },
    };
  };
  const surrender = t.mock.method(api, "surrenderMatchViaApi", async () => {
    throw new Error("match-surrender-blocked");
  });
  const end = t.mock.method(api, "endRematchViaApi");
  assert.equal(h.matchClient.sendEndMatchIndicator(), true);
  h.instance.detachFromMatchSession();
  await settle();
  ack.resolve(undefined);
  await settle();
  assert.equal(end.mock.callCount(), 1);
  assert.equal(surrender.mock.callCount(), 0);
  assert.equal(reads, 1);
  assert.equal(h.pendingEnd(), null);
});

test("reconnect blocks takebacks until a queued resignation settles", async (t) => {
  const { original: h, pair, moved, ack } = await pendingOpening();
  t.after(() => h.instance.detachFromMatchSession());
  const api = h.services;
  const reply = Promise.withResolvers();
  const surrender = t.mock.method(api, "surrenderMatchViaApi", async () => {
    await reply.promise;
    throw new Error("match-surrender-blocked");
  });
  api.readMatchSyncViaApi = async () => ({
    ok: true,
    snapshot: { ...pair, hostMatch: moved, revision: 2 },
  });
  const end = t.mock.method(api, "endRematchViaApi");
  assert.equal(h.matchClient.sendEndMatchIndicator(), true);
  await h.connect();
  const submit = t.mock.method(api, "submitMoveViaApi");
  const checkBlocked = () => {
    assert.equal(h.matchClient.canSendMove("invite"), false);
    assert.equal(h.matchClient.prepareMove("invite"), false);
    h.matchClient.sendMove("z", startFen, "invite");
    assert.equal(h.currentMatch()?.flatMovesString, firstMove);
    assert.equal(submit.mock.callCount(), 0);
  };
  assert.equal(surrender.mock.callCount(), 0);
  checkBlocked();
  ack.resolve(undefined);
  await settle();
  assert.equal(surrender.mock.callCount(), 1);
  checkBlocked();
  reply.resolve(undefined);
  await settle();
  assert.equal(h.pendingEnd(), null);
  assert.equal(end.mock.callCount(), 0);
  assert.equal(h.matchClient.prepareMove("invite"), true);
});

test("a queued resignation survives the background retry limit and precedes End Match on reconnect", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { original: h, pair, moved, ack } = await pendingOpening();
  t.after(() => {
    h.authChange(null);
    h.instance.detachFromMatchSession();
  });
  const api = h.services;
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
  assert.equal(h.matchClient.sendEndMatchIndicator(), true);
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

  h.setBootstrapMatch({ ...pair, hostMatch: moved, revision: 2 });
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
  const api = h.services;
  const submit = t.mock.method(api, "submitMoveViaApi");
  const end = t.mock.method(api, "endRematchViaApi");
  h.setBootstrapMatch(match);
  await h.connect();
  const channel = h.events.matches[0]?.options;
  assert.ok(channel);
  return { h, channel, submit, end };
}

for (const mode of ["independent", "confirmed", "cancelled", "no end"]) {
  const ending = mode !== "no end";
  test(`a first move on partial reload respects the saved End Match dependency (${mode})`, async (t) => {
    const { original, pair, moved } = await pendingOpening(
      mode === "confirmed" || mode === "cancelled",
    );
    if (ending)
      assert.equal(original.matchClient.sendEndMatchIndicator(), true);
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
    const current = {
      ...pair,
      hostMatch:
        mode === "confirmed"
          ? { ...moved, status: /** @type {const} */ ("surrendered") }
          : moved,
      revision: 2,
    };
    h.services.readMatchSyncViaApi = async () => ({
      ok: true,
      snapshot: current,
    });
    channel.onSnapshot(current);
    await settle();
    assert.equal(submit.mock.callCount(), ending ? 0 : 1);
    assert.equal(
      end.mock.callCount(),
      Number(mode === "confirmed" || mode === "independent"),
    );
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

/** @param {TestContext} t */
async function winningMoveRecovery(t) {
  const { initial, records, before, final } = await queuedWinningEnd();
  const h = recoverySession(t, {
    initial,
    records,
    readMatch: () => before.hostMatch,
  });
  const { submit, ack } = holdNextMove(t, h);
  const end = t.mock.method(h.api, "endRematchViaApi");
  const match = { ...players, ...before, revision: 10 };
  h.setBootstrapMatch(match);
  h.api.readMatchSyncViaApi = async () => ({ ok: true, snapshot: match });
  const last = final.hostMatch.flatMovesString.split("-").at(-1);
  assert.ok(last);
  const play = () =>
    h.matchClient.sendMove(last, final.hostMatch.fen, "invite");
  return { h, submit, ack, end, before, final, play };
}

function revisionChangedError() {
  return Object.assign(new Error("match-state-revision-changed"), {
    code: "failed-precondition",
  });
}

/** @param {Session} other */
function saveCloseAndLeave(other) {
  assert.equal(other.matchClient.sendEndMatchIndicator(), true);
  const saved = other.pendingEnd();
  assert.ok(saved);
  other.instance.detachFromMatchSession();
  return saved;
}

test("a late winning move rejection cancels the local close after another page cleared the rejected journal", async (t) => {
  const { original: h, initial, ack } = await liveWinningEnd();
  t.after(() => h.instance.detachFromMatchSession());
  const end = t.mock.method(h.services, "endRematchViaApi");
  const other = recoverySession(t, { initial, records: h.records }, "enabled");
  other.setBootstrapMatch(initialPair(h).pair);
  const retry = holdNextMove(t, other);
  await other.connect();
  assert.equal(retry.submit.mock.callCount(), 1);
  retry.ack.reject(revisionChangedError());
  await settle();
  await other.connect();
  const moves = h.events.deliveries[0];
  assert.ok(moves);
  assert.equal(h.records.has(moveDeliveryStorageKey(moves.scope)), false);
  assert.equal(h.pendingEnd(), null);

  ack.reject(revisionChangedError());
  await settle();
  h.wake();
  await settle();
  assert.equal(end.mock.callCount(), 0);
  assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), false);
});

for (const landed of [false, true]) {
  for (const { failures = 0, outage } of [
    { failures: 0 },
    { failures: 1 },
    { failures: 2 },
    { outage: "storage quota" },
    { outage: "missing storage" },
  ]) {
    if (landed && outage) continue;
    const scenario = outage ?? `${failures} read failures`;
    test(`a late winning move rejection preserves another page's close after a verified ${landed ? "win" : "guest surrender"} (${scenario})`, async (t) => {
      const {
        original: h,
        before,
        final: win,
        ack,
      } = await liveWinningEnd(false, new Map(), outage);
      t.after(() => h.instance.detachFromMatchSession());
      if (outage) {
        assert.equal(h.events.deliveries[0]?.hasPendingMoves, true);
        assert.equal(h.records.size, 0);
      }
      const initial = response(snapshot({ hostColor: "black", revision: 11 }));
      const final = {
        ...players,
        revision: 11,
        ...(landed
          ? win
          : {
              ...before,
              guestMatch: {
                ...before.guestMatch,
                status: /** @type {const} */ ("surrendered"),
              },
            }),
      };
      const other = recoverySession(
        t,
        { initial, records: h.records },
        "enabled",
      );
      other.setOnline(false);
      other.setBootstrapMatch(final);
      await other.connect();
      assert.ok(other.board()?.verifiedResult);
      const saved = saveCloseAndLeave(other);

      h.setResponse(initial);
      h.setBootstrapMatch(final);
      h.services.readMatchSyncViaApi = async () => ({
        ok: true,
        snapshot: final,
      });
      const end = t.mock.method(h.services, "endRematchViaApi");
      if (failures) failNextRead(h.storage, "pending-moves:", failures);
      ack.reject(revisionChangedError());
      await settle();
      h.wake();
      await settle();
      assert.equal(end.mock.callCount(), 1, "wake missed the verified close");
      assert.equal(
        end.mock.calls[0]?.arguments[0].operationId,
        saved.operationId,
      );
      assert.equal(h.pendingEnd(), null);
    });
  }
}

for (const [reply, blocked] of /** @type {const} */ ([
  ["rejection", false],
  ["rejection", true],
  ["acknowledgement", false],
  ["acknowledgement", true],
  ["acknowledgement on the live board", false],
  ["finished reply", false],
  ["acknowledgement during wake", false],
  ["acknowledgement after a stale wake", false],
])) {
  test(`a late ${reply} cannot erase a queued win and close against a replacement guest (${blocked ? "unreadable" : "readable"} journal)`, async (t) => {
    const { original, before, final, ack } = await liveWinningEnd(false);
    t.after(() => {
      original.setOnline(false);
      original.pauseEnds();
      original.instance.detachFromMatchSession();
    });
    if (reply !== "acknowledgement on the live board")
      original.instance.detachFromMatchSession();
    await settle();
    const { records } = original;
    const initial = response(
      snapshot({ hostColor: "black", guestId: "replacement", revision: 11 }),
    );
    const pair = {
      ...players,
      ...before,
      guestPlayerId: "replacement",
      revision: 11,
    };
    const other = recoverySession(t, { initial, records }, "enabled");
    other.setOnline(false);
    other.setBootstrapMatch(pair);
    await other.connect();
    const move = final.hostMatch.flatMovesString.split("-").at(-1);
    assert.ok(move);
    other.matchClient.sendMove(move, final.hostMatch.fen, "invite");
    assert.equal(
      other.currentMatch()?.flatMovesString,
      final.hostMatch.flatMovesString,
    );
    const saved = saveCloseAndLeave(other);
    assert.equal(saved.opponentUid, "replacement");
    if (blocked) failNextRead(original.storage, "pending-moves:", 2);
    if (reply.endsWith("wake")) {
      original.services.readMatchSyncViaApi = () =>
        reply === "acknowledgement during wake"
          ? new Promise(() => {})
          : Promise.resolve({
              ok: true,
              snapshot: initialPair(original).pair,
            });
      original.wake();
      await settle();
    }

    if (reply === "rejection") ack.reject(revisionChangedError());
    else if (reply === "finished reply")
      ack.reject(new Error("match-move-finished"));
    else ack.resolve(undefined);
    await settle();
    const { submit, end } = await reloadPendingMove(t, records, pair, initial);
    assert.equal(
      submit.mock.callCount(),
      1,
      "lost the replacement guest's winning move",
    );
    assert.equal(
      moveBatchHistory(required(submit.mock.calls[0]).arguments[0]),
      final.hostMatch.flatMovesString,
    );
    assert.equal(end.mock.callCount(), 1);
    assert.equal(
      end.mock.calls[0]?.arguments[0].operationId,
      saved.operationId,
    );
  });
}

for (const trigger of ["wake", "undo"]) {
  test(`${trigger} cannot reuse the old player pair during a slow reconnect`, async (t) => {
    const { original: h, ack, pair } = await pendingOpening(false);
    t.after(() => h.instance.detachFromMatchSession());
    h.setBootstrapMatch({ ...pair, revision: 2, guestMatch: null });
    const resume = pauseBootstrap(h);
    t.after(resume);
    const retry = holdNextMove(t, h);
    ack.reject(
      Object.assign(new Error("match-move-unpaired"), {
        code: "failed-precondition",
      }),
    );
    await settle();
    assert.equal(h.matchClient.canSendMove("invite"), false);

    if (trigger === "wake") h.wake();
    else h.matchClient.sendMove("z", startFen, "invite");
    await settle();
    assert.equal(h.matchClient.canSendMove("invite"), false);
    assert.equal(h.currentMatch()?.flatMovesString, firstMove);
    assert.equal(retry.submit.mock.callCount(), 0);

    resume();
    await settle();
    const channel = required(h.events.matches.at(-1)).options;
    assert.equal(channel.initialSnapshot?.guestMatch, null);
    assert.equal(h.matchClient.canSendMove("invite"), false);
    assert.equal(retry.submit.mock.callCount(), 0);

    channel.onSnapshot({ ...pair, revision: 3 });
    await settle();
    assert.equal(retry.submit.mock.callCount(), 1);
    assert.deepEqual(retry.submit.mock.calls[0]?.arguments[0].actions, [
      [firstMove, hostOpening.fen],
    ]);
    retry.ack.resolve(undefined);
    await settle();
    assert.equal(h.matchClient.canSendMove("invite"), true);
  });
}

test("a detached unpaired reply still requires both seats after reload", async (t) => {
  const { original, pair, ack } = await pendingOpening(false);
  t.after(original.pauseEnds);
  original.instance.detachFromMatchSession();
  ack.reject(
    Object.assign(new Error("match-move-unpaired"), {
      code: "failed-precondition",
    }),
  );
  await settle();
  const { h, channel, submit } = await reloadPendingMove(
    t,
    new Map(original.records),
    {
      ...pair,
      guestMatch: null,
    },
  );
  assert.equal(submit.mock.callCount(), 0);
  assert.equal(h.matchClient.canSendMove("invite"), false);
  channel.onSnapshot({ ...pair, revision: 2 });
  await settle();
  assert.equal(submit.mock.callCount(), 1);
});

test("a transient journal read failure cannot stall a detached win or leave it queued for replay", async (t) => {
  const { original: h, ack } = await liveWinningEnd();
  const snapshot = initialPair(h).pair;
  h.services.readMatchSyncViaApi = async () => ({ ok: true, snapshot });
  const end = t.mock.method(h.services, "endRematchViaApi");
  h.instance.detachFromMatchSession();
  await settle();
  failNextRead(h.storage, "pending-moves:");
  ack.resolve(undefined);
  await settle();
  assert.equal(end.mock.callCount(), 1);
  assert.equal(h.records.size, 0);
});

for (const timing of [
  "before wake",
  "during wake",
  "during wake with two failed journal reads",
  "after a failed journal read",
  "with two moves in flight",
]) {
  const failedRead = timing === "after a failed journal read";
  const name = `a prefix acknowledgement ${timing} preserves another page's queued winning move and close`;
  test(name, async (t) => {
    const initial = response(snapshot({ hostColor: "black" }));
    const before = {
      ...players,
      ...canonicalScoreMatchPair({ hostColor: "black", completed: false }),
      revision: 10,
    };
    const { hostMatch: win } = canonicalScoreMatchPair({
      hostColor: "black",
    });
    const actions = win.flatMovesString.split("-");
    const prefix = actions.at(-2);
    const last = actions.at(-1);
    const history =
      getTrustedGameFromMatchPair(before)?.gameModel.trackingEntries;
    const overlap = timing === "with two moves in flight";
    const start = overlap ? -3 : -2;
    const fen = history?.at(start)?.fen;
    assert.ok(prefix && last && fen);
    const old = {
      ...before,
      revision: overlap ? 8 : 9,
      hostMatch: {
        ...before.hostMatch,
        flatMovesString: actions.slice(0, start).join("-"),
        fen,
      },
    };
    const { original: h, ack } = pendingMoveSession(initial);
    h.setBootstrapMatch(old);
    await h.connect();
    let latest = ack;
    if (overlap) {
      const earlier = actions.at(-3);
      const position = history?.at(-2);
      assert.ok(earlier && position);
      h.matchClient.sendMove(earlier, position.fen, "invite");
      latest = holdNextMove(t, h).ack;
    }
    h.matchClient.sendMove(prefix, before.hostMatch.fen, "invite");
    h.instance.detachFromMatchSession();
    await settle();

    const other = recoverySession(
      t,
      { initial, records: h.records },
      "enabled",
    );
    other.setOnline(false);
    other.setBootstrapMatch(old);
    await other.connect();
    assert.equal(
      other.currentMatch()?.flatMovesString,
      before.hostMatch.flatMovesString,
    );
    other.matchClient.sendMove(last, win.fen, "invite");
    assert.equal(other.currentMatch()?.flatMovesString, win.flatMovesString);
    const saved = saveCloseAndLeave(other);

    const winning = holdNextMove(t, h);
    const end = t.mock.method(h.services, "endRematchViaApi");
    if (timing.startsWith("during wake")) {
      h.services.readMatchSyncViaApi = () => new Promise(() => {});
      h.wake();
      await settle();
    }
    h.services.readMatchSyncViaApi = async () => ({
      ok: true,
      snapshot: old,
    });
    if (failedRead) failNextRead(h.storage, "pending-moves:");
    if (timing === "during wake with two failed journal reads")
      failNextRead(h.storage, "pending-moves:", 2);
    if (overlap) {
      ack.resolve(undefined);
      await settle();
      h.wake();
      await settle();
    }
    latest.resolve(undefined);
    await settle();
    h.wake();
    await settle();
    assert.equal(winning.submit.mock.callCount(), 0);
    assert.equal(
      end.mock.callCount(),
      0,
      "series closed before the winning move on wake",
    );
    assert.equal(h.pendingEnd()?.operationId, saved.operationId);
    h.services.readMatchSyncViaApi = async () => ({
      ok: true,
      snapshot: before,
    });
    h.wake();
    await settle();
    assert.equal(
      end.mock.callCount(),
      0,
      "series closed before the winning move after recovery",
    );
    assert.equal(winning.submit.mock.callCount(), 1);
    const request = required(winning.submit.mock.calls[0]).arguments[0];
    assert.equal(
      request.confirmed.flatMovesString,
      before.hostMatch.flatMovesString,
    );
    assert.equal(moveBatchHistory(request), win.flatMovesString);
    winning.ack.resolve(undefined);
    await settle();
    assert.equal(end.mock.callCount(), 1);
    assert.equal(
      end.mock.calls[0]?.arguments[0].operationId,
      saved.operationId,
    );
    assert.equal(h.pendingEnd(), null);
  });
}

for (const blocked of [false, true]) {
  test(`a live board recovers another page's winning move before End Match on wake (${blocked ? "unreadable journal" : "readable journal"})`, async (t) => {
    const initial = response(snapshot({ hostColor: "black" }));
    const before = canonicalScoreMatchPair({
      hostColor: "black",
      completed: false,
    });
    const h = recoverySession(
      t,
      { initial, readMatch: () => before.hostMatch },
      "enabled",
    );
    const pair = { ...players, ...before, revision: 10 };
    h.setBootstrapMatch(pair);
    h.api.readMatchSyncViaApi = async () => ({ ok: true, snapshot: pair });
    const { submit, ack } = holdNextMove(t, h);
    const end = t.mock.method(h.api, "endRematchViaApi");
    await h.connect();
    assert.equal(h.records.size, 0);

    const { original, final } = await liveWinningEnd(true, h.records);
    original.authChange(null);
    original.instance.detachFromMatchSession();
    const saved = h.pendingEnd();
    assert.ok(saved);
    if (blocked) {
      const restore = blockReads(h);
      h.wake();
      await settle();
      assert.equal(end.mock.callCount(), 0);
      assert.equal(submit.mock.callCount(), 0);
      assert.equal(h.pendingEnd()?.operationId, saved.operationId);
      restore();
    }
    h.wake();
    await settle();
    assert.equal(end.mock.callCount(), 0);
    assert.equal(
      submit.mock.callCount(),
      1,
      "wake missed the saved winning move",
    );
    assert.equal(
      moveBatchHistory(required(submit.mock.calls[0]).arguments[0]),
      final.hostMatch.flatMovesString,
    );
    assert.equal(h.pendingEnd()?.operationId, saved.operationId);
    ack.resolve(undefined);
    await settle();
    assert.equal(end.mock.callCount(), 1);
    assert.equal(
      end.mock.calls[0]?.arguments[0].operationId,
      saved.operationId,
    );
    assert.equal(h.records.size, 0);
    h.wake();
    await settle();
    assert.equal(submit.mock.callCount(), 1);
    assert.equal(end.mock.callCount(), 1);
  });
}

for (const trigger of [
  "startup",
  "wake",
  "reconnect",
  "background",
  "socket recovery",
  "move preparation",
]) {
  test(`a restored close waits for an unreadable winning move on ${trigger}`, async (t) => {
    const { h, submit, ack, end, final } = await winningMoveRecovery(t);
    const read = t.mock.method(h.api, "readMatchSnapshotViaApi");
    if (trigger === "wake" || trigger === "reconnect") await h.open();
    h.restoreStorage();
    const restore = blockReads(h);
    const saved = h.pendingEnd();
    assert.ok(saved && !saved.checkpoint && saved.cancelPending === false);
    if (trigger === "background" || trigger === "wake") h.wake();
    else await h.open();
    await settle();
    assert.equal(end.mock.callCount(), 0);
    assert.equal(submit.mock.callCount(), 0);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(h.pendingEnd()?.operationId, saved.operationId);
    if (trigger !== "background")
      assert.equal(h.matchClient.prepareMove("invite"), false);
    restore();
    if (trigger === "socket recovery") {
      const { channel, pair } = initialPair(h);
      channel.onSnapshot({ ...pair, revision: 11 });
    } else if (trigger === "move preparation")
      h.matchClient.prepareMove("invite");
    else h.wake();
    await settle();
    assert.equal(end.mock.callCount(), 0);
    assert.equal(submit.mock.callCount(), 1);
    assert.equal(
      moveBatchHistory(required(submit.mock.calls[0]).arguments[0]),
      final.hostMatch.flatMovesString,
    );
    ack.resolve(undefined);
    await settle();
    if (trigger === "socket recovery") {
      h.instance.detachFromMatchSession();
      await settle();
    }
    assert.equal(end.mock.callCount(), 1);
    assert.equal(
      end.mock.calls[0]?.arguments[0].operationId,
      saved.operationId,
    );
    assert.equal(h.pendingEnd(), null);
  });
}

for (const recovery of ["wake", "reconnect", "navigation", "fresh close"]) {
  test(`rejecting a winning move retires its hidden close on ${recovery}`, async (t) => {
    const { h, submit, ack, end, before, play } = await winningMoveRecovery(t);
    await h.open();
    play();
    await settle();
    assert.equal(submit.mock.callCount(), 1);
    ack.reject(
      Object.assign(new Error("match-move-illegal"), {
        code: "failed-precondition",
      }),
    );
    await settle();
    if (recovery === "navigation") {
      h.instance.detachFromMatchSession();
      await settle();
    }
    if (recovery === "fresh close") {
      initialPair(h).channel.onSnapshot({
        ...players,
        ...before,
        revision: 12,
        guestMatch: { ...before.guestMatch, status: "surrendered" },
      });
      h.setOnline(false);
      assert.equal(h.matchClient.sendEndMatchIndicator(), true);
      h.setOnline(true);
    }
    h.restoreStorage();
    if (recovery === "reconnect" || recovery === "navigation") await h.open();
    h.wake();
    await settle();
    assert.equal(submit.mock.callCount(), 1);
    assert.equal(end.mock.callCount(), Number(recovery === "fresh close"));
    assert.equal(h.pendingEnd(), null);
  });
}

for (const empty of [true, false]) {
  test(`restoring ${empty ? "empty storage" : "the same queued win"} keeps the winning move in flight while End Match waits`, async (t) => {
    const { h, submit, ack, end, play } = await winningMoveRecovery(t);
    if (empty) h.records.clear();
    await h.open();
    play();
    void h.matchClient.finishMatch().catch(() => {});
    if (empty) assert.equal(h.matchClient.sendEndMatchIndicator(), true);
    await settle();
    assert.equal(submit.mock.callCount(), 1);
    h.restoreStorage();
    h.wake();
    await settle();
    assert.equal(submit.mock.callCount(), 1);
    assert.equal(end.mock.callCount(), 0);
    ack.resolve(undefined);
    await settle();
    assert.equal(end.mock.callCount(), 1);
  });
}

test("a verified reconnect keeps the winning move in flight while End Match waits", async (t) => {
  const { original: h, ack } = await liveWinningEnd();
  t.after(() => {
    h.authChange(null);
    h.instance.detachFromMatchSession();
  });
  const api = h.services;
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

test("a partial board holds Play Again past a winning acknowledgement", async (t) => {
  const { original: h, final, ack } = await liveWinningEnd(false);
  t.after(() => h.instance.detachFromMatchSession());
  const api = h.services;
  const proposal = t.mock.method(api, "proposeRematchViaApi");
  const { channel, pair } = initialPair(h);
  assert.equal(h.matchClient.sendRematchProposal(), true);
  channel.onSnapshot({ ...pair, revision: 11, guestMatch: null });
  ack.resolve(undefined);
  await settle();
  assert.equal(proposal.mock.callCount(), 0);
  api.didReceiveMatchUpdates = ({ snapshot }) =>
    reconcileRound(snapshot).kind === "finish";
  channel.onSnapshot({ ...pair, ...final, revision: 12 });
  await settle();
  assert.equal(proposal.mock.callCount(), 1);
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
    const api = h.services;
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
      h.setBootstrapMatch(
        partialReconnect
          ? { ...players, hostMatch, guestMatch: null, revision: 11 }
          : { ...players, hostMatch, guestMatch, revision: 8 },
      );
      h.instance.connectToGame("login", "invite", false);
      if (partialReconnect) {
        await settle();
        assert.equal(h.events.matches.length, 1);
        assert.equal(h.events.matches[0]?.refreshes, 1);
        assert.equal(h.events.deliveries[0]?.resultRevision, 11);
      }
    }
    if (offline) h.setOnline(false);
    if (!queued) assert.equal(h.matchClient.sendEndMatchIndicator(), true);
    await settle();
    if (!offline) h.wake();
    await settle();
    assert.equal(end.mock.callCount(), 0);
    assert.equal(single.mock.callCount(), 0);
    ack.resolve(undefined);
    await settle();
    if (offline) {
      h.setOnline(true);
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
    const api = h.services;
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
    const services = h.services;
    h.setBootstrapMatch(cold ? corrected : opening);
    const track = h.trackWagerEnd(t);
    const navigation = t.mock.fn();
    h.onNavigationRefresh(navigation);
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
