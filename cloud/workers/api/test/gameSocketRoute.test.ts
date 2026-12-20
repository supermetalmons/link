import assert from "node:assert/strict";
import test from "node:test";
import {
  GAME_SOCKET_PROTOCOL,
  GAME_SOCKET_LEGACY_PROTOCOL,
} from "@mons/shared/game-socket";
import { AuthApiFailure } from "../src/authErrors.ts";
import { GameSessionTransitionFailure } from "../src/gameSessionCodec.ts";
import { assertNoGameSessionResourceTransition } from "../src/gameSessionTransitions.ts";
import type { GameSocketRouteDependencies } from "../src/gameSocketRoute.ts";
import type { InviteAccessRepository } from "../src/gameplayContracts.ts";
import { handleRequest } from "../src/router.ts";
import { inviteDocumentFixture } from "./inviteDocumentFixture.ts";
import { socketTestIdentity } from "./socketTestSession.ts";
import { applicationRequest, TELEGRAM_TEST_ENV } from "./testEnv.ts";

const ctx = { waitUntil: (_promise: Promise<unknown>) => undefined };
const token = "token.socket.one";
const ip = "192.0.2.1";
const path = "/invites/invite%2Bone/matches/invite%2Bone1/live";
const invite = inviteDocumentFixture({
  hostId: "host+login",
  guestId: "guest+login",
  hostRematches: "1",
});

function request(
  headers: Record<string, string> = {},
  target = path,
  method = "GET",
) {
  return applicationRequest(`https://api.mons.link${target}`, {
    method,
    headers: {
      Origin: "https://mons.link",
      "CF-Connecting-IP": ip,
      Upgrade: "websocket",
      "Sec-WebSocket-Protocol": `${GAME_SOCKET_PROTOCOL}, bearer.${token}`,
      ...headers,
    },
  });
}

function setup(uid = invite.hostId, deniedKey = "") {
  const calls = {
    verified: [] as Request[],
    rates: [] as string[],
    invites: [] as string[],
    ownership: 0,
    sockets: [] as Request[],
    failures: 0,
  };
  const env: Env = {
    ...TELEGRAM_TEST_ENV,
    REACTION_RATE_LIMITER: {
      limit: async ({ key }) => {
        calls.rates.push(key);
        return { success: key !== deniedKey };
      },
    },
  };
  const repository: InviteAccessRepository = {
    readInviteMetadata: async (id) => {
      calls.invites.push(id);
      return invite;
    },
    readProfileOwnershipSnapshot: async ({ loginUids }) => {
      calls.ownership++;
      return {
        canonicalProfileIdByProfileId: new Map(),
        loginOwnerByUid: new Map(loginUids.map((uid) => [uid, null])),
        loginUidsByProfileId: new Map(),
        profileById: new Map(),
      };
    },
  };
  const identity = socketTestIdentity(uid);
  const dependencies: GameSocketRouteDependencies = {
    repository,
    verifyIdentity: async (input) => {
      calls.verified.push(input);
      return identity;
    },
    room: {
      fetch: async (input) => {
        calls.sockets.push(input);
        return new Response("upgrade");
      },
    },
    logFailure: () => calls.failures++,
  };
  const handle = (input = request()) =>
    handleRequest(input, env, { gameSocket: dependencies }, ctx);
  return { calls, dependencies, env, repository, identity, handle };
}

function limits(key: string) {
  return [
    `match-connect:${key}`,
    `metadata:connect:${key}`,
    `wagers:connect:${key}`,
    `reactions:connect:${key}`,
  ];
}

test("participant upgrades perform one guarded invite read and forward only trusted room headers", async () => {
  for (const [role, uid] of [
    ["host", invite.hostId],
    ["guest", invite.guestId!],
  ] as const) {
    const { calls, handle, identity } = setup(uid);
    const response = await handle(
      request({
        ...(role === "guest"
          ? {
              "Sec-WebSocket-Protocol": GAME_SOCKET_PROTOCOL,
              Authorization: `Bearer ${token}`,
            }
          : {}),
        "X-Mons-Game-Role": "spectator",
        "X-Mons-Game-Actor": "other",
        "X-Mons-Game-Login": "other",
        "X-Mons-Session-Id": "other",
        Cookie: "foo=bar",
      }),
    );
    assert.equal(await response.text(), "upgrade");
    assert.equal(calls.verified.length, 1);
    assert.equal(
      calls.verified[0]!.headers.get("Authorization"),
      `Bearer ${token}`,
    );
    assert.deepEqual(calls.invites, ["invite+one"]);
    assert.equal(calls.ownership, 0);
    assert.deepEqual(calls.rates, [
      ...limits(`identity:${uid}`),
      `reactions:connect:participant:${uid}`,
    ]);
    assert.equal(calls.sockets.length, 1);
    const forwarded = calls.sockets[0]!;
    assert.equal(forwarded.url, "https://room.internal/game/socket");
    assert.deepEqual(Object.fromEntries(forwarded.headers), {
      upgrade: "websocket",
      "sec-websocket-protocol": GAME_SOCKET_PROTOCOL,
      "x-mons-game-invite": "invite%2Bone",
      "x-mons-game-match": "invite%2Bone1",
      "x-mons-game-host": "host%2Blogin",
      "x-mons-game-guest": "guest%2Blogin",
      "x-mons-game-role": role,
      "x-mons-game-actor": encodeURIComponent(uid),
      "x-mons-game-login": encodeURIComponent(uid),
      "x-mons-game-ip": ip,
      "x-mons-game-authenticated": "1",
      "x-mons-session-id": identity.sid,
      "x-mons-session-expires-at": String(identity.authExpiresAtMs),
    });
  }
});

test("linked logins share the participant actor and connect limit", async () => {
  const { repository, calls, handle } = setup("linked");
  const profile = {
    profileId: "p",
    aura: "none" as const,
    emoji: 1,
    eth: "",
    sol: "",
    username: "",
    rating: 0,
  };
  repository.readProfileOwnershipSnapshot = async ({ loginUids }) => {
    calls.ownership++;
    return {
      canonicalProfileIdByProfileId: new Map(),
      loginOwnerByUid: new Map(
        loginUids.map((uid) => [
          uid,
          uid === invite.guestId ? null : { profileId: "p", revision: 1 },
        ]),
      ),
      loginUidsByProfileId: new Map([["p", [invite.hostId, "linked"]]]),
      profileById: new Map([["p", { profile, revision: 1 }]]),
    };
  };
  assert.equal((await handle()).status, 200);
  assert.equal(calls.ownership, 1);
  assert.equal(
    calls.sockets[0]!.headers.get("X-Mons-Game-Actor"),
    "host%2Blogin",
  );
  assert.equal(calls.sockets[0]!.headers.get("X-Mons-Game-Login"), "linked");
  assert.deepEqual(calls.rates, [
    ...limits("identity:linked"),
    "reactions:connect:participant:host+login",
  ]);
});

test("paired spectators share IP limits, never acquire an actor, and preserve verified sessions", async () => {
  for (const authenticated of [false, true]) {
    const { calls, handle, identity } = setup("viewer");
    const response = await handle(
      request(
        {
          ...(authenticated
            ? {}
            : { "Sec-WebSocket-Protocol": GAME_SOCKET_PROTOCOL }),
          "X-Mons-Game-Role": "host",
          "X-Mons-Game-Actor": invite.hostId,
          "X-Mons-Game-Authenticated": "1",
          "X-Mons-Session-Id": "other",
        },
        path.replace("one1", "one"),
      ),
    );
    assert.equal(response.status, 200);
    assert.equal(calls.verified.length, Number(authenticated));
    assert.equal(calls.ownership, Number(authenticated));
    assert.deepEqual(calls.rates, [
      ...(authenticated ? limits("identity:viewer") : []),
      ...limits(`spectator:${ip}`),
    ]);
    const headers = calls.sockets[0]!.headers;
    assert.equal(headers.get("X-Mons-Game-Role"), "spectator");
    assert.equal(headers.has("X-Mons-Game-Actor"), false);
    assert.equal(headers.has("X-Mons-Game-Login"), false);
    assert.equal(
      headers.get("X-Mons-Game-Authenticated"),
      authenticated ? "1" : "0",
    );
    assert.equal(
      headers.get("X-Mons-Session-Id"),
      authenticated ? identity.sid : null,
    );
  }
});

test("invalid handshake, credentials or target fail before authentication or storage", async () => {
  const { calls, handle } = setup();
  const stale = request();
  stale.headers.set(
    "Sec-WebSocket-Protocol",
    `${GAME_SOCKET_PROTOCOL}, mons-data-v0`,
  );
  for (const [input, status] of [
    [request({}, path, "POST"), 405],
    [request({ Origin: "" }), 403],
    [request({ Origin: "https://other.invalid" }), 403],
    [request({ Upgrade: "" }), 426],
    [request({ "CF-Connecting-IP": "x".repeat(65) }), 400],
    [stale, 426],
    [request({ "Sec-WebSocket-Protocol": "unknown" }), 400],
    [
      request({
        "Sec-WebSocket-Protocol": `${GAME_SOCKET_PROTOCOL}, bearer.invalid`,
      }),
      400,
    ],
    [request({ Authorization: "Bearer other.socket.token" }), 400],
    [request({}, `${path}?token=invalid`), 400],
    [request({}, path.replace("one1", "other")), 400],
    [request({}, path.replace("one1", "%2F")), 400],
    [request({}, path.replace("one1", "%zz")), 400],
  ] as const) {
    assert.equal((await handle(input)).status, status, input.url);
  }
  assert.deepEqual(calls.verified, []);
  assert.deepEqual(calls.rates, []);
  assert.deepEqual(calls.invites, []);
  assert.deepEqual(calls.sockets, []);
});

test("a rejected session never falls back to public admission", async () => {
  const { calls, dependencies, handle } = setup();
  dependencies.verifyIdentity = async () => {
    throw new AuthApiFailure(401, "unauthenticated", "invalid-session");
  };
  assert.equal((await handle()).status, 401);
  assert.deepEqual(calls.invites, []);
  assert.deepEqual(calls.sockets, []);
});

test("missing, invalid, unpaired and unregistered games never allocate a room", async () => {
  const { calls, repository, handle } = setup();
  assert.equal(
    (await handle(request({}, path.replace("one1", "one2")))).status,
    404,
  );
  repository.readInviteMetadata = async () => null;
  assert.equal((await handle()).status, 404);
  repository.readInviteMetadata = async () => ({ ...invite, hostId: " " });
  assert.equal((await handle()).status, 409);
  repository.readInviteMetadata = async () =>
    inviteDocumentFixture({ hostId: invite.hostId });
  assert.equal((await handle()).status, 403);
  assert.equal(
    (await handle(request({ "Sec-WebSocket-Protocol": GAME_SOCKET_PROTOCOL })))
      .status,
    403,
  );
  assert.equal(calls.ownership, 0);
  assert.deepEqual(calls.sockets, []);
});

test("all legacy connect limits apply before upgrade and return a retry delay", async () => {
  for (const key of [
    ...limits("identity:host+login"),
    ...limits(`spectator:${ip}`),
    "reactions:connect:participant:host+login",
  ]) {
    const { calls, handle } = setup(invite.hostId, key);
    const response = await handle(
      key.includes(":spectator:")
        ? request({ "Sec-WebSocket-Protocol": GAME_SOCKET_PROTOCOL })
        : request(),
    );
    assert.equal(response.status, 429, key);
    assert.equal(response.headers.get("Retry-After"), "60");
    assert.equal(calls.invites.length, Number(key.includes(":participant:")));
    assert.deepEqual(calls.sockets, []);
  }
});

test("rate limit and ownership errors cannot downgrade to public admission", async () => {
  const { calls, env, repository, handle } = setup("viewer");
  repository.readProfileOwnershipSnapshot = async () => {
    throw new Error("ownership unavailable");
  };
  assert.equal((await handle()).status, 503);
  env.REACTION_RATE_LIMITER = {
    limit: async () => {
      throw new Error("rate limit unavailable");
    },
  };
  assert.equal((await handle()).status, 503);
  assert.deepEqual(calls.invites, ["invite+one"]);
  assert.deepEqual(calls.sockets, []);
});

test("only a pending game transition suppresses the invite read failure log", async () => {
  const { calls, handle, repository } = setup();
  repository.readInviteMetadata = async () => {
    assertNoGameSessionResourceTransition({ status: "pending" });
    return invite;
  };
  const response = await handle();
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    ok: false,
    error: "unavailable",
    message: "game-socket-unavailable",
  });
  assert.equal(calls.failures, 0);

  for (const error of [
    new GameSessionTransitionFailure("manual-review-required"),
    new Error("game-session-transition-resource-pending"),
  ]) {
    repository.readInviteMetadata = async () => {
      throw error;
    };
    assert.equal((await handle()).status, 503);
  }
  assert.equal(calls.failures, 2);
  assert.deepEqual(calls.sockets, []);
});

test("storage failures close admission and room conflicts are never retried", async () => {
  const { calls, dependencies, handle, repository } = setup();
  dependencies.room = {
    fetch: async (input) => {
      calls.sockets.push(input);
      return new Response(null, { status: 409 });
    },
  };
  assert.equal((await handle()).status, 409);
  repository.readInviteMetadata = async () => {
    throw new Error("unavailable");
  };
  assert.equal((await handle()).status, 503);
  assert.equal(calls.failures, 1);
  assert.equal(calls.sockets.length, 1);
});

test("legacy game upgrades are read-only during rollout and rejected before authentication at cutover", async () => {
  const { calls, handle, env } = setup();
  const legacy = () =>
    request({
      "Sec-WebSocket-Protocol": `${GAME_SOCKET_LEGACY_PROTOCOL}, bearer.${token}`,
      "X-Mons-Game-Login": "spoofed",
    });
  env.MOVE_PROTOCOL = "transition";
  assert.equal((await handle(legacy())).status, 200);
  const headers = calls.sockets[0]!.headers;
  assert.equal(
    headers.get("Sec-WebSocket-Protocol"),
    GAME_SOCKET_LEGACY_PROTOCOL,
  );
  assert.equal(headers.has("X-Mons-Game-Login"), false);
  env.MOVE_PROTOCOL = "v2";
  assert.equal((await handle(legacy())).status, 400);
  assert.equal(calls.verified.length, 1);
  assert.equal(calls.sockets.length, 1);
  assert.equal((await handle()).status, 200);
});
