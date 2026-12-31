import { retainedInviteSourceFixture } from "./inviteDocumentFixture.ts";
import { matchDocumentFixture } from "./matchRecordFixture.ts";
import { manaTurn } from "../../../../test/fixtures/completedMatchPair.mjs";
import { resolveMatchTimerGame } from "../src/matchTimer.ts";
import {
  attachGameplayTestPorts,
  type LegacyGameplayTestMethods,
} from "./gameSessionTestPorts.ts";
import assert from "node:assert/strict";
import test from "node:test";
import type {
  CreateInviteRequest,
  EndRematchRequest,
  EnsureMatchRequest,
  JoinInviteRequest,
  ProposeRematchRequest,
  ResolveInviteRoleRequest,
} from "@mons/shared/game-sessions";
import { MAX_GAME_SESSION_GAME_VARIANT_BYTES } from "@mons/shared/game-sessions";
import { AuthApiFailure } from "../src/authErrors.ts";
import type { RequestIdentity } from "../src/requestIdentity.ts";
import {
  GAME_SESSION_MUTATION_RECEIPT_SWEEP_LIMIT,
  GameSessionMutationLeaseReleaseFailure,
  acquireGameSessionMutationLease as acquireGameSessionMutationLeaseImpl,
  refreshGameSessionMutationLease as refreshGameSessionMutationLeaseImpl,
  releaseGameSessionMutationLease as releaseGameSessionMutationLeaseImpl,
  sweepGameSessionMutationReceipts,
  withGameSessionMutationLease,
} from "../src/gameSessionMutationRunner.ts";
import {
  createManualInvite as createManualInviteImpl,
  endRematchSeries as endRematchSeriesImpl,
  ensureParticipantMatch as ensureParticipantMatchImpl,
  joinInvite as joinInviteImpl,
  proposeRematch as proposeRematchImpl,
  type GameSessionMutationDependencies,
} from "../src/gameSessionMutations.ts";
import { resolveInviteRole } from "../src/inviteAccess.ts";
import {
  GameSessionMutationLockFailure,
  type GameSessionMutationLockStore,
} from "../src/gameplayCoordinationD1.ts";
import type { GameSessionRepository } from "../src/gameplayContracts.ts";
import type {
  ProfileOwnershipQuery,
  ProfileOwnershipSnapshot,
} from "../src/profileOwnership.ts";
import { createMemoryGameplayCoordinationStores } from "./gameplayCoordinationTestUtils.ts";

const identity: RequestIdentity = {
  uid: "login-1",
};

type GameSessionDependencyOverrides = Omit<
  GameSessionMutationDependencies,
  "mutationLocks"
>;

const coordinationByRepository = new WeakMap<
  GameSessionRepository,
  ReturnType<typeof createMemoryGameplayCoordinationStores>
>();

function coordination(repository: GameSessionRepository) {
  let stores = coordinationByRepository.get(repository);
  if (!stores) {
    stores = createMemoryGameplayCoordinationStores();
    coordinationByRepository.set(repository, stores);
  }
  return stores;
}

function sessionDependencies(
  repository: GameSessionRepository,
  dependencies: GameSessionDependencyOverrides = {},
): GameSessionMutationDependencies {
  return {
    ...dependencies,
    mutationLocks: coordination(repository).mutationLocks,
  };
}

function createManualInvite(
  actor: RequestIdentity,
  request: CreateInviteRequest,
  repository: GameSessionRepository,
  dependencies: GameSessionDependencyOverrides = {},
) {
  return createManualInviteImpl(
    actor,
    request,
    repository,
    sessionDependencies(repository, dependencies),
  );
}

function joinInvite(
  actor: RequestIdentity,
  request: JoinInviteRequest,
  repository: GameSessionRepository,
  dependencies: GameSessionDependencyOverrides = {},
) {
  return joinInviteImpl(
    actor,
    request,
    repository,
    sessionDependencies(repository, dependencies),
  );
}

function proposeRematch(
  actor: RequestIdentity,
  request: ProposeRematchRequest,
  repository: GameSessionRepository,
  dependencies: GameSessionDependencyOverrides = {},
) {
  return proposeRematchImpl(
    actor,
    request,
    repository,
    sessionDependencies(repository, dependencies),
  );
}

function endRematchSeries(
  actor: RequestIdentity,
  request: EndRematchRequest,
  repository: GameSessionRepository,
  dependencies: GameSessionDependencyOverrides = {},
) {
  return endRematchSeriesImpl(
    actor,
    request,
    repository,
    sessionDependencies(repository, dependencies),
  );
}

function ensureParticipantMatch(
  actor: RequestIdentity,
  request: EnsureMatchRequest,
  repository: GameSessionRepository,
  dependencies: GameSessionDependencyOverrides = {},
) {
  return ensureParticipantMatchImpl(
    actor,
    request,
    repository,
    sessionDependencies(repository, dependencies),
  );
}

function acquireGameSessionMutationLease(
  lockId: string,
  operationId: string,
  ownerId: string,
  repository: GameSessionRepository,
  nowMs: number,
) {
  return acquireGameSessionMutationLeaseImpl(
    lockId,
    operationId,
    ownerId,
    coordination(repository).mutationLocks,
    nowMs,
  );
}

function refreshGameSessionMutationLease(
  lockId: string,
  operationId: string,
  ownerId: string,
  repository: GameSessionRepository,
  nowMs: number,
) {
  return refreshGameSessionMutationLeaseImpl(
    lockId,
    operationId,
    ownerId,
    coordination(repository).mutationLocks,
    nowMs,
  );
}

function releaseGameSessionMutationLease(
  lockId: string,
  operationId: string,
  ownerId: string,
  repository: GameSessionRepository,
) {
  return releaseGameSessionMutationLeaseImpl(
    lockId,
    operationId,
    ownerId,
    coordination(repository).mutationLocks,
  );
}

const ids = {
  create: "00000000-0000-4000-8000-000000000001",
  join: "00000000-0000-4000-8000-000000000002",
  propose: "00000000-0000-4000-8000-000000000003",
  proposeGuest: "00000000-0000-4000-8000-000000000006",
  end: "00000000-0000-4000-8000-000000000004",
  ensure: "00000000-0000-4000-8000-000000000005",
};

const match = (color: "black" | "white" = "white") =>
  matchDocumentFixture({
    version: 2,
    color,
    emojiId: 1,
    aura: "none" as const,
    gameVariant: "Classic",
    fen: "0,0",
    status: "",
    flatMovesString: "",
    timer: "",
  });

function resolveServerValues(value: unknown, nowMs: number): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => resolveServerValues(entry, nowMs));
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const record = value as Record<string, unknown>;
  if (record.kind === "timestamp") {
    return nowMs;
  }
  return Object.fromEntries(
    Object.entries(record).map(([key, entry]) => [
      key,
      resolveServerValues(entry, nowMs),
    ]),
  );
}

function ownershipSnapshot(
  query: ProfileOwnershipQuery,
  ownerByUid: Readonly<Record<string, string | null>>,
): ProfileOwnershipSnapshot {
  const loginOwnerByUid = new Map(
    query.loginUids.map((uid) => {
      const profileId = ownerByUid[uid] || null;
      return [uid, profileId ? { profileId, revision: 1 } : null] as const;
    }),
  );
  const canonicalProfileIdByProfileId = new Map(
    query.profileIds.map((profileId) => [profileId, profileId] as const),
  );
  const profileIds = new Set(
    [
      ...loginOwnerByUid.values(),
      ...canonicalProfileIdByProfileId.values(),
    ].flatMap((owner) =>
      typeof owner === "string"
        ? [owner]
        : owner?.profileId
          ? [owner.profileId]
          : [],
    ),
  );
  return {
    canonicalProfileIdByProfileId,
    loginOwnerByUid,
    loginUidsByProfileId: new Map(
      [...profileIds].map((profileId) => [
        profileId,
        Object.entries(ownerByUid)
          .filter(([, ownerProfileId]) => ownerProfileId === profileId)
          .map(([uid]) => uid)
          .sort(),
      ]),
    ),
    profileById: new Map(
      [...profileIds].map((profileId) => [
        profileId,
        {
          profile: {
            aura: "none" as const,
            emoji: 1,
            eth: "",
            profileId,
            rating: 1500,
            sol: "",
            username: "Alice",
          },
          revision: 1,
        },
      ]),
    ),
  };
}

function repository(initial: Record<string, unknown> = {}, nowMs = 1_000) {
  const values = new Map(Object.entries(initial));
  const patches: Record<string, unknown>[] = [];
  const source: Omit<
    GameSessionRepository,
    | keyof import("../src/gameSessionContracts.ts").GameSessionPort
    | keyof import("../src/repositoryContracts.ts").MatchStatePort
  > &
    LegacyGameplayTestMethods &
    Pick<GameSessionRepository, "readInviteMetadata"> = {
    readInviteMetadata: async (inviteId) =>
      retainedInviteSourceFixture(
        (values.get(`invites/${inviteId}`) ?? null) as Record<
          string,
          unknown
        > | null,
      ),
    getStatePath: async (path) => {
      assert.ok(!/^invites\/[^/]+$/.test(path), "use readInviteMetadata");
      return values.get(path) ?? null;
    },
    patchStateRoot: async (updates) => {
      patches.push(updates);
      for (const [path, raw] of Object.entries(updates)) {
        const value = resolveServerValues(raw, nowMs);
        if (value === null) {
          values.delete(path);
        } else {
          values.set(path, value);
        }
      }
    },
    readProfileOwnershipSnapshot: async (query) =>
      ownershipSnapshot(
        query,
        Object.fromEntries(
          [...values].flatMap(([path, profileId]) => {
            const match = /^players\/([^/]+)\/profile$/.exec(path);
            return match && typeof profileId === "string"
              ? [[match[1], profileId]]
              : [];
          }),
        ),
      ),
    transactStatePath: async (path, updater) => {
      const current = values.get(path) ?? null;
      const decision = updater(current) as {
        commit?: boolean;
        decision?: string;
        value?: unknown;
      };
      if (decision.commit === false) {
        return {
          committed: false,
          ...(decision.decision === undefined
            ? {}
            : { decision: decision.decision }),
          value: current,
        };
      }
      values.set(path, decision.value);
      return {
        committed: true,
        ...(decision.decision === undefined
          ? {}
          : { decision: decision.decision }),
        value: decision.value,
      };
    },
  };
  const result = attachGameplayTestPorts(source);
  return {
    patches,
    repository: result,
    values,
  };
}

function presentation() {
  return { emojiId: 1, aura: "none" as const };
}

test("resolves invite roles from authoritative participant links", async () => {
  const request: ResolveInviteRoleRequest = { inviteId: "abcdefghijk" };
  const base = {
    "invites/abcdefghijk": {
      hostId: "host-login",
      guestId: "guest-login",
    },
    "players/host-login/profile": "profile-host",
    "players/guest-login/profile": "profile-1",
    "players/login-1/profile": "profile-1",
  };

  assert.deepEqual(
    await resolveInviteRole(
      { ...identity, uid: "host-login" },
      request,
      repository(base).repository,
    ),
    {
      ok: true,
      inviteId: request.inviteId,
      hostId: "host-login",
      guestId: "guest-login",
      actorUid: "host-login",
      role: "host",
    },
  );
  assert.equal(
    (await resolveInviteRole(identity, request, repository(base).repository))
      .role,
    "guest",
  );
  const alternateHost = repository({
    ...base,
    "players/login-1/profile": "profile-host",
  });
  assert.equal(
    (await resolveInviteRole(identity, request, alternateHost.repository)).role,
    "host",
  );
  const sharedProfile = repository({
    ...base,
    "players/host-login/profile": "profile-1",
  });
  assert.equal(
    (await resolveInviteRole(identity, request, sharedProfile.repository)).role,
    "host",
  );
  const recoveringIdentity = repository({
    ...base,
    "players/login-1/profile": "profile-stale",
    "players/host-login/profile": "profile-1",
  });
  recoveringIdentity.repository.readProfileOwnershipSnapshot = async (query) =>
    ownershipSnapshot(query, {
      "login-1": "profile-1",
      "host-login": "profile-1",
      "guest-login": "profile-guest",
    });
  assert.equal(
    (await resolveInviteRole(identity, request, recoveringIdentity.repository))
      .role,
    "host",
  );
  const unrelatedIdentity = repository({
    ...base,
    "players/login-1/profile": "profile-other",
  });
  assert.equal(
    (
      await resolveInviteRole(
        {
          ...identity,
        },
        request,
        unrelatedIdentity.repository,
      )
    ).role,
    "watch",
  );
});

test("resolves pending and anonymous invite roles without masking participants", async () => {
  const request: ResolveInviteRoleRequest = { inviteId: "abcdefghijk" };
  const pending = repository({
    "invites/abcdefghijk": { hostId: "host-login", guestId: null },
    "players/host-login/profile": "profile-host",
    "players/login-1/profile": "profile-host",
  });
  assert.equal(
    (await resolveInviteRole({ ...identity }, request, pending.repository))
      .role,
    "host",
  );

  const anonymousHost = repository({
    "invites/abcdefghijk": {
      hostId: "anonymous-host",
      guestId: "guest-login",
    },
    "players/guest-login/profile": "profile-1",
    "players/login-1/profile": "profile-1",
  });
  const guest = await resolveInviteRole(
    identity,
    request,
    anonymousHost.repository,
  );
  assert.equal(guest.role, "guest");
  assert.equal(guest.actorUid, "guest-login");
});

test("uses only canonical D1 evidence for alternate invite roles", async () => {
  const request: ResolveInviteRoleRequest = { inviteId: "abcdefghijk" };
  const base = {
    "invites/abcdefghijk": {
      hostId: "host-login",
      guestId: "guest-login",
    },
    "players/alternate-login/profile": "stale-guest-shadow",
    "players/host-login/profile": "stale-host-shadow",
    "players/guest-login/profile": "stale-guest-shadow",
  };
  const canonicalHost = repository(base).repository;
  canonicalHost.readProfileOwnershipSnapshot = async (query) =>
    ownershipSnapshot(query, {
      "alternate-login": "profile-host",
      "host-login": "profile-host",
      "guest-login": "profile-guest",
    });
  assert.equal(
    (
      await resolveInviteRole(
        { ...identity, uid: "alternate-login" },
        request,
        canonicalHost,
      )
    ).role,
    "host",
  );

  const canonicalGuest = repository(base).repository;
  canonicalGuest.readProfileOwnershipSnapshot = async (query) =>
    ownershipSnapshot(query, {
      "alternate-login": "profile-guest",
      "host-login": "profile-host",
      "guest-login": "profile-guest",
    });
  assert.equal(
    (
      await resolveInviteRole(
        { ...identity, uid: "alternate-login" },
        request,
        canonicalGuest,
      )
    ).role,
    "guest",
  );

  const canonicalUnrelated = repository({
    ...base,
    "players/alternate-login/profile": "profile-host",
  }).repository;
  canonicalUnrelated.readProfileOwnershipSnapshot = async (query) =>
    ownershipSnapshot(query, {
      "alternate-login": "profile-other",
      "host-login": "profile-host",
      "guest-login": "profile-guest",
    });
  assert.equal(
    (
      await resolveInviteRole(
        { ...identity, uid: "alternate-login" },
        request,
        canonicalUnrelated,
      )
    ).role,
    "watch",
  );

  canonicalHost.readInviteMetadata = async (inviteId) => {
    assert.equal(inviteId, "abcdefghijk");
    return retainedInviteSourceFixture(base["invites/abcdefghijk"]);
  };
  assert.equal(
    (
      await resolveInviteRole(
        { ...identity, uid: "alternate-login" },
        request,
        canonicalHost,
      )
    ).role,
    "host",
  );
});

test("preserves password-protected invite read access", async () => {
  const request: ResolveInviteRoleRequest = { inviteId: "abcdefghijk" };
  const pending = {
    "invites/abcdefghijk": {
      hostId: "host-login",
      guestId: null,
      password: "secret",
    },
    "players/host-login/profile": "profile-host",
  };
  await assert.rejects(
    () =>
      resolveInviteRole(
        { ...identity },
        request,
        repository(pending).repository,
      ),
    (error: unknown) => error instanceof AuthApiFailure && error.status === 403,
  );
  const hostAccess = repository({
    ...pending,
    "players/login-1/profile": "profile-host",
  });
  assert.equal(
    (await resolveInviteRole(identity, request, hostAccess.repository)).role,
    "host",
  );

  const completed = repository({
    ...pending,
    "invites/abcdefghijk": {
      ...pending["invites/abcdefghijk"],
      guestId: "guest-login",
    },
    "players/guest-login/profile": "profile-guest",
  });
  assert.equal(
    (await resolveInviteRole({ ...identity }, request, completed.repository))
      .role,
    "watch",
  );
});

test("rejects missing, malformed, and unavailable invite role state", async () => {
  const request: ResolveInviteRoleRequest = { inviteId: "abcdefghijk" };
  await assert.rejects(
    () => resolveInviteRole(identity, request, repository().repository),
    (error: unknown) =>
      error instanceof AuthApiFailure && error.message === "invite-not-found",
  );
  await assert.rejects(
    () =>
      resolveInviteRole(
        identity,
        request,
        repository({
          "invites/abcdefghijk": {
            hostId: "unsafe/host",
            guestId: null,
          },
        }).repository,
      ),
    (error: unknown) =>
      error instanceof TypeError && /invite fixture/.test(error.message),
  );
  for (const malformedInvite of [
    "corrupt",
    { hostId: "host-login", guestId: { corrupt: true } },
  ]) {
    await assert.rejects(
      () =>
        resolveInviteRole(
          identity,
          request,
          repository({
            "invites/abcdefghijk": malformedInvite,
          }).repository,
        ),
      (error: unknown) =>
        error instanceof TypeError && /invite fixture/.test(error.message),
    );
  }
  const unavailable = repository({
    "invites/abcdefghijk": {
      hostId: "host-login",
      guestId: "guest-login",
    },
  }).repository;
  unavailable.readInviteMetadata = async () => {
    throw new Error("state-unavailable");
  };
  await assert.rejects(
    () => resolveInviteRole(identity, request, unavailable),
    /state-unavailable/,
  );

  const ownershipUnavailable = repository({
    "invites/abcdefghijk": {
      hostId: "host-login",
      guestId: "guest-login",
    },
  }).repository;
  ownershipUnavailable.getStatePath = async (path) => {
    if (path === "invites/abcdefghijk") {
      return { hostId: "host-login", guestId: "guest-login" };
    }
    if (path === "players/alternate-login/profile") {
      throw new Error("state-unavailable");
    }
    return null;
  };
  ownershipUnavailable.readProfileOwnershipSnapshot = async () => {
    throw new Error("profile-repository-unavailable");
  };
  await assert.rejects(
    () =>
      resolveInviteRole(
        { ...identity, uid: "alternate-login" },
        request,
        ownershipUnavailable,
      ),
    /profile-ownership-unavailable/,
  );
});

test("serializes invite mutations with expiring owner-fenced leases", async () => {
  const state = repository();
  await acquireGameSessionMutationLease(
    "abcdefghijk",
    ids.create,
    "owner-1",
    state.repository,
    100,
  );
  await assert.rejects(
    () =>
      acquireGameSessionMutationLease(
        "abcdefghijk",
        ids.join,
        "owner-2",
        state.repository,
        101,
      ),
    (error: unknown) =>
      error instanceof AuthApiFailure && error.message === "invite-busy",
  );
  await releaseGameSessionMutationLease(
    "abcdefghijk",
    ids.create,
    "wrong-owner",
    state.repository,
  );
  await acquireGameSessionMutationLease(
    "abcdefghijk",
    ids.join,
    "owner-2",
    state.repository,
    60_101,
  );
  await assert.rejects(
    () =>
      refreshGameSessionMutationLease(
        "abcdefghijk",
        ids.create,
        "owner-1",
        state.repository,
        60_102,
      ),
    (error: unknown) =>
      error instanceof AuthApiFailure && error.message === "invite-lease-lost",
  );
});

test("surfaces release failure after successful leased work", async () => {
  const coordination = createMemoryGameplayCoordinationStores();
  const releaseFailure = new GameSessionMutationLockFailure("release");
  const store: GameSessionMutationLockStore = {
    ...coordination.mutationLocks,
    release: async () => {
      throw releaseFailure;
    },
  };
  const logs: string[] = [];
  await assert.rejects(
    () =>
      withGameSessionMutationLease(
        "abcdefghijk",
        ids.create,
        store,
        async () => "done",
        {
          createOwnerId: () => "owner-1",
          logger: {
            error: (message) => logs.push(String(message)),
            info: () => undefined,
          },
          now: () => 100,
        },
      ),
    (error: unknown) => {
      assert.ok(error instanceof GameSessionMutationLeaseReleaseFailure);
      assert.equal(error.operation, "release");
      assert.equal(error.cause, releaseFailure);
      assert.equal(error.workCompleted, true);
      assert.equal(error.workError, undefined);
      return true;
    },
  );
  assert.equal(logs.length, 1);
  assert.deepEqual(JSON.parse(logs[0]!), {
    event: "game_session_mutation_lock_release_failed",
    inviteId: "abcdefghijk",
    operationId: ids.create,
    releaseCode: "release",
    workCode: "none",
  });
});

test("approval while waiting for the invite lock blocks stale ends and cancellations but preserves legacy ends", async () => {
  const inviteId = "abcdefghijk";
  const request = { operationId: ids.end, inviteId };
  for (const target of [
    { approvedMatchId: inviteId },
    { pendingMatchId: `${inviteId}1` },
    { pendingMatchId: `${inviteId}2` },
  ]) {
    const invite = {
      version: 2,
      hostId: identity.uid,
      guestId: "guest-login",
      hostColor: "white",
      hostRematches: { state: "open", indices: [1] },
    };
    const state = repository({ [`invites/${inviteId}`]: invite });
    const stores = coordination(state.repository);
    let nowMs = 1_000;
    await stores.mutationLocks.acquire(
      { lockId: inviteId, operationId: ids.proposeGuest },
      "other-owner",
      nowMs,
    );
    const waits: number[] = [];
    const dependencies = {
      createOwnerId: () => "end-owner",
      now: () => nowMs,
      wait: async (milliseconds: number) => {
        assert.equal(stores.lockRows.get(inviteId)?.ownerId, "other-owner");
        assert.equal(state.patches.length, 0);
        waits.push(milliseconds);
        nowMs += milliseconds;
        if (waits.length === 2) {
          state.values.set(`invites/${inviteId}`, {
            ...invite,
            guestRematches: { state: "open", indices: [1] },
          });
          await stores.mutationLocks.release(
            { lockId: inviteId, operationId: ids.proposeGuest },
            "other-owner",
          );
        }
      },
    };
    const end = (body: EndRematchRequest) =>
      endRematchSeries(identity, body, state.repository, dependencies);
    const message = target.pendingMatchId
      ? "rematch-no-longer-pending"
      : "rematch-target-changed";
    await assert.rejects(
      end({ ...request, ...target }),
      (error: unknown) =>
        error instanceof AuthApiFailure &&
        error.status === 409 &&
        error.code === "failed-precondition" &&
        error.message === message,
    );
    assert.deepEqual(waits, [100, 200]);
    assert.equal(state.patches.length, 0);
    assert.equal(stores.lockRows.size, 0);

    const response = await end(request);
    assert.deepEqual(response.rematches, { state: "ended", indices: [1] });
    assert.partialDeepStrictEqual(
      state.values.get(`gameplayMutationReceipts/${ids.end}`),
      {
        fingerprint:
          "f43d85538ceebd57faaafe1193e05caeb0c0a62e4695377b64fb08784dd9c847",
      },
    );
    assert.deepEqual(state.patches[0]![`invites/${inviteId}/hostRematches`], {
      state: "ended",
      indices: [1],
    });
    assert.equal(stores.lockRows.size, 0);
    assert.deepEqual(await end(request), response);
    assert.equal(state.patches.length, 1);
  }
});

test("ending bounds busy retries without stealing the active lease or writing", async () => {
  const state = repository();
  const stores = coordination(state.repository);
  let nowMs = 1_000;
  await stores.mutationLocks.acquire(
    { lockId: "abcdefghijk", operationId: ids.proposeGuest },
    "other-owner",
    nowMs,
  );
  const waits: number[] = [];
  await assert.rejects(
    endRematchSeries(
      identity,
      { operationId: ids.end, inviteId: "abcdefghijk" },
      state.repository,
      {
        createOwnerId: () => "end-owner",
        now: () => nowMs,
        wait: async (milliseconds) => {
          waits.push(milliseconds);
          nowMs += milliseconds;
        },
      },
    ),
    (error: unknown) =>
      error instanceof AuthApiFailure && error.message === "invite-busy",
  );
  assert.equal(
    waits.reduce((sum, value) => sum + value, 0),
    5_000,
  );
  assert.ok(waits.every((value) => value <= 1_000));
  assert.equal(stores.lockRows.get("abcdefghijk")?.ownerId, "other-owner");
  assert.equal(state.patches.length, 0);
});

test("ending does not retry failed acquisition or work once the lease is acquired", async () => {
  for (const failurePhase of ["acquire", "work"] as const) {
    const state = repository();
    const stores = coordination(state.repository);
    const error =
      failurePhase === "acquire"
        ? new GameSessionMutationLockFailure("acquire")
        : new AuthApiFailure(409, "aborted", "invite-busy");
    let attempts = 0;
    if (failurePhase === "work") {
      state.repository.readInviteMetadata = async () => {
        attempts += 1;
        throw error;
      };
    }
    await assert.rejects(
      endRematchSeriesImpl(
        identity,
        { operationId: ids.end, inviteId: "abcdefghijk" },
        state.repository,
        {
          mutationLocks:
            failurePhase === "acquire"
              ? {
                  ...stores.mutationLocks,
                  acquire: async () => {
                    attempts += 1;
                    throw error;
                  },
                }
              : stores.mutationLocks,
          now: () => 1_000,
          wait: async () => assert.fail("must not retry"),
        },
      ),
      (caught: unknown) => caught === error,
    );
    assert.equal(attempts, 1);
    assert.equal(stores.lockRows.size, 0);
    assert.equal(state.patches.length, 0);
  }
});

test("other session mutations still reject contention immediately", async () => {
  const state = repository();
  const stores = coordination(state.repository);
  await stores.mutationLocks.acquire(
    { lockId: "abcdefghijk", operationId: ids.end },
    "end-owner",
    1_000,
  );
  await assert.rejects(
    proposeRematch(
      identity,
      { operationId: ids.propose, inviteId: "abcdefghijk", ...presentation() },
      state.repository,
      {
        now: () => 1_000,
        wait: async () => assert.fail("must not retry"),
      },
    ),
    (error: unknown) =>
      error instanceof AuthApiFailure && error.message === "invite-busy",
  );
  assert.equal(state.patches.length, 0);
});

test("release failure wins while retaining a leased work failure", async () => {
  const coordination = createMemoryGameplayCoordinationStores();
  const workFailure = new Error("work-failed");
  const releaseFailure = new GameSessionMutationLockFailure("release");
  const store: GameSessionMutationLockStore = {
    ...coordination.mutationLocks,
    release: async () => {
      throw releaseFailure;
    },
  };
  await assert.rejects(
    () =>
      withGameSessionMutationLease(
        "abcdefghijk",
        ids.create,
        store,
        async () => {
          throw workFailure;
        },
        {
          createOwnerId: () => "owner-1",
          logger: { error: () => undefined, info: () => undefined },
          now: () => 100,
        },
      ),
    (error: unknown) => {
      assert.ok(error instanceof GameSessionMutationLeaseReleaseFailure);
      assert.equal(error.operation, "release");
      assert.equal(error.cause, releaseFailure);
      assert.equal(error.workCompleted, false);
      assert.equal(error.workError, workFailure);
      return true;
    },
  );
});

test("creates and replays one atomic manual invite mutation", async () => {
  const state = repository();
  const tasks: unknown[] = [];
  const request: CreateInviteRequest = {
    operationId: ids.create,
    inviteId: "abcdefghijk",
    ...presentation(),
  };
  const dependencies = {
    createOwnerId: () => crypto.randomUUID(),
    enqueueProfileGameProjection: async (task: unknown) => {
      assert.equal(coordination(state.repository).lockRows.size, 0);
      assert.equal(state.patches.length, 1);
      tasks.push(task);
    },
    now: () => 1_000,
    random: () => 0,
  };
  const first = await createManualInvite(
    identity,
    request,
    state.repository,
    dependencies,
  );
  const replay = await createManualInvite(
    identity,
    request,
    state.repository,
    dependencies,
  );
  assert.deepEqual(replay, first);
  assert.equal(state.patches.length, 1);
  const patch = state.patches[0]!;
  assert.equal(
    (patch["invites/abcdefghijk"] as Record<string, unknown>).hostId,
    identity.uid,
  );
  assert.ok(patch["players/login-1/matches/abcdefghijk"]);
  const receipt = patch[`gameplayMutationReceipts/${ids.create}`] as Record<
    string,
    unknown
  >;
  assert.equal(receipt.requesterUid, identity.uid);
  assert.equal(
    receipt.fingerprint,
    "da85f889ccc2c8671ab2b0d9e912ff57bd392b9508b1dc7f9b7a70c49768e21e",
  );
  assert.ok(patch[`gameplayMutationReceiptExpirations/${ids.create}`]);
  const outboxPath = "profileGameProjectionOutbox/automatch/abcdefghijk";
  assert.equal(patch[`${outboxPath}/schemaVersion`], 2);
  assert.equal(patch[`${outboxPath}/status`], "pending");
  assert.equal(patch[`${outboxPath}/requestId`], ids.create);
  assert.equal(patch[`${outboxPath}/reason`], "manual-invite-created");
  assert.equal(tasks.length, 2);
  await assert.rejects(
    () =>
      createManualInvite(
        { ...identity, uid: "other-login" },
        request,
        state.repository,
        dependencies,
      ),
    (error: unknown) =>
      error instanceof AuthApiFailure && error.message === "operation-conflict",
  );
  await assert.rejects(
    () =>
      createManualInvite(
        identity,
        { ...request, emojiId: 2 },
        state.repository,
        dependencies,
      ),
    (error: unknown) =>
      error instanceof AuthApiFailure && error.message === "operation-conflict",
  );
});

test("rechecks mutation control immediately before the state commit", async () => {
  const state = repository();
  await assert.rejects(
    () =>
      createManualInvite(
        identity,
        {
          operationId: ids.create,
          inviteId: "abcdefghijk",
          ...presentation(),
        },
        state.repository,
        {
          assertMutationAllowed: async () => {
            throw new Error("profile-writes-disabled");
          },
          now: () => 1_000,
          random: () => 0,
        },
      ),
    /profile-writes-disabled/,
  );
  assert.equal(state.patches.length, 0);
  assert.equal(coordination(state.repository).lockRows.size, 0);
});

test("batches a fresh join in guest then host order and replays without another read", async () => {
  const state = repository({
    "invites/abcdefghijk": {
      version: 2,
      hostId: "host-login",
      hostColor: "white",
      guestId: null,
    },
    "players/host-login/profile": "profile-host",
  });
  const batches: Array<
    Parameters<GameSessionRepository["readMatchRecords"]>[0]
  > = [];
  state.repository.readMatchRecords = async (inputs) => {
    batches.push(inputs);
    return [null, match("white")];
  };
  state.repository.readMatchRecord = async () =>
    assert.fail("unexpected scalar read");
  const request: JoinInviteRequest = {
    operationId: ids.join,
    inviteId: "abcdefghijk",
    ...presentation(),
  };
  const response = await joinInvite(identity, request, state.repository, {
    createOwnerId: () => "owner",
    now: () => 1_000,
  });
  assert.deepEqual(response, {
    ok: true,
    inviteId: "abcdefghijk",
    guestId: identity.uid,
    joined: true,
    matchId: "abcdefghijk",
  });
  const patch = state.patches[0]!;
  assert.equal(patch["invites/abcdefghijk/guestId"], identity.uid);
  assert.equal(
    (patch["players/login-1/matches/abcdefghijk"] as Record<string, unknown>)
      .color,
    "black",
  );
  assert.deepEqual(
    await joinInvite(identity, request, state.repository),
    response,
  );
  assert.equal(state.patches.length, 1);
  assert.deepEqual(batches, [
    [
      { playerId: identity.uid, matchId: request.inviteId },
      { playerId: "host-login", matchId: request.inviteId },
    ],
  ]);
});

for (const missing of [false, true]) {
  test(`rejoining a linked guest reads the host only when needed (missing=${missing})`, async () => {
    const inviteId = "abcdefghijk";
    const state = repository({
      [`invites/${inviteId}`]: {
        hostId: "host-login",
        guestId: "guest-login",
        hostColor: "white",
      },
      "players/guest-login/profile": "guest-profile",
      "players/login-1/profile": "guest-profile",
    });
    const reads: string[] = [];
    state.repository.readMatchRecords = async () =>
      assert.fail("unexpected batch");
    state.repository.readMatchRecord = async (key) => {
      assert.equal(key.matchId, inviteId);
      reads.push(key.playerId);
      if (key.playerId === "guest-login")
        return missing ? null : match("black");
      return match("white");
    };
    const result = await joinInvite(
      identity,
      { operationId: ids.join, inviteId, ...presentation() },
      state.repository,
    );
    assert.deepEqual(result, {
      ok: true,
      inviteId,
      joined: true,
      guestId: "guest-login",
      matchId: inviteId,
    });
    assert.deepEqual(
      reads,
      missing ? ["guest-login", "host-login"] : ["guest-login"],
    );
    assert.equal(
      state.values.has(`players/guest-login/matches/${inviteId}`),
      missing,
    );
    assert.equal(
      state.values.has(`players/${identity.uid}/matches/${inviteId}`),
      false,
    );
  });
}

test("a fresh join cannot substitute a stray guest record for a missing host", async () => {
  const inviteId = "abcdefghijk";
  const state = repository({
    [`invites/${inviteId}`]: {
      hostId: "host-login",
      guestId: null,
      hostColor: "white",
    },
    [`players/${identity.uid}/matches/${inviteId}`]: match("black"),
  });
  await assert.rejects(
    joinInvite(
      identity,
      { operationId: ids.join, inviteId, ...presentation() },
      state.repository,
    ),
    /host-match-not-found/,
  );
  assert.equal(state.patches.length, 0);
  assert.equal(coordination(state.repository).lockRows.size, 0);
});

test("does not join a host through the same canonical merged profile", async () => {
  const state = repository({
    "invites/abcdefghijk": {
      version: 2,
      hostId: "host-login",
      hostColor: "white",
      guestId: null,
    },
    "players/host-login/profile": "source-profile",
    "players/login-1/profile": "target-profile",
    "players/host-login/matches/abcdefghijk": match("white"),
  });
  state.repository.readProfileOwnershipSnapshot = async (query) =>
    ownershipSnapshot(query, {
      "host-login": "target-profile",
      [identity.uid]: "target-profile",
    });

  const response = await joinInvite(
    identity,
    {
      operationId: ids.join,
      inviteId: "abcdefghijk",
      ...presentation(),
    },
    state.repository,
    { createOwnerId: () => "owner", now: () => 1_000 },
  );

  assert.deepEqual(response, {
    ok: true,
    inviteId: "abcdefghijk",
    guestId: null,
    joined: false,
    matchId: null,
  });
  assert.equal(state.values.get("invites/abcdefghijk/guestId"), undefined);
});

test("checks merged invite owners after reading the locked invite", async () => {
  const state = repository({
    "invites/abcdefghijk": {
      version: 2,
      hostId: "host-login",
      hostColor: "white",
      guestId: null,
    },
    "players/host-login/matches/abcdefghijk": match("white"),
  });
  const readInviteMetadata = state.repository.readInviteMetadata;
  let inviteRead = false;
  let ownershipReads = 0;
  state.repository.readInviteMetadata = async (...args) => {
    if (args[0] === "abcdefghijk") inviteRead = true;
    return readInviteMetadata(...args);
  };
  state.repository.readProfileOwnershipSnapshot = async (query) => {
    assert.equal(inviteRead, true);
    ownershipReads++;
    return ownershipSnapshot(query, {
      [identity.uid]: "merged-profile",
      "host-login": "merged-profile",
    });
  };

  const response = await joinInvite(
    identity,
    {
      operationId: ids.join,
      inviteId: "abcdefghijk",
      ...presentation(),
    },
    state.repository,
    { createOwnerId: () => "owner", now: () => 1_000 },
  );

  assert.equal(response.joined, false);
  assert.equal(ownershipReads, 1);
  assert.equal(state.values.get("invites/abcdefghijk/guestId"), undefined);
});

test("preserves pending automatch link joining and Telegram projection", async () => {
  const state = repository({
    "invites/auto_abcdefghi": {
      version: 2,
      hostId: "host-login",
      hostColor: "white",
      guestId: null,
    },
    "players/host-login/profile": "profile-host",
    "players/host-login/matches/auto_abcdefghi": match("white"),
    "automatch/auto_abcdefghi": {
      uid: "host-login",
      username: "Bob",
      rating: 1400,
      emojiId: 2,
      telegramDeliveryVersion: 2,
    },
  });
  await joinInvite(
    identity,
    {
      operationId: ids.join,
      inviteId: "auto_abcdefghi",
      ...presentation(),
    },
    state.repository,
    { createOwnerId: () => "owner", now: () => 1_000 },
  );
  const patch = state.patches[0]!;
  assert.equal(patch["automatch/auto_abcdefghi"], null);
  assert.equal(
    patch["telegramAutomatches/auto_abcdefghi/lifecycle"],
    "matched",
  );
  assert.ok(patch["telegramProjectionOutbox/automatch/auto_abcdefghi"]);
});

test("does not join an auto invite after its pending queue is gone", async () => {
  const state = repository({
    "invites/auto_abcdefghi": {
      version: 2,
      hostId: "host-login",
      hostColor: "white",
      guestId: null,
      automatchStateHint: "canceled",
    },
    "players/host-login/profile": "profile-host",
  });
  await assert.rejects(
    () =>
      joinInvite(
        identity,
        {
          operationId: ids.join,
          inviteId: "auto_abcdefghi",
          ...presentation(),
        },
        state.repository,
        { createOwnerId: () => "owner", now: () => 1_000 },
      ),
    (error: unknown) =>
      error instanceof AuthApiFailure &&
      error.message === "automatch-not-pending",
  );
  assert.equal(state.patches.length, 0);
});

test("proposes and ends rematches through participant-owned writes", async () => {
  const baseInvite = {
    version: 2,
    hostId: identity.uid,
    hostColor: "white",
    guestId: "guest-login",
  };
  const proposed = repository({
    "invites/abcdefghijk": baseInvite,
    "players/guest-login/matches/abcdefghijk1": {
      ...match("black"),
      gameVariant: "x".repeat(MAX_GAME_SESSION_GAME_VARIANT_BYTES + 1),
    },
  });
  const proposeRequest: ProposeRematchRequest = {
    operationId: ids.propose,
    inviteId: "abcdefghijk",
    ...presentation(),
  };
  const proposal = await proposeRematch(
    identity,
    proposeRequest,
    proposed.repository,
    { createOwnerId: () => "owner", now: () => 1_000 },
  );
  assert.equal(proposal.matchId, "abcdefghijk1");
  assert.deepEqual(proposal.rematches, { state: "open", indices: [1] });
  assert.equal(proposal.match.gameVariant, "SwappedManaRows");
  assert.notEqual(proposal.match.fen, match("black").fen);
  assert.ok(proposal.match.fen.length > 0);
  assert.ok(
    new TextEncoder().encode(proposal.match.gameVariant).byteLength <=
      MAX_GAME_SESSION_GAME_VARIANT_BYTES,
  );
  assert.ok(proposed.patches[0]!["players/login-1/matches/abcdefghijk1"]);
  assert.deepEqual(
    proposed.patches[0]![
      "profileGameProjectionOutbox/automatch/abcdefghijk/historicalMatches/abcdefghijk"
    ],
    {
      finalizedAtMs: 1_000,
      guestPlayerId: "guest-login",
      hostPlayerId: "login-1",
      source: "transition",
      retryNotBeforeMs: null,
    },
  );

  const descriptorPath =
    "profileGameProjectionOutbox/automatch/abcdefghijk/historicalMatches/abcdefghijk";
  const firstDescriptor = {
    finalizedAtMs: 1_000,
    guestPlayerId: "guest-login",
    hostPlayerId: "login-1",
    source: "transition",
    retryNotBeforeMs: null,
  };
  const secondProposal = repository({
    "invites/abcdefghijk": {
      ...baseInvite,
      hostRematches: { state: "open", indices: [1] },
    },
    "players/login-1/matches/abcdefghijk1": matchDocumentFixture(
      proposal.match,
    ),
    [descriptorPath]: firstDescriptor,
  });
  const guestProposal = await proposeRematch(
    { uid: "guest-login" },
    { ...proposeRequest, operationId: ids.proposeGuest },
    secondProposal.repository,
    { createOwnerId: () => "owner", now: () => 2_000 },
  );
  assert.equal(guestProposal.matchId, "abcdefghijk1");
  assert.equal(
    Object.hasOwn(secondProposal.patches[0]!, descriptorPath),
    false,
  );
  assert.deepEqual(secondProposal.values.get(descriptorPath), firstDescriptor);

  const ended = repository({ "invites/abcdefghijk": baseInvite });
  const endRequest: EndRematchRequest = {
    operationId: ids.end,
    inviteId: "abcdefghijk",
  };
  const end = await endRematchSeries(identity, endRequest, ended.repository, {
    createOwnerId: () => "owner",
    now: () => 1_000,
  });
  assert.deepEqual(end.rematches, { state: "ended", indices: [] });
  assert.deepEqual(ended.patches[0]!["invites/abcdefghijk/hostRematches"], {
    state: "ended",
    indices: [],
  });
  assert.deepEqual(
    ended.patches[0]![
      "profileGameProjectionOutbox/automatch/abcdefghijk/historicalMatches/abcdefghijk"
    ],
    {
      finalizedAtMs: 1_000,
      guestPlayerId: "guest-login",
      hostPlayerId: "login-1",
      source: "transition",
      retryNotBeforeMs: null,
    },
  );

  const endedByGuest = repository({
    "invites/abcdefghijk": {
      ...baseInvite,
      guestRematches: { state: "ended", indices: [1] },
    },
    [descriptorPath]: firstDescriptor,
  });
  const hostEnd = await endRematchSeries(
    identity,
    { ...endRequest, pendingMatchId: "abcdefghijk1" },
    endedByGuest.repository,
    { createOwnerId: () => "owner", now: () => 1_000 },
  );
  assert.deepEqual(hostEnd.rematches, { state: "ended", indices: [] });
  assert.deepEqual(
    endedByGuest.patches[0]!["invites/abcdefghijk/hostRematches"],
    undefined,
  );
  assert.equal(Object.hasOwn(endedByGuest.patches[0]!, descriptorPath), false);
  assert.deepEqual(endedByGuest.values.get(descriptorPath), firstDescriptor);
  assert.equal(
    endedByGuest.patches[0]![
      "profileGameProjectionOutbox/automatch/abcdefghijk/historicalMatches/abcdefghijk1"
    ],
    undefined,
  );

  const endedApproved = repository({
    "invites/abcdefghijk": {
      ...baseInvite,
      hostRematches: { state: "open", indices: [1] },
      guestRematches: { state: "open", indices: [1] },
    },
  });
  await endRematchSeries(identity, endRequest, endedApproved.repository, {
    createOwnerId: () => "owner",
    now: () => 1_000,
  });
  assert.ok(
    endedApproved.patches[0]![
      "profileGameProjectionOutbox/automatch/abcdefghijk/historicalMatches/abcdefghijk1"
    ],
  );
});

test("Play Again cannot propose a different round after another session advances the series", async (t) => {
  const inviteId = "abcdefghijk";
  const state = repository({
    [`invites/${inviteId}`]: {
      hostId: identity.uid,
      guestId: "guest-login",
      hostColor: "white",
      hostRematches: { state: "open", indices: [1] },
      guestRematches: { state: "open", indices: [1] },
    },
  });
  const reads = t.mock.method(state.repository, "readMatchRecords");
  const request = { operationId: ids.propose, inviteId, ...presentation() };
  for (const matchId of [`${inviteId}1`, `${inviteId}3`]) {
    await assert.rejects(
      proposeRematch(identity, { ...request, matchId }, state.repository),
      {
        status: 409,
        code: "failed-precondition",
        message: "rematch-target-changed",
      },
    );
  }
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(state.patches.length, 0);
  assert.equal(coordination(state.repository).lockRows.size, 0);
});

test("a rematch receipt replays only for the requested round", async () => {
  const inviteId = "abcdefghijk";
  const invite = {
    hostId: identity.uid,
    guestId: "guest-login",
    hostColor: "white",
  };
  const state = repository({ [`invites/${inviteId}`]: invite });
  const legacy = { operationId: ids.propose, inviteId, ...presentation() };
  const request = { ...legacy, matchId: `${inviteId}1` };
  const result = await proposeRematch(identity, request, state.repository);
  assert.equal(result.matchId, request.matchId);
  state.values.set(`invites/${inviteId}`, {
    ...invite,
    hostRematches: result.rematches,
    guestRematches: result.rematches,
  });
  assert.deepEqual(
    await proposeRematch(identity, request, state.repository),
    result,
  );
  for (const changed of [legacy, { ...legacy, matchId: `${inviteId}2` }]) {
    await assert.rejects(proposeRematch(identity, changed, state.repository), {
      status: 409,
      code: "failed-precondition",
      message: "operation-conflict",
    });
  }
  assert.equal(state.patches.length, 1);
});

test("End Match targets the last approved round even with a pending proposal", async () => {
  const inviteId = "abcdefghijk";
  const end = { operationId: ids.end, inviteId };
  for (const indices of [[], [1]]) {
    const approvedMatchId = indices.length ? `${inviteId}1` : inviteId;
    const next = indices.length + 1;
    const state = repository({
      [`invites/${inviteId}`]: {
        hostId: identity.uid,
        guestId: "guest-login",
        hostColor: "white",
        hostRematches: { state: "open", indices },
        guestRematches: { state: "open", indices: [...indices, next] },
      },
    });
    const request = { ...end, approvedMatchId };
    const changed = { ...end, approvedMatchId: `${inviteId}${next}` };
    const close = (body: EndRematchRequest) =>
      endRematchSeries(identity, body, state.repository);
    await assert.rejects(close(changed), {
      status: 409,
      code: "failed-precondition",
      message: "rematch-target-changed",
    });
    assert.equal(state.patches.length, 0);
    const response = await close(request);
    assert.deepEqual(response.rematches, { state: "ended", indices });
    assert.deepEqual(
      state.patches[0]![`invites/${inviteId}/hostRematches`],
      response.rematches,
    );
    state.values.delete(`invites/${inviteId}`);
    assert.deepEqual(await close(request), response);
    for (const other of [
      end,
      changed,
      ...(indices.length ? [{ ...end, pendingMatchId: approvedMatchId }] : []),
    ]) {
      await assert.rejects(close(other), {
        status: 409,
        code: "failed-precondition",
        message: "operation-conflict",
      });
    }
    assert.equal(state.patches.length, 1);
  }
});

test("only the proposer can cancel the exact pending rematch", async () => {
  const inviteId = "abcdefghijk";
  const guest = { uid: "guest-login" };
  const state = repository({
    [`invites/${inviteId}`]: {
      hostId: identity.uid,
      guestId: guest.uid,
      hostColor: "white",
      hostRematches: { state: "open", indices: [1] },
      guestRematches: { state: "open", indices: [1, 2] },
    },
  });
  const end = { operationId: ids.end, inviteId };
  const cancel = { ...end, pendingMatchId: `${inviteId}2` };
  const stale = { ...end, pendingMatchId: `${inviteId}1` };
  for (const [actor, request] of [
    [identity, cancel],
    [guest, stale],
  ] as const) {
    await assert.rejects(
      endRematchSeries(actor, request, state.repository),
      (error: unknown) =>
        error instanceof AuthApiFailure &&
        error.status === 409 &&
        error.code === "failed-precondition" &&
        error.message === "rematch-no-longer-pending",
    );
  }
  assert.equal(state.patches.length, 0);

  const response = await endRematchSeries(guest, cancel, state.repository);
  assert.deepEqual(response.rematches, { state: "ended", indices: [1, 2] });
  assert.partialDeepStrictEqual(
    state.values.get(`gameplayMutationReceipts/${ids.end}`),
    {
      fingerprint:
        "d988c3b4a7868f97ea4d15e686290a4b1c145f35c1a9558ddbe731cce15cf907",
    },
  );
  assert.deepEqual(
    state.patches[0]![`invites/${inviteId}/guestRematches`],
    response.rematches,
  );
  assert.deepEqual(
    await endRematchSeries(guest, cancel, state.repository),
    response,
  );
  for (const request of [end, stale]) {
    await assert.rejects(
      endRematchSeries(guest, request, state.repository),
      (error: unknown) =>
        error instanceof AuthApiFailure &&
        error.message === "operation-conflict",
    );
  }
  assert.equal(state.patches.length, 1);
});

test("batches rematch participants in actor order and replays without reading again", async () => {
  for (const role of ["host", "guest"] as const) {
    const actorUid = role === "host" ? identity.uid : "guest-login";
    const opponentUid = role === "host" ? "guest-login" : identity.uid;
    const state = repository({
      "invites/abcdefghijk": {
        version: 2,
        hostId: identity.uid,
        hostColor: "white",
        guestId: "guest-login",
      },
    });
    const batches: Array<
      Parameters<GameSessionRepository["readMatchRecords"]>[0]
    > = [];
    const opponentMatch = matchDocumentFixture(
      match(role === "host" ? "white" : "black"),
    );
    state.repository.readMatchRecords = async (inputs) => {
      batches.push([...inputs]);
      return [null, opponentMatch];
    };
    state.repository.readMatchRecord = async () => {
      throw new Error("unexpected-scalar-match-read");
    };
    const request: ProposeRematchRequest = {
      operationId: ids.propose,
      inviteId: "abcdefghijk",
      ...presentation(),
    };
    const dependencies = { createOwnerId: () => "owner", now: () => 1_000 };

    const result = await proposeRematch(
      { uid: actorUid },
      request,
      state.repository,
      dependencies,
    );
    assert.deepEqual(batches, [
      [
        { playerId: actorUid, matchId: "abcdefghijk1" },
        { playerId: opponentUid, matchId: "abcdefghijk1" },
      ],
    ]);
    assert.equal(result.actorUid, actorUid);
    assert.equal(result.match.color, role === "host" ? "black" : "white");
    assert.equal(result.match.fen, opponentMatch.fen);
    assert.equal(result.match.gameVariant, opponentMatch.gameVariant);
    assert.ok(state.patches[0]![`players/${actorUid}/matches/abcdefghijk1`]);
    const committed = [...state.values];

    assert.deepEqual(
      await proposeRematch(
        { uid: actorUid },
        request,
        state.repository,
        dependencies,
      ),
      result,
    );
    assert.equal(batches.length, 1);
    assert.equal(state.patches.length, 1);
    assert.deepEqual([...state.values], committed);
  }
});

for (const failureStage of [
  "ownership",
  "unavailable",
  "invalid-match",
] as const) {
  test(`rematch ${failureStage} failure preserves read ordering without writes or dispatch`, async () => {
    const state = repository({
      "invites/abcdefghijk": {
        hostId: identity.uid,
        guestId: "guest-login",
        hostColor: "white",
        ...(failureStage === "invalid-match"
          ? {}
          : { hostRematches: { state: "open", indices: [1] } }),
      },
    });
    const ownership = state.repository.readProfileOwnershipSnapshot;
    const reads: string[] = [];
    let projections = 0;
    state.repository.readProfileOwnershipSnapshot = async (query) => {
      reads.push("ownership");
      if (failureStage === "ownership") throw new Error("ownership-failed");
      return ownership(query);
    };
    state.repository.readMatchRecords = async () => {
      reads.push("matches");
      throw new TypeError("match-record-corrupt");
    };

    await assert.rejects(
      proposeRematch(
        identity,
        {
          operationId: ids.propose,
          inviteId: "abcdefghijk",
          ...presentation(),
        },
        state.repository,
        {
          now: () => 1_000,
          enqueueProfileGameProjection: async () => {
            projections++;
          },
        },
      ),
      (error) =>
        failureStage === "invalid-match"
          ? error instanceof TypeError &&
            error.message === "match-record-corrupt"
          : error instanceof AuthApiFailure &&
            error.message ===
              (failureStage === "ownership"
                ? "profile-ownership-unavailable"
                : failureStage === "unavailable"
                  ? "rematch-unavailable"
                  : "rematch-match-invalid"),
    );
    assert.deepEqual(
      reads,
      failureStage === "invalid-match"
        ? ["ownership", "matches"]
        : ["ownership"],
    );
    assert.equal(state.patches.length, 0);
    assert.equal(projections, 0);
  });
}

for (const operation of ["propose", "end"] as const) {
  test(`a stored ${operation} receipt bypasses every rematch domain read`, async () => {
    const state = repository({
      "invites/abcdefghijk": {
        hostId: identity.uid,
        guestId: "guest-login",
        hostColor: "white",
      },
    });
    const run = () =>
      operation === "propose"
        ? proposeRematch(
            identity,
            {
              operationId: ids.propose,
              inviteId: "abcdefghijk",
              ...presentation(),
            },
            state.repository,
            { now: () => 1_000 },
          )
        : endRematchSeries(
            identity,
            { operationId: ids.end, inviteId: "abcdefghijk" },
            state.repository,
            { now: () => 1_000 },
          );
    const response = await run();
    assert.equal(state.patches.length, 1);
    let domainReads = 0;
    const unexpected = async (): Promise<never> => {
      domainReads++;
      throw new Error("unexpected-replay-read");
    };
    state.repository.readInviteMetadata = unexpected;
    state.repository.readProfileOwnershipSnapshot = unexpected;
    state.repository.readMatchRecord = unexpected;
    state.repository.readMatchRecords = unexpected;

    assert.deepEqual(await run(), response);
    assert.equal(domainReads, 0);
    assert.equal(state.patches.length, 1);
  });
}

for (const scenario of [
  "first-proposal",
  "second-proposal",
  "end-base",
  "end-pending",
  "already-ended",
  "history-clock-failed",
] as const) {
  test(`rematch ${scenario} retains lazy history timing before write admission`, async () => {
    const proposes =
      scenario.endsWith("proposal") || scenario === "history-clock-failed";
    const actor =
      scenario === "second-proposal" ? { uid: "guest-login" } : identity;
    const state = repository({
      "invites/abcdefghijk": {
        hostId: identity.uid,
        guestId: "guest-login",
        hostColor: "white",
        ...(scenario === "second-proposal" || scenario === "end-pending"
          ? { hostRematches: { state: "open", indices: [1] } }
          : {}),
        ...(scenario === "already-ended"
          ? { guestRematches: { state: "ended", indices: [1] } }
          : {}),
      },
    });
    const events: string[] = [];
    const failure = new Error("history-clock-failed");
    let historyPhase = false;
    let projections = 0;
    const ready = () => {
      events.push("plan-ready");
      historyPhase = true;
    };
    const readInvite = state.repository.readInviteMetadata;
    state.repository.readInviteMetadata = async (...args) => {
      const invite = await readInvite(...args);
      if (!proposes) ready();
      return invite;
    };
    state.repository.readMatchRecords = async () => {
      ready();
      return [null, null];
    };
    const commit = state.repository.commitSessionChanges;
    state.repository.commitSessionChanges = async (...args) => {
      events.push("commit");
      return commit(...args);
    };
    const dependencies: GameSessionDependencyOverrides = {
      now: () => {
        if (historyPhase) {
          events.push("history-clock");
          if (scenario === "history-clock-failed") throw failure;
        }
        return 1_000;
      },
      assertMutationAllowed: async () => {
        events.push("admit");
        historyPhase = false;
      },
      enqueueProfileGameProjection: async () => {
        projections++;
      },
    };
    const result = proposes
      ? proposeRematch(
          actor,
          {
            operationId: ids.propose,
            inviteId: "abcdefghijk",
            ...presentation(),
          },
          state.repository,
          dependencies,
        )
      : endRematchSeries(
          actor,
          { operationId: ids.end, inviteId: "abcdefghijk" },
          state.repository,
          dependencies,
        );
    if (scenario === "history-clock-failed") {
      await assert.rejects(result, (error) => error === failure);
      assert.deepEqual(events, ["plan-ready", "history-clock"]);
      assert.equal(state.patches.length, 0);
      assert.equal(projections, 0);
    } else {
      await result;
      const hasHistory =
        scenario === "first-proposal" || scenario === "end-base";
      assert.deepEqual(events, [
        "plan-ready",
        ...(hasHistory ? ["history-clock"] : []),
        "admit",
        "commit",
      ]);
      assert.equal(state.patches.length, 1);
      const descriptor =
        state.patches[0]![
          "profileGameProjectionOutbox/automatch/abcdefghijk/historicalMatches/abcdefghijk"
        ];
      assert.equal(descriptor !== undefined, hasHistory);
      if (hasHistory) {
        assert.deepEqual(descriptor, {
          finalizedAtMs: 1_000,
          guestPlayerId: "guest-login",
          hostPlayerId: identity.uid,
          source: "transition",
          retryNotBeforeMs: null,
        });
      }
    }
    assert.equal(coordination(state.repository).lockRows.size, 0);
  });
}

test("a failed rematch batch leaves session state and projections untouched", async () => {
  const state = repository({
    "invites/abcdefghijk": {
      version: 2,
      hostId: identity.uid,
      hostColor: "white",
      guestId: "guest-login",
    },
  });
  const initial = [...state.values];
  const failure = new Error("match-batch-unavailable");
  let reads = 0;
  let projections = 0;
  state.repository.readMatchRecords = async () => {
    reads++;
    throw failure;
  };
  state.repository.readMatchRecord = async () => {
    throw new Error("unexpected-scalar-match-read");
  };

  await assert.rejects(
    proposeRematch(
      identity,
      {
        operationId: ids.propose,
        inviteId: "abcdefghijk",
        ...presentation(),
      },
      state.repository,
      {
        createOwnerId: () => "owner",
        now: () => 1_000,
        enqueueProfileGameProjection: async () => {
          projections++;
        },
      },
    ),
    (error) => error === failure,
  );
  assert.equal(reads, 1);
  assert.equal(projections, 0);
  assert.deepEqual(state.patches, []);
  assert.deepEqual([...state.values], initial);
});

test("does not propose a rematch between one canonical profile", async () => {
  const state = repository({
    "invites/abcdefghijk": {
      version: 2,
      hostId: identity.uid,
      hostColor: "white",
      guestId: "guest-login",
    },
    [`players/${identity.uid}/profile`]: "shared-profile",
    "players/guest-login/profile": "shared-profile",
  });
  await assert.rejects(
    () =>
      proposeRematch(
        identity,
        {
          operationId: ids.propose,
          inviteId: "abcdefghijk",
          ...presentation(),
        },
        state.repository,
        { createOwnerId: () => "owner", now: () => 1_000 },
      ),
    (error: unknown) =>
      error instanceof AuthApiFailure &&
      error.message === "rematch-unavailable",
  );
  assert.equal(state.patches.length, 0);
});

test("linked rematch participants reuse one ownership snapshot for the original actor", async () => {
  for (const role of ["host", "guest"] as const) {
    const actorUid = `${role}-login`;
    const state = repository({
      "invites/abcdefghijk": {
        hostId: "host-login",
        hostColor: "white",
        guestId: "guest-login",
      },
    });
    const ownershipReads: ProfileOwnershipQuery[] = [];
    state.repository.readProfileOwnershipSnapshot = async (query) => {
      ownershipReads.push(query);
      assert.equal(ownershipReads.length, 1);
      return ownershipSnapshot(query, {
        "alternate-login": `profile-${role}`,
        "host-login": "profile-host",
        "guest-login": "profile-guest",
      });
    };

    const response = await proposeRematch(
      { uid: "alternate-login" },
      {
        operationId: ids.propose,
        inviteId: "abcdefghijk",
        ...presentation(),
      },
      state.repository,
      { createOwnerId: () => "owner", now: () => 1_000 },
    );

    assert.equal(response.actorUid, actorUid);
    assert.deepEqual(ownershipReads, [
      {
        loginUids: ["alternate-login", "host-login", "guest-login"],
        profileIds: [],
      },
    ]);
    assert.ok(state.patches[0]![`players/${actorUid}/matches/abcdefghijk1`]);
    assert.deepEqual(
      state.patches[0]![`invites/abcdefghijk/${role}Rematches`],
      {
        state: "open",
        indices: [1],
      },
    );
    assert.equal(
      state.patches[0]!["players/alternate-login/matches/abcdefghijk1"],
      undefined,
    );
  }
});

test("ensures a missing match for an alternate login without duplicating the opponent's opening or timer", async () => {
  const alternate: RequestIdentity = {
    uid: "alternate-login",
  };
  const opening = matchDocumentFixture({
    ...manaTurn(0).guestMatch,
    timer: { state: "running", turnNumber: 2, deadlineAtMs: 10_000 },
  });
  const state = repository({
    "invites/abcdefghijk": {
      hostId: "host-login",
      hostColor: "black",
      guestId: "guest-login",
    },
    "players/host-login/profile": "profile-host",
    "players/guest-login/profile": "profile-guest",
    "players/guest-login/matches/abcdefghijk": opening,
  });
  state.repository.readProfileOwnershipSnapshot = async (query) =>
    ownershipSnapshot(query, {
      "alternate-login": "profile-host",
      "host-login": "profile-host",
      "guest-login": "profile-guest",
    });
  const request: EnsureMatchRequest = {
    operationId: ids.ensure,
    inviteId: "abcdefghijk",
    matchId: "abcdefghijk",
    ...presentation(),
  };
  const response = await ensureParticipantMatch(
    alternate,
    request,
    state.repository,
    { createOwnerId: () => "owner", now: () => 1_000 },
  );
  assert.equal(response.actorUid, "host-login");
  assert.equal(response.created, true);
  assert.equal(response.match.fen, opening.fen);
  assert.equal(response.match.flatMovesString, "");
  assert.deepEqual(response.match.timer, { state: "idle" });
  assert.equal(
    resolveMatchTimerGame(response.match, opening).historyValid,
    true,
  );
  assert.ok(state.patches[0]!["players/host-login/matches/abcdefghijk"]);
});

test("rejects structural mutations for event-owned invites", async () => {
  const state = repository({
    "invites/abcdefghijk": {
      hostId: identity.uid,
      guestId: "guest-login",
      eventId: "event-1",
    },
  });
  await assert.rejects(
    () =>
      endRematchSeries(
        identity,
        { operationId: ids.end, inviteId: "abcdefghijk" },
        state.repository,
        { createOwnerId: () => "owner", now: () => 1_000 },
      ),
    (error: unknown) =>
      error instanceof AuthApiFailure && error.message === "event-owned-invite",
  );
});

test("expires receipts through the injected bounded cleanup operation", async () => {
  assert.equal(GAME_SESSION_MUTATION_RECEIPT_SWEEP_LIMIT, 1000);
  const calls: number[][] = [];
  const count = await sweepGameSessionMutationReceipts(
    {
      async expireReceipts(cutoff, limit) {
        calls.push([cutoff, limit]);
        return 3;
      },
    },
    { now: () => 7 * 24 * 60 * 60 * 1_000 + 100 },
  );
  assert.equal(count, 3);
  assert.deepEqual(calls, [[100, 1000]]);
});
