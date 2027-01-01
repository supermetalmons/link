import {
  activateTestMatch,
  createTestConnection,
  createTestConnectionHarness,
  createTestSessionAuth,
  createTestSessionUser,
} from "./fixtures/connection.mjs";
import {
  canonicalMatch,
  canonicalProfile,
  required,
} from "./fixtures/canonicalData.mjs";
import { createWagerClientHarness } from "./wagerClientHarness.mjs";
import {
  canonicalScoreMatchPair,
  manaTurn,
} from "./fixtures/completedMatchPair.mjs";
import { whiteOpening } from "./support/matchScenarios.ts";
import assert from "node:assert/strict";
import { Game } from "mons-rules";
import test from "node:test";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import { MoveDelivery } from "../src/connection/moveDelivery.ts";

registerTypeScriptTestHooks();

/**
 * @typedef {typeof import("../src/connection/connection.ts").connection} SourceConnection
 * @typedef {import("@mons/shared/game-sessions").GameSessionMatch} Match
 * @typedef {import("@mons/shared/profiles").PlayerProfile} Profile
 * @typedef {import("@mons/shared/match-sync").MatchSyncSnapshot} Snapshot
 * @typedef {import("../src/connection/connectionModels.ts").LiveMatchUpdate} LiveMatchUpdate
 * @typedef {LiveMatchUpdate & {cached: ReturnType<SourceConnection["matchClient"]["getCachedHistoricalMatchPair"]>; isActive(): boolean}} Delivery
 * @typedef {ConstructorParameters<typeof import("../src/connection/matchSyncChannel.ts").MatchSyncChannel>[0]} ChannelDependencies
 * @typedef {{dependencies: ChannelDependencies; signal: AbortSignal; stops: number; refreshes: number; stop(): void; refresh(): void; emit(value: Snapshot): void}} ChannelProbe
 */
/** @param {Match["color"]} color @param {Partial<Match>} [changes] @returns {Match} */
const match = (color, changes = {}) =>
  canonicalMatch({ version: 2, color, ...changes });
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
const firstWhiteMove = "l10,5;l9,4";
const secondWhiteMove = "l9,4;l8,5";

/** @param {{role?: "host" | "guest" | "watch"; paired?: boolean; initialOwn?: Match; onMatch?: (connection: SourceConnection) => void; profile?: (uid: string) => Promise<Profile | null>}} [options] */
function harness({
  role = "watch",
  paired = true,
  initialOwn,
  onMatch,
  profile,
} = {}) {
  /** @type {SourceConnection} */
  let connection;
  const sessionAuth = createTestSessionAuth(createTestSessionUser("login"));
  /** @type {ChannelProbe[]} */
  const channels = [];
  /** @type {Delivery[]} */
  const deliveries = [];
  /** @type {Array<{uid: string; isCurrent: () => boolean}>} */
  const profileReads = [];
  /** @type {Array<Parameters<typeof import("../src/game/board.ts").didGetPlayerProfile>>} */
  const profiles = [];
  /** @type {Array<Parameters<typeof import("../src/services/matchSyncApi.ts").readMatchSyncViaApi>>} */
  const reads = [];
  /** @type {Map<string, number>} */
  const counters = new Map();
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
    retryRepair() {
      this.refreshes++;
      this.dependencies.onRepairStalled?.(false);
    }
    /** @param {Snapshot} value */
    emit(value) {
      this.dependencies.onSnapshot(value);
    }
    /** @param {Snapshot} value */
    acceptRecovery(value) {
      this.emit(value);
    }
  }
  /** @satisfies {import("./fixtures/connection.mjs").TestConnectionServices} */
  const dependencies = {
    sessionAuth,
    MatchSyncChannel: Channel,
    /** @type {typeof import("../src/game/gameController.ts").didReceiveMatchUpdates} */
    didReceiveMatchUpdates: (update, isActive) => {
      assert.ok(isActive());
      deliveries.push({
        ...update,
        cached: connection.matchClient.getCachedHistoricalMatchPair(
          update.snapshot.matchId,
        ),
        isActive,
      });
      onMatch?.(connection);
      return false;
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
  const initial = initialOwn ?? match(role === "guest" ? "black" : "white");
  class OfflineDelivery extends MoveDelivery {
    /** @param {ConstructorParameters<typeof MoveDelivery>} args */
    constructor(...args) {
      super(args[0], args[1], {
        storage: { getItem: () => null, setItem: noop, removeItem: noop },
        isAuthorized: () => true,
        isOnline: () => false,
        submit: async () => assert.fail("unexpected submission"),
        read: async () => assert.fail("unexpected read"),
        onError: (error, kind) => {
          assert.equal(kind, "paused");
          assert.match(String(error), /move-authentication-changed/);
        },
        onRemoteAdvance: () => assert.fail("unexpected reconnect"),
      });
    }
  }
  class PassiveChannel {
    usingSharedSocket = true;
    stop() {}
  }
  const { wagerStore, inventory, api } =
    createWagerClientHarness().dependencies;
  const fixture = createTestConnectionHarness({
    ...dependencies,
    MoveDelivery: OfflineDelivery,
    InviteReactionChannel: PassiveChannel,
    InviteMetadataChannel: PassiveChannel,
    inventory,
    wager: {
      wagerStore,
      api,
      createWagerChannel: () => ({ stop: noop, requestRefresh: noop }),
    },
  });
  connection = fixture.instance;
  fixture.profileClient.getPlayerProfileWithRetry = (uid, isCurrent) => {
    profileReads.push({ uid, isCurrent });
    return profile
      ? profile(uid)
      : Promise.resolve(canonicalProfile({ id: uid }));
  };
  const journal = fixture.writes.journals.open(scope, initial);
  if (!initialOwn) {
    const first =
      role === "guest" ? manaTurn(4).hostMatch : whiteOpening([firstWhiteMove]);
    journal.enqueue(first.flatMovesString, first.fen);
  }
  const live = activateTestMatch(connection, context, {
    guestId: paired ? "guest" : null,
    hostRematches: { state: "open", indices: [1] },
    guestRematches: { state: "open", indices: [1] },
    myMatch: context.canWrite ? { ...initial, ...journal.latest } : null,
  });
  return {
    connection,
    services: fixture.services,
    writes: fixture.writes,
    currentBoard: fixture.board,
    live,
    board: live.board,
    context,
    channels,
    deliveries,
    profileReads,
    profiles,
    reads,
    journal,
    observerCount: () => counters.get("connectionObservers") ?? 0,
    /**
     * @param {string} uid
     */
    emitAuth(uid) {
      sessionAuth.emit(uid ? createTestSessionUser(uid) : null);
    },
  };
}

test("spectators receive one revision with both actors already cached", async () => {
  const h = harness();
  h.board.observe(["host"]);
  h.board.observe(["guest"]);
  h.board.observe(["guest"]);
  assert.equal(h.channels.length, 1);
  assert.equal(h.observerCount(), 1);
  assert.deepEqual(
    [...required(h.channels[0]).dependencies.requiredPlayerIds()],
    ["host", "guest"],
  );
  required(h.channels[0]).emit(snapshot());
  assert.equal(h.deliveries.length, 1);
  const delivery = required(h.deliveries[0]);
  assert.deepEqual(delivery.snapshot, snapshot());
  assert.equal(delivery.actorUid, null);
  assert.equal(delivery.ownChange, null);
  assert.deepEqual(required(delivery.cached).hostMatch, match("white"));
  assert.deepEqual(required(delivery.cached).guestMatch, match("black"));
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
  h.board.observe(["host", "guest"], seed);
  assert.equal(h.channels.length, 1);
  assert.equal(required(h.channels[0]).refreshes, 0);
  assert.equal(required(h.channels[0]).dependencies.initialSnapshot, seed);
  assert.deepEqual(
    [...required(h.channels[0]).dependencies.requiredPlayerIds()],
    ["host", "guest"],
  );
  assert.equal(h.deliveries.length, 1);
  assert.deepEqual(required(h.deliveries[0]).snapshot, seed);
  assert.deepEqual(
    required(required(h.deliveries[0]).cached).hostMatch,
    seed.hostMatch,
  );
  assert.deepEqual(
    required(required(h.deliveries[0]).cached).guestMatch,
    seed.guestMatch,
  );
});

test("expanding observation exposes the other actor once at the same revision", () => {
  const h = harness();
  const seed = snapshot();
  h.board.observe(["host"], seed);
  const channel = required(h.channels[0]);
  channel.emit(structuredClone(seed));
  assert.equal(h.board.player("guest"), null);
  h.board.observe(["guest"]);
  channel.emit(structuredClone(seed));
  assert.equal(channel.refreshes, 0);
  assert.deepEqual(
    h.deliveries.map((delivery) => delivery.snapshot),
    [{ ...seed, guestMatch: null }, seed],
  );
});

test("an expanded spectator subscription still requires the first player", () => {
  const h = harness();
  h.board.observe(["host"], snapshot({ hostMatch: null }));
  h.board.observe(["guest"]);
  const channel = required(h.channels[0]);
  assert.equal(channel.refreshes, 1);
  assert.equal(h.deliveries.length, 0);
  const complete = snapshot({ revision: 2 });
  channel.emit(complete);
  assert.equal(h.deliveries.length, 1);
  assert.deepEqual(required(h.deliveries[0]).snapshot, complete);
});

for (const role of /** @type {const} */ (["host", "guest"])) {
  test(`rematch approval refreshes only when the cached pair lacks the ${role}'s own record`, () => {
    const opponent = role === "host" ? "guest" : "host";
    const side = role === "host" ? "hostMatch" : "guestMatch";
    const pair =
      role === "host"
        ? snapshot()
        : snapshot({ hostMatch: manaTurn(5).guestMatch });
    for (const missing of [true, false]) {
      const h = harness({ role });
      const own = required(h.board.own);
      h.board.observe([]);
      const channel = required(h.channels[0]);
      channel.emit(missing ? { ...pair, [side]: null } : pair);
      assert.equal(h.deliveries.length, 0);
      h.board.observe([opponent]);
      assert.equal(channel.refreshes, missing ? 1 : 0);
      if (missing) {
        assert.equal(h.deliveries.length, 0);
        channel.emit({ ...pair, revision: 2 });
      }
      assert.equal(h.channels.length, 1);
      assert.equal(h.deliveries.length, 1);
      assert.deepEqual(required(h.deliveries[0]).snapshot, {
        ...pair,
        revision: missing ? 2 : 1,
        [side]: own,
      });
      assert.equal(h.board.own, own);
      assert.equal(h.journal.hasPendingMoves, true);
    }
  });
}

test("a newer revision fills a missing actor without replaying a duplicate", () => {
  const h = harness();
  h.board.observe(["host", "guest"], snapshot({ guestMatch: null }));
  const channel = required(h.channels[0]);
  const complete = snapshot({ revision: 2 });
  channel.emit(complete);
  channel.emit(structuredClone(complete));
  assert.deepEqual(
    h.deliveries.map((delivery) => delivery.snapshot),
    [snapshot({ guestMatch: null }), complete],
  );
});

test("a stale revision cannot replace live records or the seed for a later observer", () => {
  const h = harness();
  const latest = snapshot({ revision: 2 });
  h.board.observe(["host"], latest);
  required(h.channels[0]).emit(snapshot({ hostMatch: null, guestMatch: null }));
  assert.deepEqual(h.board.player("host"), latest.hostMatch);
  assert.deepEqual(h.board.snapshot, latest);
  h.board.observe(["guest"]);
  assert.equal(h.deliveries.length, 2);
  assert.deepEqual(required(h.deliveries[1]).snapshot, latest);
});

for (const black of ["hostMatch", "guestMatch"]) {
  test(`reconnection preserves ${black} history through missing and shorter records`, () => {
    const h = harness();
    const white = black === "hostMatch" ? "guestMatch" : "hostMatch";
    const { hostMatch: first, guestMatch: opening } = manaTurn(4);
    const players = ["host", "guest"];
    h.board.observe(players, snapshot({ [black]: first, [white]: opening }));
    const previous = required(h.channels[0]);
    previous.emit(snapshot({ revision: 2, [black]: null, [white]: opening }));
    const progress = required(h.board.progress);
    h.board.stop();
    assert.equal(h.board.progress, progress);
    h.deliveries.length = 0;
    const shorter = snapshot({
      revision: 3,
      [black]: match("black"),
      [white]: opening,
    });
    h.board.observe(players, shorter);
    const channel = required(h.channels[1]);
    assert.equal(channel.dependencies.needsBoardRepair?.(), true);
    channel.emit({ ...shorter, revision: 4 });
    assert.equal(h.deliveries.length, 0);
    const fresh = snapshot({
      revision: 5,
      [black]: manaTurn(3).hostMatch,
      [white]: opening,
    });
    channel.emit(fresh);
    assert.equal(channel.dependencies.needsBoardRepair?.(), false);
    assert.deepEqual(
      h.deliveries.map(({ snapshot }) => snapshot),
      [fresh],
    );
  });
}

test("an illegal extra move during play cannot advance either history or prevent a correction", () => {
  const { hostMatch, guestMatch } = manaTurn(4);
  const h = harness({ role: "host", initialOwn: hostMatch });
  h.board.observe(["guest"], snapshot({ hostMatch, guestMatch }));
  const channel = required(h.channels[0]);
  const baseline = h.journal.latest;
  const { game, hostMatch: next } = manaTurn(3);
  const repeat = required(next.flatMovesString.split("-").at(-1));
  assert.equal(game.playFen(repeat).kind, "invalid");
  channel.emit(
    snapshot({
      revision: 2,
      hostMatch: {
        ...next,
        flatMovesString: next.flatMovesString + "-" + repeat,
      },
      guestMatch,
    }),
  );
  assert.equal(channel.dependencies.needsBoardRepair?.(), true);
  assert.equal(h.board.awaitingResult, false);
  assert.equal(h.board.progress?.revision, 1);
  assert.equal(h.board.progress?.hostMoves, hostMatch.flatMovesString);
  assert.equal(h.board.progress?.guestMoves, guestMatch.flatMovesString);
  assert.deepEqual(h.journal.latest, baseline);
  assert.equal(h.deliveries.length, 1);
  channel.emit(snapshot({ revision: 3, hostMatch: next, guestMatch }));
  assert.equal(channel.dependencies.needsBoardRepair?.(), false);
  assert.equal(h.board.progress?.hostMoves, next.flatMovesString);
  assert.equal(h.board.progress?.guestMoves, guestMatch.flatMovesString);
  assert.equal(h.journal.latest.fen, next.fen);
  assert.equal(h.deliveries.length, 2);
});

for (const result of ["surrender", "scoring win"]) {
  test(`a late bootstrap cannot reopen a confirmed ${result}`, () => {
    const ended = snapshot({
      revision: 2,
      ...(result === "surrender"
        ? { guestMatch: match("black", { status: "surrendered" }) }
        : canonicalScoreMatchPair()),
    });
    const h = harness({ role: "host", initialOwn: required(ended.hostMatch) });
    h.services.didReceiveMatchUpdates = () => true;
    h.board.observe(["guest"], ended);
    const progress = required(h.board.progress);
    h.board.stop();
    assert.equal(h.board.progress, progress);
    h.board.observe(["guest"], snapshot());
    const channel = required(h.channels[1]);
    assert.equal(channel.dependencies.initialSnapshot, ended);
    assert.equal(channel.dependencies.needsBoardRepair?.(), false);
    assert.deepEqual(h.board.player("guest"), ended.guestMatch);
    assert.equal(h.board.canSend("invite"), false);
    h.emitAuth("login");
    assert.equal(h.board.progress, null);
  });
}

for (const when of ["before", "after"]) {
  test(`replacing the same login ${when} a confirmed opponent surrender keeps the displayed round read-only`, (t) => {
    const h = harness({ role: "host", initialOwn: match("white") });
    t.after(h.connection.subscribeToAuthChanges(() => {}));
    t.after(() => h.connection.detachFromMatchSession());
    h.board.observe(["guest"], snapshot());
    const channel = required(h.channels[0]);
    const guestMatch = match("black", { status: "surrendered" });
    assert.equal(h.connection.matchClient.canSendMove("invite"), true);
    channel.emit(snapshot({ revision: 2, hostMatch: null, guestMatch }));
    assert.equal(h.board.awaitingResult, true);
    if (when === "before") h.emitAuth("login");
    h.services.didReceiveMatchUpdates = () => true;
    channel.emit(snapshot({ revision: 3, guestMatch }));
    if (when === "after") h.emitAuth("login");
    assert.equal(h.board.awaitingResult, false);
    assert.equal(h.board.player("guest")?.status, "surrendered");
    assert.equal(h.connection.matchClient.canSendMove("invite"), false);
    h.connection.matchClient.sendMove(
      firstWhiteMove,
      whiteOpening([firstWhiteMove]).fen,
      "invite",
    );
    assert.equal(h.journal.hasPendingMoves, false);
    assert.equal(h.connection.matchClient.surrender(), false);
  });
}

test("a missing actor requests repair without discarding local moves or completing the pair from the journal", () => {
  const h = harness({ role: "host" });
  const own = required(h.board.own);
  h.board.observe(["guest"], snapshot());
  const channel = required(h.channels[0]);
  channel.emit(snapshot({ revision: 2, hostMatch: null }));
  assert.deepEqual(
    [...channel.dependencies.requiredPlayerIds()],
    ["guest", "host"],
  );
  assert.equal(required(h.deliveries.at(-1)).snapshot.hostMatch, null);
  assert.equal(h.board.own, own);
  channel.emit(snapshot({ revision: 3 }));
  assert.deepEqual([...channel.dependencies.requiredPlayerIds()], ["guest"]);
  assert.deepEqual(required(h.deliveries.at(-1)).snapshot.hostMatch, own);
  assert.equal(h.journal.hasPendingMoves, true);
});

test("a recovery snapshot is scoped to the original subscription and ordered players", () => {
  const h = harness({ role: "host" });
  h.board.observe(["guest"], snapshot());
  const recover = required(h.board.captureRecovery());
  recover(
    snapshot({ revision: 2, hostPlayerId: "guest", guestPlayerId: "host" }),
  );
  assert.equal(h.deliveries.length, 1);
  h.board.stop();
  h.board.observe(["guest"], snapshot());
  recover(snapshot({ revision: 3 }));
  assert.equal(h.board.snapshot?.revision, 1);
  assert.equal(h.deliveries.length, 2);
});

test("bootstrap hydrates an opponent with reconciled own moves before any network callback", () => {
  const h = harness({ role: "host" });
  const own = h.board.own;
  h.board.observe(["guest"], snapshot());
  assert.equal(h.deliveries.length, 1);
  const delivery = required(h.deliveries[0]);
  assert.equal(delivery.actorUid, "host");
  assert.equal(delivery.ownChange, null);
  assert.deepEqual(delivery.snapshot, snapshot({ hostMatch: own }));
  assert.deepEqual(required(delivery.cached).hostMatch, own);
  assert.equal(h.board.player("host"), h.board.own);
  assert.equal(required(h.channels[0]).refreshes, 0);
});

test("a superseded bootstrap invalidates delivery and stops profile work before the context rotates", () => {
  let bootstrapActive = true;
  const h = harness({
    onMatch: () => {
      bootstrapActive = false;
    },
  });
  h.board.observe(["host", "guest"], snapshot(), () => bootstrapActive);
  assert.equal(h.live.context, h.context);
  assert.equal(h.deliveries.length, 1);
  assert.equal(required(h.deliveries[0]).isActive(), false);
  assert.deepEqual(h.profileReads, []);
  h.connection.detachFromMatchSession();
});

test("participant pair delivery only observes the opponent and preserves optimistic actor state and journal", () => {
  const h = harness({ role: "host" });
  const optimistic = h.board.own;
  h.board.observe(["host"]);
  assert.equal(h.channels.length, 0);
  h.board.observe(["guest"]);
  required(h.channels[0]).emit(
    snapshot({ hostMatch: match("white", { fen: "behind" }) }),
  );
  assert.deepEqual(
    [...required(h.channels[0]).dependencies.requiredPlayerIds()],
    ["guest"],
  );
  assert.equal(h.deliveries.length, 1);
  assert.deepEqual(
    required(h.deliveries[0]).snapshot,
    snapshot({ hostMatch: optimistic }),
  );
  assert.equal(h.board.player("host"), h.board.own);
  assert.equal(h.board.own, optimistic);
  assert.deepEqual(
    required(required(h.deliveries[0]).cached).hostMatch,
    optimistic,
  );
  assert.equal(h.writes.journals.find(h.journal.scope), h.journal);
  assert.equal(h.journal.hasPendingMoves, true);
});

for (const role of /** @type {const} */ (["host", "guest"])) {
  test(`a live extension of the ${role}'s own moves recovers both sides in place once`, () => {
    const h = harness({ role });
    const opponent = role === "host" ? "guest" : "host";
    const side = role === "host" ? "hostMatch" : "guestMatch";
    h.board.observe([opponent]);
    const channel = required(h.channels[0]);
    const own = required(h.board.own);
    const other = role === "host" ? "guestMatch" : "hostMatch";
    const otherMatch =
      role === "host" ? match("black") : manaTurn(5).guestMatch;
    const advanced =
      role === "host"
        ? whiteOpening([firstWhiteMove, secondWhiteMove])
        : manaTurn(3).hostMatch;
    const update = snapshot({
      [side]: advanced,
      [other]: otherMatch,
      revision: 2,
    });
    /** @param {Match} actor @param {number} revision */
    const stalePosition = (actor, revision) =>
      snapshot({
        revision,
        [side]: { ...actor, fen: otherMatch.fen },
        [other]: { ...otherMatch, fen: actor.fen },
      });
    const pendingFen = own.fen;
    assert.notEqual(pendingFen, otherMatch.fen);
    channel.emit(stalePosition(own, 1));
    assert.equal(h.journal.hasPendingMoves, true);
    assert.equal(h.journal.latest.fen, pendingFen);
    assert.equal(h.board.own?.fen, pendingFen);
    assert.equal(required(h.deliveries[0]).ownChange, null);
    channel.emit(update);
    channel.emit(update);
    assert.equal(h.deliveries.length, 2);
    const delivery = required(h.deliveries[1]);
    assert.equal(delivery.actorUid, role);
    assert.equal(delivery.ownChange, "advanced");
    assert.deepEqual(delivery.snapshot, update);
    assert.equal(h.journal.hasPendingMoves, false);
    assert.deepEqual(h.journal.latest, {
      fen: advanced.fen,
      flatMovesString: advanced.flatMovesString,
    });
    assert.deepEqual(h.board.own, advanced);
    assert.notEqual(h.board.own, advanced);
    assert.deepEqual(delivery.cached?.[side], advanced);
    assert.deepEqual([...channel.dependencies.requiredPlayerIds()], [opponent]);
    assert.equal(h.board.player(role), h.board.own);
    channel.emit(stalePosition(advanced, 3));
    assert.deepEqual(h.board.own, advanced);
    assert.equal(h.journal.latest.fen, advanced.fen);
    assert.equal(channel.refreshes, 0);
    assert.equal(channel.stops, 0);
    assert.deepEqual(h.reads, []);
  });
}

test("actor recovery preserves a local surrender without changing the remote record", () => {
  const h = harness({ role: "host" });
  required(h.board.own).status = "surrendered";
  h.board.observe(["guest"]);
  const actor = whiteOpening([firstWhiteMove, secondWhiteMove]);
  required(h.channels[0]).emit(snapshot({ hostMatch: actor }));
  const delivery = required(h.deliveries[0]);
  assert.equal(delivery.ownChange, "advanced");
  assert.equal(delivery.snapshot.hostMatch?.status, "surrendered");
  assert.equal(actor.status, "active");
  assert.equal(h.board.resultPendingOrApplied, false);
});

test("a pending result blocks writes until replay accepts the server pair and stays scoped to its subscription", (t) => {
  const h = harness({ role: "host" });
  const services = h.services;
  const deferred = t.mock.method(services, "didDeferMatchResult");
  h.board.observe(["guest"], snapshot());
  const channel = required(h.channels[0]);
  const guestMatch = match("black", { status: "surrendered" });
  assert.equal(h.board.canSend("invite"), true);
  channel.emit(snapshot({ revision: 2, hostMatch: null, guestMatch }));
  assert.equal(channel.dependencies.needsBoardRepair?.(), true);
  assert.equal(h.board.canSend("invite"), false);
  channel.emit(snapshot({ revision: 3, guestMatch }));
  assert.equal(channel.dependencies.needsBoardRepair?.(), true);
  assert.equal(deferred.mock.callCount(), 1);
  services.didReceiveMatchUpdates = () => true;
  channel.emit(snapshot({ revision: 4, guestMatch }));
  assert.equal(channel.dependencies.needsBoardRepair?.(), false);
  assert.equal(h.board.canSend("invite"), false);
  h.board.stop();
  assert.equal(h.board.resultPendingOrApplied, false);
});

for (const role of /** @type {const} */ (["host", "guest", "watch"])) {
  test(`a stale position cannot commit a scoring move against a timer win (${role})`, () => {
    const playing = canonicalScoreMatchPair({ completed: false });
    const scored = canonicalScoreMatchPair();
    const h = harness({
      role,
      initialOwn: role === "guest" ? playing.guestMatch : playing.hostMatch,
    });
    const initial = snapshot(playing);
    h.board.observe(["host", "guest"], initial);
    const channel = required(h.channels[0]);
    const before = h.journal.latest;
    const ended = {
      ...playing.hostMatch,
      timer: /** @type {const} */ ({ state: "finished" }),
    };
    channel.emit(snapshot({ revision: 2, hostMatch: ended, guestMatch: null }));
    channel.emit(
      snapshot({
        revision: 3,
        hostMatch: ended,
        guestMatch: { ...scored.guestMatch, fen: playing.guestMatch.fen },
      }),
    );
    assert.equal(h.board.awaitingResult, true);
    assert.equal(h.board.progress?.revision, initial.revision);
    assert.equal(h.board.progress?.final, null);
    assert.deepEqual(h.journal.latest, before);
    assert.deepEqual(
      h.deliveries.map(({ snapshot }) => snapshot),
      [initial],
    );
    const correction = snapshot({
      revision: 4,
      hostMatch: ended,
      guestMatch: playing.guestMatch,
    });
    h.services.didReceiveMatchUpdates = ({ snapshot }) => {
      assert.deepEqual(snapshot, correction);
      return true;
    };
    channel.emit(correction);
    assert.equal(h.board.progress?.final, correction);
    assert.equal(h.board.awaitingResult, false);
  });
}

for (const role of /** @type {const} */ (["guest", "watch"])) {
  test(`conflicting bootstrap evidence is repaired before the first board update (${role})`, (t) => {
    const final = snapshot({ ...canonicalScoreMatchPair(), revision: 2 });
    const disputed = match("black", {
      ...required(final.guestMatch),
      status: "surrendered",
    });
    const h = harness({ role, initialOwn: disputed });
    const services = h.services;
    const deferred = t.mock.method(services, "didDeferMatchResult");
    /** @type {Snapshot[]} */
    const received = [];
    services.didReceiveMatchUpdates = ({ snapshot }) => {
      received.push(snapshot);
      return true;
    };
    h.board.observe(["host", "guest"], {
      ...final,
      guestMatch: disputed,
      revision: 1,
    });
    const channel = required(h.channels[0]);
    assert.deepEqual(received, []);
    assert.equal(deferred.mock.callCount(), 1);
    assert.equal(h.board.progress?.final, undefined);
    assert.equal(channel.dependencies.needsBoardRepair?.(), true);
    assert.equal(h.board.canSend("invite"), false);
    channel.emit(final);
    assert.deepEqual(received, [final]);
    assert.equal(channel.dependencies.needsBoardRepair?.(), false);
    assert.equal(h.board.progress?.final, final);
  });
}

test("manual repair redelivers a stalled pair once and cannot outlive its board", () => {
  const h = harness({ role: "host" });
  const services = h.services;
  /** @type {boolean[]} */
  const stalled = [];
  services.setMatchRepairStalled = (value) => stalled.push(value);
  const final = snapshot({
    guestMatch: match("black", { status: "surrendered" }),
  });
  h.board.observe(["guest"], final);
  const channel = required(h.channels[0]);
  const { onRepairStalled, onSnapshot } = channel.dependencies;
  h.connection.matchClient.retryMatchResult();
  assert.equal(channel.refreshes, 0);
  required(onRepairStalled)(true);
  assert.equal(h.connection.matchClient.isAwaitingMatchResult(), true);
  assert.equal(h.board.canSend("invite"), false);
  h.connection.matchClient.retryMatchResult();
  h.connection.matchClient.retryMatchResult();
  assert.equal(channel.refreshes, 1);
  onSnapshot(final);
  assert.equal(h.deliveries.length, 1);
  onSnapshot(final, true);
  assert.equal(h.deliveries.length, 2);
  required(onRepairStalled)(true);
  h.board.stop();
  required(onRepairStalled)(true);
  h.connection.matchClient.retryMatchResult();
  assert.equal(channel.refreshes, 1);
  assert.deepEqual(stalled, [true, false, true, false]);
});

test("timer and surrender echoes preserve pending moves until the board accepts the result", () => {
  for (const role of /** @type {const} */ (["host", "guest"])) {
    const h = harness({ role, initialOwn: match("white") });
    const side = role === "host" ? "hostMatch" : "guestMatch";
    const other = role === "host" ? "guestMatch" : "hostMatch";
    const game = new Game();
    const move = "l10,5;l9,4";
    assert.equal(game.playFen(move).kind, "complete");
    h.board.send(move, game.toFen(), "invite");
    h.board.observe([role === "host" ? "guest" : "host"]);
    const channel = required(h.channels[0]);
    const local = required(h.board.own);
    const running = /** @type {const} */ ({
      state: "running",
      turnNumber: 2,
      deadlineAtMs: 1000,
    });
    const timer = { ...local, timer: running };
    const pair = { [side]: timer, [other]: match("black") };
    channel.emit(snapshot({ ...pair, revision: 2 }));
    channel.emit(snapshot({ ...structuredClone(pair), revision: 3 }));
    const terminal =
      role === "host"
        ? { timer: { state: "finished" } }
        : { status: "surrendered" };
    const final = { ...timer, ...terminal };
    const ended = { ...pair, [side]: final };
    channel.emit(snapshot({ ...ended, revision: 4 }));
    channel.emit(snapshot({ ...structuredClone(ended), revision: 5 }));
    assert.deepEqual(
      h.deliveries.map(({ ownChange, snapshot }) => [
        ownChange,
        snapshot[side],
      ]),
      [
        ["updated", timer],
        [null, timer],
        [null, final],
        [null, final],
      ],
    );
    assert.deepEqual(h.board.own, timer);
    assert.equal(h.board.awaitingResult, true);
    assert.equal(h.deliveries.at(-1)?.replay?.kind, "repair");
    assert.equal(h.journal.hasPendingMoves, true);
    assert.equal(h.journal.confirmationVersion, 0);
    assert.equal(h.journal.latest.flatMovesString, local.flatMovesString);
    h.services.didReceiveMatchUpdates = () => true;
    channel.emit(snapshot({ ...ended, revision: 6 }));
    assert.deepEqual(h.board.own, final);
    assert.equal(h.journal.hasPendingMoves, false);
    assert.equal(h.board.awaitingResult, false);
  }
});

test("null actors remain absent and later records hydrate without inventing moves or resetting a journal", () => {
  const h = harness();
  h.board.observe(["host"]);
  h.board.observe(["guest"]);
  required(h.channels[0]).emit(snapshot({ hostMatch: null, guestMatch: null }));
  assert.equal(h.deliveries.length, 0);
  assert.equal(
    h.connection.matchClient.getCachedHistoricalMatchPair("invite"),
    null,
  );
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
  assert.equal(h.board.player("host"), null);
  assert.equal(h.board.player("guest"), null);
  assert.equal(h.deliveries.length, 2);
  assert.equal(h.journal.hasPendingMoves, true);
});

test("a late guest joins the existing spectator channel and requests current HTTP hydration", () => {
  const h = harness({ paired: false });
  h.board.observe(["host"]);
  required(h.channels[0]).emit(
    snapshot({ guestPlayerId: null, guestMatch: null }),
  );
  h.live.invite.guestId = "guest";
  h.board.observe(["guest"]);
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
  h.board.observe([], snapshot({ guestPlayerId: null, guestMatch: null }));
  assert.equal(h.channels.length, 1);
  required(h.channels[0]).emit(snapshot({ revision: 2 }));
  assert.equal(h.deliveries.length, 0);
  assert.equal(h.board.player("guest"), null);
  h.live.invite.guestId = "guest";
  h.board.observe(["guest"]);
  assert.equal(h.channels.length, 1);
  assert.equal(required(h.channels[0]).refreshes, 0);
  assert.equal(h.deliveries.length, 1);
  assert.deepEqual(
    required(h.deliveries[0]).snapshot,
    snapshot({ hostMatch: h.board.own, revision: 2 }),
  );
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
  h.board.observe([], snapshot({ guestPlayerId: null, guestMatch: null }));
  h.live.invite.guestId = "guest";
  h.board.observe(["guest"]);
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
  h.board.observe(["host"]);
  h.board.observe(["guest"]);
  const previous = h.channels[0];
  required(previous).emit(snapshot());
  assert.equal(
    h.connection.matchClient.tryNavigateWatchOnlyToLatestApprovedMatch(),
    true,
  );
  const rematchBoard = required(h.currentBoard());
  assert.notEqual(rematchBoard, h.board);
  assert.equal(required(previous).stops, 1);
  assert.equal(required(previous).signal.aborted, true);
  assert.equal(h.channels.length, 2);
  assert.equal(required(h.channels[1]).dependencies.matchId, "invite1");
  assert.equal(typeof required(h.channels[1]).dependencies.feed, "function");
  assert.deepEqual(
    [...required(h.channels[1]).dependencies.requiredPlayerIds()],
    ["host", "guest"],
  );
  assert.equal(h.observerCount(), 4);
  assert.equal(h.board.player("host"), null);
  assert.equal(h.board.player("guest"), null);
  required(previous).emit(snapshot({ revision: 100 }));
  assert.equal(h.deliveries.length, 1);
  assert.equal(rematchBoard.player("host"), null);
  assert.equal(rematchBoard.player("guest"), null);
  const rematch = snapshot({ matchId: "invite1" });
  required(h.channels[1]).emit(rematch);
  assert.deepEqual(rematchBoard.player("host"), rematch.hostMatch);
  assert.deepEqual(rematchBoard.player("guest"), rematch.guestMatch);
  assert.equal(h.deliveries.length, 2);
  assert.deepEqual(required(h.deliveries.at(-1)).snapshot, rematch);
  h.connection.detachFromMatchSession();
  assert.equal(required(h.channels[1]).stops, 1);
  assert.equal(h.observerCount(), 0);
  assert.equal(rematchBoard.player("host"), null);
  assert.equal(rematchBoard.player("guest"), null);
});

test("navigation invalidates the entire pair during delivery", () => {
  const h = harness({
    onMatch: (connection) => connection.detachFromMatchSession(),
  });
  h.board.observe(["host"]);
  h.board.observe(["guest"]);
  required(h.channels[0]).emit(snapshot());
  assert.equal(required(h.deliveries[0]).isActive(), false);
  required(h.channels[0]).emit(snapshot({ revision: 2 }));
  assert.equal(h.deliveries.length, 1);
  assert.equal(h.board.player("host"), null);
  assert.equal(h.board.player("guest"), null);
  assert.equal(required(h.channels[0]).stops, 1);
  assert.equal(h.observerCount(), 0);
});

test("the connection and its original wager and event clients follow the same auth session", () => {
  const login = createTestSessionUser("login");
  const sessionAuth = createTestSessionAuth(login);
  const {
    connection,
    authClient,
    eventClient: events,
    wagerClient,
  } = createTestConnection({
    sessionAuth,
    incrementLifecycleCounter() {},
    decrementLifecycleCounter() {},
  });
  const wagerAuth = wagerClient["dependencies"].auth;
  assert.equal(wagerAuth, sessionAuth);
  assert.equal(events["eventAuthUser"], login);
  assert.equal(authClient.isCurrentAuthUser(login.uid), true);

  /** @type {Array<string | null>} */
  const changes = [];
  const unsubscribe = connection.subscribeToAuthChanges((uid) =>
    changes.push(uid),
  );
  const replacement = createTestSessionUser("other");
  sessionAuth.emit(replacement);
  assert.deepEqual(changes, [replacement.uid]);
  assert.equal(authClient.isCurrentAuthUser(replacement.uid), true);
  assert.equal(wagerAuth.currentUser, replacement);
  assert.equal(events["eventAuthUser"], replacement);

  unsubscribe();
  sessionAuth.emit(null);
  assert.deepEqual(changes, [replacement.uid]);
  assert.equal(authClient.isCurrentAuthUser(replacement.uid), false);
  assert.equal(wagerAuth.currentUser, null);
  assert.equal(events["eventAuthUser"], null);
});

test("authentication replacement stops the channel and prevents late profile or match callbacks", async () => {
  /** @type {PromiseWithResolvers<Profile | null>} */
  const pendingProfile = Promise.withResolvers();
  const { promise: profile, resolve: resolveProfile } = pendingProfile;
  const h = harness({ profile: () => profile });
  const unsubscribe = h.connection.subscribeToAuthChanges(() => {});
  h.board.observe(["host"]);
  h.board.observe(["guest"]);
  h.emitAuth("other-login");
  assert.equal(required(h.channels[0]).stops, 1);
  assert.equal(h.observerCount(), 0);
  required(h.channels[0]).emit(snapshot());
  required(resolveProfile)(canonicalProfile({ id: "old" }));
  await flush();
  assert.equal(h.profiles.length, 0);
  assert.equal(h.deliveries.length, 0);
  assert.equal(h.writes.journals.find(h.journal.scope), h.journal);
  unsubscribe();
});

test("mismatched invite, match or session epochs cannot update the active match cache", () => {
  const h = harness();
  h.board.observe(["host"]);
  required(h.channels[0]).emit(snapshot({ inviteId: "other" }));
  required(h.channels[0]).emit(snapshot({ matchId: "invite1" }));
  required(h.channels[0]).emit(snapshot({ hostPlayerId: "other" }));
  required(h.channels[0]).emit(snapshot({ guestPlayerId: "other" }));
  assert.equal(h.board.player("host"), null);
  h.connection.beginMatchSessionTeardown();
  required(h.channels[0]).emit(snapshot());
  assert.equal(h.board.player("host"), null);
  assert.equal(h.deliveries.length, 0);
  h.board.stop();
  h.board.stop();
  assert.equal(required(h.channels[0]).stops, 1);
  assert.equal(h.observerCount(), 0);
});
