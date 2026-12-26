import { AuthApiFailure } from "./authErrors.ts";
import { getApprovedRematchIndices } from "@mons/shared/rematches";
import {
  inviteMatchesParticipants,
  inviteRematchState,
  type InviteDocument,
} from "@mons/shared/invite-records";
import {
  readStoredTimerClaim,
  type RetainedTimerClaim,
} from "./matchClaimCodec.ts";
import { completionVerdict } from "./matchCompletion.ts";
import type {
  MatchCompletionOutbox,
  CompletionReceipt,
  HistoryRecovery,
} from "./matchCompletionOutbox.ts";
import type { MatchDocument } from "./matchRecordCodec.ts";
import type { MatchStateAuthority } from "./matchStateTypes.ts";

type Winner = Pick<CompletionReceipt, "winnerUid" | "loserUid">;
export type MatchSide = { uid: string; match: MatchDocument };
export type FinishedMatch = {
  kind: "finished";
  result: Winner;
  timer?: { actor: MatchSide; opponent: MatchSide };
};
const RECOVERY_PAGE_SIZE = 8;
export type HistoryPage = {
  invite: InviteDocument;
  rounds: { matchId: string; index: number }[];
};

export function historyPage(
  cursor: HistoryRecovery,
  invite: InviteDocument,
): HistoryPage {
  const approved = getApprovedRematchIndices(inviteRematchState(invite));
  let low = 0,
    high = approved.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (approved[mid]! < cursor.beforeRound) low = mid + 1;
    else high = mid;
  }
  const rounds: HistoryPage["rounds"] = [];
  while (rounds.length < RECOVERY_PAGE_SIZE) {
    const index = low ? approved[--low]! : 0;
    rounds.push({
      index,
      matchId: index ? cursor.inviteId + index : cursor.inviteId,
    });
    if (!index) break;
  }
  return { invite, rounds };
}

export type MatchPhase =
  | { kind: "ongoing" | "incomplete" | "blocked" }
  | { kind: "conflict" }
  | FinishedMatch;

export function matchPhase(players: readonly MatchSide[]): MatchPhase {
  const [first, second] = players;
  if (first && second) {
    const { winner, reason } = completionVerdict(first.match, second.match);
    if (winner) {
      const [actor, opponent] =
        winner === "player" ? [first, second] : [second, first];
      return {
        kind: "finished",
        result: { winnerUid: actor.uid, loserUid: opponent.uid },
        ...(actor.match.timer.state === "finished" && {
          timer: { actor, opponent },
        }),
      };
    }
    if (reason === "conflicting-results") return { kind: "conflict" };
    if (reason === "pending") return { kind: "ongoing" };
  }
  const terminal = players.some(
    ({ match }) =>
      match.status === "surrendered" || match.timer.state === "finished",
  );
  return { kind: terminal ? "blocked" : "incomplete" };
}

export function requireUnfinished(phase: MatchPhase, reason: string) {
  if (phase.kind !== "ongoing" && phase.kind !== "incomplete")
    throw new AuthApiFailure(409, "failed-precondition", reason);
}

function conflict(): never {
  throw new AuthApiFailure(
    409,
    "failed-precondition",
    "match-state-event-claim-conflict",
  );
}

export class MatchFinalization {
  nextAtMs: number | null = null;

  constructor(
    private readonly sql: SqlStorage,
    private readonly completions: MatchCompletionOutbox,
    private readonly authority: MatchStateAuthority,
    private readonly players: (matchId: string) => readonly MatchSide[],
    private readonly resultConflict: (
      matchId: string,
      phase: FinishedMatch,
      claim: RetainedTimerClaim,
      nowMs: number,
    ) => boolean,
    readonly nowMs: number,
  ) {}

  includeDeadline(atMs: number | null): void {
    if (atMs !== null && (this.nextAtMs === null || atMs < this.nextAtMs))
      this.nextAtMs = atMs;
  }

  private evidence(matchId: string, winner: Winner | null) {
    const { inviteId, epoch } = this.authority;
    const [row] = this.sql
      .exec<{
        revision: number;
        sealed_revision: number | null;
        invite_id: string | null;
        epoch: number | null;
        winner_uid: string | null;
        loser_uid: string | null;
        completed_at_ms: number | null;
        review: string | null;
        claim_json: string | null;
        timer_effect: number;
      }>(
        `SELECT r.revision, c.revision AS sealed_revision, c.invite_id, c.epoch,
         c.winner_uid, c.loser_uid, c.completed_at_ms, json_extract(c.review_json, '$.result') AS review,
         t.value_json AS claim_json,
         EXISTS(SELECT 1 FROM match_state_effects_canonical WHERE effect_id = ?) AS timer_effect
       FROM match_state_revisions_canonical r
       LEFT JOIN match_completions_canonical c ON c.match_id = r.match_id
       LEFT JOIN match_state_claims_canonical t ON t.match_id = r.match_id
       WHERE r.match_id = ?`,
        `timer:${inviteId}:${matchId}`,
        matchId,
      )
      .toArray();
    if (!row) return null;
    if (
      row.sealed_revision !== null &&
      (row.invite_id !== inviteId ||
        row.epoch !== epoch ||
        row.revision !== row.sealed_revision ||
        row.winner_uid !== (winner?.winnerUid ?? null) ||
        row.loser_uid !== (winner?.loserUid ?? null))
    )
      conflict();
    const claim =
      row.claim_json === null ? null : readStoredTimerClaim(row.claim_json);
    return {
      revision: row.revision,
      sealedAtMs: row.completed_at_ms,
      quarantined: row.review !== null,
      claim,
      timerEffect: Boolean(row.timer_effect),
    };
  }

  seal(
    matchId: string,
    phase: MatchPhase,
    source: "retained" | "history" | "validated-timer" = "retained",
  ) {
    if (phase.kind !== "finished" && phase.kind !== "conflict") return null;
    const evidence = this.evidence(
      matchId,
      phase.kind === "finished" ? phase.result : null,
    );
    if (!evidence) return null;
    if (evidence.sealedAtMs !== null)
      return {
        completedAtMs: evidence.sealedAtMs,
        quarantined: evidence.quarantined,
      };
    const completedAtMs = evidence.claim?.claimedAtMs ?? this.nowMs;
    const receipt = {
      inviteId: this.authority.inviteId,
      epoch: this.authority.epoch,
      matchId,
      revision: evidence.revision,
      completedAtMs,
    };
    if (source !== "history") this.requestHistory(matchId);
    if (
      phase.kind === "conflict" ||
      (source !== "validated-timer" &&
        this.resultConflict(matchId, phase, evidence.claim, this.nowMs))
    ) {
      const result =
        phase.kind === "finished"
          ? phase.result
          : { winnerUid: null, loserUid: null };
      this.completions.quarantine({ ...receipt, ...result }, "state-conflict");
      return { completedAtMs, quarantined: true };
    }
    this.completions.record(
      { ...receipt, ...phase.result },
      {
        timerClaim: evidence.timerEffect,
        nextAtMs: this.nowMs,
      },
    );
    this.includeDeadline(this.nowMs);
    return { completedAtMs, quarantined: false };
  }

  private requestHistory(matchId: string): void {
    if (this.completions.requestHistory(this.authority, matchId, this.nowMs))
      this.includeDeadline(this.nowMs);
  }

  recoverPage(cursor: HistoryRecovery, page: HistoryPage): void {
    const { invite, rounds } = page;
    const anchor = cursor.inviteId + cursor.anchor;
    let current = anchor;
    let review: string | null = null;
    let next: number | null = null;
    try {
      const actors = this.players(anchor);
      if (
        !actors.length ||
        actors.some(
          ({ uid }) => uid !== invite.hostId && uid !== invite.guestId,
        )
      )
        conflict();
      for (const { matchId, index } of rounds) {
        current = matchId;
        if (this.completions.has(matchId)) break;
        const players = this.players(matchId);
        const [first, second] = players;
        if (
          !first ||
          !second ||
          !inviteMatchesParticipants(invite, first.uid, second.uid)
        )
          break;
        const receipt = this.seal(matchId, matchPhase(players), "history");
        if (!receipt) break;
        if (receipt.quarantined) {
          review = matchId;
          break;
        }
        if (index && matchId === rounds.at(-1)?.matchId) next = index;
      }
    } catch (error) {
      if (
        !(error instanceof AuthApiFailure && error.status === 409) &&
        !(
          error instanceof TypeError &&
          ["match-state-invalid-record", "match-state-invalid-claim"].includes(
            error.message,
          )
        )
      )
        throw error;
      review = current;
      console.error({
        event: "match_completion_review",
        inviteId: cursor.inviteId,
        matchId: current,
        step: "history",
        reason: "state-conflict",
      });
    }
    if (this.completions.advanceHistory(cursor, next, this.nowMs, review))
      this.includeDeadline(this.nowMs);
  }

  observeRound(matchId: string): void {
    const players = this.players(matchId);
    if (!players.length) return;
    const phase = matchPhase(players);
    if (phase.kind === "finished" || phase.kind === "conflict")
      this.seal(matchId, phase);
    else this.requestHistory(matchId);
  }
}
