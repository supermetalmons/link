import {
  canonicalAutomatchFixture,
  retainedAutomatchRecordsFixture,
} from "./automatchRecordFixture.ts";
import {
  retainedInviteSourceFixture,
  inviteDocumentFixture,
} from "./inviteDocumentFixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  decodeAutomatchEntries as parseAutomatchEntries,
  decodeAutomatchEntry as parseAutomatchEntry,
} from "../../../runtime/automatchRecords.js";
import { AuthApiFailure } from "../src/authErrors.ts";
import { createAutomatchProfileOutboxSnapshot } from "../src/automatchProjectionRecords.ts";
import {
  AUTOMATCH_TOTAL_TIMEOUT_MS,
  cancelQueuedAutomatch as cancelQueuedAutomatchImpl,
  emptyAutomatchProfile,
  findOwnedQueuedAutomatches,
  getFirstQueuedAutomatch,
  startAutomatch as startAutomatchImpl,
  type AutomatchDependencies,
} from "../src/automatch.ts";
import { GameSessionMutationLeaseReleaseFailure } from "../src/gameSessionMutations.ts";
import type { AutomatchRepository } from "../src/gameplayContracts.ts";
import type { GameSessionPort } from "../src/gameSessionContracts.ts";
import { GameSessionMutationLockFailure } from "../src/gameplayCoordinationD1.ts";
import type { GameplayProfile } from "../src/gameplayRepository.ts";
import { cancelAutomatch as cancelAutomatchImpl } from "../src/gameplayRoute.ts";
import type {
  ProfileOwnershipQuery,
  ProfileOwnershipSnapshot,
} from "../src/profileOwnership.ts";
import type { RequestIdentity } from "../src/requestIdentity.ts";
import {
  STATE_SERVER_TIMESTAMP,
  stateIncrement,
} from "../test/stateRepositoryTestTypes.ts";
import {
  createAutomatchPersistenceStub,
  createAutomatchQueueLookup,
} from "./automatchPersistenceTestUtils.ts";
import {
  attachGameplayTestPorts,
  type LegacyGameplayTestMethods,
} from "./gameSessionTestPorts.ts";
import { createMemoryGameplayCoordinationStores } from "./gameplayCoordinationTestUtils.ts";

function decodeAutomatchEntry(value: unknown) {
  return parseAutomatchEntry(canonicalAutomatchFixture("automatch", value));
}
function decodeAutomatchEntries(value: unknown) {
  return parseAutomatchEntries(
    retainedAutomatchRecordsFixture("automatch", value),
  );
}

const identity: RequestIdentity = {
  uid: "guest-uid",
};
const AUTOMATCH_OPERATION_ID = "00000000-0000-4000-8000-000000000001";

const coordinationByRepository = new WeakMap<
  AutomatchRepository,
  ReturnType<typeof createMemoryGameplayCoordinationStores>
>();

function coordinationFor(repository: AutomatchRepository) {
  let coordination = coordinationByRepository.get(repository);
  if (!coordination) {
    coordination = createMemoryGameplayCoordinationStores();
    coordinationByRepository.set(repository, coordination);
  }
  return coordination;
}

function automatchDependencies(
  repository: AutomatchRepository,
  dependencies: Partial<AutomatchDependencies> = {},
): AutomatchDependencies {
  return {
    mutationLocks: coordinationFor(repository).mutationLocks,
    ...dependencies,
  };
}

function startAutomatch(
  identity: Parameters<typeof startAutomatchImpl>[0],
  request: Parameters<typeof startAutomatchImpl>[1],
  repository: AutomatchRepository,
  dependencies: Partial<AutomatchDependencies> = {},
) {
  return startAutomatchImpl(
    identity,
    request,
    repository,
    automatchDependencies(repository, dependencies),
  );
}

function cancelQueuedAutomatch(
  queued: { inviteId: string; data: Record<string, unknown> },
  repository: AutomatchRepository,
  dependencies: Partial<AutomatchDependencies> = {},
  signal?: AbortSignal,
) {
  const data = decodeAutomatchEntry(queued.data);
  assert.ok(data);
  return cancelQueuedAutomatchImpl(
    { inviteId: queued.inviteId, data },
    repository,
    automatchDependencies(repository, dependencies),
    signal,
  );
}

function cancelAutomatch(
  identity: Parameters<typeof cancelAutomatchImpl>[0],
  repository: AutomatchRepository,
  dependencies: Partial<AutomatchDependencies> = {},
) {
  return cancelAutomatchImpl(
    identity,
    repository,
    automatchDependencies(repository, dependencies),
  );
}

async function automatchOwnerLockId(owner: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(owner),
  );
  return `automatch-owner-${Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")}`;
}
function request(
  emojiId = 1,
  aura: import("@mons/shared/appearance").Aura | "" = "none",
  operationId = AUTOMATCH_OPERATION_ID,
) {
  return { operationId, emojiId, aura: aura === "" ? ("none" as const) : aura };
}

function receiptFromUpdates(
  updates: Record<string, unknown>,
  operationId = AUTOMATCH_OPERATION_ID,
): unknown {
  return {
    ...(updates[`gameplayMutationReceipts/${operationId}`] as Record<
      string,
      unknown
    >),
    completedAtMs: 1,
  };
}

function storedAutomatchReceipt(
  inviteId: string,
  mode: "matched" | "pending" = "pending",
  operationId = AUTOMATCH_OPERATION_ID,
): Record<string, unknown> {
  return {
    schemaVersion: 2,
    effects: { state: "enabled" },
    aura: "none" as const,
    completedAtMs: 1,
    emojiId: 1,
    inviteId,
    kind: "automatch-start",
    operationId,
    profileProjectionRequestId: null,
    requesterUid: identity.uid,
    response: {
      ok: true,
      inviteId,
      mode,
      matchedImmediately: mode === "matched",
    },
    telegramProjection: false,
  };
}

function assertPendingReceiptUpdates(
  updates: Record<string, unknown>,
  inviteId: string,
  operationId = AUTOMATCH_OPERATION_ID,
  requesterUid = identity.uid,
): void {
  assert.deepEqual(updates[`gameplayMutationReceipts/${operationId}`], {
    schemaVersion: 2,
    effects: { state: "enabled" },
    aura: "none" as const,
    completedAtMs: STATE_SERVER_TIMESTAMP,
    emojiId: 1,
    inviteId,
    kind: "automatch-start",
    operationId,
    profileProjectionRequestId: null,
    requesterUid,
    response: {
      ok: true,
      inviteId,
      mode: "pending",
      matchedImmediately: false,
    },
    telegramProjection: false,
  });
  assert.deepEqual(
    updates[`gameplayMutationReceiptExpirations/${operationId}`],
    { schemaVersion: 1, completedAtMs: STATE_SERVER_TIMESTAMP },
  );
  assert.equal(
    updates[`invites/${inviteId}/automatchOperationIds/${requesterUid}`],
    operationId,
  );
}

const profile: GameplayProfile = {
  aura: "rainbow",
  emoji: 9,
  eth: "0xabcdef",
  profileId: "guest-profile",
  rating: 1512,
  sol: "guest-sol",
  username: "Alice",
};

type OwnershipState = Readonly<{
  aliasesByProfileId?: Readonly<Record<string, readonly string[]>>;
  ownerByUid?: Readonly<Record<string, string | null>>;
  profilesById?: Readonly<Record<string, GameplayProfile>>;
}>;

function ownershipSnapshot(
  query: ProfileOwnershipQuery,
  state: OwnershipState = {},
): ProfileOwnershipSnapshot {
  const ownerByUid = new Map(
    query.loginUids.map((uid) => {
      const configured = state.ownerByUid?.[uid];
      const profileId =
        configured === undefined
          ? uid === identity.uid
            ? profile.profileId
            : `${uid}-profile`
          : configured;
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
            state.profilesById?.[profileId] ||
            (profileId === profile.profileId
              ? profile
              : { ...emptyAutomatchProfile(), profileId }),
          revision: 1,
        },
      ]),
    ),
  };
}

function repository(
  overrides: Partial<AutomatchRepository & LegacyGameplayTestMethods> = {},
  readReceipt: (() => unknown) | null = null,
): AutomatchRepository & LegacyGameplayTestMethods {
  const transactionValues = new Map<string, unknown>();
  const receiptValues = new Map<string, unknown>();
  const getStatePath = overrides.getStatePath;
  const patchStateRoot = overrides.patchStateRoot;
  const {
    getStatePath: _ignoredGet,
    patchStateRoot: _ignoredPatch,
    ...remainingOverrides
  } = overrides;
  const source: Omit<AutomatchRepository, keyof GameSessionPort> &
    LegacyGameplayTestMethods &
    Pick<GameSessionPort, "readInviteMetadata"> = {
    automatchPersistence: createAutomatchPersistenceStub({
      readQueuedByLogins: createAutomatchQueueLookup(getStatePath),
    }),
    readProfileOwnershipSnapshot: async (query) => ownershipSnapshot(query),
    readInviteMetadata: async (inviteId, signal) =>
      retainedInviteSourceFixture(
        ((await getStatePath?.(`invites/${inviteId}`, undefined, signal)) ??
          null) as Record<string, unknown> | null,
      ),
    getStatePath: async (path, query, signal) => {
      assert.ok(!/^invites\/[^/]+$/.test(path), "use readInviteMetadata");
      return path.startsWith("gameplayMutationReceipts/")
        ? readReceipt
          ? readReceipt()
          : (receiptValues.get(path) ?? null)
        : (getStatePath?.(path, query, signal) ?? null);
    },
    patchStateRoot: async (updates, signal) => {
      for (const [path, value] of Object.entries(updates)) {
        if (path.startsWith("gameplayMutationReceipts/")) {
          receiptValues.set(path, {
            ...(value as Record<string, unknown>),
            completedAtMs: 1,
          });
        }
      }
      await patchStateRoot?.(updates, signal);
    },
    transactStatePath: async (path, updater) => {
      const decision = updater(transactionValues.get(path) ?? null) as {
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
          value: transactionValues.get(path) ?? null,
        };
      }
      transactionValues.set(path, decision.value);
      return {
        committed: true,
        ...(decision.decision === undefined
          ? {}
          : { decision: decision.decision }),
        value: decision.value,
      };
    },
    ...remainingOverrides,
  };
  const result = attachGameplayTestPorts(source);
  result.readAutomatchProfileOutbox = async (inviteId, signal) => {
    const requestId = await getStatePath?.(
      `profileGameProjectionOutbox/automatch/${inviteId}/requestId`,
      undefined,
      signal,
    );
    return createAutomatchProfileOutboxSnapshot(
      requestId == null
        ? null
        : canonicalAutomatchFixture("profileGameProjectionOutbox/automatch", {
            requestId,
          }),
    );
  };
  return result;
}

test("reselects and rereads ownership after a named journal selection conflict", async () => {
  const repo = repository();
  const commit = repo.commitSessionChanges;
  const readOwnership = repo.readProfileOwnershipSnapshot;
  let attempts = 0;
  let ownershipReads = 0;
  const delays: number[] = [];
  repo.readProfileOwnershipSnapshot = async (query) => {
    ownershipReads++;
    return readOwnership(query);
  };
  repo.commitSessionChanges = async (changes, signal) => {
    attempts++;
    if (attempts === 1) throw new Error("D1_ERROR: automatch-selection-stale");
    return commit(changes, signal);
  };
  const result = await startAutomatch(identity, request(), repo, {
    wait: async (milliseconds) => {
      delays.push(milliseconds);
    },
    random: () => 0,
  });
  assert.equal(result.ok && result.mode, "pending");
  assert.equal(attempts, 2);
  assert.equal(ownershipReads, 2);
  assert.equal(delays.length, 1);
  assert.ok(delays[0]! >= 1 && delays[0]! <= 5);
});

test("bounds repeated journal selection conflicts without retrying an ambiguous committed write", async () => {
  const repo = repository();
  let attempts = 0;
  const delays: number[] = [];
  repo.commitSessionChanges = async () => {
    attempts++;
    throw new Error("D1_ERROR: automatch-selection-stale");
  };
  await assert.rejects(
    startAutomatch(identity, request(), repo, {
      wait: async (milliseconds) => {
        delays.push(milliseconds);
      },
      random: () => 0,
    }),
    /automatch-selection-stale/,
  );
  assert.equal(attempts, 32);
  assert.equal(delays.length, 31);
  assert.ok(delays.every((delay) => delay >= 1 && delay <= 50));
});

test("selection retries keep the original cancellation signal", async () => {
  const repo = repository();
  const controller = new AbortController();
  let attempts = 0;
  repo.commitSessionChanges = async () => {
    attempts++;
    throw new Error("D1_ERROR: automatch-selection-stale");
  };
  await assert.rejects(
    startAutomatch(identity, request(), repo, {
      signal: controller.signal,
      wait: async () => {
        controller.abort(new Error("original-deadline"));
      },
      random: () => 0,
    }),
    /original-deadline/,
  );
  assert.equal(attempts, 1);
});

test("normalizes the first bounded queue result", () => {
  assert.deepEqual(
    getFirstQueuedAutomatch(
      decodeAutomatchEntries({ auto_one: { uid: "host" } }),
    ),
    {
      inviteId: "auto_one",
      data: decodeAutomatchEntry({ uid: "host" }),
    },
  );
  assert.equal(getFirstQueuedAutomatch(null), null);
  assert.equal(getFirstQueuedAutomatch({}), null);
  assert.deepEqual(emptyAutomatchProfile(), {
    aura: "none" as const,
    emoji: 0,
    eth: "",
    profileId: "",
    rating: 0,
    sol: "",
    username: "",
  });
});

test("creates a pending automatch with profile metadata and exact roots", async () => {
  let updates: Record<string, unknown> | null = null;
  const randomValues = [
    ...Array.from({ length: 26 }, (_, index) => (index + 0.5) / 62),
    0.75,
    0.01,
  ];
  let randomCalls = 0;
  let projectionRequestIdCalls = 0;
  const projectionTasks: unknown[] = [];
  const profileProjectionTasks: unknown[] = [];
  const result = await startAutomatch(
    identity,
    request(),
    repository({
      getStatePath: async (path, query) => {
        if (path === `gameplayMutationReceipts/${AUTOMATCH_OPERATION_ID}`) {
          return null;
        }
        assert.equal(path, "automatch");
        if (query?.orderBy === "uid") {
          assert.deepEqual(query, {
            orderBy: "uid",
            equalTo: identity.uid,
            limitToFirst: 2,
          });
          return null;
        }
        assert.deepEqual(query, { orderBy: "$key", limitToFirst: 1 });
        return null;
      },
      patchStateRoot: async (value) => {
        updates = value;
      },
    }),
    {
      createProjectionRequestId: () => {
        assert.equal(randomCalls, randomValues.length);
        return `request-${++projectionRequestIdCalls}`;
      },
      enqueueTelegramProjection: async (task) => {
        projectionTasks.push(task);
      },
      enqueueProfileGameProjection: async (task) => {
        profileProjectionTasks.push(task);
      },
      random: () => {
        assert.ok(randomCalls < randomValues.length);
        return randomValues[randomCalls++]!;
      },
    },
  );
  assert.equal(randomCalls, randomValues.length);
  assert.equal(projectionRequestIdCalls, 1);
  assert.deepEqual(result, {
    ok: true,
    inviteId: "auto_abcdefghijk",
    mode: "pending",
    matchedImmediately: false,
  });
  assert.deepEqual(projectionTasks, [
    {
      kind: "automatch-telegram-projection",
      inviteId: "auto_abcdefghijk",
      requestId: "request-1",
    },
  ]);
  assert.deepEqual(profileProjectionTasks, [
    {
      kind: "automatch-profile-game-projection",
      inviteId: "auto_abcdefghijk",
      requestId: "request-1",
    },
  ]);
  assert.ok(updates);
  assert.deepEqual(Object.keys(updates).sort(), [
    "automatch/auto_abcdefghijk",
    `gameplayMutationReceiptExpirations/${AUTOMATCH_OPERATION_ID}`,
    `gameplayMutationReceipts/${AUTOMATCH_OPERATION_ID}`,
    "invites/auto_abcdefghijk",
    "players/guest-uid/matches/auto_abcdefghijk",
    "profileGameProjectionOutbox/automatch/auto_abcdefghijk",
    "telegramAutomatches/auto_abcdefghijk",
    "telegramProjectionOutbox/automatch/auto_abcdefghijk",
  ]);
  const receipt = updates[
    `gameplayMutationReceipts/${AUTOMATCH_OPERATION_ID}`
  ] as Record<string, unknown>;
  assert.equal(receipt.schemaVersion, 2);
  assert.equal(receipt.kind, "automatch-start");
  assert.equal(receipt.operationId, AUTOMATCH_OPERATION_ID);
  assert.equal(receipt.requesterUid, identity.uid);
  assert.equal(receipt.emojiId, 1);
  assert.equal(receipt.aura, "none");
  assert.equal(receipt.inviteId, "auto_abcdefghijk");
  assert.equal(receipt.profileProjectionRequestId, "request-1");
  assert.equal(receipt.telegramProjection, true);
  assert.deepEqual(receipt.response, result);
  assert.deepEqual(
    updates[`gameplayMutationReceiptExpirations/${AUTOMATCH_OPERATION_ID}`],
    { schemaVersion: 1, completedAtMs: STATE_SERVER_TIMESTAMP },
  );
  const queue = updates["automatch/auto_abcdefghijk"] as Record<
    string,
    unknown
  >;
  const match = updates["players/guest-uid/matches/auto_abcdefghijk"] as Record<
    string,
    unknown
  >;
  const invite = updates["invites/auto_abcdefghijk"] as Record<string, unknown>;
  const telegram = updates["telegramAutomatches/auto_abcdefghijk"] as Record<
    string,
    unknown
  >;
  assert.deepEqual(
    updates["profileGameProjectionOutbox/automatch/auto_abcdefghijk"],
    {
      schemaVersion: 2,
      status: "pending",
      requestId: "request-1",
      reason: "automatch-queue",
      sourceUpdatedAtMs: STATE_SERVER_TIMESTAMP,
      lastQueuedAtMs: STATE_SERVER_TIMESTAMP,
      historicalMatches: {},
      archiveRetry: null,
    },
  );
  assert.deepEqual(
    updates["telegramProjectionOutbox/automatch/auto_abcdefghijk"],
    {
      schemaVersion: 2,
      status: "pending",
      requestId: "request-1",
      updatedAtMs: STATE_SERVER_TIMESTAMP,
    },
  );
  assert.equal(queue.emojiId, 9);
  assert.equal(queue.profileId, "guest-profile");
  assert.equal(queue.password, "lmnopqrstuvwxyz");
  assert.deepEqual(queue.timestamp, STATE_SERVER_TIMESTAMP);
  assert.equal(match.emojiId, 9);
  assert.equal(match.aura, "rainbow");
  assert.equal(match.color, "black");
  assert.equal(match.gameVariant, "Classic");
  assert.equal(queue.gameVariant, "Classic");
  assert.equal(typeof match.fen, "string");
  assert.deepEqual(
    invite,
    inviteDocumentFixture({
      version: 2,
      hostId: "guest-uid",
      hostColor: "black",
      guestId: null,
      password: "lmnopqrstuvwxyz",
      automatchStateHint: "pending",
      automatchCanceledAt: null,
      automatchOperationIds: {
        [identity.uid]: AUTOMATCH_OPERATION_ID,
      },
      telegramDeliveryVersion: 2,
    }),
  );
  assert.equal(telegram.lifecycle, "pending");
  assert.equal(telegram.generation, 1);
  assert.match(
    String(telegram.waitingText),
    /Alice \(1512\).*looking for a match/,
  );
});

test("returns a committed pending automatch despite release failure", async () => {
  const profileTasks: unknown[] = [];
  const telegramTasks: unknown[] = [];
  let committed = false;
  const value = repository({
    getStatePath: async (path) => {
      if (!committed) return null;
      if (path === "automatch/auto_aaaaaaaaaaa") {
        return { uid: identity.uid };
      }
      if (path === "invites/auto_aaaaaaaaaaa") {
        return {
          hostId: identity.uid,
          guestId: null,
          automatchStateHint: "pending",
        };
      }
      if (
        path ===
        "profileGameProjectionOutbox/automatch/auto_aaaaaaaaaaa/requestId"
      ) {
        return "pending-release";
      }
      return null;
    },
    patchStateRoot: async () => {
      committed = true;
      throw new Error("response-lost-after-commit");
    },
  });
  const stores = coordinationFor(value);
  const release = stores.mutationLocks.release;
  stores.mutationLocks.release = async (lock, ownerId) => {
    if (lock.lockId === "auto_aaaaaaaaaaa") {
      throw new GameSessionMutationLockFailure("release");
    }
    await release(lock, ownerId);
  };

  const result = await startAutomatch(identity, request(), value, {
    createProjectionRequestId: () => "pending-release",
    enqueueProfileGameProjection: async (task) => {
      profileTasks.push(task);
    },
    enqueueTelegramProjection: async (task) => {
      telegramTasks.push(task);
    },
    random: () => 0,
  });
  assert.deepEqual(result, {
    ok: true,
    inviteId: "auto_aaaaaaaaaaa",
    mode: "pending",
    matchedImmediately: false,
  });
  assert.deepEqual(profileTasks, [
    {
      kind: "automatch-profile-game-projection",
      inviteId: "auto_aaaaaaaaaaa",
      requestId: "pending-release",
    },
  ]);
  assert.deepEqual(telegramTasks, [
    {
      kind: "automatch-telegram-projection",
      inviteId: "auto_aaaaaaaaaaa",
      requestId: "pending-release",
    },
  ]);
});

test("uses client metadata without canonical ownership for an unlinked login", async () => {
  const logs: string[] = [];
  let updates: Record<string, unknown> = {};
  const result = await startAutomatch(
    identity,
    request(3, "rainbow"),
    repository({
      readProfileOwnershipSnapshot: async (query) =>
        ownershipSnapshot(query, {
          ownerByUid: { [identity.uid]: null },
        }),
      patchStateRoot: async (value) => {
        updates = value;
      },
    }),
    {
      createProjectionRequestId: () => "request-1",
      logProfileFailure: () => logs.push("failed"),
      random: () => 0,
    },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(logs, []);
  const queue = updates["automatch/auto_aaaaaaaaaaa"] as Record<
    string,
    unknown
  >;
  const match = updates["players/guest-uid/matches/auto_aaaaaaaaaaa"] as Record<
    string,
    unknown
  >;
  assert.equal(queue.profileId, null);
  assert.equal(queue.rating, 0);
  assert.equal(queue.emojiId, 3);
  assert.equal(match.emojiId, 3);
  assert.equal(match.aura, "rainbow");
});

test("automatch queue failures preserve the committed response and outboxes", async () => {
  let updates: Record<string, unknown> = {};
  const failures: string[] = [];
  const result = await startAutomatch(
    identity,
    request(),
    repository({
      getStatePath: async () => null,
      patchStateRoot: async (value) => {
        updates = value;
      },
    }),
    {
      createProjectionRequestId: () => "request-1",
      enqueueTelegramProjection: async () => {
        throw new Error("queue-unavailable");
      },
      enqueueProfileGameProjection: async () => {
        throw new Error("profile-queue-unavailable");
      },
      logProjectionFailure: (task) =>
        failures.push(`telegram:${task.inviteId}`),
      logProfileGameProjectionFailure: (task) =>
        failures.push(`profile:${task.inviteId}`),
      random: () => 0,
    },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(failures, [
    "telegram:auto_aaaaaaaaaaa",
    "profile:auto_aaaaaaaaaaa",
  ]);
  assert.deepEqual(
    updates["profileGameProjectionOutbox/automatch/auto_aaaaaaaaaaa"],
    {
      schemaVersion: 2,
      status: "pending",
      requestId: "request-1",
      reason: "automatch-queue",
      sourceUpdatedAtMs: STATE_SERVER_TIMESTAMP,
      lastQueuedAtMs: STATE_SERVER_TIMESTAMP,
      historicalMatches: {},
      archiveRetry: null,
    },
  );
  assert.deepEqual(
    updates["telegramProjectionOutbox/automatch/auto_aaaaaaaaaaa"],
    {
      schemaVersion: 2,
      status: "pending",
      requestId: "request-1",
      updatedAtMs: STATE_SERVER_TIMESTAMP,
    },
  );
});

test("fails closed before reading a queue when ownership is unavailable", async () => {
  let queueReads = 0;
  let writes = 0;
  await assert.rejects(
    () =>
      startAutomatch(
        identity,
        request(),
        repository({
          readProfileOwnershipSnapshot: async () => {
            throw new Error("profile-unavailable");
          },
          getStatePath: async () => {
            queueReads++;
            return { auto_existing: { uid: identity.uid } };
          },
          patchStateRoot: async () => {
            writes++;
          },
        }),
        { logProfileFailure: () => undefined },
      ),
    (error: unknown) =>
      error instanceof AuthApiFailure &&
      error.status === 503 &&
      error.message === "profile-ownership-unavailable",
  );
  assert.equal(queueReads, 0);
  assert.equal(writes, 0);
});

test("returns pending automatches for the same login or profile", async (t) => {
  for (const [name, queuedProfile, queuedUid] of [
    ["login", "other-profile", "guest-uid"],
    ["profile", "stale-profile", "other-uid"],
  ] as const) {
    await t.test(name, async () => {
      let updates: Record<string, unknown> = {};
      const result = await startAutomatch(
        identity,
        request(),
        repository({
          readProfileOwnershipSnapshot: async (query) =>
            ownershipSnapshot(query, {
              ownerByUid: {
                [identity.uid]: profile.profileId,
                "other-uid": profile.profileId,
              },
              aliasesByProfileId: {
                [profile.profileId]: [identity.uid, "other-uid"],
              },
            }),
          getStatePath: async (path) => {
            const queue = {
              profileId: queuedProfile,
              uid: queuedUid,
            };
            if (path === "automatch") return { auto_existing: queue };
            if (path === "automatch/auto_existing") return queue;
            if (path === "invites/auto_existing") {
              return {
                hostId: queuedUid,
                guestId: null,
                automatchStateHint: "pending",
              };
            }
            assert.fail(`unexpected path ${path}`);
          },
          patchStateRoot: async (value) => {
            updates = value;
          },
        }),
      );
      assert.deepEqual(result, {
        ok: true,
        inviteId: "auto_existing",
        mode: "pending",
        matchedImmediately: false,
      });
      assertPendingReceiptUpdates(updates, "auto_existing");
    });
  }
});

test("receipts a same-login queue that appears after owner convergence", async () => {
  let updates: Record<string, unknown> = {};
  let uidReads = 0;
  const result = await startAutomatch(
    identity,
    request(),
    repository({
      getStatePath: async (path, query) => {
        if (path === "automatch/auto_late") {
          return { uid: identity.uid };
        }
        if (path === "invites/auto_late") {
          return {
            hostId: identity.uid,
            guestId: null,
            automatchStateHint: "pending",
          };
        }
        assert.equal(path, "automatch");
        if (query?.orderBy === "uid") {
          uidReads++;
          return null;
        }
        assert.deepEqual(query, { orderBy: "$key", limitToFirst: 1 });
        return { auto_late: { uid: identity.uid } };
      },
      patchStateRoot: async (value) => {
        updates = value;
      },
    }),
  );

  assert.deepEqual(result, {
    ok: true,
    inviteId: "auto_late",
    mode: "pending",
    matchedImmediately: false,
  });
  assert.equal(uidReads, 1);
  assertPendingReceiptUpdates(updates, "auto_late");
});

test("finds another owned login queue before scanning for a match", async () => {
  let updates: Record<string, unknown> = {};
  const queriedUids: unknown[] = [];
  const result = await startAutomatch(
    identity,
    request(),
    repository({
      readProfileOwnershipSnapshot: async (query) =>
        ownershipSnapshot(query, {
          ownerByUid: {
            [identity.uid]: profile.profileId,
            "alternate-uid": profile.profileId,
          },
          aliasesByProfileId: {
            [profile.profileId]: ["alternate-uid", identity.uid],
          },
        }),
      getStatePath: async (path, query) => {
        if (path === "automatch/auto_owned") {
          return {
            uid: "alternate-uid",
            profileId: profile.profileId,
            timestamp: 1,
          };
        }
        if (path === "invites/auto_owned") {
          return {
            hostId: "alternate-uid",
            guestId: null,
            automatchStateHint: "pending",
          };
        }
        assert.equal(path, "automatch");
        assert.equal(query?.orderBy, "uid");
        queriedUids.push(query?.equalTo);
        return query?.equalTo === "alternate-uid"
          ? {
              auto_owned: {
                uid: "alternate-uid",
                profileId: profile.profileId,
                timestamp: 1,
              },
            }
          : null;
      },
      patchStateRoot: async (value) => {
        updates = value;
      },
    }),
  );

  assert.deepEqual(result, {
    ok: true,
    inviteId: "auto_owned",
    mode: "pending",
    matchedImmediately: false,
  });
  assertPendingReceiptUpdates(updates, "auto_owned");
  assert.deepEqual(queriedUids, ["alternate-uid", identity.uid]);
});

test("receipts a pending shortcut as matched when the guest wins the invite race", async () => {
  let updates: Record<string, unknown> = {};
  const result = await startAutomatch(
    identity,
    request(),
    repository({
      getStatePath: async (path) => {
        if (path === "automatch") {
          return { auto_race: { uid: identity.uid } };
        }
        if (path === "automatch/auto_race") return null;
        if (path === "invites/auto_race") {
          return {
            hostId: identity.uid,
            guestId: "matched-guest",
            automatchStateHint: "matched",
          };
        }
        assert.fail(`unexpected path ${path}`);
      },
      patchStateRoot: async (value) => {
        updates = value;
      },
    }),
  );

  assert.deepEqual(result, {
    ok: true,
    inviteId: "auto_race",
    mode: "matched",
    matchedImmediately: true,
  });
  const receipt = updates[
    `gameplayMutationReceipts/${AUTOMATCH_OPERATION_ID}`
  ] as Record<string, unknown>;
  assert.equal(receipt.inviteId, "auto_race");
  assert.equal(receipt.profileProjectionRequestId, null);
  assert.deepEqual(receipt.response, result);
  assert.equal(
    updates[`invites/auto_race/automatchOperationIds/${identity.uid}`],
    AUTOMATCH_OPERATION_ID,
  );
});

test("does not receipt a canceled pending shortcut", async () => {
  let updates: Record<string, unknown> = {};
  let ownerQueueReads = 0;
  const result = await startAutomatch(
    identity,
    request(),
    repository({
      getStatePath: async (path, query) => {
        if (path === "automatch") {
          if (query?.orderBy === "uid" && ownerQueueReads++ === 0) {
            return { auto_canceled: { uid: identity.uid } };
          }
          return null;
        }
        if (path === "automatch/auto_canceled") return null;
        if (path === "invites/auto_canceled") {
          return {
            hostId: identity.uid,
            guestId: null,
            automatchStateHint: "canceled",
          };
        }
        assert.fail(`unexpected path ${path}`);
      },
      patchStateRoot: async (value) => {
        updates = value;
      },
    }),
    { random: () => 0 },
  );

  assert.deepEqual(result, {
    ok: true,
    inviteId: "auto_aaaaaaaaaaa",
    mode: "pending",
    matchedImmediately: false,
  });
  assert.equal(
    updates[`invites/auto_canceled/automatchOperationIds/${identity.uid}`],
    undefined,
  );
  assert.equal(
    (
      updates[`gameplayMutationReceipts/${AUTOMATCH_OPERATION_ID}`] as Record<
        string,
        unknown
      >
    ).inviteId,
    "auto_aaaaaaaaaaa",
  );
});

test("reconciles existing-invite receipts with a fresh signal and no projections", async (t) => {
  for (const mode of ["pending", "matched"] as const) {
    for (const failure of [
      "response-lost-after-commit",
      "D1_ERROR: automatch-selection-stale",
    ]) {
      await t.test(`${mode}: ${failure}`, async () => {
        const controller = new AbortController();
        let writes = 0;
        let proofReads = 0;
        let projections = 0;
        const value = repository({
          getStatePath: async (path) => {
            if (path === "automatch") {
              return { auto_owned: { uid: identity.uid } };
            }
            if (path === "automatch/auto_owned") {
              return { uid: identity.uid };
            }
            if (path === "invites/auto_owned") {
              return {
                hostId: identity.uid,
                guestId: mode === "matched" ? "other-guest" : null,
                automatchStateHint: mode,
              };
            }
            assert.fail(`unexpected path ${path}`);
          },
          patchStateRoot: async (_updates, signal) => {
            writes++;
            assert.equal(signal, controller.signal);
            controller.abort();
            throw new Error(failure);
          },
        });
        const readReceipt = value.readAutomatchReceipt;
        value.readAutomatchReceipt = async (operationId, signal) => {
          if (writes > 0) {
            proofReads++;
            assert.ok(signal);
            assert.notEqual(signal, controller.signal);
            assert.equal(signal.aborted, false);
          }
          return readReceipt(operationId, signal);
        };

        const result = await startAutomatch(identity, request(), value, {
          signal: controller.signal,
          wait: async () => assert.fail("must reconcile without reselection"),
          enqueueProfileGameProjection: async () => {
            projections++;
          },
          enqueueTelegramProjection: async () => {
            projections++;
          },
        });

        assert.deepEqual(result, {
          ok: true,
          inviteId: "auto_owned",
          mode,
          matchedImmediately: mode === "matched",
        });
        assert.equal(writes, 1);
        assert.equal(proofReads, 1);
        assert.equal(projections, 0);
      });
    }
  }
});

test("a skipped automatch preparation does not hide an invite release failure", async (t) => {
  for (const path of ["existing", "matched"] as const) {
    await t.test(path, async () => {
      const uid = path === "existing" ? identity.uid : "host-uid";
      const releaseFailure = new GameSessionMutationLockFailure("release");
      let prepared = false;
      let proofReads = 0;
      let writes = 0;
      let projections = 0;
      const value = repository({
        getStatePath: async (recordPath) => {
          if (recordPath === "automatch") {
            return { auto_stale: { uid } };
          }
          if (recordPath === "automatch/auto_stale") return { uid };
          if (recordPath === "invites/auto_stale") {
            prepared = true;
            return {
              hostId: uid,
              guestId: path === "matched" ? "other-guest" : null,
              automatchStateHint: "canceled",
            };
          }
          assert.fail(`unexpected path ${recordPath}`);
        },
        patchStateRoot: async () => {
          writes++;
        },
      });
      const readReceipt = value.readAutomatchReceipt;
      value.readAutomatchReceipt = async (operationId, signal) => {
        if (prepared) proofReads++;
        return readReceipt(operationId, signal);
      };
      const locks = coordinationFor(value).mutationLocks;
      const release = locks.release;
      locks.release = async (lock, ownerId) => {
        if (lock.lockId === "auto_stale") throw releaseFailure;
        await release(lock, ownerId);
      };

      await assert.rejects(
        startAutomatch(identity, request(), value, {
          enqueueProfileGameProjection: async () => {
            projections++;
          },
          enqueueTelegramProjection: async () => {
            projections++;
          },
        }),
        (error: unknown) => {
          assert.ok(error instanceof GameSessionMutationLeaseReleaseFailure);
          assert.equal(error.cause, releaseFailure);
          assert.equal(error.workCompleted, true);
          assert.equal(error.workError, undefined);
          return true;
        },
      );
      assert.equal(prepared, true);
      assert.equal(writes, 0);
      assert.equal(proofReads, 0);
      assert.equal(projections, 0);
    });
  }
});

test("automatch admission failure before commit never reconciles or projects", async (t) => {
  for (const path of ["pending", "existing", "matched"] as const) {
    await t.test(path, async () => {
      const uid = path === "existing" ? identity.uid : "host-uid";
      const admissionFailure = new Error("writes-disabled");
      let guardCalls = 0;
      let proofReads = 0;
      let writes = 0;
      let projections = 0;
      const value = repository({
        getStatePath: async (recordPath) => {
          if (path === "pending") return null;
          if (recordPath === "automatch") {
            return { auto_guarded: { uid } };
          }
          if (recordPath === "automatch/auto_guarded") return { uid };
          if (recordPath === "invites/auto_guarded") {
            return {
              hostId: uid,
              guestId: null,
              automatchStateHint: "pending",
            };
          }
          assert.fail(`unexpected path ${recordPath}`);
        },
        patchStateRoot: async () => {
          writes++;
        },
      });
      const readReceipt = value.readAutomatchReceipt;
      value.readAutomatchReceipt = async (operationId, signal) => {
        if (guardCalls > 0) proofReads++;
        return readReceipt(operationId, signal);
      };

      await assert.rejects(
        startAutomatch(identity, request(), value, {
          assertMutationAllowed: async () => {
            guardCalls++;
            throw admissionFailure;
          },
          enqueueProfileGameProjection: async () => {
            projections++;
          },
          enqueueTelegramProjection: async () => {
            projections++;
          },
          random: () => 0,
        }),
        (error: unknown) => error === admissionFailure,
      );
      assert.equal(guardCalls, 1);
      assert.equal(writes, 0);
      assert.equal(proofReads, 0);
      assert.equal(projections, 0);
    });
  }
});

test("resolved pending and existing commits survive release failure without proof reads", async (t) => {
  for (const path of ["pending", "existing"] as const) {
    await t.test(path, async () => {
      const inviteId = path === "pending" ? "auto_aaaaaaaaaaa" : "auto_owned";
      const controller = new AbortController();
      const projections: string[] = [];
      let writes = 0;
      let proofReads = 0;
      const value = repository({
        getStatePath: async (recordPath) => {
          if (path === "pending") return null;
          if (recordPath === "automatch") {
            return { [inviteId]: { uid: identity.uid } };
          }
          if (recordPath === `automatch/${inviteId}`) {
            return { uid: identity.uid };
          }
          if (recordPath === `invites/${inviteId}`) {
            return {
              hostId: identity.uid,
              guestId: null,
              automatchStateHint: "pending",
            };
          }
          assert.fail(`unexpected path ${recordPath}`);
        },
        patchStateRoot: async () => {
          writes++;
          controller.abort();
        },
      });
      const readReceipt = value.readAutomatchReceipt;
      value.readAutomatchReceipt = async (operationId, signal) => {
        if (writes > 0) {
          proofReads++;
          throw new Error("proof-unavailable");
        }
        return readReceipt(operationId, signal);
      };
      const locks = coordinationFor(value).mutationLocks;
      const release = locks.release;
      locks.release = async (lock, ownerId) => {
        if (lock.lockId === inviteId) {
          throw new GameSessionMutationLockFailure("release");
        }
        await release(lock, ownerId);
      };

      const result = await startAutomatch(identity, request(), value, {
        signal: controller.signal,
        enqueueTelegramProjection: async () => {
          projections.push("telegram");
        },
        enqueueProfileGameProjection: async () => {
          projections.push("profile");
        },
        random: () => 0,
      });

      assert.deepEqual(result, {
        ok: true,
        inviteId,
        mode: "pending",
        matchedImmediately: false,
      });
      assert.equal(writes, 1);
      assert.equal(proofReads, 0);
      assert.deepEqual(
        projections,
        path === "pending" ? ["telegram", "profile"] : [],
      );
    });
  }
});

test("uses the supplied ownership snapshot without revalidation", async () => {
  let ownershipReads = 0;
  const result = await findOwnedQueuedAutomatches(
    [identity.uid, "former-alias"],
    repository({
      readProfileOwnershipSnapshot: async () => {
        ownershipReads++;
        throw new Error("ownership must not be re-read");
      },
      getStatePath: async (_path, query) =>
        query?.equalTo === "former-alias"
          ? {
              auto_foreign: {
                uid: "former-alias",
                profileId: profile.profileId,
                timestamp: 1,
              },
            }
          : null,
    }),
  ).then((rows) => rows[0] ?? null);

  assert.equal(result?.inviteId, "auto_foreign");
  assert.equal(ownershipReads, 0);
});

test("selects the newest queue across owned logins", async () => {
  const result = await findOwnedQueuedAutomatches(
    [identity.uid, "first-alias", "second-alias"],
    repository({
      getStatePath: async (_path, query) => {
        if (query?.equalTo === "first-alias") {
          return {
            auto_older: { uid: "first-alias", timestamp: 1 },
          };
        }
        if (query?.equalTo === "second-alias") {
          return {
            auto_newer: { uid: "second-alias", timestamp: 2 },
          };
        }
        return null;
      },
    }),
  ).then((rows) => rows[0] ?? null);

  assert.equal(result?.inviteId, "auto_newer");
});

test("breaks equal queue timestamps deterministically per login", async () => {
  const result = await findOwnedQueuedAutomatches(
    [identity.uid],
    repository({
      getStatePath: async () => ({
        auto_z: { uid: identity.uid, timestamp: 2 },
        auto_a: { uid: identity.uid, timestamp: 2 },
        auto_old: { uid: identity.uid, timestamp: 1 },
      }),
    }),
  ).then((rows) => rows[0] ?? null);

  assert.equal(result?.inviteId, "auto_a");
});

test("reads every bounded owner alias and selects the newest queue", async () => {
  const loginUids = [
    identity.uid,
    ...Array.from(
      { length: 511 },
      (_, index) => `bulk-alias-${String(index).padStart(3, "0")}`,
    ),
  ];
  let aliasReads = 0;
  const result = await findOwnedQueuedAutomatches(
    loginUids,
    repository({
      getStatePath: async (_path, query) => {
        const loginUid = String(query?.equalTo || "");
        if (loginUid === identity.uid) return null;
        aliasReads += 1;
        const index = loginUids.indexOf(loginUid);
        return {
          [`auto_${String(index).padStart(3, "0")}`]: {
            uid: loginUid,
            timestamp: index,
          },
        };
      },
    }),
  ).then((rows) => rows[0] ?? null);

  assert.equal(result?.inviteId, "auto_511");
  assert.equal(aliasReads, 511);
});

test("bounds automatch alias lookups", async () => {
  let aliasReads = 0;
  await assert.rejects(
    startAutomatch(
      identity,
      request(),
      repository({
        readProfileOwnershipSnapshot: async (query) =>
          ownershipSnapshot(query, {
            aliasesByProfileId: {
              [profile.profileId]: [
                identity.uid,
                ...Array.from({ length: 512 }, (_, index) => `alias-${index}`),
              ],
            },
          }),
        getStatePath: async (_path, query) => {
          if (query?.equalTo !== identity.uid) aliasReads++;
          return null;
        },
      }),
      { logProfileFailure: () => undefined },
    ),
    (error) =>
      error instanceof AuthApiFailure &&
      error.message === "profile-ownership-unavailable",
  );
  assert.equal(aliasReads, 0);
});

test("serializes concurrent starts for logins on the same profile", async () => {
  const queued = new Map<string, Record<string, unknown>>();
  const invites = new Map<string, Record<string, unknown>>();
  let queueWrites = 0;
  const shared = repository({
    readProfileOwnershipSnapshot: async (query) =>
      ownershipSnapshot(query, {
        ownerByUid: {
          "first-uid": profile.profileId,
          "second-uid": profile.profileId,
        },
        aliasesByProfileId: {
          [profile.profileId]: ["second-uid", "first-uid"],
        },
      }),
    getStatePath: async (path, query) => {
      const queueMatch = /^automatch\/([^/]+)$/.exec(path);
      if (queueMatch) return queued.get(queueMatch[1]!) || null;
      const inviteMatch = /^invites\/([^/]+)$/.exec(path);
      if (inviteMatch) return invites.get(inviteMatch[1]!) || null;
      if (path !== "automatch") return null;
      const entries = Array.from(queued.entries()).filter(([, value]) =>
        query?.orderBy === "uid" ? value.uid === query.equalTo : true,
      );
      return entries.length > 0 ? Object.fromEntries(entries) : null;
    },
    patchStateRoot: async (updates) => {
      await new Promise((resolve) => setTimeout(resolve, 125));
      for (const [path, value] of Object.entries(updates)) {
        const queueMatch = /^automatch\/([^/]+)$/.exec(path);
        if (queueMatch && value && typeof value === "object") {
          queued.set(queueMatch[1]!, { ...Object(value), timestamp: 1 });
          queueWrites++;
        }
        const inviteMatch = /^invites\/([^/]+)$/.exec(path);
        if (inviteMatch && value && typeof value === "object") {
          invites.set(inviteMatch[1]!, value as Record<string, unknown>);
        }
        const operationMatch =
          /^invites\/([^/]+)\/automatchOperationIds\/([^/]+)$/.exec(path);
        if (operationMatch) {
          const invite = invites.get(operationMatch[1]!) || {};
          invites.set(operationMatch[1]!, {
            ...invite,
            automatchOperationIds: {
              ...((invite.automatchOperationIds as Record<string, unknown>) ||
                {}),
              [operationMatch[2]!]: value,
            },
          });
        }
      }
    },
  });
  const wait = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

  const results = await Promise.all([
    startAutomatch({ uid: "first-uid" }, request(), shared, {
      random: () => 0,
      wait,
    }),
    startAutomatch(
      { uid: "second-uid" },
      request(1, "", "00000000-0000-4000-8000-000000000002"),
      shared,
      {
        random: () => 0.5,
        wait,
      },
    ),
  ]);

  assert.equal(queueWrites, 1);
  assert.equal(queued.size, 1);
  if (!results[0].ok || !results[1].ok) {
    assert.fail("concurrent starts must both resolve to the owned queue");
  }
  assert.equal(results[0].inviteId, results[1].inviteId);
  assert.equal(results[0].mode, "pending");
  assert.equal(results[1].mode, "pending");
});

test("serializes one operation while canonical ownership changes", async () => {
  let linked = false;
  let ownershipReads = 0;
  let sourceWrites = 0;
  let committedReceipt: unknown = null;
  let releasePatch: () => void = () => undefined;
  let markPatchEntered: () => void = () => undefined;
  const patchEntered = new Promise<void>((resolve) => {
    markPatchEntered = resolve;
  });
  const patchBlocked = new Promise<void>((resolve) => {
    releasePatch = resolve;
  });
  const value = repository(
    {
      readProfileOwnershipSnapshot: async (query) => {
        ownershipReads++;
        return ownershipSnapshot(query, {
          ownerByUid: { [identity.uid]: linked ? profile.profileId : null },
          aliasesByProfileId: linked
            ? { [profile.profileId]: [identity.uid] }
            : {},
        });
      },
      getStatePath: async (path) => {
        if (path === "automatch") return null;
        assert.fail(`unexpected path ${path}`);
      },
      patchStateRoot: async (updates) => {
        sourceWrites++;
        markPatchEntered();
        await patchBlocked;
        committedReceipt = receiptFromUpdates(updates);
      },
    },
    () => committedReceipt,
  );
  const first = startAutomatch(identity, request(), value, { random: () => 0 });
  await patchEntered;
  linked = true;

  await assert.rejects(
    startAutomatch(identity, request(), value, { random: () => 0.5 }),
    (error: unknown) =>
      error instanceof AuthApiFailure &&
      error.status === 409 &&
      error.message === "invite-busy",
  );
  releasePatch();
  const firstResult = await first;
  const replayedResult = await startAutomatch(identity, request(), value, {
    random: () => 0.5,
  });

  assert.deepEqual(replayedResult, firstResult);
  assert.equal(sourceWrites, 1);
  assert.equal(ownershipReads, 1);
  assert.equal(
    (committedReceipt as Record<string, unknown>).inviteId,
    "auto_aaaaaaaaaaa",
  );
});

test("converges pending queues after their owners merge", async () => {
  const queues = new Map<string, Record<string, unknown>>([
    [
      "auto_older",
      {
        uid: "first-uid",
        timestamp: 1,
        telegramDeliveryVersion: 2,
      },
    ],
    [
      "auto_newer",
      {
        uid: "second-uid",
        timestamp: 2,
        telegramDeliveryVersion: 2,
      },
    ],
  ]);
  const invites = new Map<string, Record<string, unknown>>([
    ["auto_older", { hostId: "first-uid", guestId: null }],
    ["auto_newer", { hostId: "second-uid", guestId: null }],
  ]);
  const patches: Array<Record<string, unknown>> = [];
  const profileTasks: unknown[] = [];
  const telegramTasks: unknown[] = [];
  let ownershipReads = 0;
  const result = await startAutomatch(
    { uid: "first-uid" },
    request(),
    repository({
      readProfileOwnershipSnapshot: async (query) => {
        ownershipReads++;
        return ownershipSnapshot(query, {
          ownerByUid: { "first-uid": "merged-profile" },
          aliasesByProfileId: {
            "merged-profile": ["first-uid", "second-uid"],
          },
        });
      },
      getStatePath: async (path, query) => {
        if (path === "automatch" && query?.orderBy === "uid") {
          const matches = [...queues]
            .filter(([, value]) => value.uid === query.equalTo)
            .sort(([left], [right]) => left.localeCompare(right))
            .slice(0, query.limitToFirst || 1);
          return matches.length ? Object.fromEntries(matches) : null;
        }
        const queueMatch = /^automatch\/(.+)$/.exec(path);
        if (queueMatch) return queues.get(queueMatch[1]!) || null;
        const inviteRootMatch = /^invites\/([^/]+)$/.exec(path);
        if (inviteRootMatch) return invites.get(inviteRootMatch[1]!) || null;
        const inviteMatch =
          /^invites\/(.+)\/(guestId|hostId|automatchOperationIds)$/.exec(path);
        if (inviteMatch) {
          return invites.get(inviteMatch[1]!)?.[inviteMatch[2]!] ?? null;
        }
        assert.fail(`unexpected path ${path}`);
      },
      patchStateRoot: async (updates) => {
        patches.push(updates);
        for (const [path, value] of Object.entries(updates)) {
          const queueMatch = /^automatch\/(.+)$/.exec(path);
          if (queueMatch && value === null) queues.delete(queueMatch[1]!);
          const inviteMatch = /^invites\/(.+)\/(.+)$/.exec(path);
          if (inviteMatch) {
            invites.set(inviteMatch[1]!, {
              ...(invites.get(inviteMatch[1]!) || {}),
              [inviteMatch[2]!]: value,
            });
          }
        }
      },
    }),
    {
      createProjectionRequestId: () => "converge-request",
      enqueueProfileGameProjection: async (task) => {
        profileTasks.push(task);
      },
      enqueueTelegramProjection: async (task) => {
        telegramTasks.push(task);
      },
    },
  );

  assert.deepEqual(result, {
    ok: true,
    inviteId: "auto_newer",
    mode: "pending",
    matchedImmediately: false,
  });
  assert.equal(ownershipReads, 1);
  assert.deepEqual([...queues.keys()], ["auto_newer"]);
  assert.equal(invites.get("auto_older")?.automatchStateHint, "canceled");
  assert.equal(patches.length, 2);
  assert.equal(patches[0]!["automatch/auto_older"], null);
  assertPendingReceiptUpdates(
    patches[1]!,
    "auto_newer",
    AUTOMATCH_OPERATION_ID,
    "first-uid",
  );
  assert.deepEqual(profileTasks, [
    {
      kind: "automatch-profile-game-projection",
      inviteId: "auto_older",
      requestId: "converge-request",
    },
  ]);
  assert.deepEqual(telegramTasks, [
    {
      kind: "automatch-telegram-projection",
      inviteId: "auto_older",
      requestId: "converge-request",
    },
  ]);
});

test("repeatedly converges same-UID queues hidden behind the bounded query", async () => {
  const queues = new Map<string, Record<string, unknown>>([
    ["auto_a", { uid: identity.uid, timestamp: 1, telegramDeliveryVersion: 2 }],
    ["auto_b", { uid: identity.uid, timestamp: 3, telegramDeliveryVersion: 2 }],
    ["auto_c", { uid: identity.uid, timestamp: 2, telegramDeliveryVersion: 2 }],
  ]);
  const invites = new Map<string, Record<string, unknown>>(
    [...queues].map(([inviteId]) => [
      inviteId,
      { hostId: identity.uid, guestId: null },
    ]),
  );
  const canceledInviteIds: string[] = [];
  const profileTasks: unknown[] = [];
  const telegramTasks: unknown[] = [];
  let receiptUpdates: Record<string, unknown> = {};
  let requestId = 0;
  let uidQueries = 0;

  const result = await startAutomatch(
    identity,
    request(),
    repository({
      getStatePath: async (path, query) => {
        if (path === "automatch") {
          assert.deepEqual(query, {
            orderBy: "uid",
            equalTo: identity.uid,
            limitToFirst: 2,
          });
          uidQueries += 1;
          const visible = [...queues]
            .filter(([, value]) => value.uid === query.equalTo)
            .sort(([left], [right]) => left.localeCompare(right))
            .slice(0, Number(query.limitToFirst));
          return visible.length ? Object.fromEntries(visible) : null;
        }
        const queueMatch = /^automatch\/(.+)$/.exec(path);
        if (queueMatch) return queues.get(queueMatch[1]!) || null;
        const inviteRootMatch = /^invites\/([^/]+)$/.exec(path);
        if (inviteRootMatch) return invites.get(inviteRootMatch[1]!) || null;
        const inviteMatch =
          /^invites\/(.+)\/(guestId|hostId|automatchOperationIds)$/.exec(path);
        if (inviteMatch) {
          return invites.get(inviteMatch[1]!)?.[inviteMatch[2]!] ?? null;
        }
        assert.fail(`unexpected path ${path}`);
      },
      patchStateRoot: async (updates) => {
        if (
          Object.hasOwn(
            updates,
            `gameplayMutationReceipts/${AUTOMATCH_OPERATION_ID}`,
          )
        ) {
          receiptUpdates = updates;
        }
        for (const [path, value] of Object.entries(updates)) {
          const queueMatch = /^automatch\/(.+)$/.exec(path);
          if (queueMatch && value === null) {
            queues.delete(queueMatch[1]!);
            canceledInviteIds.push(queueMatch[1]!);
          }
          const inviteMatch = /^invites\/(.+)\/(.+)$/.exec(path);
          if (inviteMatch) {
            invites.set(inviteMatch[1]!, {
              ...(invites.get(inviteMatch[1]!) || {}),
              [inviteMatch[2]!]: value,
            });
          }
        }
      },
    }),
    {
      createProjectionRequestId: () => `same-uid-${++requestId}`,
      enqueueProfileGameProjection: async (task) => {
        profileTasks.push(task);
      },
      enqueueTelegramProjection: async (task) => {
        telegramTasks.push(task);
      },
    },
  );

  assert.deepEqual(result, {
    ok: true,
    inviteId: "auto_b",
    mode: "pending",
    matchedImmediately: false,
  });
  assert.deepEqual([...queues.keys()], ["auto_b"]);
  assert.deepEqual(canceledInviteIds, ["auto_a", "auto_c"]);
  assert.equal(uidQueries, 3);
  assertPendingReceiptUpdates(receiptUpdates, "auto_b");
  assert.deepEqual(
    profileTasks.map((task) => (task as { inviteId: string }).inviteId),
    ["auto_a", "auto_c"],
  );
  assert.deepEqual(
    telegramTasks.map((task) => (task as { inviteId: string }).inviteId),
    ["auto_a", "auto_c"],
  );
});

test("cancellation rejects stale queue and invite snapshots", async (t) => {
  const queued = {
    inviteId: "auto_stale_cancel",
    data: { uid: identity.uid, timestamp: 1, telegramDeliveryVersion: 2 },
  };
  for (const { name, queue, invite } of [
    {
      name: "uid",
      queue: { uid: "different-host" },
      invite: { hostId: "different-host" },
    },
    { name: "timestamp", queue: { timestamp: 2 }, invite: {} },
    {
      name: "delivery version",
      queue: { telegramDeliveryVersion: null },
      invite: {},
    },
    { name: "host", queue: {}, invite: { hostId: "different-host" } },
    { name: "guest", queue: {}, invite: { guestId: "joined-player" } },
  ]) {
    await t.test(name, async () => {
      const value = repository();
      const dispatched: string[] = [];
      value.readAutomatchInvite = async () => ({
        entry: decodeAutomatchEntry({ ...queued.data, ...queue }),
        invite: retainedInviteSourceFixture({
          hostId: identity.uid,
          guestId: null,
          ...invite,
        }),
      });
      value.commitSessionChanges = async () => assert.fail("unexpected commit");

      const canceled = await cancelQueuedAutomatch(queued, value, {
        assertMutationAllowed: async () => assert.fail("unexpected mutation"),
        enqueueTelegramProjection: async () => {
          dispatched.push("telegram");
        },
        enqueueProfileGameProjection: async () => {
          dispatched.push("profile");
        },
      });

      assert.equal(canceled, false);
      assert.deepEqual(dispatched, []);
    });
  }
});

test("cancellations with Telegram disabled request only the profile projection", async (t) => {
  for (const telegramDeliveryVersion of [null]) {
    await t.test(String(telegramDeliveryVersion), async () => {
      const queued = {
        inviteId: "auto_legacy_cancel",
        data: { uid: identity.uid, timestamp: 1, telegramDeliveryVersion },
      };
      const value = repository();
      const events: string[] = [];
      const profileTasks: unknown[] = [];
      let committed: Parameters<
        AutomatchRepository["commitSessionChanges"]
      >[0] = [];
      value.readAutomatchInvite = async () => ({
        entry: decodeAutomatchEntry(queued.data),
        invite: retainedInviteSourceFixture({ hostId: identity.uid }),
      });
      value.commitSessionChanges = async (changes) => {
        events.push("commit");
        committed = changes;
      };

      const canceled = await cancelQueuedAutomatch(queued, value, {
        createProjectionRequestId: () => "legacy-cancel",
        now: () => 1000,
        assertMutationAllowed: async () => {
          events.push("guard");
        },
        enqueueTelegramProjection: async () => {
          events.push("telegram");
        },
        enqueueProfileGameProjection: async (task) => {
          events.push("profile");
          profileTasks.push(task);
        },
      });

      assert.equal(canceled, true);
      assert.deepEqual(events, ["guard", "commit", "profile"]);
      assert.deepEqual(profileTasks, [
        {
          kind: "automatch-profile-game-projection",
          inviteId: queued.inviteId,
          requestId: "legacy-cancel",
        },
      ]);
      assert.deepEqual(
        committed.map((change) => change.kind),
        ["automatch-entry", "invite-fields", "profile-outbox"],
      );
      assert.deepEqual(committed[0], {
        kind: "automatch-entry",
        inviteId: queued.inviteId,
        value: null,
      });
      assert.deepEqual(committed[1], {
        kind: "invite-fields",
        inviteId: queued.inviteId,
        value: {
          automatchStateHint: "canceled",
          automatchCanceledAt: 1000,
        },
      });
    });
  }
});

test("cancellation requires the matching outbox request to prove an ambiguous commit", async () => {
  const queued = {
    inviteId: "auto_wrong_cancel_proof",
    data: { uid: identity.uid, timestamp: 1, telegramDeliveryVersion: 2 },
  };
  const value = repository();
  let attempted = false;
  let waits = 0;
  let proofReads = 0;
  const dispatched: string[] = [];
  const patchError = new Error("cancel-response-lost");
  value.readAutomatchInvite = async () => ({
    entry: decodeAutomatchEntry(attempted ? null : queued.data),
    invite: retainedInviteSourceFixture({
      hostId: identity.uid,
      guestId: null,
      automatchStateHint: attempted ? "canceled" : "pending",
      automatchCanceledAt: attempted ? 2 : null,
    }),
  });
  value.readAutomatchProfileOutbox = async () => {
    proofReads += 1;
    return createAutomatchProfileOutboxSnapshot(
      canonicalAutomatchFixture("profileGameProjectionOutbox/automatch", {
        requestId: "another-cancellation",
      }),
    );
  };
  value.commitSessionChanges = async () => {
    attempted = true;
    throw patchError;
  };

  await assert.rejects(
    cancelQueuedAutomatch(queued, value, {
      createProjectionRequestId: () => "this-cancellation",
      enqueueTelegramProjection: async () => {
        dispatched.push("telegram");
      },
      enqueueProfileGameProjection: async () => {
        dispatched.push("profile");
      },
      wait: async () => {
        waits += 1;
      },
    }),
    (error) => error === patchError,
  );

  assert.equal(waits, 20);
  assert.equal(proofReads, 21);
  assert.deepEqual(dispatched, []);
});

test("a committed cancellation dispatches in order despite a release-only failure", async () => {
  const queued = {
    inviteId: "auto_cancel_release_only",
    data: { uid: identity.uid, timestamp: 1, telegramDeliveryVersion: 2 },
  };
  const value = repository();
  const events: string[] = [];
  const dispatched: unknown[] = [];
  value.readAutomatchInvite = async () => {
    assert.deepEqual(events, []);
    return {
      entry: decodeAutomatchEntry(queued.data),
      invite: retainedInviteSourceFixture({
        hostId: identity.uid,
        guestId: null,
      }),
    };
  };
  value.readAutomatchProfileOutbox = async () =>
    assert.fail("unexpected proof read");
  value.commitSessionChanges = async () => {
    events.push("commit");
  };
  coordinationFor(value).mutationLocks.release = async () => {
    events.push("release");
    throw new GameSessionMutationLockFailure("release");
  };

  const canceled = await cancelQueuedAutomatch(queued, value, {
    createProjectionRequestId: () => "release-only",
    enqueueTelegramProjection: async (task) => {
      dispatched.push(task);
      events.push("telegram");
    },
    enqueueProfileGameProjection: async (task) => {
      dispatched.push(task);
      events.push("profile");
    },
    wait: async () => assert.fail("unexpected proof wait"),
  });

  assert.equal(canceled, true);
  assert.deepEqual(events, ["commit", "release", "telegram", "profile"]);
  assert.deepEqual(dispatched, [
    {
      kind: "automatch-telegram-projection",
      inviteId: queued.inviteId,
      requestId: "release-only",
    },
    {
      kind: "automatch-profile-game-projection",
      inviteId: queued.inviteId,
      requestId: "release-only",
    },
  ]);
});

test("shared cancellation reconciles an ambiguous committed patch", async () => {
  const queued = {
    inviteId: "auto_ambiguous",
    data: { uid: identity.uid, timestamp: 1, telegramDeliveryVersion: 2 },
  };
  let queue: unknown = queued.data;
  let invite: Record<string, unknown> = {
    hostId: identity.uid,
    guestId: null,
    automatchStateHint: "pending",
    automatchCanceledAt: null,
  };
  let outboxRequestId: string | null = null;
  let patches = 0;
  const waits: number[] = [];
  const profileTasks: unknown[] = [];
  const telegramTasks: unknown[] = [];
  const canceled = await cancelQueuedAutomatch(
    queued,
    repository({
      getStatePath: async (path) => {
        if (path === `automatch/${queued.inviteId}`) return queue;
        if (path === `invites/${queued.inviteId}`) return invite;
        if (path === `invites/${queued.inviteId}/guestId`) {
          return invite.guestId;
        }
        if (path === `invites/${queued.inviteId}/hostId`) {
          return invite.hostId;
        }
        if (
          path ===
          `profileGameProjectionOutbox/automatch/${queued.inviteId}/requestId`
        ) {
          return outboxRequestId;
        }
        assert.fail(`unexpected path ${path}`);
      },
      patchStateRoot: async () => {
        patches += 1;
        throw new Error("response-lost-after-commit");
      },
    }),
    {
      createProjectionRequestId: () => "ambiguous-cancel",
      enqueueProfileGameProjection: async (task) => {
        profileTasks.push(task);
      },
      enqueueTelegramProjection: async (task) => {
        telegramTasks.push(task);
      },
      wait: async (milliseconds) => {
        waits.push(milliseconds);
        if (waits.length < 18) return;
        queue = null;
        invite = {
          ...invite,
          automatchStateHint: "canceled",
          automatchCanceledAt: 2,
        };
        outboxRequestId = "ambiguous-cancel";
      },
    },
  );

  assert.equal(canceled, true);
  assert.equal(patches, 1);
  assert.deepEqual(
    waits,
    Array.from({ length: 18 }, () => 50),
  );
  assert.deepEqual(profileTasks, [
    {
      kind: "automatch-profile-game-projection",
      inviteId: queued.inviteId,
      requestId: "ambiguous-cancel",
    },
  ]);
  assert.deepEqual(telegramTasks, [
    {
      kind: "automatch-telegram-projection",
      inviteId: queued.inviteId,
      requestId: "ambiguous-cancel",
    },
  ]);
});

test("requires commit proof after a lock release failure", async () => {
  const queued = {
    inviteId: "auto_release_failure",
    data: { uid: identity.uid, timestamp: 1, telegramDeliveryVersion: 2 },
  };
  let patches = 0;
  let proofReads = 0;
  const value = repository({
    getStatePath: async (path) => {
      if (path === `automatch/${queued.inviteId}`) return queued.data;
      if (path === `invites/${queued.inviteId}/guestId`) return null;
      if (path === `invites/${queued.inviteId}/hostId`) return identity.uid;
      if (path === `invites/${queued.inviteId}`) {
        if (patches === 0) return { hostId: identity.uid, guestId: null };
        proofReads++;
        return null;
      }
      if (
        path ===
        `profileGameProjectionOutbox/automatch/${queued.inviteId}/requestId`
      ) {
        return null;
      }
      assert.fail(`unexpected path ${path}`);
    },
    patchStateRoot: async () => {
      patches++;
      throw new Error("response-lost-without-commit");
    },
  });
  coordinationFor(value).mutationLocks.release = async () => {
    throw new GameSessionMutationLockFailure("release");
  };

  await assert.rejects(
    () =>
      cancelQueuedAutomatch(queued, value, {
        wait: async () => undefined,
      }),
    (error: unknown) =>
      error instanceof GameSessionMutationLeaseReleaseFailure &&
      error.operation === "release",
  );
  assert.equal(patches, 1);
  assert.ok(proofReads > 0);
});

test("returns successful cancellation after proving a committed release failure", async () => {
  const queued = {
    inviteId: "auto_dual_failure",
    data: { uid: identity.uid, timestamp: 1, telegramDeliveryVersion: 2 },
  };
  let queue: unknown = queued.data;
  let invite: Record<string, unknown> = {
    hostId: identity.uid,
    guestId: null,
    automatchStateHint: "pending",
    automatchCanceledAt: null,
  };
  let outboxRequestId: string | null = null;
  const profileTasks: unknown[] = [];
  const telegramTasks: unknown[] = [];
  const value = repository({
    getStatePath: async (path) => {
      if (path === `automatch/${queued.inviteId}`) return queue;
      if (path === `invites/${queued.inviteId}`) return invite;
      if (path === `invites/${queued.inviteId}/guestId`) return invite.guestId;
      if (path === `invites/${queued.inviteId}/hostId`) return invite.hostId;
      if (
        path ===
        `profileGameProjectionOutbox/automatch/${queued.inviteId}/requestId`
      ) {
        return outboxRequestId;
      }
      assert.fail(`unexpected path ${path}`);
    },
    patchStateRoot: async () => {
      queue = null;
      invite = {
        ...invite,
        automatchStateHint: "canceled",
        automatchCanceledAt: 2,
      };
      outboxRequestId = "dual-failure";
      throw new Error("response-lost-after-commit");
    },
  });
  coordinationFor(value).mutationLocks.release = async () => {
    throw new GameSessionMutationLockFailure("release");
  };

  const canceled = await cancelQueuedAutomatch(queued, value, {
    createProjectionRequestId: () => "dual-failure",
    enqueueProfileGameProjection: async (task) => {
      profileTasks.push(task);
    },
    enqueueTelegramProjection: async (task) => {
      telegramTasks.push(task);
    },
  });
  assert.equal(canceled, true);
  assert.deepEqual(profileTasks, [
    {
      kind: "automatch-profile-game-projection",
      inviteId: queued.inviteId,
      requestId: "dual-failure",
    },
  ]);
  assert.deepEqual(telegramTasks, [
    {
      kind: "automatch-telegram-projection",
      inviteId: queued.inviteId,
      requestId: "dual-failure",
    },
  ]);
});

test("uses a final fresh proof read after cancellation polling stops", async () => {
  const queued = {
    inviteId: "auto_final_reconciliation",
    data: { uid: identity.uid, timestamp: 1, telegramDeliveryVersion: 2 },
  };
  const operation = new AbortController();
  let pollingSignal: AbortSignal | undefined;
  let finalSignal: AbortSignal | undefined;
  let committed = false;
  let waits = 0;
  const profileTasks: unknown[] = [];
  const telegramTasks: unknown[] = [];

  const canceled = await cancelQueuedAutomatch(
    queued,
    repository({
      getStatePath: async (path, _query, signal) => {
        assert.ok(signal);
        if (signal !== operation.signal) {
          if (!pollingSignal) {
            pollingSignal = signal;
          } else if (signal !== pollingSignal) {
            finalSignal = signal;
            committed = true;
          }
        }
        if (path === `automatch/${queued.inviteId}`) {
          return committed ? null : queued.data;
        }
        if (path === `invites/${queued.inviteId}/guestId`) return null;
        if (path === `invites/${queued.inviteId}/hostId`) return identity.uid;
        if (path === `invites/${queued.inviteId}`) {
          return committed
            ? {
                hostId: identity.uid,
                guestId: null,
                automatchStateHint: "canceled",
                automatchCanceledAt: 2,
              }
            : {
                hostId: identity.uid,
                guestId: null,
                automatchStateHint: "pending",
                automatchCanceledAt: null,
              };
        }
        if (
          path ===
          `profileGameProjectionOutbox/automatch/${queued.inviteId}/requestId`
        ) {
          return committed ? "final-reconciliation" : null;
        }
        assert.fail(`unexpected path ${path}`);
      },
      patchStateRoot: async (_updates, signal) => {
        assert.equal(signal, operation.signal);
        throw new Error("response-lost-before-visible");
      },
    }),
    {
      createProjectionRequestId: () => "final-reconciliation",
      enqueueProfileGameProjection: async (task) => {
        profileTasks.push(task);
      },
      enqueueTelegramProjection: async (task) => {
        telegramTasks.push(task);
      },
      wait: async (milliseconds, signal) => {
        assert.equal(milliseconds, 50);
        assert.equal(signal, pollingSignal);
        waits += 1;
        if (waits === 20) throw new Error("polling-window-ended");
      },
    },
    operation.signal,
  );

  assert.equal(canceled, true);
  assert.equal(waits, 20);
  assert.ok(pollingSignal);
  assert.ok(finalSignal);
  assert.notEqual(finalSignal, pollingSignal);
  assert.equal(finalSignal.aborted, false);
  assert.deepEqual(profileTasks, [
    {
      kind: "automatch-profile-game-projection",
      inviteId: queued.inviteId,
      requestId: "final-reconciliation",
    },
  ]);
  assert.deepEqual(telegramTasks, [
    {
      kind: "automatch-telegram-projection",
      inviteId: queued.inviteId,
      requestId: "final-reconciliation",
    },
  ]);
});

test("reconciles a committed cancellation after the operation signal aborts", async () => {
  const queued = {
    inviteId: "auto_aborted_commit",
    data: { uid: identity.uid, timestamp: 1, telegramDeliveryVersion: 2 },
  };
  const operation = new AbortController();
  let queue: unknown = queued.data;
  let invite: Record<string, unknown> = {
    hostId: identity.uid,
    guestId: null,
    automatchStateHint: "pending",
    automatchCanceledAt: null,
  };
  let outboxRequestId: string | null = null;
  const reconciliationSignals: AbortSignal[] = [];
  const profileTasks: unknown[] = [];
  const telegramTasks: unknown[] = [];

  const canceled = await cancelQueuedAutomatch(
    queued,
    repository({
      getStatePath: async (path, _query, signal) => {
        assert.ok(signal);
        if (path === `automatch/${queued.inviteId}`) {
          if (queue === null) reconciliationSignals.push(signal);
          else assert.equal(signal, operation.signal);
          return queue;
        }
        if (path === `invites/${queued.inviteId}/guestId`) {
          assert.equal(signal, operation.signal);
          return invite.guestId;
        }
        if (path === `invites/${queued.inviteId}/hostId`) {
          assert.equal(signal, operation.signal);
          return invite.hostId;
        }
        if (path === `invites/${queued.inviteId}`) {
          if (queue === null) reconciliationSignals.push(signal);
          else assert.equal(signal, operation.signal);
          return invite;
        }
        if (
          path ===
          `profileGameProjectionOutbox/automatch/${queued.inviteId}/requestId`
        ) {
          reconciliationSignals.push(signal);
          return outboxRequestId;
        }
        assert.fail(`unexpected path ${path}`);
      },
      patchStateRoot: async (_updates, signal) => {
        assert.equal(signal, operation.signal);
        queue = null;
        invite = {
          ...invite,
          automatchStateHint: "canceled",
          automatchCanceledAt: 2,
        };
        outboxRequestId = "aborted-commit";
        operation.abort();
        throw new Error("response-lost-after-commit");
      },
    }),
    {
      createProjectionRequestId: () => "aborted-commit",
      enqueueProfileGameProjection: async (task) => {
        profileTasks.push(task);
      },
      enqueueTelegramProjection: async (task) => {
        telegramTasks.push(task);
      },
      wait: async () => assert.fail("unexpected reconciliation wait"),
    },
    operation.signal,
  );

  assert.equal(canceled, true);
  assert.equal(operation.signal.aborted, true);
  assert.equal(reconciliationSignals.length, 3);
  assert.equal(new Set(reconciliationSignals).size, 1);
  assert.notEqual(reconciliationSignals[0], operation.signal);
  assert.equal(reconciliationSignals[0]?.aborted, false);
  assert.deepEqual(profileTasks, [
    {
      kind: "automatch-profile-game-projection",
      inviteId: queued.inviteId,
      requestId: "aborted-commit",
    },
  ]);
  assert.deepEqual(telegramTasks, [
    {
      kind: "automatch-telegram-projection",
      inviteId: queued.inviteId,
      requestId: "aborted-commit",
    },
  ]);
});

test("public cancellation succeeds when its only queue committed before abort", async () => {
  const inviteId = "auto_public_aborted_commit";
  const operation = new AbortController();
  let queue: Record<string, Record<string, unknown>> | null = {
    [inviteId]: {
      uid: identity.uid,
      timestamp: 1,
      telegramDeliveryVersion: 2,
    },
  };
  let invite: Record<string, unknown> = {
    hostId: identity.uid,
    guestId: null,
    automatchStateHint: "pending",
    automatchCanceledAt: null,
  };
  let outboxRequestId: string | null = null;
  let queueQueries = 0;
  const profileTasks: unknown[] = [];
  const telegramTasks: unknown[] = [];

  const result = await cancelAutomatch(
    identity,
    repository({
      getStatePath: async (path, _query, signal) => {
        signal?.throwIfAborted();
        if (path === "automatch") {
          queueQueries += 1;
          return queue;
        }
        if (path === `automatch/${inviteId}`) {
          return queue?.[inviteId] || null;
        }
        if (path === `invites/${inviteId}/guestId`) return invite.guestId;
        if (path === `invites/${inviteId}/hostId`) return invite.hostId;
        if (path === `invites/${inviteId}`) return invite;
        if (
          path === `profileGameProjectionOutbox/automatch/${inviteId}/requestId`
        ) {
          return outboxRequestId;
        }
        assert.fail(`unexpected path ${path}`);
      },
      patchStateRoot: async (updates, signal) => {
        assert.equal(signal, operation.signal);
        queue = null;
        invite = {
          ...invite,
          automatchStateHint: "canceled",
          automatchCanceledAt: 2,
        };
        outboxRequestId = (
          updates[`profileGameProjectionOutbox/automatch/${inviteId}`] as {
            requestId: string;
          }
        ).requestId;
        operation.abort();
        throw new Error("response-lost-after-commit");
      },
    }),
    {
      createProjectionRequestId: () => "public-aborted-commit",
      enqueueProfileGameProjection: async (task) => {
        profileTasks.push(task);
      },
      enqueueTelegramProjection: async (task) => {
        telegramTasks.push(task);
      },
      signal: operation.signal,
      wait: async () => assert.fail("unexpected reconciliation wait"),
    },
  );

  assert.deepEqual(result, { ok: true });
  assert.equal(queueQueries, 2);
  assert.deepEqual(profileTasks, [
    {
      kind: "automatch-profile-game-projection",
      inviteId,
      requestId: "public-aborted-commit",
    },
  ]);
  assert.deepEqual(telegramTasks, [
    {
      kind: "automatch-telegram-projection",
      inviteId,
      requestId: "public-aborted-commit",
    },
  ]);
});

test("public cancellation succeeds when the last of two queues commits before abort", async () => {
  const inviteIds = ["auto_public_first", "auto_public_last"];
  const operation = new AbortController();
  let queue: Record<string, Record<string, unknown>> | null =
    Object.fromEntries(
      inviteIds.map((inviteId, index) => [
        inviteId,
        {
          uid: identity.uid,
          timestamp: index + 1,
          telegramDeliveryVersion: 2,
        },
      ]),
    );
  const invites: Record<
    string,
    {
      automatchCanceledAt: number | null;
      automatchStateHint: string;
      guestId: string | null;
      hostId: string;
    }
  > = Object.fromEntries(
    inviteIds.map((inviteId) => [
      inviteId,
      {
        hostId: identity.uid,
        guestId: null,
        automatchStateHint: "pending",
        automatchCanceledAt: null,
      },
    ]),
  );
  const outboxRequestIds = new Map<string, string>();
  let patches = 0;
  let queueQueries = 0;

  const result = await cancelAutomatch(
    identity,
    repository({
      getStatePath: async (path, _query, signal) => {
        signal?.throwIfAborted();
        if (path === "automatch") {
          queueQueries += 1;
          if (signal !== operation.signal) {
            await new Promise((resolve) => setTimeout(resolve, 1_100));
            signal?.throwIfAborted();
          }
          return queue;
        }
        for (const inviteId of inviteIds) {
          if (path === `automatch/${inviteId}`) {
            return queue?.[inviteId] || null;
          }
          if (path === `invites/${inviteId}/guestId`) {
            return invites[inviteId]!.guestId;
          }
          if (path === `invites/${inviteId}/hostId`) {
            return invites[inviteId]!.hostId;
          }
          if (path === `invites/${inviteId}`) return invites[inviteId];
          if (
            path ===
            `profileGameProjectionOutbox/automatch/${inviteId}/requestId`
          ) {
            return outboxRequestIds.get(inviteId) || null;
          }
        }
        assert.fail(`unexpected path ${path}`);
      },
      patchStateRoot: async (updates, signal) => {
        assert.equal(signal, operation.signal);
        const inviteId = inviteIds.find(
          (candidate) => updates[`automatch/${candidate}`] === null,
        );
        assert.ok(inviteId);
        if (queue) {
          delete queue[inviteId];
          if (Object.keys(queue).length === 0) queue = null;
        }
        invites[inviteId] = {
          ...invites[inviteId]!,
          automatchStateHint: "canceled",
          automatchCanceledAt: 2,
        };
        outboxRequestIds.set(
          inviteId,
          (
            updates[`profileGameProjectionOutbox/automatch/${inviteId}`] as {
              requestId: string;
            }
          ).requestId,
        );
        patches += 1;
        if (patches === inviteIds.length) {
          operation.abort();
          throw new Error("response-lost-after-commit");
        }
      },
    }),
    {
      createProjectionRequestId: (() => {
        let requestId = 0;
        return () => `public-two-${++requestId}`;
      })(),
      signal: operation.signal,
      wait: async () => assert.fail("unexpected reconciliation wait"),
    },
  );

  assert.deepEqual(result, { ok: true });
  assert.equal(queue, null);
  assert.equal(patches, 2);
  assert.equal(queueQueries, 3);
});

test("public cancellation does not hide a third queued match after abort", async () => {
  const inviteIds = ["auto_hidden_a", "auto_hidden_b", "auto_hidden_c"];
  const operation = new AbortController();
  const queues = new Map(
    inviteIds.map((inviteId, index) => [
      inviteId,
      { uid: identity.uid, timestamp: index + 1 },
    ]),
  );
  const invites: Record<
    string,
    {
      automatchCanceledAt: number | null;
      automatchStateHint: string;
      guestId: string | null;
      hostId: string;
    }
  > = Object.fromEntries(
    inviteIds.map((inviteId) => [
      inviteId,
      {
        hostId: identity.uid,
        guestId: null,
        automatchStateHint: "pending",
        automatchCanceledAt: null,
      },
    ]),
  );
  const outboxRequestIds = new Map<string, string>();
  let patches = 0;

  await assert.rejects(
    cancelAutomatch(
      identity,
      repository({
        getStatePath: async (path, query, signal) => {
          signal?.throwIfAborted();
          if (path === "automatch") {
            return Object.fromEntries(
              [...queues]
                .filter(([, value]) => value.uid === query?.equalTo)
                .sort(([left], [right]) => left.localeCompare(right))
                .slice(0, Number(query?.limitToFirst)),
            );
          }
          for (const inviteId of inviteIds) {
            if (path === `automatch/${inviteId}`) {
              return queues.get(inviteId) || null;
            }
            if (path === `invites/${inviteId}/guestId`) {
              return invites[inviteId]!.guestId;
            }
            if (path === `invites/${inviteId}/hostId`) {
              return invites[inviteId]!.hostId;
            }
            if (path === `invites/${inviteId}`) return invites[inviteId];
            if (
              path ===
              `profileGameProjectionOutbox/automatch/${inviteId}/requestId`
            ) {
              return outboxRequestIds.get(inviteId) || null;
            }
          }
          assert.fail(`unexpected path ${path}`);
        },
        patchStateRoot: async (updates) => {
          const inviteId = inviteIds.find(
            (candidate) => updates[`automatch/${candidate}`] === null,
          );
          assert.ok(inviteId);
          queues.delete(inviteId);
          invites[inviteId] = {
            ...invites[inviteId]!,
            automatchStateHint: "canceled",
            automatchCanceledAt: 2,
          };
          outboxRequestIds.set(
            inviteId,
            (
              updates[`profileGameProjectionOutbox/automatch/${inviteId}`] as {
                requestId: string;
              }
            ).requestId,
          );
          patches += 1;
          if (patches === 2) {
            operation.abort();
            throw new Error("response-lost-after-commit");
          }
        },
      }),
      {
        createProjectionRequestId: (() => {
          let requestId = 0;
          return () => `public-hidden-${++requestId}`;
        })(),
        signal: operation.signal,
        wait: async () => assert.fail("unexpected reconciliation wait"),
      },
    ),
    (error) => error === operation.signal.reason,
  );

  assert.equal(patches, 2);
  assert.deepEqual([...queues.keys()], ["auto_hidden_c"]);
});

test("ambiguous cancellation rejects a competing match", async () => {
  const queued = {
    inviteId: "auto_competing_match",
    data: { uid: identity.uid, timestamp: 1, telegramDeliveryVersion: 2 },
  };
  let queue: unknown = queued.data;
  let invite: Record<string, unknown> = {
    hostId: identity.uid,
    guestId: null,
    automatchStateHint: "pending",
    automatchCanceledAt: null,
  };
  let outboxRequestId: string | null = null;
  const patchError = new Error("cancel-patch-failed");
  const profileTasks: unknown[] = [];
  const telegramTasks: unknown[] = [];

  await assert.rejects(
    cancelQueuedAutomatch(
      queued,
      repository({
        getStatePath: async (path) => {
          if (path === `automatch/${queued.inviteId}`) return queue;
          if (path === `invites/${queued.inviteId}`) return invite;
          if (path === `invites/${queued.inviteId}/guestId`) {
            return invite.guestId;
          }
          if (path === `invites/${queued.inviteId}/hostId`) {
            return invite.hostId;
          }
          if (
            path ===
            `profileGameProjectionOutbox/automatch/${queued.inviteId}/requestId`
          ) {
            return outboxRequestId;
          }
          assert.fail(`unexpected path ${path}`);
        },
        patchStateRoot: async () => {
          queue = null;
          invite = {
            ...invite,
            guestId: "different-player",
            automatchStateHint: "matched",
          };
          outboxRequestId = "competing-match";
          throw patchError;
        },
      }),
      {
        createProjectionRequestId: () => "ambiguous-cancel",
        enqueueProfileGameProjection: async (task) => {
          profileTasks.push(task);
        },
        enqueueTelegramProjection: async (task) => {
          telegramTasks.push(task);
        },
        wait: async () => undefined,
      },
    ),
    (error) => error === patchError,
  );

  assert.deepEqual(profileTasks, []);
  assert.deepEqual(telegramTasks, []);
});

test("bounds repeated duplicate convergence to 512 cancellation attempts", async () => {
  let cancellationReads = 0;
  let patches = 0;
  await assert.rejects(
    startAutomatch(
      identity,
      request(),
      repository({
        getStatePath: async (path) => {
          if (path === "automatch") {
            return {
              auto_keep: { uid: identity.uid, timestamp: 2 },
              auto_stale: { uid: identity.uid, timestamp: 1 },
            };
          }
          if (path === "automatch/auto_stale") {
            cancellationReads += 1;
            return { uid: identity.uid, timestamp: 3 };
          }
          if (path === "invites/auto_stale")
            return { hostId: identity.uid, guestId: null };
          if (path === "invites/auto_stale/guestId") return null;
          if (path === "invites/auto_stale/hostId") return identity.uid;
          assert.fail(`unexpected path ${path}`);
        },
        patchStateRoot: async () => {
          patches += 1;
        },
      }),
      { createProjectionRequestId: () => "bounded-cancel" },
    ),
    (error) =>
      error instanceof AuthApiFailure &&
      error.message === "profile-ownership-unavailable",
  );

  assert.equal(cancellationReads, 512);
  assert.equal(patches, 0);
});

test("converges a candidate owner before consuming its surviving queue", async () => {
  const queues = new Map<string, Record<string, unknown>>([
    [
      "auto_older",
      {
        uid: "first-host",
        timestamp: 1,
        hostColor: "white",
        password: "older-password",
        gameVariant: "Classic",
        telegramDeliveryVersion: 2,
      },
    ],
    [
      "auto_newer",
      {
        uid: "second-host",
        timestamp: 2,
        hostColor: "black",
        password: "newer-password",
        gameVariant: "Classic",
        telegramDeliveryVersion: 2,
      },
    ],
  ]);
  const invites = new Map<string, Record<string, unknown>>([
    ["auto_older", { hostId: "first-host", guestId: null }],
    ["auto_newer", { hostId: "second-host", guestId: null }],
  ]);
  const patches: Array<Record<string, unknown>> = [];
  let ownershipReads = 0;
  const result = await startAutomatch(
    identity,
    request(),
    repository({
      readProfileOwnershipSnapshot: async (query) => {
        ownershipReads++;
        return ownershipSnapshot(query, {
          ownerByUid: {
            [identity.uid]: profile.profileId,
            "first-host": "merged-host-profile",
            "second-host": "merged-host-profile",
          },
          aliasesByProfileId: {
            [profile.profileId]: [identity.uid],
            "merged-host-profile": ["first-host", "second-host"],
          },
        });
      },
      getStatePath: async (path, query) => {
        if (path === "automatch") {
          const matches = [...queues]
            .filter(([, value]) =>
              query?.orderBy === "uid" ? value.uid === query.equalTo : true,
            )
            .sort(([left], [right]) => left.localeCompare(right))
            .slice(0, query?.limitToFirst || 1);
          return matches.length ? Object.fromEntries(matches) : null;
        }
        const queueMatch = /^automatch\/(.+)$/.exec(path);
        if (queueMatch) return queues.get(queueMatch[1]!) || null;
        const inviteRootMatch = /^invites\/([^/]+)$/.exec(path);
        if (inviteRootMatch) return invites.get(inviteRootMatch[1]!) || null;
        const inviteMatch =
          /^invites\/(.+)\/(guestId|hostId|automatchOperationIds)$/.exec(path);
        if (inviteMatch) {
          return invites.get(inviteMatch[1]!)?.[inviteMatch[2]!] ?? null;
        }
        assert.fail(`unexpected path ${path}`);
      },
      patchStateRoot: async (updates) => {
        patches.push(updates);
        for (const [path, value] of Object.entries(updates)) {
          const queueMatch = /^automatch\/(.+)$/.exec(path);
          if (queueMatch && value === null) queues.delete(queueMatch[1]!);
          const inviteRootMatch = /^invites\/([^/]+)$/.exec(path);
          if (inviteRootMatch && value && typeof value === "object") {
            invites.set(inviteRootMatch[1]!, value as Record<string, unknown>);
          }
          const inviteFieldMatch = /^invites\/([^/]+)\/([^/]+)$/.exec(path);
          if (inviteFieldMatch) {
            invites.set(inviteFieldMatch[1]!, {
              ...(invites.get(inviteFieldMatch[1]!) || {}),
              [inviteFieldMatch[2]!]: value,
            });
          }
        }
      },
    }),
    { createProjectionRequestId: () => "candidate-convergence" },
  );

  assert.deepEqual(result, {
    ok: true,
    inviteId: "auto_newer",
    mode: "matched",
    matchedImmediately: true,
  });
  assert.equal(ownershipReads, 2);
  assert.deepEqual([...queues.keys()], []);
  assert.equal(invites.get("auto_older")?.automatchStateHint, "canceled");
  assert.equal(invites.get("auto_newer")?.guestId, identity.uid);
  assert.deepEqual(invites.get("auto_newer")?.automatchOperationIds, {
    [identity.uid]: AUTOMATCH_OPERATION_ID,
  });
  assert.equal(patches.length, 2);
  assert.equal(patches[0]!["automatch/auto_older"], null);
  assert.equal(patches[1]!["automatch/auto_newer"], null);
});

test("backs off boundedly while the profile queue lock is busy", async () => {
  let nowMs = 0;
  const delays: number[] = [];
  const value = repository({ getStatePath: async () => null });
  coordinationFor(value).lockRows.set(
    await automatchOwnerLockId(`profile:${profile.profileId}`),
    {
      expiresAtMs: 60_000,
      operationId: "existing-operation",
      ownerId: "existing-owner",
    },
  );
  await assert.rejects(
    startAutomatch(identity, request(), value, {
      now: () => nowMs,
      wait: async (milliseconds) => {
        delays.push(milliseconds);
        nowMs += milliseconds;
      },
    }),
    (error) =>
      error instanceof AuthApiFailure &&
      error.status === 409 &&
      error.message === "invite-busy",
  );

  assert.ok(delays.length < 30);
  assert.ok(delays[0]! >= 25);
  assert.ok(delays.at(-1)! >= 1_000);
  assert.ok(delays.every((delay) => delay <= 1_250));
});

test("retries a busy selected invite within the original owner deadline", async (t) => {
  for (const { name, releaseAtMs } of [
    {
      name: "matches after three seconds of invite contention",
      releaseAtMs: 3_000,
    },
    { name: "bounds persistent invite contention", releaseAtMs: Infinity },
  ]) {
    await t.test(name, async () => {
      const inviteId = "auto_busy";
      const queued = {
        uid: "host-uid",
        timestamp: 1,
        hostColor: "white",
        password: "password",
        gameVariant: "Classic",
      };
      let nowMs = 0;
      let writes = 0;
      let inviteAttempts = 0;
      let ownerAcquisitions = 0;
      let requesterReads = 0;
      const delays: number[] = [];
      const busyLockIds: string[] = [];
      const ownerLockId = await automatchOwnerLockId(
        `profile:${profile.profileId}`,
      );
      const value = repository({
        readProfileOwnershipSnapshot: async (query) => {
          if (query.loginUids.length === 1) requesterReads++;
          return ownershipSnapshot(query);
        },
        getStatePath: async (path, query) => {
          if (path === "automatch") {
            return query?.orderBy === "uid" && query.equalTo !== queued.uid
              ? null
              : { [inviteId]: queued };
          }
          if (path === `automatch/${inviteId}`) return queued;
          if (path === `invites/${inviteId}`)
            return { hostId: queued.uid, guestId: null };
          assert.fail(`unexpected path ${path}`);
        },
        patchStateRoot: async (updates) => {
          writes++;
          assert.equal(updates[`automatch/${inviteId}`], null);
          assert.equal(
            (updates[`invites/${inviteId}`] as Record<string, unknown>).guestId,
            identity.uid,
          );
        },
      });
      const stores = coordinationFor(value);
      const acquire = stores.mutationLocks.acquire;
      stores.mutationLocks.acquire = async (lock, ownerId) => {
        if (lock.lockId === ownerLockId) ownerAcquisitions++;
        if (lock.lockId === inviteId) {
          inviteAttempts++;
          if (nowMs < releaseAtMs) {
            busyLockIds.push(lock.lockId);
            throw new GameSessionMutationLockFailure("busy");
          }
        }
        await acquire(lock, ownerId, nowMs);
      };
      const result = startAutomatch(identity, request(), value, {
        now: () => nowMs,
        wait: async (milliseconds) => {
          delays.push(milliseconds);
          nowMs += milliseconds;
        },
      });
      if (Number.isFinite(releaseAtMs)) {
        assert.deepEqual(await result, {
          ok: true,
          inviteId,
          mode: "matched",
          matchedImmediately: true,
        });
        assert.equal(writes, 1);
        assert.ok(nowMs >= releaseAtMs);
        assert.ok(nowMs < AUTOMATCH_TOTAL_TIMEOUT_MS);
      } else {
        await assert.rejects(
          result,
          (error) =>
            error instanceof AuthApiFailure &&
            error.status === 409 &&
            error.message === "invite-busy",
        );
        assert.equal(writes, 0);
        assert.ok(nowMs >= AUTOMATCH_TOTAL_TIMEOUT_MS - 1_000);
        assert.ok(nowMs < AUTOMATCH_TOTAL_TIMEOUT_MS + 250);
      }
      assert.equal(requesterReads, 1);
      assert.equal(ownerAcquisitions, inviteAttempts);
      assert.ok(busyLockIds.length > 1);
      assert.ok(busyLockIds.every((lockId) => lockId === inviteId));
      assert.ok(delays.length < 30);
      assert.ok(delays[0]! >= 25);
      assert.ok(delays.at(-1)! >= 1_000);
      assert.ok(delays.every((delay) => delay <= 1_250));
      assert.equal(stores.lockRows.size, 0);
    });
  }
});

test("replays a null-projection receipt before an ownership outage", async () => {
  let profileReads = 0;
  const profileTasks: unknown[] = [];
  const telegramTasks: unknown[] = [];
  const result = await startAutomatch(
    identity,
    request(),
    repository(
      {
        readProfileOwnershipSnapshot: async () => {
          profileReads++;
          throw new Error("D1 unavailable");
        },
      },
      () => storedAutomatchReceipt("zzz_owned"),
    ),
    {
      enqueueProfileGameProjection: async (task) => {
        profileTasks.push(task);
      },
      enqueueTelegramProjection: async (task) => {
        telegramTasks.push(task);
      },
      logProfileFailure: () => undefined,
    },
  );
  assert.deepEqual(result, {
    ok: true,
    inviteId: "zzz_owned",
    mode: "pending",
    matchedImmediately: false,
  });
  assert.equal(profileReads, 0);
  assert.deepEqual(profileTasks, []);
  assert.deepEqual(telegramTasks, []);
});

test("replays receipts after storage omits their null projection ID", async () => {
  for (const mode of ["pending", "matched"] as const) {
    const receipt = storedAutomatchReceipt("auto_existing", mode);
    delete receipt.profileProjectionRequestId;
    let projections = 0;
    const result = await startAutomatch(
      identity,
      request(),
      repository(
        {
          readProfileOwnershipSnapshot: async () => {
            assert.fail("replay must not read ownership");
          },
          patchStateRoot: async () => {
            assert.fail("replay must not write");
          },
        },
        () => receipt,
      ),
      {
        enqueueProfileGameProjection: async () => {
          projections++;
        },
        enqueueTelegramProjection: async () => {
          projections++;
        },
      },
    );
    assert.deepEqual(result, receipt.response);
    assert.equal(projections, 0);
  }
});

test("returns pending when one pair snapshot has the same canonical owner", async () => {
  let ownershipReads = 0;
  let updates: Record<string, unknown> = {};
  const result = await startAutomatch(
    identity,
    request(),
    repository({
      readProfileOwnershipSnapshot: async (query) => {
        ownershipReads++;
        return ownershipSnapshot(query, {
          ownerByUid:
            ownershipReads === 1
              ? { [identity.uid]: profile.profileId }
              : {
                  [identity.uid]: "merged-profile",
                  "host-uid": "merged-profile",
                },
          aliasesByProfileId:
            ownershipReads === 1
              ? { [profile.profileId]: [identity.uid] }
              : { "merged-profile": [identity.uid, "host-uid"] },
        });
      },
      getStatePath: async (path) => {
        if (path === "automatch") {
          return {
            auto_existing: {
              uid: "host-uid",
              profileId: "host-profile",
              hostColor: "black",
              password: "password",
              gameVariant: "Classic",
            },
          };
        }
        if (path === "automatch/auto_existing") {
          return { uid: "host-uid", profileId: "host-profile" };
        }
        if (path === "invites/auto_existing") {
          return {
            hostId: "host-uid",
            guestId: null,
            automatchStateHint: "pending",
          };
        }
        assert.fail(`unexpected path ${path}`);
      },
      patchStateRoot: async (value) => {
        updates = value;
      },
    }),
  );

  assert.deepEqual(result, {
    ok: true,
    inviteId: "auto_existing",
    mode: "pending",
    matchedImmediately: false,
  });
  assert.equal(ownershipReads, 2);
  assertPendingReceiptUpdates(updates, "auto_existing");
});

test("uses one pair snapshot through the match write", async () => {
  let committed = false;
  let ownershipChanged = false;
  let ownershipReads = 0;
  let writes = 0;
  let matchedUpdates: Record<string, unknown> = {};
  const result = await startAutomatch(
    identity,
    request(),
    repository({
      readProfileOwnershipSnapshot: async (query) => {
        ownershipReads++;
        assert.deepEqual(query.loginUids, [
          identity.uid,
          ...(ownershipReads === 2 ? ["host-uid"] : []),
        ]);
        if (ownershipChanged) {
          throw new Error("ownership must not be revalidated");
        }
        return ownershipSnapshot(query, {
          ownerByUid: {
            [identity.uid]: profile.profileId,
            "host-uid": "host-profile",
          },
        });
      },
      getStatePath: async (path) => {
        if (path === "automatch") {
          return {
            auto_snapshot: {
              uid: "host-uid",
              profileId: "host-profile",
              hostColor: "black",
              password: "password",
              gameVariant: "Classic",
            },
          };
        }
        if (path === "automatch/auto_snapshot") {
          ownershipChanged = true;
          return { uid: "host-uid", profileId: "host-profile" };
        }
        if (path === "invites/auto_snapshot") {
          return {
            hostId: "host-uid",
            guestId: committed ? identity.uid : null,
            automatchOperationIds: { "host-uid": "host-operation" },
          };
        }
        assert.fail(`unexpected path ${path}`);
      },
      patchStateRoot: async (updates) => {
        writes++;
        matchedUpdates = updates;
        committed = true;
      },
    }),
  );

  assert.deepEqual(result, {
    ok: true,
    inviteId: "auto_snapshot",
    mode: "matched",
    matchedImmediately: true,
  });
  assert.equal(ownershipReads, 2);
  assert.equal(writes, 1);
  assert.deepEqual(
    (matchedUpdates["invites/auto_snapshot"] as Record<string, unknown>)
      .automatchOperationIds,
    {
      "host-uid": "host-operation",
      [identity.uid]: AUTOMATCH_OPERATION_ID,
    },
  );
});

test("fails before the match patch when the pair snapshot is unavailable", async () => {
  let ownershipReads = 0;
  let writes = 0;
  await assert.rejects(
    startAutomatch(
      identity,
      request(),
      repository({
        readProfileOwnershipSnapshot: async (query) => {
          ownershipReads++;
          if (ownershipReads === 1) {
            return ownershipSnapshot(query);
          }
          throw new Error("D1 unavailable");
        },
        getStatePath: async (path) => {
          if (path === "automatch") {
            return {
              auto_existing: {
                uid: "host-uid",
                profileId: "host-profile",
                hostColor: "black",
                password: "password",
                gameVariant: "Classic",
              },
            };
          }
          if (path === "automatch/auto_existing") {
            return { uid: "host-uid", profileId: "host-profile" };
          }
          if (path === "invites/auto_existing/guestId") return null;
          assert.fail(`unexpected path ${path}`);
        },
        patchStateRoot: async () => {
          writes++;
        },
      }),
    ),
    (error: unknown) =>
      error instanceof AuthApiFailure &&
      error.message === "profile-ownership-unavailable",
  );
  assert.equal(ownershipReads, 2);
  assert.equal(writes, 0);
});

test("matches a different v2 candidate without rereading a known commit", async () => {
  let updates: Record<string, unknown> = {};
  let guestReads = 0;
  let randomCalls = 0;
  let projectionRequestIdCalls = 0;
  const telegramProjectionTasks: unknown[] = [];
  const profileProjectionTasks: unknown[] = [];
  const result = await startAutomatch(
    identity,
    request(),
    repository({
      getStatePath: async (path) => {
        if (path === "automatch") {
          return {
            auto_existing: {
              uid: "host-uid",
              profileId: "host-profile",
              username: "Bob",
              rating: 1400,
              hostColor: "black",
              password: "password",
              emojiId: 2,
              gameVariant: "Classic",
              telegramDeliveryVersion: 2,
            },
          };
        }
        if (path === "automatch/auto_existing") {
          return {
            uid: "host-uid",
            profileId: "host-profile",
          };
        }
        if (path === "invites/auto_existing") {
          guestReads++;
          return {
            hostId: "host-uid",
            guestId: guestReads === 1 ? null : identity.uid,
            automatchOperationIds: { "host-uid": "host-operation" },
          };
        }
        assert.fail(`unexpected path ${path}`);
      },
      patchStateRoot: async (value) => {
        updates = value;
      },
    }),
    {
      createProjectionRequestId: () => `request-${++projectionRequestIdCalls}`,
      enqueueTelegramProjection: async (task) => {
        telegramProjectionTasks.push(task);
      },
      random: () => {
        randomCalls++;
        return 0.75;
      },
      enqueueProfileGameProjection: async (task) => {
        profileProjectionTasks.push(task);
      },
    },
  );
  assert.deepEqual(result, {
    ok: true,
    inviteId: "auto_existing",
    mode: "matched",
    matchedImmediately: true,
  });
  assert.equal(guestReads, 1);
  assert.equal(randomCalls, 0);
  assert.equal(projectionRequestIdCalls, 1);
  assert.deepEqual(telegramProjectionTasks, [
    {
      kind: "automatch-telegram-projection",
      inviteId: "auto_existing",
      requestId: "request-1",
    },
  ]);
  const receipt = updates[
    `gameplayMutationReceipts/${AUTOMATCH_OPERATION_ID}`
  ] as Record<string, unknown>;
  assert.equal(receipt.profileProjectionRequestId, "request-1");
  assert.equal(receipt.telegramProjection, true);
  assert.deepEqual(receipt.response, result);
  assert.deepEqual(profileProjectionTasks, [
    {
      kind: "automatch-profile-game-projection",
      inviteId: "auto_existing",
      requestId: "request-1",
    },
  ]);
  assert.deepEqual(
    updates["invites/auto_existing"],
    inviteDocumentFixture({
      version: 2,
      hostId: "host-uid",
      hostColor: "black",
      guestId: "guest-uid",
      password: "password",
      automatchStateHint: "matched",
      automatchCanceledAt: null,
      automatchOperationIds: {
        "host-uid": "host-operation",
        [identity.uid]: AUTOMATCH_OPERATION_ID,
      },
      telegramDeliveryVersion: 2,
    }),
  );
  const match = updates["players/guest-uid/matches/auto_existing"] as Record<
    string,
    unknown
  >;
  assert.equal(match.color, "white");
  assert.equal(match.gameVariant, "Classic");
  assert.equal(updates["automatch/auto_existing"], null);
  assert.equal(
    updates["telegramAutomatches/auto_existing/lifecycle"],
    "matched",
  );
  assert.deepEqual(
    updates["telegramAutomatches/auto_existing/generation"],
    stateIncrement(1),
  );
  assert.match(
    String(updates["telegramAutomatches/auto_existing/matchedText"]),
    /Bob \(1400\).*Alice \(1512\)/,
  );
  assert.deepEqual(
    updates["telegramProjectionOutbox/automatch/auto_existing"],
    {
      schemaVersion: 2,
      status: "pending",
      requestId: "request-1",
      updatedAtMs: STATE_SERVER_TIMESTAMP,
    },
  );
  assert.deepEqual(
    updates["profileGameProjectionOutbox/automatch/auto_existing"],
    {
      schemaVersion: 2,
      status: "pending",
      requestId: "request-1",
      reason: "automatch-queue",
      sourceUpdatedAtMs: STATE_SERVER_TIMESTAMP,
      lastQueuedAtMs: STATE_SERVER_TIMESTAMP,
      historicalMatches: {},
      archiveRetry: null,
    },
  );
});

test("keeps legacy matches free of Telegram v2 updates", async () => {
  let updates: Record<string, unknown> = {};
  let committed = false;
  const profileProjectionTasks: unknown[] = [];
  const result = await startAutomatch(
    identity,
    request(),
    repository({
      getStatePath: async (path) => {
        if (path === "automatch") {
          return {
            auto_legacy: {
              uid: "host-uid",
              hostColor: "white",
              password: "password",
              gameVariant: "Classic",
            },
          };
        }
        if (path === "automatch/auto_legacy") {
          return { uid: "host-uid" };
        }
        if (path === "invites/auto_legacy") {
          return {
            hostId: "host-uid",
            guestId: committed ? identity.uid : null,
          };
        }
        return null;
      },
      patchStateRoot: async (value) => {
        updates = value;
        committed = true;
      },
    }),
    {
      createProjectionRequestId: () => "legacy-request",
      enqueueProfileGameProjection: async (task) => {
        profileProjectionTasks.push(task);
      },
    },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(Object.keys(updates).sort(), [
    "automatch/auto_legacy",
    `gameplayMutationReceiptExpirations/${AUTOMATCH_OPERATION_ID}`,
    `gameplayMutationReceipts/${AUTOMATCH_OPERATION_ID}`,
    "invites/auto_legacy",
    "players/guest-uid/matches/auto_legacy",
    "profileGameProjectionOutbox/automatch/auto_legacy",
  ]);
  assert.equal(
    (
      updates[`gameplayMutationReceipts/${AUTOMATCH_OPERATION_ID}`] as Record<
        string,
        unknown
      >
    ).telegramProjection,
    false,
  );
  assert.deepEqual(
    updates["profileGameProjectionOutbox/automatch/auto_legacy"],
    {
      schemaVersion: 2,
      status: "pending",
      requestId: "legacy-request",
      reason: "automatch-queue",
      sourceUpdatedAtMs: STATE_SERVER_TIMESTAMP,
      lastQueuedAtMs: STATE_SERVER_TIMESTAMP,
      historicalMatches: {},
      archiveRetry: null,
    },
  );
  assert.deepEqual(profileProjectionTasks, [
    {
      kind: "automatch-profile-game-projection",
      inviteId: "auto_legacy",
      requestId: "legacy-request",
    },
  ]);
  assert.equal(
    (updates["invites/auto_legacy"] as Record<string, unknown>)
      .telegramDeliveryVersion,
    null,
  );
  assert.deepEqual(
    (updates["invites/auto_legacy"] as Record<string, unknown>)
      .automatchOperationIds,
    { [identity.uid]: AUTOMATCH_OPERATION_ID },
  );
});

test("bounds failed guest verification to four total attempts", async () => {
  let queueReads = 0;
  const writes: Record<string, unknown>[] = [];
  const result = await startAutomatch(
    identity,
    request(),
    repository({
      getStatePath: async (path) => {
        if (path === "automatch") {
          queueReads++;
          return {
            auto_race: {
              uid: "host-uid",
              hostColor: "white",
              password: "password",
              gameVariant: "Classic",
            },
          };
        }
        if (path === "automatch/auto_race") {
          return { uid: "host-uid" };
        }
        if (path === "invites/auto_race") {
          return { hostId: "host-uid", guestId: "other-guest" };
        }
        return null;
      },
      patchStateRoot: async (updates) => {
        writes.push(updates);
      },
    }),
  );
  assert.deepEqual(result, { ok: false });
  assert.equal(queueReads, 9);
  assert.equal(writes.length, 0);
});

for (const reason of [
  "missing-survivor",
  "replacement-survivor",
  "missing-owned-receipt",
] as const) {
  test(`bounds ${reason} reselection to four candidate reads`, async () => {
    const controller = new AbortController();
    const selectedUid =
      reason === "missing-owned-receipt" ? identity.uid : "host-uid";
    const value = repository();
    let selections = 0;
    let candidateConvergences = 0;
    let preparations = 0;
    let dispatches = 0;
    value.readFirstAutomatchEntry = async (signal) => {
      assert.equal(signal, controller.signal);
      selections++;
      return decodeAutomatchEntries({ auto_selected: { uid: selectedUid } });
    };
    value.automatchPersistence.readQueuedByLogins = async (uids, signal) => {
      assert.equal(signal, controller.signal);
      if (uids.includes(identity.uid)) return {};
      candidateConvergences++;
      return reason === "replacement-survivor"
        ? decodeAutomatchEntries({ auto_replacement: { uid: selectedUid } }) ||
            {}
        : {};
    };
    value.readAutomatchInvite = async (_inviteId, signal) => {
      assert.equal(signal, controller.signal);
      preparations++;
      return {
        entry: decodeAutomatchEntry({ uid: selectedUid }),
        invite: null,
      };
    };
    value.commitSessionChanges = async () => assert.fail("unexpected-commit");

    assert.deepEqual(
      await startAutomatch(identity, request(), value, {
        signal: controller.signal,
        random: () => assert.fail("unexpected-randomness"),
        createProjectionRequestId: () =>
          assert.fail("unexpected-projection-id"),
        enqueueProfileGameProjection: async () => {
          dispatches++;
        },
        enqueueTelegramProjection: async () => {
          dispatches++;
        },
      }),
      { ok: false },
    );
    assert.equal(selections, 4);
    assert.equal(
      candidateConvergences,
      reason === "missing-owned-receipt" ? 0 : 4,
    );
    assert.equal(preparations, reason === "missing-owned-receipt" ? 4 : 0);
    assert.equal(dispatches, 0);
  });
}

test("checks cancellation after the fourth failed preparation and preserves ID-before-lease ordering", async () => {
  const controller = new AbortController();
  const inviteId = "auto_final_attempt";
  const entry = {
    uid: "host-uid",
    hostColor: "white",
    password: "password",
    gameVariant: "Classic",
  };
  const value = repository();
  const { mutationLocks } = coordinationFor(value);
  const acquire = mutationLocks.acquire;
  const events: string[] = [];
  let selections = 0;
  let preparations = 0;
  let projectionIds = 0;
  let dispatches = 0;
  mutationLocks.acquire = async (lock, ownerId, nowMs) => {
    if (lock.lockId === inviteId) events.push(`lease:${lock.operationId}`);
    await acquire(lock, ownerId, nowMs);
  };
  value.readFirstAutomatchEntry = async (signal) => {
    assert.equal(signal, controller.signal);
    selections++;
    return decodeAutomatchEntries({ [inviteId]: entry });
  };
  value.automatchPersistence.readQueuedByLogins = async (uids) =>
    uids.includes("host-uid")
      ? decodeAutomatchEntries({ [inviteId]: entry }) || {}
      : {};
  value.readAutomatchInvite = async (_inviteId, signal) => {
    assert.equal(signal, controller.signal);
    if (++preparations === 4) controller.abort(new Error("caller-aborted"));
    return {
      entry: decodeAutomatchEntry(entry),
      invite: retainedInviteSourceFixture({
        hostId: "host-uid",
        guestId: "racing-guest",
      }),
    };
  };
  value.commitSessionChanges = async () => assert.fail("unexpected-commit");

  await assert.rejects(
    startAutomatch(identity, request(), value, {
      signal: controller.signal,
      random: () => assert.fail("unexpected-match-randomness"),
      createProjectionRequestId: () => {
        const id = `attempt-${++projectionIds}`;
        events.push(`id:${id}`);
        return id;
      },
      enqueueProfileGameProjection: async () => {
        dispatches++;
      },
      enqueueTelegramProjection: async () => {
        dispatches++;
      },
    }),
    (error) =>
      error instanceof Error && error.message === "automatch-operation-timeout",
  );
  assert.deepEqual(
    { selections, preparations, projectionIds, dispatches },
    { selections: 4, preparations: 4, projectionIds: 4, dispatches: 0 },
  );
  assert.deepEqual(
    events,
    [1, 2, 3, 4].flatMap((attempt) => [
      `id:attempt-${attempt}`,
      `lease:attempt-${attempt}`,
    ]),
  );
});

test("reconciles a committed match after an ambiguous patch failure", async () => {
  let writes = 0;
  let committed = false;
  const requestId = "ambiguous-match";
  const result = await startAutomatch(
    identity,
    request(),
    repository({
      getStatePath: async (path) => {
        if (path === "automatch") {
          return {
            auto_committed: {
              uid: "host-uid",
              hostColor: "white",
              password: "password",
              gameVariant: "Classic",
            },
          };
        }
        if (path === "automatch/auto_committed") {
          return { uid: "host-uid" };
        }
        if (path === "invites/auto_committed") {
          return {
            hostId: "host-uid",
            guestId: committed ? identity.uid : null,
          };
        }
        if (
          path ===
          "profileGameProjectionOutbox/automatch/auto_committed/requestId"
        ) {
          return committed ? requestId : null;
        }
        return committed ? "guest-uid" : null;
      },
      patchStateRoot: async () => {
        writes++;
        committed = true;
        throw new Error("response-lost-after-commit");
      },
    }),
    { createProjectionRequestId: () => requestId },
  );
  assert.deepEqual(result, {
    ok: true,
    inviteId: "auto_committed",
    mode: "matched",
    matchedImmediately: true,
  });
  assert.equal(writes, 1);
});

test("returns a proven match after the original signal aborts", async () => {
  const controller = new AbortController();
  const requestId = "aborted-match";
  let committed = false;
  const projectionTasks: unknown[] = [];
  const result = await startAutomatch(
    identity,
    request(),
    repository({
      getStatePath: async (path, _query, signal) => {
        if (signal?.aborted) {
          throw new Error("stale-signal-read");
        }
        if (path === "automatch") {
          return {
            auto_aborted_commit: {
              uid: "host-uid",
              hostColor: "white",
              password: "password",
              gameVariant: "Classic",
            },
          };
        }
        if (path === "automatch/auto_aborted_commit") {
          return { uid: "host-uid" };
        }
        if (path === "invites/auto_aborted_commit") {
          return {
            hostId: "host-uid",
            guestId: committed ? identity.uid : null,
          };
        }
        if (
          path ===
          "profileGameProjectionOutbox/automatch/auto_aborted_commit/requestId"
        ) {
          return committed ? requestId : null;
        }
        return committed ? identity.uid : null;
      },
      patchStateRoot: async () => {
        committed = true;
        controller.abort();
        throw new Error("response-lost-after-commit");
      },
    }),
    {
      createProjectionRequestId: () => requestId,
      enqueueProfileGameProjection: async (task) => {
        projectionTasks.push(task);
      },
      signal: controller.signal,
    },
  );

  assert.deepEqual(result, {
    ok: true,
    inviteId: "auto_aborted_commit",
    mode: "matched",
    matchedImmediately: true,
  });
  assert.deepEqual(projectionTasks, [
    {
      kind: "automatch-profile-game-projection",
      inviteId: "auto_aborted_commit",
      requestId,
    },
  ]);
});

test("returns a resolved match without rereading through an aborted signal", async () => {
  const controller = new AbortController();
  const result = await startAutomatch(
    identity,
    request(),
    repository({
      getStatePath: async (path, _query, signal) => {
        if (signal?.aborted) throw new Error("stale-signal-read");
        if (path === "automatch") {
          return {
            auto_resolved_commit: {
              uid: "host-uid",
              hostColor: "white",
              password: "password",
              gameVariant: "Classic",
            },
          };
        }
        if (path === "automatch/auto_resolved_commit") {
          return { uid: "host-uid" };
        }
        if (path === "invites/auto_resolved_commit") {
          return { hostId: "host-uid", guestId: null };
        }
        return null;
      },
      patchStateRoot: async () => {
        controller.abort();
      },
    }),
    { signal: controller.signal },
  );

  assert.deepEqual(result, {
    ok: true,
    inviteId: "auto_resolved_commit",
    mode: "matched",
    matchedImmediately: true,
  });
});

test("rejects a committed match with a conflicting receipt", async () => {
  let committed = false;
  let receipt: unknown = null;
  const value = repository(
    {
      getStatePath: async (path) => {
        if (path === "automatch") {
          return {
            auto_unproven_release: {
              uid: "host-uid",
              hostColor: "white",
              password: "password",
              gameVariant: "Classic",
            },
          };
        }
        if (path === "automatch/auto_unproven_release") {
          return { uid: "host-uid" };
        }
        if (path === "invites/auto_unproven_release") {
          return {
            hostId: "host-uid",
            guestId: committed ? identity.uid : null,
          };
        }
        return null;
      },
      patchStateRoot: async (updates) => {
        receipt = {
          ...(receiptFromUpdates(updates) as Record<string, unknown>),
          aura: "rainbow" as const,
        };
        committed = true;
        throw new Error("response-lost-after-commit");
      },
    },
    () => receipt,
  );
  const release = coordinationFor(value).mutationLocks.release;
  coordinationFor(value).mutationLocks.release = async (lock, ownerId) => {
    if (lock.lockId === "auto_unproven_release") {
      throw new GameSessionMutationLockFailure("release");
    }
    await release(lock, ownerId);
  };

  await assert.rejects(
    () =>
      startAutomatch(identity, request(), value, {
        createProjectionRequestId: () => "expected-request",
      }),
    (error: unknown) =>
      error instanceof GameSessionMutationLeaseReleaseFailure &&
      error.operation === "release" &&
      !error.workCompleted,
  );
});

test("returns a committed match despite release failure", async () => {
  let committed = false;
  let writes = 0;
  let proofReads = 0;
  const profileTasks: unknown[] = [];
  const telegramTasks: unknown[] = [];
  const value = repository({
    getStatePath: async (path) => {
      if (path === "automatch") {
        return {
          auto_release_committed: {
            uid: "host-uid",
            hostColor: "white",
            password: "password",
            gameVariant: "Classic",
            telegramDeliveryVersion: 2,
          },
        };
      }
      if (path === "automatch/auto_release_committed") {
        return { uid: "host-uid" };
      }
      if (path === "invites/auto_release_committed") {
        return {
          hostId: "host-uid",
          guestId: committed ? identity.uid : null,
        };
      }
      return null;
    },
    patchStateRoot: async () => {
      writes++;
      committed = true;
    },
  });
  const readReceipt = value.readAutomatchReceipt;
  value.readAutomatchReceipt = async (operationId, signal) => {
    if (committed) {
      proofReads++;
      throw new Error("proof-unavailable");
    }
    return readReceipt(operationId, signal);
  };
  const stores = coordinationFor(value);
  const release = stores.mutationLocks.release;
  stores.mutationLocks.release = async (lock, ownerId) => {
    if (lock.lockId === "auto_release_committed") {
      throw new GameSessionMutationLockFailure("release");
    }
    await release(lock, ownerId);
  };

  const result = await startAutomatch(identity, request(), value, {
    createProjectionRequestId: () => "release-committed",
    enqueueProfileGameProjection: async (task) => {
      profileTasks.push(task);
    },
    enqueueTelegramProjection: async (task) => {
      telegramTasks.push(task);
    },
  });
  assert.deepEqual(result, {
    ok: true,
    inviteId: "auto_release_committed",
    mode: "matched",
    matchedImmediately: true,
  });
  assert.equal(writes, 1);
  assert.equal(proofReads, 0);
  assert.deepEqual(profileTasks, [
    {
      kind: "automatch-profile-game-projection",
      inviteId: "auto_release_committed",
      requestId: "release-committed",
    },
  ]);
  assert.deepEqual(telegramTasks, [
    {
      kind: "automatch-telegram-projection",
      inviteId: "auto_release_committed",
      requestId: "release-committed",
    },
  ]);
});

test("returns one committed match when the owner lock release fails", async () => {
  let committed = false;
  let writes = 0;
  const value = repository({
    getStatePath: async (path) => {
      if (path === "automatch") {
        return {
          auto_owner_release: {
            uid: "host-uid",
            hostColor: "white",
            password: "password",
            gameVariant: "Classic",
          },
        };
      }
      if (path === "automatch/auto_owner_release") {
        return { uid: "host-uid" };
      }
      if (path === "invites/auto_owner_release") {
        return {
          hostId: "host-uid",
          guestId: committed ? identity.uid : null,
        };
      }
      return null;
    },
    patchStateRoot: async () => {
      writes++;
      committed = true;
    },
  });
  const ownerLockId = await automatchOwnerLockId(
    `profile:${profile.profileId}`,
  );
  const stores = coordinationFor(value);
  const release = stores.mutationLocks.release;
  stores.mutationLocks.release = async (lock, ownerId) => {
    if (lock.lockId === ownerLockId) {
      throw new GameSessionMutationLockFailure("release");
    }
    await release(lock, ownerId);
  };

  const result = await startAutomatch(identity, request(), value);
  assert.deepEqual(result, {
    ok: true,
    inviteId: "auto_owner_release",
    mode: "matched",
    matchedImmediately: true,
  });
  assert.equal(writes, 1);
});

test("replays a committed result when the operation lock release is ambiguous", async () => {
  let writes = 0;
  const value = repository({
    getStatePath: async (path) => {
      if (path === "automatch") return null;
      assert.fail(`unexpected path ${path}`);
    },
    patchStateRoot: async () => {
      writes++;
    },
  });
  const stores = coordinationFor(value);
  const release = stores.mutationLocks.release;
  stores.mutationLocks.release = async (lock, ownerId) => {
    if (lock.lockId === `automatch-operation-${AUTOMATCH_OPERATION_ID}`) {
      throw new GameSessionMutationLockFailure("release");
    }
    await release(lock, ownerId);
  };

  const first = await startAutomatch(identity, request(), value, {
    random: () => 0,
  });
  let replayRandomCalls = 0;
  let replayRequestIdCalls = 0;
  const replay = await startAutomatch(identity, request(), value, {
    random: () => {
      replayRandomCalls++;
      return 0.5;
    },
    createProjectionRequestId: () =>
      `unexpected-replay-${++replayRequestIdCalls}`,
  });

  assert.deepEqual(first, {
    ok: true,
    inviteId: "auto_aaaaaaaaaaa",
    mode: "pending",
    matchedImmediately: false,
  });
  assert.deepEqual(replay, first);
  assert.equal(writes, 1);
  assert.equal(replayRandomCalls, 0);
  assert.equal(replayRequestIdCalls, 0);
});

test("does not retry an unconfirmed patch failure", async () => {
  let queueReads = 0;
  let writes = 0;
  await assert.rejects(
    () =>
      startAutomatch(
        identity,
        request(),
        repository(
          {
            getStatePath: async (path) => {
              if (path === "automatch") {
                queueReads++;
                return {
                  auto_unconfirmed: {
                    uid: "host-uid",
                    hostColor: "white",
                    password: "password",
                    gameVariant: "Classic",
                  },
                };
              }
              if (path === "automatch/auto_unconfirmed") {
                return { uid: "host-uid" };
              }
              if (path === "invites/auto_unconfirmed") {
                return { hostId: "host-uid", guestId: null };
              }
              return null;
            },
            patchStateRoot: async () => {
              writes++;
              throw new Error("unconfirmed-patch");
            },
          },
          () => null,
        ),
      ),
    /unconfirmed-patch/,
  );
  assert.equal(queueReads, 3);
  assert.equal(writes, 1);
});

test("replays an ambiguously committed match before creating another queue", async () => {
  let committed = false;
  let receipt: unknown = null;
  let failReceiptProof = false;
  let writes = 0;
  const value = repository(
    {
      getStatePath: async (path, query) => {
        if (path === "automatch") {
          if (query?.orderBy === "uid" && query.equalTo === identity.uid) {
            return null;
          }
          if (committed) return null;
          return {
            auto_receipt_replay: {
              uid: "host-uid",
              hostColor: "white",
              password: "password",
              gameVariant: "Classic",
              telegramDeliveryVersion: 2,
            },
          };
        }
        if (path === "automatch/auto_receipt_replay") {
          return committed ? null : { uid: "host-uid" };
        }
        if (path === "invites/auto_receipt_replay") {
          return committed
            ? { hostId: "host-uid", guestId: identity.uid }
            : { hostId: "host-uid", guestId: null };
        }
        if (
          path === "invites/auto_receipt_replay/guestId" ||
          path ===
            "profileGameProjectionOutbox/automatch/auto_receipt_replay/requestId"
        ) {
          if (committed) throw new Error("proof-unavailable");
          return null;
        }
        return null;
      },
      patchStateRoot: async (updates) => {
        writes++;
        receipt = {
          ...(updates[
            `gameplayMutationReceipts/${AUTOMATCH_OPERATION_ID}`
          ] as Record<string, unknown>),
          completedAtMs: 1,
        };
        committed = true;
        failReceiptProof = true;
        throw new Error("response-lost-after-commit");
      },
    },
    () => {
      if (failReceiptProof) {
        failReceiptProof = false;
        throw new Error("proof-unavailable");
      }
      return receipt;
    },
  );
  const automatchRequest = request();

  await assert.rejects(
    () => startAutomatch(identity, automatchRequest, value),
    /response-lost-after-commit/,
  );
  let replayRandomCalls = 0;
  let replayRequestIdCalls = 0;
  const replay = await startAutomatch(identity, automatchRequest, value, {
    random: () => {
      replayRandomCalls++;
      return 0.5;
    },
    createProjectionRequestId: () =>
      `unexpected-replay-${++replayRequestIdCalls}`,
  });
  assert.equal(replayRandomCalls, 0);
  assert.equal(replayRequestIdCalls, 0);
  assert.deepEqual(replay, {
    ok: true,
    inviteId: "auto_receipt_replay",
    mode: "matched",
    matchedImmediately: true,
  });
  await assert.rejects(
    () => startAutomatch(identity, request(2), value),
    (error: unknown) =>
      error instanceof AuthApiFailure &&
      error.status === 409 &&
      error.message === "operation-conflict",
  );
  assert.equal(writes, 1);
});

test("does no work with an expired server signal", async () => {
  const controller = new AbortController();
  controller.abort();
  let reads = 0;
  const result = await startAutomatch(
    identity,
    request(),
    repository({
      getStatePath: async () => {
        reads++;
        return null;
      },
    }),
    { signal: controller.signal },
  );
  assert.deepEqual(result, { ok: false });
  assert.equal(reads, 0);
});
