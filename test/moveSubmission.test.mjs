import { createInventoryStore } from "../src/services/inventoryStore.ts";
import {
  activateTestMatch,
  createTestConnectionHarness,
  createTestSessionAuth,
  createTestSessionUser,
} from "./fixtures/connection.mjs";
import {
  canonicalMatch,
  canonicalProfile,
  required,
} from "./fixtures/canonicalData.mjs";
import {
  canonicalScoreMatchPair,
  manaTurn,
} from "./fixtures/completedMatchPair.mjs";
import { createWagerClientHarness } from "./wagerClientHarness.mjs";
import { createTimerHandle } from "./fixtures/timerHandle.mjs";
import {
  harness as inviteSession,
  response as inviteResponse,
  snapshot as inviteSnapshot,
  wagerRecord,
} from "./fixtures/inviteSession.ts";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";
import { moveDeliveryStorageKey } from "../src/connection/moveDelivery.ts";
import { rematchEndDeliveryStorageKey } from "../src/connection/rematchEndDelivery.ts";
import { moveBatchHistory } from "@mons/shared/game-sessions";
import { parseInviteMatchIndex } from "@mons/shared/rematches";
import { MATCH_TIMER_DURATION_MS } from "@mons/shared/timers";
registerTypeScriptTestHooks();

const gameplayApi = await import("../src/services/gameplayApi.ts");
const { GameplayApiError } = gameplayApi;
const { getTrustedGameFromMatchPair } =
  await import("../src/game/historicalMatchModels.ts");
const { FrozenMaterialsPoller } =
  await import("../src/connection/frozenMaterialsPoller.ts");
const { MatchSyncApiError } = await import("../src/services/matchSyncApi.ts");
const { SessionApiError } = await import("../src/services/sessionApi.ts");
/** @template [T=void] @returns {PromiseWithResolvers<T>} */
const deferred = () => {
  /** @type {PromiseWithResolvers<T>} */
  const pending = Promise.withResolvers();
  return {
    promise: pending.promise,
    resolve: pending.resolve,
    reject: pending.reject,
  };
};
const settle = () => new Promise(setImmediate);
const scope = {
  loginUid: "login",
  inviteId: "abcdefghijk",
  matchId: "abcdefghijk1",
  playerId: "actor",
};
const otherGame = { inviteId: "zyxwvutsrqp", matchId: "zyxwvutsrqp1" };

/** @param {{inviteId: string, matchId: string}} [match] @returns {import("@mons/shared/rematches").RematchInviteData} */
function approvedRematches({ inviteId, matchId } = scope) {
  const length = required(parseInviteMatchIndex(inviteId, matchId));
  const indices = Array.from({ length }, (_, i) => i + 1);
  return {
    hostRematches: { state: "open", indices },
    guestRematches: { state: "open", indices: [...indices] },
  };
}

/**
 * @typedef {typeof import("../src/connection/connection.ts").connection} SourceConnection
 * @typedef {typeof import("../src/services/gameplayApi.ts")} GameplayApi
 * @typedef {import("../src/session/sessionAuth.ts").SessionUser} SessionUser
 * @typedef {import("../src/services/authApi.ts").AuthTokenProvider} TokenProvider
 * @typedef {import("@mons/shared/game-sessions").SubmitMoveResponse} MoveResponse
 * @typedef {Parameters<GameplayApi["submitMoveViaApi"]>[0]} MoveRequest
 * @typedef {{inviteId: string; matchId?: string; playerId?: string; opponentId?: string; operationId?: string}} TerminalRequest
 * @typedef {"surrender" | "timer" | "claim" | "end" | "rematch"} TerminalKind
 * @typedef {import("@mons/shared/game-sessions").SurrenderMatchResponse & import("@mons/shared/game-sessions").EndRematchResponse & import("@mons/shared/timers").StartMatchTimerResponse & import("@mons/shared/game-sessions").ProposeRematchResponse} TerminalReceipt
 * @typedef {{request: MoveRequest; bearer: string; options: {signal: AbortSignal; timeoutMs: number}; pending: PromiseWithResolvers<MoveResponse>}} MoveCall
 */
/** @param {string} uid @param {SessionUser["getIdToken"]} [getIdToken] @returns {SessionUser} */
const user = (uid, getIdToken = async () => "login-token") =>
  createTestSessionUser(uid, { getIdToken });
const initialMatch = canonicalMatch({
  emojiId: 3,
  fen: "base-fen",
  flatMovesString: "first",
  gameVariant: "Classic",
});
/** @param {{token?: SessionUser["getIdToken"]; seed?: typeof initialMatch; records?: Map<string, string>; onTerminal?: (kind: TerminalKind, request: TerminalRequest) => Promise<{ok: true} | void>; onReconnect?: SourceConnection["connectToGame"]; reads?: Pick<import("./fixtures/connection.mjs").TestConnectionServices, "readMatchSnapshotViaApi" | "readMatchSyncViaApi">}} [options] */
function harness({
  token,
  seed = initialMatch,
  records = new Map(),
  onTerminal,
  onReconnect,
  reads,
} = {}) {
  /** @type {MoveCall[]} */
  const calls = [];
  /** @type {Array<{kind: TerminalKind; request: TerminalRequest}>} */
  const terminal = [];
  /** @type {Array<Parameters<SourceConnection["connectToGame"]>>} */
  const reconnects = [];
  /** @type {unknown[][]} */
  const errors = [];
  let endIndicators = 0;
  /** @type {Array<string | null | undefined>} */
  const bindings = [];
  /** @type {Storage} */
  const localStorage = {
    clear: () => records.clear(),
    get length() {
      return records.size;
    },
    key: (/** @type {number} */ index) => [...records.keys()][index] ?? null,
    getItem: (key) => records.get(key) ?? null,
    setItem: (key, value) => records.set(key, value),
    removeItem: (key) => records.delete(key),
  };
  /** @param {TerminalKind} kind @returns {(request: TerminalRequest, provider: TokenProvider) => Promise<TerminalReceipt>} */
  const terminalCall = (kind) => async (request, provider) => {
    await provider(false);
    assert.ok(provider.assertCurrentUser);
    provider.assertCurrentUser();
    terminal.push({ kind, request });
    /** @returns {TerminalReceipt} */
    const receipt = () => ({
      ok: true,
      inviteId: request.inviteId,
      matchId: request.matchId ?? scope.matchId,
      actorUid: scope.playerId,
      match: canonicalMatch(),
      rematches: { ...approvedRematches().hostRematches, state: "ended" },
      timer: {
        state: "running",
        turnNumber: 1,
        deadlineAtMs: Date.now() + MATCH_TIMER_DURATION_MS,
      },
      duration: MATCH_TIMER_DURATION_MS,
    });
    if (onTerminal) {
      const response = await onTerminal(kind, request);
      provider.assertCurrentUser();
      if (response !== undefined) return { ...receipt(), ...response };
    }
    if (kind === "rematch") return new Promise(() => {});
    return receipt();
  };
  /** @type {GameplayApi["submitMoveViaApi"]} */
  const submitMoveViaApi = async (request, provider, options) => {
    const bearer = await provider(false);
    assert.ok(provider.assertCurrentUser);
    provider.assertCurrentUser();
    const signal = required(options?.signal);
    const timeoutMs = required(options?.timeoutMs);
    if (signal.aborted)
      throw new GameplayApiError("aborted", "request-aborted");
    /** @type {PromiseWithResolvers<MoveResponse>} */
    const pending = deferred();
    calls.push({ request, bearer, options: { signal, timeoutMs }, pending });
    const value = await pending.promise;
    provider.assertCurrentUser();
    return value;
  };
  const sessionAuth = createTestSessionAuth(user("login", token));
  /** @satisfies {import("./fixtures/connection.mjs").TestConnectionServices} */
  const dependencies = {
    sessionAuth,
    incrementLifecycleCounter() {},
    decrementLifecycleCounter() {},
    window: { sessionStorage: localStorage },
    navigator: { onLine: true },
    storage: {
      getPendingAutomatchOperation: () => null,
      getProfileId: () => "profile",
      getPlayerEmojiAura: () => "none",
      getPlayerEmojiId: () => 3,
    },
    getPlayersEmojiId: () => 3,
    didReceiveRematchesSeriesEndIndicator() {
      endIndicators++;
    },
    console: {
      log() {},
      warn() {},
      error: (/** @type {unknown[]} */ ...args) => errors.push(args),
    },
    submitMoveViaApi,
    readMatchSnapshotViaApi:
      /** @satisfies {GameplayApi["readMatchSnapshotViaApi"]} */ (
        async (request) => ({
          ok: true,
          ...request,
          match: canonicalMatch({
            fen: initialMatch.fen,
            flatMovesString: initialMatch.flatMovesString,
            emojiId: initialMatch.emojiId,
            gameVariant: initialMatch.gameVariant,
          }),
        })
      ),
    readInviteMetadataViaApi:
      /** @satisfies {typeof import("../src/services/inviteMetadataApi.ts").readInviteMetadataViaApi} */ (
        async (inviteId, provider) => {
          assert.ok(provider);
          await provider(false);
          assert.ok(provider.assertCurrentUser);
          provider.assertCurrentUser();
          return {
            ok: true,
            snapshot: {
              inviteId,
              revision: 1,
              hostId: scope.playerId,
              guestId: "opponent",
              hostColor: "white",
              automatchStateHint: null,
              eventId: null,
              eventOwned: false,
              ...approvedRematches(),
            },
            viewer: {
              role: "host",
              actorUid: scope.playerId,
              automatchOperationId: null,
            },
          };
        }
      ),
    surrenderMatchViaApi: terminalCall("surrender"),
    startMatchTimerViaApi: terminalCall("timer"),
    claimMatchVictoryByTimerViaApi: terminalCall("claim"),
    endRematchViaApi: terminalCall("end"),
    proposeRematchViaApi: terminalCall("rematch"),
    ...reads,
  };
  const { wagerStore, inventory, api } =
    createWagerClientHarness().dependencies;
  const fixture = createTestConnectionHarness({
    ...dependencies,
    inventory,
    wager: {
      wagerStore,
      api,
    },
  });
  const { instance } = fixture;
  const bindToken = fixture.authClient.getUserBoundAuthTokenProvider.bind(
    fixture.authClient,
  );
  fixture.authClient.getUserBoundAuthTokenProvider = (uid) => {
    bindings.push(uid);
    assert.equal(sessionAuth.currentUser?.uid, uid);
    return bindToken(uid);
  };
  instance.connectToGame = (...args) => {
    reconnects.push(args);
    onReconnect?.(...args);
  };
  instance.matchClient.getCachedHistoricalMatchPair = () => null;
  /** @param {import("../src/connection/matchRuntimeContext.ts").MatchRuntimeContext} context */
  const activate = (context, myMatch = { ...seed }) =>
    activateTestMatch(instance, context, {
      hostId: context.role === "guest" ? "opponent" : scope.playerId,
      guestId: context.role === "guest" ? scope.playerId : "opponent",
      ...approvedRematches(context),
      myMatch,
    });
  activate({
    contextId: 4,
    sessionEpoch: 2,
    ...scope,
    actorUid: scope.playerId,
    canWrite: true,
    role: "host",
    createdAtMs: 0,
  });
  return {
    ...fixture,
    activate,
    live: () => required(fixture.live()),
    recovering: () => fixture.live()?.recovering ?? false,
    /** @param {Partial<typeof otherGame>} [target] */
    replaceSession(target = {}, myMatch = { ...seed }) {
      const context = required(instance.getActiveContextSnapshot());
      instance.beginMatchSessionTeardown();
      return activate(
        {
          ...context,
          ...target,
          contextId: context.contextId + 1,
          sessionEpoch: context.sessionEpoch + 1,
        },
        myMatch,
      );
    },
    sessionAuth,
    calls,
    terminal,
    reconnects,
    errors,
    get endIndicators() {
      return endIndicators;
    },
    bindings,
    records,
    send: (move = "second", fen = "second-fen") =>
      instance.matchClient.sendMove(move, fen, scope.matchId),
    acknowledge: (/** @type {number} */ index) => {
      const call = required(calls[index]);
      call.pending.resolve({
        ok: true,
        inviteId: call.request.inviteId,
        matchId: call.request.matchId,
        actorUid: call.request.playerId,
        outcome: "applied",
      });
    },
  };
}

test("move readiness follows the active board and preserves input during a normal reconnect", async (t) => {
  const h = harness();
  const ready = () => h.matchClient.canSendMove(scope.matchId);
  const delivery = h.writes.journals.open(scope, initialMatch);
  t.after(() => delivery.pause());
  assert.equal(ready(), true);
  assert.equal(h.matchClient.canSendMove("another-match"), false);
  delivery.suspend();
  assert.equal(ready(), true);
  h.send();
  assert.equal(h.calls.length, 0);
  assert.throws(
    () => delivery.reconcile({ ...initialMatch, fen: "different" }),
    /move-delivery-baseline-conflict/,
  );
  delivery.resume();
  assert.equal(ready(), false);
  assert.equal(h.calls.length, 0);
  await delivery.refresh();
  assert.equal(ready(), true);
  await settle();
  assert.equal(h.calls.length, 1);
  const { confirmed, actions } = required(h.calls[0]).request;
  assert.deepEqual(confirmed, { fen: "base-fen", flatMovesString: "first" });
  assert.deepEqual(actions, [["second", "second-fen"]]);
  h.acknowledge(0);
  await settle();
  assert.equal(h.reconnects.length, 0);
  required(h.live().board.own).fen = "stale";
  assert.equal(ready(), false);
  await settle();
  assert.equal(h.reconnects.length, 0);
  assert.equal(h.matchClient.prepareMove(scope.matchId), false);
  await settle();
  assert.deepEqual(h.reconnects, [[scope.loginUid, scope.inviteId, false]]);
  required(h.live().board.own).fen = "second-fen";
  assert.equal(ready(), true);
  h.instance.beginMatchSessionTeardown();
  assert.equal(ready(), false);
});

test("rapid actions keep one journal and retain both predecessors while authentication is pending", async () => {
  /** @type {PromiseWithResolvers<string>} */
  const token = deferred();
  const h = harness({ token: () => token.promise });
  h.send();
  h.send("z", "base-fen");
  h.send("third", "third-fen");
  assert.equal(h.calls.length, 0);
  assert.equal(
    required(h.live().board.own).flatMovesString,
    "first-second-z-third",
  );
  const stored = storedObject(
    JSON.parse(required(h.records.get(moveDeliveryStorageKey(scope)))),
  );
  assert.ok(Array.isArray(stored.pending));
  /** @type {unknown[]} */
  const pendingMoves = stored.pending;
  assert.deepEqual(
    pendingMoves.map((entry) => storedObject(entry).moveFen),
    ["second", "z", "third"],
  );
  required(token.resolve)("login-token");
  await settle();
  assert.equal(h.calls.length, 2);
  assert.deepEqual(
    h.calls.map(({ request }) => moveBatchHistory(request)),
    ["first-second", "first-second-z"],
  );
  h.acknowledge(1);
  await settle();
  assert.equal(h.calls.length, 3);
  assert.equal(
    moveBatchHistory(required(h.calls[2]).request),
    "first-second-z-third",
  );
  h.acknowledge(2);
  h.acknowledge(0);
  await settle();
  assert.equal(h.records.has(moveDeliveryStorageKey(scope)), false);
  assert.equal(required(h.live().board.own).fen, "third-fen");
  assert.deepEqual(h.bindings, ["login", "login", "login"]);
  assert.equal(h.reconnects.length, 0);
});

test("navigation keeps accepted delivery alive without changing the newly displayed match", async () => {
  const h = harness();
  h.send();
  await settle();
  const otherMatch = canonicalMatch({ fen: "other", flatMovesString: "other" });
  h.replaceSession(otherGame, otherMatch);
  h.acknowledge(0);
  await settle();
  assert.equal(h.records.has(moveDeliveryStorageKey(scope)), false);
  assert.equal(required(h.live().board.own), otherMatch);
  assert.equal(h.reconnects.length, 0);
});

const detachedBase = manaTurn(4).hostMatch;
const { hostMatch: detachedActor, guestMatch: detachedOpponent } = manaTurn(3);

/**
 * @param {import("node:test").TestContext} t
 * @param {typeof import("../src/services/matchSyncApi.ts").readMatchSyncViaApi} readMatchSyncViaApi
 */
function detachedMove(t, readMatchSyncViaApi) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const read = t.mock.fn();
  const h = harness({
    seed: detachedBase,
    reads: {
      readMatchSnapshotViaApi: async (request) => {
        read();
        return { ok: true, ...request, match: null };
      },
      readMatchSyncViaApi,
    },
  });
  const delivery = h.writes.journals.open(scope, detachedBase);
  t.after(() => delivery.pause());
  delivery.suspend();
  h.send(
    required(detachedActor.flatMovesString.split("-").at(-1)),
    detachedActor.fen,
  );
  const flushed = delivery.flush().then(
    () => "delivered",
    (error) => error.message,
  );
  assert.throws(
    () => delivery.reconcile({ ...detachedBase, fen: "other" }),
    /baseline-conflict/,
  );
  delivery.resume();
  const original = h.live().context;
  h.activate({ ...original, matchId: scope.inviteId + "2" });
  return { ...h, delivery, flushed, original, read };
}

for (const status of [403, 404, 409]) {
  test(`a detached match returning ${status} stops polling and keeps queued moves for readmission`, async (t) => {
    const reason =
      status === 404 ? "invite-not-found" : "move-snapshot-unavailable";
    let checks = 0;
    const h = detachedMove(t, async (inviteId, matchId, provider, options) => {
      assert.equal(inviteId, scope.inviteId);
      assert.equal(matchId, scope.matchId);
      assert.equal(await required(provider)(false), "login-token");
      assert.equal(options?.signal?.aborted, false);
      if (++checks === 1) throw new MatchSyncApiError("http-503", 503);
      throw new MatchSyncApiError(`http-${status}`, status);
    });
    const { delivery, flushed, original } = h;
    const other = h.live().context;
    const key = moveDeliveryStorageKey(scope);
    const stored = required(h.records.get(key));
    t.mock.timers.tick(15_000);
    await settle();
    assert.equal(checks, 1);
    t.mock.timers.tick(15_000);
    await settle();
    assert.equal(checks, 2);
    h.writes.journals.refresh();
    t.mock.timers.tick(60_000);
    await settle();
    assert.equal(h.read.mock.callCount(), 2);
    assert.equal(await flushed, reason);
    await assert.rejects(delivery.flush(), { code: reason });
    assert.equal(h.records.get(key), stored);
    assert.equal(h.live().context, other);
    assert.deepEqual(h.reconnects, []);
    assert.equal(h.calls.length, 0);
    h.activate(original);
    delivery.reconcile(detachedBase);
    delivery.resume();
    await settle();
    assert.equal(
      moveBatchHistory(required(h.calls[0]).request),
      detachedActor.flatMovesString,
    );
    h.acknowledge(0);
    await delivery.flush();
    assert.equal(h.records.has(key), false);
  });
}

/** @returns {import("@mons/shared/match-sync").ReadMatchSyncResponse} */
function detachedSnapshot(complete = true) {
  return {
    ok: true,
    snapshot: {
      inviteId: scope.inviteId,
      matchId: scope.matchId,
      revision: 2,
      hostPlayerId: "opponent",
      hostMatch: detachedOpponent,
      guestPlayerId: scope.playerId,
      guestMatch: complete ? detachedActor : null,
    },
  };
}

test("a temporary gap in a detached match can recover on the next read", async (t) => {
  let reads = 0;
  const h = detachedMove(t, async () => detachedSnapshot(++reads === 2));
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(15_000);
    await settle();
  }
  assert.equal(await h.flushed, "delivered");
  assert.equal(h.records.size, 0);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.reconnects, []);
});

test("incomplete detached snapshots stop after three reads without losing the move", async (t) => {
  const readPair = t.mock.fn(async () => detachedSnapshot(false));
  const h = detachedMove(t, readPair);
  const key = moveDeliveryStorageKey(scope);
  const stored = required(h.records.get(key));
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(15_000);
    await settle();
  }
  h.writes.journals.refresh();
  await settle();
  assert.equal(h.read.mock.callCount(), 1);
  assert.equal(readPair.mock.callCount(), 3);
  assert.equal(await h.flushed, "move-snapshot-unavailable");
  await assert.rejects(h.delivery.flush(), {
    code: "move-snapshot-unavailable",
  });
  assert.equal(h.records.get(key), stored);
  assert.equal(h.delivery.isConflicted, false);
  assert.deepEqual(h.reconnects, []);
});

for (const error of [
  new MatchSyncApiError("http-429", 429, 60_000),
  new SessionApiError("unavailable", "rate limited", 429, 60_000),
]) {
  test(`detached reads respect ${error.name} Retry-After across wakes`, async (t) => {
    let attempts = 0;
    const h = detachedMove(t, async () => {
      if (++attempts === 1) throw error;
      return detachedSnapshot();
    });
    t.mock.timers.tick(1_000);
    h.writes.journals.refresh();
    await settle();
    assert.equal(attempts, 1);
    t.mock.timers.tick(1_000);
    h.writes.journals.refresh();
    await settle();
    t.mock.timers.tick(58_999);
    await settle();
    assert.equal(h.read.mock.callCount(), 1);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(attempts, 2);
    assert.equal(await h.flushed, "delivered");
  });
}

test("returning to a game cancels a detached check and ignores a late 404", async (t) => {
  const missing = deferred();
  let aborted = false;
  const h = detachedMove(t, async (_inviteId, _matchId, _provider, options) => {
    options?.signal?.addEventListener("abort", () => {
      aborted = true;
    });
    await missing.promise;
    throw new MatchSyncApiError("http-404", 404);
  });
  t.mock.timers.tick(15_000);
  await settle();
  h.delivery.suspend();
  h.activate(h.original);
  h.delivery.reconcile(detachedBase);
  h.delivery.resume();
  missing.resolve();
  await settle();
  assert.ok(aborted);
  h.acknowledge(0);
  assert.equal(await h.flushed, "delivered");
  assert.equal(h.records.size, 0);
});

test("auth change cancels dispatch and retains the original UID journal for safe resume", async () => {
  /** @type {PromiseWithResolvers<string>} */
  const token = deferred();
  const h = harness({ token: () => token.promise });
  const unsubscribe = h.instance.subscribeToAuthChanges(() => {});
  h.send();
  h.sessionAuth.emit(user("other", async () => "other-token"));
  required(token.resolve)("old-token");
  await settle();
  assert.equal(h.calls.length, 0);
  assert.ok(h.records.has(moveDeliveryStorageKey(scope)));
  h.sessionAuth.emit(
    createTestSessionUser("login", {
      generation: "replacement",
      getIdToken: async () => "replacement-token",
    }),
  );
  await settle();
  assert.equal(h.calls.length, 1);
  assert.equal(required(h.calls[0]).bearer, "replacement-token");
  h.acknowledge(0);
  await settle();
  assert.equal(h.records.has(moveDeliveryStorageKey(scope)), false);
  unsubscribe();
});

test("the wrong authenticated account cannot enqueue into the prior board", async () => {
  const h = harness();
  h.sessionAuth.emit(user("other"));
  assert.equal(h.matchClient.canSendMove(scope.matchId), false);
  h.send();
  await settle();
  assert.equal(required(h.live().board.own).fen, initialMatch.fen);
  assert.equal(h.records.size, 0);
  assert.equal(h.calls.length, 0);
});

/** @param {test.TestContext} t @param {ReturnType<typeof harness>} h @param {boolean} sameInvite */
function expectEndDelivery(t, h, sameInvite) {
  const submit = t.mock.method(h.services, "endRematchViaApi");
  t.mock.method(console, "error", (/** @type {unknown[]} */ ...args) =>
    h.errors.push(args),
  );
  t.after(async () => {
    assert.equal(submit.mock.callCount(), 1);
    await required(submit.mock.calls[0]?.result);
    assert.equal(h.writes.pendingEnd(scope.loginUid, scope.inviteId), null);
    assert.deepEqual(h.errors, []);
    assert.equal(h.endIndicators, sameInvite ? 1 : 0);
    assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), sameInvite);
  });
}

for (const [method, kind] of /** @type {const} */ ([
  ["surrender", "surrender"],
  ["startTimer", "timer"],
  ["claimVictoryByTimer", "claim"],
  ["sendEndMatchIndicator", "end"],
  ["sendRematchProposal", "rematch"],
])) {
  test(`${kind} waits until accepted moves are confirmed`, async (t) => {
    const h = harness();
    if (kind === "end") expectEndDelivery(t, h, true);
    h.send();
    const result = h.matchClient[method]();
    if (kind === "end") {
      assert.equal(result, true);
      assert.ok(h.records.has(rematchEndDeliveryStorageKey(scope)));
    }
    if (kind === "surrender")
      assert.equal(required(h.live().board.own).status, "surrendered");
    await settle();
    assert.equal(h.calls.length, 1);
    assert.equal(h.terminal.length, 0);
    if (kind === "end") assert.equal(h.endIndicators, 0);
    h.acknowledge(0);
    await settle();
    assert.equal(h.terminal.length, 1);
    assert.equal(required(h.terminal[0]).kind, kind);
    if (result instanceof Promise) await result;
    if (kind === "end")
      assert.equal(h.records.has(rematchEndDeliveryStorageKey(scope)), false);
    if (kind === "surrender")
      assert.equal(required(h.live().board.own).status, "surrendered");
  });
}

test("match completion waits for the final move and refreshes navigation without settlement writes", async (t) => {
  const h = harness();
  h.instance["player"]["actorUid"] = scope.playerId;
  const navigation = t.mock.fn();
  h.onNavigationRefresh(navigation);
  h.send();
  assert.equal(h.live().board.resultPendingOrApplied, false);
  const done = h.matchClient.finishMatch();
  assert.equal(h.live().board.resultPendingOrApplied, true);
  await settle();
  assert.equal(navigation.mock.callCount(), 0);
  assert.equal(h.terminal.length, 0);
  h.acknowledge(0);
  await done;
  assert.equal(h.records.size, 0);
  assert.equal(navigation.mock.callCount(), 1);
  assert.deepEqual(h.terminal, []);
});

for (const result of ["surrender", "timeout", "score", "ongoing"]) {
  test(`initial match sync tracks only completed games without replaying writes (${result})`, async (t) => {
    const h = inviteSession();
    t.after(() => {
      h.instance.detachFromMatchSession();
      h.instance.detachFromProfileSession();
    });
    const tracked = h.trackWagerEnd(t);
    const finish = t.mock.method(h.matchClient, "finishMatch");
    const pair = canonicalScoreMatchPair({ completed: result === "score" });
    if (result === "surrender") pair.guestMatch.status = "surrendered";
    if (result === "timeout") pair.hostMatch.timer = { state: "finished" };
    h.setBootstrapMatch((original) => ({ ...original, ...pair }));
    await h.connect();
    const { options } = required(h.events.matches[0]);
    const initial = required(options.initialSnapshot);
    options.onSnapshot(initial);
    h.instance.detachFromProfileSession();
    options.onSnapshot({
      ...initial,
      revision: initial.revision + 1,
      guestMatch: canonicalMatch({ color: "black", status: "surrendered" }),
    });
    assert.deepEqual(
      tracked.mock.calls.map(({ arguments: [context] }) => context),
      result === "ongoing" ? [] : [h.context()],
    );
    assert.equal(finish.mock.callCount(), 0);
    assert.deepEqual(h.events.errors, []);
  });
}

function hostTimerSession() {
  const h = inviteSession();
  const playing = canonicalScoreMatchPair({ completed: false });
  h.setBootstrapMatch((original) => ({ ...original, ...playing }));
  const won = structuredClone(playing);
  won.hostMatch.timer = { state: "finished" };
  return { ...h, playing, won };
}

for (const arrival of ["before", "after", "partial"]) {
  test(`a successful claim uses the original match channel for its final board (${arrival})`, async (t) => {
    const h = hostTimerSession();
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    const channel = required(h.events.matches[0]);
    const { options } = channel;
    const initial = required(options.initialSnapshot);
    const ended = {
      ...initial,
      revision: initial.revision + 2,
      ...h.won,
    };
    const gate = deferred();
    h.services.claimMatchVictoryByTimerViaApi = async () => {
      await gate.promise;
      return { ok: true };
    };
    const claim = h.matchClient.claimVictoryByTimer();
    await settle();
    if (arrival === "before") options.onSnapshot(ended);
    if (arrival === "partial")
      options.onSnapshot({
        ...ended,
        revision: initial.revision + 1,
        guestMatch: null,
      });
    const updates = h.events.updates.length;
    gate.resolve();
    assert.deepEqual(await claim, { ok: true });
    assert.equal(channel.refreshes, arrival === "after" ? 1 : 0);
    if (arrival === "after") {
      options.onSnapshot({ ...initial, revision: initial.revision + 1 });
      assert.equal(options.needsBoardRepair?.(), true);
      assert.equal(h.events.updates.length, updates);
    }
    assert.equal(h.matchClient.surrender(), false);
    assert.equal(h.events.surrenders.length, 0);
    assert.equal(h.matchClient.canSendMove(initial.matchId), false);
    options.onSnapshot(ended);
    options.onSnapshot(ended);
    assert.equal(options.needsBoardRepair?.(), false);
    assert.equal(
      h.events.updates.length,
      updates + (arrival === "before" ? 0 : 1),
    );
  });
}

for (const stage of [
  "initial token",
  "401 refresh",
  "late 401",
  "sent",
  "superseded retry",
]) {
  test(`a new claim after reconnect shares only a request that can still succeed (${stage})`, async (t) => {
    const h = inviteSession();
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    h.services.claimMatchVictoryByTimerViaApi =
      gameplayApi.claimMatchVictoryByTimerViaApi;
    const gate = deferred();
    let waiting = false;
    const hold = () => {
      waiting = true;
      return gate.promise;
    };
    t.mock.method(
      required(h.sessionAuth.currentUser),
      "getIdToken",
      async (refresh = false) => {
        if (
          !waiting &&
          (stage === "initial token" || (stage === "401 refresh" && refresh))
        )
          await hold();
        return "login-token";
      },
    );
    const fetcher = t.mock.method(globalThis, "fetch", async () =>
      Response.json({ ok: true }),
    );
    if (stage !== "initial token") {
      fetcher.mock.mockImplementationOnce(async () => {
        if (stage !== "401 refresh") await hold();
        return stage === "sent"
          ? Response.json({ ok: true })
          : new Response(null, { status: 401 });
      });
    }
    const first = h.matchClient.claimVictoryByTimer();
    await settle();
    assert.equal(waiting, true);
    assert.equal(fetcher.mock.callCount(), stage === "initial token" ? 0 : 1);
    await h.connect();
    const second = h.matchClient.claimVictoryByTimer();
    await settle();
    assert.equal(fetcher.mock.callCount(), 1);
    if (stage === "superseded retry") await h.connect();
    gate.resolve();
    const accepted = async (/** @type {typeof first} */ promise) =>
      assert.deepEqual(await promise, { ok: true });
    await Promise.all([
      stage === "sent"
        ? accepted(first)
        : assert.rejects(first, /request-aborted/),
      stage === "superseded retry"
        ? assert.rejects(second, /request-aborted/)
        : accepted(second),
    ]);
    assert.equal(
      fetcher.mock.callCount(),
      stage === "401 refresh" || stage === "late 401" ? 2 : 1,
    );
    assert.equal(
      h.matchClient.isAwaitingMatchResult(),
      stage !== "superseded retry",
    );
    assert.equal(required(h.events.matches[0]).refreshes, 0);
    assert.equal(
      required(h.events.matches.at(-1)).refreshes,
      stage === "superseded retry" ? 0 : 1,
    );
  });
}

for (const lost of [false, true]) {
  test(`a sent claim follows repeated reconnects without resubmission (${lost ? "lost reply" : "success"})`, async (t) => {
    const h = hostTimerSession();
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    const initial = required(
      required(h.events.matches[0]).options.initialSnapshot,
    );
    const ended = {
      ...initial,
      revision: initial.revision + 1,
      ...h.won,
    };
    const services = h.services;
    const gate = deferred();
    const send = t.mock.fn(async () => {
      await gate.promise;
      if (lost) throw new Error("lost-claim");
      return { ok: /** @type {const} */ (true) };
    });
    services.claimMatchVictoryByTimerViaApi = (_request, _token, options) => {
      options?.assertCanSend?.();
      return send();
    };
    services.readMatchSyncViaApi = async () => ({ ok: true, snapshot: ended });
    const claim = h.matchClient.claimVictoryByTimer();
    await settle();
    assert.equal(send.mock.callCount(), 1);
    await h.connect();
    await h.connect();
    const channel = required(h.events.matches.at(-1));
    assert.equal(h.matchClient.isAwaitingMatchResult(), false);
    const retry = h.matchClient.claimVictoryByTimer();
    const settled = t.mock.fn();
    void retry.then(settled, settled);
    await settle();
    assert.equal(send.mock.callCount(), 1);
    assert.equal(settled.mock.callCount(), 0);
    assert.equal(channel.refreshes, 0);
    gate.resolve();
    if (lost) {
      await Promise.all(
        [claim, retry].map((result) => assert.rejects(result, /lost-claim/)),
      );
      assert.equal(h.currentMatch()?.timer.state, "finished");
    } else {
      assert.deepEqual(await Promise.all([claim, retry]), [
        { ok: true },
        { ok: true },
      ]);
      assert.equal(h.matchClient.isAwaitingMatchResult(), true);
      assert.deepEqual(await h.matchClient.claimVictoryByTimer(), {
        ok: false,
      });
      assert.equal(h.matchClient.surrender(), false);
      channel.options.onSnapshot(ended);
    }
    assert.deepEqual(
      h.events.matches.map(({ refreshes }) => refreshes),
      [0, 0, lost ? 0 : 1],
    );
    assert.equal(h.matchClient.isAwaitingMatchResult(), false);
    assert.equal(send.mock.callCount(), 1);
  });
}

for (const spectator of [false, true]) {
  test(`a ${spectator ? "spectator" : "player"} reconnect keeps the round and retires the previous transport`, async (t) => {
    const h = inviteSession({
      initial: inviteResponse(
        inviteSnapshot(),
        spectator ? { role: "watch", actorUid: null } : {},
      ),
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    const first = required(h.live());
    const guard = h.instance.createSessionGuard();
    const round = first.round();
    const original = required(h.events.matches[0]);
    const initial = required(original.options.initialSnapshot);
    const observers = h.counters.get("connectionObservers");
    const { resetEvents, resetWagers } = h.observeResets(t);
    const latest = { ...initial, revision: initial.revision + 1 };
    original.options.onSnapshot(latest);
    const confirmed = required(first.board.progress);
    await h.connect();
    const second = required(h.live());
    assert.notEqual(second.transport, first.transport);
    assert.notEqual(second.context.contextId, first.context.contextId);
    assert.equal(first.transport.isActive(), false);
    assert.equal(second.round(), round);
    assert.equal(round.currentBoard(), second.board);
    assert.equal(second.board.progress, confirmed);
    assert.equal(guard(), true);
    assert.equal(original.stops, 1);
    assert.equal(h.counters.get("connectionObservers"), observers);
    assert.equal(resetEvents.mock.callCount(), 0);
    assert.equal(resetWagers.mock.callCount(), 0);
    const next = { ...latest, revision: latest.revision + 1 };
    const deliveries = h.events.updates.length;
    original.options.onSnapshot(next);
    assert.equal(h.events.updates.length, deliveries);
    assert.equal(second.board.progress, confirmed);
    required(h.events.matches.at(-1)).options.onSnapshot(next);
    assert.equal(h.events.updates.length, deliveries + 1);
    assert.equal(second.board.progress?.revision, next.revision);
    h.instance.detachFromMatchSession();
    assert.equal(round.currentBoard(), null);
    assert.equal(guard(), false);
    assert.equal(h.counters.get("connectionObservers"), 0);
  });
}

test("navigation during transport disposal cancels the reconnect before attaching the old round", async (t) => {
  const h = inviteSession();
  t.after(() => h.instance.detachFromMatchSession());
  await h.connect();
  const first = required(h.live());
  const round = first.round();
  const channel = required(h.events.matches[0]);
  const stop = channel.stop.bind(channel);
  channel.stop = () => {
    stop();
    h.instance.detachFromMatchSession();
  };
  await h.connect();
  assert.equal(h.context(), null);
  assert.equal(h.events.matches.length, 1);
  assert.equal(channel.stops, 1);
  assert.equal(round.currentBoard(), null);
  assert.equal(h.counters.get("connectionObservers"), 0);
  await h.connect();
  assert.notEqual(required(h.live()).round(), round);
});

for (const change of ["actor", "round", "session", "navigation"]) {
  test(`sent timer commands stay with their original board after a change in ${change}`, async (t) => {
    const h = inviteSession();
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    const round = required(h.live()).round();
    const guard = h.instance.createSessionGuard();
    const gate = deferred();
    h.services.startMatchTimerViaApi = async () => {
      await gate.promise;
      return {
        ok: true,
        timer: { state: "running", turnNumber: 2, deadlineAtMs: 90_000 },
        duration: MATCH_TIMER_DURATION_MS,
      };
    };
    h.services.claimMatchVictoryByTimerViaApi = async (
      _request,
      _token,
      options,
    ) => {
      options?.assertCanSend?.();
      await gate.promise;
      return { ok: true };
    };
    const start = h.matchClient.startTimer();
    const claim = h.matchClient.claimVictoryByTimer();
    await settle();
    if (change === "actor")
      h.setResponse(
        inviteResponse(inviteSnapshot(), { role: "guest", actorUid: "guest" }),
      );
    if (change === "round")
      h.setResponse(
        inviteResponse(
          inviteSnapshot({
            revision: 2,
            ...approvedRematches({ inviteId: "invite", matchId: "invite1" }),
          }),
        ),
      );
    if (change === "session")
      h.authChange({ uid: "login", generation: "replacement" });
    if (change === "navigation") h.instance.detachFromMatchSession();
    await h.connect();
    assert.notEqual(required(h.live()).round(), round);
    assert.equal(round.currentBoard(), null);
    assert.equal(guard(), false);
    gate.resolve();
    await claim;
    assert.deepEqual(await start, { ok: false });
    assert.equal(h.currentMatch()?.timer.state, "idle");
    assert.equal(h.matchClient.isAwaitingMatchResult(), false);
    assert.equal(required(h.events.matches.at(-1)).refreshes, 0);
  });
}

for (const readBeforeConnect of [false, true]) {
  test(`a replacement login invalidates session guards when the board was ${readBeforeConnect ? "read" : "untouched"} before reconnect`, async (t) => {
    const h = inviteSession();
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    const guard = h.instance.createSessionGuard();
    h.authChange({ uid: "login", generation: "replacement" });
    if (readBeforeConnect) {
      assert.equal(h.matchClient.isAwaitingMatchResult(), false);
      assert.equal(required(h.board()).progress, null);
    }
    const { resetEvents, resetWagers } = h.observeResets(t);
    await h.connect();
    assert.equal(guard(), false);
    assert.equal(resetWagers.mock.callCount(), 1);
    assert.equal(resetEvents.mock.callCount(), 1);
    const current = h.instance.createSessionGuard();
    await h.connect();
    assert.equal(current(), true);
    assert.equal(resetWagers.mock.callCount(), 1);
    assert.equal(resetEvents.mock.callCount(), 1);
  });
}

for (const state of ["in flight", "acknowledged", "superseded"]) {
  test(`a same-login replacement tracks the session that submitted the claim (${state})`, async (t) => {
    const h = inviteSession();
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    const gate = deferred();
    h.services.claimMatchVictoryByTimerViaApi = async (
      _request,
      _token,
      options,
    ) => {
      options?.assertCanSend?.();
      await gate.promise;
      return { ok: true };
    };
    const replace = () =>
      h.authChange({ uid: "login", generation: "replacement" });
    if (state !== "superseded") replace();
    const claim = h.matchClient.claimVictoryByTimer();
    await settle();
    if (state === "in flight") await h.connect();
    gate.resolve();
    await claim;
    assert.equal(h.matchClient.isAwaitingMatchResult(), true);
    if (state === "superseded") replace();
    await h.connect();
    assert.equal(h.matchClient.isAwaitingMatchResult(), state !== "superseded");
  });
}

for (const resolution of ["replay", "readmission"]) {
  test(`a stalled claim keeps the displayed board read-only after login replacement until ${resolution}`, async (t) => {
    const h = hostTimerSession();
    t.after(() => h.instance.detachFromMatchSession());
    t.after(h.instance.subscribeToAuthChanges(() => {}));
    await h.connect();
    const channel = required(h.events.matches[0]);
    const { options } = channel;
    const initial = required(options.initialSnapshot);
    const retryRepair = t.mock.fn(() => options.onRepairStalled?.(false));
    Object.assign(channel, { retryRepair });
    h.services.claimMatchVictoryByTimerViaApi = async () => ({
      ok: true,
    });
    assert.deepEqual(await h.matchClient.claimVictoryByTimer(), { ok: true });
    required(options.onRepairStalled)(true);

    h.authChange({ uid: "login", generation: "next" });
    assert.equal(h.matchClient.isAwaitingMatchResult(), true);
    assert.equal(options.needsBoardRepair?.(), true);
    assert.equal(h.matchClient.canSendMove(initial.matchId), false);
    assert.equal(h.matchClient.surrender(), false);
    h.matchClient.retryMatchResult();
    assert.equal(retryRepair.mock.callCount(), 1);
    const updates = h.events.updates.length;
    options.onSnapshot({ ...initial, revision: initial.revision + 1 });
    assert.equal(h.events.updates.length, updates);
    assert.equal(options.needsBoardRepair?.(), true);
    if (resolution === "replay") {
      options.onSnapshot({
        ...initial,
        revision: initial.revision + 2,
        ...h.won,
      });
      assert.equal(options.needsBoardRepair?.(), false);
      assert.equal(h.matchClient.canSendMove(initial.matchId), false);
    } else {
      h.setResponse(
        inviteResponse(inviteSnapshot({ revision: initial.revision + 1 })),
      );
      await h.connect();
      assert.equal(h.matchClient.canSendMove(initial.matchId), true);
    }
    assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  });
}

test("an acknowledged claim remains pending across a same-round reconnect until replay accepts the result", async (t) => {
  const h = hostTimerSession();
  t.after(() => h.instance.detachFromMatchSession());
  await h.connect();
  const services = h.services;
  services.claimMatchVictoryByTimerViaApi = async () => ({ ok: true });
  const original = required(h.events.matches.at(-1));
  const initial = required(original.options.initialSnapshot);
  const ended = {
    ...initial,
    revision: initial.revision + 1,
    ...h.won,
  };
  services.didReceiveMatchUpdates = ({ snapshot }) =>
    snapshot.revision > ended.revision;
  await h.matchClient.claimVictoryByTimer();
  assert.equal(original.refreshes, 1);
  original.options.onSnapshot(ended);
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  await h.connect();
  const replacement = required(h.events.matches.at(-1));
  assert.notEqual(replacement, original);
  const fresh = { ...ended, revision: ended.revision + 1 };
  original.options.onSnapshot(fresh);
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  replacement.options.onSnapshot(ended);
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  replacement.options.onSnapshot(fresh);
  assert.equal(h.matchClient.isAwaitingMatchResult(), false);
});

test("a partial update waits for a complete revision before tracking match completion", async (t) => {
  const h = hostTimerSession();
  t.after(() => h.instance.detachFromMatchSession());
  await h.connect();
  const track = h.trackWagerEnd(t);
  const { options } = required(h.events.matches[0]);
  const initial = required(options.initialSnapshot);
  const ended = {
    ...initial,
    revision: initial.revision + 2,
    ...h.won,
  };
  options.onSnapshot({
    ...ended,
    revision: initial.revision + 1,
    guestMatch: null,
  });
  assert.equal(track.mock.callCount(), 0);
  options.onSnapshot(ended);
  options.onSnapshot(ended);
  assert.equal(track.mock.callCount(), 1);
});

for (const missing of ["host", "guest"]) {
  for (const evidence of ["timer", "surrender", "conflict", "ongoing"]) {
    test(`a lost claim with a missing ${missing} requests repair only for unambiguous terminal evidence (${evidence})`, async (t) => {
      const h = hostTimerSession();
      t.after(() => h.instance.detachFromMatchSession());
      await h.connect();
      const channel = required(h.events.matches[0]);
      const initial = required(channel.options.initialSnapshot);
      const services = h.services;
      const cancel = t.mock.fn();
      h.trackWagerEnd(t, () => cancel);
      services.claimMatchVictoryByTimerViaApi = async () => {
        throw new Error("lost-claim");
      };
      const terminal = canonicalMatch({
        ...(missing === "host" ? h.playing.guestMatch : h.playing.hostMatch),
        timer: {
          state:
            evidence === "timer" || evidence === "conflict"
              ? "finished"
              : "idle",
        },
        status:
          evidence === "surrender" || evidence === "conflict"
            ? "surrendered"
            : "active",
      });
      const snapshot = {
        ...initial,
        revision: initial.revision + 1,
        hostMatch: missing === "host" ? null : terminal,
        guestMatch: missing === "guest" ? null : terminal,
      };
      services.readMatchSyncViaApi = async () => ({ ok: true, snapshot });
      await assert.rejects(h.matchClient.claimVictoryByTimer(), /lost-claim/);
      const shouldRepair = evidence === "timer" || evidence === "surrender";
      assert.equal(h.matchClient.isAwaitingMatchResult(), shouldRepair);
      assert.equal(
        required(h.board()).snapshot,
        shouldRepair ? snapshot : initial,
      );
      assert.equal(cancel.mock.callCount(), 0);
    });
  }
}

for (const outcome of ["win", "conflict", "different opponent"]) {
  test(`timer claim recovery without a pending wager only applies a verified result to its original board (${outcome})`, async (t) => {
    const h = hostTimerSession();
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    const services = h.services;
    h.trackWagerEnd(t, () => undefined);
    services.claimMatchVictoryByTimerViaApi = async () => {
      throw new Error("lost-claim");
    };
    const gate = deferred();
    const initial = required(
      required(h.events.matches[0]).options.initialSnapshot,
    );
    const read = t.mock.fn(async () => {
      await gate.promise;
      if (outcome === "conflict") h.won.hostMatch.status = "surrendered";
      return {
        ok: /** @type {const} */ (true),
        snapshot: {
          ...initial,
          ...h.won,
          revision: initial.revision + 1,
          guestPlayerId:
            outcome === "different opponent"
              ? "another"
              : initial.guestPlayerId,
        },
      };
    });
    services.readMatchSyncViaApi = read;
    const claim = h.matchClient.claimVictoryByTimer();
    await settle();
    assert.equal(read.mock.callCount(), 1);
    const before = h.events.updates.length;
    gate.resolve();
    await assert.rejects(claim, /lost-claim/);
    assert.equal(h.events.updates.length, before + (outcome === "win" ? 1 : 0));
    assert.equal(
      h.currentMatch()?.timer.state,
      outcome === "win" ? "finished" : "idle",
    );
  });
}

for (const outcome of [
  "finished",
  "partial",
  "ongoing",
  "stale",
  "same revision",
  "swapped",
  "session",
  "navigation",
]) {
  test(`a claim recovery read crossing reconnect requests a fresh result on the eligible board (${outcome})`, async (t) => {
    const h = hostTimerSession();
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    const services = h.services;
    const initial = required(
      required(h.events.matches[0]).options.initialSnapshot,
    );
    const ended = {
      ...initial,
      ...h.won,
      revision: initial.revision + 1,
    };
    const gate = deferred();
    const send = t.mock.fn(async () => {
      throw new Error("lost-claim");
    });
    services.claimMatchVictoryByTimerViaApi = (_request, _token, options) => {
      options?.assertCanSend?.();
      return send();
    };
    const read = t.mock.fn(async () => {
      await gate.promise;
      return {
        ok: /** @type {const} */ (true),
        snapshot: {
          ...ended,
          ...(outcome === "partial" && { guestMatch: null }),
          ...(outcome === "ongoing" && h.playing),
          ...(outcome === "swapped" && {
            hostPlayerId: initial.guestPlayerId ?? "",
            guestPlayerId: initial.hostPlayerId,
          }),
        },
      };
    });
    services.readMatchSyncViaApi = read;
    const claim = h.matchClient.claimVictoryByTimer();
    await settle();
    assert.equal(read.mock.callCount(), 1);
    await h.connect();
    if (outcome === "session")
      h.authChange({ uid: "login", generation: "new" });
    if (outcome === "navigation") h.instance.detachFromMatchSession();
    await h.connect();
    const channel = required(h.events.matches.at(-1));
    if (outcome === "stale" || outcome === "same revision")
      channel.options.onSnapshot({
        ...initial,
        revision: ended.revision + (outcome === "stale" ? 1 : 0),
      });
    const results = [claim];
    if (outcome === "finished") {
      results.push(h.matchClient.claimVictoryByTimer());
      await settle();
    }
    const updates = h.events.updates.length;
    gate.resolve();
    await Promise.all(
      results.map((result) => assert.rejects(result, /lost-claim/)),
    );
    const shouldRepair = outcome === "finished" || outcome === "partial";
    assert.equal(send.mock.callCount(), 1);
    assert.equal(h.events.updates.length, updates);
    assert.equal(h.currentMatch()?.timer.state, "idle");
    assert.deepEqual(
      h.events.matches.map(({ refreshes }) => refreshes),
      [0, 0, shouldRepair ? 1 : 0],
    );
    assert.equal(h.matchClient.isAwaitingMatchResult(), shouldRepair);
    if (shouldRepair) {
      channel.options.onSnapshot(
        outcome === "partial"
          ? { ...ended, revision: ended.revision + 1 }
          : ended,
      );
      assert.equal(h.currentMatch()?.timer.state, "finished");
      assert.equal(h.matchClient.isAwaitingMatchResult(), false);
    }
  });
}

for (const action of ["surrender", "timer claim"]) {
  for (const answer of [
    "ongoing",
    "ongoing as guest",
    ...(action === "surrender" ? ["before confirmed moves"] : []),
    "missing",
    "different opponent",
    "finished",
  ]) {
    test(`a detached ${action} cancels only a verified rejection (${answer})`, async (t) => {
      const gate = deferred();
      const behind = answer === "before confirmed moves";
      const pair = behind
        ? manaTurn(3)
        : canonicalScoreMatchPair({ completed: false });
      const guest = answer === "ongoing as guest";
      const opponent = answer === "different opponent" ? "another" : "opponent";
      const actor = behind
        ? manaTurn(1).hostMatch
        : guest
          ? pair.guestMatch
          : pair.hostMatch;
      if (answer === "finished") pair.hostMatch.status = "surrendered";
      const h = harness({
        seed: { ...actor, status: "active" },
        onTerminal: async () => {
          await gate.promise;
          throw new Error("unconfirmed-ending");
        },
        reads: {
          readMatchSyncViaApi: async (inviteId, matchId) => ({
            ok: true,
            snapshot: {
              inviteId,
              matchId,
              revision: 2,
              hostPlayerId: guest ? opponent : scope.playerId,
              guestPlayerId: guest ? scope.playerId : opponent,
              hostMatch: pair.hostMatch,
              guestMatch: answer === "missing" ? null : pair.guestMatch,
            },
          }),
        },
      });
      if (guest) h.activate({ ...h.live().context, role: "guest" });
      const cancel = t.mock.fn();
      const tracked = h.trackWagerEnd(t, () => cancel);
      if (action === "surrender") assert.equal(h.matchClient.surrender(), true);
      const result =
        action === "surrender"
          ? h.matchClient.finishMatch()
          : h.matchClient.claimVictoryByTimer();
      await settle();
      assert.equal(tracked.mock.callCount(), 1);
      assert.equal(tracked.mock.calls[0]?.arguments[0], h.live().context);
      assert.ok(tracked.mock.calls[0]?.arguments[1] instanceof Promise);
      if (action === "surrender")
        assert.equal(
          tracked.mock.calls[0]?.arguments[1],
          h.writes.surrender(scope)?.promise,
        );
      h.instance.detachFromMatchSession();
      assert.equal(cancel.mock.callCount(), 0);
      gate.resolve();
      if (answer === "finished" && action === "surrender") await result;
      else await assert.rejects(result, /unconfirmed-ending/);
      assert.equal(
        cancel.mock.callCount(),
        answer === "ongoing" || guest ? 1 : 0,
      );
    });
  }
}

for (const method of /** @type {const} */ ([
  "startTimer",
  "claimVictoryByTimer",
])) {
  for (const stage of ["auth", "moves", "before send"]) {
    test(`${method} stops if the match finishes during ${stage}`, async (t) => {
      const h = harness();
      const gate = deferred();
      if (stage === "auth")
        h.authClient.ensureAuthenticated = () => gate.promise;
      if (stage === "moves") h.send();
      const api =
        method === "startTimer"
          ? "startMatchTimerViaApi"
          : "claimMatchVictoryByTimerViaApi";
      if (stage === "before send")
        h.services[api] = async (_request, _token, options) => {
          await gate.promise;
          required(options?.assertCanSend)();
          return assert.fail("unexpected timer request");
        };
      t.after(() => h.instance.detachFromMatchSession());
      const command = h.matchClient[method]();
      await settle();
      h.live().board.confirmTimerClaim();
      gate.resolve();
      if (stage === "moves") h.acknowledge(0);
      if (stage === "auth") assert.deepEqual(await command, { ok: false });
      else await assert.rejects(command, /request-aborted/);
      assert.deepEqual(await h.matchClient[method](), { ok: false });
      assert.equal(h.matchClient.surrender(), false);
      assert.deepEqual(h.terminal, []);
    });
  }

  test(`${method} cannot follow an immediate switch into another invite`, async () => {
    const h = harness();
    const pending = h.matchClient[method]();
    h.activate({ ...h.live().context, ...otherGame, contextId: 5 });
    assert.deepEqual(await pending, { ok: false });
    assert.deepEqual(h.terminal, []);
    assert.deepEqual(h.reconnects, []);
  });

  for (const change of ["rematch", "readmission", "session"]) {
    test(`${method} drops its original request after ${change} during authentication`, async () => {
      const h = harness();
      const gate = deferred();
      h.authClient.ensureAuthenticated = () => gate.promise;
      const pending = h.matchClient[method]();
      if (change === "session") h.sessionAuth.emit(user(scope.loginUid));
      else
        h.activate({
          ...h.live().context,
          contextId: 5,
          ...(change === "rematch" && { matchId: scope.inviteId + "2" }),
        });
      gate.resolve();
      assert.deepEqual(await pending, { ok: false });
      assert.deepEqual(h.terminal, []);
    });
  }
}

for (const [method, api] of /** @type {const} */ ([
  ["startTimer", "startMatchTimerViaApi"],
  ["claimVictoryByTimer", "claimMatchVictoryByTimerViaApi"],
  ["sendRematchProposal", "proposeRematchViaApi"],
  ["surrender", "surrenderMatchViaApi"],
])) {
  for (const refresh of [false, true]) {
    test(`${method} respects a board switch while the ${refresh ? "401 refresh" : "initial token"} is pending`, async (t) => {
      const gate = deferred();
      const token = t.mock.fn(async (forceRefresh = false) => {
        if (forceRefresh === refresh) await gate.promise;
        return "login-token";
      });
      const readMatchSyncViaApi = t.mock.fn(async () =>
        assert.fail("unexpected reconciliation"),
      );
      const h = harness({ token, reads: { readMatchSyncViaApi } });
      const cancelEnd = t.mock.fn();
      h.trackWagerEnd(t, () => cancelEnd);
      t.mock.method(h.services, api, gameplayApi[api]);
      const { inviteId, matchId, playerId } = scope;
      const fetcher = t.mock.method(globalThis, "fetch", async () =>
        method === "surrender"
          ? Response.json({ ok: true, inviteId, matchId, actorUid: playerId })
          : Response.json(
              { ok: false, error: "invalid-argument" },
              { status: 400 },
            ),
      );
      if (refresh)
        fetcher.mock.mockImplementationOnce(
          async () => new Response(null, { status: 401 }),
        );
      const result = h.matchClient[method]();
      if (typeof result === "boolean") assert.equal(result, true);
      const done =
        method === "surrender" ? h.matchClient.finishMatch() : result;
      await settle();
      const sent = refresh ? 1 : 0;
      assert.equal(token.mock.callCount(), sent + 1);
      assert.equal(fetcher.mock.callCount(), sent);
      h.activate({ ...h.live().context, ...otherGame, contextId: 5 });
      gate.resolve();
      if (method === "surrender") {
        await done;
        assert.equal(fetcher.mock.callCount(), sent + 1);
        const [url, init] = required(fetcher.mock.calls[sent]).arguments;
        assert.equal(new URL(String(url)).pathname, "/matches/surrender");
        assert.equal(init?.method, "POST");
        assert.deepEqual(JSON.parse(String(init?.body)), {
          inviteId,
          matchId,
          playerId,
        });
        assert.equal(required(h.live().board.own).status, "active");
      } else {
        if (done instanceof Promise)
          await assert.rejects(done, {
            code: "aborted",
            message: "request-aborted",
          });
        else await settle();
        assert.equal(fetcher.mock.callCount(), sent);
      }
      assert.equal(
        cancelEnd.mock.callCount(),
        method === "claimVictoryByTimer" ? 1 : 0,
      );
      assert.equal(readMatchSyncViaApi.mock.callCount(), 0);
    });
  }
}

test("a stale proposal cannot block or submit a rematch on a replacement board", async () => {
  const h = harness();
  assert.equal(h.matchClient.sendRematchProposal(), true);
  h.activate({ ...h.live().context, ...otherGame, contextId: 5 });
  assert.equal(h.matchClient.sendRematchProposal(), true);
  await settle();
  assert.deepEqual(
    h.terminal.map(({ kind, request }) => [kind, request.inviteId]),
    [["rematch", otherGame.inviteId]],
  );
  assert.deepEqual(h.errors, []);
});

test("a late rematch receipt cannot unlock the replacement board's proposal", async () => {
  const first = deferred();
  const h = harness({
    onTerminal: async (_, request) => {
      if (request.inviteId === scope.inviteId) {
        await first.promise;
        return { ok: true };
      }
    },
  });
  assert.equal(h.matchClient.sendRematchProposal(), true);
  await settle();
  h.activate({ ...h.live().context, ...otherGame, contextId: 5 });
  assert.equal(h.matchClient.sendRematchProposal(), true);
  first.resolve();
  await settle();
  assert.equal(h.matchClient.getActiveMatchId(), otherGame.matchId);
  assert.equal(h.matchClient.sendRematchProposal(), false);
  assert.deepEqual(
    h.terminal.map(({ request }) => request.inviteId),
    [scope.inviteId, otherGame.inviteId],
  );
  assert.deepEqual(h.errors, []);
});

test("a surrender accepted immediately before a switch still finishes the original game", async (t) => {
  const h = harness();
  const tracked = h.trackWagerEnd(t, () => undefined);
  const original = h.live().context;
  const navigation = t.mock.fn();
  h.onNavigationRefresh(navigation);
  assert.equal(h.matchClient.surrender(), true);
  const done = h.matchClient.finishMatch();
  h.activate({ ...h.live().context, ...otherGame, contextId: 5 });
  await done;
  assert.deepEqual(
    tracked.mock.calls.map(({ arguments: [context] }) => context),
    [original],
  );
  assert.deepEqual(h.terminal, [
    {
      kind: "surrender",
      request: {
        inviteId: scope.inviteId,
        matchId: scope.matchId,
        playerId: scope.playerId,
      },
    },
  ]);
  assert.equal(required(h.live().board.own).status, "active");
  assert.equal(navigation.mock.callCount(), 0);
  assert.deepEqual(h.reconnects, []);
});

test("a disputed bootstrap cannot set the journal baseline on repair or reconnect", async (t) => {
  const h = inviteSession({
    initial: inviteResponse(inviteSnapshot(), {
      role: "guest",
      actorUid: "guest",
    }),
  });
  t.after(() => h.instance.detachFromMatchSession());
  const disputed = canonicalScoreMatchPair();
  const corrected = canonicalScoreMatchPair({ completed: false });
  disputed.guestMatch.status = corrected.guestMatch.status = "surrendered";
  const services = h.services;
  let pair = disputed;
  let revision = 1;
  h.setBootstrapMatch((original) => ({ ...original, ...pair, revision }));
  services.didReceiveMatchUpdates = ({ snapshot }) => {
    assert.deepEqual(snapshot.guestMatch, corrected.guestMatch);
    return true;
  };
  await h.connect();
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  assert.equal(h.events.deliveries.length, 0);
  const { options } = required(h.events.matches[0]);
  const repaired = {
    ...required(options.initialSnapshot),
    ...corrected,
    revision: ++revision,
  };
  options.onSnapshot(repaired);
  const delivery = required(h.events.deliveries[0]);
  const { fen, flatMovesString } = corrected.guestMatch;
  assert.deepEqual(delivery.latest, { fen, flatMovesString });
  assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  revision++;
  await h.connect();
  assert.deepEqual(delivery.latest, { fen, flatMovesString });
  pair = corrected;
  revision++;
  await h.connect();
  assert.equal(h.events.deliveries.length, 1);
  assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  assert.deepEqual(h.currentMatch(), corrected.guestMatch);
});

/** @param {test.TestContext} t @param {Parameters<typeof inviteSession>[0]} [options] */
function blackScoreSession(t, options = {}) {
  const playing = canonicalScoreMatchPair({
    hostColor: "black",
    completed: false,
  });
  const scored = canonicalScoreMatchPair({ hostColor: "black" });
  const disputed = structuredClone(scored);
  disputed.hostMatch.status = "surrendered";
  const h = inviteSession({
    initial: inviteResponse(inviteSnapshot({ hostColor: "black" })),
    submitMove: async () => new Promise(() => {}),
    readMatch: () => disputed.hostMatch,
    ...options,
  });
  t.after(() => {
    h.instance.detachFromMatchSession();
    h.instance.detachFromProfileSession();
  });
  const services = h.services;
  /** @type {Pick<import("@mons/shared/match-sync").MatchSyncSnapshot, "hostMatch" | "guestMatch" | "revision">} */
  let current = { ...playing, revision: 1 };
  h.setBootstrapMatch((original) => ({ ...original, ...current }));
  services.didReceiveMatchUpdates = ({ snapshot }) => {
    const game = getTrustedGameFromMatchPair(snapshot);
    return (
      !!game &&
      (game.gameModel.winner !== undefined ||
        snapshot.hostMatch?.status === "surrendered")
    );
  };
  /** @param {Omit<typeof current, "revision">} pair @param {number} revision */
  function snapshot(pair, revision) {
    const { options } = required(h.events.matches.at(-1));
    return { ...required(options.initialSnapshot), ...pair, revision };
  }
  return {
    ...h,
    scored,
    disputed,
    playing,
    snapshot,
    /** @param {Omit<typeof current, "revision">} pair @param {number} revision */
    reconnect(pair, revision) {
      current = { ...pair, revision };
      return h.connect();
    },
    /** @param {Omit<typeof current, "revision">} pair @param {number} revision */
    publish(pair, revision) {
      const { options } = required(h.events.matches.at(-1));
      options.onSnapshot(snapshot(pair, revision));
    },
  };
}

/** @param {test.TestContext} t */
function whiteGuestSession(t) {
  return blackScoreSession(t, {
    initial: inviteResponse(inviteSnapshot({ hostColor: "black" }), {
      role: "guest",
      actorUid: "guest",
    }),
  });
}

/** @param {test.TestContext} t */
async function pendingBlackScore(t) {
  const h = blackScoreSession(t);
  await h.connect();
  const { flatMovesString, fen } = h.scored.hostMatch;
  h.matchClient.sendMove(
    required(flatMovesString.split("-").at(-1)),
    fen,
    "invite",
  );
  const delivery = required(h.events.deliveries[0]);
  const key = moveDeliveryStorageKey(delivery.scope);
  const pending = required(h.records.get(key));
  return { ...h, delivery, key, pending };
}

test("a partial bootstrap cannot confirm a provisional win before a dispute arrives", async (t) => {
  const h = await pendingBlackScore(t);
  const end = h.matchClient.finishMatch();
  await h.reconnect({ hostMatch: h.scored.hostMatch, guestMatch: null }, 2);
  assert.equal(h.delivery.hasPendingMoves, true);
  assert.equal(h.records.get(h.key), h.pending);
  h.publish(h.disputed, 3);
  h.playing.hostMatch.status = "surrendered";
  h.publish(h.playing, 4);
  assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  assert.deepEqual(h.currentMatch(), h.playing.hostMatch);
  assert.equal(h.records.get(`${h.key}:finished`), h.pending);
  await end;
});

test("a disputed readmission cannot acknowledge a pending local move on wake", async (t) => {
  const h = await pendingBlackScore(t);
  const { delivery, key, pending } = h;
  const assertPending = () => {
    assert.equal(h.matchClient.isAwaitingMatchResult(), true);
    assert.equal(delivery.hasPendingMoves, true);
    assert.equal(delivery.confirmationVersion, 0);
    assert.equal(h.records.get(key), pending);
  };
  await h.reconnect(h.disputed, 2);
  assertPending();
  h.wake();
  await settle();
  assertPending();
  await h.reconnect({ hostMatch: h.scored.hostMatch, guestMatch: null }, 3);
  assertPending();
  h.publish(h.scored, 4);
  assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  assert.equal(delivery.hasPendingMoves, false);
  assert.equal(h.records.has(key), false);
});

test("a reconnect cannot settle a pending score from a revision older than the dispute", async (t) => {
  const h = await pendingBlackScore(t);
  h.publish(h.disputed, 10);
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  await h.reconnect(h.scored, 5);
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  assert.equal(h.delivery.hasPendingMoves, true);
  assert.equal(h.records.get(h.key), h.pending);
  assert.equal(required(h.board()).progress?.final, null);
  h.publish(h.scored, 11);
  assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  assert.equal(required(h.board()).progress?.final?.revision, 11);
  assert.equal(h.delivery.hasPendingMoves, false);
  assert.equal(h.records.has(h.key), false);
  assert.equal(h.records.has(`${h.key}:finished`), false);
});

test("waking after a shorter completed bootstrap cannot settle a move from a single player read", async (t) => {
  const h = await pendingBlackScore(t);
  const services = h.services;
  const submit = t.mock.method(services, "submitMoveViaApi");
  const { hostMatch, guestMatch } = manaTurn(3);
  hostMatch.status = "surrendered";
  await h.reconnect({ hostMatch, guestMatch }, 2);
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  const reads = h.events.matchReads.length;
  h.wake();
  await settle();
  assert.equal(h.events.matchReads.length, reads);
  assert.equal(h.records.get(h.key), h.pending);
  assert.equal(h.delivery.hasPendingMoves, true);
  assert.equal(submit.mock.callCount(), 0);
  h.publish(h.scored, 3);
  assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  assert.equal(h.records.has(h.key), false);
});

test("a verified result corrects a stale confirmed FEN without changing the player's history", async (t) => {
  const h = whiteGuestSession(t);
  const { guestMatch } = h.playing;
  const stale = { ...guestMatch, fen: manaTurn(3).guestMatch.fen };
  await h.reconnect({ ...h.playing, guestMatch: stale }, 1);
  const initial = required(
    required(h.events.matches[0]).options.initialSnapshot,
  );
  assert.ok(getTrustedGameFromMatchPair(initial));
  const delivery = required(h.events.deliveries[0]);
  assert.equal(delivery.latest.fen, stale.fen);
  assert.notEqual(stale.fen, guestMatch.fen);
  h.publish(h.disputed, 2);
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  const corrected = structuredClone(h.playing);
  corrected.hostMatch.status = "surrendered";
  h.publish(corrected, 3);
  assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  assert.deepEqual(h.currentMatch(), guestMatch);
  assert.deepEqual(delivery.latest, {
    fen: guestMatch.fen,
    flatMovesString: guestMatch.flatMovesString,
  });
});

test("a lost timer claim defers a disputed readback even when the scoring player's FEN is stale", async (t) => {
  const h = whiteGuestSession(t);
  await h.connect();
  const services = h.services;
  services.claimMatchVictoryByTimerViaApi = async () => {
    throw new Error("lost-claim");
  };
  const { options } = required(h.events.matches[0]);
  const initial = required(options.initialSnapshot);
  const snapshot = {
    ...initial,
    revision: 2,
    hostMatch: { ...h.scored.hostMatch, fen: h.playing.hostMatch.fen },
    guestMatch: canonicalMatch({
      ...h.playing.guestMatch,
      timer: { state: "finished" },
    }),
  };
  services.readMatchSyncViaApi = async () => ({ ok: true, snapshot });
  await assert.rejects(h.matchClient.claimVictoryByTimer(), /lost-claim/);
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  assert.equal(options.needsBoardRepair?.(), true);
  assert.equal(h.matchClient.canSendMove(initial.matchId), false);
  assert.equal(h.currentMatch()?.timer.state, "idle");
  h.publish(h.scored, 3);
  assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  assert.equal(required(h.board()).progress?.final?.revision, 3);
});

/** @param {test.TestContext} t */
async function queuedOpening(t, revision = 1) {
  const h = blackScoreSession(t);
  const { game, guestMatch } = manaTurn(5);
  const hostMatch = canonicalMatch({ color: "black" });
  await h.reconnect({ hostMatch, guestMatch }, revision);
  const move = manaTurn(4).hostMatch;
  h.matchClient.sendMove(move.flatMovesString, move.fen, "invite");
  const delivery = required(h.events.deliveries[0]);
  t.after(() => delivery.pause());
  const key = moveDeliveryStorageKey(delivery.scope);
  const pending = required(h.records.get(key));
  const corrected = {
    hostMatch: canonicalMatch({ ...hostMatch, status: "surrendered" }),
    guestMatch,
  };
  const stale = {
    ...corrected,
    guestMatch: {
      ...guestMatch,
      flatMovesString: guestMatch.flatMovesString
        .split("-")
        .slice(0, -1)
        .join("-"),
      fen: required(game.trackingEntries.at(-2)).fen,
    },
  };
  return { ...h, stale, corrected, key, pending, delivery };
}

/** @param {test.TestContext} t */
async function disputedOpening(t) {
  const h = await queuedOpening(t);
  h.publish(h.stale, 2);
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  return h;
}

test("reload between the two halves of a correction preserves the disputed score revision", async (t) => {
  const h = await queuedOpening(t);
  const { hostMatch, guestMatch } = manaTurn(4);
  h.publish(
    { hostMatch: { ...hostMatch, fen: h.scored.hostMatch.fen }, guestMatch },
    2,
  );
  h.publish({ hostMatch, guestMatch: null }, 3);
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  assert.equal(h.records.get(h.key), h.pending);

  const restored = blackScoreSession(t, { records: new Map(h.records) });
  const submit = t.mock.method(restored.services, "submitMoveViaApi");
  await restored.reconnect({ hostMatch, guestMatch }, 3);
  assert.equal(restored.matchClient.isAwaitingMatchResult(), false);
  assert.equal(restored.matchClient.canSendMove("invite"), true);
  assert.equal(restored.records.has(h.key), false);
  assert.equal(restored.records.has(`${h.key}:result`), false);
  assert.equal(submit.mock.callCount(), 0);
});

for (const reload of [true, false]) {
  for (const { reason, revision, partial, shorter } of [
    { reason: "drops a confirmed move", revision: 11, shorter: true },
    { reason: "predates the opening", revision: 5 },
    { reason: "predates a partial move echo", revision: 11, partial: true },
  ]) {
    test(`End Match waits when the first result after ${reload ? "reload" : "navigation"} ${reason}`, async (t) => {
      const previous = await queuedOpening(t, 10);
      assert.equal(previous.matchClient.sendEndMatchIndicator(), true);
      await settle();
      const { key, pending, corrected } = previous;
      if (partial)
        previous.publish(
          { hostMatch: manaTurn(4).hostMatch, guestMatch: null },
          12,
        );
      const h = reload
        ? blackScoreSession(t, { records: new Map(previous.records) })
        : previous;
      const services = h.services;
      const submitEnd = t.mock.method(services, "endRematchViaApi");
      const first = shorter ? previous.stale : corrected;
      let snapshot = previous.snapshot(first, revision);
      if (reload) {
        await h.reconnect(first, revision);
      } else {
        services.readMatchSnapshotViaApi = async (request) => ({
          ok: true,
          ...request,
          match: null,
        });
        services.readMatchSyncViaApi = async () => ({ ok: true, snapshot });
        assert.throws(
          () =>
            previous.delivery.reconcile({
              ...corrected.hostMatch,
              fen: "other",
            }),
          /baseline-conflict/,
        );
        h.instance.detachFromMatchSession();
        await previous.delivery.refresh();
        await settle();
      }
      assert.equal(submitEnd.mock.callCount(), 0);
      assert.ok(h.pendingEnd());
      assert.equal(h.records.get(key), pending);
      const checkpoint = required(h.events.deliveries[0]?.resultCheckpoint);
      assert.equal(checkpoint.hostMoves, corrected.hostMatch.flatMovesString);
      assert.equal(checkpoint.guestMoves, corrected.guestMatch.flatMovesString);
      if (partial) assert.equal(checkpoint.revision, 12);
      if (reload) h.publish(corrected, 13);
      else {
        snapshot = previous.snapshot(corrected, 13);
        h.wake();
      }
      await settle();
      assert.equal(submitEnd.mock.callCount(), 1);
      assert.equal(h.pendingEnd(), null);
      assert.equal(h.records.get(`${key}:finished`), pending);
    });
  }
}

test("a repeated short surrender cannot erase confirmed moves or release End Match after a partial reload", async (t) => {
  const previous = await queuedOpening(t);
  assert.equal(previous.matchClient.sendEndMatchIndicator(), true);
  await settle();
  const { stale, corrected, key, pending } = previous;
  const h = blackScoreSession(t, { records: new Map(previous.records) });
  const submitEnd = t.mock.method(h.services, "endRematchViaApi");
  await h.reconnect(
    { hostMatch: canonicalMatch({ color: "black" }), guestMatch: null },
    2,
  );
  const delivery = required(h.events.deliveries[0]);
  t.after(() => delivery.pause());
  assert.equal(
    h.board()?.progress?.guestMoves,
    corrected.guestMatch.flatMovesString,
  );
  for (let attempt = 0; attempt < 2; attempt++) {
    h.publish(stale, 4);
    await settle();
    assert.equal(submitEnd.mock.callCount(), 0);
    assert.ok(h.pendingEnd());
    assert.equal(h.records.get(key), pending);
    assert.equal(
      delivery.resultCheckpoint?.guestMoves,
      corrected.guestMatch.flatMovesString,
    );
  }
  h.publish(corrected, 5);
  await settle();
  assert.equal(submitEnd.mock.callCount(), 1);
  assert.equal(h.pendingEnd(), null);
  assert.equal(h.records.get(`${key}:finished`), pending);
});

test("a result cannot discard the opponent's last confirmed move after reload", async (t) => {
  const previous = await disputedOpening(t);
  const { stale, corrected, key, pending } = previous;
  const h = blackScoreSession(t, { records: new Map(previous.records) });
  previous.publish(corrected, 3);
  await h.reconnect(stale, 2);
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  assert.equal(h.records.get(key), pending);
  h.publish(corrected, 3);
  assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  assert.equal(h.records.get(`${key}:finished`), pending);
});

test("a result cannot discard the opponent's last confirmed move after leaving the board", async (t) => {
  const h = await disputedOpening(t);
  const services = h.services;
  let snapshot = h.snapshot(h.stale, 2);
  services.readMatchSyncViaApi = async () => ({ ok: true, snapshot });
  const submitEnd = t.mock.method(services, "endRematchViaApi");
  assert.equal(h.matchClient.sendEndMatchIndicator(), true);
  h.instance.detachFromMatchSession();
  await settle();
  assert.equal(submitEnd.mock.callCount(), 0);
  assert.equal(h.records.get(h.key), h.pending);
  snapshot = h.snapshot(h.corrected, 3);
  h.wake();
  await settle();
  assert.equal(submitEnd.mock.callCount(), 1);
  assert.equal(h.records.get(`${h.key}:finished`), h.pending);
});

test("readmission releases End Match after detached result retries run out", async (t) => {
  const h = await pendingBlackScore(t);
  const services = h.services;
  const read = t.mock.method(services, "readMatchSyncViaApi", async () => ({
    ok: true,
    snapshot: h.snapshot(
      { hostMatch: h.scored.hostMatch, guestMatch: null },
      3,
    ),
  }));
  const submitEnd = t.mock.method(services, "endRematchViaApi");
  assert.equal(h.matchClient.sendEndMatchIndicator(), true);
  h.publish(h.disputed, 2);
  h.instance.detachFromMatchSession();
  await settle();
  for (let i = 0; i < 2; i++) {
    h.wake();
    await settle();
  }
  assert.equal(read.mock.callCount(), 3);
  assert.equal(submitEnd.mock.callCount(), 0);
  assert.ok(h.pendingEnd());
  await h.reconnect(h.scored, 4);
  assert.equal(h.delivery.hasPendingMoves, false);
  assert.equal(submitEnd.mock.callCount(), 1);
  assert.equal(h.pendingEnd(), null);
});

test("a detached match end waits for the corrected pair before confirming a disputed move", async (t) => {
  const h = await pendingBlackScore(t);
  t.after(() => h.delivery.pause());
  let snapshot = h.snapshot(
    { hostMatch: h.scored.hostMatch, guestMatch: null },
    3,
  );
  const read = t.mock.method(h.services, "readMatchSyncViaApi", async () => ({
    ok: true,
    snapshot,
  }));
  const settled = t.mock.fn();
  const submitEnd = t.mock.method(h.services, "endRematchViaApi");
  const end = h.matchClient.finishMatch().then(settled);
  assert.equal(h.matchClient.sendEndMatchIndicator(), true);
  await settle();
  h.publish(h.disputed, 2);
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  h.instance.detachFromMatchSession();
  await settle();
  assert.equal(read.mock.callCount(), 1);
  assert.equal(h.records.get(h.key), h.pending);
  assert.equal(settled.mock.callCount(), 0);
  assert.equal(submitEnd.mock.callCount(), 0);
  assert.ok(h.pendingEnd());
  snapshot = h.snapshot(h.scored, 4);
  h.wake();
  await settle();
  assert.equal(read.mock.callCount(), 2);
  assert.equal(h.delivery.hasPendingMoves, false);
  assert.equal(h.records.has(h.key), false);
  assert.equal(settled.mock.callCount(), 1);
  assert.equal(submitEnd.mock.callCount(), 1);
  assert.equal(h.pendingEnd(), null);
  await end;
  assert.equal(h.context(), null);
});

test("a fresh session restores the dispute before processing a partial bootstrap containing the pending score", async (t) => {
  const previous = await pendingBlackScore(t);
  previous.publish(previous.disputed, 2);
  const { key, pending } = previous;
  const h = blackScoreSession(t, { records: new Map(previous.records) });
  previous.publish(previous.scored, 3);
  const submit = t.mock.method(h.services, "submitMoveViaApi");
  await h.reconnect({ hostMatch: h.scored.hostMatch, guestMatch: null }, 3);
  h.wake();
  await settle();
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  assert.equal(h.records.get(key), pending);
  assert.equal(submit.mock.callCount(), 0);
  h.playing.hostMatch.status = "surrendered";
  h.publish(h.playing, 4);
  assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  assert.deepEqual(h.currentMatch(), h.playing.hostMatch);
  assert.equal(h.records.get(`${key}:finished`), pending);
});

for (const result of ["score", "surrender"]) {
  test(`a repaired ${result} resolves a restored pending scoring move without resubmission`, async (t) => {
    const previous = await pendingBlackScore(t);
    const { key, pending } = previous;
    const h = blackScoreSession(t, { records: new Map(previous.records) });
    const submit = t.mock.method(h.services, "submitMoveViaApi");
    await h.reconnect(h.disputed, 2);
    assert.equal(h.matchClient.isAwaitingMatchResult(), true);
    assert.equal(h.records.get(key), pending);
    const corrected = result === "score" ? h.scored : h.playing;
    if (result === "surrender") corrected.hostMatch.status = "surrendered";
    h.publish(corrected, 3);
    assert.equal(h.matchClient.isAwaitingMatchResult(), false);
    assert.deepEqual(h.currentMatch(), corrected.hostMatch);
    const delivery = required(h.events.deliveries.at(-1));
    assert.equal(delivery.hasPendingMoves, false);
    const { fen, flatMovesString } = corrected.hostMatch;
    assert.deepEqual(delivery.latest, { fen, flatMovesString });
    if (result === "score") {
      assert.equal(h.records.has(key), false);
      assert.equal(h.records.has(`${key}:finished`), false);
    } else assert.equal(h.records.get(`${key}:finished`), pending);
    await h.reconnect(corrected, 4);
    assert.deepEqual(h.currentMatch(), corrected.hostMatch);
    assert.equal(submit.mock.callCount(), 0);
  });
}

test("repair after reload cannot roll back the journal's confirmed moves", async (t) => {
  const previous = await pendingBlackScore(t);
  const h = blackScoreSession(t, { records: new Map(previous.records) });
  await h.reconnect(h.disputed, 2);
  const { hostMatch, guestMatch } = manaTurn(3);
  h.publish(
    { hostMatch: { ...hostMatch, status: "surrendered" }, guestMatch },
    3,
  );
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  assert.equal(h.records.get(previous.key), previous.pending);
  assert.equal(h.records.has(`${previous.key}:finished`), false);
  h.publish(h.scored, 4);
  assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  assert.deepEqual(h.currentMatch(), h.scored.hostMatch);
  assert.equal(h.records.has(previous.key), false);
});

for (const existing of [false, true]) {
  test(`a stale repair cannot block a FEN-only surrender correction ${existing ? "with" : "without"} an existing journal`, async (t) => {
    const h = blackScoreSession(t);
    if (existing) {
      const { hostMatch, guestMatch } = manaTurn(3);
      await h.reconnect({ hostMatch, guestMatch }, 1);
    }
    await h.reconnect(h.disputed, 2);
    assert.equal(h.matchClient.isAwaitingMatchResult(), true);
    const corrected = h.playing;
    corrected.hostMatch.status = "surrendered";
    h.publish(
      {
        ...corrected,
        hostMatch: { ...corrected.hostMatch, fen: corrected.guestMatch.fen },
      },
      3,
    );
    assert.equal(h.matchClient.isAwaitingMatchResult(), true);
    h.publish(corrected, 4);
    assert.equal(h.matchClient.isAwaitingMatchResult(), false);
    assert.deepEqual(h.currentMatch(), corrected.hostMatch);
    const { fen, flatMovesString } = corrected.hostMatch;
    assert.deepEqual(required(h.events.deliveries.at(-1)).latest, {
      fen,
      flatMovesString,
    });
  });
}

test("a failed surrender with a disputed readback cannot override a corrected score on reconnect", async (t) => {
  const h = blackScoreSession(t, {
    surrender: async () => {
      throw new Error("lost-surrender");
    },
  });
  await h.connect();
  h.disputed.hostMatch.fen = h.playing.hostMatch.fen;
  const initial = required(
    required(h.events.matches[0]).options.initialSnapshot,
  );
  const snapshot = { ...initial, ...h.disputed, revision: 2 };
  const read = t.mock.method(h.services, "readMatchSyncViaApi", async () => ({
    ok: true,
    snapshot,
  }));
  assert.equal(h.matchClient.surrender(), true);
  await settle();
  assert.equal(read.mock.callCount(), 1);
  assert.equal(h.writes.counts().confirmedSurrenders, 0);
  h.publish(h.disputed, 2);
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  h.publish(h.scored, 3);
  assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  assert.deepEqual(h.currentMatch(), h.scored.hostMatch);
  await h.reconnect(h.scored, 4);
  assert.deepEqual(h.currentMatch(), h.scored.hostMatch);
});

test("an ongoing readmission only retires a provisional win after its move is resolved", async (t) => {
  const h = inviteSession({ submitMove: async () => new Promise(() => {}) });
  t.after(() => {
    h.instance.detachFromMatchSession();
    h.instance.detachFromProfileSession();
  });
  const pair = canonicalScoreMatchPair({
    completed: false,
    hostColor: "black",
  });
  h.setBootstrapMatch((original) => ({ ...original, ...pair }));
  await h.connect();
  const cancel = t.mock.method(h.wagerClient, "cancelProvisionalEnd");
  const win = canonicalScoreMatchPair({ hostColor: "black" }).hostMatch;
  h.matchClient.sendMove(
    required(win.flatMovesString.split("-").at(-1)),
    win.fen,
    "invite",
  );
  const done = h.matchClient.finishMatch();
  await h.connect();
  assert.equal(cancel.mock.callCount(), 0);
  const delivery = required(h.events.deliveries.at(-1));
  assert.throws(
    () =>
      delivery.reconcile({
        fen: "different-position",
        flatMovesString: pair.hostMatch.flatMovesString + "-different",
      }),
    /move-delivery-conflict/,
  );
  await assert.rejects(done, /move-delivery-conflict/);
  await settle();
  assert.equal(delivery.hasPendingMoves, false);
  assert.equal(cancel.mock.callCount(), 1);
  assert.deepEqual(cancel.mock.calls[0]?.arguments[0], h.context());
});

for (const state of /** @type {const} */ (["agreed", "settling"])) {
  test(`a server wager held for review while ${state} never shows a winner in live or historical views`, async (t) => {
    const pending = wagerRecord({
      state,
      agreed: {
        material: "dust",
        count: 3,
        total: 6,
        proposerId: "host",
        accepterId: "guest",
        acceptedAt: 1,
      },
    });
    const wagers = { invite: pending };
    const h = inviteSession({ wagers });
    t.after(() => {
      h.instance.detachFromMatchSession();
      h.instance.detachFromProfileSession();
    });
    await h.connect();
    await h.matchClient.finishMatch();
    assert.deepEqual(h.wager(), pending);
    for (const revision of [1, 2, 3]) {
      required(h.wagerChannel()).emit({ inviteId: "invite", revision, wagers });
      assert.deepEqual(h.wager(), pending);
    }
    assert.equal(h.matchClient.sendRematchProposal(), true);
    await settle();
    assert.equal(h.context()?.matchId, "invite1");
    h.wagerClient.setWagerViewMatchId("invite");
    assert.deepEqual(h.wager(), pending);
    assert.ok(h.events.wagerStates.every(({ state }) => !state?.resolved));
    assert.deepEqual(h.events.errors, []);
  });
}

test("a rematch applies earlier payouts after profile hydration, even when returning home", async (t) => {
  for (const current of [true, false]) {
    const gate = deferred();
    const prior = canonicalProfile({
      mining: {
        lastRockDate: null,
        materials: { dust: 8, ice: 0, gum: 0, slime: 0, metal: 0 },
      },
    });
    const latest = canonicalProfile({
      mining: {
        lastRockDate: null,
        materials: { dust: 5, ice: 0, gum: 0, slime: 0, metal: 0 },
      },
    });
    /** @type {{ poll?: () => void }} */
    const timer = {};
    const readBalance = t.mock.fn(async () => latest);
    const apply = t.mock.fn((/** @type {typeof prior.mining} */ _mining) => {});
    const h = inviteSession({
      inventory: createInventoryStore({
        getProfileId: () => prior.id,
        load: () => prior.mining,
        save: apply,
      }),
      initial: inviteResponse(inviteSnapshot(approvedRematches())),
      async getProfileByLoginIdViaApi(uid) {
        if (uid === "host") {
          await gate.promise;
          return prior;
        }
        return uid === "login" ? readBalance() : canonicalProfile({ id: uid });
      },
      createFrozenPoller: (options) =>
        new FrozenMaterialsPoller({
          ...options,
          setTimer: (callback) => {
            timer.poll = callback;
            return createTimerHandle();
          },
          clearTimer: () => {
            delete timer.poll;
          },
        }),
      wagers: {
        invite: wagerRecord({
          state: "settled",
          resolved: {
            material: "dust",
            count: 3,
            total: 6,
            winnerId: "guest",
            loserId: "host",
            resolvedAt: 1,
          },
        }),
      },
    });
    t.after(() => {
      h.instance.detachFromMatchSession();
      h.instance.detachFromProfileSession();
    });
    const services = h.services;
    services.wager.api.readWagerFrozenViaApi = async ({ playerUid }) => ({
      ok: true,
      playerUid,
      revision: 2,
      frozen: { ...latest.mining.materials, dust: 0 },
    });
    await h.connect();
    assert.equal(h.context()?.matchId, "invite1");
    assert.equal(readBalance.mock.callCount(), 0);
    if (!current) h.instance.detachFromMatchSession();
    gate.resolve();
    await settle();
    if (current) required(timer.poll)();
    await settle();
    assert.equal(readBalance.mock.callCount(), 1);
    assert.deepEqual(
      apply.mock.calls.map((call) => call.arguments[0]),
      current ? [prior.mining, latest.mining] : [latest.mining],
    );
  }
});

test("server settlement waits for the captured surrender and refreshes only current views", async (t) => {
  const surrender = deferred();
  const h = harness({ onTerminal: () => surrender.promise });
  h.matchClient.getCurrentInviteEventId = () => "event";
  const events = t.mock.method(h.eventClient, "refreshAfterMatch");
  const navigation = t.mock.fn();
  h.onNavigationRefresh(navigation);
  assert.equal(h.matchClient.surrender(), true);
  const done = h.matchClient.finishMatch();
  await settle();
  assert.equal(events.mock.callCount(), 0);
  assert.equal(navigation.mock.callCount(), 0);
  surrender.resolve();
  await done;
  assert.deepEqual(
    events.mock.calls.map(({ arguments: args }) => args),
    [["event"]],
  );
  assert.equal(navigation.mock.callCount(), 1);
  assert.deepEqual(
    h.terminal.map(({ kind }) => kind),
    ["surrender"],
  );
});

test("server settlement does not update a rematch or a replacement user", async (t) => {
  for (const replacement of ["session", "rematch"]) {
    const h = harness();
    const pending = deferred();
    required(h.writes.journals.find(scope)).flush = () => pending.promise;
    const navigation = t.mock.fn();
    h.onNavigationRefresh(navigation);
    const done = h.matchClient.finishMatch();
    if (replacement === "session") h.sessionAuth.emit(user("login"));
    else
      h.activate({
        ...h.live().context,
        contextId: 5,
        matchId: scope.inviteId + "2",
      });
    pending.resolve();
    if (replacement === "session")
      await assert.rejects(done, /authentication-changed/);
    else await done;
    assert.equal(navigation.mock.callCount(), 0);
    assert.deepEqual(h.terminal, []);
  }
});

const endingActions = /** @type {const} */ ([
  [
    "surrender",
    "surrender",
    {
      inviteId: scope.inviteId,
      matchId: scope.matchId,
      playerId: scope.playerId,
    },
  ],
  [
    "sendEndMatchIndicator",
    "end",
    { inviteId: scope.inviteId, approvedMatchId: scope.matchId },
  ],
]);

for (const [method, kind, expectedRequest] of endingActions) {
  for (const change of ["navigation", "reconnect"]) {
    test(`accepted ${kind} stays with its original match after ${change}`, async (t) => {
      const h = harness();
      if (kind === "end") expectEndDelivery(t, h, change === "reconnect");
      h.send();
      const result = h.matchClient[method]();
      const acceptedEnd =
        kind === "end"
          ? storedObject(
              storedObject(
                JSON.parse(
                  required(h.records.get(rematchEndDeliveryStorageKey(scope))),
                ),
              ).record,
            )
          : null;
      assert.equal(result, true);
      await settle();
      assert.equal(h.terminal.length, 0);
      if (kind === "end") assert.equal(h.endIndicators, 0);
      const replacement = canonicalMatch({ fen: "replacement" });
      h.replaceSession(change === "navigation" ? otherGame : {}, replacement);
      h.acknowledge(0);
      await settle();
      assert.equal(h.terminal.length, 1);
      assert.equal(required(h.terminal[0]).kind, kind);
      const { operationId, ...request } = required(h.terminal[0]).request;
      if (kind === "end") {
        assert.equal(operationId, required(acceptedEnd).operationId);
        assert.equal(h.records.has(rematchEndDeliveryStorageKey(scope)), false);
      } else assert.equal(operationId, undefined);
      assert.deepEqual(request, expectedRequest);
      assert.equal(h.records.has(moveDeliveryStorageKey(scope)), false);
      assert.equal(required(h.live().board.own), replacement);
      assert.equal(
        replacement.status,
        kind === "surrender" && change === "reconnect"
          ? "surrendered"
          : "active",
      );
      assert.equal(
        h.reconnects.length,
        kind === "surrender" && change === "reconnect" ? 1 : 0,
      );
    });
  }

  for (const uid of ["other", "login"]) {
    test(`accepted ${kind} rejects a replacement session with UID ${uid}`, async () => {
      const h = harness();
      h.send();
      const result = h.matchClient[method]();
      assert.equal(result, true);
      await settle();
      h.sessionAuth.emit(
        createTestSessionUser(uid, {
          generation: "replacement",
          getIdToken: async () => "replacement-token",
        }),
      );
      h.acknowledge(0);
      await settle();
      for (let index = 1; index < h.calls.length; index++) {
        h.acknowledge(index);
        await settle();
      }
      assert.equal(h.terminal.length, 0);
      assert.equal(h.reconnects.length, 0);
      if (kind === "end")
        assert.ok(h.records.has(rematchEndDeliveryStorageKey(scope)));
      h.writes.journals.refresh();
      h.writes.journals.find(scope)?.pause();
      h.writes.pauseEnds();
    });
  }
}

for (const [method, kind] of /** @type {const} */ ([
  ["startTimer", "timer"],
  ["claimVictoryByTimer", "timer claim"],
  ["sendRematchProposal", "rematch proposal"],
])) {
  test(`a move barrier cannot dispatch a dependent ${kind} after its board context changes`, async () => {
    const h = harness();
    h.send();
    const result = h.matchClient[method]();
    const rejected =
      result instanceof Promise
        ? assert.rejects(result, /request-aborted/)
        : undefined;
    await settle();
    h.instance.beginMatchSessionTeardown();
    h.acknowledge(0);
    await rejected;
    await settle();
    assert.equal(h.terminal.length, 0);
    assert.equal(h.records.has(moveDeliveryStorageKey(scope)), false);
  });
}

test("returning to the same game reconciles a surrender only after the server commits it", async () => {
  const pendingSurrender = deferred();
  let serverMatch = { ...initialMatch };
  /** @type {(typeof initialMatch)[]} */
  const recovered = [];
  const h = harness({
    onTerminal: async (kind) => {
      assert.equal(kind, "surrender");
      await pendingSurrender.promise;
      serverMatch = { ...serverMatch, status: "surrendered" };
      return { ok: true };
    },
    onReconnect: (uid, inviteId) => {
      assert.equal(inviteId, scope.inviteId);
      assert.equal(uid, scope.loginUid);
      assert.equal(serverMatch.status, "surrendered");
      recovered.push({ ...serverMatch });
      h.live().board.own = { ...serverMatch };
    },
  });
  h.send();
  assert.equal(h.matchClient.surrender(), true);
  await settle();
  h.replaceSession();
  const delivery = h.writes.journals.find(scope);
  h.live().board.own = { ...initialMatch, ...required(delivery).latest };
  serverMatch = { ...initialMatch, ...required(delivery).latest };
  h.acknowledge(0);
  await settle();
  assert.equal(h.terminal.length, 1);
  assert.equal(serverMatch.status, "active");
  assert.equal(required(h.live().board.own).status, "active");
  assert.equal(recovered.length, 0);
  assert.equal(h.writes.counts().confirmedSurrenders, 0);

  required(pendingSurrender.resolve)();
  await settle();
  assert.equal(required(h.live().board.own).status, "surrendered");
  assert.equal(recovered.length, 1);
  assert.ok(h.writes.journals.hasConfirmedSurrender(scope));
  assert.equal(h.matchClient.canSendMove(scope.matchId), false);
  h.send("third", "third-fen");
  await settle();
  assert.equal(h.calls.length, 1);
});

for (const change of ["another match", "another account"]) {
  test(`a surrender response cannot reconcile ${change}`, async () => {
    /** @type {PromiseWithResolvers<{ok: true}>} */
    const pendingSurrender = deferred();
    const h = harness({ onTerminal: () => pendingSurrender.promise });
    h.send();
    h.matchClient.surrender();
    await settle();
    h.acknowledge(0);
    await settle();
    assert.equal(h.terminal.length, 1);
    h.replaceSession(
      change === "another match" ? { matchId: "abcdefghijk2" } : {},
    );
    if (change === "another account") {
      h.sessionAuth.emit(user("other", async () => "other-token"));
    }
    const replacement = canonicalMatch({ fen: "replacement" });
    h.live().board.own = replacement;
    required(pendingSurrender.resolve)({ ok: true });
    await settle();
    assert.equal(required(h.live().board.own), replacement);
    assert.equal(replacement.status, "active");
    assert.equal(h.reconnects.length, 0);
  });
}

test("surrender recovery rechecks the displayed match and account after its cooldown", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const change of ["none", "match", "account"]) {
    const h = harness();
    h.send();
    h.matchClient.surrender();
    await settle();
    h.replaceSession();
    h.live().round().nextRecoveryAt = Date.now() + 3000;
    h.acknowledge(0);
    await settle();
    assert.equal(required(h.live().board.own).status, "surrendered");
    assert.equal(h.reconnects.length, 0);
    assert.ok(h.live().recovering);
    if (change === "match") {
      h.activate({
        ...h.live().context,
        matchId: "abcdefghijk2",
      });
    } else if (change === "account") {
      h.sessionAuth.emit(user("other", async () => "other-token"));
    }
    t.mock.timers.tick(3000);
    await settle();
    assert.equal(h.reconnects.length, change === "none" ? 1 : 0);
    assert.ok(!h.recovering());
  }
});

test("confirmed terminal cancellation releases ending actions without calling the move delivered", async () => {
  const h = harness();
  h.send();
  const done = h.matchClient.finishMatch();
  await settle();
  const delivery = h.writes.journals.find(scope);
  const revision = required(delivery).confirmationVersion;
  required(h.calls[0]).pending.reject(
    new GameplayApiError("failed-precondition", "match-move-finished"),
  );
  await done;
  assert.deepEqual(h.terminal, []);
  assert.equal(required(delivery).confirmationVersion, revision);
  assert.ok(h.records.has(`${moveDeliveryStorageKey(scope)}:finished`));
  h.send("another", "another-fen");
  await settle();
  assert.equal(h.calls.length, 1);
});

test("blocked input retries a move conflict once after cooldown and respects navigation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  for (const navigate of [false, true]) {
    const h = harness();
    h.send();
    await settle();
    const delivery = required(h.writes.journals.find(scope));
    t.after(() => delivery.pause());
    assert.throws(
      () =>
        delivery.reconcile({
          flatMovesString: "first-other",
          fen: "other-fen",
        }),
      /move-delivery-conflict/,
    );
    await settle();
    assert.equal(h.reconnects.length, 1);
    assert.equal(h.matchClient.canSendMove(scope.matchId), false);
    assert.equal(h.matchClient.canSendMove(scope.matchId), false);
    assert.equal(h.live().recovering, false);
    assert.equal(h.matchClient.prepareMove(scope.matchId), false);
    assert.equal(h.matchClient.prepareMove(scope.matchId), false);
    assert.ok(h.live().recovering);
    assert.equal(required(h.live().board.own).flatMovesString, "first-second");
    if (navigate) h.instance.detachFromMatchSession();
    t.mock.timers.tick(2999);
    assert.equal(h.reconnects.length, 1);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(h.reconnects.length, navigate ? 1 : 2);
    assert.ok(!h.recovering());
    assert.equal(h.calls.length, 1);
    h.acknowledge(0);
    await settle();
  }
});

test("own-state recovery waits out reconnect cooldown and still respects navigation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const navigate of [false, true]) {
    const h = harness();
    h.live().round().nextRecoveryAt = Date.now() + 3000;
    h.send();
    await settle();
    const delivery = h.writes.journals.find(scope);
    required(delivery).reconcile({
      fen: "remote-next",
      flatMovesString: "first-second-third",
    });
    assert.equal(h.reconnects.length, 0);
    assert.ok(h.live().recovering);
    if (navigate) h.instance.detachFromMatchSession();
    t.mock.timers.tick(3000);
    await settle();
    assert.equal(h.reconnects.length, navigate ? 0 : 1);
    assert.ok(!h.recovering());
    h.acknowledge(0);
    await settle();
  }
});

/** @param {unknown} value @returns {Record<string, unknown>} */
function storedObject(value) {
  assert.ok(
    typeof value === "object" && value !== null && !Array.isArray(value),
  );
  return Object.fromEntries(Object.entries(value));
}
