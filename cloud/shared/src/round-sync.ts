import {
  countMoveHistory,
  isGameSessionMatch,
  type GameSessionMatch,
} from "./game-sessions.ts";
import type { PlayerColor } from "./ids.ts";
import {
  MAX_MATCH_HISTORY_BYTES,
  MAX_MATCH_HISTORY_ENTRIES,
  isMatchHistoryWithinLimits,
  resolveSurrenderOrTimer,
} from "./match-protocol.ts";
import type { MatchSyncSnapshot } from "./match-sync.ts";

export type RoundResult = {
  winner: PlayerColor;
  reason: "score" | "timer" | "surrender";
};
type Seat = Omit<GameSessionMatch, "fen" | "flatMovesString">;
export type RoundSnapshot = {
  schemaVersion: 3;
  inviteId: string;
  matchId: string;
  revision: number;
  hostPlayerId: string;
  guestPlayerId: string;
  hostMatch: Seat;
  guestMatch: Seat;
  actions: string;
  checkpoint: Record<PlayerColor, string>;
  result: RoundResult | null;
};
export type RoundDelta = {
  schemaVersion: 3;
  type: "delta";
  inviteId: string;
  matchId: string;
  revision: number;
  baseRevision: number;
  playerId: string;
  from: number;
  append: string;
  checkpoint: string;
};
export type OrderedHistory = Pick<RoundSnapshot, "actions" | "result"> & {
  count: number;
  next: PlayerColor;
};

const other = (color: PlayerColor): PlayerColor =>
  color === "white" ? "black" : "white";
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function validTurn(turn: string) {
  return (
    !!turn &&
    !turn.startsWith("-") &&
    !turn.endsWith("-") &&
    !turn.includes("--")
  );
}

// A pipe commits a turn, a dash continues it. Undo is an action at its own offset.
export function splitRoundActions(actions: string) {
  if (actions.length > 2 * MAX_MATCH_HISTORY_BYTES + 2) return null;
  const turns: { white: string[]; black: string[] } = { white: [], black: [] };
  let next: PlayerColor = "white";
  const counts = { white: 0, black: 0 };
  const groups = actions.split("|");
  if (groups.length > 2 * MAX_MATCH_HISTORY_ENTRIES + 1) return null;
  for (const [index, turn] of groups.entries()) {
    if (!turn && index === groups.length - 1) break;
    if (!validTurn(turn)) return null;
    counts[next] += countMoveHistory(turn);
    turns[next].push(turn);
    if (index < groups.length - 1) next = other(next);
  }
  const white = turns.white.join("-"),
    black = turns.black.join("-");
  if (!isMatchHistoryWithinLimits(white) || !isMatchHistoryWithinLimits(black))
    return null;
  return {
    white,
    black,
    next,
    count: counts.white + counts.black,
    counts,
    turnNumber: groups.length,
    tail: groups.at(-1)!,
  };
}

export function roundHeadColor(history: OrderedHistory) {
  return history.actions.endsWith("|") ? other(history.next) : history.next;
}

export function roundResult(
  host: GameSessionMatch,
  guest: GameSessionMatch,
  winner: PlayerColor | null,
): RoundResult | null | undefined {
  const ending = resolveSurrenderOrTimer(host, guest);
  if (winner === null) return ending ? undefined : null;
  if (!ending) return { winner, reason: "score" };
  if (!ending.winner) return;
  const side = ending.winner === "player" ? host : guest;
  if (side.color !== winner) return;
  return {
    winner,
    reason: side.timer.state === "finished" ? "timer" : "surrender",
  };
}

function validResult(
  result: unknown,
  host: GameSessionMatch,
  guest: GameSessionMatch,
): result is RoundResult | null {
  if (result === null) return roundResult(host, guest, null) === null;
  return (
    record(result) &&
    Object.keys(result).length === 2 &&
    (result.winner === "white" || result.winner === "black") &&
    typeof result.reason === "string" &&
    result.reason === roundResult(host, guest, result.winner)?.reason
  );
}

function readSeat(
  seat: unknown,
  checkpoint: Record<string, unknown>,
  moves: NonNullable<ReturnType<typeof splitRoundActions>>,
) {
  if (
    !record(seat) ||
    "fen" in seat ||
    "flatMovesString" in seat ||
    (seat.color !== "white" && seat.color !== "black")
  )
    return null;
  const match = {
    ...seat,
    fen: checkpoint[seat.color],
    flatMovesString: moves[seat.color],
  };
  return isGameSessionMatch(match) ? match : null;
}

export function projectRound(
  value: Record<string, unknown>,
): MatchSyncSnapshot | null {
  const { actions, checkpoint, result } = value;
  if (
    typeof actions !== "string" ||
    !record(checkpoint) ||
    Object.keys(checkpoint).length !== 2
  )
    return null;
  const moves = splitRoundActions(actions);
  if (!moves) return null;
  const hostMatch = readSeat(value.hostMatch, checkpoint, moves);
  const guestMatch = readSeat(value.guestMatch, checkpoint, moves);
  if (
    !hostMatch ||
    !guestMatch ||
    hostMatch.color === guestMatch.color ||
    !validResult(result, hostMatch, guestMatch)
  )
    return null;
  const { inviteId, matchId, revision, hostPlayerId, guestPlayerId } = value;
  if (
    typeof inviteId !== "string" ||
    typeof matchId !== "string" ||
    typeof revision !== "number" ||
    typeof hostPlayerId !== "string" ||
    typeof guestPlayerId !== "string"
  )
    return null;
  return {
    inviteId,
    matchId,
    revision,
    hostPlayerId,
    guestPlayerId,
    hostMatch,
    guestMatch,
    ordered: { actions, next: moves.next, count: moves.count, result },
  };
}

export function isRoundAppend(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > MAX_MATCH_HISTORY_BYTES + 1
  )
    return false;
  const turn = value.endsWith("|") ? value.slice(0, -1) : value;
  return (
    validTurn(turn) && !turn.includes("|") && isMatchHistoryWithinLimits(turn)
  );
}

export function appendRoundActions(
  base: string,
  next: PlayerColor,
  count: number,
  append: string,
) {
  const ends = append.endsWith("|");
  return {
    actions: base + (base && !base.endsWith("|") ? "-" : "") + append,
    next: ends ? other(next) : next,
    count: count + countMoveHistory(append),
  };
}

export function extendsRound(actions: string, base: string) {
  return (
    !base ||
    actions === base ||
    actions.startsWith(base.endsWith("|") ? base : base + "-")
  );
}

export function* roundInputs(actions: string, previousLength = 0) {
  let start = previousLength;
  if (start && actions[start] === "-") start++;
  for (let i = start; i < actions.length; i++) {
    const delimiter = actions[i];
    if (delimiter !== "-" && delimiter !== "|") continue;
    yield { input: actions.slice(start, i), endsTurn: delimiter === "|" };
    start = i + 1;
  }
  if (start < actions.length)
    yield { input: actions.slice(start), endsTurn: false };
}

export function unseenRoundInputs(
  { actions, count }: OrderedHistory,
  processed: number,
) {
  let remaining = count - processed;
  let start = actions.length;
  if (remaining > 0) {
    if (actions.endsWith("|")) start--;
    while (start > 0) {
      const previous = actions[start - 1];
      if ((previous === "-" || previous === "|") && --remaining === 0) break;
      start--;
    }
  }
  return roundInputs(actions, start);
}
