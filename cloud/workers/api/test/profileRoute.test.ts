import { createDefaultProfileAppearance } from "@mons/shared/appearance";
import { PROFILE_REVISION_HEADER } from "@mons/shared/data-contract";
import { MAX_EVENT_PARTICIPANTS } from "@mons/shared/events";
import {
  MAX_PROFILE_ID_BATCH_SIZE,
  isProfileCustomizationUpdateResponse,
  isResolveProfileIdsResponse,
} from "@mons/shared/profiles";
import { isUsernameEditResponse } from "@mons/shared/usernames";
import { applicationRequest } from "./testEnv.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { AuthApiFailure } from "../src/authErrors.ts";
import { CanonicalProfileCorruption } from "../src/profileCanonicalD1.ts";
import { handleProfileRoute, validLookupId } from "../src/profileRoute.ts";
import type { ProfileRepository } from "../src/profileRepository.ts";
import type {
  ProfileCustomizationRepository,
  ProfileCustomizationUpdateOutcome,
} from "../src/profileCustomizationRepository.ts";
import type {
  UsernameEditOutcome,
  UsernameRepository,
} from "../src/usernameRepository.ts";
import { handleRequest } from "../src/router.ts";
import {
  TELEGRAM_TEST_ENV as BASE_ENV,
  withProfileControl,
} from "./testEnv.ts";

const ctx = { waitUntil: () => undefined };
const identity = { idToken: "session-token", uid: "login-uid" };
const TELEGRAM_TEST_ENV = {
  ...BASE_ENV,
  AUTH_RATE_LIMITER: { limit: async () => ({ success: true }) },
  HELIUS_RPC_API_KEY: "test-helius-key",
  NFT_RATE_LIMITER: { limit: async () => ({ success: true }) },
  X_CLIENT_ID: "test-x-client",
  X_CLIENT_SECRET: "test-x-secret",
} as Env;
const profile = {
  id: "profile-1",
  nonce: -1,
  rating: 1500,
  totalManaPoints: 0,
  win: true,
  ...createDefaultProfileAppearance(1),
  username: null,
  eth: null,
  sol: null,
  mining: {
    lastRockDate: null,
    materials: { dust: 0, slime: 0, gum: 0, metal: 0, ice: 0 },
  },
};

function repository(
  overrides: Partial<ProfileRepository> = {},
): ProfileRepository {
  return {
    resolveProfileIds: async (ids) => ids.map(() => profile.id),
    getProfileById: async () => profile,
    getProfileByLoginId: async () => profile,
    readLeaderboard: async () => [profile],
    ...overrides,
  };
}

function usernameRepository(
  outcome: UsernameEditOutcome = "updated",
): UsernameRepository {
  return {
    editUsername: async () => outcome,
  };
}

function customizationRepository(
  outcome: ProfileCustomizationUpdateOutcome = "updated",
): ProfileCustomizationRepository {
  return { updateCustomization: async () => outcome };
}

const customizationProfile = {
  documentName: "profile-document",
  eth: "",
  sol: "",
};

function request(
  path: string,
  body: unknown,
  method = "POST",
  origin = "https://mons.link",
): Request {
  return applicationRequest(`https://api.mons.link${path}`, {
    method,
    headers: {
      ...(origin ? { Origin: origin } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function responseJson(
  response: Response,
): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

test("applies authenticated CORS and rejects methods before authentication", async () => {
  let verifications = 0;
  const preflight = await handleProfileRoute(
    request("/profiles/lookup", undefined, "OPTIONS"),
    TELEGRAM_TEST_ENV,
    ctx,
  );
  assert.equal(preflight.status, 204);
  assert.equal(
    preflight.headers.get("Access-Control-Allow-Origin"),
    "https://mons.link",
  );
  assert.equal(preflight.headers.get("Cache-Control"), "no-store");

  const rejectedOrigin = await handleProfileRoute(
    request(
      "/leaderboards/read",
      undefined,
      "OPTIONS",
      "https://attacker.invalid",
    ),
    TELEGRAM_TEST_ENV,
    ctx,
  );
  assert.equal(rejectedOrigin.status, 403);

  const wrongMethod = await handleProfileRoute(
    request("/profiles/lookup", undefined, "GET"),
    TELEGRAM_TEST_ENV,
    ctx,
    {
      verifyIdentity: async () => {
        verifications++;
        return identity;
      },
    },
  );
  assert.equal(wrongMethod.status, 405);
  assert.equal(verifications, 0);
});

test("accepts login UID character limits and profile ID byte limits", () => {
  assert.equal(validLookupId("login", "é".repeat(128)), true);
  assert.equal(validLookupId("login", "é".repeat(129)), false);
  assert.equal(validLookupId("profile", "é".repeat(750)), true);
  assert.equal(validLookupId("profile", "é".repeat(751)), false);
});

test("canonical ID reads require authentication and a valid profile ID", async () => {
  const unauthenticatedRequest = request("/profiles/canonical-id", {
    profileId: "profile-1",
  });
  const unauthorized = await handleProfileRoute(
    unauthenticatedRequest,
    TELEGRAM_TEST_ENV,
    ctx,
    {
      verifyIdentity: async () => {
        throw new AuthApiFailure(
          401,
          "unauthenticated",
          "authentication-required",
        );
      },
    },
  );
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthenticatedRequest.bodyUsed, false);
  const dependencies = {
    repository: repository({
      resolveProfileIds: async () =>
        assert.fail("Invalid IDs must not reach D1."),
    }),
    verifyIdentity: async () => identity,
  };
  for (const body of [
    {},
    { profileId: "" },
    { profileId: "   " },
    { profileId: "path/segment" },
    { profileId: "." },
    { profileId: ".." },
    { profileId: "bad\u0000id" },
    { profileId: "é".repeat(751) },
    { profileId: 1 },
    { profileId: "profile-1", extra: true },
    { profileId: "profile-1", profileIds: ["profile-1"] },
    { profileIds: "profile-1" },
    { profileIds: [] },
    { profileIds: ["profile-1", null] },
    { profileIds: ["profile-1", "  "] },
    { profileIds: ["profile-1", "path/segment"] },
    { profileIds: ["profile-1", "é".repeat(751)] },
    { profileIds: ["profile-1"], extra: true },
    { profileIds: Array(MAX_PROFILE_ID_BATCH_SIZE + 1).fill("p") },
    { profileIds: ["a".repeat(1500), "b".repeat(1500), "c".repeat(1500)] },
  ]) {
    const response = await handleProfileRoute(
      request("/profiles/canonical-id", body),
      TELEGRAM_TEST_ENV,
      ctx,
      dependencies,
    );
    assert.equal(response.status, 400);
  }
});

test("preserves scalar and singleton batch shapes for canonical ID reads while frozen", async () => {
  const profileId = " retired-profile ";
  const canonical = "canonical-profile";
  for (const [body, resolved, expected] of [
    [{ profileId }, canonical, { profileId: canonical }],
    [{ profileId }, null, { profileId: null }],
    [{ profileIds: [profileId] }, canonical, { profileIds: [canonical] }],
    [{ profileIds: [profileId] }, null, { profileIds: [null] }],
  ] as const) {
    const calls: string[] = [];
    const response = await handleRequest(
      request("/profiles/canonical-id", body),
      withProfileControl(TELEGRAM_TEST_ENV, "frozen"),
      {
        profile: {
          repository: repository({
            resolveProfileIds: async (ids) => {
              calls.push(...ids);
              return [resolved];
            },
          }),
          verifyIdentity: async () => identity,
        },
      },
      ctx,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await responseJson(response), { ok: true, ...expected });
    assert.deepEqual(calls, ["retired-profile"]);
  }
});

test("only multi-ID resolution corruption signals a splittable batch", async () => {
  const batch = { profileIds: ["retired-profile", "another-profile"] };
  const corruption = new CanonicalProfileCorruption();
  const unavailable = "profile-service-unavailable";
  for (const [body, resolution, message] of [
    [{ profileId: "retired-profile" }, corruption, unavailable],
    [{ profileIds: ["retired-profile"] }, corruption, unavailable],
    [{ profileId: "retired-profile" }, ["   "], unavailable],
    [{ profileIds: ["retired-profile"] }, ["\t"], unavailable],
    [batch, new Error("D1 unavailable"), unavailable],
    [batch, new Error("canonical-profile-corruption"), unavailable],
    [batch, corruption, "profile-id-batch-unresolvable"],
    [batch, ["canonical-profile", "   "], "profile-id-batch-unresolvable"],
    [batch, ["canonical-profile"], "profile-id-batch-unresolvable"],
  ] as const) {
    const failed = await handleProfileRoute(
      request("/profiles/canonical-id", body),
      TELEGRAM_TEST_ENV,
      ctx,
      {
        repository: repository({
          resolveProfileIds: async () => {
            if (resolution instanceof Error) throw resolution;
            return [...resolution];
          },
        }),
        verifyIdentity: async () => identity,
        logFailure: () => {},
      },
    );
    assert.equal(failed.status, 503);
    assert.deepEqual(await responseJson(failed), {
      ok: false,
      error: "unavailable",
      message,
    });
  }
});

test("resolves a full event and its creator in one authenticated read", async () => {
  const profileIds = [
    "creator",
    ...Array.from({ length: MAX_EVENT_PARTICIPANTS }, (_, i) => `player-${i}`),
  ];
  const resolved = profileIds.map((id, index) =>
    index === 1 ? null : index === 2 ? "merged-profile" : id,
  );
  let verifications = 0;
  const calls: (readonly string[])[] = [];
  const response = await handleRequest(
    request("/profiles/canonical-id", {
      profileIds: profileIds.map((id) => ` ${id} `),
    }),
    withProfileControl(TELEGRAM_TEST_ENV, "frozen"),
    {
      profile: {
        verifyIdentity: async () => {
          verifications++;
          return identity;
        },
        repository: repository({
          resolveProfileIds: async (ids) => {
            calls.push(ids);
            return resolved;
          },
        }),
      },
    },
    ctx,
  );
  assert.equal(verifications, 1);
  assert.deepEqual(calls, [profileIds]);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const body = await responseJson(response);
  assert.equal(isResolveProfileIdsResponse(body), true);
  assert.deepEqual(body, { ok: true, profileIds: resolved });
});

test("authenticates before parsing and strictly validates request bodies", async () => {
  const unauthenticatedRequest = request("/profiles/lookup", {
    kind: "login",
    id: "login-1",
  });
  const unauthenticated = await handleProfileRoute(
    unauthenticatedRequest,
    TELEGRAM_TEST_ENV,
    ctx,
    {
      verifyIdentity: async () => {
        throw new AuthApiFailure(
          401,
          "unauthenticated",
          "authentication-required",
        );
      },
    },
  );
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticatedRequest.bodyUsed, false);

  let reads = 0;
  const testRepository = repository({
    getProfileByLoginId: async () => {
      reads++;
      return profile;
    },
    readLeaderboard: async () => {
      reads++;
      return [profile];
    },
  });
  const invalidBodies = [
    {},
    { kind: "login", id: "" },
    { kind: "other", id: "login-1" },
    { kind: "profile", id: "path/segment" },
    { kind: "login", id: "login-1", extra: true },
    { kind: "login", id: "login-1", includeProfileRevision: false },
    { kind: "profile", id: "profile-1", includeProfileRevision: 1 },
    { kind: "login", id: "login-1", includeProfileRevision: true, extra: true },
  ];
  for (const body of invalidBodies) {
    const response = await handleProfileRoute(
      request("/profiles/lookup", body),
      TELEGRAM_TEST_ENV,
      ctx,
      { repository: testRepository, verifyIdentity: async () => identity },
    );
    assert.equal(response.status, 400);
  }
  for (const body of [
    {},
    { type: "other" },
    { type: "rating", extra: true },
    { type: "rating", includeProfileRevision: false },
    { type: "rating", includeProfileRevision: 1 },
    { type: "rating", includeProfileRevision: true, extra: true },
  ]) {
    const response = await handleProfileRoute(
      request("/leaderboards/read", body),
      TELEGRAM_TEST_ENV,
      ctx,
      { repository: testRepository, verifyIdentity: async () => identity },
    );
    assert.equal(response.status, 400);
  }
  for (const body of [{}, { username: 7 }, { username: "mons", extra: true }]) {
    const response = await handleProfileRoute(
      request("/profiles/username", body),
      TELEGRAM_TEST_ENV,
      ctx,
      {
        usernameRepository: usernameRepository(),
        verifyIdentity: async () => identity,
      },
    );
    assert.equal(response.status, 400);
  }
  for (const body of [
    {},
    { field: "unknown", value: true },
    { field: "emoji", value: 7 },
    { field: "aura", value: "rainbow" },
    { field: "cardBackgroundId", value: -1 },
    { field: "cardBackgroundId", value: 1, slot: "mana" },
    { field: "profileMons", slot: "angel", value: null },
    { field: "cardStickers", slot: "angel", value: {} },
    { field: "cardStickers", slot: "mana", value: {}, extra: true },
    {
      field: "emojiAndAura",
      value: { emoji: 7, aura: "rainbow" },
    },
    { field: "emojiAndAura", value: { emoji: 7, aura: "", extra: true } },
    { field: "profileCounter", value: "xp" },
    { field: "tutorialCompleted", value: true, extra: true },
  ]) {
    const response = await handleProfileRoute(
      request("/profiles/custom", body),
      TELEGRAM_TEST_ENV,
      ctx,
      {
        customizationRepository: customizationRepository(),
        verifyIdentity: async () => identity,
      },
    );
    assert.equal(response.status, 400);
  }
  assert.equal(reads, 0);
});

test("freezes profile writes while keeping profile reads available", async () => {
  let usernameWrites = 0;
  const frozenEnv = withProfileControl(TELEGRAM_TEST_ENV, "frozen");
  const write = await handleProfileRoute(
    request("/profiles/username", { username: "Mons" }),
    frozenEnv,
    ctx,
    {
      usernameRepository: {
        editUsername: async () => {
          usernameWrites++;
          return "updated";
        },
      },
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(write.status, 503);
  assert.equal(write.headers.get("Retry-After"), "60");
  assert.deepEqual(await responseJson(write), {
    ok: false,
    error: "unavailable",
    message: "profile-writes-disabled",
  });
  assert.equal(usernameWrites, 0);

  const read = await handleProfileRoute(
    request("/profiles/lookup", { kind: "profile", id: "profile-1" }),
    frozenEnv,
    ctx,
    { repository: repository(), verifyIdentity: async () => identity },
  );
  assert.equal(read.status, 200);
});

test("preserves username validation and repository outcomes", async () => {
  const validationCases = [
    [" anon ", "This name is reserved."],
    ["abcdefghijklmnop", "Must be shorter than 15 characters."],
    ["mons!", "Use only letters and numbers."],
  ];
  for (const [username, validationError] of validationCases) {
    let writes = 0;
    const response = await handleProfileRoute(
      request("/profiles/username", { username }),
      TELEGRAM_TEST_ENV,
      ctx,
      {
        usernameRepository: {
          editUsername: async () => {
            writes++;
            return "updated";
          },
        },
        verifyIdentity: async () => identity,
      },
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await responseJson(response), {
      ok: false,
      validationError,
    });
    assert.equal(writes, 0);
  }

  const outcomeResponses = new Map<
    UsernameEditOutcome,
    Record<string, unknown>
  >([
    ["updated", { ok: true }],
    ["profile-not-found", { ok: false }],
    [
      "taken",
      {
        ok: false,
        validationError: "That name has been taken. Choose another.",
      },
    ],
    ["cannot-clear", { ok: false, validationError: "Can't be empty." }],
  ]);
  for (const [outcome, expected] of outcomeResponses) {
    const calls: Array<[string, string]> = [];
    const response = await handleProfileRoute(
      request("/profiles/username", { username: " Mons " }),
      TELEGRAM_TEST_ENV,
      ctx,
      {
        usernameRepository: {
          editUsername: async (uid, username) => {
            calls.push([uid, username]);
            return outcome;
          },
        },
        verifyIdentity: async () => identity,
      },
    );
    assert.deepEqual(await responseJson(response), expected);
    assert.deepEqual(calls, [["login-uid", "Mons"]]);
  }
});

test("returns the canonical profile only on successful opted-in username edits", async () => {
  const updated = {
    profileRevision: 7,
    profile: { ...profile, username: "Mons", profileRevision: 7 },
  };
  for (const header of [undefined, "0", "true", "1"]) {
    const edit = request("/profiles/username", { username: "Mons" });
    if (header !== undefined) edit.headers.set(PROFILE_REVISION_HEADER, header);
    const response = await handleProfileRoute(edit, TELEGRAM_TEST_ENV, ctx, {
      verifyIdentity: async () => identity,
      usernameRepository: {
        editUsername: async (_uid, _username, includeProfileRevision) => {
          assert.equal(includeProfileRevision, header === "1");
          return updated;
        },
      },
    });
    assert.equal(response.status, 200);
    const body = await responseJson(response);
    assert.ok(isUsernameEditResponse(body));
    assert.deepEqual(
      body,
      header === "1" ? { ok: true, ...updated } : { ok: true },
    );
  }
  const edit = request("/profiles/username", { username: "Mons" });
  edit.headers.set(PROFILE_REVISION_HEADER, "1");
  const response = await handleProfileRoute(edit, TELEGRAM_TEST_ENV, ctx, {
    verifyIdentity: async () => identity,
    usernameRepository: usernameRepository("taken"),
  });
  assert.deepEqual(await responseJson(response), {
    ok: false,
    validationError: "That name has been taken. Choose another.",
  });
});

test("username responses accept only positive safe revisions on success", () => {
  for (const profileRevision of [1, Number.MAX_SAFE_INTEGER])
    assert.ok(isUsernameEditResponse({ ok: true, profileRevision }));
  for (const profileRevision of [
    undefined,
    null,
    "1",
    0,
    -1,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
  ])
    assert.ok(!isUsernameEditResponse({ ok: true, profileRevision }));
  assert.ok(!isUsernameEditResponse({ ok: false, profileRevision: 1 }));
  assert.ok(
    !isUsernameEditResponse({ ok: true, profileRevision: 1, extra: true }),
  );
});

test("username profiles require a matching revision and complete profile", () => {
  const updated = { ...profile, profileRevision: 2 };
  for (const invalid of [
    { ok: true, profile: updated },
    { ok: true, profileRevision: 1, profile: updated },
    { ok: true, profileRevision: 2, profile },
    { ok: true, profileRevision: 2, profile: { profileRevision: 2 } },
    { ok: false, profileRevision: 2, profile: updated },
  ])
    assert.ok(!isUsernameEditResponse(invalid));
});

test("returns exact lookup and leaderboard responses", async () => {
  const calls: Array<[string, string]> = [];
  const testRepository = repository({
    getProfileById: async (id) => {
      calls.push(["profile", id]);
      return null;
    },
    getProfileByLoginId: async (id) => {
      calls.push(["login", id]);
      return profile;
    },
    readLeaderboard: async (type) => {
      calls.push(["leaderboard", type]);
      return [profile];
    },
  });
  const dependencies = {
    repository: testRepository,
    verifyIdentity: async () => identity,
  };

  const login = await handleProfileRoute(
    request("/profiles/lookup", { kind: "login", id: " login-1 " }),
    TELEGRAM_TEST_ENV,
    ctx,
    dependencies,
  );
  assert.equal(login.status, 200);
  assert.equal(login.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await responseJson(login), { ok: true, profile });

  const byId = await handleProfileRoute(
    request("/profiles/lookup", { kind: "profile", id: "profile-2" }),
    TELEGRAM_TEST_ENV,
    ctx,
    dependencies,
  );
  assert.deepEqual(await responseJson(byId), { ok: true, profile: null });

  for (const type of ["metal", "total"]) {
    const leaderboard = await handleProfileRoute(
      request("/leaderboards/read", { type }),
      TELEGRAM_TEST_ENV,
      ctx,
      dependencies,
    );
    assert.deepEqual(await responseJson(leaderboard), {
      ok: true,
      profiles: [profile],
    });
  }
  assert.deepEqual(calls, [
    ["login", "login-1"],
    ["profile", "profile-2"],
    ["leaderboard", "metal"],
    ["leaderboard", "total"],
  ]);
});

test("passes the revision opt-in to both profile lookups and preserves missing profiles", async () => {
  const versioned = { ...profile, profileRevision: 7 };
  const lookup = async (id: string, includeProfileRevision?: boolean) => {
    assert.equal(includeProfileRevision, true);
    return id === "missing" ? null : versioned;
  };
  const dependencies = {
    repository: repository({
      getProfileById: lookup,
      getProfileByLoginId: lookup,
    }),
    verifyIdentity: async () => identity,
  };
  for (const kind of ["profile", "login"]) {
    for (const id of ["matched", "missing"]) {
      const response = await handleProfileRoute(
        request("/profiles/lookup", { kind, id, includeProfileRevision: true }),
        TELEGRAM_TEST_ENV,
        ctx,
        dependencies,
      );
      assert.equal(response.status, 200);
      assert.deepEqual(await responseJson(response), {
        ok: true,
        profile: id === "missing" ? null : versioned,
      });
    }
  }
});

test("updates one exact customization field for the verified login", async () => {
  const calls: Array<[string, unknown]> = [];
  const response = await handleProfileRoute(
    request("/profiles/custom", { field: "completedProblems", value: ["1"] }),
    TELEGRAM_TEST_ENV,
    ctx,
    {
      customizationRepository: {
        updateCustomization: async (uid, update) => {
          calls.push([uid, update]);
          return "updated";
        },
      },
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await responseJson(response), { ok: true });
  assert.deepEqual(calls, [
    ["login-uid", { field: "completedProblems", value: ["1"] }],
  ]);
});

test("guarded scalar writes return the profile revision while unguarded writes retain the legacy response", async () => {
  const edit = { field: "cardBackgroundId", value: 8 } as const;
  const outcome = { ...edit, revision: 4 };
  for (const guard of [
    undefined,
    { ifCurrent: 7 },
    { ifCurrent: 7, ifProfileRevision: 3 },
  ]) {
    const response = await handleProfileRoute(
      request("/profiles/custom", { ...edit, ...guard }),
      TELEGRAM_TEST_ENV,
      ctx,
      {
        verifyIdentity: async () => identity,
        customizationRepository: customizationRepository(
          guard ? outcome : "updated",
        ),
      },
    );
    assert.equal(response.status, 200);
    const body = await responseJson(response);
    assert.ok(isProfileCustomizationUpdateResponse(body));
    assert.deepEqual(
      body,
      guard ? { ok: true, profileRevision: 4, applied: edit } : { ok: true },
    );
  }
});

test("a guarded edit across unrelated writes returns the committed profile separately", async () => {
  const edit = { field: "cardBackgroundId", value: 8 } as const;
  const current = {
    ...profile,
    cardBackgroundId: edit.value,
    profileRevision: 6,
  };
  const response = await handleProfileRoute(
    request("/profiles/custom", {
      ...edit,
      ifCurrent: 7,
      ifProfileRevision: 3,
      ifProfileId: profile.id,
    }),
    TELEGRAM_TEST_ENV,
    ctx,
    {
      verifyIdentity: async () => identity,
      customizationRepository: customizationRepository({
        ...edit,
        revision: 6,
        profile: current,
      }),
    },
  );
  const body = await responseJson(response);
  assert.ok(isProfileCustomizationUpdateResponse(body));
  assert.deepEqual(body, {
    ok: true,
    profileRevision: 6,
    applied: edit,
    profile: current,
  });
});

test("authorizes the effective selection and returns it only to slot-aware clients", async () => {
  const full = { field: "cardStickers", value: { mana: "blue-mana" } };
  const merged = {
    field: "cardStickers",
    value: { "big-mon-top-right": "gate", mana: "blue-mana" },
  } as const;
  for (const [edit, applied] of [
    [full, undefined],
    [{ ...full, slot: "mana" }, merged],
  ] as const) {
    let authorized = false;
    const response = await handleProfileRoute(
      request("/profiles/custom", edit),
      TELEGRAM_TEST_ENV,
      ctx,
      {
        verifyIdentity: async () => identity,
        authorizeCustomization: async (selection, owner) => {
          assert.deepEqual(selection, applied ?? full);
          assert.deepEqual(owner, customizationProfile);
          authorized = true;
        },
        customizationRepository: {
          async updateCustomization(uid, update, authorize) {
            assert.equal(uid, identity.uid);
            assert.deepEqual(update, edit);
            await authorize(customizationProfile, applied);
            assert.ok(authorized);
            return applied ? { ...applied, revision: 3 } : "updated";
          },
        },
      },
    );
    assert.equal(response.status, 200);
    const body = await responseJson(response);
    assert.ok(isProfileCustomizationUpdateResponse(body));
    assert.deepEqual(
      body,
      applied ? { ok: true, profileRevision: 3, applied } : { ok: true },
    );
  }
});

test("authorizes protected customization before writing", async () => {
  let writes = 0;
  const response = await handleProfileRoute(
    request("/profiles/custom", { field: "cardBackgroundId", value: 100 }),
    TELEGRAM_TEST_ENV,
    ctx,
    {
      authorizeCustomization: async () => {
        throw new AuthApiFailure(
          403,
          "permission-denied",
          "profile-customization-not-owned",
        );
      },
      customizationRepository: {
        updateCustomization: async (_uid, _update, authorize) => {
          await authorize(customizationProfile);
          writes++;
          return "updated";
        },
      },
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(response.status, 403);
  assert.equal(writes, 0);
});

test("maps missing owners, stale preconditions and retryable edit conflicts", async () => {
  for (const [outcome, status, error, message] of [
    ["profile-not-found", 404, "not-found", "profile-not-found"],
    ["edit-conflict", 409, "aborted", "profile-customization-conflict"],
    ["stale-edit", 409, "aborted", "profile-customization-stale"],
    [
      "login-profile-conflict",
      409,
      "failed-precondition",
      "login-profile-conflict",
    ],
  ] as const) {
    const response = await handleProfileRoute(
      request("/profiles/custom", {
        field: "cardBackgroundId",
        value: 9,
        ifCurrent: 8,
      }),
      TELEGRAM_TEST_ENV,
      ctx,
      {
        customizationRepository: customizationRepository(outcome),
        verifyIdentity: async () => identity,
      },
    );
    assert.equal(response.status, status);
    assert.deepEqual(await responseJson(response), {
      ok: false,
      error,
      message,
    });
  }
});

test("does not rate limit customization", async () => {
  let writes = 0;
  const response = await handleProfileRoute(
    request("/profiles/custom", { field: "tutorialCompleted", value: true }),
    {
      ...TELEGRAM_TEST_ENV,
      AUTH_RATE_LIMITER: {
        limit: async () => {
          throw new Error("unexpected rate limiter call");
        },
      },
    },
    ctx,
    {
      customizationRepository: {
        updateCustomization: async () => {
          writes++;
          return "updated";
        },
      },
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(response.status, 200);
  assert.equal(writes, 1);
});

test("does not write customization after its request deadline", async () => {
  const controller = new AbortController();
  controller.abort();
  let writes = 0;
  const response = await handleProfileRoute(
    request("/profiles/custom", { field: "tutorialCompleted", value: true }),
    TELEGRAM_TEST_ENV,
    ctx,
    {
      authorizeCustomization: async () => undefined,
      customizationRepository: {
        updateCustomization: async (_uid, _update, authorize) => {
          await authorize(customizationProfile);
          writes++;
          return "updated";
        },
      },
      customizationSignal: controller.signal,
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(response.status, 503);
  assert.equal(writes, 0);
});

test("sanitizes repository failures and router dispatches both paths", async () => {
  const logged: string[] = [];
  const failure = await handleProfileRoute(
    request("/leaderboards/read", { type: "rating" }),
    TELEGRAM_TEST_ENV,
    ctx,
    {
      logFailure: (kind) => logged.push(kind),
      repository: repository({
        readLeaderboard: async () => {
          throw new Error("private-storage-detail");
        },
      }),
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(failure.status, 503);
  assert.deepEqual(await responseJson(failure), {
    ok: false,
    error: "unavailable",
    message: "profile-service-unavailable",
  });
  assert.deepEqual(logged, ["profile-service-unavailable"]);

  const usernameFailure = await handleProfileRoute(
    request("/profiles/username", { username: "mons" }),
    TELEGRAM_TEST_ENV,
    ctx,
    {
      logFailure: (kind) => logged.push(kind),
      usernameRepository: {
        editUsername: async () => {
          throw new Error("private-storage-detail");
        },
      },
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(usernameFailure.status, 503);
  assert.deepEqual(await responseJson(usernameFailure), {
    ok: false,
    error: "unavailable",
    message: "profile-service-unavailable",
  });
  assert.deepEqual(logged, [
    "profile-service-unavailable",
    "profile-service-unavailable",
  ]);

  const customizationFailure = await handleProfileRoute(
    request("/profiles/custom", { field: "tutorialCompleted", value: true }),
    TELEGRAM_TEST_ENV,
    ctx,
    {
      customizationRepository: {
        updateCustomization: async () => {
          throw new Error("private-storage-detail");
        },
      },
      logFailure: (kind) => logged.push(kind),
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(customizationFailure.status, 503);
  assert.deepEqual(await responseJson(customizationFailure), {
    ok: false,
    error: "unavailable",
    message: "profile-service-unavailable",
  });

  const routed = await handleRequest(
    request("/profiles/lookup", { kind: "profile", id: "profile-1" }),
    TELEGRAM_TEST_ENV,
    {
      profile: {
        repository: repository(),
        verifyIdentity: async () => identity,
      },
    },
    ctx,
  );
  assert.equal(routed.status, 200);
  assert.deepEqual(await responseJson(routed), { ok: true, profile });

  const usernameRouted = await handleRequest(
    request("/profiles/username", { username: "mons" }),
    TELEGRAM_TEST_ENV,
    {
      profile: {
        usernameRepository: usernameRepository(),
        verifyIdentity: async () => identity,
      },
    },
    ctx,
  );
  assert.equal(usernameRouted.status, 200);
  assert.deepEqual(await responseJson(usernameRouted), { ok: true });

  const customizationRouted = await handleRequest(
    request("/profiles/custom", { field: "profileCounter", value: "mp" }),
    TELEGRAM_TEST_ENV,
    {
      profile: {
        customizationRepository: customizationRepository(),
        verifyIdentity: async () => identity,
      },
    },
    ctx,
  );
  assert.equal(customizationRouted.status, 200);
  assert.deepEqual(await responseJson(customizationRouted), { ok: true });
});
