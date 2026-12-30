import {
  countMoveHistory,
  type GameSessionMatch,
} from "@mons/shared/game-sessions";
import { Game, type Color } from "mons-rules/rules";
import type { ProposedAction } from "./matchStateLogic.ts";
import { movesFromFlatString } from "@mons/shared/match-protocol";
import { replayMoves } from "@mons/shared/match-replay";
import { decodeMoveLog } from "./matchRoundStorage.ts";
import { AuthApiFailure } from "./authErrors.ts";
import type { MatchSide, FinishedMatch } from "./matchFinalization.ts";

export type RoundLog = {
  move_log: string | null;
  turn_fen: string | null;
};

type Seats = Record<Color, MatchSide>;
const REPLAY_CHECKPOINT_INTERVAL = 32;

export type VerifiedRound = {
  seats: Seats;
  counts: Record<Color, number>;
  game: Game;
  turnFen: string;
  turnStarted: boolean;
};

function invalid(): never {
  throw new AuthApiFailure(409, "failed-precondition", "match-invalid");
}

function illegal(): never {
  throw new AuthApiFailure(409, "failed-precondition", "match-move-illegal");
}

function play(game: Game, input: string, reject: () => never) {
  const result = game.playFen(input);
  if (result.kind !== "complete" || result.inputFen !== input) reject();
}

type SavedPosition = Pick<GameSessionMatch, "fen" | "flatMovesString">;

export function replaySavedPositions(
  white: SavedPosition,
  black: SavedPosition,
) {
  // Older records can carry a default variant label and a join-time position.
  const variant = Game.fromFen(white.fen)?.variant;
  if (!variant) invalid();
  return replayStoredRound(
    variant,
    { white: white.fen, black: black.fen },
    {
      white: movesFromFlatString(white.flatMovesString),
      black: movesFromFlatString(black.flatMovesString),
    },
  );
}

function importRound(seats: Seats) {
  const { prefix, ...state } = replaySavedPositions(
    seats.white.match,
    seats.black.match,
  );
  return { round: { seats, ...state }, prefix };
}

export function replayStoredRound(
  variant: Game["variant"],
  positions: Record<Color, string>,
  moves: Record<Color, readonly string[]>,
) {
  let game = new Game({ variant });
  let turnFen = game.toFen();
  const unseen = new Set([positions.white, positions.black]);
  unseen.delete(turnFen);
  const entries: string[] = [];
  let tracked = 0;
  let turnStarted = false;
  const cursor = { white: 0, black: 0 };
  const replayed = replayMoves<
    Extract<ReturnType<Game["playFen"]>, { kind: "complete" }>
  >(
    {
      get activeColor() {
        return game.activeColor;
      },
      get winner() {
        return game.winner;
      },
      playFen(input) {
        return game.playFen(input);
      },
    },
    moves,
    {
      onMove(color, output) {
        if (output.inputFen !== moves[color][cursor[color]++]) invalid();
        if (turnStarted) entries.push("-");
        entries.push(output.inputFen);
        tracked++;
        turnStarted = game.activeColor === color;
        if (!turnStarted) {
          turnFen = game.toFen();
          unseen.delete(turnFen);
          entries.push("|");
          // Undo copies the engine's tracking list. Bound it during import and start the live turn clean.
          if (
            !game.winner &&
            (tracked >= REPLAY_CHECKPOINT_INTERVAL ||
              cursor[color] === moves[color].length)
          ) {
            game = Game.fromFen(turnFen) ?? invalid();
            tracked = 0;
          }
        } else if (unseen.size) unseen.delete(game.toFen());
      },
      acceptWinner: (winner) => positions[winner] === game.toFen(),
    },
  );
  const head = game.toFen();
  if (
    !replayed ||
    unseen.size ||
    (positions.white !== head && positions.black !== head)
  )
    invalid();
  return {
    counts: cursor,
    game,
    turnFen,
    turnStarted,
    prefix: entries.join(""),
  };
}

function readLivePosition(fen: string) {
  const game = Game.fromFen(fen);
  if (
    !game ||
    game.winner ||
    game.activeColor !== (game.turnNumber % 2 ? "white" : "black")
  )
    invalid();
  return game;
}

export function restoreRound(players: MatchSide[], log?: RoundLog) {
  const white = players.find((side) => side.match.color === "white");
  const black = players.find((side) => side.match.color === "black");
  if (players.length !== 2 || !white || !black || white.uid === black.uid)
    invalid();
  const seats = { white, black };
  if (!log || (log.move_log === null && log.turn_fen === null))
    return importRound(seats);
  if (!log.move_log || !log.turn_fen) invalid();
  const game = readLivePosition(log.turn_fen);

  // A pipe ends a turn. White owns the first turn, then the seats alternate.
  const moves = decodeMoveLog(log.move_log);
  const turns = moves.split("|");
  const active = game.activeColor;
  const previous = seats[active === "white" ? "black" : "white"].match;
  if (turns.length !== game.turnNumber) invalid();

  if (previous.fen !== log.turn_fen) {
    const restored = importRound(seats);
    if (restored.prefix !== moves || restored.round.turnFen !== log.turn_fen)
      invalid();
    return { round: restored.round, prefix: "" };
  }

  const histories: Record<Color, string[]> = { white: [], black: [] };
  for (const [index, turn] of turns.entries()) {
    if (!turn && index === turns.length - 1) break;
    if (!turn) invalid();
    histories[index % 2 ? "black" : "white"].push(turn);
  }
  const counts = { white: 0, black: 0 };
  for (const color of ["white", "black"] as const) {
    const history = histories[color].join("-");
    if (history !== seats[color].match.flatMovesString) invalid();
    counts[color] = countMoveHistory(history);
  }

  // FEN has no undo stack. Only the current turn's surviving actions can be undone.
  const tail = turns.at(-1)!;
  const activeFen = seats[active].match.fen;
  if (tail) {
    const stack: string[] = [];
    for (const input of tail.split("-")) {
      if (input === "z") {
        if (!stack.pop()) invalid();
      } else stack.push(input);
    }
    for (const input of stack) {
      if (game.activeColor !== active) invalid();
      play(game, input, invalid);
    }
    if (game.activeColor !== active || game.toFen() !== activeFen) invalid();
  } else if (activeFen !== log.turn_fen) {
    // Until this player moves, their record can still show a prior turn or join position.
    const saved = readLivePosition(activeFen);
    if (saved.variant !== game.variant || saved.turnNumber >= game.turnNumber)
      invalid();
  }
  return {
    round: { seats, counts, game, turnFen: log.turn_fen, turnStarted: !!tail },
    prefix: "",
  };
}

export function advanceRound(
  round: VerifiedRound,
  actorUid: string,
  actions: readonly ProposedAction[],
  prefix = "",
) {
  const { game, seats } = round;
  const color = game.activeColor;
  const actor = seats[color];
  if (game.winner)
    throw new AuthApiFailure(409, "failed-precondition", "match-move-finished");
  if (actor.uid !== actorUid || !actions.length) illegal();

  let fen = "";
  let suffix = "";
  for (const [input, expected] of actions) {
    if (game.activeColor !== color || game.winner) illegal();
    play(game, input, illegal);
    fen = game.toFen();
    if (expected !== undefined && expected !== fen) illegal();
    suffix = suffix ? suffix + "-" + input : input;
  }
  const history = actor.match.flatMovesString;
  const value = {
    ...actor.match,
    fen,
    flatMovesString: history ? history + "-" + suffix : suffix,
  };
  let append = prefix + (round.turnStarted ? "-" : "") + suffix;
  round.turnStarted = true;
  round.counts[color] += actions.length;
  const finished = scoreResult(game, seats);
  if (game.activeColor !== color && !finished) {
    // A new turn no longer needs the engine's verbose history or prior undo stack.
    append += "|";
    round.turnStarted = false;
    round.turnFen = fen;
    round.game = Game.fromFen(fen) ?? invalid();
  }
  actor.match = value;
  return { value, append, finished };
}

function scoreResult(game: Game, seats: Seats): FinishedMatch | undefined {
  const winner = game.winner;
  if (!winner) return;
  return {
    kind: "finished",
    result: {
      winnerUid: seats[winner].uid,
      loserUid: seats[winner === "white" ? "black" : "white"].uid,
    },
  };
}
