import { required } from "./fixtures/canonicalData.mjs";
import { isEmojiId } from "@mons/shared/appearance";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";

registerTypeScriptTestHooks();

const {
  editUsernameViaApi,
  getProfileByIdViaApi,
  getProfileByLoginIdViaApi,
  isUnresolvableProfileBatch,
  ProfileApiError,
  PROFILE_API_MAX_RESPONSE_BYTES,
  readLeaderboardViaApi,
  resolveProfileIdsViaApi,
  updateProfileCustomizationViaApi,
} = await import("../src/services/profileApi.ts");
const { AuthApiError } = await import("../src/services/authApi.ts");
const {
  getProfileFallbackEmojiId,
  isLeaderboardReadRequest,
  isLeaderboardReadResponse,
  isPlayerProfile,
  isProfileCustomizationUpdateRequest,
  isProfileCustomizationUpdateResponse,
  isProfileLookupRequest,
  isProfileLookupResponse,
  isProfileLookupWireResponse,
  isResolveProfileIdRequest,
  isResolveProfileIdResponse,
  MAX_PROFILE_ID_BATCH_SIZE,
  MAX_PROFILE_ID_REQUEST_BYTES,
  PROFILE_STICKER_CATALOG,
} = await import("@mons/shared/profiles");
const { STICKER_PATHS } = await import("../src/utils/stickers.ts");
const { isUsernameEditRequest, isUsernameEditResponse } =
  await import("@mons/shared/usernames");

const originalFetch = globalThis.fetch;
const profile = {
  id: "profile-1",
  nonce: -1,
  rating: 1500,
  totalManaPoints: 0,
  win: true,
  emoji: 12,
  aura: "rainbow",
  cardBackgroundId: 3,
  cardSubtitleId: 4,
  profileCounter: "mp",
  profileMons: { demon: 1, angel: 2, drainer: 0, spirit: 0, mystic: 0 },
  cardStickers: {},
  username: null,
  eth: null,
  sol: null,
  mining: {
    lastRockDate: null,
    materials: { dust: 0, slime: 0, gum: 0, metal: 0, ice: 0 },
  },
};

/**
 * @param {unknown} body
 * @param {number} [status]
 */
const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("shared profile contracts validate exact requests and responses", () => {
  assert.equal(isProfileLookupRequest({ kind: "login", id: "uid" }), true);
  assert.equal(
    isProfileLookupRequest({ kind: "profile", id: "profile-1" }),
    true,
  );
  assert.equal(
    isProfileLookupRequest({ kind: "login", id: "uid", extra: true }),
    false,
  );
  assert.equal(isProfileLookupRequest({ kind: "login", id: "" }), false);
  assert.equal(isLeaderboardReadRequest({ type: "rating" }), true);
  assert.equal(isLeaderboardReadRequest({ type: "ice" }), true);
  assert.equal(isLeaderboardReadRequest({ type: "total" }), true);
  assert.equal(isLeaderboardReadRequest({ type: "other" }), false);
  assert.ok(
    isLeaderboardReadRequest({ type: "rating", includeProfileRevision: true }),
  );
  assert.equal(
    isLeaderboardReadRequest({ type: "rating", includeProfileRevision: false }),
    false,
  );
  const versioned = { ...profile, profileRevision: 7 };
  assert.ok(isLeaderboardReadResponse({ ok: true, profiles: [versioned] }));
  assert.equal(
    isProfileLookupResponse({ ok: true, profile: versioned }),
    false,
  );
  assert.ok(isProfileLookupWireResponse({ ok: true, profile: versioned }));
  assert.ok(
    isProfileLookupRequest({
      kind: "login",
      id: "uid",
      includeProfileRevision: true,
    }),
  );
  assert.equal(
    isProfileLookupRequest({
      kind: "login",
      id: "uid",
      includeProfileRevision: false,
    }),
    false,
  );
  for (const profileRevision of [
    0,
    -1,
    0.5,
    "7",
    null,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    assert.equal(
      isProfileLookupWireResponse({
        ok: true,
        profile: { ...profile, profileRevision },
      }),
      false,
    );
    assert.equal(
      isLeaderboardReadResponse({
        ok: true,
        profiles: [{ ...profile, profileRevision }],
      }),
      false,
    );
  }
  assert.equal(isPlayerProfile(profile), true);
  assert.equal(isPlayerProfile({ ...profile, mining: {} }), false);
  assert.equal(isPlayerProfile({ ...profile, privateField: true }), false);
  assert.equal(isProfileLookupResponse({ ok: true, profile }), true);
  assert.equal(isProfileLookupResponse({ ok: true, profile: null }), true);
  assert.equal(
    isLeaderboardReadResponse({ ok: true, profiles: [profile] }),
    true,
  );
  assert.equal(
    isLeaderboardReadResponse({
      ok: true,
      profiles: [{ ...profile, emoji: {} }],
    }),
    false,
  );
  assert.equal(getProfileFallbackEmojiId("A"), 66);
  assert.equal(isEmojiId("12"), false);
  assert.equal(isEmojiId(0), true);
  assert.equal(isEmojiId("invalid"), false);
  assert.equal(isUsernameEditRequest({ username: "Mons" }), true);
  assert.equal(isUsernameEditRequest({ username: "Mons", extra: true }), false);
  assert.equal(isUsernameEditRequest({ username: 7 }), false);
  assert.equal(isUsernameEditResponse({ ok: true }), true);
  assert.equal(isUsernameEditResponse({ ok: false }), true);
  assert.equal(
    isUsernameEditResponse({ ok: false, validationError: "Taken" }),
    true,
  );
  assert.equal(
    isUsernameEditResponse({ ok: false, validationError: "", extra: true }),
    false,
  );
  for (const request of [
    { field: "emojiAndAura", value: { emoji: 7, aura: "none" } },
    {
      field: "emojiAndAura",
      value: { emoji: 1009, aura: "rainbow" },
    },
    { field: "cardBackgroundId", value: 3 },
    { field: "cardSubtitleId", value: 4 },
    { field: "profileCounter", value: "mp" },
    {
      field: "profileMons",
      value: { demon: 1, angel: 2, drainer: 3, spirit: 1, mystic: 2 },
    },
    { field: "cardStickers", value: {} },
    { field: "cardStickers", slot: "mana", value: {} },
    { field: "profileMons", slot: "demon", value: profile.profileMons },
    { field: "cardBackgroundId", value: 9, ifCurrent: 0 },
    { field: "cardBackgroundId", value: 9, ifCurrent: 0, ifProfileRevision: 1 },
    {
      field: "cardBackgroundId",
      value: 9,
      ifCurrent: 0,
      ifProfileRevision: 1,
      ifProfileId: profile.id,
    },
    { field: "cardSubtitleId", value: 0, ifCurrent: 4 },
    { field: "profileCounter", value: "gp", ifCurrent: "mp" },
    { field: "cardStickers", slot: "mana", value: {}, ifCurrent: "blue-mana" },
    {
      field: "cardStickers",
      slot: "mana",
      value: { mana: "blue-mana" },
      ifCurrent: null,
      ifProfileRevision: 3,
    },
    {
      field: "profileMons",
      slot: "demon",
      value: profile.profileMons,
      ifCurrent: 0,
    },
    {
      field: "emojiAndAura",
      value: { emoji: 0, aura: "none" },
      ifCurrent: { emoji: 1009, aura: "rainbow" },
    },
    { field: "completedProblems", value: ["one"] },
    { field: "tutorialCompleted", value: true },
  ]) {
    assert.equal(isProfileCustomizationUpdateRequest(request), true);
  }
  for (const request of [
    { field: "emoji", value: 7 },
    { field: "aura", value: "rainbow" },
    { field: "emojiAndAura", value: { emoji: -1, aura: "none" } },
    { field: "emojiAndAura", value: { emoji: 156, aura: "none" } },
    { field: "emojiAndAura", value: { emoji: 7, aura: "rainbow" } },
    {
      field: "emojiAndAura",
      value: { emoji: 1009, aura: "rainbow", extra: true },
    },
    { field: "cardBackgroundId", value: 37 },
    { field: "cardSubtitleId", value: 30 },
    { field: "aura", value: "x".repeat(33) },
    { field: "profileCounter", value: "xp" },
    { field: "profileMons", value: "0,0,6,0,0" },
    { field: "cardStickers", slot: "demon", value: {} },
    { field: "profileMons", slot: "angel", value: null },
    { field: "profileMons", slot: "mana", value: profile.profileMons },
    { field: "cardBackgroundId", slot: "mana", value: 7 },
    { field: "cardBackgroundId", value: 7, ifCurrent: "8" },
    { field: "cardBackgroundId", value: 7, ifProfileRevision: 1 },
    {
      field: "cardBackgroundId",
      value: 7,
      ifCurrent: 8,
      ifProfileId: profile.id,
    },
    {
      field: "cardBackgroundId",
      value: 7,
      ifCurrent: 8,
      ifProfileRevision: 1,
      ifProfileId: " ",
    },
    ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, null, "1"].map(
      (ifProfileRevision) => ({
        field: "cardBackgroundId",
        value: 7,
        ifCurrent: 8,
        ifProfileRevision,
      }),
    ),
    { field: "cardSubtitleId", value: 0, ifCurrent: 100 },
    { field: "profileCounter", value: "gp", ifCurrent: "xp" },
    { field: "cardStickers", slot: "mana", value: {}, ifCurrent: "heart" },
    {
      field: "profileMons",
      slot: "demon",
      value: profile.profileMons,
      ifCurrent: 3,
    },
    { field: "profileMons", value: profile.profileMons, ifCurrent: 0 },
    {
      field: "emojiAndAura",
      value: { emoji: 0, aura: "none" },
      ifCurrent: { emoji: 1009 },
    },
    { field: "tutorialCompleted", value: true, ifCurrent: 0 },
    { field: "cardStickers", value: '{"unknown":"sticker"}' },
    { field: "completedProblems", value: [1] },
    { field: "tutorialCompleted", value: true, extra: true },
  ]) {
    assert.equal(isProfileCustomizationUpdateRequest(request), false);
  }
  const applied = {
    field: "cardStickers",
    value: { mana: "blue-mana" },
  };
  const saved = { ok: true, profileRevision: 4, applied };
  assert.ok(isProfileCustomizationUpdateResponse(saved));
  for (const profileRevision of [
    0,
    -1,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
    "4",
    null,
  ])
    assert.equal(
      isProfileCustomizationUpdateResponse({ ...saved, profileRevision }),
      false,
    );
  for (const response of [
    { ok: true, applied },
    { ok: true, profileRevision: 4 },
    { ok: true, applied: { ...applied, revision: 4 } },
    { ...saved, applied: { ...applied, revision: 4 } },
    { ...saved, applied: { ...applied, slot: "mana" } },
    { ...saved, applied: { ...applied, field: "profileMons" } },
    { ...saved, applied: { field: "profileMons", value: null } },
    { ...saved, extra: true },
  ])
    assert.equal(isProfileCustomizationUpdateResponse(response), false);
  assert.equal(isProfileCustomizationUpdateResponse({ ok: true }), true);
  assert.equal(
    isProfileCustomizationUpdateResponse({ ok: true, extra: true }),
    false,
  );
  assert.deepEqual(
    PROFILE_STICKER_CATALOG,
    Object.fromEntries(
      Object.entries(STICKER_PATHS).map(([field, stickers]) => [
        field,
        stickers.map(({ name }) => name),
      ]),
    ),
  );
});

test("canonical profile ID contracts distinguish missing ownership from malformed data", () => {
  assert.equal(
    isResolveProfileIdRequest({ profileId: "retired-profile" }),
    true,
  );
  for (const request of [
    {},
    { profileId: "" },
    { profileId: null },
    { profileId: "   " },
    { profileId: "retired-profile", extra: true },
    { kind: "profile", id: "retired-profile" },
  ]) {
    assert.equal(isResolveProfileIdRequest(request), false);
  }
  assert.equal(
    isResolveProfileIdResponse({ ok: true, profileId: "canonical-profile" }),
    true,
  );
  assert.equal(isResolveProfileIdResponse({ ok: true, profileId: null }), true);
  for (const response of [
    { ok: false, profileId: "canonical-profile" },
    { ok: true },
    { ok: true, profileId: "" },
    { ok: true, profileId: "   " },
    { ok: true, profileId: 7 },
    { ok: true, profileId: "canonical-profile", extra: true },
    { ok: true, profile: null },
  ]) {
    assert.equal(isResolveProfileIdResponse(response), false);
  }
});

test("resolves a full event and its creator in one authenticated request", async () => {
  const profileIds = Array.from(
    { length: 33 },
    (_, index) => "profile-" + index,
  );
  const resolved = profileIds.map((id, index) =>
    index === 1 ? null : "canonical-" + id,
  );
  let calls = 0;
  globalThis.fetch = async (input, init) => {
    calls++;
    assert.equal(String(input), "https://api.mons.link/profiles/canonical-id");
    assert.deepEqual(parseRequestJson(required(init).body), { profileIds });
    assert.equal(required(init).method, "POST");
    assert.equal(required(init).cache, "default");
    assert.equal(
      new Headers(required(init).headers).get("Authorization"),
      "Bearer session-token",
    );
    return jsonResponse({ ok: true, profileIds: resolved });
  };
  assert.deepEqual(
    await resolveProfileIdsViaApi(profileIds, async () => "session-token"),
    resolved,
  );
  assert.equal(calls, 1);
});

test("canonical ID batches respect count and UTF-8 limits including JSON escapes", async () => {
  /** @type {number[]} */
  const calls = [];
  globalThis.fetch = async (_input, init) => {
    const body = required(init).body;
    assert.ok(typeof body === "string");
    assert.ok(Buffer.byteLength(body) <= MAX_PROFILE_ID_REQUEST_BYTES);
    const { profileIds } = parseRequestJson(body);
    assert.ok(Array.isArray(profileIds));
    calls.push(profileIds.length);
    return jsonResponse({ ok: true, profileIds });
  };
  const ids = [
    ...Array.from({ length: MAX_PROFILE_ID_BATCH_SIZE }, (_, index) =>
      String(index),
    ),
    ...Array.from({ length: 5 }, (_, index) => '"雪'.repeat(190) + index),
  ];
  assert.deepEqual(
    await resolveProfileIdsViaApi(ids, async () => "token"),
    ids,
  );
  assert.deepEqual(calls, [MAX_PROFILE_ID_BATCH_SIZE, 4, 1]);
});

test("only a confirmed profile resolution error signals the client to split a batch", async () => {
  for (const [error, message, split] of /** @type {const} */ ([
    ["unavailable", "profile-id-batch-unresolvable", true],
    ["unavailable", "profile-service-unavailable", false],
    ["resource-exhausted", "profile-id-batch-unresolvable", false],
  ])) {
    globalThis.fetch = async () =>
      jsonResponse({ ok: false, error, message }, 503);
    await assert.rejects(
      resolveProfileIdsViaApi(["first", "second"], async () => "token"),
      (reason) =>
        reason instanceof ProfileApiError &&
        isUnresolvableProfileBatch(reason) === split,
    );
  }
  assert.equal(
    isUnresolvableProfileBatch(new Error("profile-id-batch-unresolvable")),
    false,
  );
});

test("canonical profile ID resolution rejects malformed responses and unavailable ownership", async () => {
  for (const body of [
    { ok: true },
    { ok: true, profileIds: [""] },
    { ok: true, profileIds: ["ok", null] },
    { ok: true, profileIds: [] },
    { ok: true, profileId: "canonical-profile" },
    { ok: true, profileIds: ["   "] },
    { ok: true, profile: null },
    { ok: true, profileIds: ["canonical-profile"], extra: true },
  ]) {
    globalThis.fetch = async () => jsonResponse(body);
    await assert.rejects(
      resolveProfileIdsViaApi(["retired-profile"], async () => "token"),
      (error) =>
        error instanceof ProfileApiError && error.code === "unavailable",
    );
  }
  globalThis.fetch = async () =>
    jsonResponse(
      {
        ok: false,
        error: "unavailable",
        message: "profile-ownership-unavailable",
      },
      503,
    );
  await assert.rejects(
    resolveProfileIdsViaApi(["retired-profile"], async () => "token"),
    (error) =>
      error instanceof ProfileApiError &&
      error.code === "unavailable" &&
      error.message === "profile-ownership-unavailable",
  );
});

test("sends exact authenticated profile requests", async () => {
  /** @type {Array<{ input: string; init: RequestInit | undefined; }>} */
  const calls = [];
  const responses = [
    { ok: true, profile: { ...profile, profileRevision: 6 } },
    { ok: true, profile: null },
    { ok: true, profiles: [{ ...profile, profileRevision: 7 }] },
    { ok: true },
    { ok: true },
  ];
  globalThis.fetch = async (input, init) => {
    calls.push({ input: String(input), init });
    return jsonResponse(responses.shift());
  };
  const tokenProvider = async () => "session-token";

  assert.equal(
    (await getProfileByLoginIdViaApi("login-1", tokenProvider)).profileRevision,
    6,
  );
  assert.equal(await getProfileByIdViaApi("missing", tokenProvider), null);
  assert.deepEqual(await readLeaderboardViaApi("rating", tokenProvider), [
    { ...profile, profileRevision: 7 },
  ]);
  assert.deepEqual(await editUsernameViaApi("Mons", tokenProvider), {
    ok: true,
  });
  assert.deepEqual(
    await updateProfileCustomizationViaApi(
      {
        field: "emojiAndAura",
        value: { emoji: 1009, aura: "rainbow" },
      },
      tokenProvider,
    ),
    { ok: true },
  );

  assert.deepEqual(
    calls.map((call) => [
      call.input,
      parseRequestJson(required(call.init).body),
      required(call.init).cache,
    ]),
    [
      [
        "https://api.mons.link/profiles/lookup",
        { kind: "login", id: "login-1", includeProfileRevision: true },
        "default",
      ],
      [
        "https://api.mons.link/profiles/lookup",
        { kind: "profile", id: "missing", includeProfileRevision: true },
        "default",
      ],
      [
        "https://api.mons.link/leaderboards/read",
        { type: "rating", includeProfileRevision: true },
        "default",
      ],
      [
        "https://api.mons.link/profiles/username",
        { username: "Mons" },
        "no-store",
      ],
      [
        "https://api.mons.link/profiles/custom",
        {
          field: "emojiAndAura",
          value: { emoji: 1009, aura: "rainbow" },
        },
        "no-store",
      ],
    ],
  );
  for (const call of calls) {
    assert.equal(required(call.init).method, "POST");
    assert.ok(required(call.init).signal instanceof AbortSignal);
    const headers = new Headers(required(call.init).headers);
    assert.equal(headers.get("Authorization"), "Bearer session-token");
    assert.equal(
      headers.get("X-Mons-Profile-Revision"),
      call.input.endsWith("/username") ? "1" : null,
    );
    assert.equal(headers.get("Accept"), "application/json");
    assert.equal(headers.get("Content-Type"), "application/json");
  }
  assert.equal(required(required(calls.at(-1)).init).keepalive, true);
});

test("username edits preserve canonical revisions and reject invalid success or failure payloads", async () => {
  const token = async () => "session-token";
  const versioned = { ok: true, profileRevision: 13 };
  globalThis.fetch = async () => jsonResponse(versioned);
  assert.deepEqual(await editUsernameViaApi("Mons", token), versioned);
  const committed = {
    ...versioned,
    profile: { ...profile, username: "Mons", profileRevision: 13 },
  };
  globalThis.fetch = async () => jsonResponse(committed);
  assert.deepEqual(await editUsernameViaApi("Mons", token), committed);
  for (const response of [
    { ...committed, profileRevision: 14 },
    { ...committed, profile: null },
    { ok: true, profileRevision: 0 },
    { ok: true, profileRevision: "13" },
    { ok: true, profileRevision: Number.MAX_SAFE_INTEGER + 1 },
    { ok: false, profileRevision: 13 },
  ]) {
    globalThis.fetch = async () => jsonResponse(response);
    await assert.rejects(editUsernameViaApi("Mons", token), ProfileApiError);
  }
});

test("refreshes once after 401 and preserves missing-login compatibility", async () => {
  /** @type {Array<boolean>} */
  const refreshes = [];
  /** @type {Array<string | null>} */
  const tokens = [];
  globalThis.fetch = async (_input, init) => {
    assert.equal(required(init).cache, "default");
    tokens.push(new Headers(required(init).headers).get("Authorization"));
    if (tokens.length === 1) {
      return jsonResponse(
        {
          ok: false,
          error: "unauthenticated",
          message: "authentication-required",
        },
        401,
      );
    }
    return jsonResponse({
      ok: true,
      profiles: [{ ...profile, profileRevision: 2 }],
    });
  };
  assert.equal(
    required(
      (
        await readLeaderboardViaApi("mp", async (forceRefresh) => {
          refreshes.push(forceRefresh);
          return forceRefresh ? "fresh-token" : "stale-token";
        })
      )[0],
    ).id,
    "profile-1",
  );
  assert.deepEqual(refreshes, [false, true]);
  assert.deepEqual(tokens, ["Bearer stale-token", "Bearer fresh-token"]);

  globalThis.fetch = async () => jsonResponse({ ok: true, profile: null });
  await assert.rejects(
    getProfileByLoginIdViaApi("missing", async () => "token"),
    (error) =>
      error instanceof ProfileApiError &&
      error.code === "not-found" &&
      error.message === "Profile not found",
  );
});

test("a versioned leaderboard read requires a revision on every returned profile", async () => {
  globalThis.fetch = async () =>
    jsonResponse({
      ok: true,
      profiles: [{ ...profile, id: "profile-2", profileRevision: 3 }, profile],
    });
  await assert.rejects(
    readLeaderboardViaApi("rating", async () => "token"),
    ProfileApiError,
  );
});

test("an API rollback can reject the revision flag without breaking profile and leaderboard reads", async () => {
  const token = async () => "token";
  /** @type {unknown[]} */
  const requests = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    if (body.includeProfileRevision)
      return jsonResponse(
        { ok: false, error: "invalid-argument", message: "invalid-request" },
        400,
      );
    return jsonResponse(
      String(url).endsWith("/leaderboards/read")
        ? { ok: true, profiles: [profile] }
        : { ok: true, profile },
    );
  };
  assert.deepEqual(await getProfileByIdViaApi(profile.id, token), profile);
  assert.deepEqual(await getProfileByLoginIdViaApi("alice", token), profile);
  assert.deepEqual(await readLeaderboardViaApi("mp", token), [profile]);
  assert.deepEqual(
    requests,
    [
      { kind: "profile", id: profile.id },
      { kind: "login", id: "alice" },
      { type: "mp" },
    ].flatMap((body) => [{ ...body, includeProfileRevision: true }, body]),
  );
});

test("revision fallback stops at one retry and never retries a failed permission check", async () => {
  for (const [error, status] of /** @type {const} */ ([
    ["permission-denied", 403],
    ["invalid-argument", 400],
  ])) {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return jsonResponse(
        { ok: false, error, message: "invalid-request" },
        status,
      );
    };
    await assert.rejects(
      readLeaderboardViaApi("rating", async () => "token"),
      { code: error },
    );
    assert.equal(calls, status === 403 ? 1 : 2);
  }
});

test("guarded saves require a matching field and profile revision while legacy saves accept only ok", async () => {
  const edit = /** @type {const} */ ({ field: "cardBackgroundId", value: 8 });
  const guarded = { ...edit, ifCurrent: 7, ifProfileRevision: 3 };
  const saved = { ok: true, profileRevision: 4, applied: edit };
  const token = async () => "token";
  globalThis.fetch = async () => jsonResponse(saved);
  assert.deepEqual(
    await updateProfileCustomizationViaApi(guarded, token),
    saved,
  );
  await assert.rejects(
    updateProfileCustomizationViaApi(edit, token),
    ProfileApiError,
  );
  for (const response of [
    { ok: true },
    { ok: true, applied: edit },
    { ok: true, profileRevision: 4 },
    { ...saved, profileRevision: 0 },
    { ...saved, applied: { ...edit, field: "cardSubtitleId" } },
    { ...saved, applied: { ...edit, value: 37 } },
    { ...saved, applied: { ...edit, ifCurrent: 7 } },
    { ...saved, applied: { ...edit, ifProfileRevision: 3 } },
    { ...saved, applied: { field: "tutorialCompleted", value: true } },
  ]) {
    globalThis.fetch = async () => jsonResponse(response);
    await assert.rejects(
      updateProfileCustomizationViaApi(guarded, token),
      ProfileApiError,
    );
  }
  globalThis.fetch = async () => jsonResponse({ ok: true });
  assert.deepEqual(await updateProfileCustomizationViaApi(edit, token), {
    ok: true,
  });
});

test("a save crossing revisions requires the committed profile for this owner", async () => {
  const applied = /** @type {const} */ ({
    field: "cardBackgroundId",
    value: 8,
  });
  const request = {
    ...applied,
    ifCurrent: 7,
    ifProfileId: profile.id,
    ifProfileRevision: 3,
  };
  const token = async () => "token";
  const reply = { ok: true, applied, profileRevision: 6 };
  const current = { ...profile, cardBackgroundId: 8, profileRevision: 6 };
  for (const result of [
    reply,
    { ...reply, profileRevision: 3 },
    { ...reply, profile: { ...current, id: "other" } },
    { ...reply, profile: { ...current, profileRevision: 5 } },
  ]) {
    globalThis.fetch = async () => jsonResponse(result);
    await assert.rejects(
      updateProfileCustomizationViaApi(request, token),
      ProfileApiError,
    );
  }
  const full = { ...reply, profile: current };
  globalThis.fetch = async () => jsonResponse(full);
  assert.deepEqual(
    await updateProfileCustomizationViaApi(request, token),
    full,
  );
});

test("slot saves require a profile revision and the merged selection", async () => {
  const selection = /** @type {const} */ ({
    field: "cardStickers",
    value: { mana: "blue-mana" },
  });
  const edit = /** @type {const} */ ({ ...selection, slot: "mana" });
  const applied = {
    field: selection.field,
    value: { ...selection.value, "big-mon-top-right": "gate" },
  };
  const saved = { ok: true, profileRevision: 5, applied };
  const token = async () => "token";
  globalThis.fetch = async () => jsonResponse(saved);
  assert.deepEqual(await updateProfileCustomizationViaApi(edit, token), saved);
  for (const response of [
    { ok: true },
    { ok: true, applied },
    { ok: true, profileRevision: 5 },
    { ...saved, applied: edit },
  ]) {
    globalThis.fetch = async () => jsonResponse(response);
    await assert.rejects(
      updateProfileCustomizationViaApi(edit, token),
      ProfileApiError,
    );
  }
});

test("serializes profile edits after each token and retains keepalive", async () => {
  /** @type {Extract<import("@mons/shared/profiles").ProfileCustomizationUpdateRequest, {field: "profileMons"}>} */
  const request = {
    field: "profileMons",
    value: { demon: 1, angel: 2, drainer: 0, spirit: 0, mystic: 0 },
  };
  /** @type {Array<{ body: Record<string, unknown>; keepalive: boolean | undefined; }>} */
  const calls = [];
  /** @type {Array<boolean>} */
  const refreshes = [];
  globalThis.fetch = async (_input, init) => {
    calls.push({
      body: parseRequestJson(required(init).body),
      keepalive: required(init).keepalive,
    });
    return calls.length === 1
      ? jsonResponse({ ok: false }, 401)
      : jsonResponse({ ok: true });
  };

  await updateProfileCustomizationViaApi(request, async (forceRefresh) => {
    refreshes.push(forceRefresh);
    request.value = {
      demon: forceRefresh ? 1 : 0,
      angel: 3,
      drainer: 4,
      spirit: 0,
      mystic: 0,
    };
    return "token";
  });

  assert.deepEqual(refreshes, [false, true]);
  assert.deepEqual(calls, [
    {
      body: {
        field: "profileMons",
        value: { demon: 0, angel: 3, drainer: 4, spirit: 0, mystic: 0 },
      },
      keepalive: true,
    },
    {
      body: {
        field: "profileMons",
        value: { demon: 1, angel: 3, drainer: 4, spirit: 0, mystic: 0 },
      },
      keepalive: true,
    },
  ]);
});

test("masks auth token failures as profile service errors", async () => {
  let fetches = 0;
  let tokenCalls = 0;
  globalThis.fetch = async () => {
    fetches++;
    throw new Error("unexpected-fetch");
  };

  await assert.rejects(
    getProfileByIdViaApi("profile-1", async () => {
      tokenCalls++;
      throw Reflect.construct(AuthApiError, [
        "unauthenticated",
        "authentication-changed",
        {
          reason: "private-session-detail",
        },
      ]);
    }),
    (error) =>
      error instanceof ProfileApiError &&
      error.name === "ProfileApiError" &&
      error.code === "unavailable" &&
      error.message === "Profile service is unavailable." &&
      error.details === undefined,
  );
  assert.equal(tokenCalls, 1);
  assert.equal(fetches, 0);
});

test("rejects malformed, oversized, failed, and timed-out responses", async () => {
  const responses = [
    jsonResponse({ ok: true, profile: { id: "incomplete" } }),
    new Response("{}", {
      status: 200,
      headers: {
        "Content-Length": String(PROFILE_API_MAX_RESPONSE_BYTES + 1),
      },
    }),
  ];
  for (const response of responses) {
    globalThis.fetch = async () => response;
    await assert.rejects(
      getProfileByIdViaApi("profile-1", async () => "token"),
      (error) =>
        error instanceof ProfileApiError && error.code === "unavailable",
    );
  }

  globalThis.fetch = async () => {
    throw new Error("private-network-detail");
  };
  await assert.rejects(
    readLeaderboardViaApi("rating", async () => "token"),
    (error) =>
      error instanceof ProfileApiError &&
      !error.message.includes("private-network-detail"),
  );

  const originalSetTimeout = globalThis.setTimeout;
  Object.defineProperty(globalThis, "setTimeout", {
    configurable: true,
    writable: true,
    value:
      /** @param {(...args: unknown[]) => void} callback @param {number | undefined} _delay @param {...unknown} args */ (
        callback,
        _delay,
        ...args
      ) => originalSetTimeout(callback, 0, ...args),
  });
  try {
    await assert.rejects(
      getProfileByIdViaApi("profile-1", () => new Promise(() => undefined)),
      (error) =>
        error instanceof ProfileApiError &&
        error.message === "Profile request timed out.",
    );
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
});

/** @param {unknown} body @returns {Record<string, unknown>} */
function parseRequestJson(body) {
  assert.ok(typeof body === "string");
  /** @type {unknown} */
  const value = JSON.parse(body);
  assert.ok(
    value !== null && typeof value === "object" && !Array.isArray(value),
  );
  return Object.fromEntries(Object.entries(value));
}
