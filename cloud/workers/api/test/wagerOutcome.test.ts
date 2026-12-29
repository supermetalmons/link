import { matchDocumentFixture } from "./matchRecordFixture.ts";
import {
  wagerRecordFixture,
  agreedWagerFixture,
} from "./wagerRecordFixture.ts";
import {
  attachMemoryWagerFrozenStore,
  createTestWagerReservationRuntime,
} from "./wagerFrozenTestUtils.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { MiningSnapshot } from "@mons/shared/mining";
import {
  WAGER_STORAGE_VERSION,
  WAGER_STORAGE_VERSION_HEADER,
} from "@mons/shared/wagers";
import { Game } from "mons-rules";
import { AuthApiFailure } from "../src/authErrors.ts";
import { createMatchStateSource } from "../src/matchStateSource.ts";
import type { MatchStatePairRequest } from "../src/matchStateTypes.ts";
import {
  acceptWagerProposal as acceptWagerProposalImpl,
  consumeWagerReservationOperation,
  createWagerReservationOperationId,
  ensureWagerAgreementLineageReady,
  sendWagerProposal as sendWagerProposalImpl,
  type WagerProposalDependencies,
} from "../src/wagerProposal.ts";
import { reserveAcceptedMaterialsOnce } from "../src/wagerReservationOperations.ts";
import type { RequestIdentity } from "../src/requestIdentity.ts";
import type { TestGameplayRepository as GameplayRepository } from "./wagerFrozenTestUtils.ts";
import type {
  ProfileOwnershipQuery,
  ProfileOwnershipSnapshot,
} from "../src/profileOwnership.ts";
import { handleGameplayRoute as handleGameplayRouteImpl } from "../src/gameplayRoute.ts";
import {
  buildWagerClaim,
  classifyWagerSettlementRetry,
  resumeWagerSettlement,
  resolveWagerMatchResult,
  resolveWagerOutcome,
  WAGER_SETTLEMENT_INITIAL_RETRY_DELAY_SECONDS,
  WAGER_SETTLEMENT_INSUFFICIENT_MATERIALS_REASON,
  type WagerSettlementRetryTask,
} from "../src/wagerOutcome.ts";
import { TELEGRAM_TEST_ENV } from "./testEnv.ts";
import { createMemoryGameplayCoordinationStores } from "./gameplayCoordinationTestUtils.ts";
import {
  handleWagerSettlementQueueMessage,
  WAGER_SETTLEMENT_RETRY_DELAY_SECONDS,
} from "../src/wagerSettlementQueue.ts";

const env = {
  ...TELEGRAM_TEST_ENV,
  AUTH_RATE_LIMITER: { limit: async () => ({ success: true }) },
  HELIUS_RPC_API_KEY: "test-helius-key",
  NFT_RATE_LIMITER: { limit: async () => ({ success: true }) },
  X_CLIENT_ID: "test-x-client",
  X_CLIENT_SECRET: "test-x-secret",
} as Env;

const identity: RequestIdentity = {
  uid: "host",
};

const coordinationByRepository = new WeakMap<
  import("../src/gameplayRepository.ts").GameplayRepository,
  ReturnType<typeof createMemoryGameplayCoordinationStores>
>();

function coordinationFor(
  repository: import("../src/gameplayRepository.ts").GameplayRepository,
) {
  let coordination = coordinationByRepository.get(repository);
  if (!coordination) {
    coordination = createMemoryGameplayCoordinationStores();
    coordinationByRepository.set(repository, coordination);
  }
  return coordination;
}

function wagerDependencies(
  repository: GameplayRepository,
  dependencies: Partial<WagerProposalDependencies> = {},
): WagerProposalDependencies {
  return {
    mutationLocks: coordinationFor(repository).mutationLocks,
    ...dependencies,
  };
}

function sendWagerProposal(
  identity: Parameters<typeof sendWagerProposalImpl>[0],
  request: Parameters<typeof sendWagerProposalImpl>[1],
  repository: GameplayRepository,
  dependencies: Partial<WagerProposalDependencies> = {},
) {
  return sendWagerProposalImpl(
    identity,
    request,
    repository,
    wagerDependencies(repository, dependencies),
  );
}

function acceptWagerProposal(
  identity: Parameters<typeof acceptWagerProposalImpl>[0],
  request: Parameters<typeof acceptWagerProposalImpl>[1],
  repository: GameplayRepository,
  dependencies: Partial<WagerProposalDependencies> = {},
) {
  return acceptWagerProposalImpl(
    identity,
    request,
    repository,
    wagerDependencies(repository, dependencies),
  );
}

function handleGameplayRoute(
  request: Parameters<typeof handleGameplayRouteImpl>[0],
  env: Parameters<typeof handleGameplayRouteImpl>[1],
  ctx: Parameters<typeof handleGameplayRouteImpl>[2],
  dependencies: Omit<
    NonNullable<Parameters<typeof handleGameplayRouteImpl>[3]>,
    "repository"
  > & { repository?: GameplayRepository } = {},
) {
  const coordination =
    dependencies.coordination ||
    (dependencies.repository
      ? coordinationFor(dependencies.repository)
      : createMemoryGameplayCoordinationStores());
  const wagerReservations =
    dependencies.wagerReservations ||
    (dependencies.repository
      ? createTestWagerReservationRuntime(dependencies.repository)
      : undefined);
  return handleGameplayRouteImpl(request, env, ctx, {
    ...dependencies,
    coordination,
    ...(wagerReservations === undefined ? {} : { wagerReservations }),
  });
}

const hostWinResolution = {
  winnerUid: "host",
  winnerProfileId: "profile-host",
  loserUid: "guest",
  loserProfileId: "profile-guest",
};

const emptyMaterials = () => ({
  dust: 0,
  slime: 0,
  gum: 0,
  metal: 0,
  ice: 0,
});

function operationId(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex");
}

function addSendReservation(
  frozenByUid: Record<string, Record<string, unknown>>,
  uid: string,
  inviteId: string,
  matchId: string,
  material: string,
  count: number,
): string {
  const reservationOperationId = operationId(
    "reservation",
    "send",
    inviteId,
    matchId,
    uid,
  );
  const mining = frozenByUid[uid];
  if (!mining) throw new Error("missing-frozen-fixture");
  const operations = (mining.operations ||= {}) as Record<string, unknown>;
  operations[reservationOperationId] = {
    schemaVersion: 1,
    status: "active",
    operation: {
      kind: "send-reserve",
      material,
      requestedCount: count,
      appliedAtMs: 1,
      count,
      deltas: { [material]: count },
      fingerprint: JSON.stringify([
        "send-reserve",
        material,
        count,
        0,
        0,
        0,
        0,
        0,
      ]),
    },
  };
  return reservationOperationId;
}

function modernizeWagerState(state: Omit<RepositoryState, "repository">): void {
  const wager = state.wager;
  if (!wager || wager.resolved) return;
  const proposals = wager.proposals as
    Record<string, Record<string, unknown>> | undefined;
  for (const [uid, proposal] of Object.entries(proposals || {})) {
    const material = String(proposal.material);
    const count = Number(proposal.count);
    proposal.createdAt ??= 1;
    proposal.operationId = operationId(
      "send",
      "invite",
      "invite",
      uid,
      material,
      String(count),
    );
    proposal.reservationOperationId = addSendReservation(
      state.frozen,
      uid,
      "invite",
      "invite",
      material,
      count,
    );
  }
  const agreement = wager.agreed as Record<string, unknown> | undefined;
  if (!agreement || wager.agreementOperation) return;
  const material = String(agreement.material);
  const count = Number(agreement.count);
  const proposerUid = String(agreement.proposerId || "guest");
  const accepterUid = String(agreement.accepterId || "host");
  Object.assign(agreement, {
    total: count * 2,
    proposerId: proposerUid,
    accepterId: accepterUid,
    acceptedAt: agreement.acceptedAt ?? 1,
  });
  const agreementOperationId = operationId(
    "send",
    "invite",
    "invite",
    accepterUid,
    material,
    String(count),
  );
  const proposerReservationOperationId = addSendReservation(
    state.frozen,
    proposerUid,
    "invite",
    "invite",
    material,
    count,
  );
  const accepterReservationOperationId = addSendReservation(
    state.frozen,
    accepterUid,
    "invite",
    "invite",
    material,
    count,
  );
  wager.agreementOperation = {
    id: agreementOperationId,
    proposerOperationId: operationId(
      "send",
      "invite",
      "invite",
      proposerUid,
      material,
      String(count),
    ),
    proposerReservedCount: count,
    reservationLineageVersion: 1,
    reservationLineageReady: true,
    reservationAdjustments: [],
    accepterReservationOperationIds: [
      operationId(agreementOperationId, "self-adjustment"),
      accepterReservationOperationId,
    ],
    proposerReservationOperationIds: [
      operationId(agreementOperationId, "proposer-adjustment"),
      proposerReservationOperationId,
    ],
  };
}

const snapshot = (dust: number, slime = 0): MiningSnapshot => ({
  lastRockDate: "2026-08-20",
  materials: { ...emptyMaterials(), dust, slime },
});

function applyTransaction(
  updater: (current: unknown) => unknown,
  current: unknown,
) {
  const decision = updater(current) as {
    commit?: boolean;
    decision?: string;
    value?: unknown;
  };
  return decision.commit === false
    ? {
        committed: false,
        ...(decision.decision === undefined
          ? {}
          : { decision: decision.decision }),
        value: current,
      }
    : {
        committed: true,
        ...(decision.decision === undefined
          ? {}
          : { decision: decision.decision }),
        value: decision.value,
      };
}

async function ownershipSnapshot(
  query: ProfileOwnershipQuery,
  profileIdForUid: (uid: string) => Promise<string | null>,
): Promise<ProfileOwnershipSnapshot> {
  const ownerEntries = await Promise.all(
    query.loginUids.map(
      async (uid) => [uid, await profileIdForUid(uid)] as const,
    ),
  );
  const loginOwnerByUid = new Map(
    ownerEntries.map(([uid, profileId]) => [
      uid,
      profileId ? { profileId, revision: 1 } : null,
    ]),
  );
  const profileIds = new Set(
    ownerEntries.flatMap(([, profileId]) => (profileId ? [profileId] : [])),
  );
  return {
    canonicalProfileIdByProfileId: new Map(),
    loginOwnerByUid,
    loginUidsByProfileId: new Map(
      [...profileIds].map((profileId) => [
        profileId,
        ownerEntries
          .filter(([, value]) => value === profileId)
          .map(([uid]) => uid)
          .sort(),
      ]),
    ),
    profileById: new Map(
      [...profileIds].map((profileId) => [
        profileId,
        {
          profile: {
            aura: "none",
            emoji: 1,
            eth: "",
            profileId,
            rating: 1500,
            sol: "",
            username: "",
          },
          revision: 1,
        },
      ]),
    ),
  };
}

type RepositoryState = {
  appliedTransfers: number;
  frozen: Record<string, Record<string, unknown>> & {
    host: Record<string, unknown>;
    guest: Record<string, unknown>;
  };
  marker: boolean;
  mining: Record<string, MiningSnapshot>;
  repository: GameplayRepository;
  transferCalls: number;
  transferOutcome: "applied" | "insufficient-materials" | null;
  wager: Record<string, unknown> | null;
};

function createRepository({
  failFrozenOnce = false,
  failPatchAfterCommitOnce = false,
  failPatchOnce = false,
  profileIdForUid,
  invite = { hostId: "host", guestId: "guest" },
  marker = false,
  modernizeWager = true,
  mining = {
    "profile-host": snapshot(10),
    "profile-guest": snapshot(5),
  },
  opponentMatch = {},
  playerMatch = {},
  wager = null,
}: {
  failFrozenOnce?: boolean;
  failPatchAfterCommitOnce?: boolean;
  failPatchOnce?: boolean;
  profileIdForUid?: (uid: string) => Promise<string | null>;
  invite?: unknown;
  marker?: boolean;
  modernizeWager?: boolean;
  mining?: Record<string, MiningSnapshot>;
  opponentMatch?: unknown;
  playerMatch?: unknown;
  wager?: Record<string, unknown> | null;
} = {}): RepositoryState {
  let failFrozen = failFrozenOnce;
  let failPatchAfterCommit = failPatchAfterCommitOnce;
  let failPatch = failPatchOnce;
  let transferFingerprint = "";
  const state: Omit<RepositoryState, "repository"> = {
    appliedTransfers: 0,
    frozen: {
      host: { frozen: { ...emptyMaterials(), dust: 2, slime: 1 } },
      guest: { frozen: { ...emptyMaterials(), dust: 2, slime: 1 } },
    },
    marker,
    mining: structuredClone(mining),
    transferCalls: 0,
    transferOutcome: null,
    wager: structuredClone(wager),
  };
  if (modernizeWager) modernizeWagerState(state);
  state.wager = wagerRecordFixture(state.wager) as Record<
    string,
    unknown
  > | null;
  const repository: Parameters<typeof attachMemoryWagerFrozenStore>[0] = {
    transferFingerprint: () => transferFingerprint || null,
    applyWagerTransferOnce: async (input) => {
      state.transferCalls += 1;
      if (transferFingerprint) {
        assert.equal(input.fingerprint, transferFingerprint);
        return state.transferOutcome === "insufficient-materials"
          ? "insufficient-materials"
          : "replayed";
      }
      if (
        input.winnerProfileId !== input.loserProfileId &&
        state.mining[input.loserProfileId]!.materials[input.material] <
          input.count
      ) {
        transferFingerprint = input.fingerprint;
        state.transferOutcome = "insufficient-materials";
        return "insufficient-materials";
      }
      transferFingerprint = input.fingerprint;
      state.transferOutcome = "applied";
      if (input.winnerProfileId !== input.loserProfileId) {
        state.appliedTransfers += 1;
        state.mining[input.winnerProfileId]!.materials[input.material] +=
          input.count;
        state.mining[input.loserProfileId]!.materials[input.material] -=
          input.count;
      }
      return "applied";
    },
    deleteNavigationGame: async () => "deleted",
    getNavigationGame: async () => null,
    getMiningMaterials: async () => emptyMaterials(),
    getMiningSnapshot: async (profileId) =>
      structuredClone(state.mining[profileId] ?? null),
    readState: async (path) => {
      if (path === "invites/invite") return invite;
      if (path === "players/host/matches/invite")
        return playerMatch === null
          ? null
          : matchDocumentFixture({
              color: "white",
              fen: new Game().toFen(),
              ...(playerMatch as object),
            });
      if (path === "players/guest/matches/invite")
        return opponentMatch === null
          ? null
          : matchDocumentFixture({
              color: "black",
              fen: new Game().toFen(),
              ...(opponentMatch as object),
            });
      if (path === "invites/invite/wagers/invite") return state.wager;
      if (path === "invites/invite/matchesWagerResolutions/invite") {
        return state.marker;
      }
      const miningMatch = path.match(/^reservations\/([^/]+)$/);
      if (miningMatch) return state.frozen[miningMatch[1]!];
      return null;
    },
    patchStateRoot: async (updates) => {
      if (failPatch) {
        failPatch = false;
        throw new Error("patch-failed");
      }
      if ("invites/invite/matchesWagerResolutions/invite" in updates)
        state.marker =
          updates["invites/invite/matchesWagerResolutions/invite"] === true;
      for (const uid of ["host", "guest"]) {
        const row = updates["reservations/" + uid];
        if (row) state.frozen[uid] = row as Record<string, unknown>;
      }
      if (updates["invites/invite/wagers/invite"])
        state.wager = updates["invites/invite/wagers/invite"] as Record<
          string,
          unknown
        >;
      if (failPatchAfterCommit) {
        failPatchAfterCommit = false;
        throw new Error("ambiguous-patch-failure");
      }
    },
    readProfileOwnershipSnapshot: async (query) =>
      ownershipSnapshot(
        query,
        profileIdForUid || (async (uid) => `profile-${uid}`),
      ),
    transactState: async (path, updater) => {
      assert.doesNotMatch(
        path,
        /^(?:gameplayMutationLocks|matchTimerStarts)\//,
      );
      if (path === "invites/invite/wagers/invite") {
        const result = applyTransaction(updater, state.wager);
        if (result.committed) {
          state.wager = result.value as Record<string, unknown>;
        }
        return result;
      }
      const uid = path.split("/")[1]!;
      if (failFrozen) {
        failFrozen = false;
        throw new Error("frozen-write-failed");
      }
      const result = applyTransaction(updater, state.frozen[uid]);
      if (result.committed) {
        state.frozen[uid] = result.value as Record<string, unknown>;
      }
      return result;
    },
  };
  return Object.assign(state, {
    repository: attachMemoryWagerFrozenStore(repository),
  });
}

test("does not pay out an invalid position in either color order", () => {
  const validFen = new Game().toFen();
  const record = (color: "black" | "white", fen: string) => ({
    color,
    fen,
    flatMovesString: "",
    status: "active" as const,
    timer: { state: "idle" as const },
  });
  assert.equal(
    resolveWagerMatchResult(record("white", validFen), record("black", "x")),
    "none",
  );
  assert.equal(
    resolveWagerMatchResult(record("black", validFen), record("white", "x")),
    "none",
  );
  assert.equal(
    resolveWagerMatchResult(record("white", "x"), record("black", validFen)),
    "none",
  );
});

test("rejects match IDs outside the invite series", async () => {
  let reads = 0;
  const state = createRepository();
  state.repository.readState = async () => {
    reads += 1;
    return null;
  };
  await assert.rejects(
    () =>
      resolveWagerOutcome(
        identity,
        { inviteId: "invite", matchId: "other" },
        state.repository,
      ),
    (error: unknown) => error instanceof AuthApiFailure && error.status === 403,
  );
  assert.equal(reads, 0);
});

test("preserves participant, match, no-wager, and historical replay outcomes", async () => {
  const cases = [
    {
      state: createRepository({ invite: null }),
      expected: { ok: false, reason: "invite-not-found" },
    },
    {
      state: createRepository({ profileIdForUid: async () => null }),
      expected: { ok: false, reason: "profile-not-found" },
    },
    {
      state: createRepository({ playerMatch: null }),
      expected: { ok: false, reason: "match-not-found" },
    },
    {
      state: createRepository(),
      expected: { ok: true, reason: "no-wager", mining: snapshot(10) },
    },
    {
      state: createRepository({
        marker: true,
        wager: {
          resolved: {
            winnerId: "host",
            loserId: "guest",
            material: "dust",
            count: 2,
            total: 4,
            resolvedAt: 1,
          },
        },
      }),
      expected: {
        ok: true,
        reason: "already-resolved",
        mining: snapshot(10),
      },
    },
  ];
  for (const entry of cases) {
    assert.deepEqual(
      await resolveWagerOutcome(
        identity,
        { inviteId: "invite", matchId: "invite" },
        entry.state.repository,
        { resolveResult: () => "win" },
      ),
      entry.expected,
    );
  }
});

test("resolves a marked wager from one snapshot without rereading its record", async () => {
  const state = createRepository({
    marker: true,
    wager: {
      resolved: {
        winnerId: "host",
        loserId: "guest",
        material: "dust",
        count: 2,
        total: 4,
        resolvedAt: 1,
      },
    },
  });
  let snapshots = 0;
  const readSnapshot = state.repository.wagers.readWagerSnapshot;
  state.repository.wagers.readWagerSnapshot = async (...args) => {
    snapshots++;
    return readSnapshot(...args);
  };
  state.repository.wagers.readWager = async () => {
    throw new Error("unexpected-wager-reread");
  };
  assert.deepEqual(
    await resolveWagerOutcome(
      identity,
      { inviteId: "invite", matchId: "invite" },
      state.repository,
      { resolveResult: () => "win" },
    ),
    { ok: true, reason: "already-resolved", mining: snapshot(10) },
  );
  assert.equal(snapshots, 1);
  assert.equal(state.transferCalls, 0);
});

test("freezes wager resolution at its write boundary", async () => {
  const state = createRepository();
  await assert.rejects(
    () =>
      resolveWagerOutcome(
        identity,
        { inviteId: "invite", matchId: "invite" },
        state.repository,
        {
          assertMutationAllowed: async () => {
            throw new Error("profile-writes-disabled");
          },
          resolveResult: () => "win",
        },
      ),
    /profile-writes-disabled/,
  );
  assert.equal(state.transferCalls, 0);
});

test("fails closed for an unresolved legacy marker", async () => {
  const state = createRepository({
    marker: true,
    wager: { agreed: { material: "dust", count: 2 } },
  });
  await assert.rejects(
    () =>
      resolveWagerOutcome(
        identity,
        { inviteId: "invite", matchId: "invite" },
        state.repository,
        { resolveResult: () => "win" },
      ),
    (error: unknown) =>
      error instanceof AuthApiFailure &&
      error.status === 503 &&
      error.message === "wager-settlement-uncertain",
  );
});

test("participant wager requests respect room settlement and outcome review even at revision zero", async () => {
  const unavailable = { status: 409, message: "match-result-unavailable" };
  const pending = { status: 503, message: "wager-settlement-pending" };
  const review = { ok: false, reason: "manual-review-required" };
  const missing = { ok: false, reason: "match-not-found" };
  for (const [pair, expected] of [
    [{ revision: 0, settlementDisposition: "waiting" }, pending],
    [{ revision: 0, settlementDisposition: "review" }, review],
    [{ revision: 0, settlementDisposition: "done" }, review],
    [{ revision: 0, outcomeUnderReview: true }, unavailable],
    [{ revision: 1 }, unavailable],
    [
      {
        revision: 1,
        settlementDisposition: "review",
        outcomeUnderReview: true,
      },
      unavailable,
    ],
    [
      { revision: 1, settlementDisposition: "review", opponentMatch: null },
      missing,
    ],
    [{ revision: 1, settlementDisposition: "review" }, review],
    [{ revision: 1, settlementDisposition: "waiting" }, pending],
    [{ revision: 1, settlementDisposition: "done" }, review],
  ] as const) {
    const state = createRepository({
      opponentMatch: { status: "surrendered" },
      wager: { agreed: { material: "dust", count: 2 } },
    });
    const read = state.repository.readMatchPair;
    state.repository.readMatchPair = async (input, signal) => {
      assert.equal(input.forSettlement, "wagers");
      return { ...(await read(input, signal)), ...pair };
    };
    const result = resolveWagerOutcome(
      identity,
      { inviteId: "invite", matchId: "invite" },
      state.repository,
      { resolveResult: () => assert.fail("unexpected result calculation") },
    );
    if ("status" in expected) await assert.rejects(result, expected);
    else assert.deepEqual(await result, expected);
    assert.equal(state.wager?.settlement, null);
    assert.equal(state.transferCalls, 0);
  }
});

for (const result of ["win", "gg"] as const) {
  test(`settles a revision-zero wager without a room receipt exactly once for ${result}`, async () => {
    const state = createRepository({
      wager: { agreed: { material: "dust", count: 2 }, proposals: {} },
    });
    const response = await resolveWagerOutcome(
      identity,
      { inviteId: "invite", matchId: "invite" },
      state.repository,
      { now: () => 500, resolveResult: () => result },
    );
    assert.equal(state.appliedTransfers, 1);
    assert.equal(state.marker, true);
    assert.equal(
      (state.wager?.settlement as Record<string, unknown>).state,
      "completed",
    );
    assert.equal(
      (state.wager?.settlement as Record<string, unknown>).version,
      2,
    );
    assert.deepEqual(response, {
      ok: true,
      mining: result === "win" ? snapshot(12) : snapshot(8),
    });
  });
}

test("rejects an agreement lineage with an extra or positive adjustment", async () => {
  for (const delta of [-1, 1]) {
    const state = createRepository({
      wager: {
        agreed: {
          material: "dust",
          count: 2,
          total: 4,
          proposerId: "guest",
          accepterId: "host",
          acceptedAt: 100,
        },
        agreementOperation: {
          id: "a".repeat(64),
          proposerReservedCount: 2,
          reservationLineageVersion: 1,
          reservationLineageReady: false,
          reservationAdjustments: [
            {
              uid: "guest",
              operationId: "b".repeat(64),
              kind: "accept-proposer-adjustment",
              material: "dust",
              delta,
            },
          ],
          proposerReservationOperationIds: [],
          accepterReservationOperationIds: [],
        },
      },
    });
    await assert.rejects(
      resolveWagerOutcome(
        identity,
        { inviteId: "invite", matchId: "invite" },
        state.repository,
        { now: () => 500, resolveResult: () => "win" },
      ),
      /wager-agreement-lineage-unavailable|invalid-canonical-wager/,
    );
    assert.equal(state.transferCalls, 0);
    assert.equal(state.marker, false);
  }
});

test("settles merged-profile wagers without transferring materials", async () => {
  const sharedMining = snapshot(10);
  const state = createRepository({
    mining: { "shared-profile": sharedMining },
    profileIdForUid: async () => "shared-profile",
    wager: { agreed: { material: "dust", count: 2 }, proposals: {} },
  });
  const response = await resolveWagerOutcome(
    identity,
    { inviteId: "invite", matchId: "invite" },
    state.repository,
    { now: () => 500, resolveResult: () => "win" },
  );
  assert.equal(state.transferCalls, 1);
  assert.equal(state.appliedTransfers, 0);
  assert.deepEqual(state.mining["shared-profile"], sharedMining);
  assert.equal((state.frozen.host.frozen as Record<string, number>).dust, 0);
  assert.equal((state.frozen.guest.frozen as Record<string, number>).dust, 0);
  assert.equal(state.marker, true);
  assert.deepEqual(response, { ok: true, mining: sharedMining });
});

test("retries a partial settlement without paying twice", async () => {
  const state = createRepository({
    failFrozenOnce: true,
    wager: { agreed: { material: "dust", count: 2 } },
  });
  await assert.rejects(() =>
    resolveWagerOutcome(
      identity,
      { inviteId: "invite", matchId: "invite" },
      state.repository,
      { now: () => 500, resolveResult: () => "win" },
    ),
  );
  assert.equal(state.appliedTransfers, 1);
  assert.equal(state.marker, false);
  assert.equal(
    (state.wager?.settlement as Record<string, unknown>).state,
    "pending",
  );
  assert.deepEqual(
    await resolveWagerOutcome(
      identity,
      { inviteId: "invite", matchId: "invite" },
      state.repository,
      { now: () => 600, resolveResult: () => "win" },
    ),
    { ok: true, mining: snapshot(12) },
  );
  assert.equal(state.transferCalls, 2);
  assert.equal(state.appliedTransfers, 1);
  assert.equal(state.marker, true);
});

test("resumes after finalization failure without paying twice", async () => {
  const state = createRepository({
    failPatchOnce: true,
    wager: { agreed: { material: "dust", count: 2 } },
  });
  await assert.rejects(() =>
    resolveWagerOutcome(
      identity,
      { inviteId: "invite", matchId: "invite" },
      state.repository,
      { now: () => 500, resolveResult: () => "win" },
    ),
  );
  await resolveWagerOutcome(
    identity,
    { inviteId: "invite", matchId: "invite" },
    state.repository,
    { now: () => 600, resolveResult: () => "win" },
  );
  assert.equal(state.appliedTransfers, 1);
  assert.equal(state.marker, true);
});

test("cancels insufficient-material wagers without transferring balances", async () => {
  const state = createRepository({
    mining: {
      "profile-host": snapshot(10),
      "profile-guest": snapshot(1),
    },
    wager: { agreed: { material: "dust", count: 2 }, proposals: {} },
  });

  const response = await resolveWagerOutcome(
    identity,
    { inviteId: "invite", matchId: "invite" },
    state.repository,
    { now: () => 500, resolveResult: () => "win" },
  );

  const settlement = state.wager?.settlement as Record<string, unknown>;
  const task = {
    kind: "wager-settlement" as const,
    inviteId: "invite",
    matchId: "invite",
    operationId: String(settlement.operationId),
  };
  assert.equal(state.appliedTransfers, 0);
  assert.equal(state.transferCalls, 1);
  assert.equal(state.transferOutcome, "insufficient-materials");
  assert.deepEqual(state.mining, {
    "profile-host": snapshot(10),
    "profile-guest": snapshot(1),
  });
  assert.equal((state.frozen.host.frozen as Record<string, number>).dust, 0);
  assert.equal((state.frozen.guest.frozen as Record<string, number>).dust, 0);
  assert.equal(settlement.state, "completed");
  assert.equal(
    settlement.failureReason,
    WAGER_SETTLEMENT_INSUFFICIENT_MATERIALS_REASON,
  );
  assert.equal(state.wager?.resolved, null);
  assert.equal(state.wager?.agreed, null);
  assert.deepEqual(state.wager?.proposals, {});
  assert.equal(state.marker, true);
  assert.deepEqual(response, {
    ok: true,
    reason: "no-wager",
    mining: snapshot(10),
  });
  assert.deepEqual(
    await resolveWagerOutcome(
      identity,
      { inviteId: "invite", matchId: "invite" },
      state.repository,
      { now: () => 600, resolveResult: () => "win" },
    ),
    response,
  );
  assert.equal(
    await classifyWagerSettlementRetry(task, state.repository),
    "completed",
  );
  assert.equal(
    await resumeWagerSettlement(task, state.repository, () => 600),
    "completed",
  );
  assert.equal(state.transferCalls, 1);
});

test("only new retry tasks can recover unclaimed wagers", async () => {
  const legacyTask = {
    kind: "wager-settlement" as const,
    inviteId: "invite",
    matchId: "invite",
    operationId: operationId("wager-settlement", "invite", "invite"),
  };
  const task = { ...legacyTask, resolution: hostWinResolution };
  for (const wager of [
    { agreed: { material: "dust", count: 2 } },
    {},
    {
      proposalRemovalOperations: {
        ["a".repeat(64)]: {
          proposalOperationId: "b".repeat(64),
          reservationOperationId: "c".repeat(64),
        },
      },
    },
  ]) {
    const unclaimed = createRepository({ wager });
    assert.equal(
      await classifyWagerSettlementRetry(task, unclaimed.repository),
      "unclaimed",
    );
    assert.equal(
      await classifyWagerSettlementRetry(legacyTask, unclaimed.repository),
      "stale",
    );
    assert.equal(
      await resumeWagerSettlement(legacyTask, unclaimed.repository),
      "stale",
    );
  }

  const malformed = createRepository({
    wager: {
      settlement: {
        version: 1,
        state: "pending",
        operationId: task.operationId,
        fingerprint: "fingerprint",
        claimedAtMs: 1,
        failureReason: "insufficient-materials",
        kind: "agreed",
        winnerUid: "host",
        loserUid: "guest",
        winnerProfileId: "profile-host",
        loserProfileId: "profile-guest",
        material: "dust",
        count: 2,
      },
    },
  });
  await assert.rejects(
    classifyWagerSettlementRetry(task, malformed.repository),
    /invalid-canonical-wager/,
  );
  await assert.rejects(
    resolveWagerOutcome(
      identity,
      { inviteId: "invite", matchId: "invite" },
      malformed.repository,
      { resolveResult: () => "win" },
    ),
    /invalid-canonical-wager/,
  );
  assert.equal(
    (malformed.wager?.settlement as Record<string, unknown>).failureReason,
    "insufficient-materials",
  );
});

test("rejects the legacy settlement schema", async () => {
  const task = {
    kind: "wager-settlement" as const,
    inviteId: "invite",
    matchId: "invite",
    operationId: "a".repeat(64),
    resolution: hostWinResolution,
  };
  const state = createRepository({
    modernizeWager: false,
    wager: {
      settlement: {
        version: 1,
        state: "pending",
        operationId: task.operationId,
        fingerprint: "legacy",
        claimedAtMs: 1,
        kind: "proposals",
        releases: [],
      },
    },
  });
  await assert.rejects(
    classifyWagerSettlementRetry(task, state.repository),
    /invalid-canonical-wager/,
  );
});

for (const source of ["queue", "browser"] as const) {
  test(`a conflicting agreement published during a ${source} claim cannot redirect payment`, async () => {
    const state = createRepository({
      opponentMatch: { status: "surrendered" },
      wager: { agreed: { material: "dust", count: 2 } },
    });
    const key = { inviteId: "invite", matchId: "invite" };
    const reversed = await buildWagerClaim(
      key,
      {
        winnerUid: "guest",
        winnerProfileId: "profile-guest",
        loserUid: "host",
        loserProfileId: "profile-host",
      },
      500,
    );
    const writer = state.repository.wagerWriter;
    const claim = writer.claimSettlement.bind(writer);
    writer.claimSettlement = async (...args) => {
      await claim(key, reversed);
      return claim(...args);
    };
    if (source === "queue") {
      const result = await resumeWagerSettlement(
        {
          ...key,
          kind: "wager-settlement",
          operationId: reversed.operationId,
          resolution: hostWinResolution,
        },
        state.repository,
      );
      assert.equal(result, "stale");
    } else {
      assert.deepEqual(
        await resolveWagerOutcome(identity, key, state.repository),
        {
          ok: false,
          reason: "manual-review-required",
        },
      );
    }
    assert.equal(state.transferCalls, 0);
    assert.equal(state.marker, false);
  });
}

test("a queued wager retries when an older room echoes the settlement request without recovering the match", async (t) => {
  const state = createRepository({
    opponentMatch: { status: "surrendered" },
    wager: { agreed: { material: "dust", count: 2 } },
  });
  const { repository } = state;
  const read = repository.readMatchPair;
  t.mock.method(env.INVITE_REACTIONS, "getByName", () => ({
    async readCanonicalMatchPair(input: MatchStatePairRequest) {
      return {
        ok: true,
        value: { ...(await read(input)), ...input, revision: 2 },
      };
    },
  }));
  repository.readMatchPair = createMatchStateSource(env).readMatchPair;
  const ack = t.mock.fn();
  const retry = t.mock.fn();
  const error = t.mock.fn();
  await handleWagerSettlementQueueMessage(
    {
      id: "rolling-upgrade",
      timestamp: new Date(0),
      body: {
        kind: "wager-settlement",
        inviteId: "invite",
        matchId: "invite",
        operationId: operationId("wager-settlement", "invite", "invite"),
        resolution: hostWinResolution,
      },
      attempts: 1,
      ack,
      retry,
    },
    env,
    {
      createGameplay: () => repository,
      createWagerReservations: () =>
        createTestWagerReservationRuntime(repository),
      profileMutationsEnabled: async () => true,
      logger: { error, info() {} },
    },
  );
  assert.equal(ack.mock.callCount(), 0);
  assert.equal(retry.mock.callCount(), 1);
  assert.match(error.mock.calls[0]!.arguments[0], /match-state-unavailable/);
  assert.equal(state.wager?.settlement, null);
  assert.equal(state.transferCalls, 0);
});

test("recovers before the claim and settles once after a lost Queue acknowledgement", async () => {
  const state = createRepository({
    opponentMatch: { status: "surrendered" },
    wager: { agreed: { material: "dust", count: 2 } },
  });
  const tasks: WagerSettlementRetryTask[] = [];
  const transact = state.repository.transactState;
  state.repository.transactState = async (path, updater, signal) => {
    if (path === "invites/invite/wagers/invite") {
      throw new Error("claim-unavailable");
    }
    return transact(path, updater, signal);
  };

  await assert.rejects(() =>
    resolveWagerOutcome(
      identity,
      { inviteId: "invite", matchId: "invite" },
      state.repository,
      {
        now: () => 500,
        resolveResult: () => "win",
        scheduleRetry: async (task) => {
          tasks.push(task);
        },
      },
    ),
  );
  assert.equal(tasks.length, 1);
  assert.deepEqual(tasks[0]!.resolution, hostWinResolution);
  assert.equal(state.wager?.settlement, null);

  state.repository.transactState = transact;
  assert.equal(
    await classifyWagerSettlementRetry(tasks[0]!, state.repository),
    "unclaimed",
  );
  const retries: QueueRetryOptions[] = [];
  let acknowledgements = 0;
  for (const attempts of [1, 2]) {
    await handleWagerSettlementQueueMessage(
      {
        id: "wager-settlement-retry",
        timestamp: new Date(0),
        body: structuredClone(tasks[0]),
        attempts,
        ack: () => {
          if (attempts === 1) throw new Error("acknowledgement-lost");
          acknowledgements += 1;
        },
        retry: (options) => retries.push(options || {}),
      },
      env,
      {
        createGameplay: () => state.repository,
        createWagerReservations: () =>
          createTestWagerReservationRuntime(state.repository),
        logger: { error() {}, info() {} },
        now: () => 600,
        profileMutationsEnabled: async () => true,
      },
    );
  }
  assert.equal(acknowledgements, 1);
  assert.deepEqual(retries, [{ delaySeconds: 1 }]);
  assert.equal(state.appliedTransfers, 1);
  assert.equal(state.transferCalls, 1);
  assert.equal(state.marker, true);
});

test("the queue defers a completed wager only while its legacy hold needs repair", async () => {
  const state = createRepository({
    wager: { agreed: { material: "dust", count: 2 } },
  });
  const { repository } = state;
  const key = { inviteId: "invite", matchId: "invite" };
  const tasks: WagerSettlementRetryTask[] = [];
  await resolveWagerOutcome(identity, key, repository, {
    now: () => 500,
    resolveResult: () => "win",
    scheduleRetry: async (task) => {
      tasks.push(task);
    },
  });
  const task = tasks[0]!;
  const settled = structuredClone(state.wager);
  const paid = structuredClone(state.mining);
  const released = structuredClone(state.frozen);
  const operationId = await createWagerReservationOperationId(
    "accept",
    key.inviteId,
    key.matchId,
    "host",
  );
  (released.host.operations as Record<string, unknown>)[operationId] = {
    schemaVersion: 1,
    status: "consumed",
  };
  const hold = await reserveAcceptedMaterialsOnce(
    repository,
    "host",
    operationId,
    "dust",
    2,
    null,
    snapshot(10).materials,
    () => 200,
    new AbortController().signal,
  );
  assert.equal(hold.acceptedCount, 2);
  const stranded = structuredClone(state.frozen);
  const run = async (control: "active" | "frozen" | "unavailable") => {
    const events: string[] = [];
    await handleWagerSettlementQueueMessage(
      {
        id: "repair-held-materials",
        timestamp: new Date(0),
        body: task,
        attempts: 1,
        ack: () => {
          events.push("ack");
        },
        retry: () => {
          events.push("retry");
        },
      },
      {
        ...env,
        WAGER_SETTLEMENT_QUEUE: {
          ...env.WAGER_SETTLEMENT_QUEUE,
          async send(body, options) {
            assert.deepEqual((body as { payload: unknown }).payload, task);
            assert.equal(
              options?.delaySeconds,
              WAGER_SETTLEMENT_RETRY_DELAY_SECONDS,
            );
            events.push("deferred");
            return {
              metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
            };
          },
        },
      },
      {
        createGameplay: () => repository,
        createWagerReservations: () =>
          createTestWagerReservationRuntime(repository),
        logger: { error() {}, info() {} },
        profileMutationsEnabled: async () => {
          if (control === "unavailable")
            throw new Error("profile-control-unavailable");
          return control === "active";
        },
      },
    );
    return events;
  };
  for (const control of ["frozen", "unavailable"] as const) {
    assert.deepEqual(await run(control), ["deferred", "ack"]);
    assert.deepEqual(state.frozen, stranded);
  }
  assert.deepEqual(await run("active"), ["ack"]);
  assert.deepEqual(state.frozen, released);
  assert.deepEqual(await run("frozen"), ["ack"]);
  assert.deepEqual(await run("active"), ["ack"]);
  assert.deepEqual(state.frozen, released);
  assert.deepEqual(state.wager, settled);
  assert.deepEqual(state.mining, paid);
  assert.equal(state.transferCalls, 1);
});

test("stops HTTP settlement when writes freeze at the claim boundary", async () => {
  const state = createRepository({
    wager: { agreed: { material: "dust", count: 2 } },
  });
  const tasks: WagerSettlementRetryTask[] = [];
  let checks = 0;
  await assert.rejects(
    resolveWagerOutcome(
      identity,
      { inviteId: "invite", matchId: "invite" },
      state.repository,
      {
        assertMutationAllowed: async () => {
          checks += 1;
          if (checks === 2) throw new Error("profile-writes-disabled");
        },
        now: () => 500,
        resolveResult: () => "win",
        scheduleRetry: async (task) => {
          tasks.push(task);
        },
      },
    ),
    /profile-writes-disabled/,
  );
  assert.equal(checks, 2);
  assert.equal(tasks.length, 1);
  assert.equal(state.wager?.settlement, null);
  assert.equal(state.transferCalls, 0);
  assert.equal(state.marker, false);
});

test("stops queued settlement when writes freeze before completion", async () => {
  const state = createRepository({
    failFrozenOnce: true,
    wager: { agreed: { material: "dust", count: 2 } },
  });
  await assert.rejects(() =>
    resolveWagerOutcome(
      identity,
      { inviteId: "invite", matchId: "invite" },
      state.repository,
      { now: () => 500, resolveResult: () => "win" },
    ),
  );
  const settlement = state.wager?.settlement as Record<string, unknown>;
  const task: WagerSettlementRetryTask = {
    kind: "wager-settlement",
    inviteId: "invite",
    matchId: "invite",
    operationId: String(settlement.operationId),
  };
  const transferCalls = state.transferCalls;
  await assert.rejects(
    resumeWagerSettlement(
      task,
      state.repository,
      () => 600,
      async () => {
        throw new Error("profile-writes-disabled");
      },
    ),
    /profile-writes-disabled/,
  );
  assert.equal(state.transferCalls, transferCalls);
  assert.equal(settlement.state, "pending");
  assert.equal(state.marker, false);
});

test("autonomously cancels an unclaimed underfunded wager", async () => {
  const state = createRepository({
    opponentMatch: { status: "surrendered" },
    mining: {
      "profile-host": snapshot(10),
      "profile-guest": snapshot(1),
    },
    wager: { agreed: { material: "dust", count: 2 } },
  });
  const task: WagerSettlementRetryTask = {
    kind: "wager-settlement",
    inviteId: "invite",
    matchId: "invite",
    operationId: operationId("wager-settlement", "invite", "invite"),
    resolution: hostWinResolution,
  };

  assert.equal(
    await resumeWagerSettlement(task, state.repository, () => 500),
    "completed",
  );
  assert.equal(state.appliedTransfers, 0);
  assert.equal(state.transferOutcome, "insufficient-materials");
  assert.equal(
    (state.wager?.settlement as Record<string, unknown>).failureReason,
    WAGER_SETTLEMENT_INSUFFICIENT_MATERIALS_REASON,
  );
  assert.equal(state.marker, true);
});

test("resumes insufficient-material cleanup from the durable outcome", async () => {
  const state = createRepository({
    failPatchOnce: true,
    mining: {
      "profile-host": snapshot(10),
      "profile-guest": snapshot(1),
    },
    wager: { agreed: { material: "dust", count: 2 } },
  });
  const before = structuredClone(state.frozen);
  await assert.rejects(
    resolveWagerOutcome(
      identity,
      { inviteId: "invite", matchId: "invite" },
      state.repository,
      { now: () => 500, resolveResult: () => "win" },
    ),
    /patch-failed/,
  );
  assert.deepEqual(state.frozen, before);
  assert.equal(state.transferOutcome, "insufficient-materials");
  const settlement = state.wager?.settlement as Record<string, unknown>;
  assert.equal(settlement.state, "pending");
  assert.equal(settlement.failureReason, null);
  const task = {
    kind: "wager-settlement" as const,
    inviteId: "invite",
    matchId: "invite",
    operationId: String(settlement.operationId),
  };

  assert.equal(
    await resumeWagerSettlement(task, state.repository, () => 600),
    "completed",
  );
  assert.equal(state.transferCalls, 2);
  assert.equal(state.appliedTransfers, 0);
  assert.equal(state.transferOutcome, "insufficient-materials");
  assert.equal((state.frozen.host.frozen as Record<string, number>).dust, 0);
  assert.equal((state.frozen.guest.frozen as Record<string, number>).dust, 0);
  assert.equal(state.marker, true);
});

test("treats ambiguous insufficient-material finalization as completed", async () => {
  const state = createRepository({
    failPatchAfterCommitOnce: true,
    mining: {
      "profile-host": snapshot(10),
      "profile-guest": snapshot(1),
    },
    wager: { agreed: { material: "dust", count: 2 } },
  });
  await assert.rejects(() =>
    resolveWagerOutcome(
      identity,
      { inviteId: "invite", matchId: "invite" },
      state.repository,
      { now: () => 500, resolveResult: () => "win" },
    ),
  );
  const settlement = state.wager?.settlement as Record<string, unknown>;
  const task = {
    kind: "wager-settlement" as const,
    inviteId: "invite",
    matchId: "invite",
    operationId: String(settlement.operationId),
  };
  assert.equal(
    await classifyWagerSettlementRetry(task, state.repository),
    "completed",
  );
  assert.equal(
    await resumeWagerSettlement(task, state.repository, () => 600),
    "completed",
  );
  assert.equal(state.transferCalls, 1);
  assert.equal(state.appliedTransfers, 0);
});

test("resumes a pending settlement without a browser session", async () => {
  const state = createRepository({
    failFrozenOnce: true,
    wager: { agreed: { material: "dust", count: 2 } },
  });
  await assert.rejects(() =>
    resolveWagerOutcome(
      identity,
      { inviteId: "invite", matchId: "invite" },
      state.repository,
      { now: () => 500, resolveResult: () => "win" },
    ),
  );
  const operationId = String(
    (state.wager?.settlement as Record<string, unknown>).operationId,
  );
  const task = {
    kind: "wager-settlement" as const,
    inviteId: "invite",
    matchId: "invite",
    operationId,
  };
  const transferCalls = state.transferCalls;
  assert.equal(
    await classifyWagerSettlementRetry(task, state.repository),
    "pending",
  );
  assert.equal(state.transferCalls, transferCalls);
  assert.equal(
    await resumeWagerSettlement(task, state.repository, () => 600),
    "completed",
  );
  assert.equal(
    await classifyWagerSettlementRetry(task, state.repository),
    "completed",
  );
  assert.equal(
    await classifyWagerSettlementRetry(
      { ...task, operationId: "b".repeat(64) },
      state.repository,
    ),
    "stale",
  );
  assert.equal(state.appliedTransfers, 1);
  assert.equal(state.marker, true);
});

test("releases proposal-only reservations", async () => {
  const state = createRepository({
    wager: {
      proposals: {
        host: { material: "dust", count: 2 },
        guest: { material: "slime", count: 1 },
      },
    },
  });
  await resolveWagerOutcome(
    identity,
    { inviteId: "invite", matchId: "invite" },
    state.repository,
    { now: () => 500, resolveResult: () => "win" },
  );
  assert.equal((state.frozen.host.frozen as Record<string, number>).dust, 0);
  assert.equal((state.frozen.guest.frozen as Record<string, number>).slime, 0);
  assert.equal(state.marker, true);
});

test("proposal settlement consumes reservation lineage exactly once", async () => {
  const state = createRepository({ wager: {} });
  state.frozen.host = { frozen: emptyMaterials() };
  state.repository.getMiningMaterials = async () => ({
    ...emptyMaterials(),
    dust: 10,
  });

  assert.deepEqual(
    await sendWagerProposal(
      { uid: "host" },
      {
        inviteId: "invite",
        matchId: "invite",
        material: "dust",
        count: 2,
      },
      state.repository,
    ),
    { ok: true, count: 2 },
  );
  assert.equal((state.frozen.host.frozen as Record<string, number>).dust, 2);

  await resolveWagerOutcome(
    identity,
    { inviteId: "invite", matchId: "invite" },
    state.repository,
    { now: () => 500, resolveResult: () => "win" },
  );
  assert.equal((state.frozen.host.frozen as Record<string, number>).dust, 0);

  state.repository.readProfileOwnershipSnapshot = async (query) =>
    ownershipSnapshot(query, async () => "shared-profile");
  assert.deepEqual(
    await sendWagerProposal(
      { uid: "host" },
      {
        inviteId: "invite",
        matchId: "invite",
        material: "dust",
        count: 2,
      },
      state.repository,
    ),
    { ok: false, reason: "proposal-unavailable" },
  );
  assert.equal((state.frozen.host.frozen as Record<string, number>).dust, 0);
});

test("agreed settlement tombstones reservation lineage against late replay", async () => {
  const state = createRepository({ wager: {} });
  state.frozen.host = { frozen: emptyMaterials() };
  state.frozen.guest = { frozen: emptyMaterials() };
  state.repository.getMiningMaterials = async () => ({
    ...emptyMaterials(),
    dust: 10,
  });
  const input = {
    inviteId: "invite",
    matchId: "invite",
    material: "dust" as const,
    count: 2,
  };

  assert.deepEqual(
    await sendWagerProposal({ uid: "guest" }, input, state.repository),
    { ok: true, count: 2 },
  );
  const agreed = await sendWagerProposal(
    { uid: "host" },
    input,
    state.repository,
  );
  assert.equal(agreed.ok, true);
  assert.equal("agreed" in agreed ? agreed.agreed?.count : null, 2);
  await resolveWagerOutcome(
    identity,
    { inviteId: "invite", matchId: "invite" },
    state.repository,
    { now: () => 500, resolveResult: () => "win" },
  );
  assert.equal((state.frozen.host.frozen as Record<string, number>).dust, 0);
  assert.equal((state.frozen.guest.frozen as Record<string, number>).dust, 0);

  assert.equal(
    (await sendWagerProposal({ uid: "host" }, input, state.repository)).ok,
    true,
  );
  assert.equal((state.frozen.host.frozen as Record<string, number>).dust, 0);
});

test("proposal settlement consumes a hidden accept reservation", async () => {
  const state = createRepository({ wager: {} });
  state.frozen.host = { frozen: emptyMaterials() };
  state.frozen.guest = { frozen: emptyMaterials() };
  state.repository.getMiningMaterials = async () => ({
    ...emptyMaterials(),
    dust: 10,
  });

  assert.deepEqual(
    await sendWagerProposal(
      { uid: "guest" },
      {
        inviteId: "invite",
        matchId: "invite",
        material: "dust",
        count: 2,
      },
      state.repository,
    ),
    { ok: true, count: 2 },
  );

  const acceptId = await createWagerReservationOperationId(
    "accept",
    "invite",
    "invite",
    "host",
  );
  const hold = await reserveAcceptedMaterialsOnce(
    state.repository,
    "host",
    acceptId,
    "dust",
    2,
    null,
    { ...emptyMaterials(), dust: 10 },
    () => 300,
    new AbortController().signal,
  );
  assert.equal(hold.acceptedCount, 2);
  assert.equal((state.frozen.host.frozen as Record<string, number>).dust, 2);

  await resolveWagerOutcome(
    identity,
    { inviteId: "invite", matchId: "invite" },
    state.repository,
    { now: () => 500, resolveResult: () => "win" },
  );
  assert.equal((state.frozen.host.frozen as Record<string, number>).dust, 0);
  assert.equal((state.frozen.guest.frozen as Record<string, number>).dust, 0);
  assert.deepEqual(
    await acceptWagerProposal(
      { uid: "host" },
      { inviteId: "invite", matchId: "invite" },
      state.repository,
    ),
    { ok: false, reason: "proposal-missing" },
  );
  assert.equal((state.frozen.host.frozen as Record<string, number>).dust, 0);
});

test("settles equal modern proposals with a no-op accept reservation", async () => {
  const state = createRepository({
    wager: {
      proposals: {
        host: { material: "dust", count: 2, createdAt: 1 },
        guest: { material: "dust", count: 2, createdAt: 2 },
      },
    },
    playerMatch: {},
    opponentMatch: {},
  });
  state.repository.getMiningMaterials = async () => ({
    ...emptyMaterials(),
    dust: 10,
  });

  assert.deepEqual(
    await acceptWagerProposal(
      { uid: "host" },
      { inviteId: "invite", matchId: "invite" },
      state.repository,
    ),
    { ok: true, count: 2 },
  );
  const agreementOperation = state.wager?.agreementOperation as Record<
    string,
    unknown
  >;
  assert.equal(agreementOperation.reservationLineageReady, true);
  assert.equal(
    Object.hasOwn(agreementOperation, "reservationAdjustments"),
    true,
  );
  const reservationOperationId = await createWagerReservationOperationId(
    "accept",
    "invite",
    "invite",
    "host",
  );
  const operations = state.frozen.host.operations as Record<
    string,
    Record<string, unknown>
  >;
  assert.deepEqual(
    (operations[reservationOperationId]!.operation as Record<string, unknown>)
      .deltas,
    {},
  );

  await resolveWagerOutcome(
    identity,
    { inviteId: "invite", matchId: "invite" },
    state.repository,
    { now: () => 500, resolveResult: () => "win" },
  );

  assert.equal((state.frozen.host.frozen as Record<string, number>).dust, 0);
  assert.equal((state.frozen.guest.frozen as Record<string, number>).dust, 0);
  assert.deepEqual(
    (state.frozen.host.operations as Record<string, unknown>)[
      reservationOperationId
    ],
    { schemaVersion: 1, status: "consumed" },
  );
  assert.equal(
    (state.wager?.settlement as Record<string, unknown>).state,
    "completed",
  );
  assert.equal(state.appliedTransfers, 1);
  assert.equal(state.marker, true);

  await resolveWagerOutcome(
    identity,
    { inviteId: "invite", matchId: "invite" },
    state.repository,
    { now: () => 600, resolveResult: () => "win" },
  );
  assert.equal(state.appliedTransfers, 1);
});

test("rejects proposals without modern operation lineage", async () => {
  const state = createRepository({
    modernizeWager: false,
    wager: {
      proposals: {
        guest: { material: "dust", count: 3, createdAt: 1 },
      },
    },
  });
  await assert.rejects(
    acceptWagerProposal(
      { uid: "host" },
      { inviteId: "invite", matchId: "invite" },
      state.repository,
    ),
    /invalid-canonical-wager/,
  );
  assert.equal(state.transferCalls, 0);
});

test("rejects omitted agreement adjustments when either reservation is larger", async () => {
  for (const [proposerCount, accepterCount] of [
    [3, 2],
    [2, 3],
  ] as const) {
    const state = createRepository({ wager: {} });
    state.frozen.host = { frozen: emptyMaterials() };
    state.frozen.guest = { frozen: emptyMaterials() };
    state.repository.getMiningMaterials = async () => ({
      ...emptyMaterials(),
      dust: 10,
    });
    assert.equal(
      (
        await sendWagerProposal(
          { uid: "guest" },
          {
            inviteId: "invite",
            matchId: "invite",
            material: "dust",
            count: proposerCount,
          },
          state.repository,
        )
      ).ok,
      true,
    );
    const agree = () =>
      sendWagerProposal(
        { uid: "host" },
        {
          inviteId: "invite",
          matchId: "invite",
          material: "dust",
          count: accepterCount,
        },
        state.repository,
      );
    assert.equal((await agree()).ok, true);
    const operation = state.wager?.agreementOperation as Record<
      string,
      unknown
    >;
    assert.equal(operation.reservationLineageReady, true);
    assert.ok(
      Array.isArray(operation.reservationAdjustments) &&
        operation.reservationAdjustments.length > 0,
    );
    delete operation.reservationAdjustments;
    await assert.rejects(agree(), /invalid-canonical-wager/);
    assert.equal(state.transferCalls, 0);
  }
});

test("marks equal send agreement lineage ready atomically", async () => {
  const state = createRepository({ wager: {} });
  state.frozen.host = { frozen: emptyMaterials() };
  state.frozen.guest = { frozen: emptyMaterials() };
  state.repository.getMiningMaterials = async () => ({
    ...emptyMaterials(),
    dust: 10,
  });
  assert.equal(
    (
      await sendWagerProposal(
        { uid: "guest" },
        {
          inviteId: "invite",
          matchId: "invite",
          material: "dust",
          count: 2,
        },
        state.repository,
      )
    ).ok,
    true,
  );
  const agreement = await sendWagerProposal(
    { uid: "host" },
    {
      inviteId: "invite",
      matchId: "invite",
      material: "dust",
      count: 2,
    },
    state.repository,
  );
  assert.equal(agreement.ok, true);
  const agreementOperation = state.wager?.agreementOperation as Record<
    string,
    unknown
  >;
  assert.equal(agreementOperation.reservationLineageReady, true);
  assert.equal(
    Object.hasOwn(agreementOperation, "reservationAdjustments"),
    true,
  );
});

test("accepts concurrent lineage completion after reservations are consumed", async () => {
  const state = createRepository({ wager: {} });
  state.frozen.host = { frozen: emptyMaterials() };
  state.frozen.guest = { frozen: emptyMaterials() };
  state.repository.getMiningMaterials = async () => ({
    ...emptyMaterials(),
    dust: 10,
  });
  assert.equal(
    (
      await sendWagerProposal(
        { uid: "guest" },
        {
          inviteId: "invite",
          matchId: "invite",
          material: "dust",
          count: 3,
        },
        state.repository,
      )
    ).ok,
    true,
  );
  assert.equal(
    (
      await sendWagerProposal(
        { uid: "host" },
        {
          inviteId: "invite",
          matchId: "invite",
          material: "dust",
          count: 2,
        },
        state.repository,
      )
    ).ok,
    true,
  );
  const agreementOperation = state.wager?.agreementOperation as Record<
    string,
    unknown
  >;
  agreementOperation.reservationLineageReady = false;
  const proposerReservationOperationId =
    await createWagerReservationOperationId(
      "send",
      "invite",
      "invite",
      "guest",
    );
  const read = state.repository.readState;
  let completedElsewhere = false;
  let wagerReads = 0;
  state.repository.readState = async (path, query, signal) => {
    if (path === "invites/invite/wagers/invite") wagerReads += 1;
    if (path === "reservations/guest" && !completedElsewhere) {
      completedElsewhere = true;
      agreementOperation.reservationLineageReady = true;
      const operations = state.frozen.guest.operations as Record<
        string,
        unknown
      >;
      operations[proposerReservationOperationId] = {
        schemaVersion: 1,
        status: "consumed",
      };
    }
    return read(path, query, signal);
  };

  await ensureWagerAgreementLineageReady(
    state.repository,
    { inviteId: "invite", matchId: "invite" },
    () => 2,
  );

  assert.equal(completedElsewhere, true);
  assert.equal(agreementOperation.reservationLineageReady, true);
  assert.equal(wagerReads, 2);
});

test("rejects concurrent ready lineage after settlement clears agreement", async () => {
  const state = createRepository({ wager: {} });
  state.frozen.host = { frozen: emptyMaterials() };
  state.frozen.guest = { frozen: emptyMaterials() };
  state.repository.getMiningMaterials = async () => ({
    ...emptyMaterials(),
    dust: 10,
  });
  assert.equal(
    (
      await sendWagerProposal(
        { uid: "guest" },
        {
          inviteId: "invite",
          matchId: "invite",
          material: "dust",
          count: 3,
        },
        state.repository,
      )
    ).ok,
    true,
  );
  assert.equal(
    (
      await sendWagerProposal(
        { uid: "host" },
        {
          inviteId: "invite",
          matchId: "invite",
          material: "dust",
          count: 2,
        },
        state.repository,
      )
    ).ok,
    true,
  );
  const agreementOperation = state.wager?.agreementOperation as Record<
    string,
    unknown
  >;
  agreementOperation.reservationLineageReady = false;
  const proposerReservationOperationId =
    await createWagerReservationOperationId(
      "send",
      "invite",
      "invite",
      "guest",
    );
  const read = state.repository.readState;
  let completedElsewhere = false;
  state.repository.readState = async (path, query, signal) => {
    if (path === "reservations/guest" && !completedElsewhere) {
      completedElsewhere = true;
      agreementOperation.reservationLineageReady = true;
      state.wager!.agreed = null;
      const operations = state.frozen.guest.operations as Record<
        string,
        unknown
      >;
      operations[proposerReservationOperationId] = {
        schemaVersion: 1,
        status: "consumed",
      };
    }
    return read(path, query, signal);
  };

  await assert.rejects(
    ensureWagerAgreementLineageReady(
      state.repository,
      { inviteId: "invite", matchId: "invite" },
      () => 2,
    ),
    /wager-agreement-lineage-unavailable|invalid-canonical-wager/,
  );

  assert.equal(completedElsewhere, true);
  assert.equal(agreementOperation.reservationLineageReady, true);
  assert.equal(state.wager?.agreed, null);
});

test("rejects ready-false agreement without a nonempty adjustment list", async () => {
  for (const reservationAdjustments of [undefined, []]) {
    const state = createRepository({
      wager: {
        agreementOperation: {
          id: "a".repeat(64),
          reservationLineageVersion: 1,
          reservationLineageReady: false,
          ...(reservationAdjustments === undefined
            ? {}
            : { reservationAdjustments }),
        },
      },
    });

    await assert.rejects(
      ensureWagerAgreementLineageReady(
        state.repository,
        { inviteId: "invite", matchId: "invite" },
        () => 2,
      ),
      /wager-agreement-lineage-unavailable|invalid-canonical-wager/,
    );
  }
});

test("returns immediately for already-ready agreement lineage", async () => {
  const state = createRepository({ wager: agreedWagerFixture() });
  const read = state.repository.readState;
  const reads: string[] = [];
  state.repository.readState = async (path, query, signal) => {
    reads.push(path);
    return read(path, query, signal);
  };

  await ensureWagerAgreementLineageReady(
    state.repository,
    { inviteId: "invite", matchId: "invite" },
    () => 2,
  );
  assert.deepEqual(reads, ["invites/invite/wagers/invite"]);
});

test("accepts an actually empty no-op reservation delta record", async () => {
  const state = createRepository();
  state.frozen.host = {
    frozen: { ...emptyMaterials(), dust: 2 },
    operations: {
      operation: {
        schemaVersion: 1,
        status: "active",
        operation: {
          kind: "accept-reserve",
          material: "dust",
          requestedCount: 2,
          ownMaterial: "dust",
          ownCount: 2,
          appliedAtMs: 1,
          count: 2,
          deltas: {},
          fingerprint: JSON.stringify([
            "accept-reserve",
            "dust:dust",
            2,
            2,
            0,
            0,
            0,
            0,
          ]),
        },
      },
    },
  };

  assert.equal(
    await consumeWagerReservationOperation(
      state.repository,
      "host",
      "operation",
      true,
    ),
    "released",
  );
  assert.equal((state.frozen.host.frozen as Record<string, number>).dust, 2);
  assert.deepEqual(
    (state.frozen.host.operations as Record<string, unknown>).operation,
    { schemaVersion: 1, status: "consumed" },
  );
});

test("rejects malformed or populated deltas on a no-op reservation", async () => {
  for (const deltas of [
    [],
    "invalid",
    new Date(0),
    { unknown: 1 },
    { dust: 1 },
    { dust: 0 },
  ]) {
    const state = createRepository();
    state.frozen.host = {
      frozen: { ...emptyMaterials(), dust: 2 },
      operations: {
        operation: {
          schemaVersion: 1,
          status: "active",
          operation: {
            kind: "accept-reserve",
            material: "dust",
            requestedCount: 2,
            ownMaterial: "dust",
            ownCount: 2,
            appliedAtMs: 1,
            count: 2,
            deltas,
            fingerprint: JSON.stringify([
              "accept-reserve",
              "dust:dust",
              2,
              2,
              0,
              0,
              0,
              0,
            ]),
          },
        },
      },
    };

    await assert.rejects(
      consumeWagerReservationOperation(
        state.repository,
        "host",
        "operation",
        true,
      ),
      /wager-operation-unavailable/,
    );
    assert.equal((state.frozen.host.frozen as Record<string, number>).dust, 2);
    assert.ok(
      (state.frozen.host.operations as Record<string, unknown>).operation,
    );
  }
});

test("rejects a no-delta send reservation", async () => {
  const state = createRepository();
  state.frozen.host = {
    frozen: { ...emptyMaterials(), dust: 2 },
    operations: {
      operation: {
        schemaVersion: 1,
        status: "active",
        operation: {
          kind: "send-reserve",
          material: "dust",
          requestedCount: 2,
          appliedAtMs: 1,
          count: 2,
          fingerprint: JSON.stringify([
            "send-reserve",
            "dust",
            2,
            0,
            0,
            0,
            0,
            0,
          ]),
        },
      },
    },
  };

  await assert.rejects(
    consumeWagerReservationOperation(
      state.repository,
      "host",
      "operation",
      true,
    ),
    /wager-operation-unavailable/,
  );
  assert.equal((state.frozen.host.frozen as Record<string, number>).dust, 2);
  assert.ok(
    (state.frozen.host.operations as Record<string, unknown>).operation,
  );
});

test("does not tombstone a primitive mining record", async () => {
  const state = createRepository();
  state.frozen.host = "corrupt" as unknown as Record<string, unknown>;
  await assert.rejects(
    consumeWagerReservationOperation(
      state.repository,
      "host",
      "operation",
      true,
    ),
    /wager-operation-unavailable/,
  );
  assert.equal(state.frozen.host, "corrupt");
});

test("rejects a malformed no-delta accept reservation", async () => {
  const state = createRepository();
  state.frozen.host = {
    frozen: { ...emptyMaterials(), dust: 2, slime: 2 },
    operations: {
      operation: {
        schemaVersion: 1,
        status: "active",
        operation: {
          kind: "accept-reserve",
          material: "dust",
          requestedCount: 2,
          ownMaterial: "slime",
          ownCount: 2,
          appliedAtMs: 1,
          count: 2,
          fingerprint: JSON.stringify([
            "accept-reserve",
            "dust:slime",
            2,
            0,
            2,
            0,
            0,
            0,
          ]),
        },
      },
    },
  };

  await assert.rejects(
    consumeWagerReservationOperation(
      state.repository,
      "host",
      "operation",
      true,
    ),
    /wager-operation-unavailable/,
  );
  assert.deepEqual(state.frozen.host.frozen, {
    ...emptyMaterials(),
    dust: 2,
    slime: 2,
  });
  assert.ok(
    (state.frozen.host.operations as Record<string, unknown>).operation,
  );
});

async function assertWagerOperationRejected(
  operation: Record<string, unknown>,
): Promise<void> {
  const state = createRepository();
  state.frozen.host = {
    frozen: { ...emptyMaterials(), dust: 4, slime: 4, gum: 4 },
    operations: { operation },
  };
  const before = structuredClone(state.frozen.host);
  await assert.rejects(
    consumeWagerReservationOperation(
      state.repository,
      "host",
      "operation",
      true,
    ),
    /wager-operation-unavailable/,
  );
  assert.deepEqual(state.frozen.host, before);
}

test("rejects nonempty send deltas that do not match the fingerprint", async () => {
  const fingerprint = JSON.stringify([
    "send-reserve",
    "dust",
    2,
    0,
    0,
    0,
    0,
    0,
  ]);
  for (const deltas of [
    { slime: 2 },
    { dust: 1 },
    { dust: 2, slime: 1 },
    { dust: 2, slime: 0 },
  ]) {
    await assertWagerOperationRejected({
      appliedAtMs: 1,
      count: 2,
      deltas,
      fingerprint,
    });
  }
});

test("rejects non-noop accept deltas that do not match the fingerprint", async () => {
  const fingerprint = JSON.stringify([
    "accept-reserve",
    "dust:slime",
    2,
    0,
    2,
    0,
    0,
    0,
  ]);
  for (const deltas of [
    { dust: 2 },
    { dust: 2, slime: -1 },
    { dust: 2, gum: -2 },
    { dust: 2, slime: -2, gum: 1 },
    { dust: 2, slime: -2, gum: 0 },
  ]) {
    await assertWagerOperationRejected({
      appliedAtMs: 1,
      count: 2,
      deltas,
      fingerprint,
    });
  }
});

test("rejects lineage adjustment deltas that do not match the fingerprint", async () => {
  const cases = [
    ["accept-proposer-adjustment", { dust: -2 }],
    ["send-proposer-adjustment", { slime: -1 }],
    ["send-self-adjustment", { dust: -1, slime: 0 }],
  ] as const;
  for (const [kind, deltas] of cases) {
    await assertWagerOperationRejected({
      schemaVersion: 1,
      status: "active",
      operation: {
        kind: kind,
        appliedAtMs: 1,
        deltas,
        fingerprint: JSON.stringify([kind, "", 0, -1, 0, 0, 0, 0]),
      },
    });
  }
});

test("resumes an empty proposal settlement with explicit canonical empty fields", async () => {
  const state = createRepository({
    failPatchOnce: true,
    wager: {
      proposalRemovalOperations: {
        ["a".repeat(64)]: {
          proposalOperationId: "b".repeat(64),
          reservationOperationId: "c".repeat(64),
        },
      },
    },
  });
  await assert.rejects(() =>
    resolveWagerOutcome(
      identity,
      { inviteId: "invite", matchId: "invite" },
      state.repository,
      { now: () => 500, resolveResult: () => "win" },
    ),
  );
  const pending = state.wager?.settlement as Record<string, unknown>;
  assert.equal(pending.completedAtMs, null);
  assert.equal(Array.isArray(pending.releases), true);
  await resolveWagerOutcome(
    identity,
    { inviteId: "invite", matchId: "invite" },
    state.repository,
    { now: () => 600, resolveResult: () => "win" },
  );
  assert.equal(state.marker, true);
});

test("claims the live agreement instead of a stale proposal snapshot", async () => {
  const state = createRepository({
    wager: { proposals: { host: { material: "dust", count: 2 } } },
  });
  const transact = state.repository.transactState;
  state.repository.transactState = async (path, updater, signal) => {
    if (path === "invites/invite/wagers/invite") {
      state.wager = { agreed: { material: "dust", count: 2 } };
      modernizeWagerState(state);
      state.wager = wagerRecordFixture(state.wager) as Record<string, unknown>;
    }
    return transact(path, updater, signal);
  };
  await resolveWagerOutcome(
    identity,
    { inviteId: "invite", matchId: "invite" },
    state.repository,
    { now: () => 500, resolveResult: () => "win" },
  );
  assert.equal(state.appliedTransfers, 1);
  assert.equal(state.marker, true);
});

function context(): Pick<ExecutionContext, "waitUntil"> {
  return { waitUntil() {} };
}

function request(body: unknown): Request {
  return new Request("https://api.mons.link/wagers/outcomes/resolve", {
    method: "POST",
    headers: {
      Origin: "https://mons.link",
      "Content-Type": "application/json",
      [WAGER_STORAGE_VERSION_HEADER]: WAGER_STORAGE_VERSION,
    },
    body: JSON.stringify(body),
  });
}

test("rate limits outcome requests before repository work", async (t) => {
  for (const unavailable of [false, true]) {
    await t.test(unavailable ? "unavailable" : "denied", async () => {
      let reads = 0;
      const keys: string[] = [];
      const rateLimiter: RateLimit = {
        async limit({ key }) {
          assert.equal(this, rateLimiter);
          keys.push(key);
          if (unavailable) throw new Error("private-rate-limit-detail");
          return { success: false };
        },
      };
      const response = await handleGameplayRoute(
        request({ inviteId: "invite", matchId: "invite" }),
        { ...env, AUTH_RATE_LIMITER: rateLimiter } as Env,
        context(),
        {
          repository: {
            ...createRepository().repository,
            readInviteMetadata: async () => {
              reads += 1;
              return null;
            },
          },
          verifyIdentity: async () => identity,
        },
      );
      assert.equal(response.status, unavailable ? 503 : 429);
      assert.deepEqual(await response.json(), {
        ok: false,
        error: unavailable ? "unavailable" : "resource-exhausted",
        message: unavailable
          ? "rate-limit-unavailable"
          : "Too many wager resolution attempts.",
      });
      assert.deepEqual(keys, [`wager-resolve:${identity.uid}`]);
      assert.equal(reads, 0);
    });
  }
});

test("queues a durable retry before settling", async () => {
  const tasks: Array<{ options?: QueueSendOptions; task: unknown }> = [];
  const order: string[] = [];
  const state = createRepository({
    wager: { agreed: { material: "dust", count: 2 } },
  });
  const transact = state.repository.transactState;
  state.repository.transactState = async (...args) => {
    if (args[0] === "invites/invite/wagers/invite") order.push("claim");
    return transact(...args);
  };
  const response = await handleGameplayRoute(
    request({ inviteId: "invite", matchId: "invite" }),
    {
      ...env,
      WAGER_SETTLEMENT_QUEUE: {
        ...TELEGRAM_TEST_ENV.WAGER_SETTLEMENT_QUEUE,
        send: async (task, options) => {
          order.push("queue");
          tasks.push({ task, ...(options === undefined ? {} : { options }) });
          return {
            metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
          };
        },
      },
      TELEGRAM_DELIVERY_QUEUE: {
        ...TELEGRAM_TEST_ENV.TELEGRAM_DELIVERY_QUEUE,
        send: async () => {
          throw new Error("unexpected-telegram-queue");
        },
      },
    } as Env,
    context(),
    {
      repository: state.repository,
      verifyIdentity: async () => identity,
      wagerOutcome: { now: () => 500, resolveResult: () => "win" },
    },
  );
  assert.equal(response.status, 200);
  for (const { task } of tasks) {
    const envelope = task as {
      dataEpoch: number;
      queue: string;
      dispatchId: string;
    };
    assert.equal(envelope.dataEpoch, 1);
    assert.equal(envelope.queue, "WAGER_SETTLEMENT_QUEUE");
    assert.match(envelope.dispatchId, /^[a-f0-9-]{36}$/);
  }
  assert.deepEqual(
    tasks.map((entry) => ({
      ...entry,
      task: (entry.task as { payload: unknown }).payload,
    })),
    [
      {
        task: {
          kind: "wager-settlement",
          inviteId: "invite",
          matchId: "invite",
          operationId: String(
            (state.wager?.settlement as Record<string, unknown>).operationId,
          ),
          resolution: hostWinResolution,
        },
        options: {
          delaySeconds: WAGER_SETTLEMENT_INITIAL_RETRY_DELAY_SECONDS,
        },
      },
    ],
  );
  assert.deepEqual(order.slice(0, 2), ["queue", "claim"]);
});

test("does not claim a settlement when retry scheduling fails", async () => {
  const originalWager = { agreed: { material: "dust", count: 2 } };
  const state = createRepository({ wager: originalWager });
  const expectedWager = structuredClone(state.wager);
  let claims = 0;
  const transact = state.repository.transactState;
  state.repository.transactState = async (...args) => {
    if (args[0] === "invites/invite/wagers/invite") claims += 1;
    return transact(...args);
  };

  await assert.rejects(() =>
    resolveWagerOutcome(
      identity,
      { inviteId: "invite", matchId: "invite" },
      state.repository,
      {
        resolveResult: () => "win",
        scheduleRetry: async () => {
          throw new Error("queue-unavailable");
        },
      },
    ),
  );
  assert.equal(claims, 0);
  assert.deepEqual(state.wager, expectedWager);
});
