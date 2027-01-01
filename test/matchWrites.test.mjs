import assert from "node:assert/strict";
import test from "node:test";
import { moveBatchHistory } from "@mons/shared/game-sessions";
import { required } from "./fixtures/canonicalData.mjs";
import { canonicalScoreMatchPair } from "./fixtures/completedMatchPair.mjs";
import {
  harness,
  response,
  snapshot,
  settle,
} from "./fixtures/inviteSession.ts";
import { whiteOpening } from "./support/matchScenarios.ts";

for (const first of /** @type {const} */ (["active", "detached"])) {
  test(`two invites drain moves, resignations and series closes independently (${first} first)`, async (t) => {
    const replies = {
      active: Promise.withResolvers(),
      detached: Promise.withResolvers(),
    };
    /** @type {string[]} */
    const sent = [];
    const h = harness({
      wagers: {},
      read: (_attempt, _signal, inviteId) => response(snapshot({ inviteId })),
      submitMove: async ({ inviteId, matchId, playerId }) => {
        assert.ok(inviteId === "active" || inviteId === "detached");
        await replies[inviteId].promise;
        return {
          ok: true,
          inviteId,
          matchId,
          actorUid: playerId,
          outcome: "applied",
        };
      },
      surrender: ({ inviteId }) => {
        sent.push("surrender " + inviteId);
        return {};
      },
      end: ({ inviteId, approvedMatchId }) => {
        assert.equal(approvedMatchId, inviteId);
        sent.push("close " + inviteId);
        return {
          ok: true,
          inviteId,
          actorUid: "host",
          rematches: { state: "ended", indices: [] },
        };
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    const action = "l10,5;l9,4";
    for (const inviteId of ["detached", "active"]) {
      h.instance.connectToGame("login", inviteId, false);
      await settle();
      h.matchClient.sendMove(action, whiteOpening([action]).fen, inviteId);
      assert.equal(h.matchClient.surrender(), true);
      assert.equal(h.matchClient.sendEndMatchIndicator(), true);
      await settle();
    }
    assert.deepEqual(sent, []);
    assert.equal(h.writes.counts().surrenders, 2);
    const second = first === "active" ? "detached" : "active";
    replies[first].resolve(undefined);
    await settle();
    assert.deepEqual(sent, ["surrender " + first, "close " + first]);
    assert.equal(h.writes.counts().surrenders, 1);
    assert.ok(h.writes.pendingEnd("login", second));
    assert.equal(h.writes.pendingEnd("login", first), null);
    assert.equal(h.context()?.inviteId, "active");
    assert.equal(h.events.ui.includes("ended"), first === "active");
    replies[second].resolve(undefined);
    await settle();
    assert.deepEqual(sent, [
      "surrender " + first,
      "close " + first,
      "surrender " + second,
      "close " + second,
    ]);
    assert.equal(h.events.ui.filter((event) => event === "ended").length, 1);
    assert.equal(h.writes.counts().surrenders, 0);
    assert.equal(h.writes.counts().ends, 1);
    assert.equal(h.writes.counts().moves, 1);
    h.instance.detachFromMatchSession();
    await settle();
    assert.equal(h.writes.counts().moves, 0);
    assert.equal(h.writes.counts().ends, 0);
    assert.equal(h.records.size, 0);
    assert.deepEqual(h.events.errors, []);
  });
}

test("queued closes for two logins on one invite resume only under their own login", async () => {
  /** @type {string[]} */
  const sent = [];
  const h = harness({
    wagers: {},
    end: ({ operationId, inviteId }) => {
      sent.push(operationId);
      return {
        ok: true,
        inviteId,
        actorUid: "host",
        rematches: { state: "ended", indices: [] },
      };
    },
  });
  h.setOnline(false);
  await h.connect();
  assert.equal(h.matchClient.sendEndMatchIndicator(), true);
  const original = required(h.pendingEnd()).operationId;
  h.instance.detachFromMatchSession();
  h.authChange({ uid: "second" });
  h.instance.connectToGame("second", "invite", false);
  await settle();
  assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), false);
  assert.equal(h.matchClient.sendEndMatchIndicator(), true);
  const second = required(h.writes.pendingEnd("second", "invite")).operationId;
  assert.notEqual(original, second);
  h.setOnline(true);
  h.wake();
  await settle();
  assert.deepEqual(sent, [second]);
  assert.equal(h.pendingEnd()?.operationId, original);
  h.instance.detachFromMatchSession();
  await settle();
  h.authChange({ uid: "login" });
  h.wake();
  await settle();
  assert.deepEqual(sent, [second, original]);
  assert.equal(h.records.size, 0);
  assert.equal(h.writes.counts().ends, 0);
  assert.equal(h.writes.counts().moves, 0);
  assert.equal(h.events.errors.length, 1);
  assert.match(String(h.events.errors[0]), /move-authentication-changed/);
});

/** @param {test.TestContext} t @param {ReturnType<typeof harness>} other */
async function queueClose(t, other) {
  t.after(() => other.instance.detachFromMatchSession());
  other.setOnline(false);
  await other.connect();
  assert.equal(other.matchClient.sendEndMatchIndicator(), true);
  await settle();
  return required(other.pendingEnd()).operationId;
}

for (const { landed, resign } of [
  { landed: true },
  { landed: false },
  { landed: false, resign: true },
]) {
  test(
    landed
      ? "a retained invite picks up a close saved by another page in the same tab on the first wake"
      : resign
        ? "a verified finish on another page settles the queued resignation without sending it"
        : "a detached opening that never landed preserves another page's close after the opponent surrendered",
    async (t) => {
      const h = harness();
      h.setOnline(false);
      await h.connect();
      const initial = required(h.events.matches[0]?.options.initialSnapshot);
      const action = "l10,5;l9,4";
      const opening = whiteOpening([action]);
      h.matchClient.sendMove(action, opening.fen, "invite");
      if (resign) assert.equal(h.matchClient.surrender(), true);
      h.instance.detachFromMatchSession();
      await settle();
      assert.equal(h.writes.counts().moves, 1);
      assert.equal(h.pendingEnd(), null);

      const final = {
        ...initial,
        revision: 3,
        hostMatch: landed ? opening : initial.hostMatch,
        guestMatch: {
          ...required(initial.guestMatch),
          status: /** @type {const} */ ("surrendered"),
        },
      };
      const metadata = response(snapshot({ revision: final.revision }));
      const other = harness({ records: h.records, initial: metadata });
      other.setBootstrapMatch(final);
      const operationId = await queueClose(t, other);

      h.setResponse(metadata);
      h.services.readMatchSyncViaApi = async () => ({
        ok: true,
        snapshot: final,
      });
      const end = t.mock.method(h.services, "endRematchViaApi");
      const move = t.mock.method(h.services, "submitMoveViaApi");
      h.setOnline(true);
      h.wake();
      await settle();
      assert.equal(end.mock.callCount(), 1);
      assert.equal(end.mock.calls[0]?.arguments[0].operationId, operationId);
      assert.equal(h.pendingEnd(), null);
      h.wake();
      await settle();
      assert.equal(move.mock.callCount(), 0);
      assert.equal(h.events.surrenders.length, 0);
      assert.equal(end.mock.callCount(), 1);
      assert.equal(h.writes.counts().ends, 0);
    },
  );
}

/** @param {test.TestContext} t @param {ReturnType<typeof harness>} h */
async function saveCloseFromAnotherPage(t, h, detach = true) {
  await h.connect();
  const action = "l10,5;l9,4";
  h.matchClient.sendMove(action, whiteOpening([action]).fen, "invite");
  if (detach) h.instance.detachFromMatchSession();
  await settle();
  assert.equal(h.pendingEnd(), null);

  const other = harness({ records: h.records });
  await queueClose(t, other);
  assert.equal(h.pendingEnd()?.matchId, "invite");
  return other;
}

for (const page of ["live", "detached", "live after the other page left"]) {
  test(`another page's close waits for an in-flight move without resending it (${page})`, async (t) => {
    const reply = Promise.withResolvers();
    const h = harness({
      submitMove: async ({ inviteId, matchId, playerId }) => {
        await reply.promise;
        return {
          ok: true,
          inviteId,
          matchId,
          actorUid: playerId,
          outcome: "applied",
        };
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    const move = t.mock.method(h.services, "submitMoveViaApi");
    const end = t.mock.method(h.services, "endRematchViaApi");
    const other = await saveCloseFromAnotherPage(t, h, page === "detached");
    if (page === "live after the other page left")
      other.instance.detachFromMatchSession();
    const { operationId } = required(h.pendingEnd());
    h.wake();
    h.wake();
    await settle();
    assert.equal(end.mock.callCount(), 0);
    assert.equal(move.mock.callCount(), 1);
    assert.equal(move.mock.calls[0]?.arguments[2]?.signal?.aborted, false);
    reply.resolve(undefined);
    await settle();
    assert.equal(end.mock.callCount(), 1, "live board missed the saved close");
    assert.equal(end.mock.calls[0]?.arguments[0].operationId, operationId);
    assert.equal(move.mock.callCount(), 1);
    assert.equal(h.records.size, 0);
  });
}

/** @param {ReturnType<typeof harness>} h */
function blockJournalReads(h, remaining = Infinity, prefix = "pending-moves:") {
  const { getItem } = h.storage;
  h.storage.getItem = (key) => {
    if (key.includes(prefix) && remaining-- > 0)
      throw new Error("unreadable journal");
    return getItem(key);
  };
  return () => {
    h.storage.getItem = getItem;
  };
}

function moveRejected() {
  return Object.assign(new Error("match-state-revision-changed"), {
    code: "failed-precondition",
  });
}

for (const failures of [0, 1, Infinity]) {
  const outage =
    failures === Infinity
      ? " until wake"
      : failures
        ? " after one failed lookup"
        : "";
  test(`a live winning move rejected before wake cancels the close saved by another page${outage}`, async (t) => {
    const initial = response(snapshot({ hostColor: "black" }));
    const before = canonicalScoreMatchPair({
      hostColor: "black",
      completed: false,
    });
    const win = canonicalScoreMatchPair({ hostColor: "black" }).hostMatch;
    const reply = Promise.withResolvers();
    const h = harness({ initial, submitMove: async () => reply.promise });
    t.after(() => h.instance.detachFromMatchSession());
    const end = t.mock.method(h.services, "endRematchViaApi");
    const move = t.mock.method(h.services, "submitMoveViaApi");
    h.setBootstrapMatch((pair) => ({ ...pair, ...before }));
    await h.connect();
    h.matchClient.sendMove(
      required(win.flatMovesString.split("-").at(-1)),
      win.fen,
      "invite",
    );
    await settle();
    assert.equal(move.mock.callCount(), 1);

    const other = harness({ initial, records: h.records });
    other.setBootstrapMatch(
      required(h.events.matches[0]?.options.initialSnapshot),
    );
    await queueClose(t, other);
    assert.equal(other.currentMatch()?.flatMovesString, win.flatMovesString);
    const restore = blockJournalReads(h, failures, "pending-rematch-ends:");
    reply.reject(moveRejected());
    await settle();
    assert.equal(end.mock.callCount(), 0);
    restore();
    h.wake();
    await settle();
    assert.equal(end.mock.callCount(), 0);
    assert.equal(h.pendingEnd(), null, "dependent close survived rejection");
    assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), false);
  });
}

const appliedMove = {
  ok: true,
  inviteId: "invite",
  matchId: "invite",
  actorUid: "host",
  outcome: "applied",
};

test("a transient lookup failure still lets an unchanged detached move drain", async () => {
  const reply = Promise.withResolvers();
  const h = harness({ submitMove: async () => reply.promise });
  await h.connect();
  const action = "l10,5;l9,4";
  h.matchClient.sendMove(action, whiteOpening([action]).fen, "invite");
  h.instance.detachFromMatchSession();
  await settle();
  blockJournalReads(h, 1);
  reply.resolve(appliedMove);
  await settle();
  assert.equal(h.records.size, 0);
  assert.equal(h.writes.counts().moves, 0);
});

for (const detach of [false, true]) {
  for (const failures of [0, 1, Infinity]) {
    const outage =
      failures === Infinity
        ? ", blocked storage"
        : failures
          ? ", failed read"
          : "";
    test(`a late acknowledgement preserves an undo queued on another page without End Match (${detach ? "detached" : "live"}${outage})`, async (t) => {
      const action = "l10,5;l9,4";
      const opening = whiteOpening([action]);
      const reply = Promise.withResolvers();
      const h = harness({ submitMove: async () => reply.promise });
      t.after(() => {
        h.setOnline(false);
        h.pauseEnds();
        h.instance.detachFromMatchSession();
      });
      await h.connect();
      h.matchClient.sendMove(action, opening.fen, "invite");
      if (detach) h.instance.detachFromMatchSession();
      await settle();

      const other = harness({ records: h.records });
      other.setOnline(false);
      await other.connect();
      other.matchClient.sendMove("z", whiteOpening([]).fen, "invite");
      assert.equal(other.currentMatch()?.flatMovesString, action + "-z");
      other.instance.detachFromMatchSession();
      if (failures) blockJournalReads(h, failures);
      reply.resolve(appliedMove);
      await settle();

      const reload = harness({
        records: new Map(h.records),
        readMatch: () => opening,
        submitMove: async () => reply.promise,
      });
      t.after(() => reload.instance.detachFromMatchSession());
      const resend = t.mock.method(reload.services, "submitMoveViaApi");
      reload.setOnline(false);
      await reload.connect();
      assert.equal(reload.currentMatch()?.flatMovesString, action + "-z");
      reload.setOnline(true);
      reload.wake();
      await settle();
      assert.equal(resend.mock.callCount(), 1);
      assert.deepEqual(resend.mock.calls[0]?.arguments[0].actions, [
        ["z", whiteOpening([]).fen],
      ]);
      assert.equal(reload.records.size, 0);
    });
  }
}

for (const failures of [1, 2]) {
  test(`a live move echo releases resignation and End Match on acknowledgement (${failures} journal read failures)`, async (t) => {
    const reply = Promise.withResolvers();
    const h = harness({ submitMove: async () => reply.promise });
    t.after(() => {
      h.setOnline(false);
      h.instance.detachFromMatchSession();
    });
    const move = t.mock.method(h.services, "submitMoveViaApi");
    const end = t.mock.method(h.services, "endRematchViaApi");
    await h.connect();
    const channel = required(h.events.matches[0]).options;
    const action = "l10,5;l9,4";
    const hostMatch = whiteOpening([action]);
    h.matchClient.sendMove(action, hostMatch.fen, "invite");
    assert.equal(h.matchClient.surrender(), true);
    assert.equal(h.matchClient.sendEndMatchIndicator(), true);
    const echo = {
      ...required(channel.initialSnapshot),
      revision: 2,
      hostMatch,
    };
    h.setBootstrapMatch(echo);
    channel.onSnapshot(echo);
    await settle();
    assert.equal(h.events.surrenders.length, 0);
    assert.equal(end.mock.callCount(), 0);

    blockJournalReads(h, failures);
    reply.resolve(appliedMove);
    await settle();
    assert.equal(move.mock.callCount(), 1);
    assert.equal(h.events.surrenders.length, 1);
    assert.equal(end.mock.callCount(), 1);
    assert.equal(h.records.size, 0);
  });
}

/** @param {test.TestContext} t @param {ReturnType<typeof harness>} h */
function holdDetachedPair(t, h, actions = ["l10,5;l9,4"]) {
  const verify = Promise.withResolvers();
  const snapshot = required(h.events.matches[0]?.options.initialSnapshot);
  const current = {
    ...snapshot,
    revision: 2,
    hostMatch: whiteOpening(actions),
  };
  const read = t.mock.method(h.services, "readMatchSyncViaApi", async () => {
    await verify.promise;
    return { ok: /** @type {const} */ (true), snapshot: current };
  });
  return { snapshot, current, read, verify };
}

for (const timing of ["detached", "during an outage", "live before wake"]) {
  test(`a deferred acknowledgement survives reload on a stale bootstrap (${timing})`, async (t) => {
    const reply = Promise.withResolvers();
    const h = harness({ submitMove: async () => reply.promise });
    const live = timing === "live before wake";
    const outage = timing === "during an outage";
    const other = await saveCloseFromAnotherPage(t, h, !live);
    if (live) t.after(() => h.instance.detachFromMatchSession());
    if (live || outage) other.instance.detachFromMatchSession();
    const restore = outage ? blockJournalReads(h) : null;
    const { operationId } = required(h.pendingEnd());
    const { current, read } = holdDetachedPair(t, h);
    if (!live) h.wake();
    await settle();
    assert.equal(read.mock.callCount(), outage || live ? 0 : 1);
    reply.resolve(appliedMove);
    await settle();
    if (restore) {
      restore();
      h.wake();
      await settle();
      assert.equal(read.mock.callCount(), 1);
    }

    const reload = harness({
      records: new Map(h.records),
      submitMove: async () => reply.promise,
    });
    t.after(() => reload.instance.detachFromMatchSession());
    const resend = t.mock.method(reload.services, "submitMoveViaApi");
    const close = t.mock.method(reload.services, "endRematchViaApi");
    await reload.connect();
    assert.equal(resend.mock.callCount(), 0);
    assert.equal(close.mock.callCount(), 0);
    assert.equal(
      reload.pendingEnd()?.operationId,
      operationId,
      "close missing on reload before verification",
    );

    required(reload.events.matches.at(-1)).options.onSnapshot(current);
    await settle();
    assert.equal(resend.mock.callCount(), 0);
    assert.equal(close.mock.callCount(), 1);
    assert.equal(close.mock.calls[0]?.arguments[0].operationId, operationId);
    assert.equal(reload.records.size, 0);
  });
}

test("a cumulative acknowledgement protects the close from an older rejection while awaiting both histories", async (t) => {
  const opening = Promise.withResolvers();
  const undo = Promise.withResolvers();
  const action = "l10,5;l9,4";
  const actions = [action, "z"];
  const h = harness({
    submitMove: async (request) =>
      moveBatchHistory(request) === action ? opening.promise : undo.promise,
  });
  const move = t.mock.method(h.services, "submitMoveViaApi");
  const close = t.mock.method(h.services, "endRematchViaApi");
  await h.connect();
  h.matchClient.sendMove(action, whiteOpening([action]).fen, "invite");
  h.matchClient.sendMove("z", whiteOpening(actions).fen, "invite");
  h.instance.detachFromMatchSession();
  await settle();
  const operationId = await queueClose(t, harness({ records: h.records }));
  const { verify, read } = holdDetachedPair(t, h, actions);
  h.wake();
  await settle();
  assert.equal(read.mock.callCount(), 1);
  assert.equal(move.mock.callCount(), 2);
  undo.resolve(appliedMove);
  await settle();
  opening.reject(moveRejected());
  await settle();
  assert.equal(close.mock.callCount(), 0, "series closed before verification");
  assert.equal(h.pendingEnd()?.operationId, operationId);

  verify.resolve(undefined);
  await settle();
  assert.equal(close.mock.callCount(), 1);
  h.wake();
  await settle();
  assert.equal(close.mock.callCount(), 1);
  assert.equal(close.mock.calls[0]?.arguments[0].operationId, operationId);
  assert.equal(move.mock.callCount(), 2);
  assert.equal(h.records.size, 0);
});

for (const { name, leave, unreadable, stale, beforeWake, hiddenClose } of [
  {
    name: "a detached acknowledgement waits for both histories while the other page is open",
  },
  {
    name: "a detached acknowledgement before wake verifies the close while the other page is open",
    beforeWake: true,
  },
  {
    name: "leaving with a saved close requires both players' histories even if the original move replies",
    leave: true,
  },
  {
    name: "a reply before wake respects the other page's request to verify both histories",
    leave: true,
    beforeWake: true,
  },
  {
    name: "a detached acknowledgement waits for both histories when the close is unreadable until wake",
    beforeWake: true,
    hiddenClose: true,
  },
  {
    name: "a detached acknowledgement resumes after the closing page left during a storage outage",
    leave: true,
    beforeWake: true,
    hiddenClose: true,
  },
  {
    name: "a move acknowledged after a failed journal read waits for both histories and closes once",
    leave: true,
    unreadable: true,
  },
  {
    name: "an acknowledgement during a storage outage prevents stale history from resending the move",
    leave: true,
    unreadable: true,
    stale: true,
  },
]) {
  test(name, async (t) => {
    const reply = Promise.withResolvers();
    const h = harness({ submitMove: async () => reply.promise });
    const move = t.mock.method(h.services, "submitMoveViaApi");
    const end = t.mock.method(h.services, "endRematchViaApi");
    const other = await saveCloseFromAnotherPage(t, h);
    const { snapshot, read, verify } = holdDetachedPair(t, h);
    const { operationId } = required(h.pendingEnd());
    if (leave) other.instance.detachFromMatchSession();
    const restore = unreadable ? blockJournalReads(h) : undefined;
    if (beforeWake) {
      const restoreEnd = hiddenClose ? h.blockStorage() : undefined;
      reply.resolve(appliedMove);
      await settle();
      restoreEnd?.();
    }
    h.wake();
    await settle();
    if (!stale) restore?.();
    const readsOnWake = read.mock.callCount();
    if (!beforeWake) reply.resolve(appliedMove);
    await settle();
    assert.equal(end.mock.callCount(), 0, "series closed before verification");
    if (!unreadable) assert.equal(readsOnWake, 1);
    if (stale) {
      restore?.();
      read.mock.mockImplementationOnce(async () => ({
        ok: /** @type {const} */ (true),
        snapshot,
      }));
      h.wake();
      await settle();
      assert.equal(move.mock.callCount(), 1);
      assert.equal(end.mock.callCount(), 0);
    }
    if (unreadable) {
      h.wake();
      await settle();
      assert.equal(end.mock.callCount(), 0);
    }
    assert.ok(read.mock.callCount() > 0);
    verify.resolve(undefined);
    await settle();
    assert.equal(end.mock.callCount(), 1);
    assert.equal(end.mock.calls[0]?.arguments[0].operationId, operationId);
    h.wake();
    await settle();
    assert.equal(end.mock.callCount(), 1);
    assert.equal(move.mock.callCount(), 1);
    assert.equal(h.records.size, 0);
  });
}

for (const failure of [
  "finished",
  "rejected with an unreadable checkpoint",
  "rejected with an unreadable close",
]) {
  test(`a detached move reported as ${failure} stays retired across an immediate reload`, async (t) => {
    const reply = Promise.withResolvers();
    const h = harness({ submitMove: () => reply.promise });
    const other = await saveCloseFromAnotherPage(t, h);
    other.instance.detachFromMatchSession();
    await settle();
    if (failure.endsWith("checkpoint")) blockJournalReads(h, 1, ":result");
    if (failure.endsWith("close"))
      blockJournalReads(h, Infinity, "pending-rematch-ends:");
    reply.reject(
      failure === "finished"
        ? new Error("match-move-finished")
        : moveRejected(),
    );
    await settle();
    const reload = harness({ records: new Map(h.records) });
    t.after(() => reload.instance.detachFromMatchSession());
    const move = t.mock.method(reload.services, "submitMoveViaApi");
    const close = t.mock.method(reload.services, "endRematchViaApi");
    await reload.connect();
    assert.equal(move.mock.callCount(), 0);
    assert.equal(close.mock.callCount(), 0);
    if (failure === "finished")
      assert.equal(reload.matchClient.isAwaitingMatchResult(), true);
    else assert.equal(reload.pendingEnd(), null);
  });
}

for (const unreadable of [false, true]) {
  test(
    unreadable
      ? "reload skips a detached move rejected after a failed journal read on wake"
      : "a detached move rejected before wake cancels the close saved by another page",
    async (t) => {
      const reply = Promise.withResolvers();
      const h = harness({ submitMove: async () => reply.promise });
      const move = t.mock.method(h.services, "submitMoveViaApi");
      const close = t.mock.method(h.services, "endRematchViaApi");
      const other = await saveCloseFromAnotherPage(t, h);
      if (unreadable) {
        const restore = blockJournalReads(h);
        h.wake();
        await settle();
        restore();
      } else other.instance.detachFromMatchSession();
      assert.equal(move.mock.callCount(), 1);
      reply.reject(moveRejected());
      await settle();
      assert.equal(close.mock.callCount(), 0);

      const reload = harness({ records: new Map(h.records) });
      t.after(() => reload.instance.detachFromMatchSession());
      const end = t.mock.method(reload.services, "endRematchViaApi");
      const resend = t.mock.method(reload.services, "submitMoveViaApi");
      await reload.connect();
      assert.equal(resend.mock.callCount(), 0);
      assert.equal(end.mock.callCount(), 0);
      assert.equal(reload.matchClient.rematchSeriesEndIsIndicated(), false);
      assert.equal(h.pendingEnd(), null);
      assert.equal(h.writes.counts().moves, 0);
      assert.equal(h.writes.counts().ends, 0);
    },
  );
}

for (const detach of [true, false]) {
  test(`direct readmission selects the approved round when another page saved a close (${detach ? "detached" : "live"})`, async (t) => {
    const h = harness();
    t.after(() => h.instance.detachFromMatchSession());
    h.setOnline(false);
    const other = await saveCloseFromAnotherPage(t, h, detach);
    other.instance.detachFromMatchSession();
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
      "readmission missed the approved round",
    );
    assert.equal(h.context()?.matchId, "invite");
    assert.equal(h.events.ui.includes("pending-rematch"), false);
    assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), true);
  });
}

test("a detached close restored during move recovery drains on the same wake", async (t) => {
  const original = harness();
  original.setOnline(false);
  await original.connect();
  const action = "l10,5;l9,4";
  original.matchClient.sendMove(action, whiteOpening([action]).fen, "invite");
  assert.equal(original.matchClient.sendEndMatchIndicator(), true);
  const { operationId } = required(original.pendingEnd());
  const records = new Map(original.records);
  original.instance.detachFromMatchSession();

  const reply = Promise.withResolvers();
  const h = harness({
    records,
    submitMove: async ({ inviteId, matchId, playerId }) => {
      await reply.promise;
      return {
        ok: true,
        inviteId,
        matchId,
        actorUid: playerId,
        outcome: "applied",
      };
    },
  });
  const move = t.mock.method(h.services, "submitMoveViaApi");
  const end = t.mock.method(h.services, "endRematchViaApi");
  const { getItem } = h.storage;
  let failedReads = Infinity;
  h.storage.getItem = (key) => {
    if (key.includes("pending-rematch-ends:") && failedReads-- > 0)
      throw new Error("storage-unavailable");
    return getItem(key);
  };
  h.setOnline(false);
  h.instance.connectToGame("login", "invite", false);
  await settle();
  h.instance.detachFromMatchSession();
  await settle();
  assert.equal(h.writes.counts().moves, 1);
  assert.equal(h.writes.pendingEnd("login", "invite"), null);

  failedReads = 1;
  h.setOnline(true);
  h.wake();
  await settle();
  assert.equal(move.mock.callCount(), 1);
  assert.equal(end.mock.callCount(), 0);
  reply.resolve(undefined);
  await settle();
  assert.equal(end.mock.callCount(), 1);
  assert.equal(end.mock.calls[0]?.arguments[0].operationId, operationId);
  assert.equal(h.records.size, 0);
  assert.equal(h.writes.counts().moves, 0);
  assert.equal(h.writes.counts().ends, 0);
  h.wake();
  await settle();
  assert.equal(move.mock.callCount(), 1);
  assert.equal(end.mock.callCount(), 1);
});
