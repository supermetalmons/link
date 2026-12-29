import {
  APPLICATION_DATA_STATUS_HEADER,
  applicationDataHeaders,
} from "@mons/shared/data-contract";
import { EVENT_BOOKMARK_HEADER, EVENT_ETAG_HEADER } from "@mons/shared/events";
import { createEmptyMaterials } from "@mons/shared/mining";
import {
  isReadNavigationGamesResponse,
  type NavigationGamesCursor,
} from "@mons/shared/navigation";
import { WAGER_FROZEN_READ_PATH } from "@mons/shared/wagers";
import { createExecutionContext, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { readAuthIdentityProfile } from "../src/authProfileRepository.ts";
import {
  collectD1Telemetry,
  type D1TelemetrySummary,
} from "../src/d1Telemetry.ts";
import { commitCanonicalPlan } from "../src/profileCanonicalD1.ts";
import { commitProfileGameProjectionWrites } from "../src/profileGamesD1.ts";
import { handleFetch, handleRequest } from "../src/router.ts";
import { issueSessionAccessToken } from "../src/sessionAuth.ts";
import { inviteDocumentFixture } from "../test/inviteDocumentFixture.ts";
import {
  materializeProfileFixture,
  projectionDocumentFixture,
} from "../test/profileDataBoundaryFixture.ts";
import { applyCanonicalTestMigrations } from "./canonicalTestMigrations.ts";
import { applyEventTestMigrations } from "./eventTestMigrations.ts";
import { applyRetiredProfileMigrations } from "./profileTestMigrations.ts";

const db = env.PROFILE_GAMES_DB;
const uid = "a".repeat(28);
const ratingRequest = {
  inviteId: "auto_abcdefghijk",
  matchId: "auto_abcdefghijk2",
  playerId: uid,
  opponentId: "b".repeat(28),
};
const inviteId = "invite-1";
const eventId = "NN3eRzoZo80";
const eventPath = `/events/snapshot?eventId=${eventId}`;
const historyPath = "/matches/history?inviteId=invite-1&matchId=invite-1";
const scoresPath = "/matches/scores?inviteId=invite-1&indices=0,1,2";
const environment: Env = {
  ...env,
  SESSION_JWT_KEYS: JSON.stringify({
    activeKid: "test",
    keys: { test: "A".repeat(43) },
  }),
};
let authorization: string;

async function authorizationFor(loginUid: string) {
  const { accessToken } = await issueSessionAccessToken(
    { uid: loginUid, sessionId: crypto.randomUUID() },
    environment,
    Date.now(),
  );
  return `Bearer ${accessToken}`;
}

beforeAll(async () => {
  const bindings = env as Env & {
    TEST_D1_MIGRATIONS: D1Migration[];
    TEST_PROFILE_D1_MIGRATIONS: D1Migration[];
    TEST_EVENT_D1_MIGRATIONS: D1Migration[];
  };
  await Promise.all([
    applyCanonicalTestMigrations(db, bindings.TEST_D1_MIGRATIONS),
    applyEventTestMigrations(env.EVENT_DB, bindings.TEST_EVENT_D1_MIGRATIONS),
    applyRetiredProfileMigrations(
      env.PROFILE_DB,
      bindings.TEST_PROFILE_D1_MIGRATIONS,
      "a".repeat(64),
    ),
  ]);
  await db.batch([
    db.prepare(
      "UPDATE automatch_runtime_control SET backend = 'd1', state = 'active' WHERE singleton = 1",
    ),
    db.prepare(
      "UPDATE invite_source_control SET backend = 'd1', state = 'active', epoch = 1, verified_at_ms = 1, activated_at_ms = 1 WHERE singleton = 1",
    ),
    db
      .prepare(
        "INSERT INTO invite_sources_canonical (invite_id, source_json, revision, updated_at_ms) VALUES (?, ?, 1, 1)",
      )
      .bind(inviteId, JSON.stringify(inviteDocumentFixture({ hostId: uid }))),
  ]);
  authorization = await authorizationFor(uid);
});

beforeEach(async () => {
  await db
    .prepare(
      "UPDATE application_data_control SET phase = 'active', data_epoch = 1, migration_id = NULL",
    )
    .run();
});

function request(path: string, body?: unknown, auth = authorization) {
  const url = new URL(path, "https://api.mons.link");
  return new Request(url, {
    headers: applicationDataHeaders(
      {
        ...(path === historyPath || path === scoresPath
          ? {}
          : { Authorization: auth }),
        Origin: "https://mons.link",
        "Content-Type": "application/json",
      },
      url,
    ),
    ...(body === undefined
      ? {}
      : { method: "POST", body: JSON.stringify(body) }),
  });
}

async function readOnlyFetch(input: Request, expectedGameplayCalls = 2) {
  const metrics: D1TelemetrySummary[] = [];
  const response = await collectD1Telemetry(
    environment,
    (measured) => handleFetch(input, measured, createExecutionContext()),
    { onComplete: (summary) => metrics.push(summary) },
  );
  const gameplay = metrics[0]?.databases.PROFILE_GAMES_DB;
  expect(metrics[0]?.d1.rowsWritten).toBe(0);
  expect(gameplay?.rowsWritten).toBe(0);
  if (
    !["/invites/role/read", "/matches/history"].includes(
      new URL(input.url).pathname,
    )
  ) {
    expect(gameplay).toMatchObject({
      calls: expectedGameplayCalls,
      metadataResults: expectedGameplayCalls,
    });
    if (expectedGameplayCalls === 2) expect(gameplay?.rowsRead).toBe(2);
  }
  return response;
}

it.each([
  ["/leaderboards/read", { type: "rating" }, { profiles: [] }],
  ["/ratings/read", ratingRequest, { ...ratingRequest, state: "pending" }],
  ["/profiles/lookup", { kind: "profile", id: "missing" }, { profile: null }],
  [
    "/profiles/canonical-id",
    { profileIds: ["missing"] },
    { profileIds: [null] },
  ],
  [
    WAGER_FROZEN_READ_PATH,
    { playerUid: uid },
    { playerUid: uid, frozen: createEmptyMaterials(), revision: 0 },
  ],
  ["/auth/identity", undefined, { profile: null }],
  [
    "/auth/methods",
    undefined,
    {
      profileId: null,
      linkedMethods: { apple: false, eth: false, sol: false, x: false },
      appleLinked: false,
    },
  ],
  [
    "/navigation/games/read",
    { limit: 10, cursor: null },
    { items: [], nextCursor: null, hasMore: false },
  ],
  [
    "/invites/role/read",
    { inviteId },
    { inviteId, hostId: uid, guestId: null, actorUid: uid, role: "host" },
  ],
  [historyPath, undefined, { pair: null }],
] as const)(
  "serves %s without gameplay database writes",
  async (path, body, result) => {
    const response = await readOnlyFetch(request(path, body));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, ...result });
  },
);

it("reads a score batch with one query between generation checks", async () => {
  const response = await readOnlyFetch(request(scoresPath), 3);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, scores: [] });
});

it("paginates a linked player's games without admission writes", async () => {
  const loginUid = "c".repeat(28);
  const auth = await authorizationFor(loginUid);
  const profileId = "navigation-owner";
  const timestamps = { createdAtMs: 1, updatedAtMs: 1 };
  await commitCanonicalPlan(env.PROFILE_DB, {
    expectations: [
      { kind: "profile-absent", profileId },
      { kind: "login-owner-absent", loginUid },
    ],
    mutations: [
      {
        kind: "insert-active-profile",
        value: materializeProfileFixture({
          profile: { id: profileId },
          sortPresence: { rating: false },
          ...timestamps,
        }),
      },
      {
        kind: "insert-login-owner",
        value: { loginUid, profileId, ...timestamps },
      },
    ],
  });
  await commitProfileGameProjectionWrites(
    db,
    ["game-c", "game-a", "game-b"].map((projectionId) => ({
      type: "merge" as const,
      profileId,
      projectionId,
      data: projectionDocumentFixture({
        ownerProfileId: profileId,
        hostLoginId: loginUid,
        inviteId: projectionId,
        listSortAt: 1_000,
      }),
    })),
  );

  const page = async (cursor: NavigationGamesCursor | null) => {
    const response = await readOnlyFetch(
      request("/navigation/games/read", { limit: 2, cursor }, auth),
      3,
    );
    expect(response.status).toBe(200);
    const result = await response.json();
    if (!isReadNavigationGamesResponse(result))
      throw new Error("invalid navigation page");
    return result;
  };
  const first = await page(null);
  expect(first.items.map((item) => item.id)).toEqual(["game-a", "game-b"]);
  expect(first.hasMore).toBe(true);
  expect(first.nextCursor?.id).toBe("game-b");
  const second = await page(first.nextCursor);
  expect(second.items.map((item) => item.id)).toEqual(["game-c"]);
  expect(second.hasMore).toBe(false);
});

it.each([
  [eventPath, { eventId, revision: 0, event: null, prizeSelections: {} }],
  [
    "/events/prizes",
    { profileId: null, revision: 0, prizes: {}, nextCursor: null },
  ],
] as const)(
  "serves %s and conditional requests without admission writes",
  async (path, result) => {
    const response = await readOnlyFetch(request(path));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, ...result });
    const conditional = request(path);
    const etag = response.headers.get(EVENT_ETAG_HEADER);
    const bookmark = response.headers.get(EVENT_BOOKMARK_HEADER);
    expect(etag).toBeTruthy();
    expect(bookmark).toBeTruthy();
    conditional.headers.set("If-None-Match", etag!);
    conditional.headers.set(EVENT_BOOKMARK_HEADER, bookmark!);
    const unchanged = await readOnlyFetch(conditional);
    expect(unchanged.status).toBe(304);
    expect(unchanged.headers.get(EVENT_ETAG_HEADER)).toBe(etag);
    expect(unchanged.body).toBeNull();
  },
);

it("preserves authentication and wager ownership checks", async () => {
  const input = request("/leaderboards/read", { type: "rating" });
  input.headers.delete("Authorization");
  const unauthenticated = await readOnlyFetch(input);
  expect(unauthenticated.status).toBe(401);
  const other = request(WAGER_FROZEN_READ_PATH, { playerUid: "b".repeat(28) });
  const forbidden = await readOnlyFetch(other);
  expect(forbidden.status).toBe(403);
});

it("blocks reads before consuming the request body during maintenance", async () => {
  await db
    .prepare(
      "UPDATE application_data_control SET phase = 'closing', migration_id = 'cutover'",
    )
    .run();
  const input = request(WAGER_FROZEN_READ_PATH, { playerUid: uid });
  const response = await handleFetch(
    input,
    environment,
    createExecutionContext(),
  );
  expect(response.status).toBe(503);
  expect(response.headers.get(APPLICATION_DATA_STATUS_HEADER)).toBe(
    "maintenance",
  );
  expect(input.bodyUsed).toBe(false);
});

it.each([
  "phase = 'closing', migration_id = 'cutover'",
  "generation = generation + 1",
  "data_epoch = 0",
])(
  "discards the read response when control changes in flight (%s)",
  async (change) => {
    const response = await handleRequest(
      request("/auth/identity"),
      environment,
      {
        auth: {
          readIdentity: async (loginUid) => {
            const identity = await readAuthIdentityProfile(
              env.PROFILE_DB,
              loginUid,
            );
            await db
              .prepare(`UPDATE application_data_control SET ${change}`)
              .run();
            return identity;
          },
        },
      },
      createExecutionContext(),
    );
    expect(response.status).toBe(503);
    expect(response.headers.get(APPLICATION_DATA_STATUS_HEADER)).toBe(
      "maintenance",
    );
  },
);

it("keeps username mutations under a running HTTP admission", async () => {
  const admission = () =>
    db.prepare("SELECT kind, status FROM application_data_admissions").first();
  let during: unknown;
  const response = await handleRequest(
    request("/profiles/username", { username: "newname" }),
    environment,
    {
      profile: {
        usernameRepository: {
          editUsername: async () => {
            during = await admission();
            return "updated";
          },
        },
      },
    },
    createExecutionContext(),
  );
  expect(response.status).toBe(200);
  expect(during).toEqual({ kind: "http", status: "running" });
  expect(await admission()).toBeNull();
});
