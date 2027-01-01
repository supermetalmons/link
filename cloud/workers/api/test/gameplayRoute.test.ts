import { wagerRecordFixture } from "./wagerRecordFixture.ts";
import { canonicalQueuePayloadFixture } from "./canonicalQueueFixture.ts";
import { retainedInviteSourceFixture } from "./inviteDocumentFixture.ts";
import { matchDocumentFixture } from "./matchRecordFixture.ts";
import { gameplayTestPort } from "./gameSessionTestPorts.ts";
import type { TestGameplayRepository as GameplayRepository } from "./wagerFrozenTestUtils.ts";
import {
  attachMemoryWagerFrozenStore,
  createTestWagerReservationRuntime,
  readOpenWagerPair,
} from "./wagerFrozenTestUtils.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  WAGER_FROZEN_READ_PATH,
  WAGER_STORAGE_VERSION,
  WAGER_STORAGE_VERSION_HEADER,
} from "@mons/shared/wagers";
import { Game } from "mons-rules";
import {
  MATCH_MOVE_PATH,
  MAX_MATCH_MOVE_REQUEST_BYTES,
  compactMove,
  type MoveInput,
  type SubmitMoveRequest,
} from "@mons/shared/game-sessions";
import { AuthApiFailure } from "../src/authErrors.ts";
import { GameSessionMutationLockFailure } from "../src/gameplayCoordinationD1.ts";
import {
  cancelAutomatch as cancelAutomatchImpl,
  handleGameplayRoute as handleGameplayRouteImpl,
  removeNavigationGame,
} from "../src/gameplayRoute.ts";
import type { RequestIdentity } from "../src/requestIdentity.ts";
import type { GameplayProfile } from "../src/gameplayRepository.ts";
import type { RatingRepository } from "../src/ratingContracts.ts";
import type {
  ProfileOwnershipQuery,
  ProfileOwnershipSnapshot,
} from "../src/profileOwnership.ts";
import {
  createOperationId,
  createWagerReservationOperationId,
  operationFingerprint,
} from "../src/wagerReservationOperations.ts";
import { TELEGRAM_TEST_ENV, withProfileControl } from "./testEnv.ts";
import { createMemoryGameplayCoordinationStores } from "./gameplayCoordinationTestUtils.ts";
import {
  createAutomatchPersistenceStub,
  createAutomatchQueueLookup,
} from "./automatchPersistenceTestUtils.ts";

const env = {
  ...TELEGRAM_TEST_ENV,
  AUTH_RATE_LIMITER: { limit: async () => ({ success: true }) },
  HELIUS_RPC_API_KEY: "test-helius-key",
  NFT_RATE_LIMITER: { limit: async () => ({ success: true }) },
  X_CLIENT_ID: "test-x-client",
  X_CLIENT_SECRET: "test-x-secret",
} as Env;

const identity: RequestIdentity = {
  uid: "login-uid",
};
const AUTOMATCH_OPERATION_ID = "00000000-0000-4000-8000-000000000001";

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

function cancelAutomatch(
  identity: Parameters<typeof cancelAutomatchImpl>[0],
  repository: GameplayRepository,
  dependencies: Partial<Parameters<typeof cancelAutomatchImpl>[2]> = {},
) {
  return cancelAutomatchImpl(identity, repository, {
    mutationLocks: coordinationFor(repository).mutationLocks,
    ...dependencies,
  });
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

type OwnershipState = Readonly<{
  aliasesByProfileId?: Readonly<Record<string, readonly string[]>>;
  ownerByUid?: Readonly<Record<string, string | null>>;
  profilesById?: Readonly<Record<string, GameplayProfile>>;
}>;

function gameplayProfile(profileId: string): GameplayProfile {
  return {
    aura: "none",
    emoji: 1,
    eth: "",
    profileId,
    rating: 0,
    sol: "",
    username: "",
  };
}

function ownershipSnapshot(
  query: ProfileOwnershipQuery,
  state: OwnershipState = {},
): ProfileOwnershipSnapshot {
  const ownerByUid = new Map(
    query.loginUids.map((uid) => {
      const profileId = state.ownerByUid?.[uid] ?? null;
      return [uid, profileId ? { profileId, revision: 1 } : null] as const;
    }),
  );
  const canonicalByProfileId = new Map(
    query.profileIds.map((profileId) => [profileId, profileId] as const),
  );
  const canonicalProfileIds = new Set([
    ...[...ownerByUid.values()].flatMap((owner) =>
      owner ? [owner.profileId] : [],
    ),
    ...canonicalByProfileId.values(),
  ]);
  return {
    canonicalProfileIdByProfileId: canonicalByProfileId,
    loginOwnerByUid: ownerByUid,
    loginUidsByProfileId: new Map(
      [...canonicalProfileIds].map((profileId) => [
        profileId,
        state.aliasesByProfileId?.[profileId] ||
          [...ownerByUid]
            .filter(([, owner]) => owner?.profileId === profileId)
            .map(([uid]) => uid),
      ]),
    ),
    profileById: new Map(
      [...canonicalProfileIds].map((profileId) => [
        profileId,
        {
          profile:
            state.profilesById?.[profileId] || gameplayProfile(profileId),
          revision: 1,
        },
      ]),
    ),
  };
}

function ownershipForLogins(
  query: ProfileOwnershipQuery,
  ownerForUid: (uid: string) => string | null,
  state: Omit<OwnershipState, "ownerByUid"> = {},
): ProfileOwnershipSnapshot {
  return ownershipSnapshot(query, {
    ...state,
    ownerByUid: Object.fromEntries(
      query.loginUids.map((uid) => [uid, ownerForUid(uid)]),
    ),
  });
}

function repository(
  overrides: Partial<GameplayRepository> = {},
): GameplayRepository {
  const transactionValues = new Map<string, unknown>();
  const value: Parameters<typeof attachMemoryWagerFrozenStore>[0] = {
    applyWagerTransferOnce: async () => "applied",
    deleteNavigationGame: async () => "deleted",
    readLoginProfileId: async () => null,
    readProfileOwnershipSnapshot: async (query) => ownershipSnapshot(query),
    getNavigationGame: async () => null,
    getMiningMaterials: async () => ({
      dust: 10,
      slime: 10,
      gum: 10,
      metal: 10,
      ice: 10,
    }),
    getMiningSnapshot: async () => null,
    readState: async () => null,
    patchStateRoot: async () => undefined,
    transactState: async (path, updater) => {
      const current = transactionValues.get(path) ?? null;
      const result = applyTransaction(updater, current);
      if (result.committed) {
        transactionValues.set(path, result.value);
      }
      return result;
    },
    ...overrides,
  };
  const result = attachMemoryWagerFrozenStore(value);
  const session = gameplayTestPort({
    getPath: (path, query, signal) => value.readState(path, query, signal),
    patchRoot: (updates, signal) => value.patchStateRoot(updates, signal),
    transactPath: (path, update, signal) =>
      value.transactState(path, update, signal),
  });
  Object.assign(result, session, overrides);

  result.automatchPersistence =
    overrides.automatchPersistence ||
    createAutomatchPersistenceStub({
      readQueuedByLogins: createAutomatchQueueLookup((...args) =>
        result.readState(...args),
      ),
    });
  return result;
}

function wagerRepository(
  overrides: Partial<GameplayRepository> = {},
): GameplayRepository {
  const value = repository({ readMatchPair: readOpenWagerPair, ...overrides });
  const transactState = value.transactState;
  value.transactState = async (path, updater, signal) => {
    assert.doesNotMatch(path, /^(?:gameplayMutationLocks|matchTimerStarts)\//);
    return transactState(path, updater, signal);
  };
  return value;
}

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

async function modernWagerProposal(
  uid: string,
  material: "dust" | "slime" | "gum" | "metal" | "ice",
  count: number,
) {
  return {
    material,
    count,
    createdAt: 1,
    operationId: await createOperationId(
      "send",
      "invite",
      "invite",
      uid,
      material,
      String(count),
    ),
    reservationOperationId: await createWagerReservationOperationId(
      "send",
      "invite",
      "invite",
      uid,
    ),
  };
}

function miningWithProposal(
  proposal: Awaited<ReturnType<typeof modernWagerProposal>>,
) {
  return {
    frozen: {
      dust: proposal.material === "dust" ? proposal.count : 0,
      slime: proposal.material === "slime" ? proposal.count : 0,
      gum: proposal.material === "gum" ? proposal.count : 0,
      metal: proposal.material === "metal" ? proposal.count : 0,
      ice: proposal.material === "ice" ? proposal.count : 0,
    },
    operations: {
      [proposal.reservationOperationId]: {
        schemaVersion: 1,
        status: "active",
        operation: {
          kind: "send-reserve",
          material: proposal.material,
          requestedCount: proposal.count,
          appliedAtMs: 1,
          count: proposal.count,
          deltas: { [proposal.material]: proposal.count },
          fingerprint: operationFingerprint(
            "send-reserve",
            proposal.material,
            proposal.count,
          ),
        },
      },
    },
  };
}

function context(
  promises: Promise<unknown>[] = [],
): Pick<ExecutionContext, "waitUntil"> {
  return {
    waitUntil(promise) {
      promises.push(promise);
    },
  };
}

function request(
  path: string,
  {
    body,
    method = "POST",
    origin = "https://mons.link",
  }: { body?: unknown; method?: string; origin?: string } = {},
): Request {
  return new Request(`https://api.mons.link${path}`, {
    method,
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      ...(path.startsWith("/wagers/") && path !== WAGER_FROZEN_READ_PATH
        ? { [WAGER_STORAGE_VERSION_HEADER]: WAGER_STORAGE_VERSION }
        : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test("cancels the deterministic UID automatch with exact v2 multipath updates", async () => {
  const patches: Array<Record<string, unknown>> = [];
  const profileProjectionTasks: unknown[] = [];
  let guestReads = 0;
  let queueExists = true;
  const result = await cancelAutomatch(
    identity,
    repository({
      readProfileOwnershipSnapshot: async () => {
        throw new Error("D1 should not be read for a direct UID queue");
      },
      readState: async (path, query) => {
        if (path === "automatch") {
          assert.deepEqual(query, {
            orderBy: "uid",
            equalTo: "login-uid",
            limitToFirst: 2,
          });
          return queueExists
            ? {
                "auto-newer": {
                  uid: identity.uid,
                  profileId: "profile-1",
                  timestamp: 2,
                  telegramDeliveryVersion: 2,
                },
              }
            : null;
        }
        if (path === "automatch/auto-newer") {
          return queueExists
            ? {
                uid: identity.uid,
                profileId: "profile-1",
                timestamp: 2,
                telegramDeliveryVersion: 2,
              }
            : null;
        }
        if (path === "invites/auto-newer") {
          guestReads++;
          return { hostId: identity.uid, guestId: null };
        }
        if (path === "invites/auto-newer/guestId") {
          guestReads++;
          return null;
        }
        if (path === "invites/auto-newer/hostId") return identity.uid;
        assert.fail(`unexpected state path ${path}`);
      },
      patchStateRoot: async (updates) => {
        patches.push(updates);
        if (updates["automatch/auto-newer"] === null) queueExists = false;
      },
    }),
    {
      now: () => 1_000,
      createProjectionRequestId: () => "request-canceled",
      enqueueProfileGameProjection: async (task) => {
        profileProjectionTasks.push(task);
      },
    },
  );
  assert.deepEqual(result, { ok: true });
  assert.equal(guestReads, 1);
  assert.deepEqual(profileProjectionTasks, [
    {
      kind: "automatch-profile-game-projection",
      inviteId: "auto-newer",
      requestId: "request-canceled",
    },
  ]);
  assert.deepEqual(patches, [
    {
      "automatch/auto-newer": null,
      "invites/auto-newer/automatchStateHint": "canceled",
      "invites/auto-newer/automatchCanceledAt": 1_000,
      "profileGameProjectionOutbox/automatch/auto-newer": {
        schemaVersion: 2,
        status: "pending",
        requestId: "request-canceled",
        reason: "automatch-queue",
        historicalMatches: {},
        archiveRetry: null,
        sourceUpdatedAtMs: { kind: "timestamp" },
        lastQueuedAtMs: { kind: "timestamp" },
      },
      "telegramAutomatches/auto-newer/lifecycle": "canceled",
      "telegramAutomatches/auto-newer/updatedAtMs": { kind: "timestamp" },
      "telegramAutomatches/auto-newer/generation": {
        kind: "increment",
        delta: 1,
      },
      "telegramProjectionOutbox/automatch/auto-newer": {
        schemaVersion: 2,
        status: "pending",
        requestId: "request-canceled",
        updatedAtMs: { kind: "timestamp" },
      },
    },
  ]);
});

test("cancels every queue owned by merged logins", async () => {
  const queues = new Map<string, Record<string, unknown>>([
    ["auto-direct", { uid: identity.uid, timestamp: 2 }],
    ["auto-alias", { uid: "alias-uid", timestamp: 1 }],
  ]);
  const result = await cancelAutomatch(
    identity,
    repository({
      readProfileOwnershipSnapshot: async (query) =>
        ownershipForLogins(
          query,
          (uid) =>
            uid === identity.uid || uid === "alias-uid" ? "profile-1" : null,
          { aliasesByProfileId: { "profile-1": [identity.uid, "alias-uid"] } },
        ),
      readState: async (path, query) => {
        if (path === "automatch") {
          const matches = [...queues].filter(
            ([, value]) => value.uid === query?.equalTo,
          );
          return matches.length ? Object.fromEntries(matches) : null;
        }
        const queue = /^automatch\/(.+)$/.exec(path);
        if (queue) return queues.get(queue[1]!) || null;
        const metadata = /^invites\/(.+)$/.exec(path);
        if (metadata && !metadata[1]!.includes("/"))
          return {
            hostId: queues.get(metadata[1]!)?.uid || null,
            guestId: null,
          };
        const invite = /^invites\/(.+)\/(guestId|hostId)$/.exec(path);
        if (invite) {
          return invite[2]! === "guestId"
            ? null
            : queues.get(invite[1]!)?.uid || null;
        }
        return null;
      },
      patchStateRoot: async (updates) => {
        for (const [path, value] of Object.entries(updates)) {
          const queue = /^automatch\/(.+)$/.exec(path);
          if (queue && value === null) queues.delete(queue[1]!);
        }
      },
    }),
    { createProjectionRequestId: () => crypto.randomUUID() },
  );
  assert.deepEqual(result, { ok: true });
  assert.equal(queues.size, 0);
});

test("skips cancellation when a guest wins the invite lease race", async () => {
  const patches: Array<Record<string, unknown>> = [];
  const profileProjectionTasks: unknown[] = [];
  const result = await cancelAutomatch(
    identity,
    repository({
      readProfileOwnershipSnapshot: async (query) =>
        ownershipForLogins(
          query,
          (uid) =>
            uid === identity.uid || uid === "host-uid" ? "profile-1" : null,
          { aliasesByProfileId: { "profile-1": [identity.uid, "host-uid"] } },
        ),
      readState: async (path, query) => {
        if (path === "automatch") {
          assert.ok(query);
          return query?.equalTo === "host-uid"
            ? {
                "auto-race": {
                  uid: "host-uid",
                  profileId: "profile-1",
                  timestamp: 1,
                  telegramDeliveryVersion: 2,
                },
              }
            : null;
        }
        if (path === "automatch/auto-race") {
          return {
            uid: "host-uid",
            profileId: "profile-1",
            timestamp: 1,
            telegramDeliveryVersion: 2,
          };
        }
        if (path === "invites/auto-race")
          return { hostId: "host-uid", guestId: "guest-uid" };
        if (path === "invites/auto-race/guestId") return "guest-uid";
        if (path === "invites/auto-race/hostId") return "host-uid";
        assert.fail(`unexpected state path ${path}`);
      },
      patchStateRoot: async (updates) => {
        patches.push(updates);
      },
    }),
    {
      now: () => 1_000,
      createProjectionRequestId: () => "request-canceled",
      enqueueProfileGameProjection: async (task) => {
        profileProjectionTasks.push(task);
      },
    },
  );
  assert.deepEqual(result, { ok: false });
  assert.deepEqual(patches, []);
  assert.deepEqual(profileProjectionTasks, []);
});

test("shared cancellation rejects changed queue timestamps and versions", async (t) => {
  const discovered = {
    uid: identity.uid,
    timestamp: 1,
    telegramDeliveryVersion: 2,
  };
  for (const [name, current] of [
    ["timestamp", { ...discovered, timestamp: 2 }],
    ["version", { ...discovered, telegramDeliveryVersion: null }],
  ] as const) {
    await t.test(name, async () => {
      let patches = 0;
      const tasks: unknown[] = [];
      const result = await cancelAutomatch(
        identity,
        repository({
          readState: async (path, query) => {
            if (path === "automatch") {
              assert.deepEqual(query, {
                orderBy: "uid",
                equalTo: identity.uid,
                limitToFirst: 2,
              });
              return { auto_changed: discovered };
            }
            if (path === "automatch/auto_changed") return current;
            if (path === "invites/auto_changed")
              return { hostId: identity.uid, guestId: null };
            if (path === "invites/auto_changed/guestId") return null;
            if (path === "invites/auto_changed/hostId") return identity.uid;
            assert.fail(`unexpected state path ${path}`);
          },
          patchStateRoot: async () => {
            patches += 1;
          },
        }),
        {
          createProjectionRequestId: () => "changed-request",
          enqueueProfileGameProjection: async (task) => {
            tasks.push(task);
          },
          enqueueTelegramProjection: async (task) => {
            tasks.push(task);
          },
        },
      );
      assert.deepEqual(result, { ok: false });
      assert.equal(patches, 0);
      assert.deepEqual(tasks, []);
    });
  }
});

test("cancels an alternate-login legacy queue without a root scan", async () => {
  const queries: unknown[] = [];
  const patches: Array<Record<string, unknown>> = [];
  let ownershipChanged = false;
  let ownershipReads = 0;
  let queueExists = true;
  const result = await cancelAutomatch(
    identity,
    repository({
      readProfileOwnershipSnapshot: async (query) => {
        ownershipReads++;
        if (ownershipChanged) {
          throw new Error("ownership must not be revalidated");
        }
        return ownershipForLogins(
          query,
          (uid) =>
            uid === identity.uid || uid === "legacy-login" ? "profile-1" : null,
          {
            aliasesByProfileId: {
              "profile-1": [identity.uid, "legacy-login"],
            },
          },
        );
      },
      readState: async (path, query) => {
        if (path === "automatch") {
          queries.push(query);
          return query?.equalTo === "legacy-login" && queueExists
            ? {
                "auto-alias": {
                  uid: "legacy-login",
                  profileId: "",
                  timestamp: 1,
                },
              }
            : null;
        }
        if (path === "automatch/auto-alias") {
          ownershipChanged = true;
          return {
            uid: "legacy-login",
            profileId: "",
            timestamp: 1,
          };
        }
        if (path === "invites/auto-alias")
          return { hostId: "legacy-login", guestId: null };
        if (path === "invites/auto-alias/guestId") return null;
        if (path === "invites/auto-alias/hostId") return "legacy-login";
        assert.fail(`unexpected state path ${path}`);
      },
      patchStateRoot: async (updates) => {
        patches.push(updates);
        if (updates["automatch/auto-alias"] === null) queueExists = false;
      },
    }),
    { createProjectionRequestId: () => "request-canceled" },
  );
  assert.deepEqual(result, { ok: true });
  assert.equal(queries.length, 3);
  assert.equal(ownershipReads, 1);
  assert.equal(patches.length, 1);
  assert.equal(patches[0]!["automatch/auto-alias"], null);
});

test("returns false without writes for missing queues and existing guests", async () => {
  let patches = 0;
  const missing = await cancelAutomatch(
    identity,
    repository({
      readState: async (path) =>
        path === "players/login-uid/profile" ? "profile" : null,
      patchStateRoot: async () => {
        patches++;
      },
    }),
  );
  assert.deepEqual(missing, { ok: false });

  const joined = await cancelAutomatch(
    identity,
    repository({
      readState: async (path) => {
        if (path === "players/login-uid/profile") return "profile";
        if (path === "automatch") return { invite: {} };
        if (path === "automatch/invite") return {};
        if (path === "invites/invite/guestId") return "guest";
        return null;
      },
      patchStateRoot: async () => {
        patches++;
      },
    }),
  );
  assert.deepEqual(joined, { ok: false });
  assert.equal(patches, 0);
});

test("keeps automatches without Telegram delivery free of Telegram updates", async () => {
  const patches: Array<Record<string, unknown>> = [];
  const profileProjectionTasks: unknown[] = [];
  let queueExists = true;
  const result = await cancelAutomatch(
    identity,
    repository({
      readState: async (path) => {
        if (path === "players/login-uid/profile") return "profile";
        if (path === "automatch") {
          return queueExists
            ? {
                "auto-legacy": {
                  uid: identity.uid,
                  profileId: "profile",
                  timestamp: 1,
                  telegramDeliveryVersion: null,
                },
              }
            : null;
        }
        if (path === "automatch/auto-legacy") {
          return {
            uid: identity.uid,
            profileId: "profile",
            timestamp: 1,
            telegramDeliveryVersion: null,
          };
        }
        if (path === "invites/auto-legacy")
          return { hostId: identity.uid, guestId: null };
        if (path === "invites/auto-legacy/guestId") return null;
        if (path === "invites/auto-legacy/hostId") return identity.uid;
        return null;
      },
      patchStateRoot: async (updates) => {
        patches.push(updates);
        if (updates["automatch/auto-legacy"] === null) queueExists = false;
      },
    }),
    {
      now: () => 1_000,
      createProjectionRequestId: () => "legacy-request",
      enqueueProfileGameProjection: async (task) => {
        profileProjectionTasks.push(task);
      },
    },
  );
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(patches, [
    {
      "automatch/auto-legacy": null,
      "invites/auto-legacy/automatchStateHint": "canceled",
      "invites/auto-legacy/automatchCanceledAt": 1_000,
      "profileGameProjectionOutbox/automatch/auto-legacy": {
        schemaVersion: 2,
        status: "pending",
        requestId: "legacy-request",
        reason: "automatch-queue",
        historicalMatches: {},
        archiveRetry: null,
        sourceUpdatedAtMs: { kind: "timestamp" },
        lastQueuedAtMs: { kind: "timestamp" },
      },
    },
  ]);
  assert.deepEqual(profileProjectionTasks, [
    {
      kind: "automatch-profile-game-projection",
      inviteId: "auto-legacy",
      requestId: "legacy-request",
    },
  ]);
});

test("preserves every navigation precondition outcome", async () => {
  const basePaths = async (path: string): Promise<unknown> => {
    if (path === "players/login-uid/profile") return "profile-1";
    if (path === "invites/invite-1") return {};
    if (path === "automatch/invite-1") return null;
    return null;
  };
  const cases: Array<{
    name: string;
    identity?: RequestIdentity;
    inviteId?: string;
    repo: Partial<GameplayRepository>;
    expected: unknown;
  }> = [
    {
      name: "profile unresolved",
      identity: { uid: "login-uid" },
      repo: {
        readState: async () => null,
        readLoginProfileId: async () => null,
      },
      expected: {
        ok: true,
        skipped: true,
        reason: "profile-unresolved",
        inviteId: "invite-1",
      },
    },
    {
      name: "invite missing",
      repo: {
        readState: async (path) =>
          path === "players/login-uid/profile" ? "profile-1" : null,
      },
      expected: {
        ok: true,
        skipped: true,
        reason: "invite-missing",
        inviteId: "invite-1",
      },
    },
    {
      name: "invite active",
      repo: {
        readState: async (path) =>
          path === "players/login-uid/profile"
            ? "profile-1"
            : path === "invites/invite-1"
              ? { guestId: "guest" }
              : null,
      },
      expected: {
        ok: true,
        skipped: true,
        reason: "invite-active",
        inviteId: "invite-1",
      },
    },
    {
      name: "pending automatch",
      inviteId: "auto_invite1",
      repo: {
        readState: async (path) =>
          path === "players/login-uid/profile"
            ? "profile-1"
            : path === "invites/auto_invite1"
              ? { automatchStateHint: "pending" }
              : path === "automatch/auto_invite1"
                ? { uid: identity.uid, timestamp: 1 }
                : null,
      },
      expected: {
        ok: true,
        skipped: true,
        reason: "pending-automatch",
        inviteId: "auto_invite1",
      },
    },
    {
      name: "game missing",
      repo: { readState: basePaths, getNavigationGame: async () => null },
      expected: {
        ok: true,
        skipped: true,
        deleted: false,
        reason: "not-found",
        inviteId: "invite-1",
      },
    },
    {
      name: "game active",
      repo: {
        readState: basePaths,
        getNavigationGame: async () => ({
          status: "active",
        }),
      },
      expected: {
        ok: true,
        skipped: true,
        deleted: false,
        reason: "status-active",
        inviteId: "invite-1",
      },
    },
  ];
  for (const entry of cases) {
    assert.deepEqual(
      await removeNavigationGame(
        entry.identity || identity,
        entry.inviteId || "invite-1",
        repository({
          readLoginProfileId: async () => "profile-1",
          ...entry.repo,
        }),
      ),
      entry.expected,
      entry.name,
    );
  }
});

test("fails closed before removing a D1 game when ownership is unavailable", async () => {
  await assert.rejects(
    () =>
      removeNavigationGame(
        identity,
        "invite-1",
        repository({
          readState: async () => {
            throw new Error("state-unavailable");
          },
          readLoginProfileId: async () => {
            throw new Error("profile-storage-unavailable");
          },
        }),
      ),
    /profile-ownership-unavailable/,
  );
});

test("routes authenticated CORS and rejects methods before authentication", async () => {
  const preflight = await handleGameplayRoute(
    request("/automatch/cancel", { method: "OPTIONS" }),
    env,
    context(),
  );
  assert.equal(preflight.status, 204);
  assert.equal(
    preflight.headers.get("Access-Control-Allow-Origin"),
    "https://mons.link",
  );

  let verifications = 0;
  const rejected = await handleGameplayRoute(
    request("/automatch/cancel", { method: "GET" }),
    env,
    context(),
    {
      verifyIdentity: async () => {
        verifications++;
        return identity;
      },
    },
  );
  assert.equal(rejected.status, 405);
  assert.equal(verifications, 0);

  const forbidden = await handleGameplayRoute(
    request("/automatch/cancel", {
      method: "OPTIONS",
      origin: "https://evil.test",
    }),
    env,
    context(),
  );
  assert.equal(forbidden.status, 403);

  const started = await handleGameplayRoute(
    request(`/automatch/start?operationId=${AUTOMATCH_OPERATION_ID}`, {
      body: { emojiId: 7, aura: "rainbow" },
    }),
    env,
    context(),
    {
      repository: repository({
        readProfileOwnershipSnapshot: async (query) => ownershipSnapshot(query),
        readState: async (path, query) => {
          if (path.startsWith("gameplayMutationReceipts/")) {
            return null;
          }
          if (path === "automatch/auto_existing") {
            return { uid: identity.uid };
          }
          if (path === "invites/auto_existing") {
            return {
              hostId: identity.uid,
              guestId: null,
              automatchStateHint: "pending",
            };
          }
          assert.equal(path, "automatch");
          assert.deepEqual(query, {
            orderBy: "uid",
            equalTo: identity.uid,
            limitToFirst: 2,
          });
          return { auto_existing: { uid: identity.uid } };
        },
      }),
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(started.status, 200);
  assert.match(started.headers.get("Server-Timing") || "", /\bauth;dur=\d/);
  assert.match(started.headers.get("Server-Timing") || "", /\btotal;dur=\d/);
  assert.match(
    started.headers.get("Server-Timing") || "",
    /\bd1;desc="\d+ calls"/,
  );
  assert.equal(started.headers.get("Timing-Allow-Origin"), "https://mons.link");
  assert.equal(
    started.headers.get("Access-Control-Expose-Headers"),
    "Retry-After, Server-Timing",
  );
  assert.deepEqual(await started.json(), {
    ok: true,
    inviteId: "auto_existing",
    mode: "pending",
    matchedImmediately: false,
  });
});

test("automatch authentication failures retain timing headers without parsing the body", async () => {
  const input = new Request("https://api.mons.link/automatch/start", {
    method: "POST",
    headers: { Origin: "https://mons.link" },
    body: "invalid-json",
  });
  let verifications = 0;
  const response = await handleGameplayRoute(input, env, context(), {
    verifyIdentity: async () => {
      verifications++;
      throw new AuthApiFailure(
        401,
        "unauthenticated",
        "authentication-required",
      );
    },
  });
  assert.equal(response.status, 401);
  assert.equal(verifications, 1);
  assert.equal(input.bodyUsed, false);
  assert.deepEqual(await response.json(), {
    ok: false,
    error: "unauthenticated",
    message: "authentication-required",
  });
  assert.match(response.headers.get("Server-Timing") || "", /\bauth;dur=\d/);
  assert.match(response.headers.get("Server-Timing") || "", /\btotal;dur=\d/);
  assert.match(
    response.headers.get("Server-Timing") || "",
    /\bd1;desc="\d+ calls"/,
  );
  assert.equal(
    response.headers.get("Timing-Allow-Origin"),
    "https://mons.link",
  );
  assert.equal(
    response.headers.get("Access-Control-Expose-Headers"),
    "Retry-After, Server-Timing",
  );
});

test("rejects invalid automatch operation IDs before rate limiting", async () => {
  let rateLimitCalls = 0;
  const rateLimitedEnv = {
    ...env,
    AUTH_RATE_LIMITER: {
      limit: async () => {
        rateLimitCalls++;
        return { success: true };
      },
    },
  } as Env;
  for (const path of [
    "/automatch/start",
    "/automatch/start?operationId=invalid",
    `/automatch/start?operationId=${AUTOMATCH_OPERATION_ID}&operationId=${AUTOMATCH_OPERATION_ID}`,
  ]) {
    const response = await handleGameplayRoute(
      request(path, { body: { emojiId: 7, aura: "rainbow" } }),
      rateLimitedEnv,
      context(),
      { verifyIdentity: async () => identity },
    );
    assert.equal(response.status, 400);
  }
  assert.equal(rateLimitCalls, 0);
});

test("validates automatch operation IDs before the frozen-write gate", async () => {
  let rateLimitCalls = 0;
  let repositoryReads = 0;
  let repositoryWrites = 0;
  const frozenEnv = withProfileControl(
    {
      ...env,
      AUTH_RATE_LIMITER: {
        limit: async () => {
          rateLimitCalls++;
          return { success: true };
        },
      },
    } as Env,
    "frozen",
  );
  const dependencies = {
    repository: repository({
      readState: async () => {
        repositoryReads++;
        return null;
      },
      patchStateRoot: async () => {
        repositoryWrites++;
      },
    }),
    verifyIdentity: async () => identity,
  };

  const missing = await handleGameplayRoute(
    request("/automatch/start", {
      body: { emojiId: 7, aura: "rainbow" },
    }),
    frozenEnv,
    context(),
    dependencies,
  );
  assert.equal(missing.status, 400);
  assert.deepEqual(await missing.json(), {
    ok: false,
    error: "invalid-argument",
    message: "invalid-request",
  });

  const valid = await handleGameplayRoute(
    request(`/automatch/start?operationId=${AUTOMATCH_OPERATION_ID}`, {
      body: { emojiId: 7, aura: "rainbow" },
    }),
    frozenEnv,
    context(),
    dependencies,
  );
  assert.equal(valid.status, 503);
  assert.equal(valid.headers.get("Retry-After"), "60");
  assert.deepEqual(await valid.json(), {
    ok: false,
    error: "unavailable",
    message: "profile-writes-disabled",
  });
  assert.equal(rateLimitCalls, 0);
  assert.equal(repositoryReads, 0);
  assert.equal(repositoryWrites, 0);
});

test("rejects a rate-limited automatch start before repository access", async () => {
  let rateLimitCalls = 0;
  let repositoryReads = 0;
  let repositoryWrites = 0;
  const response = await handleGameplayRoute(
    request(`/automatch/start?operationId=${AUTOMATCH_OPERATION_ID}`, {
      body: { emojiId: 7, aura: "rainbow" },
    }),
    {
      ...env,
      AUTH_RATE_LIMITER: {
        limit: async (input) => {
          rateLimitCalls++;
          assert.deepEqual(input, { key: `game-session:${identity.uid}` });
          return { success: false };
        },
      },
    } as Env,
    context(),
    {
      repository: repository({
        readState: async () => {
          repositoryReads++;
          return null;
        },
        patchStateRoot: async () => {
          repositoryWrites++;
        },
      }),
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), {
    ok: false,
    error: "resource-exhausted",
    message: "Too many game session attempts.",
  });
  assert.equal(rateLimitCalls, 1);
  assert.equal(repositoryReads, 0);
  assert.equal(repositoryWrites, 0);
});

test("freezes gameplay mutations while keeping gameplay reads available", async () => {
  let repositoryWrites = 0;
  const frozenEnv = withProfileControl(env, "frozen");
  const mutation = await handleGameplayRoute(
    request("/automatch/cancel", { body: {} }),
    frozenEnv,
    context(),
    {
      repository: repository({
        readState: async () => {
          repositoryWrites++;
          return null;
        },
      }),
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(mutation.status, 503);
  assert.equal(mutation.headers.get("Retry-After"), "60");
  assert.deepEqual(await mutation.json(), {
    ok: false,
    error: "unavailable",
    message: "profile-writes-disabled",
  });
  assert.equal(repositoryWrites, 0);

  const read = await handleGameplayRoute(
    request("/navigation/games/read", {
      body: { limit: 10, cursor: null },
    }),
    frozenEnv,
    context(),
    {
      repository: repository({
        readState: async (path) =>
          path === `players/${identity.uid}/profile` ? "profile-1" : null,
      }),
      readNavigationPage: async () => ({
        ok: true,
        items: [],
        nextCursor: null,
        hasMore: false,
      }),
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(read.status, 200);
});

test("committed gameplay does not wait for projection Queues", async () => {
  let releaseQueue: (() => void) | undefined;
  const blockedQueue = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });
  const background: Promise<unknown>[] = [];
  const profileProjectionTasks: unknown[] = [];
  const response = await handleGameplayRoute(
    request(`/automatch/start?operationId=${AUTOMATCH_OPERATION_ID}`, {
      body: { emojiId: 7, aura: "rainbow" },
    }),
    {
      ...env,
      TELEGRAM_PROJECTION_QUEUE: {
        ...env.TELEGRAM_PROJECTION_QUEUE,
        send: async () => {
          await blockedQueue;
          return {
            metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
          };
        },
      },
      PROFILE_GAME_PROJECTION_QUEUE: {
        ...env.PROFILE_GAME_PROJECTION_QUEUE,
        send: async (task) => {
          profileProjectionTasks.push(canonicalQueuePayloadFixture(task));
          return {
            metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
          };
        },
      },
    },
    context(background),
    {
      automatch: {
        createProjectionRequestId: () => "request-1",
        random: () => 0,
      },
      repository: repository({
        readProfileOwnershipSnapshot: async (query) => ownershipSnapshot(query),
        readState: async () => null,
      }),
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(response.status, 200);
  assert.equal(background.length, 2);
  releaseQueue?.();
  await Promise.all(background);
  assert.deepEqual(profileProjectionTasks, [
    {
      kind: "automatch-profile-game-projection",
      inviteId: "auto_aaaaaaaaaaa",
      requestId: "request-1",
    },
  ]);
});

test("routes strict authenticated structural game-session mutations", async () => {
  const patches: Record<string, unknown>[] = [];
  const tasks: unknown[] = [];
  const response = await handleGameplayRoute(
    request("/invites/create", {
      body: {
        operationId: "00000000-0000-4000-8000-000000000001",
        inviteId: "abcdefghijk",
        emojiId: 7,
        aura: "rainbow",
      },
    }),
    env,
    context(),
    {
      gameSession: {
        createOwnerId: () => "owner-1",
        enqueueProfileGameProjection: async (task) => {
          tasks.push(task);
        },
        now: () => 1_000,
        random: () => 0,
      },
      repository: repository({
        patchStateRoot: async (updates) => {
          patches.push(updates);
        },
      }),
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    inviteId: "abcdefghijk",
    hostId: identity.uid,
    matchId: "abcdefghijk",
  });
  assert.equal(patches.length, 1);
  assert.deepEqual(tasks, [
    {
      kind: "automatch-profile-game-projection",
      inviteId: "abcdefghijk",
      requestId: "00000000-0000-4000-8000-000000000001",
    },
  ]);

  const malformed = await handleGameplayRoute(
    request("/rematches/end", {
      body: { inviteId: "abcdefghijk" },
    }),
    env,
    context(),
    { verifyIdentity: async () => identity },
  );
  assert.equal(malformed.status, 400);
});

test("End Match returns the target conflict when another round was approved", async () => {
  const inviteId = "abcdefghijk";
  const response = await handleGameplayRoute(
    request("/rematches/end", {
      body: {
        operationId: "00000000-0000-4000-8000-000000000004",
        inviteId,
        approvedMatchId: inviteId,
      },
    }),
    env,
    context(),
    {
      verifyIdentity: async () => identity,
      repository: repository({
        readInviteMetadata: async () =>
          retainedInviteSourceFixture({
            hostId: identity.uid,
            guestId: "guest-login",
            hostColor: "white",
            hostRematches: { state: "open", indices: [1] },
            guestRematches: { state: "open", indices: [1] },
          }),
      }),
    },
  );
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), {
    ok: false,
    error: "failed-precondition",
    message: "rematch-target-changed",
  });
});

test("logs typed coordination failures while keeping responses sanitized", async () => {
  const failures: Array<{ operation: string; store: string }> = [];
  const routeFailures: string[] = [];
  const coordination = createMemoryGameplayCoordinationStores();
  coordination.mutationLocks.acquire = async () => {
    throw new GameSessionMutationLockFailure("acquire");
  };
  const response = await handleGameplayRoute(
    request("/invites/create", {
      body: {
        operationId: "00000000-0000-4000-8000-000000000001",
        inviteId: "abcdefghijk",
        emojiId: 7,
        aura: "rainbow",
      },
    }),
    env,
    context(),
    {
      coordination,
      logCoordinationFailure: (record) => failures.push(record),
      logFailure: (kind) => routeFailures.push(kind),
      repository: repository(),
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    ok: false,
    error: "unavailable",
    message: "gameplay-service-unavailable",
  });
  assert.deepEqual(failures, [
    { operation: "acquire", store: "mutation-lock" },
  ]);
  assert.deepEqual(routeFailures, ["gameplay-service-unavailable"]);

  const releaseCoordination = createMemoryGameplayCoordinationStores();
  releaseCoordination.mutationLocks.release = async () => {
    throw new GameSessionMutationLockFailure("release");
  };
  const releaseResponse = await handleGameplayRoute(
    request("/invites/create", {
      body: {
        operationId: "00000000-0000-4000-8000-000000000002",
        inviteId: "bcdefghijkl",
        emojiId: 7,
        aura: "rainbow",
      },
    }),
    env,
    context(),
    {
      coordination: releaseCoordination,
      gameSession: {
        logger: { error: () => undefined, info: () => undefined },
        random: () => 0,
      },
      logCoordinationFailure: (record) => failures.push(record),
      logFailure: (kind) => routeFailures.push(kind),
      repository: repository(),
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(releaseResponse.status, 503);
  assert.deepEqual(await releaseResponse.json(), {
    ok: false,
    error: "unavailable",
    message: "gameplay-service-unavailable",
  });
  assert.deepEqual(failures, [
    { operation: "acquire", store: "mutation-lock" },
    { operation: "release", store: "mutation-lock" },
  ]);
  assert.deepEqual(routeFailures, [
    "gameplay-service-unavailable",
    "gameplay-service-unavailable",
  ]);

  const timerResponse = await handleGameplayRoute(
    request("/matches/timer/start", {
      body: {
        playerId: identity.uid,
        opponentId: "opponent-uid",
        matchId: "match-1",
        inviteId: "match-1",
      },
    }),
    env,
    context(),
    {
      logCoordinationFailure: (record) => failures.push(record),
      logFailure: (kind) => routeFailures.push(kind),
      repository: repository({
        readState: async () => ({
          hostId: identity.uid,
          guestId: "opponent-uid",
        }),
      }),
      timer: {
        startCanonical: async () => {
          throw new Error("timer-service-unavailable");
        },
      },
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(timerResponse.status, 503);
  assert.deepEqual(await timerResponse.json(), {
    ok: false,
    error: "unavailable",
    message: "gameplay-service-unavailable",
  });
  assert.deepEqual(failures, [
    { operation: "acquire", store: "mutation-lock" },
    { operation: "release", store: "mutation-lock" },
  ]);
  assert.deepEqual(routeFailures, [
    "gameplay-service-unavailable",
    "gameplay-service-unavailable",
    "gameplay-service-unavailable",
  ]);
});

test("routes authoritative invite role reads without mutation rate limiting", async () => {
  let rateLimitCalls = 0;
  const roleEnv = {
    ...env,
    AUTH_RATE_LIMITER: {
      limit: async () => {
        rateLimitCalls += 1;
        return { success: true };
      },
    },
  } as Env;
  const response = await handleGameplayRoute(
    request("/invites/role/read", { body: { inviteId: "abcdefghijk" } }),
    roleEnv,
    context(),
    {
      repository: repository({
        readProfileOwnershipSnapshot: async (query) =>
          ownershipForLogins(query, (uid) =>
            uid === identity.uid || uid === "guest-login"
              ? "profile-1"
              : uid === "host-login"
                ? "profile-host"
                : null,
          ),
        readState: async (path) => {
          if (path === "invites/abcdefghijk") {
            return { hostId: "host-login", guestId: "guest-login" };
          }
          return null;
        },
      }),
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    inviteId: "abcdefghijk",
    hostId: "host-login",
    guestId: "guest-login",
    actorUid: "guest-login",
    role: "guest",
  });
  assert.equal(rateLimitCalls, 0);

  const invalid = await handleGameplayRoute(
    request("/invites/role/read", {
      body: { inviteId: "abcdefghijk", extra: true },
    }),
    env,
    context(),
    { verifyIdentity: async () => identity },
  );
  assert.equal(invalid.status, 400);

  const missing = await handleGameplayRoute(
    request("/invites/role/read", { body: { inviteId: "abcdefghijk" } }),
    env,
    context(),
    {
      repository: repository(),
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(missing.status, 404);

  const protectedInvite = await handleGameplayRoute(
    request("/invites/role/read", { body: { inviteId: "abcdefghijk" } }),
    env,
    context(),
    {
      repository: repository({
        readState: async (path) => {
          if (path === "invites/abcdefghijk") {
            return {
              hostId: "host-login",
              guestId: null,
              password: "secret",
            };
          }
          if (path === "players/login-uid/profile") return "profile-1";
          if (path === "players/host-login/profile") return "profile-host";
          return null;
        },
      }),
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(protectedInvite.status, 403);

  const unavailable = await handleGameplayRoute(
    request("/invites/role/read", { body: { inviteId: "abcdefghijk" } }),
    env,
    context(),
    {
      repository: repository({
        readState: async () => {
          throw new Error("state-unavailable");
        },
      }),
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(unavailable.status, 503);
});

test("pending auto-link joins enqueue Telegram projection immediately", async () => {
  const background: Promise<unknown>[] = [];
  const telegramTasks: unknown[] = [];
  const inviteId = "auto_abcdefghi";
  const response = await handleGameplayRoute(
    request("/invites/join", {
      body: {
        operationId: "00000000-0000-4000-8000-000000000002",
        inviteId,
        emojiId: 7,
        aura: "rainbow",
      },
    }),
    {
      ...env,
      TELEGRAM_PROJECTION_QUEUE: {
        ...env.TELEGRAM_PROJECTION_QUEUE,
        send: async (task) => {
          telegramTasks.push(canonicalQueuePayloadFixture(task));
          return {
            metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
          };
        },
      },
    },
    context(background),
    {
      gameSession: {
        createOwnerId: () => "owner-1",
        enqueueProfileGameProjection: async () => undefined,
        now: () => 1_000,
      },
      repository: repository({
        readProfileOwnershipSnapshot: async (query) =>
          ownershipForLogins(query, (uid) =>
            uid === identity.uid ? "host-profile" : `profile-${uid}`,
          ),
        readState: async (path) => {
          if (path === `invites/${inviteId}`) {
            return {
              kind: "automatch",
              password: "auto-secret",
              hostId: "host-uid",
              hostColor: "white",
              guestId: null,
            };
          }
          if (path === `players/${identity.uid}/matches/${inviteId}`) {
            return null;
          }
          if (path === `players/host-uid/matches/${inviteId}`) {
            return matchDocumentFixture({
              version: 2,
              color: "white",
              emojiId: 1,
              aura: "none",
              gameVariant: "Classic",
              fen: new Game().toFen(),
              status: "active",
              flatMovesString: "",
              timer: { state: "idle" },
            });
          }
          if (path === `automatch/${inviteId}`) {
            return {
              uid: "host-uid",
              telegramDeliveryVersion: 2,
            };
          }
          return null;
        },
      }),
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(background.length, 1);
  await Promise.all(background);
  assert.deepEqual(telegramTasks, [
    {
      kind: "automatch-telegram-projection",
      inviteId,
      requestId: "00000000-0000-4000-8000-000000000002",
    },
  ]);
});

test("routes authenticated rating updates for imported matches without a new rate limit", async (t) => {
  t.mock.method(Math, "random", () => 0);
  const timingLogs: Record<string, unknown>[] = [];
  t.mock.method(console, "info", (value: string) => {
    const record = JSON.parse(value) as Record<string, unknown>;
    if (record.event === "d1_timing") timingLogs.push(record);
  });
  const ratingRequest = {
    playerId: identity.uid,
    opponentId: "opponent-uid",
    inviteId: "auto_aaaaaaaaaaa",
    matchId: "auto_aaaaaaaaaaa",
  };
  const patches: Record<string, unknown>[] = [];
  const ratingRepository: RatingRepository = {
    readWagerAgreement: async () => null,
    hasCompletedRatingUpdate: async () => false,
    applyFebruaryChallengeReplay: async () => undefined,
    finalizeRatingUpdate: async (_input, buildPlan) => {
      const plan = buildPlan(null, null);
      assert.equal(plan.ratingUpdate.status, "done");
      return { status: "committed", data: plan.repairData };
    },
    readProfileOwnershipSnapshot: async (query) => ownershipSnapshot(query),
    readInviteMetadata: async () =>
      retainedInviteSourceFixture({
        hostId: ratingRequest.playerId,
        guestId: ratingRequest.opponentId,
      }),
    readMatchRecord: async ({ playerId, matchId }) => {
      assert.equal(matchId, ratingRequest.matchId);
      return matchDocumentFixture({
        color: playerId === ratingRequest.playerId ? "white" : "black",
        emojiId: playerId === ratingRequest.playerId ? 1 : 2,
        fen: new Game().toFen(),
        flatMovesString: "",
        status: playerId === ratingRequest.playerId ? "" : "surrendered",
        timer: "",
      });
    },
    readMatchPair: async (input) => ({
      ...input,
      epoch: 1,
      revision: 0,
      claim: null,
      playerMatch: (await ratingRepository.readMatchRecord(input)) as
        import("../src/matchStateTypes.ts").MatchStateRecord | null,
      opponentMatch: input.opponentId
        ? ((await ratingRepository.readMatchRecord({
            playerId: input.opponentId,
            matchId: input.matchId,
          })) as import("../src/matchStateTypes.ts").MatchStateRecord | null)
        : null,
    }),
    putEventProgressOutbox: async (outboxId, record) => {
      patches.push({ [`eventProgressOutbox/${outboxId}`]: record });
    },
    readRatingUpdate: async () => null,
    tryAcquireRatingLease: async () => ({
      status: "acquired",
      data: null,
    }),
  };
  const background: Promise<unknown>[] = [];
  const profileProjectionTasks: unknown[] = [];
  const response = await handleGameplayRoute(
    request("/ratings/update", { body: ratingRequest }),
    {
      ...env,
      PROFILE_GAME_PROJECTION_QUEUE: {
        ...env.PROFILE_GAME_PROJECTION_QUEUE,
        send: async (task) => {
          profileProjectionTasks.push(canonicalQueuePayloadFixture(task));
          return {
            metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
          };
        },
      },
    },
    context(background),
    {
      ratingRepository,
      repository: repository(),
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(response.headers.get("Server-Timing"), null);
  assert.equal(response.headers.get("Timing-Allow-Origin"), null);
  assert.equal(timingLogs.length, 1);
  assert.equal(timingLogs[0]!.operation, "ratings.update");
  assert.equal(timingLogs[0]!.status, 200);
  assert.ok((timingLogs[0]!.d1 as { calls: number }).calls > 0);
  assert.equal(
    JSON.stringify(timingLogs).includes(ratingRequest.inviteId),
    false,
  );
  assert.equal(patches.length, 0);
  await Promise.all(background);
  assert.deepEqual(profileProjectionTasks, [
    {
      kind: "rating-profile-game-projection",
      operationId: `${ratingRequest.inviteId}__${ratingRequest.matchId}`,
    },
  ]);

  const invalid = await handleGameplayRoute(
    request("/ratings/update", {
      body: { ...ratingRequest, playerId: "unsafe/player" },
    }),
    env,
    context(),
    {
      ratingRepository,
      repository: repository(),
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(invalid.status, 400);

  const oversizedOperation = await handleGameplayRoute(
    request("/ratings/update", {
      body: {
        ...ratingRequest,
        inviteId: `auto_${"a".repeat(763)}`,
        matchId: "b".repeat(768),
      },
    }),
    env,
    context(),
    {
      ratingRepository,
      repository: repository(),
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(oversizedOperation.status, 400);
});

test("routes match timer starts through the canonical command with rate limiting", async () => {
  let rateLimitKey = "";
  const body = {
    playerId: identity.uid,
    opponentId: "opponent-uid",
    matchId: "match-1",
    inviteId: "match-1",
  };
  const paths: string[] = [];
  const calls: unknown[] = [];
  const response = await handleGameplayRoute(
    request("/matches/timer/start", { body }),
    {
      ...env,
      AUTH_RATE_LIMITER: {
        limit: async ({ key }: RateLimitOptions) => {
          rateLimitKey = key;
          return { success: true };
        },
      },
    } as Env,
    context(),
    {
      repository: repository({
        readState: async (path) => {
          paths.push(path);
          assert.equal(path, "invites/match-1");
          return { hostId: identity.uid, guestId: "opponent-uid" };
        },
        transactState: async () => assert.fail("unexpected-state-transaction"),
        patchStateRoot: async () => assert.fail("unexpected-state-write"),
      }),
      timer: {
        startCanonical: async (input) => {
          calls.push(input);
          return {
            ok: true,
            timer: { state: "running", turnNumber: 4, deadlineAtMs: 12345 },
            duration: 90_000,
          };
        },
      },
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    timer: { state: "running", turnNumber: 4, deadlineAtMs: 12345 },
    duration: 90_000,
  });
  assert.equal(rateLimitKey, `timer:${identity.uid}`);
  assert.deepEqual(paths, ["invites/match-1"]);
  assert.deepEqual(calls, [body]);
});

test("routes canonical timer claims with their invite, separate limit and retained promise", async () => {
  let rateLimitKey = "";
  const retainedClaims: Promise<unknown>[] = [];
  const body = {
    playerId: identity.uid,
    opponentId: "opponent-uid",
    matchId: "match-1",
    inviteId: "match-1",
  };
  const invite = {
    hostId: identity.uid,
    guestId: "opponent-uid",
    eventOwned: true,
    eventId: "event-1",
  };
  const calls: unknown[] = [];
  const response = await handleGameplayRoute(
    request("/matches/timer/claim", { body }),
    {
      ...env,
      AUTH_RATE_LIMITER: {
        limit: async ({ key }: RateLimitOptions) => {
          rateLimitKey = key;
          return { success: true };
        },
      },
    } as Env,
    context(retainedClaims),
    {
      repository: repository({
        readState: async (path) => {
          assert.equal(path, "invites/match-1");
          return invite;
        },
        transactState: async () => assert.fail("unexpected-state-transaction"),
        patchStateRoot: async () => assert.fail("unexpected-state-write"),
      }),
      timer: {
        claimCanonical: async (input, inviteValue) => {
          assert.equal(retainedClaims.length, 1);
          calls.push({ input, inviteValue });
          return { ok: true };
        },
      },
      verifyIdentity: async () => identity,
    },
  );
  await Promise.all(retainedClaims);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(rateLimitKey, `timer-claim:${identity.uid}`);
  assert.deepEqual(calls, [
    { input: body, inviteValue: retainedInviteSourceFixture(invite) },
  ]);
});

test("rejects rate-limited timer claims before repository access", async () => {
  let reads = 0;
  const response = await handleGameplayRoute(
    request("/matches/timer/claim", {
      body: {
        playerId: identity.uid,
        opponentId: "opponent-uid",
        matchId: "match-1",
        inviteId: "match-1",
      },
    }),
    {
      ...env,
      AUTH_RATE_LIMITER: { limit: async () => ({ success: false }) },
    } as Env,
    context(),
    {
      repository: repository({
        readState: async () => {
          reads++;
          return null;
        },
      }),
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), {
    ok: false,
    error: "resource-exhausted",
    message: "Too many timer claim attempts.",
  });
  assert.equal(reads, 0);
});

test("sanitizes canonical timer claim failures", async () => {
  const failures: string[] = [];
  const response = await handleGameplayRoute(
    request("/matches/timer/claim", {
      body: {
        playerId: identity.uid,
        opponentId: "opponent-uid",
        matchId: "match-1",
        inviteId: "match-1",
      },
    }),
    env,
    context(),
    {
      logFailure: (kind) => failures.push(kind),
      repository: repository({
        readState: async (path) => {
          assert.equal(path, "invites/match-1");
          return { hostId: identity.uid, guestId: "opponent-uid" };
        },
      }),
      timer: {
        claimCanonical: async () => {
          throw new Error("private-state-detail");
        },
      },
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(response.status, 503);
  const payload = await response.json();
  assert.deepEqual(payload, {
    ok: false,
    error: "unavailable",
    message: "gameplay-service-unavailable",
  });
  assert.doesNotMatch(JSON.stringify(payload), /private-state-detail/);
  assert.deepEqual(failures, ["gameplay-service-unavailable"]);
});

test("rejects rate-limited match timers before repository access", async () => {
  let reads = 0;
  const response = await handleGameplayRoute(
    request("/matches/timer/start", {
      body: {
        playerId: identity.uid,
        opponentId: "opponent-uid",
        matchId: "match-1",
        inviteId: "match-1",
      },
    }),
    {
      ...env,
      AUTH_RATE_LIMITER: { limit: async () => ({ success: false }) },
    } as Env,
    context(),
    {
      repository: repository({
        readState: async () => {
          reads++;
          return null;
        },
      }),
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), {
    ok: false,
    error: "resource-exhausted",
    message: "Too many timer attempts.",
  });
  assert.equal(reads, 0);
});

test("sanitizes match timer rate-limit infrastructure failures", async () => {
  const failures: string[] = [];
  const response = await handleGameplayRoute(
    request("/matches/timer/start", {
      body: {
        playerId: identity.uid,
        opponentId: "opponent-uid",
        matchId: "match-1",
        inviteId: "match-1",
      },
    }),
    {
      ...env,
      AUTH_RATE_LIMITER: {
        limit: async () => {
          throw new Error("private-rate-limit-detail");
        },
      },
    } as Env,
    context(),
    {
      logFailure: (kind) => failures.push(kind),
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(response.status, 503);
  const payload = await response.json();
  assert.deepEqual(payload, {
    ok: false,
    error: "unavailable",
    message: "rate-limit-unavailable",
  });
  assert.doesNotMatch(JSON.stringify(payload), /private/);
  assert.deepEqual(failures, ["rate-limit-unavailable"]);
});

test("routes wager cancellation and decline to their exact proposal owners", async () => {
  const run = async (
    path: "/wagers/proposals/cancel" | "/wagers/proposals/decline",
  ) => {
    const writes: Record<string, unknown>[] = [];
    const hostProposal = await modernWagerProposal("host", "dust", 1);
    const guestProposal = await modernWagerProposal("guest", "ice", 2);
    const values: Record<string, unknown> = {
      "invites/invite": { hostId: "host", guestId: "guest" },
      "invites/invite/wagers/invite": wagerRecordFixture({
        proposals: { host: hostProposal, guest: guestProposal },
      }),
      "reservations/host": miningWithProposal(hostProposal),
      "reservations/guest": miningWithProposal(guestProposal),
    };
    const response = await handleGameplayRoute(
      request(path, { body: { inviteId: "invite", matchId: "invite" } }),
      env,
      context(),
      {
        repository: wagerRepository({
          readProfileOwnershipSnapshot: async (query) =>
            ownershipForLogins(query, (uid) => `profile-${uid}`),
          readState: async (key) => values[key] ?? null,
          patchStateRoot: async (updates) => {
            writes.push(updates);
            Object.assign(values, updates);
          },
          transactState: async () => assert.fail("split wager write"),
        }),
        verifyIdentity: async () => ({
          uid: "host",
        }),
      },
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    const target = path.endsWith("cancel") ? "host" : "guest";
    const key = "reservations/" + target;
    assert.equal(writes.length, 1);
    assert.deepEqual(Object.keys(writes[0]!).sort(), [
      "invites/invite/wagers/invite",
      key,
    ]);
    assert.deepEqual(values[key], {
      frozen: { dust: 0, slime: 0, gum: 0, metal: 0, ice: 0 },
      operations: {},
    });
  };

  await run("/wagers/proposals/cancel");
  await run("/wagers/proposals/decline");
});

test("routes wager send and accept through the authenticated gameplay surface", async () => {
  const values: Record<string, unknown> = {
    "invites/invite": { hostId: "host", guestId: "guest" },
  };
  const writes: string[][] = [];
  const repository = wagerRepository({
    readProfileOwnershipSnapshot: async (query) =>
      ownershipForLogins(query, (uid) => "profile-" + uid),
    getMiningMaterials: async () => ({
      dust: 2,
      slime: 0,
      gum: 0,
      metal: 0,
      ice: 0,
    }),
    readState: async (path) => values[path] ?? null,
    patchStateRoot: async (updates) => {
      writes.push(Object.keys(updates).sort());
      Object.assign(values, updates);
    },
    transactState: async () => assert.fail("split wager write"),
  });
  for (const action of ["send", "accept"]) {
    const sending = action === "send";
    const result = await handleGameplayRoute(
      request("/wagers/proposals/" + action, {
        body: {
          inviteId: "invite",
          matchId: "invite",
          ...(sending && { material: "dust", count: 2 }),
        },
      }),
      env,
      context(),
      {
        repository,
        verifyIdentity: async () => ({ uid: sending ? "guest" : "host" }),
        wager: { now: () => (sending ? 100 : 200) },
      },
    );
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { ok: true, count: 2 });
  }
  assert.deepEqual(writes, [
    ["invites/invite/wagers/invite", "reservations/guest"],
    ["invites/invite/wagers/invite", "reservations/host"],
  ]);
});

function proposalBalanceFixture() {
  const values: Record<string, unknown> = {
    "invites/invite": { hostId: "host", guestId: "guest" },
  };
  const profileId = (uid: string) =>
    "profile-" + (uid === "alias" ? "host" : uid);
  const repository = wagerRepository({
    readProfileOwnershipSnapshot: async (query) =>
      ownershipForLogins(query, profileId),
    readState: async (path) => values[path] ?? null,
    patchStateRoot: async (updates) => {
      Object.assign(values, updates);
    },
  });
  const reservations = createTestWagerReservationRuntime(repository);
  const reads: [string, string | undefined][] = [];
  const mining = {
    materials: { dust: 10, slime: 0, gum: 0, metal: 0, ice: 0 },
    lastRockDate: null,
  };
  reservations.readBalance = async (player, login) => {
    reads.push([player, login]);
    return {
      ...(await repository.wagerFrozen.readBalance(player)),
      inventory: { profileId: profileId(player), mining },
    };
  };
  async function command(
    action: "send" | "accept" | "cancel" | "decline",
    uid: string,
    query = "?inventory=1",
  ) {
    const response = await handleGameplayRoute(
      request("/wagers/proposals/" + action + query, {
        body: {
          inviteId: "invite",
          matchId: "invite",
          ...(action === "send" && { material: "dust", count: 3 }),
        },
      }),
      env,
      context(),
      {
        repository,
        wagerReservations: reservations,
        verifyIdentity: async () => ({ uid }),
      },
    );
    assert.equal(response.status, 200);
    return response.json();
  }
  return { command, reservations, reads, mining };
}

test("opted-in wagers return a fresh paired balance for the resolved player, including replays", async () => {
  for (const finish of ["cancel", "accept"] as const) {
    const { command, reads, mining } = proposalBalanceFixture();
    const balance = (playerUid: string, dust: number) => ({
      ok: true,
      playerUid,
      revision: 0,
      frozen: { ...mining.materials, dust },
      inventory: { profileId: "profile-" + playerUid, mining },
    });
    for (let i = 0; i < 2; i++)
      assert.deepEqual(await command("send", "alias"), {
        ok: true,
        count: 3,
        balance: balance("host", 3),
      });
    const cancel = finish === "cancel";
    const player = cancel ? "host" : "guest";
    const login = cancel ? "alias" : "guest";
    for (let i = 0; i < 2; i++)
      assert.deepEqual(await command(finish, login), {
        ok: true,
        ...(cancel ? {} : { count: 3 }),
        balance: balance(player, cancel ? 0 : 3),
      });
    assert.deepEqual(reads, [
      ["host", "alias"],
      ["host", "alias"],
      [player, login],
      [player, login],
    ]);
  }
});

test("post-write balance failures and invalid snapshots preserve successful wager receipts", async () => {
  const { command, reservations, mining } = proposalBalanceFixture();
  const frozen = { ...mining.materials, dust: 3 };
  for (const read of [
    async () => {
      throw new Error("balance-unavailable");
    },
    async () => ({ revision: 2, frozen }),
    async () => ({ revision: 2, frozen, inventory: null }),
    async () => ({
      revision: -1,
      frozen,
      inventory: { profileId: "profile-host", mining },
    }),
  ]) {
    reservations.readBalance = read;
    assert.deepEqual(await command("send", "host"), {
      ok: true,
      count: 3,
      balance: null,
    });
  }
});

test("plain commands, declines and refusals skip balance enrichment", async () => {
  const { command, reads } = proposalBalanceFixture();
  assert.deepEqual(await command("accept", "guest"), {
    ok: false,
    reason: "proposal-missing",
  });
  assert.deepEqual(await command("send", "host", ""), { ok: true, count: 3 });
  assert.deepEqual(await command("send", "host", "?inventory=0"), {
    ok: true,
    count: 3,
  });
  assert.deepEqual(await command("decline", "guest"), { ok: true });
  assert.deepEqual(reads, []);
});

test("rejects an unsafe wager count before repository work", async () => {
  let reads = 0;
  const response = await handleGameplayRoute(
    request("/wagers/proposals/send", {
      body: {
        inviteId: "invite",
        matchId: "invite",
        material: "dust",
        count: Number.MAX_SAFE_INTEGER + 1,
      },
    }),
    env,
    context(),
    {
      repository: wagerRepository({
        readState: async () => {
          reads += 1;
          return null;
        },
      }),
      verifyIdentity: async () => ({ uid: "host" }),
    },
  );
  assert.equal(response.status, 400);
  assert.equal(reads, 0);
});

test("returns wager permission and infrastructure failures without details", async () => {
  const forbidden = await handleGameplayRoute(
    request("/wagers/proposals/cancel", {
      body: { inviteId: "invite", matchId: "invite" },
    }),
    env,
    context(),
    {
      repository: wagerRepository({
        readProfileOwnershipSnapshot: async (query) =>
          ownershipForLogins(query, (uid) => `profile-${uid}`),
        readState: async (path) =>
          path === "invites/invite"
            ? { hostId: "host", guestId: "guest" }
            : null,
      }),
      verifyIdentity: async () => ({
        uid: "other",
      }),
    },
  );
  assert.equal(forbidden.status, 403);
  assert.deepEqual(await forbidden.json(), {
    ok: false,
    error: "permission-denied",
    message: "permission-denied",
  });

  const proposal = await modernWagerProposal("host", "dust", 1);
  for (const action of ["cancel", "send"]) {
    const sending = action === "send";
    const routeFailures: string[] = [];
    const values: Record<string, unknown> = {
      "invites/invite": { hostId: "host", guestId: "guest" },
      ...(!sending && {
        "invites/invite/wagers/invite": wagerRecordFixture({
          proposals: { host: proposal },
        }),
        "reservations/host": miningWithProposal(proposal),
      }),
    };
    const before = structuredClone(values);
    let writes = 0;
    const unavailable = await handleGameplayRoute(
      request("/wagers/proposals/" + action, {
        body: {
          inviteId: "invite",
          matchId: "invite",
          ...(sending && { material: "dust", count: 1 }),
        },
      }),
      env,
      context(),
      {
        logFailure: (kind) => routeFailures.push(kind),
        repository: wagerRepository({
          readProfileOwnershipSnapshot: async (query) =>
            ownershipForLogins(query, (uid) => "profile-" + uid),
          readState: async (path) => values[path] ?? null,
          patchStateRoot: async () => {
            writes++;
            throw new Error("private-upstream-detail");
          },
        }),
        verifyIdentity: async () => ({ uid: "host" }),
      },
    );
    assert.equal(writes, 1);
    assert.deepEqual(values, before);
    assert.equal(unavailable.status, 503);
    const payload = await unavailable.json();
    assert.deepEqual(payload, {
      ok: false,
      error: "unavailable",
      message: "gameplay-service-unavailable",
    });
    assert.doesNotMatch(JSON.stringify(payload), /private|token|host/);
    assert.deepEqual(routeFailures, ["gameplay-service-unavailable"]);
  }
});

test("authenticates before body parsing and sanitizes route failures", async () => {
  let repositoryReads = 0;
  const unauthenticated = await handleGameplayRoute(
    request("/automatch/cancel"),
    env,
    context(),
    {
      repository: repository({
        readState: async () => {
          repositoryReads++;
          return null;
        },
      }),
      verifyIdentity: async () => {
        throw new AuthApiFailure(
          401,
          "unauthenticated",
          "authentication-required",
        );
      },
    },
  );
  assert.equal(unauthenticated.status, 401);
  assert.equal(repositoryReads, 0);

  const invalidBodies = [
    ["/automatch/cancel", { unexpected: true }],
    ["/automatch/start", {}],
    ["/automatch/start", { emojiId: 0, aura: "" }],
    [
      "/automatch/start",
      {
        emojiId: 1,
        aura: "none",
        extra: true,
      },
    ],
    ["/automatch/start?operationId=invalid", { emojiId: 1, aura: "" }],
    ["/matches/timer/start", {}],
    ["/matches/surrender", {}],
    [
      "/matches/surrender",
      {
        inviteId: "invite",
        matchId: "invite",
        playerId: "player",
        status: "surrendered",
      },
    ],
    ["/matches/timer/claim", {}],
    [
      "/matches/timer/claim",
      {
        playerId: "player",
        opponentId: "player",
        matchId: "match",
        inviteId: "match",
      },
    ],
    [
      "/matches/timer/claim",
      {
        playerId: "player",
        opponentId: "opponent",
        matchId: "match",
        inviteId: "match",
        extra: true,
      },
    ],
    [
      "/matches/timer/start",
      {
        playerId: "player",
        opponentId: "player",
        matchId: "match",
        inviteId: "match",
      },
    ],
    [
      "/matches/timer/start",
      {
        playerId: "unsafe/player",
        opponentId: "opponent",
        matchId: "match",
        inviteId: "match",
      },
    ],
    [
      "/matches/timer/start",
      {
        playerId: "player",
        opponentId: "opponent",
        matchId: "match",
        inviteId: "match",
        extra: true,
      },
    ],
    ["/navigation/games/remove", {}],
    ["/navigation/games/remove", { inviteId: "unsafe/key" }],
    ["/navigation/games/read", {}],
    ["/navigation/games/read", { limit: 0, cursor: null }],
    ["/navigation/games/read", { limit: 101, cursor: null }],
    [
      "/navigation/games/read",
      {
        limit: 80,
        cursor: { sortBucket: 30, listSortAtMs: 100, id: "unsafe/key" },
      },
    ],
    ["/wagers/proposals/cancel", {}],
    ["/wagers/proposals/cancel", { inviteId: "invite", matchId: "unsafe/key" }],
    ["/wagers/proposals/accept", {}],
    ...[null, "2", 0, -1, 1.5, Number.MAX_SAFE_INTEGER].map(
      (maxCount) =>
        [
          "/wagers/proposals/accept",
          { inviteId: "invite", matchId: "match", maxCount },
        ] as const,
    ),
    [
      "/wagers/proposals/cancel",
      { inviteId: "invite", matchId: "match", maxCount: 1 },
    ],
    [
      "/wagers/proposals/accept",
      { inviteId: "invite", matchId: "match", extra: true },
    ],
    [
      "/wagers/proposals/send",
      { inviteId: "invite", matchId: "match", material: "dust" },
    ],
    [
      "/wagers/proposals/send",
      {
        inviteId: "invite",
        matchId: "match",
        material: "dust",
        count: 0.4,
      },
    ],
    [
      "/wagers/proposals/send",
      {
        inviteId: "invite",
        matchId: "match",
        material: "unknown",
        count: 1,
      },
    ],
    [
      "/wagers/proposals/send",
      {
        inviteId: "unsafe/key",
        matchId: "match",
        material: "dust",
        count: 1,
      },
    ],
    [
      "/wagers/proposals/decline",
      { inviteId: "x".repeat(769), matchId: "match" },
    ],
    [
      "/wagers/proposals/decline",
      { inviteId: "invite", matchId: "match", extra: true },
    ],
  ] as const;
  for (const [path, body] of invalidBodies) {
    const response = await handleGameplayRoute(
      request(path, { body }),
      env,
      context(),
      {
        verifyIdentity: async () => identity,
        wagerReservations: createTestWagerReservationRuntime(repository()),
      },
    );
    assert.equal(response.status, 400);
  }

  const failures: string[] = [];
  const unavailable = await handleGameplayRoute(
    request("/automatch/cancel", { body: {} }),
    env,
    context(),
    {
      logFailure: (kind) => failures.push(kind),
      repository: repository({
        readState: async () => {
          throw new Error("private-upstream-detail");
        },
        readProfileOwnershipSnapshot: async (query) => ownershipSnapshot(query),
      }),
      verifyIdentity: async () => ({
        uid: "uid-with-no-claim",
      }),
    },
  );
  assert.equal(unavailable.status, 503);
  const payload = await unavailable.json();
  assert.deepEqual(payload, {
    ok: false,
    error: "unavailable",
    message: "gameplay-service-unavailable",
  });
  assert.deepEqual(failures, ["gameplay-service-unavailable"]);
  assert.doesNotMatch(JSON.stringify(payload), /private|token|uid/);
});

test("reads only the authenticated caller profile from D1", async () => {
  let received:
    | {
        profileId: string;
        limit: number;
        cursor: unknown;
      }
    | undefined;
  const response = await handleGameplayRoute(
    request("/navigation/games/read", {
      body: {
        limit: 80,
        cursor: { sortBucket: 30, listSortAtMs: 1_000, id: "invite-1" },
      },
    }),
    env,
    context(),
    {
      repository: repository({
        readLoginProfileId: async (loginUid) => {
          assert.equal(loginUid, identity.uid);
          return "profile-from-d1";
        },
        readState: async (path) => {
          assert.fail(`unexpected state read ${path}`);
        },
      }),
      readNavigationPage: async (_db, profileId, limit, cursor) => {
        received = { profileId, limit, cursor };
        return { ok: true, items: [], nextCursor: null, hasMore: false };
      },
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    items: [],
    nextCursor: null,
    hasMore: false,
  });
  assert.deepEqual(received, {
    profileId: "profile-from-d1",
    limit: 80,
    cursor: { sortBucket: 30, listSortAtMs: 1_000, id: "invite-1" },
  });
});

test("fails closed when navigation profile ownership is unavailable", async () => {
  let reads = 0;
  const response = await handleGameplayRoute(
    request("/navigation/games/read", {
      body: { limit: 80, cursor: null },
    }),
    env,
    context(),
    {
      repository: repository({
        readState: async () => {
          throw new Error("state-unavailable");
        },
        readLoginProfileId: async () => {
          throw new Error("profile-storage-unavailable");
        },
      }),
      readNavigationPage: async () => {
        reads += 1;
        return { ok: true, items: [], nextCursor: null, hasMore: false };
      },
      verifyIdentity: async () => identity,
    },
  );
  assert.equal(response.status, 503);
  assert.equal(reads, 0);
});

function matchRouteRepository(
  inviteValue: unknown,
  ownerByUid: Readonly<Record<string, string | null>>,
) {
  return repository({
    readState: async (path) => {
      assert.equal(path, "invites/invite");
      return inviteValue;
    },
    readProfileOwnershipSnapshot: async (query) =>
      ownershipSnapshot(query, { ownerByUid }),
    transactState: async () => assert.fail("unexpected-state-transaction"),
    patchStateRoot: async () => assert.fail("unexpected-state-write"),
  });
}

type MatchRouteFixtureOptions = {
  loginUid?: string;
  playerId?: string;
  inviteValue?: unknown;
  ownerByUid?: Readonly<Record<string, string | null>>;
};

function surrenderFixture({
  loginUid = identity.uid,
  playerId = identity.uid,
  inviteValue = { hostId: identity.uid, guestId: "guest" },
  ownerByUid = {},
}: MatchRouteFixtureOptions = {}) {
  const body = { inviteId: "invite", matchId: "invite", playerId };
  const calls: unknown[] = [];
  const dependencies: Parameters<typeof handleGameplayRoute>[3] = {
    repository: matchRouteRepository(inviteValue, ownerByUid),
    surrender: {
      surrenderCanonical: async (input) => {
        calls.push(input);
        return {
          ok: true,
          inviteId: input.inviteId,
          matchId: input.matchId,
          actorUid: input.playerId,
        };
      },
    },
    verifyIdentity: async () => ({ uid: loginUid }),
    logFailure: () => {},
  };
  return {
    body,
    calls,
    dependencies,
    call: (currentEnv = env) =>
      handleGameplayRoute(
        request("/matches/surrender", { body }),
        currentEnv,
        context(),
        dependencies,
      ),
  };
}

test("surrender dispatches the authenticated request with the game-session limit", async () => {
  const h = surrenderFixture();
  let rateLimitKey = "";
  const response = await h.call({
    ...env,
    AUTH_RATE_LIMITER: {
      limit: async ({ key }: { key: string }) => {
        rateLimitKey = key;
        return { success: true };
      },
    },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    inviteId: "invite",
    matchId: "invite",
    actorUid: identity.uid,
  });
  assert.deepEqual(h.calls, [h.body]);
  assert.equal(rateLimitKey, `game-session:${identity.uid}`);
});

test("surrender authorizes guests and linked logins before canonical dispatch", async () => {
  for (const playerId of [identity.uid, "guest"]) {
    const h = surrenderFixture({
      loginUid: "alternate",
      playerId,
      ownerByUid: { alternate: "owner", [playerId]: "owner" },
    });
    assert.equal((await h.call()).status, 200);
    assert.deepEqual(h.calls, [h.body]);
  }
  const guest = surrenderFixture({ loginUid: "guest", playerId: "guest" });
  assert.equal((await guest.call()).status, 200);
  assert.deepEqual(guest.calls, [guest.body]);
});

test("surrender rejects unauthorized players and invalid invites or rematches before dispatch", async () => {
  for (const [h, status] of [
    [surrenderFixture({ loginUid: "spectator" }), 403],
    [
      surrenderFixture({
        loginUid: "alternate",
        ownerByUid: { alternate: "other", [identity.uid]: "owner" },
      }),
      403,
    ],
    [surrenderFixture({ playerId: "unrelated" }), 403],
    [surrenderFixture({ inviteValue: null }), 404],
    [surrenderFixture({ inviteValue: [] }), 503],
  ] as const) {
    assert.equal((await h.call()).status, status);
    assert.deepEqual(h.calls, []);
  }
  const missingRematch = surrenderFixture();
  missingRematch.body.matchId = "invite2";
  assert.equal((await missingRematch.call()).status, 404);
  assert.deepEqual(missingRematch.calls, []);
  const knownRematch = surrenderFixture({
    inviteValue: {
      hostId: identity.uid,
      guestId: "guest",
      hostRematches: "1;2",
      guestRematches: "1;2",
    },
  });
  knownRematch.body.matchId = "invite2";
  assert.equal((await knownRematch.call()).status, 200);
  assert.deepEqual(knownRematch.calls, [knownRematch.body]);
});

test("surrender preserves canonical errors and sanitizes unexpected failures", async () => {
  for (const [error, status, code, message] of [
    [
      new AuthApiFailure(409, "failed-precondition", "match-surrender-blocked"),
      409,
      "failed-precondition",
      "match-surrender-blocked",
    ],
    [
      new AuthApiFailure(404, "not-found", "match-not-found"),
      404,
      "not-found",
      "match-not-found",
    ],
    [
      new Error("private-provider-detail"),
      503,
      "unavailable",
      "gameplay-service-unavailable",
    ],
  ] as const) {
    const h = surrenderFixture();
    h.dependencies.surrender!.surrenderCanonical = async () => {
      throw error;
    };
    const response = await h.call();
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), {
      ok: false,
      error: code,
      message,
    });
  }
});

test("surrender observes auth, rate limit, ownership and mutation controls", async () => {
  const unauthenticated = surrenderFixture();
  unauthenticated.dependencies.verifyIdentity = async () => {
    throw new AuthApiFailure(401, "unauthenticated", "authentication-required");
  };
  assert.equal((await unauthenticated.call()).status, 401);
  assert.deepEqual(unauthenticated.calls, []);
  const limited = surrenderFixture();
  assert.equal(
    (
      await limited.call({
        ...env,
        AUTH_RATE_LIMITER: { limit: async () => ({ success: false }) },
      })
    ).status,
    429,
  );
  assert.deepEqual(limited.calls, []);
  const unavailable = surrenderFixture({ loginUid: "alternate" });
  unavailable.dependencies.repository!.readProfileOwnershipSnapshot =
    async () => {
      throw new Error("ownership-unavailable");
    };
  assert.equal((await unavailable.call()).status, 503);
  assert.deepEqual(unavailable.calls, []);
  const frozen = surrenderFixture();
  frozen.dependencies.assertMutationAllowed = async () => {
    throw new AuthApiFailure(503, "unavailable", "profile-writes-disabled");
  };
  assert.equal((await frozen.call()).status, 503);
  assert.deepEqual(frozen.calls, []);
});

function moveFixture({
  loginUid = identity.uid,
  playerId = identity.uid,
  inviteValue = { hostId: identity.uid, guestId: "guest" },
  ownerByUid = {},
}: MatchRouteFixtureOptions = {}) {
  const body: SubmitMoveRequest = {
    inviteId: "invite",
    matchId: "invite",
    playerId,
    previousFlatMovesString: "moves",
    flatMovesString: "moves-next",
    fen: "next-fen",
    gameVariant: "Classic",
  };
  const calls: MoveInput[] = [];
  const dependencies: Parameters<typeof handleGameplayRoute>[3] = {
    repository: matchRouteRepository(inviteValue, ownerByUid),
    move: {
      submitCanonical: async (input) => {
        calls.push(input);
        return {
          ok: true,
          inviteId: input.inviteId,
          matchId: input.matchId,
          actorUid: input.playerId,
          outcome: input.opponentId === null ? "already-applied" : "applied",
        };
      },
    },
    verifyIdentity: async () => ({ uid: loginUid }),
    logFailure: () => {},
  };
  return {
    body,
    calls,
    dependencies,
    call: (currentEnv = env, input: unknown = body) =>
      handleGameplayRoute(
        request(MATCH_MOVE_PATH, { body: input }),
        currentEnv,
        context(),
        dependencies,
      ),
  };
}

test("moves dispatch the full request and use the dedicated rate limiter", async () => {
  const h = moveFixture();
  let key = "";
  const response = await h.call({
    ...env,
    AUTH_RATE_LIMITER: {
      limit: async () => assert.fail("wrong-limiter"),
    },
    MOVE_RATE_LIMITER: {
      limit: async (input: { key: string }) => {
        key = input.key;
        return { success: true };
      },
    },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    inviteId: "invite",
    matchId: "invite",
    actorUid: identity.uid,
    outcome: "applied",
  });
  assert.equal(key, `match-move:${identity.uid}`);
  assert.deepEqual(h.calls, [{ ...h.body, opponentId: "guest" }]);
});

test("moves preserve canonical replay and superseded response payloads", async () => {
  for (const result of [
    { outcome: "already-applied" as const },
    {
      outcome: "superseded" as const,
      fen: "later-fen",
      flatMovesString: "moves-next-later",
    },
  ]) {
    const h = moveFixture();
    h.body.previousStates = [{ moveCount: 1, fen: "fen" }];
    const expected = {
      ok: true as const,
      inviteId: h.body.inviteId,
      matchId: h.body.matchId,
      actorUid: h.body.playerId,
      ...result,
    };
    h.dependencies.move!.submitCanonical = async (input) => {
      h.calls.push(input);
      return expected;
    };
    const response = await h.call();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), expected);
    assert.deepEqual(h.calls, [{ ...h.body, opponentId: "guest" }]);
  }
});

test("moves only read profile ownership for linked logins and never read the profile freeze flag", async (t) => {
  const frozen = withProfileControl(env, "frozen");
  const prepare = t.mock.method(frozen.PROFILE_DB, "prepare");
  for (const playerId of [identity.uid, "guest"]) {
    for (const loginUid of [playerId, "alternate"]) {
      const h = moveFixture({
        loginUid,
        playerId,
        ownerByUid: { alternate: "owner", [playerId]: "owner" },
      });
      const ownership = t.mock.method(
        h.dependencies.repository!,
        "readProfileOwnershipSnapshot",
      );
      assert.equal((await h.call(frozen)).status, 200);
      assert.equal(ownership.mock.callCount(), loginUid === playerId ? 0 : 1);
      assert.deepEqual(h.calls, [
        {
          ...h.body,
          opponentId: playerId === "guest" ? identity.uid : "guest",
        },
      ]);
    }
  }
  assert.equal(prepare.mock.callCount(), 0);
  assert.equal((await surrenderFixture().call(frozen)).status, 503);
});

test("moves reject unauthorized players and invalid invites or rematches before dispatch", async () => {
  for (const [h, status] of [
    [moveFixture({ loginUid: "spectator" }), 403],
    [
      moveFixture({
        loginUid: "alternate",
        ownerByUid: { alternate: "other", [identity.uid]: "owner" },
      }),
      403,
    ],
    [moveFixture({ playerId: "unrelated" }), 403],
    [moveFixture({ inviteValue: null }), 404],
    [moveFixture({ inviteValue: [] }), 503],
    [
      moveFixture({
        inviteValue: { hostId: identity.uid, guestId: identity.uid },
      }),
      503,
    ],
  ] as const) {
    assert.equal((await h.call()).status, status);
    assert.deepEqual(h.calls, []);
  }
  const missing = moveFixture();
  missing.body.matchId = "invite2";
  assert.equal((await missing.call()).status, 404);
  assert.deepEqual(missing.calls, []);
  const known = moveFixture({
    inviteValue: {
      hostId: identity.uid,
      guestId: "guest",
      hostRematches: "1;2",
      guestRematches: "1",
    },
  });
  known.body.matchId = "invite2";
  const receipt = await known.call();
  assert.equal(receipt.status, 200);
  assert.equal(
    (await receipt.json<{ outcome: string }>()).outcome,
    "already-applied",
  );
  assert.deepEqual(known.calls, [{ ...known.body, opponentId: null }]);
});

test("moves accept long bounded histories and reject oversized or malformed requests", async () => {
  const h = moveFixture();
  h.body.previousFlatMovesString = "m".repeat(5000);
  h.body.flatMovesString = `${h.body.previousFlatMovesString}-next`;
  assert.equal((await h.call()).status, 200);
  for (const input of [
    {},
    { ...h.body, status: "surrendered" },
    { ...h.body, timer: "" },
    { ...h.body, flatMovesString: "rewrite" },
    { ...h.body, opponentId: "guest" },
    { ...h.body, opponentId: null },
    { ...h.body, fen: "f".repeat(16 * 1024 + 1) },
    { ...h.body, flatMovesString: "m".repeat(64 * 1024 + 1) },
    { ...h.body, fen: "f".repeat(MAX_MATCH_MOVE_REQUEST_BYTES) },
  ]) {
    assert.equal((await h.call(env, input)).status, 400);
  }
  assert.deepEqual(h.calls, [{ ...h.body, opponentId: "guest" }]);
});

test("moves reject blank positions before rate limiting or dispatch", async (t) => {
  const h = moveFixture();
  const limit = t.mock.fn(async () => ({ success: true }));
  const command = await compactMove(h.body, "fen");
  const blank = " \t\n";
  for (const input of [
    { ...h.body, fen: blank },
    {
      ...h.body,
      flatMovesString: "moves-first-next",
      previousStates: [
        { moveCount: 1, fen: "fen" },
        { moveCount: 2, fen: blank },
      ],
    },
    { ...command, actions: [["next", blank]] },
    { ...command, actions: [["first", blank], ...command.actions] },
  ]) {
    const response = await h.call(
      { ...env, MOVE_RATE_LIMITER: { limit } },
      input,
    );
    assert.equal(response.status, 400);
  }
  assert.equal(limit.mock.callCount(), 0);
  assert.deepEqual(h.calls, []);
});

test("moves preserve canonical conflicts and sanitize unexpected failures", async () => {
  for (const [error, status, code, message] of [
    [
      new AuthApiFailure(409, "failed-precondition", "match-move-blocked"),
      409,
      "failed-precondition",
      "match-move-blocked",
    ],
    [
      new AuthApiFailure(409, "failed-precondition", "move-chain-conflict"),
      409,
      "failed-precondition",
      "move-chain-conflict",
    ],
    [
      new AuthApiFailure(404, "not-found", "match-not-found"),
      404,
      "not-found",
      "match-not-found",
    ],
    [
      new Error("private-provider-detail"),
      503,
      "unavailable",
      "gameplay-service-unavailable",
    ],
  ] as const) {
    const h = moveFixture();
    h.dependencies.move!.submitCanonical = async () => {
      throw error;
    };
    const response = await h.call();
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), {
      ok: false,
      error: code,
      message,
    });
  }
});

test("moves fail closed for auth, rate limits, unavailable ownership and mutation controls", async () => {
  const unauthorized = moveFixture();
  unauthorized.dependencies.verifyIdentity = async () => {
    throw new AuthApiFailure(401, "unauthenticated", "authentication-required");
  };
  assert.equal((await unauthorized.call()).status, 401);
  assert.deepEqual(unauthorized.calls, []);
  for (const [limit, status] of [
    [async () => ({ success: false }), 429],
    [
      async () => {
        throw new Error("limiter-unavailable");
      },
      503,
    ],
  ] as const) {
    const h = moveFixture();
    const response = await h.call({ ...env, MOVE_RATE_LIMITER: { limit } });
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), {
      ok: false,
      error: status === 429 ? "resource-exhausted" : "unavailable",
      message:
        status === 429 ? "Too many move attempts." : "rate-limit-unavailable",
    });
    assert.deepEqual(h.calls, []);
  }
  const unavailable = moveFixture({ loginUid: "alternate" });
  unavailable.dependencies.repository!.readProfileOwnershipSnapshot =
    async () => {
      throw new Error("ownership-unavailable");
    };
  assert.equal((await unavailable.call()).status, 503);
  assert.deepEqual(unavailable.calls, []);
  const frozen = moveFixture();
  frozen.dependencies.assertMutationAllowed = async () => {
    throw new AuthApiFailure(503, "unavailable", "profile-writes-disabled");
  };
  assert.equal((await frozen.call()).status, 503);
  assert.deepEqual(frozen.calls, []);
});

test("cumulative move requests retain checkpoints and enforce the whole body limit", async () => {
  const h = moveFixture();
  const body: SubmitMoveRequest = {
    ...h.body,
    flatMovesString: "moves-a-z-next",
    fen: "after-next",
    previousStates: [
      { moveCount: 1, fen: "fen" },
      { moveCount: 2, fen: "after-a" },
      { moveCount: 3, fen: "fen" },
    ],
  };
  assert.equal((await h.call(env, body)).status, 200);
  assert.deepEqual(h.calls, [{ ...body, opponentId: "guest" }]);
  for (const previousStates of [
    [],
    [{ moveCount: 1, fen: "fen" }],
    body.previousStates!.map((state) => ({
      ...state,
      moveCount: state.moveCount + 1,
    })),
    body.previousStates!.map((state) => ({ ...state, extra: true })),
  ]) {
    assert.equal((await h.call(env, { ...body, previousStates })).status, 400);
  }
  const oversized = {
    ...body,
    previousFlatMovesString: "",
    flatMovesString: Array(64).fill("a").join("-"),
    previousStates: Array.from({ length: 64 }, (_value, moveCount) => ({
      moveCount,
      fen: "\u0000".repeat(16 * 1024),
    })),
  };
  assert.ok(
    Buffer.byteLength(JSON.stringify(oversized)) > MAX_MATCH_MOVE_REQUEST_BYTES,
  );
  assert.equal((await h.call(env, oversized)).status, 400);
  assert.deepEqual(h.calls, [{ ...body, opponentId: "guest" }]);
});

test("match mutation routes observe request cancellation before canonical dispatch", async () => {
  for (const [path, body] of [
    [MATCH_MOVE_PATH, moveFixture().body],
    ["/matches/surrender", surrenderFixture().body],
    [
      "/matches/timer/start",
      {
        inviteId: "invite",
        matchId: "invite",
        playerId: identity.uid,
        opponentId: "guest",
      },
    ],
    [
      "/matches/timer/claim",
      {
        inviteId: "invite",
        matchId: "invite",
        playerId: identity.uid,
        opponentId: "guest",
      },
    ],
  ] as const) {
    const controller = new AbortController();
    const calls: unknown[] = [];
    const response = await handleGameplayRoute(
      new Request(request(path, { body }), { signal: controller.signal }),
      env,
      context(),
      {
        repository: repository({
          readState: async (statePath) => {
            assert.equal(statePath, "invites/invite");
            controller.abort(new Error("private-cancellation-detail"));
            return { hostId: identity.uid, guestId: "guest" };
          },
        }),
        verifyIdentity: async () => identity,
        move: {
          submitCanonical: async (input) => {
            calls.push(input);
            return {
              ok: true,
              inviteId: input.inviteId,
              matchId: input.matchId,
              actorUid: input.playerId,
              outcome: "applied",
            };
          },
        },
        surrender: {
          surrenderCanonical: async (input) => {
            calls.push(input);
            return {
              ok: true,
              inviteId: input.inviteId,
              matchId: input.matchId,
              actorUid: input.playerId,
            };
          },
        },
        timer: {
          startCanonical: async (input) => {
            calls.push(input);
            return {
              ok: true,
              timer: { state: "running", turnNumber: 4, deadlineAtMs: 12345 },
              duration: 90_000,
            };
          },
          claimCanonical: async (input) => {
            calls.push(input);
            return { ok: true };
          },
        },
        logFailure: () => {},
      },
    );
    assert.equal(response.status, 503, path);
    assert.deepEqual(await response.json(), {
      ok: false,
      error: "unavailable",
      message: "gameplay-service-unavailable",
    });
    assert.deepEqual(calls, [], path);
  }
});

test("strict move cutover requests a reload without writing and admits compact fallback", async () => {
  const h = moveFixture();
  const strict: Env = { ...env, MOVE_PROTOCOL: "v2" };
  const legacy = await h.call(strict);
  assert.equal(legacy.status, 426);
  assert.equal(legacy.headers.get("X-Mons-Data-Status"), "update-required");
  assert.equal(
    legacy.headers.get("Access-Control-Expose-Headers"),
    "X-Mons-Data-Status",
  );
  assert.deepEqual(h.calls, []);
  const command = await compactMove(h.body, "fen");
  const response = await h.call(strict, command);
  assert.equal(response.status, 200);
  assert.deepEqual(h.calls, [{ ...command, opponentId: "guest" }]);
});
