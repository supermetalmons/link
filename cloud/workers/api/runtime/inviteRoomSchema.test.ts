import { classic } from "./roundFixture.ts";
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { Game } from "mons-rules";
import { describe, expect, it } from "vitest";
import {
  assertLocalInviteRoomLayout,
  ensureCanonicalInviteRoomSchema,
  ensureInviteRoomSchema,
} from "../src/inviteRoomSchema.ts";
import { initializeApplicationObjectControl } from "../src/applicationObjectStorage.ts";
import { MatchWriterStore } from "../src/matchWriterStore.ts";
import { MatchStateStore } from "../src/matchStateStore.ts";
import { matchDocumentFixture } from "../test/matchRecordFixture.ts";
import { activateCanonicalApplicationFixture } from "./applicationRoomFixture.ts";
import {
  matchEventEffectsFixture,
  runInCanonicalMatchRoom,
} from "./canonicalMatchTestFixture.ts";
import {
  currentApplicationAdmission,
  runApplicationOperation,
} from "../src/applicationExecution.ts";
import { APPLICATION_ADMISSION_HEADER } from "../src/applicationRoomRpc.ts";

const VERSION_KEY = "invite-room:schema-version";
const INDEX_KEY = "invite-room:match-sync-due-index";
const LOG_VERSION_KEY = "invite-room:move-log-version";
const LAYOUT_KEY = "invite-room:timer-layout-version";
const COMPLETION_KEY = "invite-room:completion-version";
const COMPLETION_TABLE = "match_completions_canonical";
const RECOVERY_TABLE = "match_completion_recovery_canonical";

function room() {
  return env.INVITE_REACTIONS.getByName(`strict-schema-${crypto.randomUUID()}`);
}
function tables(storage: DurableObjectStorage) {
  return storage.sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY name",
    )
    .toArray()
    .map((row) => row.name);
}
function snapshot(storage: DurableObjectStorage) {
  return {
    schema: storage.sql
      .exec(
        "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY type,name",
      )
      .toArray(),
    rows: Object.fromEntries(
      tables(storage).map((name) => [
        name,
        storage.sql.exec(`SELECT * FROM "${name}"`).toArray(),
      ]),
    ),
    keys: Array.from(storage.kv.list()),
  };
}
async function bootstrap(storage: DurableObjectStorage) {
  await initializeApplicationObjectControl(storage, {
    kind: "business",
    generation: 3,
    dataEpoch: 1,
    operationId: "schema-fixture",
  });
  ensureInviteRoomSchema(storage, { fresh: true });
  const writer = new MatchWriterStore(storage);
  writer.initializeFreshLocalLayout();
  return writer;
}
function oldSchemaWithClaimedStamp(storage: DurableObjectStorage) {
  ensureCanonicalInviteRoomSchema(storage);
  storage.kv.put(VERSION_KEY, 1);
  storage.kv.put(INDEX_KEY, 1);
  storage.kv.put(LAYOUT_KEY, 2);
}

function removeCompletionLayout(storage: DurableObjectStorage) {
  storage.transactionSync(() => {
    storage.sql.exec("DROP TABLE match_completions_canonical");
    storage.sql.exec("DROP TABLE match_completion_recovery_canonical");
    storage.kv.delete(COMPLETION_KEY);
  });
}

function retainedLayout(storage: DurableObjectStorage) {
  const { rows, schema, keys } = snapshot(storage);
  for (const control of rows.timer_handoff_control ?? [])
    delete control.incarnation;
  delete rows[COMPLETION_TABLE];
  delete rows[RECOVERY_TABLE];
  return {
    rows,
    schema: schema.filter(
      (row) =>
        row.tbl_name !== COMPLETION_TABLE && row.tbl_name !== RECOVERY_TABLE,
    ),
    keys: keys.filter(([key]) => key !== COMPLETION_KEY),
  };
}

describe("strict local invite room schema", () => {
  it.each(["after-control", "after-layout"])(
    "rolls back a fresh %s bootstrap failure and retries without treating partial state as existing",
    async (stage) => {
      await activateCanonicalApplicationFixture();
      await runInDurableObject(room(), async (instance, ctx) => {
        const original: unknown = Reflect.get(instance, "initializeRuntime");
        if (typeof original !== "function")
          throw new Error("initializer-missing");
        Reflect.set(instance, "initializeRuntime", (...args: unknown[]) => {
          expect(tables(ctx.storage)).toContain("application_data_control");
          if (stage === "after-layout") Reflect.apply(original, instance, args);
          throw new Error("injected-fresh-bootstrap-failure");
        });
        await runApplicationOperation(env, "http", 1, async () => {
          const admission = currentApplicationAdmission();
          if (!admission) throw new Error("fixture-admission-missing");
          const request = () =>
            new Request("https://room.internal", {
              headers: {
                [APPLICATION_ADMISSION_HEADER]: JSON.stringify(admission),
              },
            });
          await expect(instance.fetch(request())).rejects.toThrow(
            "injected-fresh-bootstrap-failure",
          );
          expect(tables(ctx.storage)).toEqual([]);
          expect(Array.from(ctx.storage.kv.list())).toEqual([]);
          expect(await ctx.storage.getAlarm()).toBeNull();
          expect(Reflect.get(instance, "matchWriterStore")).toBeNull();
          Reflect.set(instance, "initializeRuntime", original);
          const response = await instance.fetch(request());
          expect(response.status).toBe(426);
          expect(ctx.storage.kv.get(LAYOUT_KEY)).toBe(2);
          expect(ctx.storage.kv.get("invite-room:writer-fence-version")).toBe(
            2,
          );
          assertLocalInviteRoomLayout(ctx.storage);
        });
      });
    },
  );

  it("initializes a genuinely fresh local layout with its permanent writer guards before creation", async () => {
    await runInDurableObject(room(), async (instance, ctx) => {
      expect("canonicalCleanup" in instance).toBe(false);
      expect(tables(ctx.storage)).toEqual([]);
      const writer = await bootstrap(ctx.storage);
      expect(ctx.storage.kv.get(VERSION_KEY)).toBe(1);
      expect(ctx.storage.kv.get(INDEX_KEY)).toBe(1);
      expect(ctx.storage.kv.get(LAYOUT_KEY)).toBe(2);
      expect(ctx.storage.kv.get(COMPLETION_KEY)).toBe(1);
      expect(ctx.storage.kv.get("invite-room:writer-fence-version")).toBe(2);
      expect(
        tables(ctx.storage).filter((name) => name.endsWith("_canonical")),
      ).toHaveLength(18);
      const request = {
        inviteId: "fresh-invite",
        epoch: 1,
        records: [
          {
            matchId: "fresh-invite",
            playerId: "host",
            marker: "created",
            value: matchDocumentFixture({ color: "white" }),
          },
        ],
      };
      const store = new MatchStateStore(writer.guardStorage(), {});
      await writer.runWriter({ kind: "create", request }, () =>
        store.createRecords(request),
      );
      expect(
        ctx.storage.sql
          .exec("SELECT mode FROM match_state_timer_cohorts_canonical")
          .one().mode,
      ).toBe("local");
      expect(() =>
        ctx.storage.sql.exec(
          "UPDATE match_state_revisions_canonical SET revision = revision + 1",
        ),
      ).toThrow("timer-handoff-writer-fenced");
    });
  });

  it("adds the move log to an existing fenced room without rewriting player records or advancing its revision", async () => {
    await runInDurableObject(room(), async (_, { storage }) => {
      const writer = await bootstrap(storage);
      const target = {
        inviteId: "upgrade",
        matchId: "upgrade",
        epoch: 1,
        playerId: "host",
        opponentId: "guest",
      };
      const request = {
        ...target,
        records: [target.playerId, target.opponentId].map((playerId, i) => ({
          matchId: target.matchId,
          playerId,
          marker: playerId,
          value: matchDocumentFixture(
            i === 0
              ? {
                  color: "white",
                  fen: classic.first.fen,
                  flatMovesString: classic.first.input,
                }
              : { color: "black", fen: classic.initial },
          ),
        })),
      };
      const store = new MatchStateStore(writer.guardStorage(), {});
      await writer.runWriter({ kind: "create", request }, () =>
        store.createRecords(request),
      );
      const before = store.readPair(target);
      storage.sql.exec(
        "ALTER TABLE match_state_revisions_canonical DROP COLUMN move_log; ALTER TABLE match_state_revisions_canonical DROP COLUMN turn_fen;",
      );
      storage.kv.delete(LOG_VERSION_KEY);
      const upgraded = new MatchWriterStore(storage);
      upgraded.initialize();
      const next = new MatchStateStore(upgraded.guardStorage(), {});
      expect(storage.kv.get(LOG_VERSION_KEY)).toBe(1);
      expect(next.readPair(target)).toEqual(before);
      const log = () =>
        storage.sql
          .exec(
            "SELECT revision, move_log, turn_fen FROM match_state_revisions_canonical",
          )
          .one();
      expect(log()).toEqual({ revision: 1, move_log: null, turn_fen: null });
      const move = {
        inviteId: target.inviteId,
        matchId: target.matchId,
        epoch: 1,
        playerId: target.playerId,
        opponentId: target.opponentId,
        previousFlatMovesString: classic.first.input,
        flatMovesString: classic.both,
        fen: classic.second.fen,
      };
      await upgraded.runWriter({ kind: "move", request: move }, () =>
        next.move(move),
      );
      expect(log()).toEqual({
        revision: 2,
        move_log: "KF;JE-JE;IF",
        turn_fen: classic.initial,
      });
      expect(() =>
        storage.sql.exec(
          "UPDATE match_state_revisions_canonical SET move_log = NULL",
        ),
      ).toThrow("timer-handoff-writer-fenced");
      new MatchWriterStore(storage).initialize();
      expect(log()).toEqual({
        revision: 2,
        move_log: "KF;JE-JE;IF",
        turn_fen: classic.initial,
      });
    });
  });

  it.each([
    "missing version",
    "future version",
    "missing log",
    "missing checkpoint",
  ])("rejects a partial move layout without repair (%s)", async (change) => {
    await runInDurableObject(room(), async (_, { storage }) => {
      await bootstrap(storage);
      if (change === "missing version") storage.kv.delete(LOG_VERSION_KEY);
      if (change === "future version") storage.kv.put(LOG_VERSION_KEY, 2);
      if (change === "missing log")
        storage.sql.exec(
          "ALTER TABLE match_state_revisions_canonical DROP COLUMN move_log",
        );
      if (change === "missing checkpoint")
        storage.sql.exec(
          "ALTER TABLE match_state_revisions_canonical DROP COLUMN turn_fen",
        );
      const before = snapshot(storage);
      expect(() => new MatchWriterStore(storage).initialize()).toThrow(
        "invite-room-move-log-layout-unavailable",
      );
      expect(snapshot(storage)).toEqual(before);
    });
  });

  it("keeps verified canonical data, cold evidence, KV and alarms unchanged on existing-room validation", async () => {
    await runInDurableObject(room(), async (_instance, ctx) => {
      await bootstrap(ctx.storage);
      ctx.storage.sql.exec(
        "CREATE TABLE match_state_records(id TEXT PRIMARY KEY, value TEXT); INSERT INTO match_state_records VALUES ('old','immutable source')",
      );
      ctx.storage.kv.put("retained-key", { source: true });
      const alarm = Date.now() + 120_000;
      await ctx.storage.setAlarm(alarm);
      const before = snapshot(ctx.storage);
      ensureInviteRoomSchema(ctx.storage);
      assertLocalInviteRoomLayout(ctx.storage);
      expect(snapshot(ctx.storage)).toEqual(before);
      expect(await ctx.storage.getAlarm()).toBe(alarm);
    });
  });

  it("rejects unverified existing storage without creating canonical tables or a layout stamp", async () => {
    await runInDurableObject(room(), (_instance, ctx) => {
      ctx.storage.sql.exec(
        "CREATE TABLE old_records(id TEXT PRIMARY KEY, value TEXT); INSERT INTO old_records VALUES ('saved','evidence')",
      );
      ctx.storage.kv.put("legacy", { retained: true });
      const before = snapshot(ctx.storage);
      expect(() => ensureInviteRoomSchema(ctx.storage)).toThrow(
        "invite-room-timer-layout-unverified",
      );
      expect(snapshot(ctx.storage)).toEqual(before);
    });
  });

  it("rejects a missing canonical table instead of recreating an empty replacement", async () => {
    await runInDurableObject(room(), async (_instance, ctx) => {
      await bootstrap(ctx.storage);
      ctx.storage.sql.exec("DROP TABLE match_state_timer_starts_canonical");
      const before = snapshot(ctx.storage);
      expect(() => ensureInviteRoomSchema(ctx.storage)).toThrow(
        "invite-room-canonical-schema-incomplete",
      );
      expect(snapshot(ctx.storage)).toEqual(before);
    });
  });

  it("rejects an old D1 cohort even if a corrupt or forged layout stamp exists", async () => {
    await runInDurableObject(room(), (_instance, ctx) => {
      oldSchemaWithClaimedStamp(ctx.storage);
      ctx.storage.sql.exec(
        "INSERT INTO match_state_timer_cohorts_canonical VALUES ('old-match','d1',1)",
      );
      const before = snapshot(ctx.storage);
      expect(() => ensureInviteRoomSchema(ctx.storage)).toThrow(
        "invite-room-timer-layout-invalid",
      );
      expect(snapshot(ctx.storage)).toEqual(before);
    });
  });

  it("rejects local markers whose cohort is missing without moving or deleting them", async () => {
    await runInDurableObject(room(), (_instance, ctx) => {
      oldSchemaWithClaimedStamp(ctx.storage);
      ctx.storage.sql.exec(
        "INSERT INTO match_state_timer_starts_canonical VALUES ('match','host','guest',100,1,10)",
      );
      const before = snapshot(ctx.storage);
      expect(() => ensureInviteRoomSchema(ctx.storage)).toThrow(
        "invite-room-timer-layout-invalid",
      );
      expect(snapshot(ctx.storage)).toEqual(before);
    });
  });

  it("requires retained schema metadata on existing rooms instead of repairing it silently", async () => {
    await runInDurableObject(room(), async (_instance, ctx) => {
      await bootstrap(ctx.storage);
      ctx.storage.kv.delete(INDEX_KEY);
      const before = snapshot(ctx.storage);
      expect(() => ensureInviteRoomSchema(ctx.storage)).toThrow(
        "invite-room-schema-metadata-missing",
      );
      expect(snapshot(ctx.storage)).toEqual(before);
    });
  });

  it.each([VERSION_KEY, INDEX_KEY])(
    "rejects unsupported %s metadata without writes",
    async (key) => {
      await runInDurableObject(room(), async (_instance, ctx) => {
        await bootstrap(ctx.storage);
        ctx.storage.kv.put(key, 3);
        const before = snapshot(ctx.storage);
        expect(() => ensureInviteRoomSchema(ctx.storage)).toThrow(
          "unsupported",
        );
        expect(snapshot(ctx.storage)).toEqual(before);
      });
    },
  );
});

describe("durable match completion layout", () => {
  it("upgrades a verified room on cold open, retaining its receipts, data and earlier alarm", async () => {
    const stub = room();
    const inviteId = stub.id.name!;
    const alarm = Date.now() + 120_000;
    const fen = new Game().toFen();
    const request = matchEventEffectsFixture({
      inviteId,
      epoch: 1,
      operationId: "existing-event-start",
      creations: ["host", "guest"].map((playerId, index) => ({
        matchId: inviteId,
        playerId,
        marker: `created-${playerId}`,
        value: matchDocumentFixture({
          color: index === 0 ? "white" : "black",
          fen,
        }),
      })),
    });
    const before = await runInDurableObject(
      stub,
      async (_instance, { storage }) => {
        const writer = await bootstrap(storage);
        const store = new MatchStateStore(writer.guardStorage(), {});
        await writer.runWriter({ kind: "event-effects", request }, () =>
          store.applyEventEffects(request),
        );
        removeCompletionLayout(storage);
        await storage.setAlarm(alarm);
        const previous = retainedLayout(storage);
        expect(previous.rows.match_state_event_receipts_canonical).toHaveLength(
          1,
        );
        expect(previous.rows.timer_handoff_writer_outcomes).toHaveLength(1);
        return previous;
      },
    );
    await evictDurableObject(stub);
    const completion = await runInCanonicalMatchRoom(
      stub,
      async (instance, { storage }) => {
        expect(storage.kv.get(COMPLETION_KEY)).toBe(1);
        expect(retainedLayout(storage)).toEqual(before);
        expect(await storage.getAlarm()).toBe(alarm);
        expect(
          storage.sql
            .exec("SELECT * FROM match_completions_canonical")
            .toArray(),
        ).toEqual([]);

        const writer: unknown = Reflect.get(instance, "matchWriterStore");
        if (!(writer instanceof MatchWriterStore))
          throw new Error("missing-writer");
        const store = new MatchStateStore(writer.guardStorage(), {
          now: () => alarm + 1,
        });
        const surrender = {
          inviteId,
          matchId: inviteId,
          playerId: "host",
          epoch: 1,
        };
        await writer.runWriter({ kind: "surrender", request: surrender }, () =>
          store.surrender(surrender),
        );
        expect(await storage.getAlarm()).toBe(alarm);
        const saved = storage.sql
          .exec("SELECT * FROM match_completions_canonical")
          .one();
        expect(saved).toMatchObject({
          winner_uid: "guest",
          loser_uid: "host",
          next_at_ms: alarm + 1,
        });
        return saved;
      },
    );
    await evictDurableObject(stub);
    await runInCanonicalMatchRoom(stub, async (_instance, { storage }) => {
      expect(
        storage.sql.exec("SELECT * FROM match_completions_canonical").one(),
      ).toEqual(completion);
      expect(await storage.getAlarm()).toBe(alarm);
      await storage.deleteAlarm();
    });
  });

  it.each([
    [
      "UPDATE application_data_control SET phase='closing', migration_id='test'",
      "timer-handoff-application-not-active",
    ],
    [
      "UPDATE timer_handoff_control SET phase='draining'",
      "invite-writer-layout-unavailable",
    ],
    [
      "DROP TABLE match_state_timer_starts_canonical",
      "invite-room-canonical-schema-incomplete",
    ],
  ])("does not install a completion layout after %s", async (sql, error) => {
    await runInDurableObject(room(), async (_instance, { storage }) => {
      await bootstrap(storage);
      removeCompletionLayout(storage);
      storage.sql.exec(sql);
      const before = snapshot(storage);
      expect(() => new MatchWriterStore(storage).initialize()).toThrow(error);
      expect(snapshot(storage)).toEqual(before);
    });
  });

  it("requires both active application control and an admitted writer for completion records", async () => {
    await runInDurableObject(room(), async (_instance, { storage, id }) => {
      await bootstrap(storage);
      removeCompletionLayout(storage);
      const writer = new MatchWriterStore(storage);
      writer.initialize();
      const receipt = {
        inviteId: "invite",
        matchId: "invite",
        epoch: 1,
        revision: 2,
        winnerUid: "host",
        loserUid: "guest",
        completedAtMs: 3,
      };
      const mutation = {
        kind: "alarm",
        request: { objectId: id.toString() },
      } as const;
      const store = new MatchStateStore(writer.guardStorage(), {});
      const record = () => store.completions.record(receipt);
      expect(() =>
        new MatchStateStore(storage, {}).completions.record(receipt),
      ).toThrow("timer-handoff-writer-fenced");
      expect(record).toThrow("timer-handoff-writer-missing");
      await writer.runWriter(mutation, record);
      for (const sql of [
        "UPDATE match_completions_canonical SET attempts = 1",
        "DELETE FROM match_completions_canonical",
      ])
        expect(() => storage.sql.exec(sql)).toThrow(
          "timer-handoff-writer-fenced",
        );
      await expect(
        writer.runWriter(mutation, () =>
          writer
            .guardStorage()
            .sql.exec(
              "UPDATE match_completions_canonical SET winner_uid = 'replacement'",
            ),
        ),
      ).rejects.toThrow("match-completion-immutable");
      storage.sql.exec(
        "UPDATE application_data_control SET phase='closing', migration_id='test'",
      );
      await expect(writer.runWriter(mutation, record)).rejects.toThrow(
        "timer-handoff-application-not-active",
      );
      expect(
        storage.sql.exec("SELECT * FROM match_completions_canonical").one(),
      ).toMatchObject({ winner_uid: "host", attempts: 0 });
    });
  });

  it.each([
    "missing version",
    "unsupported version",
    "DROP TABLE match_completions_canonical",
    "ALTER TABLE match_completions_canonical ADD COLUMN unexpected TEXT",
    "DROP INDEX match_completions_due",
    "DROP INDEX match_rating_active",
    "DROP INDEX match_rating_waiting",
    "DROP INDEX match_recovery_due",
    "DROP TABLE match_completion_recovery_canonical",
    "DROP TRIGGER match_completion_recovery_canonical_timer_handoff_insert",
    "DROP TRIGGER match_completion_identity_immutable",
    "DROP TRIGGER match_completion_identity_immutable; CREATE TRIGGER match_completion_identity_immutable BEFORE UPDATE ON match_completions_canonical BEGIN SELECT 1; END",
    "DROP TRIGGER match_completions_canonical_timer_handoff_update",
  ])(
    "rejects an inconsistent completion layout without repair (%s)",
    async (change) => {
      await runInDurableObject(room(), async (_instance, { storage }) => {
        await bootstrap(storage);
        if (change === "missing version") storage.kv.delete(COMPLETION_KEY);
        else if (change === "unsupported version")
          storage.kv.put(COMPLETION_KEY, 2);
        else storage.sql.exec(change);
        const before = snapshot(storage);
        expect(() => new MatchWriterStore(storage).initialize()).toThrow(
          "invite-room-completion-layout-unavailable",
        );
        expect(snapshot(storage)).toEqual(before);
      });
    },
  );
});
