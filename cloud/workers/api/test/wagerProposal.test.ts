import {
  wagerRecordFixture,
  agreedWagerFixture,
  settledWagerFixture,
  pendingProposalSettlementFixture,
} from "./wagerRecordFixture.ts";
import { retainedInviteSourceFixture } from "./inviteDocumentFixture.ts";
import {
  attachMemoryWagerFrozenStore,
  readOpenWagerPair,
} from "./wagerFrozenTestUtils.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  isWagerOutcomeResolveRequest,
  isWagerOutcomeResolveResponse,
  isWagerProposalAcceptResponse,
  isWagerProposalRemovalRequest,
  isWagerProposalRemovalResponse,
  isWagerProposalSendRequest,
  isWagerProposalSendResponse,
} from "@mons/shared/wagers";
import { AuthApiFailure } from "../src/authErrors.ts";
import { decodeWager } from "../src/wagerModel.ts";
import type { RequestIdentity } from "../src/requestIdentity.ts";
import type { TestGameplayRepository as GameplayRepository } from "./wagerFrozenTestUtils.ts";
import type {
  ProfileOwnershipQuery,
  ProfileOwnershipSnapshot,
} from "../src/profileOwnership.ts";
import {
  acceptWagerProposal as acceptWagerProposalImpl,
  createWagerReservationOperationId,
  removeWagerProposal as removeWagerProposalImpl,
  resolveWagerParticipantProfiles,
  resolveWagerParticipantUids,
  sendWagerProposal as sendWagerProposalImpl,
  type WagerProposalAction,
  type WagerProposalDependencies,
} from "../src/wagerProposal.ts";
import {
  createOperationId,
  operationFingerprint,
} from "../src/wagerReservationOperations.ts";
import { createMemoryGameplayCoordinationStores } from "./gameplayCoordinationTestUtils.ts";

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

function removeWagerProposal(
  identity: Parameters<typeof removeWagerProposalImpl>[0],
  request: Parameters<typeof removeWagerProposalImpl>[1],
  action: WagerProposalAction,
  repository: GameplayRepository,
  dependencies: Partial<WagerProposalDependencies> = {},
) {
  return removeWagerProposalImpl(
    identity,
    request,
    action,
    repository,
    wagerDependencies(repository, dependencies),
  );
}

function ownershipSnapshot(
  query: ProfileOwnershipQuery,
  ownerForUid: (uid: string) => string | null = (uid) => `profile-${uid}`,
): ProfileOwnershipSnapshot {
  const loginOwnerByUid = new Map(
    query.loginUids.map((uid) => {
      const profileId = ownerForUid(uid);
      return [uid, profileId ? { profileId, revision: 1 } : null] as const;
    }),
  );
  const profileIds = new Set(
    [...loginOwnerByUid.values()].flatMap((owner) =>
      owner ? [owner.profileId] : [],
    ),
  );
  return {
    canonicalProfileIdByProfileId: new Map(),
    loginOwnerByUid,
    loginUidsByProfileId: new Map(
      [...profileIds].map((profileId) => [
        profileId,
        query.loginUids
          .filter((uid) => ownerForUid(uid) === profileId)
          .slice()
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

function repository(
  overrides: Partial<GameplayRepository> = {},
): GameplayRepository {
  const transactState =
    overrides.transactState ||
    (async () => ({ committed: false, value: null }));
  const value: Parameters<typeof attachMemoryWagerFrozenStore>[0] = {
    readMatchPair: readOpenWagerPair,
    applyWagerTransferOnce: async () => "applied",
    deleteNavigationGame: async () => "deleted",
    getNavigationGame: async () => null,
    getMiningMaterials: async () => ({
      dust: 10,
      slime: 10,
      gum: 10,
      metal: 10,
      ice: 10,
    }),
    getMiningSnapshot: async () => null,
    readState: async (path) =>
      path === "invites/invite" ? { hostId: "host", guestId: "guest" } : null,
    patchStateRoot: async () => undefined,
    readProfileOwnershipSnapshot: async (query) => ownershipSnapshot(query),
    ...overrides,
    transactState: async (path, updater, signal) => {
      assert.doesNotMatch(
        path,
        /^(?:gameplayMutationLocks|matchTimerStarts)\//,
      );
      return transactState(path, updater, signal);
    },
  };
  const readState = value.readState;
  value.readState = async (path, ...args) => {
    const stored = await readState(path, ...args);
    return /^invites\/[^/]+\/wagers\//.test(path)
      ? wagerRecordFixture(stored)
      : stored;
  };
  const transactWagerState = value.transactState;
  value.transactState = async (path, update, signal) => {
    const isWager = /^invites\/[^/]+\/wagers\//.test(path);
    const result = await transactWagerState(
      path,
      isWager ? (current) => update(wagerRecordFixture(current)) : update,
      signal,
    );
    return isWager
      ? { ...result, value: wagerRecordFixture(result.value) }
      : result;
  };
  return attachMemoryWagerFrozenStore(value);
}

test("participant checks use metadata without loading wagers or direct-owner profiles", async () => {
  let metadataReads = 0;
  const value = repository({
    readInviteMetadata: async (inviteId) => {
      metadataReads++;
      assert.equal(inviteId, "invite");
      return retainedInviteSourceFixture({
        hostId: "host",
        guestId: "guest",
      });
    },
    readState: async () => {
      throw new Error("unexpected-aggregate-read");
    },
    readProfileOwnershipSnapshot: async () => {
      throw new Error("unexpected-profile-read");
    },
  });
  for (const [uid, opponentUid] of [
    ["host", "guest"],
    ["guest", "host"],
  ] as const) {
    assert.deepEqual(
      await resolveWagerParticipantUids({ uid }, "invite", value),
      {
        playerUid: uid,
        opponentUid,
        ownership: null,
      },
    );
  }
  assert.equal(metadataReads, 2);
});

test("metadata participant checks preserve missing and invalid participant failures", async () => {
  const cases: Array<[Record<string, unknown> | null, string]> = [
    [null, "invite-not-found"],
    [{ hostId: "host" }, "missing-opponent"],

    [{ hostId: "host", guestId: null }, "missing-opponent"],
  ];
  for (const [metadata, reason] of cases) {
    const value = repository({
      readInviteMetadata: async () => retainedInviteSourceFixture(metadata),
    });
    assert.deepEqual(
      await resolveWagerParticipantUids(identity, "invite", value),
      {
        ok: false,
        reason,
      },
    );
  }
  await assert.rejects(
    resolveWagerParticipantUids(
      identity,
      "invite",
      repository({
        readInviteMetadata: async () =>
          retainedInviteSourceFixture({
            hostId: "host/unsafe",
            guestId: "guest",
          }),
      }),
    ),
    /invalid invite fixture/,
  );
});

test("linked wager participants reuse one ownership snapshot through profile resolution", async () => {
  for (const playerUid of ["host", "guest"]) {
    const opponentUid = playerUid === "host" ? "guest" : "host";
    for (const opponentPresent of [true, false]) {
      const reads: ProfileOwnershipQuery[] = [];
      const snapshots: ProfileOwnershipSnapshot[] = [];
      const value = repository({
        readProfileOwnershipSnapshot: async (query) => {
          reads.push(query);
          const snapshot = ownershipSnapshot(query, (uid) =>
            uid === "linked-login" || uid === playerUid
              ? `profile-${playerUid}`
              : opponentPresent
                ? `profile-${opponentUid}`
                : null,
          );
          snapshots.push(snapshot);
          return snapshot;
        },
      });
      const participants = await resolveWagerParticipantUids(
        { uid: "linked-login" },
        "invite",
        value,
      );
      assert.ok(!("ok" in participants));
      assert.deepEqual(participants, {
        playerUid,
        opponentUid,
        ownership: snapshots[0],
        ...(opponentPresent
          ? {
              playerProfileId: `profile-${playerUid}`,
              opponentProfileId: `profile-${opponentUid}`,
            }
          : {}),
      });
      assert.strictEqual(participants.ownership, snapshots[0]);
      const resolved = await resolveWagerParticipantProfiles(
        participants,
        value,
      );
      if (opponentPresent) assert.strictEqual(resolved, participants);
      else
        assert.deepEqual(resolved, { ok: false, reason: "profile-not-found" });
      assert.deepEqual(reads, [
        { loginUids: ["linked-login", "host", "guest"], profileIds: [] },
      ]);
    }
  }
});

test("direct wager guests retain their actor while linked shared owners prefer the host", async () => {
  const reads: ProfileOwnershipQuery[] = [];
  const value = repository({
    readProfileOwnershipSnapshot: async (query) => {
      reads.push(query);
      return ownershipSnapshot(query, () => "shared-profile");
    },
  });
  assert.deepEqual(
    await resolveWagerParticipantUids({ uid: "guest" }, "invite", value),
    { playerUid: "guest", opponentUid: "host", ownership: null },
  );
  assert.deepEqual(reads, []);
  const linked = await resolveWagerParticipantUids(
    { uid: "linked-login" },
    "invite",
    value,
  );
  assert.ok(!("ok" in linked) && "playerProfileId" in linked);
  assert.equal(linked.playerUid, "host");
  assert.equal(linked.opponentUid, "guest");
  assert.equal(linked.playerProfileId, "shared-profile");
  assert.equal(linked.opponentProfileId, "shared-profile");
  assert.deepEqual(reads, [
    { loginUids: ["linked-login", "host", "guest"], profileIds: [] },
  ]);
});

test("unrelated wager actors retain missing-profile precedence over permission errors", async () => {
  for (const identityProfileId of [null, "unrelated-profile"]) {
    for (const missingUid of [null, "host", "guest"]) {
      let reads = 0;
      const value = repository({
        readProfileOwnershipSnapshot: async (query) => {
          reads++;
          return ownershipSnapshot(query, (uid) =>
            uid === "viewer"
              ? identityProfileId
              : uid === missingUid
                ? null
                : `profile-${uid}`,
          );
        },
      });
      const resolve = () =>
        resolveWagerParticipantUids({ uid: "viewer" }, "invite", value);
      if (missingUid) {
        assert.deepEqual(await resolve(), {
          ok: false,
          reason: "profile-not-found",
        });
      } else {
        await assert.rejects(
          resolve(),
          (error: unknown) =>
            error instanceof AuthApiFailure &&
            error.status === 403 &&
            error.message === "permission-denied",
        );
      }
      assert.equal(reads, 1);
    }
  }
});

test("wager actor resolution fails closed on unavailable or malformed ownership", async () => {
  for (const malformed of [false, true]) {
    let reads = 0;
    const value = repository({
      readProfileOwnershipSnapshot: async () => {
        reads++;
        if (!malformed) throw new Error("ownership-unavailable");
        return ownershipSnapshot({ loginUids: [], profileIds: [] });
      },
    });
    await assert.rejects(
      resolveWagerParticipantUids({ uid: "linked-login" }, "invite", value),
      (error: unknown) =>
        error instanceof AuthApiFailure &&
        error.status === 503 &&
        error.message === "profile-ownership-unavailable",
    );
    assert.equal(reads, 1);
  }
});

function applyTransaction(
  updater: (current: unknown) => unknown,
  current: unknown,
): { committed: boolean; decision?: string; value: unknown } {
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

function createEmptyMaterials() {
  return { dust: 0, slime: 0, gum: 0, metal: 0, ice: 0 };
}

async function modernProposal(
  uid: string,
  material: "dust" | "slime" | "gum" | "metal" | "ice",
  count: number,
  createdAt = 1,
  inviteId = "invite",
  matchId = inviteId,
) {
  return {
    material,
    count,
    createdAt,
    operationId: await createOperationId(
      "send",
      inviteId,
      matchId,
      uid,
      material,
      String(count),
    ),
    reservationOperationId: await createWagerReservationOperationId(
      "send",
      inviteId,
      matchId,
      uid,
    ),
  };
}

function installSendReservation(
  miningValue: unknown,
  proposal: Awaited<ReturnType<typeof modernProposal>>,
  appliedAtMs = 1,
): Record<string, unknown> {
  const mining = miningValue as Record<string, unknown>;
  const root = "frozen" in mining ? mining : { frozen: mining };
  const operations = ((root as Record<string, unknown>).operations ||=
    {}) as Record<string, unknown>;
  operations[proposal.reservationOperationId] = {
    schemaVersion: 1,
    status: "active",
    operation: {
      kind: "send-reserve",
      material: proposal.material,
      requestedCount: proposal.count,
      appliedAtMs,
      count: proposal.count,
      deltas: { [proposal.material]: proposal.count },
      fingerprint: operationFingerprint(
        "send-reserve",
        proposal.material,
        proposal.count,
      ),
    },
  };
  return root as Record<string, unknown>;
}

test("wager contracts require exact request and response shapes", () => {
  assert.equal(
    isWagerOutcomeResolveRequest({ inviteId: "invite", matchId: "match" }),
    true,
  );
  assert.equal(
    isWagerOutcomeResolveRequest({
      inviteId: "invite",
      matchId: "match",
      playerId: "host",
    }),
    false,
  );
  assert.equal(
    isWagerOutcomeResolveResponse({
      ok: true,
      mining: {
        lastRockDate: null,
        materials: {
          dust: 1,
          slime: 0,
          gum: 0,
          metal: 0,
          ice: 0,
        },
      },
    }),
    true,
  );
  assert.equal(
    isWagerOutcomeResolveResponse({
      ok: true,
      reason: "already-resolved",
      mining: null,
    }),
    true,
  );
  assert.equal(
    isWagerOutcomeResolveResponse({
      ok: true,
      reason: "insufficient-materials",
      mining: null,
    }),
    false,
  );
  assert.equal(
    isWagerOutcomeResolveResponse({ ok: false, reason: "match-not-found" }),
    true,
  );
  assert.equal(
    isWagerOutcomeResolveResponse({
      ok: false,
      reason: "match-not-found",
      debug: {},
    }),
    false,
  );
  assert.equal(
    isWagerProposalRemovalRequest({ inviteId: "invite", matchId: "match" }),
    true,
  );
  assert.equal(
    isWagerProposalRemovalRequest({
      inviteId: "invite",
      matchId: "match",
      extra: true,
    }),
    false,
  );
  assert.equal(
    isWagerProposalRemovalRequest({ inviteId: " ", matchId: "match" }),
    false,
  );
  assert.equal(isWagerProposalRemovalResponse({ ok: true }), true);
  assert.equal(
    isWagerProposalRemovalResponse({ ok: false, reason: "proposal-missing" }),
    true,
  );
  assert.equal(
    isWagerProposalRemovalResponse({
      ok: false,
      reason: "proposal-missing",
      debug: {},
    }),
    false,
  );
  assert.equal(
    isWagerProposalRemovalResponse({ ok: false, reason: "private" }),
    false,
  );
  assert.equal(
    isWagerProposalSendRequest({
      inviteId: "invite",
      matchId: "match",
      material: "dust",
      count: 1.4,
    }),
    false,
  );
  assert.equal(
    isWagerProposalSendRequest({
      inviteId: "invite",
      matchId: "match",
      material: "dust",
      count: 0.4,
    }),
    false,
  );
  assert.equal(
    isWagerProposalSendRequest({
      inviteId: "invite",
      matchId: "match",
      material: "dust",
      count: Number.MAX_SAFE_INTEGER + 1,
    }),
    false,
  );
  assert.equal(isWagerProposalSendResponse({ ok: true, count: 2 }), true);
  assert.equal(
    isWagerProposalSendResponse({
      ok: true,
      count: 2,
      agreed: {
        material: "dust",
        count: 2,
        total: 4,
        proposerId: "guest",
        accepterId: "host",
        acceptedAt: 100,
      },
    }),
    true,
  );
  assert.equal(
    isWagerProposalSendResponse({ ok: true, count: 2, debug: {} }),
    false,
  );
  assert.equal(isWagerProposalAcceptResponse({ ok: true, count: 2 }), true);
  assert.equal(
    isWagerProposalAcceptResponse({
      ok: false,
      reason: "proposal-unavailable",
    }),
    true,
  );
  assert.equal(
    isWagerProposalAcceptResponse({ ok: false, reason: "private" }),
    false,
  );
});

const key = { inviteId: "invite", matchId: "invite" };
const wagerPath = "invites/invite/wagers/invite";

function proposalFixture(matchId = key.matchId) {
  const target = { ...key, matchId };
  const rows = new Map<string, unknown>([
    ["invites/invite", { hostId: "host", guestId: "guest" }],
  ]);
  const writes: string[][] = [];
  const repo = repository({
    readState: async (path) => structuredClone(rows.get(path) ?? null),
    patchStateRoot: async (updates, signal) => {
      signal?.throwIfAborted();
      writes.push(Object.keys(updates).sort());
      for (const [path, row] of Object.entries(structuredClone(updates)))
        rows.set(path, row);
    },
    transactState: async (path, update, signal) => {
      signal?.throwIfAborted();
      const change = applyTransaction(
        update,
        structuredClone(rows.get(path) ?? null),
      );
      if (change.committed) rows.set(path, change.value);
      return change;
    },
  });
  const send = (
    uid = "host",
    count = 3,
    material: "dust" | "slime" = "dust",
    dependencies: Partial<WagerProposalDependencies> = {},
  ) =>
    sendWagerProposal({ uid }, { ...target, count, material }, repo, {
      now: () => 100,
      ...dependencies,
    });
  const accept = (
    uid = "host",
    dependencies: Partial<WagerProposalDependencies> = {},
  ) =>
    acceptWagerProposal({ uid }, target, repo, {
      now: () => 200,
      ...dependencies,
    });
  const remove = (
    uid = "host",
    action: WagerProposalAction = "cancel",
    dependencies: Partial<WagerProposalDependencies> = {},
  ) =>
    removeWagerProposal({ uid }, target, action, repo, {
      now: () => 300,
      ...dependencies,
    });
  const wager = () => repo.wagers.readWager(target);
  const frozen = async (uid: string) =>
    (await repo.wagerFrozen.readBalance(uid)).frozen;
  return { repo, rows, writes, send, accept, remove, wager, frozen };
}

for (const action of ["send", "match offer", "accept"] as const) {
  test(`${action} requires a registered round after acquiring the invite lease`, async () => {
    const s = proposalFixture("invite2");
    const rematches = (indices: string) =>
      retainedInviteSourceFixture({
        hostId: "host",
        guestId: "guest",
        hostRematches: indices,
        guestRematches: indices,
      });
    s.repo.readInviteMetadata = async () => rematches("1;2;3");
    if (action !== "send")
      assert.deepEqual(await s.send("guest"), { ok: true, count: 3 });
    const before = structuredClone(s.rows);
    let reads = 0;
    s.repo.readInviteMetadata = async () =>
      rematches(++reads === 1 ? "1;2;3" : "1;3");
    s.repo.readMatchPair = async () => assert.fail("unregistered match read");
    s.repo.publishWagerStake = async () =>
      assert.fail("unregistered publication");
    assert.deepEqual(await (action === "accept" ? s.accept() : s.send()), {
      ok: false,
      reason: "proposal-unavailable",
    });
    assert.equal(reads, 2);
    assert.deepEqual(s.rows, before);
    if (action !== "send") {
      assert.deepEqual(await s.send("guest"), { ok: true, count: 3 });
      assert.deepEqual(s.rows, before);
      assert.deepEqual(await s.remove("guest"), { ok: true });
      assert.deepEqual(await s.frozen("guest"), createEmptyMaterials());
    }
  });
}

test("an unlisted rematch can replay its exact agreement without a new stake", async () => {
  const s = proposalFixture("invite3");
  const metadata = (indices: string) => ({
    hostId: "host",
    guestId: "guest",
    hostRematches: indices,
    guestRematches: indices,
  });
  s.rows.set("invites/invite", metadata("1;3"));
  await s.send("guest");
  const accepted = await s.accept();
  assert.deepEqual(accepted, { ok: true, count: 3 });
  s.rows.set("invites/invite", metadata("1"));
  const before = structuredClone(s.rows);
  s.repo.readMatchPair = async () => assert.fail("unexpected replay read");
  assert.deepEqual(await s.accept(), accepted);
  assert.deepEqual(s.rows, before);
});

test("publishes the capped reservation and proposal in the same write", async () => {
  const s = proposalFixture();
  s.rows.set("reservations/host", {
    frozen: { ...createEmptyMaterials(), dust: 8 },
  });
  assert.deepEqual(await s.send(), { ok: true, count: 2 });
  assert.deepEqual(s.writes, [[wagerPath, "reservations/host"]]);
  const proposal = await modernProposal("host", "dust", 3, 100);
  assert.deepEqual((await s.wager())?.proposals.host, {
    ...proposal,
    count: 2,
  });
  assert.equal((await s.frozen("host")).dust, 10);
  assert.deepEqual(await s.send(), { ok: true, count: 2 });
  assert.deepEqual(await s.send("host", 4), {
    ok: false,
    reason: "proposal-unavailable",
  });
  assert.equal(s.writes.length, 1);
});

for (const kind of ["send", "accept"] as const) {
  for (const [offered, available] of [
    [2, 3],
    [3, 2],
    [3, 3],
  ] as const) {
    test(`${kind} publishes exactly matched reservations for ${offered} offered and ${available} available`, async () => {
      const s = proposalFixture();
      await s.send("guest", offered);
      if (kind === "accept") await s.send("host", 2, "slime");
      s.repo.getMiningMaterials = async (id) => ({
        ...createEmptyMaterials(),
        dust: id === "profile-host" ? available : 10,
        slime: 10,
      });
      const confirm = () =>
        kind === "accept" ? s.accept() : s.send("host", available);
      const count = Math.min(offered, available);
      const before = s.writes.length;
      const response = await confirm();
      assert.ok(response.ok);
      assert.equal(response.count, count);
      assert.deepEqual(await confirm(), response);
      assert.equal(s.writes.length, before + 1);
      const wager = await s.wager();
      assert.equal(wager?.state, "agreed");
      assert.equal(wager?.agreed?.count, count);
      assert.equal(wager?.agreementOperation?.reservationLineageReady, true);
      assert.deepEqual(wager?.proposals, {});
      for (const uid of ["host", "guest"])
        assert.deepEqual(await s.frozen(uid), {
          ...createEmptyMaterials(),
          dust: count,
        });
      assert.deepEqual(await s.remove(), {
        ok: false,
        reason: "proposal-missing",
      });
      assert.equal(s.writes.length, before + 1);
    });
  }

  test(`a surrender before ${kind} enters the room prevents any new hold`, async () => {
    const s = proposalFixture();
    await s.send("guest");
    const before = structuredClone(s.rows);
    let reads = 0;
    s.repo.readMatchPair = async (input) => {
      const pair = await readOpenWagerPair(input);
      if (++reads > 1) pair.playerMatch!.status = "surrendered";
      return pair;
    };
    assert.deepEqual(await (kind === "accept" ? s.accept() : s.send()), {
      ok: false,
      reason: "proposal-unavailable",
    });
    assert.equal(reads, 2);
    assert.deepEqual(s.rows, before);
  });

  for (const interruption of [
    "lost reply",
    "before commit",
    "lost reply and readback",
  ] as const) {
    test(`${kind} survives interruption at ${interruption} without partial or duplicate writes`, async () => {
      const s = proposalFixture();
      if (kind === "accept") {
        await s.send("guest", 4);
        s.repo.getMiningMaterials = async (id) => ({
          ...createEmptyMaterials(),
          dust: id === "profile-host" ? 3 : 10,
        });
      }
      const before = structuredClone(s.rows);
      const count = s.writes.length;
      const publish = s.repo.patchStateRoot;
      const read = s.repo.wagers.readWagerSnapshot;
      s.repo.patchStateRoot = async (...args) => {
        if (interruption !== "before commit") await publish(...args);
        if (interruption === "lost reply and readback")
          s.repo.wagers.readWagerSnapshot = async () => {
            throw new Error("readback lost");
          };
        throw new Error("reply lost");
      };
      const run = () => (kind === "accept" ? s.accept() : s.send());
      if (interruption === "lost reply") assert.ok((await run()).ok);
      else await assert.rejects(run, /lost/);
      if (interruption === "before commit") assert.deepEqual(s.rows, before);
      s.repo.patchStateRoot = publish;
      s.repo.wagers.readWagerSnapshot = read;
      assert.ok((await run()).ok);
      assert.equal(s.writes.length, count + 1);
      assert.equal((await s.frozen("host")).dust, 3);
      assert.equal((await s.frozen("guest")).dust, kind === "accept" ? 3 : 0);
    });
  }

  for (const failure of ["lease", "timeout"] as const) {
    test(`a failed ${failure} before ${kind} leaves the entire proposal unchanged`, async () => {
      const s = proposalFixture();
      if (kind === "accept") await s.send("guest");
      const before = structuredClone(s.rows);
      const deps =
        failure === "lease"
          ? {
              assertMutationAllowed: async () => {
                throw new Error("invite-lease-lost");
              },
            }
          : {
              createCriticalPhaseSignal: () =>
                AbortSignal.abort(new Error("phase-timeout")),
            };
      await assert.rejects(
        () =>
          kind === "accept"
            ? s.accept("host", deps)
            : s.send("host", 3, "dust", deps),
        failure === "lease" ? /invite-lease-lost/ : /phase-timeout/,
      );
      assert.deepEqual(s.rows, before);
    });
  }

  test(`cleans up abandoned ${kind} reservations after profile linking`, async () => {
    const s = proposalFixture();
    const id = await createWagerReservationOperationId(
      kind,
      key.inviteId,
      key.matchId,
      "host",
    );
    const operation =
      kind === "send"
        ? {
            kind: "send-reserve",
            fingerprint: operationFingerprint("send-reserve", "dust", 2),
          }
        : {
            kind: "accept-reserve",
            ownCount: 0,
            ownMaterial: null,
            fingerprint: operationFingerprint("accept-reserve", "dust:", 2),
          };
    s.rows.set("reservations/host", {
      frozen: { ...createEmptyMaterials(), dust: 2 },
      operations: {
        [id]: {
          schemaVersion: 1,
          status: "active",
          operation: {
            ...operation,
            material: "dust",
            requestedCount: 2,
            count: 2,
            appliedAtMs: 10,
            deltas: { dust: 2 },
          },
        },
      },
    });
    s.repo.readProfileOwnershipSnapshot = async (query) =>
      ownershipSnapshot(query, () => "same-owner");
    assert.deepEqual(await (kind === "send" ? s.send() : s.accept()), {
      ok: false,
      reason: "proposal-unavailable",
    });
    assert.deepEqual(await s.frozen("host"), createEmptyMaterials());
    assert.equal(await s.wager(), null);
  });
}

test("a profile merge preserves only the original acceptance receipt", async () => {
  const s = proposalFixture();
  await s.send("guest");
  const receipt = await s.accept("host");
  assert.deepEqual(receipt, { ok: true, count: 3 });
  const before = structuredClone(s.rows);
  s.repo.readProfileOwnershipSnapshot = async (query) =>
    ownershipSnapshot(query, () => "same-owner");
  const unavailable = { ok: false, reason: "proposal-unavailable" };
  assert.deepEqual(await s.accept("guest"), unavailable);
  assert.deepEqual(await s.send("guest"), unavailable);
  assert.deepEqual(await s.accept("host"), receipt);
  assert.deepEqual(s.rows, before);
});

test("a changed send replaces an unlisted reservation and preserves unrelated holds", async () => {
  const s = proposalFixture();
  s.rows.set(
    "reservations/host",
    installSendReservation(
      { ...createEmptyMaterials(), dust: 6 },
      await modernProposal("host", "dust", 4),
    ),
  );
  assert.deepEqual(await s.send("host", 3, "slime"), { ok: true, count: 3 });
  assert.deepEqual(await s.frozen("host"), {
    ...createEmptyMaterials(),
    dust: 2,
    slime: 3,
  });
  assert.equal(s.writes.length, 1);
});

for (const mismatch of ["proposal", "counteroffer", "acceptance"] as const) {
  test(`replay checks the active ${mismatch} before removing any hold`, async () => {
    const s = proposalFixture();
    await s.send("guest", 3);
    await s.send("host", 2, "slime");
    await s.accept();
    const wager = (await s.wager())!;
    if (mismatch === "counteroffer") {
      wager.agreementOperation!.accepterReservationOperationIds.pop();
      s.rows.set(wagerPath, wager);
    } else {
      s.rows.delete(
        mismatch === "proposal" ? "reservations/guest" : "reservations/host",
      );
    }
    const before = structuredClone(s.rows);
    const writes = s.writes.length;
    const manual = { ok: false, reason: "manual-review-required" };
    assert.deepEqual(await s.accept(), manual);
    assert.deepEqual(await s.send("guest", 3), manual);
    assert.deepEqual(s.rows, before);
    assert.equal(s.writes.length, writes);
  });
}

for (const problem of [
  "missing",
  "consumed",
  "material",
  "count",
  "underfunded",
  "lost reply",
] as const) {
  test(`send replay requires matching funding (${problem})`, async () => {
    const s = proposalFixture();
    const path = "reservations/host";
    if (problem === "lost reply") {
      const commit = s.repo.patchStateRoot;
      s.repo.patchStateRoot = async (...args) => {
        await commit(...args);
        s.rows.delete(path);
        throw new Error("lost reply");
      };
    } else {
      assert.deepEqual(await s.send(), { ok: true, count: 3 });
      const proposal = await modernProposal(
        "host",
        problem === "material" ? "slime" : "dust",
        problem === "count" ? 2 : 3,
      );
      if (problem === "missing") s.rows.delete(path);
      else if (problem === "consumed")
        s.rows.set(path, {
          frozen: createEmptyMaterials(),
          operations: {
            [proposal.reservationOperationId]: {
              schemaVersion: 1,
              status: "consumed",
            },
          },
        });
      else
        s.rows.set(
          path,
          installSendReservation(
            {
              ...createEmptyMaterials(),
              [proposal.material]: problem === "underfunded" ? 2 : 3,
            },
            proposal,
          ),
        );
    }
    const before = structuredClone(s.rows);
    assert.deepEqual(await s.send(), {
      ok: false,
      reason: "manual-review-required",
    });
    if (problem === "underfunded") {
      assert.equal((await s.wager())?.state, "blocked");
      assert.deepEqual(s.rows.get(path), before.get(path));
      assert.deepEqual(s.writes.slice(1), [[wagerPath]]);
      return;
    }
    if (problem !== "lost reply") assert.deepEqual(s.rows, before);
    assert.equal(s.writes.length, 1);
  });
}

test("a competing proposal cannot be released when the input changes", async () => {
  const s = proposalFixture();
  await s.send("host", 4);
  const before = structuredClone(s.rows);
  assert.deepEqual(await s.send("host", 1, "slime"), {
    ok: false,
    reason: "proposal-unavailable",
  });
  assert.deepEqual(s.rows, before);
});

test("reuse of a canceled operation leaves unrelated inventory alone", async () => {
  const s = proposalFixture();
  s.rows.set("reservations/host", {
    frozen: { ...createEmptyMaterials(), dust: 4 },
  });
  await s.send();
  await s.remove();
  assert.deepEqual(await s.send(), {
    ok: false,
    reason: "proposal-unavailable",
  });
  assert.equal((await s.frozen("host")).dust, 4);
  await s.send("guest", 3, "slime");
  await s.accept();
  assert.deepEqual(await s.remove(), { ok: true });
  assert.equal((await s.frozen("host")).slime, 3);
  assert.equal((await s.frozen("host")).dust, 4);
});

for (const action of ["cancel", "decline"] as const) {
  const actor = action === "cancel" ? "host" : "guest";
  test(`${action} replay repairs an unlisted legacy hold without touching referenced stake or paid evidence`, async () => {
    const s = proposalFixture();
    await s.send();
    await s.send("guest", 4, "slime");
    const held = s.rows.get("reservations/host");
    await s.remove(actor, action);
    s.rows.set("reservations/host", held);
    const wager = await s.wager();
    const guestSend = wager!.proposals.guest!.reservationOperationId;
    const accepted = (uid: string) =>
      createWagerReservationOperationId(
        "accept",
        key.inviteId,
        key.matchId,
        uid,
      );
    s.rows.set(wagerPath, {
      ...wager,
      state: "settled",
      proposals: {},
      settlement: {
        ...pendingProposalSettlementFixture(),
        state: "completed",
        completedAtMs: 2,
        releases: [
          { uid: "host", reservationOperationIds: [await accepted("host")] },
          {
            uid: "guest",
            reservationOperationIds: [await accepted("guest"), guestSend],
          },
        ],
      },
    });
    const before = await s.wager();
    const write = s.repo.patchStateRoot;
    s.repo.patchStateRoot = async () => {
      throw new Error("repair unavailable");
    };
    await assert.rejects(s.remove(actor, action), /repair unavailable/);
    assert.equal((await s.frozen("host")).dust, 3);
    s.repo.patchStateRoot = write;
    const priorWrites = s.writes.length;
    assert.deepEqual(await s.remove(actor, action), { ok: true });
    assert.deepEqual(await s.remove(actor, action), { ok: true });
    assert.deepEqual(s.writes.slice(priorWrites), [["reservations/host"]]);
    assert.deepEqual(await s.frozen("host"), createEmptyMaterials());
    assert.equal((await s.frozen("guest")).slime, 4);
    assert.deepEqual(await s.wager(), before);
  });
  test(`${action} releases only its proposal and commits each removal exactly once`, async () => {
    const s = proposalFixture();
    await s.send();
    await s.send("guest", 4, "slime");
    const confirm = () => s.remove(actor, action);
    assert.deepEqual(await confirm(), { ok: true });
    assert.deepEqual(await confirm(), { ok: true });
    assert.equal(s.writes.length, 3);
    assert.deepEqual(s.writes[2], [wagerPath, "reservations/host"]);
    assert.deepEqual(await s.frozen("host"), createEmptyMaterials());
    assert.equal((await s.frozen("guest")).slime, 4);
    assert.deepEqual(Object.keys((await s.wager())!.proposals), ["guest"]);
  });
  for (const stage of ["before", "after"] as const) {
    test(`${action} interruption ${stage} the batch preserves consistent reservations`, async () => {
      const s = proposalFixture();
      await s.send();
      const before = structuredClone(s.rows);
      const patch = s.repo.patchStateRoot;
      s.repo.patchStateRoot = async (...args) => {
        if (stage === "after") await patch(...args);
        throw new Error("internal-detail");
      };
      const run = () => s.remove(actor, action);
      if (stage === "before") {
        await assert.rejects(run, /wager-removal-unavailable/);
        assert.deepEqual(s.rows, before);
      } else assert.deepEqual(await run(), { ok: true });
      s.repo.patchStateRoot = patch;
      assert.deepEqual(await run(), { ok: true });
      assert.equal(s.writes.length, 2);
      assert.deepEqual(await s.frozen("host"), createEmptyMaterials());
    });
  }
  for (const failure of ["lease", "signal"] as const) {
    test(`${action} ${failure} failure cannot release a competing hold`, async () => {
      const s = proposalFixture();
      await s.send();
      const before = structuredClone(s.rows);
      const deps =
        failure === "lease"
          ? {
              assertMutationAllowed: async () => {
                throw new Error("lost-lease");
              },
            }
          : {
              createCriticalPhaseSignal: () => {
                throw new Error("signal-unavailable");
              },
            };
      await assert.rejects(
        () => s.remove(actor, action, deps),
        failure === "lease" ? /lost-lease/ : /wager-removal-unavailable/,
      );
      assert.deepEqual(s.rows, before);
    });
  }
}

test("linked users can remove their own offers and strangers cannot", async () => {
  const s = proposalFixture();
  await s.send();
  s.repo.readProfileOwnershipSnapshot = async (query) =>
    ownershipSnapshot(query, (uid) =>
      uid === "linked" ? "profile-host" : "profile-" + uid,
    );
  await assert.rejects(
    () => s.remove("stranger"),
    (error) => error instanceof AuthApiFailure && error.status === 403,
  );
  assert.deepEqual(await s.remove("linked"), { ok: true });
  assert.equal((await s.frozen("host")).dust, 0);
});

for (const condition of [
  "wrong match",
  "undercollateralized",
  "missing",
] as const) {
  test(`cancellation fails closed when a proposal hold is ${condition}`, async () => {
    const s = proposalFixture();
    const proposal = await modernProposal(
      "host",
      "dust",
      2,
      1,
      "invite",
      condition === "wrong match" ? "other" : "invite",
    );
    s.rows.set(wagerPath, { proposals: { host: proposal } });
    if (condition !== "missing")
      s.rows.set(
        "reservations/host",
        installSendReservation(
          {
            ...createEmptyMaterials(),
            dust: condition === "undercollateralized" ? 1 : 2,
          },
          proposal,
        ),
      );
    const before = structuredClone(s.rows);
    if (condition !== "missing")
      assert.deepEqual(await s.remove(), {
        ok: false,
        reason: "manual-review-required",
      });
    else await assert.rejects(() => s.remove(), /wager-removal-unavailable/);
    if (condition === "undercollateralized") {
      assert.equal((await s.wager())?.state, "blocked");
      assert.deepEqual(
        s.rows.get("reservations/host"),
        before.get("reservations/host"),
      );
      assert.deepEqual(s.writes, [[wagerPath]]);
      return;
    }
    assert.deepEqual(s.rows, before);
    assert.equal(s.writes.length, 0);
  });
}

test("operation replay remains deterministic after many later wagers", async () => {
  const s = proposalFixture();
  s.repo.getMiningMaterials = async () => ({
    ...createEmptyMaterials(),
    dust: 1000,
  });
  const rematches = {
    state: "open",
    indices: Array.from({ length: 128 }, (_, i) => i + 1),
  };
  s.rows.set("invites/invite", {
    hostId: "host",
    guestId: "guest",
    hostRematches: rematches,
    guestRematches: rematches,
  });
  const submit = (index: number) =>
    sendWagerProposal(
      identity,
      {
        ...key,
        matchId: index ? key.inviteId + index : key.inviteId,
        material: "dust",
        count: 1,
      },
      s.repo,
    );
  for (let index = 0; index < 129; index++) assert.ok((await submit(index)).ok);
  assert.deepEqual(await submit(0), { ok: true, count: 1 });
  assert.equal((await s.frozen("host")).dust, 129);
  assert.equal(s.writes.length, 129);
});

test("send rejects a canonical reservation ID with the wrong operation kind", async () => {
  const reservationOperationId = await createWagerReservationOperationId(
    "send",
    "invite",
    "invite",
    "host",
  );
  const mining = {
    frozen: { dust: 1, slime: 0, gum: 0, metal: 0, ice: 0 },
    operations: {
      [reservationOperationId]: {
        schemaVersion: 1,
        status: "active",
        operation: {
          kind: "accept-reserve",
          material: "dust",
          requestedCount: 1,
          ownMaterial: null,
          ownCount: 0,
          appliedAtMs: 1,
          count: 1,
          deltas: { dust: 1 },
          fingerprint: JSON.stringify([
            "accept-reserve",
            "dust:",
            1,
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
  let miningWrites = 0;
  await assert.rejects(
    sendWagerProposal(
      identity,
      { inviteId: "invite", matchId: "invite", material: "dust", count: 1 },
      repository({
        readState: async (path) =>
          path === "invites/invite"
            ? { hostId: "host", guestId: "guest" }
            : path.startsWith("reservations/")
              ? mining
              : null,
        transactState: async (path, updater) => {
          if (path.startsWith("reservations/")) miningWrites += 1;
          return applyTransaction(updater, mining);
        },
      }),
    ),
    /wager-operation-unavailable/,
  );
  assert.equal(miningWrites, 0);
});

test("automatic agreement rejects a proposal without its active reservation", async () => {
  const guestProposal = await modernProposal("guest", "dust", 2);
  let transactions = 0;
  const result = await sendWagerProposal(
    identity,
    { inviteId: "invite", matchId: "invite", material: "dust", count: 2 },
    repository({
      readState: async (path) => {
        if (path === "invites/invite") {
          return { hostId: "host", guestId: "guest" };
        }
        if (path === "reservations/host") {
          return { frozen: createEmptyMaterials() };
        }
        if (path === "reservations/guest") {
          return {
            frozen: { ...createEmptyMaterials(), dust: 2 },
          };
        }
        return { proposals: { guest: guestProposal } };
      },
      transactState: async () => {
        transactions += 1;
        return { committed: false, value: null };
      },
    }),
  );
  assert.deepEqual(result, { ok: false, reason: "proposal-unavailable" });
  assert.equal(transactions, 0);
});

test("accept rejects a proposal without its active reservation", async () => {
  const guestProposal = await modernProposal("guest", "dust", 2);
  let transactions = 0;
  const result = await acceptWagerProposal(
    identity,
    { inviteId: "invite", matchId: "invite" },
    repository({
      readState: async (path) => {
        if (path === "invites/invite") {
          return { hostId: "host", guestId: "guest" };
        }
        if (path === "reservations/host") {
          return { frozen: createEmptyMaterials() };
        }
        if (path === "reservations/guest") {
          return {
            frozen: { ...createEmptyMaterials(), dust: 2 },
          };
        }
        return { proposals: { guest: guestProposal } };
      },
      transactState: async () => {
        transactions += 1;
        return { committed: false, value: null };
      },
    }),
  );
  assert.deepEqual(result, { ok: false, reason: "proposal-unavailable" });
  assert.equal(transactions, 0);
});

test("send and accept preserve exact domain failure reasons", async () => {
  const sendCases: Array<{
    repo: Partial<GameplayRepository>;
    expected: unknown;
  }> = [
    {
      repo: { readState: async () => null },
      expected: { ok: false, reason: "invite-not-found" },
    },
    {
      repo: { readState: async () => ({ hostId: "host" }) },
      expected: { ok: false, reason: "missing-opponent" },
    },
    {
      repo: {
        readProfileOwnershipSnapshot: async (query) =>
          ownershipSnapshot(query, (uid) => (uid === "host" ? null : "p")),
      },
      expected: { ok: false, reason: "profile-not-found" },
    },
    {
      repo: {
        getMiningMaterials: async () => ({
          dust: 0,
          slime: 0,
          gum: 0,
          metal: 0,
          ice: 0,
        }),
        transactState: async (_path, updater) =>
          applyTransaction(updater, null),
      },
      expected: { ok: false, reason: "insufficient-materials" },
    },
  ];
  for (const entry of sendCases) {
    assert.deepEqual(
      await sendWagerProposal(
        identity,
        {
          inviteId: "invite",
          matchId: "invite",
          material: "dust",
          count: 2,
        },
        repository(entry.repo),
      ),
      entry.expected,
    );
  }

  const agreed = proposalFixture();
  await agreed.send("guest");
  await agreed.send();
  assert.deepEqual(await agreed.accept(), {
    ok: false,
    reason: "proposal-missing",
  });
  for (const wager of [
    null,
    settledWagerFixture(),
    { proposals: { host: await modernProposal("host", "dust", 1) } },
  ]) {
    assert.deepEqual(
      await acceptWagerProposal(
        identity,
        { inviteId: "invite", matchId: "invite" },
        repository({
          readState: async (path) => {
            return path === "invites/invite"
              ? { hostId: "host", guestId: "guest" }
              : path.startsWith("reservations/")
                ? null
                : wager;
          },
        }),
      ),
      { ok: false, reason: "proposal-missing" },
    );
  }

  const unavailableProposal = await modernProposal("guest", "dust", 2);
  const unavailableMining = installSendReservation(
    { frozen: { dust: 2, slime: 0, gum: 0, metal: 0, ice: 0 } },
    unavailableProposal,
  );
  assert.deepEqual(
    await acceptWagerProposal(
      identity,
      { inviteId: "invite", matchId: "invite" },
      repository({
        getMiningMaterials: async () => ({
          dust: 0,
          slime: 0,
          gum: 0,
          metal: 0,
          ice: 0,
        }),
        readState: async (path) => {
          if (path === "invites/invite") {
            return { hostId: "host", guestId: "guest" };
          }
          if (path === "reservations/guest") return unavailableMining;
          return { proposals: { guest: unavailableProposal } };
        },
        transactState: async (_path, updater) =>
          applyTransaction(updater, null),
      }),
    ),
    { ok: false, reason: "insufficient-materials" },
  );
});

test("same-canonical participants cannot create or accept a wager", async () => {
  let miningReads = 0;
  let transactions = 0;
  const value = repository({
    getMiningMaterials: async () => {
      miningReads++;
      return { dust: 10, slime: 10, gum: 10, metal: 10, ice: 10 };
    },
    readState: async (path) =>
      path === "invites/invite"
        ? { hostId: "host", guestId: "guest" }
        : { proposals: { guest: await modernProposal("guest", "dust", 1) } },
    readProfileOwnershipSnapshot: async (query) =>
      ownershipSnapshot(query, () => "shared-profile"),
    transactState: async () => {
      transactions++;
      return { committed: false, value: null };
    },
  });
  assert.deepEqual(
    await sendWagerProposal(
      identity,
      {
        inviteId: "invite",
        matchId: "invite",
        material: "dust",
        count: 1,
      },
      value,
    ),
    { ok: false, reason: "proposal-unavailable" },
  );
  assert.deepEqual(
    await acceptWagerProposal(
      identity,
      { inviteId: "invite", matchId: "invite" },
      value,
    ),
    { ok: false, reason: "proposal-unavailable" },
  );
  assert.equal(miningReads, 0);
  assert.equal(transactions, 0);
});

test("ownership failure stops a wager before reservations", async () => {
  let transactions = 0;
  const value = repository({
    readProfileOwnershipSnapshot: async () => {
      throw new Error("d1-unavailable");
    },
    transactState: async () => {
      transactions++;
      return { committed: false, value: null };
    },
  });
  await assert.rejects(
    () =>
      sendWagerProposal(
        identity,
        {
          inviteId: "invite",
          matchId: "invite",
          material: "dust",
          count: 1,
        },
        value,
      ),
    (error: unknown) =>
      error instanceof AuthApiFailure &&
      error.status === 503 &&
      error.message === "profile-ownership-unavailable",
  );
  assert.equal(transactions, 0);
});

test("cancellation rejects a cross-match replay receipt", async () => {
  const removalOperationId = await createOperationId(
    "cancel",
    "invite",
    "invite",
    "host",
  );
  const otherReservationOperationId = await createWagerReservationOperationId(
    "send",
    "invite",
    "other",
    "host",
  );
  const wager = {
    proposalRemovalOperations: {
      [removalOperationId]: {
        proposalOperationId: "a".repeat(64),
        reservationOperationId: otherReservationOperationId,
      },
    },
  };
  let playerTransactions = 0;
  await assert.rejects(
    removeWagerProposal(
      identity,
      { inviteId: "invite", matchId: "invite" },
      "cancel",
      repository({
        readState: async (path) =>
          path === "invites/invite"
            ? { hostId: "host", guestId: "guest" }
            : wager,
        transactState: async (path, updater) => {
          if (path.startsWith("reservations/")) playerTransactions += 1;
          return applyTransaction(updater, wager);
        },
      }),
    ),
    /wager-removal-operation-invalid/,
  );
  assert.equal(playerTransactions, 0);
});

test("returns exact domain outcomes without debug data", async () => {
  const cases: Array<{
    repo: Partial<GameplayRepository>;
    expected: unknown;
  }> = [
    {
      repo: { readState: async () => null },
      expected: { ok: false, reason: "invite-not-found" },
    },
    {
      repo: { readState: async () => ({ hostId: "host" }) },
      expected: { ok: false, reason: "missing-opponent" },
    },
    {
      repo: {},
      expected: { ok: false, reason: "proposal-missing" },
    },
    {
      repo: {
        transactState: async (_path, updater) =>
          applyTransaction(updater, agreedWagerFixture()),
      },
      expected: { ok: false, reason: "proposal-missing" },
    },
    {
      repo: {
        transactState: async (_path, updater) =>
          applyTransaction(updater, settledWagerFixture()),
      },
      expected: { ok: false, reason: "proposal-missing" },
    },
  ];
  for (const entry of cases) {
    assert.deepEqual(
      await removeWagerProposal(
        identity,
        { inviteId: "invite", matchId: "invite" },
        "cancel",
        repository(entry.repo),
      ),
      entry.expected,
    );
  }
});

test("cancellation returns missing while settlement consumes a proposal", async () => {
  const hostProposal = await modernProposal("host", "dust", 1);
  const wager = {
    proposals: { host: hostProposal },
    settlement: pendingProposalSettlementFixture(),
  };
  let playerTransactions = 0;
  const result = await removeWagerProposal(
    identity,
    { inviteId: "invite", matchId: "invite" },
    "cancel",
    repository({
      readState: async (path) => {
        if (path === "invites/invite") {
          return { hostId: "host", guestId: "guest" };
        }
        if (path === "reservations/host") {
          return {
            frozen: createEmptyMaterials(),
            operations: {
              [hostProposal.reservationOperationId]: {
                schemaVersion: 1,
                status: "consumed",
              },
            },
          };
        }
        return wager;
      },
      transactState: async (path, updater) => {
        if (path.startsWith("reservations/")) playerTransactions += 1;
        return applyTransaction(updater, wager);
      },
    }),
  );
  assert.deepEqual(result, { ok: false, reason: "proposal-missing" });
  assert.equal(playerTransactions, 0);
});

test("blocked wager removal requires manual review without a write", async () => {
  const value = repository();
  value.wagers.readWagerSnapshot = async () => ({
    resolutionMarker: null,
    wager: decodeWager(
      wagerRecordFixture({
        blocked: {
          reason: "legacy-partial",
          requiresManualReview: true,
          detectedAtMs: 1,
          sourceDigest: "e".repeat(64),
          knownResolution: null,
          operationIds: [],
        },
      }),
    ),
  });
  value.patchStateRoot = async () => assert.fail("unexpected removal");
  assert.deepEqual(
    await removeWagerProposal(
      identity,
      { inviteId: "invite", matchId: "invite" },
      "cancel",
      value,
    ),
    { ok: false, reason: "manual-review-required" },
  );
});
