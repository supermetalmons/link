import type { GameSessionMatch } from "@mons/shared/game-sessions";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import {
  splitRoundActions,
  roundResult,
  appendRoundActions,
  isRoundAppend,
  type RoundDelta,
  type RoundSnapshot,
  type RoundResult,
} from "@mons/shared/round-sync";
import type { PlayerColor } from "@mons/shared/ids";
import type { CommittedMatchMove } from "./matchStateTypes.ts";
import { AuthApiFailure } from "./authErrors.ts";
import { decodeMoveLog } from "./matchRoundStorage.ts";

type StoredLog = {
  move_log: string | null;
  winner_uid: string | null;
  loser_uid: string | null;
};

function readRoundLog(
  sql: SqlStorage,
  { matchId, inviteId }: MatchSyncSnapshot,
  { revision, epoch }: { revision: number; epoch: number },
) {
  const [row] = sql
    .exec<StoredLog>(
      `SELECT r.move_log, c.winner_uid, c.loser_uid
       FROM match_state_revisions_canonical r
       LEFT JOIN match_completions_canonical c ON c.match_id = r.match_id
       WHERE r.match_id = ? AND r.revision = ?
         AND (r.move_log IS NULL) = (r.turn_fen IS NULL)
         AND (c.match_id IS NULL OR (c.revision = r.revision AND c.epoch = ? AND c.invite_id = ?
           AND c.winner_uid IS NOT NULL AND c.loser_uid IS NOT NULL
           AND json_extract(c.review_json, '$.result') IS NULL))`,
      matchId,
      revision,
      epoch,
      inviteId,
    )
    .toArray();
  if (!row) return;
  try {
    return {
      actions: row.move_log === null ? "" : decodeMoveLog(row.move_log),
      winnerUid: row.winner_uid,
      loserUid: row.loser_uid,
    };
  } catch (error) {
    if (!(error instanceof AuthApiFailure)) throw error;
  }
}

export type RoundProjection = {
  snapshot: RoundSnapshot;
  count: number;
  next: PlayerColor;
};

function seat({
  fen: _fen,
  flatMovesString: _moves,
  ...rest
}: GameSessionMatch) {
  return rest;
}

function resultOf(
  pair: MatchSyncSnapshot,
  winnerUid: string | null,
  loserUid: string | null,
): RoundResult | null | undefined {
  const {
    hostMatch: host,
    guestMatch: guest,
    hostPlayerId,
    guestPlayerId,
  } = pair;
  if (!host || !guest) return;
  if (winnerUid === null) return roundResult(host, guest, null);
  if (winnerUid === hostPlayerId && loserUid === guestPlayerId)
    return roundResult(host, guest, host.color);
  if (winnerUid === guestPlayerId && loserUid === hostPlayerId)
    return roundResult(host, guest, guest.color);
}

function snapshotOf(
  pair: MatchSyncSnapshot,
  actions: string,
  result: RoundResult | null,
): RoundSnapshot | undefined {
  const {
    inviteId,
    matchId,
    revision,
    hostPlayerId,
    guestPlayerId,
    hostMatch: host,
    guestMatch: guest,
  } = pair;
  if (!host || !guest || !guestPlayerId || host.color === guest.color) return;
  const white = host.color === "white" ? host : guest;
  const black = white === host ? guest : host;
  return {
    schemaVersion: 3,
    inviteId,
    matchId,
    revision,
    hostPlayerId,
    guestPlayerId,
    hostMatch: seat(host),
    guestMatch: seat(guest),
    actions,
    checkpoint: { white: white.fen, black: black.fen },
    result,
  };
}

// The log and result are usable only at the revision that supplied both seats.
export function readRoundProjection(
  sql: SqlStorage,
  pair: MatchSyncSnapshot,
  source: { revision: number; epoch: number },
): RoundProjection | undefined {
  if (!pair.hostMatch || !pair.guestMatch) return;
  const log = readRoundLog(sql, pair, source);
  if (!log || (!log.actions && pair.hostMatch.fen !== pair.guestMatch.fen))
    return;
  const result = resultOf(pair, log.winnerUid, log.loserUid);
  if (result === undefined) return;
  const moves = splitRoundActions(log.actions);
  if (
    !moves ||
    moves[pair.hostMatch.color] !== pair.hostMatch.flatMovesString ||
    moves[pair.guestMatch.color] !== pair.guestMatch.flatMovesString
  )
    return;
  const snapshot = snapshotOf(pair, log.actions, result);
  if (snapshot) return { snapshot, count: moves.count, next: moves.next };
}

export function projectRoundMove(
  previous: RoundProjection,
  move: CommittedMatchMove,
  pair: MatchSyncSnapshot,
) {
  const { append, finished } = move;
  const { snapshot, count, next } = previous;
  if (
    !append ||
    snapshot.result ||
    move.value.color !== next ||
    move.playerId !==
      (snapshot.hostMatch.color === next
        ? snapshot.hostPlayerId
        : snapshot.guestPlayerId)
  )
    return;
  const continuing = !!snapshot.actions && !snapshot.actions.endsWith("|");
  if (append.startsWith("-") !== continuing) return;
  const suffix = continuing ? append.slice(1) : append;
  if (!isRoundAppend(suffix)) return;
  const log = appendRoundActions(snapshot.actions, next, count, suffix);
  const result = finished
    ? resultOf(pair, finished.winnerUid, finished.loserUid)
    : null;
  if (result === undefined) return;
  const current = snapshotOf(pair, log.actions, result);
  if (!current) return;
  const delta: RoundDelta = {
    schemaVersion: 3,
    type: "delta",
    inviteId: move.inviteId,
    matchId: move.matchId,
    baseRevision: snapshot.revision,
    revision: pair.revision,
    playerId: move.playerId,
    from: count,
    append: suffix,
    checkpoint: move.value.fen,
  };
  const projection: RoundProjection = {
    snapshot: current,
    count: log.count,
    next: log.next,
  };
  return { projection, delta: result ? undefined : delta };
}
