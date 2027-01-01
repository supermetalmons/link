import { timerClaimFixture } from "../test/matchClaimFixture.ts";
import { classic, opening } from "./roundFixture.ts";
import { applyCanonicalTestMigrations } from "./canonicalTestMigrations.ts";
import { canonicalScoreMatchPair } from "../../../../test/fixtures/completedMatchPair.mjs";
import { runCanonicalMatchAlarm as runDurableObjectAlarm } from "./canonicalMatchTestFixture.ts";
import {
  activateCanonicalApplicationFixture,
  rawApplicationRoom,
} from "./applicationRoomFixture.ts";
import { createStoredPlayerProfile } from "../src/profileCanonical/contracts.ts";
import { createDefaultProfileAppearance } from "@mons/shared/appearance";
import { eventDocumentFixture } from "../test/eventCompatibilityFixture.ts";
import { canonicalMatchEnvironment } from "./canonicalMatchTestFixture.ts";
import {
  admittedLocalMatchRoom,
  evictCanonicalMatchRoom,
  runInCanonicalMatchRoom as runInDurableObject,
  runInCanonicalMatchWriterFixture as withWriter,
  canonicalMatchRpc as getMatchStateRpc,
  setMoveWriteControl,
} from "./canonicalMatchTestFixture.ts";
import { unwrapMatchStateWireFixture } from "../test/matchRecordFixture.ts";
import { commitEventCompatibilityFixture } from "../test/eventCompatibilityFixture.ts";
import {
  compactMove,
  normalizeMatchSnapshot,
  type ReadMatchSnapshotResponse,
} from "@mons/shared/game-sessions";
import { createEmptyMaterials } from "@mons/shared/mining";
import type { LeaderboardReadResponse } from "@mons/shared/profiles";
import {
  WAGER_STORAGE_VERSION,
  WAGER_STORAGE_VERSION_HEADER,
} from "@mons/shared/wagers";
import {
  MATCH_TIMER_TERMINAL,
  parseStrictMatchTimer,
  type RunningMatchTimer,
} from "@mons/shared/timers";
import {
  runInDurableObject as runInColdRoom,
  type D1Migration,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Game } from "mons-rules";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { decodeEventUpdates } from "../test/eventLegacyFixtureCodec.ts";
import { readEventSnapshot } from "../src/eventD1.ts";
import { createEventGameplayRepository } from "../src/eventRepository.ts";
import { createGameplayRepository } from "../src/gameplayRepository.ts";
import { createGameSessionMutationLockStore } from "../src/gameplayCoordinationD1.ts";
import { proposeRematch } from "../src/gameSessionMutations.ts";
import {
  parseGameSessionIntent,
  serializeGameSessionIntent,
} from "../src/gameSessionIntentRecords.ts";
import { buildWagerClaim, resumeWagerSettlement } from "../src/wagerOutcome.ts";
import { createWagerReservationRuntime } from "../src/wagerReservationRuntime.ts";
import {
  readGameplayMatchPair,
  readGameplayMatchPairs,
} from "../src/gameplayMatchReads.ts";
import type { InviteReactions } from "../src/inviteReactions.ts";
import type { InviteMutationQueue } from "../src/inviteMutationQueue.ts";
import type { MatchStateStore } from "../src/matchStateStore.ts";
import { handleGameplayRoute } from "../src/gameplayRoute.ts";
import { readHistoricalMatch } from "../src/historicalMatchRoute.ts";
import { handleMatchSnapshotRoute } from "../src/matchSnapshotRoute.ts";
import { handleProfileRoute } from "../src/profileRoute.ts";
import {
  buildDurableMatchRouteStatements,
  readMatchStateRoutes,
} from "../src/matchStateD1.ts";

import { resolveMatchTimerGame } from "../src/matchTimer.ts";
import {
  commitCanonicalPlan,
  materializeCanonicalProfile,
  readCanonicalProfile,
  readCanonicalRatingUpdate,
  readCanonicalWagerSettlement,
} from "../src/profileCanonicalD1.ts";
import { createRatingRepository } from "../src/ratingRepository.ts";
import { TELEGRAM_TEST_ENV } from "../test/testEnv.ts";
import { applyEventTestMigrations } from "./eventTestMigrations.ts";
import { resetEventReceiptTestState } from "./eventTransitionTestFixture.ts";
import { resetMatchPresentationTestState } from "./matchPresentationTestFixture.ts";
import { applyRetiredProfileMigrations } from "./profileTestMigrations.ts";

const testEnv = env as Env & {
  TEST_D1_MIGRATIONS: D1Migration[];
  TEST_PROFILE_D1_MIGRATIONS: D1Migration[];
  TEST_EVENT_D1_MIGRATIONS: D1Migration[];
};
const db = env.PROFILE_GAMES_DB;
const rooms = new Set<string>();
const forbidden = new Set([
  "FIREBASE_RTDB_URL",
  "GAMEPLAY_SERVICE_ACCOUNT_EMAIL",
  "GAMEPLAY_SERVICE_ACCOUNT_PRIVATE_KEY",
]);

function runtime(useClassic = false) {
  const credentialReads: string[] = [];
  const workerEnv = new Proxy(
    {
      ...env,
      INVITE_REACTIONS: canonicalMatchEnvironment(env).INVITE_REACTIONS,
      EVENT_UPDATES: canonicalMatchEnvironment(env).EVENT_UPDATES,
      AUTH_RATE_LIMITER: TELEGRAM_TEST_ENV.AUTH_RATE_LIMITER,
      MOVE_RATE_LIMITER: TELEGRAM_TEST_ENV.MOVE_RATE_LIMITER,
      PROFILE_GAME_PROJECTION_QUEUE:
        TELEGRAM_TEST_ENV.PROFILE_GAME_PROJECTION_QUEUE,
      TELEGRAM_PROJECTION_QUEUE: TELEGRAM_TEST_ENV.TELEGRAM_PROJECTION_QUEUE,
      TELEGRAM_DELIVERY_QUEUE: TELEGRAM_TEST_ENV.TELEGRAM_DELIVERY_QUEUE,
      WAGER_SETTLEMENT_QUEUE: TELEGRAM_TEST_ENV.WAGER_SETTLEMENT_QUEUE,
    },
    {
      get(target, property, receiver) {
        if (typeof property === "string" && forbidden.has(property)) {
          credentialReads.push(property);
          throw new Error(`retired-firebase-credential:${property}`);
        }
        return Reflect.get(target, property, receiver);
      },
    },
  );
  const network = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("unexpected-outbound-fetch"));
  const post = async (
    uid: string,
    path: string,
    body: unknown,
    expectedStatus:
      | 200
      | 403
      | 404
      | 409
      | 503
      | "proposal-unavailable"
      | "manual-review-required" = 200,
    onAuthenticate?: () => Promise<void>,
  ) => {
    const background: Promise<unknown>[] = [];
    const response = await handleGameplayRoute(
      new Request(`https://api.mons.link${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://mons.link",
          ...(path.startsWith("/wagers/") && {
            [WAGER_STORAGE_VERSION_HEADER]: WAGER_STORAGE_VERSION,
          }),
        },
        body: JSON.stringify(body),
      }),
      workerEnv,
      {
        waitUntil: (promise) => {
          background.push(promise);
        },
      },
      {
        ...(useClassic && {
          gameSession: { random: () => 0 },
          automatch: { random: () => 0 },
        }),
        verifyIdentity: async () => {
          await onAuthenticate?.();
          return { uid };
        },
      },
    );
    await Promise.all(background);
    const value = await response.json<Record<string, unknown>>();
    if (typeof expectedStatus === "string") {
      expect(response.status, JSON.stringify(value)).toBe(200);
      expect(value).toEqual({ ok: false, reason: expectedStatus });
      return value;
    }
    expect(response.status, JSON.stringify(value)).toBe(expectedStatus);
    expect(value.ok).toBe(expectedStatus === 200);
    return value;
  };
  return { workerEnv, post, network, credentialReads };
}

function interceptRoom(
  workerEnv: Env,
  handler: ProxyHandler<DurableObjectStub<InviteReactions>>,
) {
  workerEnv.INVITE_REACTIONS = new Proxy(workerEnv.INVITE_REACTIONS, {
    get(target, property) {
      if (property !== "getByName") return Reflect.get(target, property);
      return (name: string) => new Proxy(target.getByName(name), handler);
    },
  });
}

type PublishStake = InviteReactions["publishWagerStake"];

function interceptStake(
  workerEnv: Env,
  invoke: (
    input: Parameters<PublishStake>[0],
    publish: () => ReturnType<PublishStake>,
  ) => ReturnType<PublishStake>,
) {
  interceptRoom(workerEnv, {
    get(stub, method) {
      if (method !== "publishWagerStake") return Reflect.get(stub, method);
      return (...args: Parameters<typeof stub.publishWagerStake>) =>
        invoke(args[0], async () => stub.publishWagerStake(...args));
    },
  });
}

function mutation(inviteId: string) {
  return {
    inviteId,
    operationId: crypto.randomUUID(),
    emojiId: 1,
    aura: "none" as const,
  };
}

async function interruptApproval(
  post: ReturnType<typeof runtime>["post"],
  actor: string,
  approval: ReturnType<typeof mutation>,
) {
  await db.exec(
    "CREATE TRIGGER fail_approval BEFORE UPDATE OF status ON game_session_transitions_canonical WHEN NEW.status = 'completed' BEGIN SELECT RAISE(ABORT, 'test-approval-retry'); END;",
  );
  try {
    await post(actor, "/rematches/propose", approval, 503);
  } finally {
    await db.exec("DROP TRIGGER fail_approval");
  }
}

async function restoreLegacyApproval(
  inviteId: string,
  timer: RunningMatchTimer,
  marker?: 1,
) {
  const json = await db
    .prepare(
      "SELECT payload_json FROM game_session_transitions_canonical WHERE invite_id = ? AND status = 'pending'",
    )
    .bind(inviteId)
    .first<string>("payload_json");
  const pending = parseGameSessionIntent(JSON.parse(json!));
  if (marker) pending.inviteMutations[0]!.rematchClockVersion = marker;
  else delete pending.inviteMutations[0]!.rematchClockVersion;
  const receipt = pending.mutations.find(
    ({ current }) => current.root === "gameplayMutationReceipts",
  )?.value;
  if (!receipt || !("kind" in receipt) || receipt.kind !== "rematch-propose")
    throw new Error("missing-rematch-receipt");
  receipt.response.match.timer = timer;
  await db
    .prepare(
      "UPDATE game_session_transitions_canonical SET payload_json = ? WHERE transition_id = ?",
    )
    .bind(serializeGameSessionIntent(pending), pending.transitionId)
    .run();
}

function firstMove(inviteId: string, playerId: string) {
  return {
    inviteId,
    matchId: inviteId,
    playerId,
    previousFlatMovesString: "",
    flatMovesString: classic.first.input,
    fen: classic.first.fen,
  };
}

async function insertProfile(loginUid: string, ...aliases: string[]) {
  const logins = [loginUid, ...aliases];
  const profile = createStoredPlayerProfile(
    `profile-${loginUid}`,
    { ...createDefaultProfileAppearance(), emoji: 1 },
    {
      nonce: 1,
      rating: 1500,
      totalManaPoints: 0,
      win: false,
      username: null,
      eth: null,
      sol: null,
      feb2026UniqueOpponentsCount: 0,
      mining: {
        lastRockDate: "2026-09-11",
        materials: { ...createEmptyMaterials(), dust: 3 },
      },
    },
  );
  await commitCanonicalPlan(env.PROFILE_DB, {
    expectations: [
      { kind: "profile-absent", profileId: profile.id },
      ...logins.map((loginUid) => ({
        kind: "login-owner-absent" as const,
        loginUid,
      })),
    ],
    mutations: [
      {
        kind: "insert-active-profile",
        value: materializeCanonicalProfile({
          profile,
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
        }),
      },
      ...logins.map((loginUid) => ({
        kind: "insert-login-owner" as const,
        value: {
          loginUid,
          profileId: profile.id,
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
        },
      })),
    ],
  });
}

async function openInvite(post: ReturnType<typeof runtime>["post"]) {
  const inviteId = crypto.randomUUID().replaceAll("-", "").slice(0, 11);
  const host = `host-${inviteId}`;
  const guest = `guest-${inviteId}`;
  rooms.add(inviteId);
  const creation = mutation(inviteId);
  const created = await post(host, "/invites/create", creation);
  expect(created).toEqual({
    ok: true,
    inviteId,
    matchId: inviteId,
    hostId: host,
  });
  expect(await post(host, "/invites/create", creation)).toEqual(created);
  return { inviteId, host, guest };
}

async function series(post: ReturnType<typeof runtime>["post"]) {
  const { inviteId, host, guest } = await openInvite(post);
  expect(await post(guest, "/invites/join", mutation(inviteId))).toMatchObject({
    ok: true,
    joined: true,
    inviteId,
    matchId: inviteId,
    guestId: guest,
  });
  return { inviteId, host, guest };
}

async function snapshot(workerEnv: Env, playerId: string, matchId: string) {
  const response = await handleMatchSnapshotRoute(
    new Request(
      `https://api.mons.link/matches/snapshot?${new URLSearchParams({ playerId, matchId })}`,
    ),
    workerEnv,
  );
  expect(response.status).toBe(200);
  return (await response.json<ReadMatchSnapshotResponse>()).match;
}

beforeAll(async () => {
  await applyCanonicalTestMigrations(db, testEnv.TEST_D1_MIGRATIONS);
  await setMoveWriteControl(db, "active");
  await applyRetiredProfileMigrations(
    env.PROFILE_DB,
    testEnv.TEST_PROFILE_D1_MIGRATIONS,
    "a".repeat(64),
  );
  await applyEventTestMigrations(
    env.EVENT_DB,
    testEnv.TEST_EVENT_D1_MIGRATIONS,
  );
  await resetMatchPresentationTestState(
    db,
    testEnv.TEST_D1_MIGRATIONS,
    "durable",
  );
  await resetEventReceiptTestState(db, testEnv.TEST_D1_MIGRATIONS);
  await db.batch([
    db.prepare(
      "UPDATE automatch_runtime_control SET backend = 'd1', state = 'active' WHERE singleton = 1",
    ),
    db.prepare(
      "UPDATE invite_source_control SET backend = 'd1', state = 'active', epoch = 1, freeze_generation = 0, verified_at_ms = 1, activated_at_ms = 1 WHERE singleton = 1",
    ),
    db.prepare(
      "UPDATE login_match_discovery_control SET capture_enforced = 1, capture_version_id = '11111111-1111-4111-8111-111111111111', capture_started_at_ms = 1 WHERE singleton = 1",
    ),
    db
      .prepare(
        `UPDATE match_state_control SET backend = 'durable', epoch = 2,
      candidate_version_id = 'candidate', import_id = 'import',
      source_digest = ?, verified_digest = ?, fence_digest = ?,
      source_record_count = 0, source_claim_count = 0, source_bundle_count = 0,
      verified_at_ms = 1, activated_at_ms = 1 WHERE singleton = 1`,
      )
      .bind("a".repeat(64), "a".repeat(64), "b".repeat(64)),
  ]);
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const inviteId of rooms) {
    await runInDurableObject(
      env.INVITE_REACTIONS.getByName(inviteId),
      (_instance, state) => state.storage.deleteAlarm(),
    );
  }
  rooms.clear();
});

describe("gameplay with canonical Durable Object storage", () => {
  it("caps both stakes at the accepted amount through replay and settlement", async () => {
    const { workerEnv, post } = runtime();
    const { host, guest, inviteId } = await series(post);
    await Promise.all([insertProfile(host), insertProfile(guest)]);
    const key = { inviteId, matchId: inviteId };
    const read = (playerUid: string) =>
      post(playerUid, "/wagers/frozen/read?inventory=1", { playerUid });
    await post(host, "/wagers/proposals/send", {
      ...key,
      material: "dust",
      count: 3,
    });
    const accept = () =>
      post(guest, "/wagers/proposals/accept?inventory=1", {
        ...key,
        maxCount: 2,
      });
    const receipt = await accept();
    expect(receipt).toMatchObject({
      ok: true,
      count: 2,
      balance: { frozen: { dust: 2 } },
    });
    expect(await accept()).toEqual(receipt);
    await post(
      guest,
      "/wagers/proposals/accept",
      { ...key, maxCount: 1 },
      "proposal-unavailable",
    );
    expect(await accept()).toEqual(receipt);
    expect(await read(host)).toMatchObject({ frozen: { dust: 2 } });
    await post(host, "/matches/surrender", { ...key, playerId: host });
    await runDurableObjectAlarm(workerEnv.INVITE_REACTIONS.getByName(inviteId));
    for (const [uid, dust] of [
      [host, 1],
      [guest, 5],
    ] as const)
      expect(await read(uid)).toMatchObject({
        inventory: { mining: { materials: { dust } } },
        frozen: { dust: 0 },
      });
  });

  it("returns current linked holds on wager replay and keeps unrelated stakes on cancellation", async () => {
    const { post } = runtime();
    const first = await series(post);
    const other = await series(post);
    await Promise.all([
      insertProfile(first.host, other.host),
      insertProfile(first.guest),
      insertProfile(other.guest),
    ]);
    const send = "/wagers/proposals/send?inventory=1";
    const cancel = "/wagers/proposals/cancel?inventory=1";
    const key = { inviteId: first.inviteId, matchId: first.inviteId };
    const offer = { ...key, material: "dust", count: 1 };
    const balance = (playerUid: string, dust: number) => ({
      playerUid,
      frozen: { dust },
      inventory: {
        profileId: "profile-" + first.host,
        mining: { materials: { dust: 3 } },
      },
    });
    expect((await post(other.host, send, offer)).balance).toMatchObject(
      balance(first.host, 1),
    );
    expect(
      (
        await post(other.host, send, {
          inviteId: other.inviteId,
          matchId: other.inviteId,
          material: "dust",
          count: 2,
        })
      ).balance,
    ).toMatchObject(balance(other.host, 3));
    expect((await post(other.host, send, offer)).balance).toMatchObject(
      balance(first.host, 3),
    );
    for (const login of [first.host, other.host]) {
      expect((await post(login, cancel, key)).balance).toMatchObject(
        balance(first.host, 2),
      );
    }
  });

  it("returns a linked login's inventory and holds together when another login loses a wager", async () => {
    const { workerEnv, post } = runtime();
    const { host, guest, inviteId } = await series(post);
    const alias = "linked-" + inviteId;
    const key = { inviteId, matchId: inviteId };
    const path = "/wagers/frozen/read?inventory=1";
    const read = () => post(alias, path, { playerUid: alias });
    expect((await read()).inventory).toBeNull();
    await Promise.all([insertProfile(host, alias), insertProfile(guest)]);
    await post(host, "/wagers/proposals/send", {
      ...key,
      material: "dust",
      count: 3,
    });
    await post(guest, "/wagers/proposals/accept", key);
    const held = await read();
    expect(held).toMatchObject({
      inventory: {
        profileId: "profile-" + host,
        mining: { materials: { dust: 3 } },
      },
      frozen: { dust: 3 },
    });
    expect((await post(alias, path, { playerUid: host })).inventory).toEqual(
      held.inventory,
    );
    await post(guest, path, { playerUid: alias }, 403);
    expect(
      await post(alias, "/wagers/frozen/read", { playerUid: alias }),
    ).not.toHaveProperty("inventory");
    await post(host, "/matches/surrender", { ...key, playerId: host });
    await runDurableObjectAlarm(workerEnv.INVITE_REACTIONS.getByName(inviteId));
    expect(await read()).toMatchObject({
      revision: held.revision,
      inventory: {
        profileId: "profile-" + host,
        mining: { materials: { dust: 0 } },
      },
      frozen: { dust: 0 },
    });
  });

  it("shows every linked login the holds against the shared inventory", async () => {
    const { post } = runtime();
    const { host, guest, inviteId } = await series(post);
    const alias = "linked-" + inviteId;
    await Promise.all([insertProfile(host, alias), insertProfile(guest)]);
    const key = { inviteId, matchId: inviteId };
    const frozen = (uid: string, playerUid = uid) =>
      post(uid, "/wagers/frozen/read", { playerUid });
    await post(host, "/wagers/proposals/send", {
      ...key,
      material: "dust",
      count: 3,
    });
    for (const login of [alias, host]) {
      expect(await frozen(login)).toMatchObject({
        playerUid: login,
        frozen: { dust: 3 },
      });
      expect(await frozen(login, host)).toMatchObject({
        playerUid: host,
        frozen: { dust: 3 },
      });
    }
    expect(await frozen(guest)).toMatchObject({ frozen: { dust: 0 } });
    await post(guest, "/wagers/frozen/read", { playerUid: alias }, 403);
    await post(host, "/wagers/proposals/cancel", key);
    expect(await frozen(alias)).toMatchObject({
      frozen: createEmptyMaterials(),
    });
  });

  it.each(["accept", "send"] as const)(
    "rejects a queued %s after surrender without ever reserving its stake",
    async (action) => {
      const now = Date.now() + 60_000;
      vi.spyOn(Date, "now").mockReturnValue(now);
      const { workerEnv, post } = runtime();
      const { host, guest, inviteId } = await series(post);
      await Promise.all([insertProfile(host), insertProfile(guest)]);
      const key = { inviteId, matchId: inviteId };
      const proposal = { ...key, material: "dust", count: 2 };
      await post(host, "/wagers/proposals/send", proposal);
      const room = workerEnv.INVITE_REACTIONS.getByName(inviteId);
      const reached = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      interceptStake(workerEnv, async (_, publish) => {
        reached.resolve();
        await resume.promise;
        return publish();
      });
      const frozen = (playerUid: string) =>
        post(playerUid, "/wagers/frozen/read", { playerUid });
      const pending = post(
        guest,
        `/wagers/proposals/${action}`,
        action === "send" ? proposal : key,
        "proposal-unavailable",
      );
      try {
        await Promise.race([
          reached.promise,
          pending.then(() => {
            throw new Error("stake returned before publication");
          }),
        ]);
        expect(await frozen(host)).toMatchObject({ frozen: { dust: 2 } });
        expect(await frozen(guest)).toMatchObject({ frozen: { dust: 0 } });
        await post(guest, "/matches/surrender", { ...key, playerId: guest });
        await runInDurableObject(room, async (_, state) => {
          expect(await state.storage.getAlarm()).toBe(now);
          expect(
            state.storage.sql
              .exec(
                "SELECT winner_uid, wagers, attempts FROM match_completions_canonical",
              )
              .one(),
          ).toEqual({ winner_uid: host, wagers: 1, attempts: 0 });
        });
      } finally {
        resume.resolve();
      }
      await pending;
      const repository = createGameplayRepository(workerEnv);
      expect(await repository.wagers.readWagerSnapshot(key)).toMatchObject({
        wager: { state: "proposed", agreed: null, resolved: null },
      });
      expect(await runDurableObjectAlarm(room)).toBe(true);
      expect(await repository.wagers.readWagerSnapshot(key)).toMatchObject({
        resolutionMarker: true,
        wager: {
          state: "settled",
          agreed: null,
          resolved: null,
          settlement: { kind: "proposals", state: "completed" },
        },
      });
      for (const uid of [host, guest]) {
        expect(await frozen(uid)).toMatchObject({ frozen: { dust: 0 } });
        expect(
          (await repository.getMiningMaterials(`profile-${uid}`)).dust,
        ).toBe(3);
      }
    },
  );

  it("finishes an admitted stake publication before a queued surrender and pays the agreement once", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const { workerEnv, post } = runtime();
    const { host, guest, inviteId } = await series(post);
    await Promise.all([insertProfile(host), insertProfile(guest)]);
    const key = { inviteId, matchId: inviteId };
    await post(host, "/wagers/proposals/send", {
      ...key,
      material: "dust",
      count: 2,
    });
    const room = workerEnv.INVITE_REACTIONS.getByName(inviteId);
    const order: string[] = [];
    interceptStake(workerEnv, (input) =>
      runInDurableObject(room, async (instance) => {
        const {
          env: bindings,
          mutations,
          matchState,
        } = instance as unknown as {
          env: Env;
          mutations: InviteMutationQueue;
          matchState: MatchStateStore;
        };
        const batch = bindings.PROFILE_DB.batch.bind(bindings.PROFILE_DB);
        const reached = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        vi.spyOn(bindings.PROFILE_DB, "batch").mockImplementationOnce(
          async (statements) => {
            reached.resolve();
            await resume.promise;
            const result = await batch(statements);
            order.push("published");
            return result;
          },
        );
        const publishing = instance.publishWagerStake(input);
        await Promise.race([
          reached.promise,
          publishing.then(() => {
            throw new Error("unexpected publication");
          }),
        ]);
        const queued = Promise.withResolvers<void>();
        const run = mutations.run.bind(mutations);
        const surrender = matchState.surrender.bind(matchState);
        vi.spyOn(matchState, "surrender").mockImplementationOnce((request) => {
          order.push("surrender");
          return surrender(request);
        });
        vi.spyOn(mutations, "run").mockImplementationOnce((work) => {
          const result = run(work);
          queued.resolve();
          return result;
        });
        const terminal = instance.surrenderCanonicalMatch({
          ...key,
          epoch: input.epoch,
          playerId: guest,
        });
        try {
          await Promise.race([
            queued.promise,
            terminal.then(() => {
              throw new Error("surrender bypassed publication");
            }),
          ]);
          order.push("queued");
        } finally {
          resume.resolve();
        }
        const [agreement, result] = await Promise.all([publishing, terminal]);
        unwrapMatchStateWireFixture(result);
        return agreement;
      }),
    );
    await post(guest, "/wagers/proposals/accept", key);
    expect(order).toEqual(["queued", "published", "surrender"]);
    const repository = createGameplayRepository(workerEnv);
    expect(await repository.wagers.readWager(key)).toMatchObject({
      state: "agreed",
      agreed: { count: 2 },
    });
    expect(await runDurableObjectAlarm(room)).toBe(true);
    expect(await post(guest, "/wagers/outcomes/resolve", key)).toMatchObject({
      reason: "already-resolved",
    });
    expect(await repository.wagers.readWager(key)).toMatchObject({
      state: "settled",
      resolved: { winnerId: host, loserId: guest, count: 2 },
    });
    for (const uid of [host, guest]) {
      expect(
        await post(uid, "/wagers/frozen/read", { playerUid: uid }),
      ).toMatchObject({ frozen: { dust: 0 } });
      expect((await repository.getMiningMaterials(`profile-${uid}`)).dust).toBe(
        uid === host ? 5 : 1,
      );
    }
  });

  it("settles a compact scoring move after the room and both clients disappear", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const { workerEnv, post } = runtime(true);
    const id = crypto.randomUUID().slice(0, 8);
    const host = "score-host-" + id;
    const guest = "score-guest-" + id;
    await Promise.all([insertProfile(host), insertProfile(guest)]);
    const start = (uid: string) =>
      post(uid, `/automatch/start?operationId=${crypto.randomUUID()}`, {
        emojiId: 1,
        aura: "none",
      });
    const inviteId = String((await start(host)).inviteId);
    rooms.add(inviteId);
    expect((await start(guest)).inviteId).toBe(inviteId);
    const hostColor = (await snapshot(workerEnv, host, inviteId))!.color;
    const [white, black] =
      hostColor === "white" ? [host, guest] : [guest, host];
    const key = { inviteId, matchId: inviteId };
    await post(white, "/wagers/proposals/send", {
      ...key,
      material: "dust",
      count: 2,
    });
    await post(black, "/wagers/proposals/accept", key);
    const frozen = (playerUid: string) =>
      post(playerUid, "/wagers/frozen/read", { playerUid });
    for (const uid of [white, black])
      expect(await frozen(uid)).toMatchObject({ frozen: { dust: 2 } });
    const pair = canonicalScoreMatchPair({ completed: false });
    const rpc = getMatchStateRpc(env, inviteId);
    const active = new Game();
    const moves = {
      white: pair.hostMatch.flatMovesString.split("-"),
      black: pair.guestMatch.flatMovesString.split("-"),
    };
    const histories = { white: "", black: "" };
    while (moves.white.length || moves.black.length) {
      const side = active.activeColor;
      const previousFlatMovesString = histories[side];
      do {
        const action = moves[side].shift()!;
        expect(active.playFen(action).kind).toBe("complete");
        histories[side] = [histories[side], action].filter(Boolean).join("-");
      } while (active.activeColor === side && moves[side].length);
      expect(
        unwrapMatchStateWireFixture(
          await rpc.submitCanonicalMove({
            epoch: 2,
            ...key,
            playerId: side === "white" ? white : black,
            opponentId: side === "white" ? black : white,
            previousFlatMovesString,
            flatMovesString: histories[side],
            fen: active.toFen(),
          }),
        ),
      ).toMatchObject({ outcome: "applied" });
    }
    const goal = canonicalScoreMatchPair().guestMatch;
    const finalMove = await compactMove(
      {
        inviteId,
        matchId: inviteId,
        playerId: black,
        previousFlatMovesString: pair.guestMatch.flatMovesString,
        flatMovesString: goal.flatMovesString,
        fen: goal.fen,
      },
      pair.guestMatch.fen,
    );
    const room = workerEnv.INVITE_REACTIONS.getByName(inviteId);
    expect(await post(black, "/matches/move", finalMove)).toMatchObject({
      outcome: "applied",
    });
    expect(await post(black, "/matches/move", finalMove)).toMatchObject({
      outcome: "already-applied",
    });
    await evictCanonicalMatchRoom(room);
    expect(
      await readCanonicalRatingUpdate(
        env.PROFILE_DB,
        `${inviteId}__${inviteId}`,
      ),
    ).toBeNull();
    await runInColdRoom(
      rawApplicationRoom(room),
      async (instance, { storage }) => {
        const database = (instance as unknown as { env: Env }).env
          .PROFILE_GAMES_DB;
        const outage = vi
          .spyOn(database, "withSession")
          .mockImplementation(() => {
            throw new Error("admission-offline");
          });
        try {
          for (let attempt = 0; attempt < 8; attempt++) {
            const deadline = await storage.getAlarm();
            expect(deadline).not.toBeNull();
            clock.mockReturnValue(deadline!);
            await storage.deleteAlarm();
            await expect(instance.alarm()).rejects.toThrow("admission-offline");
            expect(await storage.getAlarm()).toBe(deadline! + 30_000);
          }
          expect(
            storage.sql
              .exec("SELECT attempts FROM match_completions_canonical")
              .one().attempts,
          ).toBe(0);
          const earlier = Date.now() + 1000;
          await storage.setAlarm(earlier);
          await expect(instance.alarm()).rejects.toThrow("admission-offline");
          expect(await storage.getAlarm()).toBe(earlier);
          clock.mockReturnValue(earlier);
        } finally {
          outage.mockRestore();
        }
      },
    );
    await evictCanonicalMatchRoom(room);
    expect(await runDurableObjectAlarm(room)).toBe(true);
    clock.mockRestore();
    const rated = await readCanonicalRatingUpdate(
      env.PROFILE_DB,
      `${inviteId}__${inviteId}`,
    );
    expect(rated).toMatchObject({
      status: "done",
      ownerUid: "system:match-completion",
      payload: { result: host === black ? "win" : "gg" },
    });
    const gameplay = createGameplayRepository(workerEnv);
    for (const uid of [white, black]) {
      expect(await frozen(uid)).toMatchObject({ frozen: { dust: 0 } });
      expect((await gameplay.getMiningMaterials(`profile-${uid}`)).dust).toBe(
        uid === black ? 5 : 1,
      );
    }
    expect(await post(white, "/wagers/outcomes/resolve", key)).toMatchObject({
      reason: "already-resolved",
    });
    await runInDurableObject(room, (_instance, state) => {
      expect(state.getWebSockets()).toHaveLength(0);
      expect(
        state.storage.sql
          .exec("SELECT * FROM match_completions_canonical")
          .one(),
      ).toMatchObject({
        winner_uid: black,
        loser_uid: white,
        ratings: 0,
        wagers: 0,
        event: 0,
        next_at_ms: null,
      });
    });
  });

  async function ratedMatch(...hostAliases: string[]) {
    const state = runtime();
    const { post } = state;
    const id = crypto.randomUUID().slice(0, 8);
    const host = `rated-host-${id}`;
    const guest = `rated-guest-${id}`;
    await Promise.all([
      insertProfile(host, ...hostAliases),
      insertProfile(guest),
    ]);
    const created = await post(
      host,
      `/automatch/start?operationId=${crypto.randomUUID()}`,
      { emojiId: 1, aura: "none" as const },
    );
    const inviteId = String(created.inviteId);
    expect(inviteId).toMatch(/^auto_/);
    rooms.add(inviteId);
    const joined = await post(
      guest,
      `/automatch/start?operationId=${crypto.randomUUID()}`,
      { emojiId: 2, aura: "none" as const },
    );
    expect(joined.inviteId).toBe(inviteId);
    return { ...state, inviteId, host, guest };
  }

  it("confirms only a committed rating for the requested round and pair, in either order", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const alias = `linked-${crypto.randomUUID()}`;
    const { workerEnv, post, host, guest, inviteId } = await ratedMatch(alias);
    const room = workerEnv.INVITE_REACTIONS.getByName(inviteId);
    const first = {
      inviteId,
      matchId: inviteId,
      playerId: host,
      opponentId: guest,
    };
    const second = { ...first, matchId: inviteId + "1" };
    const read = (request: typeof first) =>
      post(alias, "/ratings/read", request);
    const pending = { ok: true, state: "pending" };
    await post(guest, "/ratings/read", first, 403);
    await post(guest, "/matches/surrender", {
      inviteId,
      matchId: inviteId,
      playerId: guest,
    });
    expect(await read(first)).toEqual({ ...first, ...pending });
    expect(await runDurableObjectAlarm(room)).toBe(true);
    const stats = async (uid: string) => {
      const { profile, revision } = (await readCanonicalProfile(
        env.PROFILE_DB,
        "profile-" + uid,
      ))!;
      const { id, rating, nonce, totalManaPoints, win } = profile;
      return {
        id,
        rating,
        nonce,
        totalManaPoints,
        win,
        profileRevision: revision,
      };
    };
    const leaderboard = async (
      type: "rating" | "total",
      versioned: boolean,
    ) => {
      const response = await handleProfileRoute(
        new Request("https://api.mons.link/leaderboards/read", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://mons.link",
          },
          body: JSON.stringify({
            type,
            ...(versioned && { includeProfileRevision: true }),
          }),
        }),
        workerEnv,
        { waitUntil() {} },
        { verifyIdentity: async () => ({ uid: alias }) },
      );
      expect(response.status).toBe(200);
      return (await response.json<LeaderboardReadResponse>()).profiles;
    };
    const settled = {
      ok: true,
      state: "settled",
      player: await stats(host),
      opponent: await stats(guest),
    };
    expect(settled.player.nonce).toBe(1);
    expect(settled.player.rating).toBeGreaterThan(1500);
    expect(await read(first)).toEqual({ ...first, ...settled });
    for (const type of ["rating", "total"] as const) {
      const ranked = await leaderboard(type, true);
      expect(ranked).toEqual(
        expect.arrayContaining([
          expect.objectContaining(settled.player),
          expect.objectContaining(settled.opponent),
        ]),
      );
      expect(await leaderboard(type, false)).toEqual(
        ranked.map(({ profileRevision: _revision, ...profile }) => profile),
      );
    }
    const reversed = { ...first, playerId: guest, opponentId: host };
    expect(await post(guest, "/ratings/read", reversed)).toEqual({
      ...reversed,
      ...settled,
      player: settled.opponent,
      opponent: settled.player,
    });
    const mismatched = { ...first, opponentId: alias };
    expect(await read(mismatched)).toEqual({ ...mismatched, ...pending });
    await post(host, "/rematches/propose", mutation(inviteId));
    await post(guest, "/rematches/propose", mutation(inviteId));
    await post(host, "/matches/surrender", {
      inviteId,
      matchId: second.matchId,
      playerId: host,
    });
    expect(await read(second)).toEqual({ ...second, ...pending });
    expect(await runDurableObjectAlarm(room)).toBe(true);
    const nextPlayer = await stats(host);
    expect(nextPlayer.nonce).toBe(settled.player.nonce);
    expect(nextPlayer.totalManaPoints).toBe(settled.player.totalManaPoints);
    expect(nextPlayer.profileRevision).toBeGreaterThan(
      settled.player.profileRevision,
    );
    expect(await read(second)).toEqual({
      ...second,
      ok: true,
      state: "settled",
      player: nextPlayer,
      opponent: await stats(guest),
    });
    const ranked = await leaderboard("rating", true);
    expect(ranked.find((entry) => entry.id === nextPlayer.id)).toMatchObject(
      nextPlayer,
    );
  });

  it("leaves first-round ratings and wagers to the room across participant requests and eviction", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const { workerEnv, post, host, guest, inviteId } = await ratedMatch();
    const room = workerEnv.INVITE_REACTIONS.getByName(inviteId);
    const key = { inviteId, matchId: inviteId };
    const rating = { ...key, playerId: guest, opponentId: host };
    const read = () =>
      readCanonicalRatingUpdate(env.PROFILE_DB, inviteId + "__" + inviteId);
    const repository = createGameplayRepository(workerEnv);
    await post(host, "/wagers/proposals/send", {
      ...key,
      material: "dust",
      count: 2,
    });
    await post(guest, "/wagers/proposals/accept", key);
    await post(guest, "/ratings/update", rating, 409);
    await post(guest, "/wagers/outcomes/resolve", key, 409);
    await post(host, "/matches/surrender", { ...key, playerId: host });
    await evictCanonicalMatchRoom(room);
    expect(await post(guest, "/ratings/update", rating)).toEqual({
      ok: true,
      skipped: true,
    });
    expect(
      await post(guest, "/wagers/outcomes/resolve", key, 503),
    ).toMatchObject({ message: "wager-settlement-pending" });
    expect(await read()).toBeNull();
    expect(await repository.wagers.readWager(key)).toMatchObject({
      state: "agreed",
      settlement: null,
    });
    expect(await runDurableObjectAlarm(room)).toBe(true);
    const completed = await read();
    expect(completed).toMatchObject({
      status: "done",
      ownerUid: "system:match-completion",
    });
    expect(await post(guest, "/ratings/update", rating)).toEqual({ ok: true });
    expect(await read()).toEqual(completed);
    expect(await post(guest, "/wagers/outcomes/resolve", key)).toMatchObject({
      reason: "already-resolved",
    });
    expect(await repository.wagers.readWager(key)).toMatchObject({
      state: "settled",
      resolved: { winnerId: guest, loserId: host, count: 2 },
    });
  });

  it.each([false, true])(
    "checks the room receipt once before refunding a retained rematch (timer replay during invite read: %s)",
    async (seal) => {
      const now = Date.now() + 60_000;
      vi.spyOn(Date, "now").mockReturnValue(now);
      const { workerEnv, post, inviteId, host, guest } = await ratedMatch();
      const room = workerEnv.INVITE_REACTIONS.getByName(inviteId);
      const key = { inviteId, matchId: inviteId + "1" };
      await post(host, "/rematches/propose", mutation(inviteId));
      await post(guest, "/rematches/propose", mutation(inviteId));
      await runDurableObjectAlarm(room);
      await post(host, "/wagers/proposals/send", {
        ...key,
        material: "dust",
        count: 2,
      });
      const repository = createGameplayRepository(workerEnv);
      const pair = await repository.readMatchPair({
        ...key,
        playerId: host,
        opponentId: guest,
      });
      const active = resolveMatchTimerGame(
        pair.playerMatch!,
        pair.opponentMatch!,
      ).activeColor;
      const playerId = pair.playerMatch!.color === active ? guest : host;
      const opponentId = playerId === host ? guest : host;
      const claim = await buildWagerClaim(
        key,
        { winnerUid: playerId, loserUid: opponentId },
        now,
      );
      const reservations = createWagerReservationRuntime(workerEnv, repository);
      await reservations.run("claim", (admitted) =>
        admitted.wagerWriter.claimSettlement(key, claim),
      );
      await db
        .prepare(
          `UPDATE invite_sources_canonical SET source_json = json_set(source_json,
           '$.hostRematches.indices', json('[]'), '$.guestRematches.indices', json('[]')),
           revision = revision + 1 WHERE invite_id = ?`,
        )
        .bind(inviteId)
        .run();
      await withWriter(room, async (instance, { storage }) => {
        storage.sql.exec(
          `UPDATE match_state_records_canonical SET value_json = json_set(value_json, '$.timer', json(?))
           WHERE match_id = ? AND player_id = ?`,
          JSON.stringify(MATCH_TIMER_TERMINAL),
          key.matchId,
          playerId,
        );
        if (seal) {
          const inviteReader = instance["inviteReader"];
          Object.assign(instance, {
            async inviteReader(this: InviteReactions, id: string) {
              Object.assign(this, { inviteReader });
              const invite = await inviteReader(id);
              unwrapMatchStateWireFixture(
                await admittedLocalMatchRoom(this).claimCanonicalMatchTimer({
                  ...key,
                  playerId,
                  opponentId,
                  epoch: pair.epoch,
                  rematch: "recovery",
                  eventId: null,
                }),
              );
              return invite;
            },
          });
        }
      });
      const task = {
        ...key,
        kind: "wager-settlement" as const,
        operationId: claim.operationId,
      };
      const read = vi.spyOn(repository, "readMatchPair");
      const retry = () =>
        reservations.run("queue", (admitted, guard) =>
          resumeWagerSettlement(task, admitted, Date.now, guard),
        );
      expect((await reservations.readBalance(host)).frozen.dust).toBe(2);
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await retry()).toBe(seal ? "stale" : "completed");
        expect(read.mock.calls.map(([input]) => input.forSettlement)).toEqual(
          seal && attempt === 1 ? ["wagers", "wagers"] : ["wagers"],
        );
        expect((await reservations.readBalance(host)).frozen.dust).toBe(
          seal ? 2 : 0,
        );
        expect(await repository.wagers.readWager(key)).toMatchObject({
          settlement: {
            kind: "proposals",
            state: seal ? "pending" : "completed",
          },
          resolved: null,
        });
      }
      await runInDurableObject(room, (_, { storage }) => {
        expect(
          storage.sql
            .exec(
              "SELECT wagers FROM match_completions_canonical WHERE match_id = ?",
              key.matchId,
            )
            .toArray(),
        ).toEqual(seal ? [{ wagers: 1 }] : []);
      });
    },
  );

  it("rejects an unregistered legacy rematch and parks an already queued stale result without delaying the next approved rating", async () => {
    const now = Date.now() + 60_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const { workerEnv, post, inviteId, host, guest } = await ratedMatch();
    const room = workerEnv.INVITE_REACTIONS.getByName(inviteId);
    const first = inviteId + "1";
    const stale = inviteId + "2";
    const approved = inviteId + "3";
    const request = {
      inviteId,
      playerId: host,
      opponentId: guest,
      matchId: stale,
    };
    await db.batch([
      db
        .prepare(
          `UPDATE invite_sources_canonical SET
        source_json = json_set(source_json, '$.hostRematches.indices', json('[1,3]'),
          '$.guestRematches.indices', json('[1,3]')), revision = revision + 1
        WHERE invite_id = ?`,
        )
        .bind(inviteId),
      ...buildDurableMatchRouteStatements(
        db,
        inviteId,
        [first, approved].flatMap((matchId) =>
          [host, guest].map((playerId) => ({ playerId, matchId })),
        ),
        2,
      ),
    ]);
    await withWriter(room, async (_, { storage }) => {
      for (const id of [first, stale, approved]) {
        storage.sql.exec(
          `INSERT INTO match_state_records_canonical (match_id, player_id, value_json)
          SELECT ?, player_id, CASE WHEN player_id = ? THEN json_set(value_json, '$.status', 'surrendered')
          ELSE value_json END FROM match_state_records_canonical WHERE match_id = ?`,
          id,
          id === first ? host : guest,
          inviteId,
        );
        storage.sql.exec(
          "INSERT INTO match_state_revisions_canonical(match_id,revision) VALUES (?, 2)",
          id,
        );
        storage.sql.exec(
          "INSERT INTO match_state_timer_cohorts_canonical VALUES (?, 'local', 1)",
          id,
        );
      }
    });
    expect(await post(host, "/ratings/update", request, 404)).toMatchObject({
      message: "match-not-found",
    });
    const rpc = getMatchStateRpc(env, inviteId);
    const retained = { ...request, epoch: 2 };
    expect(
      await rpc.readCanonicalMatchPair({
        ...retained,
        forSettlement: "ratings",
      }),
    ).toMatchObject({ ok: false, status: 404 });
    const wager = await rpc.readCanonicalMatchPair({
      ...retained,
      forSettlement: "wagers",
    });
    expect(wager).toMatchObject({
      ok: true,
      value: { ...retained, revision: 2 },
    });
    expect(wager.ok && wager.value).not.toHaveProperty("settlementDisposition");
    await withWriter(room, async (instance, { storage }) => {
      const { completions } = (
        instance as unknown as { matchState: MatchStateStore }
      ).matchState;
      expect(completions.has(stale)).toBe(false);
      expect(completions.nextAt()).toBeNull();
      completions.record({
        matchId: stale,
        inviteId,
        winnerUid: host,
        loserUid: guest,
        epoch: 2,
        revision: 2,
        completedAtMs: now,
      });
      await storage.setAlarm(now);
    });
    expect(
      await post(host, "/ratings/update", { ...request, matchId: approved }),
    ).toEqual({ ok: true, skipped: true });
    await evictCanonicalMatchRoom(room);
    expect(await runDurableObjectAlarm(room)).toBe(true);
    expect(await runDurableObjectAlarm(room)).toBe(true);
    expect(
      await readCanonicalRatingUpdate(env.PROFILE_DB, inviteId + "__" + first),
    ).toMatchObject({ status: "done", payload: { result: "gg" } });
    expect(
      await readCanonicalRatingUpdate(env.PROFILE_DB, inviteId + "__" + stale),
    ).toBeNull();
    expect(
      await readCanonicalRatingUpdate(
        env.PROFILE_DB,
        inviteId + "__" + approved,
      ),
    ).toMatchObject({ status: "done", payload: { result: "win" } });
    expect(
      (await readCanonicalProfile(env.PROFILE_DB, "profile-" + host))?.profile
        .win,
    ).toBe(true);
    await runInDurableObject(room, (_, { storage }) => {
      expect(
        storage.sql
          .exec(
            `SELECT next_at_ms, json_extract(review_json, '$.result') AS reason
        FROM match_completions_canonical WHERE match_id = ?`,
            stale,
          )
          .one(),
      ).toEqual({
        next_at_ms: null,
        reason: "unregistered-match",
      });
    });
  });

  it("prevents legacy browser settlement and timer delivery from using a contradictory saved result", async () => {
    const now = Date.now() + 60_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const { workerEnv, post, inviteId, host, guest } = await ratedMatch();
    const room = workerEnv.INVITE_REACTIONS.getByName(inviteId);
    const key = { inviteId, matchId: inviteId };
    await post(host, "/wagers/proposals/send", {
      ...key,
      material: "dust",
      count: 2,
    });
    await post(guest, "/wagers/proposals/accept", key);
    const repository = createGameplayRepository(workerEnv);
    const pair = await repository.readMatchPair({
      ...key,
      playerId: host,
      opponentId: guest,
    });
    const active = resolveMatchTimerGame(
      pair.playerMatch!,
      pair.opponentMatch!,
    ).activeColor;
    const playerId = pair.playerMatch!.color === active ? host : guest;
    const opponentId = playerId === host ? guest : host;
    const request = { ...key, playerId, opponentId };
    await post(opponentId, "/matches/timer/start", {
      ...key,
      playerId: opponentId,
      opponentId: playerId,
    });
    await withWriter(room, async (instance, { storage }) => {
      storage.sql.exec(
        `UPDATE match_state_records_canonical SET value_json = json_set(value_json, '$.timer', json(?))
        WHERE match_id = ? AND player_id = ?`,
        JSON.stringify(MATCH_TIMER_TERMINAL),
        inviteId,
        playerId,
      );
      storage.sql.exec(
        "UPDATE match_state_revisions_canonical SET revision = revision + 1 WHERE match_id = ?",
        inviteId,
      );
      const { effects } = (
        instance as unknown as { matchState: MatchStateStore }
      ).matchState;
      effects.insertTimerClaim(
        { ...request, epoch: pair.epoch, eventId: "old-event" },
        now,
      );
      await storage.setAlarm(now);
    });
    await evictCanonicalMatchRoom(room);
    const outcome = () => post(playerId, "/wagers/outcomes/resolve", key, 409);
    expect(await outcome()).toMatchObject({
      message: "match-result-unavailable",
    });
    expect(await readGameplayMatchPair(repository, request)).toEqual([
      null,
      null,
    ]);
    expect(await runDurableObjectAlarm(room)).toBe(true);
    await evictCanonicalMatchRoom(room);
    expect(await post(playerId, "/ratings/update", request, 409)).toMatchObject(
      { message: "rating-operation-blocked" },
    );
    expect(await outcome()).toMatchObject({
      message: "match-result-unavailable",
    });
    const other = await series(post);
    const clean = {
      inviteId: other.inviteId,
      matchId: other.inviteId,
      playerId: other.host,
      opponentId: other.guest,
    };
    const valid = await readGameplayMatchPair(repository, clean);
    expect(valid).toMatchObject([{ status: "active" }, { status: "active" }]);
    expect(await readGameplayMatchPairs(repository, [request, clean])).toEqual([
      [null, null],
      valid,
    ]);
    expect(
      await readCanonicalRatingUpdate(
        env.PROFILE_DB,
        inviteId + "__" + inviteId,
      ),
    ).toBeNull();
    expect(await repository.wagers.readWager(key)).toMatchObject({
      state: "agreed",
      resolved: null,
    });
    for (const uid of [host, guest]) {
      expect(
        await post(uid, "/wagers/frozen/read", { playerUid: uid }),
      ).toMatchObject({ frozen: { dust: 2 } });
    }
    await runInDurableObject(room, (_, { storage }) => {
      expect(
        storage.sql
          .exec(
            `SELECT ratings, wagers, event, next_at_ms, json_extract(review_json, '$.result') AS reason
        FROM match_completions_canonical`,
          )
          .one(),
      ).toEqual({
        ratings: 0,
        wagers: 0,
        event: 0,
        next_at_ms: null,
        reason: "state-conflict",
      });
      expect(
        storage.sql
          .exec(
            "SELECT state, attempts, next_at_ms FROM match_state_effects_canonical",
          )
          .one(),
      ).toEqual({ state: "completed", attempts: 0, next_at_ms: null });
    });
  });

  it.each([
    "winner",
    "proposal",
    "agreement",
    "pending release",
    "material",
    "count",
  ] as const)(
    "parks a conflicting %s across restart without blocking ratings or releasing another round's hold",
    async (conflict) => {
      const now = Date.now() + 60_000;
      vi.spyOn(Date, "now").mockReturnValue(now);
      const { workerEnv, post, inviteId, host, guest } = await ratedMatch();
      const room = workerEnv.INVITE_REACTIONS.getByName(inviteId);
      const key = { inviteId, matchId: inviteId };
      const proposal = {
        ...key,
        material: "dust",
        count: 2,
      };
      await post(host, "/wagers/proposals/send", proposal);
      const repository = createGameplayRepository(workerEnv);
      if (conflict !== "proposal")
        await post(guest, "/wagers/proposals/accept", key);
      if (conflict === "winner" || conflict === "pending release") {
        const [winnerUid, loserUid] =
          conflict === "winner" ? [host, guest] : [guest, host];
        const interrupted = await buildWagerClaim(
          key,
          {
            winnerUid,
            winnerProfileId: "profile-" + winnerUid,
            loserUid,
            loserProfileId: "profile-" + loserUid,
          },
          now,
        );
        await createWagerReservationRuntime(workerEnv, repository).run(
          "interrupted",
          async (admitted, guard) => {
            await guard();
            await admitted.wagerWriter.claimSettlement(key, interrupted);
          },
        );
      }
      await post(host, "/rematches/propose", mutation(inviteId));
      await post(guest, "/rematches/propose", mutation(inviteId));
      const rematch = { inviteId, matchId: inviteId + "1" };
      await post(host, "/wagers/proposals/send", {
        ...proposal,
        ...rematch,
        count: 1,
      });
      const next = await repository.wagers.readWagerSnapshot(rematch);
      const otherId = next.wager!.proposals[host]!.reservationOperationId;
      const wager = (await repository.wagers.readWager(key))!;
      if (conflict !== "winner") {
        switch (conflict) {
          case "proposal":
            wager.proposals[host]!.reservationOperationId = otherId;
            break;
          case "agreement":
            wager.agreementOperation!.proposerReservationOperationIds[1] =
              otherId;
            break;
          case "pending release":
            wager.settlement!.releases[1]!.reservationOperationIds[1] = otherId;
            break;
          case "material":
            wager.agreed!.material = "slime";
            break;
          case "count":
            wager.agreed!.count = 3;
            wager.agreed!.total = 6;
            wager.agreementOperation!.proposerReservedCount = 3;
            break;
        }
        await env.PROFILE_DB.prepare(
          `UPDATE invite_wager_states_canonical
           SET wager_json = ?, revision = revision + 1
           WHERE invite_id = ? AND match_id = ?`,
        )
          .bind(JSON.stringify(wager), inviteId, inviteId)
          .run();
      }
      const before = await repository.wagers.readWagerSnapshot(key);
      expect(before.wager).toEqual(wager);
      if (conflict === "proposal")
        await post(
          guest,
          "/wagers/proposals/accept",
          key,
          "manual-review-required",
        );
      await post(host, "/matches/surrender", { ...key, playerId: host });
      expect(await runDurableObjectAlarm(room)).toBe(true);
      await evictCanonicalMatchRoom(room);
      if (conflict === "proposal")
        await post(
          host,
          "/wagers/proposals/send",
          proposal,
          "manual-review-required",
        );
      await post(
        host,
        "/wagers/outcomes/resolve",
        key,
        "manual-review-required",
      );
      await runInDurableObject(room, (_, { storage }) => {
        expect(
          storage.sql
            .exec(
              `SELECT ratings, wagers, event, next_at_ms, attempts, json_extract(review_json, '$.wagers') AS reason
             FROM match_completions_canonical`,
            )
            .one(),
        ).toEqual({
          ratings: 0,
          wagers: 0,
          event: 0,
          next_at_ms: null,
          attempts: 1,
          reason:
            conflict === "winner"
              ? "wager-settlement-conflict"
              : "wager-reservation-lineage-invalid",
        });
      });
      expect(
        await readCanonicalRatingUpdate(
          env.PROFILE_DB,
          inviteId + "__" + inviteId,
        ),
      ).toMatchObject({ status: "done" });
      expect(await repository.wagers.readWagerSnapshot(key)).toEqual(before);
      expect(await repository.wagers.readWagerSnapshot(rematch)).toEqual(next);
      const { operationId } = await buildWagerClaim(
        key,
        { winnerUid: guest, loserUid: host },
        now,
      );
      expect(
        await readCanonicalWagerSettlement(env.PROFILE_DB, operationId),
      ).toBeNull();
      for (const uid of [host, guest]) {
        expect(
          await post(uid, "/wagers/frozen/read?inventory=1", {
            playerUid: uid,
          }),
        ).toMatchObject({
          frozen: { dust: uid === host ? 3 : conflict === "proposal" ? 0 : 2 },
          inventory: { mining: { materials: { dust: 3 } } },
        });
      }
    },
  );

  async function queuedRematch() {
    const start = Date.now() + 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const { workerEnv, post, inviteId, host, guest } = await ratedMatch();
    const room = workerEnv.INVITE_REACTIONS.getByName(inviteId);
    const matchId = inviteId + "1";
    await post(host, "/rematches/propose", mutation(inviteId));
    await post(guest, "/rematches/propose", mutation(inviteId));
    expect(await runDurableObjectAlarm(room)).toBe(true);
    await post(guest, "/matches/surrender", {
      inviteId,
      matchId,
      playerId: guest,
    });
    const read = (id: string) =>
      readCanonicalRatingUpdate(env.PROFILE_DB, inviteId + "__" + id);
    const legacy = () =>
      post(guest, "/ratings/update", {
        inviteId,
        matchId,
        playerId: guest,
        opponentId: host,
      });
    clock.mockReturnValue(start + 1);
    return { host, post, room, inviteId, matchId, read, legacy };
  }

  it("rates a late first surrender before the already queued rematch across eviction and legacy requests", async () => {
    const { host, post, room, inviteId, matchId, read, legacy } =
      await queuedRematch();
    await post(host, "/matches/surrender", {
      inviteId,
      matchId: inviteId,
      playerId: host,
    });
    await evictCanonicalMatchRoom(room);
    expect(await legacy()).toEqual({ ok: true, skipped: true });
    expect(await read(matchId)).toBeNull();
    expect(await runDurableObjectAlarm(room)).toBe(true);
    expect(await read(inviteId)).toMatchObject({
      status: "done",
      payload: { result: "gg" },
    });
    expect(await read(matchId)).toMatchObject({
      status: "done",
      payload: { result: "win" },
    });
    expect(
      (await readCanonicalProfile(env.PROFILE_DB, "profile-" + host))?.profile
        .win,
    ).toBe(true);
  });

  it("leaves a runnable rematch to the room when a legacy request arrives first", async () => {
    const { room, matchId, read, legacy } = await queuedRematch();
    expect(await legacy()).toEqual({ ok: true, skipped: true });
    expect(await read(matchId)).toBeNull();
    expect(await runDurableObjectAlarm(room)).toBe(true);
    const completed = await read(matchId);
    expect(completed?.status).toBe("done");
    expect(await legacy()).toEqual({ ok: true });
    expect(await read(matchId)).toEqual(completed);
  });

  it("defers a rematch if the first game ends during the rating lease read", async () => {
    const { host, room, inviteId, matchId, read } = await queuedRematch();
    await runInDurableObject(room, async (instance) => {
      const { env: bindings, matchState } = instance as unknown as {
        env: Env;
        matchState: MatchStateStore;
      };
      const db = bindings.PROFILE_DB;
      const prepare = db.prepare.bind(db);
      const reached = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const spy = vi.spyOn(db, "prepare").mockImplementation((query) => {
        const statement = prepare(query);
        if (!query.includes("AS legacy_completed")) return statement;
        const bind = statement.bind.bind(statement);
        vi.spyOn(statement, "bind").mockImplementationOnce((...args) => {
          const bound = bind(...args);
          const first = bound.first.bind(bound);
          vi.spyOn(bound, "first").mockImplementationOnce(async () => {
            reached.resolve();
            await resume.promise;
            return first();
          });
          return bound;
        });
        return statement;
      });
      const delivery = instance.alarm();
      try {
        await Promise.race([
          reached.promise,
          delivery.then(() => {
            throw new Error("missing rematch lease read");
          }),
        ]);
        unwrapMatchStateWireFixture(
          await instance.surrenderCanonicalMatch({
            epoch: matchState.readSource().epoch,
            inviteId,
            matchId: inviteId,
            playerId: host,
          }),
        );
        expect(matchState.completions.ratingDisposition(matchId)).toBe(
          "waiting",
        );
      } finally {
        spy.mockRestore();
        resume.resolve();
        await delivery;
      }
    });
    expect((await read(matchId))?.status).not.toBe("done");
    expect(await runDurableObjectAlarm(room)).toBe(true);
    expect(await read(inviteId)).toMatchObject({
      status: "done",
      payload: { result: "gg" },
    });
    expect(await read(matchId)).toMatchObject({
      status: "done",
      payload: { result: "win" },
    });
    expect(
      (await readCanonicalProfile(env.PROFILE_DB, "profile-" + host))?.profile
        .win,
    ).toBe(true);
  });

  it("isolates a conflicting rating identity without blocking payment or the next rating after restart", async () => {
    const start = Date.now() + 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const { workerEnv, post, inviteId, host, guest } = await ratedMatch();
    const room = workerEnv.INVITE_REACTIONS.getByName(inviteId);
    const events = createEventGameplayRepository(workerEnv);
    const rating = createRatingRepository(workerEnv.PROFILE_DB, events, events);
    const first = { inviteId, matchId: inviteId };
    const read = (id: string) =>
      readCanonicalRatingUpdate(env.PROFILE_DB, inviteId + "__" + id);
    await rating.tryAcquireRatingLease({
      ...first,
      playerId: host,
      opponentId: "previous-guest",
      ownerUid: host,
      ownerToken: "interrupted",
      leaseMs: 30_000,
    });
    const saved = await read(inviteId);
    expect(saved).toMatchObject({
      status: "processing",
      opponentId: "previous-guest",
    });
    await post(host, "/wagers/proposals/send", {
      ...first,
      material: "dust",
      count: 2,
    });
    await post(guest, "/wagers/proposals/accept", first);
    await post(host, "/matches/surrender", { ...first, playerId: host });
    const matchId = inviteId + "1";
    await post(host, "/rematches/propose", mutation(inviteId));
    await post(guest, "/rematches/propose", mutation(inviteId));
    await post(guest, "/matches/surrender", {
      inviteId,
      matchId,
      playerId: guest,
    });
    await evictCanonicalMatchRoom(room);
    clock.mockReturnValue(start + 31_000);
    expect(await runDurableObjectAlarm(room)).toBe(true);
    await evictCanonicalMatchRoom(room);
    await runInDurableObject(room, (_, { storage }) => {
      expect(
        storage.sql
          .exec(
            `SELECT round_index, ratings, wagers, next_at_ms, json_extract(review_json, '$.ratings') AS reason
         FROM match_completions_canonical ORDER BY round_index`,
          )
          .toArray(),
      ).toEqual([
        {
          round_index: 0,
          ratings: 0,
          wagers: 0,
          next_at_ms: null,
          reason: "rating-identity-conflict",
        },
        {
          round_index: 1,
          ratings: 0,
          wagers: 0,
          next_at_ms: null,
          reason: null,
        },
      ]);
    });
    expect(await read(inviteId)).toEqual(saved);
    expect(await read(matchId)).toMatchObject({
      status: "done",
      payload: { result: "win" },
    });
    expect(await events.wagers.readWager(first)).toMatchObject({
      state: "settled",
      resolved: { winnerId: guest, loserId: host, count: 2 },
    });
    await post(
      guest,
      "/ratings/update",
      { ...first, playerId: guest, opponentId: host },
      409,
    );
    expect(await read(inviteId)).toEqual(saved);
  });

  it("keeps rematch ratings ordered through a busy lease, a legacy request and a room restart", async () => {
    const start = Date.now() + 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const { workerEnv, post, inviteId, host, guest } = await ratedMatch();
    const room = workerEnv.INVITE_REACTIONS.getByName(inviteId);
    const events = createEventGameplayRepository(workerEnv);
    const rating = createRatingRepository(workerEnv.PROFILE_DB, events, events);
    const first = {
      inviteId,
      matchId: inviteId,
      playerId: host,
      opponentId: guest,
    };
    expect(
      await rating.tryAcquireRatingLease({
        ...first,
        ownerUid: host,
        ownerToken: "interrupted",
        leaseMs: 30_000,
      }),
    ).toMatchObject({ status: "acquired" });
    await post(host, "/matches/surrender", {
      inviteId,
      matchId: inviteId,
      playerId: host,
    });
    expect(await runDurableObjectAlarm(room)).toBe(true);
    const matchId = inviteId + "1";
    await post(host, "/rematches/propose", mutation(inviteId));
    await post(guest, "/matches/ensure", { ...mutation(inviteId), matchId });
    await post(guest, "/matches/surrender", {
      inviteId,
      matchId,
      playerId: guest,
    });
    await runDurableObjectAlarm(room);
    const legacy = () =>
      post(guest, "/ratings/update", {
        inviteId,
        matchId,
        playerId: guest,
        opponentId: host,
      });
    expect(await legacy()).toEqual({ ok: true, skipped: true });
    const read = (id: string) =>
      readCanonicalRatingUpdate(env.PROFILE_DB, inviteId + "__" + id);
    expect(await read(matchId)).toBeNull();
    expect(
      (await events.wagers.readWagerSnapshot({ inviteId, matchId }))
        .resolutionMarker,
    ).toBe(true);
    await evictCanonicalMatchRoom(room);
    clock.mockReturnValue(start + 31_000);
    expect(await runDurableObjectAlarm(room)).toBe(true);
    expect(await read(inviteId)).toMatchObject({
      status: "done",
      payload: { result: "gg" },
    });
    expect(await runDurableObjectAlarm(room)).toBe(true);
    expect(await read(matchId)).toMatchObject({
      status: "done",
      payload: { result: "win" },
    });
    const profile = () =>
      readCanonicalProfile(env.PROFILE_DB, "profile-" + host);
    const rated = await profile();
    expect(rated?.profile.win).toBe(true);
    expect(rated?.profile.rating).toBeGreaterThan(1500);
    await legacy();
    expect(await profile()).toEqual(rated);
  });

  it("rates an automatch without a browser request and archives its exact pair across legacy retries", async () => {
    const { workerEnv, post, network, credentialReads, host, guest, inviteId } =
      await ratedMatch();
    await post(guest, "/matches/surrender", {
      inviteId,
      matchId: inviteId,
      playerId: guest,
    });
    await runDurableObjectAlarm(workerEnv.INVITE_REACTIONS.getByName(inviteId));
    const operationId = `${inviteId}__${inviteId}`;
    const completed = await readCanonicalRatingUpdate(
      env.PROFILE_DB,
      operationId,
    );
    expect(completed).toMatchObject({
      status: "done",
      ownerUid: "system:match-completion",
      playerId: host,
      opponentId: guest,
      payload: { result: "win", didApplyRatingDelta: true },
    });
    const profiles = () =>
      Promise.all(
        [host, guest].map((uid) =>
          readCanonicalProfile(env.PROFILE_DB, `profile-${uid}`),
        ),
      );
    const rated = await profiles();
    expect(rated[0]?.profile.rating).toBeGreaterThan(1500);
    expect(rated[1]?.profile.rating).toBeLessThan(1500);
    const repository = createEventGameplayRepository(workerEnv);
    const finished = await repository.readMatchPair!({
      inviteId,
      matchId: inviteId,
      playerId: host,
      opponentId: guest,
    });
    expect(await snapshot(workerEnv, host, inviteId)).toMatchObject({
      aura: "none" as const,
      fen: expect.any(String),
    });
    const rating = createRatingRepository(
      workerEnv.PROFILE_DB,
      repository,
      repository,
    );
    await expect
      .poll(() => rating.readRatingUpdate(operationId), { timeout: 3000 })
      .toMatchObject({
        status: "done",
        profileGameProjectionState: "done",
        historicalMatchPair: {
          hostMatch: normalizeMatchSnapshot(finished.playerMatch),
          guestMatch: normalizeMatchSnapshot(finished.opponentMatch),
        },
      });
    const archived = await readHistoricalMatch(workerEnv, inviteId, inviteId);
    expect(archived).toMatchObject({
      ok: true,
      pair: {
        matchId: inviteId,
        hostPlayerId: host,
        guestPlayerId: guest,
        hostMatch: normalizeMatchSnapshot(finished.playerMatch),
        guestMatch: normalizeMatchSnapshot(finished.opponentMatch),
      },
    });
    expect(
      (await post(host, "/navigation/games/read", { limit: 10, cursor: null }))
        .items,
    ).toEqual(expect.arrayContaining([expect.objectContaining({ inviteId })]));
    await post(guest, "/ratings/update", {
      inviteId,
      matchId: inviteId,
      playerId: guest,
      opponentId: host,
    });
    expect(await profiles()).toEqual(rated);
    const rejected = await post(
      host,
      "/matches/move",
      await compactMove(
        {
          inviteId,
          matchId: inviteId,
          playerId: host,
          previousFlatMovesString: "",
          flatMovesString: "l0,0;l0,1",
          fen: "later-gameplay-source",
        },
        normalizeMatchSnapshot(finished.playerMatch)!.fen,
      ),
      409,
    );
    expect(rejected).toMatchObject({
      error: "failed-precondition",
      message: "match-move-finished",
    });
    expect(await snapshot(workerEnv, host, inviteId)).toEqual(
      normalizeMatchSnapshot(finished.playerMatch),
    );
    expect(await readHistoricalMatch(workerEnv, inviteId, inviteId)).toEqual(
      archived,
    );
    expect(credentialReads).toEqual([]);
    expect(network).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "publishes the guest's rematch snapshot only after recovery (early route from older worker=%s)",
    async (earlyRoute) => {
      const { workerEnv, post } = runtime();
      const { inviteId, host, guest } = await series(post);
      const { matchId } = await post(
        host,
        "/rematches/propose",
        mutation(inviteId),
      );
      if (typeof matchId !== "string") throw new Error("missing-rematch");
      const request = { ...mutation(inviteId), matchId, emojiId: 2 };
      const hostSnapshot = await snapshot(workerEnv, host, matchId);
      expect(hostSnapshot).not.toBeNull();
      expect(await snapshot(workerEnv, guest, matchId)).toBeNull();
      await db.exec(
        "CREATE TRIGGER test_rematch_commit_failure BEFORE INSERT ON login_match_discovery_canonical BEGIN SELECT RAISE(ABORT, 'test-finalize-unavailable'); END;",
      );
      try {
        await post(guest, "/matches/ensure", request, 503);
        expect(
          await db
            .prepare(
              "SELECT status FROM game_session_transitions_canonical WHERE invite_id = ? AND status = 'pending'",
            )
            .bind(inviteId)
            .first("status"),
        ).toBe("pending");
        expect(
          unwrapMatchStateWireFixture(
            await getMatchStateRpc(
              workerEnv,
              inviteId,
            ).readCanonicalMatchRecord({
              inviteId,
              matchId,
              playerId: guest,
              epoch: 2,
            }),
          ),
        ).toMatchObject({ emojiId: 2 });
        expect(await snapshot(workerEnv, guest, matchId)).toBeNull();
        expect(
          await readMatchStateRoutes(db, [{ playerId: guest, matchId }]),
        ).toEqual([null]);
        if (earlyRoute) {
          await db.batch(
            buildDurableMatchRouteStatements(
              db,
              inviteId,
              [{ playerId: guest, matchId }],
              2,
            ),
          );
          expect(await snapshot(workerEnv, guest, matchId)).toBeNull();
          const records = createGameplayRepository(workerEnv);
          const seats = [{ playerId: guest, matchId }];
          expect(
            await records.readMatchRecords(seats, undefined, inviteId),
          ).toEqual([null]);
          await expect(
            records.readMatchRecords(seats, undefined, "other-invite"),
          ).rejects.toMatchObject({
            status: 409,
            message: "rematch-match-invalid",
          });
        }
        expect(await snapshot(workerEnv, host, matchId)).toEqual(hostSnapshot);
      } finally {
        await db.exec("DROP TRIGGER test_rematch_commit_failure");
      }
      expect(
        await createGameplayRepository(workerEnv).automatchPersistence.sweep(),
      ).toEqual({ recovered: 1, failed: 0 });
      expect(await snapshot(workerEnv, guest, matchId)).toMatchObject({
        emojiId: 2,
        status: "active",
      });
      expect(await snapshot(workerEnv, host, matchId)).toEqual(hostSnapshot);
    },
  );

  it("an unlisted round can recover the same clock but cannot start one", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const { workerEnv, post } = runtime(true);
    const { inviteId, host, guest } = await series(post);
    for (const actor of [host, guest])
      await post(actor, "/rematches/propose", mutation(inviteId));
    const matchId = inviteId + "1";
    const timer = { inviteId, matchId, playerId: host, opponentId: guest };
    const room = workerEnv.INVITE_REACTIONS.getByName(inviteId);
    const setListed = async (listed: boolean) => {
      const indices = listed ? "[1]" : "[]";
      await db
        .prepare(
          `UPDATE invite_sources_canonical SET source_json = json_set(source_json, '$.hostRematches.indices', json(?), '$.guestRematches.indices', json(?)), revision = revision + 1 WHERE invite_id = ?`,
        )
        .bind(indices, indices, inviteId)
        .run();
    };
    await setListed(false);
    await post(host, "/matches/timer/start", timer, 409);
    await post(host, "/matches/timer/claim", timer, 409);
    await runInDurableObject(room, (_, ctx) => {
      expect(
        ctx.storage.sql
          .exec(
            "SELECT * FROM match_state_timer_starts_canonical WHERE match_id = ?",
            matchId,
          )
          .toArray(),
      ).toEqual([]);
    });
    await setListed(true);
    const { timer: started } = await post(host, "/matches/timer/start", timer);
    await setListed(false);
    await evictCanonicalMatchRoom(room);
    expect((await post(host, "/matches/timer/start", timer)).timer).toEqual(
      started,
    );
    clock.mockReturnValue(parseStrictMatchTimer(started)!.deadlineAtMs + 1);
    expect(await post(host, "/matches/timer/claim", timer)).toEqual({
      ok: true,
    });
    expect(await post(host, "/matches/timer/claim", timer)).toEqual({
      ok: true,
    });
  });

  it.each([
    { approver: "host", recovery: "direct" },
    { approver: "guest", recovery: "direct" },
    { approver: "host", recovery: "marked" },
    { approver: "host", recovery: "v1" },
    { approver: "host", recovery: "unmarked" },
  ])(
    "drops a legacy proposal clock on approval by the $approver and preserves the replacement across retries ($recovery)",
    async ({ approver, recovery }) => {
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const { workerEnv, post } = runtime(true);
      const { inviteId, host, guest } = await series(post);
      const accepting = approver === "host" ? host : guest;
      const proposing = accepting === host ? guest : host;
      await post(proposing, "/rematches/propose", mutation(inviteId));
      const matchId = inviteId + "1";
      await post(accepting, "/matches/ensure", {
        ...mutation(inviteId),
        matchId,
      });
      const timer = { inviteId, matchId, playerId: host, opponentId: guest };
      const room = workerEnv.INVITE_REACTIONS.getByName(inviteId);
      const rpc = getMatchStateRpc(env, inviteId);
      expect(
        await rpc.startCanonicalMatchTimer({ ...timer, epoch: 2 }),
      ).toMatchObject({ ok: false, status: 503 });
      const started = unwrapMatchStateWireFixture(
        await rpc.startCanonicalMatchTimer({
          ...timer,
          epoch: 2,
          rematch: "approved",
        }),
      );
      if (recovery !== "direct") {
        const pending = timerClaimFixture({
          inviteId,
          playerId: host,
          opponentId: guest,
          status: "pending",
          timer: started.timer,
          expiresAtMs: started.timer.deadlineAtMs,
        });
        await withWriter(room, (_, { storage }) => {
          storage.sql.exec(
            "INSERT INTO match_state_claims_canonical(match_id, value_json) VALUES (?, ?)",
            matchId,
            JSON.stringify(pending),
          );
        });
      }
      const approval = mutation(inviteId);
      if (recovery === "unmarked" || recovery === "v1") {
        await post(accepting, "/rematches/propose", approval, 503);
        await restoreLegacyApproval(
          inviteId,
          started.timer,
          recovery === "v1" ? 1 : undefined,
        );
      }
      clock.mockReturnValue(started.timer.deadlineAtMs + 1);
      await evictCanonicalMatchRoom(room);
      if (recovery !== "direct") {
        await interruptApproval(post, accepting, approval);
        expect(
          unwrapMatchStateWireFixture(
            await rpc.readCanonicalMatchRecord({
              inviteId,
              matchId,
              playerId: host,
              epoch: 2,
            }),
          )?.timer,
        ).toEqual({ state: "idle" });
        await evictCanonicalMatchRoom(room);
        expect(
          await createGameplayRepository(
            workerEnv,
          ).automatchPersistence.sweep(),
        ).toEqual({ recovered: 1, failed: 0 });
      }
      expect(
        await post(accepting, "/rematches/propose", approval),
      ).toMatchObject({ match: { timer: { state: "idle" } } });
      expect((await snapshot(workerEnv, host, matchId))?.timer).toEqual({
        state: "idle",
      });
      await post(host, "/matches/timer/claim", timer, 409);
      const fresh = parseStrictMatchTimer(
        (await post(host, "/matches/timer/start", timer)).timer,
      )!;
      expect(fresh.deadlineAtMs).toBeGreaterThan(started.timer.deadlineAtMs);
      expect(
        await post(accepting, "/rematches/propose", approval),
      ).toMatchObject({ match: { timer: { state: "idle" } } });
      await evictCanonicalMatchRoom(room);
      expect(
        await rpc.prepareExistingRematch({
          inviteId,
          matchId,
          hostId: host,
          guestId: guest,
          epoch: 2,
          transitionId: "stale-transition",
        }),
      ).toMatchObject({ ok: false, status: 503 });
      expect((await post(host, "/matches/timer/start", timer)).timer).toEqual(
        fresh,
      );
      clock.mockReturnValue(fresh.deadlineAtMs + 1);
      expect(await post(host, "/matches/timer/claim", timer)).toEqual({
        ok: true,
      });
    },
  );

  it.each(["surrender", "retained claim", "score", "unmarked claim"] as const)(
    "the approval receipt preserves the clock after a legacy %s",
    async (ending) => {
      const { workerEnv, post } = runtime(true);
      const { inviteId, host, guest } = await series(post);
      const room = workerEnv.INVITE_REACTIONS.getByName(inviteId);
      const matchId = inviteId + "1";
      await post(guest, "/rematches/propose", mutation(inviteId));
      await post(host, "/matches/ensure", { ...mutation(inviteId), matchId });
      const rpc = getMatchStateRpc(env, inviteId);
      const started = unwrapMatchStateWireFixture(
        await rpc.startCanonicalMatchTimer({
          inviteId,
          matchId,
          playerId: host,
          opponentId: guest,
          epoch: 2,
          rematch: "approved",
        }),
      );
      if (ending === "surrender") {
        await post(guest, "/matches/surrender", {
          inviteId,
          matchId,
          playerId: guest,
        });
      } else if (ending === "score") {
        const { hostMatch, guestMatch } = canonicalScoreMatchPair({
          hostColor: "black",
        });
        await withWriter(
          workerEnv.INVITE_REACTIONS.getByName(inviteId),
          (_, { storage }) => {
            for (const [uid, match] of [
              [host, hostMatch],
              [guest, guestMatch],
            ] as const) {
              storage.sql.exec(
                `UPDATE match_state_records_canonical SET value_json = json_set(
                  value_json, '$.fen', ?, '$.flatMovesString', ?, '$.gameVariant', 'Classic')
               WHERE match_id=? AND player_id=?`,
                match.fen,
                match.flatMovesString,
                matchId,
                uid,
              );
            }
          },
        );
      } else {
        vi.spyOn(Date, "now").mockReturnValue(started.timer.deadlineAtMs + 1);
        const claim = timerClaimFixture({
          inviteId,
          playerId: host,
          opponentId: guest,
          status: "claimed",
          timer: started.timer,
          claimedAtMs: started.timer.deadlineAtMs,
        });
        await withWriter(room, (_, { storage }) => {
          storage.sql.exec(
            "UPDATE match_state_records_canonical SET value_json = json_set(value_json, '$.fen', ?) WHERE match_id = ? AND player_id = ?",
            classic.first.fen,
            matchId,
            guest,
          );
        });
        expect(
          await post(host, "/rematches/propose", mutation(inviteId), 409),
        ).toMatchObject({ message: "rematch-match-invalid" });
        await withWriter(room, (_, { storage }) => {
          storage.sql.exec(
            "INSERT INTO match_state_claims_canonical (match_id,value_json) VALUES (?,?)",
            matchId,
            JSON.stringify(claim),
          );
        });
      }
      const approval = mutation(inviteId);
      if (ending === "unmarked claim") {
        await interruptApproval(post, host, approval);
        await restoreLegacyApproval(inviteId, started.timer);
      }
      const receipt = await post(host, "/rematches/propose", approval);
      expect((await snapshot(workerEnv, host, matchId))?.timer).toEqual(
        started.timer,
      );
      expect(receipt).toMatchObject({ match: { timer: started.timer } });
      await evictCanonicalMatchRoom(room);
      expect(await post(host, "/rematches/propose", approval)).toEqual(receipt);
    },
  );

  it.each([
    { actor: "guest", running: true },
    { actor: "host", running: true },
    { actor: "host", running: false },
  ])(
    "the approval receipt reflects a concurrent $actor surrender (running=$running)",
    async ({ actor, running }) => {
      const { workerEnv, post } = runtime(true);
      const { inviteId, host, guest } = await series(post);
      const room = workerEnv.INVITE_REACTIONS.getByName(inviteId);
      const matchId = inviteId + "1";
      await post(guest, "/rematches/propose", mutation(inviteId));
      await post(host, "/matches/ensure", { ...mutation(inviteId), matchId });
      const rpc = getMatchStateRpc(env, inviteId);
      const timer = running
        ? unwrapMatchStateWireFixture(
            await rpc.startCanonicalMatchTimer({
              inviteId,
              matchId,
              playerId: host,
              opponentId: guest,
              epoch: 2,
              rematch: "approved",
            }),
          ).timer
        : { state: "idle" };

      const playerId = actor === "host" ? host : guest;
      const admitted = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      interceptRoom(workerEnv, {
        get(stub, method) {
          if (method === "surrenderCanonicalMatch")
            return async (
              ...args: Parameters<typeof stub.surrenderCanonicalMatch>
            ) => {
              admitted.resolve();
              await release.promise;
              return stub.surrenderCanonicalMatch(...args);
            };
          if (method === "prepareExistingRematch")
            return async (
              ...args: Parameters<typeof stub.prepareExistingRematch>
            ) => {
              release.resolve();
              await surrender;
              return stub.prepareExistingRematch(...args);
            };
          return Reflect.get(stub, method);
        },
      });
      const surrender = post(playerId, "/matches/surrender", {
        inviteId,
        matchId,
        playerId,
      });
      await Promise.race([
        admitted.promise,
        surrender.then(() => {
          throw new Error("missing surrender admission");
        }),
      ]);

      const approval = mutation(inviteId);
      const receipt = await post(host, "/rematches/propose", approval);
      const expected = {
        timer,
        status: actor === "host" ? "surrendered" : "active",
      };
      expect(await snapshot(workerEnv, host, matchId)).toMatchObject(expected);
      expect(receipt).toMatchObject({ match: expected });
      await evictCanonicalMatchRoom(room);
      expect(await post(host, "/rematches/propose", approval)).toEqual(receipt);
    },
  );

  it.each(["document", "marker", "both"] as const)(
    "clears a surviving proposer's clock when acceptance creates the second seat (%s)",
    async (evidence) => {
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now);
      const { workerEnv, post } = runtime(true);
      const { inviteId, host, guest } = await series(post);
      const matchId = inviteId + "1";
      const room = workerEnv.INVITE_REACTIONS.getByName(inviteId);
      const request = { inviteId, matchId, playerId: host, opponentId: guest };
      await post(host, "/rematches/propose", mutation(inviteId));
      const saved = await snapshot(workerEnv, host, matchId);
      expect(saved?.color).toBe("black");
      expect(await snapshot(workerEnv, guest, matchId)).toBeNull();
      await withWriter(room, (_, { storage }) => {
        if (evidence !== "marker")
          storage.sql.exec(
            `UPDATE match_state_records_canonical SET value_json = json_set(value_json, '$.timer', json(?))
             WHERE match_id = ? AND player_id = ?`,
            JSON.stringify({
              state: "running",
              turnNumber: 1,
              deadlineAtMs: now - 1,
            }),
            matchId,
            host,
          );
        if (evidence !== "document")
          storage.sql.exec(
            "INSERT INTO match_state_timer_starts_canonical(match_id,player_id,opponent_id,turn_number,deadline_at_ms,updated_at_ms) VALUES(?,?,?,1,?,?)",
            matchId,
            host,
            guest,
            now - 1,
            now - 90501,
          );
      });
      const approval = mutation(inviteId);
      await post(guest, "/rematches/propose", approval);
      await evictCanonicalMatchRoom(room);
      expect(await snapshot(workerEnv, host, matchId)).toEqual(saved);
      await post(host, "/matches/timer/claim", request, 409);
      const { timer } = await post(host, "/matches/timer/start", request);
      expect(parseStrictMatchTimer(timer)!.deadlineAtMs).toBeGreaterThan(now);
      await post(guest, "/rematches/propose", approval);
      expect((await post(host, "/matches/timer/start", request)).timer).toEqual(
        timer,
      );
    },
  );

  it("only attests to the current unsealed pair on explicit result checks", async () => {
    const { workerEnv, post } = runtime(true);
    const { inviteId, host, guest } = await series(post);
    const room = workerEnv.INVITE_REACTIONS.getByName(inviteId);
    const current = () =>
      room.readMatches(inviteId, inviteId, { checkResult: true });
    expect(await room.readMatches(inviteId, inviteId)).not.toHaveProperty(
      "unsealed",
    );
    expect(await current()).toMatchObject({ status: "ok", unsealed: true });
    expect(await room.readMatches(inviteId, inviteId)).not.toHaveProperty(
      "unsealed",
    );
    await evictCanonicalMatchRoom(room);
    expect(await current()).toMatchObject({ status: "ok", unsealed: true });
    await post(host, "/matches/surrender", {
      inviteId,
      matchId: inviteId,
      playerId: host,
    });
    expect(await current()).not.toHaveProperty("unsealed");
    await post(guest, "/rematches/propose", mutation(inviteId));
    const matchId = inviteId + "1";
    await post(host, "/matches/ensure", { ...mutation(inviteId), matchId });
    expect(
      await room.readMatches(inviteId, matchId, { checkResult: true }),
    ).not.toHaveProperty("unsealed");
  });

  it.each(["archive", "other room"])(
    "rejects a proposal with a seat in the %s before reserving the invite",
    async (route) => {
      const { post } = runtime(true);
      const { inviteId, host, guest } = await series(post);
      await db
        .prepare(
          "INSERT INTO match_state_routes_canonical(actor_uid, match_id, kind, invite_id, epoch) VALUES (?, ?, ?, ?, 2)",
        )
        .bind(
          guest,
          inviteId + "1",
          route === "archive" ? "archive" : "durable",
          route === "archive" ? null : inviteId + "1",
        )
        .run();
      for (const actor of [host, guest]) {
        expect(
          await post(actor, "/rematches/propose", mutation(inviteId), 409),
        ).toMatchObject({ message: "rematch-match-invalid" });
      }
      expect(
        await db
          .prepare(
            "SELECT status FROM game_session_transitions_canonical WHERE invite_id = ? AND status = 'pending'",
          )
          .bind(inviteId)
          .first(),
      ).toBeNull();
      await post(host, "/rematches/end", {
        inviteId,
        operationId: crypto.randomUUID(),
      });
    },
  );

  it.each(["new", "marked", "unmarked"])(
    "an archived approving seat cannot lock an invite or publish a receipt (%s)",
    async (mode) => {
      const { workerEnv, post } = runtime(true);
      const { inviteId, host, guest } = await series(post);
      const matchId = inviteId + "1";
      await post(host, "/rematches/propose", mutation(inviteId));
      const proposer = (await snapshot(workerEnv, host, matchId))!;
      const archived = {
        ...proposer,
        color: proposer.color === "white" ? "black" : "white",
      };
      await db.batch([
        db
          .prepare(
            "INSERT INTO match_state_routes_canonical(actor_uid, match_id, kind, invite_id, epoch) VALUES (?, ?, 'archive', NULL, 2)",
          )
          .bind(guest, matchId),
        db
          .prepare(
            "INSERT INTO match_state_records_canonical(actor_uid, match_id, record_json, source_digest, import_id, disposition) VALUES (?, ?, ?, ?, 'import', 'nonparticipant')",
          )
          .bind(
            guest,
            matchId,
            JSON.stringify({
              ...archived,
              sessionCreation: null,
              reaction: null,
            }),
            "a".repeat(64),
          ),
      ]);
      const approval = mutation(inviteId);
      const repo = createGameplayRepository(workerEnv);
      if (mode !== "new") {
        // Model a legacy planner that included archived records in the approval.
        const { readMatchRecords } = repo;
        repo.readMatchRecords = (inputs) => readMatchRecords(inputs);
        await expect(
          proposeRematch({ uid: guest }, approval, repo, {
            mutationLocks: repo.automatchPersistence.decorateLocks(
              createGameSessionMutationLockStore(db),
            ),
          }),
        ).rejects.toThrow("rematch-clock-unavailable");
        if (mode === "unmarked") {
          await db
            .prepare(
              "UPDATE game_session_transitions_canonical SET payload_json = json_remove(payload_json, '$.inviteMutations[0].rematchClockVersion') WHERE invite_id = ? AND status = 'pending'",
            )
            .bind(inviteId)
            .run();
          expect(await repo.automatchPersistence.sweep()).toEqual({
            recovered: 1,
            failed: 0,
          });
        } else {
          await db.exec(
            "CREATE TRIGGER fail_release BEFORE DELETE ON game_session_transition_resources_canonical BEGIN SELECT RAISE(ABORT, 'test-release-retry'); END;",
          );
          try {
            await post(guest, "/rematches/propose", approval, 503);
            expect(
              await db
                .prepare(
                  "SELECT status FROM game_session_transitions_canonical WHERE invite_id = ? AND status = 'pending'",
                )
                .bind(inviteId)
                .first("status"),
            ).toBe("pending");
          } finally {
            await db.exec("DROP TRIGGER fail_release");
          }
        }
      }
      for (let i = 0; i < 2; i++)
        expect(
          await post(guest, "/rematches/propose", approval, 409),
        ).toMatchObject({ message: "rematch-match-invalid" });
      expect(
        await db
          .prepare(
            "SELECT status FROM game_session_transitions_canonical WHERE invite_id = ? AND status != 'completed'",
          )
          .bind(inviteId)
          .first("status"),
      ).toBe(mode === "new" ? null : "cancelled");
      expect(
        await repo.readGameSessionMutationReceipt(approval.operationId),
      ).toEqual({ kind: "missing" });
      expect(
        (await repo.readInviteMetadata(inviteId))?.guestRematches.indices,
      ).toEqual([]);
      expect(await snapshot(workerEnv, guest, matchId)).toEqual(archived);
      expect(await snapshot(workerEnv, host, matchId)).toEqual(proposer);
      await post(host, "/rematches/end", {
        inviteId,
        operationId: crypto.randomUUID(),
        pendingMatchId: matchId,
      });
    },
  );

  it("an incompatible saved seat leaves approval pending until both boards replay", async () => {
    const { workerEnv, post } = runtime(true);
    const { inviteId, host, guest } = await series(post);
    const matchId = inviteId + "1";
    const room = workerEnv.INVITE_REACTIONS.getByName(inviteId);
    await post(guest, "/rematches/propose", mutation(inviteId));
    await post(host, "/matches/ensure", { ...mutation(inviteId), matchId });
    const initial = (await snapshot(workerEnv, guest, matchId))!;
    const { first, second } = opening(initial.fen);
    const setPositions = (hostFen: string) =>
      withWriter(room, (_, { storage }) => {
        storage.sql.exec(
          `UPDATE match_state_records_canonical SET value_json = json_set(value_json,
         '$.fen', CASE WHEN player_id = ? THEN ? ELSE ? END,
         '$.flatMovesString', CASE WHEN player_id = ? THEN ? ELSE '' END)
         WHERE match_id = ?`,
          host,
          hostFen,
          first.fen,
          guest,
          first.input,
          matchId,
        );
      });
    await setPositions(second.fen);
    const approval = mutation(inviteId);
    expect(await post(host, "/rematches/propose", approval, 409)).toMatchObject(
      { message: "rematch-match-invalid" },
    );
    expect((await snapshot(workerEnv, host, matchId))?.fen).toBe(second.fen);
    expect((await snapshot(workerEnv, guest, matchId))?.flatMovesString).toBe(
      first.input,
    );
    await setPositions(initial.fen);
    await evictCanonicalMatchRoom(room);
    expect(await post(host, "/rematches/propose", approval)).toMatchObject({
      matchId,
      match: { fen: initial.fen, color: "black" },
    });
  });

  it.each(["existing", "missing"] as const)(
    "uses the saved proposer's color and board when accepting with a %s seat",
    async (seat) => {
      const { workerEnv, post } = runtime(true);
      const { inviteId, host, guest } = await series(post);
      const matchId = inviteId + "1";
      const room = workerEnv.INVITE_REACTIONS.getByName(inviteId);
      await post(guest, "/rematches/propose", mutation(inviteId));
      if (seat === "existing")
        await post(host, "/matches/ensure", { ...mutation(inviteId), matchId });
      const initial = (await snapshot(workerEnv, guest, matchId))!;
      expect(initial.color).toBe("white");
      const { first, second, both } = opening(initial.fen);
      const variant = Game.fromFen(initial.fen)!.variant;
      await db
        .prepare(
          `UPDATE invite_sources_canonical SET source_json = json_set(source_json,
           '$.hostColor', 'black'), revision = revision + 1 WHERE invite_id = ?`,
        )
        .bind(inviteId)
        .run();
      await withWriter(room, (_, { storage }) => {
        storage.sql.exec(
          `UPDATE match_state_records_canonical SET value_json = json_set(value_json,
           '$.gameVariant', ?, '$.fen', ?, '$.flatMovesString', ?)
           WHERE match_id = ? AND player_id = ?`,
          variant === "Classic" ? "SwappedManaRows" : "Classic",
          first.fen,
          first.input,
          matchId,
          guest,
        );
      });
      const approval = mutation(inviteId);
      const receipt = await post(host, "/rematches/propose", approval);
      expect(receipt).toMatchObject({
        match: {
          color: "black",
          fen: seat === "existing" ? initial.fen : first.fen,
        },
      });
      expect(await post(host, "/rematches/propose", approval)).toEqual(receipt);
      await evictCanonicalMatchRoom(room);
      const command = await compactMove(
        {
          inviteId,
          matchId,
          playerId: guest,
          gameVariant: variant,
          previousFlatMovesString: first.input,
          flatMovesString: both,
          fen: second.fen,
        },
        first.fen,
      );
      expect(await post(guest, "/matches/move", command)).toMatchObject({
        outcome: "applied",
      });
    },
  );

  it.each([
    { returning: "after", hostColor: "white" },
    { returning: "after", hostColor: "black" },
    { returning: "before", hostColor: "black" },
  ])(
    "restores a missing proposer $returning approval when the invite lists a $hostColor host",
    async ({ returning, hostColor }) => {
      const { workerEnv, post } = runtime(true);
      const { inviteId, host, guest } = await series(post);
      const matchId = inviteId + "1";
      await post(guest, "/rematches/propose", mutation(inviteId));
      const saved = await snapshot(workerEnv, guest, matchId);
      expect(saved?.color).toBe("white");
      await db
        .prepare(
          `UPDATE invite_sources_canonical SET source_json = json_set(source_json,
          '$.hostColor', ?, '$.hostRematches.indices', json('[1]'), '$.guestRematches.indices', json('[]')),
          revision = revision + 1 WHERE invite_id = ?`,
        )
        .bind(hostColor, inviteId)
        .run();
      expect(await snapshot(workerEnv, host, matchId)).toBeNull();
      const ensure = () =>
        post(host, "/matches/ensure", { ...mutation(inviteId), matchId });
      const before = returning === "before" ? await ensure() : null;
      const approval = mutation(inviteId);
      const receipt = await post(guest, "/rematches/propose", approval);
      expect(receipt).toMatchObject({
        match: { color: saved!.color, fen: saved!.fen },
      });
      expect(await snapshot(workerEnv, guest, matchId)).toEqual(saved);
      expect(before ?? (await ensure())).toMatchObject({
        created: true,
        match: { color: "black", fen: saved!.fen, timer: { state: "idle" } },
      });
      await evictCanonicalMatchRoom(
        workerEnv.INVITE_REACTIONS.getByName(inviteId),
      );
      expect(await post(guest, "/rematches/propose", approval)).toEqual(
        receipt,
      );
      expect(
        await post(host, "/matches/timer/start", {
          inviteId,
          matchId,
          playerId: host,
          opponentId: guest,
        }),
      ).toMatchObject({ timer: { state: "running", turnNumber: 1 } });
      const { first } = opening(saved!.fen);
      expect(
        await post(
          guest,
          "/matches/move",
          await compactMove(
            {
              inviteId,
              matchId,
              playerId: guest,
              previousFlatMovesString: "",
              flatMovesString: first.input,
              fen: first.fen,
            },
            saved!.fen,
          ),
        ),
      ).toMatchObject({ outcome: "applied" });
    },
  );

  it("creating both seat records does not start a proposed rematch before approval", async () => {
    const { workerEnv, post } = runtime(true);
    const { inviteId, host, guest } = await series(post);
    await post(host, "/matches/surrender", {
      inviteId,
      matchId: inviteId,
      playerId: host,
    });
    const matchId = inviteId + "1";
    await post(host, "/rematches/propose", mutation(inviteId));
    await post(guest, "/matches/ensure", { ...mutation(inviteId), matchId });
    const actor = (await snapshot(workerEnv, guest, matchId))!;
    expect(actor.color).toBe("white");
    const { first } = opening(actor.fen);
    const command = await compactMove(
      {
        inviteId,
        matchId,
        playerId: guest,
        previousFlatMovesString: "",
        flatMovesString: first.input,
        fen: first.fen,
      },
      actor.fen,
    );
    expect(await post(guest, "/matches/move", command, 409)).toMatchObject({
      message: "match-move-unapproved",
    });
    expect(await snapshot(workerEnv, guest, matchId)).toEqual(actor);
    const timer = { inviteId, matchId, playerId: host, opponentId: guest };
    for (const path of ["/matches/timer/start", "/matches/timer/claim"]) {
      expect(await post(host, path, timer, 409)).toMatchObject({
        message: "match-timer-unapproved",
      });
    }
    expect((await snapshot(workerEnv, host, matchId))?.timer).toEqual({
      state: "idle",
    });
    await post(guest, "/rematches/propose", mutation(inviteId));
    expect(await post(host, "/matches/timer/start", timer)).toMatchObject({
      timer: { state: "running", turnNumber: 1 },
    });
    expect(await post(guest, "/matches/move", command)).toMatchObject({
      outcome: "applied",
    });
  });

  it("rejects illegal HTTP moves without changing either player and admits a corrected command", async () => {
    const { workerEnv, post } = runtime(true);
    const { inviteId, host, guest } = await openInvite(post);
    const initial = await snapshot(workerEnv, host, inviteId);
    const first = await compactMove(firstMove(inviteId, host), initial!.fen);
    await post(host, "/matches/move", first, 409).then((result) =>
      expect(result.message).toBe("match-move-unpaired"),
    );
    await post(guest, "/invites/join", mutation(inviteId));
    const other = await snapshot(workerEnv, guest, inviteId);
    for (const command of [
      { ...first, playerId: guest },
      { ...first, actions: [[classic.first.input, classic.initial]] },
      { ...first, actions: [["z", classic.initial]] },
    ]) {
      const result = await post(
        command.playerId,
        "/matches/move",
        command,
        409,
      );
      expect(result).toMatchObject({
        error: "failed-precondition",
        message: "match-move-illegal",
      });
    }
    expect(await snapshot(workerEnv, host, inviteId)).toEqual(initial);
    expect(await snapshot(workerEnv, guest, inviteId)).toEqual(other);
    expect(await post(host, "/matches/move", first)).toMatchObject({
      outcome: "applied",
    });
    expect(await snapshot(workerEnv, host, inviteId)).toMatchObject({
      fen: classic.first.fen,
    });
  });

  it("accepts direct moves during a profile outage and requires live ownership for linked moves", async () => {
    const { workerEnv, post } = runtime(true);
    const { inviteId, host, guest } = await series(post);
    const alias = `linked-${inviteId}`;
    await insertProfile(host, alias);
    const move = firstMove(inviteId, host);
    const next = {
      ...move,
      previousFlatMovesString: move.flatMovesString,
      flatMovesString: classic.both,
      fen: classic.second.fen,
    };
    const command = await compactMove(
      move,
      (await snapshot(workerEnv, host, inviteId))!.fen,
    );
    const nextCommand = await compactMove(next, move.fen);
    const unavailable = vi.fn(() => {
      throw new Error("profile-unavailable");
    });
    workerEnv.PROFILE_DB = new Proxy(env.PROFILE_DB, { get: unavailable });
    expect(await post(host, "/matches/move", command)).toMatchObject({
      outcome: "applied",
    });
    expect(unavailable).not.toHaveBeenCalled();
    expect(await post(alias, "/matches/move", nextCommand, 503)).toMatchObject({
      message: "profile-ownership-unavailable",
    });
    workerEnv.PROFILE_DB = env.PROFILE_DB;
    await post(guest, "/matches/move", nextCommand, 403);
    expect(await snapshot(workerEnv, host, inviteId)).toMatchObject({
      fen: move.fen,
    });
    expect(await post(alias, "/matches/move", nextCommand)).toMatchObject({
      outcome: "applied",
      actorUid: host,
    });
    expect(await snapshot(workerEnv, host, inviteId)).toMatchObject({
      fen: next.fen,
    });
  });

  it("does not change the room when moves freeze before or during authentication", async () => {
    const { workerEnv, post } = runtime(true);
    const { inviteId, host } = await series(post);
    const before = await snapshot(workerEnv, host, inviteId);
    const move = await compactMove(firstMove(inviteId, host), before!.fen);
    try {
      const freeze = () => setMoveWriteControl(db, "frozen");
      expect(
        await post(host, "/matches/move", move, 503, freeze),
      ).toMatchObject({ message: "profile-writes-disabled" });
      expect(await post(host, "/matches/move", {}, 503)).toMatchObject({
        message: "profile-writes-disabled",
      });
      await setMoveWriteControl(db, "active");
      await post(host, "/matches/move", move, 503, async () => {
        await freeze();
        await setMoveWriteControl(db, "active");
      });
      expect(await snapshot(workerEnv, host, inviteId)).toEqual(before);
    } finally {
      await setMoveWriteControl(db, "active");
    }
  });

  it.each(["join", "ensure"])(
    "seals an unpaired surrender when the other player arrives via %s",
    async (action) => {
      const { workerEnv, post } = runtime();
      const joining = action === "join";
      const { inviteId, host, guest } = joining
        ? await openInvite(post)
        : await series(post);
      const [loser, winner] = joining ? [host, guest] : [guest, host];
      const matchId = joining ? inviteId : inviteId + "1";
      if (!joining) await post(loser, "/rematches/propose", mutation(inviteId));
      const surrender = { inviteId, matchId, playerId: loser };
      await post(loser, "/matches/surrender", surrender);
      const original = await snapshot(workerEnv, loser, matchId);
      expect(original?.status).toBe("surrendered");
      expect(await snapshot(workerEnv, winner, matchId)).toBeNull();
      const request = {
        ...mutation(inviteId),
        emojiId: 2,
        ...(!joining && { matchId }),
      };
      const create = () =>
        post(winner, joining ? "/invites/join" : "/matches/ensure", request);
      const response = await create();
      expect(await create()).toEqual(response);
      await post(loser, "/matches/surrender", surrender);
      expect(await snapshot(workerEnv, loser, matchId)).toEqual(original);
      expect(await snapshot(workerEnv, winner, matchId)).toMatchObject({
        color: original!.color === "white" ? "black" : "white",
        emojiId: 2,
        fen: original!.fen,
        gameVariant: original!.gameVariant,
        status: "active",
        timer: { state: "idle" },
        flatMovesString: "",
      });
      await runInDurableObject(
        workerEnv.INVITE_REACTIONS.getByName(inviteId),
        (_, { storage }) => {
          expect(
            storage.sql
              .exec(
                "SELECT winner_uid, loser_uid, revision, review_json FROM match_completions_canonical WHERE match_id = ?",
                matchId,
              )
              .one(),
          ).toEqual({
            winner_uid: winner,
            loser_uid: loser,
            revision: 3,
            review_json: null,
          });
        },
      );
    },
  );

  it("runs manual create, join, move, surrender and rematch through default HTTP repositories", async () => {
    const { workerEnv, post, network, credentialReads } = runtime(true);
    const { inviteId, host, guest } = await series(post);
    const gameplay = createGameplayRepository(workerEnv);
    const events = createEventGameplayRepository(workerEnv);
    const rating = createRatingRepository(workerEnv.PROFILE_DB, events, events);
    const pairRequest = {
      inviteId,
      matchId: inviteId,
      playerId: host,
      opponentId: guest,
    };
    const initial = await gameplay.readMatchPair!(pairRequest);
    expect(await events.readMatchPair!(pairRequest)).toEqual(initial);
    expect(await rating.readMatchPair!(pairRequest)).toEqual(initial);
    expect(await snapshot(workerEnv, host, inviteId)).toEqual(
      normalizeMatchSnapshot(initial.playerMatch),
    );
    expect(
      await readMatchStateRoutes(db, [
        { playerId: host, matchId: inviteId },
      ]).then((rows) => rows[0]),
    ).toEqual({
      actorUid: host,
      matchId: inviteId,
      inviteId,
      epoch: 2,
      kind: "durable",
    });
    const move = firstMove(inviteId, host);
    const command = await compactMove(
      move,
      normalizeMatchSnapshot(initial.playerMatch)!.fen,
    );
    expect(await post(host, "/matches/move", command)).toMatchObject({
      outcome: "applied",
    });
    expect(await post(host, "/matches/move", command)).toMatchObject({
      outcome: "already-applied",
    });
    expect(
      await post(guest, "/matches/surrender", {
        inviteId,
        matchId: inviteId,
        playerId: guest,
      }),
    ).toMatchObject({ actorUid: guest });
    const finished = await events.readMatchPair!(pairRequest);
    expect(finished.playerMatch).toMatchObject({
      fen: move.fen,
      flatMovesString: move.flatMovesString,
    });
    expect(finished.opponentMatch).toMatchObject({ status: "surrendered" });
    expect(finished.revision).toBeGreaterThan(initial.revision);
    const proposed = await post(host, "/rematches/propose", mutation(inviteId));
    expect(proposed.matchId).toBe(`${inviteId}1`);
    await post(guest, "/matches/ensure", {
      ...mutation(inviteId),
      matchId: proposed.matchId,
    });
    expect(
      await snapshot(workerEnv, guest, String(proposed.matchId)),
    ).toMatchObject({ status: "active", flatMovesString: "" });
    expect(await snapshot(workerEnv, host, inviteId)).toMatchObject({
      fen: move.fen,
    });
    await post(host, "/rematches/end", {
      inviteId,
      operationId: crypto.randomUUID(),
    });
    expect(
      await db
        .prepare("SELECT COUNT(*) AS count FROM match_state_write_admissions")
        .first("count"),
    ).toBe(0);
    expect(credentialReads).toEqual([]);
    expect(network).not.toHaveBeenCalled();
  });

  it("keeps timer deadlines and completes a timeout through the default route", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const { workerEnv, post, network, credentialReads } = runtime();
    const { inviteId, host, guest } = await series(post);
    const repository = createEventGameplayRepository(workerEnv);
    const initial = await repository.readMatchPair!({
      inviteId,
      matchId: inviteId,
      playerId: host,
      opponentId: guest,
    });
    const hostMatch = normalizeMatchSnapshot(initial.playerMatch)!;
    const guestMatch = normalizeMatchSnapshot(initial.opponentMatch)!;
    const state = resolveMatchTimerGame(hostMatch, guestMatch);
    const playerId = state.activeColor === hostMatch.color ? guest : host;
    const opponentId = playerId === host ? guest : host;
    const request = { inviteId, matchId: inviteId, playerId, opponentId };
    const started = await post(playerId, "/matches/timer/start", request);
    const timer = parseStrictMatchTimer(started.timer)!;
    expect(timer.deadlineAtMs).toBeGreaterThan(now);
    clock.mockReturnValue(now + 1_000);
    expect(
      (await post(playerId, "/matches/timer/start", request)).timer,
    ).toEqual(started.timer);
    clock.mockReturnValue(timer.deadlineAtMs + 1);
    expect(await post(playerId, "/matches/timer/claim", request)).toEqual({
      ok: true,
    });
    expect(await snapshot(workerEnv, playerId, inviteId)).toMatchObject({
      timer: MATCH_TIMER_TERMINAL,
    });
    const pair = await repository.readMatchPair!(request);
    expect(pair.claim).toMatchObject({
      status: "claimed",
      playerId,
      opponentId,
      timer: started.timer,
    });
    const room = workerEnv.INVITE_REACTIONS.getByName(inviteId);
    await runInDurableObject(room, (_instance, durableState) => {
      expect(
        durableState.storage.sql
          .exec<{ mode: string }>(
            "SELECT mode FROM match_state_timer_cohorts_canonical WHERE match_id = ?",
            inviteId,
          )
          .one().mode,
      ).toBe("local");
      expect(
        durableState.storage.sql
          .exec<{ count: number }>(
            "SELECT COUNT(*) AS count FROM match_state_timer_starts_canonical WHERE match_id = ?",
            inviteId,
          )
          .one().count,
      ).toBe(1);
    });
    const pendingEffects = () =>
      runInDurableObject(
        room,
        (_instance, durableState) =>
          durableState.storage.sql
            .exec<{ count: number }>(
              "SELECT COUNT(*) AS count FROM match_state_effects_canonical WHERE completed_at_ms IS NULL",
            )
            .one().count,
      );
    expect(await pendingEffects()).toBe(1);
    expect(await runDurableObjectAlarm(room)).toBe(true);
    expect(await pendingEffects()).toBe(0);
    await runInDurableObject(room, (_instance, durableState) => {
      expect(
        durableState.storage.sql
          .exec("SELECT * FROM match_completions_canonical")
          .one(),
      ).toMatchObject({
        winner_uid: playerId,
        loser_uid: opponentId,
        ratings: 0,
        wagers: 0,
        event: 0,
        next_at_ms: null,
      });
      expect(
        durableState.storage.sql
          .exec<{ count: number }>(
            "SELECT COUNT(*) AS count FROM match_state_timer_starts_canonical WHERE match_id = ?",
            inviteId,
          )
          .one().count,
      ).toBe(1);
    });
    expect(
      await db
        .prepare("SELECT COUNT(*) AS count FROM match_state_write_admissions")
        .first("count"),
    ).toBe(0);
    expect(credentialReads).toEqual([]);
    expect(network).not.toHaveBeenCalled();
  });

  it("materializes event matches and retained timer effects through the default event adapter", async () => {
    const { workerEnv, network, credentialReads } = runtime();
    const eventId = crypto.randomUUID().replaceAll("-", "").slice(0, 11);
    const inviteId = crypto.randomUUID().replaceAll("-", "").slice(0, 11);
    const host = `event-host-${eventId}`;
    const guest = `event-guest-${eventId}`;
    rooms.add(inviteId);
    const repository = createEventGameplayRepository(workerEnv);
    await commitEventCompatibilityFixture(
      repository,
      decodeEventUpdates({
        [`events/${eventId}`]: eventDocumentFixture({
          schemaVersion: 3,
          eventId,
          status: "scheduled",
          createdAtMs: 100,
          updatedAtMs: 100,
          startAtMs: 1_000,
          createdByProfileId: "profile-one",
          createdByLoginUid: host,
          createdByUsername: "ivan",
          participants: {},
          rounds: {},
        }),
      }),
    );
    const fen = new Game().toFen();
    await commitEventCompatibilityFixture(
      repository,
      decodeEventUpdates({
        [`events/${eventId}`]: eventDocumentFixture({
          eventId,
          status: "active",
          createdAtMs: 100,
          updatedAtMs: 200,
          startAtMs: 1000,
          startedAtMs: 200,
          createdByProfileId: "profile-one",
          createdByLoginUid: host,
          createdByUsername: "ivan",
          bracketSize: 2,
          roundCount: 1,
          participants: {
            "host-profile": { loginUid: host, displayName: "host" },
            "guest-profile": { loginUid: guest, displayName: "guest" },
          },
          rounds: {
            "0": {
              roundIndex: 0,
              status: "active",
              createdAtMs: 200,
              matches: {
                "0_0": {
                  matchKey: "0_0",
                  inviteId,
                  status: "pending",
                  hostProfileId: "host-profile",
                  hostLoginUid: host,
                  hostDisplayName: "host",
                  hostEmojiId: 1,
                  hostAura: "none",
                  guestProfileId: "guest-profile",
                  guestLoginUid: guest,
                  guestDisplayName: "guest",
                  guestEmojiId: 2,
                  guestAura: "none",
                },
              },
            },
          },
        }),
        [`invites/${inviteId}`]: {
          eventId,
          eventOwned: true,
          hostId: host,
          guestId: guest,
        },
        [`players/${host}/matches/${inviteId}`]: {
          fen,
          flatMovesString: "",
          color: "white",
          emojiId: 1,
          aura: "none" as const,
        },
        [`players/${guest}/matches/${inviteId}`]: {
          fen,
          flatMovesString: "",
          color: "black",
          emojiId: 2,
          aura: "none" as const,
        },
      }),
    );
    expect(await readEventSnapshot(env.EVENT_DB, eventId)).toMatchObject({
      event: { status: "active" },
      revision: 2,
    });
    const original = await repository.readMatchPair!({
      inviteId,
      matchId: inviteId,
      playerId: host,
      opponentId: guest,
    });
    expect(original.playerMatch).toMatchObject({ color: "white", fen });
    expect(original.opponentMatch).toMatchObject({ color: "black", fen });
    await commitEventCompatibilityFixture(
      repository,
      decodeEventUpdates({
        [`events/${eventId}/updatedAtMs`]: 300,
        [`players/${host}/matches/${inviteId}/timer`]: MATCH_TIMER_TERMINAL,
      }),
    );
    const finished = unwrapMatchStateWireFixture(
      await getMatchStateRpc(workerEnv, inviteId).readCanonicalMatchPair({
        inviteId,
        matchId: inviteId,
        playerId: host,
        opponentId: guest,
        epoch: 2,
      }),
    );
    expect(finished.playerMatch).toMatchObject({ timer: MATCH_TIMER_TERMINAL });
    expect(finished.claim).toBeNull();
    expect(finished.revision).toBeGreaterThan(original.revision);
    expect(
      await readMatchStateRoutes(db, [
        { playerId: guest, matchId: inviteId },
      ]).then((rows) => rows[0]),
    ).toMatchObject({
      kind: "durable",
      inviteId,
      epoch: 2,
    });
    expect(
      await db
        .prepare("SELECT COUNT(*) AS count FROM match_state_write_admissions")
        .first("count"),
    ).toBe(0);
    expect(credentialReads).toEqual([]);
    expect(network).not.toHaveBeenCalled();
  });
});

beforeAll(activateCanonicalApplicationFixture);
