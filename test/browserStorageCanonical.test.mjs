import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import {
  getBoardAppearanceScript,
  readBoardAppearance,
} from "../src/content/boardAppearance.ts";
import { storage } from "../src/utils/storage.ts";
import { applicationStorageKey } from "../src/session/applicationDataStorage.ts";

const previousLocalStorage = Object.getOwnPropertyDescriptor(
  globalThis,
  "localStorage",
);
/** @type {Map<string, string>} */
const values = new Map();
/** @type {[string, string | null][]} */
const writes = [];
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value:
    /** @satisfies {Pick<Storage, "getItem" | "setItem" | "removeItem">} */ ({
      getItem: (key) => values.get(key) ?? null,
      removeItem: (key) => {
        writes.push([key, null]);
        values.delete(key);
      },
      setItem: (key, value) => {
        writes.push([key, String(value)]);
        values.set(key, String(value));
      },
    }),
});
const put = (/** @type {string} */ key, /** @type {string} */ value) =>
  values.set(applicationStorageKey(key), value);
const raw = (/** @type {string} */ key) =>
  values.get(applicationStorageKey(key));
test.beforeEach(() => {
  values.clear();
  writes.length = 0;
});
test.after(() => {
  if (previousLocalStorage)
    Object.defineProperty(globalThis, "localStorage", previousLocalStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

const earlyBoardAttributes = () => {
  const dataset = {};
  runInNewContext(getBoardAppearanceScript(), {
    document: { documentElement: { dataset } },
    localStorage,
  });
  return dataset;
};

test("early and runtime boards honor versioned style, item-set fallback and per-mode palette", () => {
  values.set("boardStyleSet", '"Pangchiu"');
  assert.equal(readBoardAppearance().style, "Grid");
  put("preferredAssetsSet", '"Pangchiu"');
  put("boardStyleSet", "invalid JSON");
  put("boardColorSetsByTheme", '{"light":"darkAndYellow","dark":"default"}');
  assert.deepEqual(earlyBoardAttributes(), {
    boardStyle: "Pangchiu",
    boardPaletteLight: "darkAndYellow",
    boardPaletteDark: "default",
  });
  const derived = readBoardAppearance();
  assert.equal(derived.style, "Pangchiu");
  assert.equal(derived.shouldPersistInferredStyle, true);
  assert.deepEqual(derived.preferences, {
    light: "darkAndYellow",
    dark: "default",
  });
  put("boardStyleSet", '"Grid"');
  put("boardColorSetsByTheme", '{"light":"constructor","dark":"default"}');
  assert.deepEqual(earlyBoardAttributes(), {
    boardStyle: "Grid",
    boardPaletteLight: "default",
    boardPaletteDark: "default",
  });
  assert.equal(readBoardAppearance().shouldPersistInferredStyle, false);
  assert.equal(readBoardAppearance().preferences.light, null);
  put(
    "boardColorSetsByTheme",
    '{"light":"darkAndYellow","dark":null,"extra":true}',
  );
  assert.deepEqual(readBoardAppearance().preferences, {
    light: null,
    dark: null,
  });
  assert.deepEqual(earlyBoardAttributes(), {
    boardStyle: "Grid",
    boardPaletteLight: "default",
    boardPaletteDark: "darkAndYellow",
  });
  assert.deepEqual(writes, []);
});

test("early board falls back to the theme defaults when preference storage is inaccessible", () => {
  const read = localStorage.getItem;
  try {
    localStorage.getItem = () => {
      throw new Error("storage blocked");
    };
    assert.deepEqual(earlyBoardAttributes(), {
      boardStyle: "Grid",
      boardPaletteLight: "default",
      boardPaletteDark: "darkAndYellow",
    });
    assert.equal(readBoardAppearance().shouldPersistInferredStyle, false);
    assert.deepEqual(writes, []);
  } finally {
    localStorage.getItem = read;
  }
});

test("canonical storage uses only versioned keys and JSON strings", () => {
  values.set("profileId", "old-profile");
  assert.equal(storage.getProfileId("missing"), "missing");
  storage.setProfileId("profile-one");
  assert.equal(raw("profileId"), '"profile-one"');
  assert.equal(storage.getProfileId("missing"), "profile-one");
  assert.equal(values.get("profileId"), "old-profile");
  for (const name of ["123", "true", "001", "Player", ""]) {
    storage.setUsername(name);
    assert.equal(raw("username"), JSON.stringify(name));
    assert.equal(storage.getUsername("fallback"), name);
  }
});

const ratingSnapshot = {
  id: "profile-one",
  rating: 1610,
  nonce: 13,
  totalManaPoints: 42,
  win: true,
  profileRevision: 3,
};

function writeRatingFields() {
  storage.setProfileId(ratingSnapshot.id);
  storage.setPlayerRating(ratingSnapshot.rating);
  storage.setPlayerNonce(ratingSnapshot.nonce);
  storage.setPlayerTotalManaPoints(ratingSnapshot.totalManaPoints);
}

test("a rating snapshot is valid only for the exact stored owner, rating and counters", () => {
  writeRatingFields();
  assert.equal(storage.getPlayerRatingSnapshot(), null);
  storage.setPlayerRatingSnapshot(ratingSnapshot);
  assert.deepEqual(storage.getPlayerRatingSnapshot(), ratingSnapshot);
  assert.deepEqual(
    JSON.parse(raw("playerRatingSnapshot") ?? "null"),
    ratingSnapshot,
  );
  for (const [key, changed] of /** @type {const} */ ([
    ["profileId", "another-profile"],
    ["playerRating", 1570],
    ["playerNonce", 14],
    ["playerTotalManaPoints", 43],
  ])) {
    const previous = raw(key);
    assert.ok(previous);
    put(key, JSON.stringify(changed));
    assert.equal(storage.getPlayerRatingSnapshot(), null, key);
    values.delete(applicationStorageKey(key));
    assert.equal(storage.getPlayerRatingSnapshot(), null, key);
    put(key, previous);
    assert.deepEqual(storage.getPlayerRatingSnapshot(), ratingSnapshot);
  }
  storage.setPlayerRatingSnapshot(null);
  assert.equal(storage.getPlayerRatingSnapshot(), null);
  assert.equal(raw("playerRatingSnapshot"), undefined);
});

test("unversioned and malformed rating snapshots are ignored without rewriting", () => {
  writeRatingFields();
  const { profileRevision: _revision, ...unversioned } = ratingSnapshot;
  values.set("playerRatingSnapshot", JSON.stringify(ratingSnapshot));
  assert.equal(storage.getPlayerRatingSnapshot(), null);
  writes.length = 0;
  for (const serialized of [
    "invalid JSON",
    "null",
    JSON.stringify(unversioned),
    JSON.stringify({ ...ratingSnapshot, win: 1 }),
    JSON.stringify({ ...ratingSnapshot, extra: true }),
    ...[0, -1, 2.5, Number.MAX_SAFE_INTEGER + 1, "3"].map((profileRevision) =>
      JSON.stringify({ ...ratingSnapshot, profileRevision }),
    ),
  ]) {
    put("playerRatingSnapshot", serialized);
    assert.equal(storage.getPlayerRatingSnapshot(), null);
    assert.equal(raw("playerRatingSnapshot"), serialized);
  }
  assert.deepEqual(writes, []);
});

test("canonical text rejects old raw text and primitive coercions without rewriting", () => {
  for (const serialized of [
    "profile-one",
    "123",
    "true",
    "001",
    "null",
    "[]",
    '{"value":"text"}',
  ]) {
    put("profileId", serialized);
    assert.equal(storage.getProfileId("fallback"), "fallback");
    assert.equal(raw("profileId"), serialized);
  }
  assert.deepEqual(writes, []);
});

test("finite numbers, booleans and nullable values round-trip without string coercion", () => {
  for (const value of [0, -2, 1.5]) {
    storage.setPlayerRating(value);
    assert.equal(storage.getPlayerRating(1500), value);
  }
  for (const serialized of ['"2"', "1e400", "false", "[]", "{}", "null"]) {
    put("playerRating", serialized);
    assert.equal(storage.getPlayerRating(7), 7);
  }
  storage.setTutorialCompleted(false);
  assert.equal(raw("tutorialCompleted"), "false");
  assert.equal(storage.getTutorialCompleted(true), false);
  put("tutorialCompleted", '"false"');
  assert.equal(storage.getTutorialCompleted(true), true);
  storage.setPlayerRating(null);
  assert.equal(raw("playerRating"), undefined);
  storage.setBoardColorSetsByTheme({ light: null, dark: "dark-board" });
  assert.deepEqual(
    storage.getBoardColorSetsByTheme({ light: "default", dark: null }),
    { light: null, dark: "dark-board" },
  );
});

test("collections require their canonical field types and themes reject extension fields", () => {
  storage.setCompletedProblemIds(["one", "two"]);
  assert.deepEqual(storage.getCompletedProblemIds([]), ["one", "two"]);
  const fallback = ["fallback"];
  for (const serialized of ['["one",1]', "{}", '"one"']) {
    put("completedProblems", serialized);
    assert.equal(storage.getCompletedProblemIds(fallback), fallback);
  }
  const theme = { light: "default", dark: null };
  for (const serialized of [
    '{"light":null}',
    '{"light":1,"dark":null}',
    '{"light":null,"dark":null,"extra":true}',
    "[]",
  ]) {
    put("boardColorSetsByTheme", serialized);
    assert.equal(storage.getBoardColorSetsByTheme(theme), theme);
  }
  put("preferredAssetsSet", '"Pixel"');
  assert.equal(
    storage.getPreferredAssetsSet(
      /** @type {import("../src/content/boardStyleModels.ts").AssetsSet.Original} */ (
        "Original"
      ),
    ),
    "Pixel",
  );
  put("preferredAssetsSet", "Pixel");
  assert.equal(
    storage.getPreferredAssetsSet(
      /** @type {import("../src/content/boardStyleModels.ts").AssetsSet.Original} */ (
        "Original"
      ),
    ),
    "Original",
  );
});

test("sticker storage persists a structured catalog map and rejects string encodings", () => {
  const fallback = {};
  assert.deepEqual(storage.getCardStickers(fallback), {});
  /** @type {import("@mons/shared/appearance").StickerMap} */
  const stickers = { mana: "blue-mana" };
  storage.setCardStickers(stickers);
  assert.equal(raw("cardStickers"), JSON.stringify(stickers));
  assert.deepEqual(storage.getCardStickers(fallback), stickers);
  for (const malformed of [
    JSON.stringify(stickers),
    false,
    0,
    [1, null],
    null,
    { mana: "gate" },
  ]) {
    put("cardStickers", JSON.stringify(malformed));
    assert.equal(storage.getCardStickers(fallback), fallback);
  }
});

test("reaction cache rejects malformed members instead of dropping or preserving unknown data", () => {
  const cache = {
    profileId: "profile",
    ethAddress: "",
    solAddress: "",
    extraIds: [1, 2],
    expiresAtMs: 10,
  };
  storage.setReactionExtraStickerCache(cache);
  assert.deepEqual(storage.getReactionExtraStickerCache(null), cache);
  for (const malformed of [
    { ...cache, extraIds: [1, "2"] },
    { ...cache, extra: true },
    { ...cache, expiresAtMs: "10" },
  ]) {
    put("reactionExtraStickerCache", JSON.stringify(malformed));
    assert.equal(storage.getReactionExtraStickerCache(null), null);
  }
});

test("storage failures propagate except the muted preference fallback", () => {
  const read = localStorage.getItem;
  const failure = new Error("storage denied");
  localStorage.getItem = () => {
    throw failure;
  };
  try {
    assert.throws(
      () => storage.getUsername(""),
      (error) => error === failure,
    );
    assert.throws(
      () => storage.getPlayerRating(0),
      (error) => error === failure,
    );
    assert.throws(
      () => storage.getPendingAutomatchOperation("login"),
      (error) => error === failure,
    );
    assert.equal(storage.getIsMuted(false), false);
  } finally {
    localStorage.getItem = read;
  }
});

test("only switching profiles clears the previous player's mining cache", () => {
  const previous = { dust: 8, slime: 0, gum: 0, metal: 0, ice: 0 };
  storage.setProfileId("first");
  storage.setMiningLastRockDate("2026-12-31");
  storage.setMiningMaterials(previous);
  storage.setProfileId("first");
  assert.equal(storage.getMiningLastRockDate(null), "2026-12-31");
  assert.deepEqual(
    storage.getMiningMaterials({ ...previous, dust: 0 }),
    previous,
  );
  storage.setProfileId("second");
  assert.equal(raw("playerMiningLastRockDate"), undefined);
  assert.equal(raw("playerMiningMaterials"), undefined);
});

test("mining material cache requires a complete numeric map and retains the existing fallback", () => {
  const fallback = { dust: 0, slime: 0, gum: 0, metal: 0, ice: 0 };
  const valid = { ...fallback, dust: 5 };
  storage.setMiningMaterials(valid);
  assert.equal(raw("playerMiningMaterials"), JSON.stringify(valid));
  assert.deepEqual(storage.getMiningMaterials(fallback), valid);
  writes.length = 0;
  for (const malformed of [
    {},
    { dust: 5 },
    { ...valid, dust: "5" },
    { ...valid, dust: -1 },
    { ...valid, dust: 1.5 },
    { ...valid, extra: 1 },
    null,
    [],
  ]) {
    const serialized = JSON.stringify(malformed);
    put("playerMiningMaterials", serialized);
    assert.strictEqual(storage.getMiningMaterials(fallback), fallback);
    assert.equal(raw("playerMiningMaterials"), serialized);
  }
  assert.deepEqual(writes, []);
  for (const malformed of [
    { dust: 5 },
    { ...valid, dust: "5" },
    { ...valid, dust: -1 },
  ])
    assert.throws(
      () => Reflect.apply(storage.setMiningMaterials, storage, [malformed]),
      /invalid-application-storage-value/,
    );
});
