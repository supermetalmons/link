import {
  required,
  canonicalEvent,
  canonicalProfile,
} from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";

registerTypeScriptTestHooks();

const { sessionApi, SessionApiError, SessionNetworkError } =
  await import("../src/services/sessionApi.ts");
const {
  SESSION_BOOTSTRAP_MAX_RESPONSE_BYTES,
  SESSION_BOOTSTRAP_REQUEST_TIMEOUT_MS,
  SESSION_EVENT_BOOTSTRAP_MAX_RESPONSE_BYTES,
  SESSION_IDENTITY_BOOTSTRAP_MAX_RESPONSE_BYTES,
} = await import("@mons/shared/session-bootstrap");
const { eventSnapshotEtag } = await import("@mons/shared/events");
const originalFetch = globalThis.fetch;
const originalDateNow = Date.now;
test.afterEach(() => {
  globalThis.fetch = originalFetch;
  Date.now = originalDateNow;
});

const session = {
  sessionId: "11111111-1111-4111-8111-111111111111",
  refreshSecret: "A".repeat(43),
  revokeSecret: `${"B".repeat(42)}A`,
  uid: null,
};
const response = (
  issuedAt = Math.floor(originalDateNow() / 1000),
  lifetime = 300,
) => ({
  ok: true,
  sessionId: session.sessionId,
  uid: "m".repeat(28),
  accessToken: `header.${Buffer.from(JSON.stringify({ iat: issuedAt, exp: issuedAt + lifetime })).toString("base64url")}.signature`,
  accessExpiresAtMs: (issuedAt + lifetime) * 1000,
});
/** @param {unknown} body */
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

test("session endpoints send exact independent capabilities without ambient cookies", async () => {
  /** @type {{ url: Parameters<typeof fetch>[0], options: RequestInit }[]} */
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options: required(options) });
    return String(url).endsWith("/logout")
      ? new Response(null, { status: 204 })
      : json(response());
  };
  await sessionApi.create(session);
  await sessionApi.refresh({ ...session, uid: "m".repeat(28) });
  await sessionApi.revoke(session);
  assert.deepEqual(
    calls.map((call) => call.url),
    [
      "https://api.mons.link/auth/session/anonymous",
      "https://api.mons.link/auth/session/refresh",
      "https://api.mons.link/auth/session/logout",
    ],
  );
  assert.deepEqual(JSON.parse(String(required(calls[0]).options.body)), {
    sessionId: session.sessionId,
    refreshSecret: session.refreshSecret,
    revokeSecret: session.revokeSecret,
  });
  assert.equal(
    new Headers(required(calls[1]).options.headers).get("Authorization"),
    `Bearer mrs1.${session.sessionId}.${session.refreshSecret}`,
  );
  assert.equal(
    new Headers(required(calls[2]).options.headers).get("Authorization"),
    `Bearer mrv1.${session.sessionId}.${session.revokeSecret}`,
  );
  for (const call of calls) {
    assert.equal(call.options.method, "POST");
    assert.equal(
      new Headers(call.options.headers).has("X-Mons-Profile-Revision"),
      false,
    );
    assert.equal(call.options.credentials, "omit");
    assert.equal(call.options.cache, "no-store");
    assert.equal(call.options.redirect, "error");
  }
});

test("optional bootstrap uses only validated query parameters on session create and refresh", async () => {
  /** @type {NonNullable<Parameters<typeof sessionApi.create>[1]>} */
  const target = { inviteId: "game-a", selection: "approved" };
  const gameBootstrap = { ...target, result: { ok: false, status: 404 } };
  /** @type {{ url: Parameters<typeof fetch>[0], options: RequestInit }[]} */
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options: required(options) });
    return json({ ...response(), gameBootstrap });
  };
  for (const operation of [sessionApi.create, sessionApi.refresh]) {
    const result = await operation(session, target);
    assert.deepEqual(result.gameBootstrap, gameBootstrap);
    assert.equal(result.uid, response().uid);
  }
  for (const call of calls) {
    const url = new URL(String(call.url));
    assert.equal(
      new Headers(call.options.headers).has("X-Mons-Profile-Revision"),
      false,
    );
    assert.equal(
      url.search,
      "?bootstrapInviteId=game-a&bootstrapSelection=approved",
    );
    assert.equal(url.href.includes(session.refreshSecret), false);
    assert.equal(url.href.includes(session.revokeSecret), false);
  }
  assert.deepEqual(JSON.parse(String(required(calls[0]).options.body)), {
    sessionId: session.sessionId,
    refreshSecret: session.refreshSecret,
    revokeSecret: session.revokeSecret,
  });
  assert.equal(required(calls[1]).options.body, undefined);
  assert.equal(
    new Headers(required(calls[1]).options.headers).get("Content-Type"),
    null,
  );
  await assert.rejects(
    sessionApi.create(session, { ...target, inviteId: "bad/invite" }),
    { code: "unavailable" },
  );
  assert.equal(calls.length, 2);
});

test("missing or malformed optional games preserve valid tokens while legacy validation stays strict", async () => {
  /** @type {NonNullable<Parameters<typeof sessionApi.create>[1]>} */
  const target = { inviteId: "game-a", selection: "current" };
  for (const gameBootstrap of [
    undefined,
    null,
    {},
    { ...target, result: { ok: false, status: 401 } },
    { ...target, inviteId: "foreign", result: { ok: false, status: 404 } },
    { ...target, selection: "approved", result: { ok: false, status: 404 } },
    { ...target, result: { ok: false, status: 404, secret: "private" } },
  ]) {
    globalThis.fetch = async () =>
      json({
        ...response(),
        ...(gameBootstrap === undefined ? {} : { gameBootstrap }),
      });
    const result = await sessionApi.refresh(session, target);
    assert.equal(result.gameBootstrap, undefined);
    assert.equal(result.uid, response().uid);
  }
  globalThis.fetch = async () =>
    json({
      ...response(),
      gameBootstrap: { ...target, result: { ok: false, status: 404 } },
    });
  await assert.rejects(sessionApi.refresh(session), { code: "unavailable" });
  globalThis.fetch = async () =>
    json({ ...response(), secret: "private", gameBootstrap: null });
  await assert.rejects(sessionApi.refresh(session, target), {
    code: "unavailable",
  });
});

const eventSeed = (eventId = "event-a") => ({
  snapshot: {
    ok: true,
    eventId,
    revision: 1,
    event: canonicalEvent({ eventId }),
    prizeSelections: {},
  },
  etag: eventSnapshotEtag(eventId, 1),
  bookmark: "mons-d1-v1:11111111-1111-4111-8111-111111111111:bookmark-1",
});

test("event-only bootstrap keeps session capabilities out of its query and validates its seed", async () => {
  const target = { eventId: "event-a" };
  const eventBootstrap = { ...target, result: eventSeed() };
  /** @type {{ url: Parameters<typeof fetch>[0], options: RequestInit }[]} */
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options: required(options) });
    return json({ ...response(), eventBootstrap });
  };
  for (const operation of [sessionApi.create, sessionApi.refresh]) {
    const result = await operation(session, target);
    assert.deepEqual(result.eventBootstrap, eventBootstrap);
    assert.equal(result.gameBootstrap, undefined);
    assert.equal(result.uid, response().uid);
  }
  for (const { url } of calls)
    assert.equal(new URL(String(url)).search, "?bootstrapEventId=event-a");
  assert.deepEqual(JSON.parse(String(required(calls[0]).options.body)), {
    sessionId: session.sessionId,
    refreshSecret: session.refreshSecret,
    revokeSecret: session.revokeSecret,
  });
  for (const invalid of [
    { eventId: "bad/event" },
    { ...target, inviteId: "game-a", selection: "current" },
  ])
    await assert.rejects(sessionApi.create(session, invalid), {
      code: "unavailable",
    });
  assert.equal(calls.length, 2);
});

test("event enrichment failures and malformed optional data preserve the session token", async () => {
  const target = { eventId: "event-a" };
  for (const eventBootstrap of [
    undefined,
    null,
    {},
    { eventId: "other", result: eventSeed("other") },
    { ...target, result: { ...eventSeed(), etag: "wrong" } },
    { ...target, result: { ...eventSeed(), bookmark: "unscoped" } },
  ]) {
    globalThis.fetch = async () =>
      json({
        ...response(),
        ...(eventBootstrap === undefined ? {} : { eventBootstrap }),
      });
    const result = await sessionApi.refresh(session, target);
    assert.equal(result.eventBootstrap, undefined);
    assert.equal(result.uid, response().uid);
  }
  const eventBootstrap = { ...target, result: { ok: false, status: 503 } };
  globalThis.fetch = async () => json({ ...response(), eventBootstrap });
  assert.deepEqual(
    (await sessionApi.refresh(session, target)).eventBootstrap,
    eventBootstrap,
  );
  await assert.rejects(sessionApi.refresh(session), { code: "unavailable" });
  globalThis.fetch = async () =>
    json({ ...response(), eventBootstrap, gameBootstrap: null });
  await assert.rejects(sessionApi.refresh(session, target), {
    code: "unavailable",
  });
});

test("event bootstrap has a separate bounded response budget", async () => {
  const target = { eventId: "event-a" };
  const seed = eventSeed();
  seed.snapshot.event = canonicalEvent({
    eventId: "event-a",
    status: "active",
    bracketSize: 32,
    participants: Object.fromEntries(
      Array.from({ length: 32 }, (_, index) => [
        `profile-${index}`,
        { displayName: "a".repeat(256), username: "b".repeat(256) },
      ]),
    ),
  });
  assert.ok(JSON.stringify(seed).length > 16_384);
  globalThis.fetch = async () =>
    json({ ...response(), eventBootstrap: { ...target, result: seed } });
  assert.deepEqual(
    required((await sessionApi.refresh(session, target)).eventBootstrap).result,
    seed,
  );
  let canceled = false;
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            new Uint8Array(SESSION_EVENT_BOOTSTRAP_MAX_RESPONSE_BYTES + 1),
          );
        },
        cancel() {
          canceled = true;
        },
      }),
    );
  await assert.rejects(sessionApi.refresh(session, target), {
    code: "unavailable",
  });
  assert.equal(canceled, true);
});

test("combined responses accept a validated game larger than the legacy token response cap", async () => {
  /** @type {NonNullable<Parameters<typeof sessionApi.create>[1]>} */
  const target = { inviteId: "game-a", selection: "current" };
  const match = (/** @type {string} */ color) => ({
    schemaVersion: 1,
    version: 2,
    color,
    emojiId: 1,
    aura: "none",
    gameVariant: "Classic",
    fen: "a".repeat(9000),
    status: "active",
    flatMovesString: "",
    timer: { state: "idle" },
  });
  const result = {
    ok: true,
    schemaVersion: 1,
    hasPendingProposal: false,
    metadata: {
      inviteId: target.inviteId,
      revision: 1,
      hostId: "host",
      guestId: "guest",
      hostColor: "white",
      hostRematches: { state: "open", indices: [] },
      guestRematches: { state: "open", indices: [] },
      automatchStateHint: null,
      eventId: null,
      eventOwned: false,
    },
    viewer: { role: "watch", actorUid: null, automatchOperationId: null },
    match: {
      inviteId: target.inviteId,
      matchId: target.inviteId,
      revision: 1,
      hostPlayerId: "host",
      guestPlayerId: "guest",
      hostMatch: match("white"),
      guestMatch: match("black"),
    },
  };
  const gameBootstrap = { ...target, result };
  const payload = { ...response(), gameBootstrap };
  assert.ok(JSON.stringify(payload).length > 16_384);
  globalThis.fetch = async () => json(payload);
  assert.deepEqual(
    (await sessionApi.refresh(session, target)).gameBootstrap,
    gameBootstrap,
  );
});

test("combined response size is bounded and its single deadline spans network and body", async (t) => {
  /** @type {NonNullable<Parameters<typeof sessionApi.create>[1]>} */
  const target = { inviteId: "game-a", selection: "current" };
  let canceled = 0;
  for (const headers of [
    { "Content-Length": String(SESSION_BOOTSTRAP_MAX_RESPONSE_BYTES + 1) },
    {},
  ]) {
    globalThis.fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new Uint8Array(SESSION_BOOTSTRAP_MAX_RESPONSE_BYTES + 1),
            );
          },
          cancel() {
            canceled++;
          },
        }),
        { headers },
      );
    await assert.rejects(sessionApi.refresh(session, target), {
      code: "unavailable",
    });
  }
  assert.equal(canceled, 2);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  /** @type {PromiseWithResolvers<Response>} */
  const { promise: networkResponse, resolve: resolveNetwork } =
    Promise.withResolvers();
  globalThis.fetch = () => networkResponse;
  const pending = sessionApi.refresh(session, target);
  const rejected = assert.rejects(pending, SessionNetworkError);
  t.mock.timers.tick(20_000);
  required(resolveNetwork)(
    new Response(
      new ReadableStream({
        cancel() {
          canceled++;
        },
      }),
    ),
  );
  await new Promise(setImmediate);
  t.mock.timers.tick(SESSION_BOOTSTRAP_REQUEST_TIMEOUT_MS - 20_000);
  await rejected;
  assert.equal(canceled, 3);
});

test("logout only acknowledges the exact 204 response contract", async () => {
  for (const status of [200, 202]) {
    globalThis.fetch = async () => new Response("unexpected", { status });
    await assert.rejects(
      sessionApi.revoke(session),
      (error) =>
        error instanceof SessionApiError && error.code === "unavailable",
    );
  }
});

test("revocation is distinguished from unavailable service and errors never echo credentials", async () => {
  for (const status of [401, 503]) {
    globalThis.fetch = async () =>
      json({ message: session.refreshSecret }, status);
    await assert.rejects(
      sessionApi.refresh(session),
      (error) =>
        error instanceof SessionApiError &&
        error.code === (status === 401 ? "session-revoked" : "unavailable") &&
        !error.message.includes(session.refreshSecret),
    );
  }
  globalThis.fetch = async () => {
    throw new Error(session.refreshSecret);
  };
  await assert.rejects(
    sessionApi.create(session),
    (error) =>
      error instanceof SessionApiError &&
      error.code === "unavailable" &&
      !error.message.includes(session.refreshSecret),
  );
});

test("session refresh preserves Retry-After without exposing the response body", async () => {
  globalThis.fetch = async () =>
    new Response(session.refreshSecret, {
      status: 429,
      headers: { "Retry-After": "60" },
    });
  await assert.rejects(sessionApi.refresh(session), (error) => {
    assert.ok(error instanceof SessionApiError);
    assert.equal(error.status, 429);
    assert.equal(error.retryAfterMs, 60_000);
    assert.ok(!error.message.includes(session.refreshSecret));
    return true;
  });
});

test("a session body deadline rejects unfinished transfers even with valid JSON", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const body of ['{"ok":', JSON.stringify(response())]) {
    let canceled = false;
    globalThis.fetch = async () =>
      new Response(
        new ReadableStream({
          start(stream) {
            stream.enqueue(new TextEncoder().encode(body));
          },
          cancel() {
            canceled = true;
          },
        }),
      );
    const rejected = assert.rejects(
      sessionApi.refresh(session),
      SessionNetworkError,
    );
    await new Promise(setImmediate);
    t.mock.timers.tick(15_000);
    await rejected;
    assert.equal(canceled, true);
  }
});

test("session refresh distinguishes interrupted transfers from invalid data", async () => {
  const interrupted = new TypeError(session.refreshSecret);
  globalThis.fetch = async () => {
    throw interrupted;
  };
  await assert.rejects(sessionApi.refresh(session), (error) => {
    assert.ok(error instanceof SessionNetworkError);
    assert.equal(error.code, "unavailable");
    assert.ok(!error.message.includes(session.refreshSecret));
    assert.equal(error.cause, undefined);
    return true;
  });
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({ start: (stream) => stream.error(interrupted) }),
    );
  await assert.rejects(sessionApi.refresh(session), SessionNetworkError);
  globalThis.fetch = async () => new Response(new Uint8Array([0xff]));
  await assert.rejects(
    sessionApi.refresh(session),
    (error) =>
      error instanceof SessionApiError &&
      !(error instanceof SessionNetworkError),
  );
});

test("session response validation rejects another session, malformed identities, and oversized bodies", async () => {
  for (const value of [
    { ...response(), sessionId: crypto.randomUUID() },
    { ...response(), uid: "legacy-user" },
    { ...response(), accessToken: "invalid" },
    { ...response(), accessExpiresAtMs: 1 },
    response(Math.floor(originalDateNow() / 1000), 301),
    response(Math.floor(originalDateNow() / 1000), 0),
    { ...response(), extra: "field" },
    { data: "x".repeat(20_000) },
  ]) {
    globalThis.fetch = async () => json(value);
    await assert.rejects(
      sessionApi.create(session),
      (error) =>
        error instanceof SessionApiError && error.code === "unavailable",
    );
  }
});

test("creation and refresh use conservative request-relative deadlines with either client clock skew", async () => {
  for (const skew of [-600_000, 600_000]) {
    const serverResponse = response();
    Date.now = () => originalDateNow() + skew;
    globalThis.fetch = async () => json(serverResponse);
    for (const operation of [sessionApi.create, sessionApi.refresh]) {
      const before = performance.now();
      const result = await operation(session);
      const after = performance.now();
      assert.equal(result.accessExpiresAtMs, serverResponse.accessExpiresAtMs);
      assert.ok(result.accessDeadlineMs >= before + 299_000);
      assert.ok(result.accessDeadlineMs <= after + 299_000);
      assert.ok(result.accessDeadlineMs - after > 298_000);
    }
  }
});

test("JWT timing claims decode unknown JSON with the existing numeric and lifetime policy", async () => {
  const issuedAt = 1_700_000_000;
  const expiresAt = issuedAt + 300;
  for (const claims of [
    null,
    false,
    7,
    "claims",
    [],
    {},
    { iat: String(issuedAt), exp: expiresAt },
    { iat: issuedAt, exp: String(expiresAt) },
    { iat: issuedAt + 0.5, exp: expiresAt },
    { iat: issuedAt, exp: expiresAt + 0.5 },
    { iat: 0, exp: 300 },
    { iat: issuedAt, exp: issuedAt },
    { iat: issuedAt, exp: issuedAt - 1 },
    { iat: issuedAt, exp: expiresAt + 1 },
    { iat: Number.MAX_SAFE_INTEGER + 1, exp: expiresAt },
    { iat: issuedAt, exp: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    const body = response(issuedAt);
    body.accessToken = `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
    globalThis.fetch = async () => json(body);
    await assert.rejects(sessionApi.refresh(session), { code: "unavailable" });
  }
  const body = response(issuedAt);
  body.accessToken = `header.${Buffer.from(JSON.stringify({ iat: issuedAt, exp: expiresAt, providerSpecific: "retained" })).toString("base64url")}.signature`;
  globalThis.fetch = async () => json(body);
  const before = performance.now();
  const result = await sessionApi.refresh(session);
  assert.equal(result.accessToken, body.accessToken);
  assert.equal(result.accessExpiresAtMs, expiresAt * 1000);
  assert.ok(result.accessDeadlineMs >= before + 299_000);
  assert.ok(result.accessDeadlineMs <= performance.now() + 299_000);
});

test("network and body time consume token lifetime without depending on later wall-clock changes", async (t) => {
  let elapsed = 1000;
  t.mock.method(performance, "now", () => elapsed);
  globalThis.fetch = async () => {
    elapsed += 12_000;
    Date.now = () => originalDateNow() + 600_000;
    return json(response());
  };
  const result = await sessionApi.create(session);
  assert.equal(result.accessDeadlineMs, 300_000);
  assert.equal(result.accessDeadlineMs - performance.now(), 287_000);
});

test("identity opt-in composes with route seeds and preserves strict token parsing", async () => {
  const legacy = canonicalProfile();
  for (const target of /** @type {Parameters<typeof sessionApi.create>[1][]} */ ([
    undefined,
    { inviteId: "game-a", selection: "current" },
    { eventId: "event-a" },
  ])) {
    const route = !target
      ? {}
      : "eventId" in target
        ? { eventBootstrap: { ...target, result: { ok: false, status: 404 } } }
        : { gameBootstrap: { ...target, result: { ok: false, status: 404 } } };
    for (const operation of [sessionApi.create, sessionApi.refresh]) {
      for (const profile of [
        null,
        legacy,
        { ...legacy, profileRevision: 14 },
      ]) {
        const identityBootstrap = { ok: true, profile };
        globalThis.fetch = async (url, options) => {
          assert.equal(
            new URL(String(url)).searchParams.get("bootstrapIdentity"),
            "1",
          );
          const headers = new Headers(required(options).headers);
          assert.equal(headers.get("X-Mons-Profile-Revision"), "1");
          if (target && "inviteId" in target)
            assert.equal(
              headers.get("Accept"),
              "application/json; mons-game=2",
            );
          assert.equal(String(url).includes(session.refreshSecret), false);
          return json({
            ...response(),
            ...route,
            identityBootstrap,
          });
        };
        const result = await operation(session, target, true);
        assert.deepEqual(result.identityBootstrap, identityBootstrap);
        if ("gameBootstrap" in route)
          assert.deepEqual(result.gameBootstrap, route.gameBootstrap);
        if ("eventBootstrap" in route)
          assert.deepEqual(result.eventBootstrap, route.eventBootstrap);
      }
    }
  }
  globalThis.fetch = async () =>
    json({ ...response(), identityBootstrap: { ok: true, profile: null } });
  await assert.rejects(sessionApi.refresh(session), { code: "unavailable" });
  globalThis.fetch = async () =>
    json({ ...response(), identityBootstrap: null, extra: true });
  await assert.rejects(sessionApi.refresh(session, undefined, true), {
    code: "unavailable",
  });
});

test("missing or malformed identity remains absent while explicit repair and outage results are preserved", async () => {
  for (const identityBootstrap of [
    undefined,
    null,
    {},
    { ok: true, profile: { ...canonicalProfile(), profileRevision: -1 } },
    { ok: false, status: 401 },
    { ok: false, status: 409 },
    { ok: false, status: 503 },
  ]) {
    globalThis.fetch = async () =>
      json({
        ...response(),
        ...(identityBootstrap === undefined ? {} : { identityBootstrap }),
      });
    const result = await sessionApi.refresh(session, undefined, true);
    assert.deepEqual(
      result.identityBootstrap,
      identityBootstrap?.status === 409 || identityBootstrap?.status === 503
        ? identityBootstrap
        : undefined,
    );
  }
});

test("a rejected combined identity request fails without downgrading its query", async () => {
  for (const target of [{ eventId: "event-a" }, undefined]) {
    /** @type {URL[]} */
    const calls = [];
    globalThis.fetch = async (url) => {
      calls.push(new URL(String(url)));
      return json({}, 400);
    };
    await assert.rejects(sessionApi.refresh(session, target, true), {
      code: "unavailable",
      status: 400,
    });
    assert.equal(calls.length, 1);
    assert.equal(required(calls[0]).searchParams.get("bootstrapIdentity"), "1");
    if (target)
      assert.equal(
        required(calls[0]).searchParams.get("bootstrapEventId"),
        target.eventId,
      );
  }
});

test("identity response bytes remain bounded separately from the base token", async () => {
  globalThis.fetch = async () =>
    json({ ...response(), identityBootstrap: { padding: "a".repeat(20_000) } });
  const result = await sessionApi.refresh(session, undefined, true);

  assert.equal(result.identityBootstrap, undefined);
  globalThis.fetch = async () =>
    json({
      ...response(),
      identityBootstrap: {
        padding: "a".repeat(
          SESSION_IDENTITY_BOOTSTRAP_MAX_RESPONSE_BYTES + 16_384,
        ),
      },
    });
  await assert.rejects(sessionApi.refresh(session, undefined, true), {
    code: "unavailable",
  });
});

test("identity allowance cannot be borrowed by an oversized route payload", async () => {
  const target = { eventId: "event-a" };
  const seed = eventSeed();
  const oversizedEvent = {
    ...seed.snapshot.event,
    description: "a".repeat(SESSION_EVENT_BOOTSTRAP_MAX_RESPONSE_BYTES),
  };
  seed.snapshot.event = oversizedEvent;
  globalThis.fetch = async () =>
    json({
      ...response(),
      eventBootstrap: { ...target, result: seed },
      identityBootstrap: { ok: true, profile: null },
    });
  await assert.rejects(sessionApi.refresh(session, target, true), {
    code: "unavailable",
  });
});
