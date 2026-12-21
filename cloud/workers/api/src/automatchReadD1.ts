import type { AutomatchRecordValue } from "./automatchD1/types.ts";
import type { InviteDocument } from "@mons/shared/invite-records";
import {
  AUTOMATCH_RECORD_TABLES,
  decodeSnapshot,
  parseAutomatchRuntimeControlRow,
  prepareAutomatchRuntimeControlRead,
  type AutomatchRoot,
  type RecordRow,
} from "./automatchD1.ts";
import {
  assertNoGameSessionResourceTransition,
  prepareGameSessionResourceTransitionRead,
} from "./gameSessionTransitions.ts";
import {
  decodeInviteSourceSnapshot,
  InviteSourceFailure,
  parseInviteSourceControlRow,
  prepareInviteSourceControlRead,
  prepareInviteSourceSnapshotRead,
} from "./inviteSourceD1.ts";
import { AuthApiFailure } from "./authErrors.ts";
import { isSafeRecordKey } from "./recordKeys.ts";

const MAX_INVITE_METADATA_READS = 32;

type InviteMetadataRow = {
  invite_id: string;
  source_invite_id: string | null;
  source_json: string | null;
  revision: number | null;
  transition_id: string | null;
};

export function assertAutomatchBackend(
  mode: ReturnType<typeof parseAutomatchRuntimeControlRow>,
): void {
  if (mode.backend !== "d1")
    throw new AuthApiFailure(
      503,
      "unavailable",
      "automatch-persistence-backend-retired",
    );
}

function prepareRecordRead(
  session: D1DatabaseSession,
  root: AutomatchRoot,
  key: string,
): D1PreparedStatement {
  const { table, valueColumn, revisionColumn } = AUTOMATCH_RECORD_TABLES[root];
  return session
    .prepare(
      `SELECT record_key, ${valueColumn} AS payload_json, ${revisionColumn} AS revision
       FROM ${table} WHERE record_key = ?`,
    )
    .bind(key);
}

function requireRecordKey(key: string): void {
  if (!isSafeRecordKey(key))
    throw new TypeError("invalid-automatch-record-key");
}

export async function readAutomatchResourceSnapshot<Root extends AutomatchRoot>(
  db: D1Database,
  resourceKey: string,
  root: Root,
  recordKey: string,
  signal?: AbortSignal,
) {
  requireRecordKey(recordKey);
  signal?.throwIfAborted();
  const session = db.withSession("first-primary");
  const [modeRows, pendingRows, sourceRows] = await session.batch([
    prepareAutomatchRuntimeControlRead(session),
    prepareGameSessionResourceTransitionRead(session, resourceKey),
    prepareRecordRead(session, root, recordKey),
  ]);
  signal?.throwIfAborted();
  const mode = parseAutomatchRuntimeControlRow(modeRows!.results[0]);
  assertAutomatchBackend(mode);
  const pending = pendingRows!.results[0];
  const source = sourceRows!.results[0];
  const value: AutomatchRecordValue<Root> =
    !pending && source ? decodeSnapshot(root, source as RecordRow).value : null;
  return { mode, pending, value };
}

export function prepareGuardedInviteRead(
  session: D1DatabaseSession,
  inviteId: string,
): D1PreparedStatement[] {
  return [
    prepareAutomatchRuntimeControlRead(session),
    prepareInviteSourceControlRead(session),
    prepareGameSessionResourceTransitionRead(session, inviteId),
    prepareInviteSourceSnapshotRead(session, inviteId),
  ];
}

export function canReuseRoomInviteRead(results: D1Result[]): boolean {
  const [, , pendingRows] = results;
  return (
    results.every(
      (row) =>
        row?.success === true &&
        Array.isArray(row.results) &&
        row.results.length <= 1,
    ) && pendingRows?.results.length === 0
  );
}

export function parseGuardedInviteRead(
  inviteId: string,
  kind: "metadata" | "room" | "withEntry",
  results: D1Result[],
) {
  const [modeRows, controlRows, pendingRows, sourceRows, entryRows] = results;
  const mode = parseAutomatchRuntimeControlRow(modeRows!.results[0]);
  const control = parseInviteSourceControlRow(controlRows!.results[0]);
  if (kind === "room") {
    if (mode.backend !== "d1" && control.backend === "d1")
      throw new InviteSourceFailure("invite-source-session-backend-conflict");
    if (control.backend !== "d1")
      throw new InviteSourceFailure("invite-source-not-activated");
  } else {
    assertAutomatchBackend(mode);
    if (control.backend !== "d1")
      throw new InviteSourceFailure("invite-source-backend-retired");
  }
  assertNoGameSessionResourceTransition(pendingRows!.results[0]);
  const row = kind === "withEntry" ? entryRows!.results[0] : undefined;
  const entry = row
    ? decodeSnapshot("automatch", row as RecordRow).value
    : null;
  const source = decodeInviteSourceSnapshot(inviteId, sourceRows!.results[0]);
  return { entry, invite: source.value, revision: source.revision };
}

export async function readGuardedInvite(
  db: D1Database,
  inviteId: string,
  kind: "metadata" | "room" | "withEntry",
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const session = db.withSession("first-primary");
  const statements = prepareGuardedInviteRead(session, inviteId);
  if (kind === "withEntry")
    statements.push(prepareRecordRead(session, "automatch", inviteId));
  const results = await session.batch(statements);
  signal?.throwIfAborted();
  const { invite, entry } = parseGuardedInviteRead(inviteId, kind, results);
  return { entry, invite };
}

export async function readInviteMetadata(
  db: D1Database,
  inviteId: string,
  signal?: AbortSignal,
): Promise<InviteDocument | null> {
  requireRecordKey(inviteId);
  return (await readGuardedInvite(db, inviteId, "metadata", signal)).invite;
}

export async function readAutomatchInvite(
  db: D1Database,
  inviteId: string,
  signal?: AbortSignal,
) {
  requireRecordKey(inviteId);
  return readGuardedInvite(db, inviteId, "withEntry", signal);
}

export async function readInviteMetadataMany(
  db: D1Database,
  inviteIds: readonly string[],
  signal?: AbortSignal,
): Promise<Array<InviteDocument | null>> {
  if (
    !Array.isArray(inviteIds) ||
    inviteIds.length > MAX_INVITE_METADATA_READS
  ) {
    throw new TypeError("invalid-invite-metadata-read-batch");
  }
  for (const inviteId of inviteIds) requireRecordKey(inviteId);
  signal?.throwIfAborted();
  if (inviteIds.length === 0) return [];
  const requested = new Set(inviteIds);
  const session = db.withSession("first-primary");
  const [modeRows, controlRows, sourceRows] = await session.batch([
    prepareAutomatchRuntimeControlRead(session),
    prepareInviteSourceControlRead(session),
    session
      .prepare(
        `WITH requested AS (
           SELECT value AS invite_id FROM json_each(?)
         )
         SELECT requested.invite_id, source.invite_id AS source_invite_id,
                source.source_json, source.revision, transition.transition_id
         FROM requested
         LEFT JOIN invite_sources_canonical AS source
           ON source.invite_id = requested.invite_id
         LEFT JOIN game_session_transition_resources_canonical AS resource
           ON resource.resource_key = requested.invite_id
         LEFT JOIN game_session_transitions_canonical AS transition
           ON transition.transition_id = resource.transition_id`,
      )
      .bind(JSON.stringify([...requested])),
  ]);
  signal?.throwIfAborted();
  assertAutomatchBackend(parseAutomatchRuntimeControlRow(modeRows!.results[0]));
  if (parseInviteSourceControlRow(controlRows!.results[0]).backend !== "d1") {
    throw new InviteSourceFailure("invite-source-backend-retired");
  }
  const rows = sourceRows!.results as InviteMetadataRow[];
  const rowsById = new Map(rows.map((row) => [row.invite_id, row]));
  if (
    rows.length !== requested.size ||
    rowsById.size !== requested.size ||
    rows.some(
      (row) =>
        !requested.has(row.invite_id) ||
        (row.source_invite_id === null
          ? row.source_json !== null || row.revision !== null
          : row.source_invite_id !== row.invite_id),
    )
  ) {
    throw new InviteSourceFailure("invite-source-corrupt");
  }
  return inviteIds.map((inviteId) => {
    const row = rowsById.get(inviteId);
    if (!row) throw new InviteSourceFailure("invite-source-corrupt");
    assertNoGameSessionResourceTransition(
      row.transition_id === null ? null : row,
    );
    return decodeInviteSourceSnapshot(
      inviteId,
      row.source_invite_id === null ? null : row,
    ).value;
  });
}
