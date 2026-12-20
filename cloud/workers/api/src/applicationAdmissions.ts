import {
  ApplicationDataUnavailable,
  isApplicationIdentifier,
  parseApplicationControlResult,
  prepareApplicationControlRead,
  readApplicationDataControl,
  type ApplicationDataControl,
  type ApplicationWriteContext,
} from "./applicationDataControl.ts";
import { prepareGuardedInviteRead } from "./automatchReadD1.ts";
import { classifyD1Failure } from "./d1Failure.ts";
import {
  MatchStateD1Failure,
  prepareMatchStateControlRead,
} from "./matchStateD1.ts";
import { createRequestTiming } from "./requestTiming.ts";

export type ApplicationAdmissionKind =
  "http" | "rpc" | "queue" | "workflow" | "scheduled" | "alarm" | "socket";

export type ApplicationOperation =
  | ApplicationAdmissionKind
  | { kind: "http"; control: ApplicationDataControl }
  | { kind: "http"; move: true }
  | { kind: "socket"; move: true; inviteId: string };

export type MoveAdmission = {
  timing?: ReturnType<typeof createRequestTiming>;
  result: D1Result | undefined;
  inviteResults?: D1Result[];
};

export type ApplicationAdmission = ApplicationWriteContext & {
  kind: "business";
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
    AND (migration_id IS NULL OR (
      length(migration_id) BETWEEN 1 AND 256 AND instr(migration_id, char(0)) = 0
      AND migration_id NOT GLOB '*[^!-~]*'
    ))`;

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

export async function beginApplicationAdmission(
  database: D1Database,
  operation: ApplicationOperation,
  dataEpoch: ApplicationDataControl["dataEpoch"],
  nowMs: number,
  parent?: ApplicationAdmission,
): Promise<{ admission: ApplicationAdmission; move?: MoveAdmission }> {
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
  let control: ApplicationDataControl;
  let admitted = false;
  let move: MoveAdmission | undefined;
  if (typeof operation !== "string" && "control" in operation) {
    control = operation.control;
  } else {
    let readingMove = false;
    try {
      const session = database.withSession("first-primary");
      const statements = [
        prepareApplicationControlRead(session),
        session
          .prepare(ADMIT_CURRENT)
          .bind(
            operationId,
            kind,
            nowMs,
            parent?.operationId ?? null,
            dataEpoch,
            parent?.generation ?? null,
          ),
      ];
      const moveRequest = typeof operation !== "string" && operation.move;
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
      const results = timing
        ? await timing.measure("match", () => session.batch(statements))
        : await session.batch(statements);
      readingMove = false;
      if (!Array.isArray(results) || (!moveRequest && results.length !== 2))
        throw new ApplicationDataUnavailable();
      control = parseApplicationControlResult(results[0]);
      // Only simple migration IDs can be admitted before full identifier validation.
      admitted =
        control.migrationId === null || /^[!-~]+$/.test(control.migrationId);
      assertAdmissionInsert(results[1], admitted ? 1 : 0);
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
  };
}

export async function completeApplicationAdmission(
  database: D1Database,
  admission: ApplicationAdmission,
): Promise<void> {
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
