import {
  EventD1Failure,
  type EventD1Connection,
  type EventTransitionIntent,
  type EventWriteAdmission,
} from "./types.ts";
import {
  validateTransitionIntent,
  encodeJson,
  decodeJson,
  exactKey,
  safeInteger,
} from "./validation.ts";
import {
  eventWriteAdmissionGuard,
  eventRevisionGuard,
  guardStatement,
  rethrowEventBatchFailure,
} from "./guards.ts";
import {
  observeTransition,
  pendingTransitionSource,
  transitionQuarantineStatement,
  type TransitionFields,
  type TransitionObservation,
} from "../recoveryQuarantine.ts";

export async function createEventTransitionIntent(
  db: EventD1Connection,
  rawIntent: EventTransitionIntent,
  options: { admission: EventWriteAdmission },
): Promise<void> {
  const intent = validateTransitionIntent(rawIntent);
  const encoded = encodeJson(intent);
  try {
    await db.batch([
      eventWriteAdmissionGuard(db, options.admission),
      eventRevisionGuard(db, intent.eventId, intent.expectedRevision),
      guardStatement(
        db,
        `EXISTS (
           SELECT 1 FROM event_records_canonical
           WHERE event_id = ? AND pending_transition_id IS NOT NULL
             AND pending_transition_id != ?
         )`,
        [intent.eventId, intent.transitionId],
        "invariant",
      ),
      db
        .prepare(
          `INSERT INTO event_transition_intents_canonical (
             transition_id, event_id, expected_revision, status, intent_json,
             attempts, last_error, created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, 'pending', ?, 0, NULL, ?, ?)
           ON CONFLICT (transition_id) DO NOTHING`,
        )
        .bind(
          intent.transitionId,
          intent.eventId,
          intent.expectedRevision,
          encoded,
          intent.createdAtMs,
          intent.updatedAtMs,
        ),
      guardStatement(
        db,
        `NOT EXISTS (
           SELECT 1 FROM event_transition_intents_canonical
           WHERE transition_id = ? AND event_id = ?
             AND expected_revision = ? AND status = 'pending'
             AND intent_json = ?
         )`,
        [intent.transitionId, intent.eventId, intent.expectedRevision, encoded],
        "invariant",
      ),
      db
        .prepare(
          `UPDATE event_records_canonical SET pending_transition_id = ?
           WHERE event_id = ? AND revision = ?`,
        )
        .bind(intent.transitionId, intent.eventId, intent.expectedRevision),
    ]);
  } catch (error) {
    await rethrowEventBatchFailure(db, error, options);
  }
}

type IntentRow = TransitionFields<unknown> & { expected_revision: number };

const intentIdentity = `CAST(transition_id AS BLOB) AS transition_key,
  CAST(event_id AS BLOB) AS owner_key, expected_revision`;

function parseTransitionRow(
  row: IntentRow,
  observed: TransitionObservation,
): EventTransitionIntent {
  if (typeof observed.payload !== "string")
    throw new EventD1Failure("invalid-event-transition");
  const intent = validateTransitionIntent(decodeJson(observed.payload));
  if (
    intent.transitionId !== observed.transitionId ||
    intent.eventId !== observed.ownerId ||
    intent.expectedRevision !== row.expected_revision
  )
    throw new EventD1Failure("invalid-event-transition");
  return intent;
}

export async function readEventTransitionIntent(
  db: EventD1Connection,
  transitionId: string,
): Promise<EventTransitionIntent | null> {
  // Concurrent recovery can delete the intent before a second read.
  const row = await db
    .prepare(
      `SELECT ${intentIdentity}, CAST(intent_json AS BLOB) AS payload_json
       FROM event_transition_intents_canonical
       WHERE transition_id = ? AND status = 'pending'`,
    )
    .bind(exactKey(transitionId))
    .first<IntentRow>();
  if (!row) return null;
  return parseTransitionRow(row, await observeTransition(db, "event", row));
}

async function pendingIntentRows(
  db: EventD1Connection,
  limit: number,
  recovery: boolean,
) {
  safeInteger(limit, 1);
  const source = recovery
    ? pendingTransitionSource("event")
    : "FROM event_transition_intents_canonical WHERE status = 'pending'";
  const rows = await db
    .prepare(
      `SELECT ${intentIdentity}, intent_json AS payload_json, attempts ${source}
       ORDER BY updated_at_ms, transition_id LIMIT ?`,
    )
    .bind(Math.min(limit, 100))
    .all<IntentRow & { attempts: number }>();
  const entries = [];
  for (const row of rows.results) {
    let observed: TransitionObservation | undefined;
    try {
      observed = await observeTransition(db, "event", row);
      const intent = {
        ...parseTransitionRow(row, observed),
        attempts: safeInteger(row.attempts),
      };
      entries.push({ kind: "intent" as const, intent });
    } catch (error) {
      if (!observed) {
        entries.push({ kind: "unavailable" as const, error });
        continue;
      }
      entries.push({
        kind: "failure" as const,
        transitionId: exactKey(observed.transitionId),
        row: observed,
        error,
      });
    }
  }
  return entries;
}

export function scanPendingEventTransitionIntents(
  db: EventD1Connection,
  limit: number,
) {
  return pendingIntentRows(db, limit, true);
}

export async function quarantineEventTransitions(
  db: EventD1Connection,
  rows: readonly TransitionObservation[],
  admission: EventWriteAdmission,
) {
  const nowMs = Date.now();
  await db.batch([
    eventWriteAdmissionGuard(db, admission),
    ...rows.map((row) =>
      transitionQuarantineStatement(db, "event", row, nowMs),
    ),
  ]);
}

export async function listPendingEventTransitionIntents(
  db: EventD1Connection,
  limit = 100,
): Promise<Array<EventTransitionIntent & { attempts: number }>> {
  return (await pendingIntentRows(db, limit, false)).map((entry) => {
    if (entry.kind !== "intent") throw entry.error;
    return entry.intent;
  });
}

export async function recordEventTransitionAttempt(
  db: EventD1Connection,
  input: { error?: string | null; nowMs: number; transitionId: string },
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE event_transition_intents_canonical
       SET attempts = attempts + 1, last_error = ?, updated_at_ms = ?
       WHERE transition_id = ? AND status = 'pending'`,
    )
    .bind(
      input.error?.slice(0, 1024) || null,
      safeInteger(input.nowMs),
      exactKey(input.transitionId),
    )
    .run();
  return result.meta.changes === 1;
}
