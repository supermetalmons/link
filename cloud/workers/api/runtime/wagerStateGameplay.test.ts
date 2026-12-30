import { publishTestStake } from "../test/wagerFrozenTestUtils.ts";
import { applyCanonicalTestMigrations } from "./canonicalTestMigrations.ts";
import { observeD1FailureDatabase } from "./d1FailureTestUtils.ts";
import { inviteDocumentFixture } from "../test/inviteDocumentFixture.ts";
import { matchDocumentFixture } from "../test/matchRecordFixture.ts";
import { env } from "cloudflare:workers";
import type { D1Migration } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { Game } from "mons-rules";
import { AuthApiFailure } from "../src/authErrors.ts";
import { createCanonicalIdentityProfiles } from "../src/authIdentityCanonical/profiles.ts";
import { canonicalScoreMatchPair } from "../../../../test/fixtures/completedMatchPair.mjs";
import { createEmptyMaterials } from "@mons/shared/mining";
import { createDefaultProfileAppearance } from "@mons/shared/appearance";
import type { StoredPlayerProfile } from "../src/profileCanonical/contracts.ts";
import type { MatchStatePort } from "../src/repositoryContracts.ts";
import { createGameplayRepository } from "../src/gameplayRepository.ts";
import { createInviteSourceReader } from "../src/inviteSource.ts";
import {
  commitCanonicalPlan,
  materializeCanonicalProfile,
  readCanonicalWagerSettlement,
} from "../src/profileCanonicalD1.ts";
import { createWagerReservationRuntime } from "../src/wagerReservationRuntime.ts";
import { createWagerStateRepository } from "../src/wagerStateRepository.ts";
import { settleMatchWagers } from "../src/matchWagerSettlement.ts";
import { MatchStateStore } from "../src/matchStateStore.ts";
import { runInCanonicalMatchWriterFixture } from "./canonicalMatchTestFixture.ts";
import {
  ReservationDeficit,
  consumeWagerReservationOperation,
  createOperationId,
  createWagerReservationOperationId,
  reserveAcceptedMaterialsOnce,
  reserveFrozenMaterialsOnce,
} from "../src/wagerReservationOperations.ts";
import {
  acceptWagerProposal,
  removeWagerProposal,
  sendWagerProposal,
} from "../src/wagerProposal.ts";
import {
  buildWagerClaim,
  classifyWagerSettlementRetry,
  resolveWagerOutcome,
  resumeWagerSettlement,
  type WagerSettlementRetryTask,
} from "../src/wagerOutcome.ts";
import { createMemoryGameplayCoordinationStores } from "../test/gameplayCoordinationTestUtils.ts";
import { applyRetiredProfileMigrations } from "./profileTestMigrations.ts";

const testEnv = env as Env & {
  TEST_PROFILE_D1_MIGRATIONS: D1Migration[];
  TEST_D1_MIGRATIONS: D1Migration[];
};
const now = () => 3_000_000;

async function insertProfile(loginUid: string, slime = 10) {
  const profile: StoredPlayerProfile = {
    ...createDefaultProfileAppearance(2),
    completedProblemIds: [],
    isTutorialCompleted: false,
    id: `profile-${loginUid}`,
    nonce: 1,
    rating: 1500,
    totalManaPoints: 0,
    win: false,
    emoji: 2,
    username: null,
    eth: null,
    sol: null,
    feb2026UniqueOpponentsCount: 0,
    mining: {
      lastRockDate: "2026-09-07",
      materials: { ...createEmptyMaterials(), dust: 10, slime },
    },
  };
  await commitCanonicalPlan(env.PROFILE_DB, {
    expectations: [
      { kind: "profile-absent", profileId: profile.id },
      { kind: "login-owner-absent", loginUid },
    ],
    mutations: [
      {
        kind: "insert-active-profile",
        value: materializeCanonicalProfile({
          profile,
          createdAtMs: now(),
          updatedAtMs: now(),
        }),
      },
      {
        kind: "insert-login-owner",
        value: {
          loginUid,
          profileId: profile.id,
          createdAtMs: now(),
          updatedAtMs: now(),
        },
      },
    ],
  });
  return profile.id;
}

async function linkAlias(profileId: string) {
  const loginUid = `${profileId}-alias`;
  await commitCanonicalPlan(env.PROFILE_DB, {
    expectations: [{ kind: "login-owner-absent", loginUid }],
    mutations: [
      {
        kind: "insert-login-owner",
        value: {
          loginUid,
          profileId,
          createdAtMs: now(),
          updatedAtMs: now(),
        },
      },
    ],
  });
  return loginUid;
}

const dustBalance = (dust: number, held: number) => ({
  inventory: { mining: { materials: { dust } } },
  frozen: { dust: held },
});

async function fixture({
  failCompletedWrite = false,
  hostSlime = 10,
  rematches = "",
} = {}) {
  const inviteId = `wager_${crypto.randomUUID().replaceAll("-", "")}`;
  const host = `${inviteId}-host`;
  const guest = `${inviteId}-guest`;
  const [hostProfile, guestProfile] = await Promise.all([
    insertProfile(host, hostSlime),
    insertProfile(guest),
  ]);
  let sourceWrites = 0;
  let failureInjected = false;
  let surrenderedMatchId: string | undefined;
  const fen = new Game().toFen();
  const memoryState: MatchStatePort = {
    async readMatchRecord({
      playerId,
      matchId,
    }): Promise<import("../src/matchStateTypes.ts").MatchStateRecord | null> {
      if (!matchId.startsWith(inviteId))
        throw new Error("unexpected-match-read");
      if (playerId === host)
        return matchDocumentFixture({
          color: "white",
          fen,
          flatMovesString: "",
        });
      if (playerId === guest)
        return matchDocumentFixture({
          color: "black",
          fen,
          flatMovesString: "",
          status: matchId === surrenderedMatchId ? "surrendered" : "active",
        });
      throw new Error("unexpected-player-read");
    },
    async readMatchRecords(inputs, signal) {
      return Promise.all(
        inputs.map((input) => memoryState.readMatchRecord(input, signal)),
      );
    },
    async readMatchPair(input, signal) {
      return {
        ...input,
        epoch: 1,
        revision: 0,
        claim: null,
        playerMatch: (await memoryState.readMatchRecord(
          { playerId: input.playerId, matchId: input.matchId },
          signal,
        )) as import("../src/matchStateTypes.ts").MatchStateRecord | null,
        opponentMatch: input.opponentId
          ? ((await memoryState.readMatchRecord(
              { playerId: input.opponentId, matchId: input.matchId },
              signal,
            )) as import("../src/matchStateTypes.ts").MatchStateRecord | null)
          : null,
      };
    },
    async readMatchPairs(inputs, signal) {
      return Promise.all(
        inputs.map((input) => memoryState.readMatchPair(input, signal)),
      );
    },
    async prepareExistingRematch() {
      sourceWrites++;
      throw new Error("unexpected-source-write");
    },
    async createMatchRecords() {
      sourceWrites++;
      throw new Error("unexpected-source-write");
    },
    async applyMatchEventEffects() {
      sourceWrites++;
      throw new Error("unexpected-source-write");
    },
  };
  let beforePublication: (() => Promise<void>) | undefined;
  let publishing = false;
  const profileDb = new Proxy(env.PROFILE_DB, {
    get(target, property) {
      if (property === "batch")
        return async <T>(statements: D1PreparedStatement[]) => {
          if (publishing && beforePublication) {
            const run = beforePublication;
            beforePublication = undefined;
            await run();
          }
          const result = await target.batch<T>(statements);
          if (failCompletedWrite && !failureInjected) {
            const row = await target
              .prepare(
                "SELECT json_extract(wager_json, '$.settlement.state') AS state FROM invite_wager_states_canonical WHERE invite_id = ? AND match_id = ?",
              )
              .bind(inviteId, inviteId)
              .first<{ state: string }>();
            if (row?.state === "completed") {
              failureInjected = true;
              throw new Error("ambiguous-completed-wager-write");
            }
          }
          return result;
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const runtimeEnv = { ...env, PROFILE_DB: profileDb };
  const invite = inviteDocumentFixture({
    hostId: host,
    guestId: guest,
    hostColor: "white",
    hostRematches: rematches,
    guestRematches: rematches,
  });
  await env.PROFILE_GAMES_DB.prepare(
    `INSERT INTO invite_sources_canonical (invite_id, source_json, revision, updated_at_ms)
       VALUES (?, ?, 1, ?)`,
  )
    .bind(inviteId, JSON.stringify(invite), now())
    .run();
  const repository = createGameplayRepository(runtimeEnv, {
    stateClient: memoryState,
    now,
  });
  const runtime = createWagerReservationRuntime(runtimeEnv, repository, {
    now,
    notify: async () => {},
    publish: async (stake, writer, signal) => {
      publishing = true;
      try {
        return await publishTestStake(repository, stake, writer, signal);
      } finally {
        publishing = false;
      }
    },
  });
  const readSource = createInviteSourceReader(runtimeEnv);
  const { mutationLocks } = createMemoryGameplayCoordinationStores();
  const request = {
    inviteId,
    matchId: inviteId,
    material: "dust" as const,
    count: 2,
  };
  const send = (uid = host, material: "dust" | "slime" = "dust") =>
    runtime.run("send", (admitted, guard) =>
      sendWagerProposal({ uid }, { ...request, material }, admitted, {
        now,
        mutationLocks,
        assertMutationAllowed: guard,
      }),
    );
  const removeHostOffer = (action: "cancel" | "decline") =>
    runtime.run(action, (admitted, guard) =>
      removeWagerProposal(
        { uid: action === "cancel" ? host : guest },
        request,
        action,
        admitted,
        { now, mutationLocks, assertMutationAllowed: guard },
      ),
    );
  const accept = (uid = guest) =>
    runtime.run("accept", (admitted, guard) =>
      acceptWagerProposal({ uid }, request, admitted, {
        now,
        mutationLocks,
        assertMutationAllowed: guard,
      }),
    );
  const reserveOnly = async (matchId = inviteId, legacy = false) =>
    runtime.run("send", async (admitted) =>
      reserveFrozenMaterialsOnce(
        admitted,
        host,
        await createWagerReservationOperationId(
          "send",
          inviteId,
          matchId,
          host,
        ),
        "dust",
        2,
        { ...createEmptyMaterials(), dust: 10 },
        now,
        new AbortController().signal,
        legacy ? undefined : { inviteId, matchId },
      ),
    );
  let notifications = 0;
  const complete = (winnerUid = guest) =>
    settleMatchWagers(
      {
        ...runtimeEnv,
        INVITE_REACTIONS: new Proxy(runtimeEnv.INVITE_REACTIONS, {
          get() {
            throw new Error("unexpected-room-rpc");
          },
        }),
      },
      {
        invite,
        inviteId,
        matchId: inviteId,
        winnerUid,
        loserUid: winnerUid === host ? guest : host,
      },
      async () => {
        notifications++;
      },
    );
  return {
    async registerRounds(indices: number[]) {
      const series = { state: "open", indices };
      await env.PROFILE_GAMES_DB.prepare(
        "UPDATE invite_sources_canonical SET source_json = ?, revision = revision + 1 WHERE invite_id = ?",
      )
        .bind(
          JSON.stringify({
            ...invite,
            hostRematches: series,
            guestRematches: series,
          }),
          inviteId,
        )
        .run();
    },
    beforePublication(work: () => Promise<void>) {
      beforePublication = work;
    },
    surrenderGuest: (matchId = request.matchId) => {
      surrenderedMatchId = matchId;
    },
    complete,
    reserveOnly,
    notifications: () => notifications,
    inviteId,
    host,
    guest,
    hostProfile,
    guestProfile,
    request,
    repository,
    runtime,
    readSource,
    send,
    accept,
    removeHostOffer,
    mutationLocks,
    sourceWrites: () => sourceWrites,
    failureInjected: () => failureInjected,
  };
}

function settlementReplay(
  {
    inviteId,
    guest,
    request,
    runtime,
    repository,
    complete,
  }: Awaited<ReturnType<typeof fixture>>,
  operationId: string,
) {
  const task: WagerSettlementRetryTask = {
    kind: "wager-settlement",
    inviteId,
    matchId: inviteId,
    operationId,
  };
  return {
    classify: () => classifyWagerSettlementRetry(task, repository),
    completion: () => complete(),
    async queue() {
      expect(
        await runtime.run("wager-settlement", (admitted, guard) =>
          resumeWagerSettlement(task, admitted, now, guard),
        ),
      ).toBe("completed");
    },
    async outcome() {
      expect(
        await runtime.run("wager-settlement", (admitted, guard) =>
          resolveWagerOutcome({ uid: guest }, request, admitted, {
            now,
            resolveResult: () => "win",
            assertMutationAllowed: guard,
          }),
        ),
      ).toMatchObject({ ok: true, reason: "already-resolved" });
    },
  };
}

async function queueTask(
  state: Awaited<ReturnType<typeof fixture>>,
): Promise<WagerSettlementRetryTask> {
  const { inviteId, host, hostProfile, guest, guestProfile } = state;
  return {
    kind: "wager-settlement",
    inviteId,
    matchId: inviteId,
    operationId: await createOperationId(
      "wager-settlement",
      inviteId,
      inviteId,
    ),
    resolution: {
      winnerUid: host,
      winnerProfileId: hostProfile,
      loserUid: guest,
      loserProfileId: guestProfile,
    },
  };
}

async function interruptLegacyPayment(
  { runtime, request, host, repository }: Awaited<ReturnType<typeof fixture>>,
  stage: "after-transfer" | "after-acceptance-release",
) {
  await expect(
    runtime.run("outcome", (admitted, guard) => {
      admitted.applyWagerTransferOnce = async (input) => {
        expect(await repository.applyWagerTransferOnce(input)).toBe("applied");
        if (stage === "after-acceptance-release") {
          const wager = await repository.wagers.readWager(request);
          const releases = wager!.settlement!.releases;
          for (const { uid, reservationOperationIds } of releases) {
            const ids =
              uid === host
                ? reservationOperationIds
                : reservationOperationIds.slice(0, 1);
            for (const id of ids)
              await consumeWagerReservationOperation(admitted, uid, id, true);
          }
        }
        throw new Error("interrupted-legacy-payment");
      };
      return resolveWagerOutcome({ uid: host }, request, admitted, {
        now,
        assertMutationAllowed: guard,
      });
    }),
  ).rejects.toThrow("interrupted-legacy-payment");
}

function waitingRoomOutcome({
  repository,
  runtime,
  host,
  request,
}: Awaited<ReturnType<typeof fixture>>) {
  const readPair = repository.readMatchPair;
  repository.readMatchPair = async (input) => {
    expect(input.forSettlement).toBe("wagers");
    return {
      ...(await readPair(input)),
      revision: 2,
      settlementDisposition: "waiting",
    };
  };
  return () =>
    runtime.run("outcome", (admitted, guard) =>
      resolveWagerOutcome({ uid: host }, request, admitted, {
        assertMutationAllowed: guard,
        resolveResult: () => {
          throw new Error("unexpected-result-calculation");
        },
        scheduleRetry: async () => {
          throw new Error("unexpected-retry");
        },
      }),
    );
}

async function expectRoomHoldCleanup(
  state: Awaited<ReturnType<typeof fixture>>,
) {
  const { host, runtime, repository, request } = state;
  const replay = waitingRoomOutcome(state);
  const before = await repository.wagers.readWagerSnapshot(request);
  const held = await runtime.readBalance(host);
  await expect(replay()).rejects.toMatchObject({
    status: 503,
    message: "wager-settlement-pending",
  });
  expect(await runtime.readBalance(host)).toEqual(held);
  expect(await repository.wagers.readWagerSnapshot(request)).toEqual(before);
  await state.complete(host);
  expect(await replay()).toMatchObject({
    ok: true,
    reason: "already-resolved",
  });
}

async function seedLegacyMarker(inviteId: string) {
  await env.PROFILE_DB.prepare(
    `INSERT INTO invite_wager_states_canonical
     (invite_id, match_id, wager_json, resolution_marker, revision, updated_at_ms)
     VALUES (?, ?, NULL, 1, 1, ?)`,
  )
    .bind(inviteId, inviteId, now())
    .run();
}

describe("D1 wager gameplay integration", () => {
  beforeAll(async () => {
    await applyCanonicalTestMigrations(
      env.PROFILE_GAMES_DB,
      testEnv.TEST_D1_MIGRATIONS,
    );
    await applyRetiredProfileMigrations(
      env.PROFILE_DB,
      testEnv.TEST_PROFILE_D1_MIGRATIONS,
      "a".repeat(64),
    );
    await env.PROFILE_GAMES_DB.batch([
      env.PROFILE_GAMES_DB.prepare(
        "UPDATE automatch_runtime_control SET backend = 'd1', state = 'active' WHERE singleton = 1",
      ),
      env.PROFILE_GAMES_DB.prepare(
        `UPDATE invite_source_control SET backend = 'd1', state = 'active',
         epoch = 1, verified_at_ms = 1, activated_at_ms = 1 WHERE singleton = 1`,
      ),
    ]);
  });

  it.each(["score", "surrender"] as const)(
    "rejects new bets after a committed %s while the completion alarm is pending",
    async (kind) => {
      const state = await fixture();
      const { inviteId, host, guest, request } = state;
      const room = env.INVITE_REACTIONS.getByName(inviteId);
      await runInCanonicalMatchWriterFixture(room, async (_, ctx) => {
        const clock = 2_000_000_000_000;
        const store = new MatchStateStore(ctx.storage, { now: () => clock });
        const { hostMatch, guestMatch } = canonicalScoreMatchPair({
          completed: false,
        });
        const input = { inviteId, matchId: inviteId, epoch: 1 };
        await store.createRecords({
          ...input,
          records: [
            {
              matchId: inviteId,
              playerId: host,
              marker: "created-white",
              value: matchDocumentFixture(hostMatch),
            },
            {
              matchId: inviteId,
              playerId: guest,
              marker: "created-black",
              value: matchDocumentFixture(guestMatch),
            },
          ],
        });
        let reads = 0;
        state.repository.readMatchPair = async (value) => {
          reads++;
          return store.readPair({ ...value, epoch: 1 });
        };
        expect(await state.send()).toEqual({ ok: true, count: 2 });
        const before = await state.repository.wagers.readWagerSnapshot(request);
        const balances = () =>
          Promise.all(
            [host, guest].map((uid) => state.runtime.readBalance(uid)),
          );
        const reserved = await balances();
        if (kind === "surrender")
          await store.surrender({ ...input, playerId: host });
        else {
          const end = canonicalScoreMatchPair().guestMatch;
          await store.move({
            ...input,
            playerId: guest,
            opponentId: host,
            previousFlatMovesString: guestMatch.flatMovesString,
            flatMovesString: end.flatMovesString,
            fen: end.fen,
          });
        }
        expect(await ctx.storage.getAlarm()).toBe(clock);
        expect(store.completions.nextAt()).toBe(clock);
        expect(await state.send()).toEqual({ ok: true, count: 2 });
        expect(reads).toBe(2);
        expect(await state.send(guest)).toEqual({
          ok: false,
          reason: "proposal-unavailable",
        });
        expect(await state.accept()).toEqual({
          ok: false,
          reason: "proposal-unavailable",
        });
        expect(reads).toBe(4);
        expect(await balances()).toEqual(reserved);
        expect(
          await state.repository.wagers.readWagerSnapshot(request),
        ).toEqual(before);
        expect(store.completions.nextAt()).toBe(clock);
        await ctx.storage.deleteAlarm();
      });
    },
  );

  it("settles a canonical result without callers, self RPCs or duplicate transfers", async () => {
    const state = await fixture();
    expect((await state.send()).ok).toBe(true);
    expect((await state.accept()).ok).toBe(true);
    state.repository.readMatchPair = async () => {
      throw new Error("agreement replay must not read the room");
    };
    expect(await state.accept()).toEqual({ ok: true, count: 2 });
    expect(await state.send()).toMatchObject({
      ok: true,
      agreed: { count: 2 },
    });
    await state.complete();
    await state.complete();
    expect(await state.send()).toMatchObject({
      ok: true,
      agreed: { count: 2 },
    });
    expect(await state.accept()).toEqual({ ok: true, count: 2 });
    expect(state.notifications()).toBe(1);
    expect(
      (await state.repository.getMiningMaterials(state.hostProfile)).dust,
    ).toBe(8);
    expect(
      (await state.repository.getMiningMaterials(state.guestProfile)).dust,
    ).toBe(12);
    for (const uid of [state.host, state.guest])
      expect((await state.runtime.readBalance(uid)).frozen.dust).toBe(0);
    expect(
      await state.repository.wagers.readWagerSnapshot(state.request),
    ).toMatchObject({
      resolutionMarker: true,
      wager: {
        state: "settled",
        resolved: { winnerId: state.guest, loserId: state.host, count: 2 },
      },
    });
  });

  it("rejects a completion for an unrelated participant before changing a reservation", async () => {
    const state = await fixture();
    await state.send();
    await state.accept();
    await expect(state.complete("other")).rejects.toThrow(
      "invalid-wager-completion",
    );
    expect((await state.runtime.readBalance(state.host)).frozen.dust).toBe(2);
    expect(
      await state.repository.wagers.readWagerSnapshot(state.request),
    ).toMatchObject({
      resolutionMarker: null,
      wager: { state: "agreed", resolved: null, settlement: null },
    });
    await state.complete();
    expect((await state.runtime.readBalance(state.host)).frozen.dust).toBe(0);
  });

  it("retries after a lost settlement acknowledgement using the stored result", async () => {
    const state = await fixture({ failCompletedWrite: true });
    await state.send();
    await state.accept();
    await expect(state.complete()).rejects.toThrow(
      "ambiguous-completed-wager-write",
    );
    expect(state.failureInjected()).toBe(true);
    await state.complete();
    expect(
      (await state.repository.getMiningMaterials(state.guestProfile)).dust,
    ).toBe(12);
    expect(
      (await state.repository.getMiningMaterials(state.hostProfile)).dust,
    ).toBe(8);
    expect(state.notifications()).toBe(1);
  });

  it("releases unaccepted wagers and rejects later sends and accepts", async () => {
    const state = await fixture();
    expect((await state.send()).ok).toBe(true);
    await state.complete();
    expect(state.notifications()).toBe(1);
    expect((await state.runtime.readBalance(state.host)).frozen.dust).toBe(0);
    expect(await state.accept()).toEqual({
      ok: false,
      reason: "proposal-missing",
    });
    expect(await state.send(state.guest)).toEqual({
      ok: false,
      reason: "proposal-unavailable",
    });
    expect((await state.runtime.readBalance(state.guest)).frozen.dust).toBe(0);
    expect(
      await state.repository.wagers.readWagerSnapshot(state.request),
    ).toMatchObject({
      resolutionMarker: true,
      wager: {
        state: "settled",
        resolved: null,
        proposals: {},
        settlement: { kind: "proposals", state: "completed" },
      },
    });
  });

  it("closes an empty match once and fences legacy senders without publishing a wager", async () => {
    const state = await fixture();
    await state.complete();
    await state.complete();
    expect(await state.send()).toEqual({
      ok: false,
      reason: "proposal-unavailable",
    });
    expect(await state.reserveOnly()).toBe(0);
    expect(await state.reserveOnly(state.inviteId, true)).toBe(0);
    expect(state.notifications()).toBe(0);
    for (const uid of [state.host, state.guest]) {
      expect(await state.runtime.readBalance(uid)).toEqual({
        frozen: createEmptyMaterials(),
        revision: 1,
      });
    }
    expect(
      await env.PROFILE_DB.prepare(
        "SELECT revision, wager_json, resolution_marker FROM invite_wager_states_canonical WHERE invite_id = ? AND match_id = ?",
      )
        .bind(state.inviteId, state.inviteId)
        .first(),
    ).toEqual({ revision: 1, wager_json: null, resolution_marker: 1 });
  });

  it.each(["current", "legacy", "legacy-with-marker"] as const)(
    "releases an interrupted %s first send without consuming a rematch reservation",
    async (version) => {
      const state = await fixture();
      if (version === "legacy-with-marker")
        await seedLegacyMarker(state.inviteId);
      expect(
        await state.reserveOnly(state.inviteId, version !== "current"),
      ).toBe(2);
      expect(await state.reserveOnly(state.inviteId + "1")).toBe(2);
      expect((await state.runtime.readBalance(state.host)).frozen.dust).toBe(4);
      await state.complete();
      await state.complete();
      expect((await state.runtime.readBalance(state.host)).frozen.dust).toBe(2);
      expect(await state.reserveOnly()).toBe(0);
      expect(
        (await state.repository.getMiningMaterials(state.hostProfile)).dust,
      ).toBe(10);
    },
  );

  for (const marked of [false, true]) {
    it.each(["outcome", "queue", "legacy-queue"] as const)(
      `repairs a legacy first hold with no wager row (marker=${marked}) on %s replay`,
      async (via) => {
        const state = await fixture();
        const { host, guest, runtime, repository, inviteId, request } = state;
        if (marked) await seedLegacyMarker(inviteId);
        await state.reserveOnly(inviteId, true);
        await state.reserveOnly(inviteId + "1");
        state.surrenderGuest();
        const task = await queueTask(state);
        if (via === "legacy-queue") delete task.resolution;
        const balances = () => runtime.readBalance(host);
        expect((await balances()).frozen.dust).toBe(4);
        if (via !== "outcome") {
          expect(await classifyWagerSettlementRetry(task, repository)).toBe(
            "pending",
          );
          expect(
            await runtime.run("queue", (admitted, guard) =>
              resumeWagerSettlement(task, admitted, now, guard),
            ),
          ).toBe("completed");
        } else {
          expect(
            await runtime.run("outcome", (admitted, guard) =>
              resolveWagerOutcome({ uid: host }, request, admitted, {
                now,
                assertMutationAllowed: guard,
              }),
            ),
          ).toMatchObject({
            ok: true,
            reason: marked ? "already-resolved" : "no-wager",
          });
        }
        const after = await balances();
        expect(after.frozen.dust).toBe(2);
        expect((await runtime.readBalance(guest)).frozen.dust).toBe(0);
        await runtime.run("queue", (admitted, guard) =>
          resumeWagerSettlement(task, admitted, now, guard),
        );
        expect(await balances()).toEqual(after);
        expect(
          (await repository.getMiningMaterials(state.hostProfile)).dust,
        ).toBe(10);
        expect(
          (await repository.getMiningMaterials(state.guestProfile)).dust,
        ).toBe(10);
      },
    );
  }

  it("keeps a marked round pending while an interrupted first send is still held", async () => {
    const state = await fixture();
    await seedLegacyMarker(state.inviteId);
    await state.reserveOnly(state.inviteId, true);
    await state.reserveOnly(state.inviteId + "1");
    state.surrenderGuest();
    expect((await state.runtime.readBalance(state.host)).frozen.dust).toBe(4);
    await expectRoomHoldCleanup(state);
    expect((await state.runtime.readBalance(state.host)).frozen.dust).toBe(2);
  });

  it.each(["agreed", "claimed", "proposed"] as const)(
    "leaves a revisioned %s wager to the room even with an older queued payout",
    async (stage) => {
      const state = await fixture();
      const { host, runtime, repository, request } = state;
      await state.send();
      if (stage !== "proposed") await state.accept();
      state.surrenderGuest();
      const task = await queueTask(state);
      if (stage !== "agreed") {
        const claim = await buildWagerClaim(request, task.resolution!, now());
        await runtime.run("claim", (admitted) =>
          admitted.wagerWriter.claimSettlement(request, claim),
        );
      }
      const replay = waitingRoomOutcome(state);
      const before = await repository.wagers.readWagerSnapshot(request);
      const held = await runtime.readBalance(host);
      expect(held.frozen.dust).toBe(2);
      expect(
        await runtime.run("queue", (admitted, guard) =>
          resumeWagerSettlement(task, admitted, now, guard),
        ),
      ).toBe("stale");
      expect(await runtime.readBalance(host)).toEqual(held);
      await expect(replay()).rejects.toMatchObject({
        status: 503,
        message: "wager-settlement-pending",
      });
      expect(await repository.wagers.readWagerSnapshot(request)).toEqual(
        before,
      );
      expect(
        (await repository.getMiningMaterials(state.hostProfile)).dust,
      ).toBe(10);
      await state.complete(host);
      expect(await replay()).toMatchObject({
        ok: true,
        reason: "already-resolved",
        mining: { materials: { dust: stage === "proposed" ? 10 : 12 } },
      });
      expect(
        (await repository.getMiningMaterials(state.guestProfile)).dust,
      ).toBe(stage === "proposed" ? 10 : 8);
      expect((await runtime.readBalance(host)).frozen.dust).toBe(0);
    },
  );

  it("does not release missing-record holds for stale, unrelated or unverified queue tasks", async () => {
    const state = await fixture();
    const { host, runtime, repository, inviteId } = state;
    await state.reserveOnly(inviteId, true);
    const task = await queueTask(state);
    const run = (input: WagerSettlementRetryTask) =>
      runtime.run("queue", (admitted, guard) =>
        resumeWagerSettlement(input, admitted, now, guard),
      );
    const before = await runtime.readBalance(host);
    expect(await run(task)).toBe("stale");
    state.surrenderGuest();
    expect(await run({ ...task, operationId: "a".repeat(64) })).toBe("stale");
    expect(
      await run({
        ...task,
        resolution: { ...task.resolution!, loserUid: "unrelated" },
      }),
    ).toBe("stale");
    expect(await runtime.readBalance(host)).toEqual(before);
    expect((await repository.getMiningMaterials(state.hostProfile)).dust).toBe(
      10,
    );
  });

  it("a retained pair cannot accept new stakes or a first payout outside its registered rounds", async () => {
    const state = await fixture({ rematches: "1;3" });
    const { host, guest, runtime, request, repository, inviteId } = state;
    request.matchId = inviteId + "2";
    const unavailable = { ok: false, reason: "proposal-unavailable" };
    expect(await state.send()).toEqual(unavailable);
    expect(await repository.wagers.readWager(request)).toBeNull();
    expect((await runtime.readBalance(host)).frozen.dust).toBe(0);
    await state.registerRounds([1, 2, 3]);
    expect(await state.send()).toEqual({ ok: true, count: 2 });
    await state.registerRounds([1, 3]);
    expect(await state.accept()).toEqual(unavailable);
    expect(await state.send(guest)).toEqual(unavailable);
    expect((await runtime.readBalance(guest)).frozen.dust).toBe(0);
    await state.registerRounds([1, 2, 3]);
    expect(await state.accept()).toEqual({ ok: true, count: 2 });
    await state.registerRounds([1, 3]);
    state.surrenderGuest();
    const queued: WagerSettlementRetryTask[] = [];
    const before = await repository.wagers.readWagerSnapshot(request);
    await expect(
      runtime.run("outcome", (admitted, guard) =>
        resolveWagerOutcome({ uid: host }, request, admitted, {
          now,
          assertMutationAllowed: guard,
          scheduleRetry: async (task) => {
            queued.push(task);
          },
        }),
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(queued).toEqual([]);
    expect(await repository.wagers.readWagerSnapshot(request)).toEqual(before);
    for (const uid of [host, guest]) {
      expect((await runtime.readBalance(uid)).frozen.dust).toBe(2);
      expect((await repository.getMiningMaterials("profile-" + uid)).dust).toBe(
        10,
      );
    }
  });

  it.each(
    (["claimed", "transferred", "completed"] as const).flatMap((stage) => [
      { stage, revision: 0 },
      { stage, revision: 2 },
    ]),
  )(
    "unregistered replay preserves the transfer boundary for a $stage wager at revision $revision",
    async ({ stage, revision }) => {
      const state = await fixture({ rematches: "1;2;3" });
      const {
        host,
        guest,
        runtime,
        request,
        inviteId,
        repository,
        hostProfile,
        guestProfile,
      } = state;
      request.matchId = inviteId + "2";
      await state.send();
      await state.accept();
      state.surrenderGuest();
      const resolve = (interrupt = false) =>
        runtime.run("outcome", (admitted, guard) => {
          if (interrupt) {
            const apply = admitted.applyWagerTransferOnce;
            admitted.applyWagerTransferOnce = async (...args) => {
              if (stage === "transferred") await apply(...args);
              throw new Error("interrupted");
            };
          }
          return resolveWagerOutcome({ uid: host }, request, admitted, {
            now,
            assertMutationAllowed: guard,
          });
        });
      if (stage === "completed")
        expect(await resolve()).toMatchObject({ ok: true });
      else await expect(resolve(true)).rejects.toThrow("interrupted");
      await state.registerRounds([1, 3]);
      const before = await repository.wagers.readWagerSnapshot(request);
      if (revision) {
        const read = repository.readMatchPair;
        repository.readMatchPair = async (input) => {
          expect(input.forSettlement).toBeUndefined();
          return { ...(await read(input)), revision };
        };
        if (stage !== "completed") {
          await expect(resolve()).rejects.toMatchObject({ status: 403 });
          const task = {
            kind: "wager-settlement" as const,
            inviteId,
            matchId: request.matchId,
            operationId: before.wager!.settlement!.operationId,
          };
          expect(
            await runtime.run("queue", (admitted, guard) =>
              resumeWagerSettlement(task, admitted, now, guard),
            ),
          ).toBe(stage === "transferred" ? "completed" : "stale");
        }
      }
      if (stage === "claimed") {
        await expect(resolve()).rejects.toMatchObject({ status: 403 });
        expect(await repository.wagers.readWagerSnapshot(request)).toEqual(
          before,
        );
      } else {
        expect(await resolve()).toMatchObject({ ok: true });
        expect(await resolve()).toMatchObject({
          ok: true,
          reason: "already-resolved",
        });
      }
      for (const uid of [host, guest])
        expect((await runtime.readBalance(uid)).frozen.dust).toBe(
          stage === "claimed" ? 2 : 0,
        );
      expect((await repository.getMiningMaterials(hostProfile)).dust).toBe(
        stage === "claimed" ? 10 : 12,
      );
      expect((await repository.getMiningMaterials(guestProfile)).dust).toBe(
        stage === "claimed" ? 10 : 8,
      );
    },
  );

  it.each([
    "import",
    "retained",
    "unclaimed",
    "wrong participant",
    "wrong queued participant",
    "wrong operation",
    "foreign reservation",
    "unfinished",
    "missing opponent",
    "quarantined",
    "review",
    "waiting",
    "done",
    "room 404",
    "unavailable",
  ] as const)(
    "resumes only a claimed proposal refund on a finished unregistered round (%s)",
    async (scenario) => {
      const state = await fixture({ rematches: "1;2;3" });
      const { host, guest, inviteId, request, runtime, repository } = state;
      const matchId = inviteId + "2";
      request.matchId = matchId;
      await state.send();
      await state.reserveOnly(inviteId + "1");
      const task = {
        ...(await queueTask(state)),
        matchId,
        operationId: await createOperationId(
          "wager-settlement",
          inviteId,
          matchId,
        ),
      };
      if (scenario !== "unclaimed") {
        const claim = await buildWagerClaim(request, task.resolution!, now());
        const proposal = await repository.wagers.readWager(request);
        if (scenario === "wrong operation") task.operationId = "a".repeat(64);
        const send =
          scenario === "foreign reservation"
            ? await createWagerReservationOperationId(
                "send",
                inviteId,
                inviteId + "1",
                host,
              )
            : claim.reservationOperationIdsByUid[host]!.send;
        const pending = {
          version: 2,
          state: "pending",
          operationId: task.operationId,
          claimedAtMs: now(),
          completedAtMs: null,
          kind: "proposals",
          releases: [host, guest].map((uid) => ({
            uid,
            reservationOperationIds: [
              claim.reservationOperationIdsByUid[uid]!.accept,
              ...(uid === host ? [send] : []),
            ],
          })),
        };
        await env.PROFILE_DB.prepare(
          "UPDATE invite_wager_states_canonical SET wager_json = ?, revision = revision + 1 WHERE invite_id = ? AND match_id = ?",
        )
          .bind(
            JSON.stringify({
              ...proposal,
              state: "settling",
              settlement: {
                ...pending,
                failureReason: null,
                fingerprint: JSON.stringify(pending),
              },
            }),
            inviteId,
            matchId,
          )
          .run();
      }
      await state.registerRounds([1, 3]);
      if (scenario === "wrong participant")
        repository.readInviteMetadata = async () =>
          inviteDocumentFixture({ hostId: host, guestId: "replacement" });
      if (scenario === "wrong queued participant")
        task.resolution!.loserUid = "replacement";
      if (scenario !== "unfinished") state.surrenderGuest();
      const readPair = repository.readMatchPair;
      repository.readMatchPair = async (input) => {
        expect(input.forSettlement).toBe("wagers");
        if (scenario === "room 404")
          throw new AuthApiFailure(404, "not-found", "match-not-found");
        if (scenario === "unavailable")
          throw new AuthApiFailure(
            503,
            "unavailable",
            "match-state-unavailable",
          );
        const pair = {
          ...(await readPair(input)),
          revision: scenario === "import" || scenario === "done" ? 0 : 2,
        };
        if (scenario === "quarantined")
          return { ...pair, outcomeUnderReview: true };
        if (scenario === "missing opponent")
          return { ...pair, opponentMatch: null };
        if (
          scenario === "review" ||
          scenario === "waiting" ||
          scenario === "done"
        )
          return { ...pair, settlementDisposition: scenario };
        return pair;
      };
      const resume = () =>
        runtime.run("queue", (admitted, guard) =>
          resumeWagerSettlement(task, admitted, now, guard),
        );
      const snapshot = () =>
        Promise.all([
          runtime.readBalance(host, host),
          runtime.readBalance(guest, guest),
          repository.wagers.readWagerSnapshot(request),
          readCanonicalWagerSettlement(env.PROFILE_DB, task.operationId),
        ]);
      const before = await snapshot();
      expect(before[0]).toMatchObject(dustBalance(10, 4));
      if (scenario !== "import" && scenario !== "retained") {
        if (scenario === "unavailable" || scenario === "room 404")
          await expect(resume()).rejects.toMatchObject({
            status: scenario === "unavailable" ? 503 : 404,
          });
        else expect(await resume()).toBe("stale");
        expect(await snapshot()).toEqual(before);
        return;
      }
      if (scenario === "import") delete task.resolution;
      expect(await resume()).toBe("completed");
      const after = await snapshot();
      expect(after).toMatchObject([
        dustBalance(10, 2),
        dustBalance(10, 0),
        {
          wager: {
            state: "settled",
            settlement: { kind: "proposals", state: "completed" },
            resolved: null,
          },
        },
        null,
      ]);
      expect(await resume()).toBe("completed");
      expect(await snapshot()).toEqual(after);
    },
  );

  it("rejects repairs of an unregistered rematch without disturbing its reservation", async () => {
    const state = await fixture();
    const { host, inviteId, runtime, repository } = state;
    const matchId = inviteId + "3";
    await state.reserveOnly(matchId, true);
    state.surrenderGuest(matchId);
    const task = {
      ...(await queueTask(state)),
      matchId,
      operationId: await createOperationId(
        "wager-settlement",
        inviteId,
        matchId,
      ),
    };
    const before = await runtime.readBalance(host);
    expect(
      await runtime.run("queue", (admitted, guard) =>
        resumeWagerSettlement(task, admitted, now, guard),
      ),
    ).toBe("stale");
    await expect(
      runtime.run("outcome", (admitted, guard) =>
        resolveWagerOutcome({ uid: host }, { inviteId, matchId }, admitted, {
          now,
          assertMutationAllowed: guard,
        }),
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(await runtime.readBalance(host)).toEqual(before);
    expect(await repository.wagers.readWager({ inviteId, matchId })).toBeNull();
  });

  it.each(["missing", "agreed"] as const)(
    "honors a quarantined result before queued %s work",
    async (kind) => {
      const state = await fixture();
      const { host, guest, runtime, repository, inviteId, request } = state;
      if (kind === "missing") await state.reserveOnly(inviteId, true);
      else {
        await state.send();
        await state.accept();
      }
      const before = async () =>
        Promise.all([
          runtime.readBalance(host),
          runtime.readBalance(guest),
          repository.wagers.readWagerSnapshot(request),
          repository.getMiningMaterials(state.hostProfile),
          repository.getMiningMaterials(state.guestProfile),
        ]);
      const saved = await before();
      const task = await queueTask(state);
      repository.readMatchPair = async () => {
        throw new AuthApiFailure(
          409,
          "failed-precondition",
          "match-result-unavailable",
        );
      };
      expect(
        await runtime.run("queue", (admitted, guard) =>
          resumeWagerSettlement(task, admitted, now, guard),
        ),
      ).toBe("stale");
      expect(await before()).toEqual(saved);
    },
  );

  it.each(["swapped", "wrong owner", "fingerprint", "already paid"] as const)(
    "verifies pending payout identity before the first transfer (%s)",
    async (scenario) => {
      const state = await fixture();
      const {
        host,
        guest,
        hostProfile,
        guestProfile,
        runtime,
        repository,
        request,
        inviteId,
      } = state;
      await state.send();
      await state.accept();
      state.surrenderGuest();
      const task = await queueTask(state);
      if (scenario === "already paid")
        await interruptLegacyPayment(state, "after-transfer");
      else {
        const claim = await buildWagerClaim(request, task.resolution!, now());
        await runtime.run("claim", (admitted) =>
          admitted.wagerWriter.claimSettlement(request, claim),
        );
      }
      const wager = await repository.wagers.readWager(request);
      const settlement = wager?.settlement;
      if (settlement?.kind !== "agreed") throw new Error("expected agreement");
      if (scenario === "fingerprint") settlement.fingerprint = "inconsistent";
      else {
        settlement.winnerProfileId = guestProfile;
        settlement.loserProfileId = hostProfile;
        if (scenario === "wrong owner") {
          const {
            fingerprint: _id,
            failureReason: _reason,
            ...payload
          } = settlement;
          settlement.fingerprint = JSON.stringify(payload);
        }
      }
      await env.PROFILE_DB.prepare(
        "UPDATE invite_wager_states_canonical SET wager_json = ?, revision = revision + 1 WHERE invite_id = ? AND match_id = ?",
      )
        .bind(JSON.stringify(wager), inviteId, inviteId)
        .run();
      const snapshot = () =>
        Promise.all([
          runtime.readBalance(host, host),
          runtime.readBalance(guest, guest),
          readCanonicalWagerSettlement(env.PROFILE_DB, task.operationId),
          repository.wagers.readWagerSnapshot(request),
        ]);
      const before = await snapshot();
      if (scenario === "already paid") {
        await state.complete(host);
        expect(await snapshot()).toMatchObject([
          dustBalance(12, 0),
          dustBalance(8, 0),
          before[2],
          { wager: { state: "settled" } },
        ]);
        return;
      }
      expect(before).toMatchObject([
        dustBalance(10, 2),
        dustBalance(10, 2),
        null,
        { wager: { state: "settling" } },
      ]);
      await expect(state.complete(host)).rejects.toMatchObject({
        reason: "wager-reservation-lineage-invalid",
      });
      expect(
        await runtime.run("outcome", (admitted, guard) =>
          resolveWagerOutcome({ uid: host }, request, admitted, {
            now,
            assertMutationAllowed: guard,
          }),
        ),
      ).toEqual({ ok: false, reason: "manual-review-required" });
      expect(
        await runtime.run("queue", (admitted, guard) =>
          resumeWagerSettlement(task, admitted, now, guard),
        ),
      ).toBe("stale");
      expect(await snapshot()).toEqual(before);
    },
  );

  it.each([false, true])(
    "keeps payouts and holds atomic across a quarantined replay (transferred=%s)",
    async (committed) => {
      const state = await fixture();
      const { repository, host, guest, runtime, request } = state;
      const alias = await linkAlias(state.guestProfile);
      const balances = () =>
        Promise.all([
          runtime.readBalance(host, host),
          runtime.readBalance(alias, guest),
        ]);
      await state.send();
      await state.accept();
      const before = await balances();
      expect(before).toMatchObject([dustBalance(10, 2), dustBalance(10, 2)]);
      state.surrenderGuest();
      const task = await queueTask(state);
      await expect(
        runtime.run("outcome", async (admitted, guard) => {
          const transfer = admitted.applyWagerTransferOnce;
          admitted.applyWagerTransferOnce = async (...args) => {
            if (committed) await transfer(...args);
            throw new Error("interrupted");
          };
          return resolveWagerOutcome({ uid: host }, request, admitted, {
            now,
            assertMutationAllowed: guard,
          });
        }),
      ).rejects.toThrow("interrupted");
      const interrupted = await balances();
      if (committed)
        expect(interrupted).toMatchObject([
          dustBalance(12, 0),
          dustBalance(8, 0),
        ]);
      else expect(interrupted).toEqual(before);
      expect((await repository.wagers.readWager(request))?.state).toBe(
        "settling",
      );
      let reads = 0;
      repository.readMatchPair = async () => {
        reads++;
        throw new AuthApiFailure(
          409,
          "failed-precondition",
          "match-result-unavailable",
        );
      };
      expect(
        await runtime.run("queue", (admitted, guard) =>
          resumeWagerSettlement(task, admitted, now, guard),
        ),
      ).toBe(committed ? "completed" : "stale");
      expect(reads).toBe(committed ? 0 : 1);
      expect(await balances()).toEqual(interrupted);
      expect((await repository.wagers.readWager(request))?.state).toBe(
        committed ? "settled" : "settling",
      );
    },
  );

  it.each([
    "a rematch reservation",
    "a legacy acceptance replay",
    "a merged profile owner revision",
  ] as const)(
    "retries a payout after %s changes before commit",
    async (change) => {
      const state = await fixture({ rematches: "1" });
      const { host, guest, runtime, inviteId } = state;
      await state.send();
      await state.accept();
      const legacy = change === "a legacy acceptance replay";
      const merged = change === "a merged profile owner revision";
      if (legacy)
        await seedUnfencedLegacySend(
          guest,
          await createWagerReservationOperationId(
            "send",
            inviteId,
            inviteId,
            guest,
          ),
        );
      state.surrenderGuest();
      const task = await queueTask(state);
      if (merged) {
        const oldId = `old-${state.hostProfile}`;
        await env.PROFILE_DB.prepare(
          "INSERT INTO profile_merge_targets_canonical (source_profile_id, target_profile_id, merged_at_ms) VALUES (?, ?, ?)",
        )
          .bind(oldId, state.hostProfile, now())
          .run();
        const claim = await buildWagerClaim(
          state.request,
          { ...task.resolution!, winnerProfileId: oldId },
          now(),
        );
        await runtime.run("claim", (admitted) =>
          admitted.wagerWriter.claimSettlement(state.request, claim),
        );
        const wager = await state.repository.wagers.readWager(state.request);
        await env.PROFILE_DB.prepare(
          "UPDATE invite_wager_states_canonical SET wager_json = ?, revision = revision + 1 WHERE invite_id = ? AND match_id = ?",
        )
          .bind(
            JSON.stringify({
              ...wager,
              settlement: Object.fromEntries(
                Object.entries(wager!.settlement!).reverse(),
              ),
            }),
            inviteId,
            inviteId,
          )
          .run();
      }
      const observed = observeD1FailureDatabase(env.PROFILE_DB, {
        async beforeBatch(attempt) {
          if (attempt !== 2) return;
          if (merged)
            await env.PROFILE_DB.prepare(
              "UPDATE profile_login_owners_canonical SET revision = revision + 1 WHERE login_uid = ?",
            )
              .bind(guest)
              .run();
          else if (legacy)
            expect(await state.accept()).toEqual({ ok: true, count: 2 });
          else await state.reserveOnly(inviteId + "1");
        },
      });
      const result = await runtime.run("queue", (admitted, guard) => {
        admitted.applyWagerTransferOnce = createGameplayRepository(
          { ...env, PROFILE_DB: observed.database },
          { now },
        ).applyWagerTransferOnce;
        return resumeWagerSettlement(task, admitted, now, guard);
      });
      expect(result).toBe("completed");
      expect(observed.errors).toHaveLength(1);
      expect(await runtime.readBalance(host, host)).toMatchObject(
        dustBalance(12, change === "a rematch reservation" ? 2 : 0),
      );
      expect(await runtime.readBalance(guest, guest)).toMatchObject(
        dustBalance(8, 0),
      );
    },
  );

  it("pays a legacy agreement whose proposer also has an abandoned acceptance", async () => {
    const state = await fixture({ rematches: "1" });
    const { host, guest, inviteId, runtime, repository, request } = state;
    await state.send();
    await state.send(guest, "slime");
    expect(await state.accept()).toEqual({ ok: true, count: 2 });
    await state.reserveOnly(inviteId + "1");
    await runtime.run("interrupted-accept", async (admitted) =>
      reserveAcceptedMaterialsOnce(
        admitted,
        host,
        await createWagerReservationOperationId(
          "accept",
          inviteId,
          inviteId,
          host,
        ),
        "slime",
        2,
        { material: "dust", count: 2 },
        await repository.getMiningMaterials(state.hostProfile),
        now,
        new AbortController().signal,
      ),
    );
    const balances = () =>
      Promise.all([
        runtime.readBalance(host, host),
        runtime.readBalance(guest, guest),
      ]);
    expect((await balances())[0].frozen).toEqual({
      ...createEmptyMaterials(),
      dust: 2,
      slime: 2,
    });
    await state.complete(host);
    const paid = await balances();
    expect(paid).toMatchObject([dustBalance(12, 2), dustBalance(8, 0)]);
    expect(paid[0].frozen.slime).toBe(0);
    expect((await repository.wagers.readWager(request))?.state).toBe("settled");
    await state.complete(host);
    expect(await balances()).toEqual(paid);
  });

  async function underfundDust(uid: string, count = 1) {
    await env.PROFILE_DB.prepare(
      "UPDATE wager_frozen_balances_canonical SET frozen_json = json_set(frozen_json, '$.dust', CAST(? AS INTEGER)), revision = revision + 1 WHERE player_uid = ?",
    )
      .bind(count, uid)
      .run();
  }

  it.each(["completion", "outcome", "queue"] as const)(
    "blocks an underfunded legacy hold found by %s before a rematch can mask it",
    async (via) => {
      const state = await fixture({ rematches: "1" });
      const { host, inviteId, request, repository, runtime } = state;
      const original = { ...request };
      await state.reserveOnly(inviteId, true);
      await underfundDust(host);
      state.surrenderGuest();
      const task = await queueTask(state);
      const retry = () =>
        runtime.run("queue", (admitted, guard) =>
          resumeWagerSettlement(task, admitted, now, guard),
        );
      const outcome = () =>
        runtime.run("outcome", (admitted, guard) =>
          resolveWagerOutcome({ uid: host }, original, admitted, {
            now,
            assertMutationAllowed: guard,
          }),
        );
      const manual = { ok: false, reason: "manual-review-required" };
      if (via === "completion")
        await expect(state.complete(host)).rejects.toMatchObject({
          reason: "wager-reservation-lineage-invalid",
        });
      else if (via === "queue") expect(await retry()).toBe("stale");
      else expect(await outcome()).toEqual(manual);
      expect(await repository.wagers.readWager(original)).toMatchObject({
        state: "blocked",
        blocked: {
          reason: "legacy-settlement-incomplete",
          requiresManualReview: true,
        },
      });
      expect((await runtime.readBalance(host)).frozen.dust).toBe(1);
      request.matchId = inviteId + "1";
      expect(await state.send()).toEqual({ ok: true, count: 2 });
      await expect(state.complete(host)).rejects.toMatchObject({
        reason: "wager-blocked",
      });
      expect(await retry()).toBe("stale");
      expect(await outcome()).toEqual(manual);
      expect((await runtime.readBalance(host)).frozen.dust).toBe(3);
      expect(
        (await repository.wagers.readWager(request))?.proposals[host]?.count,
      ).toBe(2);
    },
  );

  it.each([false, true])(
    "keeps a detected deficit blocked when a rematch reserves before the review write (claim=%s)",
    async (claim) => {
      const state = await fixture({ rematches: "1" });
      const { host, guest, inviteId, runtime } = state;
      await state.reserveOnly(inviteId, true);
      await underfundDust(host);
      const observed = observeD1FailureDatabase(env.PROFILE_DB, {
        async beforeWriteBatch(attempt) {
          if (attempt !== 1) return;
          if (claim) {
            const input = await buildWagerClaim(
              state.request,
              (await queueTask(state)).resolution!,
              now(),
            );
            await runtime.run("claim", (admitted) =>
              admitted.wagerWriter.prepareSettlement(state.request, input),
            );
          }
          await state.reserveOnly(inviteId + "1");
        },
      });
      const writer = createWagerStateRepository(observed.database, {
        now,
        writeGuards: () => [],
      });
      const result = await writer.applyProposal(
        state.request,
        {
          kind: "repair",
          playerUid: host,
          opponentUid: guest,
          operationId: (await queueTask(state)).operationId,
          now: now(),
        },
        new AbortController().signal,
      );
      expect(result).toMatchObject({ state: "blocked" });
      if (claim)
        expect(result).toMatchObject({ settlement: { state: "pending" } });
      expect((await runtime.readBalance(host)).frozen.dust).toBe(3);
      await expect(state.complete(host)).rejects.toMatchObject({
        reason: "wager-blocked",
      });
    },
  );

  it.each([
    { via: "completion", held: 1 },
    { via: "send replay", held: 4 },
  ])(
    "blocks an interrupted legacy adjustment that leaves the stake underfunded during $via",
    async ({ via, held }) => {
      const state = await fixture({ rematches: "1" });
      const { host, guest, runtime, request, repository, inviteId } = state;
      request.count = 5;
      await state.send();
      request.count = 2;
      await state.send(guest);
      const wager = await repository.wagers.readWager(request);
      const adjustment = wager!.agreementOperation!.reservationAdjustments[0]!;
      expect(adjustment).toMatchObject({ uid: host, delta: -3 });
      await env.PROFILE_DB.batch([
        env.PROFILE_DB.prepare(
          "UPDATE invite_wager_states_canonical SET wager_json = json_set(wager_json, '$.agreementOperation.reservationLineageReady', json('false')), revision = revision + 1 WHERE invite_id = ? AND match_id = ?",
        ).bind(inviteId, inviteId),
        env.PROFILE_DB.prepare(
          "DELETE FROM wager_frozen_operations_canonical WHERE player_uid = ? AND operation_id = ?",
        ).bind(host, adjustment.operationId),
      ]);
      await underfundDust(host, held);
      const before = await runtime.readBalance(host);
      if (via === "send replay")
        expect(await state.send(guest)).toEqual({
          ok: false,
          reason: "manual-review-required",
        });
      else
        await expect(state.complete(host)).rejects.toMatchObject({
          reason: "wager-reservation-lineage-invalid",
        });
      expect(await runtime.readBalance(host)).toEqual(before);
      expect((await repository.wagers.readWager(request))?.state).toBe(
        "blocked",
      );
      request.matchId = inviteId + "1";
      expect(await state.send()).toEqual({ ok: true, count: 2 });
      await expect(state.complete(host)).rejects.toMatchObject({
        reason: "wager-blocked",
      });
      expect(await runtime.readBalance(host, host)).toMatchObject(
        dustBalance(10, held + 2),
      );
      expect(await runtime.readBalance(guest, guest)).toMatchObject(
        dustBalance(10, 2),
      );
    },
  );

  it("preserves both holds when a legacy payout left the second player underfunded", async () => {
    const state = await fixture({ rematches: "1" });
    const { host, guest, runtime, repository, request, inviteId } = state;
    await state.send();
    await state.accept();
    state.surrenderGuest();
    await interruptLegacyPayment(state, "after-transfer");
    await underfundDust(guest);
    const balances = () =>
      Promise.all([
        runtime.readBalance(host, host),
        runtime.readBalance(guest, guest),
      ]);
    const paid = await balances();
    expect(paid).toMatchObject([dustBalance(12, 2), dustBalance(8, 1)]);
    await expect(state.complete(host)).rejects.toMatchObject({
      reason: "wager-reservation-lineage-invalid",
    });
    expect(await balances()).toEqual(paid);
    expect(await repository.wagers.readWager(request)).toMatchObject({
      state: "blocked",
      settlement: { state: "pending", kind: "agreed" },
    });
    request.matchId = inviteId + "1";
    expect(await state.send(guest)).toEqual({ ok: true, count: 2 });
    await expect(state.complete(host)).rejects.toMatchObject({
      reason: "wager-blocked",
    });
    expect(await balances()).toMatchObject([
      dustBalance(12, 2),
      dustBalance(8, 3),
    ]);
  });

  it.each([
    "send replay",
    "cancel",
    "decline",
    "accept",
    "unpublished send",
  ] as const)(
    "keeps a deficit detected during %s from consuming a rematch hold",
    async (via) => {
      const state = await fixture({ rematches: "1" });
      const { host, inviteId, runtime, request, repository } = state;
      if (via === "unpublished send") await state.reserveOnly(inviteId, true);
      else await state.send();
      await underfundDust(host);
      const result =
        via === "send replay"
          ? await state.send()
          : via === "cancel" || via === "decline"
            ? await state.removeHostOffer(via)
            : await state.accept();
      expect(result).toEqual({ ok: false, reason: "manual-review-required" });
      expect(await repository.wagers.readWager(request)).toMatchObject({
        state: "blocked",
        blocked: { requiresManualReview: true },
      });
      expect((await runtime.readBalance(host)).frozen.dust).toBe(1);
      state.surrenderGuest();
      request.matchId = inviteId + "1";
      expect(await state.send()).toEqual({ ok: true, count: 2 });
      await expect(state.complete(host)).rejects.toMatchObject({
        reason: "wager-blocked",
      });
      expect((await runtime.readBalance(host)).frozen.dust).toBe(3);
    },
  );

  it("blocks a short first payout across room, queue and HTTP retries after a new hold", async () => {
    const state = await fixture({ rematches: "1" });
    const { host, guest, runtime, request, repository, inviteId } = state;
    const original = { ...request };
    await state.send();
    await state.accept();
    state.surrenderGuest();
    await underfundDust(guest);
    await expect(state.complete(host)).rejects.toMatchObject({
      reason: "wager-reservation-lineage-invalid",
    });
    expect(await runtime.readBalance(host, host)).toMatchObject(
      dustBalance(10, 2),
    );
    expect(await runtime.readBalance(guest, guest)).toMatchObject(
      dustBalance(10, 1),
    );
    const task = await queueTask(state);
    expect(await repository.wagers.readWager(original)).toMatchObject({
      state: "blocked",
      settlement: { state: "pending", operationId: task.operationId },
      blocked: { requiresManualReview: true },
    });
    request.matchId = inviteId + "1";
    expect(await state.send(guest)).toEqual({ ok: true, count: 2 });
    await expect(state.complete(host)).rejects.toMatchObject({
      reason: "wager-blocked",
    });
    expect(
      await runtime.run("queue", (admitted, guard) =>
        resumeWagerSettlement(task, admitted, Date.now, guard),
      ),
    ).toBe("stale");
    expect(
      await runtime.run("outcome", (admitted, guard) =>
        resolveWagerOutcome({ uid: host }, original, admitted, {
          assertMutationAllowed: guard,
        }),
      ),
    ).toEqual({ ok: false, reason: "manual-review-required" });
    expect(await runtime.readBalance(guest, guest)).toMatchObject(
      dustBalance(10, 3),
    );
    expect(await runtime.readBalance(host, host)).toMatchObject(
      dustBalance(10, 2),
    );
    expect(
      await readCanonicalWagerSettlement(env.PROFILE_DB, task.operationId),
    ).toBeNull();
  });

  it.each(["before", "after"] as const)(
    "honors the first commit when a deficit is recorded %s a payout",
    async (order) => {
      const state = await fixture();
      const { host, guest, runtime, request, repository } = state;
      await state.send();
      await state.accept();
      state.surrenderGuest();
      const task = await queueTask(state);
      const result = await runtime.run("queue", (admitted, guard) => {
        admitted.applyWagerTransferOnce = async (
          input,
          verify,
          reservations,
        ) => {
          const block = () =>
            reservations!.blockDeficit(new ReservationDeficit("dust", 1, 2));
          const observed = observeD1FailureDatabase(env.PROFILE_DB, {
            async beforeWriteBatch(attempt) {
              if (order === "before" && attempt === 1) await block();
            },
          });
          const transfer = await createGameplayRepository(
            { ...env, PROFILE_DB: observed.database },
            { now },
          ).applyWagerTransferOnce(input, verify, reservations);
          if (order === "after") await block();
          return transfer;
        };
        return resumeWagerSettlement(task, admitted, now, guard);
      });
      const paid = order === "after";
      expect(result).toBe(paid ? "completed" : "stale");
      expect((await repository.wagers.readWager(request))?.state).toBe(
        paid ? "settled" : "blocked",
      );
      expect(
        Boolean(
          await readCanonicalWagerSettlement(env.PROFILE_DB, task.operationId),
        ),
      ).toBe(paid);
      expect(await runtime.readBalance(host, host)).toMatchObject(
        paid ? dustBalance(12, 0) : dustBalance(10, 2),
      );
      expect(await runtime.readBalance(guest, guest)).toMatchObject(
        paid ? dustBalance(8, 0) : dustBalance(10, 2),
      );
    },
  );

  it("rolls back the payout and both releases if the losing hold cannot be released", async () => {
    const state = await fixture({ rematches: "1" });
    const { host, guest, runtime } = state;
    await state.send();
    await state.accept();
    await state.reserveOnly(state.inviteId + "1");
    const { operationId } = await queueTask(state);
    const snapshot = () =>
      Promise.all([
        runtime.readBalance(host, host),
        runtime.readBalance(guest, guest),
        readCanonicalWagerSettlement(env.PROFILE_DB, operationId),
      ]);
    const before = await snapshot();
    expect(before).toMatchObject([
      dustBalance(10, 4),
      dustBalance(10, 2),
      null,
    ]);
    await env.PROFILE_DB.prepare(
      `CREATE TRIGGER interrupt_release BEFORE UPDATE ON wager_frozen_balances_canonical
       WHEN json_extract(NEW.frozen_json, '$.dust') = 0
       BEGIN SELECT RAISE(ABORT, 'release-interrupted'); END`,
    ).run();
    try {
      await expect(state.complete(host)).rejects.toThrow();
      expect(await snapshot()).toEqual(before);
    } finally {
      await env.PROFILE_DB.prepare("DROP TRIGGER interrupt_release").run();
    }
    await state.complete(host);
    expect(await snapshot()).toMatchObject([
      dustBalance(12, 2),
      dustBalance(8, 0),
      { outcome: "applied" },
    ]);
  });

  it.each(["send", "accept"] as const)(
    "returns proposal-unavailable when settlement wins the race before %s reserves",
    async (action) => {
      const state = await fixture();
      if (action === "accept") expect((await state.send()).ok).toBe(true);
      const readPair = state.repository.readMatchPair;
      state.repository.readMatchPair = async (...args) => {
        const pair = await readPair(...args);
        await state.complete();
        return pair;
      };
      expect(await state[action]()).toEqual({
        ok: false,
        reason: "proposal-unavailable",
      });
      for (const uid of [state.host, state.guest])
        expect((await state.runtime.readBalance(uid)).frozen).toEqual(
          createEmptyMaterials(),
        );
    },
  );

  it.each([
    { hostSlime: 1, replay: false },
    { hostSlime: 2, replay: false },
    { hostSlime: 2, replay: true },
  ])(
    "restores an abandoned acceptance for a $hostSlime-slime agreement with proposal replay $replay",
    async ({ hostSlime, replay }) => {
      const state = await fixture({ hostSlime });
      const { host, guest, inviteId, runtime, repository, request } = state;
      await state.send(host);
      await state.send(guest, "slime");
      await runtime.run("interrupted-accept", async (admitted) => {
        const id = await createWagerReservationOperationId(
          "accept",
          inviteId,
          inviteId,
          guest,
        );
        const result = await reserveAcceptedMaterialsOnce(
          admitted,
          guest,
          id,
          "dust",
          2,
          { material: "slime", count: 2 },
          await repository.getMiningMaterials(state.guestProfile),
          now,
          new AbortController().signal,
          request,
        );
        expect(result.appliedDelta).toEqual({ dust: 2, slime: -2 });
      });
      if (replay) {
        const before = await repository.wagers.readWager(request);
        expect((await runtime.readBalance(guest)).frozen).toEqual({
          ...createEmptyMaterials(),
          dust: 2,
        });
        expect(await state.send(guest, "slime")).toEqual({
          ok: true,
          count: 2,
        });
        expect((await runtime.readBalance(guest)).frozen).toEqual({
          ...createEmptyMaterials(),
          slime: 2,
        });
        expect(await repository.wagers.readWager(request)).toEqual(before);
      }
      const accept = () =>
        runtime.run("accept", (admitted, guard) =>
          acceptWagerProposal({ uid: host }, request, admitted, {
            now,
            mutationLocks: state.mutationLocks,
            assertMutationAllowed: guard,
          }),
        );
      expect(await accept()).toEqual({ ok: true, count: hostSlime });
      expect(await accept()).toEqual({ ok: true, count: hostSlime });
      for (const uid of [host, guest])
        expect((await runtime.readBalance(uid)).frozen).toEqual({
          ...createEmptyMaterials(),
          slime: hostSlime,
        });
      expect(
        (await repository.wagers.readWager(request))?.agreementOperation
          ?.reservationLineageReady,
      ).toBe(true);
      await state.complete();
      await state.complete();
      for (const uid of [host, guest])
        expect((await runtime.readBalance(uid)).frozen).toEqual(
          createEmptyMaterials(),
        );
      expect(
        (await repository.getMiningMaterials(state.guestProfile)).slime,
      ).toBe(10 + hostSlime);
      expect(
        (await repository.getMiningMaterials(state.hostProfile)).slime,
      ).toBe(0);
    },
  );

  async function seedUnfencedLegacySend(uid: string, operationId: string) {
    const result = await env.PROFILE_DB.prepare(
      `DELETE FROM wager_frozen_operations_canonical
       WHERE player_uid = ? AND operation_id = ? AND json_extract(record_json, '$.status') = 'consumed'`,
    )
      .bind(uid, operationId)
      .run();
    expect(result.meta.changes).toBe(1);
  }

  async function interruptSettlement(
    { runtime, host, request }: Awaited<ReturnType<typeof fixture>>,
    stage: "claimed" | "transferred",
  ) {
    const interrupt = async () => {
      throw new Error("interrupted-settlement");
    };
    await expect(
      runtime.run("outcome", (admitted, guard) => {
        if (stage === "claimed") admitted.applyWagerTransferOnce = interrupt;
        else admitted.wagerWriter.completeSettlement = interrupt;
        return resolveWagerOutcome({ uid: host }, request, admitted, {
          now,
          assertMutationAllowed: guard,
        });
      }),
    ).rejects.toThrow("interrupted-settlement");
  }

  it.each([
    { stage: "agreed", held: 3, required: 2 },
    { stage: "agreed", held: 4, required: 2 },
    { stage: "claimed", held: 3, required: 2 },
    { stage: "claimed", held: 4, required: 2 },
    { stage: "legacy transfer", held: 3, required: 2 },
    { stage: "legacy transfer", held: 4, required: 2 },
    { stage: "transferred", held: 2, required: 0 },
    { stage: "settled", held: 2, required: 0 },
  ])(
    "acceptance replay preserves the outstanding stake ($stage, $held dust held)",
    async ({ stage, held, required }) => {
      const state = await fixture({ rematches: "1" });
      const { host, guest, inviteId, request, runtime, repository } = state;
      await state.send(guest);
      expect(await state.accept(host)).toEqual({ ok: true, count: 2 });
      state.surrenderGuest();
      if (stage === "claimed" || stage === "transferred") {
        await interruptSettlement(state, stage);
        expect((await repository.wagers.readWager(request))?.state).toBe(
          "settling",
        );
      }
      if (stage === "legacy transfer")
        await interruptLegacyPayment(state, "after-transfer");
      if (stage === "settled") await state.complete(host);
      const paid = stage !== "agreed" && stage !== "claimed";
      const { operationId } = await queueTask(state);
      expect(
        Boolean(
          await readCanonicalWagerSettlement(env.PROFILE_DB, operationId),
        ),
      ).toBe(paid);
      const send = await createWagerReservationOperationId(
        "send",
        inviteId,
        inviteId,
        host,
      );
      await seedUnfencedLegacySend(host, send);
      expect(await state.reserveOnly(inviteId, true)).toBe(2);
      const short = held - 2 < required;
      if (short) await underfundDust(host, held);
      const before = await runtime.readBalance(host);
      expect(before.frozen.dust).toBe(held);
      const prior = await repository.wagers.readWager(request);
      const replay = await state.accept(host);
      const wager = await repository.wagers.readWager(request);
      if (short) {
        expect(replay).toEqual({ ok: false, reason: "manual-review-required" });
        expect(wager?.state).toBe("blocked");
        expect(await runtime.readBalance(host)).toEqual(before);
      } else {
        expect(replay).toEqual({ ok: true, count: 2 });
        expect(wager).toEqual(prior);
        expect((await runtime.readBalance(host)).frozen.dust).toBe(required);
      }
      request.matchId = inviteId + "1";
      expect(await state.send()).toEqual({ ok: true, count: 2 });
      if (short) {
        await expect(state.complete(host)).rejects.toMatchObject({
          reason: "wager-blocked",
        });
        expect(await runtime.readBalance(host, host)).toMatchObject(
          dustBalance(paid ? 12 : 10, held + 2),
        );
      } else {
        await state.complete(host);
        expect(await runtime.readBalance(host, host)).toMatchObject(
          dustBalance(12, 2),
        );
      }
    },
  );

  it("rechecks the transfer receipt when payment wins a race with a deficit report", async () => {
    const state = await fixture();
    const { host, guest, request, runtime, repository } = state;
    await state.send();
    await state.accept();
    state.surrenderGuest();
    await interruptSettlement(state, "claimed");
    const pending = await repository.wagers.readWager(request);
    await underfundDust(guest);
    const observed = observeD1FailureDatabase(env.PROFILE_DB, {
      async beforeWriteBatch(attempt) {
        if (attempt !== 1) return;
        await env.PROFILE_DB.prepare(
          "UPDATE wager_frozen_balances_canonical SET frozen_json = json_set(frozen_json, '$.dust', 2), revision = revision + 1 WHERE player_uid = ?",
        )
          .bind(guest)
          .run();
        await interruptSettlement(state, "transferred");
      },
    });
    const writer = createWagerStateRepository(observed.database, {
      now,
      writeGuards: () => [],
    });
    const result = await writer.applyProposal(
      request,
      {
        kind: "cleanup",
        playerUid: guest,
        opponentUid: host,
        operationId: pending!.agreementOperation!.id,
        now: now(),
      },
      new AbortController().signal,
    );
    expect(result).toEqual(pending);
    expect(await runtime.readBalance(guest, guest)).toMatchObject(
      dustBalance(8, 0),
    );
    await state.complete(host);
    expect(await runtime.readBalance(host, host)).toMatchObject(
      dustBalance(12, 0),
    );
    expect((await repository.wagers.readWager(request))?.state).toBe("settled");
  });

  it.each([false, true])(
    "profile merges preserve only committed acceptance receipts (accepted=%s)",
    async (accepted) => {
      const state = await fixture();
      const { hostProfile, guestProfile, request, runtime, guest, repository } =
        state;
      await state.send();
      if (accepted)
        expect(await state.accept()).toEqual({ ok: true, count: 2 });
      const identities = createCanonicalIdentityProfiles({
        db: env.PROFILE_DB,
        now,
      });
      await identities.mergeIdentityProfiles(
        hostProfile,
        guestProfile,
        "merge-after-offer",
      );
      const wager = await repository.wagers.readWager(request);
      const balance = await runtime.readBalance(guest);
      expect(await state.accept()).toEqual(
        accepted
          ? { ok: true, count: 2 }
          : { ok: false, reason: "proposal-unavailable" },
      );
      expect(await repository.wagers.readWager(request)).toEqual(wager);
      expect(await runtime.readBalance(guest)).toEqual(balance);
    },
  );

  for (const interrupted of ["send", "accept"] as const) {
    it.each([
      "switch",
      "settlement",
      "retry",
      "legacy",
      "completion",
      "outcome",
      "queue",
    ] as const)(
      `releases an interrupted ${interrupted} outside the agreement during %s`,
      async (recovery) => {
        const state = await fixture();
        const { inviteId, guest, host, request, runtime, repository } = state;
        const count = recovery === "switch" ? 10 : 2;
        request.count = count;
        const id = await createWagerReservationOperationId(
          interrupted,
          inviteId,
          inviteId,
          guest,
        );
        const hold = () =>
          runtime.run(interrupted, async (admitted) => {
            const materials = await repository.getMiningMaterials(
              state.guestProfile,
            );
            const key = recovery === "switch" ? request : undefined;
            const signal = new AbortController().signal;
            if (interrupted === "send")
              return reserveFrozenMaterialsOnce(
                admitted,
                guest,
                id,
                "slime",
                count,
                materials,
                now,
                signal,
                key,
              );
            return (
              await reserveAcceptedMaterialsOnce(
                admitted,
                guest,
                id,
                "dust",
                count,
                null,
                materials,
                now,
                signal,
                key,
              )
            ).acceptedCount;
          });
        const retry = () =>
          interrupted === "send" ? state.send(guest, "slime") : state.accept();
        await state.send();
        if (recovery === "switch") expect(await hold()).toBe(count);
        const agreement =
          interrupted === "send"
            ? await state.accept()
            : await state.send(guest);
        expect(agreement).toMatchObject({ ok: true, count });
        const completed =
          recovery !== "switch" &&
          recovery !== "retry" &&
          recovery !== "settlement";
        if (completed) await state.complete();
        if (interrupted === "send" && recovery !== "switch")
          await seedUnfencedLegacySend(guest, id);
        if (recovery !== "switch") expect(await hold()).toBe(count);
        const before = await repository.wagers.readWager(request);
        expect(
          before?.agreementOperation?.accepterReservationOperationIds,
        ).not.toContain(id);
        const material = interrupted === "send" ? "slime" : "dust";
        const stake = completed ? 0 : count;
        expect((await runtime.readBalance(guest)).frozen[material]).toBe(
          (recovery === "switch" ? 0 : count) +
            (material === "dust" ? stake : 0),
        );
        if (recovery !== "settlement") {
          if (completed) {
            const replay = settlementReplay(
              state,
              before!.settlement!.operationId,
            );
            expect(await replay.classify()).toBe("pending");
            if (recovery === "legacy") expect((await retry()).ok).toBe(false);
            else await replay[recovery]();
            expect(await replay.classify()).toBe("completed");
          } else expect((await retry()).ok).toBe(false);
          expect((await runtime.readBalance(guest)).frozen).toEqual({
            ...createEmptyMaterials(),
            dust: stake,
          });
          expect(await repository.wagers.readWager(request)).toEqual(before);
        }
        await state.complete();
        const settled = await runtime.readBalance(guest);
        expect(settled.frozen).toEqual(createEmptyMaterials());
        expect((await runtime.readBalance(host)).frozen).toEqual(
          createEmptyMaterials(),
        );
        expect((await retry()).ok).toBe(false);
        await state.complete();
        expect(await runtime.readBalance(guest)).toEqual(settled);
        expect(
          (await repository.getMiningMaterials(state.guestProfile)).dust,
        ).toBe(10 + count);
        expect(
          (await repository.getMiningMaterials(state.hostProfile)).dust,
        ).toBe(10 - count);
      },
    );
  }

  it("declines an unfunded rematch when the previous round settles during publication", async () => {
    const state = await fixture({ rematches: "1" });
    state.request.count = 10;
    expect(await state.send()).toEqual({ ok: true, count: 10 });
    expect(await state.accept()).toEqual({ ok: true, count: 10 });
    const next = { ...state.request, matchId: state.inviteId + "1" };
    const outcome = await state.runtime.run("rematch", (admitted, guard) =>
      sendWagerProposal({ uid: state.host }, next, admitted, {
        now,
        mutationLocks: state.mutationLocks,
        async assertMutationAllowed() {
          await guard();
          await state.complete();
        },
      }),
    );
    expect(outcome).toEqual({ ok: false, reason: "insufficient-materials" });
    expect(await state.repository.wagers.readWager(next)).toBeNull();
    expect((await state.runtime.readBalance(state.host)).frozen).toEqual(
      createEmptyMaterials(),
    );
    expect(
      (await state.repository.getMiningMaterials(state.hostProfile)).dust,
    ).toBe(0);
  });

  it.each([
    ...(
      ["cancel", "decline", "completion", "outcome", "queue", "room"] as const
    ).flatMap((recovery) => [
      { recovery, completed: true },
      { recovery, completed: false },
    ]),
    { recovery: "unregistered" as const, completed: true },
  ])(
    "repairs only the hold omitted from a marked legacy wager during $recovery replay (completed=$completed)",
    async ({ recovery, completed }) => {
      const unregistered = recovery === "unregistered";
      const state = await fixture(unregistered ? { rematches: "1;2;3" } : {});
      const { inviteId, host, guest, request, repository, runtime } = state;
      if (unregistered) request.matchId = inviteId + "2";
      await state.send();
      await state.reserveOnly(inviteId + "1");
      const proposed = await repository.wagers.readWager(request);
      const offer = proposed!.proposals[host]!;
      const action = recovery === "decline" ? "decline" : "cancel";
      const removalId = await createOperationId(
        action,
        inviteId,
        request.matchId,
        host,
      );
      const claim = await buildWagerClaim(
        request,
        { winnerUid: guest, loserUid: host },
        now(),
      );
      const pending = {
        version: 2,
        operationId: claim.operationId,
        kind: "proposals",
        state: "pending",
        claimedAtMs: now(),
        completedAtMs: null,
        releases: [guest, host].map((uid) => ({
          uid,
          reservationOperationIds: [
            claim.reservationOperationIdsByUid[uid]!.accept,
          ],
        })),
      };
      const settled = {
        ...proposed,
        state: completed ? "settled" : "proposed",
        proposals: {},
        proposalRemovalOperations: {
          [removalId]: {
            proposalOperationId: offer.operationId,
            reservationOperationId: offer.reservationOperationId,
          },
        },
        settlement: completed
          ? {
              ...pending,
              state: "completed",
              completedAtMs: now(),
              failureReason: null,
              fingerprint: JSON.stringify(pending),
            }
          : null,
      };
      const seed = (value: unknown) =>
        env.PROFILE_DB.prepare(
          "UPDATE invite_wager_states_canonical SET wager_json = ?, resolution_marker = 1, revision = revision + 1 WHERE invite_id = ? AND match_id = ?",
        )
          .bind(JSON.stringify(value), inviteId, request.matchId)
          .run();
      await seed(settled);
      const settlement = settlementReplay(state, claim.operationId);
      const task = {
        ...(await queueTask(state)),
        matchId: request.matchId,
        operationId: claim.operationId,
      };
      const resolve = () =>
        runtime.run("outcome", (admitted, guard) =>
          resolveWagerOutcome({ uid: host }, request, admitted, {
            now,
            assertMutationAllowed: guard,
            scheduleRetry: async () => {
              throw new Error("unexpected-retry");
            },
          }),
        );
      if (unregistered) {
        await state.registerRounds([1, 3]);
        const read = repository.readMatchPair;
        const retained: typeof read = async (input, signal) => ({
          ...(await read(input, signal)),
          revision: 2,
        });
        repository.readMatchPair = retained;
        await expect(resolve()).rejects.toMatchObject({
          status: 409,
          message: "match-result-unavailable",
        });
        state.surrenderGuest();
        repository.readMatchPair = async (input) => ({
          ...(await retained(input)),
          outcomeUnderReview: true,
        });
        await expect(resolve()).rejects.toMatchObject({ status: 409 });
        repository.readMatchPair = retained;
        for (const invalid of [
          { operationId: "a".repeat(64) },
          {
            releases: [
              { ...pending.releases[0], uid: "foreign" },
              pending.releases[1],
            ],
          },
        ]) {
          await seed({
            ...settled,
            settlement: { ...settled.settlement, ...invalid },
          });
          await expect(resolve()).resolves.toEqual({
            ok: false,
            reason: "manual-review-required",
          });
        }
        await seed(settled);
      }
      state.surrenderGuest();
      const replay = async () => {
        if (unregistered)
          return expect(resolve()).resolves.toMatchObject({
            ok: true,
            reason: "already-resolved",
          });
        if (recovery === "room") return state.complete(host);
        if (!completed && recovery === "queue") {
          await runtime.run("queue", (admitted, guard) =>
            resumeWagerSettlement(task, admitted, now, guard),
          );
          return;
        }
        if (recovery !== "cancel" && recovery !== "decline")
          return settlement[recovery]();
        expect(await state.removeHostOffer(action)).toEqual({ ok: true });
      };
      expect((await runtime.readBalance(host)).frozen.dust).toBe(4);
      expect(await classifyWagerSettlementRetry(task, repository)).toBe(
        "pending",
      );
      if (recovery === "room") await expectRoomHoldCleanup(state);
      else await replay();
      expect(await classifyWagerSettlementRetry(task, repository)).toBe(
        "completed",
      );
      const repaired = await runtime.readBalance(host);
      expect(repaired.frozen.dust).toBe(2);
      await replay();
      expect(await runtime.readBalance(host)).toEqual(repaired);
      expect(await repository.wagers.readWager(request)).toEqual(settled);
      if (unregistered)
        expect(
          await readCanonicalWagerSettlement(env.PROFILE_DB, claim.operationId),
        ).toBeNull();
      for (const id of [state.hostProfile, state.guestProfile])
        expect((await repository.getMiningMaterials(id)).dust).toBe(10);
    },
  );

  it.each([3, 12])(
    "recognizes a concurrent payout after a matching offer requesting %i dust",
    async (count) => {
      const state = await fixture();
      const {
        host,
        guest,
        request,
        runtime,
        repository,
        hostProfile,
        guestProfile,
      } = state;
      request.count = 3;
      await state.send();
      request.count = count;
      expect(await state.send(guest)).toMatchObject({ agreed: { count: 3 } });
      state.surrenderGuest();
      let reads = 0;
      const result = await runtime.run("outcome", (admitted, guard) => {
        const read = admitted.wagers.readAgreementFunding;
        admitted.wagers.readAgreementFunding = async (...args) => {
          if (++reads === 1) await state.complete(host);
          return read(...args);
        };
        return resolveWagerOutcome({ uid: host }, request, admitted, {
          now,
          assertMutationAllowed: guard,
        });
      });
      expect(reads).toBe(1);
      expect(result).toMatchObject({ ok: true, reason: "already-resolved" });
      expect((await repository.getMiningMaterials(hostProfile)).dust).toBe(13);
      expect((await repository.getMiningMaterials(guestProfile)).dust).toBe(7);
      for (const uid of [host, guest])
        expect((await runtime.readBalance(uid)).frozen.dust).toBe(0);
    },
  );

  it.each(["accepting", "accepted", "pending", "completed"] as const)(
    "closes a delayed legacy send after an explicit acceptance (%s)",
    async (stage) => {
      const state = await fixture();
      const { host, guest, request, runtime, repository, inviteId } = state;
      const send = await createWagerReservationOperationId(
        "send",
        inviteId,
        inviteId,
        guest,
      );
      const legacySend = () =>
        runtime.run("send", async (admitted) =>
          reserveFrozenMaterialsOnce(
            admitted,
            guest,
            send,
            "slime",
            2,
            await repository.getMiningMaterials(state.guestProfile),
            now,
            new AbortController().signal,
          ),
        );
      await state.send();
      if (stage === "accepting")
        state.beforePublication(async () => {
          expect(await legacySend()).toBe(2);
        });
      expect(await state.accept()).toEqual({ ok: true, count: 2 });
      if (stage === "accepting") expect(await legacySend()).toBe(0);
      if (stage === "pending") {
        const claim = await buildWagerClaim(
          request,
          {
            winnerUid: host,
            winnerProfileId: state.hostProfile,
            loserUid: guest,
            loserProfileId: state.guestProfile,
          },
          now(),
        );
        await runtime.run("claim", (admitted) =>
          admitted.wagerWriter.claimSettlement(request, claim),
        );
      }
      if (stage === "completed") await state.complete(host);
      if (stage !== "accepting") await seedUnfencedLegacySend(guest, send);
      await state.complete(host);
      const closed = await runtime.readBalance(guest);
      expect(closed.frozen).toEqual(createEmptyMaterials());
      expect(await legacySend()).toBe(0);
      await state.complete(host);
      expect(await runtime.readBalance(guest)).toEqual(closed);
      expect(await repository.wagers.readWager(request)).toMatchObject({
        state: "settled",
        resolved: { count: 2, winnerId: host },
      });
      expect(
        (await repository.getMiningMaterials(state.guestProfile)).dust,
      ).toBe(8);
    },
  );

  it("recovers a capped automatic agreement after both sends have already been consumed", async () => {
    const state = await fixture();
    const { host, guest, runtime, repository, request } = state;
    await state.send();
    request.count = 12;
    const automatic = await state.send(guest);
    expect(automatic).toMatchObject({
      ok: true,
      count: 2,
      agreed: { count: 2 },
    });
    expect(await state.send(guest)).toEqual(automatic);
    state.surrenderGuest();
    await expect(
      runtime.run("outcome", (admitted, guard) => {
        admitted.wagerWriter.completeSettlement = async () => {
          throw new Error("interrupted-after-release");
        };
        return resolveWagerOutcome({ uid: host }, request, admitted, {
          now,
          assertMutationAllowed: guard,
        });
      }),
    ).rejects.toThrow("interrupted-after-release");
    for (const uid of [host, guest])
      expect((await runtime.readBalance(uid)).frozen.dust).toBe(0);
    const task = await queueTask(state);
    expect(await classifyWagerSettlementRetry(task, repository)).toBe(
      "pending",
    );
    expect(
      await runtime.run("retry", (admitted, guard) =>
        resumeWagerSettlement(task, admitted, now, guard),
      ),
    ).toBe("completed");
    await state.complete(host);
    expect((await repository.getMiningMaterials(state.hostProfile)).dust).toBe(
      12,
    );
    expect((await repository.getMiningMaterials(state.guestProfile)).dust).toBe(
      8,
    );
  });

  it.each([
    "proposal",
    "agreement",
    "accept",
    "self adjustment",
    "proposer adjustment",
    "auto operation",
    "proposal release",
    "agreement release",
    "pending agreement",
  ] as const)(
    "preserves both rounds across settlement and proposal replays with a foreign %s",
    async (invalid) => {
      const state = await fixture();
      const { host, guest, runtime, repository, inviteId, request } = state;
      await state.send();
      const task = await queueTask(state);
      const proposal = invalid === "proposal" || invalid === "proposal release";
      if (!proposal) {
        if (invalid === "self adjustment" || invalid === "auto operation")
          await state.send(guest);
        else await state.accept();
      }
      await state.reserveOnly(inviteId + "1");
      if (invalid === "pending agreement" || invalid.endsWith("release")) {
        const claim = await buildWagerClaim(request, task.resolution!, now());
        await runtime.run("claim", (admitted) =>
          admitted.wagerWriter.claimSettlement(request, claim),
        );
      }
      const proposed = (await repository.wagers.readWager(request))!;
      const operation = proposed.agreementOperation!;
      const rematch = inviteId + "1";
      const foreign = await createWagerReservationOperationId(
        "send",
        inviteId,
        rematch,
        host,
      );
      switch (invalid) {
        case "proposal":
          proposed.proposals[host]!.reservationOperationId = foreign;
          break;
        case "agreement":
        case "pending agreement":
          operation.proposerReservationOperationIds[1] = foreign;
          break;
        case "accept":
          operation.accepterReservationOperationIds[0] =
            await createWagerReservationOperationId(
              "accept",
              inviteId,
              rematch,
              guest,
            );
          break;
        case "self adjustment":
          operation.accepterReservationOperationIds[0] = foreign;
          break;
        case "proposer adjustment":
          operation.proposerReservationOperationIds[0] = foreign;
          break;
        case "auto operation":
          operation.id = await createOperationId(
            "send",
            inviteId,
            rematch,
            guest,
            "dust",
            "2",
          );
          operation.accepterReservationOperationIds[0] =
            await createOperationId(operation.id, "self-adjustment");
          operation.proposerReservationOperationIds[0] =
            await createOperationId(operation.id, "proposer-adjustment");
          break;
        case "proposal release":
        case "agreement release":
          proposed.settlement!.releases.find(
            ({ uid }) => uid === host,
          )!.reservationOperationIds[1] = foreign;
          break;
      }
      await env.PROFILE_DB.prepare(
        "UPDATE invite_wager_states_canonical SET wager_json = ?, revision = revision + 1 WHERE invite_id = ? AND match_id = ?",
      )
        .bind(JSON.stringify(proposed), inviteId, inviteId)
        .run();
      state.surrenderGuest();
      const read = () =>
        Promise.all([
          repository.wagers.readWagerSnapshot(request),
          runtime.readBalance(host),
          runtime.readBalance(guest),
          repository.getMiningMaterials(state.hostProfile),
          repository.getMiningMaterials(state.guestProfile),
        ]);
      const before = await read();
      expect(before[1].frozen.dust).toBe(4);
      expect(before[2].frozen.dust).toBe(proposal ? 0 : 2);
      await expect(state.complete(host)).rejects.toMatchObject({
        reason: "wager-reservation-lineage-invalid",
      });
      const manual = { ok: false, reason: "manual-review-required" };
      expect(await state.send()).toEqual(manual);
      if (!proposal) expect(await state.accept()).toEqual(manual);
      if (invalid === "proposal") {
        for (const action of ["cancel", "decline"] as const)
          expect(await state.removeHostOffer(action)).toEqual(manual);
      }
      expect(await read()).toEqual(before);
      const queued: WagerSettlementRetryTask[] = [];
      expect(
        await runtime.run("outcome", (admitted, guard) =>
          resolveWagerOutcome({ uid: host }, request, admitted, {
            now,
            assertMutationAllowed: guard,
            scheduleRetry: async (task) => {
              queued.push(task);
            },
          }),
        ),
      ).toEqual({ ok: false, reason: "manual-review-required" });
      expect(queued).toEqual([]);
      const legacyTask = { ...task };
      delete legacyTask.resolution;
      for (const queuedTask of [task, legacyTask]) {
        expect(await classifyWagerSettlementRetry(queuedTask, repository)).toBe(
          "stale",
        );
        expect(
          await runtime.run("queue", (admitted, guard) =>
            resumeWagerSettlement(queuedTask, admitted, now, guard),
          ),
        ).toBe("stale");
      }
      expect(await read()).toEqual(before);
    },
  );

  it("finishes a legacy payout interrupted between its acceptance and counteroffer releases", async () => {
    const state = await fixture();
    const { host, guest, request, runtime, repository } = state;
    request.count = 3;
    await state.send();
    request.count = 2;
    await state.send(guest, "slime");
    const accepted = await state.accept();
    expect(accepted).toEqual({ ok: true, count: 3 });
    state.surrenderGuest();
    await interruptLegacyPayment(state, "after-acceptance-release");
    const restored = await runtime.readBalance(guest);
    expect(restored.frozen).toMatchObject({ dust: 0, slime: 2 });
    expect(await state.accept()).toEqual(accepted);
    expect(await runtime.readBalance(guest)).toEqual(restored);
    await state.complete(host);
    expect(await state.accept()).toEqual(accepted);
    expect((await runtime.readBalance(guest)).frozen).toEqual(
      createEmptyMaterials(),
    );
    expect(
      await repository.getMiningMaterials(state.guestProfile),
    ).toMatchObject({ dust: 7, slime: 10 });
  });

  it.each(["agreed", "settling", "paid"] as const)(
    "leaves every hold untouched when a wager omits its counteroffer (%s)",
    async (stage) => {
      const state = await fixture({ rematches: "1" });
      const { host, guest, request, inviteId, runtime, repository } = state;
      request.count = 3;
      await state.send();
      request.count = 2;
      await state.send(guest, "slime");
      expect(await state.accept()).toEqual({ ok: true, count: 3 });
      const rematch = { inviteId, matchId: inviteId + "1" };
      request.matchId = rematch.matchId;
      request.count = 4;
      expect(await state.send(guest, "slime")).toEqual({ ok: true, count: 4 });
      request.matchId = inviteId;
      request.count = 3;
      state.surrenderGuest();
      const task = await queueTask(state);
      if (stage === "settling") {
        const claim = await buildWagerClaim(request, task.resolution!, now());
        await runtime.run("claim", (admitted) =>
          admitted.wagerWriter.claimSettlement(request, claim),
        );
      } else if (stage === "paid") {
        await interruptLegacyPayment(state, "after-transfer");
      }
      const wager = (await repository.wagers.readWager(request))!;
      const own =
        wager.agreementOperation!.accepterReservationOperationIds.pop()!;
      wager.settlement?.releases
        .find(({ uid }) => uid === guest)!
        .reservationOperationIds.pop();
      await env.PROFILE_DB.prepare(
        "UPDATE invite_wager_states_canonical SET wager_json = ?, revision = revision + 1 WHERE invite_id = ? AND match_id = ?",
      )
        .bind(JSON.stringify(wager), inviteId, inviteId)
        .run();
      const read = () =>
        Promise.all([
          runtime.readBalance(host),
          runtime.readBalance(guest),
          repository.wagers.readWagerSnapshot(request),
          repository.wagers.readWagerSnapshot(rematch),
          runtime.run("read", (admitted) =>
            admitted.wagerFrozen.read(guest, own),
          ),
        ]);
      const before = await read();
      expect(before[1].frozen).toMatchObject({ dust: 3, slime: 4 });
      expect(before[4].operation.status).toBe("active");
      await expect(state.complete(host)).rejects.toMatchObject({
        reason: "wager-reservation-lineage-invalid",
      });
      const manual = { ok: false, reason: "manual-review-required" };
      expect(await state.accept()).toEqual(manual);
      expect(await state.send()).toEqual(manual);
      expect(await read()).toEqual(before);
    },
  );

  it.each(["proposed", "agreed"] as const)(
    "quarantines a contradictory marker on a %s wager without transferring or releasing anything",
    async (phase) => {
      const state = await fixture();
      const { inviteId, host, guest, request, repository, runtime } = state;
      await state.send();
      if (phase === "agreed") await state.accept();
      await env.PROFILE_DB.prepare(
        "UPDATE invite_wager_states_canonical SET resolution_marker = 1, revision = revision + 1 WHERE invite_id = ? AND match_id = ?",
      )
        .bind(inviteId, inviteId)
        .run();
      const snapshot = () =>
        Promise.all([
          repository.wagers.readWagerSnapshot(request),
          runtime.readBalance(host),
          runtime.readBalance(guest),
          repository.getMiningMaterials(state.hostProfile),
          repository.getMiningMaterials(state.guestProfile),
        ]);
      const before = await snapshot();
      await expect(state.complete()).rejects.toMatchObject({
        reason: "wager-settlement-uncertain",
      });
      expect(await state.send()).toEqual({
        ok: false,
        reason: "manual-review-required",
      });
      expect(await state.accept()).toEqual({
        ok: false,
        reason: "manual-review-required",
      });
      await expect(
        runtime.run("wager-settlement", (admitted, guard) =>
          resolveWagerOutcome({ uid: guest }, request, admitted, {
            now,
            resolveResult: () => "win",
            assertMutationAllowed: guard,
          }),
        ),
      ).rejects.toMatchObject({
        status: 503,
        message: "wager-settlement-uncertain",
      });
      const task: WagerSettlementRetryTask = {
        kind: "wager-settlement",
        inviteId,
        matchId: inviteId,
        operationId: await createOperationId(
          "wager-settlement",
          inviteId,
          inviteId,
        ),
        resolution: {
          winnerUid: guest,
          loserUid: host,
          winnerProfileId: state.guestProfile,
          loserProfileId: state.hostProfile,
        },
      };
      expect(
        await runtime.run("wager-settlement", (admitted, guard) =>
          resumeWagerSettlement(task, admitted, now, guard),
        ),
      ).toBe("stale");
      expect(await snapshot()).toEqual(before);
      expect(state.notifications()).toBe(0);
    },
  );

  it("escalates a blocked wager without rewriting it or clearing its holds", async () => {
    const state = await fixture();
    await state.send();
    const blocked = {
      ...(await state.repository.wagers.readWager(state.request)),
      state: "blocked",
      blocked: {
        reason: "legacy-partial",
        requiresManualReview: true,
        detectedAtMs: now(),
        sourceDigest: "e".repeat(64),
        knownResolution: null,
        operationIds: [],
      },
    };
    await env.PROFILE_DB.prepare(
      "UPDATE invite_wager_states_canonical SET wager_json = ?, revision = revision + 1 WHERE invite_id = ? AND match_id = ?",
    )
      .bind(JSON.stringify(blocked), state.inviteId, state.inviteId)
      .run();
    await expect(state.complete()).rejects.toMatchObject({
      reason: "wager-blocked",
    });
    expect(await state.repository.wagers.readWager(state.request)).toEqual(
      blocked,
    );
    expect((await state.runtime.readBalance(state.host)).frozen.dust).toBe(2);
  });

  it("rejects a new stake when a payout spends the inventory between the read and commit", async () => {
    const state = await fixture();
    state.beforePublication(async () => {
      expect(
        await state.repository.applyWagerTransferOnce({
          operationId: "a".repeat(64),
          fingerprint: "previous-round",
          winnerProfileId: state.guestProfile,
          loserProfileId: state.hostProfile,
          material: "dust",
          count: 10,
          appliedAtMs: now(),
        }),
      ).toBe("applied");
    });
    expect(await state.send()).toEqual({
      ok: false,
      reason: "insufficient-materials",
    });
    expect(await state.repository.wagers.readWager(state.request)).toBeNull();
    expect(await state.runtime.readBalance(state.host)).toMatchObject({
      revision: 0,
      frozen: createEmptyMaterials(),
    });
    expect(
      (await state.repository.getMiningMaterials(state.hostProfile)).dust,
    ).toBe(0);
  });

  it("accounts for newly linked holds during a profile-wide reservation retry", async () => {
    const state = await fixture();
    const alias = await linkAlias(state.hostProfile);
    state.request.count = 10;
    state.beforePublication(async () => {
      const key = { inviteId: state.inviteId, matchId: state.inviteId + "1" };
      const id = await createWagerReservationOperationId(
        "send",
        key.inviteId,
        key.matchId,
        alias,
      );
      await state.runtime.run("other-game", async (admitted) => {
        expect(
          await reserveFrozenMaterialsOnce(
            admitted,
            alias,
            id,
            "dust",
            7,
            await state.repository.getMiningMaterials(state.hostProfile),
            now,
            new AbortController().signal,
            key,
          ),
        ).toBe(7);
      });
    });
    expect(await state.send()).toEqual({ ok: true, count: 3 });
    await state.runtime.run("inspect", async ({ wagerFrozen }) => {
      expect((await wagerFrozen.readBalance(alias)).frozen.dust).toBe(7);
      expect((await wagerFrozen.readBalance(state.host)).frozen.dust).toBe(3);
    });
    for (const uid of [alias, state.host])
      expect((await state.runtime.readBalance(uid)).frozen.dust).toBe(10);
  });

  it("preserves both accounts when D1 rejects publication after staging an adjustment", async () => {
    const state = await fixture({ hostSlime: 1 });
    const { host, guest, request, runtime, mutationLocks, repository } = state;
    await state.send();
    await state.send(guest, "slime");
    const accept = () =>
      runtime.run("accept", (admitted, guard) =>
        acceptWagerProposal({ uid: host }, request, admitted, {
          now,
          mutationLocks,
          assertMutationAllowed: guard,
        }),
      );
    const snapshot = () =>
      Promise.all([
        repository.wagers.readWager(request),
        runtime.readBalance(host),
        runtime.readBalance(guest),
      ]);
    const prior = await snapshot();
    await env.PROFILE_DB.prepare(
      "CREATE TRIGGER interrupt_agreement BEFORE UPDATE ON invite_wager_states_canonical WHEN json_extract(NEW.wager_json, '$.state') = 'agreed' BEGIN SELECT RAISE(ABORT, 'agreement-interrupted'); END",
    ).run();
    try {
      await expect(accept()).rejects.toThrow("agreement-interrupted");
      expect(await snapshot()).toEqual(prior);
    } finally {
      await env.PROFILE_DB.prepare("DROP TRIGGER interrupt_agreement").run();
    }
    expect(await accept()).toEqual({ ok: true, count: 1 });
    for (const uid of [host, guest])
      expect((await runtime.readBalance(uid)).frozen).toEqual({
        ...createEmptyMaterials(),
        slime: 1,
      });
  });

  it("an abandoned accept is returned even after the opponent cancels", async () => {
    const state = await fixture();
    const { guest, host, request, runtime, inviteId } = state;
    request.count = 10;
    await state.send();
    await runtime.run("interrupted", async (admitted) => {
      await reserveAcceptedMaterialsOnce(
        admitted,
        guest,
        await createWagerReservationOperationId(
          "accept",
          inviteId,
          inviteId,
          guest,
        ),
        "dust",
        10,
        null,
        await admitted.getMiningMaterials(state.guestProfile),
        now,
        new AbortController().signal,
        request,
      );
    });
    expect((await runtime.readBalance(guest)).frozen.dust).toBe(10);
    expect(await state.removeHostOffer("cancel")).toEqual({ ok: true });
    for (const uid of [host, guest])
      expect((await runtime.readBalance(uid)).frozen).toEqual(
        createEmptyMaterials(),
      );
    expect(await state.send(guest)).toEqual({ ok: true, count: 10 });
    expect(await state.send(guest)).toEqual({ ok: true, count: 10 });
  });

  it(
    "keeps holdings equal to live stakes and conserves materials across seeded round histories",
    { timeout: 30000 },
    async () => {
      let seed = 0x61f01;
      const pick = (limit: number) => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor((seed * limit) / 4294967296);
      };
      for (let round = 0; round < 8; round++) {
        const state = await fixture();
        const { host, guest, request, repository, runtime, mutationLocks } =
          state;
        const players = [host, guest];
        const inspect = async () => {
          const [
            wager,
            hostBalance,
            guestBalance,
            hostInventory,
            guestInventory,
          ] = await Promise.all([
            repository.wagers.readWager(request),
            runtime.readBalance(host),
            runtime.readBalance(guest),
            repository.getMiningMaterials(state.hostProfile),
            repository.getMiningMaterials(state.guestProfile),
          ]);
          for (const uid of players) {
            const stake =
              wager?.state === "agreed" ? wager.agreed : wager?.proposals[uid];
            const expected = createEmptyMaterials();
            if (stake) expected[stake.material] = stake.count;
            const held =
              uid === host ? hostBalance.frozen : guestBalance.frozen;
            const total = uid === host ? hostInventory : guestInventory;
            expect(held).toEqual(expected);
            for (const material of ["dust", "slime"] as const) {
              expect(held[material]).toBeLessThanOrEqual(total[material]);
              expect(hostInventory[material] + guestInventory[material]).toBe(
                20,
              );
            }
          }
          return {
            wager,
            hostBalance,
            guestBalance,
            hostInventory,
            guestInventory,
          };
        };
        await state.send();
        for (let step = 0; step < 5; step++) {
          const uid = players[pick(2)]!;
          const action = (["send", "cancel", "decline", "accept"] as const)[
            pick(4)
          ]!;
          const material = pick(2) ? "dust" : "slime";
          request.count = pick(13) + 1;
          const run = () =>
            runtime.run(action, async (admitted, guard) => {
              const deps = { now, mutationLocks, assertMutationAllowed: guard };
              if (action === "send")
                return sendWagerProposal(
                  { uid },
                  { ...request, material },
                  admitted,
                  deps,
                );
              if (action === "accept")
                return acceptWagerProposal({ uid }, request, admitted, deps);
              return removeWagerProposal(
                { uid },
                request,
                action,
                admitted,
                deps,
              );
            });
          const result = await run();
          const before = await inspect();
          expect(await run()).toEqual(result);
          expect(await inspect()).toEqual(before);
        }
        await state.complete();
        const finished = await inspect();
        await state.complete();
        expect(await inspect()).toEqual(finished);
        expect(finished.hostBalance.frozen).toEqual(createEmptyMaterials());
        expect(finished.guestBalance.frozen).toEqual(createEmptyMaterials());
      }
    },
  );

  it.each(["cancel", "decline"] as const)(
    "replaying a legacy %s preserves the later acceptance and unrelated holds",
    async (action) => {
      const state = await fixture();
      const { host, guest, request, repository, runtime, inviteId } = state;
      await state.send();
      await state.send(guest, "slime");
      const sendId = (await repository.wagers.readWager(request))!.proposals[
        host
      ]!.reservationOperationId;
      await state.removeHostOffer(action);
      await state.accept(host);
      const agreed = await repository.wagers.readWager(request);
      expect(agreed?.agreed).toMatchObject({
        material: "slime",
        count: 2,
        accepterId: host,
      });
      // Older Workers could commit the removal receipt and later agreement before releasing the original offer.
      await seedUnfencedLegacySend(host, sendId);
      expect(await state.reserveOnly(inviteId, true)).toBe(2);
      expect(await state.reserveOnly(inviteId + "1")).toBe(2);
      expect((await runtime.readBalance(host)).frozen).toMatchObject({
        dust: 4,
        slime: 2,
      });
      const other = await runtime.readBalance(guest);
      expect(await state.removeHostOffer(action)).toEqual({ ok: true });
      const repaired = await runtime.readBalance(host);
      expect(repaired.frozen).toEqual({
        ...createEmptyMaterials(),
        dust: 2,
        slime: 2,
      });
      expect(await state.reserveOnly(inviteId, true)).toBe(0);
      expect(await state.removeHostOffer(action)).toEqual({ ok: true });
      expect(await runtime.readBalance(host)).toEqual(repaired);
      expect(await runtime.readBalance(guest)).toEqual(other);
      expect(await repository.wagers.readWager(request)).toEqual(agreed);
      await state.complete();
      expect((await runtime.readBalance(host)).frozen).toEqual({
        ...createEmptyMaterials(),
        dust: 2,
      });
      expect(
        (await repository.getMiningMaterials(state.hostProfile)).slime,
      ).toBe(8);
    },
  );

  it("does not acknowledge a send replay backed only by a different round's hold", async () => {
    const state = await fixture();
    const { host, guest, repository, runtime, request, inviteId } = state;
    await state.send();
    await state.reserveOnly(inviteId + "1");
    const wager = await repository.wagers.readWager(request);
    const sendId = wager!.proposals[host]!.reservationOperationId;
    await env.PROFILE_DB.batch([
      env.PROFILE_DB.prepare(
        "DELETE FROM wager_frozen_operations_canonical WHERE player_uid = ? AND operation_id = ?",
      ).bind(host, sendId),
      env.PROFILE_DB.prepare(
        "UPDATE wager_frozen_balances_canonical SET frozen_json = json_set(frozen_json, '$.dust', 2), revision = revision + 1 WHERE player_uid = ?",
      ).bind(host),
    ]);
    const held = await runtime.readBalance(host);
    expect(await state.send()).toEqual({
      ok: false,
      reason: "manual-review-required",
    });
    expect(await state.accept()).toEqual({
      ok: false,
      reason: "proposal-unavailable",
    });
    expect(await runtime.readBalance(host)).toEqual(held);
    expect((await runtime.readBalance(guest)).frozen).toEqual(
      createEmptyMaterials(),
    );
    expect(await repository.wagers.readWager(request)).toEqual(wager);
  });

  it("reads only canonical wager state and safely cancels and declines D1 proposals", async () => {
    for (const action of ["cancel", "decline"] as const) {
      const state = await fixture();
      expect(
        await state.repository.wagers.readWager({
          inviteId: state.inviteId,
          matchId: state.inviteId,
        }),
      ).toBeNull();
      expect(await state.send()).toEqual({ ok: true, count: 2 });
      state.repository.readMatchPair = async () => {
        throw new Error("proposal replay and removal must not read the room");
      };
      expect(await state.send()).toEqual({ ok: true, count: 2 });
      expect((await state.runtime.readBalance(state.host)).frozen.dust).toBe(2);
      expect(await state.removeHostOffer(action)).toEqual({ ok: true });
      expect(await state.removeHostOffer(action)).toEqual({ ok: true });
      expect((await state.runtime.readBalance(state.host)).frozen.dust).toBe(0);
      expect(
        (await state.repository.getMiningMaterials(state.hostProfile)).dust,
      ).toBe(10);
      expect(state.sourceWrites()).toBe(0);
    }
  });

  it("settles once after an ambiguous final commit and replays queued work without changing balances", async () => {
    const state = await fixture({ failCompletedWrite: true });
    expect((await state.send()).ok).toBe(true);
    expect((await state.accept()).ok).toBe(true);
    expect((await state.runtime.readBalance(state.host)).frozen.dust).toBe(2);
    expect((await state.runtime.readBalance(state.guest)).frozen.dust).toBe(2);
    state.surrenderGuest();
    const queued: WagerSettlementRetryTask[] = [];
    const resolve = () =>
      state.runtime.run("resolve", (admitted, guard) =>
        resolveWagerOutcome({ uid: state.host }, state.request, admitted, {
          now,
          assertMutationAllowed: guard,
          scheduleRetry: async (task) => {
            queued.push(task);
          },
        }),
      );
    await expect(resolve()).rejects.toThrow("ambiguous-completed-wager-write");
    expect(state.failureInjected()).toBe(true);
    expect(queued).toHaveLength(1);
    expect(
      await classifyWagerSettlementRetry(queued[0]!, state.repository),
    ).toBe("completed");
    await state.runtime.run("retry", (admitted, guard) =>
      resumeWagerSettlement(queued[0]!, admitted, now, guard),
    );
    expect((await resolve()).ok).toBe(true);
    expect(
      (await state.repository.getMiningMaterials(state.hostProfile)).dust,
    ).toBe(12);
    expect(
      (await state.repository.getMiningMaterials(state.guestProfile)).dust,
    ).toBe(8);
    expect((await state.runtime.readBalance(state.host)).frozen.dust).toBe(0);
    expect((await state.runtime.readBalance(state.guest)).frozen.dust).toBe(0);
    const stored = await state.repository.wagers.readWagerSnapshot({
      inviteId: state.inviteId,
      matchId: state.inviteId,
    });
    expect(stored).toMatchObject({
      resolutionMarker: true,
      wager: {
        state: "settled",
        resolved: { count: 2 },
        settlement: { state: "completed" },
      },
    });
    expect(await state.readSource(state.inviteId)).toEqual(
      inviteDocumentFixture({
        hostId: state.host,
        guestId: state.guest,
        hostColor: "white",
      }),
    );
    expect(state.sourceWrites()).toBe(0);
  });
});
