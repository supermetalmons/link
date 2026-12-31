import { planSessionWrite } from "../src/gameSessionCodec.ts";
import { applyCanonicalTestMigrations } from "./canonicalTestMigrations.ts";
import { inviteDocumentFixture } from "../test/inviteDocumentFixture.ts";
import {
  canonicalAutomatchFixture,
  retainedAutomatchMutationFixture,
} from "../test/automatchRecordFixture.ts";
import {
  AUTOMATCH_ROOTS,
  parseAutomatchPath,
} from "../test/legacyAutomatchStoreFixture.ts";
import { createLegacyAutomatchD1Store as createAutomatchD1Store } from "../test/legacyAutomatchStoreFixture.ts";
import { env } from "cloudflare:workers";
import type { D1Migration } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  acquireAutomatchWriteAdmission,
  assertAutomatchWriteAdmission,
  AUTOMATCH_RECORD_TABLES,
  automatchAdmissionGuardStatements,
  isAutomatchRevisionConflict,
  readAutomatchRuntimeControl,
  releaseAutomatchWriteAdmission,
} from "../src/automatchD1.ts";
import { isInviteSourceRevisionConflict } from "../src/inviteSourceD1.ts";
import { classifyD1Failure } from "../src/d1Failure.ts";
import { observeD1FailureDatabase } from "./d1FailureTestUtils.ts";
import { legacySessionChanges } from "../test/gameSessionTestPorts.ts";

const testEnv = env as Env & { TEST_D1_MIGRATIONS: D1Migration[] };
const db = env.PROFILE_GAMES_DB;
const nowMs = 1_800_000_000_000;

async function writableStore(database = db) {
  const admission = await acquireAutomatchWriteAdmission(db, "test", {
    now: () => nowMs,
  });
  const store = createAutomatchD1Store(database, {
    now: () => nowMs,
    writeGuards: () => automatchAdmissionGuardStatements(db, admission),
  });
  return { admission, store };
}

function observeMutationReads(afterBatch?: () => void) {
  const sessions: (D1SessionConstraint | D1SessionBookmark | undefined)[] = [];
  const queries: string[] = [];
  const batches: number[] = [];
  const database = new Proxy(db, {
    get(target, property) {
      if (property === "withSession") {
        return (constraint?: D1SessionConstraint | D1SessionBookmark) => {
          sessions.push(constraint);
          const session = target.withSession(constraint);
          return {
            prepare(query: string) {
              queries.push(query);
              return session.prepare(query);
            },
            async batch(statements: D1PreparedStatement[]) {
              batches.push(statements.length);
              const results = await session.batch(statements);
              afterBatch?.();
              return results;
            },
            getBookmark: session.getBookmark.bind(session),
          };
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    store: createAutomatchD1Store(database),
    sessions,
    queries,
    batches,
  };
}

describe("D1 automatch state", () => {
  beforeAll(async () => {
    await applyCanonicalTestMigrations(db, testEnv.TEST_D1_MIGRATIONS);
  });

  beforeEach(async () => {
    await db.batch([
      db.prepare("DELETE FROM game_session_transition_resources_canonical"),
      db.prepare("DELETE FROM game_session_transitions_canonical"),
      ...[
        ...new Set(
          Object.values(AUTOMATCH_RECORD_TABLES).map(({ table }) => table),
        ),
      ].map((table) => db.prepare(`DELETE FROM ${table}`)),
      db.prepare("DELETE FROM automatch_write_admissions"),
      db.prepare("DELETE FROM automatch_runtime_control"),
      db.prepare(
        `INSERT INTO automatch_runtime_control
           (singleton, backend, state, epoch, freeze_generation)
         VALUES (1, 'd1', 'active', 2, 1)`,
      ),
    ]);
  });

  it("maps only the six owned roots and rejects malformed owned keys", () => {
    expect(AUTOMATCH_ROOTS).toHaveLength(6);
    expect(parseAutomatchPath("/automatch/invite/uid/")).toEqual({
      root: "automatch",
      key: "invite",
      nested: ["uid"],
    });
    expect(parseAutomatchPath("profileGameProjectionOutbox/automatch")).toEqual(
      { root: "profileGameProjectionOutbox/automatch", key: null, nested: [] },
    );
    expect(
      parseAutomatchPath("profileGameProjectionOutbox/event/id"),
    ).toBeNull();
    expect(parseAutomatchPath("invites/id")).toBeNull();
    expect(() => parseAutomatchPath("automatch/id//uid")).toThrow();
  });

  it("rolls back every root when one expected revision changed", async () => {
    const observed = observeD1FailureDatabase(db);
    const { store } = await writableStore(observed.database);
    const first = await store.preparePatch({
      "automatch/invite": { uid: "host" },
      "telegramAutomatches/invite": { lifecycle: "pending", generation: 1 },
      "gameplayMutationReceipts/operation": { kind: "automatch-start" },
    });
    await store.patchRoot({ "automatch/invite": { uid: "new-host" } });
    expect(await store.commit(first)).toBe(false);
    expect(observed.errors).toHaveLength(1);
    expect(classifyD1Failure(observed.errors[0])).toBe("automatch-conflict");
    expect(isAutomatchRevisionConflict(observed.errors[0])).toBe(true);
    expect(isInviteSourceRevisionConflict(observed.errors[0])).toBe(false);
    expect(await store.getPath("automatch/invite/uid")).toBe("new-host");
    expect(await store.getPath("telegramAutomatches/invite")).toBeNull();
    expect(
      await store.getPath("gameplayMutationReceipts/operation"),
    ).toBeNull();
  });

  it.each([
    ["invite_source_revision_guards", "invite-source-conflict"],
    ["automatch_write_guards", "integrity"],
  ])("does not retry failures from %s", async (table, kind) => {
    const observed = observeD1FailureDatabase(db);
    const store = createAutomatchD1Store(observed.database, {
      writeGuards: () => [
        db.prepare(`INSERT INTO ${table} (singleton) VALUES (0)`),
      ],
    });
    let decisions = 0;
    await expect(
      store.transactAutomatchTelegramOutbox("invite", () => {
        decisions++;
        return {
          value: canonicalAutomatchFixture(
            "telegramProjectionOutbox/automatch",
            { requestId: "new" },
          ),
        };
      }),
    ).rejects.toThrow("CHECK constraint failed");
    expect(decisions).toBe(1);
    expect(observed.batches).toHaveLength(1);
    expect(observed.errors).toHaveLength(1);
    expect(classifyD1Failure(observed.errors[0])).toBe(kind);
    expect(isAutomatchRevisionConflict(observed.errors[0])).toBe(false);
    expect(
      await store.getPath("telegramProjectionOutbox/automatch/invite"),
    ).toBeNull();
  });

  it("preserves deleted revisions so a delete and recreation cannot satisfy an old CAS", async () => {
    const { store } = await writableStore();
    const absent = await store.read("automatch", "invite");
    await store.patchRoot({ "automatch/invite": { uid: "host" } });
    await store.patchRoot({ "automatch/invite": null });
    expect(await store.read("automatch", "invite")).toEqual({
      root: "automatch",
      key: "invite",
      value: null,
      revision: 2,
    });
    expect(await store.list("automatch")).toEqual([]);
    expect(
      await store.commit([
        retainedAutomatchMutationFixture(absent, { uid: "stale" }),
      ]),
    ).toBe(false);
    await store.patchRoot({ "automatch/invite": { uid: "new-host" } });
    expect((await store.read("automatch", "invite")).revision).toBe(3);
  });

  it("preserves revisions for typed null writes, deletions, and recreations", async () => {
    const { store } = await writableStore();
    const root = "telegramProjectionOutbox/automatch";
    const absent = await store.read(root, "invite");
    await expect(
      store.transactAutomatchTelegramOutbox("invite", (current) => {
        expect(current).toBeNull();
        return { value: null, decision: "cleared" };
      }),
    ).resolves.toEqual({ committed: true, decision: "cleared", value: null });
    expect(await store.read(root, "invite")).toMatchObject({
      value: null,
      revision: 1,
    });
    await store.transactAutomatchTelegramOutbox("invite", () => ({
      value: canonicalAutomatchFixture("telegramProjectionOutbox/automatch", {
        requestId: "first",
      }),
    }));
    const beforeDelete = await store.read(root, "invite");
    expect(beforeDelete.revision).toBe(2);
    await expect(
      store.transactAutomatchTelegramOutbox("invite", () => ({
        value: null,
        decision: "deleted",
      })),
    ).resolves.toEqual({ committed: true, decision: "deleted", value: null });
    const deleted = await store.read(root, "invite");
    expect(deleted).toMatchObject({ value: null, revision: 3 });
    for (const current of [absent, beforeDelete]) {
      expect(
        await store.commit([
          retainedAutomatchMutationFixture(current, { requestId: "stale" }),
        ]),
      ).toBe(false);
    }
    await store.transactAutomatchTelegramOutbox("invite", (current) => {
      expect(current).toBeNull();
      return {
        value: canonicalAutomatchFixture("telegramProjectionOutbox/automatch", {
          requestId: "recreated",
        }),
      };
    });
    expect(await store.read(root, "invite")).toMatchObject({
      value: canonicalAutomatchFixture("telegramProjectionOutbox/automatch", {
        requestId: "recreated",
      }),
      revision: 4,
    });
    expect(await store.commit([{ current: deleted, value: null }])).toBe(false);
  });

  it("co-locates receipts and orphan expiration markers without coupling component revisions", async () => {
    const { store } = await writableStore();
    const receipt = await store.read("gameplayMutationReceipts", "operation");
    await store.patchRoot({
      "gameplayMutationReceiptExpirations/operation": { completedAtMs: 10 },
    });
    expect(
      await store.commit([
        retainedAutomatchMutationFixture(receipt, {
          kind: "invite-create",
          completedAtMs: 10,
        }),
      ]),
    ).toBe(true);
    await store.patchRoot({ "gameplayMutationReceipts/operation": null });
    expect(
      await store.getPath("gameplayMutationReceiptExpirations/operation"),
    ).toEqual({ schemaVersion: 1, completedAtMs: 10 });
    expect(
      await store.read("gameplayMutationReceipts", "operation"),
    ).toMatchObject({ value: null, revision: 2 });
    expect(
      await store.read("gameplayMutationReceiptExpirations", "operation"),
    ).toMatchObject({ revision: 1 });
    expect(
      await db
        .prepare(
          "SELECT COUNT(*) AS count FROM game_session_mutation_receipts_canonical",
        )
        .first("count"),
    ).toBe(1);
  });

  it("commits receipt and expiration mutations in either order in one batch", async () => {
    const { store } = await writableStore();
    for (const roots of [
      ["gameplayMutationReceipts", "gameplayMutationReceiptExpirations"],
      ["gameplayMutationReceiptExpirations", "gameplayMutationReceipts"],
    ] as const) {
      const key = roots[0];
      await store.patchRoot(
        Object.fromEntries(
          roots.map((root) => [`${root}/${key}`, { completedAtMs: 10 }]),
        ),
      );
      await store.patchRoot(
        Object.fromEntries(roots.map((root) => [`${root}/${key}`, null])),
      );
      for (const root of roots) {
        expect(await store.read(root, key)).toMatchObject({
          value: null,
          revision: 2,
        });
      }
    }
  });

  it("preserves numeric Firebase key ordering and deterministic UID limits", async () => {
    const { store } = await writableStore();
    for (const key of [
      "10",
      "2",
      "02",
      "-1",
      "2147483648",
      "auto-z",
      "auto-a",
    ]) {
      await store.patchRoot({
        [`automatch/${key}`]: { uid: "same", timestamp: 1 },
      });
    }
    expect(
      (await store.list("automatch", { orderBy: "$key" })).map(
        ({ key }) => key,
      ),
    ).toEqual(["-1", "2", "02", "10", "2147483648", "auto-a", "auto-z"]);
    expect(
      (
        await store.list("automatch", {
          orderBy: "$key",
          startAt: "2",
          endAt: "10",
        })
      ).map(({ key }) => key),
    ).toEqual(["2", "02", "10"]);
    expect(
      (
        await store.list("automatch", {
          orderBy: "uid",
          equalTo: "same",
          limitToFirst: 2,
        })
      ).map(({ key }) => key),
    ).toEqual(["-1", "2"]);
    await expect(
      store.list("automatch", { orderBy: "unsupported" }),
    ).rejects.toThrow();
    await expect(
      store.getPath("automatch", { shallow: true, limitToFirst: 1 }),
    ).rejects.toThrow();
  });

  it("resolves one timestamp and preserves sibling historical descriptors on nested patches", async () => {
    const { store } = await writableStore();
    await store.patchRoot({
      "telegramAutomatches/invite": { generation: 2, lifecycle: "pending" },
      "profileGameProjectionOutbox/automatch/invite": {
        requestId: "old",
        historicalMatches: { first: { finalizedAtMs: 1 } },
      },
    });
    const prepared = await store.preparePatch(
      {
        "telegramAutomatches/invite/generation": {
          kind: "increment",
          delta: 1,
        },
        "telegramAutomatches/invite/updatedAtMs": { kind: "timestamp" },
        "profileGameProjectionOutbox/automatch/invite/sourceUpdatedAtMs": {
          ".sv": "timestamp",
        },
        "profileGameProjectionOutbox/automatch/invite/historicalMatches/second":
          { finalizedAtMs: 2 },
      },
      500,
    );
    expect(await store.commit(prepared)).toBe(true);
    expect(await store.getPath("telegramAutomatches/invite")).toEqual(
      canonicalAutomatchFixture("telegramAutomatches", {
        generation: 3,
        lifecycle: "pending",
        updatedAtMs: 500,
      }),
    );
    expect(
      await store.getPath("profileGameProjectionOutbox/automatch/invite"),
    ).toEqual(
      canonicalAutomatchFixture("profileGameProjectionOutbox/automatch", {
        requestId: "old",
        sourceUpdatedAtMs: 500,
        historicalMatches: {
          first: { finalizedAtMs: 1 },
          second: { finalizedAtMs: 2 },
        },
      }),
    );
    await expect(
      store.preparePatch({ "automatch/id": {}, "automatch/id/uid": "host" }),
    ).rejects.toThrow("overlapping");
  });

  it("prepares typed changes with one timestamp and preserves historical siblings", async () => {
    const { store } = await writableStore();
    await store.patchRoot({
      "telegramAutomatches/invite": { generation: 2, lifecycle: "pending" },
      "profileGameProjectionOutbox/automatch/invite": {
        requestId: "old",
        historicalMatches: { first: { finalizedAtMs: 1 } },
      },
    });
    const prepared = await store.prepareChanges(
      planSessionWrite([
        {
          kind: "telegram-source-merge",
          inviteId: "invite",
          value: {
            generation: { kind: "increment", delta: 1 },
            updatedAtMs: { kind: "timestamp" },
          },
        },
        {
          kind: "profile-outbox-merge",
          inviteId: "invite",
          value: {
            schemaVersion: 2,
            status: "pending",
            historicalMatches: {},
            archiveRetry: null,
            requestId: "next",
            reason: "joined",
            sourceUpdatedAtMs: { kind: "timestamp" },
            lastQueuedAtMs: { kind: "timestamp" },
          },
          historicalMatches: {
            second: {
              finalizedAtMs: 2,
              hostPlayerId: "host",
              guestPlayerId: "guest",
              source: "transition",
              retryNotBeforeMs: null,
            },
          },
        },
      ]).records,
      500,
    );
    expect(await store.commit(prepared)).toBe(true);
    expect(await store.readAutomatchTelegramSource("invite")).toEqual(
      canonicalAutomatchFixture("telegramAutomatches", {
        generation: 3,
        lifecycle: "pending",
        updatedAtMs: 500,
      }),
    );
    expect(await store.readAutomatchProfileOutbox("invite")).toEqual(
      canonicalAutomatchFixture("profileGameProjectionOutbox/automatch", {
        schemaVersion: 2,
        status: "pending",
        archiveRetry: null,
        requestId: "next",
        reason: "joined",
        sourceUpdatedAtMs: 500,
        lastQueuedAtMs: 500,
        historicalMatches: {
          first: { finalizedAtMs: 1 },
          second: { finalizedAtMs: 2 },
        },
      }),
    );
  });

  it("resolves repeated typed increments against the original snapshot", async () => {
    const { store } = await writableStore();
    await store.patchRoot({ "telegramAutomatches/invite": { generation: 5 } });
    const prepared = await store.prepareChanges(
      planSessionWrite(
        [2, 4].map((increment) => ({
          kind: "telegram-source-merge" as const,
          inviteId: "invite",
          value: { generation: { kind: "increment", delta: increment } },
        })),
      ).records,
      500,
    );
    expect(prepared).toHaveLength(1);
    expect(prepared[0]!.current.value).toEqual(
      canonicalAutomatchFixture("telegramAutomatches", { generation: 5 }),
    );
    expect(prepared[0]!.value).toEqual(
      canonicalAutomatchFixture("telegramAutomatches", { generation: 9 }),
    );
  });

  it("preloads each physical record once in one primary batch and preserves mutation order", async () => {
    const observed = observeMutationReads();
    const prepared = await observed.store.prepareChanges(
      planSessionWrite(
        legacySessionChanges({
          "telegramAutomatches/shared": { generation: 2 },
          "gameplayMutationReceipts/shared": {
            completedAtMs: { kind: "timestamp" },
          },
          "gameplayMutationReceiptExpirations/shared": {
            completedAtMs: { kind: "timestamp" },
          },
          "automatch/shared": { uid: "host" },
          "telegramAutomatches/shared/lifecycle": "pending",
          "telegramAutomatches/shared/updatedAtMs": { kind: "timestamp" },
        }),
      ).records,
      500,
    );
    expect(observed.sessions).toEqual(["first-primary"]);
    expect(observed.batches).toEqual([3]);
    expect(observed.queries).toHaveLength(3);
    expect(
      observed.queries.filter((query) =>
        query.includes("FROM game_session_mutation_receipts_canonical"),
      ),
    ).toHaveLength(1);
    expect(prepared).toEqual([
      {
        current: {
          root: "telegramAutomatches",
          key: "shared",
          value: null,
          revision: 0,
        },
        value: canonicalAutomatchFixture("telegramAutomatches", {
          generation: 2,
          lifecycle: "pending",
          updatedAtMs: 500,
        }),
      },
      {
        current: {
          root: "gameplayMutationReceipts",
          key: "shared",
          value: null,
          revision: 0,
        },
        value: canonicalAutomatchFixture("gameplayMutationReceipts", {
          completedAtMs: 500,
        }),
      },
      {
        current: {
          root: "gameplayMutationReceiptExpirations",
          key: "shared",
          value: null,
          revision: 0,
        },
        value: canonicalAutomatchFixture("gameplayMutationReceiptExpirations", {
          completedAtMs: 500,
        }),
      },
      {
        current: { root: "automatch", key: "shared", value: null, revision: 0 },
        value: canonicalAutomatchFixture("automatch", { uid: "host" }),
      },
    ]);
  });

  it("preloads receipt tombstones and expiration revisions independently", async () => {
    const { store } = await writableStore();
    await store.patchRoot({
      "gameplayMutationReceipts/operation": { completedAtMs: 10 },
      "gameplayMutationReceiptExpirations/operation": { completedAtMs: 10 },
    });
    await store.patchRoot({ "gameplayMutationReceipts/operation": null });
    const prepared = await store.prepareChanges(
      planSessionWrite(
        legacySessionChanges({
          "gameplayMutationReceipts/operation": { completedAtMs: 20 },
          "gameplayMutationReceiptExpirations/operation": { completedAtMs: 20 },
        }),
      ).records,
    );
    expect(prepared.map(({ current }) => current)).toEqual([
      {
        root: "gameplayMutationReceipts",
        key: "operation",
        value: null,
        revision: 2,
      },
      {
        root: "gameplayMutationReceiptExpirations",
        key: "operation",
        value: { schemaVersion: 1, completedAtMs: 10 },
        revision: 1,
      },
    ]);
    expect(await store.commit(prepared)).toBe(true);
    expect(
      await store.read("gameplayMutationReceipts", "operation"),
    ).toMatchObject({
      value: { completedAtMs: 20 },
      revision: 3,
    });
    expect(
      await store.read("gameplayMutationReceiptExpirations", "operation"),
    ).toMatchObject({
      value: { completedAtMs: 20 },
      revision: 2,
    });
  });

  it.each([
    "gameplayMutationReceipts",
    "gameplayMutationReceiptExpirations",
  ] as const)(
    "rolls back batched mutations when %s changes after preload",
    async (root) => {
      const { store } = await writableStore();
      await store.patchRoot({
        "gameplayMutationReceipts/operation": { completedAtMs: 10 },
        "gameplayMutationReceiptExpirations/operation": { completedAtMs: 10 },
      });
      const prepared = await store.prepareChanges(
        planSessionWrite(
          legacySessionChanges({
            "automatch/invite": { uid: "host" },
            "gameplayMutationReceipts/operation": { completedAtMs: 20 },
            "gameplayMutationReceiptExpirations/operation": {
              completedAtMs: 20,
            },
          }),
        ).records,
      );
      await store.patchRoot({ [`${root}/operation`]: { completedAtMs: 30 } });
      expect(await store.commit(prepared)).toBe(false);
      expect(await store.read("automatch", "invite")).toMatchObject({
        value: null,
        revision: 0,
      });
      for (const component of [
        "gameplayMutationReceipts",
        "gameplayMutationReceiptExpirations",
      ] as const) {
        expect(await store.read(component, "operation")).toMatchObject({
          value: { completedAtMs: component === root ? 30 : 10 },
          revision: component === root ? 2 : 1,
        });
      }
    },
  );

  it("does no database work for an empty preload or a canceled mutation", async () => {
    const observed = observeMutationReads();
    expect(
      await observed.store.prepareChanges(planSessionWrite([]).records),
    ).toEqual([]);
    const controller = new AbortController();
    const reason = new Error("mutation-canceled");
    controller.abort(reason);
    await expect(
      observed.store.prepareChanges(
        planSessionWrite([
          { kind: "automatch-entry", inviteId: "invite", value: null },
        ]).records,
        nowMs,
        controller.signal,
      ),
    ).rejects.toBe(reason);
    expect(observed.sessions).toEqual([]);
    expect(observed.queries).toEqual([]);
    expect(observed.batches).toEqual([]);
  });

  it("rejects a mutation canceled while its preload is in flight", async () => {
    const controller = new AbortController();
    const reason = new Error("mutation-canceled");
    const observed = observeMutationReads(() => controller.abort(reason));
    await expect(
      observed.store.prepareChanges(
        planSessionWrite(
          legacySessionChanges({ "automatch/invite": { uid: "host" } }),
        ).records,
        nowMs,
        controller.signal,
      ),
    ).rejects.toBe(reason);
    expect(observed.batches).toEqual([1]);
    expect(
      await createAutomatchD1Store(db).read("automatch", "invite"),
    ).toMatchObject({ value: null, revision: 0 });
  });

  it("retries a conflicted transaction and fences stale queue settlement", async () => {
    const { store } = await writableStore();
    const path = "telegramProjectionOutbox/automatch/invite";
    await store.patchRoot({ [path]: { requestId: "first", updatedAtMs: 1 } });
    let releaseFirst: () => void = () => {};
    const firstPaused = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let signalPaused: () => void = () => {};
    const paused = new Promise<void>((resolve) => {
      signalPaused = resolve;
    });
    let guarded = false;
    const admission = await acquireAutomatchWriteAdmission(
      db,
      "concurrency-test",
    );
    const blockingDb = new Proxy(db, {
      get(target, property) {
        if (property === "batch")
          return async (statements: D1PreparedStatement[]) => {
            if (!guarded) {
              guarded = true;
              signalPaused();
              await firstPaused;
            }
            return target.batch(statements);
          };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    let clockMs = nowMs;
    const blocked = createAutomatchD1Store(blockingDb, {
      now: () => clockMs++,
      writeGuards: () => automatchAdmissionGuardStatements(db, admission),
    });
    const observedCounts: number[] = [];
    const pending = blocked.transactAutomatchTelegramOutbox(
      "invite",
      (current) => {
        const input = current;
        if (!input || input.status !== "pending")
          throw new Error("expected pending outbox");
        observedCounts.push(input.updatedAtMs);
        return {
          value: {
            ...input,
            updatedAtMs: input.updatedAtMs + 1,
          },
          decision: `increment-${input.requestId}`,
        };
      },
    );
    await paused;
    await store.patchRoot({ [path]: { requestId: "second", updatedAtMs: 5 } });
    releaseFirst();
    const stored = canonicalAutomatchFixture(
      "telegramProjectionOutbox/automatch",
      { requestId: "second", updatedAtMs: 6 },
    );
    await expect(pending).resolves.toEqual({
      committed: true,
      decision: "increment-second",
      value: stored,
    });
    expect(observedCounts).toEqual([1, 5]);
    await expect(
      store.transactAutomatchTelegramOutbox("invite", (current) => {
        const input = current;
        if (!input || input.status !== "pending")
          throw new Error("expected pending outbox");
        input.updatedAtMs = 1_000;
        return input.requestId === "first"
          ? { value: null }
          : { commit: false, decision: "stale" };
      }),
    ).resolves.toEqual({
      committed: false,
      decision: "stale",
      value: stored,
    });
    expect(await store.getPath(path)).toEqual(stored);
  });

  it("keeps archival control metadata out of live admission reads", async () => {
    const metadata =
      '{ "queueSelection" : "fifo", "priorCutover" : { "epoch" : 1 } }';
    await db
      .prepare(
        "UPDATE automatch_runtime_control SET metadata_json = ? WHERE singleton = 1",
      )
      .bind(metadata)
      .run();
    const control = await readAutomatchRuntimeControl(db);
    expect(control).toMatchObject({
      backend: "d1",
      state: "active",
      epoch: 2,
      freezeGeneration: 1,
    });
    expect(Object.hasOwn(control, "metadata")).toBe(false);
    const admission = await acquireAutomatchWriteAdmission(db, "test", {
      now: () => nowMs,
    });
    expect(admission.epoch).toBe(2);
    expect(
      await db
        .prepare(
          "SELECT metadata_json FROM automatch_runtime_control WHERE singleton = 1",
        )
        .first("metadata_json"),
    ).toBe(metadata);
  });

  it("requires explicit write guards and fails closed without control", async () => {
    const store = createAutomatchD1Store(db);
    await expect(store.commit([])).rejects.toThrow("read-only");
    await db.prepare("DELETE FROM automatch_runtime_control").run();
    await expect(readAutomatchRuntimeControl(db)).rejects.toThrow(
      "control-unavailable",
    );
    await expect(acquireAutomatchWriteAdmission(db, "test")).rejects.toThrow();
  });

  it("durably admits active writes and does not discard unresolved work on freeze", async () => {
    const { store, admission } = await writableStore();
    await db
      .prepare(
        "UPDATE automatch_runtime_control SET state = 'frozen', freeze_generation = freeze_generation + 1 WHERE singleton = 1",
      )
      .run();
    await expect(
      acquireAutomatchWriteAdmission(db, "new-write"),
    ).rejects.toThrow("frozen");
    await expect(
      store.patchRoot({ "automatch/invite": { uid: "host" } }),
    ).rejects.toThrow();
    await expect(
      assertAutomatchWriteAdmission(db, admission, { allowFrozen: true }),
    ).resolves.toBeUndefined();
    expect(
      await db
        .prepare("SELECT COUNT(*) AS count FROM automatch_write_admissions")
        .first("count"),
    ).toBe(1);
    await releaseAutomatchWriteAdmission(db, { ...admission, epoch: 999 });
    expect(
      await db
        .prepare("SELECT COUNT(*) AS count FROM automatch_write_admissions")
        .first("count"),
    ).toBe(1);
    await releaseAutomatchWriteAdmission(db, admission);
    expect(
      await db
        .prepare("SELECT COUNT(*) AS count FROM automatch_write_admissions")
        .first("count"),
    ).toBe(0);
  });

  it("rejects stale admission epochs and one-way backend rollback", async () => {
    const { admission } = await writableStore();
    await db
      .prepare(
        "UPDATE automatch_runtime_control SET epoch = epoch + 1 WHERE singleton = 1",
      )
      .run();
    await expect(
      assertAutomatchWriteAdmission(db, admission),
    ).rejects.toThrow();
    await expect(
      db
        .prepare(
          "UPDATE automatch_runtime_control SET backend = 'rtdb' WHERE singleton = 1",
        )
        .run(),
    ).rejects.toThrow("cannot return");
  });

  it("rejects the retired RTDB backend without creating a write admission", async () => {
    await db.batch([
      db.prepare("DELETE FROM automatch_runtime_control"),
      db.prepare(
        `INSERT INTO automatch_runtime_control
           (singleton, backend, state, epoch, freeze_generation)
         VALUES (1, 'rtdb', 'active', 1, 0)`,
      ),
    ]);
    await expect(acquireAutomatchWriteAdmission(db, "test")).rejects.toThrow(
      "automatch-control-unavailable",
    );
    expect(
      await db
        .prepare("SELECT COUNT(*) AS count FROM automatch_write_admissions")
        .first("count"),
    ).toBe(0);
    expect(
      await createAutomatchD1Store(db).getPath("automatch/invite"),
    ).toBeNull();
  });

  it("expires due receipt markers and preserves pending transitions", async () => {
    const { store } = await writableStore();
    await store.patchRoot({
      "gameplayMutationReceipts/due": { kind: "invite-create" },
      "gameplayMutationReceiptExpirations/due": { completedAtMs: 10 },
      "gameplayMutationReceiptExpirations/orphan": { completedAtMs: 11 },
      "gameplayMutationReceiptExpirations/future": { completedAtMs: 30 },
      "gameplayMutationReceipts/reserved": { kind: "automatch-start" },
      "gameplayMutationReceiptExpirations/reserved": { completedAtMs: 1 },
    });
    await db.batch([
      db
        .prepare(
          `INSERT INTO game_session_transitions_canonical
           (transition_id, invite_id, payload_json, status, created_at_ms, updated_at_ms)
         VALUES ('pending-transition', 'invite', ?, 'pending', 1, 1)`,
        )
        .bind(
          JSON.stringify({
            version: 3,
            transitionId: "pending-transition",
            inviteId: "invite",
            inviteSourceEpoch: 1,
            operationDigest: "a".repeat(64),
            resources: ["invite", "gameplay-operation:reserved"],
            mutations: [],
            creations: [],
            createdAtMs: 1,
            inviteMutations: [
              {
                current: { inviteId: "invite", value: null, revision: 0 },
                value: inviteDocumentFixture({ hostId: "host" }),
              },
            ],
          }),
        ),
      db.prepare(
        `INSERT INTO game_session_transition_resources_canonical (resource_key, transition_id)
         VALUES ('gameplay-operation:reserved', 'pending-transition')`,
      ),
    ]);
    expect(await store.expireReceipts(20)).toBe(2);
    expect(await store.read("gameplayMutationReceipts", "due")).toMatchObject({
      value: null,
      revision: 2,
    });
    expect(
      await store.read("gameplayMutationReceipts", "orphan"),
    ).toMatchObject({ value: null, revision: 1 });
    expect(
      await store.read("gameplayMutationReceiptExpirations", "orphan"),
    ).toMatchObject({ value: null, revision: 2 });
    for (const key of ["future", "reserved"]) {
      expect(
        (await store.read("gameplayMutationReceiptExpirations", key)).value,
      ).not.toBeNull();
    }
    expect(await store.expireReceipts(20)).toBe(0);
  });

  it("expires a thousand receipt pairs in one guarded batch and respects the limit", async () => {
    const admission = await acquireAutomatchWriteAdmission(
      db,
      "expiration-test",
    );
    await db
      .prepare(
        `WITH RECURSIVE records(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM records WHERE n < 1001)
       INSERT INTO game_session_mutation_receipts_canonical
         (record_key, payload_json, revision, expiration_json, expiration_revision, updated_at_ms)
       SELECT 'operation-' || n, json_set(?, '$.operationId', 'operation-' || n), 1, '{"schemaVersion":1,"completedAtMs":10}', 1, 1 FROM records`,
      )
      .bind(
        JSON.stringify(
          canonicalAutomatchFixture("gameplayMutationReceipts", {
            kind: "automatch-start",
            completedAtMs: 10,
          }),
        ),
      )
      .run();
    let batches = 0;
    const countingDb = new Proxy(db, {
      get(target, property) {
        if (property === "batch")
          return (statements: D1PreparedStatement[]) => {
            batches++;
            expect(statements).toHaveLength(3);
            return target.batch(statements);
          };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const store = createAutomatchD1Store(countingDb, {
      now: () => nowMs,
      writeGuards: () => automatchAdmissionGuardStatements(db, admission),
    });
    expect(await store.expireReceipts(10)).toBe(1000);
    expect(batches).toBe(1);
    expect(
      await db
        .prepare(
          "SELECT COUNT(*) AS count FROM game_session_mutation_receipts_canonical WHERE expiration_json IS NOT NULL",
        )
        .first("count"),
    ).toBe(1);
    expect(await store.expireReceipts(10)).toBe(1);
    await db
      .prepare(
        "UPDATE automatch_runtime_control SET state = 'frozen' WHERE singleton = 1",
      )
      .run();
    await expect(store.expireReceipts(10)).rejects.toThrow();
  });

  it("invalidates old active admissions across a freeze generation", async () => {
    const { admission } = await writableStore();
    await db
      .prepare(
        "UPDATE automatch_runtime_control SET freeze_generation = freeze_generation + 1 WHERE singleton = 1",
      )
      .run();
    await expect(
      assertAutomatchWriteAdmission(db, admission),
    ).rejects.toThrow();
  });
});
