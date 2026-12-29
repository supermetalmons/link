const {
  profileEventPrizesPageEtag,
}: typeof import("@mons/shared/event-prizes") = require("@mons/shared/event-prizes");
const {
  canonicalEvent,
}: typeof import("../test/fixtures/canonicalData.mjs") = require("../test/fixtures/canonicalData.mjs");
const {
  canonicalScoreMatchPair,
}: typeof import("../test/fixtures/completedMatchPair.mjs") = require("../test/fixtures/completedMatchPair.mjs");
const {
  createDefaultProfileAppearance,
}: typeof import("@mons/shared/appearance") = require("@mons/shared/appearance");
const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const {
  chmodSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
}: typeof import("node:fs") = require("node:fs");
const { tmpdir }: typeof import("node:os") = require("node:os");
const { join }: typeof import("node:path") = require("node:path");
const test: typeof import("node:test") = require("node:test");
type RefreshableSession = Pick<
  import("./cloudflare/sessions.ts").ToolSession,
  "uid" | "sessionId" | "accessToken" | "accessExpiresAtMs" | "refreshToken"
>;
const {
  DEFAULT_SMOKE_PROFILE,
  DEFAULT_SMOKE_SOL,
  parseArgs,
  smokeApi,
  smokeAuthenticatedAuthState,
  smokeEventReads,
  smokeFrozenProfileWrite,
  smokeRequiredAutomatchOperationId,
  smokeRequiredWagerFrozenRead,
  smokeRequiredWagerStorageVersion,
} = require("./smoke-cloudflare-api.ts") as {
  DEFAULT_SMOKE_PROFILE: {
    loginId: string;
    profileId: string;
    invite?: { actorUid: string; id: string; role: "guest" | "host" };
    historicalMatch?: { inviteId: string; matchId: string };
    events?: {
      assignedPrizeId: string;
      currentId: string;
      endedId: string;
      selectionEventId?: string;
      selectionPrizeId: string;
    };
  };
  DEFAULT_SMOKE_SOL: string;
  parseArgs: (argv: string[]) => {
    baseUrl: string;
    readOnly: boolean;
    readOnlyAuthToken: string | null;
    readOnlyAuthSession?: RefreshableSession;
    requireAutomatchOperationId?: boolean;
    requireWagerFrozenRead?: boolean;
    requireWagerStorageVersion?: boolean;
    requireHistory: boolean;
    requireEvents?: boolean;
    smokeProfile: {
      loginId: string;
      profileId: string;
      invite?: { actorUid: string; id: string; role: "guest" | "host" };
      historicalMatch?: { inviteId: string; matchId: string };
      events?: {
        assignedPrizeId: string;
        currentId: string;
        endedId: string;
        selectionEventId?: string;
        selectionPrizeId: string;
      };
    };
    smokeSol: string;
  };
  smokeApi: (
    options: {
      baseUrl: string;
      readOnlyAuthToken?: string | null;
      readOnlyAuthSession?: RefreshableSession;
      readOnly?: boolean;
      requireAutomatchOperationId?: boolean;
      requireWagerFrozenRead?: boolean;
      requireWagerStorageVersion?: boolean;
      requireHistory: boolean;
      requireEvents?: boolean;
      smokeProfile: {
        loginId: string;
        profileId: string;
        invite?: { actorUid: string; id: string; role: "guest" | "host" };
        historicalMatch?: { inviteId: string; matchId: string };
        events?: {
          assignedPrizeId: string;
          currentId: string;
          endedId: string;
          selectionEventId?: string;
          selectionPrizeId: string;
        };
      };
      smokeSol: string;
    },
    dependencies: {
      fetch: typeof fetch;
      randomState: () => string;
      log: (message: string) => void;
      now?: () => number;
    },
  ) => Promise<void>;
  smokeAuthenticatedAuthState: (
    baseUrl: string,
    smokeProfile: {
      loginId: string;
      profileId: string;
      invite?: { actorUid: string; id: string; role: "guest" | "host" };
      historicalMatch?: { inviteId: string; matchId: string };
      events?: {
        assignedPrizeId: string;
        currentId: string;
        endedId: string;
        selectionEventId?: string;
        selectionPrizeId: string;
      };
    },
    dependencies: {
      fetch: typeof fetch;
      randomState: () => string;
      log: (message: string) => void;
    },
    existingAccessToken?: string,
    eventFixture?: {
      assignedPrizeId: string;
      currentId: string;
      endedId: string;
      selectionEventId?: string;
      selectionPrizeId: string;
    },
    requireAutomatchOperationId?: boolean,
  ) => Promise<void>;
  smokeEventReads: (
    baseUrl: string,
    accessToken: string,
    expectedProfileId: string | null,
    eventFixture:
      | {
          assignedPrizeId: string;
          currentId: string;
          endedId: string;
          selectionEventId?: string;
          selectionPrizeId: string;
        }
      | undefined,
    dependencies: {
      fetch: typeof fetch;
      randomState: () => string;
      log: (message: string) => void;
    },
  ) => Promise<void>;
  smokeFrozenProfileWrite: (
    baseUrl: string,
    accessToken: string,
    dependencies: {
      fetch: typeof fetch;
      randomState: () => string;
      log: (message: string) => void;
    },
  ) => Promise<void>;
  smokeRequiredWagerFrozenRead: (
    baseUrl: string,
    accessToken: string,
    smokeProfile: {
      loginId: string;
      profileId: string;
      invite?: { actorUid: string; id: string; role: "guest" | "host" };
    },
    dependencies: {
      fetch: typeof fetch;
      randomState: () => string;
      log: (message: string) => void;
    },
  ) => Promise<void>;
  smokeRequiredWagerStorageVersion: (
    baseUrl: string,
    accessToken: string,
    dependencies: {
      fetch: typeof fetch;
      randomState: () => string;
      log: (message: string) => void;
    },
  ) => Promise<void>;
  smokeRequiredAutomatchOperationId: (
    baseUrl: string,
    accessToken: string,
    dependencies: {
      fetch: typeof fetch;
      randomState: () => string;
      log: (message: string) => void;
    },
  ) => Promise<void>;
};

const WALLET = "11111111111111111111111111111111";
const LOGIN = "L".repeat(28);
const SMOKE_EVENTS = {
  assignedPrizeId: "1866",
  currentId: "NN3eRzoZo80",
  endedId: "FRkdorMWaYW",
  selectionPrizeId: "1092",
};
const EVENT_SMOKE_EPOCH = "00000000-0000-4000-8000-000000000001";
const EVENT_SMOKE_BOOKMARK = `mons-d1-v1:${EVENT_SMOKE_EPOCH}:bookmark`;
const prizeEtag = (profileId: string | null, revision = 1) =>
  profileEventPrizesPageEtag(EVENT_SMOKE_EPOCH, profileId, revision);
const EVENT_READ_CORS_HEADERS = {
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, If-None-Match, X-D1-Bookmark",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Origin": "https://mons.link",
  "Access-Control-Expose-Headers": "ETag, X-D1-Bookmark",
};
const SMOKE_PROFILE = {
  loginId: LOGIN,
  profileId: "profile-1",
  invite: { actorUid: "host-login", id: "invite-1", role: "host" as const },
  events: SMOKE_EVENTS,
};
const HISTORICAL_MATCH = {
  inviteId: "historygame",
  matchId: "historygame1",
};
const SMOKE_PROFILE_WITH_HISTORY = {
  ...SMOKE_PROFILE,
  historicalMatch: HISTORICAL_MATCH,
};
const HISTORICAL_MATCH_PAIR = {
  matchId: HISTORICAL_MATCH.matchId,
  hostPlayerId: "history-host",
  guestPlayerId: "history-guest",
  ...canonicalScoreMatchPair(),
};
const HISTORICAL_SCORE = {
  matchId: HISTORICAL_MATCH.matchId,
  white: 3,
  black: 5,
  hostColor: "white",
};
const AUTH_TOKEN = `header.${Buffer.from(
  JSON.stringify({ sub: LOGIN }),
).toString("base64url")}.signature`;
const REFRESHABLE_AUTH: RefreshableSession = {
  uid: LOGIN,
  sessionId: "00000000-0000-4000-8000-000000000001",
  accessToken: AUTH_TOKEN,
  accessExpiresAtMs: 1_800_000_300_000,
  refreshToken: `mrs1.00000000-0000-4000-8000-000000000001.${"A".repeat(43)}`,
};
const EMPTY_NFTS = {
  ok: true,
  specials: [],
  swagpack_avatars: [],
  swagpack_reactions: [],
};
const PROFILE = {
  id: "profile-1",
  profileRevision: 4,
  nonce: 1,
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
function json(
  body: unknown,
  status: number,
  headers: HeadersInit = {},
): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
}

function profileFixture(value: unknown = SMOKE_PROFILE): {
  cleanup(): void;
  path: string;
} {
  const directory = mkdtempSync(join(tmpdir(), "mons-link-smoke-"));
  const path = join(directory, "profile.json");
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  return {
    path,
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
}

function authTokenFixture(accessToken = AUTH_TOKEN): {
  cleanup(): void;
  path: string;
} {
  const directory = mkdtempSync(join(tmpdir(), "mons-link-smoke-auth-"));
  const path = join(directory, "auth.json");
  writeFileSync(path, JSON.stringify({ accessToken: accessToken }), {
    mode: 0o600,
  });
  return {
    path,
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
}

test("parses only production and canonical preview smoke targets", () => {
  const fixture = profileFixture();
  const historyFixture = profileFixture(SMOKE_PROFILE_WITH_HISTORY);
  const authFixture = authTokenFixture();
  try {
    assert.deepEqual(parseArgs(["--base-url", "https://api.mons.link/"]), {
      baseUrl: "https://api.mons.link",
      readOnly: false,
      readOnlyAuthToken: null,
      requireHistory: false,
      smokeProfile: DEFAULT_SMOKE_PROFILE,
      smokeSol: DEFAULT_SMOKE_SOL,
    });
    assert.deepEqual(
      parseArgs([
        "--base-url",
        "https://api.mons.link/",
        "--smoke-sol",
        WALLET,
        "--smoke-profile-fixture",
        fixture.path,
      ]),
      {
        baseUrl: "https://api.mons.link",
        readOnly: false,
        readOnlyAuthToken: null,
        requireHistory: false,
        smokeProfile: SMOKE_PROFILE,
        smokeSol: WALLET,
      },
    );
    assert.deepEqual(
      parseArgs([
        "--base-url",
        "https://12ab34cd-mons-link-api.lil-org.workers.dev",
      ]),
      {
        baseUrl: "https://12ab34cd-mons-link-api.lil-org.workers.dev",
        readOnly: false,
        readOnlyAuthToken: null,
        requireHistory: false,
        smokeProfile: DEFAULT_SMOKE_PROFILE,
        smokeSol: DEFAULT_SMOKE_SOL,
      },
    );
    assert.deepEqual(
      parseArgs([
        "--base-url",
        "https://api.mons.link/",
        "--read-only",
        "--auth-token-fixture",
        authFixture.path,
        "--smoke-profile-fixture",
        fixture.path,
      ]),
      {
        baseUrl: "https://api.mons.link",
        readOnly: true,
        readOnlyAuthToken: AUTH_TOKEN,
        requireHistory: false,
        smokeProfile: SMOKE_PROFILE,
        smokeSol: DEFAULT_SMOKE_SOL,
      },
    );
    assert.deepEqual(
      parseArgs([
        "--base-url",
        "https://api.mons.link/",
        "--read-only",
        "--auth-token-fixture",
        authFixture.path,
        "--smoke-profile-fixture",
        historyFixture.path,
        "--require-history",
        "--require-events",
        "--require-automatch-operation-id",
      ]),
      {
        baseUrl: "https://api.mons.link",
        readOnly: true,
        readOnlyAuthToken: AUTH_TOKEN,
        requireAutomatchOperationId: true,
        requireHistory: true,
        requireEvents: true,
        smokeProfile: SMOKE_PROFILE_WITH_HISTORY,
        smokeSol: DEFAULT_SMOKE_SOL,
      },
    );
    assert.throws(
      () => parseArgs(["--base-url", "https://api.mons.link", "--read-only"]),
      /Usage:/,
    );
    assert.throws(
      () =>
        parseArgs([
          "--base-url",
          "https://api.mons.link",
          "--auth-token-fixture",
          authFixture.path,
        ]),
      /Usage:/,
    );
    assert.throws(
      () =>
        parseArgs([
          "--base-url",
          "https://api.mons.link",
          "--require-automatch-operation-id",
        ]),
      /Usage:/,
    );
    assert.throws(
      () =>
        parseArgs([
          "--base-url",
          "https://api.mons.link",
          "--smoke-profile-fixture",
          historyFixture.path,
          "--require-history",
        ]),
      /Usage:/,
    );
    assert.throws(
      () =>
        parseArgs([
          "--base-url",
          "https://api.mons.link",
          "--read-only",
          "--auth-token-fixture",
          authFixture.path,
          "--smoke-profile-fixture",
          fixture.path,
          "--require-history",
        ]),
      /Usage:/,
    );
    assert.throws(
      () =>
        parseArgs([
          "--base-url",
          "https://api.mons.link",
          "--read-only",
          "--auth-token-fixture",
          authFixture.path,
          "--smoke-profile-fixture",
          historyFixture.path,
          "--require-history",
          "--require-history",
        ]),
      /Usage:/,
    );
    assert.throws(
      () =>
        parseArgs([
          "--base-url",
          "https://api.mons.link/",
          "--read-only",
          "--read-only",
          "--auth-token-fixture",
          authFixture.path,
        ]),
      /Usage:/,
    );
    for (const target of [
      "http://api.mons.link",
      "https://evil.example",
      "https://api.mons.link/path",
      "https://user@api.mons.link",
    ]) {
      assert.throws(() => parseArgs(["--base-url", target]), /Usage:/);
    }
    chmodSync(fixture.path, 0o644);
    assert.throws(
      () =>
        parseArgs([
          "--base-url",
          "https://api.mons.link",
          "--smoke-profile-fixture",
          fixture.path,
        ]),
      /Usage:/,
    );
    chmodSync(authFixture.path, 0o644);
    assert.throws(
      () =>
        parseArgs([
          "--base-url",
          "https://api.mons.link",
          "--read-only",
          "--auth-token-fixture",
          authFixture.path,
        ]),
      /Usage:/,
    );
  } finally {
    fixture.cleanup();
    historyFixture.cleanup();
    authFixture.cleanup();
  }
});

test("accepts bound refreshable auth fixtures and rejects malformed credentials", () => {
  const profile = profileFixture();
  const auth = profileFixture(REFRESHABLE_AUTH);
  const args = [
    "--base-url",
    "https://api.mons.link",
    "--read-only",
    "--auth-token-fixture",
    auth.path,
    "--smoke-profile-fixture",
    profile.path,
  ];
  try {
    const options = parseArgs(args);
    assert.equal(options.readOnlyAuthToken, AUTH_TOKEN);
    assert.deepEqual(options.readOnlyAuthSession, REFRESHABLE_AUTH);
    const { refreshToken: _refreshToken, ...incomplete } = REFRESHABLE_AUTH;
    for (const value of [
      incomplete,
      { ...REFRESHABLE_AUTH, extra: true },
      { ...REFRESHABLE_AUTH, uid: "G".repeat(28) },
      {
        ...REFRESHABLE_AUTH,
        sessionId: "00000000-0000-4000-8000-000000000002",
      },
      {
        ...REFRESHABLE_AUTH,
        refreshToken: REFRESHABLE_AUTH.refreshToken.replace("mrs1", "mrv1"),
      },
      { ...REFRESHABLE_AUTH, accessExpiresAtMs: "1800000300000" },
      { ...REFRESHABLE_AUTH, accessExpiresAtMs: 0 },
    ]) {
      writeFileSync(auth.path, JSON.stringify(value));
      assert.throws(() => parseArgs(args), /Usage:/);
    }
    writeFileSync(auth.path, JSON.stringify(REFRESHABLE_AUTH));
    chmodSync(auth.path, 0o644);
    assert.throws(() => parseArgs(args), /Usage:/);
  } finally {
    auth.cleanup();
    profile.cleanup();
  }
});

test("rejects malformed historical match smoke fixtures", () => {
  const authFixture = authTokenFixture();
  const values = [
    {
      ...SMOKE_PROFILE,
      historicalMatch: { ...HISTORICAL_MATCH, extra: true },
    },
    {
      ...SMOKE_PROFILE,
      historicalMatch: { inviteId: "bad/id", matchId: "bad/id1" },
    },
    {
      ...SMOKE_PROFILE,
      historicalMatch: { inviteId: "historygame", matchId: "other" },
    },
    {
      ...SMOKE_PROFILE,
      historicalMatch: { inviteId: " historygame", matchId: " historygame1" },
    },
  ];
  try {
    for (const value of values) {
      const fixture = profileFixture(value);
      try {
        assert.throws(
          () =>
            parseArgs([
              "--base-url",
              "https://api.mons.link",
              "--read-only",
              "--auth-token-fixture",
              authFixture.path,
              "--smoke-profile-fixture",
              fixture.path,
              "--require-history",
            ]),
          /Usage:/,
        );
      } finally {
        fixture.cleanup();
      }
    }
  } finally {
    authFixture.cleanup();
  }
});

test("accepts prize selections on either required event snapshot", () => {
  for (const events of [
    { ...SMOKE_EVENTS, selectionEventId: SMOKE_EVENTS.currentId },
    {
      ...SMOKE_EVENTS,
      currentId: "active-event-without-prizes",
      selectionEventId: SMOKE_EVENTS.endedId,
      selectionPrizeId: SMOKE_EVENTS.assignedPrizeId,
    },
  ]) {
    const value = { ...SMOKE_PROFILE, events };
    const fixture = profileFixture(value);
    try {
      assert.deepEqual(
        parseArgs([
          "--base-url",
          "https://api.mons.link",
          "--smoke-profile-fixture",
          fixture.path,
        ]).smokeProfile,
        value,
      );
    } finally {
      fixture.cleanup();
    }
  }
});

test("rejects invalid event selection fixtures", () => {
  for (const events of [
    { ...SMOKE_EVENTS, selectionEventId: "other-event" },
    { ...SMOKE_EVENTS, selectionEventId: "" },
    { ...SMOKE_EVENTS, selectionEventId: null },
    { ...SMOKE_EVENTS, selectionEventId: SMOKE_EVENTS.endedId },
    { ...SMOKE_EVENTS, extra: true },
    {
      ...SMOKE_EVENTS,
      selectionEventId: SMOKE_EVENTS.currentId,
      extra: true,
    },
  ]) {
    const fixture = profileFixture({ ...SMOKE_PROFILE, events });
    try {
      assert.throws(
        () =>
          parseArgs([
            "--base-url",
            "https://api.mons.link",
            "--smoke-profile-fixture",
            fixture.path,
          ]),
        /Usage:/,
      );
    } finally {
      fixture.cleanup();
    }
  }
});

test("smokes public, unauthenticated, and internal routes", async (t) => {
  const requests: Array<{ authorized: boolean; method: string; url: string }> =
    [];
  const leaderboardTypes: string[] = [];
  let nftPosts = 0;
  let requiredHistoricalPayload: unknown = {
    ok: true,
    pair: HISTORICAL_MATCH_PAIR,
  };
  let requiredScores: unknown[] = [HISTORICAL_SCORE];
  let requiredHistoricalStatus = 200;
  let requiredHistoryCacheControl = "no-store";
  const fetchStub: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method || "GET";
    requests.push({
      authorized: new Headers(init?.headers).has("Authorization"),
      method,
      url,
    });
    assert.equal(
      init?.redirect,
      url.includes("/auth/session/") ? "error" : "manual",
    );
    assert.equal(init?.signal instanceof AbortSignal, true);

    if (url.endsWith("/nfts") && method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "no-store",
        },
      });
    }
    if (url.endsWith("/nfts") && method === "POST") {
      nftPosts += 1;
      return json(
        nftPosts === 1
          ? EMPTY_NFTS
          : {
              ...EMPTY_NFTS,
              specials: [{ id: 2, count: 1 }],
            },
        200,
      );
    }
    if (url.endsWith("/auth/intents") && method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "https://mons.link",
          "Cache-Control": "no-store",
        },
      });
    }
    if (url.endsWith("/auth/intents")) {
      if (new Headers(init?.headers).has("Authorization")) {
        return json(
          {
            ok: true,
            intentId: "abcdefghijklmnopqrstuvwx",
            nonce: "nonce",
            state: "state",
            expiresAtMs: 2_000_000,
          },
          200,
        );
      }
      return json({ error: "unauthenticated" }, 401);
    }
    if (url.endsWith("/auth/x/flows")) {
      return json(
        {
          ok: true,
          flowId: "zyxwvutsrqponmlkjihgfedc",
          authUrl:
            "https://x.com/i/oauth2/authorize?state=zyxwvutsrqponmlkjihgfedc",
          expiresAtMs: 2_000_000,
        },
        200,
      );
    }
    if (url.endsWith("/wagers/frozen/read")) {
      const { playerUid } = JSON.parse(String(init?.body)) as {
        playerUid: string;
      };
      assert.ok([LOGIN, SMOKE_PROFILE.invite.actorUid].includes(playerUid));
      return json(
        {
          ok: true,
          playerUid,
          revision: 0,
          frozen: { dust: 0, slime: 0, gum: 0, metal: 0, ice: 0 },
        },
        200,
      );
    }
    if (new URL(url).pathname.startsWith("/wagers/")) {
      assert.equal(init?.body, "{}");
      return new Headers(init?.headers).has("X-Mons-Wager-Storage-Version")
        ? json(
            {
              ok: false,
              error: "unavailable",
              message: "profile-writes-disabled",
            },
            503,
            { "Retry-After": "60" },
          )
        : json(
            {
              ok: false,
              error: "client-update-required",
              message: "Reload this page to continue wagering.",
            },
            409,
          );
    }
    if (
      url.endsWith("/profiles/username") &&
      new Headers(init?.headers).has("Authorization")
    ) {
      assert.equal(init?.body, "{}");
      return json(
        {
          ok: false,
          error: "unavailable",
          message: "profile-writes-disabled",
        },
        503,
        { "Retry-After": "60" },
      );
    }
    if (url.endsWith("/auth/methods")) {
      const authorization = new Headers(init?.headers).get("Authorization");
      return json(
        {
          ok: true,
          profileId:
            authorization === `Bearer ${AUTH_TOKEN}`
              ? SMOKE_PROFILE.profileId
              : null,
          linkedMethods: { apple: false, eth: false, sol: false, x: false },
          appleLinked: false,
        },
        200,
      );
    }
    if (
      new URL(url).pathname === "/automatch/start" &&
      new Headers(init?.headers).has("Authorization")
    ) {
      assert.deepEqual(JSON.parse(String(init?.body)), {
        emojiId: 1,
        aura: "none",
      });
      if (new URL(url).searchParams.has("operationId")) {
        assert.equal(
          new URL(url).searchParams.get("operationId"),
          "00000000-0000-4000-8000-000000000001",
        );
        return json(
          {
            ok: false,
            error: "unavailable",
            message: "profile-writes-disabled",
          },
          503,
          { "Retry-After": "60" },
        );
      }
      return json(
        {
          ok: false,
          error: "invalid-argument",
          message: "invalid-request",
        },
        400,
      );
    }
    if (
      (url.includes("/events/snapshot?") || url.endsWith("/events/prizes")) &&
      method === "OPTIONS"
    ) {
      return new Response(null, {
        status: 204,
        headers: {
          ...EVENT_READ_CORS_HEADERS,
          "Cache-Control": "no-store",
        },
      });
    }
    if (url.includes("/events/snapshot?") && method === "GET") {
      const headers = new Headers(init?.headers);
      if (headers.get("If-None-Match")) {
        return new Response(null, {
          status: 304,
          headers: {
            ...EVENT_READ_CORS_HEADERS,
            ETag: 'W/"event-snapshot"',
            "X-D1-Bookmark": EVENT_SMOKE_BOOKMARK,
            "Cache-Control": "no-store",
          },
        });
      }
      const requestedEventId = new URL(url).searchParams.get("eventId");
      const fixtureStatus =
        requestedEventId === SMOKE_EVENTS.currentId
          ? "active"
          : requestedEventId === SMOKE_EVENTS.endedId
            ? "ended"
            : null;
      return json(
        {
          ok: true,
          eventId: requestedEventId,
          revision: fixtureStatus ? 1 : 0,
          event: fixtureStatus
            ? canonicalEvent({
                eventId: requestedEventId!,
                status: fixtureStatus,
                ...(fixtureStatus === "ended"
                  ? {
                      prizeAssignments: {
                        1: {
                          eventId: SMOKE_EVENTS.endedId,
                          profileId: SMOKE_PROFILE.profileId,
                          place: 1 as const,
                          prizeId: SMOKE_EVENTS.assignedPrizeId,
                          assignedAtMs: 1,
                        },
                      },
                    }
                  : {}),
              })
            : null,
          prizeSelections:
            requestedEventId === SMOKE_EVENTS.currentId
              ? { [SMOKE_PROFILE.profileId]: SMOKE_EVENTS.selectionPrizeId }
              : {},
        },
        200,
        {
          ...EVENT_READ_CORS_HEADERS,
          ETag: 'W/"event-snapshot"',
          "X-D1-Bookmark": EVENT_SMOKE_BOOKMARK,
        },
      );
    }
    if (url.endsWith("/events/prizes") && method === "GET") {
      const authorization = new Headers(init?.headers).get("Authorization");
      const profileId =
        authorization === `Bearer ${AUTH_TOKEN}`
          ? SMOKE_PROFILE.profileId
          : null;
      const revision = profileId === null ? 0 : 1;
      if (new Headers(init?.headers).get("If-None-Match")) {
        return new Response(null, {
          status: 304,
          headers: {
            ...EVENT_READ_CORS_HEADERS,
            ETag: prizeEtag(profileId, revision),
            "X-D1-Bookmark": EVENT_SMOKE_BOOKMARK,
            "Cache-Control": "no-store",
          },
        });
      }
      return json(
        {
          ok: true,
          profileId:
            authorization === `Bearer ${AUTH_TOKEN}`
              ? SMOKE_PROFILE.profileId
              : null,
          revision: authorization === `Bearer ${AUTH_TOKEN}` ? 1 : 0,
          prizes:
            authorization === `Bearer ${AUTH_TOKEN}`
              ? {
                  [SMOKE_EVENTS.endedId]: {
                    eventId: SMOKE_EVENTS.endedId,
                    profileId: SMOKE_PROFILE.profileId,
                    place: 1 as const,
                    prizeId: SMOKE_EVENTS.assignedPrizeId,
                    assignedAtMs: 1,
                  },
                }
              : {},
          nextCursor: null,
        },
        200,
        {
          ...EVENT_READ_CORS_HEADERS,
          ETag: prizeEtag(profileId, revision),
          "X-D1-Bookmark": EVENT_SMOKE_BOOKMARK,
        },
      );
    }
    if (url.endsWith("/leaderboards/read")) {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.includeProfileRevision, true);
      leaderboardTypes.push(String(body.type || ""));
      return json({ ok: true, profiles: [PROFILE] }, 200);
    }
    if (url.endsWith("/profiles/lookup")) {
      assert.equal(JSON.parse(String(init?.body)).includeProfileRevision, true);
      return json(
        {
          ok: true,
          profile: PROFILE,
        },
        200,
      );
    }
    if (url.endsWith("/ratings/read")) {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.matchId, body.inviteId);
      assert.match(body.inviteId, /^auto_/);
      assert.notEqual(body.opponentId, body.playerId);
      assert.equal(
        body.playerId,
        new Headers(init?.headers).get("Authorization") ===
          `Bearer ${AUTH_TOKEN}`
          ? LOGIN
          : "S".repeat(28),
      );
      return json({ ...body, ok: true, state: "pending" }, 200);
    }
    if (url.includes("/matches/scores?")) {
      assert.equal(method, "GET");
      assert.equal(new Headers(init?.headers).has("Authorization"), false);
      const query = new URL(url).searchParams;
      const inviteId = query.get("inviteId");
      assert.ok(
        inviteId === HISTORICAL_MATCH.inviteId || inviteId === "smokehistory",
      );
      assert.equal(query.get("indices"), "0,1");
      return json(
        {
          ok: true,
          scores: inviteId === HISTORICAL_MATCH.inviteId ? requiredScores : [],
        },
        200,
        {
          "Access-Control-Allow-Origin": "*",
        },
      );
    }
    if (url.includes("/matches/history?")) {
      const historyUrl = new URL(url);
      const isRequiredHistory =
        historyUrl.searchParams.get("inviteId") === HISTORICAL_MATCH.inviteId &&
        historyUrl.searchParams.get("matchId") === HISTORICAL_MATCH.matchId;
      return new Response(
        JSON.stringify(
          isRequiredHistory
            ? requiredHistoricalPayload
            : { ok: true, pair: null },
        ),
        {
          status: isRequiredHistory ? requiredHistoricalStatus : 200,
          headers: {
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": isRequiredHistory
              ? requiredHistoryCacheControl
              : "no-store",
            "Content-Type": "application/json",
          },
        },
      );
    }
    if (
      url.endsWith("/invites/role/read") &&
      new Headers(init?.headers).has("Authorization")
    ) {
      const authorization = new Headers(init?.headers).get("Authorization");
      if (authorization === `Bearer ${AUTH_TOKEN}`) {
        assert.deepEqual(JSON.parse(String(init?.body)), {
          inviteId: SMOKE_PROFILE.invite.id,
        });
        return json(
          {
            ok: true,
            inviteId: SMOKE_PROFILE.invite.id,
            hostId: SMOKE_PROFILE.invite.actorUid,
            guestId: null,
            actorUid: SMOKE_PROFILE.invite.actorUid,
            role: SMOKE_PROFILE.invite.role,
          },
          200,
        );
      }
      return json(
        { ok: false, error: "not-found", message: "invite-not-found" },
        404,
      );
    }
    if (
      url.endsWith("/navigation/games/read") &&
      new Headers(init?.headers).has("Authorization")
    ) {
      assert.deepEqual(JSON.parse(String(init?.body)), {
        limit: 1,
        cursor: null,
      });
      return json(
        {
          ok: true,
          items: [
            {
              id: SMOKE_PROFILE.invite.id,
              entityType: "game",
              inviteId: SMOKE_PROFILE.invite.id,
              kind: "direct",
              status: "waiting",
              sortBucket: 30,
              listSortAtMs: 1,
              hostLoginId: SMOKE_PROFILE.invite.actorUid,
              guestLoginId: null,
              opponentProfileId: null,
              opponentName: null,
              opponentEmoji: null,
              automatchStateHint: null,
              isPendingAutomatch: false,
            },
          ],
          nextCursor: null,
          hasMore: false,
        },
        200,
      );
    }
    if (url.includes("/auth/session/anonymous")) {
      return json(
        {
          ok: true,
          accessToken: `header.${Buffer.from(JSON.stringify({ sub: "SSSSSSSSSSSSSSSSSSSSSSSSSSSS" })).toString("base64url")}.signature`,
          uid: "SSSSSSSSSSSSSSSSSSSSSSSSSSSS",
          sessionId: JSON.parse(String(init?.body)).sessionId,
          accessExpiresAtMs: Date.now() + 300_000,
        },
        200,
      );
    }
    if (url.includes("/auth/session/logout")) {
      return new Response(null, { status: 204 });
    }
    if (
      [
        "/invites/create",
        "/invites/join",
        "/invites/role/read",
        "/matches/ensure",
        "/navigation/games/read",
        "/rematches/propose",
        "/rematches/end",
        "/events/create",
        "/events/start/postpone",
        "/events/matches/winners/disqualify",
        "/events/prize-selections/toggle",
        "/events/prizes/withdrawals",
        "/events/prizes/withdrawals/status",
        "/events/state/sync",
        "/profiles/custom",
      ].some((path) => url.endsWith(path))
    ) {
      return json({ error: "unauthenticated" }, 401);
    }
    if (url.includes("/auth/x/callback")) {
      return json({ error: "invalid-state" }, 400);
    }
    if (url.endsWith("/internal/telegram/command")) {
      return json({ error: "unauthenticated" }, 401);
    }
    if (url.endsWith("/internal/telegram/delivery")) {
      return json({ ok: false, error: "not-found" }, 404);
    }
    throw new Error(`Unexpected smoke request: ${method} ${url}`);
  };
  const logs: string[] = [];

  await smokeApi(
    {
      baseUrl: "https://api.mons.link",
      requireHistory: false,
      smokeProfile: SMOKE_PROFILE,
      smokeSol: WALLET,
    },
    {
      fetch: fetchStub,
      randomState: () => "abcdefghijklmnopqrstuvwx",
      log: (message) => logs.push(message),
    },
  );

  assert.deepEqual(leaderboardTypes, [
    "rating",
    "mp",
    "dust",
    "slime",
    "gum",
    "metal",
    "ice",
    "total",
  ]);
  assert.deepEqual(logs, ["[api-smoke] Passed https://api.mons.link"]);

  requests.length = 0;
  leaderboardTypes.length = 0;
  logs.length = 0;
  nftPosts = 0;
  await smokeApi(
    {
      baseUrl: "https://api.mons.link",
      readOnlyAuthToken: AUTH_TOKEN,
      readOnly: true,
      requireAutomatchOperationId: true,
      requireHistory: true,
      requireEvents: true,
      smokeProfile: SMOKE_PROFILE_WITH_HISTORY,
      smokeSol: WALLET,
    },
    {
      fetch: fetchStub,
      randomState: () => "abcdefghijklmnopqrstuvwx",
      log: (message) => logs.push(message),
    },
  );
  assert.deepEqual(leaderboardTypes, [
    "rating",
    "mp",
    "dust",
    "slime",
    "gum",
    "metal",
    "ice",
    "total",
  ]);
  assert.equal(
    requests.some(
      ({ authorized, method, url }) =>
        authorized &&
        method === "POST" &&
        (url.endsWith("/auth/intents") || url.endsWith("/auth/x/flows")),
    ),
    false,
  );
  assert.deepEqual(
    Array.from(
      new Set(
        requests
          .filter(({ authorized }) => authorized)
          .map(({ method, url }) => `${method} ${new URL(url).pathname}`),
      ),
    ).sort(),
    [
      "GET /auth/methods",
      "GET /events/prizes",
      "GET /events/snapshot",
      "POST /automatch/start",
      "POST /invites/role/read",
      "POST /leaderboards/read",
      "POST /navigation/games/read",
      "POST /profiles/lookup",
      "POST /ratings/read",
      "POST /profiles/username",
    ].sort(),
  );
  assert.equal(
    requests.some(({ url }) => new URL(url).hostname !== "api.mons.link"),
    false,
  );
  for (const pathname of ["/events/snapshot", "/events/prizes"]) {
    assert.equal(
      requests.some(
        ({ method, url }) =>
          method === "OPTIONS" && new URL(url).pathname === pathname,
      ),
      true,
      pathname,
    );
  }
  const historyRequests = requests.filter(({ url }) =>
    url.includes("/matches/history?"),
  );
  assert.equal(historyRequests.length, 2);
  assert.equal(
    historyRequests.every(({ authorized }) => !authorized),
    true,
  );
  assert.deepEqual(logs, ["[api-smoke] Passed https://api.mons.link"]);

  for (const [path, error] of [
    ["/leaderboards/read", /Profile leaderboard/],
    ["/profiles/lookup", /Profile ID lookup/],
    ["/ratings/read", /Match rating/],
  ] as const) {
    await t.test(`rejects an incompatible ${path} response`, async () => {
      nftPosts = 0;
      await assert.rejects(
        smokeApi(
          {
            baseUrl: "https://api.mons.link",
            readOnly: true,
            readOnlyAuthToken: AUTH_TOKEN,
            requireHistory: false,
            smokeProfile: SMOKE_PROFILE,
            smokeSol: WALLET,
          },
          {
            fetch: async (input, init) => {
              if (!String(input).endsWith(path)) return fetchStub(input, init);
              const profile = { ...PROFILE, profileRevision: undefined };
              return json(
                path === "/leaderboards/read"
                  ? { ok: true, profiles: [profile] }
                  : path === "/profiles/lookup"
                    ? { ok: true, profile }
                    : { ok: true, state: "pending" },
                200,
              );
            },
            randomState: () => "abcdefghijklmnopqrstuvwx",
            log: () => undefined,
          },
        ),
        error,
      );
    });
  }

  for (const gate of [
    "requireWagerFrozenRead",
    "requireWagerStorageVersion",
  ] as const) {
    requests.length = 0;
    nftPosts = 0;
    await smokeApi(
      {
        baseUrl: "https://api.mons.link",
        readOnly: true,
        readOnlyAuthToken: AUTH_TOKEN,
        requireHistory: false,
        smokeProfile: SMOKE_PROFILE,
        smokeSol: WALLET,
        [gate]: true,
      },
      {
        fetch: fetchStub,
        randomState: () => "abcdefghijklmnopqrstuvwx",
        log: () => undefined,
      },
    );
    assert.equal(
      requests.filter(({ url }) => url.endsWith("/wagers/frozen/read")).length,
      2,
    );
    assert.equal(
      requests.filter(
        ({ url }) =>
          new URL(url).pathname.startsWith("/wagers/") &&
          !url.endsWith("/wagers/frozen/read"),
      ).length,
      gate === "requireWagerStorageVersion" ? 10 : 0,
    );
    assert.equal(
      requests.some(({ url }) => new URL(url).hostname !== "api.mons.link"),
      false,
    );
  }

  for (const mode of [
    "read-only",
    "guest",
    "wrong-uid",
    "wrong-session",
  ] as const) {
    await t.test(`renews protected probes: ${mode}`, async () => {
      nftPosts = 0;
      let now = 1_800_000_000_000;
      let session = { ...REFRESHABLE_AUTH };
      let refreshes = 0;
      let revocations = 0;
      const protectedRequests: { path: string; token: string }[] = [];
      const issued = new Map([
        [session.accessToken, session.accessExpiresAtMs],
      ]);
      const invalidIdentity = mode === "wrong-uid" || mode === "wrong-session";
      if (invalidIdentity) session.accessExpiresAtMs = now;
      const slowFetch: typeof fetch = async (input, init) => {
        const path = new URL(String(input)).pathname;
        const headers = new Headers(init?.headers);
        if (path === "/auth/session/refresh") {
          refreshes++;
          assert.equal(
            headers.get("Authorization"),
            `Bearer ${session.refreshToken}`,
          );
          const accessExpiresAtMs = now + 300_000;
          const accessToken = `header.${Buffer.from(
            JSON.stringify({
              sub: session.uid,
              sid: session.sessionId,
              exp: accessExpiresAtMs / 1000,
            }),
          ).toString("base64url")}.signature`;
          session = { ...session, accessToken, accessExpiresAtMs };
          issued.set(accessToken, accessExpiresAtMs);
          return json(
            {
              ok: true,
              uid: mode === "wrong-uid" ? "G".repeat(28) : session.uid,
              sessionId:
                mode === "wrong-session"
                  ? "00000000-0000-4000-8000-000000000002"
                  : session.sessionId,
              accessToken,
              accessExpiresAtMs,
            },
            200,
          );
        }
        if (path === "/auth/session/anonymous") {
          assert.equal(mode, "guest");
          const response = await fetchStub(input, init);
          const value =
            (await response.json()) as import("@mons/shared/session-auth").SessionTokenResponse;
          const creation = JSON.parse(String(init?.body)) as {
            refreshSecret: string;
          };
          session = {
            ...value,
            accessExpiresAtMs: now + 300_000,
            refreshToken: `mrs1.${value.sessionId}.${creation.refreshSecret}`,
          };
          issued.set(session.accessToken, session.accessExpiresAtMs);
          return json(
            { ...value, accessExpiresAtMs: session.accessExpiresAtMs },
            200,
          );
        }
        if (path === "/auth/session/logout") {
          revocations++;
          assert.match(headers.get("Authorization") || "", /^Bearer mrv1\./);
          return fetchStub(input, init);
        }
        const token = headers.get("Authorization")?.slice(7);
        if (token) {
          assert.ok(
            (issued.get(token) ?? 0) > now,
            `unexpired token for ${path}`,
          );
          protectedRequests.push({ path, token });
          if (mode !== "guest")
            headers.set("Authorization", `Bearer ${AUTH_TOKEN}`);
        }
        const response = await fetchStub(input, { ...init, headers });
        now += mode === "guest" ? 14_900 : 9_000;
        return response;
      };
      const work = smokeApi(
        {
          baseUrl: "https://api.mons.link",
          requireHistory: false,
          smokeProfile: SMOKE_PROFILE,
          smokeSol: WALLET,
          ...(mode === "guest"
            ? {}
            : {
                readOnly: true,
                readOnlyAuthToken: AUTH_TOKEN,
                readOnlyAuthSession: { ...session },
                requireWagerStorageVersion: true,
              }),
        },
        {
          fetch: slowFetch,
          now: () => now,
          randomState: () => "abcdefghijklmnopqrstuvwx",
          log: () => undefined,
        },
      );
      if (invalidIdentity) {
        await assert.rejects(work, /Cloudflare refresh identity did not match/);
        assert.equal(protectedRequests.length, 0);
        assert.equal(refreshes, 1);
      } else {
        await work;
        assert.ok(now - 1_800_000_000_000 > 300_000);
        assert.ok(refreshes > 0);
        if (mode === "read-only") {
          const frozenReads = protectedRequests.filter(
            ({ path }) => path === "/wagers/frozen/read",
          );
          assert.equal(frozenReads.length, 2);
          assert.ok(frozenReads.every(({ token }) => token !== AUTH_TOKEN));
        }
      }
      assert.equal(revocations, mode === "guest" ? 1 : 0);
    });
  }

  for (const scores of [
    [],
    [{ ...HISTORICAL_SCORE, matchId: HISTORICAL_MATCH.inviteId }],
    [{ ...HISTORICAL_SCORE, black: 4 }],
    [{ ...HISTORICAL_SCORE, white: 2 }],
    [{ ...HISTORICAL_SCORE, hostColor: "black" }],
    [{ ...HISTORICAL_SCORE, hostColor: undefined }],
  ]) {
    nftPosts = 0;
    requiredScores = scores;
    await assert.rejects(
      smokeApi(
        {
          baseUrl: "https://api.mons.link",
          readOnlyAuthToken: AUTH_TOKEN,
          readOnly: true,
          requireHistory: true,
          smokeProfile: SMOKE_PROFILE_WITH_HISTORY,
          smokeSol: WALLET,
        },
        {
          fetch: fetchStub,
          randomState: () => "abcdefghijklmnopqrstuvwx",
          log: () => undefined,
        },
      ),
      /Required historical score/,
    );
  }
  requiredScores = [HISTORICAL_SCORE];

  for (const payload of [
    { ok: true, pair: null },
    {
      ok: true,
      pair: { ...HISTORICAL_MATCH_PAIR, matchId: "different-match" },
    },
    { ok: true, pair: HISTORICAL_MATCH_PAIR, extra: true },
  ]) {
    requests.length = 0;
    leaderboardTypes.length = 0;
    logs.length = 0;
    nftPosts = 0;
    requiredHistoricalPayload = payload;
    await assert.rejects(
      smokeApi(
        {
          baseUrl: "https://api.mons.link",
          readOnlyAuthToken: AUTH_TOKEN,
          readOnly: true,
          requireHistory: true,
          smokeProfile: SMOKE_PROFILE_WITH_HISTORY,
          smokeSol: WALLET,
        },
        {
          fetch: fetchStub,
          randomState: () => "abcdefghijklmnopqrstuvwx",
          log: (message) => logs.push(message),
        },
      ),
      /Required historical match smoke response was invalid/,
    );
  }
  requiredHistoricalPayload = { ok: true, pair: HISTORICAL_MATCH_PAIR };
  requiredHistoryCacheControl = "public, max-age=60";
  nftPosts = 0;
  await assert.rejects(
    smokeApi(
      {
        baseUrl: "https://api.mons.link",
        readOnlyAuthToken: AUTH_TOKEN,
        readOnly: true,
        requireHistory: true,
        smokeProfile: SMOKE_PROFILE_WITH_HISTORY,
        smokeSol: WALLET,
      },
      {
        fetch: fetchStub,
        randomState: () => "abcdefghijklmnopqrstuvwx",
        log: () => undefined,
      },
    ),
    /cacheable/,
  );
  requiredHistoryCacheControl = "no-store";
  requiredHistoricalStatus = 503;
  nftPosts = 0;
  await assert.rejects(
    smokeApi(
      {
        baseUrl: "https://api.mons.link",
        readOnlyAuthToken: AUTH_TOKEN,
        readOnly: true,
        requireHistory: true,
        smokeProfile: SMOKE_PROFILE_WITH_HISTORY,
        smokeSol: WALLET,
      },
      {
        fetch: fetchStub,
        randomState: () => "abcdefghijklmnopqrstuvwx",
        log: () => undefined,
      },
    ),
    /returned 503/,
  );
});

test("rejects event read CORS without the allowed origin", async () => {
  await assert.rejects(
    smokeEventReads(
      "https://api.mons.link",
      AUTH_TOKEN,
      SMOKE_PROFILE.profileId,
      undefined,
      {
        fetch: async () =>
          new Response(null, {
            status: 204,
            headers: {
              ...EVENT_READ_CORS_HEADERS,
              "Access-Control-Allow-Origin": "",
              "Cache-Control": "no-store",
            },
          }),
        randomState: () => "abcdefghijklmnopqrstuvwx",
        log: () => undefined,
      },
    ),
    /Event CORS smoke failed/,
  );
});

test("requires conditional event snapshots to return cache metadata", async () => {
  const eventId = "smoke-abcdefghijklmnopqrstuvwx";
  const responses = [
    new Response(null, {
      status: 204,
      headers: { ...EVENT_READ_CORS_HEADERS, "Cache-Control": "no-store" },
    }),
    new Response(null, {
      status: 204,
      headers: { ...EVENT_READ_CORS_HEADERS, "Cache-Control": "no-store" },
    }),
    json(
      {
        ok: true,
        eventId,
        revision: 0,
        event: null,
        prizeSelections: {},
      },
      200,
      {
        ...EVENT_READ_CORS_HEADERS,
        ETag: prizeEtag(SMOKE_PROFILE.profileId),
        "X-D1-Bookmark": EVENT_SMOKE_BOOKMARK,
      },
    ),
    new Response(null, {
      status: 304,
      headers: { ...EVENT_READ_CORS_HEADERS, "Cache-Control": "no-store" },
    }),
  ];

  await assert.rejects(
    smokeEventReads(
      "https://api.mons.link",
      AUTH_TOKEN,
      SMOKE_PROFILE.profileId,
      undefined,
      {
        fetch: async () => {
          const response = responses.shift();
          assert.ok(response);
          return response;
        },
        randomState: () => "abcdefghijklmnopqrstuvwx",
        log: () => undefined,
      },
    ),
    /Event snapshot smoke response was invalid/,
  );
  assert.equal(responses.length, 0);
});

test("verifies complete prize pagination and rejects inconsistent continuations", async (t) => {
  type PrizePage =
    import("@mons/shared/event-prizes").ProfileEventPrizesPageResponse;
  const assignment = (eventId: string) => ({
    eventId,
    profileId: SMOKE_PROFILE.profileId,
    place: 1 as const,
    prizeId: SMOKE_EVENTS.assignedPrizeId,
    assignedAtMs: 1,
  });
  const cases: Array<{
    name: string;
    mutate: (page: PrizePage) => unknown;
    valid?: boolean;
    epoch?: string;
    revision?: number;
  }> = [
    { name: "complete", mutate: (page) => page, valid: true },
    {
      name: "missing cursor",
      mutate: ({ nextCursor: _cursor, ...page }) => page,
    },
    { name: "changed revision", mutate: (page) => page, revision: 2 },
    {
      name: "changed owner",
      mutate: (page) => ({ ...page, profileId: "other-profile" }),
    },
    {
      name: "changed epoch",
      mutate: (page) => page,
      epoch: "00000000-0000-4000-8000-000000000002",
    },
    {
      name: "repeated cursor",
      mutate: (page) => ({ ...page, nextCursor: "cursor2" }),
    },
    {
      name: "repeated assignment",
      mutate: (page) => ({
        ...page,
        prizes: { "earlier-event": assignment("earlier-event") },
      }),
    },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      let prizePages = 0;
      let conditionalPrizes = 0;
      const headers = {
        ...EVENT_READ_CORS_HEADERS,
        ETag: prizeEtag(SMOKE_PROFILE.profileId),
        "X-D1-Bookmark": EVENT_SMOKE_BOOKMARK,
        "Cache-Control": "no-store",
      };
      const read = smokeEventReads(
        "https://api.mons.link",
        AUTH_TOKEN,
        SMOKE_PROFILE.profileId,
        SMOKE_EVENTS,
        {
          fetch: async (input, init) => {
            if (init?.method === "OPTIONS")
              return new Response(null, { status: 204, headers });
            const url = new URL(String(input));
            const requestHeaders = new Headers(init?.headers);
            if (url.pathname === "/events/prizes") {
              assert.equal(url.searchParams.has("pagination"), false);
              if (requestHeaders.has("If-None-Match")) {
                conditionalPrizes++;
                assert.equal(url.search, "");
                assert.equal(requestHeaders.get("If-None-Match"), headers.ETag);
                assert.equal(
                  requestHeaders.get("X-D1-Bookmark"),
                  EVENT_SMOKE_BOOKMARK + "-page2",
                );
                return new Response(null, { status: 304, headers });
              }
              prizePages++;
              if (!url.searchParams.has("cursor")) {
                assert.equal(prizePages, 1);
                return json(
                  {
                    ok: true,
                    profileId: SMOKE_PROFILE.profileId,
                    revision: 1,
                    prizes: { "earlier-event": assignment("earlier-event") },
                    nextCursor: "cursor2",
                  },
                  200,
                  headers,
                );
              }
              assert.equal(prizePages, 2);
              assert.equal(url.searchParams.get("cursor"), "cursor2");
              assert.equal(
                requestHeaders.get("X-D1-Bookmark"),
                EVENT_SMOKE_BOOKMARK,
              );
              return json(
                scenario.mutate({
                  ok: true,
                  profileId: SMOKE_PROFILE.profileId,
                  revision: scenario.revision ?? 1,
                  prizes: {
                    [SMOKE_EVENTS.endedId]: assignment(SMOKE_EVENTS.endedId),
                  },
                  nextCursor: null,
                }),
                200,
                {
                  ...headers,
                  ETag: profileEventPrizesPageEtag(
                    scenario.epoch ?? EVENT_SMOKE_EPOCH,
                    SMOKE_PROFILE.profileId,
                    scenario.revision ?? 1,
                  ),
                  "X-D1-Bookmark": `mons-d1-v1:${scenario.epoch ?? EVENT_SMOKE_EPOCH}:bookmark-page2`,
                },
              );
            }
            if (requestHeaders.has("If-None-Match"))
              return new Response(null, { status: 304, headers });
            const eventId = url.searchParams.get("eventId") || "";
            const event =
              eventId === SMOKE_EVENTS.currentId
                ? canonicalEvent({ eventId, status: "active" })
                : eventId === SMOKE_EVENTS.endedId
                  ? canonicalEvent({
                      eventId,
                      status: "ended",
                      prizeAssignments: { 1: assignment(eventId) },
                    })
                  : null;
            return json(
              {
                ok: true,
                eventId,
                revision: event ? 1 : 0,
                event,
                prizeSelections:
                  eventId === SMOKE_EVENTS.currentId
                    ? {
                        [SMOKE_PROFILE.profileId]:
                          SMOKE_EVENTS.selectionPrizeId,
                      }
                    : {},
              },
              200,
              headers,
            );
          },
          randomState: () => "pagination",
          log: () => undefined,
        },
      );
      if (scenario.valid) {
        await read;
        assert.equal(conditionalPrizes, 1);
      } else {
        await assert.rejects(read, /Event prizes smoke response was invalid/);
        assert.equal(conditionalPrizes, 0);
      }
      assert.equal(prizePages, 2);
    });
  }
});

test("allows live prize changes but requires a stable cutover prize read", async () => {
  const headers = {
    ...EVENT_READ_CORS_HEADERS,
    ETag: prizeEtag(SMOKE_PROFILE.profileId),
    "X-D1-Bookmark": EVENT_SMOKE_BOOKMARK,
  };
  const createFetch = (): typeof fetch => async (input, init) => {
    const url = String(input);
    if (init?.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: { ...EVENT_READ_CORS_HEADERS, "Cache-Control": "no-store" },
      });
    }
    if (url.includes("/events/snapshot?")) {
      if (new Headers(init?.headers).has("If-None-Match")) {
        return new Response(null, {
          status: 304,
          headers: { ...headers, "Cache-Control": "no-store" },
        });
      }
      const eventId = new URL(url).searchParams.get("eventId");
      return json(
        {
          ok: true,
          eventId,
          revision: 0,
          event: null,
          prizeSelections: {},
        },
        200,
        headers,
      );
    }
    return json(
      {
        ok: true,
        profileId: SMOKE_PROFILE.profileId,
        revision: 1,
        prizes: {
          [SMOKE_EVENTS.endedId]: {
            eventId: SMOKE_EVENTS.endedId,
            profileId: SMOKE_PROFILE.profileId,
            place: 1 as const,
            prizeId: SMOKE_EVENTS.assignedPrizeId,
            assignedAtMs: 1,
          },
        },
        nextCursor: null,
      },
      200,
      headers,
    );
  };
  const dependencies = (fetch: typeof globalThis.fetch) => ({
    fetch,
    randomState: () => "abcdefghijklmnopqrstuvwx",
    log: () => undefined,
  });

  await smokeEventReads(
    "https://api.mons.link",
    AUTH_TOKEN,
    SMOKE_PROFILE.profileId,
    undefined,
    dependencies(createFetch()),
  );
  await assert.rejects(
    smokeEventReads(
      "https://api.mons.link",
      AUTH_TOKEN,
      SMOKE_PROFILE.profileId,
      SMOKE_EVENTS,
      dependencies(createFetch()),
    ),
    /returned 200/,
  );
});

test("verifies an ended selection while still requiring a current snapshot", async () => {
  const events = {
    ...SMOKE_EVENTS,
    currentId: "active-event-without-prizes",
    selectionEventId: SMOKE_EVENTS.endedId,
    selectionPrizeId: SMOKE_EVENTS.assignedPrizeId,
  };
  const assignment = {
    eventId: events.endedId,
    profileId: SMOKE_PROFILE.profileId,
    place: 1 as const,
    prizeId: events.assignedPrizeId,
    assignedAtMs: 1,
  };
  const headers = {
    ...EVENT_READ_CORS_HEADERS,
    ETag: prizeEtag(SMOKE_PROFILE.profileId),
    "X-D1-Bookmark": EVENT_SMOKE_BOOKMARK,
    "Cache-Control": "no-store",
  };
  const endedHeaders = {
    ...headers,
    ETag: 'W/"ended-event"',
    "X-D1-Bookmark": EVENT_SMOKE_BOOKMARK + "-ended",
  };
  for (const scenario of [
    {
      selection: events.selectionPrizeId,
      currentStatus: "active" as const,
      valid: true,
    },
    {
      selection: "wrong-prize",
      currentStatus: "active" as const,
      valid: false,
    },
    { selection: null, currentStatus: "active" as const, valid: false },
    {
      selection: events.selectionPrizeId,
      currentStatus: "ended" as const,
      valid: false,
    },
  ]) {
    const requestedEvents: string[] = [];
    let conditionalEndedReads = 0;
    const smoke = smokeEventReads(
      "https://api.mons.link",
      AUTH_TOKEN,
      SMOKE_PROFILE.profileId,
      events,
      {
        fetch: async (input, init) => {
          if (init?.method === "OPTIONS") {
            return new Response(null, { status: 204, headers });
          }
          const requestHeaders = new Headers(init?.headers);
          const url = new URL(String(input));
          if (requestHeaders.has("If-None-Match")) {
            if (url.searchParams.get("eventId") === events.endedId) {
              conditionalEndedReads++;
              assert.equal(init?.method, "GET");
              assert.equal(
                requestHeaders.get("Authorization"),
                `Bearer ${AUTH_TOKEN}`,
              );
              assert.equal(requestHeaders.get("Origin"), "https://mons.link");
              assert.equal(
                requestHeaders.get("If-None-Match"),
                endedHeaders.ETag,
              );
              assert.equal(
                requestHeaders.get("X-D1-Bookmark"),
                endedHeaders["X-D1-Bookmark"],
              );
              return new Response(null, {
                status: 304,
                headers: {
                  ...endedHeaders,
                  "X-D1-Bookmark": endedHeaders["X-D1-Bookmark"] + "-advanced",
                },
              });
            }
            return new Response(null, { status: 304, headers });
          }
          if (url.pathname === "/events/prizes") {
            return json(
              {
                ok: true,
                profileId: SMOKE_PROFILE.profileId,
                revision: 1,
                prizes: { [events.endedId]: assignment },
                nextCursor: null,
              },
              200,
              headers,
            );
          }
          const eventId = url.searchParams.get("eventId") || "";
          requestedEvents.push(eventId);
          const event =
            eventId === events.currentId
              ? canonicalEvent({ eventId, status: scenario.currentStatus })
              : eventId === events.endedId
                ? canonicalEvent({
                    eventId,
                    status: "ended",
                    prizeAssignments: { 1: assignment },
                  })
                : null;
          return json(
            {
              ok: true,
              eventId,
              revision: event ? 1 : 0,
              event,
              prizeSelections:
                eventId === events.selectionEventId && scenario.selection
                  ? { [SMOKE_PROFILE.profileId]: scenario.selection }
                  : {},
            },
            200,
            eventId === events.endedId ? endedHeaders : headers,
          );
        },
        randomState: () => "abcdefghijklmnopqrstuvwx",
        log: () => undefined,
      },
    );
    if (scenario.valid) {
      await smoke;
      assert.equal(conditionalEndedReads, 1);
      assert.deepEqual(requestedEvents.slice(-2), [
        events.currentId,
        events.endedId,
      ]);
    } else {
      await assert.rejects(
        smoke,
        /Required event snapshot smoke response was invalid/,
      );
      assert.equal(conditionalEndedReads, 0);
    }
  }
});

test("rejects invalid conditional reads of the required ended event", async () => {
  const headers = {
    ...EVENT_READ_CORS_HEADERS,
    ETag: prizeEtag(SMOKE_PROFILE.profileId),
    "X-D1-Bookmark": EVENT_SMOKE_BOOKMARK,
    "Cache-Control": "no-store",
  };
  const assignment = {
    eventId: SMOKE_EVENTS.endedId,
    profileId: SMOKE_PROFILE.profileId,
    place: 1 as const,
    prizeId: SMOKE_EVENTS.assignedPrizeId,
    assignedAtMs: 1,
  };
  const invalidResponses = [
    { headers, status: 200, pattern: /returned 200/ },
    {
      headers,
      body: "unexpected",
      pattern: /Required conditional event snapshot smoke response was invalid/,
    },
    ...[
      { ETag: 'W/"different-event"' },
      { ETag: "" },
      { "X-D1-Bookmark": "" },
      { "X-D1-Bookmark": "unscoped-bookmark" },
      {
        "X-D1-Bookmark":
          "mons-d1-v1:00000000-0000-4000-8000-000000000002:bookmark",
      },
      {
        "X-D1-Bookmark": EVENT_SMOKE_BOOKMARK.replace(
          ":bookmark",
          ":first-primary",
        ),
      },
    ].map((overrides) => ({
      headers: { ...headers, ...overrides },
      pattern: /Required conditional event snapshot smoke response was invalid/,
    })),
    ...[
      { "Access-Control-Allow-Origin": "" },
      { "Access-Control-Expose-Headers": "ETag" },
    ].map((overrides) => ({
      headers: { ...headers, ...overrides },
      pattern: /Event CORS smoke failed/,
    })),
  ];
  for (const invalid of invalidResponses) {
    let conditionalEndedReads = 0;
    await assert.rejects(
      smokeEventReads(
        "https://api.mons.link",
        AUTH_TOKEN,
        SMOKE_PROFILE.profileId,
        SMOKE_EVENTS,
        {
          fetch: async (input, init) => {
            if (init?.method === "OPTIONS") {
              return new Response(null, { status: 204, headers });
            }
            const url = new URL(String(input));
            const eventId = url.searchParams.get("eventId") || "";
            if (new Headers(init?.headers).has("If-None-Match")) {
              if (eventId !== SMOKE_EVENTS.endedId) {
                return new Response(null, { status: 304, headers });
              }
              conditionalEndedReads++;
              const body = "body" in invalid ? invalid.body : null;
              const response = new Response(body, {
                status: body || "status" in invalid ? 200 : 304,
                headers: invalid.headers,
              });
              if (body)
                Object.defineProperty(response, "status", { value: 304 });
              return response;
            }
            if (url.pathname === "/events/prizes") {
              return json(
                {
                  ok: true,
                  profileId: SMOKE_PROFILE.profileId,
                  revision: 1,
                  prizes: { [SMOKE_EVENTS.endedId]: assignment },
                  nextCursor: null,
                },
                200,
                headers,
              );
            }
            const event =
              eventId === SMOKE_EVENTS.currentId
                ? canonicalEvent({ eventId, status: "active" })
                : eventId === SMOKE_EVENTS.endedId
                  ? canonicalEvent({
                      eventId,
                      status: "ended",
                      prizeAssignments: { 1: assignment },
                    })
                  : null;
            return json(
              {
                ok: true,
                eventId,
                revision: event ? 1 : 0,
                event,
                prizeSelections:
                  eventId === SMOKE_EVENTS.currentId
                    ? {
                        [SMOKE_PROFILE.profileId]:
                          SMOKE_EVENTS.selectionPrizeId,
                      }
                    : {},
              },
              200,
              headers,
            );
          },
          randomState: () => "abcdefghijklmnopqrstuvwx",
          log: () => undefined,
        },
      ),
      invalid.pattern,
    );
    assert.equal(conditionalEndedReads, 1);
  }
});

test("requires the ended event aggregate to contain the profile prize", async () => {
  const eventHeaders = {
    ...EVENT_READ_CORS_HEADERS,
    ETag: prizeEtag(SMOKE_PROFILE.profileId),
    "X-D1-Bookmark": EVENT_SMOKE_BOOKMARK,
  };
  const missingEventId = "smoke-abcdefghijklmnopqrstuvwx";
  const responses = [
    new Response(null, {
      status: 204,
      headers: { ...EVENT_READ_CORS_HEADERS, "Cache-Control": "no-store" },
    }),
    new Response(null, {
      status: 204,
      headers: { ...EVENT_READ_CORS_HEADERS, "Cache-Control": "no-store" },
    }),
    json(
      {
        ok: true,
        eventId: missingEventId,
        revision: 0,
        event: null,
        prizeSelections: {},
      },
      200,
      eventHeaders,
    ),
    new Response(null, {
      status: 304,
      headers: { ...eventHeaders, "Cache-Control": "no-store" },
    }),
    json(
      {
        ok: true,
        profileId: SMOKE_PROFILE.profileId,
        revision: 1,
        prizes: {
          [SMOKE_EVENTS.endedId]: {
            eventId: SMOKE_EVENTS.endedId,
            profileId: SMOKE_PROFILE.profileId,
            place: 1 as const,
            prizeId: SMOKE_EVENTS.assignedPrizeId,
            assignedAtMs: 1,
          },
        },
        nextCursor: null,
      },
      200,
      eventHeaders,
    ),
    new Response(null, {
      status: 304,
      headers: { ...eventHeaders, "Cache-Control": "no-store" },
    }),
    json(
      {
        ok: true,
        eventId: SMOKE_EVENTS.currentId,
        revision: 1,
        event: canonicalEvent({
          eventId: SMOKE_EVENTS.currentId,
          status: "active",
        }),
        prizeSelections: {
          [SMOKE_PROFILE.profileId]: SMOKE_EVENTS.selectionPrizeId,
        },
      },
      200,
      eventHeaders,
    ),
    json(
      {
        ok: true,
        eventId: SMOKE_EVENTS.endedId,
        revision: 1,
        event: canonicalEvent({
          eventId: SMOKE_EVENTS.endedId,
          status: "ended",
        }),
        prizeSelections: {},
      },
      200,
      eventHeaders,
    ),
  ];

  await assert.rejects(
    smokeEventReads(
      "https://api.mons.link",
      AUTH_TOKEN,
      SMOKE_PROFILE.profileId,
      SMOKE_EVENTS,
      {
        fetch: async () => {
          const response = responses.shift();
          assert.ok(response);
          return response;
        },
        randomState: () => "abcdefghijklmnopqrstuvwx",
        log: () => undefined,
      },
    ),
    /Required event snapshot smoke response was invalid/,
  );
  assert.equal(responses.length, 0);
});

test("probes frozen profile writes with an authenticated mutation-safe body", async () => {
  let requests = 0;
  await smokeFrozenProfileWrite("https://api.mons.link", AUTH_TOKEN, {
    fetch: async (input, init) => {
      requests++;
      assert.equal(String(input), "https://api.mons.link/profiles/username");
      assert.equal(init?.method, "POST");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("Authorization"), `Bearer ${AUTH_TOKEN}`);
      assert.equal(headers.get("Origin"), "https://mons.link");
      assert.equal(headers.get("Content-Type"), "application/json");
      assert.equal(init?.body, "{}");
      return json(
        {
          ok: false,
          error: "unavailable",
          message: "profile-writes-disabled",
        },
        503,
        { "Retry-After": "60" },
      );
    },
    randomState: () => "unused",
    log: () => undefined,
  });
  assert.equal(requests, 1);
});

test("validates frozen automatch operation-ID behavior safely", async () => {
  const requests: string[] = [];
  await smokeRequiredAutomatchOperationId("https://api.mons.link", AUTH_TOKEN, {
    fetch: async (input, init) => {
      const url = String(input);
      requests.push(url);
      assert.equal(init?.method, "POST");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("Authorization"), `Bearer ${AUTH_TOKEN}`);
      assert.equal(headers.get("Origin"), "https://mons.link");
      assert.equal(headers.get("Content-Type"), "application/json");
      if (url.endsWith("/profiles/username")) {
        assert.equal(init?.body, "{}");
        return json(
          {
            ok: false,
            error: "unavailable",
            message: "profile-writes-disabled",
          },
          503,
          { "Retry-After": "60" },
        );
      }
      const automatchUrl = new URL(url);
      assert.equal(automatchUrl.pathname, "/automatch/start");
      assert.deepEqual(JSON.parse(String(init?.body)), {
        emojiId: 1,
        aura: "none",
      });
      if (automatchUrl.searchParams.has("operationId")) {
        assert.equal(
          automatchUrl.searchParams.get("operationId"),
          "00000000-0000-4000-8000-000000000001",
        );
        return json(
          {
            ok: false,
            error: "unavailable",
            message: "profile-writes-disabled",
          },
          503,
          { "Retry-After": "60" },
        );
      }
      return json(
        {
          ok: false,
          error: "invalid-argument",
          message: "invalid-request",
        },
        400,
      );
    },
    randomState: () => "unused",
    log: () => undefined,
  });
  assert.deepEqual(requests, [
    "https://api.mons.link/profiles/username",
    "https://api.mons.link/automatch/start",
    "https://api.mons.link/automatch/start?operationId=00000000-0000-4000-8000-000000000001",
  ]);

  let missingIdFailureRequests = 0;
  await assert.rejects(
    smokeRequiredAutomatchOperationId("https://api.mons.link", AUTH_TOKEN, {
      fetch: async (input) => {
        missingIdFailureRequests++;
        return String(input).endsWith("/profiles/username")
          ? json(
              {
                ok: false,
                error: "unavailable",
                message: "profile-writes-disabled",
              },
              503,
              { "Retry-After": "60" },
            )
          : json({ ok: true }, 200);
      },
      randomState: () => "unused",
      log: () => undefined,
    }),
    /returned 200/,
  );
  assert.equal(missingIdFailureRequests, 2);

  let validIdFailureRequests = 0;
  await assert.rejects(
    smokeRequiredAutomatchOperationId("https://api.mons.link", AUTH_TOKEN, {
      fetch: async (input) => {
        validIdFailureRequests++;
        const url = String(input);
        if (url.endsWith("/profiles/username")) {
          return json(
            {
              ok: false,
              error: "unavailable",
              message: "profile-writes-disabled",
            },
            503,
            { "Retry-After": "60" },
          );
        }
        if (!new URL(url).searchParams.has("operationId")) {
          return json(
            {
              ok: false,
              error: "invalid-argument",
              message: "invalid-request",
            },
            400,
          );
        }
        return json(
          {
            ok: false,
            error: "unavailable",
            message: "profile-writes-disabled",
          },
          503,
          { "Retry-After": "30" },
        );
      },
      randomState: () => "unused",
      log: () => undefined,
    }),
    /valid operation-ID smoke response was invalid/,
  );
  assert.equal(validIdFailureRequests, 3);

  let unsafeRequests = 0;
  await assert.rejects(
    smokeRequiredAutomatchOperationId("https://api.mons.link", AUTH_TOKEN, {
      fetch: async () => {
        unsafeRequests++;
        return json({ ok: true }, 200);
      },
      randomState: () => "unused",
      log: () => undefined,
    }),
    /returned 200/,
  );
  assert.equal(unsafeRequests, 1);
});

test("rejects malformed frozen profile write bodies", async () => {
  for (const body of [
    "{",
    JSON.stringify({
      ok: false,
      error: "unavailable",
      message: "profile-writes-disabled",
      details: "unexpected",
    }),
  ]) {
    await assert.rejects(
      smokeFrozenProfileWrite("https://api.mons.link", AUTH_TOKEN, {
        fetch: async () =>
          new Response(body, {
            status: 503,
            headers: { "Cache-Control": "no-store", "Retry-After": "60" },
          }),
        randomState: () => "unused",
        log: () => undefined,
      }),
      /Profile freeze smoke response was invalid/,
    );
  }
});

test("requires the exact frozen profile write retry delay", async () => {
  for (const retryAfter of [null, "59"]) {
    await assert.rejects(
      smokeFrozenProfileWrite("https://api.mons.link", AUTH_TOKEN, {
        fetch: async () =>
          json(
            {
              ok: false,
              error: "unavailable",
              message: "profile-writes-disabled",
            },
            503,
            retryAfter === null ? {} : { "Retry-After": retryAfter },
          ),
        randomState: () => "unused",
        log: () => undefined,
      }),
      /Profile freeze smoke response was invalid/,
    );
  }
});

test("fails on a malformed or cacheable response", async () => {
  const base = {
    baseUrl: "https://api.mons.link",
    requireHistory: false,
    smokeProfile: SMOKE_PROFILE,
    smokeSol: WALLET,
  };
  await assert.rejects(
    smokeApi(base, {
      fetch: async () => new Response(null, { status: 204 }),
      randomState: () => "abcdefghijklmnopqrstuvwx",
      log: () => undefined,
    }),
    /cacheable/,
  );
});

test("fails before requests when read-only auth is missing", async () => {
  let requests = 0;
  await assert.rejects(
    smokeApi(
      {
        baseUrl: "https://api.mons.link",
        readOnly: true,
        requireHistory: false,
        smokeProfile: SMOKE_PROFILE,
        smokeSol: WALLET,
      },
      {
        fetch: async () => {
          requests++;
          throw new Error("unexpected-request");
        },
        randomState: () => "abcdefghijklmnopqrstuvwx",
        log: () => undefined,
      },
    ),
    /existing auth token fixture/,
  );
  await assert.rejects(
    smokeApi(
      {
        baseUrl: "https://api.mons.link",
        readOnly: true,
        readOnlyAuthToken: AUTH_TOKEN,
        requireHistory: true,
        smokeProfile: SMOKE_PROFILE,
        smokeSol: WALLET,
      },
      {
        fetch: async () => {
          requests++;
          throw new Error("unexpected-request");
        },
        randomState: () => "abcdefghijklmnopqrstuvwx",
        log: () => undefined,
      },
    ),
    /authenticated historical match fixture/,
  );
  await assert.rejects(
    smokeApi(
      {
        baseUrl: "https://api.mons.link",
        requireAutomatchOperationId: true,
        requireHistory: false,
        smokeProfile: SMOKE_PROFILE,
        smokeSol: WALLET,
      },
      {
        fetch: async () => {
          requests++;
          throw new Error("unexpected-request");
        },
        randomState: () => "unused",
        log: () => undefined,
      },
    ),
    /automatch operation-ID smoke requires an existing auth token fixture/,
  );
  assert.equal(requests, 0);
});

test("requires the read-only token to own the smoke profile", async () => {
  let identityRequests = 0;
  await assert.rejects(
    smokeAuthenticatedAuthState(
      "https://api.mons.link",
      SMOKE_PROFILE,
      {
        fetch: async (input) => {
          const url = String(input);
          if (new URL(url).hostname !== "api.mons.link") {
            identityRequests++;
            throw new Error("unexpected-identity-request");
          }
          if (url.endsWith("/auth/methods")) {
            return json(
              {
                ok: true,
                profileId: "different-profile",
                linkedMethods: {
                  apple: false,
                  eth: false,
                  sol: false,
                  x: false,
                },
                appleLinked: false,
              },
              200,
            );
          }
          throw new Error(`Unexpected request: ${url}`);
        },
        randomState: () => "abcdefghijklmnopqrstuvwx",
        log: () => undefined,
      },
      AUTH_TOKEN,
    ),
    /Auth ownership smoke response was invalid/,
  );
  assert.equal(identityRequests, 0);
});

test("rejects a read-only token for a different login before requests", async () => {
  const otherToken = `header.${Buffer.from(
    JSON.stringify({ sub: "different-login" }),
  ).toString("base64url")}.signature`;
  let requests = 0;
  await assert.rejects(
    smokeAuthenticatedAuthState(
      "https://api.mons.link",
      SMOKE_PROFILE,
      {
        fetch: async () => {
          requests++;
          throw new Error("unexpected-request");
        },
        randomState: () => "unused",
        log: () => undefined,
      },
      otherToken,
    ),
    /token subject did not match/,
  );
  assert.equal(requests, 0);
});

test("accepts an empty authenticated navigation projection", async () => {
  await smokeAuthenticatedAuthState(
    "https://api.mons.link",
    SMOKE_PROFILE,
    {
      fetch: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/auth/methods")) {
          return json(
            {
              ok: true,
              profileId: SMOKE_PROFILE.profileId,
              linkedMethods: {
                apple: false,
                eth: false,
                sol: false,
                x: false,
              },
              appleLinked: false,
            },
            200,
          );
        }
        if (
          (url.includes("/events/snapshot?") ||
            url.endsWith("/events/prizes")) &&
          init?.method === "OPTIONS"
        ) {
          return new Response(null, {
            status: 204,
            headers: {
              ...EVENT_READ_CORS_HEADERS,
              "Cache-Control": "no-store",
            },
          });
        }
        if (url.includes("/events/snapshot?")) {
          if (new Headers(init?.headers).get("If-None-Match")) {
            return new Response(null, {
              status: 304,
              headers: {
                ...EVENT_READ_CORS_HEADERS,
                ETag: 'W/"event-snapshot"',
                "X-D1-Bookmark": EVENT_SMOKE_BOOKMARK,
                "Cache-Control": "no-store",
              },
            });
          }
          return json(
            {
              ok: true,
              eventId: "smoke-unused",
              revision: 0,
              event: null,
              prizeSelections: {},
            },
            200,
            {
              ...EVENT_READ_CORS_HEADERS,
              ETag: 'W/"event-snapshot"',
              "X-D1-Bookmark": EVENT_SMOKE_BOOKMARK,
            },
          );
        }
        if (url.endsWith("/events/prizes")) {
          if (new Headers(init?.headers).get("If-None-Match")) {
            return new Response(null, {
              status: 304,
              headers: {
                ...EVENT_READ_CORS_HEADERS,
                ETag: prizeEtag(SMOKE_PROFILE.profileId, 0),
                "X-D1-Bookmark": EVENT_SMOKE_BOOKMARK,
                "Cache-Control": "no-store",
              },
            });
          }
          return json(
            {
              ok: true,
              profileId: SMOKE_PROFILE.profileId,
              revision: 0,
              prizes: {},
              nextCursor: null,
            },
            200,
            {
              ...EVENT_READ_CORS_HEADERS,
              ETag: prizeEtag(SMOKE_PROFILE.profileId, 0),
              "X-D1-Bookmark": EVENT_SMOKE_BOOKMARK,
            },
          );
        }
        if (url.endsWith("/leaderboards/read")) {
          return json({ ok: true, profiles: [PROFILE] }, 200);
        }
        if (url.endsWith("/profiles/lookup")) {
          return json({ ok: true, profile: PROFILE }, 200);
        }
        if (url.endsWith("/ratings/read")) {
          return json(
            { ...JSON.parse(String(init?.body)), ok: true, state: "pending" },
            200,
          );
        }
        if (url.endsWith("/navigation/games/read")) {
          return json(
            { ok: true, items: [], nextCursor: null, hasMore: false },
            200,
          );
        }
        if (url.endsWith("/invites/role/read")) {
          return json(
            {
              ok: true,
              inviteId: SMOKE_PROFILE.invite.id,
              hostId: SMOKE_PROFILE.invite.actorUid,
              guestId: null,
              actorUid: SMOKE_PROFILE.invite.actorUid,
              role: SMOKE_PROFILE.invite.role,
            },
            200,
          );
        }
        throw new Error(`Unexpected request: ${url}`);
      },
      randomState: () => "unused",
      log: () => undefined,
    },
    AUTH_TOKEN,
  );
});

test("revokes an anonymous smoke session after an incomplete creation response", async () => {
  let deleted = false;
  await assert.rejects(
    smokeAuthenticatedAuthState("https://api.mons.link", SMOKE_PROFILE, {
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("/auth/session/anonymous")) {
          return json({ accessToken: "invalid-access-token" }, 200);
        }
        if (url.includes("/auth/session/logout")) {
          deleted = true;
          return new Response(null, { status: 204 });
        }
        throw new Error(`Unexpected request: ${url}`);
      },
      randomState: () => "abcdefghijklmnopqrstuvwx",
      log: () => undefined,
    }),
    /invalid/,
  );
  assert.equal(deleted, true);
});

test("parses protected read-only wager release gates without changing defaults", () => {
  const fixture = profileFixture();
  const auth = authTokenFixture();
  const base = [
    "--base-url",
    "https://api.mons.link",
    "--read-only",
    "--auth-token-fixture",
    auth.path,
    "--smoke-profile-fixture",
    fixture.path,
  ];
  try {
    assert.equal(
      parseArgs([...base, "--require-wager-frozen-read"])
        .requireWagerFrozenRead,
      true,
    );
    assert.equal(
      parseArgs([...base, "--require-wager-frozen-read"])
        .requireWagerStorageVersion,
      undefined,
    );
    const stronger = parseArgs([...base, "--require-wager-storage-version"]);
    assert.equal(stronger.requireWagerFrozenRead, true);
    assert.equal(stronger.requireWagerStorageVersion, true);
    assert.equal(parseArgs(base).requireWagerFrozenRead, undefined);
    assert.equal(parseArgs(base).requireWagerStorageVersion, undefined);
    assert.equal(
      parseArgs([
        ...base,
        "--require-wager-frozen-read",
        "--require-wager-storage-version",
      ]).requireWagerStorageVersion,
      true,
    );
    for (const flag of [
      "--require-wager-frozen-read",
      "--require-wager-storage-version",
    ]) {
      assert.throws(
        () => parseArgs(["--base-url", "https://api.mons.link", flag]),
        /Usage:/,
      );
      assert.throws(() => parseArgs([...base, flag, flag]), /Usage:/);
    }
  } finally {
    fixture.cleanup();
    auth.cleanup();
  }
});

test("rejects wager smoke gates before requests without their authenticated alternate fixture", async () => {
  for (const flag of [
    "requireWagerFrozenRead",
    "requireWagerStorageVersion",
  ] as const) {
    for (const partial of [
      {},
      { readOnly: true },
      {
        readOnly: true,
        readOnlyAuthToken: AUTH_TOKEN,
        smokeProfile: { loginId: LOGIN, profileId: "profile-1" },
      },
      {
        readOnly: true,
        readOnlyAuthToken: AUTH_TOKEN,
        smokeProfile: {
          ...SMOKE_PROFILE,
          invite: { ...SMOKE_PROFILE.invite, actorUid: LOGIN },
        },
      },
    ]) {
      let requests = 0;
      await assert.rejects(
        smokeApi(
          {
            baseUrl: "https://api.mons.link",
            requireHistory: false,
            smokeProfile: SMOKE_PROFILE,
            smokeSol: WALLET,
            [flag]: true,
            ...partial,
          },
          {
            fetch: async () => {
              requests += 1;
              throw new Error("unexpected-request");
            },
            randomState: () => "unused",
            log: () => undefined,
          },
        ),
        /fixture/,
      );
      assert.equal(requests, 0);
    }
  }
});

test("reads exact frozen balances for the login and alternate invite actor", async () => {
  const requests: string[] = [];
  await smokeRequiredWagerFrozenRead(
    "https://api.mons.link",
    AUTH_TOKEN,
    SMOKE_PROFILE,
    {
      fetch: async (input, init) => {
        assert.equal(String(input), "https://api.mons.link/wagers/frozen/read");
        assert.equal(init?.method, "POST");
        const headers = new Headers(init?.headers);
        assert.equal(headers.get("Authorization"), `Bearer ${AUTH_TOKEN}`);
        assert.equal(headers.get("Origin"), "https://mons.link");
        assert.equal(headers.get("Content-Type"), "application/json");
        assert.equal(headers.has("X-Mons-Wager-Storage-Version"), false);
        const request = JSON.parse(String(init?.body)) as { playerUid: string };
        assert.deepEqual(Object.keys(request), ["playerUid"]);
        requests.push(request.playerUid);
        return json(
          {
            ok: true,
            playerUid: request.playerUid,
            revision: requests.length - 1,
            frozen: { dust: 2, slime: 0, gum: 3, metal: 0, ice: 0 },
          },
          200,
        );
      },
      randomState: () => "unused",
      log: () => undefined,
    },
  );
  assert.deepEqual(requests, [LOGIN, SMOKE_PROFILE.invite.actorUid]);
});

test("rejects malformed, mismatched, unsafe, or cacheable frozen balance responses", async () => {
  const valid = {
    ok: true,
    playerUid: LOGIN,
    revision: 1,
    frozen: { dust: 2, slime: 0, gum: 0, metal: 0, ice: 0 },
  };
  for (const payload of [
    null,
    { ...valid, playerUid: "another-login" },
    { ...valid, revision: -1 },
    { ...valid, revision: 1.5 },
    { ...valid, revision: Number.MAX_SAFE_INTEGER + 1 },
    { ...valid, frozen: { dust: 2 } },
    { ...valid, frozen: { ...valid.frozen, dust: -1 } },
    { ...valid, frozen: { ...valid.frozen, dust: 1.5 } },
    {
      ...valid,
      frozen: { ...valid.frozen, dust: Number.MAX_SAFE_INTEGER + 1 },
    },
    { ...valid, frozen: { ...valid.frozen, extra: 1 } },
    { ...valid, _wagerOps: {} },
  ]) {
    let requests = 0;
    await assert.rejects(
      smokeRequiredWagerFrozenRead(
        "https://api.mons.link",
        AUTH_TOKEN,
        SMOKE_PROFILE,
        {
          fetch: async () => {
            requests += 1;
            return json(payload, 200);
          },
          randomState: () => "unused",
          log: () => undefined,
        },
      ),
      /frozen-read smoke response was invalid/,
    );
    assert.equal(requests, 1);
  }
  await assert.rejects(
    smokeRequiredWagerFrozenRead(
      "https://api.mons.link",
      AUTH_TOKEN,
      SMOKE_PROFILE,
      {
        fetch: async () => json(valid, 200, { "Cache-Control": "public" }),
        randomState: () => "unused",
        log: () => undefined,
      },
    ),
    /cacheable/,
  );
});

test("proves profile freeze before checking both storage-version gates on every wager route", async () => {
  const requests: { path: string; version: string | null }[] = [];
  await smokeRequiredWagerStorageVersion("https://api.mons.link", AUTH_TOKEN, {
    fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      const headers = new Headers(init?.headers);
      const version = headers.get("X-Mons-Wager-Storage-Version");
      requests.push({ path, version });
      assert.equal(init?.method, "POST");
      assert.equal(init?.body, "{}");
      assert.equal(headers.get("Authorization"), `Bearer ${AUTH_TOKEN}`);
      assert.equal(headers.get("Origin"), "https://mons.link");
      assert.equal(headers.get("Content-Type"), "application/json");
      if (path === "/profiles/username" || version === "1") {
        return json(
          {
            ok: false,
            error: "unavailable",
            message: "profile-writes-disabled",
          },
          503,
          { "Retry-After": "60" },
        );
      }
      return json(
        {
          ok: false,
          error: "client-update-required",
          message: "Reload this page to continue wagering.",
        },
        409,
      );
    },
    randomState: () => "unused",
    log: () => undefined,
  });
  assert.deepEqual(requests, [
    { path: "/profiles/username", version: null },
    ...[
      "/wagers/proposals/send",
      "/wagers/proposals/accept",
      "/wagers/proposals/cancel",
      "/wagers/proposals/decline",
      "/wagers/outcomes/resolve",
    ].flatMap((path) => [
      { path, version: null },
      { path, version: "1" },
    ]),
  ]);
});

test("stops storage-version probes when freeze or version-gate evidence is invalid", async () => {
  const frozen = () =>
    json(
      { ok: false, error: "unavailable", message: "profile-writes-disabled" },
      503,
      { "Retry-After": "60" },
    );
  const obsolete = () =>
    json(
      {
        ok: false,
        error: "client-update-required",
        message: "Reload this page to continue wagering.",
      },
      409,
    );
  const cases = [
    { responses: [json({ ok: true }, 200)], pattern: /returned 200/ },
    { responses: [frozen(), frozen()], pattern: /returned 503/ },
    {
      responses: [
        frozen(),
        json(
          {
            ok: false,
            error: "client-update-required",
            message: "Reload this page to continue wagering.",
            extra: true,
          },
          409,
        ),
      ],
      pattern: /storage-version smoke response was invalid/,
    },
    {
      responses: [
        frozen(),
        obsolete(),
        json(
          { ok: false, error: "unavailable", message: "wager-frozen" },
          503,
          { "Retry-After": "60" },
        ),
      ],
      pattern: /storage-version smoke response was invalid/,
    },
    {
      responses: [
        frozen(),
        obsolete(),
        json(
          {
            ok: false,
            error: "unavailable",
            message: "profile-writes-disabled",
          },
          503,
        ),
      ],
      pattern: /storage-version smoke response was invalid/,
    },
    {
      responses: [
        frozen(),
        json(
          {
            ok: false,
            error: "client-update-required",
            message: "Reload this page to continue wagering.",
          },
          409,
          { "Cache-Control": "public" },
        ),
      ],
      pattern: /cacheable/,
    },
  ];
  for (const fixture of cases) {
    await assert.rejects(
      smokeRequiredWagerStorageVersion("https://api.mons.link", AUTH_TOKEN, {
        fetch: async () => {
          const response = fixture.responses.shift();
          assert.ok(response);
          return response;
        },
        randomState: () => "unused",
        log: () => undefined,
      }),
      fixture.pattern,
    );
    assert.equal(fixture.responses.length, 0);
  }
});
