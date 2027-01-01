import { required } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";
import {
  GAME_PROTOCOL_ACCEPT,
  ROUND_SYNC_ACCEPT,
  ROUND_SYNC_HEADER,
  applicationDataHeaders,
} from "@mons/shared/data-contract";
import { MATCH_SYNC_MAX_MESSAGE_BYTES } from "@mons/shared/match-sync";

registerTypeScriptTestHooks();

const {
  createMatchSyncSocketProtocols,
  createGameSocketProtocols,
  getMatchSyncSocketUrl,
  MatchSyncApiError,
  MATCH_SYNC_REQUEST_TIMEOUT_MS,
  readMatchSyncViaApi,
} = await import("../src/services/matchSyncApi.ts");

const originalFetch = globalThis.fetch;
const match = (/** @type {string} */ color, changes = {}) => ({
  schemaVersion: 1,
  version: 2,
  color,
  emojiId: 1,
  aura: "none",
  gameVariant: "Classic",
  fen: "initial",
  status: "active",
  flatMovesString: "",
  timer: { state: "idle" },
  ...changes,
});
const value = (snapshot = {}) => ({
  ok: true,
  snapshot: {
    inviteId: "invite",
    matchId: "invite",
    revision: 1,
    hostPlayerId: "host",
    guestPlayerId: "guest",
    hostMatch: match("white"),
    guestMatch: match("black"),
    ...snapshot,
  },
});
/**
 * @param {unknown} [body]
 * @param {number} [status]
 * @param {HeadersInit} [headers]
 */
const response = (body = value(), status = 200, headers = undefined) =>
  new Response(JSON.stringify(body), {
    status,
    ...(headers === undefined ? {} : { headers }),
  });
/**
 * @template [T=void]
 * @returns {Pick<PromiseWithResolvers<T>, "promise" | "resolve">}
 */
const deferred = () => {
  /** @type {PromiseWithResolvers<T>} */
  const { promise, resolve } = Promise.withResolvers();
  return { promise, resolve };
};
const flush = () => new Promise((resolve) => setImmediate(resolve));
test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("uses match sync and application socket protocols and keeps validated JWTs out of URLs", () => {
  assert.deepEqual(createMatchSyncSocketProtocols("header.payload.signature"), [
    "mons-match-sync-v2",
    "bearer.header.payload.signature",
    "mons-data-v1",
  ]);
  assert.equal(
    getMatchSyncSocketUrl("invite", "invite"),
    "wss://api.mons.link/invites/invite/matches/invite/socket",
  );
  for (const token of [
    "",
    "one.two",
    "secret .payload.sig",
    "secret,.payload.sig",
    "x".repeat(4097),
    null,
  ]) {
    assert.throws(
      () => Reflect.apply(createMatchSyncSocketProtocols, undefined, [token]),
      {
        code: "invalid-match-sync-socket-token",
      },
    );
  }
  assert.throws(() => getMatchSyncSocketUrl("bad/invite", "bad/invite"), {
    code: "invalid-invite",
  });
});

test("only an explicit result check accepts confirmation, with a safe fallback on older APIs", async () => {
  const confirmed = { ...value(), unsealed: true };
  const urls = /** @type {string[]} */ ([]);
  globalThis.fetch = async (input) => {
    urls.push(String(input));
    if (urls.length === 3) return response({}, 400);
    return response(urls.length === 4 ? value() : confirmed);
  };
  const read = (checkResult = false) =>
    readMatchSyncViaApi("invite", "invite", undefined, { checkResult });
  await assert.rejects(read(), { code: "invalid-response" });
  assert.deepEqual(await read(true), confirmed);
  assert.deepEqual(await read(true), value());
  assert.deepEqual(
    urls.map((url) => new URL(url).search),
    ["", "?checkResult=1", "?checkResult=1", ""],
  );
});

test("a blocked result preflight falls back once within the same request and refresh budget", async () => {
  const queries = /** @type {string[]} */ ([]);
  const refreshes = /** @type {boolean[]} */ ([]);
  const signals = new Set();
  globalThis.fetch = async (input, init) => {
    queries.push(new URL(String(input)).search);
    signals.add(init?.signal);
    if (queries.length === 1) throw new TypeError("Failed to fetch");
    return queries.length === 2 ? response({}, 401) : response();
  };
  const result = await readMatchSyncViaApi(
    "invite",
    "invite",
    async (refresh) => {
      refreshes.push(refresh);
      return "token";
    },
    { checkResult: true },
  );
  assert.deepEqual(result, value());
  assert.deepEqual(queries, ["?checkResult=1", "", ""]);
  assert.deepEqual(refreshes, [false, true]);
  assert.equal(signals.size, 1);
});

test("a plain fallback cannot confirm an unsealed result or retry unrelated failures", async () => {
  let calls = 0;
  const read = () =>
    readMatchSyncViaApi("invite", "invite", undefined, { checkResult: true });
  globalThis.fetch = async () => {
    if (++calls === 1) throw new TypeError("Failed to fetch");
    return response({ ...value(), unsealed: true });
  };
  await assert.rejects(read(), { code: "invalid-response" });
  assert.equal(calls, 2);
  globalThis.fetch = async () => {
    calls++;
    return response({}, 429);
  };
  await assert.rejects(read(), { status: 429 });
  assert.equal(calls, 3);
  let lookups = 0;
  await assert.rejects(
    readMatchSyncViaApi(
      "invite",
      "invite",
      async () => {
        lookups++;
        throw new TypeError("lookup failed");
      },
      { checkResult: true },
    ),
    /lookup failed/,
  );
  assert.equal(lookups, 1);
});

test("an expired result check never starts a fallback even before the timeout callback runs", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    now += MATCH_SYNC_REQUEST_TIMEOUT_MS;
    throw new TypeError("Failed to fetch");
  };
  await assert.rejects(
    readMatchSyncViaApi("invite", "invite", undefined, { checkResult: true }),
    { code: "timeout" },
  );
  assert.equal(calls, 1);
});

test("reads a bounded authenticated snapshot and permits public spectator reads", async () => {
  /**
   * @type {Array<{ url: RequestInfo | URL; options: RequestInit | undefined }>}
   */
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return response();
  };
  assert.deepEqual(
    await readMatchSyncViaApi("invite", "invite", async () => "token"),
    value(),
  );
  await readMatchSyncViaApi("invite", "invite");
  for (const { options } of calls)
    assert.equal(
      new Headers(options?.headers).get("Accept"),
      GAME_PROTOCOL_ACCEPT,
    );
  assert.equal(
    required(calls[0]).url,
    "https://api.mons.link/invites/invite/matches/invite/snapshot",
  );
  assert.equal(required(required(calls[0]).options).method, "GET");
  assert.equal(
    new Headers(required(required(calls[0]).options).headers).get(
      "Authorization",
    ),
    "Bearer token",
  );
  assert.equal(required(required(calls[0]).options).cache, "no-store");
  assert.equal(required(required(calls[0]).options).redirect, "error");
  assert.equal(
    new Headers(required(required(calls[1]).options).headers).get(
      "Authorization",
    ),
    null,
  );
});

test("refreshes auth exactly once for 401 and preserves the shared deadline", async () => {
  /** @type {Array<boolean>} */
  const refreshes = [];
  let calls = 0;
  globalThis.fetch = async () =>
    ++calls === 1 ? response({}, 401) : response();
  await readMatchSyncViaApi("invite", "invite", async (refresh) => {
    refreshes.push(refresh);
    return "token";
  });
  assert.deepEqual(refreshes, [false, true]);
  globalThis.fetch = async () => response({}, 401);
  await assert.rejects(
    readMatchSyncViaApi("invite", "invite", async () => "token"),
    { code: "http-401", status: 401 },
  );
});

test("keeps missing, forbidden, unavailable and rate-limit errors distinct and honors Retry-After", async (t) => {
  t.mock.method(Date, "now", () => Date.UTC(2026, 8, 7));
  for (const status of [404, 403, 503, 429]) {
    globalThis.fetch = async () =>
      response({}, status, { "Retry-After": "60" });
    await assert.rejects(readMatchSyncViaApi("invite", "invite"), (error) => {
      assert.ok(error instanceof MatchSyncApiError);
      assert.equal(error.code, `http-${status}`);
      assert.equal(error.status, status);
      assert.equal(error.retryAfterMs, 60_000);
      return true;
    });
  }
  globalThis.fetch = async () =>
    response({}, 503, { "Retry-After": "Mon, 07 Sep 2026 00:01:00 GMT" });
  await assert.rejects(readMatchSyncViaApi("invite", "invite"), {
    retryAfterMs: 60_000,
  });
  globalThis.fetch = async () =>
    response({}, 503, { "Retry-After": "invalid" });
  await assert.rejects(readMatchSyncViaApi("invite", "invite"), {
    retryAfterMs: undefined,
  });
});

test("rejects malformed, foreign or credential-bearing responses", async () => {
  for (const payload of [
    {},
    value({ inviteId: "other" }),
    value({ password: "secret" }),
    value({ matchId: "invite1" }),
    value({ guestPlayerId: null }),
    value({ hostMatch: { ...match("white"), privateField: "secret" } }),
    { ...value(), wagers: {} },
  ]) {
    globalThis.fetch = async () => response(payload);
    await assert.rejects(readMatchSyncViaApi("invite", "invite"), {
      code: "invalid-response",
    });
  }
});

test("bounds declared and streamed payloads and cancels oversized bodies", async () => {
  let canceled = 0;
  for (const headers of [
    { "Content-Length": String(MATCH_SYNC_MAX_MESSAGE_BYTES + 1) },
    {},
  ]) {
    globalThis.fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new Uint8Array(MATCH_SYNC_MAX_MESSAGE_BYTES + 1),
            );
          },
          cancel() {
            canceled++;
          },
        }),
        { headers },
      );
    await assert.rejects(readMatchSyncViaApi("invite", "invite"), {
      code: "invalid-response",
    });
  }
  assert.equal(canceled, 2);
});

test("aborts pending token lookup without a late request", async () => {
  /** @type {Pick<PromiseWithResolvers<string>, "promise" | "resolve">} */
  const token = deferred();
  const controller = new AbortController();
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches++;
    return response();
  };
  const pending = readMatchSyncViaApi("invite", "invite", () => token.promise, {
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(pending, { code: "aborted" });
  token.resolve("old-token");
  await flush();
  assert.equal(fetches, 0);
});

test("one deadline bounds token refresh and rejects late tokens even before delayed timer callbacks", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  /** @type {Pick<PromiseWithResolvers<string>, "promise" | "resolve">} */
  const token = deferred();
  globalThis.fetch = async () => response({}, 401);
  const pending = readMatchSyncViaApi("invite", "invite", (refresh) =>
    refresh ? token.promise : Promise.resolve("old-token"),
  );
  const rejected = assert.rejects(pending, { code: "timeout" });
  await flush();
  t.mock.timers.tick(MATCH_SYNC_REQUEST_TIMEOUT_MS);
  await rejected;
  token.resolve("late-token");
  await flush();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  /** @type {Pick<PromiseWithResolvers<string>, "promise" | "resolve">} */
  const late = deferred();
  const delayed = readMatchSyncViaApi("invite", "invite", () => late.promise);
  now += MATCH_SYNC_REQUEST_TIMEOUT_MS;
  late.resolve("expired-token");
  await assert.rejects(delayed, { code: "timeout" });
});

test("aborts stalled response streams as well as the request", async () => {
  const controller = new AbortController();
  let canceled = false;
  /** @type {AbortSignal | null | undefined} */
  let signal;
  globalThis.fetch = async (_url, options) => {
    signal = required(options).signal;
    return new Response(
      new ReadableStream({
        cancel() {
          canceled = true;
        },
      }),
    );
  };
  const pending = readMatchSyncViaApi("invite", "invite", undefined, {
    signal: controller.signal,
  });
  await flush();
  controller.abort();
  await assert.rejects(pending, { code: "aborted" });
  assert.equal(required(signal).aborted, true);
  assert.equal(canceled, true);
});

test("rejects auth-user replacement and cancels late response bodies", async () => {
  /** @type {Pick<PromiseWithResolvers<Response>, "promise" | "resolve">} */
  const request = deferred();
  let current = true;
  let canceled = false;
  const tokenProvider = Object.assign(async () => "token", {
    assertCurrentUser() {
      if (!current) throw new Error("authentication-changed");
    },
  });
  globalThis.fetch = () => request.promise;
  const pending = readMatchSyncViaApi("invite", "invite", tokenProvider);
  await flush();
  current = false;
  request.resolve(
    new Response(
      new ReadableStream({
        cancel() {
          canceled = true;
        },
      }),
    ),
  );
  await assert.rejects(pending, /authentication-changed/);
  assert.equal(canceled, true);
});

test("public 401 reads stop after one request and cancel unread error bodies", async () => {
  let calls = 0;
  let canceled = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(
      new ReadableStream({
        cancel() {
          canceled++;
          return new Promise(() => {});
        },
      }),
      { status: 401, headers: { "Retry-After": "2" } },
    );
  };
  await assert.rejects(readMatchSyncViaApi("invite", "invite"), (error) => {
    assert.ok(error instanceof MatchSyncApiError);
    assert.equal(error.code, "http-401");
    assert.equal(error.status, 401);
    assert.equal(error.retryAfterMs, 2_000);
    return true;
  });
  assert.equal(calls, 1);
  assert.equal(canceled, 1);
});

test("validates identifiers before abort without starting token lookup or fetch", async () => {
  let tokens = 0;
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches++;
    return response();
  };
  await assert.rejects(
    readMatchSyncViaApi(
      "invite",
      "invite",
      async () => {
        tokens++;
        return "token";
      },
      { signal: AbortSignal.abort() },
    ),
    { name: "MatchSyncApiError", code: "aborted" },
  );
  await assert.rejects(
    readMatchSyncViaApi("bad/invite", "invite", undefined, {
      signal: AbortSignal.abort(),
    }),
    { name: "MatchSyncApiError", code: "invalid-invite" },
  );
  assert.equal(tokens, 0);
  assert.equal(fetches, 0);
});

test("preserves raw token and network failures without retrying", async () => {
  for (const stage of ["token", "fetch"]) {
    const failure = new TypeError(`${stage} unavailable`);
    let tokens = 0;
    let fetches = 0;
    globalThis.fetch = async () => {
      fetches++;
      throw failure;
    };
    await assert.rejects(
      readMatchSyncViaApi("invite", "invite", async () => {
        tokens++;
        if (stage === "token") throw failure;
        return "token";
      }),
      (error) => error === failure,
    );
    assert.equal(tokens, 1);
    assert.equal(fetches, stage === "fetch" ? 1 : 0);
  }
});

test("a negotiated release opts into v3 on round reads and both sockets, retaining v2 writes and rollback reads", async (t) => {
  const { readApplicationRelease } =
    await import("../src/session/applicationDataLifecycle.ts");
  const active = { state: "active", dataEpoch: 1, generation: 1 };
  const rollback = () => readApplicationRelease(async () => response(active));
  t.after(async () => {
    await rollback();
  });
  await readApplicationRelease(async () =>
    response(active, 200, { [ROUND_SYNC_HEADER]: "3" }),
  );
  const token = "header.payload.signature";
  assert.deepEqual(createGameSocketProtocols(token), [
    "mons-game-v3",
    "bearer." + token,
    "mons-data-v1",
  ]);
  assert.equal(createMatchSyncSocketProtocols(token)[0], "mons-match-sync-v3");
  const accept = (/** @type {string} */ path) =>
    applicationDataHeaders(
      undefined,
      new URL(path, "https://api.mons.link"),
      true,
    ).get("Accept");
  for (const path of [
    "/invites/invite/bootstrap?selection=approved",
    "/invites/invite/matches/invite/snapshot?checkResult=1",
    "/auth/session/refresh?bootstrapInviteId=invite",
    "/auth/session/anonymous?bootstrapInviteId=invite",
    "/automatch/start?bootstrap=1",
  ])
    assert.equal(accept(path), ROUND_SYNC_ACCEPT);
  for (const path of [
    "/matches/move",
    "/matches/surrender",
    "/rematches/end",
    "/automatch/start",
    "/matches/history",
  ])
    assert.equal(accept(path), GAME_PROTOCOL_ACCEPT);

  const seat = (/** @type {string} */ color) => {
    const { fen: _fen, flatMovesString: _moves, ...seat } = match(color);
    return seat;
  };
  const wire = value({
    schemaVersion: 3,
    hostMatch: seat("white"),
    guestMatch: seat("black"),
    actions: "a-b|c-z",
    checkpoint: { white: "before", black: "after" },
    result: null,
  });
  /** @type {(string|null)[]} */
  const requested = [];
  globalThis.fetch = async (_input, init) => {
    requested.push(new Headers(init?.headers).get("Accept"));
    return requested.length === 1 ? response(wire) : response();
  };
  const read = () => readMatchSyncViaApi("invite", "invite");
  const round = await read();
  assert.equal(round.snapshot.ordered?.count, 4);
  assert.equal(round.snapshot.hostMatch?.flatMovesString, "a-b");
  assert.equal(round.snapshot.guestMatch?.flatMovesString, "c-z");
  assert.equal(round.snapshot.guestMatch?.fen, "after");
  assert.deepEqual(await read(), value());
  await rollback();
  assert.equal(createGameSocketProtocols(token)[0], "mons-game-v2");
  assert.equal(createMatchSyncSocketProtocols(token)[0], "mons-match-sync-v2");
  assert.deepEqual(await read(), value());
  assert.deepEqual(requested, [
    ROUND_SYNC_ACCEPT,
    ROUND_SYNC_ACCEPT,
    GAME_PROTOCOL_ACCEPT,
  ]);
});
