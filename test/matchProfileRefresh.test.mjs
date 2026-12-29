import assert from "node:assert/strict";
import test from "node:test";
import {
  getServerRating,
  presentationRevision,
  subscribeToRatings,
} from "../src/utils/playerRatings.ts";
import { profilesForUids } from "../src/utils/playerMetadataCache.ts";
import { bindPlayerMetadataRuntime } from "../src/utils/playerMetadataRuntimePort.ts";
import {
  canonicalMatch,
  canonicalProfile,
  required,
} from "./fixtures/canonicalData.mjs";
import {
  activateTestMatch,
  createTestConnection,
  createTestSessionAuth,
  createTestSessionUser,
} from "./fixtures/connection.mjs";
import {
  harness as inviteSession,
  response,
  snapshot,
} from "./fixtures/inviteSession.ts";

const { updatePlayerMetadataWithProfile, resetPlayerMetadataCaches } =
  await import("../src/utils/playerMetadata.ts");
const { captureIdentityHydration } =
  await import("../src/services/identityHydration.ts");
const flush = () => new Promise(setImmediate);

/**
 * @param {test.TestContext} t
 * @param {string} [inviteId]
 * @param {string} [matchId]
 * @param {import("./fixtures/connection.mjs").TestConnectionServices} [services]
 */
function harness(t, inviteId = "auto_game", matchId = inviteId, services = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(resetPlayerMetadataCaches);
  const actor = canonicalProfile({ nonce: 13, username: "My profile" });
  const opponent = canonicalProfile({ id: "other", nonce: 8 });
  const profiles = Object.assign(profilesForUids, {
    actor,
    opponent,
    login: { ...actor },
  });
  const server = { actor, opponent, pending: false };
  const local = { ...actor };
  const sessionAuth = createTestSessionAuth(createTestSessionUser("login"));
  const pendingWrite = Promise.withResolvers();
  const refresh = t.mock.fn();
  /** @type {(number | null)[]} */
  const stored = [];
  /** @type {import("@mons/shared/ratings").RatingUpdateRequest[]} */
  const reads = [];
  let profileId = actor.id;
  /** @type {Required<import("@mons/shared/ratings").MatchRatingStats> | null} */
  let ratingSnapshot = null;
  const connection = createTestConnection({
    console: { log() {} },
    profilesForUids: profiles,
    sessionAuth,
    storage: {
      getProfileId: () => profileId,
      getPlayerRating: () => local.rating,
      getPlayerNonce: () => local.nonce,
      getPlayerTotalManaPoints: () => local.totalManaPoints,
      getPlayerRatingSnapshot: () =>
        ratingSnapshot?.id === profileId &&
        ratingSnapshot.rating === local.rating &&
        ratingSnapshot.nonce === local.nonce &&
        ratingSnapshot.totalManaPoints === local.totalManaPoints
          ? ratingSnapshot
          : null,
      setPlayerRatingSnapshot: (value) => {
        ratingSnapshot = value;
      },
      setPlayerRating: (value) => {
        local.rating = value ?? 1500;
        stored.push(value);
      },
      setPlayerNonce: (value) => {
        local.nonce = value ?? -1;
        stored.push(value);
      },
      setPlayerTotalManaPoints: (value) => {
        local.totalManaPoints = value ?? 0;
        stored.push(value);
      },
    },
    refreshPlayerRatings: refresh,
    readMatchRatingsViaApi: async (request) => {
      reads.push(request);
      return server.pending
        ? { ok: true, state: "pending" }
        : {
            ok: true,
            state: "settled",
            player: server.actor,
            opponent: server.opponent,
          };
    },
    surrenderMatchViaApi: async () => {
      await pendingWrite.promise;
      return { ok: true, actorUid: "actor", inviteId, matchId };
    },
    ...services,
  });
  connection.onVerifiedProfileApplied("login", actor);
  t.mock.method(connection["wagerClient"], "trackMatchEnd", () => undefined);
  const live = activateTestMatch(
    connection,
    {
      inviteId,
      matchId,
      contextId: 1,
      sessionEpoch: 1,
      actorUid: "actor",
      loginUid: "login",
      canWrite: true,
      role: "host",
      createdAtMs: 0,
    },
    {
      hostId: "actor",
      guestId: "opponent",
      myMatch: canonicalMatch(),
    },
  );
  connection["sameProfilePlayerUid"] = "actor";
  t.after(() => connection.detachFromMatchSession());
  return {
    connection,
    sessionAuth,
    profiles,
    server,
    local,
    stored,
    reads,
    refresh,
    pendingWrite,
    board: live.board,
    commands: required(live.commands),
    changeProfile: () => {
      profileId = "replacement";
    },
    tick: async () => {
      t.mock.timers.tick(10_000);
      await flush();
    },
  };
}

test("early surrender waits for the server, then displays authoritative ratings without advancing games played", async (t) => {
  const h = harness(t);
  h.server.pending = true;
  const original = h.profiles.actor;
  assert.equal(h.connection.surrender(), true);
  const done = h.connection.finishMatch();
  await h.tick();
  assert.deepEqual(h.reads, []);
  assert.deepEqual(h.stored, []);
  h.pendingWrite.resolve(undefined);
  await done;
  await h.tick();
  assert.deepEqual(h.reads, [
    {
      inviteId: "auto_game",
      matchId: "auto_game",
      playerId: "actor",
      opponentId: "opponent",
    },
  ]);
  assert.equal(h.refresh.mock.callCount(), 0);
  assert.equal(h.profiles.actor, original);
  h.server.pending = false;
  h.server.actor = canonicalProfile({
    rating: 1407,
    nonce: 13,
    username: "Other read",
  });
  h.server.opponent = canonicalProfile({
    id: "other",
    rating: 1592,
    nonce: 8,
    win: true,
  });
  await h.tick();
  assert.equal(h.refresh.mock.callCount(), 1);
  assert.deepEqual(h.stored, [1407, 13, 0]);
  assert.deepEqual(h.profiles.actor, { ...original, rating: 1407 });
  assert.equal(h.profiles.actor.mining, original.mining);
  assert.equal(h.profiles.login.rating, 1407);
  assert.equal(h.profiles.opponent.rating, 1592);
  assert.equal(h.profiles.opponent.nonce, 8);
  assert.equal(original.rating, 1500);
  await h.connection.finishMatch();
  await h.tick();
  assert.equal(h.reads.length, 2);
});

test("a first opponent profile arriving during the last ratings request cannot discard the result", async (t) => {
  const h = harness(t);
  const delayed = h.profiles.opponent;
  Reflect.deleteProperty(h.profiles, "opponent");
  h.server.pending = true;
  await h.connection.finishMatch();
  await h.tick();
  await h.tick();
  assert.equal(h.reads.length, 2);
  h.server.pending = false;
  h.server.actor = canonicalProfile({ rating: 1611, nonce: 13, win: true });
  h.server.opponent = canonicalProfile({ id: "other", rating: 1389, nonce: 8 });
  const services = h.connection["services"];
  const read = services.readMatchRatingsViaApi;
  services.readMatchRatingsViaApi = async (request, token) => {
    const result = await read(request, token);
    h.profiles.opponent = delayed;
    return result;
  };
  await h.tick();
  assert.equal(h.reads.length, 3);
  assert.equal(h.profiles.actor.rating, 1611);
  assert.equal(h.profiles.opponent.rating, 1389);
  assert.deepEqual(h.stored, [1611, 13, 0]);
});

for (const [nonce, totalManaPoints, newer] of /** @type {const} */ ([
  [10, 4, true],
  [10, 3, true],
  [9, 4, true],
  [9, 3, false],
  [10, 2, false],
  [8, 4, false],
])) {
  test(`late hydration during the final poll accepts only newer counters (nonce ${nonce}, mana ${totalManaPoints})`, async (t) => {
    const lookup = Promise.withResolvers();
    const settlement = Promise.withResolvers();
    const delayed = canonicalProfile({
      id: "other",
      username: "Bob",
      rating: 1440,
      nonce: 9,
      totalManaPoints: 3,
    });
    const h = profileLookupHarness(t, async () => {
      await lookup.promise;
      return delayed;
    });
    h.board.observe(["opponent"]);
    await flush();
    h.server.pending = true;
    await h.connection.finishMatch();
    for (const delay of [500, 1500]) {
      t.mock.timers.tick(delay);
      await flush();
    }
    h.server.pending = false;
    h.server.actor = canonicalProfile({ rating: 1590, nonce: 14, win: true });
    h.server.opponent = { ...delayed, rating: 1410, nonce, totalManaPoints };
    const services = h.connection["services"];
    const read = services.readMatchRatingsViaApi;
    services.readMatchRatingsViaApi = async (request, token) => {
      const result = await read(request, token);
      await settlement.promise;
      return result;
    };
    t.mock.timers.tick(4000);
    await flush();
    assert.equal(h.reads.length, 3);
    lookup.resolve(undefined);
    await flush();
    assert.equal(h.profiles.opponent, delayed);
    settlement.resolve(undefined);
    await flush();
    await h.tick();
    assert.equal(h.reads.length, 3);
    assert.deepEqual(h.profiles.opponent, newer ? h.server.opponent : delayed);
    assert.equal(h.profiles.actor.rating, newer ? 1590 : 1500);
    assert.deepEqual(h.stored, newer ? [1590, 14, 0] : []);
  });
}

test("a newer opponent game count triggers a fresh pair read without rolling back either profile", async (t) => {
  const h = harness(t);
  h.server.actor = canonicalProfile({ rating: 1590, nonce: 14, win: true });
  h.server.opponent = canonicalProfile({ id: "other", rating: 1410, nonce: 9 });
  const newer = canonicalProfile({ id: "other", rating: 1490, nonce: 10 });
  const services = h.connection["services"];
  const read = services.readMatchRatingsViaApi;
  services.readMatchRatingsViaApi = async (request, token) => {
    const result = await read(request, token);
    if (h.reads.length === 1) h.profiles.opponent = newer;
    return result;
  };
  await h.connection.finishMatch();
  await h.tick();
  assert.equal(h.profiles.actor.rating, 1500);
  assert.equal(h.profiles.opponent, newer);
  assert.deepEqual(h.stored, []);
  h.server.opponent = newer;
  await h.tick();
  await h.tick();
  assert.equal(h.reads.length, 2);
  assert.equal(h.profiles.actor.rating, 1590);
  assert.equal(h.profiles.login.rating, 1590);
  assert.equal(h.profiles.opponent, newer);
  assert.deepEqual(h.stored, [1590, 14, 0]);
  assert.equal(h.refresh.mock.callCount(), 1);
});

test("a terminal live update refreshes both players' counters once without waiting for the board to render", async (t) => {
  const h = harness(t);
  const snapshot = {
    inviteId: "auto_game",
    matchId: "auto_game",
    hostPlayerId: "actor",
    guestPlayerId: "opponent",
    hostMatch: canonicalMatch(),
    guestMatch: canonicalMatch({ color: "black" }),
    revision: 1,
  };
  h.commands.observeCompletion(snapshot);
  h.commands.observeCompletion({
    ...snapshot,
    revision: 2,
    guestMatch: canonicalMatch({ color: "black", status: "surrendered" }),
  });
  h.server.actor = canonicalProfile({ nonce: 14, totalManaPoints: 3 });
  h.server.opponent = canonicalProfile({ id: "other", nonce: 9 });
  await h.tick();
  assert.deepEqual(h.stored, [1500, 14, 3]);
  assert.equal(h.profiles.opponent.nonce, 9);
  assert.equal(h.refresh.mock.callCount(), 1);
  await h.connection.finishMatch();
  await h.tick();
  assert.equal(h.reads.length, 1);
});

for (const replacement of [
  "match",
  "same-login session",
  "profile",
  "newer read",
  "newer profile count",
  "stored rating",
  "stored game count",
  "stored mana",
]) {
  test(`delayed stats cannot overwrite a replacement ${replacement}`, async (t) => {
    const h = harness(t);
    const gate = Promise.withResolvers();
    h.connection["services"].readMatchRatingsViaApi = async (request) => {
      h.reads.push(request);
      await gate.promise;
      return {
        ok: true,
        state: "settled",
        player: canonicalProfile({ rating: 1580, nonce: 13 }),
        opponent: canonicalProfile({ id: "other", rating: 1420, nonce: 8 }),
      };
    };
    await h.connection.finishMatch();
    await h.tick();
    assert.equal(h.reads.length, 1);
    if (replacement === "match") h.connection.detachFromMatchSession();
    if (replacement === "same-login session")
      h.sessionAuth.emit(createTestSessionUser("login"));
    if (replacement === "profile") h.changeProfile();
    if (replacement === "newer read")
      h.profiles.actor = canonicalProfile({ rating: 1700, nonce: 13 });
    if (replacement === "newer profile count")
      h.profiles.actor = canonicalProfile({ rating: 1700, nonce: 14 });
    if (replacement === "stored rating") h.local.rating = 1700;
    if (replacement === "stored game count") h.local.nonce = 14;
    if (replacement === "stored mana") h.local.totalManaPoints = 1;
    const prior = structuredClone(h.profiles);
    gate.resolve(undefined);
    await flush();
    if (replacement !== "stored rating" && replacement !== "newer read") {
      for (let i = 0; i < 3; i++) await h.tick();
    }
    assert.deepEqual(h.profiles, prior);
    assert.deepEqual(h.stored, []);
    assert.equal(h.refresh.mock.callCount(), 0);
  });
}

test("an unresolved automatch stops polling after three attempts", async (t) => {
  const h = harness(t);
  h.server.pending = true;
  await h.connection.finishMatch();
  for (let i = 0; i < 6; i++) await h.tick();
  assert.equal(h.reads.length, 3);
  assert.deepEqual(h.stored, []);
  assert.equal(h.refresh.mock.callCount(), 0);
});

/** @param {ReturnType<typeof harness>} h */
function holdNextRatingRead(h) {
  const gate = Promise.withResolvers();
  const services = h.connection["services"];
  const read = services.readMatchRatingsViaApi;
  services.readMatchRatingsViaApi = async (request, token) => {
    const result = await read(request, token);
    await gate.promise;
    return result;
  };
  return () => gate.resolve(undefined);
}

for (const scenario of [
  "before last poll",
  "after last poll",
  "cached leaderboard",
  "cached leaderboard with last poll 503",
  "newer tab before last poll",
  "newer tab during last poll",
  "last poll 503",
  "navigation",
  "session change",
]) {
  test(`after three unresolved polls only the active match follows leaderboard ratings (${scenario})`, async (t) => {
    const h = harness(t);
    const player = {
      id: h.profiles.actor.id,
      rating: 1630,
      nonce: 13,
      totalManaPoints: 0,
      win: true,
      profileRevision: 4,
    };
    const opponent = {
      ...player,
      id: h.profiles.opponent.id,
      rating: 1370,
      nonce: 8,
      win: false,
    };
    const host = { ...h.server.actor, ...player };
    const guest = { ...h.server.opponent, ...opponent };
    const ranking = () => Response.json({ ok: true, profiles: [host, guest] });
    const storage = h.connection["services"].storage;
    const setSnapshot = storage.setPlayerRatingSnapshot;
    const save = t.mock.method(storage, "setPlayerRatingSnapshot");
    if (scenario.startsWith("cached")) {
      const prior = t.mock.method(globalThis, "fetch", async () => ranking());
      await h.connection.getLeaderboard("rating");
      prior.mock.restore();
      assert.deepEqual(getServerRating(player.id), player);
      assert.deepEqual(getServerRating(opponent.id), opponent);
    }
    h.server.pending = true;
    await h.connection.finishMatch();
    await h.tick();
    await h.tick();
    const release =
      scenario === "newer tab during last poll" ? holdNextRatingRead(h) : null;
    const listener = t.mock.fn();
    if (release) t.after(subscribeToRatings(listener));
    if (scenario.endsWith("503")) {
      const { readMatchRatingsViaApi } =
        await import("../src/services/gameplayApi.ts");
      const failed = t.mock.method(globalThis, "fetch", async () =>
        Response.json({ ok: false, error: "unavailable" }, { status: 503 }),
      );
      h.connection["services"].readMatchRatingsViaApi = (request, token) => {
        h.reads.push(request);
        return readMatchRatingsViaApi(request, token);
      };
      await h.tick();
      assert.equal(failed.mock.callCount(), 1);
      failed.mock.restore();
    } else if (!scenario.endsWith("before last poll")) await h.tick();
    const response = Promise.withResolvers();
    t.mock.method(globalThis, "fetch", () => response.promise);
    const pending = h.connection.getLeaderboard("rating");
    await flush();
    if (scenario === "navigation") h.connection.detachFromMatchSession();
    if (scenario === "session change")
      h.sessionAuth.emit(createTestSessionUser("login"));
    const saved = scenario.startsWith("newer tab")
      ? { ...player, profileRevision: 5, rating: 1510 }
      : null;
    const writeFromOtherTab = () => {
      if (!saved) return;
      Object.assign(h.local, saved);
      setSnapshot(saved);
    };
    if (!release) writeFromOtherTab();
    response.resolve(ranking());
    await pending;
    if (release) {
      writeFromOtherTab();
      release();
    }
    await h.tick();
    await h.tick();
    const active = scenario !== "navigation" && scenario !== "session change";
    const expected = active
      ? { ...h.server.actor, ...(saved ?? player) }
      : h.server.actor;
    assert.deepEqual(h.profiles.actor, expected);
    assert.deepEqual(h.profiles.login, expected);
    assert.deepEqual(h.profiles.opponent, active ? guest : h.server.opponent);
    assert.deepEqual(h.stored, active && !saved ? [player.rating, 13, 0] : []);
    assert.equal(save.mock.callCount(), active && !saved ? 1 : 0);
    if (saved) assert.deepEqual(storage.getPlayerRatingSnapshot(), saved);
    if (release) {
      assert.deepEqual(getServerRating(player.id), player);
      assert.deepEqual(
        listener.mock.calls.map((call) => call.arguments[0]),
        [player, opponent, saved],
      );
    }
    assert.deepEqual(
      h.refresh.mock.calls.flatMap((call) => call.arguments),
      active ? [saved ?? player, opponent] : [],
    );
    assert.equal(h.reads.length, 3);
  });
}

test("a pending rematch keeps checking its own receipt after both profiles advance for the previous round", async (t) => {
  const h = harness(t, "auto_game", "auto_game1");
  h.server.pending = true;
  await h.connection.finishMatch();
  await h.tick();
  h.profiles.actor = canonicalProfile({ nonce: 14, rating: 1520 });
  h.profiles.opponent = canonicalProfile({
    id: "other",
    nonce: 9,
    rating: 1480,
  });
  Object.assign(h.local, h.profiles.actor);
  await h.tick();
  assert.deepEqual(h.stored, []);
  h.server.actor = canonicalProfile({ nonce: 14, rating: 1501 });
  h.server.opponent = canonicalProfile({
    id: "other",
    nonce: 9,
    rating: 1499,
  });
  h.server.pending = false;
  await h.tick();
  assert.deepEqual(
    h.reads.map((read) => read.matchId),
    ["auto_game1", "auto_game1", "auto_game1"],
  );
  assert.deepEqual(h.stored, [1501, 14, 0]);
  assert.equal(h.profiles.opponent.rating, 1499);
});

for (const when of ["before", "during"]) {
  test(`settled stats repair login and stored counters when the board hydrates ${when} the read`, async (t) => {
    const h = harness(t);
    h.server.actor = canonicalProfile({
      rating: 1611,
      nonce: 14,
      totalManaPoints: 4,
    });
    h.server.opponent = canonicalProfile({
      id: "other",
      rating: 1389,
      nonce: 9,
    });
    const hydrate = () => {
      h.profiles.actor = { ...h.server.actor };
      h.profiles.opponent = { ...h.server.opponent };
    };
    await h.connection.finishMatch();
    if (when === "before") hydrate();
    else {
      const services = h.connection["services"];
      const read = services.readMatchRatingsViaApi;
      services.readMatchRatingsViaApi = async (request, token) => {
        const result = await read(request, token);
        hydrate();
        return result;
      };
    }
    await h.tick();
    await h.tick();
    assert.equal(h.reads.length, 1);
    assert.deepEqual(h.stored, [1611, 14, 4]);
    assert.equal(h.profiles.login.rating, 1611);
    assert.equal(h.profiles.login.nonce, 14);
    assert.equal(h.profiles.login.totalManaPoints, 4);
  });
}

/**
 * @param {test.TestContext} t
 * @param {typeof import("../src/services/profileApi.ts").getProfileByLoginIdViaApi} lookup
 * @param {Promise<void>} [pendingMine]
 */
function profileLookupHarness(t, lookup, pendingMine) {
  const h = harness(t, "auto_game", "auto_game1", {
    setupPlayerId() {},
    rocksMiningService: { getPendingMine: () => pendingMine },
    MatchSyncChannel: class {
      stop() {}
    },
    getProfileByLoginIdViaApi: lookup,
    didGetPlayerProfile: (profile, uid, own) =>
      updatePlayerMetadataWithProfile(profile, uid, own, () => {}),
  });
  bindPlayerMetadataRuntime({
    createSessionGuard: () => h.connection.createPlayerMetadataGuard(),
    getProfileByLoginId: (uid) => h.connection.getProfileByLoginId(uid),
    isWatchOnly: () => false,
    syncOwnProfileMiningState() {},
    syncTutorialProgress() {},
    updateProfileDisplayName() {},
    updateEmojiAndAuraIfNeeded() {},
  });
  return h;
}

for (const [login, saved, scenario] of /** @type {const} */ ([
  [false, false, "both copies are stale"],
  [true, false, "only storage is stale"],
  [false, true, "only the linked login is stale"],
  [true, true, "both copies are current"],
])) {
  test(`after three pending polls a preloaded rating is kept when ${scenario}`, async (t) => {
    const stats = {
      id: "profile",
      rating: 1610,
      nonce: 14,
      totalManaPoints: 3,
      win: true,
      profileRevision: 6,
    };
    const actor = { ...canonicalProfile({ username: "Alice" }), ...stats };
    const h = profileLookupHarness(t, async () => actor);
    const { storage } = h.connection["services"];
    h.connection["hydrateSameProfilePlayer"]("actor");
    await flush();
    assert.deepEqual(h.profiles.actor, actor);
    const alias = { ...h.profiles.login, ...stats };
    if (login) h.profiles.login = alias;
    if (saved) {
      Object.assign(h.local, stats);
      storage.setPlayerRatingSnapshot(stats);
    }
    const save = t.mock.method(storage, "setPlayerRatingSnapshot");
    h.server.pending = true;
    await h.connection.finishMatch();
    for (let i = 0; i < 4; i++) await h.tick();
    assert.equal(h.reads.length, 3);
    assert.deepEqual(h.profiles.actor, actor);
    assert.deepEqual(h.profiles.login, alias);
    assert.deepEqual(h.stored, saved ? [] : [1610, 14, 3]);
    assert.deepEqual(storage.getPlayerRatingSnapshot(), stats);
    assert.deepEqual(
      save.mock.calls.map((call) => call.arguments[0]),
      saved ? [] : [stats],
    );
    assert.equal(h.refresh.mock.callCount(), login && saved ? 0 : 1);
  });
}

test("a reconnect lookup during the last pending poll also refreshes the linked login and storage", async (t) => {
  const stats = {
    id: "profile",
    rating: 1620,
    nonce: 13,
    totalManaPoints: 0,
    win: true,
    profileRevision: 5,
  };
  const actor = { ...canonicalProfile({ username: "Alice" }), ...stats };
  const h = profileLookupHarness(t, async () => actor);
  h.server.pending = true;
  await h.connection.finishMatch();
  await h.tick();
  await h.tick();
  const release = holdNextRatingRead(h);
  const services = h.connection["services"];
  const save = t.mock.method(services.storage, "setPlayerRatingSnapshot");
  await h.tick();
  h.connection["hydrateSameProfilePlayer"]("actor");
  await flush();
  assert.deepEqual(h.profiles.actor, actor);
  release();
  await flush();
  await h.tick();
  assert.deepEqual(h.profiles.login, { ...h.server.actor, ...stats });
  assert.deepEqual(h.stored, [stats.rating, 13, 0]);
  assert.equal(save.mock.callCount(), 1);
  assert.deepEqual(
    h.refresh.mock.calls.map((call) => call.arguments),
    [[stats]],
  );
  assert.equal(h.reads.length, 3);
});

for (const scenario of ["before", "during", "expired", "navigation"]) {
  test(`a linked actor waits for the merged profile before applying ratings (${scenario})`, async (t) => {
    const lookup = Promise.withResolvers();
    const merged = canonicalProfile({ username: "Alice", nonce: 13 });
    const retired = canonicalProfile({ id: "retired", rating: 1410, nonce: 7 });
    const h = profileLookupHarness(t, async () => {
      await lookup.promise;
      return merged;
    });
    if (scenario === "during") {
      const services = h.connection["services"];
      const read = services.readMatchRatingsViaApi;
      services.readMatchRatingsViaApi = async (request, token) => {
        const result = await read(request, token);
        if (h.reads.length === 1) h.profiles.actor = retired;
        return result;
      };
    } else h.profiles.actor = retired;
    h.connection["hydrateSameProfilePlayer"]("actor", true);
    await flush();
    h.server.actor = { ...merged, rating: 1611, win: true };
    h.server.opponent = { ...h.profiles.opponent, rating: 1389 };
    await h.connection.finishMatch();
    await h.tick();
    assert.equal(h.profiles.actor, retired);
    assert.equal(h.profiles.login.rating, 1500);
    assert.deepEqual(h.stored, []);
    if (scenario === "navigation") h.connection.detachFromMatchSession();
    if (scenario === "expired") {
      for (let i = 0; i < 2; i++) await h.tick();
    }
    lookup.resolve(undefined);
    await flush();
    for (let i = 0; i < 3; i++) await h.tick();
    const recovered = scenario === "before" || scenario === "during";
    assert.equal(h.reads.length, scenario === "during" ? 2 : recovered ? 1 : 0);
    assert.equal(retired.rating, 1410);
    assert.deepEqual(h.stored, recovered ? [1611, 13, 0] : []);
    assert.equal(h.profiles.login.rating, recovered ? 1611 : 1500);
    assert.equal(h.profiles.opponent.rating, recovered ? 1389 : 1500);
    assert.equal(h.refresh.mock.callCount(), recovered ? 1 : 0);
    if (recovered) assert.deepEqual(h.profiles.actor, h.server.actor);
  });
}

for (const outcome of [
  "merged",
  "mismatch",
  "navigation",
  "new session",
  "replaced",
]) {
  test(`an opponent identity change never blocks the verified player's rating (${outcome})`, async (t) => {
    const lookup = Promise.withResolvers();
    const merged = canonicalProfile({
      id: "merged",
      username: "Bob",
      rating: 1390,
      nonce: 3,
    });
    const fetch = t.mock.fn(async () => {
      await lookup.promise;
      return outcome === "mismatch"
        ? canonicalProfile({ id: "unexpected" })
        : merged;
    });
    const h = profileLookupHarness(t, fetch);
    const previous = h.profiles.opponent;
    h.server.actor = canonicalProfile({ rating: 1610, nonce: 14, win: true });
    h.server.opponent = merged;
    await h.connection.finishMatch();
    await h.tick();
    assert.equal(h.profiles.actor.rating, 1610);
    assert.equal(h.profiles.login.rating, 1610);
    assert.deepEqual(h.stored, [1610, 14, 0]);
    assert.equal(h.profiles.opponent, previous);
    assert.equal(previous.rating, 1500);
    assert.equal(fetch.mock.callCount(), 1);
    if (outcome === "navigation") h.connection.detachFromMatchSession();
    if (outcome === "new session")
      h.sessionAuth.emit(createTestSessionUser("login"));
    if (outcome === "replaced")
      h.profiles.opponent = canonicalProfile({ id: "replacement" });
    const expected = outcome === "merged" ? merged : h.profiles.opponent;
    lookup.resolve(undefined);
    await flush();
    await h.tick();
    assert.equal(h.profiles.opponent, expected);
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(h.reads.length, 1);
  });
}

for (const scenario of [
  "before",
  "after",
  "slow success",
  "unavailable",
  "navigation",
]) {
  test(`an uncached opponent gets at most one corrective lookup after startup (${scenario})`, async (t) => {
    const startup = Promise.withResolvers();
    const correction = Promise.withResolvers();
    const profile = canonicalProfile({
      id: "other",
      username: "Bob",
      nonce: 8,
    });
    const confirmed = { ...profile, rating: 1390, nonce: 9 };
    let attempts = 0;
    const h = profileLookupHarness(t, async () => {
      if (++attempts <= 2) {
        await startup.promise;
        if (scenario === "slow success") return profile;
        throw new Error("startup unavailable");
      }
      await correction.promise;
      if (scenario === "unavailable") throw new Error("still unavailable");
      return confirmed;
    });
    t.mock.method(h.connection["services"].console, "error", () => {});
    Reflect.deleteProperty(h.profiles, "opponent");
    h.board.observe(["opponent"]);
    await flush();
    if (scenario === "before") {
      startup.resolve(undefined);
      await flush();
      await h.tick();
      assert.equal(attempts, 2);
    }
    h.server.opponent = confirmed;
    await h.connection.finishMatch();
    await h.tick();
    if (scenario !== "before") {
      assert.equal(attempts, 1);
      startup.resolve(undefined);
      await flush();
      await h.tick();
    }
    const slow = scenario === "slow success";
    assert.equal(attempts, slow ? 1 : 3);
    if (scenario === "navigation") h.connection.detachFromMatchSession();
    correction.resolve(undefined);
    await flush();
    for (let i = 0; i < 3; i++) await h.tick();
    assert.equal(attempts, slow ? 1 : scenario === "unavailable" ? 4 : 3);
    const missing = scenario === "navigation" || scenario === "unavailable";
    assert.deepEqual(h.profiles.opponent, missing ? undefined : confirmed);
    assert.equal(h.reads.length, 1);
  });
}

for (const outcome of ["early", "late", "newer correction"]) {
  test(`a matching startup profile backs up the merged opponent's corrective lookup (${outcome})`, async (t) => {
    const original = Promise.withResolvers();
    const correction = Promise.withResolvers();
    const merged = canonicalProfile({
      id: "merged",
      username: "Bob",
      nonce: 8,
    });
    const confirmed = { ...merged, rating: 1390, nonce: 9 };
    const newer = { ...merged, rating: 1440, nonce: 10 };
    let attempts = 0;
    const h = profileLookupHarness(t, async () => {
      if (++attempts === 1) {
        await original.promise;
        return merged;
      }
      await correction.promise;
      if (attempts === 3 && outcome === "newer correction") return newer;
      throw new Error("corrective lookup unavailable");
    });
    t.mock.method(h.connection["services"].console, "error", () => {});
    h.board.observe(["opponent"]);
    await flush();
    h.server.opponent = confirmed;
    await h.connection.finishMatch();
    await h.tick();
    assert.equal(attempts, 2);
    if (outcome !== "late") {
      original.resolve(undefined);
      await flush();
    }
    correction.resolve(undefined);
    await flush();
    await h.tick();
    if (outcome === "late") {
      original.resolve(undefined);
      await flush();
    }
    assert.deepEqual(
      h.profiles.opponent,
      outcome === "newer correction" ? newer : confirmed,
    );
    assert.equal(attempts, 3);
  });
}

for (const prior of ["uncached", "old ID", "merged ID"]) {
  test(`a delayed lookup cannot overwrite the merged opponent's fresh profile (${prior})`, async (t) => {
    const first = Promise.withResolvers();
    const merged = canonicalProfile({
      id: "merged",
      username: "Bob",
      rating: 1390,
      nonce: 9,
    });
    const newer = { ...merged, rating: 1440, nonce: 10 };
    const fetch = t.mock.fn(async () => newer);
    const h = profileLookupHarness(t, fetch);
    const previous = h.profiles.opponent;
    if (prior === "uncached") Reflect.deleteProperty(h.profiles, "opponent");
    fetch.mock.mockImplementationOnce(async () => {
      await first.promise;
      return prior === "merged ID" ? merged : previous;
    });
    h.board.observe(["opponent"]);
    await flush();
    h.server.opponent = merged;
    await h.connection.finishMatch();
    await h.tick();
    if (prior !== "uncached") assert.equal(h.profiles.opponent, newer);
    first.resolve(undefined);
    await flush();
    assert.equal(h.profiles.opponent, newer);
    assert.equal(fetch.mock.callCount(), 2);
    assert.equal(h.reads.length, 1);
  });
}

for (const when of ["during", "after"]) {
  test(`older rematch profiles arriving ${when} settlement keep fresh ratings and hydrate other fields`, async (t) => {
    const lookup = Promise.withResolvers();
    const settlement = Promise.withResolvers();
    const actor = canonicalProfile({ nonce: 13, username: "Alice" });
    const opponent = canonicalProfile({
      id: "other",
      nonce: 8,
      username: "Bob",
    });
    actor.mining.materials.dust = 5;
    opponent.mining.materials.dust = 2;
    /** @type {string[]} */
    const requested = [];
    const h = profileLookupHarness(t, async (uid) => {
      requested.push(uid);
      await lookup.promise;
      return uid === "actor" ? actor : opponent;
    });
    const services = h.connection["services"];
    const read = services.readMatchRatingsViaApi;
    services.readMatchRatingsViaApi = async (request, token) => {
      const response = await read(request, token);
      await settlement.promise;
      return response;
    };
    h.connection["hydrateSameProfilePlayer"]("actor");
    h.board.observe(["opponent"]);
    await flush();
    assert.deepEqual(requested.sort(), ["actor", "opponent"]);

    h.server.actor = canonicalProfile({ rating: 1660, nonce: 13, win: true });
    h.server.opponent = canonicalProfile({
      id: "other",
      rating: 1340,
      nonce: 8,
    });
    await h.connection.finishMatch();
    await h.tick();
    assert.equal(h.reads.length, 1);
    if (when === "during") {
      lookup.resolve(undefined);
      await flush();
      assert.equal(h.profiles.actor.username, "Alice");
      assert.equal(h.profiles.opponent.username, "Bob");
    }
    settlement.resolve(undefined);
    await flush();
    if (when === "after") {
      assert.equal(h.profiles.actor.rating, 1660);
      assert.equal(h.profiles.opponent.rating, 1340);
      lookup.resolve(undefined);
      await flush();
    }
    await h.tick();
    assert.deepEqual(h.profiles.actor, { ...actor, rating: 1660, win: true });
    assert.deepEqual(h.profiles.opponent, { ...opponent, rating: 1340 });
    assert.equal(h.profiles.login.rating, 1660);
    assert.deepEqual(h.stored, [1660, 13, 0]);
  });
}

test("a retry and a lookup deferred by mining keep ratings read after settlement", async (t) => {
  /** @type {PromiseWithResolvers<void>} */
  const mine = Promise.withResolvers();
  const actor = canonicalProfile({
    rating: 1560,
    nonce: 13,
    username: "Alice",
  });
  const opponent = canonicalProfile({
    id: "other",
    rating: 1440,
    nonce: 8,
    username: "Bob",
  });
  /** @type {string[]} */
  const requested = [];
  const h = profileLookupHarness(
    t,
    async (uid) => {
      requested.push(uid);
      if (requested.length === 1) throw new Error("temporary-failure");
      return uid === "actor" ? actor : opponent;
    },
    mine.promise,
  );
  h.connection["hydrateSameProfilePlayer"]("actor");
  h.board.observe(["opponent"]);
  await flush();
  assert.deepEqual(requested, ["opponent"]);

  h.server.actor = canonicalProfile({ rating: 1610, nonce: 13, win: true });
  h.server.opponent = canonicalProfile({ id: "other", rating: 1390, nonce: 8 });
  await h.connection.finishMatch();
  t.mock.timers.tick(500);
  await flush();
  assert.equal(h.profiles.actor.rating, 1610);
  assert.equal(h.profiles.opponent.rating, 1390);
  mine.resolve();
  await flush();
  t.mock.timers.tick(500);
  await flush();
  assert.deepEqual(requested, ["opponent", "actor", "opponent"]);
  assert.deepEqual(h.profiles.actor, actor);
  assert.deepEqual(h.profiles.opponent, opponent);
});

test("a metadata fallback that waits for authentication uses the later lookup's rating", async (t) => {
  const opponent = canonicalProfile({ id: "other", rating: 1440, nonce: 8 });
  const lookup = t.mock.fn(async () => opponent);
  const h = profileLookupHarness(t, lookup);
  /** @type {PromiseWithResolvers<void>} */
  const auth = Promise.withResolvers();
  h.connection["ensureAuthenticated"] = () => auth.promise;
  const { nonce: _nonce, ...partial } = opponent;
  updatePlayerMetadataWithProfile(partial, "opponent", false, () => {});
  h.server.opponent = canonicalProfile({ id: "other", rating: 1390, nonce: 8 });
  await h.connection.finishMatch();
  await h.tick();
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal(h.profiles.opponent.rating, 1390);
  auth.resolve();
  await flush();
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(h.profiles.opponent.rating, 1440);
});

test("a newer rollback leaderboard updates both linked logins while the match rating is in flight", async (t) => {
  const h = harness(t);
  const gate = Promise.withResolvers();
  const ranked = {
    id: h.profiles.actor.id,
    rating: 1710,
    nonce: 13,
    totalManaPoints: 0,
    win: true,
  };
  const player = { ...ranked, rating: 1640, profileRevision: 2 };
  const opponent = {
    ...player,
    id: h.profiles.opponent.id,
    rating: 1360,
    nonce: 8,
    win: false,
  };
  h.connection["services"].readMatchRatingsViaApi = async (request) => {
    h.reads.push(request);
    await gate.promise;
    return { ok: true, state: "settled", player, opponent };
  };
  const later = { ...player, rating: 1650, profileRevision: 4 };
  /** @type {unknown[]} */
  const requests = [];
  /** @type {typeof fetch} */
  const readLeaderboard = async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    if (requests.length === 1)
      return Response.json(
        { ok: false, error: "invalid-argument", message: "invalid-request" },
        { status: 400 },
      );
    const stats = requests.length === 2 ? ranked : later;
    return Response.json({
      ok: true,
      profiles: [{ ...canonicalProfile(), ...stats }],
    });
  };
  t.mock.method(globalThis, "fetch", readLeaderboard);
  await h.connection.finishMatch();
  await h.tick();
  assert.equal(h.reads.length, 1);
  const [entry] = await h.connection.getLeaderboard("rating");
  assert.equal(entry?.rating, ranked.rating);
  assert.deepEqual(requests, [
    { type: "rating", includeProfileRevision: true },
    { type: "rating" },
  ]);
  gate.resolve(undefined);
  await flush();
  await h.tick();
  assert.equal(h.profiles.actor.rating, ranked.rating);
  assert.equal(h.profiles.login.rating, ranked.rating);
  assert.equal(h.profiles.opponent.rating, opponent.rating);
  assert.deepEqual(h.stored, [ranked.rating, 13, 0]);
  Object.assign(h.local, ranked);
  await h.connection.getLeaderboard("rating");
  assert.equal(h.profiles.actor.rating, later.rating);
  assert.equal(h.profiles.login.rating, later.rating);
  assert.deepEqual(
    h.refresh.mock.calls.map((call) => call.arguments),
    [[ranked, opponent], [later]],
  );
  assert.equal(h.reads.length, 1);
});

for (const [hostSource, guestSource] of /** @type {const} */ ([
  ["leaderboard", "match"],
  ["match", "leaderboard"],
  ["leaderboard", "leaderboard"],
  ["match", "match"],
  ["storage", "match"],
  ["storage", "leaderboard"],
])) {
  test(`a leaderboard arriving during a rating read uses the latest stats per player (host from ${hostSource}, guest from ${guestSource})`, async (t) => {
    const h = harness(t);
    const gate = Promise.withResolvers();
    const fromStorage = hostSource === "storage";
    const opponentNewer = guestSource === "leaderboard";
    const host = {
      id: h.profiles.actor.id,
      rating: 1630,
      nonce: 13,
      totalManaPoints: 0,
      win: true,
      profileRevision: 4,
    };
    const guest = {
      id: h.profiles.opponent.id,
      rating: 1370,
      nonce: 8,
      totalManaPoints: 0,
      win: false,
      profileRevision: 20,
    };
    const rankedHost = {
      ...host,
      rating: 1510,
      profileRevision: hostSource === "match" ? 3 : 5,
    };
    const rankedGuest = {
      ...guest,
      rating: 1290,
      profileRevision: opponentNewer ? 21 : 19,
    };
    const ranked = [
      { ...h.profiles.actor, ...rankedHost },
      { ...h.profiles.opponent, ...rankedGuest },
    ];
    t.mock.method(globalThis, "fetch", async () =>
      Response.json({ ok: true, profiles: ranked }),
    );
    h.connection["services"].readMatchRatingsViaApi = async (request) => {
      h.reads.push(request);
      await gate.promise;
      return { ok: true, state: "settled", player: host, opponent: guest };
    };
    await h.connection.finishMatch();
    await h.tick();
    assert.equal(h.reads.length, 1);
    assert.deepEqual(await h.connection.getLeaderboard("rating"), ranked);
    const storage = h.connection["services"].storage;
    const saved = {
      ...host,
      rating: 1710,
      profileRevision: 6,
      ...(opponentNewer && { nonce: 14, totalManaPoints: 3 }),
    };
    if (fromStorage) {
      Object.assign(h.local, saved);
      storage.setPlayerRatingSnapshot(saved);
    }
    const save = t.mock.method(storage, "setPlayerRatingSnapshot");
    gate.resolve(undefined);
    await flush();
    await h.tick();
    assert.equal(h.reads.length, 1);
    const expectedHost = {
      storage: saved,
      leaderboard: rankedHost,
      match: host,
    }[hostSource];
    const expectedGuest = opponentNewer ? rankedGuest : guest;
    assert.equal(h.profiles.actor.rating, expectedHost.rating);
    assert.equal(h.profiles.login.rating, expectedHost.rating);
    assert.equal(h.profiles.opponent.rating, expectedGuest.rating);
    assert.deepEqual(h.stored, fromStorage ? [] : [expectedHost.rating, 13, 0]);
    if (fromStorage) assert.equal(save.mock.callCount(), 0);
    assert.equal(h.refresh.mock.callCount(), 1);
    assert.deepEqual(h.refresh.mock.calls.at(-1)?.arguments, [
      expectedHost,
      expectedGuest,
    ]);
    if (fromStorage) {
      assert.deepEqual(getServerRating(host.id), rankedHost);
      h.sessionAuth.emit(createTestSessionUser("login"));
      assert.deepEqual((await h.connection.getLeaderboard())[0], ranked[0]);
    }
  });
}

for (const scenario of [
  "host",
  "opponent",
  "older",
  "navigation",
  "session",
  "profile",
]) {
  test(`a leaderboard arriving after settlement updates only the active match's newer ratings (${scenario})`, async (t) => {
    let observers = 0;
    const h = harness(t, "auto_game", "auto_game", {
      incrementLifecycleCounter: (name) => {
        if (name === "connectionObservers") observers++;
      },
      decrementLifecycleCounter: (name) => {
        if (name === "connectionObservers") observers--;
      },
    });
    const host = {
      ...h.profiles.actor,
      rating: 1630,
      profileRevision: 4,
      win: true,
    };
    const guest = { ...h.profiles.opponent, rating: 1370, profileRevision: 20 };
    Object.assign(h.server, { actor: host, opponent: guest });
    await h.connection.finishMatch();
    await h.tick();
    assert.deepEqual(h.stored, [1630, 13, 0]);
    Object.assign(h.local, host);
    h.stored.length = 0;
    h.refresh.mock.resetCalls();

    const rankedHost = {
      ...host,
      rating: 1510,
      username: "Other surface",
      win: false,
      profileRevision: scenario === "older" ? 3 : 5,
    };
    const rankedGuest = { ...guest, rating: 1290, profileRevision: 21 };
    const ranked = scenario === "opponent" ? rankedGuest : rankedHost;
    const release = Promise.withResolvers();
    t.mock.method(globalThis, "fetch", async () => {
      await release.promise;
      return Response.json({ ok: true, profiles: [ranked] });
    });
    const request = h.connection.getLeaderboard("rating");
    await flush();
    if (scenario === "navigation") h.connection.detachFromMatchSession();
    if (scenario === "session") {
      const saved = {
        id: host.id,
        rating: 1710,
        nonce: 13,
        totalManaPoints: 0,
        win: true,
        profileRevision: 6,
      };
      Object.assign(h.local, saved);
      h.connection["services"].storage.setPlayerRatingSnapshot(saved);
      h.sessionAuth.emit(createTestSessionUser("login"));
    }
    if (scenario === "profile") h.changeProfile();
    release.resolve(undefined);
    const [entry] = await request;
    if (scenario === "session") assert.deepEqual(entry, rankedHost);
    await h.tick();

    const own = scenario === "host" ? rankedHost : host;
    const other = scenario === "opponent" ? rankedGuest : guest;
    assert.equal(h.profiles.actor.rating, own.rating);
    assert.equal(h.profiles.login.rating, own.rating);
    assert.equal(h.profiles.actor.win, own.win);
    assert.equal(h.profiles.actor.username, "My profile");
    assert.equal(h.profiles.opponent.rating, other.rating);
    assert.deepEqual(h.stored, scenario === "host" ? [1510, 13, 0] : []);
    const updated = scenario === "host" || scenario === "opponent";
    assert.equal(h.refresh.mock.callCount(), updated ? 1 : 0);
    assert.equal(h.reads.length, 1);
    h.connection.detachFromMatchSession();
    assert.equal(observers, 0);
  });
}

/** @param {test.TestContext} t @param {Parameters<typeof profileLookupHarness>[1]} lookup */
async function settledProfileLookupHarness(t, lookup) {
  const h = profileLookupHarness(t, lookup);
  Object.assign(h.server, {
    actor: { ...h.server.actor, rating: 1630, profileRevision: 2 },
    opponent: { ...h.server.opponent, rating: 1370, profileRevision: 2 },
  });
  await h.connection.finishMatch();
  await h.tick();
  assert.equal(h.profiles.actor.rating, 1630);
  Object.assign(h.local, h.server.actor);
  h.refresh.mock.resetCalls();
  h.stored.length = 0;
  return h;
}

for (const revision of [6, 8]) {
  test(`a leaderboard at revision ${revision} and a delayed settlement at revision 7 stay ordered across verification`, async (t) => {
    const h = harness(t);
    const release = holdNextRatingRead(h);
    const actor = h.server.actor;
    const settled = { ...actor, rating: 1640, profileRevision: 7 };
    const ranked = {
      ...actor,
      rating: revision === 6 ? 1500 : 1670,
      profileRevision: revision,
    };
    h.server.actor = settled;
    await h.connection.finishMatch();
    await h.tick();

    const verified = captureIdentityHydration()("login", {
      ...actor,
      username: "Linked",
    });
    h.connection.onVerifiedProfileApplied("login", verified);
    h.profiles.actor = verified;
    t.mock.method(globalThis, "fetch", async () =>
      Response.json({ ok: true, profiles: [ranked] }),
    );
    await h.connection.getLeaderboard();
    release();
    await flush();
    await h.tick();

    const expected = revision === 6 ? settled : ranked;
    assert.equal(h.profiles.actor.username, verified.username);
    assert.equal(h.profiles.actor.rating, expected.rating);
    assert.equal(h.profiles.login.rating, expected.rating);
    assert.equal(
      getServerRating(actor.id)?.profileRevision,
      expected.profileRevision,
    );
    assert.deepEqual(h.stored, [
      expected.rating,
      actor.nonce,
      actor.totalManaPoints,
    ]);
    assert.equal(h.refresh.mock.callCount(), 1);
    assert.equal(h.reads.length, 1);
  });
}

test("a delayed settlement cannot supply the missing win for a newer verified revision", async (t) => {
  const h = harness(t);
  const { storage, profilesForUids } = h.connection["services"];
  const release = holdNextRatingRead(h);
  const delayed = { ...h.server.actor, rating: 1410, profileRevision: 5 };
  h.server.actor = delayed;
  await h.connection.finishMatch();
  await h.tick();

  const latest = {
    ...h.server.actor,
    username: "Linked",
    rating: 1610,
    win: true,
    profileRevision: 6,
  };
  const { win: _win, ...identity } = latest;
  const verified = captureIdentityHydration()("login", identity);
  profilesForUids.actor = verified;
  h.connection.onVerifiedProfileApplied("login", verified);
  Object.assign(h.local, verified);
  release();
  await flush();

  assert.equal(storage.getPlayerRatingSnapshot(), null);
  assert.deepEqual(h.profiles.actor, identity);
  assert.deepEqual(h.profiles.login, identity);
  assert.equal(h.reads.length, 1);
  let ranked = delayed;
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ ok: true, profiles: [ranked] }),
  );
  const stale = required((await h.connection.getLeaderboard())[0]);
  assert.equal(stale.rating, latest.rating);
  assert.equal(stale.profileRevision, undefined);
  assert.equal(presentationRevision(stale), delayed.profileRevision);
  assert.equal(storage.getPlayerRatingSnapshot(), null);
  ranked = latest;
  await h.connection.getLeaderboard();
  assert.deepEqual(h.profiles.actor, latest);
  assert.deepEqual(h.profiles.login, latest);
  assert.equal(storage.getPlayerRatingSnapshot()?.win, true);
  assert.equal(storage.getPlayerRatingSnapshot()?.profileRevision, 6);
});

for (const outcome of ["omitted", "conflicting"]) {
  test(`the final rating read handles verification with the win flag ${outcome}`, async (t) => {
    const h = harness(t);
    h.server.pending = true;
    await h.connection.finishMatch();
    await h.tick();
    await h.tick();

    const verify = captureIdentityHydration();
    const player = { ...h.server.actor, rating: 1360, profileRevision: 7 };
    const opponent = {
      ...h.server.opponent,
      rating: 1640,
      win: true,
      profileRevision: 4,
    };
    Object.assign(h.server, { pending: false, actor: player, opponent });
    const release = holdNextRatingRead(h);
    await h.tick();

    const { win: _win, ...identity } = h.profiles.actor;
    const verified = verify("login", {
      ...identity,
      username: "Linked",
      ...(outcome === "conflicting" && { win: true }),
    });
    h.connection["services"].profilesForUids.actor = verified;
    h.connection.onVerifiedProfileApplied("login", verified);
    release();
    await h.tick();
    assert.equal(h.reads.length, 3);
    assert.equal(h.profiles.actor.username, "Linked");
    assert.deepEqual(h.profiles.login, h.profiles.actor);
    if (outcome === "conflicting") {
      assert.deepEqual(h.profiles.actor, verified);
      assert.deepEqual(h.stored, []);
      return;
    }
    assert.deepEqual(h.profiles.actor, { ...player, username: "Linked" });
    assert.deepEqual(h.profiles.opponent, opponent);
    assert.deepEqual(h.stored, [1360, 13, 0]);
    assert.equal(h.refresh.mock.callCount(), 1);
  });
}

for (const scenario of [
  "during verification",
  "during verification, same revision confirmed",
  "after verification",
  "newer poll",
  "more games",
  "more mana",
]) {
  test(`the first settled rating read respects same-owner verification (${scenario})`, async (t) => {
    const h = harness(t);
    const { storage } = h.connection["services"];
    const startVerification = () =>
      captureIdentityHydration({
        getLoginId: () => "login",
        getPlayerRatingSnapshot: storage.getPlayerRatingSnapshot,
      });
    const player = {
      id: h.profiles.actor.id,
      rating: 1777,
      nonce: scenario === "more games" ? 14 : 13,
      totalManaPoints: scenario === "more mana" ? 3 : 0,
      win: true,
      profileRevision: 6,
    };
    const opponent = {
      ...player,
      id: "other",
      rating: 1223,
      nonce: 8,
      win: false,
    };
    const gate = Promise.withResolvers();
    h.connection["services"].readMatchRatingsViaApi = async (request) => {
      h.reads.push(request);
      await gate.promise;
      return { ok: true, state: "settled", player, opponent };
    };
    await h.connection.finishMatch();
    const priorVerification =
      scenario === "newer poll" ? startVerification() : null;
    await h.tick();
    assert.equal(h.reads.length, 1);
    const hydrate = priorVerification ?? startVerification();
    const identity = canonicalProfile({
      username: "Linked",
      rating: 1610,
      nonce: 13,
    });
    const apply = () => {
      const verified = hydrate("login", identity);
      h.connection.onVerifiedProfileApplied("login", verified);
      h.profiles.actor = verified;
      Object.assign(h.local, verified);
    };
    const confirm = scenario === "during verification, same revision confirmed";
    const duringVerification = scenario === "during verification" || confirm;
    const during = duringVerification || scenario === "newer poll";
    if (!during) apply();
    gate.resolve(undefined);
    await flush();
    if (during) {
      Object.assign(h.local, player);
      assert.deepEqual(storage.getPlayerRatingSnapshot(), player);
      apply();
    }
    await h.tick();
    await h.tick();
    const keepIdentity =
      duringVerification || scenario === "after verification";
    assert.deepEqual(
      h.profiles.actor,
      keepIdentity ? identity : { ...identity, ...player },
    );
    assert.equal(h.profiles.login.rating, h.profiles.actor.rating);
    assert.equal(h.profiles.opponent.rating, opponent.rating);
    assert.equal(h.refresh.mock.callCount(), 1);
    assert.deepEqual(h.refresh.mock.calls[0]?.arguments.at(-1), opponent);
    if (scenario === "after verification") {
      assert.deepEqual(h.stored, []);
      assert.equal(storage.getPlayerRatingSnapshot(), null);
    }
    assert.equal(h.reads.length, 1);
    if (keepIdentity) {
      const latest = confirm
        ? player
        : { ...player, rating: 1650, profileRevision: 7, win: false };
      const ranked = { ...identity, ...latest };
      t.mock.method(globalThis, "fetch", async () =>
        Response.json({ ok: true, profiles: [ranked] }),
      );
      const listener = t.mock.fn();
      t.after(subscribeToRatings(listener));
      const save = t.mock.method(storage, "setPlayerRatingSnapshot");
      assert.equal(storage.getPlayerRatingSnapshot(), null);
      for (let i = 0; i < 2; i++) {
        assert.deepEqual(await h.connection.getLeaderboard(), [ranked]);
        assert.deepEqual(h.profiles.actor, ranked);
        assert.deepEqual(h.profiles.login, ranked);
        assert.deepEqual(storage.getPlayerRatingSnapshot(), latest);
        assert.equal(h.refresh.mock.callCount(), 2);
        assert.equal(listener.mock.callCount(), 1);
        assert.equal(save.mock.callCount(), 1);
      }
      assert.equal(h.reads.length, 1);
    }
  });
}

for (const [order, profileRevision] of /** @type {const} */ ([
  [["lookup", "settlement", "verification"], 6],
  [["settlement", "lookup", "verification"], 6],
  [["lookup", "verification", "settlement"], 6],
  [["lookup", "verification", "settlement"], 7],
  [["verification", "lookup", "settlement"], 7],
  [["verification", "settlement", "lookup"], 7],
  [["settlement", "verification", "lookup"], 7],
])) {
  test(`a later settlement confirms a reconnect rating across delayed verification (${order.join(", ")}, revision ${profileRevision})`, async (t) => {
    const stats = {
      id: "profile",
      rating: 1640,
      nonce: 13,
      totalManaPoints: 0,
      win: true,
      profileRevision: 7,
    };
    const lookup = Promise.withResolvers();
    const h = profileLookupHarness(t, async () => {
      await lookup.promise;
      return { ...canonicalProfile(), ...stats };
    });
    h.connection["hydrateSameProfilePlayer"]("actor");
    await flush();
    const { storage, didGetPlayerProfile } = h.connection["services"];
    const verify = captureIdentityHydration({
      getLoginId: () => "login",
      getPlayerRatingSnapshot: storage.getPlayerRatingSnapshot,
    });
    const settlement = holdNextRatingRead(h);
    Object.assign(h.server, {
      actor: { ...h.server.actor, ...stats, profileRevision },
      opponent: { ...h.server.opponent, rating: 1360, profileRevision: 6 },
    });
    await h.connection.finishMatch();
    await h.tick();

    const { win: _win, ...identity } = canonicalProfile({
      username: "Linked",
      nonce: 13,
    });
    const respond = {
      lookup: () => lookup.resolve(undefined),
      settlement,
      verification() {
        if (order[2] === "verification")
          assert.deepEqual(storage.getPlayerRatingSnapshot(), stats);
        const verified = verify("login", identity);
        Object.assign(h.local, verified);
        didGetPlayerProfile(verified, "actor", true);
        h.connection.onVerifiedProfileApplied("login", verified);
      },
    };
    for (const response of order) {
      respond[response]();
      await flush();
    }
    const expected = { ...identity, ...stats };
    assert.deepEqual(h.profiles.actor, expected);
    assert.deepEqual(h.profiles.login, h.profiles.actor);
    assert.deepEqual(getServerRating(stats.id), stats);
    assert.deepEqual(storage.getPlayerRatingSnapshot(), stats);
    t.mock.method(globalThis, "fetch", async () =>
      Response.json({ ok: true, profiles: [expected] }),
    );
    assert.deepEqual(await h.connection.getLeaderboard(), [expected]);
    await h.tick();
    assert.deepEqual(h.profiles.actor, expected);
    assert.deepEqual(h.profiles.login, expected);
    assert.deepEqual(storage.getPlayerRatingSnapshot(), stats);
    assert.equal(h.reads.length, 1);
  });
}

test("an overlapping reconnect keeps the settlement lookup's mining data and newer appearance", async (t) => {
  const gate = Promise.withResolvers();
  const settlement = {
    ...canonicalProfile({ username: "Before", nonce: 13, eth: "stale" }),
    rating: 1600,
    profileRevision: 4,
  };
  settlement.mining.materials.dust = 6;
  const reconnect = {
    ...structuredClone(settlement),
    username: "After",
    cardBackgroundId: /** @type {const} */ (9),
    rating: 1700,
    profileRevision: 5,
  };
  const h = profileLookupHarness(t, async (uid) => {
    if (uid === "actor") return reconnect;
    await gate.promise;
    return settlement;
  });
  const verified = canonicalProfile({ nonce: 13, eth: "verified" });
  verified.mining.materials.dust = 1;
  h.connection.onVerifiedProfileApplied("login", verified);
  const pending = h.connection["getPlayerProfileWithRetry"](
    "login",
    () => true,
  );
  await flush();
  h.connection["hydrateSameProfilePlayer"]("actor");
  await flush();
  assert.equal(h.profiles.actor.username, "After");
  gate.resolve(undefined);
  const result = required(await pending);
  assert.equal(result.mining, settlement.mining);
  assert.equal(result.username, "After");
  assert.equal(result.cardBackgroundId, 9);
  assert.equal(result.rating, 1700);
  assert.equal(result.profileRevision, 5);
  assert.equal(result.eth, "verified");
});

for (const last of ["verification", "settlement"]) {
  test(`a delayed reconnect keeps the later rating from ${last}`, async (t) => {
    const release = Promise.withResolvers();
    const old = canonicalProfile({
      username: "Before",
      nonce: 13,
      rating: 1700,
    });
    const h = profileLookupHarness(t, async () => {
      await release.promise;
      return { ...old, profileRevision: 5 };
    });
    h.connection["hydrateSameProfilePlayer"]("actor");
    await flush();
    const { storage } = h.connection["services"];
    const verify = () => {
      const hydrate = captureIdentityHydration({
        getLoginId: () => "login",
        getPlayerRatingSnapshot: storage.getPlayerRatingSnapshot,
      });
      const verified = hydrate("login", {
        ...old,
        username: "Linked",
        emoji: 7,
        rating: 1610,
      });
      h.connection.onVerifiedProfileApplied("login", verified);
      h.profiles.actor = verified;
      Object.assign(h.local, verified);
    };
    if (last === "settlement") verify();
    const settled = { ...h.server.actor, rating: 1777, profileRevision: 6 };
    h.server.actor = settled;
    await h.connection.finishMatch();
    await h.tick();
    Object.assign(h.local, h.server.actor);
    if (last === "verification") verify();
    const expected = last === "verification" ? 1610 : settled.rating;
    assert.equal(h.profiles.actor.rating, expected);
    release.resolve(undefined);
    await flush();
    assert.equal(h.profiles.actor.rating, expected);
    assert.equal(h.profiles.login.rating, expected);
    assert.equal(
      h.connection["services"].profilesForUids.actor?.profileRevision,
      last === "verification" ? undefined : settled.profileRevision,
    );
    assert.equal(h.profiles.actor.username, "Linked");
    assert.equal(h.profiles.actor.emoji, 7);
    assert.equal(h.reads.length, 1);
  });
}

for (const revision of [6, 8]) {
  test(`a reconnect at revision 7 keeps verified cosmetics and the newer rating against revision ${revision}`, async (t) => {
    const gate = Promise.withResolvers();
    const lookup = {
      ...canonicalProfile({ username: "Before", emoji: 2, nonce: 13 }),
      rating: 1640,
      profileRevision: 7,
    };
    const h = profileLookupHarness(t, async () => {
      await gate.promise;
      return lookup;
    });
    h.connection["hydrateSameProfilePlayer"]("actor");
    await flush();
    const verified = captureIdentityHydration()(
      "login",
      canonicalProfile({ username: "Linked", emoji: 7, nonce: 13 }),
    );
    h.profiles.actor = verified;
    h.connection.onVerifiedProfileApplied("login", verified);
    const ranked = {
      ...verified,
      rating: revision === 6 ? 1500 : 1670,
      profileRevision: revision,
    };
    t.mock.method(globalThis, "fetch", async () =>
      Response.json({ ok: true, profiles: [ranked] }),
    );
    await h.connection.getLeaderboard();
    gate.resolve(undefined);
    await flush();
    const newest = revision === 6 ? lookup : ranked;
    assert.deepEqual(h.profiles.actor, {
      ...verified,
      rating: newest.rating,
      profileRevision: newest.profileRevision,
    });
  });
}

for (const cachedId of ["", "unrelated"]) {
  test(`a linked lookup started with ${cachedId || "empty"} storage cannot override first verification`, async (t) => {
    const gate = Promise.withResolvers();
    const h = profileLookupHarness(t, async () => {
      await gate.promise;
      return {
        ...canonicalProfile({ id: "retired", nonce: 13 }),
        profileRevision: 8,
      };
    });
    const { storage, didGetPlayerProfile } = h.connection["services"];
    h.connection["services"].ownProfileStore.reset();
    Reflect.deleteProperty(h.profiles, "actor");
    Reflect.deleteProperty(h.profiles, "login");
    storage.getProfileId = () => cachedId;
    h.connection["hydrateSameProfilePlayer"]("actor", true);
    await flush();
    const verified = captureIdentityHydration()(
      "login",
      canonicalProfile({ id: "merged", username: "Alicia", nonce: 13 }),
    );
    storage.getProfileId = () => verified.id;
    Object.assign(h.local, verified);
    didGetPlayerProfile(verified, "actor", true);
    h.connection.onVerifiedProfileApplied("login", verified);
    gate.resolve(undefined);
    await flush();
    assert.deepEqual(h.profiles.actor, verified);
    assert.deepEqual(h.profiles.login, verified);
    const settled = { ...verified, rating: 1630, profileRevision: 3 };
    Object.assign(h.server, {
      actor: settled,
      opponent: { ...h.server.opponent, profileRevision: 2 },
    });
    await h.connection.finishMatch();
    for (let i = 0; i < 3; i++) await h.tick();
    assert.equal(h.reads.length, 1);
    assert.deepEqual(h.profiles.actor, settled);
    assert.deepEqual(h.profiles.login, settled);
    assert.deepEqual(h.stored, [1630, 13, 0]);
  });
}

test("a fresh lookup can discover a different canonical owner before verification catches up", async (t) => {
  const merged = { ...canonicalProfile({ id: "merged" }), profileRevision: 2 };
  const h = profileLookupHarness(t, async () => merged);
  h.connection["hydrateSameProfilePlayer"]("actor");
  await flush();
  assert.deepEqual(h.profiles.actor, merged);
});

test("a pre-merge reconnect reply cannot replace the verified player or prevent the next rating read", async (t) => {
  const release = Promise.withResolvers();
  const lookup = t.mock.fn(async () => {
    await release.promise;
    return {
      ...canonicalProfile({ username: "Alice", rating: 2500, nonce: 13 }),
      profileRevision: 8,
    };
  });
  const h = profileLookupHarness(t, lookup);
  h.connection["hydrateSameProfilePlayer"]("actor");
  await flush();
  assert.equal(lookup.mock.callCount(), 1);
  const verified = captureIdentityHydration()(
    "login",
    canonicalProfile({ id: "replacement", username: "Alicia", nonce: 13 }),
  );
  h.changeProfile();
  Object.assign(h.local, verified);
  h.connection["services"].didGetPlayerProfile(verified, "actor", true);
  h.connection.onVerifiedProfileApplied("login", verified);
  release.resolve(undefined);
  await flush();
  assert.deepEqual(h.profiles.actor, verified);
  assert.deepEqual(h.profiles.login, verified);

  const player = { ...verified, rating: 1630, win: true, profileRevision: 3 };
  const opponent = { ...h.server.opponent, rating: 1370, profileRevision: 7 };
  Object.assign(h.server, { actor: player, opponent });
  await h.connection.finishMatch();
  for (let i = 0; i < 3; i++) await h.tick();
  assert.equal(h.reads.length, 1);
  assert.deepEqual(h.profiles.actor, player);
  assert.deepEqual(h.profiles.login, player);
  assert.deepEqual(h.profiles.opponent, opponent);
  assert.deepEqual(h.stored, [1630, 13, 0]);
});

test("an earlier leaderboard saved by a settled match still predates the verified identity", async (t) => {
  const h = await settledProfileLookupHarness(t, async () =>
    canonicalProfile(),
  );
  const { storage } = h.connection["services"];
  const response = Promise.withResolvers();
  const ranked = { ...h.profiles.actor, rating: 1777, profileRevision: 6 };
  t.mock.method(globalThis, "fetch", () => response.promise);
  const leaderboard = h.connection.getLeaderboard();
  await flush();
  const hydrate = captureIdentityHydration({
    getLoginId: () => "login",
    getPlayerRatingSnapshot: storage.getPlayerRatingSnapshot,
  });
  response.resolve(Response.json({ ok: true, profiles: [ranked] }));
  await leaderboard;
  assert.equal(h.profiles.actor.rating, ranked.rating);
  Object.assign(h.local, ranked);
  assert.equal(storage.getPlayerRatingSnapshot()?.rating, ranked.rating);
  const verified = canonicalProfile({ nonce: ranked.nonce, rating: 1610 });
  assert.deepEqual(hydrate("login", verified), verified);
});

test("a leaderboard still pending when the verified identity is applied cannot undo it", async (t) => {
  const h = await settledProfileLookupHarness(t, async () =>
    canonicalProfile(),
  );
  const response = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", () => response.promise);
  const leaderboard = h.connection.getLeaderboard();
  await flush();
  const ranked = { ...h.profiles.actor, rating: 1777, profileRevision: 6 };
  const verified = captureIdentityHydration()(
    "login",
    canonicalProfile({
      nonce: ranked.nonce,
      rating: 1610,
    }),
  );
  h.connection.onVerifiedProfileApplied("login", verified);
  h.profiles.actor = verified;
  Object.assign(h.local, verified);
  response.resolve(Response.json({ ok: true, profiles: [ranked] }));
  const [entry] = await leaderboard;
  assert.equal(h.profiles.actor.rating, verified.rating);
  assert.equal(entry?.rating, verified.rating);
  assert.deepEqual(h.stored, []);
  assert.equal(h.refresh.mock.callCount(), 0);
});

for (const source of ["profile lookup", "another tab"]) {
  for (const profileRevision of [3, 5, undefined]) {
    test(`a late leaderboard at revision 4 respects equal counters from ${source} (${profileRevision ?? "unversioned"})`, async (t) => {
      const stats = {
        id: "profile",
        rating: 1510,
        nonce: 13,
        totalManaPoints: 0,
        win: true,
      };
      const intermediate = profileRevision
        ? { ...stats, profileRevision }
        : null;
      const h = await settledProfileLookupHarness(t, async () => ({
        ...canonicalProfile({ username: "Alice" }),
        ...(intermediate ?? stats),
      }));
      const ranked = { ...h.server.actor, rating: 1400, profileRevision: 4 };
      const gate = Promise.withResolvers();
      t.mock.method(globalThis, "fetch", async () => {
        await gate.promise;
        return Response.json({ ok: true, profiles: [ranked] });
      });
      let request = profileRevision
        ? h.connection.getLeaderboard("rating")
        : null;
      await flush();
      if (source === "profile lookup") {
        h.connection["hydrateSameProfilePlayer"]("actor");
        await flush();
        assert.equal(h.profiles.actor.rating, 1510);
        if (h.stored.includes(stats.rating)) Object.assign(h.local, stats);
      } else {
        Object.assign(h.local, stats);
        h.connection["services"].storage.setPlayerRatingSnapshot(intermediate);
      }
      h.stored.length = 0;
      h.refresh.mock.resetCalls();
      const save = t.mock.method(
        h.connection["services"].storage,
        "setPlayerRatingSnapshot",
      );
      request ??= h.connection.getLeaderboard("rating");
      await flush();
      gate.resolve(undefined);
      const [entry] = await request;
      assert.deepEqual(
        entry,
        profileRevision === 5 ? { ...ranked, ...intermediate } : ranked,
      );
      await h.tick();
      if (profileRevision !== 5) {
        assert.equal(h.profiles.actor.rating, 1400);
        assert.equal(h.profiles.login.rating, 1400);
        assert.deepEqual(h.stored, [1400, 13, 0]);
        assert.equal(h.refresh.mock.callCount(), 1);
      } else {
        assert.equal(h.profiles.actor.rating, stats.rating);
        assert.equal(h.profiles.login.rating, stats.rating);
        const profiles = h.connection["services"].profilesForUids;
        assert.equal(profiles.actor?.profileRevision, 5);
        assert.equal(profiles.login?.profileRevision, 5);
        assert.deepEqual(h.stored, []);
        assert.equal(save.mock.callCount(), 0);
        if (source === "another tab") {
          assert.equal(h.refresh.mock.callCount(), 1);
          assert.deepEqual(h.refresh.mock.calls[0]?.arguments, [intermediate]);
        }
      }
      if (source === "profile lookup")
        assert.equal(h.profiles.actor.username, "Alice");
      assert.equal(h.reads.length, 1);
    });
  }
}

for (const profileRevision of [4, 6]) {
  test(`a linked actor's reconnect lookup at revision ${profileRevision} reconciles revision 5 saved by another tab`, async (t) => {
    const gate = Promise.withResolvers();
    const saved = {
      id: "profile",
      rating: 1510,
      nonce: 13,
      totalManaPoints: 0,
      win: true,
      profileRevision: 5,
    };
    const fetched = { ...saved, rating: 1410, win: false, profileRevision };
    const profile = {
      ...canonicalProfile({ username: "Alice", emoji: 7, aura: "rainbow" }),
      ...fetched,
    };
    const lookup = t.mock.fn(async () => {
      await gate.promise;
      return profile;
    });
    const h = await settledProfileLookupHarness(t, lookup);
    const alias = h.profiles.login;
    const opponent = h.profiles.opponent;

    h.connection["hydrateSameProfilePlayer"]("actor");
    await flush();
    assert.equal(lookup.mock.callCount(), 1);
    const { storage } = h.connection["services"];
    Object.assign(h.local, saved);
    storage.setPlayerRatingSnapshot(saved);
    const save = t.mock.method(storage, "setPlayerRatingSnapshot");
    gate.resolve(undefined);
    await flush();
    await h.tick();

    const newer = profileRevision > saved.profileRevision;
    const expected = newer ? fetched : saved;
    assert.deepEqual(getServerRating(profile.id), fetched);
    assert.deepEqual(h.profiles.actor, { ...profile, ...expected });
    assert.deepEqual(h.profiles.login, { ...alias, ...expected });
    assert.equal(h.profiles.opponent, opponent);
    assert.equal(h.refresh.mock.callCount(), 1);
    assert.deepEqual(h.refresh.mock.calls[0]?.arguments, [expected]);
    assert.deepEqual(h.stored, newer ? [fetched.rating, 13, 0] : []);
    assert.deepEqual(
      save.mock.calls.map((call) => call.arguments),
      newer ? [[fetched]] : [],
    );
    assert.equal(h.reads.length, 1);
    assert.equal(lookup.mock.callCount(), 1);
    if (!newer) {
      h.sessionAuth.emit(createTestSessionUser("login"));
      assert.deepEqual(
        await h.connection.getProfileByLoginId("actor"),
        profile,
      );
    }
  });
}

for (const [scenario, keepSaved] of /** @type {const} */ ([
  ["concurrent write", true],
  ["higher stored game count", true],
  ["higher stored mana", true],
  ["unchanged storage", false],
  ["higher lookup game count", false],
  ["higher lookup mana", false],
])) {
  test(`an unversioned reconnect lookup reconciles saved ratings after API rollback (${scenario})`, async (t) => {
    const gate = Promise.withResolvers();
    const profile = canonicalProfile({
      username: "Alicia",
      emoji: 7,
      rating: 1410,
      nonce: scenario === "higher lookup game count" ? 14 : 13,
      totalManaPoints: scenario === "higher lookup mana" ? 1 : 0,
    });
    const saved = {
      id: profile.id,
      rating: 1510,
      nonce: scenario === "higher stored game count" ? 14 : 13,
      totalManaPoints: scenario === "higher stored mana" ? 1 : 0,
      win: true,
      profileRevision: 5,
    };
    const lookup = t.mock.fn(async () => {
      await gate.promise;
      return profile;
    });
    const h = await settledProfileLookupHarness(t, lookup);
    const { storage } = h.connection["services"];
    const save = () => {
      Object.assign(h.local, saved);
      storage.setPlayerRatingSnapshot(saved);
    };
    const before =
      scenario === "unchanged storage" || scenario.startsWith("higher stored");
    if (before) save();
    h.connection["hydrateSameProfilePlayer"]("actor");
    await flush();
    assert.equal(lookup.mock.callCount(), 1);
    if (!before) save();
    gate.resolve(undefined);
    await flush();
    assert.deepEqual(
      h.profiles.actor,
      keepSaved ? { ...profile, ...saved } : profile,
    );
    if (keepSaved) {
      assert.equal(h.profiles.login.rating, saved.rating);
      assert.deepEqual(
        h.refresh.mock.calls.map((call) => call.arguments),
        [[saved]],
      );
      assert.deepEqual(h.stored, []);
    }
    assert.equal(h.reads.length, 1);
  });
}

for (const method of /** @type {const} */ ([
  "getProfileById",
  "getProfileByLoginId",
  "getLeaderboard",
])) {
  test(`${method} updates a settled board and linked login once when another tab has newer stats`, async (t) => {
    const release = Promise.withResolvers();
    const saved = {
      id: "profile",
      rating: 1510,
      nonce: 13,
      totalManaPoints: 0,
      win: true,
      profileRevision: 5,
    };
    const server = { ...saved, rating: 1410, profileRevision: 4 };
    const profile = {
      ...canonicalProfile({ username: "Event player" }),
      ...server,
    };
    const lookup = async () => {
      await release.promise;
      return profile;
    };
    const h = await settledProfileLookupHarness(t, lookup);
    t.mock.method(globalThis, "fetch", async () =>
      Response.json(
        method === "getLeaderboard"
          ? { ok: true, profiles: [await lookup()] }
          : { ok: true, profile: await lookup() },
      ),
    );
    const read = async () =>
      method === "getLeaderboard"
        ? (await h.connection.getLeaderboard())[0]
        : h.connection[method]("retired");
    const actor = h.profiles.actor;
    const alias = h.profiles.login;
    const pending = read();
    await flush();
    Object.assign(h.local, saved);
    const { storage } = h.connection["services"];
    storage.setPlayerRatingSnapshot(saved);
    const save = t.mock.method(storage, "setPlayerRatingSnapshot");
    release.resolve(undefined);
    assert.deepEqual(await pending, { ...profile, ...saved });
    assert.deepEqual(getServerRating(profile.id), server);
    assert.deepEqual(h.profiles.actor, { ...actor, ...saved });
    assert.deepEqual(h.profiles.login, { ...alias, ...saved });
    assert.deepEqual(await read(), { ...profile, ...saved });
    assert.deepEqual(
      h.refresh.mock.calls.map((call) => call.arguments),
      [[saved]],
    );
    assert.equal(save.mock.callCount(), 0);
    assert.deepEqual(h.stored, []);
    assert.equal(h.reads.length, 1);
    h.sessionAuth.emit(createTestSessionUser("login"));
    assert.deepEqual(await read(), profile);
    assert.equal(h.refresh.mock.callCount(), 1);
    assert.deepEqual(storage.getPlayerRatingSnapshot(), saved);
  });
}

test("profile ID lookups use saved ratings only for the verified canonical owner", async (t) => {
  const h = harness(t);
  const saved = {
    id: "profile",
    rating: 1510,
    nonce: 13,
    totalManaPoints: 0,
    win: true,
    profileRevision: 5,
  };
  Object.assign(h.local, saved);
  h.connection["services"].storage.setPlayerRatingSnapshot(saved);
  const owner = { ...h.profiles.actor, profileRevision: 4 };
  const other = { ...h.profiles.opponent, profileRevision: 4 };
  const responses = [owner, other, owner];
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ ok: true, profile: responses.shift() }),
  );
  assert.deepEqual(await h.connection.getProfileById("retired"), {
    ...owner,
    ...saved,
  });
  assert.deepEqual(await h.connection.getProfileById(other.id), other);
  h.sessionAuth.emit(createTestSessionUser("login"));
  assert.deepEqual(await h.connection.getProfileById(owner.id), owner);
});

/** @param {test.TestContext} t */
async function settledReconnectHarness(t) {
  const h = await reconnectHarness(t);
  const services = h.instance["services"];
  const refresh = t.mock.fn();
  services.refreshPlayerRatings = refresh;
  const host = { ...h.profiles.host, rating: 1380, profileRevision: 4 };
  const guest = { ...h.profiles.guest, rating: 1620, profileRevision: 8 };
  services.readMatchRatingsViaApi = async ({ matchId }) => {
    h.reads.push(matchId);
    return { ok: true, state: "settled", player: host, opponent: guest };
  };
  await h.tick();
  assert.equal(h.profiles.host.rating, 1380);
  services.storage.getPlayerRating = () => host.rating;
  return { ...h, services, refresh, host, guest };
}

test("same-match reconnect retains exactly one leaderboard subscription after settlement", async (t) => {
  const h = await settledReconnectHarness(t);
  const { host, refresh } = h;
  await h.reconnect();
  await h.reconnect();
  const newer = { ...host, rating: 1420, profileRevision: 5 };
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ ok: true, profiles: [newer] }),
  );
  await h.instance.getLeaderboard("rating");
  await h.tick();
  assert.equal(h.profiles.host.rating, 1420);
  assert.deepEqual(
    h.stored.mock.calls.map((call) => call.arguments[0]),
    [1380, 1420],
  );
  assert.equal(refresh.mock.callCount(), 2);
  assert.deepEqual(h.reads, ["auto_game"]);
});

for (const id of ["other", "merged"]) {
  test(`same-match reconnect follows the opponent's current profile after settlement (${id})`, async (t) => {
    const h = await settledReconnectHarness(t);
    const guest = { ...h.guest, id, rating: 1700, profileRevision: 9 };
    const { api } = h.instance["profileClient"]["dependencies"];
    api.getProfileByLoginIdViaApi = async (uid) =>
      uid === "guest" ? guest : h.host;
    h.services.didGetPlayerProfile = (profile, uid) => {
      h.services.profilesForUids[uid] = profile;
    };
    await h.reconnect();
    await flush();
    assert.deepEqual(h.profiles.guest, guest);

    const newer = { ...guest, rating: 1740, profileRevision: 10 };
    t.mock.method(globalThis, "fetch", async () =>
      Response.json({ ok: true, profiles: [newer] }),
    );
    await h.instance.getLeaderboard("rating");
    await h.tick();
    assert.deepEqual(h.profiles.guest, newer);
    assert.deepEqual(h.reads, ["auto_game"]);
  });
}

test("another tab synchronizing storage during the request still lets the board display confirmed ratings", async (t) => {
  const h = harness(t);
  h.server.actor = canonicalProfile({
    rating: 1611,
    nonce: 14,
    totalManaPoints: 4,
  });
  h.server.opponent = canonicalProfile({ id: "other", rating: 1389, nonce: 9 });
  const gate = Promise.withResolvers();
  const services = h.connection["services"];
  const read = services.readMatchRatingsViaApi;
  services.readMatchRatingsViaApi = async (request, token) => {
    const result = await read(request, token);
    await gate.promise;
    return result;
  };
  await h.connection.finishMatch();
  await h.tick();
  Object.assign(h.local, h.server.actor);
  gate.resolve(undefined);
  await h.tick();
  assert.deepEqual(h.stored, []);
  assert.equal(h.profiles.login.rating, 1611);
  assert.equal(h.profiles.actor.rating, 1611);
  assert.equal(h.profiles.opponent.rating, 1389);
  assert.equal(h.refresh.mock.callCount(), 1);
});

test("another tab finishing the previous round cannot block a fresh read when both rounds end before the first move", async (t) => {
  const h = harness(t, "auto_game", "auto_game1");
  h.server.actor = canonicalProfile({ rating: 1640, nonce: 13, win: true });
  h.server.opponent = canonicalProfile({ id: "other", rating: 1360, nonce: 8 });
  const services = h.connection["services"];
  const read = services.readMatchRatingsViaApi;
  services.readMatchRatingsViaApi = async (request, token) => {
    const result = await read(request, token);
    if (h.reads.length === 1) h.local.rating = 1520;
    return result;
  };
  await h.connection.finishMatch();
  await h.tick();
  assert.equal(h.profiles.actor.rating, 1500);
  assert.equal(h.local.rating, 1520);
  assert.deepEqual(h.stored, []);
  await h.tick();
  assert.deepEqual(
    h.reads.map(({ matchId }) => matchId),
    ["auto_game1", "auto_game1"],
  );
  assert.deepEqual(h.stored, [1640, 13, 0]);
  assert.equal(h.profiles.actor.rating, 1640);
  assert.equal(h.profiles.login.rating, 1640);
  assert.equal(h.profiles.opponent.rating, 1360);
  assert.equal(h.refresh.mock.callCount(), 1);
});

test("a conflicting stored rating waits for a fresh read before updating the board", async (t) => {
  const h = harness(t);
  h.server.actor = canonicalProfile({ rating: 1580, nonce: 13 });
  const services = h.connection["services"];
  const read = services.readMatchRatingsViaApi;
  services.readMatchRatingsViaApi = async (request, token) => {
    const response = await read(request, token);
    h.local.rating = 1600;
    return response;
  };
  await h.connection.finishMatch();
  await h.tick();
  assert.equal(h.profiles.actor.rating, 1500);
  h.server.actor = canonicalProfile({ rating: 1600, nonce: 13 });
  await h.tick();
  assert.equal(h.reads.length, 2);
  assert.deepEqual(h.stored, []);
  assert.equal(h.profiles.actor.rating, 1600);
  assert.equal(h.refresh.mock.callCount(), 1);
});

/** @param {test.TestContext} t @param {"live" | "cold" | "reconnect" | "waiting"} [ending] */
async function reconnectHarness(t, ending = "live", verified = true) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  t.after(resetPlayerMetadataCaches);
  const inviteId = "auto_game";
  let finished = ending === "cold";
  const h = inviteSession({
    initial: response(
      snapshot({
        inviteId,
        ...(ending === "waiting" && {
          guestId: null,
          automatchStateHint: "pending",
        }),
      }),
    ),
    wagers: {},
    readMatch: (_, { playerId }) =>
      canonicalMatch({
        color: playerId === "host" ? "white" : "black",
        status: finished ? "surrendered" : "active",
      }),
  });
  t.after(() => {
    h.instance.detachFromMatchSession();
    assert.equal(h.counters.get("connectionObservers"), 0);
  });
  const services = h.instance["services"];
  const profiles = {
    host: canonicalProfile(),
    guest: canonicalProfile({ id: "other" }),
  };
  services.profilesForUids = profiles;
  const stored = t.mock.fn();
  Object.assign(services.storage, {
    getPlayerRating: () => 1500,
    getPlayerNonce: () => 0,
    getPlayerTotalManaPoints: () => 0,
    getPlayerRatingSnapshot: () => null,
    setPlayerRatingSnapshot() {},
    setPlayerRating: stored,
    setPlayerNonce() {},
    setPlayerTotalManaPoints() {},
  });
  services.refreshPlayerRatings = t.mock.fn();
  /** @type {string[]} */
  const reads = [];
  const server = { pending: true, barrier: Promise.resolve() };
  services.readMatchRatingsViaApi = async ({ matchId }) => {
    reads.push(matchId);
    await server.barrier;
    return server.pending
      ? { ok: true, state: "pending" }
      : {
          ok: true,
          state: "settled",
          player: canonicalProfile({ rating: 1380 }),
          opponent: canonicalProfile({ id: "other", rating: 1620, win: true }),
        };
  };
  if (verified) h.instance.onVerifiedProfileApplied("login", profiles.host);
  await h.connect();
  finished = true;
  function publishSurrender() {
    const { options } = required(h.events.matches.at(-1));
    options.onSnapshot({
      ...required(options.initialSnapshot),
      revision: 2,
      hostMatch: canonicalMatch({ status: "surrendered" }),
    });
  }
  if (ending === "live") publishSurrender();
  h.setResponse(response(snapshot({ inviteId, revision: 2 })));
  return {
    ...h,
    profiles,
    stored,
    server,
    reads,
    publishSurrender,
    async holdRead() {
      /** @type {PromiseWithResolvers<void>} */
      const gate = Promise.withResolvers();
      server.pending = false;
      server.barrier = gate.promise;
      await this.tick();
      assert.equal(reads.length, 1);
      return gate.resolve;
    },
    async reconnect() {
      const before = required(h.context()).contextId;
      await h.connect();
      assert.notEqual(required(h.context()).contextId, before);
      assert.equal(h.currentMatch()?.status, "surrendered");
    },
    async tick(ms = 10_000) {
      t.mock.timers.tick(ms);
      await flush();
    },
  };
}

test("a historical completion in the initial snapshot does not start a rating read", async (t) => {
  const h = await reconnectHarness(t, "cold");
  await h.reconnect();
  await h.tick();
  assert.deepEqual(h.reads, []);
});

for (const timing of ["during", "after"]) {
  test(`a waiting host refreshes ratings once when the first guest surrenders ${timing} reconnect`, async (t) => {
    const h = await reconnectHarness(t, "waiting");
    assert.equal(
      required(h.events.matches.at(-1)).options.initialSnapshot?.guestPlayerId,
      null,
    );
    const services = h.instance["services"];
    const bootstrap = services.readGameBootstrapViaApi;
    const guestMatch = canonicalMatch({
      color: "black",
      status: "surrendered",
    });
    services.readGameBootstrapViaApi = async (...args) => {
      const result = await bootstrap(...args);
      result.match.hostMatch = canonicalMatch();
      if (timing === "during") result.match.guestMatch = guestMatch;
      return result;
    };
    services.readMatchRatingsViaApi = async ({ opponentId }) => {
      h.reads.push(opponentId);
      return {
        ok: true,
        state: "settled",
        player: canonicalProfile({ rating: 1630, win: true }),
        opponent: canonicalProfile({ id: "other", rating: 1370 }),
      };
    };
    await h.connect();
    const { options } = required(h.events.matches.at(-1));
    const joined = required(options.initialSnapshot);
    assert.equal(joined.guestPlayerId, "guest");
    if (timing === "after") {
      await h.tick();
      assert.deepEqual(h.reads, []);
      options.onSnapshot({ ...joined, revision: 3, guestMatch });
    }
    await h.tick();
    await h.tick();
    assert.deepEqual(h.reads, ["guest"]);
    assert.equal(h.profiles.host.rating, 1630);
    assert.equal(h.profiles.guest.rating, 1370);
    assert.equal(h.stored.mock.callCount(), 1);
  });
}

for (const state of /** @type {const} */ (["live", "reconnect"])) {
  test(`a different known opponent starts a clean round after ${state}`, async (t) => {
    const h = await reconnectHarness(t, state);
    const live = required(h.instance["live"]);
    const round = live.round();
    const match = required(live.board.snapshot);
    const next = round.readmit(
      {
        viewer: live.viewer,
        actorUid: live.context.actorUid,
        hasPendingProposal: false,
        match: { ...match, guestPlayerId: "different" },
      },
      h.sessionAuth.currentUser,
    );
    assert.notEqual(next, round);
    assert.equal(next.ratingStatus, "initial");
    assert.equal(next.boardState.progress, null);
    assert.notEqual(round.ratingStatus, "initial");
    assert.ok(round.boardState.progress);
  });
}

test("a newly accepted rematch refreshes ratings when the first snapshot already shows surrender", async (t) => {
  const h = await reconnectHarness(t, "cold");
  const inviteId = "auto_game";
  const matchId = inviteId + "1";
  const rematches = { state: /** @type {const} */ ("open"), indices: [1] };
  required(h.channel()).emit(
    snapshot({ inviteId, revision: 2, guestRematches: rematches }),
  );
  const hostMatch = canonicalMatch({ color: "black" });
  const services = h.instance["services"];
  services.proposeRematchViaApi = async () => ({
    ok: true,
    inviteId,
    actorUid: "host",
    matchId,
    rematches,
    match: hostMatch,
  });
  assert.equal(h.instance.sendRematchProposal(), true);
  await flush();
  const { options } = required(h.events.matches.at(-1));
  assert.equal(options.matchId, matchId);
  assert.equal(options.initialSnapshot, undefined);
  services.readMatchRatingsViaApi = async (request) => {
    h.reads.push(request.matchId);
    return {
      ok: true,
      state: "settled",
      player: canonicalProfile({ rating: 1620, win: true }),
      opponent: canonicalProfile({ id: "other", rating: 1380 }),
    };
  };
  options.onSnapshot({
    inviteId,
    matchId,
    revision: 3,
    hostPlayerId: "host",
    guestPlayerId: "guest",
    hostMatch,
    guestMatch: canonicalMatch({ status: "surrendered" }),
  });
  await h.tick();
  assert.deepEqual(h.reads, [matchId]);
  assert.equal(h.profiles.host.rating, 1620);
  assert.equal(h.profiles.guest.rating, 1380);
  assert.equal(h.stored.mock.callCount(), 1);
});

for (const recovery of [
  "approved",
  "delayed",
  "session",
  "actor",
  "later round",
]) {
  test(`a lost rematch reply only refreshes its own recovered round (${recovery})`, async (t) => {
    const h = await reconnectHarness(t);
    const inviteId = "auto_game";
    const rematches = { state: /** @type {const} */ ("open"), indices: [1] };
    const offered = snapshot({
      inviteId,
      revision: 2,
      guestRematches: rematches,
    });
    h.setResponse(response(offered));
    required(h.channel()).emit(offered);
    const services = h.instance["services"];
    const bootstrap = services.readGameBootstrapViaApi;
    services.readGameBootstrapViaApi = async (...args) => {
      const result = await bootstrap(...args);
      if (result.match.matchId !== inviteId) {
        result.match.hostMatch = canonicalMatch({ color: "black" });
        result.match.guestMatch = canonicalMatch({ status: "surrendered" });
      }
      return result;
    };
    const lost = Promise.withResolvers();
    services.proposeRematchViaApi = () => lost.promise;
    assert.equal(h.instance.sendRematchProposal(), true);
    await flush();
    if (recovery === "delayed") await h.connect();
    if (recovery === "session") {
      h.authChange({ uid: "login", sessionId: "replacement" });
      h.instance.onVerifiedProfileApplied("login", canonicalProfile());
    }
    const target = recovery === "later round" ? [1, 2] : [1];
    const approved = snapshot({
      inviteId,
      revision: 3,
      hostRematches: { state: "open", indices: target },
      guestRematches: { state: "open", indices: target },
    });
    h.setResponse(
      response(
        approved,
        recovery === "actor" ? { role: "guest", actorUid: "guest" } : {},
      ),
    );
    required(h.channel()).emit(approved);
    lost.reject(new Error("lost rematch reply"));
    await flush();
    const matchId = inviteId + target.at(-1);
    assert.equal(h.context()?.matchId, matchId);
    assert.equal(
      h.context()?.actorUid,
      recovery === "actor" ? "guest" : "host",
    );
    await h.tick();
    const expected = recovery === "approved" || recovery === "delayed";
    assert.deepEqual(h.reads, expected ? [matchId] : []);
    await h.connect();
    h.server.pending = false;
    await h.tick();
    await h.tick();
    assert.deepEqual(h.reads, expected ? [matchId, matchId] : []);
    assert.equal(h.stored.mock.callCount(), expected ? 1 : 0);
  });
}

for (const pending of [false, true]) {
  test(`reconnect after a missed surrender snapshot preserves the ${pending ? "exhausted" : "completed"} rating read`, async (t) => {
    const h = await reconnectHarness(t, "reconnect");
    h.server.pending = pending;
    assert.equal(h.instance.surrender(), true);
    await h.instance.finishMatch();
    for (let i = 0; i < 4; i++) await h.tick();
    const count = pending ? 3 : 1;
    assert.equal(h.reads.length, count);
    await h.reconnect();
    await h.instance.finishMatch();
    for (let i = 0; i < 4; i++) await h.tick();
    assert.equal(h.reads.length, count);
    assert.equal(h.stored.mock.callCount(), pending ? 0 : 1);
  });
}

for (const replacement of [
  "none",
  "reconnect",
  "session",
  "session after reconnect",
  "navigation",
  "merged",
]) {
  test(`a rating read waiting for verified identity stays scoped to the original player and match (${replacement})`, async (t) => {
    const h = await reconnectHarness(t, "reconnect", false);
    const storage = h.instance["services"].storage;
    storage.getProfileId = () =>
      replacement === "merged" ? "previous-profile" : "";
    assert.equal(h.instance.surrender(), true);
    await h.instance.finishMatch();
    await h.tick();
    assert.deepEqual(h.reads, []);
    if (
      replacement === "reconnect" ||
      replacement === "session after reconnect"
    )
      await h.reconnect();
    if (replacement === "navigation") h.instance.detachFromMatchSession();
    if (replacement === "session" || replacement === "session after reconnect")
      h.authChange({ uid: "login", sessionId: "replacement" });
    storage.getProfileId = () => "profile";
    h.instance.onVerifiedProfileApplied("other-login", canonicalProfile());
    await h.tick();
    assert.deepEqual(h.reads, []);
    h.server.pending = false;
    h.instance.onVerifiedProfileApplied("login", canonicalProfile());
    h.instance.onVerifiedProfileApplied("login", canonicalProfile());
    await h.tick();
    const active =
      replacement === "none" ||
      replacement === "reconnect" ||
      replacement === "merged";
    assert.deepEqual(h.reads, active ? ["auto_game"] : []);
    assert.equal(h.profiles.host.rating, active ? 1380 : 1500);
  });
}

for (const ending of ["live", "reconnect", "local"]) {
  for (const verification of ["before", "after"]) {
    test(`a replacement session verified ${verification} a ${ending} finish refreshes ratings once`, async (t) => {
      const h = await reconnectHarness(t, "reconnect");
      const restored = t.mock.fn();
      t.after(h.instance.subscribeToAuthChanges(restored));
      h.sessionAuth.emit(h.sessionAuth.currentUser);
      h.authChange({ uid: "login", sessionId: "new-session" });
      h.sessionAuth.emit(h.sessionAuth.currentUser);
      assert.equal(restored.mock.callCount(), 2);
      h.server.pending = false;
      const verify = () =>
        h.instance.onVerifiedProfileApplied("login", canonicalProfile());
      if (verification === "before") verify();
      if (ending === "live") h.publishSurrender();
      else if (ending === "reconnect") await h.reconnect();
      else {
        assert.equal(h.instance.surrender(), true);
        await h.instance.finishMatch();
      }
      if (verification === "after") {
        await h.tick();
        assert.deepEqual(h.reads, []);
        verify();
      }
      await h.tick();
      assert.deepEqual(h.reads, ["auto_game"]);
      assert.equal(h.profiles.host.rating, 1380);
      await h.instance.finishMatch();
      await h.reconnect();
      await h.tick();
      assert.equal(h.reads.length, 1);
    });
  }
}

test("a match that ended during reconnect refreshes ratings once", async (t) => {
  const h = await reconnectHarness(t, "reconnect");
  h.server.pending = false;
  await h.reconnect();
  await h.tick();
  await h.reconnect();
  await h.tick();
  assert.deepEqual(h.reads, ["auto_game"]);
  assert.equal(h.profiles.host.rating, 1380);
});

test("same-match re-admission preserves the remaining delay before a rating retry", async (t) => {
  const h = await reconnectHarness(t);
  await h.tick(500);
  assert.deepEqual(h.reads, ["auto_game"]);
  await h.tick(1000);
  await h.reconnect();
  h.server.pending = false;
  await h.tick(499);
  assert.equal(h.reads.length, 1);
  await h.tick(1);
  assert.deepEqual(h.reads, ["auto_game", "auto_game"]);
  assert.equal(h.profiles.host.rating, 1380);
  assert.equal(h.profiles.guest.rating, 1620);
  assert.equal(h.stored.mock.callCount(), 1);
  await h.reconnect();
  await h.tick();
  assert.equal(h.reads.length, 2);
});

test("a replacement session releases the old round's rating observer on the same transport", async (t) => {
  const h = await reconnectHarness(t);
  const release = await h.holdRead();
  const live = required(h.instance["live"]);
  const original = live.round();
  const observers = required(h.counters.get("connectionObservers"));
  h.authChange({ uid: "login", generation: "new" });
  h.instance.onVerifiedProfileApplied("login", h.profiles.host);
  assert.equal(live.transport.isActive(), true);
  assert.notEqual(live.round(), original);
  assert.equal(original.currentBoard(), null);
  assert.equal(h.counters.get("connectionObservers"), observers - 1);
  release();
  await flush();
  assert.equal(h.stored.mock.callCount(), 0);
  assert.equal(h.profiles.host.rating, 1500);
});

for (const first of ["stale", "current"]) {
  test(`a same-round reconnect only displays the current profile when the ${first} read finishes first`, async (t) => {
    const h = inviteSession();
    t.after(() => h.instance.detachFromMatchSession());
    const stale = Promise.withResolvers();
    const current = Promise.withResolvers();
    const applied = t.mock.fn();
    const { api } = h.instance["profileClient"]["dependencies"];
    let reads = 0;
    api.getProfileByLoginIdViaApi = async (uid) => {
      if (uid !== "host") return canonicalProfile({ id: uid });
      return ++reads === 1 ? stale.promise : current.promise;
    };
    h.instance["services"].didGetPlayerProfile = (profile, _, own) => {
      if (own) applied(profile.username);
    };
    await h.connect();
    const guard = h.instance.createSessionGuard();
    const originalMetadata = h.instance.createPlayerMetadataGuard();
    assert.equal(originalMetadata(), true);
    assert.equal(reads, 1);
    await h.connect();
    assert.equal(guard(), true);
    assert.equal(originalMetadata(), false);
    const currentMetadata = h.instance.createPlayerMetadataGuard();
    assert.equal(reads, 2);
    const order = first === "stale" ? [stale, current] : [current, stale];
    for (const read of order) {
      read.resolve(
        canonicalProfile({
          id: "host",
          username: read === stale ? "Stale" : "Current",
        }),
      );
      await flush();
    }
    assert.deepEqual(
      applied.mock.calls.map(({ arguments: args }) => args),
      [["Current"]],
    );
    assert.equal(currentMetadata(), true);
  });
}

test("same-match re-admission keeps an in-flight rating read without starting another", async (t) => {
  const h = await reconnectHarness(t);
  const release = await h.holdRead();
  await h.reconnect();
  await h.tick();
  assert.equal(h.stored.mock.callCount(), 0);
  release();
  await flush();
  await h.tick();
  assert.deepEqual(h.reads, ["auto_game"]);
  assert.equal(h.stored.mock.callCount(), 1);
  assert.equal(h.stored.mock.calls[0]?.arguments[0], 1380);
  assert.equal(h.profiles.host.rating, 1380);
});

test("repeated same-match re-admissions retain the original three-read budget", async (t) => {
  const h = await reconnectHarness(t);
  for (let i = 0; i < 4; i++) {
    await h.tick();
    await h.reconnect();
  }
  await h.tick();
  assert.deepEqual(h.reads, ["auto_game", "auto_game", "auto_game"]);
  assert.equal(h.stored.mock.callCount(), 0);
});

for (const replacement of ["round", "session", "profile", "actor"]) {
  test(`a new ${replacement} does not inherit a pending rating read`, async (t) => {
    const h = await reconnectHarness(t);
    const release = await h.holdRead();
    if (replacement === "session")
      h.authChange({ uid: "login", sessionId: "other-session" });
    else if (replacement === "profile")
      h.instance["services"].storage.getProfileId = () => "replacement";
    else if (replacement === "actor")
      h.setResponse(
        response(snapshot({ inviteId: "auto_game", revision: 2 }), {
          role: "guest",
          actorUid: "guest",
        }),
      );
    else {
      h.setResponse(
        response(
          snapshot({
            inviteId: "auto_game",
            revision: 2,
            hostRematches: { state: "open", indices: [1] },
            guestRematches: { state: "open", indices: [1] },
          }),
        ),
      );
    }
    await h.reconnect();
    assert.equal(
      h.context()?.matchId,
      replacement === "round" ? "auto_game1" : "auto_game",
    );
    assert.equal(
      h.context()?.actorUid,
      replacement === "actor" ? "guest" : "host",
    );
    release();
    await flush();
    await h.tick();
    assert.deepEqual(h.reads, ["auto_game"]);
    assert.equal(h.stored.mock.callCount(), 0);
    assert.equal(h.profiles.host.rating, 1500);
  });
}

test("direct matches skip post-match profile reads", async (t) => {
  const h = harness(t, "direct");
  await h.connection.finishMatch();
  await h.tick();
  assert.deepEqual(h.reads, []);
});

test("a transient rating read failure retries without applying partial stats", async (t) => {
  const h = harness(t);
  h.server.actor = canonicalProfile({ rating: 1450, nonce: 13 });
  h.server.opponent = canonicalProfile({ id: "other", rating: 1550, nonce: 8 });
  const services = h.connection["services"];
  const read = services.readMatchRatingsViaApi;
  services.readMatchRatingsViaApi = async () => {
    throw new Error("lookup failed");
  };
  await h.connection.finishMatch();
  await h.tick();
  assert.deepEqual(h.stored, []);
  assert.equal(h.profiles.actor.rating, 1500);
  services.readMatchRatingsViaApi = read;
  await h.tick();
  assert.deepEqual(h.stored, [1450, 13, 0]);
  assert.equal(h.profiles.opponent.rating, 1550);
});

test("switching matches cancels a scheduled refresh before the rating read", async (t) => {
  const h = harness(t);
  await h.connection.finishMatch();
  h.connection.detachFromMatchSession();
  await h.tick();
  assert.deepEqual(h.reads, []);
});
