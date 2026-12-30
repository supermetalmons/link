const MATCH_WRITER_TABLES = [
  "match_state_records_canonical",
  "match_state_claims_canonical",
  "match_state_revisions_canonical",
  "match_state_source_canonical",
  "match_state_timer_cohorts_canonical",
  "match_state_timer_starts_canonical",
  "match_state_effects_canonical",
  "match_completions_canonical",
  "match_completion_recovery_canonical",
  "match_state_event_receipts_canonical",
] as const;

const completionSchema = [
  `CREATE TABLE match_completions_canonical (
  round_index INTEGER PRIMARY KEY CHECK (round_index BETWEEN 0 AND 9007199254740991),
  match_id TEXT UNIQUE NOT NULL CHECK (match_id != ''),
  invite_id TEXT NOT NULL CHECK (invite_id != ''),
  epoch INTEGER NOT NULL CHECK (epoch BETWEEN 1 AND 9007199254740991),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  winner_uid TEXT CHECK (winner_uid != ''),
  loser_uid TEXT CHECK (loser_uid != '' AND loser_uid != winner_uid),
  completed_at_ms INTEGER NOT NULL CHECK (completed_at_ms BETWEEN 0 AND 9007199254740991),
  ratings INTEGER NOT NULL CHECK (ratings IN (0, 1, 2)),
  wagers INTEGER NOT NULL CHECK (wagers IN (0, 1)),
  event INTEGER NOT NULL CHECK (event IN (0, 1)),
  next_at_ms INTEGER CHECK (next_at_ms BETWEEN 0 AND 9007199254740991),
  attempts INTEGER NOT NULL CHECK (attempts BETWEEN 0 AND 9007199254740991),
  review_json TEXT CHECK (review_json IS NULL OR (json_valid(review_json) AND json_type(review_json) = 'object')),
  CHECK ((winner_uid IS NOT NULL AND loser_uid IS NOT NULL) OR
    (winner_uid IS NULL AND loser_uid IS NULL AND ratings = 0 AND wagers = 0 AND event = 0
     AND json_extract(review_json, '$.result') IS 'state-conflict')),
  CHECK ((next_at_ms IS NOT NULL) = (ratings = 1 OR wagers = 1 OR event = 1))
) STRICT`,
  `CREATE INDEX match_completions_due ON match_completions_canonical(next_at_ms) WHERE next_at_ms IS NOT NULL`,
  `CREATE UNIQUE INDEX match_rating_active ON match_completions_canonical(invite_id) WHERE ratings = 1`,
  `CREATE INDEX match_rating_waiting ON match_completions_canonical(round_index) WHERE ratings = 2`,
  `CREATE TRIGGER match_completion_identity_immutable
BEFORE UPDATE OF round_index, match_id, invite_id, epoch, revision, winner_uid, loser_uid, completed_at_ms ON match_completions_canonical
BEGIN SELECT RAISE(ABORT, 'match-completion-immutable'); END`,
  `CREATE TABLE match_completion_recovery_canonical (
  anchor INTEGER PRIMARY KEY CHECK (anchor BETWEEN 1 AND 9007199254740991),
  invite_id TEXT NOT NULL CHECK (invite_id != ''),
  epoch INTEGER NOT NULL CHECK (epoch BETWEEN 1 AND 9007199254740991),
  before_round INTEGER NOT NULL CHECK (before_round BETWEEN 0 AND anchor),
  attempts INTEGER NOT NULL CHECK (attempts >= 0),
  next_at_ms INTEGER CHECK (next_at_ms BETWEEN 0 AND 9007199254740991),
  review_match_id TEXT CHECK (review_match_id IS NULL OR (review_match_id != '' AND next_at_ms IS NULL))
) STRICT`,
  `CREATE INDEX match_recovery_due ON match_completion_recovery_canonical(next_at_ms) WHERE next_at_ms IS NOT NULL`,
];
export const MATCH_COMPLETION_SCHEMA = completionSchema.join(";\n") + ";";

export function ensureRoundLayout(storage: DurableObjectStorage) {
  const key = "invite-room:move-log-version";
  const version = storage.kv.get(key);
  const columns = storage.sql.exec(
    "SELECT * FROM match_state_revisions_canonical LIMIT 0",
  ).columnNames;
  if (
    version === undefined &&
    !columns.includes("move_log") &&
    !columns.includes("turn_fen")
  ) {
    storage.sql.exec(`
      ALTER TABLE match_state_revisions_canonical ADD COLUMN move_log TEXT;
      ALTER TABLE match_state_revisions_canonical ADD COLUMN turn_fen TEXT;
    `);
    storage.kv.put(key, 1);
  } else if (
    version !== 1 ||
    !columns.includes("move_log") ||
    !columns.includes("turn_fen")
  ) {
    throw new Error("invite-room-move-log-layout-unavailable");
  }
}

export const MATCH_WRITER_SCHEMA = `
CREATE TABLE IF NOT EXISTS timer_handoff_control (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  revision INTEGER NOT NULL CHECK(revision >= 0),
  phase TEXT NOT NULL CHECK(phase IN ('open', 'draining', 'copying', 'copied', 'sealing-empty')),
  incarnation TEXT NOT NULL,
  handoff_id TEXT,
  invite_id TEXT,
  ownership_json TEXT CHECK(ownership_json IS NULL OR json_valid(ownership_json)),
  copy_receipt_json TEXT CHECK(copy_receipt_json IS NULL OR json_valid(copy_receipt_json)),
  acknowledgement_json TEXT CHECK(acknowledgement_json IS NULL OR json_valid(acknowledgement_json)),
  empty_seal_json TEXT CHECK(empty_seal_json IS NULL OR json_valid(empty_seal_json)),
  fresh_local_layout INTEGER NOT NULL DEFAULT 0 CHECK(fresh_local_layout IN (0, 1)),
  completed_writers INTEGER NOT NULL DEFAULT 0 CHECK(completed_writers >= 0),
  failed_writers INTEGER NOT NULL DEFAULT 0 CHECK(failed_writers >= 0)
) STRICT;
CREATE TABLE IF NOT EXISTS timer_handoff_writers (
  writer_id TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL CHECK(revision >= 0),
  incarnation TEXT NOT NULL,
  kind TEXT NOT NULL,
  mutation_id TEXT NOT NULL,
  input_digest TEXT NOT NULL CHECK(length(input_digest) = 64),
  input_json TEXT NOT NULL CHECK(json_valid(input_json)),
  match_ids_json TEXT NOT NULL CHECK(json_valid(match_ids_json))
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS timer_handoff_writer_outcomes (
  writer_id TEXT PRIMARY KEY NOT NULL,
  mutation_id TEXT NOT NULL,
  input_digest TEXT NOT NULL CHECK(length(input_digest) = 64),
  revision INTEGER NOT NULL CHECK(revision >= 0),
  incarnation TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('committed', 'completed', 'failed')),
  business_outcome TEXT NOT NULL CHECK(business_outcome IN ('committed', 'unknown')),
  result_json TEXT NOT NULL CHECK(json_valid(result_json)),
  evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json))
) STRICT, WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS timer_handoff_writer_outcome_update_immutable
BEFORE UPDATE ON timer_handoff_writer_outcomes
BEGIN SELECT RAISE(ABORT, 'timer-writer-outcome-immutable'); END;
CREATE TRIGGER IF NOT EXISTS timer_handoff_writer_outcome_delete_immutable
BEFORE DELETE ON timer_handoff_writer_outcomes
BEGIN SELECT RAISE(ABORT, 'timer-writer-outcome-immutable'); END;
CREATE TABLE IF NOT EXISTS timer_handoff_writer_reconciliations (
  writer_id TEXT PRIMARY KEY NOT NULL,
  original_incarnation TEXT NOT NULL,
  reconciled_incarnation TEXT NOT NULL,
  outcome_status TEXT NOT NULL CHECK(outcome_status IN ('committed', 'completed', 'failed')),
  evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json))
) STRICT, WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS timer_handoff_writer_reconciliation_update_immutable
BEFORE UPDATE ON timer_handoff_writer_reconciliations
BEGIN SELECT RAISE(ABORT, 'timer-writer-reconciliation-immutable'); END;
CREATE TRIGGER IF NOT EXISTS timer_handoff_writer_reconciliation_delete_immutable
BEFORE DELETE ON timer_handoff_writer_reconciliations
BEGIN SELECT RAISE(ABORT, 'timer-writer-reconciliation-immutable'); END;
CREATE TABLE IF NOT EXISTS timer_handoff_write_context (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  writer_id TEXT,
  revision INTEGER NOT NULL,
  incarnation TEXT NOT NULL,
  handoff_id TEXT,
  mode TEXT NOT NULL CHECK(mode IN ('writer', 'copy'))
) STRICT;
CREATE TRIGGER IF NOT EXISTS timer_handoff_revision_monotonic
BEFORE UPDATE ON timer_handoff_control
WHEN NEW.revision < OLD.revision
BEGIN SELECT RAISE(ABORT, 'timer-handoff-revision-regression'); END;
`;

export function matchWriterGuardDrops(): string {
  return MATCH_WRITER_TABLES.flatMap((table) =>
    ["INSERT", "UPDATE", "DELETE"].map(
      (operation) =>
        `DROP TRIGGER IF EXISTS ${table}_timer_handoff_${operation.toLowerCase()};`,
    ),
  ).join("\n");
}

function writeGuards(table: string) {
  return ["INSERT", "UPDATE", "DELETE"].map(
    (
      operation,
    ) => `CREATE TRIGGER IF NOT EXISTS ${table}_timer_handoff_${operation.toLowerCase()}
BEFORE ${operation} ON ${table}
WHEN NOT EXISTS (
  SELECT 1 FROM timer_handoff_write_context w
  JOIN timer_handoff_control c ON c.singleton = w.singleton
  JOIN timer_handoff_writers r ON r.writer_id = w.writer_id
  WHERE w.singleton = 1 AND w.mode = 'writer' AND c.phase = 'open'
    AND w.incarnation = c.incarnation AND r.incarnation = c.incarnation
    AND w.revision = c.revision AND r.revision = c.revision
)
BEGIN SELECT RAISE(ABORT, 'timer-handoff-writer-fenced'); END;`,
  );
}

export function matchWriterWriteGuards(): string {
  return MATCH_WRITER_TABLES.flatMap(writeGuards).join("\n");
}

export function completionLayout(storage: DurableObjectStorage) {
  const rows = storage.sql
    .exec<{ sql: string }>(
      "SELECT sql FROM sqlite_schema WHERE tbl_name IN ('match_completions_canonical', 'match_completion_recovery_canonical') AND sql IS NOT NULL",
    )
    .toArray();
  if (!rows.length) return "absent";
  const expected = [
    ...completionSchema,
    ...writeGuards("match_completions_canonical"),
    ...writeGuards("match_completion_recovery_canonical"),
  ];
  const normalize = (sql: string) =>
    sql
      .replace(" IF NOT EXISTS", "")
      .replace(/;$/, "")
      .replace(/\s+/g, " ")
      .trim();
  const actual = new Set(rows.map(({ sql }) => normalize(sql)));
  return expected.every((sql) => actual.has(normalize(sql)))
    ? "verified"
    : "invalid";
}
