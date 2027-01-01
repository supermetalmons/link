import {
  required,
  canonicalAppearance,
  canonicalProfile,
} from "./fixtures/canonicalData.mjs";
import { rememberServerRating } from "../src/utils/playerRatings.ts";
import { resetPlayerMetadataCaches } from "../src/utils/playerMetadataCache.ts";
import { storage } from "../src/utils/storage.ts";
import { confirmBalance } from "./fixtures/inventory.ts";
import { createInventoryStore } from "../src/services/inventoryStore.ts";
import { refreshSpectatorMining } from "../src/island/miningHydration.ts";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";

registerTypeScriptTestHooks();

const {
  AuthApiError,
  beginAuthIntentViaApi,
  beginXRedirectAuthViaApi,
  bindAuthSessionResult,
  completeXRedirectAuthViaApi,
  createUserBoundAuthTokenProvider,
  getIdentityViaApi,
  getLinkedAuthMethodsViaApi,
  hydrateLoginProfile,
  isCurrentLoginResponse,
  syncProfileViaApi,
  unlinkAuthMethodViaApi,
  verifyAppleTokenViaApi,
  verifyEthereumAddressViaApi,
  verifySolanaAddressViaApi,
} = await import("../src/services/authApi.ts");

const originalFetch = globalThis.fetch;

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

test("auth API clients send exact bearer requests and validate responses", async () => {
  /**
   * @type {Array<{ input: string; init: RequestInit | undefined }>}
   */
  const calls = [];
  const intentId = "abcdefghijklmnopqrstuvwx";
  const responses = [
    {
      ok: true,
      intentId,
      nonce: "nonce",
      state: "state",
      expiresAtMs: 1_300_000,
    },
    {
      ok: true,
      profileId: "profile-1",
      linkedMethods: { apple: true, eth: false, sol: true, x: false },
      appleLinked: true,
    },
    {
      ok: true,
      profileId: "profile-1",
      linkedMethods: { apple: true, eth: false, sol: true, x: false },
      appleLinked: true,
    },
    {
      ok: true,
      flowId: "flow-id",
      authUrl: "https://x.com/i/oauth2/authorize",
      expiresAtMs: 1_600_000,
    },
  ];
  globalThis.fetch = async (input, init) => {
    calls.push({ input: String(input), init });
    return jsonResponse(responses.shift());
  };
  const tokenProvider = async (/** @type {boolean} */ forceRefresh) =>
    forceRefresh ? "fresh-token" : "session-token";

  assert.equal(
    (await beginAuthIntentViaApi("eth", tokenProvider)).intentId,
    intentId,
  );
  assert.equal(
    (await getLinkedAuthMethodsViaApi(tokenProvider)).profileId,
    "profile-1",
  );
  assert.equal((await syncProfileViaApi(tokenProvider)).profileId, "profile-1");
  assert.equal(
    (
      await beginXRedirectAuthViaApi(
        {
          intentId,
          consentSource: "settings",
          returnUrl: "https://mons.link/settings",
        },
        tokenProvider,
      )
    ).flowId,
    "flow-id",
  );

  assert.deepEqual(
    calls.map((call) => [call.input, required(call.init).method]),
    [
      ["https://api.mons.link/auth/intents", "POST"],
      ["https://api.mons.link/auth/methods", "GET"],
      ["https://api.mons.link/auth/profile/sync", "POST"],
      ["https://api.mons.link/auth/x/flows", "POST"],
    ],
  );
  for (const call of calls) {
    const headers = new Headers(required(call.init).headers);
    assert.equal(headers.get("Authorization"), "Bearer session-token");
    assert.equal(headers.get("Accept"), "application/json");
    assert.equal(headers.has("X-Mons-Profile-Revision"), false);
    assert.equal(required(call.init).cache, "no-store");
    assert.ok(required(call.init).signal instanceof AbortSignal);
  }
  assert.equal(
    new Headers(required(required(calls[1]).init).headers).get("Content-Type"),
    null,
  );
  assert.deepEqual(parseRequestJson(required(required(calls[0]).init).body), {
    method: "eth",
  });
  assert.deepEqual(
    parseRequestJson(required(required(calls[2]).init).body),
    {},
  );
});

test("identity GET requests canonical revisions and validates both profile formats", async () => {
  const token = async () => "session-token";
  const profile = canonicalProfile();
  for (const identity of [null, profile, { ...profile, profileRevision: 9 }]) {
    const response = { ok: true, profile: identity };
    globalThis.fetch = async (input, init) => {
      assert.equal(String(input), "https://api.mons.link/auth/identity");
      assert.equal(required(init).method, "GET");
      const headers = new Headers(required(init).headers);
      assert.equal(headers.get("Authorization"), "Bearer session-token");
      assert.equal(headers.get("X-Mons-Profile-Revision"), "1");
      return jsonResponse(response);
    };
    assert.deepEqual(await getIdentityViaApi(token), response);
  }
  globalThis.fetch = async () =>
    jsonResponse({ ok: true, profile: { ...profile, profileRevision: 0 } });
  await assert.rejects(getIdentityViaApi(token), AuthApiError);
});

test("a missing profile sync route never retries through the retired alias", async () => {
  /** @type {string[]} */
  const attempts = [];
  globalThis.fetch = async (input) => {
    attempts.push(String(input));
    return jsonResponse({ ok: false, error: "not-found" }, 404);
  };
  await assert.rejects(
    syncProfileViaApi(async () => "token"),
    {
      code: "not-found",
    },
  );
  assert.deepEqual(attempts, ["https://api.mons.link/auth/profile/sync"]);
});

const loginResponse = {
  ok: true,
  uid: "login-1",
  profileId: "profile-1",
  username: null,
  linkedMethods: { apple: true, eth: false, sol: false, x: false },
  appleLinked: true,
  ...canonicalAppearance(),
  opId: "operation-1",
};

/** @param {import("../src/services/authApi.ts").AuthTokenProvider} provider */
async function sendAppleVerification(provider) {
  const result = await verifyAppleTokenViaApi(
    {
      intentId: "intent-apple",
      idToken: "apple-token",
      consentSource: "signin",
      emoji: 1,
      aura: "none",
    },
    provider,
  );
  assert.ok(result.ok);
  return result;
}

/** @param {import("../src/services/authApi.ts").AuthTokenProvider} [provider] */
function verifiedLogin(provider = async () => "session-token") {
  globalThis.fetch = async () => jsonResponse(loginResponse);
  return sendAppleVerification(provider);
}

for (const path of ["identity", "verification", "spectator lookup"]) {
  for (const phase of [
    "token acquisition",
    "401 recovery",
    "response delivery",
  ]) {
    test(`${path} orders mining against a balance received during ${phase}`, async (t) => {
      const { createInitialIdentityBootstrap } =
        await import("../src/services/initialIdentityBootstrap.ts");
      const { getProfileByLoginIdViaApi } =
        await import("../src/services/profileApi.ts");
      const empty = canonicalProfile().mining;
      const profile = canonicalProfile({
        id: loginResponse.profileId,
        mining: { ...empty, materials: { ...empty.materials, dust: 5 } },
      });
      let saved = empty;
      t.mock.method(storage, "getMiningMaterials", () => saved.materials);
      t.mock.method(storage, "getMiningLastRockDate", () => saved.lastRockDate);
      const inventory = createInventoryStore({
        getProfileId: () => profile.id,
        load: () => saved,
        save: (value) => {
          saved = value;
        },
      });
      const poll = () =>
        confirmBalance(inventory, empty.materials, {
          ...empty,
          materials: { ...empty.materials, dust: 8 },
        });
      const user = {
        uid: loginResponse.uid,
        sessionId: "session",
        generation: "generation",
        getIdToken: async () => {
          if (phase === "token acquisition") poll();
          return "token";
        },
      };
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts++;
        if (phase === "401 recovery" && attempts === 1) {
          poll();
          return jsonResponse({ ok: false }, 401);
        }
        if (phase === "response delivery") poll();
        return jsonResponse(
          path === "verification"
            ? { ...loginResponse, mining: profile.mining }
            : { ok: true, profile },
        );
      };
      if (path === "identity") {
        const bootstrap = createInitialIdentityBootstrap({
          auth: {
            currentUser: user,
            prepareInitialIdentity: async () => ({
              user,
              bootstrap: undefined,
            }),
          },
          read: getIdentityViaApi,
        });
        const read = await bootstrap.read();
        const identity = read.read();
        assert.ok(identity.ok && identity.profile);
        inventory.hydrate(identity.profile, read.miningReadRevision);
        assert.equal(await bootstrap.read(), read);
      } else if (path === "verification") {
        const response = await sendAppleVerification(user.getIdToken);
        const login = hydrateLoginProfile(response, profile);
        inventory.hydrate(login.profile, login.miningReadRevision);
        assert.equal(
          hydrateLoginProfile(response, profile).miningReadRevision,
          login.miningReadRevision,
        );
      } else {
        await refreshSpectatorMining({
          storage: {
            getLoginId: () => user.uid,
            getProfileId: () => profile.id,
          },
          sessionAuth: { currentUser: user },
          getSessionGuard: () => () => true,
          getPendingMine: inventory.getPendingMine,
          wasInitialIdentityConsumed: () => false,
          peekInitialIdentity: () => null,
          connection: {
            getProfileByLoginId: (uid, beforeSend) =>
              getProfileByLoginIdViaApi(uid, user.getIdToken, beforeSend),
          },
          syncOwnProfileMiningState: inventory.hydrate,
        });
      }
      assert.equal(attempts, phase === "401 recovery" ? 2 : 1);
      const expected = phase === "response delivery" ? 8 : 5;
      assert.equal(inventory.read().availableMaterials.dust, expected);
      assert.equal(saved.materials.dust, expected);
    });
  }
}

test("a login response keeps stats confirmed after its request began", async (t) => {
  t.after(resetPlayerMetadataCaches);
  const player = canonicalProfile({ id: "profile-1" });
  const result = await verifiedLogin();
  const confirmed = { ...player, rating: 1611, win: true };
  rememberServerRating(confirmed);
  assert.deepEqual(hydrateLoginProfile(result, player).profile, confirmed);
  assert.equal(result.rating, undefined);
});

for (const [scenario, keepSaved] of /** @type {const} */ ([
  ["same counters", true],
  ["newer saved counters", true],
  ["unchanged storage", false],
  ["different login", false],
  ["different profile", false],
  ["newer verified game count", false],
  ["newer verified mana", false],
  ["unavailable storage", false],
])) {
  test(`interactive sign-in reconciles a saved rating (${scenario})`, async (t) => {
    t.after(resetPlayerMetadataCaches);
    const player = canonicalProfile({
      id: "profile-1",
      username: "Verified name",
      nonce: scenario === "newer verified game count" ? 5 : 4,
      totalManaPoints: scenario === "newer verified mana" ? 9 : 8,
    });
    const saved = {
      id: scenario === "different profile" ? "another" : player.id,
      rating: 1610,
      nonce: scenario === "newer saved counters" ? 5 : 4,
      totalManaPoints: 8,
      win: false,
      profileRevision: 5,
    };
    let current =
      scenario === "unchanged storage" || scenario === "newer saved counters"
        ? saved
        : { ...saved, rating: 1400, profileRevision: 3 };
    t.mock.method(storage, "getLoginId", () =>
      scenario === "different login" ? "another" : "login-1",
    );
    t.mock.method(storage, "getPlayerRatingSnapshot", () => {
      if (scenario === "unavailable storage") throw new Error("unavailable");
      return current;
    });
    const result = await verifiedLogin();
    current = saved;
    assert.deepEqual(
      hydrateLoginProfile(result, player).profile,
      keepSaved ? { ...player, ...saved } : player,
    );
  });
}

test("a replacement session for the same login invalidates a verified reply before application", async () => {
  let user = { uid: "login-1", getIdToken: async () => "token" };
  const result = await verifiedLogin(
    createUserBoundAuthTokenProvider(user, () => user),
  );
  assert.equal(isCurrentLoginResponse(result), true);
  user = { ...user };
  assert.equal(isCurrentLoginResponse(result), false);
});

test("auth mutation clients use exact Worker routes and preserve typed responses", async () => {
  /**
   * @type {Array<{ input: string; init: RequestInit | undefined }>}
   */
  const calls = [];
  const profile = {
    ok: true,
    uid: "login-1",
    profileId: "profile-1",
    username: "Mons123",
    linkedMethods: { apple: true, eth: true, sol: true, x: true },
    appleLinked: true,
    ...canonicalAppearance(),
    opId: "operation-1",
  };
  const versioned = { ...profile, profileRevision: 7, win: false };
  const responses = [
    versioned,
    versioned,
    versioned,
    versioned,
    {
      ok: true,
      profileId: "profile-1",
      linkedMethods: { apple: false, eth: true, sol: true, x: true },
      appleLinked: false,
    },
  ];
  globalThis.fetch = async (input, init) => {
    calls.push({ input: String(input), init });
    return jsonResponse(responses.shift());
  };
  const token = async () => "session-token";
  const verifications = [
    () =>
      verifySolanaAddressViaApi(
        {
          intentId: "intent-sol",
          address: "11111111111111111111111111111111",
          signature: "signature",
          emoji: 1,
          aura: "none",
        },
        token,
      ),
    () =>
      verifyEthereumAddressViaApi(
        {
          intentId: "intent-eth",
          message: "message",
          signature: "signature",
          emoji: 1,
          aura: "none",
        },
        token,
      ),
    () =>
      verifyAppleTokenViaApi(
        {
          intentId: "intent-apple",
          idToken: "apple-token",
          consentSource: "signin",
          emoji: 1,
          aura: "none",
        },
        token,
      ),
    () =>
      completeXRedirectAuthViaApi(
        { flowId: "flow-1", emoji: 1, aura: "none" },
        token,
      ),
  ];
  for (const verify of verifications)
    assert.deepEqual(await verify(), versioned);
  await unlinkAuthMethodViaApi("apple", token);
  assert.deepEqual(
    calls.map((call) => call.input),
    [
      "https://api.mons.link/auth/methods/sol/verify",
      "https://api.mons.link/auth/methods/eth/verify",
      "https://api.mons.link/auth/methods/apple/verify",
      "https://api.mons.link/auth/x/flows/complete",
      "https://api.mons.link/auth/methods/unlink",
    ],
  );
  for (const call of calls) {
    assert.equal(required(call.init).method, "POST");
    const headers = new Headers(required(call.init).headers);
    assert.equal(headers.get("Authorization"), "Bearer session-token");
    assert.equal(
      headers.get("X-Mons-Profile-Revision"),
      call.input.endsWith("/unlink") ? null : "1",
    );
  }
  const unlinkBody = parseRequestJson(required(required(calls[4]).init).body);
  assert.equal(unlinkBody.method, "apple");
  assert.ok(typeof unlinkBody.opId === "string");
  assert.match(unlinkBody.opId, /^[0-9a-f-]{36}$/);

  for (const verify of verifications) {
    globalThis.fetch = async () => jsonResponse(profile);
    assert.deepEqual(await verify(), profile);
    globalThis.fetch = async () =>
      jsonResponse({ ...profile, profileRevision: 1.5 });
    await assert.rejects(verify(), AuthApiError);
  }
});

test("retries exactly once with a forced token refresh after 401", async () => {
  /** @type {Array<boolean>} */
  const refreshes = [];
  /** @type {Array<string | null>} */
  const tokens = [];
  globalThis.fetch = async (_input, init) => {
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
      profileId: null,
      linkedMethods: { apple: false, eth: false, sol: false, x: false },
      appleLinked: false,
    });
  };
  const response = await getLinkedAuthMethodsViaApi(async (forceRefresh) => {
    refreshes.push(forceRefresh);
    return forceRefresh ? "fresh-token" : "stale-token";
  });
  assert.equal(response.profileId, null);
  assert.deepEqual(refreshes, [false, true]);
  assert.deepEqual(tokens, ["Bearer stale-token", "Bearer fresh-token"]);
});

test("keeps one unlink operation ID across a forced token refresh", async () => {
  /** @type {Record<string, unknown>[]} */
  const bodies = [];
  globalThis.fetch = async (_input, init) => {
    bodies.push(parseRequestJson(required(init).body));
    if (bodies.length === 1) {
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
      profileId: "profile-1",
      linkedMethods: { apple: false, eth: true, sol: false, x: false },
      appleLinked: false,
    });
  };
  await unlinkAuthMethodViaApi("apple", async (refresh) =>
    refresh ? "fresh" : "stale",
  );
  assert.equal(bodies.length, 2);
  const firstBody = required(bodies[0]);
  assert.equal(firstBody.opId, required(bodies[1]).opId);
  assert.ok(typeof firstBody.opId === "string");
  assert.match(firstBody.opId, /^[0-9a-f-]{36}$/);
});

test("serializes auth input before acquiring a token and reuses it after 401", async () => {
  const request = { intentId: "original-intent" };
  /** @type {Record<string, unknown>[]} */
  const bodies = [];
  /** @type {Array<boolean>} */
  const refreshes = [];
  globalThis.fetch = async (_input, init) => {
    bodies.push(parseRequestJson(required(init).body));
    return bodies.length === 1
      ? jsonResponse({ ok: false }, 401)
      : jsonResponse({
          ok: true,
          flowId: "flow-id",
          authUrl: "https://x.com/i/oauth2/authorize",
          expiresAtMs: 1_600_000,
        });
  };

  await beginXRedirectAuthViaApi(request, async (forceRefresh) => {
    refreshes.push(forceRefresh);
    request.intentId = forceRefresh ? "refreshed-intent" : "changed-intent";
    return "token";
  });

  assert.deepEqual(refreshes, [false, true]);
  assert.deepEqual(bodies, [
    { intentId: "original-intent" },
    { intentId: "original-intent" },
  ]);
});

test("preserves auth token errors and masks unrelated token failures", async () => {
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches++;
    throw new Error("unexpected-fetch");
  };
  const authError = new AuthApiError(
    "unauthenticated",
    "authentication-changed",
  );
  await assert.rejects(
    getLinkedAuthMethodsViaApi(async () => {
      throw authError;
    }),
    (error) => error === authError,
  );
  await assert.rejects(
    getLinkedAuthMethodsViaApi(async () => {
      throw new Error("private-token-detail");
    }),
    (error) =>
      error instanceof AuthApiError &&
      error.name === "AuthApiError" &&
      error.code === "unavailable" &&
      error.message === "Auth service is unavailable." &&
      error.details === undefined,
  );
  assert.equal(fetches, 0);
});

test("does not retry unlink after the authenticated user changes", async () => {
  /** @type {Array<[string, boolean]>} */
  const tokenRequests = [];
  const userA = {
    uid: "user-a",
    async getIdToken(/** @type {boolean} */ forceRefresh) {
      tokenRequests.push([this.uid, forceRefresh]);
      return "user-a-token";
    },
  };
  const userB = {
    uid: "user-b",
    async getIdToken(/** @type {boolean} */ forceRefresh) {
      tokenRequests.push([this.uid, forceRefresh]);
      return "user-b-token";
    },
  };
  let currentUser = userA;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    currentUser = userB;
    return jsonResponse(
      {
        ok: false,
        error: "unauthenticated",
        message: "authentication-required",
      },
      401,
    );
  };

  await assert.rejects(
    unlinkAuthMethodViaApi(
      "apple",
      createUserBoundAuthTokenProvider(userA, () => currentUser),
    ),
    (error) =>
      error instanceof AuthApiError &&
      error.code === "unauthenticated" &&
      error.message === "authentication-changed",
  );
  assert.equal(requests, 1);
  assert.deepEqual(tokenRequests, [["user-a", false]]);
});

test("does not send unlink after the user changes during token acquisition", async () => {
  /** @type {PromiseWithResolvers<string>} */
  const { promise: token, resolve: resolveToken } = Promise.withResolvers();
  const userA = {
    uid: "user-a",
    getIdToken() {
      return token;
    },
  };
  const userB = {
    uid: "user-b",
    async getIdToken() {
      return "user-b-token";
    },
  };
  let currentUser = userA;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return jsonResponse({
      ok: true,
      profileId: "profile-a",
      linkedMethods: { apple: false, eth: true, sol: false, x: false },
      appleLinked: false,
    });
  };

  const unlink = unlinkAuthMethodViaApi(
    "apple",
    createUserBoundAuthTokenProvider(userA, () => currentUser),
  );
  currentUser = userB;
  required(resolveToken)("user-a-token");

  await assert.rejects(
    unlink,
    (error) =>
      error instanceof AuthApiError &&
      error.code === "unauthenticated" &&
      error.message === "authentication-changed",
  );
  assert.equal(requests, 0);
});

test("rechecks the user in the microtask between token acquisition and fetch", async () => {
  /** @type {PromiseWithResolvers<string>} */
  const { promise: token, resolve: resolveToken } = Promise.withResolvers();
  const userA = {
    uid: "user-a",
    getIdToken() {
      return token;
    },
  };
  const userB = {
    uid: "user-b",
    async getIdToken() {
      return "user-b-token";
    },
  };
  let currentUser = userA;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return jsonResponse({
      ok: true,
      profileId: "profile-a",
      linkedMethods: { apple: false, eth: true, sol: false, x: false },
      appleLinked: false,
    });
  };

  const unlink = unlinkAuthMethodViaApi(
    "apple",
    createUserBoundAuthTokenProvider(userA, () => currentUser),
  );
  required(resolveToken)("user-a-token");
  queueMicrotask(() => {
    currentUser = userB;
  });

  await assert.rejects(
    unlink,
    (error) =>
      error instanceof AuthApiError &&
      error.code === "unauthenticated" &&
      error.message === "authentication-changed",
  );
  assert.equal(requests, 0);
});

test("rejects a successful unlink response after the user changes", async () => {
  /** @type {PromiseWithResolvers<Response>} */
  const { promise: response, resolve: resolveResponse } =
    Promise.withResolvers();

  /** @type {PromiseWithResolvers<void>} */
  const { promise: requestStarted, resolve: markRequestStarted } =
    Promise.withResolvers();
  const userA = {
    uid: "user-a",
    async getIdToken() {
      return "user-a-token";
    },
  };
  const userB = {
    uid: "user-b",
    async getIdToken() {
      return "user-b-token";
    },
  };
  let currentUser = userA;
  globalThis.fetch = async () => {
    markRequestStarted();
    return response;
  };

  const unlink = unlinkAuthMethodViaApi(
    "apple",
    createUserBoundAuthTokenProvider(userA, () => currentUser),
  );
  await requestStarted;
  currentUser = userB;
  required(resolveResponse)(
    jsonResponse({
      ok: true,
      profileId: "profile-a",
      linkedMethods: { apple: false, eth: true, sol: false, x: false },
      appleLinked: false,
    }),
  );

  await assert.rejects(
    unlink,
    (error) =>
      error instanceof AuthApiError &&
      error.code === "unauthenticated" &&
      error.message === "authentication-changed",
  );
});

test("session-bound results reject an auth change before caller mutations", async () => {
  /** @type {PromiseWithResolvers<{ ok: boolean }>} */
  const { promise: response, resolve: resolveResponse } =
    Promise.withResolvers();
  const userA = {
    uid: "user-a",
    async getIdToken() {
      return "user-a-token";
    },
  };
  const userB = {
    uid: "user-b",
    async getIdToken() {
      return "user-b-token";
    },
  };
  let currentUser = userA;
  const tokenProvider = createUserBoundAuthTokenProvider(
    userA,
    () => currentUser,
  );
  const connectionUnlink = async () => {
    const result = await response;
    return bindAuthSessionResult(result, tokenProvider.assertCurrentUser);
  };
  let mutations = 0;
  const disconnect = (async () => {
    const result = (await connectionUnlink()).read();
    mutations++;
    return result;
  })();

  required(resolveResponse)({ ok: true });
  queueMicrotask(() => {
    currentUser = userB;
  });

  await assert.rejects(
    disconnect,
    (error) =>
      error instanceof AuthApiError &&
      error.code === "unauthenticated" &&
      error.message === "authentication-changed",
  );
  assert.equal(mutations, 0);
});

test("does not wait for a stalled 401 body cancellation", async () => {
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    if (requests === 1) {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("{}"));
          },
          cancel() {
            return new Promise(() => undefined);
          },
        }),
        { status: 401 },
      );
    }
    return jsonResponse({
      ok: true,
      profileId: null,
      linkedMethods: { apple: false, eth: false, sol: false, x: false },
      appleLinked: false,
    });
  };
  const response = await getLinkedAuthMethodsViaApi(async (refresh) =>
    refresh ? "fresh" : "stale",
  );
  assert.equal(response.profileId, null);
  assert.equal(requests, 2);
});

test("applies the request deadline to session token acquisition", async () => {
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
      getLinkedAuthMethodsViaApi(() => new Promise(() => undefined)),
      (error) =>
        error instanceof AuthApiError &&
        error.code === "unavailable" &&
        error.message === "Auth request timed out.",
    );
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("allows canonical profile synchronization a longer request deadline", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  /** @type {(number | undefined)[]} */
  const delays = [];
  Object.defineProperty(globalThis, "setTimeout", {
    configurable: true,
    writable: true,
    value:
      /** @param {(...args: unknown[]) => void} callback @param {number | undefined} delay @param {...unknown} args */ (
        callback,
        delay,
        ...args
      ) => {
        delays.push(delay);
        return originalSetTimeout(callback, 60_000, ...args);
      },
  });
  globalThis.fetch = async () =>
    jsonResponse({
      ok: true,
      profileId: "profile-1",
      linkedMethods: { apple: false, eth: false, sol: true, x: false },
      appleLinked: false,
    });
  try {
    await getLinkedAuthMethodsViaApi(async () => "token");
    await syncProfileViaApi(async () => "token");
    assert.deepEqual(delays, [15_000, 30_000]);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("maps server errors without retrying writes and preserves details", async () => {
  let fetches = 0;
  let tokenCalls = 0;
  globalThis.fetch = async () => {
    fetches++;
    return jsonResponse(
      {
        ok: false,
        error: "failed-precondition",
        message: "x-auth-disabled",
        details: {
          reason: "method-reuse-cooldown",
          scope: "method",
          method: "x",
          retryAtMs: 0,
          cooldownMs: 86400000,
        },
      },
      409,
    );
  };
  await assert.rejects(
    beginXRedirectAuthViaApi({ intentId: "intent-id" }, async () => {
      tokenCalls++;
      return "token";
    }),
    (error) => {
      assert.ok(error instanceof AuthApiError);
      assert.equal(error.code, "failed-precondition");
      assert.equal(error.message, "x-auth-disabled");
      assert.deepEqual(error.details, {
        reason: "method-reuse-cooldown",
        scope: "method",
        method: "x",
        retryAtMs: 0,
        cooldownMs: 86400000,
      });
      return true;
    },
  );
  assert.equal(fetches, 1);
  assert.equal(tokenCalls, 1);
});

test("rejects malformed, oversized, and transport-failed responses safely", async () => {
  const cases = [
    async () => jsonResponse({ ok: true }),
    async () =>
      new Response("{}", {
        status: 200,
        headers: { "Content-Length": String(8 * 1024 * 1024 + 1) },
      }),
    async () => {
      throw new Error("private-network-detail");
    },
  ];
  for (const fetcher of cases) {
    globalThis.fetch = fetcher;
    await assert.rejects(
      beginAuthIntentViaApi("sol", async () => "token"),
      (error) =>
        error instanceof AuthApiError &&
        error.code === "unavailable" &&
        !error.message.includes("private"),
    );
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
