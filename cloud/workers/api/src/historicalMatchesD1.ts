import {
  isHistoricalMatchPair,
  isReadHistoricalMatchRequest,
  MAX_MATCH_SCORE_BATCH,
  type HistoricalMatchPair,
  type ReadMatchScoresResponse,
} from "@mons/shared/game-sessions";
import {
  buildHistoricalMatchPair,
  getHistoricalMatchScore,
  type HistoricalMatchSource,
} from "./historicalMatches.ts";
import { canonicalJson } from "./canonicalJson.ts";

const HISTORICAL_MATCH_SCHEMA_VERSION = 1;
const SCORE_VERSION = 1;

type ArchiveHeader = {
  archived_at_ms: number;
  finalized_at_ms: number;
  match_id: string;
  revision: number;
  schema_version: number;
};

type HistoricalMatchRow = ArchiveHeader & {
  snapshot_json: string;
  source_kind: HistoricalMatchSource;
};

type ScoreRow = ArchiveHeader & {
  snapshot_json: string | null;
  score_white: number | null;
  score_black: number | null;
  score_host_color: "white" | "black" | null;
};

export type HistoricalMatchSnapshot = {
  archivedAtMs: number;
  finalizedAtMs: number;
  pair: HistoricalMatchPair;
  revision: number;
  source: HistoricalMatchSource;
};

export class HistoricalMatchConflict extends Error {
  constructor() {
    super("historical-match-conflict");
  }
}

export class HistoricalMatchCorruption extends Error {
  constructor() {
    super("historical-match-corrupt");
  }
}

function canonicalPair(pair: HistoricalMatchPair): HistoricalMatchPair | null {
  return buildHistoricalMatchPair({
    guestMatch: pair.guestMatch,
    guestPlayerId: pair.guestPlayerId,
    hostMatch: pair.hostMatch,
    hostPlayerId: pair.hostPlayerId,
    matchId: pair.matchId,
  });
}

function pairJson(pair: HistoricalMatchPair): string {
  return canonicalJson(pair, () => {
    throw new HistoricalMatchCorruption();
  });
}

function parsePair(matchId: string, snapshot: string): HistoricalMatchPair {
  let pair: unknown;
  try {
    pair = JSON.parse(snapshot) as unknown;
  } catch {
    throw new HistoricalMatchCorruption();
  }
  if (!isHistoricalMatchPair(pair) || pair.matchId !== matchId)
    throw new HistoricalMatchCorruption();
  return pair;
}

function validateHeader(row: ArchiveHeader) {
  if (
    row.schema_version !== HISTORICAL_MATCH_SCHEMA_VERSION ||
    !Number.isSafeInteger(row.revision) ||
    row.revision < 1 ||
    !Number.isSafeInteger(row.finalized_at_ms) ||
    row.finalized_at_ms < 0 ||
    !Number.isSafeInteger(row.archived_at_ms) ||
    row.archived_at_ms < row.finalized_at_ms
  ) {
    throw new HistoricalMatchCorruption();
  }
}

function parseRow(row: HistoricalMatchRow): HistoricalMatchSnapshot {
  validateHeader(row);
  return {
    archivedAtMs: row.archived_at_ms,
    finalizedAtMs: row.finalized_at_ms,
    pair: parsePair(row.match_id, row.snapshot_json),
    revision: row.revision,
    source: row.source_kind,
  };
}

function historicalMatchReadStatement(
  db: D1Database,
  inviteId: string,
  matchId: string,
): D1PreparedStatement {
  return db
    .prepare(
      `SELECT * FROM historical_match_pairs_canonical
       WHERE invite_id = ? AND match_id = ?`,
    )
    .bind(inviteId, matchId);
}

export async function readHistoricalMatchSnapshot(
  db: D1Database,
  inviteId: string,
  matchId: string,
): Promise<HistoricalMatchSnapshot | null> {
  const row = await historicalMatchReadStatement(
    db,
    inviteId,
    matchId,
  ).first<HistoricalMatchRow>();
  return row ? parseRow(row) : null;
}

function readScore(row: ScoreRow) {
  validateHeader(row);
  if (row.snapshot_json !== null)
    return getHistoricalMatchScore(parsePair(row.match_id, row.snapshot_json));
  const {
    score_white: white,
    score_black: black,
    score_host_color: hostColor,
  } = row;
  if (white === null || black === null) return null;
  return { white, black, ...(hostColor && { hostColor }) };
}

export async function readHistoricalMatchScores(
  db: D1Database,
  inviteId: string,
  matchIds: readonly string[],
): Promise<ReadMatchScoresResponse["scores"]> {
  if (matchIds.length === 0 || matchIds.length > MAX_MATCH_SCORE_BATCH)
    throw new TypeError("invalid-historical-match-batch");
  const { results } = await db
    .prepare(
      `SELECT match_id, revision, schema_version, finalized_at_ms, archived_at_ms,
              score_white, score_black, score_host_color,
              CASE WHEN score_version = ? AND score_revision = revision
                AND ((score_white IS NULL AND score_black IS NULL AND score_host_color IS NULL)
                  OR (score_white BETWEEN 0 AND 9007199254740991
                    AND score_black BETWEEN 0 AND 9007199254740991
                    AND (score_host_color IS NULL OR score_host_color IN ('white', 'black'))))
                THEN NULL ELSE snapshot_json END AS snapshot_json
       FROM historical_match_pairs_canonical
       WHERE invite_id = ? AND match_id IN (${matchIds.map(() => "?").join(", ")})`,
    )
    .bind(SCORE_VERSION, inviteId, ...matchIds)
    .all<ScoreRow>();
  const scores = new Map<string, ReadMatchScoresResponse["scores"][number]>();
  for (const row of results) {
    try {
      const score = readScore(row);
      if (score) scores.set(row.match_id, { matchId: row.match_id, ...score });
    } catch (error) {
      if (!(error instanceof HistoricalMatchCorruption)) throw error;
      console.error(
        JSON.stringify({
          event: "historical_match_score_skipped",
          inviteId,
          matchId: row.match_id,
          code: error.message,
        }),
      );
    }
  }
  return matchIds.flatMap((matchId) => scores.get(matchId) ?? []);
}

export async function writeHistoricalMatchSnapshot(
  db: D1Database,
  input: {
    archivedAtMs: number;
    expectedRevision?: number | null;
    finalizedAtMs: number;
    inviteId: string;
    pair: HistoricalMatchPair;
    source: HistoricalMatchSource;
  },
): Promise<HistoricalMatchSnapshot> {
  const pair = canonicalPair(input.pair);
  if (
    !isHistoricalMatchPair(input.pair) ||
    !pair ||
    !isReadHistoricalMatchRequest({
      inviteId: input.inviteId,
      matchId: pair.matchId,
    }) ||
    !Number.isSafeInteger(input.finalizedAtMs) ||
    input.finalizedAtMs < 0 ||
    !Number.isSafeInteger(input.archivedAtMs) ||
    input.archivedAtMs < input.finalizedAtMs ||
    (input.expectedRevision !== undefined &&
      input.expectedRevision !== null &&
      (!Number.isSafeInteger(input.expectedRevision) ||
        input.expectedRevision < 1))
  ) {
    throw new TypeError("invalid-historical-match-snapshot");
  }
  const snapshotJson = pairJson(pair);
  const score = getHistoricalMatchScore(pair);
  const results = await db.batch<HistoricalMatchRow>([
    db
      .prepare(
        `INSERT INTO historical_match_pairs_canonical (
         invite_id, match_id, snapshot_json, source_kind, finalized_at_ms,
         archived_at_ms, schema_version, revision,
         score_version, score_revision, score_white, score_black, score_host_color
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, 1, ?, ?, ?)
       ON CONFLICT (invite_id, match_id) DO UPDATE SET
         snapshot_json = excluded.snapshot_json,
         source_kind = excluded.source_kind,
         finalized_at_ms = excluded.finalized_at_ms,
         archived_at_ms = excluded.archived_at_ms,
         schema_version = excluded.schema_version,
         revision = historical_match_pairs_canonical.revision + 1,
         score_version = excluded.score_version,
         score_revision = historical_match_pairs_canonical.revision + 1,
         score_white = excluded.score_white,
         score_black = excluded.score_black,
         score_host_color = excluded.score_host_color
       WHERE excluded.source_kind = 'rating'
         AND historical_match_pairs_canonical.source_kind != 'rating'
         AND (? IS NULL OR historical_match_pairs_canonical.revision = ?)`,
      )
      .bind(
        input.inviteId,
        pair.matchId,
        snapshotJson,
        input.source,
        input.finalizedAtMs,
        input.archivedAtMs,
        HISTORICAL_MATCH_SCHEMA_VERSION,
        SCORE_VERSION,
        score?.white ?? null,
        score?.black ?? null,
        score?.hostColor ?? null,
        input.expectedRevision === null ? 0 : (input.expectedRevision ?? null),
        input.expectedRevision === null ? 0 : (input.expectedRevision ?? null),
      ),
    historicalMatchReadStatement(db, input.inviteId, pair.matchId),
  ]);
  const row = results[1]?.results[0];
  if (!row) throw new HistoricalMatchCorruption();
  const stored = parseRow(row);
  if (stored.source === "rating" && input.source !== "rating") return stored;
  if (input.source === "rating" && stored.source !== "rating") {
    throw new HistoricalMatchConflict();
  }
  const storedPair = canonicalPair(stored.pair);
  if (!storedPair) throw new HistoricalMatchCorruption();
  if (pairJson(storedPair) !== snapshotJson) {
    throw new HistoricalMatchConflict();
  }
  return stored;
}
