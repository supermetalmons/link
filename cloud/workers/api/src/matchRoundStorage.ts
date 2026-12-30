import { AuthApiFailure } from "./authErrors.ts";

// In the stored log, A through K represent coordinates 0 through 10.
// Lowercase FEN tokens, including older uncompressed locations, pass through on read.
const axis = "ABCDEFGHIJK";
const first = axis.charCodeAt(0);
const squares = Array.from(axis, (_, row) =>
  Array.from(axis, (_, column) => `l${row},${column}`),
);

export function encodeMoveLog(value: string) {
  return value.replace(
    /l(10|[0-9]),(10|[0-9])/g,
    (_, row: string, column: string) =>
      axis[Number(row)]! + axis[Number(column)]!,
  );
}

export function decodeMoveLog(value: string) {
  let result = "";
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const row = value.charCodeAt(i) - first;
    if (row < 0 || row >= axis.length) continue;
    const square = squares[row]![value.charCodeAt(i + 1) - first];
    if (!square)
      throw new AuthApiFailure(409, "failed-precondition", "match-invalid");
    result += value.slice(start, i) + square;
    i++;
    start = i + 1;
  }
  return result + value.slice(start);
}

export type AcceptedMoveWrite = {
  matchId: string;
  playerId: string;
  prior: number;
  record: string;
  append: string;
  turnFen: string;
};

export function writeAcceptedMove(
  sql: SqlStorage,
  { matchId, playerId, prior, record, append, turnFen }: AcceptedMoveWrite,
  recheckWriter?: () => void,
) {
  if (prior === Number.MAX_SAFE_INTEGER)
    throw new AuthApiFailure(
      409,
      "failed-precondition",
      "match-state-revision-exhausted",
    );
  const [updated] = sql
    .exec(
      "UPDATE match_state_records_canonical SET value_json = ? WHERE match_id = ? AND player_id = ? RETURNING 1 AS updated",
      record,
      matchId,
      playerId,
    )
    .toArray();
  if (!updated) throw new AuthApiFailure(404, "not-found", "match-not-found");
  recheckWriter?.();
  const encoded = encodeMoveLog(append);
  const revision =
    prior === 0
      ? sql.exec(
          `INSERT INTO match_state_revisions_canonical(match_id,revision,move_log,turn_fen)
         SELECT ?, 1, ?, ? WHERE NOT EXISTS (
           SELECT 1 FROM match_completions_canonical WHERE match_id = ?
         ) ON CONFLICT(match_id) DO NOTHING RETURNING revision`,
          matchId,
          encoded,
          turnFen,
          matchId,
        )
      : sql.exec(
          `UPDATE match_state_revisions_canonical
         SET revision = revision + 1, move_log = COALESCE(move_log, '') || ?, turn_fen = ?
         WHERE match_id = ? AND revision = ? AND NOT EXISTS (
           SELECT 1 FROM match_completions_canonical WHERE match_id = ?
         ) RETURNING revision`,
          encoded,
          turnFen,
          matchId,
          prior,
          matchId,
        );
  if (revision.toArray()[0]?.revision !== prior + 1)
    throw new AuthApiFailure(
      409,
      "failed-precondition",
      "match-state-revision-changed",
    );
}
