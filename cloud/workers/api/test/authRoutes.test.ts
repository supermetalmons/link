import { authIntentFixture } from "./authStateFixture.ts";
import { applicationRequest } from "./testEnv.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { AuthApiFailure } from "../src/authErrors.ts";
import { matchApiPath } from "../src/apiRoutes.ts";
import {
  AuthProfileRepositoryFailure,
  type AuthProfileRepository,
} from "../src/authProfileRepository.ts";
import { handleAuthRoute } from "../src/authRoutes.ts";
import { handleRequest } from "../src/router.ts";
import type {
  AuthIntentDocument,
  AuthIntentRecord,
  AuthStateRepository,
  XRedirectFlowDocument,
} from "../src/authStateD1.ts";
import { AuthStateFailure } from "../src/authStateD1.ts";
import { TELEGRAM_TEST_ENV, withProfileControl } from "./testEnv.ts";

const ctx = {
  waitUntil: () => undefined,
};
const X_INTENT_ID = "abcdefghijklmnopqrstuvwx";
const PREVIEW_ORIGIN = "https://8bdf84df-mons-link.lil-org.workers.dev";

const env = {
  ...TELEGRAM_TEST_ENV,
  AUTH_RATE_LIMITER: { limit: async () => ({ success: true }) },
  HELIUS_RPC_API_KEY: "test-helius-key",
  NFT_RATE_LIMITER: { limit: async () => ({ success: true }) },
  X_CLIENT_ID: "x-client-id",
  X_CLIENT_SECRET: "x-client-secret",
} as Env;

function request(
  path: string,
  method: string,
  body?: unknown,
  origin = "https://mons.link",
) {
  return applicationRequest(`https://api.mons.link${path}`, {
    method,
    headers: {
      ...(origin ? { Origin: origin } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function repository(
  overrides: Partial<AuthProfileRepository> = {},
): AuthProfileRepository {
  return {
    getLinkedAuthMethods: async () => ({
      ok: true,
      profileId: null,
      linkedMethods: { apple: false, eth: false, sol: false, x: false },
      appleLinked: false,
    }),
    ...overrides,
  };
}

function stateRepository(
  overrides: Partial<AuthStateRepository> = {},
): AuthStateRepository {
  return {
    consumeAuthIntent: async () => true,
    createAuthIntent: async () => "created",
    createXFlow: async () => "created",
    getAuthIntent: async () => intent(),
    getXFlow: async () => null,
    updateXFlow: async () => 2,
    ...overrides,
  };
}

function intent(overrides: Partial<AuthIntentRecord> = {}): AuthIntentRecord {
  return authIntentFixture({ intentId: X_INTENT_ID, ...overrides });
}

const verifyIdentity = async () => ({
  idToken: "session-token",
  uid: "login-uid",
});

function responseJson(response: Response): Promise<Record<string, unknown>> {
  return response.json() as Promise<Record<string, unknown>>;
}

function deterministicBytes(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, index) => index + 1);
}

test("preserves the profile repository failure contract", () => {
  assert.equal(
    new AuthProfileRepositoryFailure().message,
    "profile-repository-unavailable",
  );
});

test("auth routes apply exact origin-aware preflight policy", async () => {
  const preflight = await handleAuthRoute(
    request("/auth/intents", "OPTIONS"),
    env,
    ctx,
  );
  assert.equal(preflight.status, 204);
  assert.equal(
    preflight.headers.get("Access-Control-Allow-Origin"),
    "https://mons.link",
  );
  assert.equal(
    preflight.headers.get("Access-Control-Allow-Headers"),
    "Authorization, Content-Type, X-Mons-Data-Epoch",
  );
  assert.equal(preflight.headers.get("Vary"), "Origin");
  assert.equal(preflight.headers.get("Cache-Control"), "no-store");
  assert.equal(preflight.headers.get("Server-Timing"), null);
  assert.equal(preflight.headers.get("Timing-Allow-Origin"), null);
  assert.equal(preflight.headers.get("Access-Control-Expose-Headers"), null);

  const rejected = await handleAuthRoute(
    request("/auth/intents", "OPTIONS", undefined, "https://attacker.invalid"),
    env,
    ctx,
  );
  assert.equal(rejected.status, 403);
  assert.equal(rejected.headers.get("Access-Control-Allow-Origin"), null);
  assert.equal(rejected.headers.get("Timing-Allow-Origin"), null);
  assert.match(rejected.headers.get("Server-Timing") || "", /^total;dur=/);
  assert.deepEqual(await responseJson(rejected), {
    ok: false,
    error: "permission-denied",
    message: "origin-not-allowed",
  });

  const preview = await handleAuthRoute(
    request("/auth/intents", "OPTIONS", undefined, PREVIEW_ORIGIN),
    env,
    ctx,
  );
  assert.equal(preview.status, 204);
  assert.equal(
    preview.headers.get("Access-Control-Allow-Origin"),
    PREVIEW_ORIGIN,
  );
  for (const origin of [
    "https://8bdf84df-mons-link.attacker.workers.dev",
    `https://user:secret@${new URL(PREVIEW_ORIGIN).host}`,
  ]) {
    const invalidPreview = await handleAuthRoute(
      request("/auth/intents", "OPTIONS", undefined, origin),
      env,
      ctx,
    );
    assert.equal(invalidPreview.status, 403);
  }
});

test("profile revision preflights allow the opt-in header for identity, verification and username edits", async () => {
  for (const path of [
    "/auth/identity",
    "/auth/session/anonymous?bootstrapIdentity=1",
    "/auth/session/refresh?bootstrapIdentity=1&bootstrapInviteId=game-a&bootstrapSelection=current",
    "/auth/methods/apple/verify",
    "/auth/methods/eth/verify",
    "/auth/methods/sol/verify",
    "/auth/x/flows/complete",
    "/profiles/username",
  ]) {
    const preflight = new Request(`https://api.mons.link${path}`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://mons.link",
        "Access-Control-Request-Method":
          path === "/auth/identity" ? "GET" : "POST",
        "Access-Control-Request-Headers":
          "authorization, content-type, x-mons-data-epoch, x-mons-profile-revision",
      },
    });
    const response = await handleRequest(preflight, env, {}, ctx);
    assert.equal(response.status, 204, path);
    assert.equal(
      response.headers.get("Access-Control-Allow-Origin"),
      "https://mons.link",
      path,
    );
    assert.equal(
      response.headers.get("Access-Control-Allow-Headers"),
      "Authorization, Content-Type, X-Mons-Profile-Revision, X-Mons-Data-Epoch",
      path,
    );
  }
});

test("auth routes enforce methods and authentication before repository work", async () => {
  let repositoryCalls = 0;
  const methods = await handleAuthRoute(
    request("/auth/methods", "POST", {}),
    env,
    ctx,
    {
      repository: repository({
        getLinkedAuthMethods: async () => {
          repositoryCalls++;
          throw new Error("unexpected");
        },
      }),
      verifyIdentity,
    },
  );
  assert.equal(methods.status, 405);

  const unauthenticated = await handleAuthRoute(
    request("/auth/methods", "GET"),
    env,
    ctx,
    {
      repository: repository(),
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
  assert.equal(repositoryCalls, 0);
});

test("profile control blocks POST auth work while preserving reads", async () => {
  let repositoryCalls = 0;
  let stateCalls = 0;
  const frozenEnv = withProfileControl(env, "frozen");
  for (const path of [
    "/auth/intents",
    "/auth/methods/apple/verify",
    "/auth/methods/eth/verify",
    "/auth/methods/sol/verify",
    "/auth/methods/unlink",
    "/auth/profile/sync",
    "/auth/x/flows",
    "/auth/x/flows/complete",
  ]) {
    const response = await handleAuthRoute(
      request(path, "POST", {}),
      frozenEnv,
      ctx,
      {
        repository: repository({
          getLinkedAuthMethods: async () => {
            repositoryCalls++;
            throw new Error("unexpected");
          },
        }),
        stateRepository: stateRepository({
          createAuthIntent: async () => {
            stateCalls++;
            return "created";
          },
        }),
        verifyIdentity,
      },
    );
    assert.equal(response.status, 503, path);
    assert.equal(response.headers.get("Retry-After"), "60", path);
    assert.deepEqual(await responseJson(response), {
      ok: false,
      error: "unavailable",
      message: "profile-writes-disabled",
    });
  }
  assert.equal(repositoryCalls, 0);
  assert.equal(stateCalls, 0);

  const methods = await handleAuthRoute(
    request("/auth/methods", "GET"),
    frozenEnv,
    ctx,
    { repository: repository(), verifyIdentity },
  );
  assert.equal(methods.status, 200);
  const preflight = await handleAuthRoute(
    request("/auth/intents", "OPTIONS"),
    frozenEnv,
    ctx,
  );
  assert.equal(preflight.status, 204);
});

test("auth maintenance remains independent from profile control", async () => {
  let stateCalls = 0;
  const response = await handleAuthRoute(
    request("/auth/intents", "POST", { method: "eth" }),
    {
      ...env,
      AUTH_MUTATIONS_DISABLED: "true",
    } as unknown as Env,
    ctx,
    {
      repository: repository(),
      stateRepository: stateRepository({
        createAuthIntent: async () => {
          stateCalls++;
          return "created";
        },
      }),
      verifyIdentity,
    },
  );
  assert.equal(response.status, 409);
  assert.deepEqual(await responseJson(response), {
    ok: false,
    error: "failed-precondition",
    message: "auth-mutations-disabled",
  });
  assert.equal(stateCalls, 0);
});

test("creates exact auth intents for every supported method", async () => {
  const documents: AuthIntentDocument[] = [];
  const keys: string[] = [];
  const rateEnv = {
    ...env,
    AUTH_RATE_LIMITER: {
      limit: async ({ key }: RateLimitOptions) => {
        keys.push(key);
        return { success: true };
      },
    },
  } as Env;
  for (const method of ["eth", "sol", "apple", "x"] as const) {
    const response = await handleAuthRoute(
      request("/auth/intents", "POST", { method }),
      rateEnv,
      ctx,
      {
        now: () => 1_000_000,
        randomBytes: deterministicBytes,
        stateRepository: stateRepository({
          createAuthIntent: async (document) => {
            documents.push(document);
            return "created";
          },
        }),
        verifyIdentity,
      },
    );
    assert.equal(response.status, 200);
    const payload = await responseJson(response);
    assert.equal(payload.ok, true);
    assert.match(String(payload.intentId), /^[A-Za-z0-9_-]{24}$/);
    assert.match(String(payload.state), /^[A-Za-z0-9_-]{24}$/);
    assert.equal(payload.expiresAtMs, 1_300_000);
  }
  assert.deepEqual(keys, [
    "auth-intent:eth:login-uid",
    "auth-intent:sol:login-uid",
    "auth-intent:apple:login-uid",
    "auth-intent:x:login-uid",
  ]);
  assert.equal(documents.length, 4);
  assert.match(documents[0]!.nonce, /^[A-Za-z0-9]{24}$/);
  assert.match(documents[1]!.nonce, /^[A-Za-z0-9_-]{24}$/);
  assert.equal(documents[0]!.consumedAtMs, null);
  assert.equal(documents[0]!.uid, "login-uid");
});

test("validates intent bodies, fails closed, and bounds ID collisions", async () => {
  for (const body of [{}, { method: "unknown" }, { method: "eth", extra: 1 }]) {
    const response = await handleAuthRoute(
      request("/auth/intents", "POST", body),
      env,
      ctx,
      { stateRepository: stateRepository(), verifyIdentity },
    );
    assert.equal(response.status, 400);
  }

  const denied = await handleAuthRoute(
    request("/auth/intents", "POST", { method: "eth" }),
    {
      ...env,
      AUTH_RATE_LIMITER: { limit: async () => ({ success: false }) },
    } as Env,
    ctx,
    { stateRepository: stateRepository(), verifyIdentity },
  );
  assert.equal(denied.status, 429);
  assert.deepEqual(await responseJson(denied), {
    ok: false,
    error: "resource-exhausted",
    message: "Too many auth attempts.",
  });

  const unavailable = await handleAuthRoute(
    request("/auth/intents", "POST", { method: "eth" }),
    {
      ...env,
      AUTH_RATE_LIMITER: {
        limit: async () => {
          throw new Error("binding-private-detail");
        },
      },
    } as Env,
    ctx,
    { stateRepository: stateRepository(), verifyIdentity },
  );
  assert.equal(unavailable.status, 503);
  assert.equal(
    (await responseJson(unavailable)).message,
    "rate-limit-unavailable",
  );

  let attempts = 0;
  const collisions = await handleAuthRoute(
    request("/auth/intents", "POST", { method: "sol" }),
    env,
    ctx,
    {
      randomBytes: deterministicBytes,
      stateRepository: stateRepository({
        createAuthIntent: async () => {
          attempts++;
          return "exists";
        },
      }),
      verifyIdentity,
    },
  );
  assert.equal(collisions.status, 503);
  assert.equal(attempts, 3);
});

test("returns linked methods using the verified UID", async () => {
  const calls: string[] = [];
  const response = await handleAuthRoute(
    request("/auth/methods", "GET"),
    env,
    ctx,
    {
      repository: repository({
        getLinkedAuthMethods: async (uid) => {
          calls.push(uid);
          return {
            ok: true,
            profileId: "profile-1",
            linkedMethods: { apple: true, eth: false, sol: true, x: false },
            appleLinked: true,
          };
        },
      }),
      verifyIdentity,
    },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(calls, ["login-uid"]);
  assert.deepEqual(await responseJson(response), {
    ok: true,
    profileId: "profile-1",
    linkedMethods: { apple: true, eth: false, sol: true, x: false },
    appleLinked: true,
  });
});

for (const syncPath of ["/auth/profile/sync"]) {
  test(`requires authentication and active auth mutations for ${syncPath}`, async () => {
    assert.ok(matchApiPath(syncPath, "auth"));
    let reads = 0;
    const dependencies = {
      repository: repository({
        getLinkedAuthMethods: async () => {
          reads++;
          throw new Error("unexpected-profile-read");
        },
      }),
      verifyIdentity: async () => {
        throw new AuthApiFailure(
          401,
          "unauthenticated",
          "authentication-required",
        );
      },
    };
    const unauthenticated = await handleAuthRoute(
      request(syncPath, "POST", {}),
      env,
      ctx,
      dependencies,
    );
    assert.equal(unauthenticated.status, 401);
    const disabled = await handleAuthRoute(
      request(syncPath, "POST", {}),
      new Proxy(env, {
        get(target, property, receiver) {
          return property === "AUTH_MUTATIONS_DISABLED"
            ? "true"
            : Reflect.get(target, property, receiver);
        },
      }),
      ctx,
      { ...dependencies, verifyIdentity },
    );
    assert.equal(disabled.status, 409);
    assert.equal(
      (await responseJson(disabled)).message,
      "auth-mutations-disabled",
    );
    assert.equal(reads, 0);
  });

  test(`returns nullable canonical ownership through ${syncPath}`, async () => {
    const response = await handleAuthRoute(
      request(syncPath, "POST", {}),
      env,
      ctx,
      {
        repository: repository(),
        profileSync: {
          catchupStore: {
            read: async () => null,
            settleMissing: async () => false,
          },
        },
        verifyIdentity,
      },
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal(
      response.headers.get("Access-Control-Allow-Origin"),
      "https://mons.link",
    );
    assert.deepEqual(await responseJson(response), {
      ok: true,
      profileId: null,
      linkedMethods: { apple: false, eth: false, sol: false, x: false },
      appleLinked: false,
    });
  });

  test(`synchronizes canonical profile state through ${syncPath}`, async () => {
    const calls: string[] = [];
    const response = await handleAuthRoute(
      request(syncPath, "POST", {}),
      env,
      ctx,
      {
        repository: repository({
          getLinkedAuthMethods: async (uid) => {
            calls.push(uid);
            return {
              ok: true,
              profileId: "profile-1",
              linkedMethods: {
                apple: true,
                eth: false,
                sol: true,
                x: false,
              },
              appleLinked: true,
            };
          },
        }),
        profileSync: {
          syncCurrentCallerProfile: async () => ({
            ok: true,
            profileId: "profile-1",
            linkedMethods: {
              apple: true,
              eth: false,
              sol: true,
              x: false,
            },
            appleLinked: true,
          }),
        },
        verifyIdentity,
      },
    );
    assert.equal(response.status, 200);
    assert.deepEqual(calls, ["login-uid", "login-uid"]);
    assert.deepEqual(await responseJson(response), {
      ok: true,
      profileId: "profile-1",
      linkedMethods: { apple: true, eth: false, sol: true, x: false },
      appleLinked: true,
    });

    const rejectedMethod = await handleAuthRoute(
      request(syncPath, "GET"),
      env,
      ctx,
      { repository: repository(), verifyIdentity },
    );
    assert.equal(rejectedMethod.status, 405);
  });

  test(`sanitizes reconciliation failures through ${syncPath}`, async () => {
    const logs: string[] = [];
    const response = await handleAuthRoute(
      request(syncPath, "POST", {}),
      env,
      ctx,
      {
        logFailure: (kind) => logs.push(kind),
        repository: repository({
          getLinkedAuthMethods: async () => ({
            ok: true,
            profileId: "profile-1",
            linkedMethods: { apple: false, eth: false, sol: true, x: false },
            appleLinked: false,
          }),
        }),
        profileSync: {
          syncCurrentCallerProfile: async () => {
            throw new Error("private-auth-response");
          },
        },
        verifyIdentity,
      },
    );
    assert.equal(response.status, 503);
    assert.deepEqual(logs, ["auth-service-unavailable"]);
    assert.deepEqual(await responseJson(response), {
      ok: false,
      error: "unavailable",
      message: "auth-service-unavailable",
    });
  });

  test(`rate limits ${syncPath} before repository work`, async () => {
    const keys: string[] = [];
    let profileReads = 0;
    const response = await handleAuthRoute(
      request(syncPath, "POST", {}),
      {
        ...env,
        AUTH_RATE_LIMITER: {
          limit: async ({ key }: RateLimitOptions) => {
            keys.push(key);
            return { success: false };
          },
        },
      } as Env,
      ctx,
      {
        repository: repository({
          getLinkedAuthMethods: async () => {
            profileReads++;
            return {
              ok: true,
              profileId: null,
              linkedMethods: {
                apple: false,
                eth: false,
                sol: false,
                x: false,
              },
              appleLinked: false,
            };
          },
        }),
        verifyIdentity,
      },
    );
    assert.equal(response.status, 429);
    assert.deepEqual(keys, ["auth-profile-claim:login-uid"]);
    assert.equal(profileReads, 0);
  });
}

test("creates an exact X flow with bounded intent and PKCE state", async () => {
  const created: XRedirectFlowDocument[] = [];
  const rateKeys: string[] = [];
  const response = await handleAuthRoute(
    request("/auth/x/flows", "POST", {
      intentId: X_INTENT_ID,
      consentSource: "settings",
      returnUrl: "https://mons.link/settings?tab=identity",
    }),
    {
      ...env,
      AUTH_RATE_LIMITER: {
        limit: async ({ key }: RateLimitOptions) => {
          rateKeys.push(key);
          return { success: true };
        },
      },
    } as Env,
    ctx,
    {
      now: () => 1_000_000,
      randomBytes: deterministicBytes,
      stateRepository: stateRepository({
        createXFlow: async (document) => {
          created.push(document);
          return "created";
        },
      }),
      verifyIdentity,
    },
  );
  assert.equal(response.status, 200);
  const payload = await responseJson(response);
  assert.match(String(payload.flowId), /^[A-Za-z0-9_-]{24}$/);
  assert.equal(payload.expiresAtMs, 1_600_000);
  const authUrl = new URL(String(payload.authUrl));
  assert.equal(authUrl.origin, "https://x.com");
  assert.equal(authUrl.searchParams.get("client_id"), "x-client-id");
  assert.equal(authUrl.searchParams.get("state"), payload.flowId);
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(created.length, 1);
  assert.equal(
    created[0]!.callbackUri,
    "https://api.mons.link/auth/x/callback",
  );
  assert.equal(created[0]!.consentSource, "settings");
  assert.equal(
    created[0]!.returnUrl,
    "https://mons.link/settings?tab=identity",
  );
  assert.equal(created[0]!.codeVerifier.length, 64);
  assert.equal(created[0]!.codeChallenge.length, 43);
  assert.deepEqual(rateKeys, ["auth-x-flow:login-uid"]);
});

test("keeps only exact account-owned preview X return URLs", async () => {
  for (const [returnUrl, expected] of [
    [
      `${PREVIEW_ORIGIN}/settings?tab=identity`,
      `${PREVIEW_ORIGIN}/settings?tab=identity`,
    ],
    [
      "https://8bdf84df-mons-link.attacker.workers.dev/settings",
      "https://mons.link/",
    ],
    [
      `https://user:secret@${new URL(PREVIEW_ORIGIN).host}/settings`,
      "https://mons.link/",
    ],
  ]) {
    const created: XRedirectFlowDocument[] = [];
    const response = await handleAuthRoute(
      request("/auth/x/flows", "POST", {
        intentId: X_INTENT_ID,
        returnUrl,
      }),
      env,
      ctx,
      {
        now: () => 1_000_000,
        randomBytes: deterministicBytes,
        stateRepository: stateRepository({
          createXFlow: async (document) => {
            created.push(document);
            return "created";
          },
        }),
        verifyIdentity,
      },
    );
    assert.equal(response.status, 200);
    assert.equal(created[0]!.returnUrl, expected);
  }
});

test("rate limits X flow reads and creation", async () => {
  let intentReads = 0;
  const response = await handleAuthRoute(
    request("/auth/x/flows", "POST", { intentId: X_INTENT_ID }),
    {
      ...env,
      AUTH_RATE_LIMITER: { limit: async () => ({ success: false }) },
    } as Env,
    ctx,
    {
      stateRepository: stateRepository({
        getAuthIntent: async () => {
          intentReads++;
          return null;
        },
      }),
      verifyIdentity,
    },
  );
  assert.equal(response.status, 429);
  assert.equal(intentReads, 0);

  let rateCalls = 0;
  const invalid = await handleAuthRoute(
    request("/auth/x/flows", "POST", { intentId: "short" }),
    {
      ...env,
      AUTH_RATE_LIMITER: {
        limit: async () => {
          rateCalls++;
          return { success: true };
        },
      },
    } as Env,
    ctx,
    { stateRepository: stateRepository(), verifyIdentity },
  );
  assert.equal(invalid.status, 400);
  assert.equal(rateCalls, 0);
});

test("rejects missing, foreign, wrong-method, and stale X intents", async () => {
  const cases: Array<{
    testEnv?: Env;
    intent: AuthIntentRecord | null;
    status: number;
  }> = [
    { intent: null, status: 409 },
    {
      intent: intent({ uid: "other-user" }),
      status: 403,
    },
    {
      intent: intent({ method: "eth" }),
      status: 409,
    },
    {
      intent: intent({ status: "consumed", consumedAtMs: 1_000_001 }),
      status: 409,
    },
    {
      intent: intent({ createdAtMs: 900_000, expiresAtMs: 999_999 }),
      status: 409,
    },
  ];
  for (const entry of cases) {
    const response = await handleAuthRoute(
      request("/auth/x/flows", "POST", { intentId: X_INTENT_ID }),
      entry.testEnv || env,
      ctx,
      {
        now: () => 1_000_000,
        stateRepository: stateRepository({
          getAuthIntent: async () => entry.intent,
        }),
        verifyIdentity,
      },
    );
    assert.equal(response.status, entry.status);
  }
});

test("falls back unsafe X return URLs and sanitizes repository failures", async () => {
  const created: XRedirectFlowDocument[] = [];
  const response = await handleAuthRoute(
    request("/auth/x/flows", "POST", {
      intentId: X_INTENT_ID,
      returnUrl: "https://attacker.invalid/steal",
    }),
    env,
    ctx,
    {
      now: () => 1_000_000,
      randomBytes: deterministicBytes,
      stateRepository: stateRepository({
        createXFlow: async (document) => {
          created.push(document);
          return "created";
        },
      }),
      verifyIdentity,
    },
  );
  assert.equal(response.status, 200);
  assert.equal(created[0]!.returnUrl, "https://mons.link/");

  const logs: string[] = [];
  const failed = await handleAuthRoute(
    request("/auth/methods", "GET"),
    env,
    ctx,
    {
      logFailure: (kind) => logs.push(kind),
      repository: repository({
        getLinkedAuthMethods: async () => {
          throw new Error("private-session-token-flow-id");
        },
      }),
      verifyIdentity,
    },
  );
  assert.equal(failed.status, 503);
  assert.deepEqual(logs, ["auth-service-unavailable"]);
  assert.equal(
    JSON.stringify(await responseJson(failed)).includes("private"),
    false,
  );

  const stateLogs: string[] = [];
  const stateFailed = await handleAuthRoute(
    request("/auth/intents", "POST", { method: "x" }),
    env,
    ctx,
    {
      logFailure: (kind) => stateLogs.push(kind),
      stateRepository: stateRepository({
        createAuthIntent: async () => {
          throw new AuthStateFailure({
            cause: new Error("private-binding-session-token"),
          });
        },
      }),
      verifyIdentity,
    },
  );
  assert.equal(stateFailed.status, 503);
  assert.deepEqual(stateLogs, ["auth-state-unavailable"]);
  assert.deepEqual(await responseJson(stateFailed), {
    ok: false,
    error: "unavailable",
    message: "auth-service-unavailable",
  });
});

test("rate limits and dispatches auth mutations after session authentication", async () => {
  const keys: string[] = [];
  const response = await handleAuthRoute(
    request("/auth/methods/unlink", "POST", {
      method: "apple",
      opId: "6ba7b810-9dad-41d1-80b4-00c04fd430c8",
    }),
    {
      ...env,
      AUTH_RATE_LIMITER: {
        limit: async ({ key }: RateLimitOptions) => {
          keys.push(key);
          return { success: true };
        },
      },
    } as Env,
    ctx,
    {
      mutation: {
        identityService: {
          consumeIntent: async () => {
            throw new Error("unexpected");
          },
          readIntent: async () => {
            throw new Error("unexpected");
          },
          prepareVerifiedMethod: async () => {
            throw new Error("unexpected");
          },
          linkVerifiedMethod: async () => {
            throw new Error("unexpected");
          },
          peekVerifyReplay: async () => null,
          refreshCompletedVerifyResult: async () => null,
          syncCurrentCallerProfile: async () => {
            throw new Error("unexpected");
          },
          unlinkMethod: async (uid, method, opId) => {
            assert.equal(uid, "login-uid");
            assert.equal(method, "apple");
            assert.equal(opId, "6ba7b810-9dad-41d1-80b4-00c04fd430c8");
            return {
              ok: true,
              profileId: "profile-1",
              linkedMethods: {
                apple: false,
                eth: true,
                sol: false,
                x: false,
              },
              appleLinked: false,
            };
          },
        },
      },
      repository: repository(),
      verifyIdentity,
    },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(keys, ["auth-mutation:methods:unlink:login-uid"]);
  assert.deepEqual(await responseJson(response), {
    ok: true,
    profileId: "profile-1",
    linkedMethods: { apple: false, eth: true, sol: false, x: false },
    appleLinked: false,
  });
});

test("rejects the retired profile claim alias before authentication or mutation", async () => {
  assert.equal(matchApiPath("/auth/profile-claim/sync", "auth"), undefined);
  const response = await handleRequest(
    applicationRequest("https://api.mons.link/auth/profile-claim/sync", {
      method: "POST",
      body: "{}",
    }),
    env,
    {
      auth: {
        verifyIdentity: async () =>
          assert.fail("retired alias must not authenticate"),
      },
    },
    ctx,
  );
  assert.equal(response.status, 404);
});
