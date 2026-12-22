import {
  createTestConnection,
  createTestSessionAuth,
  createTestSessionUser,
} from "./fixtures/connection.mjs";
import {
  canonicalMatch,
  canonicalProfile,
  required,
} from "./fixtures/canonicalData.mjs";
import { createConnectionWagerClientHarness } from "./wagerClientHarness.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import {
  MoveDelivery,
  moveDeliveryStorageKey,
} from "../src/connection/moveDelivery.ts";

registerTypeScriptTestHooks();

/**
 * @typedef {typeof import("../src/connection/connection.ts").connection} SourceConnection
 * @typedef {import("@mons/shared/game-sessions").GameSessionMatch} Match
 * @typedef {import("@mons/shared/profiles").PlayerProfile} Profile
 * @typedef {import("@mons/shared/match-sync").MatchSyncSnapshot} Snapshot
 * @typedef {ConstructorParameters<typeof import("../src/connection/matchSyncChannel.ts").MatchSyncChannel>[0]} ChannelDependencies
 * @typedef {{dependencies: ChannelDependencies; signal: AbortSignal; stops: number; refreshes: number; stop(): void; refresh(): void; emit(value: Snapshot): void}} ChannelProbe
 * @typedef {{observeMatch: SourceConnection["observeMatch"]; ensureMatchSyncSubscription: SourceConnection["ensureMatchSyncSubscription"]; stopObservingAllMatches: SourceConnection["stopObservingAllMatches"]; getCachedHistoricalMatchPair: SourceConnection["getCachedHistoricalMatchPair"]; detachFromMatchSession: SourceConnection["detachFromMatchSession"]; tryNavigateWatchOnlyToLatestApprovedMatch: SourceConnection["tryNavigateWatchOnlyToLatestApprovedMatch"]; subscribeToAuthChanges: SourceConnection["subscribeToAuthChanges"]; setSameProfilePlayerUid: SourceConnection["setSameProfilePlayerUid"]; getSameProfilePlayerUid: SourceConnection["getSameProfilePlayerUid"]; getUserBoundAuthTokenProvider: SourceConnection["getUserBoundAuthTokenProvider"]; getPlayerProfileWithRetry: SourceConnection["getPlayerProfileWithRetry"]; observeInviteMetadata: SourceConnection["observeInviteMetadata"]; observeInviteReactions: SourceConnection["observeInviteReactions"]; cleanupInviteMetadataObserver: SourceConnection["cleanupInviteMetadataObserver"]; cleanupInviteReactionObserver: SourceConnection["cleanupInviteReactionObserver"]; refreshMoveDeliveries: SourceConnection["refreshMoveDeliveries"]; refreshRematchEndDeliveries: SourceConnection["refreshRematchEndDeliveries"]; logContextEvent: SourceConnection["logContextEvent"]; flushPendingMoves: SourceConnection["flushPendingMoves"]; sessionEpoch: SourceConnection["sessionEpoch"]; nextContextId: SourceConnection["nextContextId"]; activeContext: SourceConnection["activeContext"]; currentUid: SourceConnection["currentUid"]; loginUid: SourceConnection["loginUid"]; inviteId: SourceConnection["inviteId"]; matchId: SourceConnection["matchId"]; myMatch: SourceConnection["myMatch"]; observedMatchSnapshots: SourceConnection["observedMatchSnapshots"]; wagerClient: SourceConnection["wagerClient"]; auth: ReturnType<typeof createTestSessionAuth>; latestInvite: (import("@mons/shared/rematches").RematchInviteData & {inviteId:string; hostId: string; guestId: string | null}) | null; moveDeliveries: SourceConnection["moveDeliveries"]}} FixtureConnection
 */
/** @param {Match["color"]} color @param {Partial<Match>} [changes] @returns {Match} */
const match = (color, changes = {}) =>
  canonicalMatch({ version: 2, color, fen: "initial", ...changes });
/** @param {Partial<Snapshot>} [changes] @returns {Snapshot} */
const snapshot = (changes = {}) => ({
  inviteId: "invite",
  matchId: "invite",
  revision: 1,
  hostPlayerId: "host",
  guestPlayerId: "guest",
  hostMatch: match("white"),
  guestMatch: match("black"),
  ...changes,
});
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** @param {{role?: "host" | "guest" | "watch"; paired?: boolean; onMatch?: (connection: FixtureConnection, value: Match, playerId: string) => void; profile?: (uid: string) => Promise<Profile | null>}} [options] */
function harness({ role = "watch", paired = true, onMatch, profile } = {}) {
  /** @type {FixtureConnection} */
  let connection;
  const sessionAuth = createTestSessionAuth(createTestSessionUser("login"));
  /** @type {ChannelProbe[]} */
  const channels = [];
  /** @type {Array<{value: Match; playerId: string; matchId: string; cached: ReturnType<SourceConnection["getCachedHistoricalMatchPair"]>}>} */
  const deliveries = [];
  /** @type {Array<{uid: string; isCurrent: () => boolean}>} */
  const profileReads = [];
  /** @type {Array<Parameters<typeof import("../src/game/board.ts").didGetPlayerProfile>>} */
  const profiles = [];
  /** @type {Array<Parameters<typeof import("../src/services/matchSyncApi.ts").readMatchSyncViaApi>>} */
  const reads = [];
  /** @type {Map<string, number>} */
  const counters = new Map();
  /** @type {import("../src/connection/connectionModels.ts").OwnMatchUpdate[]} */
  const ownUpdates = [];
  const noop = () => {};
  class Channel {
    /** @param {ChannelDependencies} dependencies */
    constructor(dependencies) {
      this.dependencies = dependencies;
      this.controller = new AbortController();
      this.stops = 0;
      this.refreshes = 0;
      channels.push(this);
    }
    get signal() {
      return this.controller.signal;
    }
    stop() {
      this.stops++;
      this.controller.abort();
    }
    refresh() {
      this.refreshes++;
    }
    /** @param {Snapshot} value */
    emit(value) {
      this.dependencies.onSnapshot(value);
    }
  }
  /** @satisfies {import("./fixtures/connection.mjs").TestConnectionServices} */
  const dependencies = {
    sessionAuth,
    MatchSyncChannel: Channel,
    /** @type {typeof import("../src/game/gameController.ts").didReceiveMatchUpdates} */
    didReceiveMatchUpdates: (matches, matchId, isActive, ownUpdate) => {
      if (ownUpdate) ownUpdates.push(ownUpdate);
      for (const [playerId, value] of matches) {
        if (!isActive()) return;
        deliveries.push({
          value,
          playerId,
          matchId,
          cached: connection.getCachedHistoricalMatchPair(matchId),
        });
        onMatch?.(connection, value, playerId);
      }
    },
    didGetPlayerProfile: (
      /** @type {Parameters<typeof import("../src/game/board.ts").didGetPlayerProfile>} */ ...args
    ) => profiles.push(args),
    readMatchSyncViaApi: (
      /** @type {Parameters<typeof import("../src/services/matchSyncApi.ts").readMatchSyncViaApi>} */ ...args
    ) => {
      reads.push(args);
      return Promise.resolve({ ok: true, snapshot: snapshot() });
    },
    incrementLifecycleCounter: (/** @type {string} */ name) =>
      counters.set(name, (counters.get(name) ?? 0) + 1),
    decrementLifecycleCounter: (/** @type {string} */ name) =>
      counters.set(name, (counters.get(name) ?? 0) - 1),
  };
  /** @type {import("../src/connection/matchRuntimeContext.ts").MatchRuntimeContext} */
  const context = {
    contextId: 1,
    sessionEpoch: 1,
    inviteId: "invite",
    matchId: "invite",
    loginUid: "login",
    actorUid: role === "watch" ? null : role,
    role,
    canWrite: role !== "watch",
    createdAtMs: 0,
  };
  const scope = {
    inviteId: context.inviteId,
    matchId: context.matchId,
    loginUid: context.loginUid,
    playerId: context.actorUid ?? "host",
  };
  const initial = match(role === "guest" ? "black" : "white");
  const journal = new MoveDelivery(scope, initial, {
    storage: { getItem: () => null, setItem: noop, removeItem: noop },
    isAuthorized: () => true,
    isOnline: () => false,
    submit: async () => assert.fail("unexpected submission"),
    read: async () => assert.fail("unexpected read"),
    onError: (error) => assert.fail(error),
    onRemoteAdvance: () => assert.fail("unexpected reconnect"),
  });
  journal.enqueue("optimistic", "optimistic");
  const journalKey = moveDeliveryStorageKey(scope);
  connection = Object.assign(
    /** @type {FixtureConnection} */ (
      /** @type {unknown} */ (createTestConnection(dependencies))
    ),
    /** @satisfies {Partial<FixtureConnection>} */ ({
      currentUid: "login",
      loginUid: "login",
      sessionEpoch: 1,
      nextContextId: 2,
      activeContext: context,
      inviteId: "invite",
      matchId: "invite",
      latestInvite: {
        inviteId: "invite",
        hostId: "host",
        guestId: paired ? "guest" : null,
        hostRematches: { state: "open", indices: [1] },
        guestRematches: { state: "open", indices: [1] },
      },
      myMatch: context.canWrite ? { ...initial, ...journal.latest } : null,
      moveDeliveries: new Map([[journalKey, journal]]),
      setSameProfilePlayerUid: noop,
      getSameProfilePlayerUid() {
        return connection.activeContext?.canWrite
          ? connection.activeContext.actorUid
          : null;
      },
      getPlayerProfileWithRetry(uid, isCurrent) {
        profileReads.push({ uid, isCurrent });
        return profile
          ? profile(uid)
          : Promise.resolve(canonicalProfile({ id: uid }));
      },
      observeInviteMetadata: noop,
      observeInviteReactions: noop,
      cleanupInviteMetadataObserver: noop,
      cleanupInviteReactionObserver: noop,
      refreshMoveDeliveries: noop,
      refreshRematchEndDeliveries: noop,
      flushPendingMoves: async () => assert.fail("unexpected move flush"),
      logContextEvent: noop,
    }),
  );

  const wagerHarness = createConnectionWagerClientHarness(connection, {
    createWagerChannel: () => ({ stop: noop, requestRefresh: noop }),
  });
  connection.wagerClient = wagerHarness.client;
  return {
    connection,
    context,
    channels,
    deliveries,
    profileReads,
    profiles,
    reads,
    journal,
    journalKey,
    ownUpdates,
    observerCount: () => counters.get("connectionObservers") ?? 0,
    /**
     * @param {string} uid
     */
    emitAuth(uid) {
      sessionAuth.emit(uid ? createTestSessionUser(uid) : null);
    },
  };
}

test("spectators share one channel and cache both actor records before the first hydration callback", async () => {
  const h = harness();
  h.connection.observeMatch("host", "invite");
  h.connection.observeMatch("guest", "invite");
  h.connection.observeMatch("guest", "invite");
  assert.equal(h.channels.length, 1);
  assert.equal(h.observerCount(), 1);
  assert.deepEqual(
    [...required(h.channels[0]).dependencies.requiredPlayerIds()],
    ["host", "guest"],
  );
  required(h.channels[0]).emit(snapshot());
  assert.deepEqual(
    h.deliveries.map((value) => value.playerId),
    ["host", "guest"],
  );
  assert.deepEqual(
    required(required(h.deliveries[0]).cached).hostMatch,
    match("white"),
  );
  assert.deepEqual(
    required(required(h.deliveries[0]).cached).guestMatch,
    match("black"),
  );
  await flush();
  assert.deepEqual(
    h.profileReads.map((value) => value.uid),
    ["host", "guest"],
  );
  assert.equal(h.profiles.length, 2);
  const channel = h.channels[0];
  await required(channel).dependencies.readMatches(required(channel).signal);
  assert.equal(required(h.reads[0])[0], "invite");
  assert.equal(required(h.reads[0])[1], "invite");
  assert.equal(
    required(required(h.reads[0])[3]).signal,
    required(channel).signal,
  );
  assert.deepEqual(
    await required(required(channel).dependencies.getProtocols)(false),
    ["mons-match-sync-v2", "bearer.header.payload.signature", "mons-data-v1"],
  );
});

test("bootstrap hydrates both spectator actors immediately using one seeded subscription", () => {
  const h = harness();
  const seed = snapshot();
  h.connection.observeMatch("host", "invite", h.context, seed, ["guest"]);
  assert.equal(h.channels.length, 1);
  assert.equal(required(h.channels[0]).refreshes, 0);
  assert.equal(required(h.channels[0]).dependencies.initialSnapshot, seed);
  assert.deepEqual(
    [...required(h.channels[0]).dependencies.requiredPlayerIds()],
    ["host", "guest"],
  );
  assert.equal(h.deliveries.length, 2);
  assert.deepEqual(
    required(required(h.deliveries[0]).cached).hostMatch,
    seed.hostMatch,
  );
  assert.deepEqual(
    required(required(h.deliveries[0]).cached).guestMatch,
    seed.guestMatch,
  );
});

test("bootstrap hydrates an opponent with reconciled own moves before any network callback", () => {
  const h = harness({ role: "host" });
  const own = h.connection.myMatch;
  h.connection.observeMatch("guest", "invite", h.context, snapshot());
  assert.equal(h.deliveries.length, 1);
  assert.equal(required(h.deliveries[0]).playerId, "guest");
  assert.deepEqual(required(required(h.deliveries[0]).cached).hostMatch, own);
  assert.equal(h.connection.observedMatchSnapshots.has("invite_host"), false);
  assert.equal(required(h.channels[0]).refreshes, 0);
});

test("a superseded bootstrap stops actor delivery and profile work even before the context rotates", () => {
  let bootstrapActive = true;
  const h = harness({
    onMatch: () => {
      bootstrapActive = false;
    },
  });
  h.connection.observeMatch(
    "host",
    "invite",
    h.context,
    snapshot(),
    ["guest"],
    () => bootstrapActive,
  );
  assert.equal(h.connection.activeContext, h.context);
  assert.equal(h.deliveries.length, 1);
  assert.equal(required(h.deliveries[0]).playerId, "host");
  assert.deepEqual(h.profileReads, []);
  h.connection.detachFromMatchSession();
});

test("participant pair delivery only observes the opponent and preserves optimistic actor state and journal", () => {
  const h = harness({ role: "host" });
  const optimistic = h.connection.myMatch;
  h.connection.observeMatch("host", "invite");
  assert.equal(h.channels.length, 0);
  h.connection.observeMatch("guest", "invite");
  required(h.channels[0]).emit(
    snapshot({ hostMatch: match("white", { fen: "behind" }) }),
  );
  assert.deepEqual(
    h.deliveries.map((value) => value.playerId),
    ["guest"],
  );
  assert.equal(h.connection.observedMatchSnapshots.has("invite_host"), false);
  assert.equal(h.connection.myMatch, optimistic);
  assert.deepEqual(
    required(required(h.deliveries[0]).cached).hostMatch,
    optimistic,
  );
  assert.equal(h.connection.moveDeliveries.get(h.journalKey), h.journal);
  assert.equal(h.journal.hasPendingMoves, true);
});

for (const role of /** @type {const} */ (["host", "guest"])) {
  test(`a live extension of the ${role}'s own moves recovers both sides in place once`, () => {
    const h = harness({ role });
    const opponent = role === "host" ? "guest" : "host";
    const side = role === "host" ? "hostMatch" : "guestMatch";
    h.connection.observeMatch(opponent, "invite");
    const channel = required(h.channels[0]);
    const own = required(h.connection.myMatch);
    const advanced = {
      ...own,
      flatMovesString: "optimistic-z",
      fen: "initial",
    };
    const update = snapshot({ [side]: advanced, revision: 2 });
    channel.emit(snapshot({ [side]: { ...own } }));
    assert.equal(h.journal.hasPendingMoves, true);
    assert.deepEqual(h.ownUpdates, []);
    channel.emit(update);
    channel.emit(update);
    assert.deepEqual(h.ownUpdates, [{ match: advanced, movesAdvanced: true }]);
    assert.equal(h.journal.hasPendingMoves, false);
    assert.deepEqual(h.journal.latest, {
      fen: advanced.fen,
      flatMovesString: advanced.flatMovesString,
    });
    assert.deepEqual(h.connection.myMatch, advanced);
    assert.notEqual(h.connection.myMatch, advanced);
    assert.deepEqual(required(h.deliveries[1]).cached?.[side], advanced);
    assert.ok(h.deliveries.every(({ playerId }) => playerId === opponent));
    assert.equal(
      h.connection.observedMatchSnapshots.has(`invite_${role}`),
      false,
    );
    assert.equal(channel.refreshes, 0);
    assert.equal(channel.stops, 0);
    assert.deepEqual(h.reads, []);
  });
}

test("actor recovery preserves a local surrender without changing the remote record", () => {
  const h = harness({ role: "host" });
  required(h.connection.myMatch).status = "surrendered";
  h.connection.observeMatch("guest", "invite");
  const actor = match("white", { flatMovesString: "optimistic-next" });
  required(h.channels[0]).emit(snapshot({ hostMatch: actor }));
  assert.equal(required(h.ownUpdates[0]).match.status, "surrendered");
  assert.equal(actor.status, "active");
});

test("timer and surrender updates preserve pending moves and do not replay their echoes", () => {
  for (const role of /** @type {const} */ (["host", "guest"])) {
    const h = harness({ role });
    const side = role === "host" ? "hostMatch" : "guestMatch";
    h.connection.observeMatch(role === "host" ? "guest" : "host", "invite");
    const channel = required(h.channels[0]);
    const local = required(h.connection.myMatch);
    const running = /** @type {const} */ ({
      state: "running",
      turnNumber: 2,
      deadlineAtMs: 1000,
    });
    const timer = { ...local, timer: running };
    channel.emit(snapshot({ [side]: timer, revision: 2 }));
    channel.emit(snapshot({ [side]: structuredClone(timer), revision: 3 }));
    const terminal =
      role === "host"
        ? { timer: { state: "finished" } }
        : { status: "surrendered" };
    const final = { ...timer, ...terminal };
    channel.emit(snapshot({ [side]: final, revision: 4 }));
    channel.emit(snapshot({ [side]: structuredClone(final), revision: 5 }));
    assert.deepEqual(h.ownUpdates, [
      { match: timer, movesAdvanced: false },
      { match: final, movesAdvanced: false },
    ]);
    assert.deepEqual(h.connection.myMatch, final);
    assert.equal(h.journal.hasPendingMoves, true);
    assert.equal(h.journal.confirmationVersion, 0);
    assert.equal(h.journal.latest.flatMovesString, local.flatMovesString);
  }
});

test("null actors remain absent and later records hydrate without inventing moves or resetting a journal", () => {
  const h = harness();
  h.connection.observeMatch("host", "invite");
  h.connection.observeMatch("guest", "invite");
  required(h.channels[0]).emit(snapshot({ hostMatch: null, guestMatch: null }));
  assert.equal(h.deliveries.length, 0);
  assert.equal(h.connection.getCachedHistoricalMatchPair("invite"), null);
  required(h.channels[0]).emit(snapshot({ revision: 2, guestMatch: null }));
  assert.equal(h.deliveries.length, 1);
  assert.equal(required(required(h.deliveries[0]).cached).guestMatch, null);
  required(h.channels[0]).emit(snapshot({ revision: 3 }));
  assert.equal(
    required(required(required(h.deliveries.at(-1)).cached).guestMatch).color,
    "black",
  );
  required(h.channels[0]).emit(
    snapshot({ revision: 4, hostMatch: null, guestMatch: null }),
  );
  assert.equal(h.connection.observedMatchSnapshots.size, 0);
  assert.equal(h.deliveries.length, 3);
  assert.equal(h.journal.hasPendingMoves, true);
});

test("a late guest joins the existing spectator channel and requests current HTTP hydration", () => {
  const h = harness({ paired: false });
  h.connection.observeMatch("host", "invite");
  required(h.channels[0]).emit(
    snapshot({ guestPlayerId: null, guestMatch: null }),
  );
  required(h.connection.latestInvite).guestId = "guest";
  h.connection.observeMatch("guest", "invite");
  assert.equal(h.channels.length, 1);
  assert.equal(required(h.channels[0]).refreshes, 1);
  required(h.channels[0]).emit(snapshot({ revision: 2 }));
  assert.deepEqual(
    required(required(h.deliveries.at(-1)).cached).guestMatch,
    match("black"),
  );
});

test("a waiting host buffers the paired snapshot until the guest metadata agrees", async () => {
  const h = harness({ role: "host", paired: false });
  h.connection.ensureMatchSyncSubscription(
    h.context,
    [],
    snapshot({ guestPlayerId: null, guestMatch: null }),
  );
  assert.equal(h.channels.length, 1);
  required(h.channels[0]).emit(snapshot({ revision: 2 }));
  assert.equal(h.deliveries.length, 0);
  assert.equal(h.connection.observedMatchSnapshots.size, 0);
  required(h.connection.latestInvite).guestId = "guest";
  h.connection.observeMatch("guest", "invite");
  assert.equal(h.channels.length, 1);
  assert.equal(required(h.channels[0]).refreshes, 0);
  assert.equal(h.deliveries.length, 1);
  assert.equal(required(h.deliveries[0]).playerId, "guest");
  assert.deepEqual(
    required(required(h.deliveries[0]).cached).guestMatch,
    match("black"),
  );
  await flush();
  assert.deepEqual(
    h.profileReads.map(({ uid }) => uid),
    ["guest"],
  );
});

test("a waiting host retains its socket and recovery read when metadata arrives first", () => {
  const h = harness({ role: "host", paired: false });
  h.connection.ensureMatchSyncSubscription(
    h.context,
    [],
    snapshot({ guestPlayerId: null, guestMatch: null }),
  );
  required(h.connection.latestInvite).guestId = "guest";
  h.connection.observeMatch("guest", "invite");
  assert.equal(h.channels.length, 1);
  assert.equal(required(h.channels[0]).refreshes, 1);
  assert.equal(h.deliveries.length, 0);
  required(h.channels[0]).emit(snapshot({ revision: 2 }));
  assert.equal(h.deliveries.length, 1);
  assert.deepEqual(
    required(required(h.deliveries[0]).cached).guestMatch,
    match("black"),
  );
});

test("spectator rematch navigation replaces the channel and ignores all old match callbacks", () => {
  const h = harness();
  h.connection.observeMatch("host", "invite");
  h.connection.observeMatch("guest", "invite");
  const previous = h.channels[0];
  required(previous).emit(snapshot());
  assert.equal(h.connection.tryNavigateWatchOnlyToLatestApprovedMatch(), true);
  assert.equal(required(previous).stops, 1);
  assert.equal(required(previous).signal.aborted, true);
  assert.equal(h.channels.length, 2);
  assert.equal(required(h.channels[1]).dependencies.matchId, "invite1");
  assert.equal(typeof required(h.channels[1]).dependencies.feed, "function");
  assert.deepEqual(
    [...required(h.channels[1]).dependencies.requiredPlayerIds()],
    ["host", "guest"],
  );
  assert.equal(h.observerCount(), 1);
  assert.equal(h.connection.observedMatchSnapshots.size, 0);
  required(previous).emit(snapshot({ revision: 100 }));
  assert.equal(h.deliveries.length, 2);
  required(h.channels[1]).emit(snapshot({ matchId: "invite1" }));
  assert.equal(h.deliveries.length, 4);
  assert.equal(required(h.deliveries.at(-1)).matchId, "invite1");
  h.connection.detachFromMatchSession();
  assert.equal(required(h.channels[1]).stops, 1);
  assert.equal(h.observerCount(), 0);
  assert.equal(h.connection.observedMatchSnapshots.size, 0);
});

test("navigation during the first actor callback cannot deliver the second actor into the new view", () => {
  const h = harness({
    onMatch: (connection) => connection.detachFromMatchSession(),
  });
  h.connection.observeMatch("host", "invite");
  h.connection.observeMatch("guest", "invite");
  required(h.channels[0]).emit(snapshot());
  assert.equal(h.deliveries.length, 1);
  assert.equal(h.connection.observedMatchSnapshots.size, 0);
  assert.equal(required(h.channels[0]).stops, 1);
  assert.equal(h.observerCount(), 0);
});

test("the connection and its original wager and event clients follow the same auth session", () => {
  const login = createTestSessionUser("login");
  const sessionAuth = createTestSessionAuth(login);
  const connection = createTestConnection({
    sessionAuth,
    incrementLifecycleCounter() {},
    decrementLifecycleCounter() {},
  });
  const wagerAuth = connection["wagerClient"]["dependencies"].auth;
  const events = connection["eventClient"];
  assert.equal(wagerAuth, sessionAuth);
  assert.equal(events["eventAuthUser"], login);
  assert.equal(connection.isCurrentAuthUser(login.uid), true);

  /** @type {Array<string | null>} */
  const changes = [];
  const unsubscribe = connection.subscribeToAuthChanges((uid) =>
    changes.push(uid),
  );
  const replacement = createTestSessionUser("other");
  sessionAuth.emit(replacement);
  assert.deepEqual(changes, [replacement.uid]);
  assert.equal(connection.isCurrentAuthUser(replacement.uid), true);
  assert.equal(wagerAuth.currentUser, replacement);
  assert.equal(events["eventAuthUser"], replacement);

  unsubscribe();
  sessionAuth.emit(null);
  assert.deepEqual(changes, [replacement.uid]);
  assert.equal(connection.isCurrentAuthUser(replacement.uid), false);
  assert.equal(wagerAuth.currentUser, null);
  assert.equal(events["eventAuthUser"], null);
});

test("authentication replacement stops the channel and prevents late profile or match callbacks", async () => {
  /** @type {PromiseWithResolvers<Profile | null>} */
  const pendingProfile = Promise.withResolvers();
  const { promise: profile, resolve: resolveProfile } = pendingProfile;
  const h = harness({ profile: () => profile });
  const unsubscribe = h.connection.subscribeToAuthChanges(() => {});
  h.connection.observeMatch("host", "invite");
  h.connection.observeMatch("guest", "invite");
  h.emitAuth("other-login");
  assert.equal(required(h.channels[0]).stops, 1);
  assert.equal(h.observerCount(), 0);
  required(h.channels[0]).emit(snapshot());
  required(resolveProfile)(canonicalProfile({ id: "old" }));
  await flush();
  assert.equal(h.profiles.length, 0);
  assert.equal(h.deliveries.length, 0);
  assert.equal(h.connection.moveDeliveries.get(h.journalKey), h.journal);
  unsubscribe();
});

test("mismatched invite, match or session epochs cannot update the active match cache", () => {
  const h = harness();
  h.connection.observeMatch("host", "invite");
  required(h.channels[0]).emit(snapshot({ inviteId: "other" }));
  required(h.channels[0]).emit(snapshot({ matchId: "invite1" }));
  required(h.channels[0]).emit(snapshot({ hostPlayerId: "other" }));
  required(h.channels[0]).emit(snapshot({ guestPlayerId: "other" }));
  h.connection.sessionEpoch++;
  required(h.channels[0]).emit(snapshot());
  assert.equal(h.connection.observedMatchSnapshots.size, 0);
  assert.equal(h.deliveries.length, 0);
  h.connection.stopObservingAllMatches();
  h.connection.stopObservingAllMatches();
  assert.equal(required(h.channels[0]).stops, 1);
  assert.equal(h.observerCount(), 0);
});
