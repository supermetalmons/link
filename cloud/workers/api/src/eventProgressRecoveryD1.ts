import { createHash } from "node:crypto";
import {
  retainEventProgressRecord,
  type EventProgressDocument,
  type EventProgressDeadLetter,
} from "../../../runtime/eventProgressRecords.js";
import {
  EventD1Failure,
  type EventD1Connection,
  type EventWriteAdmission,
} from "./eventD1.ts";
import {
  EVENT_ANNOUNCEMENT_SPECS,
  type EventAnnouncementKind,
} from "./eventAnnouncementKinds.ts";
import { eventWriteAdmissionGuard } from "./eventD1/guards.ts";
import {
  decodeJson,
  encodeJson,
  exactKey,
  safeInteger,
  validateEventProgressOutbox,
} from "./eventD1/validation.ts";
import {
  parseEventProgressOutbox,
  type EventProgressPlan,
} from "./eventProgressCodec.ts";

export type EventProgressRecoverySnapshot = {
  outboxId: string;
  record: EventProgressDocument<"pending">;
  recordJson: string;
  nextReconcileAtMs: number;
};

export type EventProgressRecoveryStore = {
  readDeferred(
    outboxIds: readonly string[],
    nowMs: number,
  ): Promise<ReadonlyMap<string, EventProgressRecoverySnapshot>>;
  ensureScheduledOutbox(
    kind: "start" | EventAnnouncementKind,
    plan: EventProgressPlan,
  ): Promise<EventProgressRecoverySnapshot>;
  listDue(
    nowMs: number,
    limit: number,
  ): Promise<EventProgressRecoverySnapshot[]>;
  read(outboxId: string): Promise<EventProgressRecoverySnapshot | null>;
  checkpoint(
    snapshot: EventProgressRecoverySnapshot,
    nextReconcileAtMs: number,
  ): Promise<boolean>;
  remove(snapshot: EventProgressRecoverySnapshot): Promise<boolean>;
  deadLetter(
    snapshot: EventProgressRecoverySnapshot,
    deadAtMs: number,
  ): Promise<boolean>;
};

type RecoveryRow = {
  outbox_id: string;
  record_json: string;
  next_reconcile_at_ms: number;
};

function snapshot(row: RecoveryRow): EventProgressRecoverySnapshot {
  return {
    outboxId: row.outbox_id,
    record: retainEventProgressRecord("pending", decodeJson(row.record_json)),
    recordJson: row.record_json,
    nextReconcileAtMs: safeInteger(row.next_reconcile_at_ms),
  };
}

export function createEventProgressRecoveryStore(
  db: EventD1Connection,
  admission: EventWriteAdmission,
): EventProgressRecoveryStore {
  const mutate = async (statement: D1PreparedStatement): Promise<boolean> => {
    const results = await db.batch([
      eventWriteAdmissionGuard(db, admission),
      statement,
    ]);
    const changes = results[1]?.meta.changes;
    if (changes !== 0 && changes !== 1) throw new EventD1Failure();
    return changes === 1;
  };
  return {
    async readDeferred(outboxIds, nowMs) {
      const deferred = new Map<string, EventProgressRecoverySnapshot>();
      if (!outboxIds.length) return deferred;
      const rows = await db
        .prepare(
          `SELECT o.outbox_id, o.record_json, o.next_reconcile_at_ms
           FROM json_each(?) AS requested
           CROSS JOIN event_progress_outboxes_canonical AS o
             ON o.status = 'pending' AND o.outbox_id = requested.value
           WHERE o.next_reconcile_at_ms > ?`,
        )
        .bind(JSON.stringify(outboxIds), safeInteger(nowMs))
        .all<RecoveryRow>();
      if (!rows.success) throw new EventD1Failure();
      for (const row of rows.results) {
        try {
          deferred.set(row.outbox_id, snapshot(row));
        } catch {
          // Let the guarded per-job read handle an invalid row in isolation.
          continue;
        }
      }
      return deferred;
    },
    async ensureScheduledOutbox(kind, plan) {
      const record = validateEventProgressOutbox(plan.outboxId, plan.outbox);
      const parsed = await parseEventProgressOutbox(plan.outboxId, record);
      const { reason, leadMs } =
        kind === "start"
          ? { reason: "scheduled-start-reconciliation", leadMs: 0 }
          : EVENT_ANNOUNCEMENT_SPECS[kind];
      const startAtMs =
        record.runAtMs === null ? null : record.runAtMs + leadMs;
      if (
        !parsed ||
        record.reason !== reason ||
        !Number.isSafeInteger(startAtMs) ||
        record.sourceKey !== `${kind}:${record.eventId}:${startAtMs}` ||
        parsed.workflowId !== plan.workflowId ||
        Object.keys(parsed.params).length !== Object.keys(plan.params).length ||
        Object.entries(parsed.params).some(
          ([key, value]) =>
            plan.params[key as keyof EventProgressPlan["params"]] !== value,
        )
      ) {
        throw new EventD1Failure(
          kind === "start"
            ? "invalid-scheduled-start-plan"
            : "invalid-scheduled-announcement-plan",
        );
      }
      const results = await db.batch<RecoveryRow>([
        eventWriteAdmissionGuard(db, admission),
        db
          .prepare(
            `INSERT INTO event_progress_outboxes_canonical (
               outbox_id, event_id, status, run_at_ms, last_queued_at_ms,
               record_json
             ) VALUES (?, ?, 'pending', ?, ?, ?)
             ON CONFLICT (status, outbox_id) DO NOTHING`,
          )
          .bind(
            parsed.outboxId,
            record.eventId,
            record.runAtMs,
            record.lastQueuedAtMs,
            encodeJson(record),
          ),
        db
          .prepare(
            `SELECT outbox_id, record_json, next_reconcile_at_ms
             FROM event_progress_outboxes_canonical
             WHERE status = 'pending' AND outbox_id = ?`,
          )
          .bind(parsed.outboxId),
      ]);
      const rows = results[2]?.results;
      if (rows?.length !== 1) throw new EventD1Failure();
      const row = rows[0];
      if (!row || row.outbox_id !== parsed.outboxId) throw new EventD1Failure();
      const current = snapshot(row);
      if (
        kind !== "start" &&
        (current.record.eventId !== record.eventId ||
          current.record.sourceKey !== record.sourceKey)
      )
        throw new EventD1Failure("invalid-event-progress-outbox");
      return current;
    },
    async listDue(nowMs, limit) {
      const rows = await db
        .prepare(
          `SELECT outbox_id, record_json, next_reconcile_at_ms
           FROM event_progress_outboxes_canonical
           WHERE status = 'pending' AND next_reconcile_at_ms <= ?
           ORDER BY next_reconcile_at_ms, last_queued_at_ms, outbox_id
           LIMIT ?`,
        )
        .bind(safeInteger(nowMs), Math.min(safeInteger(limit, 1), 100))
        .all<RecoveryRow>();
      return rows.results.map(snapshot);
    },
    async read(outboxId) {
      const row = await db
        .prepare(
          `SELECT outbox_id, record_json, next_reconcile_at_ms
           FROM event_progress_outboxes_canonical
           WHERE status = 'pending' AND outbox_id = ?`,
        )
        .bind(exactKey(outboxId))
        .first<RecoveryRow>();
      return row ? snapshot(row) : null;
    },
    checkpoint(current, nextReconcileAtMs) {
      const next = safeInteger(nextReconcileAtMs);
      return mutate(
        db
          .prepare(
            `UPDATE event_progress_outboxes_canonical
             SET next_reconcile_at_ms = ?
             WHERE status = 'pending' AND outbox_id = ? AND record_json = ?
               AND (next_reconcile_at_ms = ? OR next_reconcile_at_ms > ?)`,
          )
          .bind(
            next,
            exactKey(current.outboxId),
            current.recordJson,
            safeInteger(current.nextReconcileAtMs),
            next,
          ),
      );
    },
    remove(current) {
      return mutate(
        db
          .prepare(
            `DELETE FROM event_progress_outboxes_canonical
             WHERE status = 'pending' AND outbox_id = ? AND record_json = ?`,
          )
          .bind(exactKey(current.outboxId), current.recordJson),
      );
    },
    async deadLetter(current, deadAtMs) {
      const outboxId = exactKey(current.outboxId);
      if (!outboxId) throw new EventD1Failure("invalid-event-path");
      const timestamp = safeInteger(deadAtMs);
      const eventId = current.record.eventId;
      const deadRecord = encodeJson({
        schemaVersion: 1,
        dataEpoch: 1,
        deadAtMs: timestamp,
        sourceDigest: createHash("sha256")
          .update(current.recordJson)
          .digest("hex"),
        originalRecord: current.record,
        reason: "invalid-event-progress-outbox",
      } satisfies EventProgressDeadLetter);
      const results = await db.batch([
        eventWriteAdmissionGuard(db, admission),
        db
          .prepare(
            `INSERT INTO event_progress_outboxes_canonical (
               outbox_id, event_id, status, run_at_ms, last_queued_at_ms,
               record_json
             )
             SELECT outbox_id, (
               SELECT event_id FROM event_records_canonical WHERE event_id = ?
             ), 'dead', NULL, ?, ?
             FROM event_progress_outboxes_canonical
             WHERE status = 'pending' AND outbox_id = ? AND record_json = ?
             ON CONFLICT (status, outbox_id) DO UPDATE SET
               event_id = excluded.event_id,
               run_at_ms = NULL,
               last_queued_at_ms = excluded.last_queued_at_ms,
               record_json = excluded.record_json
             RETURNING outbox_id`,
          )
          .bind(
            eventId || null,
            timestamp,
            deadRecord,
            outboxId,
            current.recordJson,
          ),
        db
          .prepare(
            `DELETE FROM event_progress_outboxes_canonical
             WHERE status = 'pending' AND outbox_id = ? AND record_json = ?
             RETURNING outbox_id`,
          )
          .bind(outboxId, current.recordJson),
      ]);
      const archived = results[1]?.results.length;
      const removed = results[2]?.results.length;
      if (archived === 0 && removed === 0) return false;
      if (archived === 1 && removed === 1) return true;
      throw new EventD1Failure();
    },
  };
}
