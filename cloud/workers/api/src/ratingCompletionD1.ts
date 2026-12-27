import type {
  MatchRatingStats,
  MatchRatingsWireResponse,
  RatingUpdateRequest,
} from "@mons/shared/ratings";
import {
  readMutableRatingProfiles,
  type CanonicalMutableProfileSnapshot,
} from "./profileMutableD1.ts";
import { AuthApiFailure } from "./authErrors.ts";
import { parseCanonicalRatingUpdateRow } from "./profileCanonical/accounting.ts";
import type { CanonicalRatingUpdateSnapshot } from "./profileCanonical/types.ts";

function publicStats(
  snapshot: CanonicalMutableProfileSnapshot | undefined,
): Required<MatchRatingStats> | null {
  if (!snapshot) return null;
  const { id, rating, nonce, totalManaPoints, win } = snapshot.profile;
  return {
    id,
    rating,
    nonce,
    totalManaPoints,
    win,
    profileRevision: snapshot.revision,
  };
}

export async function readMatchRatings(
  db: D1Database,
  request: RatingUpdateRequest,
): Promise<MatchRatingsWireResponse> {
  const { inviteId, matchId, playerId, opponentId } = request;
  const completed = await db
    .prepare(
      `SELECT 1 FROM rating_updates_canonical
       WHERE operation_id = ?1 AND invite_id = ?2 AND match_id = ?3 AND status = 'done'
       AND ((player_id = ?4 AND opponent_id = ?5) OR (player_id = ?5 AND opponent_id = ?4))`,
    )
    .bind(`${inviteId}__${matchId}`, inviteId, matchId, playerId, opponentId)
    .first();
  if (!completed) return { ...request, ok: true, state: "pending" };
  const { player, opponent } = await readMutableRatingProfiles(db, {
    playerLoginUid: playerId,
    opponentLoginUid: opponentId,
  });
  return {
    ...request,
    ok: true,
    state: "settled",
    player: publicStats(player?.profile),
    opponent: publicStats(opponent?.profile),
  };
}

export async function readRatingCompletion(
  db: D1Database,
  inviteId: string,
  matchId: string,
): Promise<boolean> {
  try {
    const row = await db
      .prepare(
        `SELECT EXISTS (
            SELECT 1 FROM rating_updates_canonical
            WHERE operation_id = ? AND invite_id = ? AND match_id = ?
              AND status = 'done'
          ) OR EXISTS (
            SELECT 1 FROM rating_completions_canonical
            WHERE invite_id = ? AND match_id = ?
          ) AS completed`,
      )
      .bind(`${inviteId}__${matchId}`, inviteId, matchId, inviteId, matchId)
      .first<{ completed: number }>();
    if (!row || (row.completed !== 0 && row.completed !== 1)) {
      throw new Error("invalid-rating-completion");
    }
    return row.completed === 1;
  } catch {
    throw new AuthApiFailure(
      503,
      "unavailable",
      "rating-completions-unavailable",
    );
  }
}

export async function readRatingLeaseSnapshot(
  db: D1Database,
  inviteId: string,
  matchId: string,
): Promise<{
  snapshot: CanonicalRatingUpdateSnapshot | null;
  legacyCompleted: boolean;
}> {
  let row: Record<string, unknown> | null;
  try {
    row = await db
      .prepare(
        `SELECT rating.*, EXISTS (
           SELECT 1 FROM rating_completions_canonical
           WHERE invite_id = ? AND match_id = ?
         ) AS legacy_completed
         FROM (SELECT ? AS operation_id) requested
         LEFT JOIN rating_updates_canonical rating
           ON rating.operation_id = requested.operation_id`,
      )
      .bind(inviteId, matchId, `${inviteId}__${matchId}`)
      .first<Record<string, unknown>>();
    if (!row || (row.legacy_completed !== 0 && row.legacy_completed !== 1)) {
      throw new Error("invalid-rating-completion");
    }
  } catch {
    throw new AuthApiFailure(
      503,
      "unavailable",
      "rating-completions-unavailable",
    );
  }
  return {
    snapshot:
      row.operation_id === null ? null : parseCanonicalRatingUpdateRow(row),
    legacyCompleted: row.legacy_completed === 1,
  };
}
