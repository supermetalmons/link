import type { CanonicalMutation } from "./types.ts";
import { ratingProjectionWriteRow, ratingWriteRow } from "./accounting.ts";
import { canonicalRowMutationStatement } from "./rowStatements.ts";
import { guardStatement } from "./guards.ts";
import { wagerReservationAdmissionGuards } from "../wagerReservationControl.ts";
import { stakeAccountWrites } from "../wagerStakeD1.ts";

type AccountingMutation = Extract<
  CanonicalMutation,
  {
    kind:
      | "insert-february-opponent"
      | "delete-february-opponent"
      | "insert-rating-update"
      | "update-rating-update"
      | "update-rating-projection"
      | "delete-rating-update"
      | "insert-wager-settlement";
  }
>;

function accountingMutationStatement(
  db: D1Database,
  mutation: AccountingMutation,
): D1PreparedStatement {
  switch (mutation.kind) {
    case "insert-february-opponent":
      return db
        .prepare(
          `INSERT INTO profile_february_opponents_canonical (
             profile_id, opponent_profile_id, recorded_at_ms
           ) VALUES (?, ?, ?)`,
        )
        .bind(
          mutation.profileId,
          mutation.opponentProfileId,
          mutation.recordedAtMs,
        );
    case "delete-february-opponent":
      return db
        .prepare(
          `DELETE FROM profile_february_opponents_canonical
           WHERE profile_id = ? AND opponent_profile_id = ?`,
        )
        .bind(mutation.profileId, mutation.opponentProfileId);
    case "insert-rating-update":
    case "update-rating-update":
      return canonicalRowMutationStatement(
        db,
        "rating_updates_canonical",
        "operation_id",
        ratingWriteRow(mutation.value),
        mutation.kind === "insert-rating-update",
      );
    case "update-rating-projection":
      return canonicalRowMutationStatement(
        db,
        "rating_updates_canonical",
        "operation_id",
        ratingProjectionWriteRow(mutation.value, mutation.projection),
        false,
      );
    case "delete-rating-update":
      return db
        .prepare("DELETE FROM rating_updates_canonical WHERE operation_id = ?")
        .bind(mutation.operationId);
    case "insert-wager-settlement":
      return db
        .prepare(
          `INSERT INTO wager_settlements_canonical (
             operation_id, fingerprint, winner_profile_id, loser_profile_id,
             material, count, applied_at_ms, outcome, revision
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        )
        .bind(
          mutation.value.operationId,
          mutation.value.fingerprint,
          mutation.value.winnerProfileId,
          mutation.value.loserProfileId,
          mutation.value.material,
          mutation.value.count,
          mutation.value.appliedAtMs,
          mutation.value.outcome,
        );
  }
}

export function buildAccountingMutationStatements(
  db: D1Database,
  mutation: AccountingMutation,
): D1PreparedStatement[] {
  const statement = accountingMutationStatement(db, mutation);
  if (mutation.kind !== "insert-wager-settlement" || !mutation.reservations)
    return [statement];
  const { admission, nowMs, releases, key, wagerRevision } =
    mutation.reservations;
  return [
    ...wagerReservationAdmissionGuards(db, admission, nowMs),
    guardStatement(
      db,
      "NOT EXISTS (SELECT 1 FROM invite_wager_states_canonical WHERE invite_id = ? AND match_id = ? AND revision = ?)",
      [key.inviteId, key.matchId, wagerRevision],
    ),
    ...releases.map(({ revision, change }) =>
      guardStatement(
        db,
        "NOT EXISTS (SELECT 1 FROM wager_frozen_balances_canonical WHERE player_uid = ? AND revision = ?)",
        [change.uid, revision],
      ),
    ),
    statement,
    ...releases.flatMap(({ change }) => stakeAccountWrites(db, change, nowMs)),
  ];
}
