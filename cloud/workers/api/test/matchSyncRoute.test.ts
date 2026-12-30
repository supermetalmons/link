import { APPLICATION_DATA_SOCKET_PROTOCOL } from "@mons/shared/data-contract";
import { applicationRequest } from "./testEnv.ts";
import { retainedInviteSourceFixture } from "./inviteDocumentFixture.ts";
import { socketTestIdentity } from "./socketTestSession.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  MATCH_SYNC_LEGACY_SOCKET_PROTOCOL,
  MATCH_SYNC_SOCKET_PROTOCOL,
  isReadMatchSyncResponse,
  type MatchSyncSnapshot,
} from "@mons/shared/match-sync";
import { AuthApiFailure } from "../src/authErrors.ts";
import type { InviteAccessRepository } from "../src/gameplayContracts.ts";
import type { InviteMetadataSnapshot } from "@mons/shared/invite-metadata";
import {
  handleMatchSyncRoute,
  type MatchSyncRouteDependencies,
} from "../src/matchSyncRoute.ts";
import { handleRequest } from "../src/router.ts";
import { TELEGRAM_TEST_ENV } from "./testEnv.ts";

const ctx = { waitUntil: (_promise: Promise<unknown>) => undefined };
const token = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJob3N0LWxvZ2luIn0.signature";
const metadata: InviteMetadataSnapshot = {
  inviteId: "invite-one",
  revision: 3,
  hostId: "host-login",
  guestId: "guest-login",
  hostColor: "white",
  hostRematches: { state: "open", indices: [1] },
  guestRematches: { state: "open", indices: [1] },
  automatchStateHint: null,
  eventId: null,
  eventOwned: false,
};

function request({
  socket = false,
  authenticated = false,
  path,
  method = "GET",
  headers = {},
}: {
  socket?: boolean;
  authenticated?: boolean;
  path?: string;
  method?: string;
  headers?: HeadersInit;
} = {}): Request {
  return applicationRequest(
    `https://api.mons.link${path || `/invites/invite-one/matches/invite-one1/${socket ? "socket" : "snapshot"}`}`,
    {
      method,
      headers: {
        Origin: "https://mons.link",
        "CF-Connecting-IP": "192.0.2.1",
        ...(socket
          ? {
              Upgrade: "websocket",
              "Sec-WebSocket-Protocol": `${MATCH_SYNC_SOCKET_PROTOCOL}, ${APPLICATION_DATA_SOCKET_PROTOCOL}${authenticated ? `, bearer.${token}` : ""}`,
            }
          : authenticated
            ? { Authorization: `Bearer ${token}` }
            : {}),
        ...headers,
      },
    },
  );
}

function setup({
  guestId = "guest-login" as string | null,
  passwordProtected = false,
  caller = "host-login",
} = {}) {
  const calls = {
    reads: 0,
    auth: 0,
    existence: 0,
    rates: [] as string[],
    sockets: [] as Request[],
  };
  const rate = (binding: string) => ({
    limit: async ({ key }: { key: string }) => {
      calls.rates.push(`${binding}:${key}`);
      return { success: true };
    },
  });
  const env = {
    ...TELEGRAM_TEST_ENV,
    MATCH_SYNC_RATE_LIMITER: rate("read"),
    REACTION_RATE_LIMITER: rate("connect"),
  } as Env;
  const source = {
    ...metadata,
    guestId,
    ...(passwordProtected ? { password: "private-seed" } : {}),
  };
  const snapshot: MatchSyncSnapshot = {
    inviteId: source.inviteId,
    matchId: "invite-one1",
    revision: 7,
    hostPlayerId: source.hostId,
    guestPlayerId: guestId,
    hostMatch: null,
    guestMatch: null,
  };
  const repository: InviteAccessRepository = {
    readInviteMetadata: async (inviteId) => {
      calls.existence++;
      assert.equal(inviteId, "invite-one");
      const { inviteId: _inviteId, revision: _revision, ...invite } = source;
      return retainedInviteSourceFixture(invite);
    },
    readProfileOwnershipSnapshot: async (query) => ({
      canonicalProfileIdByProfileId: new Map(),
      loginOwnerByUid: new Map(query.loginUids.map((uid) => [uid, null])),
      loginUidsByProfileId: new Map(),
      profileById: new Map(),
    }),
  };
  const identity = socketTestIdentity(caller);
  const dependencies: MatchSyncRouteDependencies = {
    repository,
    room: {
      readMatches: async (inviteId, matchId, options) => {
        calls.reads++;
        assert.equal(inviteId, snapshot.inviteId);
        assert.equal(matchId, snapshot.matchId);
        return {
          status: "ok",
          snapshot,
          ...(options?.checkResult && { unsealed: true as const }),
          metadata: {
            status: "ok",
            snapshot: { ...metadata, guestId },
            passwordProtected,
            automatchOperationIds: {},
          },
        };
      },
      fetch: async (incoming) => {
        calls.sockets.push(incoming);
        return new Response("upgrade");
      },
    },
    verifyIdentity: async (incoming) => {
      calls.auth++;
      assert.equal(incoming.headers.get("Authorization"), `Bearer ${token}`);
      return identity;
    },
    logFailure: () => undefined,
  };
  const handle = (incoming = request()) =>
    handleMatchSyncRoute(incoming, env, ctx, dependencies);
  return {
    env,
    identity,
    dependencies,
    repository,
    source,
    snapshot,
    calls,
    handle,
  };
}

test("match sync routes preflight before identity, rate limits and storage", async () => {
  const state = setup();
  assert.equal(
    (
      await handleRequest(
        request({ method: "OPTIONS" }),
        state.env,
        { matchSync: state.dependencies },
        ctx,
      )
    ).status,
    204,
  );
  assert.deepEqual(state.calls, {
    reads: 0,
    auth: 0,
    existence: 0,
    rates: [],
    sockets: [],
  });
  assert.equal((await state.handle(request({ method: "POST" }))).status, 405);
});

test("paired spectators receive a bounded no-store snapshot without private metadata", async () => {
  const state = setup({ passwordProtected: true });
  const response = await state.handle();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const body = await response.json();
  assert.ok(isReadMatchSyncResponse(body));
  assert.deepEqual(body, { ok: true, snapshot: state.snapshot });
  assert.deepEqual(state.calls.rates, ["read:match-read:spectator:192.0.2.1"]);
  assert.equal(JSON.stringify(body).includes("private-seed"), false);
});

test("only participants requesting a result check receive the room confirmation", async () => {
  const state = setup();
  const path = "/invites/invite-one/matches/invite-one1/snapshot?checkResult=1";
  const plain = { ok: true, snapshot: state.snapshot };
  assert.deepEqual(
    await (await state.handle(request({ authenticated: true }))).json(),
    plain,
  );
  assert.deepEqual(await (await state.handle(request({ path }))).json(), plain);
  assert.deepEqual(
    await (await state.handle(request({ path, authenticated: true }))).json(),
    { ...plain, unsealed: true },
  );
  for (const invalid of [
    path + "0",
    path + "&checkResult=1",
    path.replace("snapshot", "socket"),
  ])
    assert.equal((await state.handle(request({ path: invalid }))).status, 400);
});

test("result checks require the current approved round and players even when the room is behind", async () => {
  const path = "/invites/invite-one/matches/invite-one1/snapshot?checkResult=1";
  const state = setup();
  const read = async () => {
    const response = await state.handle(request({ path, authenticated: true }));
    assert.equal(response.status, 200);
    return response.json();
  };
  const plain = { ok: true, snapshot: state.snapshot };
  state.source.hostRematches = { state: "open", indices: [1, 2] };
  assert.deepEqual(await read(), { ...plain, unsealed: true });
  state.source.guestRematches = { state: "open", indices: [1, 2] };
  assert.deepEqual(await read(), plain);
  state.source.guestRematches = metadata.guestRematches;
  state.source.guestId = "new-guest";
  assert.deepEqual(await read(), plain);
  assert.equal(state.calls.existence, 3);
  assert.equal(state.calls.reads, 3);
});

test("pending invitations preserve participant and spectator access rules", async () => {
  for (const passwordProtected of [false, true]) {
    const state = setup({ guestId: null, passwordProtected });
    assert.equal((await state.handle()).status, 403);
    assert.equal(
      (await state.handle(request({ authenticated: true }))).status,
      200,
    );
    const outsider = setup({
      guestId: null,
      passwordProtected,
      caller: "outsider",
    });
    assert.equal(
      (await outsider.handle(request({ authenticated: true }))).status,
      passwordProtected ? 403 : 200,
    );
  }
});

test("missing, invalid and unregistered canonical invites do not allocate a room", async () => {
  for (const [source, expected] of [
    [null, 404],
    [{ hostId: "invalid/slash" }, 503],
    [
      {
        ...metadata,
        hostRematches: { state: "open", indices: [] },
        guestRematches: "",
      },
      404,
    ],
    [new Error("source-unavailable"), 503],
  ] as const) {
    const state = setup();
    state.repository.readInviteMetadata = async () => {
      if (source instanceof Error) throw source;
      if (source === null) return null;
      const { inviteId: _inviteId, revision: _revision, ...invite } = source;
      return retainedInviteSourceFixture(invite);
    };
    delete state.dependencies.room;
    assert.equal((await state.handle()).status, expected);
    assert.equal(state.calls.reads, 0);
  }
});

test("malformed paths and query credentials are rejected before storage", async () => {
  for (const path of [
    "/invites/invite%2Fone/matches/invite-one1/snapshot",
    "/invites/invite-one/matches/%E0%A4%A/socket",
    "/invites/invite-one/matches/%20invite-one1/snapshot",
    "/invites/invite-one/matches/invite-one1/snapshot?token=secret",
  ]) {
    const state = setup();
    assert.equal((await state.handle(request({ path }))).status, 400);
    assert.equal(state.calls.existence, 0);
  }
});

test("read and connect buckets fail closed before accessing match state", async () => {
  for (const socket of [false, true]) {
    for (const unavailable of [false, true]) {
      const state = setup();
      state.env[socket ? "REACTION_RATE_LIMITER" : "MATCH_SYNC_RATE_LIMITER"] =
        {
          limit: async () => {
            if (unavailable) throw new Error("limiter-unavailable");
            return { success: false };
          },
        };
      const response = await state.handle(request({ socket }));
      assert.equal(response.status, unavailable ? 503 : 429);
      if (!unavailable) assert.equal(response.headers.get("Retry-After"), "60");
      assert.equal(state.calls.existence, 0);
    }
  }
});

test("socket admission forwards verified identity and match revision without its bearer token", async () => {
  const state = setup({ passwordProtected: true });
  const response = await state.handle(
    request({
      socket: true,
      authenticated: true,
      headers: {
        "X-Mons-Session-Id": "untrusted",
        "X-Mons-Session-Expires-At": "9999999999999",
      },
    }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(state.calls.rates, [
    "connect:match-connect:identity:host-login",
  ]);
  const forwarded = state.calls.sockets[0];
  assert.equal(forwarded!.url, "https://reactions.internal/matches/socket");
  assert.equal(
    forwarded!.headers.get("Sec-WebSocket-Protocol"),
    MATCH_SYNC_SOCKET_PROTOCOL,
  );
  assert.equal(forwarded!.headers.get("Authorization"), null);
  assert.equal(forwarded!.headers.get("X-Mons-Match-Invite"), "invite-one");
  assert.equal(forwarded!.headers.get("X-Mons-Match-Match"), "invite-one1");
  assert.equal(forwarded!.headers.get("X-Mons-Match-Revision"), "7");
  assert.equal(forwarded!.headers.get("X-Mons-Match-Actor"), "host-login");
  assert.equal(forwarded!.headers.get("X-Mons-Match-Role"), "host");
  assert.equal(forwarded!.headers.get("X-Mons-Match-Protected"), "1");
  assert.equal(forwarded!.headers.get("X-Mons-Match-Authenticated"), "1");
  assert.equal(forwarded!.headers.get("X-Mons-Session-Id"), state.identity.sid);
  assert.equal(
    forwarded!.headers.get("X-Mons-Session-Expires-At"),
    String(state.identity.authExpiresAtMs),
  );
});

test("same-profile logins use canonical ownership for socket actor admission", async () => {
  const state = setup({ caller: "linked-login" });
  state.repository.readProfileOwnershipSnapshot = async (query) => ({
    canonicalProfileIdByProfileId: new Map(),
    loginOwnerByUid: new Map(
      query.loginUids.map((uid) => [
        uid,
        uid === "guest-login" ? null : { profileId: "profile", revision: 1 },
      ]),
    ),
    loginUidsByProfileId: new Map([
      ["profile", ["host-login", "linked-login"]],
    ]),
    profileById: new Map([
      [
        "profile",
        {
          revision: 1,
          profile: {
            profileId: "profile",
            aura: "none" as const,
            emoji: 1000,
            eth: "",
            sol: "",
            username: "",
            rating: 1500,
          },
        },
      ],
    ]),
  });
  assert.equal(
    (await state.handle(request({ socket: true, authenticated: true }))).status,
    200,
  );
  assert.equal(
    state.calls.sockets[0]!.headers.get("X-Mons-Match-Actor"),
    "host-login",
  );
});

test("socket origin, upgrade and bearer protocol checks precede storage", async () => {
  for (const [headers, status] of [
    [{ Origin: "https://untrusted.example" }, 403],
    [{ Upgrade: "none" }, 426],
    [{ "Sec-WebSocket-Protocol": "wrong" }, 400],
    [
      {
        "Sec-WebSocket-Protocol": `${MATCH_SYNC_SOCKET_PROTOCOL}, bearer.invalid`,
      },
      400,
    ],
  ] as const) {
    const state = setup();
    assert.equal(
      (await state.handle(request({ socket: true, headers }))).status,
      status,
    );
    assert.equal(state.calls.existence, 0);
  }
  const state = setup();
  state.dependencies.verifyIdentity = async () => {
    throw new AuthApiFailure(401, "unauthenticated", "invalid-token");
  };
  assert.equal(
    (await state.handle(request({ socket: true, authenticated: true }))).status,
    401,
  );
});

test("socket admission retries fresh revisions at most twice and cancels conflict bodies", async () => {
  for (const finalStatus of [200, 409]) {
    const state = setup();
    let canceled = 0;
    state.dependencies.room!.fetch = async (incoming) => {
      state.calls.sockets.push(incoming);
      if (state.calls.sockets.length === 2 && finalStatus === 200)
        return new Response("upgrade");
      state.snapshot.revision++;
      return new Response(
        new ReadableStream({
          cancel() {
            canceled++;
          },
        }),
        { status: 409 },
      );
    };
    const response = await state.handle(
      request({ socket: true, authenticated: true }),
    );
    assert.equal(response.status, finalStatus === 200 ? 200 : 503);
    assert.equal(state.calls.auth, 1);
    assert.equal(state.calls.existence, 1);
    assert.deepEqual(state.calls.rates, [
      "connect:match-connect:identity:host-login",
    ]);
    assert.equal(state.calls.reads, 2);
    assert.deepEqual(
      state.calls.sockets.map((value) =>
        value.headers.get("X-Mons-Match-Revision"),
      ),
      ["7", "8"],
    );
    assert.equal(canceled, finalStatus === 200 ? 1 : 2);
  }
});

test("socket admission retry rechecks changed access before another upgrade", async () => {
  const state = setup({ caller: "outsider" });
  const readMatches = state.dependencies.room!.readMatches;
  let privatePending = false;
  state.dependencies.room!.readMatches = async (inviteId, matchId) => {
    const read = await readMatches(inviteId, matchId);
    assert.equal(read.status, "ok");
    return {
      ...read,
      metadata: {
        ...read.metadata,
        snapshot: {
          ...read.metadata.snapshot,
          guestId: privatePending ? null : "guest-login",
        },
        passwordProtected: privatePending,
      },
    };
  };
  state.dependencies.room!.fetch = async (incoming) => {
    state.calls.sockets.push(incoming);
    privatePending = true;
    state.snapshot.guestPlayerId = null;
    state.snapshot.revision++;
    return new Response("changed", { status: 409 });
  };
  const response = await state.handle(
    request({ socket: true, authenticated: true }),
  );
  assert.equal(response.status, 403);
  assert.equal(state.calls.reads, 2);
  assert.equal(state.calls.sockets.length, 1);
});

test("socket admission passes through non-conflict room responses without another read", async () => {
  for (const status of [200, 400, 401, 429, 503]) {
    const state = setup();
    const upstream = new Response("upstream response", {
      status,
      headers: { "Retry-After": "30" },
    });
    state.dependencies.room!.fetch = async () => upstream;
    const response = await state.handle(request({ socket: true }));
    assert.equal(response, upstream);
    assert.equal(response.headers.get("Retry-After"), "30");
    assert.equal(await response.text(), "upstream response");
    assert.equal(state.calls.reads, 1);
  }
});

test("missing, invalid and oversized or mismatched snapshots fail closed", async () => {
  for (const status of ["missing", "invalid"] as const) {
    const state = setup();
    state.dependencies.room!.readMatches = async () => ({ status });
    assert.equal(
      (await state.handle()).status,
      status === "missing" ? 404 : 409,
    );
  }
  for (const mutation of [
    (snapshot: MatchSyncSnapshot) => {
      snapshot.matchId = "another-match";
    },
    (snapshot: MatchSyncSnapshot) => {
      snapshot.hostPlayerId = "another-player";
    },
    (snapshot: MatchSyncSnapshot) => {
      snapshot.inviteId = "x".repeat(2 ** 21);
    },
  ]) {
    const state = setup();
    mutation(state.snapshot);
    state.dependencies.room!.readMatches = async () => ({
      status: "ok",
      snapshot: state.snapshot,
      metadata: {
        status: "ok",
        snapshot: metadata,
        passwordProtected: false,
        automatchOperationIds: {},
      },
    });
    assert.equal((await state.handle()).status, 503);
  }
  const state = setup();
  state.dependencies.room!.readMatches = async () => {
    throw new Error("upstream-unavailable");
  };
  assert.equal((await state.handle()).status, 503);
});

test("match upgrades only accept the legacy protocol during rollout", async () => {
  const { env, calls, handle } = setup();
  const legacy = () =>
    request({
      socket: true,
      headers: {
        "Sec-WebSocket-Protocol": `${MATCH_SYNC_LEGACY_SOCKET_PROTOCOL}, bearer.${token}`,
      },
    });
  env.MOVE_PROTOCOL = "transition";
  assert.equal((await handle(legacy())).status, 200);
  assert.equal(
    calls.sockets[0]!.headers.get("Sec-WebSocket-Protocol"),
    MATCH_SYNC_LEGACY_SOCKET_PROTOCOL,
  );
  env.MOVE_PROTOCOL = "v2";
  assert.equal((await handle(legacy())).status, 400);
  assert.equal(calls.sockets.length, 1);
  assert.equal(
    (await handle(request({ socket: true, authenticated: true }))).status,
    200,
  );
});
