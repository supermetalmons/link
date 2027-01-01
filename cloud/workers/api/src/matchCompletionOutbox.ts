import { isAutoInviteId } from "@mons/shared/ids";
import { parseInviteMatchIndex } from "@mons/shared/rematches";
import {
  CompletionReviewRequired,
  type ReviewReason,
} from "./matchCompletionReview.ts";
import { summarizeError } from "./errorSummary.ts";
import type { MatchCompletion } from "./matchCompletion.ts";
import type {
  MatchSettlementTarget,
  MatchStateAuthority,
  MatchStatePair,
} from "./matchStateTypes.ts";

export type CompletionReceipt = MatchStateAuthority & {
  matchId: string;
  revision: number;
  winnerUid: string;
  loserUid: string;
  completedAtMs: number;
};

type RecordedResult =
  | CompletionReceipt
  | (Omit<CompletionReceipt, "winnerUid" | "loserUid"> & {
      winnerUid: null;
      loserUid: null;
    });

const DONE = 0;
const READY = 1;
const WAITING = 2;
const PAGE_SIZE = 8;
const recovering =
  "EXISTS (SELECT 1 FROM match_completion_recovery_canonical WHERE next_at_ms IS NOT NULL)";
const activeRating = `EXISTS (SELECT 1 FROM match_completions_canonical WHERE ratings = ${READY})`;
const retryDelay = (attempts: number) =>
  Math.min(60_000, 1000 * 2 ** Math.min(attempts, 6));
const destinations = ["ratings", "wagers", "event"] as const;
type Destination = (typeof destinations)[number];
type Review = Partial<Record<Destination | "result", ReviewReason>>;

type PendingCompletion = CompletionReceipt & {
  ratings: typeof DONE | typeof READY | typeof WAITING;
  wagers: typeof DONE | typeof READY;
  event: typeof DONE | typeof READY;
  attempts: number;
};

type CompletionDelivery = {
  read: (receipt: CompletionReceipt) => Promise<MatchCompletion>;
} & Record<Destination, (match: MatchCompletion) => Promise<void>>;

type ScheduleAlarm = (
  atMs: number,
  transaction: DurableObjectTransaction,
) => Promise<void>;

type Claim = {
  row: PendingCompletion;
  priorAlarm: number | null;
  retryAt: number;
};

type DueCompletion = Pick<
  PendingCompletion,
  "matchId" | "attempts" | "ratings"
> & { round: number };

export type HistoryRecovery = MatchStateAuthority & {
  anchor: number;
  beforeRound: number;
  attempts: number;
};

export class MatchCompletionOutbox {
  private dispatching: Promise<void> | null = null;

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly now: () => number,
    private readonly scheduleAlarm: ScheduleAlarm,
    private readonly onResultReview?: (matchId: string) => void,
  ) {}

  has(matchId: string): boolean {
    return (
      this.storage.sql
        .exec(
          "SELECT 1 FROM match_completions_canonical WHERE match_id = ?",
          matchId,
        )
        .toArray().length > 0
    );
  }

  needsHistory(inviteId: string, matchId: string): boolean {
    const anchor = parseInviteMatchIndex(inviteId, matchId);
    if (!anchor) return false;
    return !this.storage.sql
      .exec(
        `SELECT 1 FROM match_completion_recovery_canonical WHERE anchor = ?1
         UNION ALL SELECT 1 FROM match_completions_canonical
         WHERE round_index = ?1 - 1
           AND (round_index = 0 OR (next_at_ms IS NULL AND json_extract(review_json, '$.result') IS NULL))`,
        anchor,
      )
      .toArray().length;
  }

  requestHistory(
    { inviteId, epoch }: MatchStateAuthority,
    matchId: string,
    now: number,
  ): boolean {
    const anchor = parseInviteMatchIndex(inviteId, matchId);
    if (!anchor || !this.needsHistory(inviteId, matchId)) return false;
    this.storage.sql.exec(
      `INSERT INTO match_completion_recovery_canonical
      (anchor, invite_id, epoch, before_round, attempts, next_at_ms) VALUES (?1, ?2, ?3, ?1, 0, ?4)`,
      anchor,
      inviteId,
      epoch,
      now,
    );
    return true;
  }

  dueHistory(): HistoryRecovery | undefined {
    return this.storage.sql
      .exec<HistoryRecovery>(
        `SELECT anchor, invite_id AS inviteId, epoch, before_round AS beforeRound, attempts
         FROM match_completion_recovery_canonical WHERE next_at_ms <= ?
         ORDER BY next_at_ms, anchor LIMIT 1`,
        this.now(),
      )
      .toArray()[0];
  }

  async claimHistory(cursor: HistoryRecovery): Promise<boolean> {
    return this.storage.transaction(async (transaction) => {
      const now = this.now();
      const retryAt = now + retryDelay(cursor.attempts);
      const updated = this.storage.sql.exec(
        `UPDATE match_completion_recovery_canonical SET attempts = attempts + 1, next_at_ms = ?
         WHERE anchor = ? AND before_round = ? AND attempts = ? AND next_at_ms <= ?`,
        retryAt,
        cursor.anchor,
        cursor.beforeRound,
        cursor.attempts,
        now,
      );
      if (!updated.rowsWritten) return false;
      await this.scheduleAlarm(retryAt, transaction);
      return true;
    });
  }

  advanceHistory(
    cursor: HistoryRecovery,
    beforeRound: number | null,
    now: number,
    reviewMatchId: string | null,
  ): boolean {
    const result = this.storage.sql.exec(
      `UPDATE match_completion_recovery_canonical
       SET before_round = ?, next_at_ms = ?, attempts = 0, review_match_id = ?
       WHERE anchor = ? AND before_round = ? AND attempts = ? AND next_at_ms IS NOT NULL`,
      beforeRound ?? 0,
      beforeRound === null ? null : now,
      reviewMatchId,
      cursor.anchor,
      cursor.beforeRound,
      cursor.attempts + 1,
    );
    if (!result.rowsWritten) throw new Error("match-recovery-claim-lost");
    return beforeRound !== null || this.promoteRating(now);
  }

  private promoteRating(now: number) {
    return (
      this.storage.sql.exec(
        `UPDATE match_completions_canonical SET ratings = ${READY},
         next_at_ms = MIN(COALESCE(next_at_ms, ?1), ?1)
       WHERE round_index = (SELECT MIN(round_index) FROM match_completions_canonical WHERE ratings = ${WAITING})
         AND NOT ${recovering} AND NOT ${activeRating}`,
        now,
      ).rowsWritten > 0
    );
  }

  private enqueueRating(inviteId: string, round: number) {
    const { active, recoveringHistory } = this.storage.sql
      .exec<{ active: number | null; recoveringHistory: number }>(
        `SELECT (SELECT round_index FROM match_completions_canonical
          WHERE invite_id = ? AND ratings = ${READY}) AS active,
          ${recovering} AS recoveringHistory`,
        inviteId,
      )
      .one();
    if (active !== null) {
      if (active <= round) return WAITING;
      this.storage.sql.exec(
        `UPDATE match_completions_canonical SET ratings = ${WAITING},
           next_at_ms = CASE WHEN wagers = ${READY} OR event = ${READY} THEN next_at_ms END
         WHERE round_index = ?`,
        active,
      );
    }
    return recoveringHistory ? WAITING : READY;
  }

  private settlementStatus(matchId: string, target: MatchSettlementTarget) {
    return this.storage.sql
      .exec<{
        invite_id: string;
        epoch: number;
        revision: number;
        winner_uid: string | null;
        loser_uid: string | null;
        ratings: number;
        wagers: number;
        review: string | null;
      }>(
        `SELECT invite_id, epoch, revision, winner_uid, loser_uid, ratings, wagers,
          COALESCE(json_extract(review_json, '$.result'), json_extract(review_json, ?)) AS review
         FROM match_completions_canonical WHERE match_id = ?`,
        `$.${target}`,
        matchId,
      )
      .toArray()[0];
  }

  ratingDisposition(matchId: string): "waiting" | "review" | undefined {
    const row = this.settlementStatus(matchId, "ratings");
    if (row?.review) return "review";
    if (row?.ratings === WAITING) return "waiting";
  }

  settlementDisposition(
    pair: MatchStatePair,
    target: MatchSettlementTarget,
  ): MatchStatePair["settlementDisposition"] {
    const row = this.settlementStatus(pair.matchId, target);
    if (!row) return;
    if (
      row.review ||
      row.invite_id !== pair.inviteId ||
      row.epoch !== pair.epoch ||
      row.revision !== pair.revision ||
      !pair.playerMatch ||
      !pair.opponentMatch ||
      !(
        (row.winner_uid === pair.playerId &&
          row.loser_uid === pair.opponentId) ||
        (row.winner_uid === pair.opponentId && row.loser_uid === pair.playerId)
      )
    )
      return "review";
    return row[target] === DONE ? "done" : "waiting";
  }

  sealedResult(matchId: string) {
    const [row] = this.storage.sql
      .exec<{ completedAtMs: number; review: string | null }>(
        "SELECT completed_at_ms AS completedAtMs, json_extract(review_json, '$.result') AS review FROM match_completions_canonical WHERE match_id = ?",
        matchId,
      )
      .toArray();
    return (
      row && {
        completedAtMs: row.completedAtMs,
        quarantined: row.review !== null,
      }
    );
  }

  private retireTimer({ inviteId, matchId }: RecordedResult) {
    this.storage.sql.exec(
      `UPDATE match_state_effects_canonical
       SET state = 'completed', next_at_ms = NULL, completed_at_ms = ?
       WHERE effect_id = ? AND state = 'pending'`,
      this.now(),
      `timer:${inviteId}:${matchId}`,
    );
  }

  quarantine(receipt: RecordedResult, reason: "state-conflict"): void {
    this.insert(receipt, null, {
      result: reason,
      ratings: reason,
      wagers: reason,
      event: reason,
    });
    this.retireTimer(receipt);
    console.error({
      event: "match_completion_review",
      inviteId: receipt.inviteId,
      matchId: receipt.matchId,
      step: "result",
      reason,
    });
  }

  record(
    receipt: CompletionReceipt,
    { timerClaim = false, nextAtMs = receipt.completedAtMs } = {},
  ): void {
    this.insert(receipt, { timerClaim, nextAtMs }, null);
  }

  private insert(
    receipt: RecordedResult,
    delivery: { timerClaim: boolean; nextAtMs: number } | null,
    review: Review | null,
  ): void {
    const {
      inviteId,
      matchId,
      epoch,
      revision,
      winnerUid,
      loserUid,
      completedAtMs,
    } = receipt;
    const round = parseInviteMatchIndex(inviteId, matchId);
    if (round === null) throw new TypeError("invalid-completion-match");
    const ratings =
      delivery && isAutoInviteId(inviteId)
        ? this.enqueueRating(inviteId, round)
        : DONE;
    this.storage.sql.exec(
      `INSERT INTO match_completions_canonical
      (match_id, invite_id, epoch, revision, winner_uid, loser_uid, completed_at_ms, ratings, wagers, event, next_at_ms, attempts, round_index, review_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      matchId,
      inviteId,
      epoch,
      revision,
      winnerUid,
      loserUid,
      completedAtMs,
      ratings,
      Number(delivery !== null),
      Number(delivery !== null && !delivery.timerClaim),
      delivery?.nextAtMs ?? null,
      round,
      review && JSON.stringify(review),
    );
  }

  nextAt(): number | null {
    return this.storage.sql
      .exec<{ at: number | null }>(
        `SELECT MIN(due) AS at FROM (
          SELECT MIN(next_at_ms) AS due FROM match_completions_canonical WHERE next_at_ms IS NOT NULL
          UNION ALL SELECT MIN(next_at_ms) AS due FROM match_completion_recovery_canonical WHERE next_at_ms IS NOT NULL
        )`,
      )
      .one().at;
  }

  dispatch(
    delivery: CompletionDelivery,
    batch = this.dueBatch(),
  ): Promise<void> {
    return (this.dispatching ??= this.flush(delivery, batch).finally(() => {
      this.dispatching = null;
    }));
  }

  dueBatch(): DueCompletion[] {
    const batch = this.storage.sql
      .exec<DueCompletion>(
        `SELECT match_id AS matchId, round_index AS round, attempts, ratings FROM match_completions_canonical
         WHERE next_at_ms <= ? ORDER BY next_at_ms, round_index LIMIT ?`,
        this.now(),
        PAGE_SIZE,
      )
      .toArray();
    if (
      batch.length < PAGE_SIZE &&
      batch.some((row) => row.ratings === READY)
    ) {
      batch.push(
        ...this.storage.sql
          .exec<DueCompletion>(
            `SELECT match_id AS matchId, round_index AS round, attempts, ratings FROM match_completions_canonical
         WHERE ratings = ${WAITING} AND next_at_ms IS NULL ORDER BY round_index LIMIT ?`,
            PAGE_SIZE - batch.length,
          )
          .toArray(),
      );
    }
    return batch.sort((a, b) => a.round - b.round);
  }

  private async flush(
    delivery: CompletionDelivery,
    batch: DueCompletion[],
  ): Promise<void> {
    for (const { matchId, attempts } of batch) {
      const claim = await this.claim(matchId, attempts, this.now());
      if (claim) await this.deliver(claim, delivery);
    }
  }

  private async claim(matchId: string, attempts: number, due: number) {
    const retryAt = this.now() + retryDelay(attempts);
    return this.storage.transaction(
      async (transaction): Promise<Claim | null> => {
        const [row] = this.storage.sql
          .exec<PendingCompletion>(
            `UPDATE match_completions_canonical SET next_at_ms = ?, attempts = attempts + 1
           WHERE match_id = ? AND attempts = ? AND next_at_ms <= ?
           RETURNING match_id AS matchId, invite_id AS inviteId, epoch, revision,
             winner_uid AS winnerUid, loser_uid AS loserUid, completed_at_ms AS completedAtMs,
             ratings, wagers, event, attempts`,
            retryAt,
            matchId,
            attempts,
            due,
          )
          .toArray();
        if (!row) return null;
        const priorAlarm = await transaction.getAlarm();
        await this.scheduleAlarm(retryAt, transaction);
        return { row, priorAlarm, retryAt };
      },
    );
  }

  private async deliver(claim: Claim, delivery: CompletionDelivery) {
    const { row } = claim;
    const ownsRating = row.ratings === READY;
    const review: Review = {};
    const failed = (step: Destination | "read", error: unknown) => {
      const permanent = error instanceof CompletionReviewRequired;
      if (permanent) {
        if (step === "read") review.result = error.reason;
        for (const key of destinations) {
          if (!row[key] || (step !== "read" && step !== key)) continue;
          review[key] = error.reason;
          row[key] = DONE;
        }
      }
      console.error({
        event: permanent ? "match_completion_review" : "match_completion_retry",
        inviteId: row.inviteId,
        matchId: row.matchId,
        attempt: row.attempts,
        step,
        ...(permanent && { reason: error.reason }),
        error: summarizeError(error),
      });
    };
    let match: MatchCompletion;
    try {
      match = await delivery.read(row);
    } catch (error) {
      failed("read", error);
      if (!(error instanceof CompletionReviewRequired)) return;
      return this.finish(claim, ownsRating, review);
    }
    // An older round may have finished while the match was being read.
    if (ownsRating && this.ratingDisposition(row.matchId) === "waiting")
      row.ratings = WAITING;
    await Promise.all(
      destinations.map(async (step) => {
        if (row[step] !== READY) return;
        try {
          if (step !== "event" || match.invite.kind === "event")
            await delivery[step](match);
          row[step] = DONE;
        } catch (error) {
          if (
            step === "ratings" &&
            !(error instanceof CompletionReviewRequired) &&
            this.ratingDisposition(row.matchId) === "waiting"
          )
            row.ratings = WAITING;
          else failed(step, error);
        }
      }),
    );
    await this.finish(claim, ownsRating && row.ratings === DONE, review);
  }

  private async finish(
    { row, retryAt, priorAlarm }: Claim,
    advanceRatings: boolean,
    review: Review,
  ) {
    const pending = destinations.some((step) => row[step] === READY);
    const reasons = Object.keys(review).length ? JSON.stringify(review) : null;
    const reviewed = await this.storage.transaction(async (transaction) => {
      const updated = this.storage.sql.exec(
        `UPDATE match_completions_canonical
         SET ratings = CASE WHEN ?1 = ${DONE} THEN ${DONE} ELSE ratings END,
           wagers = ?2, event = ?3,
           next_at_ms = CASE WHEN ?2 = ${READY} OR ?3 = ${READY}
             OR (?1 != ${DONE} AND ratings = ${READY}) THEN ?4 END,
           review_json = CASE WHEN ?5 IS NULL THEN review_json ELSE json_patch(COALESCE(review_json, '{}'), ?5) END
         WHERE match_id = ? AND revision = ? AND attempts = ?`,
        row.ratings,
        row.wagers,
        row.event,
        retryAt,
        reasons,
        row.matchId,
        row.revision,
        row.attempts,
      );
      if (!updated.rowsWritten) return;
      if (review.result) this.retireTimer(row);
      if (advanceRatings) {
        const now = this.now();
        if (this.promoteRating(now)) await this.scheduleAlarm(now, transaction);
      }
      if (
        !pending &&
        priorAlarm === null &&
        this.nextAt() === null &&
        (await transaction.getAlarm()) === retryAt
      )
        await transaction.deleteAlarm();
      return !!review.result;
    });
    if (reviewed) this.onResultReview?.(row.matchId);
  }
}
