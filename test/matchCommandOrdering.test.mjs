import assert from "node:assert/strict";
import test from "node:test";
import { moveBatchHistory } from "@mons/shared/game-sessions";
import {
  harness,
  match,
  response,
  settle,
  snapshot,
} from "./fixtures/inviteSession.ts";
import { required } from "./fixtures/canonicalData.mjs";
import {
  canonicalScoreMatchPair,
  manaTurn,
} from "./fixtures/completedMatchPair.mjs";
import { getTrustedGameFromMatchPair } from "../src/game/historicalMatchModels.ts";
import { whiteOpening } from "./support/matchScenarios.ts";
import { orders } from "./support/recoveryOrders.ts";
import { rematchEndDeliveryStorageKey } from "../src/connection/rematchEndDelivery.ts";

const { MatchSyncChannel } =
  await import("../src/connection/matchSyncChannel.ts");

/** @param {ReturnType<typeof harness>} h */
function useSocket(h) {
  /** @type {import("../src/connection/socketChannel.ts").SocketFeedListener<import("@mons/shared/match-sync").MatchSyncUpdate> | undefined} */
  let feed;
  h.services.MatchSyncChannel = class extends MatchSyncChannel {
    /** @param {ConstructorParameters<typeof MatchSyncChannel>[0]} options */
    constructor(options) {
      super({
        ...options,
        feed(listener) {
          feed = listener;
          listener.onAttach();
          return () => {};
        },
        readMatches: () => new Promise(() => {}),
      });
    }
  };
  /** @param {import("@mons/shared/match-sync").MatchSyncSnapshot} snapshot */
  return (snapshot) =>
    required(feed).onMessage(
      { type: "snapshot", schemaVersion: 1, snapshot },
      () => true,
    );
}

/** @param {import("node:test").TestContext} t @param {Parameters<typeof harness>[0]} options */
async function openWithoutStorage(t, options) {
  const h = harness(options);
  const restore = h.blockStorage("missing");
  t.after(() => {
    h.authChange(null);
    h.instance.detachFromMatchSession();
  });
  h.instance.connectToGame("login", "invite", false);
  await settle();
  return { ...h, api: h.services, restore };
}

/** @param {import("node:test").TestContext} t @param {ReturnType<typeof harness>} h @param {"metadata" | "token"} [stage] */
function holdCommand(t, h, stage = "token") {
  const api = h.services;
  const gate = Promise.withResolvers();
  const waiting = t.mock.fn(() => gate.promise);
  const sent = t.mock.fn();
  const close = api.endRematchViaApi;
  const propose = api.proposeRematchViaApi;
  const metadata = api.readInviteMetadataViaApi;
  api.readInviteMetadataViaApi = async (...args) => {
    if (stage === "metadata") await waiting();
    return metadata(...args);
  };
  api.endRematchViaApi = async (...args) => {
    if (stage === "token") await waiting();
    args[2]?.assertCanSend?.();
    sent(args[0].operationId);
    return close(...args);
  };
  api.proposeRematchViaApi = async (...args) => {
    await waiting();
    args[2]?.assertCanSend?.();
    args[2]?.assertTarget?.(false);
    sent();
    return propose(...args);
  };
  return { gate, waiting, sent };
}

for (const [action, stage] of /** @type {const} */ ([
  ["End Match", "metadata"],
  ["End Match", "token"],
  ["Play Again", "token"],
])) {
  for (const events of orders(["storage", "release", "result"])) {
    if (events.indexOf("storage") > events.indexOf("release")) continue;
    test(`${action} rechecks a stronger saved result during the ${stage} wait (${events.join(", ")})`, async (t) => {
      const opening = whiteOpening(["l10,5;l9,4"]);
      const source = harness({ readMatch: () => opening });
      source.setOnline(false);
      await source.connect();
      source.matchClient.sendMove("z", whiteOpening([]).fen, "invite");
      const original = required(source.events.matches[0]).options;
      const pair = required(original.initialSnapshot);
      const final = {
        ...pair,
        revision: 10,
        guestMatch: {
          ...required(pair.guestMatch),
          status: /** @type {const} */ ("surrendered"),
        },
      };
      original.onSnapshot(final);
      assert.equal(source.events.deliveries.at(-1)?.isFinished, true);
      const records = new Map(source.records);
      source.instance.detachFromMatchSession();

      const h = await openWithoutStorage(t, {
        initial: response(snapshot({ revision: 2 })),
        records,
        readMatch: () => ({ ...opening, status: "surrendered" }),
      });
      const { instance } = h;
      const { gate, waiting, sent } = holdCommand(t, h, stage);
      const closing = action === "End Match";
      assert.equal(
        closing
          ? instance.matchClient.sendEndMatchIndicator()
          : instance.matchClient.sendRematchProposal(),
        true,
      );
      await settle();
      assert.equal(waiting.mock.callCount(), 1);
      const channel = required(h.events.matches.at(-1)).options;
      const retryProposal =
        !closing && events.indexOf("release") < events.indexOf("result");
      const seen = new Set();
      for (const event of events) {
        seen.add(event);
        if (event === "storage") {
          h.restore();
          if (seen.has("result")) h.wake();
          else
            channel.onSnapshot({
              ...required(channel.initialSnapshot),
              revision: 3,
            });
        } else if (event === "release") gate.resolve(undefined);
        else channel.onSnapshot(final);
        await settle();
        if (seen.has("storage") && !seen.has("result"))
          assert.equal(instance.matchClient.isAwaitingMatchResult(), true);
        if (!seen.has("result") || !seen.has("release")) {
          assert.equal(sent.mock.callCount(), 0, event);
          assert.equal(h.context()?.matchId, "invite");
          if (seen.has("release")) assert.equal(!!h.pendingEnd(), closing);
        }
      }
      if (closing) {
        assert.equal(sent.mock.callCount(), 1);
        h.wake();
      } else if (retryProposal) {
        assert.equal(sent.mock.callCount(), 0);
        assert.equal(instance.matchClient.sendRematchProposal(), true);
      }
      await settle();
      assert.equal(sent.mock.callCount(), 1);
      assert.equal(h.pendingEnd(), null);
    });
  }
}

test("an End Match awaiting its token honors a newly restored resignation checkpoint", async (t) => {
  const record = {
    loginUid: "login",
    inviteId: "invite",
    matchId: "invite",
    actorUid: "host",
    opponentUid: "guest",
    inviteRevision: 1,
    operationId: crypto.randomUUID(),
    cancelPending: false,
    afterSurrender: true,
    checkpoint: {
      hostPlayerId: "host",
      guestPlayerId: "guest",
      hostMoves: "",
      guestMoves: "",
      revision: 9,
      recovery: "finish",
    },
  };
  const h = await openWithoutStorage(t, {
    initial: response(snapshot({ revision: 5 })),
    readMatch: () => ({ ...match, status: "surrendered" }),
    records: new Map([
      [
        rematchEndDeliveryStorageKey(record),
        JSON.stringify({ version: 1, record }),
      ],
    ]),
  });
  const gate = Promise.withResolvers();
  const sent = t.mock.fn();
  const close = h.api.endRematchViaApi;
  const entered = t.mock.method(
    h.api,
    "endRematchViaApi",
    async (/** @type {Parameters<typeof close>} */ ...args) => {
      await gate.promise;
      args[2]?.assertCanSend?.();
      sent();
      return close(...args);
    },
  );
  assert.equal(h.matchClient.sendEndMatchIndicator(), true);
  await settle();
  assert.equal(entered.mock.callCount(), 1);
  const operationId = required(entered.mock.calls[0]).arguments[0].operationId;
  h.restore();
  h.wake();
  await settle();
  assert.equal(h.pendingEnd()?.operationId, operationId);
  assert.equal(h.pendingEnd()?.checkpoint?.revision, 9);
  gate.resolve(undefined);
  await settle();
  assert.equal(sent.mock.callCount(), 0);
  const channel = required(h.events.matches.at(-1)).options;
  channel.onSnapshot({ ...required(channel.initialSnapshot), revision: 9 });
  await settle();
  assert.equal(sent.mock.callCount(), 1);
  assert.equal(
    required(entered.mock.calls[1]).arguments[0].operationId,
    operationId,
  );
  assert.equal(h.pendingEnd(), null);
});

for (const events of orders(["close", "ACK", "journal"])) {
  if (events.indexOf("close") > events.indexOf("journal")) continue;
  test(`a detached prefix ACK cannot release a saved close before the winning move (${events.join(", ")})`, async (t) => {
    const initial = response(snapshot({ hostColor: "black" }));
    const before = canonicalScoreMatchPair({
      hostColor: "black",
      completed: false,
    });
    const final = canonicalScoreMatchPair({ hostColor: "black" });
    const moves = final.hostMatch.flatMovesString.split("-");
    const source = harness({ initial });
    source.setOnline(false);
    const pair = {
      inviteId: "invite",
      matchId: "invite",
      hostPlayerId: "host",
      guestPlayerId: "guest",
      ...before,
      revision: 10,
    };
    const game = required(getTrustedGameFromMatchPair(pair)).gameModel;
    const old = {
      ...pair,
      revision: 9,
      hostMatch: {
        ...pair.hostMatch,
        flatMovesString: moves.slice(0, -2).join("-"),
        fen: required(game.trackingEntries.at(-2)).fen,
      },
    };
    source.setBootstrapMatch(old);
    await source.connect();
    assert.equal(
      source.currentMatch()?.flatMovesString,
      old.hostMatch.flatMovesString,
    );
    const prefix = required(moves.at(-2));
    source.matchClient.sendMove(prefix, before.hostMatch.fen, "invite");
    source.matchClient.sendMove(
      required(moves.at(-1)),
      final.hostMatch.fen,
      "invite",
    );
    assert.equal(
      source.currentMatch()?.flatMovesString,
      final.hostMatch.flatMovesString,
    );
    assert.equal(source.matchClient.sendEndMatchIndicator(), true);
    const records = new Map(source.records);
    source.authChange(null);
    source.instance.detachFromMatchSession();
    const acknowledged = Promise.withResolvers();
    const winning = Promise.withResolvers();
    const h = await openWithoutStorage(t, {
      initial: response(snapshot({ hostColor: "black", revision: 9 })),
      records,
      readMatch: () => old.hostMatch,
      submitMove: async (request) => {
        const { inviteId, matchId, playerId } = request;
        await (
          moveBatchHistory(request) === before.hostMatch.flatMovesString
            ? acknowledged
            : winning
        ).promise;
        return {
          ok: true,
          inviteId,
          matchId,
          actorUid: playerId,
          outcome: "applied",
        };
      },
    });
    required(h.events.matches[0]).options.onSnapshot(old);
    const submit = t.mock.method(h.api, "submitMoveViaApi");
    const close = t.mock.method(h.api, "endRematchViaApi");
    h.api.readMatchSyncViaApi = async () => ({ ok: true, snapshot: old });
    h.matchClient.sendMove(prefix, before.hostMatch.fen, "invite");
    await settle();
    assert.equal(submit.mock.callCount(), 1);
    h.instance.detachFromMatchSession();
    await settle();
    const { getItem } = h.storage;
    h.storage.getItem = (k) => {
      if (k.includes("pending-moves:")) throw Error("unreadable journal");
      return getItem(k);
    };
    const pending = required(h.pendingEnd());
    let readable = false;
    for (const event of events) {
      if (event === "ACK") acknowledged.resolve(undefined);
      else {
        if (event === "close") h.restore();
        else {
          readable = true;
          h.storage.getItem = getItem;
          h.api.readMatchSyncViaApi = async () => ({
            ok: true,
            snapshot: pair,
          });
        }
        h.wake();
      }
      await settle();
      assert.equal(close.mock.callCount(), 0, event);
      assert.equal(h.pendingEnd()?.operationId, pending.operationId, event);
      if (!readable) assert.equal(submit.mock.callCount(), 1, event);
    }
    assert.equal(submit.mock.callCount(), 2);
    winning.resolve(undefined);
    await settle();
    assert.deepEqual(
      submit.mock.calls.map((x) => moveBatchHistory(x.arguments[0])),
      [before.hostMatch.flatMovesString, final.hostMatch.flatMovesString],
    );
    assert.equal(close.mock.callCount(), 1);
    assert.equal(
      close.mock.calls[0]?.arguments[0].operationId,
      pending.operationId,
    );
    assert.equal(h.pendingEnd(), null);
  });
}

for (const [claim, finished] of [
  [false, false],
  [true, false],
  [false, true],
  [true, true],
]) {
  test(`recovering ${finished ? "a saved finish" : "Black's saved move"} cancels a timer ${claim ? "claim" : "start"} for White's previous turn`, async (t) => {
    const { hostMatch: black, guestMatch: white } = manaTurn(4);
    const guest = { ...match, color: /** @type {const} */ ("black") };
    if (claim)
      guest.timer = {
        state: "running",
        turnNumber: 1,
        deadlineAtMs: Date.now() - 5000,
      };
    const options = {
      initial: response(snapshot(), { role: "guest", actorUid: "guest" }),
      readMatch: () => guest,
    };
    const original = harness(options);
    original.setOnline(false);
    await original.connect();
    const channel = required(original.events.matches[0]).options;
    const current = {
      ...required(channel.initialSnapshot),
      revision: 8,
      hostMatch: white,
    };
    channel.onSnapshot(current);
    original.matchClient.sendMove(black.flatMovesString, black.fen, "invite");
    assert.equal(original.events.deliveries.at(-1)?.hasPendingMoves, true);
    if (finished) {
      channel.onSnapshot({
        ...current,
        revision: 9,
        hostMatch: { ...white, status: "surrendered" },
      });
      assert.equal(original.events.deliveries.at(-1)?.isFinished, true);
    }
    const records = new Map(original.records);
    original.authChange(null);
    original.instance.detachFromMatchSession();

    const h = harness({
      ...options,
      records,
      submitMove: async ({ inviteId, matchId, playerId }) => ({
        ok: true,
        inviteId,
        matchId,
        actorUid: playerId,
        outcome: "applied",
      }),
    });
    t.after(() => h.instance.detachFromMatchSession());
    const api = h.services;
    const restore = h.blockStorage("missing");
    h.instance.connectToGame("login", "invite", false);
    await settle();
    assert.equal(h.board()?.snapshot?.revision, 1);
    restore();
    h.setBootstrapMatch(current);
    const timer = t.mock.fn(async () => assert.fail("stale timer"));
    api.startMatchTimerViaApi = timer;
    api.claimMatchVictoryByTimerViaApi = timer;
    const submit = t.mock.method(api, "submitMoveViaApi");
    const command = claim
      ? h.matchClient.claimVictoryByTimer()
      : h.matchClient.startTimer();
    await assert.rejects(command, /request-aborted/);
    assert.equal(timer.mock.callCount(), 0);
    if (finished) {
      assert.equal(submit.mock.callCount(), 0);
      await settle();
      assert.equal(h.matchClient.isAwaitingMatchResult(), true);
      return;
    }
    assert.equal(submit.mock.callCount(), 1);
    assert.equal(
      moveBatchHistory(required(submit.mock.calls[0]).arguments[0]),
      black.flatMovesString,
    );
    assert.equal(h.events.deliveries.at(-1)?.hasPendingMoves, false);
  });
}

test("an unsupported saved close cannot prevent resignation", async (t) => {
  const h = harness();
  t.after(() => h.instance.detachFromMatchSession());
  await h.connect();
  const key = rematchEndDeliveryStorageKey({
    loginUid: "login",
    inviteId: "invite",
  });
  const value = JSON.stringify({ version: 2, record: {} });
  h.records.set(key, value);
  assert.equal(h.matchClient.surrender(), true);
  await settle();
  assert.equal(h.events.surrenders.length, 1);
  assert.equal(h.records.get(key), value);
});

for (const action of ["End Match", "Play Again"]) {
  const end = action === "End Match";
  /** @param {import("node:test").TestContext} t @param {Parameters<typeof harness>[0] & {offline?: boolean, socket?: boolean, replaceSession?: boolean}} [options] */
  async function queue(
    t,
    {
      offline = false,
      socket = false,
      replaceSession = false,
      ...options
    } = {},
  ) {
    const receipt = Promise.withResolvers();
    const h = harness({
      ...options,
      surrender: async () => {
        await receipt.promise;
        return {};
      },
    });
    t.after(() => {
      receipt.resolve(undefined);
      h.instance.detachFromMatchSession();
    });
    const api = h.services;
    const emit = socket ? useSocket(h) : undefined;
    await h.connect();
    if (replaceSession) {
      t.after(h.instance.subscribeToAuthChanges(() => {}));
      h.authChange({ uid: "login", generation: "replacement" });
      await settle();
    }
    const request = t.mock.method(
      api,
      end ? "endRematchViaApi" : "proposeRematchViaApi",
    );
    const accepted = t.mock.fn();
    const prepare = t.mock.method(required(h.board()), "prepareEnd");
    assert.equal(h.matchClient.surrender(), true);
    const completion = h.matchClient.finishMatch();
    await settle();
    assert.equal(h.events.surrenders.length, 1);
    if (offline) h.setOnline(false);
    assert.equal(
      end
        ? h.matchClient.sendEndMatchIndicator()
        : h.matchClient.sendRematchProposal(accepted),
      true,
    );
    if (end) assert.ok(h.pendingEnd());
    else assert.equal(accepted.mock.callCount(), 1);
    await settle();
    assert.equal(prepare.mock.callCount(), 1);
    assert.equal(request.mock.callCount(), 0);
    assert.equal(h.events.reads.length, 1);
    return { ...h, api, receipt, request, completion, emit };
  }

  for (const beforeClick of [true, false]) {
    test(`${action} is blocked when an acknowledged move disappears ${beforeClick ? "before the click" : "during the token wait"}`, async (t) => {
      const opening = whiteOpening(["l10,5;l9,4"]);
      const h = harness({
        readMatch: () => ({ ...opening, status: "surrendered" }),
      });
      t.after(() => h.instance.detachFromMatchSession());
      const emit = useSocket(h);
      await h.connect();
      const pair = required(h.board()?.snapshot);
      const truncate = () =>
        emit({
          ...pair,
          revision: 3,
          hostMatch: { ...whiteOpening([]), status: "surrendered" },
        });
      const { gate, waiting, sent } = holdCommand(t, h);
      const click = () =>
        end
          ? h.matchClient.sendEndMatchIndicator()
          : h.matchClient.sendRematchProposal();
      if (beforeClick) truncate();
      assert.equal(click(), !beforeClick);
      await settle();
      assert.equal(waiting.mock.callCount(), beforeClick ? 0 : 1);
      const operationId =
        end && !beforeClick ? required(h.pendingEnd()).operationId : null;
      if (!beforeClick) truncate();
      gate.resolve(undefined);
      await settle();
      assert.equal(sent.mock.callCount(), 0);
      assert.equal(h.context()?.matchId, "invite");
      assert.equal(h.pendingEnd()?.operationId ?? null, operationId);

      emit({ ...pair, revision: 4 });
      await settle();
      if (operationId) {
        assert.equal(sent.mock.calls[0]?.arguments[0], operationId);
        h.wake();
      } else {
        assert.equal(sent.mock.callCount(), 0);
        assert.equal(click(), true);
      }
      await settle();
      assert.equal(sent.mock.callCount(), 1);
      assert.equal(h.pendingEnd(), null);
      assert.equal(h.context()?.matchId, end ? "invite" : "invite1");
    });
  }

  test(`${action} waits for the resignation receipt before dispatch`, async (t) => {
    const h = await queue(t);
    h.receipt.resolve(undefined);
    await h.completion;
    await settle();
    assert.equal(h.request.mock.callCount(), 1);
    assert.equal(h.pendingEnd(), null);
    assert.equal(h.context()?.matchId, end ? "invite" : "invite1");
    assert.deepEqual(h.events.errors, []);
  });

  if (end)
    test("a failed close lookup after a successful resignation preserves the End Match request", async (t) => {
      const h = await queue(t);
      const { operationId } = required(h.pendingEnd());
      const { getItem } = h.storage;
      h.storage.getItem = (key) => {
        if (!key.includes("pending-rematch-ends:")) return getItem(key);
        h.storage.getItem = getItem;
        throw new Error("storage-unavailable");
      };
      h.receipt.resolve(undefined);
      await h.completion;
      await settle();
      h.wake();
      await settle();
      assert.equal(h.events.surrenders.length, 1);
      assert.equal(h.request.mock.callCount(), 1);
      assert.equal(
        h.request.mock.calls[0]?.arguments[0].operationId,
        operationId,
      );
      assert.equal(h.pendingEnd(), null);
    });

  test(`${action} waits for a verified result when a move reports a finish before resignation`, async (t) => {
    const move = Promise.withResolvers();
    const result = Promise.withResolvers();
    const h = harness({
      submitMove: async () => move.promise,
      surrender: async () => {
        throw new Error("match-surrender-blocked");
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    const pair = required(h.board()?.snapshot);
    const request = t.mock.method(
      h.services,
      end ? "endRematchViaApi" : "proposeRematchViaApi",
    );
    const created = t.mock.method(
      h.services,
      "didJustCreateRematchProposalSuccessfully",
    );
    h.services.readGameBootstrapViaApi = () => new Promise(() => {});
    h.services.readMatchSyncViaApi = async () => {
      await result.promise;
      return {
        ok: true,
        snapshot: {
          ...pair,
          revision: 2,
          guestMatch: { ...required(pair.guestMatch), status: "surrendered" },
        },
      };
    };
    const opening = whiteOpening(["l10,5;l9,4"]);
    h.matchClient.sendMove(opening.flatMovesString, opening.fen, "invite");
    assert.equal(h.matchClient.surrender(), true);
    const completion = h.matchClient.finishMatch();
    assert.equal(
      end
        ? h.matchClient.sendEndMatchIndicator()
        : h.matchClient.sendRematchProposal(),
      true,
    );
    move.reject(new Error("match-move-finished"));
    await settle();
    assert.equal(request.mock.callCount(), 0);
    if (end) assert.equal(h.pendingEnd()?.afterSurrender, true);

    result.resolve(undefined);
    await completion;
    await settle();
    assert.equal(request.mock.callCount(), 1);
    assert.equal(h.pendingEnd(), null);
    const previous = end
      ? h.matchClient.getCachedHistoricalMatchPair("invite")
      : created.mock.calls[0]?.arguments[3];
    assert.equal(previous?.hostMatch?.status, "active");
    assert.equal(previous?.hostMatch?.flatMovesString, "");
    assert.equal(previous?.guestMatch?.status, "surrendered");
    assert.equal(
      h.events.surrenders.length,
      0,
      "unnecessary surrender after match-move-finished",
    );
  });

  for (const events of orders(["replacement", "result"])) {
    test(`${action} uses a verified resignation across same-login session replacement (${events.join(", ")})`, async (t) => {
      const h = harness();
      t.after(() => h.instance.detachFromMatchSession());
      t.after(h.instance.subscribeToAuthChanges(() => {}));
      const emit = useSocket(h);
      await h.connect();
      const verified = {
        ...required(h.board()?.snapshot),
        revision: 2,
        hostMatch: { ...match, status: /** @type {const} */ ("surrendered") },
      };
      const request = t.mock.method(
        h.services,
        end ? "endRematchViaApi" : "proposeRematchViaApi",
      );
      for (const event of events) {
        if (event === "replacement")
          h.authChange({ uid: "login", generation: "replacement" });
        else emit(verified);
        await settle();
        assert.equal(request.mock.callCount(), 0);
      }
      assert.equal(h.currentMatch()?.status, "surrendered");
      assert.equal(
        end
          ? h.matchClient.sendEndMatchIndicator()
          : h.matchClient.sendRematchProposal(),
        true,
      );
      await settle();
      assert.equal(request.mock.callCount(), 1);
    });
  }

  test(`${action} is canceled if the resignation fails and play continues`, async (t) => {
    const h = await queue(t);
    h.receipt.reject(new Error("surrender-unavailable"));
    await assert.rejects(h.completion, /surrender-unavailable/);
    await settle();
    h.wake();
    await settle();
    assert.equal(h.request.mock.callCount(), 0);
    assert.equal(h.pendingEnd(), null);
    assert.equal(h.currentMatch()?.status, "active");
    assert.deepEqual(h.events.errors, []);
  });

  test(`a stale resignation readback cannot release ${action}`, async (t) => {
    const h = await queue(t);
    const channel = required(h.events.matches[0]).options;
    const pair = required(channel.initialSnapshot);
    channel.onSnapshot({ ...pair, revision: 3 });
    h.api.readMatchSyncViaApi = async () => ({
      ok: true,
      snapshot: {
        ...pair,
        revision: 2,
        hostMatch: { ...required(pair.hostMatch), status: "surrendered" },
      },
    });
    h.receipt.reject(new Error("lost-response"));
    await assert.rejects(h.completion, /lost-response/);
    await settle();
    assert.equal(h.request.mock.callCount(), 0);
    assert.equal(h.pendingEnd(), null);
  });

  for (const stale of [false, true]) {
    test(`a ${stale ? "stale" : "current"} alternate ending on readback ${stale ? "blocks" : "releases"} ${action}`, async (t) => {
      const h = await queue(t);
      const channel = required(h.events.matches[0]).options;
      const pair = required(channel.initialSnapshot);
      if (stale) channel.onSnapshot({ ...pair, revision: 3 });
      const corrected = {
        ...pair,
        revision: 2,
        guestMatch: {
          ...required(pair.guestMatch),
          status: /** @type {const} */ ("surrendered"),
        },
      };
      h.api.readMatchSyncViaApi = async () => ({
        ok: true,
        snapshot: corrected,
      });
      const created = t.mock.method(
        h.api,
        "didJustCreateRematchProposalSuccessfully",
      );
      h.receipt.reject(new Error("lost-response"));
      await h.completion;
      await settle();
      assert.equal(h.request.mock.callCount(), Number(!stale));
      assert.equal(h.pendingEnd(), null);
      if (!stale) {
        const last = end
          ? h.matchClient.getCachedHistoricalMatchPair("invite")
          : created.mock.calls[0]?.arguments[3];
        assert.equal(last?.hostMatch?.status, "active");
        assert.equal(last?.guestMatch?.status, "surrendered");
      }
    });
  }

  test(`a verified ending releases ${action} even if the resignation reply is lost`, async (t) => {
    const h = await queue(t);
    const channel = required(h.events.matches[0]).options;
    const pair = required(channel.initialSnapshot);
    const guestMatch = required(pair.guestMatch);
    channel.onSnapshot({
      ...pair,
      revision: 2,
      guestMatch: { ...guestMatch, status: "surrendered" },
    });
    await settle();
    assert.equal(h.request.mock.callCount(), 1);
    h.receipt.reject(new Error("lost-response"));
    await h.completion;
    await settle();
    assert.equal(h.request.mock.callCount(), 1);
    assert.equal(h.events.bootstrapReads.length, 1);
  });

  test(`navigation ${end ? "retains" : "cancels"} a queued ${action} while resigning`, async (t) => {
    const h = await queue(t);
    h.instance.detachFromMatchSession();
    h.receipt.resolve(undefined);
    await h.completion;
    await settle();
    assert.equal(h.request.mock.callCount(), Number(end));
    assert.equal(h.pendingEnd(), null);
    assert.equal(h.context(), null);
  });

  for (const stale of end ? [true, false] : [false]) {
    test(`${action} survives a ${stale ? "stale active" : "same-revision"} readback after a partial socket ending`, async (t) => {
      const h = await queue(t, { socket: true });
      const pair = required(h.board()?.snapshot);
      const final = {
        ...pair,
        revision: 2,
        guestMatch: {
          ...required(pair.guestMatch),
          status: /** @type {const} */ ("surrendered"),
        },
      };
      const readback = Promise.withResolvers();
      h.api.readMatchSyncViaApi = async () => {
        await readback.promise;
        return { ok: true, snapshot: stale ? pair : final };
      };
      h.setBootstrapMatch(final);
      h.receipt.reject(new Error("lost-response"));
      await settle();
      required(h.emit)({ ...final, hostMatch: null });
      assert.equal(h.matchClient.isAwaitingMatchResult(), true);
      assert.equal(h.request.mock.callCount(), 0);
      readback.resolve(undefined);
      if (stale) await assert.rejects(h.completion, /lost-response/);
      else await h.completion;
      await settle();
      assert.equal(h.request.mock.callCount(), 1);
      assert.equal(h.pendingEnd(), null);
    });
  }

  if (end) {
    for (const replaceSession of [false, true]) {
      for (const events of orders(["lost reply", "partial result"])) {
        test(`an older resignation read cannot settle a newer partial ending${replaceSession ? " after session replacement" : ""} (${events.join(", ")})`, async (t) => {
          const h = await queue(t, { socket: true, replaceSession });
          t.after(h.pauseEnds);
          const id = required(h.pendingEnd()).operationId;
          const pair = required(h.board()?.snapshot);
          const read = Promise.withResolvers();
          h.api.readMatchSyncViaApi = async () => {
            await read.promise;
            return {
              ok: true,
              snapshot: {
                ...pair,
                revision: 2,
                hostMatch: { ...match, status: "surrendered" },
              },
            };
          };
          const final = {
            ...pair,
            revision: 3,
            guestMatch: {
              ...required(pair.guestMatch),
              status: /** @type {const} */ ("surrendered"),
            },
          };
          h.setBootstrapMatch(final);
          for (const event of events) {
            if (event === "lost reply")
              h.receipt.reject(new TypeError("lost-response"));
            else required(h.emit)({ ...final, hostMatch: null });
            await settle();
            assert.equal(h.request.mock.callCount(), 0);
            assert.equal(h.pendingEnd()?.operationId, id);
          }
          assert.equal(h.matchClient.isAwaitingMatchResult(), true);
          assert.equal(h.pendingEnd()?.checkpoint?.revision, final.revision);
          read.resolve(undefined);
          await assert.rejects(h.completion, /lost-response/);
          assert.equal(h.request.mock.callCount(), 0);
          assert.equal(h.pendingEnd()?.operationId, id);
          await settle();
          assert.equal(h.request.mock.callCount(), 1);
          assert.equal(h.request.mock.calls[0]?.arguments[0].operationId, id);
        });
      }
    }

    for (const stale of [false, true]) {
      test(`resignation readback after reconnect ${stale ? "preserves a newer takeback" : "restores the opening before the next move"}`, async (t) => {
        const h = await queue(t, { socket: true });
        t.after(h.pauseEnds);
        const pair = required(h.board()?.snapshot);
        const opening = "l10,5;l9,4";
        const history = stale ? [opening, "z"] : [opening];
        await h.connect();
        if (stale)
          required(h.emit)({
            ...pair,
            revision: 3,
            hostMatch: whiteOpening(history),
          });
        h.api.readMatchSyncViaApi = async () => ({
          ok: true,
          snapshot: {
            ...pair,
            revision: 2,
            hostMatch: whiteOpening([opening]),
          },
        });
        h.receipt.reject(new TypeError("lost-response"));
        await assert.rejects(h.completion, /lost-response/);
        await settle();
        assert.equal(h.request.mock.callCount(), 0);
        assert.equal(h.currentMatch()?.flatMovesString, history.join("-"));
        const next = "l10,6;l9,6";
        const expected = whiteOpening([...history, next]);
        const submit = t.mock.method(
          h.api,
          "submitMoveViaApi",
          () => new Promise(() => {}),
        );
        h.matchClient.sendMove(next, expected.fen, "invite");
        await settle();
        assert.equal(
          moveBatchHistory(required(submit.mock.calls[0]?.arguments[0])),
          expected.flatMovesString,
        );
      });
    }

    test("resignation readback after navigation holds the replacement board until the pair is complete", async (t) => {
      const h = await queue(t, { socket: true });
      t.after(h.pauseEnds);
      const final = {
        ...required(h.board()?.snapshot),
        revision: 2,
        hostMatch: { ...match, status: /** @type {const} */ ("surrendered") },
      };
      h.instance.detachFromMatchSession();
      await h.connect();
      h.api.readMatchSyncViaApi = async () => ({
        ok: true,
        snapshot: { ...final, guestMatch: null },
      });
      h.receipt.reject(new TypeError("lost-response"));
      await assert.rejects(h.completion, /lost-response/);
      await settle();
      assert.equal(h.matchClient.prepareMove("invite"), false);
      assert.equal(h.matchClient.isAwaitingMatchResult(), true);
      assert.equal(h.request.mock.callCount(), 0);
      required(h.emit)(final);
      await settle();
      assert.equal(h.request.mock.callCount(), 1);
      assert.equal(h.pendingEnd(), null);
    });

    for (const replacement of [false, true]) {
      test(`missing guest identity keeps End Match until the pair is ${replacement ? "replaced" : "verified"}`, async (t) => {
        const h = await queue(t);
        t.after(h.pauseEnds);
        const operationId = required(h.pendingEnd()).operationId;
        const pair = required(h.board()?.snapshot);
        h.instance.detachFromMatchSession();
        h.api.readMatchSyncViaApi = async () => ({
          ok: true,
          snapshot: {
            ...pair,
            revision: 2,
            guestPlayerId: null,
            guestMatch: null,
          },
        });
        h.receipt.reject(new TypeError("lost-response"));
        await assert.rejects(h.completion);
        await settle();
        assert.equal(h.pendingEnd()?.operationId, operationId);
        assert.equal(h.request.mock.callCount(), 0);
        if (replacement)
          h.setResponse(
            response(snapshot({ guestId: "replacement", revision: 2 })),
          );
        h.api.readMatchSyncViaApi = async () => ({
          ok: true,
          snapshot: {
            ...pair,
            revision: 3,
            hostMatch: { ...required(pair.hostMatch), status: "surrendered" },
          },
        });
        h.wake();
        await settle();
        assert.equal(h.request.mock.callCount(), Number(!replacement));
        assert.equal(h.pendingEnd(), null);
        assert.equal(h.events.surrenders.length, 1);
      });
    }

    test("an incomplete resignation readback holds the live board until a complete pair arrives", async (t) => {
      const h = await queue(t);
      t.after(h.pauseEnds);
      const channel = required(h.events.matches[0]);
      const pair = required(channel.options.initialSnapshot);
      const final = {
        ...pair,
        revision: 3,
        hostMatch: {
          ...required(pair.hostMatch),
          status: /** @type {const} */ ("surrendered"),
        },
      };
      h.api.readMatchSyncViaApi = async () => ({
        ok: true,
        snapshot: { ...final, guestMatch: null },
      });
      h.receipt.reject(new TypeError("lost-response"));
      await assert.rejects(h.completion, /lost-response/);
      await settle();
      assert.equal(channel.scheduledRefreshes, 1);
      assert.equal(h.matchClient.isAwaitingMatchResult(), true);
      assert.equal(h.matchClient.canSendMove("invite"), false);
      assert.equal(h.request.mock.callCount(), 0);
      required(h.events.matches.at(-1)).options.onSnapshot(final);
      await settle();
      assert.equal(h.request.mock.callCount(), 1);
      assert.equal(h.pendingEnd(), null);
    });

    for (const detached of [false, true]) {
      test(`a partial HTTP ending ${detached ? "after navigation" : "on reload"} protects End Match from stale socket and HTTP updates`, async (t) => {
        const guest = {
          initial: response(snapshot(), { role: "guest", actorUid: "guest" }),
          readMatch: () => ({
            ...match,
            color: /** @type {const} */ ("black"),
          }),
        };
        const old = await queue(t, guest);
        const operationId = required(old.pendingEnd()).operationId;
        const stale = {
          ...required(old.board()?.snapshot),
          revision: 2,
          hostMatch: whiteOpening(["l10,5;l9,4"]),
        };
        const final = {
          ...stale,
          revision: 3,
          guestMatch: {
            ...required(stale.guestMatch),
            status: /** @type {const} */ ("surrendered"),
          },
        };
        const partial = { ...final, hostMatch: null };
        if (detached) {
          old.instance.detachFromMatchSession();
          old.api.readMatchSyncViaApi = async () => ({
            ok: true,
            snapshot: partial,
          });
          old.receipt.reject(new TypeError("lost-response"));
          await assert.rejects(old.completion);
          await settle();
          old.pauseEnds();
        }
        const h = harness({ ...guest, records: new Map(old.records) });
        t.after(() => {
          h.pauseEnds();
          h.instance.detachFromMatchSession();
        });
        const emit = useSocket(h);
        const api = h.services;
        const end = t.mock.method(api, "endRematchViaApi");
        api.readMatchSyncViaApi = async () => ({
          ok: true,
          snapshot: detached ? stale : partial,
        });
        await h.connect();
        assert.equal(h.pendingEnd()?.checkpoint?.revision, final.revision);
        assert.equal(h.pendingEnd()?.checkpoint?.recovery, "finish");
        assert.equal(h.matchClient.isAwaitingMatchResult(), true);
        assert.equal(h.matchClient.canSendMove("invite"), false);
        emit(stale);
        await settle();
        assert.equal(h.pendingEnd()?.operationId, operationId);
        api.readMatchSyncViaApi = async () => ({ ok: true, snapshot: stale });
        h.wake();
        await settle();
        assert.equal(h.pendingEnd()?.operationId, operationId);
        assert.equal(end.mock.callCount(), 0);
        emit(final);
        await settle();
        assert.equal(end.mock.callCount(), 1);
        assert.equal(end.mock.calls[0]?.arguments[0].operationId, operationId);
        assert.equal(h.pendingEnd(), null);
      });
    }

    for (const partial of [false, true]) {
      test(`a ${partial ? "partial" : "complete"} socket update during resignation protects End Match across reload`, async (t) => {
        const h = await queue(t, { socket: true });
        const pair = required(h.board()?.snapshot);
        const pending = required(h.pendingEnd());
        required(h.emit)({
          ...pair,
          revision: 4,
          hostMatch: partial ? pair.hostMatch : whiteOpening(["l10,5;l9,4"]),
          guestMatch: partial ? null : pair.guestMatch,
        });
        const checkpoint = required(h.pendingEnd()?.checkpoint);
        assert.equal(checkpoint.revision, 4);
        assert.equal(checkpoint.hostMoves, partial ? "" : "l10,5;l9,4");
        const reload = harness({ records: new Map(h.records) });
        t.after(() => {
          reload.pauseEnds();
          reload.instance.detachFromMatchSession();
        });
        await reload.connect();
        assert.equal(reload.pendingEnd()?.operationId, pending.operationId);
        assert.equal(reload.matchClient.canSendMove("invite"), false);
        assert.equal(reload.matchClient.surrender(), false);
        assert.equal(reload.events.surrenders.length, 0);
      });
    }

    for (const events of [
      ["replace", "reply"],
      ...orders(["reply", "return"]).map((events) => ["switch", ...events]),
    ]) {
      test(`a late resignation reply requires verification across session changes (${events.join(", ")})`, async (t) => {
        const h = await queue(t);
        t.after(h.instance.subscribeToAuthChanges(() => {}));
        const pending = required(h.pendingEnd());
        const pair = required(h.board()?.snapshot);
        h.api.readMatchSyncViaApi = async () => ({
          ok: true,
          snapshot: {
            ...pair,
            revision: 2,
            hostMatch: { ...required(pair.hostMatch), status: "surrendered" },
          },
        });
        const verify = t.mock.method(h.api, "readMatchSyncViaApi");
        let owner = true;
        let replied = false;
        for (const event of events) {
          if (event === "reply") {
            replied = true;
            h.receipt.resolve(undefined);
            await assert.rejects(h.completion, /authentication-changed/);
          } else {
            owner = event !== "switch";
            h.authChange({ uid: owner ? "login" : "other", generation: event });
          }
          await settle();
          if (!owner || !replied) {
            assert.equal(verify.mock.callCount(), 0);
            assert.equal(h.request.mock.callCount(), 0);
            assert.equal(h.pendingEnd()?.operationId, pending.operationId);
          }
        }
        h.wake();
        await settle();
        assert.equal(verify.mock.callCount(), 1);
        assert.equal(h.request.mock.callCount(), 1);
        assert.equal(
          h.request.mock.calls[0]?.arguments[0].operationId,
          pending.operationId,
        );
        assert.equal(h.pendingEnd(), null);
        assert.equal(h.events.surrenders.length, 1);
      });
    }

    test("a rejected resignation cancels an offline End Match before wake", async (t) => {
      const h = await queue(t, { offline: true });
      h.receipt.reject(new Error("surrender-unavailable"));
      await assert.rejects(h.completion, /surrender-unavailable/);
      await settle();
      assert.equal(h.pendingEnd(), null);
      h.setOnline(true);
      h.wake();
      await settle();
      assert.equal(h.request.mock.callCount(), 0);
    });

    for (const outcome of ["ended", "active", "stale before takeback"]) {
      test(`End Match survives a lost resignation receipt and readback after navigation (${outcome})`, async (t) => {
        const ended = outcome !== "active";
        const input = "l10,5;l9,4";
        let stale = outcome === "stale before takeback";
        const h = await queue(
          t,
          stale
            ? {
                initial: response(snapshot({ revision: 3 })),
                readMatch: () => whiteOpening([input, "z"]),
              }
            : {},
        );
        const pending = required(h.pendingEnd());
        h.instance.detachFromMatchSession();
        h.setOnline(false);
        const read = h.api.readMatchSyncViaApi;
        h.api.readMatchSyncViaApi = async (...args) => {
          if (!h.api.navigator.onLine) throw new TypeError("offline");
          const result = await read(...args);
          if (stale) result.snapshot.hostMatch = whiteOpening([input]);
          else if (ended) {
            result.snapshot.revision = 4;
            result.snapshot.hostMatch = {
              ...required(result.snapshot.hostMatch),
              status: "surrendered",
            };
          }
          return result;
        };
        h.receipt.reject(new TypeError("lost-response"));
        await assert.rejects(h.completion);
        await settle();
        assert.deepEqual(h.pendingEnd(), pending);
        assert.equal(h.request.mock.callCount(), 0);
        h.setOnline(true);
        if (stale) {
          h.wake();
          await settle();
          assert.deepEqual(h.pendingEnd(), pending);
          assert.equal(h.request.mock.callCount(), 0);
          stale = false;
        }
        h.wake();
        await settle();
        assert.equal(h.request.mock.callCount(), Number(ended));
        if (ended)
          assert.equal(
            h.request.mock.calls[0]?.arguments[0].operationId,
            pending.operationId,
          );
        assert.equal(h.pendingEnd(), null);
        assert.equal(h.events.surrenders.length, 1);
      });
    }
  }
}

test("a background read records the first partial ending without an existing checkpoint", async (t) => {
  const moved = whiteOpening(["l10,5;l9,4"]);
  const record = {
    loginUid: "login",
    actorUid: "host",
    opponentUid: "guest",
    inviteId: "invite",
    matchId: "invite",
    inviteRevision: 1,
    operationId: crypto.randomUUID(),
    cancelPending: false,
    afterSurrender: true,
  };
  const h = harness({
    readMatch: () => moved,
    records: new Map([
      [
        rematchEndDeliveryStorageKey(record),
        JSON.stringify({ version: 1, record }),
      ],
    ]),
  });
  t.after(h.pauseEnds);
  const api = h.services;
  const end = t.mock.method(api, "endRematchViaApi");
  const { snapshot: pair } = await api.readMatchSyncViaApi("invite", "invite");
  const final = {
    ...pair,
    revision: 3,
    hostMatch: { ...moved, status: /** @type {const} */ ("surrendered") },
  };
  for (const snapshot of [
    { ...final, guestMatch: null },
    { ...pair, revision: 2 },
  ]) {
    api.readMatchSyncViaApi = async () => ({ ok: true, snapshot });
    h.wake();
    await settle();
    assert.equal(h.pendingEnd()?.checkpoint?.revision, 3);
    assert.equal(h.pendingEnd()?.checkpoint?.hostMoves, moved.flatMovesString);
    assert.equal(h.pendingEnd()?.checkpoint?.recovery, "finish");
    assert.equal(end.mock.callCount(), 0);
  }
  api.readMatchSyncViaApi = async () => ({ ok: true, snapshot: final });
  h.wake();
  await settle();
  assert.equal(end.mock.callCount(), 1);
  assert.equal(h.pendingEnd(), null);
});

test("a missing guest before resignation holds the opening acknowledgement until both seats verify", async (t) => {
  const ack = Promise.withResolvers();
  const h = harness({
    submitMove: async ({ inviteId, matchId, playerId }) => {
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
  t.after(() => h.instance.detachFromMatchSession());
  const emit = useSocket(h);
  await h.connect();
  const pair = required(h.board()?.snapshot);
  const moved = whiteOpening(["l10,5;l9,4"]);
  h.matchClient.sendMove(moved.flatMovesString, moved.fen, "invite");
  emit({ ...pair, revision: 2, guestMatch: null });
  assert.equal(h.matchClient.surrender(), true);
  ack.resolve(undefined);
  await settle();
  assert.equal(h.events.surrenders.length, 0);
  emit({ ...pair, revision: 3, hostMatch: moved });
  await settle();
  assert.equal(h.events.surrenders.length, 1);
});

/** @param {import("node:test").TestContext} t @param {{observed?: ReturnType<typeof whiteOpening>, queued?: ReturnType<typeof whiteOpening>, beforeAck?: boolean}} [options] */
async function reloadDuringResignation(
  t,
  { observed, queued, beforeAck } = {},
) {
  const receipt = Promise.withResolvers();
  const old = harness({
    surrender: async () => {
      await receipt.promise;
      return {};
    },
  });
  t.after(() => {
    receipt.resolve(undefined);
    old.instance.detachFromMatchSession();
  });
  await old.connect();
  if (observed) {
    const channel = required(old.events.matches[0]).options;
    channel.onSnapshot({
      ...required(channel.initialSnapshot),
      revision: 3,
      hostMatch: observed,
    });
    assert.equal(old.currentMatch()?.flatMovesString, observed.flatMovesString);
  }
  const ack = Promise.withResolvers();
  if (queued) {
    old.services.submitMoveViaApi = async ({ inviteId, matchId, playerId }) => {
      await ack.promise;
      return {
        ok: true,
        inviteId,
        matchId,
        actorUid: playerId,
        outcome: "applied",
      };
    };
    const moves = queued.flatMovesString.split("-");
    for (const [index, move] of moves.entries())
      old.matchClient.sendMove(
        move,
        whiteOpening(moves.slice(0, index + 1)).fen,
        "invite",
      );
  }
  assert.equal(old.matchClient.surrender(), true);
  assert.equal(old.matchClient.sendEndMatchIndicator(), true);
  await settle();
  const operationId = required(old.pendingEnd()).operationId;
  if (queued && !beforeAck) {
    assert.equal(old.events.surrenders.length, 0);
    ack.resolve(undefined);
    await settle();
    assert.equal(old.events.surrenders.length, 1);
    assert.equal(old.records.size, 1);
  }
  const h = harness({ records: new Map(old.records) });
  t.after(() => {
    h.pauseEnds();
    h.instance.detachFromMatchSession();
  });
  const api = h.services;
  return { h, api, operationId, end: t.mock.method(api, "endRematchViaApi") };
}

test("End Match verification applies a newer resignation before the socket catches up", async (t) => {
  const { h, api, end } = await reloadDuringResignation(t);
  useSocket(h);
  const read = api.readMatchSyncViaApi;
  api.readMatchSyncViaApi = async (...args) => {
    const result = await read(...args);
    result.snapshot.revision = 2;
    result.snapshot.hostMatch = { ...match, status: "surrendered" };
    return result;
  };
  await h.connect();
  assert.equal(end.mock.callCount(), 1);
  assert.equal(h.pendingEnd(), null);
  assert.equal(h.matchClient.prepareMove("invite"), false);
  assert.equal(h.currentMatch()?.status, "surrendered");
});

for (const partial of [false, true]) {
  test(`End Match verification restores the actor's opening from a ${partial ? "partial then complete" : "complete"} HTTP result`, async (t) => {
    const { h, api, end } = await reloadDuringResignation(t);
    useSocket(h);
    const opening = whiteOpening(["l10,5;l9,4"]);
    const read = api.readMatchSyncViaApi;
    let missing = partial;
    api.readMatchSyncViaApi = async (...args) => {
      const result = await read(...args);
      result.snapshot.revision = 2;
      result.snapshot.hostMatch = opening;
      if (missing) result.snapshot.guestMatch = null;
      return result;
    };
    await h.connect();
    if (partial) {
      assert.ok(h.pendingEnd());
      assert.equal(h.matchClient.canSendMove("invite"), false);
      missing = false;
      h.wake();
      await settle();
    }
    assert.equal(h.pendingEnd(), null);
    assert.equal(end.mock.callCount(), 0);
    assert.equal(h.currentMatch()?.flatMovesString, opening.flatMovesString);
    assert.equal(h.matchClient.prepareMove("invite"), true);
  });
}

for (const wake of [false, true]) {
  test(`a saved End Match result blocks replay after a failed journal write on ${wake ? "background wake" : "reload"}`, async (t) => {
    const original = harness({ submitMove: () => new Promise(() => {}) });
    t.after(() => {
      original.authChange(null);
      original.instance.detachFromMatchSession();
    });
    await original.connect();
    const opening = whiteOpening(["l10,5;l9,4"]);
    original.matchClient.sendMove(
      opening.flatMovesString,
      opening.fen,
      "invite",
    );
    assert.equal(original.matchClient.surrender(), true);
    assert.equal(original.matchClient.sendEndMatchIndicator(), true);
    const storage = original.storage;
    const write = storage.setItem;
    storage.setItem = (key, text) => {
      if (key.includes("pending-moves:")) throw new Error("quota");
      write(key, text);
    };
    const channel = required(original.events.matches[0]).options;
    const pair = required(channel.initialSnapshot);
    const final = {
      ...pair,
      revision: 3,
      guestMatch: {
        ...required(pair.guestMatch),
        status: /** @type {const} */ ("surrendered"),
      },
    };
    channel.onSnapshot({ ...final, hostMatch: null });
    const saved = required(original.pendingEnd());
    assert.equal(saved.checkpoint?.recovery, "finish");
    const h = harness({ records: new Map(original.records) });
    t.after(() => {
      h.authChange(null);
      h.instance.detachFromMatchSession();
    });
    const api = h.services;
    const submit = t.mock.method(
      api,
      "submitMoveViaApi",
      () => new Promise(() => {}),
    );
    const end = t.mock.method(api, "endRematchViaApi");
    if (wake) {
      h.wake();
      await settle();
    } else await h.connect();
    assert.equal(submit.mock.callCount(), 0);
    assert.equal(h.pendingEnd()?.operationId, saved.operationId);
    assert.equal(end.mock.callCount(), 0);
    if (wake) {
      api.readMatchSyncViaApi = async () => ({ ok: true, snapshot: final });
      h.wake();
    } else {
      assert.equal(h.matchClient.canSendMove("invite"), false);
      assert.equal(h.matchClient.surrender(), false);
      required(h.events.matches[0]).options.onSnapshot(final);
    }
    await settle();
    assert.equal(end.mock.callCount(), 1);
    assert.equal(
      end.mock.calls[0]?.arguments[0].operationId,
      saved.operationId,
    );
    assert.equal(submit.mock.callCount(), 0);
  });
}

for (const { echo, takeback } of [
  { echo: "before acknowledgement" },
  { echo: "after acknowledgement" },
  { echo: "on admission" },
  { echo: "on admission", takeback: true },
  { echo: "never" },
]) {
  test(`a restored ${takeback ? "takeback" : "move"} queued before End Match still waits for the result (echo ${echo})`, async (t) => {
    const opening = whiteOpening(["l10,5;l9,4"]);
    const queued = takeback
      ? whiteOpening([opening.flatMovesString, "z"])
      : opening;
    const { h, api, operationId, end } = await reloadDuringResignation(t, {
      queued,
      beforeAck: true,
    });
    assert.equal(h.pendingEnd()?.checkpoint?.hostMoves, "");
    assert.equal(h.pendingEnd()?.queuedThrough, queued.flatMovesString);
    const ack = Promise.withResolvers();
    api.submitMoveViaApi = async ({ inviteId, matchId, playerId }) => {
      await ack.promise;
      return {
        ok: true,
        inviteId,
        matchId,
        actorUid: playerId,
        outcome: "already-applied",
      };
    };
    if (echo === "on admission")
      h.setBootstrapMatch((pair) => ({
        ...pair,
        hostMatch: opening,
        revision: 2,
      }));
    const submit = t.mock.method(api, "submitMoveViaApi");
    const read = api.readMatchSyncViaApi;
    const result = Promise.withResolvers();
    api.readMatchSyncViaApi = async (...args) => {
      await result.promise;
      const { snapshot } = await read(...args);
      return {
        ok: true,
        snapshot: {
          ...snapshot,
          revision: 3,
          hostMatch: queued,
          guestMatch: {
            ...required(snapshot.guestMatch),
            status: "surrendered",
          },
        },
      };
    };
    const lateAck = echo === "before acknowledgement" || takeback;
    if (!lateAck) ack.resolve(undefined);
    await h.connect();
    assert.equal(
      submit.mock.callCount(),
      echo === "on admission" && !takeback ? 0 : 1,
    );
    if (takeback) {
      assert.equal(
        h.pendingEnd()?.checkpoint?.hostMoves,
        opening.flatMovesString,
      );
      assert.equal(h.pendingEnd()?.queuedThrough, queued.flatMovesString);
    }
    if (echo === "before acknowledgement" || echo === "after acknowledgement") {
      const channel = required(h.events.matches[0]).options;
      channel.onSnapshot({
        ...required(channel.initialSnapshot),
        revision: 2,
        hostMatch: queued,
      });
      assert.equal(h.pendingEnd()?.operationId, operationId);
    }
    if (lateAck) {
      ack.resolve(undefined);
      await settle();
    }
    assert.equal(h.pendingEnd()?.operationId, operationId);
    assert.equal(h.pendingEnd()?.checkpoint?.hostMoves, queued.flatMovesString);
    assert.equal(h.pendingEnd()?.queuedThrough, undefined);
    assert.equal(end.mock.callCount(), 0);
    result.resolve(undefined);
    await settle();
    assert.equal(end.mock.callCount(), 1);
    assert.equal(end.mock.calls[0]?.arguments[0].operationId, operationId);
    assert.equal(h.events.surrenders.length, 0);
  });
}

for (const { source, before, undo, send } of [
  { source: "acknowledgement", before: false, undo: false, send: false },
  { source: "final snapshot", before: false, undo: false, send: false },
  { source: "final snapshot", before: false, undo: true, send: false },
  { source: "final snapshot", before: true, undo: true, send: true },
  { source: "finished reply", before: false, undo: true, send: false },
  { source: "finished reply", before: true, undo: true, send: true },
]) {
  test(`a restored End Match ${send ? "sends" : "cancels"} on ${source} confirming ${before ? "earlier" : "later"} play${undo ? " but not its takeback" : ""}`, async (t) => {
    const moved = whiteOpening(["l10,5;l9,4"]);
    const { h, api } = await reloadDuringResignation(
      t,
      before ? { queued: moved, beforeAck: true } : {},
    );
    api.readMatchSyncViaApi = () => new Promise(() => {});
    api.submitMoveViaApi = () => new Promise(() => {});
    await h.connect();
    if (!before)
      h.matchClient.sendMove(moved.flatMovesString, moved.fen, "invite");
    if (undo) h.matchClient.sendMove("z", whiteOpening([]).fen, "invite");
    await settle();
    assert.ok(h.pendingEnd());
    assert.equal(
      h.currentMatch()?.flatMovesString,
      moved.flatMovesString + (undo ? "-z" : ""),
    );
    const reply = Promise.withResolvers();
    const fresh = harness({
      records: new Map(h.records),
      submitMove: async ({ inviteId, matchId, playerId }) => {
        await reply.promise;
        if (source === "finished reply")
          throw Object.assign(new Error("match-move-finished"), {
            code: "failed-precondition",
          });
        return {
          ok: true,
          inviteId,
          matchId,
          actorUid: playerId,
          outcome: "already-applied",
        };
      },
    });
    t.after(() => {
      fresh.pauseEnds();
      fresh.instance.detachFromMatchSession();
    });
    const services = fresh.services;
    const end = t.mock.method(services, "endRematchViaApi");
    const pair = required(h.board()?.snapshot);
    const final = {
      ...pair,
      revision: 3,
      hostMatch: moved,
      guestMatch: {
        ...required(pair.guestMatch),
        status: /** @type {const} */ ("surrendered"),
      },
    };
    if (source === "final snapshot") fresh.setBootstrapMatch(final);
    services.readMatchSyncViaApi = async () => ({ ok: true, snapshot: final });
    await fresh.connect();
    reply.resolve(undefined);
    await settle();
    assert.equal(fresh.pendingEnd(), null);
    assert.equal(end.mock.callCount(), Number(send));
  });
}

for (const pending of [false, true]) {
  test(`a restored End Match honors ${pending ? "an opening acknowledged after the click" : "an acknowledged takeback"} despite stale play`, async (t) => {
    const confirmed = whiteOpening(
      pending ? ["l10,5;l9,4"] : ["l10,5;l9,4", "z"],
    );
    const { h, api, operationId, end } = await reloadDuringResignation(
      t,
      pending ? { queued: confirmed } : { observed: confirmed },
    );
    await h.connect();
    assert.equal(h.pendingEnd()?.operationId, operationId);
    assert.equal(end.mock.callCount(), 0);
    assert.equal(h.matchClient.canSendMove("invite"), false);
    assert.equal(h.matchClient.surrender(), false);
    const submit = t.mock.method(api, "submitMoveViaApi");
    h.matchClient.sendMove(
      "l10,5;l9,4",
      whiteOpening(["l10,5;l9,4"]).fen,
      "invite",
    );
    assert.equal(submit.mock.callCount(), 0);
    const pair = required(h.board()?.snapshot);
    for (const incomplete of [
      ...(!pending ? [{ ...pair, revision: 2, hostMatch: confirmed }] : []),
      { ...pair, revision: 3, hostMatch: whiteOpening([]) },
    ]) {
      api.readMatchSyncViaApi = async () => ({
        ok: true,
        snapshot: incomplete,
      });
      h.wake();
      await settle();
      assert.equal(h.pendingEnd()?.operationId, operationId);
      assert.equal(end.mock.callCount(), 0);
    }
    api.readMatchSyncViaApi = async () => ({
      ok: true,
      snapshot: {
        ...pair,
        revision: 4,
        hostMatch: { ...confirmed, status: "surrendered" },
      },
    });
    h.wake();
    await settle();
    assert.equal(end.mock.callCount(), 1);
    assert.equal(end.mock.calls[0]?.arguments[0].operationId, operationId);
    assert.equal(h.events.surrenders.length, 0);
    assert.equal(h.pendingEnd(), null);
  });
}

for (const outcome of [
  "ended",
  "active",
  "partial then wake",
  "partial then socket",
  "partial with socket during last read",
  "partial then socket move",
  "partial then socket move before acknowledgement",
  "partial then socket move after acknowledgement",
  "partial then socket move after wake and acknowledgement",
  "partial then move acknowledgement without echo",
  "partial with socket move during last read",
]) {
  test(`a restored End Match requires evidence of the pending resignation (${outcome})`, async (t) => {
    let incomplete = outcome.startsWith("partial");
    const lastRead = outcome.endsWith("during last read")
      ? Promise.withResolvers()
      : null;
    if (incomplete) t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const { h, api, end } = await reloadDuringResignation(t);
    const emit = useSocket(h);
    const metadata = t.mock.method(api, "readInviteMetadataViaApi");
    const read = api.readMatchSyncViaApi;
    api.readMatchSyncViaApi = async (...args) => {
      const result = await read(...args);
      if (incomplete) {
        if (lastRead && metadata.mock.callCount() === 4) await lastRead.promise;
        result.snapshot.guestMatch = null;
      } else if (outcome !== "active")
        result.snapshot.hostMatch = {
          ...required(result.snapshot.hostMatch),
          status: "surrendered",
        };
      return result;
    };
    const sync = t.mock.method(api, "readMatchSyncViaApi");
    await h.connect();
    if (incomplete) {
      const pending = required(h.pendingEnd());
      for (const [index, delay] of [1_000, 2_000, 4_000].entries()) {
        t.mock.timers.tick(delay - 1);
        await settle();
        assert.equal(sync.mock.callCount(), index + 1);
        t.mock.timers.tick(1);
        await settle();
        assert.equal(sync.mock.callCount(), index + 2);
      }
      t.mock.timers.tick(60_000);
      await settle();
      assert.equal(sync.mock.callCount(), 4);
      assert.equal(metadata.mock.callCount(), 4);
      assert.deepEqual(h.pendingEnd(), pending);
      assert.equal(end.mock.callCount(), 0);
      incomplete = false;
    }
    const pair = required(h.board()?.snapshot);
    if (outcome.includes("move")) {
      assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), true);
      const moved = {
        ...pair,
        revision: 2,
        hostMatch: whiteOpening(["l10,5;l9,4"]),
      };
      const ack = Promise.withResolvers();
      const missedEcho = outcome.endsWith("without echo");
      if (outcome.includes("acknowledgement")) {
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
        h.matchClient.sendMove(
          moved.hostMatch.flatMovesString,
          moved.hostMatch.fen,
          "invite",
        );
        if (outcome.includes("wake")) {
          h.wake();
          await settle();
        }
        const acknowledged = outcome.includes("after") || missedEcho;
        if (acknowledged) ack.resolve(undefined);
        await settle();
        assert.equal(Boolean(h.pendingEnd()), !acknowledged);
      }
      if (!missedEcho) emit(moved);
      ack.resolve(undefined);
      lastRead?.resolve(undefined);
      await settle();
      assert.equal(
        h.currentMatch()?.flatMovesString,
        moved.hostMatch.flatMovesString,
      );
      assert.equal(h.pendingEnd(), null);
      assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), false);
      emit({
        ...moved,
        revision: 3,
        guestMatch: { ...required(pair.guestMatch), status: "surrendered" },
      });
      await settle();
      assert.equal(end.mock.callCount(), 0);
      assert.equal(sync.mock.callCount(), 4);
      return;
    }
    if (outcome.includes("socket")) {
      const final = {
        ...pair,
        revision: 2,
        hostMatch: {
          ...required(pair.hostMatch),
          status: /** @type {const} */ ("surrendered"),
        },
      };
      emit(final);
      lastRead?.resolve(undefined);
      await settle();
      emit(final);
      assert.equal(sync.mock.callCount(), 4);
    } else h.wake();
    await settle();
    assert.equal(end.mock.callCount(), Number(outcome !== "active"));
    assert.equal(h.events.surrenders.length, 0);
    assert.equal(h.pendingEnd(), null);
  });
}
