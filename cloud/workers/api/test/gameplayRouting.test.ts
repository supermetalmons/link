import { publicMatchFixture } from "./matchRecordFixture.ts";
import { applicationRequest } from "./testEnv.ts";
import { retainedInviteSourceFixture } from "./inviteDocumentFixture.ts";
import { matchDocumentFixture } from "./matchRecordFixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { decodeAutomatchEntry } from "../../../runtime/automatchRecords.js";
import {
  WAGER_FROZEN_READ_PATH,
  WAGER_STORAGE_VERSION,
  WAGER_STORAGE_VERSION_HEADER,
} from "@mons/shared/wagers";
import { AuthApiFailure } from "../src/authErrors.ts";
import { collectD1Telemetry } from "../src/d1Telemetry.ts";
import {
  decodeAutomatchReceipt,
  decodeGameSessionMutationReceipt,
} from "../src/gameSessionReceiptRecords.ts";
import type { GameplayRepository } from "../src/gameplayRepository.ts";
import { type GameplayRouteDependencies } from "../src/gameplayRoute.ts";
import { prepareGameplayRoute } from "../src/gameplayRoutes/definition.ts";
import { matchRoutes } from "../src/gameplayRoutes/matches.ts";
import { ratingRoutes } from "../src/gameplayRoutes/ratings.ts";
import { navigationRoutes } from "../src/gameplayRoutes/navigation.ts";
import { wagerRoutes } from "../src/gameplayRoutes/wagers.ts";
import type { RatingRepository } from "../src/ratingContracts.ts";
import { handleRequest } from "../src/router.ts";
import { createAutomatchPersistenceStub } from "./automatchPersistenceTestUtils.ts";
import { createMemoryGameplayCoordinationStores } from "./gameplayCoordinationTestUtils.ts";
import { gameplayTestPort } from "./gameSessionTestPorts.ts";
import { TELEGRAM_TEST_ENV, withProfileControl } from "./testEnv.ts";

const operationId = "00000000-0000-4000-8000-000000000001";
const uid = "login-uid";
const presentation = { emojiId: 1, aura: "none" };
const operation = { operationId, inviteId: "invite" };
const matchRequest = { inviteId: "invite", matchId: "invite", playerId: uid };
const timerRequest = { ...matchRequest, opponentId: "opponent-uid" };
const ratingRequest = {
  ...timerRequest,
  inviteId: "auto_invite",
  matchId: "auto_invite",
};
const wagerRequest = { inviteId: "invite", matchId: "invite" };
const match = publicMatchFixture({
  version: 1,
  color: "white",
  emojiId: 1,
  aura: "none",
  gameVariant: "Classic",
  fen: "stored-fen",
  status: "active",
  flatMovesString: "",
  timer: { state: "idle" },
});
const materials = { dust: 0, slime: 0, gum: 0, metal: 0, ice: 0 };

type RouteCase = {
  path: string;
  body: Record<string, unknown>;
  effect: string;
  response?: Record<string, unknown>;
  receipt?: { kind: string; fingerprint: string };
};

const routes: RouteCase[] = [
  {
    path: "/matches/move",
    body: {
      ...matchRequest,
      previousFlatMovesString: "",
      flatMovesString: "move",
      fen: "next-fen",
    },
    effect: "canonical-move",
  },
  {
    path: "/wagers/frozen/read",
    body: { playerUid: uid },
    effect: "frozen-balance",
    response: { ok: true, playerUid: uid, frozen: materials, revision: 7 },
  },
  { path: "/automatch/cancel", body: {}, effect: "automatch-queues" },
  {
    path: "/automatch/start",
    body: presentation,
    effect: "automatch-receipt",
    response: {
      ok: true,
      inviteId: "auto_invite",
      mode: "pending",
      matchedImmediately: false,
    },
  },
  {
    path: "/invites/create",
    body: { ...operation, ...presentation, inviteId: "AbCdEfGhIjK" },
    effect: "invite-create",
    receipt: {
      kind: "invite-create",
      fingerprint:
        "f2677fe974e0b898e810a29726bb129eaae03d29ef1f16e254f46da41fb656ad",
    },
    response: {
      ok: true,
      inviteId: "AbCdEfGhIjK",
      hostId: uid,
      matchId: "AbCdEfGhIjK",
    },
  },
  {
    path: "/invites/join",
    body: { ...operation, ...presentation },
    effect: "invite-join",
    receipt: {
      kind: "invite-join",
      fingerprint:
        "102df5aecd9798a064634879876e66d402d701113c822effea42d08c77488d80",
    },
    response: {
      ok: true,
      inviteId: "invite",
      guestId: uid,
      joined: true,
      matchId: "invite",
    },
  },
  {
    path: "/invites/role/read",
    body: { inviteId: "invite" },
    effect: "invite-role",
    response: {
      ok: true,
      inviteId: "invite",
      hostId: uid,
      guestId: "opponent-uid",
      actorUid: uid,
      role: "host",
    },
  },
  {
    path: "/matches/ensure",
    body: { ...operation, ...presentation, matchId: "invite" },
    effect: "match-ensure",
    receipt: {
      kind: "match-ensure",
      fingerprint:
        "2f8db93619da77ac9954b91d62980c903adc59bf579b5a797d50a9191c1de297",
    },
    response: {
      ok: true,
      inviteId: "invite",
      actorUid: uid,
      matchId: "invite",
      created: false,
      match,
    },
  },
  {
    path: "/matches/surrender",
    body: matchRequest,
    effect: "canonical-surrender",
  },
  {
    path: "/matches/timer/claim",
    body: timerRequest,
    effect: "canonical-timer-claim",
  },
  {
    path: "/matches/timer/start",
    body: timerRequest,
    effect: "canonical-timer-start",
  },
  {
    path: "/navigation/games/read",
    body: { limit: 3, cursor: null },
    effect: "navigation-page",
    response: { ok: true, items: [], nextCursor: null, hasMore: false },
  },
  {
    path: "/navigation/games/remove",
    body: { inviteId: "invite" },
    effect: "navigation-delete",
    response: {
      ok: true,
      skipped: false,
      deleted: true,
      reason: null,
      inviteId: "invite",
    },
  },
  {
    path: "/ratings/read",
    body: ratingRequest,
    effect: "rating-read",
    response: { ...ratingRequest, ok: true, state: "pending" },
  },
  {
    path: "/ratings/update",
    body: ratingRequest,
    effect: "rating-completion",
  },
  {
    path: "/rematches/end",
    body: operation,
    effect: "rematch-end",
    receipt: {
      kind: "rematch-end",
      fingerprint:
        "be05702264e491e2d35142721e69813ea7058d2f7fa140dd588eaf2d7d28cb01",
    },
    response: {
      ok: true,
      inviteId: "invite",
      actorUid: uid,
      rematches: { state: "ended", indices: [] },
    },
  },
  {
    path: "/rematches/propose",
    body: { ...operation, ...presentation },
    effect: "rematch-propose",
    receipt: {
      kind: "rematch-propose",
      fingerprint:
        "3e52e0b465b2a0f1962552970f4cf5b8606efd90cf56d3474ee705b5af5e436c",
    },
    response: {
      ok: true,
      inviteId: "invite",
      actorUid: uid,
      matchId: "invite1",
      rematches: { state: "open", indices: [1] },
      match,
    },
  },
  ...["accept", "cancel", "decline", "send"].map((action) => ({
    path: `/wagers/proposals/${action}`,
    body:
      action === "send"
        ? { ...wagerRequest, material: "dust", count: 1 }
        : wagerRequest,
    effect: `/wagers/proposals/${action}`,
  })),
  {
    path: "/wagers/outcomes/resolve",
    body: wagerRequest,
    effect: "/wagers/outcomes/resolve",
  },
];

function request(path: string, body: unknown = {}, method = "POST"): Request {
  return applicationRequest(`https://api.mons.link${path}`, {
    method,
    headers: {
      Origin: "https://mons.link",
      "Content-Type": "application/json",
      ...(path.startsWith("/wagers/") && path !== WAGER_FROZEN_READ_PATH
        ? { [WAGER_STORAGE_VERSION_HEADER]: WAGER_STORAGE_VERSION }
        : {}),
    },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  });
}

function fixture(route: RouteCase) {
  const effects: string[] = [];
  const pending: Promise<unknown>[] = [];
  const unexpected = async (): Promise<never> => {
    throw new Error("unexpected-routing-effect");
  };
  const failAt = (effect: string): never => {
    effects.push(effect);
    throw new AuthApiFailure(409, "failed-precondition", effect);
  };
  const repository: GameplayRepository = {
    ...gameplayTestPort({
      getPath: unexpected,
      patchRoot: unexpected,
      transactPath: unexpected,
    }),
    wagers: {
      readAgreementFunding: unexpected,
      needsReservationRepair: unexpected,
      readWager: unexpected,
      readWagerSnapshot: unexpected,
    },
    applyWagerTransferOnce: unexpected,
    deleteNavigationGame: async (profileId, inviteId) => {
      assert.deepEqual([profileId, inviteId], ["profile", "invite"]);
      effects.push("navigation-delete");
      return "deleted";
    },
    getNavigationGame: async () => ({ status: "waiting" }),
    getMiningMaterials: unexpected,
    getMiningSnapshot: unexpected,
    readInviteMetadata: async (inviteId) => {
      assert.equal(inviteId, "invite");
      if (route.path === "/invites/role/read") effects.push("invite-role");
      return retainedInviteSourceFixture({
        hostId: uid,
        guestId:
          route.path === "/navigation/games/remove" ? null : "opponent-uid",
      });
    },
    readLoginProfileId: async (loginUid) => {
      assert.equal(loginUid, uid);
      return "profile";
    },
    readProfileOwnershipSnapshot: async (query) => ({
      canonicalProfileIdByProfileId: new Map(
        query.profileIds.map((id) => [id, id]),
      ),
      loginOwnerByUid: new Map(
        query.loginUids.map((id) => [
          id,
          { profileId: "profile", revision: 1 },
        ]),
      ),
      loginUidsByProfileId: new Map([["profile", [...query.loginUids]]]),
      profileById: new Map([
        [
          "profile",
          {
            revision: 1,
            profile: {
              profileId: "profile",
              aura: "none",
              emoji: 1,
              eth: "",
              sol: "",
              username: "",
              rating: 0,
            },
          },
        ],
      ]),
    }),
    listAutomatchEntriesByLogin: async (loginUid) => {
      assert.equal(loginUid, uid);
      return failAt("automatch-queues");
    },
    readAutomatchInvite: async (inviteId) => {
      assert.equal(inviteId, "invite");
      return {
        entry: decodeAutomatchEntry(null),
        invite: await repository.readInviteMetadata(inviteId),
      };
    },
    readAutomatchReceipt: async (id) => {
      assert.equal(id, operationId);
      effects.push(route.effect);
      assert.equal(route.path, "/automatch/start");
      return decodeAutomatchReceipt({
        schemaVersion: 2,
        effects: { state: "enabled" },
        kind: "automatch-start",
        operationId,
        requesterUid: uid,
        inviteId: "auto_invite",
        completedAtMs: 1,
        ...presentation,
        profileProjectionRequestId: null,
        telegramProjection: false,
        response: route.response,
      });
    },
    readGameSessionMutationReceipt: async (id) => {
      assert.equal(id, operationId);
      effects.push(route.effect);
      assert.ok(route.receipt);
      return decodeGameSessionMutationReceipt({
        schemaVersion: 2,
        effects: { state: "enabled" },
        ...operation,
        inviteId: route.body.inviteId,
        ...route.receipt,
        requesterUid: uid,
        completedAtMs: 1,
        projectionRequestId: null,
        response: route.response,
      });
    },
    automatchPersistence: createAutomatchPersistenceStub(),
  };
  const ratingRepository: RatingRepository = {
    readWagerAgreement: async () => null,
    ...repository,
    putEventProgressOutbox: unexpected,
    readInviteMetadata: async (inviteId) => {
      assert.equal(inviteId, "auto_invite");
      return retainedInviteSourceFixture({
        hostId: uid,
        guestId: "opponent-uid",
      });
    },
    hasCompletedRatingUpdate: async (inviteId, matchId) => {
      assert.deepEqual([inviteId, matchId], ["auto_invite", "auto_invite"]);
      return failAt("rating-completion");
    },
    applyFebruaryChallengeReplay: unexpected,
    finalizeRatingUpdate: unexpected,
    readRatingUpdate: unexpected,
    tryAcquireRatingLease: unexpected,
  };
  const dependencies: GameplayRouteDependencies = {
    repository,
    ratingRepository,
    coordination: createMemoryGameplayCoordinationStores(),
    verifyIdentity: async () => ({ uid }),
    logFailure: (kind) => {
      effects.push(`unexpected-failure:${kind}`);
    },
    readMatchRatings: async (_db, input) => {
      assert.deepEqual(input, ratingRequest);
      effects.push("rating-read");
      return { ...input, ok: true, state: "pending" };
    },
    readNavigationPage: async (_db, profileId, limit, cursor) => {
      assert.deepEqual([profileId, limit, cursor], ["profile", 3, null]);
      effects.push("navigation-page");
      return { ok: true, items: [], nextCursor: null, hasMore: false };
    },
    move: {
      submitCanonical: async (body) => {
        assert.deepEqual(body, { ...route.body, opponentId: "opponent-uid" });
        return failAt("canonical-move");
      },
    },
    surrender: {
      surrenderCanonical: async (body) => {
        assert.deepEqual(body, route.body);
        return failAt("canonical-surrender");
      },
    },
    timer: {
      startCanonical: async (body) => {
        assert.deepEqual(body, route.body);
        return failAt("canonical-timer-start");
      },
      claimCanonical: async (body) => {
        assert.deepEqual(body, route.body);
        return failAt("canonical-timer-claim");
      },
    },
    wagerReservations: {
      readBalance: async (playerUid) => {
        assert.equal(playerUid, uid);
        effects.push("frozen-balance");
        return { frozen: materials, revision: 7 };
      },
      run: async (kind) => failAt(kind),
    },
  };
  return {
    dependencies,
    effects,
    pending,
    context: {
      waitUntil: (work: Promise<unknown>) => {
        pending.push(work);
      },
    },
  };
}

test("top-level router dispatches every gameplay endpoint to its domain behavior", async (t) => {
  for (const route of routes) {
    await t.test(route.path, async () => {
      const f = fixture(route);
      const path =
        route.path === "/automatch/start"
          ? `${route.path}?operationId=${operationId}`
          : route.path;
      const response = await handleRequest(
        request(path, route.body),
        TELEGRAM_TEST_ENV,
        { gameplay: f.dependencies },
        f.context,
      );
      await Promise.all(f.pending);
      assert.equal(response.status, route.response ? 200 : 409);
      assert.deepEqual(
        await response.json(),
        route.response || {
          ok: false,
          error: "failed-precondition",
          message: route.effect,
        },
      );
      assert.deepEqual(f.effects, [route.effect]);
      assert.equal(
        response.headers.get("Access-Control-Allow-Origin"),
        "https://mons.link",
      );
      assert.equal(response.headers.get("Cache-Control"), "no-store");
    });
  }
});

test("gameplay routes only construct coordination used by their domain", async (t) => {
  const lockPaths = new Set([
    "/automatch/cancel",
    "/automatch/start",
    "/invites/create",
    "/invites/join",
    "/matches/ensure",
    "/rematches/end",
    "/rematches/propose",
    "/wagers/proposals/accept",
    "/wagers/proposals/cancel",
    "/wagers/proposals/decline",
    "/wagers/proposals/send",
  ]);
  for (const route of routes) {
    await t.test(route.path, async () => {
      const f = fixture(route);
      const coordination = createMemoryGameplayCoordinationStores();
      const usesLocks = lockPaths.has(route.path);
      let decoratedLocks = 0;
      const repository = f.dependencies.repository!;
      const dependencies: GameplayRouteDependencies = {
        ...f.dependencies,
        get coordination() {
          assert.ok(usesLocks, "unexpected coordination");
          return {
            get mutationLocks() {
              assert.ok(usesLocks, "unexpected mutation locks");
              return coordination.mutationLocks;
            },
          };
        },
        repository: {
          ...repository,
          automatchPersistence: {
            ...repository.automatchPersistence,
            decorateLocks(locks) {
              assert.ok(usesLocks, "unexpected lock decoration");
              assert.strictEqual(locks, coordination.mutationLocks);
              decoratedLocks++;
              return repository.automatchPersistence.decorateLocks(locks);
            },
          },
        },
      };
      const env: Env = {
        ...TELEGRAM_TEST_ENV,
        get EVENT_DB(): D1Database {
          throw new Error("unexpected-event-database");
        },
      };
      const path =
        route.path === "/automatch/start"
          ? `${route.path}?operationId=${operationId}`
          : route.path;
      const response = await handleRequest(
        request(path, route.body),
        env,
        { gameplay: dependencies },
        f.context,
      );
      await Promise.all(f.pending);
      assert.equal(response.status, route.response ? 200 : 409);
      assert.deepEqual(f.effects, [route.effect]);
      assert.equal(decoratedLocks, usesLocks ? 1 : 0);
    });
  }
});

test("invalid gameplay bodies do not construct domain coordination", async (t) => {
  for (const path of [
    "/automatch/start",
    "/invites/create",
    "/matches/ensure",
    "/ratings/read",
    "/ratings/update",
    "/wagers/proposals/send",
  ]) {
    await t.test(path, async () => {
      const f = fixture(routes.find((route) => route.path === path)!);
      const response = await handleRequest(
        request(
          path === "/automatch/start"
            ? `${path}?operationId=${operationId}`
            : path,
          null,
        ),
        TELEGRAM_TEST_ENV,
        {
          gameplay: {
            ...f.dependencies,
            get coordination(): NonNullable<
              GameplayRouteDependencies["coordination"]
            > {
              return assert.fail("invalid request constructed coordination");
            },
          },
        },
        f.context,
      );
      assert.equal(response.status, 400);
      assert.deepEqual(f.effects, []);
      assert.deepEqual(f.pending, []);
    });
  }
});

test("wager authentication and client version precede profile gates and body parsing", async (t) => {
  for (const route of routes.filter(
    ({ path }) =>
      path.startsWith("/wagers/") && path !== WAGER_FROZEN_READ_PATH,
  )) {
    for (const authenticated of [false, true]) {
      await t.test(
        `${route.path}: authenticated=${authenticated}`,
        async () => {
          const f = fixture(route);
          let reservationReads = 0;
          const input = applicationRequest(
            `https://api.mons.link${route.path}`,
            {
              method: "POST",
              headers: { Origin: "https://mons.link" },
              body: "invalid-json",
            },
          );
          const response = await handleRequest(
            input,
            withProfileControl(
              {
                ...TELEGRAM_TEST_ENV,
                AUTH_RATE_LIMITER: {
                  limit: async () => assert.fail("unexpected rate limit"),
                },
              },
              "frozen",
            ),
            {
              gameplay: {
                ...f.dependencies,
                get wagerReservations() {
                  reservationReads++;
                  assert.ok(f.dependencies.wagerReservations);
                  return f.dependencies.wagerReservations;
                },
                verifyIdentity: async () => {
                  if (!authenticated)
                    throw new AuthApiFailure(
                      401,
                      "unauthenticated",
                      "authentication-required",
                    );
                  return { uid };
                },
              },
            },
            f.context,
          );
          assert.equal(response.status, authenticated ? 409 : 401);
          assert.deepEqual(
            await response.json(),
            authenticated
              ? {
                  ok: false,
                  error: "client-update-required",
                  message: "Reload this page to continue wagering.",
                }
              : {
                  ok: false,
                  error: "unauthenticated",
                  message: "authentication-required",
                },
          );
          assert.equal(reservationReads, authenticated ? 1 : 0);
          assert.equal(input.bodyUsed, false);
          assert.deepEqual(f.effects, []);
        },
      );
    }
  }
});

test("wager outcome limiting stays between profile admission and body parsing", async (t) => {
  for (const entry of [
    {
      path: "/wagers/outcomes/resolve",
      state: "frozen" as const,
      status: 503,
      error: "unavailable",
      message: "profile-writes-disabled",
      rateCalls: 0,
      bodyUsed: false,
    },
    {
      path: "/wagers/outcomes/resolve",
      state: "active" as const,
      status: 429,
      error: "resource-exhausted",
      message: "Too many wager resolution attempts.",
      rateCalls: 1,
      bodyUsed: false,
    },
    {
      path: "/wagers/proposals/send",
      state: "active" as const,
      status: 400,
      error: "invalid-argument",
      message: "invalid-request",
      rateCalls: 0,
      bodyUsed: true,
    },
  ]) {
    await t.test(`${entry.path}: ${entry.state}`, async () => {
      const f = fixture(routes.find((route) => route.path === entry.path)!);
      const rateKeys: string[] = [];
      const input = applicationRequest(`https://api.mons.link${entry.path}`, {
        method: "POST",
        headers: {
          Origin: "https://mons.link",
          [WAGER_STORAGE_VERSION_HEADER]: WAGER_STORAGE_VERSION,
        },
        body: "invalid-json",
      });
      const response = await handleRequest(
        input,
        withProfileControl(
          {
            ...TELEGRAM_TEST_ENV,
            AUTH_RATE_LIMITER: {
              limit: async ({ key }) => {
                rateKeys.push(key);
                return { success: false };
              },
            },
          },
          entry.state,
        ),
        { gameplay: f.dependencies },
        f.context,
      );
      assert.equal(response.status, entry.status);
      assert.deepEqual(await response.json(), {
        ok: false,
        error: entry.error,
        message: entry.message,
      });
      assert.equal(rateKeys.length, entry.rateCalls);
      if (entry.rateCalls) assert.deepEqual(rateKeys, [`wager-resolve:${uid}`]);
      assert.equal(input.bodyUsed, entry.bodyUsed);
      assert.deepEqual(f.effects, []);
    });
  }
});

test("default gameplay repository construction does not access the event database", async () => {
  let rateLimited = false;
  const env: Env = {
    ...TELEGRAM_TEST_ENV,
    get EVENT_DB(): D1Database {
      throw new Error("unexpected-event-database");
    },
    AUTH_RATE_LIMITER: {
      async limit() {
        rateLimited = true;
        return { success: false };
      },
    },
  };
  const response = await handleRequest(
    request(`/automatch/start?operationId=${operationId}`, presentation),
    env,
    {
      gameplay: {
        verifyIdentity: async () => ({ uid }),
        logFailure: assert.fail,
      },
    },
    { waitUntil: () => assert.fail("unexpected-background-work") },
  );
  assert.equal(response.status, 429);
  assert.equal(rateLimited, true);
  assert.deepEqual(await response.json(), {
    ok: false,
    error: "resource-exhausted",
    message: "Too many game session attempts.",
  });
});

type MatchControlState = "active" | "draining" | "frozen" | "unreadable";
const movesActive = { move_state: "active", move_revision: 1 };
const movesFrozen = { move_state: "frozen", move_revision: 2 };

test("move requests batch the first match control read, recheck before dispatch and release admission", async () => {
  const route = routes.find(({ path }) => path === "/matches/move")!;
  const f = fixture(route);
  f.dependencies.move = {
    submitCanonical: async ({ inviteId, matchId, playerId }) => ({
      ok: true,
      inviteId,
      matchId,
      actorUid: playerId,
      outcome: "applied",
    }),
  };
  const counts: number[] = [];
  const response = await collectD1Telemetry(
    TELEGRAM_TEST_ENV,
    (env) =>
      handleRequest(
        request(route.path, route.body),
        env,
        { gameplay: f.dependencies },
        f.context,
      ),
    { onComplete: ({ d1 }) => counts.push(d1.calls, d1.metadataResults) },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(counts, [3, 5]);
});

test("a failed move batch only rechecks application control and never retries the insert", async () => {
  for (const state of [
    "active",
    "unavailable",
    "closing",
    "wrong epoch",
    "invalid",
  ]) {
    const base: D1Database = TELEGRAM_TEST_ENV.PROFILE_GAMES_DB;
    const calls: string[] = [];
    const database: D1Database = {
      ...TELEGRAM_TEST_ENV.PROFILE_GAMES_DB,
      prepare: () => assert.fail("unexpected admission write"),
      withSession(constraint) {
        assert.equal(constraint, "first-primary");
        const session = base.withSession(constraint);
        return {
          prepare: (query) => {
            const statement = session.prepare(query);
            if (!calls.length) return statement;
            calls.push(query);
            return {
              bind: statement.bind.bind(statement),
              first: statement.first.bind(statement),
              run: statement.run.bind(statement),
              raw: statement.raw.bind(statement),
              async all<T>() {
                if (state === "unavailable") throw new Error("unavailable");
                const result = await statement.all<T>();
                if (state === "invalid") result.results = [];
                if (state === "closing")
                  Object.assign(result.results[0]!, {
                    phase: "closing",
                    migration_id: "maintenance",
                  });
                if (state === "wrong epoch")
                  Object.assign(result.results[0]!, { data_epoch: 0 });
                return result;
              },
            };
          },
          getBookmark: () => null,
          async batch(inputs) {
            calls.push(`batch:${inputs.length}`);
            throw new Error("batch-failed");
          },
        };
      },
    };
    const input = request("/matches/move");
    const response = await handleRequest(
      input,
      { ...TELEGRAM_TEST_ENV, PROFILE_GAMES_DB: database },
      {},
      { waitUntil: () => assert.fail("unexpected background work") },
    );
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("Retry-After"), "60");
    assert.deepEqual(
      await response.json(),
      state === "active"
        ? {
            ok: false,
            error: "unavailable",
            message: "match-state-control-unavailable",
          }
        : { ok: false, error: "maintenance", dataEpoch: 1 },
    );
    assert.equal(input.bodyUsed, false);
    assert.equal(calls.length, 2);
    assert.equal(calls[0], "batch:3");
    assert.match(calls[1]!, /^SELECT .* FROM application_data_control /);
  }
});

test("a confirmed move admission is released even if the match control result is malformed", async () => {
  for (const failure of ["missing", "empty", "invalid", "extra"]) {
    const base: D1Database = TELEGRAM_TEST_ENV.PROFILE_GAMES_DB;
    const statements: string[] = [];
    const database: D1Database = {
      ...TELEGRAM_TEST_ENV.PROFILE_GAMES_DB,
      prepare(query) {
        statements.push(query);
        return base.prepare(query);
      },
      withSession(constraint) {
        assert.equal(constraint, "first-primary");
        const session = base.withSession(constraint);
        return {
          prepare: (query) => session.prepare(query),
          getBookmark: () => session.getBookmark(),
          async batch<T>(inputs: D1PreparedStatement[]) {
            assert.equal(inputs.length, 3);
            const results = await session.batch<T>(inputs);
            if (failure === "missing") results.pop();
            if (failure === "empty") results[2]!.results = [];
            if (failure === "invalid")
              results[2]!.results = results[0]!.results;
            if (failure === "extra") results.push(results[2]!);
            return results;
          },
        };
      },
    };
    const input = request("/matches/move");
    const response = await handleRequest(
      input,
      { ...TELEGRAM_TEST_ENV, PROFILE_GAMES_DB: database },
      {
        gameplay: {
          verifyIdentity: async () => assert.fail("unexpected authentication"),
        },
      },
      { waitUntil: () => assert.fail("unexpected background work") },
    );
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      ok: false,
      error: "unavailable",
      message: "match-state-control-unavailable",
    });
    assert.equal(input.bodyUsed, false);
    assert.equal(statements.length, 1);
    assert.match(statements[0]!, /^DELETE FROM application_data_admissions/);
  }
});

function withMatchControl(
  state: MatchControlState | (() => MatchControlState),
  epoch = () => 2,
  moveControl: () => { move_state: unknown; move_revision: unknown } = () =>
    movesActive,
) {
  let reads = 0;
  const base = TELEGRAM_TEST_ENV.PROFILE_GAMES_DB;
  const prepare = (query: string): D1PreparedStatement => {
    const statement = base.prepare(query);
    if (!query.includes("match_state_control")) return statement;
    return {
      bind: statement.bind.bind(statement),
      first: statement.first.bind(statement),
      raw: statement.raw.bind(statement),
      run: statement.run.bind(statement),
      all: async <T>() => {
        reads += 1;
        const currentState = typeof state === "function" ? state() : state;
        if (currentState === "unreadable")
          throw new Error("database-unavailable");
        return {
          success: true,
          results: [
            {
              backend: "durable",
              state: currentState,
              epoch: epoch(),
              freeze_generation: 0,
              ...(query.includes("move_write_control") ? moveControl() : {}),
            } as T,
          ],
          meta: {
            changed_db: false,
            changes: 0,
            duration: 0,
            last_row_id: 0,
            rows_read: 1,
            rows_written: 0,
            size_after: 0,
          },
        };
      },
    };
  };
  const db: D1Database = {
    ...base,
    prepare,
    withSession: () => ({
      prepare,
      batch: base.batch,
      getBookmark: () => null,
    }),
  };
  return {
    env: { ...TELEGRAM_TEST_ENV, PROFILE_GAMES_DB: db },
    reads: () => reads,
  };
}

for (const [change, gate, override] of [
  ["match freeze", null, false],
  ["move freeze", movesFrozen, false],
  ["move freeze with custom submit", movesFrozen, true],
  ["freeze and resume", { move_state: "active", move_revision: 3 }, false],
] as const) {
  test(`moves reject a late ${change} before dispatch`, async (t) => {
    const route = routes.find(({ path }) => path === "/matches/move")!;
    const f = fixture(route);
    if (!override) delete f.dependencies.move;
    let changed = false;
    const control = withMatchControl(
      () => (changed && !gate ? "frozen" : "active"),
      undefined,
      () => (changed && gate ? gate : movesActive),
    );
    const room = t.mock.fn(() => assert.fail("unexpected room access"));
    f.dependencies.assertMutationAllowed = async () => {
      await setImmediate();
      changed = true;
    };
    const response = await handleRequest(
      request(route.path, route.body),
      {
        ...control.env,
        INVITE_REACTIONS: { ...control.env.INVITE_REACTIONS, getByName: room },
      },
      { gameplay: f.dependencies },
      f.context,
    );
    assert.equal(response.status, 503);
    assert.equal(control.reads(), 2);
    assert.equal(room.mock.callCount(), 0);
    if (gate) {
      assert.deepEqual(f.effects, []);
      assert.equal(response.headers.get("Retry-After"), "60");
      assert.deepEqual(await response.json(), {
        ok: false,
        error: "unavailable",
        message: "profile-writes-disabled",
      });
    }
  });
}

for (const [name, gate, authenticated] of [
  ["unauthenticated", movesFrozen, false],
  ["frozen", movesFrozen, true],
  ["missing", { move_state: null, move_revision: null }, true],
  ["unknown state", { move_state: "invalid", move_revision: 1 }, true],
  ["invalid revision", { move_state: "active", move_revision: "1" }, true],
  ["even revision", { move_state: "active", move_revision: 2 }, true],
  ["negative revision", { move_state: "active", move_revision: -1 }, true],
] as const) {
  test(`move gate rejects ${name} before reading the body`, async () => {
    const control = withMatchControl("active", undefined, () => gate);
    const input = request("/matches/move");
    const response = await handleRequest(
      input,
      control.env,
      authenticated
        ? { gameplay: { verifyIdentity: async () => ({ uid }) } }
        : {},
      { waitUntil: () => assert.fail("unexpected background work") },
    );
    assert.equal(response.status, authenticated ? 503 : 401);
    assert.equal(control.reads(), 1);
    assert.equal(input.bodyUsed, false);
    assert.equal(response.headers.has("Server-Timing"), false);
    assert.equal(
      response.headers.get("Retry-After"),
      authenticated ? "60" : null,
    );
    assert.deepEqual(await response.json(), {
      ok: false,
      error: authenticated ? "unavailable" : "unauthenticated",
      message: authenticated
        ? "profile-writes-disabled"
        : "authentication-required",
    });
  });
}

for (const changeEpoch of [false, true]) {
  test(
    changeEpoch
      ? "match mutations reject an authority epoch change during authentication"
      : "match mutations use two authority reads and preserve the admitted epoch",
    async (t) => {
      const cases = [
        {
          path: "/matches/move",
          method: "submitCanonicalMove",
          result: {
            ok: true,
            inviteId: "invite",
            matchId: "invite",
            actorUid: uid,
            outcome: "applied",
          },
        },
        {
          path: "/matches/surrender",
          method: "surrenderCanonicalMatch",
          result: {
            ok: true,
            inviteId: "invite",
            matchId: "invite",
            actorUid: uid,
          },
        },
        {
          path: "/matches/timer/start",
          method: "startCanonicalMatchTimer",
          result: {
            ok: true,
            timer: { state: "running", turnNumber: 1, deadlineAtMs: 100000 },
            duration: 90_000,
          },
        },
        {
          path: "/matches/timer/claim",
          method: "claimCanonicalMatchTimer",
          result: { ok: true },
        },
      ];
      for (const entry of cases) {
        await t.test(entry.path, async () => {
          const route = routes.find(({ path }) => path === entry.path);
          assert.ok(route);
          const f = fixture(route);
          let epoch = 2;
          const control = withMatchControl("active", () => epoch);
          const calls: unknown[] = [];
          let roomCalls = 0;
          const env: Env = {
            ...control.env,
            INVITE_REACTIONS: new Proxy(control.env.INVITE_REACTIONS, {
              get(target, property, receiver) {
                if (property === "getByName") {
                  return (inviteId: string) => {
                    roomCalls++;
                    assert.equal(inviteId, "invite");
                    return {
                      [entry.method]: async (input: unknown) => {
                        calls.push(input);
                        return { ok: true, value: entry.result };
                      },
                    };
                  };
                }
                return Reflect.get(target, property, receiver);
              },
            }),
          };
          const defaultGameplay = { ...f.dependencies };
          delete defaultGameplay.move;
          delete defaultGameplay.surrender;
          delete defaultGameplay.timer;
          const response = await handleRequest(
            request(route.path, route.body),
            env,
            {
              gameplay: {
                ...defaultGameplay,
                verifyIdentity: async () => {
                  if (changeEpoch) epoch = 3;
                  return { uid };
                },
              },
            },
            f.context,
          );
          await Promise.all(f.pending);
          assert.equal(control.reads(), 2);
          assert.equal(response.status, changeEpoch ? 503 : 200);
          const timing = response.headers.get("Server-Timing");
          if (!changeEpoch && entry.path === "/matches/move") {
            assert.ok(timing);
            const phases = timing.split(", ").map((metric) => {
              assert.match(metric, /^[a-z-]+;dur=\d+\.\d$/);
              return metric.split(";")[0];
            });
            assert.deepEqual(phases.sort(), ["match", "submit", "total"]);
          } else {
            assert.equal(timing, null);
          }
          assert.deepEqual(
            await response.json(),
            changeEpoch
              ? {
                  ok: false,
                  error: "unavailable",
                  message: "gameplay-service-unavailable",
                }
              : entry.result,
          );
          assert.equal(roomCalls, changeEpoch ? 0 : 1);
          assert.deepEqual(
            calls,
            changeEpoch
              ? []
              : [
                  {
                    ...route.body,
                    epoch: 2,
                    ...(entry.path === "/matches/move" && {
                      opponentId: "opponent-uid",
                    }),
                    ...(entry.path === "/matches/timer/claim"
                      ? { eventId: null }
                      : {}),
                  },
                ],
          );
        });
      }
    },
  );
}

for (const state of ["frozen", "draining", "unreadable"] as const) {
  test(`match ensure rejects ${state} authority after authentication before committing a receipt`, async () => {
    const route = routes.find(({ path }) => path === "/matches/ensure");
    assert.ok(route);
    const f = fixture(route);
    let authenticated = false;
    let committed = false;
    const control = withMatchControl(() => (authenticated ? state : "active"));
    const response = await handleRequest(
      request(route.path, route.body),
      control.env,
      {
        gameplay: {
          ...f.dependencies,
          verifyIdentity: async () => {
            authenticated = true;
            return { uid };
          },
          repository: {
            ...f.dependencies.repository!,
            readGameSessionMutationReceipt: async () =>
              decodeGameSessionMutationReceipt(null),
            readMatchRecord: async () => matchDocumentFixture(match),
            commitSessionChanges: async () => {
              committed = true;
            },
          },
        },
      },
      f.context,
    );
    await Promise.all(f.pending);
    assert.equal(response.status, 503);
    assert.equal(control.reads(), 2);
    assert.equal(committed, false);
    assert.deepEqual(await response.json(), {
      ok: false,
      error: "unavailable",
      message: "gameplay-service-unavailable",
    });
  });
}

const readPaths = new Set([
  "/ratings/read",
  "/wagers/frozen/read",
  "/invites/role/read",
  "/navigation/games/read",
]);
const unknownPaths = [
  "/matches/move/extra",
  "/invites/role",
  "/navigation/games",
  "/wagers/proposals/unknown",
];

for (const state of ["frozen", "unreadable"] as const) {
  test(`top-level router blocks all gameplay mutations before authentication when match control is ${state}`, async (t) => {
    for (const route of routes.filter(({ path }) => !readPaths.has(path))) {
      await t.test(route.path, async () => {
        const control = withMatchControl(state);
        let authenticated = false;
        const response = await handleRequest(
          request(route.path),
          control.env,
          {
            gameplay: {
              verifyIdentity: async () => {
                authenticated = true;
                throw new Error("unexpected-authentication");
              },
            },
          },
          { waitUntil: () => undefined },
        );
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), {
          ok: false,
          error: "unavailable",
          message:
            state === "frozen"
              ? "match-state-writes-disabled"
              : "match-state-control-unavailable",
        });
        assert.equal(control.reads(), 1);
        assert.equal(authenticated, false);
        assert.equal(response.headers.get("Retry-After"), "60");
        assert.equal(
          response.headers.get("Access-Control-Allow-Origin"),
          "https://mons.link",
        );
      });
    }
  });
}

test("reads, preflights, other methods, and nearby unknown paths bypass match mutation authority", async (t) => {
  const cases = [
    ...[...readPaths].map((path) => ({
      path,
      method: "POST",
      status: 401,
      authenticate: true,
    })),
    ...routes.flatMap(({ path }) => [
      { path, method: "OPTIONS", status: 204, authenticate: false },
      { path, method: "GET", status: 405, authenticate: false },
    ]),
    ...unknownPaths.map((path) => ({
      path,
      method: "POST",
      status: 404,
      authenticate: false,
    })),
  ];
  for (const entry of cases) {
    await t.test(`${entry.method} ${entry.path}`, async () => {
      const control = withMatchControl("unreadable");
      let authenticated = false;
      const response = await handleRequest(
        request(entry.path, {}, entry.method),
        control.env,
        {
          gameplay: {
            verifyIdentity: async () => {
              authenticated = true;
              throw new AuthApiFailure(
                401,
                "unauthenticated",
                "test-authentication",
              );
            },
          },
        },
        { waitUntil: () => undefined },
      );
      assert.equal(response.status, entry.status);
      assert.equal(control.reads(), 0);
      assert.equal(authenticated, entry.authenticate);
      assert.equal(response.headers.get("Retry-After"), null);
      if (entry.status === 404)
        assert.deepEqual(await response.json(), {
          ok: false,
          error: "not-found",
        });
    });
  }
});

test("frozen wager balance reads need neither mutation authority nor a client version", async () => {
  const route = routes.find(({ path }) => path === WAGER_FROZEN_READ_PATH)!;
  const f = fixture(route);
  const control = withMatchControl("unreadable");
  const response = await handleRequest(
    request(route.path, route.body),
    withProfileControl(control.env, "frozen"),
    { gameplay: f.dependencies },
    f.context,
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), route.response);
  assert.deepEqual(f.effects, ["frozen-balance"]);
  assert.equal(control.reads(), 0);
});

test("gameplay telemetry wraps only the declared POST routes, including early failures", async (t) => {
  t.mock.method(Math, "random", () => 0);
  const logs: Array<Record<string, unknown>> = [];
  t.mock.method(console, "info", (value: string) => {
    logs.push(JSON.parse(value));
  });
  const cases = [
    ...["/automatch/start", "/ratings/update"].flatMap((path) => [
      { path, method: "OPTIONS", state: "active" as const, status: 204 },
      { path, method: "GET", state: "active" as const, status: 405 },
      { path, method: "POST", state: "active" as const, status: 401 },
      { path, method: "POST", state: "frozen" as const, status: 503 },
      {
        path: `${path}/extra`,
        method: "POST",
        state: "active" as const,
        status: 404,
      },
    ]),
    {
      path: "/automatch/cancel",
      method: "POST",
      state: "active" as const,
      status: 401,
    },
  ];
  for (const entry of cases) {
    await t.test(`${entry.method} ${entry.path}: ${entry.state}`, async () => {
      logs.length = 0;
      const control = withMatchControl(entry.state);
      let authentications = 0;
      const input = applicationRequest(`https://api.mons.link${entry.path}`, {
        method: entry.method,
        headers: { Origin: "https://mons.link" },
        ...(entry.method === "POST" ? { body: "invalid-json" } : {}),
      });
      const response = await handleRequest(
        input,
        control.env,
        {
          gameplay: {
            verifyIdentity: async () => {
              authentications++;
              throw new AuthApiFailure(401, "unauthenticated", "test-auth");
            },
          },
        },
        { waitUntil: () => assert.fail("unexpected background work") },
      );
      assert.equal(response.status, entry.status);
      assert.equal(authentications, entry.status === 401 ? 1 : 0);
      assert.equal(input.bodyUsed, false);
      const measured =
        entry.method === "POST" &&
        ["/automatch/start", "/ratings/update"].includes(entry.path);
      assert.equal(logs.length, measured ? 1 : 0);
      const automatch = measured && entry.path === "/automatch/start";
      if (measured) {
        assert.equal(logs[0]!.status, entry.status);
        assert.equal(
          logs[0]!.event,
          automatch ? "automatch_timing" : "d1_timing",
        );
        if (!automatch) assert.equal(logs[0]!.operation, "ratings.update");
      }
      assert.equal(response.headers.has("Server-Timing"), automatch);
      assert.equal(response.headers.has("Timing-Allow-Origin"), automatch);
      if (automatch)
        assert.equal(
          response.headers.get("Access-Control-Expose-Headers"),
          "Retry-After, Server-Timing",
        );
    });
  }
});

test("gameplay request normalization preserves domain payloads and rejects noncanonical timer identifiers", async (t) => {
  const cases = [
    ...["/matches/timer/start", "/matches/timer/claim", "/ratings/update"].map(
      (path) => ({ path, body: timerRequest }),
    ),
    ...[
      "/wagers/proposals/accept",
      "/wagers/proposals/cancel",
      "/wagers/proposals/decline",
      "/wagers/outcomes/resolve",
    ].map((path) => ({ path, body: wagerRequest })),
    {
      path: "/wagers/proposals/send",
      body: { ...wagerRequest, material: "dust", count: 2 },
    },
    { path: "/navigation/games/remove", body: { inviteId: "invite" } },
  ];
  for (const entry of cases) {
    await t.test(entry.path, async () => {
      const padded = Object.fromEntries(
        Object.entries(entry.body).map(([key, value]) => [
          key,
          key.endsWith("Id") ? ` ${value} ` : value,
        ]),
      );
      const f = fixture(routes.find((route) => route.path === entry.path)!);
      const input = request(entry.path, padded);
      const route = [
        ...matchRoutes,
        ...ratingRoutes,
        ...navigationRoutes,
        ...wagerRoutes,
      ].find((route) => route.path === entry.path)!;
      if (
        entry.path === "/matches/timer/start" ||
        entry.path === "/matches/timer/claim"
      ) {
        await assert.rejects(
          prepareGameplayRoute(
            input,
            route.bindRequest({
              request: input,
              env: TELEGRAM_TEST_ENV,
              ctx: f.context,
              dependencies: f.dependencies,
              pathname: entry.path,
              identity: { uid },
              repository: f.dependencies.repository!,
            }),
          ),
          /invalid-request/,
        );
        assert.deepEqual(f.effects, []);
        return;
      }
      assert.deepEqual(
        (
          await prepareGameplayRoute(
            input,
            route.bindRequest({
              request: input,
              env: TELEGRAM_TEST_ENV,
              ctx: f.context,
              dependencies: f.dependencies,
              pathname: entry.path,
              identity: { uid },
              repository: f.dependencies.repository!,
            }),
          )
        ).body,
        entry.body,
      );
      assert.deepEqual(f.effects, []);
    });
  }
});

test("an older room rejecting the admitted move envelope is retryable without resubmitting a move", async () => {
  const route = routes.find(({ path }) => path === "/matches/move")!;
  for (const current of [false, true]) {
    const f = fixture(route);
    const control = withMatchControl("active", () => 2);
    let calls = 0;
    const env: Env = {
      ...control.env,
      INVITE_REACTIONS: new Proxy(control.env.INVITE_REACTIONS, {
        get(target, property, receiver) {
          if (property !== "getByName")
            return Reflect.get(target, property, receiver);
          return () => ({
            async submitCanonicalMove(input: { opponentId: string }) {
              calls++;
              assert.equal(input.opponentId, "opponent-uid");
              return {
                ok: false,
                status: 400,
                code: "invalid-argument",
                message: "invalid-request",
                ...(current && { admissionVersion: 1 }),
              };
            },
          });
        },
      }),
    };
    const gameplay = { ...f.dependencies };
    delete gameplay.move;
    const response = await handleRequest(
      request(route.path, route.body),
      env,
      { gameplay },
      f.context,
    );
    assert.equal(response.status, current ? 400 : 503);
    assert.equal(
      (await response.json<{ error: string }>()).error,
      current ? "invalid-argument" : "unavailable",
    );
    assert.equal(calls, 1);
  }
});
