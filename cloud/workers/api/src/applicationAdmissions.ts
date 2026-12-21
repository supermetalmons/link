import {
  ApplicationDataUnavailable,
  SIMPLE_MIGRATION_ID,
  isApplicationIdentifier,
  parseApplicationControlResult,
  parseApplicationDataControl,
  prepareApplicationControlRead,
  readApplicationDataControl,
  type ApplicationDataControl,
  type ApplicationWriteContext,
} from "./applicationDataControl.ts";
import {
  prepareGuardedInviteRead,
  prepareRoomAdmissionRead,
} from "./automatchReadD1.ts";
import { ADMISSION_MAX_ATTEMPTS } from "./d1Admission.ts";
import { classifyD1Failure } from "./d1Failure.ts";
import {
  MatchStateD1Failure,
  prepareMatchStateControlRead,
} from "./matchStateD1.ts";
import { createRequestTiming } from "./requestTiming.ts";

export type ApplicationAdmissionKind =
  "http" | "rpc" | "queue" | "workflow" | "scheduled" | "alarm" | "socket";

export type RoomInviteRead = {
  inviteId: string;
  refreshGeneration: number;
  invalidationGeneration: number;
};

export type AdmittedRoomInvite = RoomInviteRead & {
  startedAt: number;
  row: Record<string, unknown>;
};

export type ApplicationOperation =
  | ApplicationAdmissionKind
  | { kind: "http"; control: ApplicationDataControl }
  | { kind: "http"; move: true }
  | { kind: "rpc"; roomInvite: RoomInviteRead | undefined }
  | { kind: "socket"; move: true; inviteId: string };

export type MoveAdmission = {
  timing?: ReturnType<typeof createRequestTiming>;
  result: D1Result | undefined;
  inviteResults?: D1Result[];
};

export type ApplicationAdmission = ApplicationWriteContext & {
  kind: "business";
};

type AdmissionResult = {
  admission: ApplicationAdmission;
  recoveredRoom?: { parentOperationId: string; startedAtMs: number };
  move?: MoveAdmission;
  roomInvite?: AdmittedRoomInvite;
};

const INSERT_ADMISSION = `INSERT INTO application_data_admissions
  (operation_id, generation, data_epoch, kind, started_at_ms, status, failure_code, parent_operation_id)`;

const ADMIT_CURRENT = `${INSERT_ADMISSION}
  SELECT ?1, generation, data_epoch, ?2, ?3, 'running', NULL, ?4
  FROM application_data_control
  WHERE singleton = 1 AND data_epoch = ?5
    AND generation BETWEEN 1 AND 9007199254740991
    AND (?6 IS NULL OR generation = ?6)
    AND (phase = 'active' OR (phase = 'closing' AND ?4 IS NOT NULL AND migration_id IS NOT NULL))
    AND ${SIMPLE_MIGRATION_ID}`;

const NO_ROOM_RECEIPT = `NOT EXISTS (
  SELECT 1 FROM application_room_admission_receipts WHERE operation_id = ?1
)`;

// Remember the key in the same transaction that deletes the child or confirms its final absence.
function roomReceiptStatements(
  db: Pick<D1Database, "prepare">,
  operationId: string,
  parentOperationId: string,
) {
  return [
    db
      .prepare(
        `WITH forward AS (
           SELECT operation_id, parent_operation_id FROM application_room_admission_receipts
           WHERE operation_id >= ?1 ORDER BY operation_id
         ), wrapped AS (
           SELECT operation_id, parent_operation_id FROM application_room_admission_receipts
           WHERE operation_id < ?1 ORDER BY operation_id
         ), candidates AS MATERIALIZED (
           SELECT * FROM forward UNION ALL SELECT * FROM wrapped LIMIT 32
         )
         DELETE FROM application_room_admission_receipts WHERE operation_id IN (
           SELECT r.operation_id FROM candidates r
           WHERE NOT EXISTS (
             SELECT 1 FROM application_data_admissions p
             WHERE p.operation_id = r.parent_operation_id AND p.status = 'running'
           )
         )`,
      )
      .bind(operationId),
    db
      .prepare(
        `INSERT INTO application_room_admission_receipts (operation_id, parent_operation_id)
       SELECT ?1, ?2
       WHERE NOT EXISTS (SELECT 1 FROM application_data_admissions WHERE operation_id = ?1)
         AND EXISTS (SELECT 1 FROM application_data_admissions WHERE operation_id = ?2 AND status = 'running')
       ON CONFLICT(operation_id) DO NOTHING`,
      )
      .bind(operationId, parentOperationId),
  ];
}

function assertAdmissionInsert(
  result: D1Result | undefined,
  expectedChanges: 0 | 1,
): void {
  if (
    result?.success !== true ||
    !Array.isArray(result.results) ||
    result.results.length !== 0 ||
    result.meta?.changes !== expectedChanges
  )
    throw new ApplicationDataUnavailable();
}

async function readRoomAdmission(
  session: D1DatabaseSession,
  admission: ApplicationAdmission,
  parentOperationId: string,
  nowMs: number,
  finalAttempt: boolean,
) {
  const { operationId, generation, dataEpoch } = admission;
  const statements = [
    prepareApplicationControlRead(session),
    session
      .prepare(
        `SELECT operation_id, generation, data_epoch, kind, started_at_ms,
                status, failure_code, parent_operation_id
         FROM application_data_admissions WHERE operation_id = ?`,
      )
      .bind(operationId),
  ];
  if (finalAttempt)
    statements.push(
      ...roomReceiptStatements(session, operationId, parentOperationId),
    );
  const results = await session.batch<Record<string, unknown>>(statements);
  const control = parseApplicationControlResult(results[0]);
  const read = results[1];
  if (
    control.generation !== generation ||
    control.dataEpoch !== dataEpoch ||
    (control.phase !== "active" && control.phase !== "closing") ||
    results.length !== (finalAttempt ? 4 : 2) ||
    read?.success !== true ||
    !Array.isArray(read.results) ||
    read.results.length > 1
  )
    throw new ApplicationDataUnavailable();
  if (read.results.length) {
    const row = read.results[0];
    if (
      row?.operation_id !== operationId ||
      row.generation !== generation ||
      row.data_epoch !== dataEpoch ||
      row.kind !== "rpc" ||
      row.started_at_ms !== nowMs ||
      row.status !== "running" ||
      row.failure_code !== null ||
      row.parent_operation_id !== parentOperationId
    )
      throw new ApplicationDataUnavailable();
  }
  return { control, admitted: read.results.length === 1 };
}

async function resolveRoomAdmission(
  database: D1Database,
  parent: ApplicationAdmission,
  operationId: string,
  nowMs: number,
  initial: { control: ApplicationDataControl } | { failure: unknown },
): Promise<AdmissionResult> {
  const { generation, dataEpoch } = parent;
  const admission: ApplicationAdmission = {
    kind: "business",
    operationId,
    generation,
    dataEpoch,
  };
  const recoveredRoom = {
    parentOperationId: parent.operationId,
    startedAtMs: nowMs,
  };
  let failure = "failure" in initial ? initial.failure : undefined;
  for (let attempt = 1; attempt <= ADMISSION_MAX_ATTEMPTS; attempt++) {
    if (
      failure instanceof ApplicationDataUnavailable ||
      classifyD1Failure(failure) !== "unknown"
    )
      throw failure;
    const session = database.withSession("first-primary");
    const deferred = attempt === 1 && "control" in initial;
    let control: ApplicationDataControl;
    if (deferred) {
      control = initial.control;
    } else {
      const finalAttempt = attempt === ADMISSION_MAX_ATTEMPTS;
      try {
        const read = await readRoomAdmission(
          session,
          admission,
          parent.operationId,
          nowMs,
          finalAttempt,
        );
        if (read.admitted) return { admission, recoveredRoom };
        control = read.control;
      } catch (error) {
        failure = error;
        continue;
      }
      if (finalAttempt) break;
    }
    let results: D1Result[];
    try {
      results = await session.batch([
        session
          .prepare(
            `${INSERT_ADMISSION}
           SELECT ?1, ?2, ?3, 'rpc', ?4, 'running', NULL, ?5
           FROM application_data_control
           WHERE singleton = 1 AND migration_id IS ?6
             AND NOT EXISTS (SELECT 1 FROM application_data_admissions WHERE operation_id = ?1)
             AND ${NO_ROOM_RECEIPT}`,
          )
          .bind(
            operationId,
            generation,
            dataEpoch,
            nowMs,
            parent.operationId,
            control.migrationId,
          ),
      ]);
    } catch (error) {
      failure = error;
      continue;
    }
    if (results.length !== 1) throw new ApplicationDataUnavailable();
    if (results[0]?.meta?.changes === 0) {
      assertAdmissionInsert(results[0], 0);
      continue;
    }
    assertAdmissionInsert(results[0], 1);
    return deferred ? { admission } : { admission, recoveredRoom };
  }
  throw failure ?? new ApplicationDataUnavailable();
}

export async function beginApplicationAdmission(
  database: D1Database,
  operation: ApplicationOperation,
  dataEpoch: ApplicationDataControl["dataEpoch"],
  nowMs: number,
  parent?: ApplicationAdmission,
): Promise<AdmissionResult> {
  const kind = typeof operation === "string" ? operation : operation.kind;
  if (
    !Number.isSafeInteger(nowMs) ||
    nowMs < 0 ||
    (dataEpoch !== 0 && dataEpoch !== 1) ||
    (parent &&
      (kind !== "rpc" ||
        parent.dataEpoch !== dataEpoch ||
        !Number.isSafeInteger(parent.generation) ||
        !isApplicationIdentifier(parent.operationId)))
  )
    throw new ApplicationDataUnavailable();
  const operationId = crypto.randomUUID();
  const roomRead = typeof operation !== "string" && operation.kind === "rpc";
  const inviteRead = roomRead ? operation.roomInvite : undefined;
  let control: ApplicationDataControl;
  let admitted = false;
  let move: MoveAdmission | undefined;
  let roomInvite: AdmittedRoomInvite | undefined;
  if (typeof operation !== "string" && "control" in operation) {
    control = operation.control;
  } else {
    let readingMove = false;
    try {
      const session = database.withSession("first-primary");
      const insert = session
        .prepare(
          roomRead ? `${ADMIT_CURRENT} AND ${NO_ROOM_RECEIPT}` : ADMIT_CURRENT,
        )
        .bind(
          operationId,
          kind,
          nowMs,
          parent?.operationId ?? null,
          dataEpoch,
          parent?.generation ?? null,
        );
      const statements = inviteRead
        ? [insert, prepareRoomAdmissionRead(session, inviteRead.inviteId)]
        : [prepareApplicationControlRead(session), insert];
      const moveRequest = typeof operation !== "string" && "move" in operation;
      const timing =
        moveRequest && operation.kind === "http"
          ? createRequestTiming({ now: Date.now, repeated: "replace" })
          : undefined;
      if (moveRequest) {
        readingMove = true;
        statements.push(prepareMatchStateControlRead(session, true));
        if (operation.kind === "socket")
          statements.push(
            ...prepareGuardedInviteRead(session, operation.inviteId),
          );
      }
      let results: D1Result<Record<string, unknown>>[];
      try {
        results = timing
          ? await timing.measure("match", () => session.batch(statements))
          : await session.batch(statements);
      } catch (error) {
        if (!roomRead || !parent) throw error;
        return resolveRoomAdmission(database, parent, operationId, nowMs, {
          failure: error,
        });
      }
      readingMove = false;
      if (!Array.isArray(results) || (!moveRequest && results.length !== 2))
        throw new ApplicationDataUnavailable();
      if (inviteRead) {
        const read = results[1];
        const row = read?.results?.[0];
        if (
          read?.success !== true ||
          !Array.isArray(read.results) ||
          read.results.length !== 1 ||
          !row
        )
          throw new ApplicationDataUnavailable();
        control = parseApplicationDataControl({
          singleton: row.singleton,
          generation: row.generation,
          data_epoch: row.data_epoch,
          phase: row.phase,
          migration_id: row.migration_id,
        });
      } else {
        control = parseApplicationControlResult(results[0]);
      }
      // Only simple migration IDs can be admitted before full identifier validation.
      admitted =
        control.migrationId === null || /^[!-~]+$/.test(control.migrationId);
      assertAdmissionInsert(results[inviteRead ? 0 : 1], admitted ? 1 : 0);
      if (admitted && inviteRead) {
        const row = results[1]!.results[0]!;
        if (row.pending === 0 && row.prefetch === 1)
          roomInvite = { ...inviteRead, startedAt: nowMs, row };
      }
      if (moveRequest)
        move = {
          ...(timing && { timing }),
          result: results.length === statements.length ? results[2] : undefined,
          ...(kind === "socket" && { inviteResults: results.slice(3) }),
        };
    } catch (error) {
      if (readingMove) {
        const current = await readApplicationDataControl(database).catch(
          () => null,
        );
        if (current?.phase === "active" && current.dataEpoch === dataEpoch)
          throw new MatchStateD1Failure("control-unavailable");
      }
      if (kind === "http") throw new ApplicationDataUnavailable();
      throw error;
    }
  }
  if (
    control.dataEpoch !== dataEpoch ||
    (control.phase !== "active" &&
      !(control.phase === "closing" && kind === "rpc" && parent)) ||
    (parent && parent.generation !== control.generation)
  )
    throw new ApplicationDataUnavailable();
  if (!admitted && roomRead && parent)
    return resolveRoomAdmission(database, parent, operationId, nowMs, {
      control,
    });
  if (!admitted) {
    const result = await database
      .prepare(`${INSERT_ADMISSION} VALUES (?, ?, ?, ?, ?, 'running', NULL, ?)`)
      .bind(
        operationId,
        control.generation,
        dataEpoch,
        kind,
        nowMs,
        parent?.operationId ?? null,
      )
      .run()
      .catch((error: unknown) => {
        if (
          kind === "http" &&
          classifyD1Failure(error) === "application-admission-closed"
        )
          throw new ApplicationDataUnavailable();
        throw error;
      });
    assertAdmissionInsert(result, 1);
  }
  return {
    admission: {
      kind: "business",
      operationId,
      generation: control.generation,
      dataEpoch,
    },
    ...(move && { move }),
    ...(roomInvite && { roomInvite }),
  };
}

export async function completeApplicationAdmission(
  database: D1Database,
  { admission, recoveredRoom }: AdmissionResult,
): Promise<void> {
  if (recoveredRoom) {
    const child = `operation_id = ?1 AND generation = ?2 AND data_epoch = ?3
      AND parent_operation_id = ?4 AND started_at_ms = ?5 AND kind = 'rpc' AND status = 'running'`;
    const values = [
      admission.operationId,
      admission.generation,
      admission.dataEpoch,
      recoveredRoom.parentOperationId,
      recoveredRoom.startedAtMs,
    ];
    const results = await database.batch([
      database
        .prepare(`DELETE FROM application_data_admissions WHERE ${child}`)
        .bind(...values),
      ...roomReceiptStatements(
        database,
        admission.operationId,
        recoveredRoom.parentOperationId,
      ),
    ]);
    if (
      results.length !== 3 ||
      results[0]?.meta?.changes !== 1 ||
      !results.every((result) => result?.success === true)
    )
      throw new ApplicationDataUnavailable();
    return;
  }
  const result = await database
    .prepare(
      "DELETE FROM application_data_admissions WHERE operation_id = ? AND generation = ? AND data_epoch = ? AND status = 'running'",
    )
    .bind(admission.operationId, admission.generation, admission.dataEpoch)
    .run();
  if (result.meta.changes !== 1) throw new ApplicationDataUnavailable();
}

export async function blockApplicationAdmission(
  database: D1Database,
  admission: ApplicationAdmission,
  failureCode: string,
): Promise<void> {
  if (!/^[a-z][a-z0-9-]{0,119}$/.test(failureCode))
    throw new ApplicationDataUnavailable();
  const result = await database
    .prepare(
      "UPDATE application_data_admissions SET status = 'blocked', failure_code = ? WHERE operation_id = ? AND generation = ? AND data_epoch = ? AND status = 'running'",
    )
    .bind(
      failureCode,
      admission.operationId,
      admission.generation,
      admission.dataEpoch,
    )
    .run();
  if (result.meta.changes !== 1) throw new ApplicationDataUnavailable();
}

export class ApplicationAdmissionTasks {
  private pending = 1;
  private failed = false;
  private finished = false;
  private completion: Promise<void> | null = null;
  private readonly complete: () => Promise<void>;
  private readonly block: () => Promise<void>;

  constructor(complete: () => Promise<void>, block: () => Promise<void>) {
    this.complete = complete;
    this.block = block;
  }

  track<T>(task: Promise<T>): Promise<T> {
    if (this.completion) throw new ApplicationDataUnavailable();
    this.pending++;
    return task.then(
      async (value) => {
        await this.settle(false);
        return value;
      },
      async (error: unknown) => {
        await this.settle(true);
        throw error;
      },
    );
  }

  finish(failed: boolean): Promise<void> {
    if (this.finished) throw new ApplicationDataUnavailable();
    this.finished = true;
    return this.settle(failed);
  }

  private async settle(failed: boolean): Promise<void> {
    if (this.pending <= 0) throw new ApplicationDataUnavailable();
    this.failed ||= failed;
    this.pending--;
    if (this.pending === 0) {
      this.completion = this.failed ? this.block() : this.complete();
      await this.completion;
    }
  }
}
