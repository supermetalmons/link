import { classic } from "./roundFixture.ts";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import {
  initializeApplicationObjectControl,
  fenceApplicationObjectStorage,
} from "../src/applicationObjectStorage.ts";
import { applicationWriteFenceSql } from "../src/applicationDataControl.ts";
import { ensureInviteRoomSchema } from "../src/inviteRoomSchema.ts";
import { MatchStateStore } from "../src/matchStateStore.ts";
import { MatchWriterStore } from "../src/matchWriterStore.ts";
import { sha256Hex } from "../src/canonicalJson.ts";
import { matchWriterJson } from "../src/matchWriterRecords.ts";
import { matchDocumentFixture } from "../test/matchRecordFixture.ts";

const now = 2_000_000_000_000;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(
  work: (f: {
    raw: DurableObjectStorage;
    business: DurableObjectStorage;
    writer: MatchWriterStore;
    store: MatchStateStore;
    objectId: string;
    input: {
      inviteId: string;
      matchId: string;
      playerId: string;
      opponentId: string;
      epoch: number;
    };
    setTime: (value: number) => void;
  }) => Promise<void>,
  seedMatch = true,
) {
  const inviteId = `writer-${crypto.randomUUID()}`;
  await runInDurableObject(
    env.INVITE_REACTIONS.getByName(inviteId),
    async (_instance, ctx) => {
      await initializeApplicationObjectControl(ctx.storage, {
        kind: "business",
        generation: 3,
        dataEpoch: 1,
        operationId: "writer-fixture",
      });
      ensureInviteRoomSchema(ctx.storage, { fresh: true });
      const business = fenceApplicationObjectStorage(ctx.storage, () => ({
        kind: "business",
        generation: 3,
        dataEpoch: 1,
        operationId: "writer-business",
      }));
      const objectId = ctx.id.toString();
      const writer = new MatchWriterStore(ctx.storage, business);
      writer.initializeFreshLocalLayout();
      for (const table of [
        "match_state_records_canonical",
        "match_state_timer_starts_canonical",
      ])
        ctx.storage.sql.exec(applicationWriteFenceSql(table));
      let clock = now;
      const store = new MatchStateStore(writer.guardStorage(), {
        now: () => clock,
        assertTimerWriter: () => writer.assertWriter(),
        writeMove: (write) => writer.writeMove(write),
        recordTimerWriterOutcome: (result) =>
          writer.recordCommittedOutcome(result),
        resolveGame: () => ({
          activeColor: "black",
          historyValid: true,
          turnNumber: 7,
          winner: undefined,
        }),
      });
      const input = {
        inviteId,
        matchId: inviteId,
        playerId: "host-login",
        opponentId: "guest-login",
        epoch: 1,
      };
      const request = {
        inviteId,
        epoch: 1,
        records: [input.playerId, input.opponentId].map((playerId, index) => ({
          matchId: inviteId,
          playerId,
          marker: `${playerId}-created`,
          value: matchDocumentFixture({
            color: index === 0 ? "white" : "black",
            fen: classic.initial,
          }),
        })),
      };
      if (seedMatch)
        await writer.runWriter({ kind: "create", request }, () =>
          store.createRecords(request),
        );
      await work({
        raw: ctx.storage,
        business,
        writer,
        store,
        objectId,
        input,
        setTime: (value) => {
          clock = value;
        },
      });
    },
  );
}

function localState(storage: DurableObjectStorage) {
  return Object.fromEntries(
    [
      "records",
      "revisions",
      "claims",
      "timer_cohorts",
      "timer_starts",
      "effects",
    ].map((name) => [
      name,
      storage.sql.exec(`SELECT * FROM match_state_${name}_canonical`).toArray(),
    ]),
  );
}

function pendingWriters(storage: DurableObjectStorage) {
  return storage.sql
    .exec<{
      writerId: string;
      incarnation: string;
      controlIncarnation: string;
      outcome: string;
    }>(
      "SELECT w.writer_id AS writerId, w.incarnation, c.incarnation AS controlIncarnation, COALESCE(o.status, 'unknown') AS outcome FROM timer_handoff_writers w JOIN timer_handoff_control c ON c.singleton = 1 LEFT JOIN timer_handoff_writer_outcomes o ON o.writer_id = w.writer_id ORDER BY w.writer_id",
    )
    .toArray()
    .map((row) => ({
      ...row,
      currentIncarnation: row.incarnation === row.controlIncarnation,
    }));
}

describe("permanent strict-local writer fence", () => {
  it("rejects an alarm that changed application generation before opening the effect writer", async () => {
    await fixture(async ({ writer, raw, objectId }) => {
      const fence = writer.assertOpen();
      raw.sql.exec(
        "UPDATE application_data_control SET generation = generation + 1",
      );
      const deliver = vi.fn();
      await expect(
        writer.runWriter(
          { kind: "alarm", request: { objectId } },
          deliver,
          fence,
        ),
      ).rejects.toThrow("timer-handoff-writer-fenced");
      expect(deliver).not.toHaveBeenCalled();
      expect(pendingWriters(raw)).toEqual([]);
    }, false);
  });

  it("checks every move write with one query per assertion and reads the outcome once per phase", async () => {
    await fixture(async ({ input, writer, raw, store }) => {
      const request = {
        inviteId: input.inviteId,
        matchId: input.matchId,
        epoch: input.epoch,
        playerId: input.playerId,
        opponentId: input.opponentId,
        previousFlatMovesString: "",
        flatMovesString: classic.first.input,
        fen: classic.first.fen,
      };
      const exec = vi.spyOn(raw.sql, "exec");
      const check = vi.spyOn(writer, "assertWriter");
      try {
        const result = await writer.runWriter({ kind: "move", request }, () =>
          store.move(request),
        );
        expect(result.outcome).toBe("applied");
        expect(check).toHaveBeenCalledTimes(7);
        const queries = exec.mock.calls.map(([sql]) => sql);
        expect(queries.length).toBeLessThanOrEqual(28);
        const cursors = exec.mock.results.map(({ value }) => value);
        expect(
          cursors.reduce((total, cursor) => total + cursor.rowsWritten, 0),
        ).toBeLessThanOrEqual(10);
        expect(
          cursors.reduce((total, cursor) => total + cursor.rowsRead, 0),
        ).toBeLessThanOrEqual(56);
        expect(
          queries.filter((query) =>
            query.startsWith("INSERT INTO timer_handoff_write_context"),
          ),
        ).toHaveLength(1);
        expect(
          queries.filter((query) =>
            query.startsWith("DELETE FROM timer_handoff_write_context"),
          ),
        ).toHaveLength(1);
        expect(
          queries.filter((sql) =>
            sql.includes("FROM timer_handoff_writer_outcomes"),
          ),
        ).toHaveLength(2);
        const checks = queries.filter((sql) =>
          /^SELECT.*\btimer_handoff_writers\b/s.test(sql),
        );
        expect(checks).toHaveLength(7);
        for (const sql of checks) {
          expect(sql).toContain("application_data_control");
          expect(sql).toContain("timer_handoff_control");
        }
      } finally {
        check.mockRestore();
        exec.mockRestore();
      }
    });
  });

  it.each([
    [
      "UPDATE timer_handoff_control SET revision = revision + 1",
      "timer-handoff-writer-fenced",
    ],
    [
      "UPDATE application_data_control SET generation = generation + 1",
      "application-data-unavailable",
    ],
    [
      "UPDATE match_state_revisions_canonical SET revision = revision + 1",
      "match-state-revision-changed",
    ],
  ])(
    "rolls back the entire move if state changes between the record and log (%s)",
    async (sql, error) => {
      await fixture(async ({ input, raw, writer, store }) => {
        const request = {
          inviteId: input.inviteId,
          matchId: input.matchId,
          epoch: input.epoch,
          playerId: input.playerId,
          opponentId: input.opponentId,
          previousFlatMovesString: "",
          flatMovesString: classic.first.input,
          fen: classic.first.fen,
        };
        const publish = vi.fn();
        const commit = () =>
          writer.runWriter({ kind: "move", request }, () =>
            store.move(request, publish),
          );
        raw.sql.exec(
          `CREATE TRIGGER interrupt_move AFTER UPDATE OF value_json ON match_state_records_canonical BEGIN ${sql}; END;`,
        );
        const before = localState(raw);
        await expect(commit()).rejects.toThrow(error);
        expect(localState(raw)).toEqual(before);
        expect(publish).not.toHaveBeenCalled();
        expect(pendingWriters(raw)).toEqual([]);
        for (const table of [
          "application_write_context",
          "timer_handoff_write_context",
        ])
          expect(raw.sql.exec(`SELECT * FROM ${table}`).toArray()).toEqual([]);
        raw.sql.exec("DROP TRIGGER interrupt_move");
        expect((await commit()).outcome).toBe("applied");
        expect(publish).toHaveBeenCalledOnce();
        expect(store.readPair(input).playerMatch?.fen).toBe(classic.first.fen);
      });
    },
  );

  it.each([
    [
      "UPDATE application_data_control SET phase = 'closing', migration_id = 'maintenance'",
      "timer-handoff-application-not-active",
    ],
    [
      "UPDATE application_data_control SET data_epoch = 0",
      "timer-handoff-application-not-active",
    ],
    [
      "UPDATE application_data_control SET generation = 9007199254740992",
      "timer-handoff-application-not-active",
    ],
    [
      "DELETE FROM application_data_control",
      "timer-handoff-application-not-active",
    ],
    [
      "UPDATE timer_handoff_control SET phase = 'draining'",
      "timer-handoff-writer-fenced",
    ],
    [
      "UPDATE timer_handoff_control SET revision = revision + 1",
      "timer-handoff-writer-fenced",
    ],
    [
      "UPDATE timer_handoff_writers SET revision = revision + 1",
      "timer-handoff-writer-fenced",
    ],
    [
      "UPDATE timer_handoff_writers SET incarnation = 'other'",
      "timer-handoff-writer-fenced",
    ],
    [
      "UPDATE timer_handoff_control SET revision = revision + 1; UPDATE timer_handoff_writers SET revision = revision + 1",
      "timer-handoff-writer-fenced",
    ],
    [
      "UPDATE timer_handoff_control SET incarnation = 'other'; UPDATE timer_handoff_writers SET incarnation = 'other'",
      "timer-handoff-writer-fenced",
    ],
    ["DELETE FROM timer_handoff_writers", "timer-handoff-writer-fenced"],
  ] as const)("rejects a writer after %s", async (sql, message) => {
    await fixture(async ({ raw, writer, objectId }) => {
      const before = localState(raw);
      await expect(
        writer.runWriter({ kind: "alarm", request: { objectId } }, async () => {
          await Promise.resolve();
          raw.sql.exec(sql);
          writer
            .guardStorage()
            .sql.exec(
              "UPDATE match_state_revisions_canonical SET revision = revision + 1",
            );
        }),
      ).rejects.toMatchObject({ status: 503, message });
      expect(localState(raw)).toEqual(before);
    });
  });

  it("accepts matching commits and retains the first outcome after a conflict", async () => {
    await fixture(async ({ raw, writer, objectId }) => {
      const result = { ok: true, revision: 1 };
      await expect(
        writer.runWriter({ kind: "alarm", request: { objectId } }, () => {
          writer.recordCommittedOutcome(result);
          expect(() =>
            writer.recordCommittedOutcome({ revision: 1, ok: true }),
          ).not.toThrow();
          writer.recordCommittedOutcome({ ...result, revision: 2 });
        }),
      ).rejects.toMatchObject({
        status: 409,
        message: "timer-handoff-writer-outcome-conflict",
      });
      expect(
        raw.sql
          .exec(
            "SELECT status, result_json FROM timer_handoff_writer_outcomes WHERE mutation_id LIKE 'alarm:%'",
          )
          .one(),
      ).toEqual({ status: "committed", result_json: matchWriterJson(result) });
    });
  });

  it("records a failed outcome when a committed result rolls back", async () => {
    await fixture(async ({ raw, writer, objectId }) => {
      await expect(
        writer.runWriter({ kind: "alarm", request: { objectId } }, () => {
          raw.transactionSync(() => {
            writer.recordCommittedOutcome({ ok: true });
            throw new Error("rollback");
          });
        }),
      ).rejects.toThrow("rollback");
      expect(
        raw.sql
          .exec(
            "SELECT status, business_outcome FROM timer_handoff_writer_outcomes WHERE mutation_id LIKE 'alarm:%'",
          )
          .one(),
      ).toEqual({ status: "failed", business_outcome: "unknown" });
    });
  });

  it.each([0, 1, 64])(
    "reads revision evidence for %i captured alarm matches in at most one query",
    async (count) => {
      await fixture(async ({ writer, raw, objectId, input }) => {
        const sql = writer.guardStorage().sql;
        const add = (id: string, revision?: number) => {
          sql.exec(
            "INSERT INTO match_state_timer_cohorts_canonical VALUES (?, 'local', 1)",
            id,
          );
          if (revision !== undefined)
            sql.exec(
              "INSERT INTO match_state_revisions_canonical(match_id,revision) VALUES (?, ?)",
              id,
              revision,
            );
        };
        const samples = [input.matchId, "\u{10000}", "\uE000", "missing"];
        const ids = Array.from(
          { length: count },
          (_, index) => samples[index] ?? `match-${index}`,
        );
        if (count > 1) {
          await writer.runWriter(
            { kind: "start-timer", request: input },
            () => {
              for (const [index, id] of ids.slice(1).entries())
                add(id, id === "missing" ? undefined : index + 1);
            },
          );
        }
        const exec = vi.spyOn(raw.sql, "exec");
        try {
          await writer.runWriter(
            { kind: "alarm", request: { objectId } },
            async () => {
              await Promise.resolve();
              sql.exec(
                "UPDATE match_state_revisions_canonical SET revision = revision + 1",
              );
              add("late", 99);
            },
          );
          const queries = exec.mock.calls.filter(([query]) =>
            /^SELECT.*match_state_revisions_canonical/s.test(query),
          );
          expect(queries).toHaveLength(count ? 1 : 0);
        } finally {
          exec.mockRestore();
        }
        const source = raw.sql
          .exec(
            "SELECT invite_id, active_epoch, import_id, digest FROM match_state_source_canonical WHERE singleton = 1",
          )
          .toArray();
        const revisions = ids
          .sort()
          .flatMap((id) =>
            raw.sql
              .exec(
                "SELECT match_id, revision FROM match_state_revisions_canonical WHERE match_id = ?",
                id,
              )
              .toArray(),
          );
        expect(
          raw.sql
            .exec(
              "SELECT evidence_json FROM timer_handoff_writer_outcomes WHERE mutation_id LIKE 'alarm:%'",
            )
            .one().evidence_json,
        ).toBe(matchWriterJson({ source, revisions }));
      }, count > 0);
    },
  );

  it("records a typed committed mutation and preserves local data across incarnation replacement", async () => {
    await fixture(async (f) => {
      await f.writer.runWriter({ kind: "start-timer", request: f.input }, () =>
        f.store.startTimer(f.input),
      );
      const before = localState(f.raw);
      const replacement = new MatchWriterStore(f.raw, f.business);
      replacement.initialize();
      expect(localState(f.raw)).toEqual(before);
      expect(f.raw.kv.get("invite-room:timer-layout-version")).toBe(2);
      expect(f.raw.kv.get("invite-room:writer-fence-version")).toBe(2);
      expect(
        f.raw.sql
          .exec(
            "SELECT status,input_digest,result_json FROM timer_handoff_writer_outcomes WHERE mutation_id LIKE 'start-timer:%'",
          )
          .toArray(),
      ).toEqual([
        expect.objectContaining({
          status: "committed",
          input_digest: expect.stringMatching(/^[a-f0-9]{64}$/),
        }),
      ]);
      expect(
        f.raw.sql.exec("SELECT * FROM application_write_context").toArray(),
      ).toEqual([]);
      expect(
        f.raw.sql.exec("SELECT * FROM timer_handoff_write_context").toArray(),
      ).toEqual([]);
    });
  });

  it("rejects a detached completed writer and uninstrumented SQL", async () => {
    await fixture(async (f) => {
      const release = deferred<void>();
      let late: Promise<unknown> | undefined;
      await f.writer.runWriter(
        { kind: "start-timer", request: f.input },
        () => {
          late = release.promise.then(() =>
            f.writer
              .guardStorage()
              .sql.exec(
                "UPDATE match_state_revisions_canonical SET revision = revision + 1",
              ),
          );
        },
      );
      const before = localState(f.raw);
      release.resolve();
      await expect(late).rejects.toThrow("timer-handoff-writer-fenced");
      expect(() =>
        f.raw.sql.exec(
          "UPDATE match_state_revisions_canonical SET revision = revision + 1",
        ),
      ).toThrow("timer-handoff-writer-fenced");
      expect(localState(f.raw)).toEqual(before);
    });
  });

  it("retains an interrupted committed outcome and rejects its late old-incarnation write", async () => {
    await fixture(async (f) => {
      const committed = deferred<void>(),
        release = deferred<void>();
      const operation = f.writer.runWriter(
        { kind: "start-timer", request: f.input },
        async () => {
          const result = await f.store.startTimer(f.input);
          committed.resolve();
          await release.promise;
          f.writer
            .guardStorage()
            .sql.exec(
              "UPDATE match_state_revisions_canonical SET revision = revision + 1",
            );
          return result;
        },
      );
      await committed.promise;
      const original = pendingWriters(f.raw)[0]!;
      expect(original.currentIncarnation).toBe(true);
      expect(original.outcome).toBe("committed");
      const replacement = new MatchWriterStore(f.raw, f.business);
      replacement.initialize();
      const before = localState(f.raw);
      const retained = pendingWriters(f.raw)[0]!;
      expect(retained.writerId).toBe(original.writerId);
      expect(retained.currentIncarnation).toBe(false);
      release.resolve();
      await expect(operation).rejects.toThrow("timer-handoff-writer-fenced");
      expect(localState(f.raw)).toEqual(before);
      expect(
        f.raw.sql
          .exec(
            "SELECT status FROM timer_handoff_writer_outcomes WHERE writer_id = ?",
            original.writerId,
          )
          .one().status,
      ).toBe("committed");
      expect(() =>
        f.raw.sql.exec(
          "DELETE FROM timer_handoff_writer_outcomes WHERE writer_id = ?",
          original.writerId,
        ),
      ).toThrow("timer-writer-outcome-immutable");
    });
  });

  it("does not clear an unknown writer merely because its incarnation is obsolete", async () => {
    await fixture(async (f) => {
      const entered = deferred<void>(),
        release = deferred<void>();
      const operation = f.writer.runWriter(
        { kind: "start-timer", request: f.input },
        async () => {
          entered.resolve();
          await release.promise;
          f.writer.assertWriter();
        },
      );
      await entered.promise;
      const replacement = new MatchWriterStore(f.raw, f.business);
      replacement.initialize();
      const original = pendingWriters(f.raw);
      expect(original).toHaveLength(1);
      expect(original[0]?.outcome).toBe("unknown");
      expect(pendingWriters(f.raw)).toEqual(original);
      expect("inspect" in new MatchWriterStore(f.raw)).toBe(false);
      expect(pendingWriters(f.raw)).toEqual(original);
      release.resolve();
      await expect(operation).rejects.toThrow("timer-handoff-writer-fenced");
      expect(pendingWriters(f.raw)).toEqual([]);
    });
  });

  it("rejects an unverified existing layout before changing incarnation or data", async () => {
    await fixture(async (f) => {
      f.raw.kv.delete("invite-room:timer-layout-version");
      const before = f.raw.sql
        .exec("SELECT * FROM timer_handoff_control")
        .toArray();
      expect(() => new MatchWriterStore(f.raw).initialize()).toThrow(
        "invite-room-timer-layout-unverified",
      );
      expect(
        f.raw.sql.exec("SELECT * FROM timer_handoff_control").toArray(),
      ).toEqual(before);
    });
  });

  it("never reopens a leftover closed gate during strict boot", async () => {
    await fixture(async (f) => {
      f.raw.sql.exec("UPDATE timer_handoff_control SET phase = 'copied'");
      const before = f.raw.sql
        .exec("SELECT * FROM timer_handoff_control")
        .toArray();
      expect(() => new MatchWriterStore(f.raw).initialize()).toThrow(
        "invite-writer-layout-unavailable",
      );
      expect(
        f.raw.sql.exec("SELECT * FROM timer_handoff_control").toArray(),
      ).toEqual(before);
    });
  });

  it("has no copy-context write bypass and forbids returning a cohort to D1", async () => {
    await fixture(async (f) => {
      const control = f.raw.sql
        .exec<{ revision: number; incarnation: string }>(
          "SELECT revision,incarnation FROM timer_handoff_control",
        )
        .one();
      f.raw.sql.exec(
        "INSERT INTO timer_handoff_write_context(singleton,revision,incarnation,handoff_id,mode) VALUES(1,?,?,'obsolete','copy')",
        control.revision,
        control.incarnation,
      );
      expect(() =>
        f.raw.sql.exec(
          "UPDATE match_state_revisions_canonical SET revision = revision + 1",
        ),
      ).toThrow("timer-handoff-writer-fenced");
      f.raw.sql.exec("DELETE FROM timer_handoff_write_context");
      await expect(
        f.writer.runWriter({ kind: "start-timer", request: f.input }, () =>
          f.writer
            .guardStorage()
            .sql.exec(
              "UPDATE match_state_timer_cohorts_canonical SET mode = 'd1'",
            ),
        ),
      ).rejects.toThrow("match-timer-storage-local-required");
      expect(
        f.raw.sql
          .exec("SELECT mode FROM match_state_timer_cohorts_canonical")
          .one().mode,
      ).toBe("local");
    });
  });

  it("preserves historical layout evidence without exposing handoff mutations", async () => {
    await fixture(async (f) => {
      const payload = {
        schemaVersion: 1 as const,
        cleanupId: "historical-cleanup",
        handoffId: crypto.randomUUID(),
        objectId: f.objectId,
        kind: "empty-local-layout" as const,
        revision: 1,
        routingDigest: "a".repeat(64),
      };
      const proof = {
        ...payload,
        receiptDigest: await sha256Hex(matchWriterJson(payload)),
      };
      f.raw.sql.exec(
        "UPDATE timer_handoff_control SET revision = 1, handoff_id = ?, empty_seal_json = ?",
        payload.handoffId,
        JSON.stringify(proof),
      );
      const cleanupReceipt = {
        schemaVersion: 1,
        cleanupId: payload.cleanupId,
        objectId: f.objectId,
        schemaDigest: "b".repeat(64),
        sourceDigest: "c".repeat(64),
        removedTables: ["match_state_records", "match_state_timer_starts"],
        timerLayoutVersion: 2,
      };
      f.raw.sql.exec(
        "CREATE TABLE canonical_cleanup_receipts(singleton INTEGER PRIMARY KEY CHECK(singleton=1),receipt_json TEXT NOT NULL CHECK(json_valid(receipt_json))) STRICT",
      );
      const cleanupJson = JSON.stringify(cleanupReceipt);
      f.raw.sql.exec(
        "INSERT INTO canonical_cleanup_receipts(singleton,receipt_json) VALUES(1,?)",
        cleanupJson,
      );
      f.raw.sql.exec(
        "CREATE TRIGGER canonical_cleanup_receipt_no_delete BEFORE DELETE ON canonical_cleanup_receipts BEGIN SELECT RAISE(ABORT,'canonical-cleanup-receipt-immutable'); END;",
      );
      const replacement = new MatchWriterStore(f.raw, f.business);
      replacement.initialize();
      expect(
        f.raw.sql
          .exec(
            "SELECT empty_seal_json,copy_receipt_json,acknowledgement_json FROM timer_handoff_control",
          )
          .one(),
      ).toEqual({
        empty_seal_json: JSON.stringify(proof),
        copy_receipt_json: null,
        acknowledgement_json: null,
      });
      expect(
        f.raw.sql
          .exec("SELECT receipt_json FROM canonical_cleanup_receipts")
          .one().receipt_json,
      ).toBe(cleanupJson);
      expect(() =>
        f.raw.sql.exec("DELETE FROM canonical_cleanup_receipts"),
      ).toThrow("canonical-cleanup-receipt-immutable");
      expect(
        f.raw.sql
          .exec(
            "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('match_state_records', 'match_state_timer_starts')",
          )
          .toArray(),
      ).toEqual([]);
      for (const method of ["inspect", "begin", "copy", "finish", "sealEmpty"])
        expect(method in replacement).toBe(false);
    });
  });

  it("commits a local claim, effect and outcome atomically through the guarded async transaction", async () => {
    await fixture(async (f) => {
      await f.writer.runWriter({ kind: "start-timer", request: f.input }, () =>
        f.store.startTimer(f.input),
      );
      f.setTime(now + 100_000);
      const request = { ...f.input, eventId: "strict-event" };
      await expect(
        f.writer.runWriter({ kind: "claim-timer", request }, () =>
          f.store.claimTimer(request),
        ),
      ).resolves.toEqual({ ok: true });
      const before = localState(f.raw);
      await expect(
        f.writer.runWriter({ kind: "claim-timer", request }, () =>
          f.store.claimTimer(request),
        ),
      ).resolves.toEqual({ ok: true });
      expect(localState(f.raw)).toEqual(before);
      expect(f.store.effects.listDueEffects()).toHaveLength(1);
      expect(
        f.raw.sql
          .exec(
            "SELECT status FROM timer_handoff_writer_outcomes WHERE mutation_id LIKE 'claim-timer:%'",
          )
          .toArray(),
      ).toEqual([{ status: "committed" }, { status: "committed" }]);
      await f.raw.deleteAlarm();
    });
  });
});
