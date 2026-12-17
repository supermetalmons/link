import type { AutomatchRecordValue } from "./automatchD1/types.ts";
import {
  readInviteDocument,
  type InviteDocument,
} from "@mons/shared/invite-records";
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

async function readGuardedResource(
  db: D1Database,
  root: AutomatchRoot | "invite" | "inviteWithEntry",
  recordKey: string,
  signal?: AbortSignal,
  resourceKey = recordKey,
) {
  if (!isSafeRecordKey(recordKey))
    throw new TypeError("invalid-automatch-record-key");
  signal?.throwIfAborted();
  const session = db.withSession("first-primary");
  const includeInvite = root === "invite" || root === "inviteWithEntry";
  const [modeRows, pendingRows, sourceRows, controlRows, entryRows] =
    await session.batch([
      prepareAutomatchRuntimeControlRead(session),
      prepareGameSessionResourceTransitionRead(session, resourceKey),
      includeInvite
        ? prepareInviteSourceSnapshotRead(session, recordKey)
        : prepareRecordRead(session, root, recordKey),
      ...(includeInvite ? [prepareInviteSourceControlRead(session)] : []),
      ...(root === "inviteWithEntry"
        ? [prepareRecordRead(session, "automatch", recordKey)]
        : []),
    ]);
  signal?.throwIfAborted();
  const mode = parseAutomatchRuntimeControlRow(modeRows!.results[0]);
  assertAutomatchBackend(mode);
  if (
    includeInvite &&
    parseInviteSourceControlRow(controlRows!.results[0]).backend !== "d1"
  )
    throw new InviteSourceFailure("invite-source-backend-retired");
  return {
    mode,
    pending: pendingRows!.results[0],
    source: sourceRows!.results[0],
    entry: root === "inviteWithEntry" ? entryRows!.results[0] : undefined,
  };
}

export async function readAutomatchResourceSnapshot<Root extends AutomatchRoot>(
  db: D1Database,
  resourceKey: string,
  root: Root,
  recordKey: string,
  signal?: AbortSignal,
) {
  const { mode, pending, source } = await readGuardedResource(
    db,
    root,
    recordKey,
    signal,
    resourceKey,
  );
  const value: AutomatchRecordValue<Root> =
    !pending && source ? decodeSnapshot(root, source as RecordRow).value : null;
  return { mode, pending, value };
}

export async function readInviteMetadata(
  db: D1Database,
  inviteId: string,
  signal?: AbortSignal,
): Promise<InviteDocument | null> {
  const { pending, source } = await readGuardedResource(
    db,
    "invite",
    inviteId,
    signal,
  );
  assertNoGameSessionResourceTransition(pending);
  return readInviteDocument(decodeInviteSourceSnapshot(inviteId, source).value);
}

export async function readAutomatchInvite(
  db: D1Database,
  inviteId: string,
  signal?: AbortSignal,
) {
  const { pending, source, entry } = await readGuardedResource(
    db,
    "inviteWithEntry",
    inviteId,
    signal,
  );
  assertNoGameSessionResourceTransition(pending);
  return {
    entry: entry ? decodeSnapshot("automatch", entry as RecordRow).value : null,
    invite: decodeInviteSourceSnapshot(inviteId, source).value,
  };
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
  for (const inviteId of inviteIds) {
    if (!isSafeRecordKey(inviteId))
      throw new TypeError("invalid-automatch-record-key");
  }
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
