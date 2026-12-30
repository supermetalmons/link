import assert from "node:assert/strict";
import test from "node:test";
import {
  harness,
  match,
  response,
  settle,
  snapshot,
} from "./fixtures/inviteSession.ts";
import { required } from "./fixtures/canonicalData.mjs";
import { whiteOpening } from "./support/matchScenarios.ts";

const { MatchSyncChannel } =
  await import("../src/connection/matchSyncChannel.ts");

/** @param {ReturnType<typeof harness>} h */
function useSocket(h) {
  /** @type {import("../src/connection/socketChannel.ts").SocketFeedListener<import("@mons/shared/match-sync").MatchSyncUpdate> | undefined} */
  let feed;
  h.instance["services"].MatchSyncChannel = class extends MatchSyncChannel {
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

for (const action of ["End Match", "Play Again"]) {
  const end = action === "End Match";
  /** @param {import("node:test").TestContext} t @param {Parameters<typeof harness>[0] & {offline?: boolean, socket?: boolean}} [options] */
  async function queue(
    t,
    { offline = false, socket = false, ...options } = {},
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
    const api = h.instance["services"];
    const emit = socket ? useSocket(h) : undefined;
    await h.connect();
    const request = t.mock.method(
      api,
      end ? "endRematchViaApi" : "proposeRematchViaApi",
    );
    const accepted = t.mock.fn();
    const prepare = t.mock.method(
      required(h.instance["live"]).board,
      "prepareEnd",
    );
    assert.equal(h.instance.surrender(), true);
    const completion = h.instance.finishMatch();
    await settle();
    assert.equal(h.events.surrenders.length, 1);
    if (offline) Object.assign(api.navigator, { onLine: false });
    assert.equal(
      end
        ? h.instance.sendEndMatchIndicator()
        : h.instance.sendRematchProposal(accepted),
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
          ? h.instance.getCachedHistoricalMatchPair("invite")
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
      const pair = required(h.instance["live"]?.board.snapshot);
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
      const bootstrap = h.api.readGameBootstrapViaApi;
      h.api.readGameBootstrapViaApi = async (...args) => ({
        ...(await bootstrap(...args)),
        match: final,
      });
      h.receipt.reject(new Error("lost-response"));
      await settle();
      required(h.emit)({ ...final, hostMatch: null });
      assert.equal(h.instance.isAwaitingMatchResult(), true);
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
    for (const stale of [false, true]) {
      test(`resignation readback after reconnect ${stale ? "preserves a newer takeback" : "restores the opening before the next move"}`, async (t) => {
        const h = await queue(t, { socket: true });
        t.after(h.pauseEnds);
        const pair = required(h.instance["live"]?.board.snapshot);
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
        h.instance.sendMove(next, expected.fen, "invite");
        await settle();
        assert.equal(
          submit.mock.calls[0]?.arguments[0]?.flatMovesString,
          expected.flatMovesString,
        );
      });
    }

    test("resignation readback after navigation holds the replacement board until the pair is complete", async (t) => {
      const h = await queue(t, { socket: true });
      t.after(h.pauseEnds);
      const final = {
        ...required(h.instance["live"]?.board.snapshot),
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
      assert.equal(h.instance.prepareMove("invite"), false);
      assert.equal(h.instance.isAwaitingMatchResult(), true);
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
        const pair = required(h.instance["live"]?.board.snapshot);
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
      assert.equal(h.instance.isAwaitingMatchResult(), true);
      assert.equal(h.instance.canSendMove("invite"), false);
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
          ...required(old.instance["live"]?.board.snapshot),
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
        const api = h.instance["services"];
        const end = t.mock.method(api, "endRematchViaApi");
        api.readMatchSyncViaApi = async () => ({
          ok: true,
          snapshot: detached ? stale : partial,
        });
        await h.connect();
        assert.equal(h.pendingEnd()?.checkpoint?.revision, final.revision);
        assert.equal(h.pendingEnd()?.checkpoint?.recovery, "finish");
        assert.equal(h.instance.isAwaitingMatchResult(), true);
        assert.equal(h.instance.canSendMove("invite"), false);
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
        const pair = required(h.instance["live"]?.board.snapshot);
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
        assert.equal(reload.instance.canSendMove("invite"), false);
        assert.equal(reload.instance.surrender(), false);
        assert.equal(reload.events.surrenders.length, 0);
      });
    }

    for (const switched of [false, true]) {
      test(`a late resignation reply requires verification after ${switched ? "switching accounts" : "session replacement"}`, async (t) => {
        const h = await queue(t);
        t.after(h.instance.subscribeToAuthChanges(() => {}));
        const pending = required(h.pendingEnd());
        const pair = required(h.instance["live"]?.board.snapshot);
        h.api.readMatchSyncViaApi = async () => ({
          ok: true,
          snapshot: {
            ...pair,
            revision: 2,
            hostMatch: { ...required(pair.hostMatch), status: "surrendered" },
          },
        });
        const verify = t.mock.method(h.api, "readMatchSyncViaApi");
        h.authChange({
          uid: switched ? "other" : "login",
          generation: "replacement",
        });
        await settle();
        h.receipt.resolve(undefined);
        await assert.rejects(h.completion, /authentication-changed/);
        await settle();
        if (switched) {
          assert.equal(verify.mock.callCount(), 0);
          assert.equal(h.request.mock.callCount(), 0);
          assert.equal(h.pendingEnd()?.operationId, pending.operationId);
          h.authChange({ uid: "login", generation: "returning" });
          await settle();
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
      Object.assign(h.api.navigator, { onLine: true });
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
        Object.assign(h.api.navigator, { onLine: false });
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
        Object.assign(h.api.navigator, { onLine: true });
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
    old.instance["services"].submitMoveViaApi = async ({
      inviteId,
      matchId,
      playerId,
    }) => {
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
      old.instance.sendMove(
        move,
        whiteOpening(moves.slice(0, index + 1)).fen,
        "invite",
      );
  }
  assert.equal(old.instance.surrender(), true);
  assert.equal(old.instance.sendEndMatchIndicator(), true);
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
  const api = h.instance["services"];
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
  assert.equal(h.instance.prepareMove("invite"), false);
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
      assert.equal(h.instance.canSendMove("invite"), false);
      missing = false;
      h.wake();
      await settle();
    }
    assert.equal(h.pendingEnd(), null);
    assert.equal(end.mock.callCount(), 0);
    assert.equal(h.currentMatch()?.flatMovesString, opening.flatMovesString);
    assert.equal(h.instance.prepareMove("invite"), true);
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
    original.instance.sendMove(opening.flatMovesString, opening.fen, "invite");
    assert.equal(original.instance.surrender(), true);
    assert.equal(original.instance.sendEndMatchIndicator(), true);
    const storage = original.instance["services"].window.sessionStorage;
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
    const api = h.instance["services"];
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
      assert.equal(h.instance.canSendMove("invite"), false);
      assert.equal(h.instance.surrender(), false);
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
    if (echo === "on admission") {
      const bootstrap = api.readGameBootstrapViaApi;
      api.readGameBootstrapViaApi = async (...args) => {
        const result = await bootstrap(...args);
        result.match.hostMatch = opening;
        result.match.revision = 2;
        return result;
      };
    }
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
      h.instance.sendMove(moved.flatMovesString, moved.fen, "invite");
    if (undo) h.instance.sendMove("z", whiteOpening([]).fen, "invite");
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
    const services = fresh.instance["services"];
    const end = t.mock.method(services, "endRematchViaApi");
    const pair = required(h.instance["live"]?.board.snapshot);
    const final = {
      ...pair,
      revision: 3,
      hostMatch: moved,
      guestMatch: {
        ...required(pair.guestMatch),
        status: /** @type {const} */ ("surrendered"),
      },
    };
    if (source === "final snapshot") {
      const bootstrap = services.readGameBootstrapViaApi;
      services.readGameBootstrapViaApi = async (...args) => ({
        ...(await bootstrap(...args)),
        match: final,
      });
    }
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
    assert.equal(h.instance.canSendMove("invite"), false);
    assert.equal(h.instance.surrender(), false);
    const submit = t.mock.method(api, "submitMoveViaApi");
    h.instance.sendMove(
      "l10,5;l9,4",
      whiteOpening(["l10,5;l9,4"]).fen,
      "invite",
    );
    assert.equal(submit.mock.callCount(), 0);
    const pair = required(h.instance["live"]?.board.snapshot);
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
    const pair = required(h.instance["live"]?.board.snapshot);
    if (outcome.includes("move")) {
      assert.equal(h.instance.rematchSeriesEndIsIndicated(), true);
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
        h.instance.sendMove(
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
      assert.equal(h.instance.rematchSeriesEndIsIndicated(), false);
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
