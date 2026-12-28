import { required, canonicalAppearance } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";
import { applicationStorageKey } from "../src/session/applicationDataStorage.ts";
import { bindPlayerMetadataRuntime } from "../src/utils/playerMetadataRuntimePort.ts";
import {
  captureRatingRead,
  isNewerRating,
  rememberServerRating,
  subscribeToRatings,
  withLatestRatings,
} from "../src/utils/playerRatings.ts";
import {
  profilesForUids,
  ensForUids,
} from "../src/utils/playerMetadataCache.ts";
import { isPlayerProfile } from "@mons/shared/profiles";
import { decodeEnsProfile } from "../src/utils/ensResolver.ts";

registerTypeScriptTestHooks();
const { updatePlayerMetadataWithProfile: hydrate, resetPlayerMetadataCaches } =
  await import("../src/utils/playerMetadata.ts");
const { ownProfileStore } =
  await import("../src/connection/ownProfileStore.ts");
const { bindOwnProfilePresentation } =
  await import("../src/connection/ownProfilePresentation.ts");
const owner = {
  uid: "login",
  sessionId: "session",
  generation: "generation",
  getIdToken: async () => "token",
};
bindOwnProfilePresentation(
  () => owner,
  () => "actor",
  {
    didUpdateIdCardMons: async () => {},
    updateEmojiAndAuraIfNeeded: () => {},
    refreshPlayerRatings: () => {},
  },
  () => false,
);
const originalStorage = Object.getOwnPropertyDescriptor(
  globalThis,
  "localStorage",
);
test.afterEach(() => {
  ownProfileStore.reset();
  resetPlayerMetadataCaches();
  if (originalStorage)
    Object.defineProperty(globalThis, "localStorage", originalStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

/**
 * @typedef {import("@mons/shared/profiles").PlayerProfile} Profile
 * @typedef {typeof import("../src/utils/storage.ts").storage} StorageContract
 * @typedef {typeof import("../src/utils/playerMetadataRuntimePort.ts")} RuntimePort
 * @typedef {object} FixtureData
 * @property {string} [loginId]
 * @property {string} [profileId]
 * @property {Exclude<Parameters<StorageContract["setCardBackgroundId"]>[0], null>} [cardBackgroundId]
 * @property {Exclude<Parameters<StorageContract["setCardStickers"]>[0], null>} [cardStickers]
 * @property {Exclude<Parameters<StorageContract["setCardSubtitleId"]>[0], null>} [cardSubtitleId]
 * @property {Exclude<Parameters<StorageContract["setProfileCounter"]>[0], null>} [profileCounter]
 * @property {Exclude<Parameters<StorageContract["setProfileMons"]>[0], null>} [profileMons]
 * @property {Exclude<Parameters<StorageContract["setPlayerEmojiId"]>[0], null>} [playerEmojiId]
 * @property {Exclude<Parameters<StorageContract["setPlayerEmojiAura"]>[0], null>} [playerEmojiAura]
 * @property {Exclude<Parameters<StorageContract["setUsername"]>[0], null>} [username]
 * @property {Exclude<Parameters<StorageContract["setPlayerRating"]>[0], null>} [playerRating]
 * @property {Parameters<StorageContract["setPlayerRatingSnapshot"]>[0]} [playerRatingSnapshot]
 * @property {Exclude<Parameters<StorageContract["setPlayerNonce"]>[0], null>} [playerNonce]
 * @property {Exclude<Parameters<StorageContract["setPlayerTotalManaPoints"]>[0], null>} [playerTotalManaPoints]
 * @property {Exclude<Parameters<StorageContract["setEthAddress"]>[0], null>} [ethAddress]
 * @property {Exclude<Parameters<StorageContract["setSolAddress"]>[0], null>} [solAddress]
 */
const cosmeticKeys = /** @type {const} */ ([
  "cardBackgroundId",
  "cardStickers",
  "cardSubtitleId",
  "profileCounter",
  "profileMons",
]);
/** @type {(keyof FixtureData)[]} */
const storageFields = [
  "loginId",
  "profileId",
  "cardBackgroundId",
  "cardStickers",
  "cardSubtitleId",
  "profileCounter",
  "profileMons",
  "playerEmojiId",
  "playerEmojiAura",
  "username",
  "playerRating",
  "playerRatingSnapshot",
  "playerNonce",
  "playerTotalManaPoints",
  "ethAddress",
  "solAddress",
];
/** @param {string} key */
const storageField = (key) =>
  required(storageFields.find((field) => applicationStorageKey(field) === key));
/** @param {unknown} value @returns {Response} */
function providerResponse(value) {
  const response = new Response();
  response.json = async () => value;
  return response;
}

/** @type {import("@mons/shared/profiles").CompletePlayerProfile} */
const fetchedProfile = {
  ...canonicalAppearance(),
  id: "profile",
  username: "Player",
  eth: null,
  sol: null,
  emoji: 1,
  aura: "none",
  rating: 1500,
  nonce: 1,
  totalManaPoints: 0,
  win: false,
  mining: {
    lastRockDate: null,
    materials: { dust: 0, slime: 0, gum: 0, metal: 0, ice: 0 },
  },
};
/** @satisfies {Pick<import("@mons/shared/appearance").ProfileAppearance, typeof cosmeticKeys[number]>} */
const storedCosmetics = {
  cardBackgroundId: 8,
  cardStickers: { mana: "blue-mana" },
  cardSubtitleId: 4,
  profileCounter: "mp",
  profileMons: { demon: 1, angel: 1, drainer: 1, spirit: 1, mystic: 1 },
};
const flush = () => new Promise(setImmediate);

/** @param {{ watchOnly?: boolean, unreadableCosmetic?: string | null }} [options] */
function harness({ watchOnly = false, unreadableCosmetic = null } = {}) {
  /** @type {PromiseWithResolvers<Profile>} */
  const { promise: profileRead, resolve: finishProfile } =
    Promise.withResolvers();
  let currentSession = true;
  /** @type {FixtureData} */
  const data = { ...storedCosmetics };
  /** @type {{ displays: Parameters<RuntimePort["updatePlayerEmojiAndAura"]>[], writes: string[], completions: number, lookups: number, mining: Profile[], tutorials: Parameters<RuntimePort["syncPlayerTutorialProgress"]>[] }} */
  const events = {
    displays: [],
    writes: [],
    completions: 0,
    lookups: 0,
    mining: [],
    tutorials: [],
  };
  resetPlayerMetadataCaches();
  /** @satisfies {Pick<Storage, "getItem" | "setItem" | "removeItem">} */
  const memoryStorage = {
    getItem(key) {
      const field = storageField(key);
      if (field === unreadableCosmetic) throw new Error("storage unavailable");
      return field in data ? JSON.stringify(data[field]) : null;
    },
    setItem(key, value) {
      events.writes.push(key);
      Reflect.set(data, storageField(key), JSON.parse(value));
    },
    removeItem(key) {
      events.writes.push(key);
      delete data[storageField(key)];
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: memoryStorage,
  });
  bindPlayerMetadataRuntime({
    createSessionGuard: () => () => currentSession,
    getProfileByLoginId: () => {
      events.lookups++;
      return profileRead;
    },
    syncOwnProfileMiningState: (profile) => {
      events.mining.push(profile);
    },
    syncTutorialProgress: (...args) => {
      events.tutorials.push(args);
    },
    isWatchOnly: () => watchOnly,
    updateProfileDisplayName: () => {},
    updateEmojiAndAuraIfNeeded: (...args) => {
      events.displays.push(args);
    },
  });
  return {
    data,
    events,
    profiles: profilesForUids,
    ens: ensForUids,
    /** @param {Partial<Profile>} [profile] */
    hydrate: (profile = { username: "Player" }, own = true) => {
      const completed = () => {
        events.completions++;
      };
      if (isPlayerProfile(profile))
        return hydrate(profile, "actor", own, completed);
      return Reflect.apply(hydrate, undefined, [
        profile,
        "actor",
        own,
        completed,
      ]);
    },
    finishProfile,
    invalidate: () => {
      currentSession = false;
    },
  };
}

test("a later own lookup updates presentation independently of a newer verified rating", () => {
  const h = harness();
  const verified = captureRatingRead().reconcile(
    {
      ...fetchedProfile,
      ...storedCosmetics,
      eth: "verified",
      profileRevision: 5,
    },
    {
      id: fetchedProfile.id,
      nonce: 8,
      rating: 1800,
      totalManaPoints: 0,
      win: true,
      profileRevision: 9,
    },
  ).value;
  Object.assign(h.data, {
    loginId: "login",
    profileId: verified.id,
    username: verified.username,
    playerEmojiId: verified.emoji,
    playerEmojiAura: verified.aura,
    playerRating: verified.rating,
    playerNonce: verified.nonce,
  });
  ownProfileStore.verify(owner, verified);
  const lookup = captureRatingRead(null, () => verified).reconcile({
    ...fetchedProfile,
    username: "NewName",
    emoji: 5,
    rating: 1600,
    nonce: 7,
    profileRevision: 7,
    eth: "unverified",
  }).value;
  ownProfileStore.acceptLookup(owner, lookup);
  const updated = required(ownProfileStore.profileFor(owner));
  assert.equal(updated.eth, verified.eth);
  assert.equal(updated.rating, 1800);
  assert.equal(updated.profileRevision, 9);
  assert.equal(h.data.playerRating, 1800);
  assert.equal(h.data.playerNonce, 8);
  assert.equal(h.data.username, "NewName");
  assert.equal(h.data.playerEmojiId, 5);
  for (const key of cosmeticKeys) {
    assert.deepEqual(updated[key], lookup[key]);
    assert.deepEqual(h.data[key], lookup[key] ?? undefined);
  }
});

test("a reconnect displays pending edits locally and caches only confirmed values", () => {
  const h = harness();
  const verified = captureRatingRead().reconcile({
    ...fetchedProfile,
    ...storedCosmetics,
    profileRevision: 5,
    cardStickers: /** @type {const} */ ({
      mana: "blue-mana",
      "bottom-left": "heart",
    }),
  }).value;
  Object.assign(h.data, {
    loginId: "login",
    profileId: verified.id,
    username: verified.username,
    playerEmojiId: verified.emoji,
    playerEmojiAura: verified.aura,
    cardStickers: verified.cardStickers,
  });
  ownProfileStore.verify(owner, verified);
  const avatar = /** @type {const} */ ({
    edit: { field: "emojiAndAura", value: { emoji: 3, aura: "rainbow" } },
    token: "avatar",
  });
  const subtitle = /** @type {const} */ ({
    edit: { field: "cardSubtitleId", value: 7 },
    token: "subtitle",
  });
  ownProfileStore.apply({ ...avatar, status: "pending" });
  ownProfileStore.apply({ ...subtitle, status: "pending" });
  assert.deepEqual(h.events.writes, []);
  const stale = captureRatingRead().reconcile({
    ...fetchedProfile,
    username: "Remote",
    profileRevision: 6,
  }).value;
  ownProfileStore.apply({
    edit: { field: "username", value: "LocalName" },
    token: "name",
    status: "saved",
    profileRevision: 7,
  });
  ownProfileStore.acceptLookup(owner, stale);
  assert.equal(h.data.username, "LocalName");
  assert.equal(h.data.cardBackgroundId, verified.cardBackgroundId);
  assert.equal(h.data.cardSubtitleId, verified.cardSubtitleId);
  assert.equal(h.data.playerEmojiId, verified.emoji);
  const lookup = captureRatingRead().reconcile({
    ...fetchedProfile,
    username: "LocalName",
    emoji: 5,
    profileRevision: 8,
  }).value;
  ownProfileStore.acceptLookup(owner, lookup);
  const updated = required(ownProfileStore.profileFor(owner));
  assert.equal(updated.username, "LocalName");
  assert.equal(updated.emoji, 3);
  assert.equal(updated.aura, "rainbow");
  assert.equal(updated.cardSubtitleId, 7);
  assert.equal(h.data.cardSubtitleId, lookup.cardSubtitleId);
  assert.deepEqual(h.data.cardStickers, lookup.cardStickers);
  assert.equal(h.data.cardBackgroundId, lookup.cardBackgroundId);
  assert.equal(h.data.username, "LocalName");
  assert.equal(h.data.playerEmojiId, lookup.emoji);
  assert.equal(h.data.playerEmojiAura, lookup.aura);
  ownProfileStore.apply({
    ...avatar,
    status: "saved",
    applied: avatar.edit,
    profileRevision: 9,
  });
  ownProfileStore.apply({ ...subtitle, status: "failed" });
  assert.equal(
    ownProfileStore.get(verified.id)?.cardSubtitleId,
    lookup.cardSubtitleId,
  );
  assert.equal(h.data.cardSubtitleId, lookup.cardSubtitleId);
  assert.equal(h.data.playerEmojiId, 3);
  assert.equal(h.data.playerEmojiAura, "rainbow");
});

test("versioned lookups keep the newest profile across tabs and repair stale cached fields", () => {
  const h = harness();
  const verified = captureRatingRead().reconcile({
    ...fetchedProfile,
    ...storedCosmetics,
    username: "Alicia",
    emoji: 5,
    profileRevision: 2,
  }).value;
  Object.assign(h.data, {
    loginId: "login",
    profileId: verified.id,
    username: "Alice",
    playerEmojiId: 2,
    playerEmojiAura: "none",
  });
  ownProfileStore.verify(owner, verified);
  const reconnect = captureRatingRead();
  const remote = captureRatingRead().reconcile(
    /** @type {const} */ ({
      ...verified,
      cardBackgroundId: 7,
      cardStickers: { "bottom-left": "heart" },
      profileRevision: 4,
    }),
  ).value;
  ownProfileStore.acceptLookup(owner, remote);
  ownProfileStore.acceptLookup(
    owner,
    reconnect.reconcile({
      ...verified,
      profileRevision: 3,
    }).value,
  );
  const updated = required(ownProfileStore.profileFor(owner));
  assert.equal(updated.cardBackgroundId, 7);
  assert.equal(h.data.cardBackgroundId, 7);
  assert.deepEqual(updated.cardStickers, { "bottom-left": "heart" });
  assert.deepEqual(h.data.cardStickers, updated.cardStickers);
  assert.equal(h.data.username, "Alicia");
  assert.equal(h.data.playerEmojiId, 5);
  const newer = captureRatingRead();
  const older = captureRatingRead().reconcile({
    ...remote,
    emoji: 4,
    profileRevision: 5,
  }).value;
  ownProfileStore.acceptLookup(owner, older);
  assert.equal(h.data.playerEmojiId, 4);
  const latest = newer.reconcile({
    ...verified,
    aura: /** @type {const} */ ("rainbow"),
    profileRevision: 6,
  }).value;
  const final = ownProfileStore.acceptLookup(owner, latest);
  assert.equal(final.emoji, 5);
  assert.equal(final.aura, "rainbow");
  assert.equal(h.data.playerEmojiId, latest.emoji);
  assert.equal(h.data.playerEmojiAura, latest.aura);
  assert.equal(h.data.cardBackgroundId, latest.cardBackgroundId);
  assert.deepEqual(h.data.cardStickers, latest.cardStickers);
});

test("an unreadable cosmetic does not block a reconnect or other cache updates", () => {
  const h = harness({ unreadableCosmetic: "cardBackgroundId" });
  const verified = captureRatingRead().reconcile({
    ...fetchedProfile,
    ...storedCosmetics,
    profileRevision: 1,
  }).value;
  Object.assign(h.data, {
    loginId: "login",
    profileId: verified.id,
    username: verified.username,
  });
  ownProfileStore.verify(owner, verified);
  const lookup = captureRatingRead().reconcile({
    ...fetchedProfile,
    username: "Alicia",
    emoji: 5,
    profileRevision: 2,
  }).value;
  ownProfileStore.acceptLookup(owner, lookup);
  const updated = required(ownProfileStore.profileFor(owner));
  assert.equal(updated.cardBackgroundId, lookup.cardBackgroundId);
  assert.equal(h.data.cardBackgroundId, verified.cardBackgroundId);
  assert.equal(h.data.username, lookup.username);
  assert.equal(h.data.playerEmojiId, lookup.emoji);
  assert.equal(h.data.cardSubtitleId, lookup.cardSubtitleId);
  assert.deepEqual(h.data.cardStickers, lookup.cardStickers);
});

test("stale and cross-account lookups cannot refresh the account presentation", () => {
  const h = harness();
  const older = captureRatingRead().reconcile({
    ...fetchedProfile,
    username: "Old",
    profileRevision: 1,
  }).value;
  const verified = captureRatingRead().reconcile({
    ...fetchedProfile,
    profileRevision: 2,
  }).value;
  const current = captureRatingRead().reconcile({
    ...fetchedProfile,
    username: "New",
    profileRevision: 3,
  }).value;
  const other = captureRatingRead().reconcile({
    ...fetchedProfile,
    id: "other",
    profileRevision: 4,
  }).value;
  Object.assign(h.data, {
    loginId: "login",
    profileId: verified.id,
    username: verified.username,
  });
  ownProfileStore.verify(owner, verified);
  ownProfileStore.acceptLookup(owner, older);
  ownProfileStore.acceptLookup(owner, other);
  ownProfileStore.acceptLookup({ ...owner }, current);
  assert.equal(ownProfileStore.get(verified.id)?.username, verified.username);
  h.data.profileId = "switched";
  ownProfileStore.acceptLookup(owner, current);
  assert.deepEqual(h.events.writes, []);
});

test("delayed profile hydration updates metadata without publishing stale match cosmetics", async () => {
  const h = harness();
  h.hydrate();
  assert.equal(h.events.completions, 0);
  assert.deepEqual(h.events.writes, []);
  h.finishProfile(fetchedProfile);
  await flush();
  assert.equal(h.events.completions, 1);
  assert.deepEqual(h.profiles.actor, fetchedProfile);
  assert.deepEqual(h.events.displays, [[1, "none", false]]);
  assert.deepEqual(h.events.mining, [fetchedProfile]);
  assert.deepEqual(h.events.tutorials, [[[], false]]);
  assert.equal(h.data.playerRating, 1500);
  assert.equal(h.data.playerNonce, 1);
  assert.equal(h.data.playerTotalManaPoints, 0);
});

test("rating listeners receive only advances and stop after unsubscribe", (t) => {
  const listener = t.mock.fn();
  const unsubscribe = subscribeToRatings(listener);
  t.after(unsubscribe);
  const stats = { ...fetchedProfile, profileRevision: 3 };
  rememberServerRating(stats);
  rememberServerRating(stats);
  rememberServerRating({ ...stats, profileRevision: 2 });
  rememberServerRating({ ...stats, profileRevision: 4, nonce: 0 });
  rememberServerRating({ ...stats, profileRevision: 5, rating: 1320 });
  unsubscribe();
  rememberServerRating({ ...stats, profileRevision: 6 });
  assert.deepEqual(
    listener.mock.calls.map(({ arguments: [value] }) => [
      value.profileRevision,
      value.rating,
      "username" in value,
    ]),
    [
      [3, 1500, false],
      [5, 1320, false],
    ],
  );
});

test("server rating revisions stay scoped to the profile and reset with player metadata", () => {
  const previous = { ...fetchedProfile, profileRevision: 1 };
  const newest = {
    ...previous,
    profileRevision: 3,
    username: "Leaderboard name",
    rating: 1390,
    emoji: 4,
  };
  rememberServerRating(newest);
  rememberServerRating({ ...previous, profileRevision: 2, rating: 1630 });
  assert.deepEqual(withLatestRatings(previous), {
    ...previous,
    profileRevision: 3,
    rating: 1390,
  });
  const other = { ...previous, id: "other" };
  assert.equal(withLatestRatings(other), other);
  assert.equal(withLatestRatings(fetchedProfile), fetchedProfile);
  assert.equal(previous.rating, 1500);
  resetPlayerMetadataCaches();
  assert.equal(withLatestRatings(previous), previous);
});

test("a delayed higher revision keeps the later leaderboard observation across verification", (t) => {
  const delayed = captureRatingRead(null, () => verified);
  const verified = captureRatingRead().reconcile({ ...fetchedProfile }).value;
  const ranked = { ...fetchedProfile, profileRevision: 6 };
  captureRatingRead(null, () => verified).publish(ranked);
  const listener = t.mock.fn();
  t.after(subscribeToRatings(listener));
  const newer = { ...ranked, profileRevision: 7, rating: 1640 };
  delayed.publish(newer);
  assert.deepEqual(withLatestRatings(verified), newer);
  assert.equal(listener.mock.callCount(), 1);
  assert.ok(
    isNewerRating(required(listener.mock.calls[0]).arguments[0], verified),
  );
  const next = { ...fetchedProfile, rating: 1680 };
  assert.deepEqual(captureRatingRead().reconcile(next).value, next);
});

test("repeating a revision already cached before verification cannot override it", () => {
  const cached = { ...fetchedProfile, rating: 1640, profileRevision: 7 };
  rememberServerRating(cached);
  const verification = captureRatingRead();
  captureRatingRead().publish({ ...cached });
  const identity = { ...fetchedProfile, rating: 1680 };
  assert.equal(verification.reconcile(identity).value, identity);
});

for (const difference of [
  { rating: 1510 },
  { nonce: 0 },
  { totalManaPoints: 2 },
  { win: true },
]) {
  test(`a lower revision with a different ${Object.keys(difference)[0]} cannot confirm the cached rating`, (t) => {
    const lookup = captureRatingRead();
    const verification = captureRatingRead();
    const poll = captureRatingRead();
    const identity = { ...fetchedProfile, totalManaPoints: 3 };
    const cached = { ...identity, rating: 1640, profileRevision: 7 };
    lookup.publish(cached);
    const listener = t.mock.fn();
    t.after(subscribeToRatings(listener));
    const reply = {
      ...cached,
      ...difference,
      profileRevision: 6,
    };
    assert.deepEqual(poll.publish(reply), cached);
    assert.equal(listener.mock.callCount(), 0);
    const verified = verification.reconcile(identity).value;
    assert.equal(verified, identity);
    const retry = captureRatingRead(null, () => verified);
    assert.deepEqual(retry.publish({ ...reply }), verified);
    assert.equal(listener.mock.callCount(), 0);
  });
}

test("a delayed profile fallback preserves confirmed ratings in storage and the cache", async () => {
  const h = harness();
  h.hydrate();
  rememberServerRating({
    ...fetchedProfile,
    rating: 1660,
    win: true,
    profileRevision: 4,
  });
  h.finishProfile(fetchedProfile);
  await flush();
  assert.equal(h.data.playerRating, 1660);
  assert.equal(h.data.playerRatingSnapshot?.profileRevision, 4);
  assert.deepEqual(h.profiles.actor, {
    ...fetchedProfile,
    profileRevision: 4,
    rating: 1660,
    win: true,
  });
  assert.equal(h.events.mining[0]?.mining, fetchedProfile.mining);
});

test("ratings from a completed read do not override a later profile request", async () => {
  const h = harness();
  rememberServerRating({ ...fetchedProfile, rating: 1660 });
  h.hydrate();
  h.finishProfile(fetchedProfile);
  await flush();
  assert.equal(h.data.playerRating, 1500);
  assert.equal(h.profiles.actor, fetchedProfile);
});

test("fetched own profiles apply canonical defaults, zero and structured cosmetics", async () => {
  for (const cosmetics of [
    canonicalAppearance({
      cardBackgroundId: 0,
      cardStickers: {},
      cardSubtitleId: 0,
      profileCounter: "gp",
      profileMons: null,
    }),
    {},
  ]) {
    const h = harness();
    h.hydrate();
    h.finishProfile({ ...fetchedProfile, ...cosmetics });
    await flush();
    for (const key of cosmeticKeys) {
      const expected = { ...fetchedProfile, ...cosmetics }[key];
      assert.deepEqual(h.data[key], expected === null ? undefined : expected);
    }
    assert.equal(h.events.completions, 1);
  }
});

test("delayed cosmetics preserve newer edits while applying untouched fields", async () => {
  for (const cosmetics of [
    {},
    canonicalAppearance({
      cardBackgroundId: 0,
      cardStickers: {},
      cardSubtitleId: 0,
      profileCounter: "gp",
      profileMons: null,
    }),
    storedCosmetics,
  ]) {
    const h = harness();
    h.hydrate();
    h.data.cardBackgroundId = 9;
    h.data.cardStickers = { mana: "metal-mana" };
    h.finishProfile({ ...fetchedProfile, ...cosmetics });
    await flush();
    assert.equal(h.data.cardBackgroundId, 9);
    assert.deepEqual(h.data.cardStickers, { mana: "metal-mana" });
    for (const key of /** @type {const} */ ([
      "cardSubtitleId",
      "profileCounter",
      "profileMons",
    ])) {
      const expected = { ...fetchedProfile, ...cosmetics }[key];
      assert.deepEqual(h.data[key], expected === null ? undefined : expected);
    }
    assert.equal(h.events.completions, 1);
    assert.deepEqual(h.events.displays, [[1, "none", false]]);
  }
});

test("local zero, empty, and removed cosmetics survive an older populated response", async () => {
  const h = harness();
  h.hydrate();
  h.data.cardBackgroundId = 0;
  h.data.cardStickers = {};
  delete h.data.profileMons;
  h.finishProfile({ ...fetchedProfile, ...storedCosmetics });
  await flush();
  assert.equal(h.data.cardBackgroundId, 0);
  assert.deepEqual(h.data.cardStickers, {});
  assert.equal(h.data.profileMons, undefined);
  assert.equal(h.events.completions, 1);
});

test("an unreadable cosmetic baseline does not block profile hydration", async () => {
  const h = harness({ unreadableCosmetic: "cardBackgroundId" });
  assert.doesNotThrow(() => h.hydrate());
  h.finishProfile({
    ...fetchedProfile,
    cardBackgroundId: 0,
    cardSubtitleId: 0,
  });
  await flush();
  assert.equal(h.data.cardBackgroundId, storedCosmetics.cardBackgroundId);
  assert.equal(h.data.cardSubtitleId, 0);
  assert.deepEqual(h.data.cardStickers, {});
  assert.equal(h.events.completions, 1);
  assert.deepEqual(h.events.displays, [[1, "none", false]]);
});

test("the partial profile fast path leaves stored cosmetics untouched", () => {
  const h = harness();
  const profile = { username: "Player", rating: 1500, nonce: 1 };
  h.hydrate(profile);
  assert.equal(h.events.lookups, 0);
  assert.equal(h.events.completions, 1);
  assert.deepEqual(h.profiles.actor, profile);
  assert.deepEqual(h.data, storedCosmetics);
  assert.deepEqual(h.events.writes, []);
});

test("fetched opponent profiles do not replace own presentation storage", async () => {
  const h = harness();
  h.hydrate({ username: "Opponent" }, false);
  h.finishProfile(fetchedProfile);
  await flush();
  assert.equal(h.events.completions, 1);
  assert.deepEqual(h.profiles.actor, fetchedProfile);
  assert.deepEqual(h.data, storedCosmetics);
  assert.deepEqual(h.events.writes, []);
  assert.deepEqual(h.events.displays, []);
});

test("same-profile cache hydration does not prevent the pending own lookup from filling storage", async () => {
  const h = harness();
  h.hydrate({ id: fetchedProfile.id });
  h.hydrate(fetchedProfile);
  h.finishProfile(fetchedProfile);
  await flush();
  assert.equal(h.data.playerRating, fetchedProfile.rating);
  assert.equal(h.data.playerNonce, fetchedProfile.nonce);
});

test("a replacement opponent clears old addresses and rejects delayed profile and ENS replies", async (t) => {
  const h = harness();
  const pending = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", () => pending.promise);
  const previous = {
    ...fetchedProfile,
    username: null,
    eth: "0xold",
    sol: "old",
  };
  h.hydrate(previous, false);
  h.ens.actor = { name: "previous.eth" };
  h.hydrate({ id: previous.id, eth: previous.eth }, false);
  const replacement = { ...fetchedProfile, id: "merged", username: null };
  h.hydrate(replacement, false);
  h.finishProfile(previous);
  pending.resolve(providerResponse({ name: "late.eth" }));
  await flush();
  const {
    getStashedPlayerEthAddress,
    getStashedPlayerSolAddress,
    getStashedUsername,
  } = await import("../src/utils/playerMetadata.ts");
  assert.equal(h.profiles.actor, replacement);
  assert.equal(h.ens.actor, undefined);
  assert.equal(getStashedPlayerEthAddress("actor"), undefined);
  assert.equal(getStashedPlayerSolAddress("actor"), undefined);
  assert.equal(getStashedUsername("actor"), "");
  assert.equal(h.events.completions, 2);
});

test("an invalidated session cannot apply delayed profile cosmetics", async () => {
  const h = harness();
  h.hydrate();
  h.invalidate();
  h.finishProfile(fetchedProfile);
  await flush();
  assert.equal(h.events.completions, 0);
  assert.deepEqual(h.profiles, {});
  assert.deepEqual(h.data, storedCosmetics);
  assert.deepEqual(h.events.writes, []);
  assert.deepEqual(h.events.displays, []);
});

test("watch-only hydration persists own cosmetics without changing board appearance", async () => {
  const h = harness({ watchOnly: true });
  h.hydrate();
  h.finishProfile(fetchedProfile);
  await flush();
  assert.equal(h.events.completions, 1);
  assert.deepEqual(h.events.displays, []);
  for (const key of cosmeticKeys) {
    const expected = fetchedProfile[key];
    assert.deepEqual(h.data[key], expected === null ? undefined : expected);
  }
});

test("ENS metadata decodes valid provider names and optional avatars without publishing malformed or stale replies", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const [
      value,
      expected,
    ] of /** @type {[unknown, ReturnType<typeof decodeEnsProfile> | undefined][]} */ ([
      [
        { name: "  player.eth  ", avatar: null },
        { name: "  player.eth  ", avatar: null },
      ],
      [{ name: "player.eth" }, { name: "player.eth" }],
      [{ name: "player.eth", avatar: 7 }, { name: "player.eth" }],
      [{ name: "   ", avatar: "ignored" }, undefined],
      [{ name: 7 }, undefined],
      [null, undefined],
    ])) {
      globalThis.fetch = async () => providerResponse(value);
      const h = harness();
      h.hydrate({ eth: "0xaddress", rating: 1500, nonce: 1 }, false);
      await flush();
      assert.deepEqual(h.ens.actor, expected);
      assert.equal(h.events.completions, expected ? 2 : 1);
    }
    /** @type {{ value?: ((value: Response | PromiseLike<Response>) => void) }} */
    const finish = {};
    globalThis.fetch = () =>
      new Promise((resolve) => {
        finish.value = resolve;
      });
    const h = harness();
    h.hydrate({ eth: "0xaddress", rating: 1500, nonce: 1 }, false);
    h.invalidate();
    required(finish.value)(providerResponse({ name: "late.eth" }));
    await flush();
    assert.deepEqual(h.ens, {});
    assert.equal(h.events.completions, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ENS metadata observes eligibility, stored names, and avatar in their original order", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const [
      names,
      expected,
      expectedReads,
    ] of /** @type {[string[], ReturnType<typeof decodeEnsProfile> | undefined, string[]][]} */ ([
      [["first", " ", "third"], undefined, ["name", "name"]],
      [
        ["first", "second", " third "],
        { name: " third ", avatar: "avatar" },
        ["name", "name", "name", "avatar"],
      ],
    ])) {
      /** @type {(string)[]} */
      const reads = [];
      let index = 0;
      const value = {
        get name() {
          reads.push("name");
          return required(names)[index++];
        },
        get avatar() {
          reads.push("avatar");
          return "avatar";
        },
      };
      globalThis.fetch = async () => providerResponse(value);
      const h = harness();
      h.hydrate({ eth: "0xaddress", rating: 1500, nonce: 1 }, false);
      await flush();
      assert.deepEqual(h.ens.actor, expected);
      assert.deepEqual(reads, expectedReads);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
