import {
  createTestConnection,
  createTestSessionAuth,
  createTestSessionUser,
} from "./fixtures/connection.mjs";
import { canonicalMatch, required } from "./fixtures/canonicalData.mjs";
import { createConnectionWagerClientHarness } from "./wagerClientHarness.mjs";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";
import { moveDeliveryStorageKey } from "../src/connection/moveDelivery.ts";
import { rematchEndDeliveryStorageKey } from "../src/connection/rematchEndDelivery.ts";
import { MATCH_TIMER_DURATION_MS } from "@mons/shared/timers";

registerTypeScriptTestHooks();

const { GameplayApiError } = await import("../src/services/gameplayApi.ts");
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
/**
 * @typedef {typeof import("../src/connection/connection.ts").connection} SourceConnection
 * @typedef {typeof import("../src/services/gameplayApi.ts")} GameplayApi
 * @typedef {import("../src/session/sessionAuth.ts").SessionUser} SessionUser
 * @typedef {import("../src/services/authApi.ts").AuthTokenProvider} TokenProvider
 * @typedef {import("@mons/shared/game-sessions").SubmitMoveResponse} MoveResponse
 * @typedef {Parameters<GameplayApi["submitMoveViaApi"]>[0]} MoveRequest
 * @typedef {{fen: string; status?: string; timer?: string; emojiId?: number; flatMovesString?: string; gameVariant?: string}} LocalMatchProbe
 * @typedef {{inviteId: string; matchId?: string; playerId?: string; opponentId?: string; operationId?: string}} TerminalRequest
 * @typedef {"surrender" | "timer" | "claim" | "rating" | "wager" | "end" | "rematch"} TerminalKind
 * @typedef {import("@mons/shared/game-sessions").SurrenderMatchResponse & import("@mons/shared/game-sessions").EndRematchResponse & import("@mons/shared/timers").StartMatchTimerResponse & import("@mons/shared/game-sessions").ProposeRematchResponse & {mining: null}} TerminalReceipt
 * @typedef {{request: MoveRequest; bearer: string; options: {signal: AbortSignal; timeoutMs: number}; pending: PromiseWithResolvers<MoveResponse>}} MoveCall
 * @typedef {{subscribeToAuthChanges: SourceConnection["subscribeToAuthChanges"]; getMoveDelivery: SourceConnection["getMoveDelivery"]; refreshMoveDeliveries: SourceConnection["refreshMoveDeliveries"]; canSendMove: SourceConnection["canSendMove"]; sendMove: SourceConnection["sendMove"]; flushPendingMoves: SourceConnection["flushPendingMoves"]; surrender: SourceConnection["surrender"]; startTimer: SourceConnection["startTimer"]; claimVictoryByTimer: SourceConnection["claimVictoryByTimer"]; updateRatings: SourceConnection["updateRatings"]; resolveWagerOutcome: SourceConnection["resolveWagerOutcome"]; sendEndMatchIndicator: SourceConnection["sendEndMatchIndicator"]; sendRematchProposal: SourceConnection["sendRematchProposal"]; getUserBoundAuthTokenProvider: SourceConnection["getUserBoundAuthTokenProvider"]; ensureAuthenticated: SourceConnection["ensureAuthenticated"]; getOpponentId: SourceConnection["getOpponentId"]; getCurrentInviteEventId: SourceConnection["getCurrentInviteEventId"]; notifyNavigationGamesChanged: SourceConnection["notifyNavigationGamesChanged"]; logContextEvent: SourceConnection["logContextEvent"]; connectToGame: SourceConnection["connectToGame"]; rematchSeriesEndIsIndicated: SourceConnection["rematchSeriesEndIsIndicated"]; getCachedHistoricalMatchPair: SourceConnection["getCachedHistoricalMatchPair"]; sessionEpoch: SourceConnection["sessionEpoch"]; activeContext: SourceConnection["activeContext"]; moveDeliveries: SourceConnection["moveDeliveries"]; rematchEndDeliveries: SourceConnection["rematchEndDeliveries"]; confirmedSurrenders: SourceConnection["confirmedSurrenders"]; admission: SourceConnection["admission"]; nextMoveRecoveryAt: number; wagerClient: SourceConnection["wagerClient"]; auth: ReturnType<typeof createTestSessionAuth>; myMatch: LocalMatchProbe; latestInvite: import("@mons/shared/rematches").RematchInviteData & {hostId: string; guestId: string}}} FixtureConnection
 */
/** @param {string} uid @param {SessionUser["getIdToken"]} [getIdToken] @returns {SessionUser} */
const user = (uid, getIdToken = async () => "login-token") =>
  createTestSessionUser(uid, { getIdToken });
const initialMatch = {
  status: "",
  timer: "timer",
  emojiId: 3,
  fen: "base-fen",
  flatMovesString: "first",
  gameVariant: "Classic",
};
/** @param {{token?: SessionUser["getIdToken"]; records?: Map<string, string>; onTerminal?: (kind: TerminalKind, request: TerminalRequest) => Promise<{ok: true} | void>; onReconnect?: FixtureConnection["connectToGame"]; reads?: Pick<import("./fixtures/connection.mjs").TestConnectionServices, "readMatchSnapshotViaApi" | "readMatchSyncViaApi">}} [options] */
function harness({
  token,
  records = new Map(),
  onTerminal,
  onReconnect,
  reads,
} = {}) {
  /** @type {MoveCall[]} */
  const calls = [];
  /** @type {Array<{kind: TerminalKind; request: TerminalRequest}>} */
  const terminal = [];
  /** @type {Array<Parameters<FixtureConnection["connectToGame"]>>} */
  const reconnects = [];
  /** @type {unknown[][]} */
  const errors = [];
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
      rematches: { state: "ended", indices: [] },
      timer: {
        state: "running",
        turnNumber: 1,
        deadlineAtMs: Date.now() + MATCH_TIMER_DURATION_MS,
      },
      duration: MATCH_TIMER_DURATION_MS,
      mining: null,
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
      getProfileId: () => "profile",
      getPlayerEmojiAura: () => "none",
      getPlayerEmojiId: () => 3,
    },
    getPlayersEmojiId: () => 3,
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
              hostRematches: { state: "open", indices: [] },
              guestRematches: { state: "open", indices: [] },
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
    updateRatingsViaApi: terminalCall("rating"),
    endRematchViaApi: terminalCall("end"),
    proposeRematchViaApi: terminalCall("rematch"),
    ...reads,
  };
  const instance = /** @type {FixtureConnection} */ (
    /** @type {unknown} */ (createTestConnection(dependencies))
  );
  const bindToken = instance.getUserBoundAuthTokenProvider.bind(instance);
  Object.assign(
    instance,
    /** @satisfies {Partial<FixtureConnection>} */ ({
      sessionEpoch: 2,
      activeContext: {
        contextId: 4,
        sessionEpoch: 2,
        ...scope,
        actorUid: scope.playerId,
        canWrite: true,
        role: "host",
        createdAtMs: 0,
      },
      myMatch: { ...initialMatch },
      latestInvite: {
        hostId: scope.playerId,
        guestId: "opponent",
        hostRematches: { state: "open", indices: [] },
        guestRematches: { state: "open", indices: [] },
      },
      getUserBoundAuthTokenProvider: (uid) => {
        bindings.push(uid);
        assert.equal(instance.auth.currentUser?.uid, uid);
        return bindToken(uid);
      },
      getOpponentId: () => "opponent",
      getCurrentInviteEventId: () => null,
      notifyNavigationGamesChanged() {},
      logContextEvent() {},
      connectToGame: (...args) => {
        reconnects.push(args);
        onReconnect?.(...args);
      },
      rematchSeriesEndIsIndicated: () => false,
      getCachedHistoricalMatchPair: () => null,
    }),
  );
  const wagerHarness = createConnectionWagerClientHarness(instance);
  wagerHarness.dependencies.api.resolveWagerOutcomeViaApi =
    terminalCall("wager");
  instance.wagerClient = wagerHarness.client;
  return {
    instance,
    sessionAuth,
    calls,
    terminal,
    reconnects,
    errors,
    bindings,
    records,
    send: (move = "second", fen = "second-fen") =>
      instance.sendMove(move, fen, scope.matchId),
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
  const ready = () => h.instance.canSendMove(scope.matchId);
  const delivery = h.instance.getMoveDelivery(scope, initialMatch);
  t.after(() => delivery.pause());
  assert.equal(ready(), true);
  assert.equal(h.instance.canSendMove("another-match"), false);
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
  assert.equal(required(h.calls[0]).request.flatMovesString, "first-second");
  h.acknowledge(0);
  await settle();
  assert.equal(h.reconnects.length, 0);
  h.instance.myMatch.fen = "stale";
  assert.equal(ready(), false);
  await settle();
  assert.deepEqual(h.reconnects, [[scope.loginUid, scope.inviteId, false]]);
  h.instance.myMatch.fen = "second-fen";
  assert.equal(ready(), true);
  h.instance.sessionEpoch++;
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
  assert.equal(h.instance.myMatch.flatMovesString, "first-second-z-third");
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
    h.calls.map(({ request }) => request.flatMovesString),
    ["first-second", "first-second-z"],
  );
  h.acknowledge(1);
  await settle();
  assert.equal(h.calls.length, 3);
  assert.equal(
    required(h.calls[2]).request.flatMovesString,
    "first-second-z-third",
  );
  h.acknowledge(2);
  h.acknowledge(0);
  await settle();
  assert.equal(h.records.has(moveDeliveryStorageKey(scope)), false);
  assert.equal(h.instance.myMatch.fen, "third-fen");
  assert.deepEqual(h.bindings, ["login", "login", "login"]);
  assert.equal(h.reconnects.length, 0);
});

test("navigation keeps accepted delivery alive without changing the newly displayed match", async () => {
  const h = harness();
  h.send();
  await settle();
  h.instance.sessionEpoch++;
  h.instance.activeContext = null;
  const otherMatch = { fen: "other", flatMovesString: "other" };
  h.instance.myMatch = otherMatch;
  h.acknowledge(0);
  await settle();
  assert.equal(h.records.has(moveDeliveryStorageKey(scope)), false);
  assert.equal(h.instance.myMatch, otherMatch);
  assert.equal(h.reconnects.length, 0);
});

/**
 * @param {import("node:test").TestContext} t
 * @param {typeof import("../src/services/matchSyncApi.ts").readMatchSyncViaApi} readMatchSyncViaApi
 */
function detachedMove(t, readMatchSyncViaApi) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const read = t.mock.fn();
  const h = harness({
    reads: {
      readMatchSnapshotViaApi: async (request) => {
        read();
        return { ok: true, ...request, match: null };
      },
      readMatchSyncViaApi,
    },
  });
  const delivery = h.instance.getMoveDelivery(scope, initialMatch);
  t.after(() => delivery.pause());
  delivery.suspend();
  h.send();
  const flushed = delivery.flush().then(
    () => "delivered",
    (error) => error.message,
  );
  assert.throws(
    () => delivery.reconcile({ ...initialMatch, fen: "other" }),
    /baseline-conflict/,
  );
  delivery.resume();
  const original = required(h.instance.activeContext);
  h.instance.activeContext = { ...original, matchId: scope.inviteId + "2" };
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
    const other = h.instance.activeContext;
    const key = moveDeliveryStorageKey(scope);
    const stored = required(h.records.get(key));
    t.mock.timers.tick(15_000);
    await settle();
    assert.equal(checks, 1);
    t.mock.timers.tick(15_000);
    await settle();
    assert.equal(checks, 2);
    h.instance.refreshMoveDeliveries();
    t.mock.timers.tick(60_000);
    await settle();
    assert.equal(h.read.mock.callCount(), 2);
    assert.equal(await flushed, reason);
    await assert.rejects(delivery.flush(), { code: reason });
    assert.equal(h.records.get(key), stored);
    assert.equal(h.instance.activeContext, other);
    assert.deepEqual(h.reconnects, []);
    assert.equal(h.calls.length, 0);
    h.instance.activeContext = original;
    delivery.reconcile(initialMatch);
    delivery.resume();
    await settle();
    assert.equal(required(h.calls[0]).request.flatMovesString, "first-second");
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
      hostMatch: canonicalMatch(),
      guestPlayerId: scope.playerId,
      guestMatch: complete
        ? canonicalMatch({
            fen: "second-fen",
            flatMovesString: "first-second",
          })
        : null,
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
  const h = detachedMove(t, async () => detachedSnapshot(false));
  const key = moveDeliveryStorageKey(scope);
  const stored = required(h.records.get(key));
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(15_000);
    await settle();
  }
  h.instance.refreshMoveDeliveries();
  await settle();
  assert.equal(h.read.mock.callCount(), 3);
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
    h.instance.refreshMoveDeliveries();
    await settle();
    assert.equal(attempts, 1);
    t.mock.timers.tick(1_000);
    h.instance.refreshMoveDeliveries();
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
  h.instance.activeContext = h.original;
  h.delivery.reconcile(initialMatch);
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
  assert.equal(h.instance.canSendMove(scope.matchId), false);
  h.send();
  await settle();
  assert.equal(h.instance.myMatch.fen, initialMatch.fen);
  assert.equal(h.records.size, 0);
  assert.equal(h.calls.length, 0);
});

for (const [method, kind] of /** @type {const} */ ([
  ["surrender", "surrender"],
  ["startTimer", "timer"],
  ["claimVictoryByTimer", "claim"],
  ["updateRatings", "rating"],
  ["resolveWagerOutcome", "wager"],
  ["sendEndMatchIndicator", "end"],
  ["sendRematchProposal", "rematch"],
])) {
  test(`${kind} waits until accepted moves are confirmed`, async () => {
    const h = harness();
    h.send();
    const result = h.instance[method]();
    if (kind === "end") {
      assert.equal(result, true);
      assert.ok(h.records.has(rematchEndDeliveryStorageKey(scope)));
    }
    if (kind === "surrender")
      assert.equal(h.instance.myMatch.status, "surrendered");
    await settle();
    assert.equal(h.calls.length, 1);
    assert.equal(h.terminal.length, 0);
    h.acknowledge(0);
    await settle();
    assert.equal(h.terminal.length, 1);
    assert.equal(required(h.terminal[0]).kind, kind);
    if (result instanceof Promise) await result;
    if (kind === "end")
      assert.equal(h.records.has(rematchEndDeliveryStorageKey(scope)), false);
    if (kind === "surrender")
      assert.equal(h.instance.myMatch.status, "surrendered");
  });
}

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
  ["sendEndMatchIndicator", "end", { inviteId: scope.inviteId }],
  [
    "updateRatings",
    "rating",
    {
      inviteId: scope.inviteId,
      matchId: scope.matchId,
      playerId: scope.playerId,
      opponentId: "opponent",
    },
  ],
  [
    "resolveWagerOutcome",
    "wager",
    { inviteId: scope.inviteId, matchId: scope.matchId },
  ],
]);

for (const [method, kind, expectedRequest] of endingActions) {
  for (const change of ["navigation", "reconnect"]) {
    test(`accepted ${kind} stays with its original match after ${change}`, async () => {
      const h = harness();
      h.send();
      const result = h.instance[method]();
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
      if (kind === "end") assert.equal(result, true);
      const completed =
        result instanceof Promise ? result.catch((error) => error) : result;
      await settle();
      assert.equal(h.terminal.length, 0);
      h.instance.sessionEpoch++;
      h.instance.activeContext =
        change === "navigation"
          ? null
          : {
              ...required(h.instance.activeContext),
              contextId: 5,
              sessionEpoch: h.instance.sessionEpoch,
            };
      const replacement = { fen: "replacement", status: "" };
      h.instance.myMatch = replacement;
      h.acknowledge(0);
      await settle();
      assert.ok(!((await completed) instanceof Error));
      assert.equal(h.terminal.length, 1);
      assert.equal(required(h.terminal[0]).kind, kind);
      const { operationId, ...request } = required(h.terminal[0]).request;
      if (kind === "end") {
        assert.equal(operationId, required(acceptedEnd).operationId);
        assert.equal(h.records.has(rematchEndDeliveryStorageKey(scope)), false);
      } else assert.equal(operationId, undefined);
      assert.deepEqual(request, expectedRequest);
      assert.equal(h.records.has(moveDeliveryStorageKey(scope)), false);
      assert.equal(h.instance.myMatch, replacement);
      assert.equal(
        replacement.status,
        kind === "surrender" && change === "reconnect" ? "surrendered" : "",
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
      const result = h.instance[method]();
      const completed =
        result instanceof Promise ? result.catch(() => undefined) : result;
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
      await completed;
      assert.equal(h.terminal.length, 0);
      assert.equal(h.reconnects.length, 0);
      if (kind === "end")
        assert.ok(h.records.has(rematchEndDeliveryStorageKey(scope)));
      h.instance.refreshMoveDeliveries();
      for (const delivery of h.instance.moveDeliveries.values())
        delivery.pause();
      for (const delivery of h.instance.rematchEndDeliveries.values())
        delivery.pause();
    });
  }
}

test("rating settlement captures its match before authentication waits", async () => {
  const authenticationReady = deferred();
  const h = harness();
  h.instance.ensureAuthenticated = () => authenticationReady.promise;
  h.send();
  const completed = h.instance.updateRatings();
  h.instance.sessionEpoch++;
  h.instance.activeContext = {
    ...required(h.instance.activeContext),
    contextId: 5,
    sessionEpoch: h.instance.sessionEpoch,
    inviteId: "zyxwvutsrqp",
    matchId: "zyxwvutsrqp1",
  };
  h.instance.getOpponentId = () => "new-opponent";
  required(authenticationReady.resolve)();
  await settle();
  assert.equal(h.terminal.length, 0);
  h.acknowledge(0);
  await completed;
  assert.deepEqual(h.terminal, [
    {
      kind: "rating",
      request: {
        inviteId: scope.inviteId,
        matchId: scope.matchId,
        playerId: scope.playerId,
        opponentId: "opponent",
      },
    },
  ]);
});

for (const [method, kind] of /** @type {const} */ ([
  ["startTimer", "timer"],
  ["claimVictoryByTimer", "timer claim"],
  ["sendRematchProposal", "rematch proposal"],
])) {
  test(`a move barrier cannot dispatch a dependent ${kind} after its board context changes`, async () => {
    const h = harness();
    h.send();
    const result = h.instance[method]();
    const rejected =
      result instanceof Promise
        ? assert.rejects(result, /request-aborted/)
        : undefined;
    await settle();
    h.instance.sessionEpoch++;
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
  /** @type {({ status: string; timer: string; emojiId: number; fen: string; flatMovesString: string; gameVariant: string; })[]} */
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
      h.instance.myMatch = { ...serverMatch };
    },
  });
  h.send();
  assert.equal(h.instance.surrender(), true);
  await settle();
  h.instance.sessionEpoch++;
  h.instance.activeContext = {
    ...required(h.instance.activeContext),
    contextId: 5,
    sessionEpoch: h.instance.sessionEpoch,
  };
  const delivery = h.instance.moveDeliveries.get(moveDeliveryStorageKey(scope));
  h.instance.myMatch = { ...initialMatch, ...required(delivery).latest };
  serverMatch = { ...initialMatch, ...required(delivery).latest };
  h.acknowledge(0);
  await settle();
  assert.equal(h.terminal.length, 1);
  assert.equal(serverMatch.status, "");
  assert.equal(h.instance.myMatch.status, "");
  assert.equal(recovered.length, 0);
  assert.equal(h.instance.confirmedSurrenders.size, 0);

  required(pendingSurrender.resolve)();
  await settle();
  assert.equal(h.instance.myMatch.status, "surrendered");
  assert.equal(recovered.length, 1);
  assert.ok(h.instance.confirmedSurrenders.has(moveDeliveryStorageKey(scope)));
  assert.equal(h.instance.canSendMove(scope.matchId), false);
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
    h.instance.surrender();
    await settle();
    h.acknowledge(0);
    await settle();
    assert.equal(h.terminal.length, 1);
    h.instance.sessionEpoch++;
    h.instance.activeContext = {
      ...required(h.instance.activeContext),
      contextId: 5,
      sessionEpoch: h.instance.sessionEpoch,
      ...(change === "another match" ? { matchId: "abcdefghijk2" } : {}),
    };
    if (change === "another account") {
      h.sessionAuth.emit(user("other", async () => "other-token"));
    }
    const replacement = { fen: "replacement", status: "" };
    h.instance.myMatch = replacement;
    required(pendingSurrender.resolve)({ ok: true });
    await settle();
    assert.equal(h.instance.myMatch, replacement);
    assert.equal(replacement.status, "");
    assert.equal(h.reconnects.length, 0);
  });
}

test("surrender recovery rechecks the displayed match and account after its cooldown", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const change of ["none", "match", "account"]) {
    const h = harness();
    h.instance.nextMoveRecoveryAt = Date.now() + 3000;
    h.send();
    h.instance.surrender();
    await settle();
    h.instance.sessionEpoch++;
    h.instance.activeContext = {
      ...required(h.instance.activeContext),
      contextId: 5,
      sessionEpoch: h.instance.sessionEpoch,
    };
    h.instance.myMatch = { ...initialMatch };
    h.acknowledge(0);
    await settle();
    assert.equal(h.instance.myMatch.status, "surrendered");
    assert.equal(h.reconnects.length, 0);
    assert.ok(h.instance.admission);
    if (change === "match") {
      h.instance.activeContext = {
        ...required(h.instance.activeContext),
        matchId: "abcdefghijk2",
      };
    } else if (change === "account") {
      h.sessionAuth.emit(user("other", async () => "other-token"));
    }
    t.mock.timers.tick(3000);
    await settle();
    assert.equal(h.reconnects.length, change === "none" ? 1 : 0);
    assert.equal(h.instance.admission, null);
  }
});

test("confirmed terminal cancellation releases ending actions without calling the move delivered", async () => {
  const h = harness();
  h.send();
  const rating = h.instance.updateRatings();
  await settle();
  const delivery = h.instance.moveDeliveries.get(moveDeliveryStorageKey(scope));
  const revision = required(delivery).confirmationVersion;
  required(h.calls[0]).pending.reject(
    new GameplayApiError("failed-precondition", "match-move-finished"),
  );
  await rating;
  assert.equal(required(h.terminal.at(-1)).kind, "rating");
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
    const delivery = required(
      h.instance.moveDeliveries.get(moveDeliveryStorageKey(scope)),
    );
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
    assert.equal(h.instance.canSendMove(scope.matchId), false);
    assert.equal(h.instance.canSendMove(scope.matchId), false);
    assert.ok(h.instance.admission);
    assert.equal(h.instance.myMatch.flatMovesString, "first-second");
    if (navigate) h.instance.activeContext = null;
    t.mock.timers.tick(2999);
    assert.equal(h.reconnects.length, 1);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(h.reconnects.length, navigate ? 1 : 2);
    assert.equal(h.instance.admission, null);
    assert.equal(h.calls.length, 1);
    h.acknowledge(0);
    await settle();
  }
});

test("own-state recovery waits out reconnect cooldown and still respects navigation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const navigate of [false, true]) {
    const h = harness();
    h.instance.nextMoveRecoveryAt = Date.now() + 3000;
    h.send();
    await settle();
    const delivery = h.instance.moveDeliveries.get(
      moveDeliveryStorageKey(scope),
    );
    required(delivery).reconcile({
      fen: "remote-next",
      flatMovesString: "first-second-third",
    });
    assert.equal(h.reconnects.length, 0);
    assert.ok(h.instance.admission);
    if (navigate) h.instance.activeContext = null;
    t.mock.timers.tick(3000);
    await settle();
    assert.equal(h.reconnects.length, navigate ? 0 : 1);
    assert.equal(h.instance.admission, null);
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
