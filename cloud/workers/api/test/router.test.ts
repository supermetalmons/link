import { applicationRequest } from "./testEnv.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { collectD1Telemetry } from "../src/d1Telemetry.ts";
import { handleFetch, handleRequest } from "../src/router.ts";
import { TELEGRAM_TEST_ENV } from "./testEnv.ts";

type Overrides = NonNullable<Parameters<typeof handleRequest>[2]>;

const env = new Proxy(TELEGRAM_TEST_ENV, {
  get(_target, property) {
    if (property === "MOVE_PROTOCOL") return "transition";
    if (property === "PROFILE_GAMES_DB")
      return TELEGRAM_TEST_ENV.PROFILE_GAMES_DB;
    return assert.fail(`Unexpected binding: ${String(property)}`);
  },
});

const ctx: ExecutionContext = {
  waitUntil: () => assert.fail("Unexpected background work"),
  passThroughOnException: () => assert.fail("Unexpected exception passthrough"),
  get exports() {
    return assert.fail("Unexpected context exports");
  },
  props: undefined,
  get tracing() {
    return assert.fail("Unexpected tracing");
  },
  abort: () => assert.fail("Unexpected context abort"),
  mapVirtualHost: () => assert.fail("Unexpected virtual host mapping"),
};

const contextRoutes: { path: string; override?: keyof Overrides }[] = [
  { path: "/invites/invite-1/bootstrap", override: "gameBootstrap" },
  { path: "/invites/invite-1/matches/invite-1/live", override: "gameSocket" },
  { path: "/invites/invite-1/matches/match-1/snapshot", override: "matchSync" },
  { path: "/invites/invite-1/wagers", override: "wagers" },
  { path: "/invites/invite-1/metadata", override: "metadata" },
  {
    path: "/invites/invite-1/matches/invite-1/presentation",
    override: "presentation",
  },
  { path: "/invites/invite-1/reactions", override: "reactions" },
  { path: "/events/snapshot" },
  { path: "/events/prizes" },
  { path: "/auth/identity", override: "auth" },
  { path: "/automatch/start", override: "gameplay" },
  { path: "/profiles/lookup", override: "profile" },
  { path: "/events/create" },
  { path: "/events/prizes/withdrawals" },
  { path: "/events/prizes/withdrawals/status" },
  { path: "/mining/rock", override: "mining" },
];

test("retired migration paths are not routed and do not inspect credentials or stores", async () => {
  const unavailableEnv = new Proxy(TELEGRAM_TEST_ENV, {
    get: () =>
      assert.fail("Retired migration route accessed an environment binding"),
  });
  for (const path of [
    "/internal/canonical-migration",
    "/internal/canonical-migration/control",
  ])
    for (const method of ["GET", "POST"])
      assert.equal(
        (
          await handleRequest(
            new Request(`https://api.mons.link${path}`, { method }),
            unavailableEnv,
          )
        ).status,
        404,
      );
});

test("retired cleanup GET and POST return not-found without capabilities, storage, or body access", async () => {
  const unavailableEnv = new Proxy(TELEGRAM_TEST_ENV, {
    get: () =>
      assert.fail("Retired cleanup route accessed an environment binding"),
  });
  for (const method of ["GET", "POST"])
    for (const withRetiredHeaders of [false, true])
      for (const entrypoint of ["request", "fetch"] as const) {
        const input = new Request(
          "https://api.mons.link/internal/canonical-cleanup",
          {
            method,
            ...(withRetiredHeaders
              ? {
                  headers: {
                    "X-Mons-Cleanup-Id": "12345678-1234-4234-8234-123456789abc",
                    "X-Mons-Cleanup-Time": "1800000000",
                    "X-Mons-Cleanup-Signature": "a".repeat(64),
                  },
                }
              : {}),
            ...(method === "POST" ? { body: "unread cleanup command" } : {}),
          },
        );
        const response =
          entrypoint === "fetch"
            ? await handleFetch(input, unavailableEnv, ctx)
            : await handleRequest(input, unavailableEnv, {}, ctx);
        assert.equal(response.status, 404, `${entrypoint} ${method}`);
        assert.deepEqual(await response.json(), {
          ok: false,
          error: "not-found",
        });
        assert.equal(input.bodyUsed, false);
      }
});

function request(path: string, method = "OPTIONS"): Request {
  return applicationRequest(`https://api.mons.link${path}`, {
    method,
    headers: { Origin: "https://mons.link" },
    ...(method === "POST" ? { body: "unread body" } : {}),
  });
}

function overridesFor(expected?: keyof Overrides) {
  const reads: PropertyKey[] = [];
  const overrides = new Proxy<Overrides>(
    {},
    {
      get(_target, property) {
        assert.equal(property, expected);
        reads.push(property);
        return undefined;
      },
      ownKeys() {
        return assert.fail("Unexpected dependency enumeration");
      },
    },
  );
  return { overrides, reads };
}

async function responseValue(response: Response) {
  const headers = new Headers(response.headers);
  headers.delete("Server-Timing");
  return {
    status: response.status,
    headers: [...headers],
    body: await response.text(),
  };
}

test("HTTP admission combines the gate and insert and skips preflight", async () => {
  const calls: number[] = [];
  for (const [path, method, status] of [
    ["/nfts", "OPTIONS", 204],
    ["/release", "GET", 200],
    ["/nfts", "GET", 405],
    ["/nfts", "GET", 405],
  ] as const) {
    const response = await collectD1Telemetry(
      env,
      (measured) => handleFetch(request(path, method), measured, ctx),
      { onComplete: ({ d1 }) => calls.push(d1.calls) },
    );
    assert.equal(response.status, status);
  }
  assert.deepEqual(calls, [0, 1, 2, 2]);
});

test("read handlers cannot write, start background work or invoke other services", async () => {
  const response = await handleRequest(
    request("/auth/identity", "GET"),
    TELEGRAM_TEST_ENV,
    {
      auth: {
        verifyIdentity: async (_, scoped, context) => {
          const denied = /application-read-only-operation/;
          assert.throws(() => context.waitUntil(Promise.resolve()), denied);
          assert.throws(() => scoped.INVITE_REACTIONS, denied);
          assert.throws(() => scoped.AUTH_RECOVERY_QUEUE, denied);
          assert.throws(() => scoped.EVENT_PROGRESS_WORKFLOW, denied);
          assert.throws(
            () =>
              scoped.PROFILE_DB.withSession().prepare("DELETE FROM profiles"),
            denied,
          );
          assert.throws(
            () =>
              scoped.PROFILE_GAMES_DB.batch([
                TELEGRAM_TEST_ENV.PROFILE_GAMES_DB.prepare("DELETE FROM games"),
              ]),
            denied,
          );
          return { uid: "login" };
        },
        readIdentity: async () => ({ ok: true, profile: null }),
      },
    },
    ctx,
  );
  assert.equal(response.status, 200);
});

test("either failed primary check suppresses the read response", async () => {
  for (const failAt of [1, 2]) {
    const constraints: Array<string | undefined> = [];
    let reads = 0;
    const database = TELEGRAM_TEST_ENV.PROFILE_GAMES_DB;
    const response = await handleRequest(
      request("/auth/identity", "GET"),
      {
        ...TELEGRAM_TEST_ENV,
        PROFILE_GAMES_DB: {
          ...database,
          withSession(constraint) {
            constraints.push(constraint);
            if (constraints.length === failAt)
              throw new Error("D1 unavailable");
            return database.withSession();
          },
        },
      },
      {
        auth: {
          verifyIdentity: async () => ({ uid: "login" }),
          readIdentity: async () => {
            reads++;
            return { ok: true, profile: null };
          },
        },
      },
      ctx,
    );
    assert.equal(reads, failAt - 1);
    assert.deepEqual(constraints, Array(failAt).fill("first-primary"));
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("X-Mons-Data-Status"), "maintenance");
    assert.deepEqual(await response.json(), {
      ok: false,
      error: "maintenance",
      dataEpoch: 1,
    });
  }
});

test("missing context rejects each protected route before method, origin, body, or dependencies", async () => {
  const { overrides, reads } = overridesFor();
  for (const { path } of contextRoutes) {
    for (const method of ["OPTIONS", "POST"]) {
      const input = request(path, method);
      input.headers.set("Origin", "https://untrusted.invalid");
      const response = await handleRequest(input, env, overrides);
      assert.equal(response.status, 503, `${method} ${path}`);
      assert.deepEqual(await response.json(), {
        ok: false,
        error: "unavailable",
      });
      assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      assert.equal(input.bodyUsed, false);
    }
  }
  assert.deepEqual(reads, []);
});

test("ordinary preflights share dispatch and access only their selected dependency", async () => {
  for (const { path, override } of [
    ...contextRoutes,
    { path: "/auth/session/anonymous", override: "session" as const },
    { path: "/nfts" },
  ]) {
    const { overrides, reads } = overridesFor(override);
    const response = await handleRequest(request(path), env, overrides, ctx);
    assert.equal(response.status, 204, path);
    assert.equal(
      response.headers.get("Access-Control-Allow-Origin"),
      path === "/nfts" ? "*" : "https://mons.link",
      path,
    );
    assert.deepEqual(reads, override ? [override] : [], path);
    assert.deepEqual(
      await responseValue(await handleFetch(request(path), env, ctx)),
      await responseValue(response),
      path,
    );
  }
});

test("sessions, X callbacks, and NFT methods remain usable without context", async () => {
  for (const [path, method, status] of [
    ["/auth/session/anonymous", "OPTIONS", 204],
    ["/auth/x/callback", "GET", 400],
    ["/auth/x/callback", "OPTIONS", 405],
    ["/nfts?ignored=1", "OPTIONS", 204],
    ["/nfts", "GET", 405],
  ] as const) {
    const response = await handleRequest(request(path, method), env);
    assert.equal(response.status, status, `${method} ${path}`);
  }
});

test("snapshot and Telegram routes retain their fetch-only methods and headers", async () => {
  for (const path of [
    "/matches/snapshot",
    "/matches/history",
    "/matches/scores",
    "/internal/telegram/command",
  ]) {
    const snapshot = path.startsWith("/matches/");
    for (const method of ["OPTIONS", "GET", "POST"]) {
      const input = request(path, method);
      const ordinary = await handleRequest(input, env);
      assert.equal(ordinary.status, 404, `${method} ${path}`);
      assert.deepEqual(await ordinary.json(), {
        ok: false,
        error: "not-found",
      });
      assert.equal(input.bodyUsed, false);
      if (!snapshot && method === "POST") continue;
      const response = await handleFetch(input, env, ctx);
      assert.equal(
        response.status,
        snapshot
          ? method === "OPTIONS"
            ? 204
            : method === "GET"
              ? 400
              : 405
          : 405,
        `${method} ${path}`,
      );
      assert.equal(
        response.headers.get("Access-Control-Allow-Origin"),
        snapshot ? "*" : null,
      );
      assert.equal(
        response.headers.get("Access-Control-Allow-Methods"),
        snapshot ? "GET, OPTIONS" : null,
      );
      assert.equal(
        response.headers.get("Allow"),
        snapshot && method === "POST" ? "GET, OPTIONS" : null,
      );
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      assert.equal(input.bodyUsed, false);
    }
  }
});

test("nearby unknown and retired paths stay inert through both entrypoints", async () => {
  const { overrides, reads } = overridesFor();
  const unavailableEnv = new Proxy(TELEGRAM_TEST_ENV, {
    get: () => assert.fail("Unknown route accessed an environment binding"),
  });
  for (const path of [
    "/nfts/",
    "/NFTS",
    "/auth/x/callback/",
    "/matches/snapshot/",
    "/matches/scores/",
    "/invites/invite-1/metadata/",
    "/invites/invite-1/matches/match-1/unknown",
    "/internal/telegram/delivery",
    "/internal/telegram/command/status",
    "/internal/telegram/event-prize-announcement",
    "/internal/d1-migration",
    "/auth/profile-claim/sync",
  ]) {
    for (const method of ["OPTIONS", "GET", "POST"]) {
      const input = request(path, method);
      const response = await handleRequest(
        input,
        unavailableEnv,
        overrides,
        ctx,
      );
      assert.equal(response.status, 404, `${method} ${path}`);
      assert.deepEqual(
        await responseValue(await handleFetch(input, unavailableEnv, ctx)),
        await responseValue(response),
      );
      assert.equal(input.bodyUsed, false);
    }
  }
  assert.deepEqual(reads, []);
});

test("matched invite paths preserve leaf validation of encoded identities and queries", async () => {
  for (const path of [
    "/invites/%ZZ/metadata",
    "/invites/%2F/metadata",
    "/invites/invite-1/metadata?unexpected=1",
  ]) {
    for (const response of [
      await handleRequest(request(path), env, {}, ctx),
      await handleFetch(request(path), env, ctx),
    ]) {
      assert.equal(response.status, 400, path);
      assert.deepEqual(await response.json(), {
        ok: false,
        error: "invalid-argument",
        message: "invalid-invite-id",
      });
    }
  }
});

test("strict games require an upgrade before reading a board, starting a match or acting on a timer", async () => {
  const strict: Env = { ...TELEGRAM_TEST_ENV, MOVE_PROTOCOL: "v2" };
  for (const path of [
    "/matches/snapshot",
    "/matches/history",
    "/matches/scores",
    "/invites/role/read",
    "/invites/game/matches/game/snapshot",
    "/invites/game/bootstrap",
    "/matches/timer/claim",
    "/matches/surrender",
    "/rematches/propose",
    "/invites/join",
    "/automatch/start",
  ]) {
    const get =
      path.endsWith("snapshot") ||
      path.endsWith("bootstrap") ||
      path === "/matches/history" ||
      path === "/matches/scores";
    const incoming = request(path, get ? "GET" : "POST");
    const old = await handleFetch(incoming, strict, ctx);
    assert.equal(old.status, 426, path);
    assert.equal(incoming.bodyUsed, false);
    assert.equal(old.headers.get("X-Mons-Data-Status"), "update-required");
    assert.equal(
      old.headers.get("Access-Control-Allow-Origin"),
      "https://mons.link",
    );
    assert.equal(
      (await handleFetch(request(path), strict, ctx)).status,
      204,
      path,
    );
  }
});
