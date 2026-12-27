import { canonicalProfile, required } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";

registerTypeScriptTestHooks();

const { ProfileClient } = await import("../src/connection/profileClient.ts");
const { getServerRating } = await import("../src/utils/playerRatings.ts");
const { resetPlayerMetadataCaches } =
  await import("../src/utils/playerMetadataCache.ts");
const { createUserBoundAuthTokenProvider } =
  await import("../src/services/authApi.ts");

const settle = () => new Promise(setImmediate);
/** @param {string} id */
const profile = (id) => canonicalProfile({ id });

/** @param {{api?: Partial<import("../src/connection/profileClient.ts").ProfileClientApi>;
 * authenticate?: () => Promise<void>; wait?: (milliseconds: number) => void | Promise<void>}} [options] */
function harness({ api: handlers = {}, authenticate, wait } = {}) {
  /** @type {{user: import("../src/session/sessionAuth.ts").SessionUser; profileId: string | null;
   * storedAura: import("@mons/shared/appearance").Aura; authCalls: number; providerCalls: number;
   * providerError: Error | null; invalidations: number; auraReads: number; waits: number[]}} */
  const state = {
    user: {
      uid: "login",
      sessionId: "session",
      generation: "generation",
      getIdToken: async () => "token",
    },
    profileId: "profile",
    storedAura: "rainbow",
    authCalls: 0,
    providerCalls: 0,
    providerError: null,
    invalidations: 0,
    auraReads: 0,
    waits: [],
  };
  /** @type {Array<{name: keyof import("../src/connection/profileClient.ts").ProfileClientApi; args: unknown[]}>} */
  const calls = [];
  /** @type {import("../src/connection/profileClient.ts").ProfileClientApi} */
  const defaults = {
    getProfileByLoginIdViaApi: async (id) => profile(id),
    getProfileByIdViaApi: async (id) => profile(id),
    resolveProfileIdsViaApi: async (ids) => [...ids],
    readLeaderboardViaApi: async (type) => [profile(type)],
    editUsernameViaApi: async () => ({ ok: true }),
    updateProfileCustomizationViaApi: async () => ({ ok: true }),
  };
  /** @type {import("../src/connection/profileClient.ts").ProfileClientApi} */
  const api = {
    getProfileByLoginIdViaApi: (...args) => {
      calls.push({ name: "getProfileByLoginIdViaApi", args });
      return (
        handlers.getProfileByLoginIdViaApi ?? defaults.getProfileByLoginIdViaApi
      )(...args);
    },
    getProfileByIdViaApi: (...args) => {
      calls.push({ name: "getProfileByIdViaApi", args });
      return (handlers.getProfileByIdViaApi ?? defaults.getProfileByIdViaApi)(
        ...args,
      );
    },
    resolveProfileIdsViaApi: (...args) => {
      calls.push({ name: "resolveProfileIdsViaApi", args });
      return (
        handlers.resolveProfileIdsViaApi ?? defaults.resolveProfileIdsViaApi
      )(...args);
    },
    readLeaderboardViaApi: (...args) => {
      calls.push({ name: "readLeaderboardViaApi", args });
      return (handlers.readLeaderboardViaApi ?? defaults.readLeaderboardViaApi)(
        ...args,
      );
    },
    editUsernameViaApi: (...args) => {
      calls.push({ name: "editUsernameViaApi", args });
      return (handlers.editUsernameViaApi ?? defaults.editUsernameViaApi)(
        ...args,
      );
    },
    updateProfileCustomizationViaApi: (...args) => {
      calls.push({ name: "updateProfileCustomizationViaApi", args });
      return (
        handlers.updateProfileCustomizationViaApi ??
        defaults.updateProfileCustomizationViaApi
      )(...args);
    },
  };
  /** @type {import("../src/services/apiTransport.ts").AuthTokenProvider} */
  const tokenProvider = (forceRefresh) => state.user.getIdToken(forceRefresh);
  const client = new ProfileClient({
    ensureAuthenticated: async () => {
      state.authCalls++;
      await authenticate?.();
    },
    getCurrentUser: () => state.user,
    getAuthApiToken: tokenProvider,
    getUserBoundAuthTokenProvider: () => {
      state.providerCalls++;
      if (state.providerError) throw state.providerError;
      return createUserBoundAuthTokenProvider(state.user, () => state.user);
    },
    getLocalProfileId: () => state.profileId,
    getStoredEmojiAura: () => {
      state.auraReads++;
      return state.storedAura;
    },
    invalidateInitialIdentity: () => state.invalidations++,
    api,
    wait: async (milliseconds) => {
      state.waits.push(milliseconds);
      await wait?.(milliseconds);
    },
  });
  return { client, state, calls, tokenProvider };
}

test.beforeEach((t) => {
  assert.ok("mock" in t);
  t.mock.method(console, "error", () => {});
  t.after(resetPlayerMetadataCaches);
});

test("profile lookups preserve blank-ID handling, auth sequencing and unbound tokens", async () => {
  /** @type {PromiseWithResolvers<void>} */
  const authenticated = Promise.withResolvers();
  const h = harness({ authenticate: () => authenticated.promise });
  assert.equal(await h.client.getProfileById("  "), null);
  assert.deepEqual(await h.client.resolveProfileIds(["\t"]), [null]);
  assert.deepEqual(await h.client.resolveProfileIds([]), []);
  assert.equal(h.state.authCalls, 0);

  const login = h.client.getProfileByLoginId(" login ");
  const canonical = h.client.getProfileById(" profile ");
  assert.equal(h.state.authCalls, 2);
  assert.deepEqual(h.calls, []);
  authenticated.resolve();
  assert.equal((await login).id, " login ");
  assert.equal(required(await canonical).id, "profile");
  assert.deepEqual(
    h.calls.map(({ name, args }) => [name, ...args]),
    [
      ["getProfileByLoginIdViaApi", " login ", h.tokenProvider],
      ["getProfileByIdViaApi", "profile", h.tokenProvider],
    ],
  );
  assert.equal(h.state.providerCalls, 0);
});

test("plain lookups preserve null results, failures and late unbound replies", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/profiles").CompletePlayerProfile | null>} */
  const response = Promise.withResolvers();
  const failure = new Error("profile-not-found");
  const h = harness({
    api: {
      getProfileByIdViaApi: () => response.promise,
      getProfileByLoginIdViaApi: async () => {
        throw failure;
      },
    },
  });
  await assert.rejects(h.client.getProfileByLoginId("missing"), failure);
  const pending = h.client.getProfileById("missing");
  await settle();
  h.state.user = { ...h.state.user };
  response.resolve(null);
  assert.equal(await pending, null);
  assert.equal(h.state.providerCalls, 0);
});

for (const method of /** @type {const} */ ([
  "getProfileById",
  "getProfileByLoginId",
])) {
  test(`${method} protects the canonical player's rating from a delayed leaderboard`, async () => {
    const gate = Promise.withResolvers();
    const ranked = {
      ...profile("canonical"),
      username: "Ranked",
      profileRevision: 2,
    };
    const fresh = {
      ...ranked,
      username: "Lookup",
      profileRevision: 3,
      rating: 1620,
    };
    const h = harness({
      api: {
        getProfileByIdViaApi: async () => fresh,
        getProfileByLoginIdViaApi: async () => fresh,
        readLeaderboardViaApi: async () => {
          await gate.promise;
          return [ranked];
        },
      },
    });
    const pending = h.client.getLeaderboard();
    await settle();
    assert.equal(await h.client[method]("retired"), fresh);
    gate.resolve(undefined);
    assert.deepEqual(await pending, [
      { ...ranked, rating: 1620, profileRevision: 3 },
    ]);
    assert.equal(getServerRating("retired"), undefined);
    assert.equal(h.calls.length, 2);
  });

  test(`${method} reconciles a rollback reply with ratings received during the lookup`, async () => {
    const gate = Promise.withResolvers();
    const player = { ...profile("canonical"), username: "Alice" };
    const lookup = async () => {
      await gate.promise;
      return player;
    };
    const ranked = {
      ...player,
      username: "Ranked",
      rating: 1620,
      profileRevision: 3,
    };
    const h = harness({
      api: {
        getProfileByIdViaApi: lookup,
        getProfileByLoginIdViaApi: lookup,
        readLeaderboardViaApi: async () => [ranked],
      },
    });
    const pending = h.client[method]("retired");
    await settle();
    await h.client.getLeaderboard();
    gate.resolve(undefined);
    assert.deepEqual(await pending, {
      ...player,
      rating: 1620,
      profileRevision: 3,
    });
    assert.equal(await h.client[method]("retired"), player);
  });

  test(`${method} keeps a newer unversioned rating when an earlier leaderboard finishes during the lookup`, async () => {
    const releaseRanking = Promise.withResolvers();
    const releaseLookup = Promise.withResolvers();
    const player = { ...profile("canonical"), username: "Alice", rating: 1610 };
    const lookup = async () => {
      await releaseLookup.promise;
      return player;
    };
    const h = harness({
      api: {
        getProfileByIdViaApi: lookup,
        getProfileByLoginIdViaApi: lookup,
        readLeaderboardViaApi: async () => {
          await releaseRanking.promise;
          return [{ ...player, rating: 1777, profileRevision: 6 }];
        },
      },
    });
    const ranked = h.client.getLeaderboard();
    await settle();
    const pending = h.client[method]("retired");
    await settle();
    releaseRanking.resolve(undefined);
    await ranked;
    releaseLookup.resolve(undefined);
    assert.equal(await pending, player);
  });

  for (const change of ["session", "reset"]) {
    test(`${method} keeps late unbound replies out of the cache after ${change}`, async () => {
      const gate = Promise.withResolvers();
      const fresh = { ...profile("canonical"), profileRevision: 3 };
      const read = async () => {
        await gate.promise;
        return fresh;
      };
      const h = harness({
        api: { getProfileByIdViaApi: read, getProfileByLoginIdViaApi: read },
      });
      const pending = h.client[method]("retired");
      await settle();
      if (change === "session") h.state.user = { ...h.state.user };
      else h.client.resetProfile();
      gate.resolve(undefined);
      assert.equal(await pending, fresh);
      assert.equal(getServerRating(fresh.id), undefined);
    });
  }
}

test("canonical resolution trims and deduplicates IDs and rejects stale auth replies", async () => {
  /** @type {PromiseWithResolvers<(string | null)[]>} */
  const response = Promise.withResolvers();
  const h = harness({
    api: { resolveProfileIdsViaApi: () => response.promise },
  });
  const pending = h.client.resolveProfileIds([
    " retired-profile ",
    "retired-profile",
  ]);
  await settle();
  assert.equal(h.state.authCalls, 1);
  assert.deepEqual(required(h.calls[0]).args[0], ["retired-profile"]);
  assert.notEqual(required(h.calls[0]).args[1], h.tokenProvider);
  h.state.user = { ...h.state.user };
  response.resolve(["canonical-profile"]);
  await assert.rejects(pending, /authentication-changed/);
});

test("canonical resolution keeps nulls and duplicate IDs in input order", async () => {
  const h = harness({
    api: { resolveProfileIdsViaApi: async () => [null, "canonical"] },
  });
  assert.deepEqual(
    await h.client.resolveProfileIds(["missing", " retired ", " ", "retired"]),
    [null, "canonical", null, "canonical"],
  );
  assert.equal(h.calls.length, 1);
  assert.deepEqual(required(h.calls[0]).args[0], ["missing", "retired"]);
  assert.equal(h.state.providerCalls, 1);
});

test("player lookup retries once after one second with the same bound provider", async () => {
  const expected = profile("player");
  let attempts = 0;
  const h = harness({
    api: {
      getProfileByLoginIdViaApi: async () => {
        if (++attempts === 1) throw new Error("temporary-failure");
        return expected;
      },
    },
  });
  assert.equal(
    await h.client.getPlayerProfileWithRetry("player-login", () => true),
    expected,
  );
  assert.equal(h.state.authCalls, 1);
  assert.equal(h.state.providerCalls, 1);
  assert.deepEqual(h.state.waits, [1_000]);
  assert.equal(h.calls.length, 2);
  assert.equal(required(h.calls[0]).args[0], "player-login");
  assert.equal(required(h.calls[0]).args[1], required(h.calls[1]).args[1]);
  assert.notEqual(required(h.calls[0]).args[1], h.tokenProvider);
});

test("player lookup stops when its caller expires before authentication, response or retry", async () => {
  const inactive = harness();
  assert.equal(
    await inactive.client.getPlayerProfileWithRetry("login", () => false),
    null,
  );
  assert.equal(inactive.state.authCalls, 1);
  assert.equal(inactive.state.providerCalls, 0);
  assert.deepEqual(inactive.calls, []);

  /** @type {PromiseWithResolvers<import("@mons/shared/profiles").CompletePlayerProfile>} */
  const response = Promise.withResolvers();
  let current = true;
  const late = harness({
    api: { getProfileByLoginIdViaApi: () => response.promise },
  });
  const pending = late.client.getPlayerProfileWithRetry("login", () => current);
  await settle();
  current = false;
  const stale = { ...profile("late"), profileRevision: 3 };
  response.resolve(stale);
  assert.equal(await pending, null);
  assert.equal(getServerRating(stale.id), undefined);

  current = true;
  const retry = harness({
    api: {
      getProfileByLoginIdViaApi: async () => {
        throw new Error("temporary-failure");
      },
    },
    wait: () => {
      current = false;
    },
  });
  assert.equal(
    await retry.client.getPlayerProfileWithRetry("login", () => current),
    null,
  );
  assert.equal(retry.calls.length, 1);
  assert.deepEqual(retry.state.waits, [1_000]);
});

test("player lookup rejects a replaced auth owner and propagates the final failure", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/profiles").CompletePlayerProfile>} */
  const response = Promise.withResolvers();
  const h = harness({
    api: { getProfileByLoginIdViaApi: () => response.promise },
  });
  const pending = h.client.getPlayerProfileWithRetry("login", () => true);
  await settle();
  h.state.user = { ...h.state.user };
  response.resolve(profile("stale"));
  await assert.rejects(pending, /authentication-changed/);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.state.waits, [1_000]);

  const failure = new Error("still-unavailable");
  const failed = harness({
    api: {
      getProfileByLoginIdViaApi: async () => {
        throw failure;
      },
    },
  });
  await assert.rejects(
    failed.client.getPlayerProfileWithRetry("login", () => true),
    failure,
  );
  assert.equal(failed.calls.length, 2);
});

test("simultaneous reads share only matching rankings and failures can retry", async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const h = harness({
    api: {
      readLeaderboardViaApi: (type) =>
        type === "dust" ? first.promise : second.promise,
    },
  });
  const dust = h.client.getLeaderboard("dust");
  const duplicate = h.client.getLeaderboard("dust");
  const ice = h.client.getLeaderboard("ice");
  await settle();
  assert.deepEqual(
    h.calls.map(({ args }) => args[0]),
    ["dust", "ice"],
  );
  second.resolve([profile("ice")]);
  assert.equal(required((await ice)[0]).id, "ice");
  first.resolve([profile("dust")]);
  assert.equal(await dust, await duplicate);
  const failure = new Error("total-unavailable");
  let shouldFail = true;
  const failing = harness({
    api: {
      readLeaderboardViaApi: async (type) => {
        if (shouldFail && type === "total") throw failure;
        return [profile(type)];
      },
    },
  });
  await assert.rejects(failing.client.getLeaderboard("total"), failure);
  shouldFail = false;
  const result = await failing.client.getLeaderboard("total");
  assert.equal(required(result[0]).id, "total");
  assert.equal(failing.calls.length, 2);
});

for (const type of /** @type {const} */ (["dust", "total", "rating", "mp"])) {
  test(`profile reset during ${type} authentication prevents stale reads`, async () => {
    /** @type {PromiseWithResolvers<void>} */
    const authentication = Promise.withResolvers();
    const h = harness({ authenticate: () => authentication.promise });
    const rejected = assert.rejects(
      h.client.getLeaderboard(type),
      /authentication-changed/,
    );
    h.client.resetProfile();
    authentication.resolve();
    await rejected;
    assert.deepEqual(h.calls, []);
    await h.client.getLeaderboard("dust");
    assert.equal(h.calls.length, 1);
  });
  test(`profile reset rejects pending ${type} results before they reach UI caches`, async () => {
    /** @type {PromiseWithResolvers<import("@mons/shared/profiles").CompletePlayerProfile[]>} */
    const response = Promise.withResolvers();
    const h = harness({
      api: { readLeaderboardViaApi: () => response.promise },
    });
    const rejected = assert.rejects(
      h.client.getLeaderboard(type),
      /authentication-changed/,
    );
    await settle();
    h.client.resetProfile();
    response.resolve([profile("stale")]);
    await rejected;
    assert.equal(h.calls.length, 1);
  });
}

test("a stale request cannot evict the new profile's pending read", async () => {
  const old = Promise.withResolvers();
  const fresh = Promise.withResolvers();
  let count = 0;
  const h = harness({
    api: {
      readLeaderboardViaApi: () =>
        ++count === 1 ? old.promise : fresh.promise,
    },
  });
  const rejected = assert.rejects(
    h.client.getLeaderboard("dust"),
    /authentication-changed/,
  );
  await settle();
  h.client.resetProfile();
  const current = h.client.getLeaderboard("dust");
  await settle();
  old.resolve([profile("stale")]);
  await rejected;
  const duplicate = h.client.getLeaderboard("dust");
  await settle();
  assert.equal(count, 2);
  fresh.resolve([profile("current")]);
  assert.equal(await current, await duplicate);
});

test("each selection reads only that ranking and defaults to rating", async () => {
  const h = harness();
  await h.client.getLeaderboard();
  for (const type of /** @type {const} */ ([
    "rating",
    "mp",
    "total",
    "dust",
    "total",
  ])) {
    const rows = await h.client.getLeaderboard(type);
    assert.equal(required(rows[0]).id, type);
  }
  assert.deepEqual(
    h.calls.map(({ args }) => args[0]),
    ["rating", "rating", "mp", "total", "dust", "total"],
  );
  assert.ok(h.calls.every(({ args }) => args[1] === h.tokenProvider));
  assert.equal(h.state.authCalls, 6);
});

test("username edits preserve response validation, auth guards and successful invalidation", async () => {
  /** @type {import("@mons/shared/usernames").UsernameEditResponse} */
  const ok = { ok: true };
  const h = harness({ api: { editUsernameViaApi: async () => ok } });
  assert.equal(await h.client.editUsername(" Player "), ok);
  assert.equal(required(h.calls[0]).args[0], " Player ");
  assert.notEqual(required(h.calls[0]).args[1], h.tokenProvider);
  assert.equal(h.state.authCalls, 1);
  assert.equal(h.state.invalidations, 1);

  /** @type {import("@mons/shared/usernames").UsernameEditResponse} */
  const invalid = { ok: false, validationError: "Reserved" };
  const rejected = harness({
    api: { editUsernameViaApi: async () => invalid },
  });
  assert.equal(await rejected.client.editUsername("reserved"), invalid);
  assert.equal(rejected.state.invalidations, 0);

  /** @type {PromiseWithResolvers<import("@mons/shared/usernames").UsernameEditResponse>} */
  const response = Promise.withResolvers();
  const late = harness({ api: { editUsernameViaApi: () => response.promise } });
  const pending = late.client.editUsername("stale");
  await settle();
  late.state.user = { ...late.state.user };
  response.resolve(ok);
  await assert.rejects(pending, /authentication-changed/);
  assert.equal(late.state.invalidations, 0);

  const failure = new Error("username-unavailable");
  const failed = harness({
    api: {
      editUsernameViaApi: async () => {
        throw failure;
      },
    },
  });
  await assert.rejects(failed.client.editUsername("failed"), failure);
  assert.equal(failed.state.invalidations, 0);
});

test("customization methods remain void and send exact fields without authentication waits", async () => {
  const h = harness();
  /** @type {import("@mons/shared/appearance").StickerMap} */
  const stickers = { mana: "blue-mana" };
  const completed = ["first", "second"];
  /** @type {Array<{invoke: () => void; request: import("@mons/shared/profiles").ProfileCustomizationUpdateRequest}>} */
  const requests = [
    {
      invoke: () => h.client.updateCardBackgroundId(0),
      request: { field: "cardBackgroundId", value: 0 },
    },
    {
      invoke: () => h.client.updateCardSubtitleId(3),
      request: { field: "cardSubtitleId", value: 3 },
    },
    {
      invoke: () => h.client.updateProfileCounter("gp"),
      request: { field: "profileCounter", value: "gp" },
    },
    {
      invoke: () => h.client.updateProfileCounter("mp"),
      request: { field: "profileCounter", value: "mp" },
    },
    {
      invoke: () => h.client.updateProfileMons(null),
      request: { field: "profileMons", value: null },
    },
    {
      invoke: () => h.client.updateCardStickers(stickers),
      request: { field: "cardStickers", value: stickers },
    },
    {
      invoke: () => h.client.updateCompletedProblems(completed),
      request: { field: "completedProblems", value: completed },
    },
    {
      invoke: () => h.client.updateTutorialCompleted(false),
      request: { field: "tutorialCompleted", value: false },
    },
  ];
  for (const { invoke } of requests) assert.equal(invoke(), undefined);
  assert.equal(
    Reflect.apply(h.client.updateProfileCounter, h.client, ["unsupported"]),
    undefined,
  );
  assert.deepEqual(
    h.calls.map(({ args }) => args[0]),
    requests.map(({ request }) => request),
  );
  assert.equal(h.state.authCalls, 0);
  assert.equal(h.state.invalidations, 0);
  assert.ok(h.calls.every(({ args }) => args[1] !== h.tokenProvider));
  await settle();
  assert.equal(h.state.invalidations, requests.length);
});

test("stored emoji updates preserve canonical aura and an omitted aura uses the current preference", async () => {
  const h = harness();
  for (const aura of /** @type {const} */ ([undefined, "none", "rainbow"])) {
    assert.equal(h.client.updateStoredEmoji(1009, aura), undefined);
  }
  h.state.storedAura = "none";
  h.client.updateStoredEmoji(8, undefined);
  assert.deepEqual(
    h.calls.map(({ args }) => args[0]),
    [
      { field: "emojiAndAura", value: { emoji: 1009, aura: "rainbow" } },
      { field: "emojiAndAura", value: { emoji: 1009, aura: "none" } },
      { field: "emojiAndAura", value: { emoji: 1009, aura: "rainbow" } },
      { field: "emojiAndAura", value: { emoji: 8, aura: "none" } },
    ],
  );
  assert.equal(h.state.auraReads, 2);
  await settle();
});

test("customization skips absent profiles and provider failures and ignores rejected or stale replies", async () => {
  const h = harness();
  h.state.profileId = null;
  h.client.updateCardBackgroundId(1);
  assert.equal(h.state.providerCalls, 0);
  h.state.profileId = "profile";
  h.state.providerError = new Error("no-current-user");
  h.client.updateCardBackgroundId(2);
  assert.deepEqual(h.calls, []);

  const failed = harness({
    api: {
      updateProfileCustomizationViaApi: async () => {
        throw new Error("unavailable");
      },
    },
  });
  assert.equal(failed.client.updateCardBackgroundId(3), undefined);
  await settle();
  assert.equal(failed.state.invalidations, 0);

  /** @type {PromiseWithResolvers<import("@mons/shared/profiles").ProfileCustomizationUpdateResponse>} */
  const response = Promise.withResolvers();
  const late = harness({
    api: { updateProfileCustomizationViaApi: () => response.promise },
  });
  late.client.updateCardBackgroundId(4);
  late.state.user = { ...late.state.user };
  response.resolve({ ok: true });
  await settle();
  assert.equal(late.state.invalidations, 0);
});
