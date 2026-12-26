import { applyCanonicalTestMigrations } from "./canonicalTestMigrations.ts";
import { wagerRecordFixture } from "../test/wagerRecordFixture.ts";
import { queueEnvelope, type QueueBinding } from "../src/queueEnvelope.ts";
import { canonicalQueuePayloadFixture } from "../test/canonicalQueueFixture.ts";
import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import type { D1Migration } from "cloudflare:test";
import * as entrypoint from "../src/index.ts";
import {
  createEventProgressWorkflowDependencies,
  EventProgressWorkflow,
} from "../src/eventProgressWorkflow.ts";
import { EventPrizeWithdrawalWorkflow } from "../src/eventPrizeWithdrawalWorkflow.ts";
import { AUTH_RECOVERY_QUEUE_NAME } from "../src/authRecovery.ts";
import {
  EVENT_PROFILE_GAME_PROJECTION_QUEUE_NAME,
  PROFILE_GAME_PROJECTION_QUEUE_NAME,
} from "../src/profileGameProjectionTasks.ts";
import { TELEGRAM_PROJECTION_QUEUE_NAME } from "../src/telegramProjectionTasks.ts";
import { WAGER_SETTLEMENT_QUEUE_NAME } from "../src/wagerSettlementQueue.ts";
import worker, { handleScheduled } from "../src/workerHandler.ts";
import { TELEGRAM_TEST_ENV, withProfileControl } from "../test/testEnv.ts";

function queueMessage(body: unknown) {
  let acknowledgements = 0;
  const retries: QueueRetryOptions[] = [];
  const message = {
    id: crypto.randomUUID(),
    timestamp: new Date(0),
    body,
    attempts: 1,
    ack: () => acknowledgements++,
    retry: (options?: QueueRetryOptions) => retries.push(options || {}),
  } satisfies Message<unknown>;
  return { acknowledgements: () => acknowledgements, message, retries };
}

function queueBatch(queue: string, messages: Message<unknown>[]) {
  const bindings: Record<string, QueueBinding> = {
    [AUTH_RECOVERY_QUEUE_NAME]: "AUTH_RECOVERY_QUEUE",
    [PROFILE_GAME_PROJECTION_QUEUE_NAME]: "PROFILE_GAME_PROJECTION_QUEUE",
    [EVENT_PROFILE_GAME_PROJECTION_QUEUE_NAME]:
      "EVENT_PROFILE_GAME_PROJECTION_QUEUE",
    [TELEGRAM_PROJECTION_QUEUE_NAME]: "TELEGRAM_PROJECTION_QUEUE",
    [WAGER_SETTLEMENT_QUEUE_NAME]: "WAGER_SETTLEMENT_QUEUE",
    "mons-link-telegram-delivery-data1": "TELEGRAM_DELIVERY_QUEUE",
  };
  const binding = bindings[queue];
  return {
    queue,
    messages: binding
      ? messages.map((message) => ({
          ...message,
          body: queueEnvelope(binding, message.body),
        }))
      : messages,
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
    retryAll: () => undefined,
    ackAll: () => undefined,
  } satisfies MessageBatch<unknown>;
}

function dispatchQueue(
  batch: MessageBatch<unknown>,
  environment: Env,
): Promise<void> {
  return Reflect.apply(worker.queue, worker, [batch, environment]);
}

const controller = {
  cron: "* * * * *",
  noRetry: () => undefined,
  scheduledTime: 1_000,
} satisfies ScheduledController;

describe("Worker entrypoint", () => {
  it("exports the Worker handler and Workflows", () => {
    expect(entrypoint.default).toBe(worker);
    expect(entrypoint.EventProgressWorkflow).toBe(EventProgressWorkflow);
    expect(entrypoint.EventPrizeWithdrawalWorkflow).toBe(
      EventPrizeWithdrawalWorkflow,
    );
    expect(typeof entrypoint.default.fetch).toBe("function");
    expect(typeof entrypoint.default.queue).toBe("function");
    expect(typeof entrypoint.default.scheduled).toBe("function");
  });

  it("returns the normal 404 for retired migration commands without accessing bindings", async () => {
    const bindingsRead: PropertyKey[] = [];
    const environment = new Proxy({} as Env, {
      get(_target, property) {
        bindingsRead.push(property);
        throw new Error(`unexpected-binding-access:${String(property)}`);
      },
    });
    const response = await worker.fetch(
      new Request("https://api.mons.link/internal/d1-migration", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          schemaVersion: 1,
          kind: "d1-migration",
          runId: "retired-migration",
          operation: "fence",
          expectedVersionId: "11111111-1111-4111-8111-111111111111",
          binding: "PROFILE_DB",
          schemaDigest: "a".repeat(64),
        }),
      }),
      environment,
      {} as ExecutionContext,
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ ok: false, error: "not-found" });
    expect(bindingsRead).toEqual([]);
  });

  it("rechecks active control inside mutating Workflow work", async () => {
    const frozen = withProfileControl(
      TELEGRAM_TEST_ENV as unknown as Env,
      "frozen",
    );
    const dependencies = createEventProgressWorkflowDependencies(frozen);
    await expect(dependencies.acknowledge("outbox-1")).rejects.toThrow(
      "profile-writes-disabled",
    );
    await expect(
      dependencies.synchronize({
        instanceId: "workflow-1",
        params: {
          schemaVersion: 2,
          dataEpoch: 1,
          eventId: "event-1",
          outboxId: "outbox-1",
          reason: "rating-completed",
          runAtMs: null,
          sourceKey: "rating:invite:match",
        },
      }),
    ).rejects.toThrow("profile-writes-disabled");
  });

  it("retries profile Queue messages without acknowledgement while frozen", async () => {
    const frozen = withProfileControl(
      TELEGRAM_TEST_ENV as unknown as Env,
      "frozen",
    );
    for (const queue of [
      AUTH_RECOVERY_QUEUE_NAME,
      PROFILE_GAME_PROJECTION_QUEUE_NAME,
      EVENT_PROFILE_GAME_PROJECTION_QUEUE_NAME,
      TELEGRAM_PROJECTION_QUEUE_NAME,
    ]) {
      const tracked = queueMessage({ kind: "task" });
      await dispatchQueue(queueBatch(queue, [tracked.message]), frozen);
      expect(tracked.acknowledgements(), queue).toBe(0);
      expect(tracked.retries, queue).toEqual([{ delaySeconds: 300 }]);
    }
  });

  it("routes every configured Queue to its own message validator", async () => {
    const logger = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    try {
      for (const [queue, event] of [
        [AUTH_RECOVERY_QUEUE_NAME, "auth_recovery_queue_invalid_message"],
        [
          PROFILE_GAME_PROJECTION_QUEUE_NAME,
          "profile_game_projection_queue_invalid_message",
        ],
        [
          EVENT_PROFILE_GAME_PROJECTION_QUEUE_NAME,
          "event_profile_game_projection_queue_invalid_message",
        ],
        [
          TELEGRAM_PROJECTION_QUEUE_NAME,
          "telegram_projection_queue_invalid_message",
        ],
        ["mons-link-telegram-delivery-data1", "telegram_queue_invalid_message"],
        [WAGER_SETTLEMENT_QUEUE_NAME, "wager_settlement_queue_invalid_message"],
      ] as const) {
        const tracked = queueMessage({ kind: "invalid-task" });
        await dispatchQueue(
          queueBatch(queue, [tracked.message]),
          TELEGRAM_TEST_ENV,
        );
        expect(tracked.acknowledgements(), queue).toBe(1);
        expect(tracked.retries, queue).toEqual([]);
        expect(logger).toHaveBeenLastCalledWith(expect.stringContaining(event));
      }
    } finally {
      logger.mockRestore();
    }
  });

  it("checks projection persistence controls before profile controls", async () => {
    for (const state of ["frozen", "unreadable"] as const) {
      for (const queue of [
        PROFILE_GAME_PROJECTION_QUEUE_NAME,
        EVENT_PROFILE_GAME_PROJECTION_QUEUE_NAME,
        TELEGRAM_PROJECTION_QUEUE_NAME,
      ]) {
        const failure = new Error("persistence-control-unavailable");
        const base = TELEGRAM_TEST_ENV.PROFILE_GAMES_DB;
        const environment: Env = {
          ...TELEGRAM_TEST_ENV,
          PROFILE_GAMES_DB: {
            ...base,
            withSession: () => ({
              batch: base.batch.bind(base),
              getBookmark: () => null,
              prepare(query) {
                if (state === "unreadable") throw failure;
                const statement = base.prepare(query);
                const frozenStatement: D1PreparedStatement = {
                  all: async <T>() => {
                    const result =
                      await statement.all<Record<string, unknown>>();
                    return {
                      ...result,
                      results: result.results.map(
                        (row) => ({ ...row, state }) as T,
                      ),
                    };
                  },
                  raw: statement.raw.bind(statement),
                  run: statement.run.bind(statement),
                  bind: () => frozenStatement,
                  first: async <T>() =>
                    ({
                      ...(await statement.first<Record<string, unknown>>()),
                      state,
                    }) as T,
                };
                return frozenStatement;
              },
            }),
          },
          get PROFILE_DB(): D1Database {
            throw new Error("unexpected-profile-control-read");
          },
        };
        const tracked = queueMessage({ kind: "invalid-task" });
        const processing = dispatchQueue(
          queueBatch(queue, [tracked.message]),
          environment,
        );
        if (state === "unreadable") {
          await expect(processing).rejects.toBe(failure);
          expect(tracked.retries, queue).toEqual([]);
        } else {
          await processing;
          expect(tracked.retries, queue).toEqual([{ delaySeconds: 300 }]);
        }
        expect(tracked.acknowledgements(), queue).toBe(0);
      }
    }
  });

  it("rejects unknown Queues after admission without acknowledging messages", async () => {
    const logger = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const tracked = queueMessage({ kind: "invalid-task" });
    const environment = new Proxy(TELEGRAM_TEST_ENV, {
      get(target, property) {
        if (property === "PROFILE_GAMES_DB") return target.PROFILE_GAMES_DB;
        throw new Error(`unexpected-binding-access:${String(property)}`);
      },
    });
    try {
      await expect(
        dispatchQueue(
          queueBatch("unconfigured-queue", [tracked.message]),
          environment,
        ),
      ).rejects.toThrow("unsupported-queue");
      expect(tracked.acknowledgements()).toBe(0);
      expect(tracked.retries).toEqual([]);
      expect(logger).toHaveBeenCalledExactlyOnceWith(
        JSON.stringify({
          event: "worker_queue_unsupported",
          queue: "unconfigured-queue",
        }),
      );
    } finally {
      logger.mockRestore();
    }
  });

  it("fails unreadable Queue control closed", async () => {
    const tracked = queueMessage({ kind: "task" });
    const unavailable = {
      ...TELEGRAM_TEST_ENV,
      PROFILE_DB: {
        ...TELEGRAM_TEST_ENV.PROFILE_DB,
        prepare() {
          throw new Error("profile-control-unavailable");
        },
      } as unknown as D1Database,
    } as unknown as Env;
    await dispatchQueue(
      queueBatch(AUTH_RECOVERY_QUEUE_NAME, [tracked.message]),
      unavailable,
    );
    expect(tracked.acknowledgements()).toBe(0);
    expect(tracked.retries).toEqual([{ delaySeconds: 300 }]);
  });

  it("acknowledges wrong-family wager messages without forwarding them from Telegram delivery", async () => {
    const deferred: Array<{ body: unknown; options?: QueueSendOptions }> = [];
    const settlement = queueMessage({
      kind: "wager-settlement",
      inviteId: "invite-1",
      matchId: "invite-1",
      operationId: "a".repeat(64),
    });
    const unrelated = queueMessage({ kind: "invalid-telegram-task" });
    await dispatchQueue(
      queueBatch("mons-link-telegram-delivery-data1", [
        settlement.message,
        unrelated.message,
      ]),
      {
        ...withProfileControl(TELEGRAM_TEST_ENV as unknown as Env, "frozen"),
        WAGER_SETTLEMENT_QUEUE: {
          ...TELEGRAM_TEST_ENV.WAGER_SETTLEMENT_QUEUE,
          send: async (body, options) => {
            deferred.push({
              body: canonicalQueuePayloadFixture(body),
              ...(options === undefined ? {} : { options }),
            });
            return {
              metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
            };
          },
        },
      },
    );
    expect(settlement.acknowledgements()).toBe(1);
    expect(settlement.retries).toEqual([]);
    expect(deferred).toEqual([]);
    expect(unrelated.acknowledgements()).toBe(1);
    expect(unrelated.retries).toEqual([]);
  });

  it("defers only wagers with outstanding repairs when profile writes are frozen or unreadable", async () => {
    for (const control of ["frozen", "unreadable"] as const) {
      for (const status of ["completed", "stale", "repair"] as const) {
        let stateReads = 0;
        let holdReads = 0;
        const deferred: unknown[] = [];
        const environment = withProfileControl(
          TELEGRAM_TEST_ENV as unknown as Env,
          "frozen",
        );
        const base = environment.PROFILE_DB;
        const state = {
          activation_epoch: 1,
          verified_at_ms: 1,
          activated_at_ms: 1,
          invite_id: "invite-1",
          match_id: "invite-1",
          wager_json: JSON.stringify(
            wagerRecordFixture({
              settlement: {
                version: 2,
                kind: "proposals",
                state: "completed",
                operationId: (status === "stale" ? "b" : "a").repeat(64),
                fingerprint: "settlement-fingerprint",
                claimedAtMs: 1,
                completedAtMs: 2,
                releases: [
                  { uid: "host", reservationOperationIds: ["c".repeat(64)] },
                  { uid: "guest", reservationOperationIds: ["d".repeat(64)] },
                ],
              },
            }),
          ),
          resolution_marker: null,
          revision: 1,
        };
        const database: D1Database = {
          batch: base.batch.bind(base),
          dump: base.dump.bind(base),
          exec: base.exec.bind(base),
          prepare(query) {
            if (
              query.includes("profile_canonical_control") &&
              control === "unreadable"
            ) {
              throw new Error("profile-control-unavailable");
            }
            const holds = query.includes("wager_frozen_operations_canonical");
            if (!holds && !query.includes("wager_state_activation")) {
              return base.prepare(query);
            }
            const fallback = base.prepare(query);
            const statement: D1PreparedStatement = {
              all: fallback.all.bind(fallback),
              raw: fallback.raw.bind(fallback),
              run: fallback.run.bind(fallback),
              bind: () => statement,
              first: async <T>() => {
                if (holds) {
                  holdReads++;
                  return { repair: Number(status === "repair") } as T;
                }
                stateReads += 1;
                return state as T;
              },
            };
            return statement;
          },
          withSession: () => ({
            prepare: (query) => database.prepare(query),
            batch: base.batch.bind(base),
            getBookmark: () => null,
          }),
        };
        const tracked = queueMessage({
          kind: "wager-settlement",
          inviteId: "invite-1",
          matchId: "invite-1",
          operationId: "a".repeat(64),
        });
        await dispatchQueue(
          queueBatch(WAGER_SETTLEMENT_QUEUE_NAME, [tracked.message]),
          {
            ...environment,
            PROFILE_DB: database,
            WAGER_SETTLEMENT_QUEUE: {
              ...TELEGRAM_TEST_ENV.WAGER_SETTLEMENT_QUEUE,
              send: async (body) => {
                deferred.push(canonicalQueuePayloadFixture(body));
                return {
                  metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
                };
              },
            },
            get TELEGRAM_DB(): D1Database {
              throw new Error("unexpected-telegram-db");
            },
            get TELEGRAM_DELIVERY_QUEUE(): Queue {
              throw new Error("unexpected-telegram-queue");
            },
            get TELEGRAM_BOT_TOKEN(): string {
              throw new Error("unexpected-telegram-token");
            },
          },
        );
        expect(stateReads).toBeGreaterThan(0);
        expect(holdReads).toBe(status === "stale" ? 0 : 1);
        expect(deferred).toEqual(
          status === "repair" ? [tracked.message.body] : [],
        );
        expect(tracked.acknowledgements()).toBe(1);
        expect(tracked.retries).toEqual([]);
      }
    }
  });

  it("pauses profile Cron work while independent sweeps continue", async () => {
    const calls: string[] = [];
    const tasks = {
      authRecovery: async () => calls.push("authRecovery"),
      authState: async () => calls.push("authState"),
      eventProgress: async () => calls.push("eventProgress"),
      eventTransitions: async () => calls.push("eventTransitions"),
      gameSessionLocks: async () => calls.push("gameSessionLocks"),
      gameSessionReceipts: async () => calls.push("gameSessionReceipts"),
      gameSessionTransitions: async () => calls.push("gameSessionTransitions"),
      profileGameProjection: async () => calls.push("profileGameProjection"),
      telegramProjection: async () => calls.push("telegramProjection"),
    };
    await handleScheduled(
      controller,
      withProfileControl(TELEGRAM_TEST_ENV as unknown as Env, "frozen"),
      tasks,
    );
    expect(new Set(calls)).toEqual(
      new Set(["authState", "gameSessionLocks", "gameSessionReceipts"]),
    );

    calls.length = 0;
    await handleScheduled(
      controller,
      withProfileControl(TELEGRAM_TEST_ENV as unknown as Env, "active"),
      tasks,
    );
    expect(new Set(calls)).toEqual(
      new Set([
        "authRecovery",
        "authState",
        "eventProgress",
        "eventTransitions",
        "gameSessionLocks",
        "gameSessionReceipts",
        "gameSessionTransitions",
        "profileGameProjection",
        "telegramProjection",
      ]),
    );
  });

  it("expires receipts through the default scheduled cleanup with the scheduled cutoff", async () => {
    const testEnv = env as Env & { TEST_D1_MIGRATIONS: D1Migration[] };
    const db = testEnv.PROFILE_GAMES_DB;
    const scheduledTime = 7 * 24 * 60 * 60 * 1_000 + 1_000;
    const executedAtMs = scheduledTime + 60_000;
    const payload = (completedAtMs: number) =>
      JSON.stringify({
        schemaVersion: 2,
        kind: "invite-create",
        completedAtMs,
        inviteId: "invite",
        operationId: "operation",
        requesterUid: "login",
        fingerprint: "fingerprint",
        projectionRequestId: null,
        effects: { state: "enabled" },
        response: {
          ok: true,
          inviteId: "invite",
          hostId: "login",
          matchId: "invite",
        },
      });
    const receipts = [
      { key: "due", completedAtMs: 999 },
      { key: "boundary", completedAtMs: 1_000 },
      { key: "future", completedAtMs: 1_001 },
      { key: "reserved", completedAtMs: 999 },
    ];
    await applyCanonicalTestMigrations(db, testEnv.TEST_D1_MIGRATIONS);
    await db.batch([
      db.prepare(
        "UPDATE automatch_runtime_control SET backend = 'd1', state = 'active' WHERE singleton = 1",
      ),
      db.prepare(
        "UPDATE invite_source_control SET backend = 'd1', state = 'active', epoch = 1, verified_at_ms = 1, activated_at_ms = 1 WHERE singleton = 1",
      ),
      ...receipts.map(({ key, completedAtMs }) =>
        db
          .prepare(
            `INSERT INTO game_session_mutation_receipts_canonical
               (record_key, payload_json, revision, expiration_json, expiration_revision, updated_at_ms)
             VALUES (?, ?, 1, ?, 1, 1)`,
          )
          .bind(
            key,
            payload(completedAtMs),
            JSON.stringify({ schemaVersion: 1, completedAtMs }),
          ),
      ),
      db
        .prepare(
          `INSERT INTO game_session_transitions_canonical
           (transition_id, invite_id, payload_json, status, created_at_ms, updated_at_ms)
         VALUES ('pending-transition', 'invite', ?, 'pending', 1, 1)`,
        )
        .bind(
          JSON.stringify({
            version: 3,
            inviteId: "invite",
            inviteSourceEpoch: 1,
            inviteMutations: [],
            transitionId: "pending-transition",
            operationDigest: "a".repeat(64),
            resources: ["invite"],
            mutations: [],
            creations: [],
            createdAtMs: 1,
          }),
        ),
      db.prepare(
        `INSERT INTO game_session_transition_resources_canonical (resource_key, transition_id)
         VALUES ('gameplay-operation:reserved', 'pending-transition')`,
      ),
    ]);
    const clock = vi.spyOn(Date, "now").mockReturnValue(executedAtMs);
    try {
      await handleScheduled(
        { ...controller, scheduledTime },
        withProfileControl(
          { ...TELEGRAM_TEST_ENV, PROFILE_GAMES_DB: db },
          "frozen",
        ),
        {
          authState: async () => undefined,
          gameSessionLocks: async () => undefined,
        },
      );
    } finally {
      clock.mockRestore();
    }
    for (const { key, completedAtMs } of receipts) {
      const expired = key === "due" || key === "boundary";
      expect(
        await db
          .prepare(
            `SELECT payload_json, revision, expiration_json, expiration_revision, updated_at_ms
             FROM game_session_mutation_receipts_canonical WHERE record_key = ?`,
          )
          .bind(key)
          .first(),
        key,
      ).toEqual({
        payload_json: expired ? null : payload(completedAtMs),
        revision: expired ? 2 : 1,
        expiration_json: expired
          ? null
          : JSON.stringify({ schemaVersion: 1, completedAtMs }),
        expiration_revision: expired ? 2 : 1,
        updated_at_ms: expired ? executedAtMs : 1,
      });
    }
    for (const table of [
      "automatch_write_admissions",
      "invite_source_write_admissions",
    ]) {
      expect(
        await db
          .prepare(`SELECT COUNT(*) AS count FROM ${table}`)
          .first("count"),
      ).toBe(0);
    }
  });

  it("runs all scheduled work, logs each failure, and reports the first failure", async () => {
    const calls: string[] = [];
    const progressFailure = new Error("event-progress-failed");
    const transitionFailure = new Error("poison-transition");
    const logger = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    let thrown: unknown;
    try {
      await handleScheduled(
        controller,
        withProfileControl(TELEGRAM_TEST_ENV as unknown as Env, "active"),
        {
          authRecovery: async () => undefined,
          authState: async () => undefined,
          eventProgress: async () => {
            calls.push("eventProgress");
            throw progressFailure;
          },
          eventTransitions: async () => {
            calls.push("eventTransitions");
            throw transitionFailure;
          },
          gameSessionLocks: async () => undefined,
          gameSessionReceipts: async () => undefined,
          gameSessionTransitions: async () => undefined,
          profileGameProjection: async () => undefined,
          telegramProjection: async () => undefined,
        },
      );
    } catch (error) {
      thrown = error;
    } finally {
      const logs = logger.mock.calls.map(([value]) => JSON.parse(value));
      logger.mockRestore();
      expect(logs).toEqual([
        {
          event: "scheduled_task_failed",
          task: "eventProgress",
          durationMs: expect.any(Number),
          scheduledTime: controller.scheduledTime,
          code: "event-progress-failed",
          error: { name: "Error", message: "event-progress-failed" },
        },
        {
          event: "scheduled_task_failed",
          task: "eventTransitions",
          durationMs: expect.any(Number),
          scheduledTime: controller.scheduledTime,
          code: "poison-transition",
          error: { name: "Error", message: "poison-transition" },
        },
      ]);
    }
    expect(new Set(calls)).toEqual(
      new Set(["eventProgress", "eventTransitions"]),
    );
    expect(thrown).toBe(progressFailure);
  });

  it("attributes sampled recovery database work to the existing concurrent task phases", async () => {
    const migrations = env as Env & {
      TEST_D1_MIGRATIONS: D1Migration[];
      TEST_AUTH_STATE_D1_MIGRATIONS: D1Migration[];
    };
    await applyCanonicalTestMigrations(
      env.PROFILE_GAMES_DB,
      migrations.TEST_D1_MIGRATIONS,
    );
    await applyCanonicalTestMigrations(
      env.AUTH_STATE_DB,
      migrations.TEST_AUTH_STATE_D1_MIGRATIONS,
    );
    await env.PROFILE_GAMES_DB.prepare(
      "UPDATE automatch_runtime_control SET backend = 'd1', state = 'active', epoch = 1, freeze_generation = 0",
    ).run();
    const sample = vi.spyOn(Math, "random").mockReturnValue(0);
    const logger = vi
      .spyOn(console, "info")
      .mockImplementation(() => undefined);
    try {
      await handleScheduled(
        { ...controller, scheduledTime: 1_800_000_000_000 },
        withProfileControl(
          {
            ...TELEGRAM_TEST_ENV,
            AUTH_STATE_DB: env.AUTH_STATE_DB,
            PROFILE_GAMES_DB: env.PROFILE_GAMES_DB,
          },
          "active",
        ),
        {
          authRecovery: async () => undefined,
          eventProgress: async () => undefined,
          eventTransitions: async () => undefined,
          gameSessionReceipts: async () => undefined,
          gameSessionTransitions: async () => undefined,
          profileGameProjection: async () => undefined,
          telegramProjection: async () => undefined,
        },
      );
      const logs = logger.mock.calls.map(([value]) => JSON.parse(value));
      const timing = logs.filter((record) => record.event === "d1_timing");
      expect(timing).toHaveLength(1);
      expect(timing[0]).toMatchObject({
        operation: "scheduled.recovery",
        outcome: "ok",
      });
      const idleAuth = { calls: 1, metadataResults: 1, rowsWritten: 0 };
      expect(timing[0].phases.authState.d1).toMatchObject(idleAuth);
      expect(timing[0].phases.gameSessionLocks.d1.calls).toBe(1);
      expect(timing[0].phases.gameSessionLocks.d1.metadataResults).toBe(1);
      expect(timing[0].databases.AUTH_STATE_DB).toMatchObject(idleAuth);
      expect(timing[0].databases.PROFILE_GAMES_DB.calls).toBeGreaterThanOrEqual(
        2,
      );
      expect(sample).toHaveBeenCalledTimes(1);
    } finally {
      sample.mockRestore();
      logger.mockRestore();
    }
  });
});
