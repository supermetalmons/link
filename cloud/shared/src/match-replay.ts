import {
  isMoveHistoryPrefix,
  type HistoricalMatchPair,
} from "./game-sessions.js";
import type { PlayerColor } from "./ids.js";
import {
  type MatchRules,
  resolveMatchOutcome,
  movesFromFlatString,
  selectLaterGame,
  resolveSurrenderOrTimer,
} from "./match-protocol.js";

type MoveStreams = Record<PlayerColor, readonly string[]>;

type ReplayGame<Move extends { kind: "complete" }> = {
  readonly activeColor: PlayerColor;
  readonly winner: PlayerColor | undefined;
  playFen(input: string): Move | { kind: "invalid" };
};

export function replayMoves<Move extends { kind: "complete" }>(
  game: ReplayGame<Move>,
  moves: MoveStreams,
  options: {
    start?: Record<PlayerColor, number>;
    current?: () => boolean;
    onMove?: (color: PlayerColor, output: Move) => void;
    onInvalid?: (inputFen: string) => void;
    acceptWinner?: (winner: PlayerColor) => boolean;
  } = {},
): boolean {
  const cursor = { white: 0, black: 0, ...options.start };
  while (
    cursor.white < moves.white.length ||
    cursor.black < moves.black.length
  ) {
    if (options.current?.() === false) return false;
    const winner = game.winner;
    if (winner !== undefined)
      return (
        cursor[winner] === moves[winner].length &&
        options.acceptWinner?.(winner) === true
      );
    const color = game.activeColor;
    const input = moves[color][cursor[color]];
    if (input === undefined || input === "") return false;
    const output = game.playFen(input);
    if (output.kind !== "complete") {
      options.onInvalid?.(input);
      return false;
    }
    cursor[color]++;
    options.onMove?.(color, output);
  }
  return true;
}

type Position<Game> = ReplayGame<{ kind: "complete" }> & {
  readonly variant: string;
  readonly scores: Readonly<Record<PlayerColor, number>>;
  toFen(): string;
  isLaterThan(other: Game): boolean;
};

type ReconstructedMatch<Game> = {
  gameModel: Game;
  hostColor: PlayerColor | null;
  whiteMovesCount: number;
  blackMovesCount: number;
};

export type LiveReplayPrefix<Game> = {
  snapshot: HistoricalMatchPair;
  game: Omit<ReconstructedMatch<Game>, "hostColor">;
  needsUndoHistory?: (game: Game, input: string) => boolean;
};

function continuesPair(
  previous: HistoricalMatchPair,
  pair: HistoricalMatchPair,
) {
  const { hostMatch, guestMatch } = pair;
  return (
    previous.matchId === pair.matchId &&
    previous.hostPlayerId === pair.hostPlayerId &&
    previous.guestPlayerId === pair.guestPlayerId &&
    hostMatch &&
    guestMatch &&
    previous.hostMatch?.color === hostMatch.color &&
    previous.guestMatch?.color === guestMatch.color &&
    isMoveHistoryPrefix(
      previous.hostMatch.flatMovesString,
      hostMatch.flatMovesString,
    ) &&
    isMoveHistoryPrefix(
      previous.guestMatch.flatMovesString,
      guestMatch.flatMovesString,
    )
  );
}

export function reconstructMatch<Game extends Position<Game>>(
  pair: HistoricalMatchPair,
  rules: Pick<MatchRules, "resolveMatch"> & {
    Game: { fromFen(fen: string): Game | undefined };
    create: (variant: string) => Game;
  },
  mode: "archive" | "live" | "transition",
  onScore?: () => void,
  livePrefix?: LiveReplayPrefix<Game>,
): ReconstructedMatch<Game> | null {
  const { hostMatch, guestMatch } = pair;
  function parse(fen: string | undefined) {
    try {
      return fen ? rules.Game.fromFen(fen) : undefined;
    } catch {
      return undefined;
    }
  }

  const host = parse(hostMatch?.fen);
  const guest = parse(guestMatch?.fen);
  if (host?.winner || guest?.winner) onScore?.();
  const storedColor =
    (hostMatch?.color === "white" && guestMatch?.color === "black") ||
    (hostMatch?.color === "black" && guestMatch?.color === "white")
      ? hostMatch.color
      : null;
  if (mode !== "archive" && !storedColor) return null;
  if (
    mode === "transition" &&
    (!host || !guest || host.variant !== guest.variant)
  )
    return null;

  const positions = [host, guest].filter((game) => game !== undefined);
  const variants = new Set(positions.map((game) => game.variant));
  if (!variants.size && mode === "archive" && hostMatch)
    variants.add(hostMatch.gameVariant);

  const moves = (value: string | undefined) => {
    const entries = movesFromFlatString(value);
    return positions.length ? entries : entries.filter(Boolean);
  };
  const hostMoves = moves(hostMatch?.flatMovesString);
  const guestMoves = moves(guestMatch?.flatMovesString);
  const hasMoves = hostMoves.length + guestMoves.length > 0;
  const seats: (PlayerColor | null)[] =
    !storedColor && hasMoves ? ["white", "black"] : [storedColor];
  const replays: {
    round: ReconstructedMatch<Game>;
    exact: boolean;
    allSeen: boolean;
  }[] = [];

  if (
    typeof hostMatch?.flatMovesString === "string" &&
    typeof guestMatch?.flatMovesString === "string"
  ) {
    for (const variant of variants) {
      if (!variant) continue;
      const saved =
        mode === "transition"
          ? [hostMatch.fen, guestMatch.fen]
          : positions
              .filter((game) => game.variant === variant)
              .map((game) => game.toFen());
      for (const seat of seats) {
        const white = seat === "black" ? guestMoves : hostMoves;
        const black = seat === "black" ? hostMoves : guestMoves;
        const prefix =
          mode === "live" &&
          variants.size === 1 &&
          livePrefix?.game.gameModel.variant === variant &&
          livePrefix.game.gameModel.winner === undefined &&
          continuesPair(livePrefix.snapshot, pair)
            ? livePrefix
            : undefined;
        const game = prefix?.game.gameModel ?? rules.create(variant);
        const unseen = new Set(saved);
        const observe = () => {
          if (unseen.size) unseen.delete(game.toFen());
        };
        if (mode !== "live") observe();
        let missingTakeback = false;
        const complete = replayMoves(
          game,
          { white, black },
          {
            ...(prefix && {
              start: {
                white: prefix.game.whiteMovesCount,
                black: prefix.game.blackMovesCount,
              },
              onInvalid: (inputFen) => {
                missingTakeback =
                  prefix.needsUndoHistory?.(game, inputFen) ?? false;
              },
            }),
            ...(mode !== "live" && { onMove: observe }),
            acceptWinner: (winner) =>
              host?.variant === variant &&
              guest?.variant === variant &&
              (seat === winner ? hostMatch : guestMatch).fen === game.toFen(),
          },
        );
        // A position restored from FEN lacks takebacks before the cursor.
        if (missingTakeback)
          return reconstructMatch(pair, rules, mode, onScore);
        if (game.winner !== undefined) onScore?.();
        if (!complete) continue;
        const exact = saved.includes(game.toFen());
        replays.push({
          exact,
          allSeen: !unseen.size,
          round: {
            gameModel: game,
            hostColor: exact || hasMoves ? seat : null,
            whiteMovesCount: white.length,
            blackMovesCount: black.length,
          },
        });
      }
    }
  }

  const candidates =
    replays.length === 1 ? replays : replays.filter((r) => r.exact);
  const replay = candidates.length === 1 ? candidates[0] : undefined;
  if (!replay && variants.size > 1) return null;
  const hostColor = replay?.round.hostColor ?? null;
  const external = resolveSurrenderOrTimer(hostMatch, guestMatch)
    ? resolveMatchOutcome(
        hostMatch && hostColor ? { ...hostMatch, color: hostColor } : hostMatch,
        guestMatch && hostColor
          ? { ...guestMatch, color: hostColor === "white" ? "black" : "white" }
          : guestMatch,
        rules,
      )
    : null;
  if (external?.reason === "conflicting-results") return null;
  const consistent = (game: Game) =>
    !external ||
    game.winner === undefined ||
    (external.winner !== null &&
      hostColor !== null &&
      (game.winner === hostColor) === (external.winner === "player"));
  if (mode !== "archive")
    return replay?.exact &&
      (mode === "live" || replay.allSeen) &&
      consistent(replay.round.gameModel)
      ? replay.round
      : null;

  const saved = positions.filter(
    (position) =>
      (!replay || position.variant === replay.round.gameModel.variant) &&
      consistent(position),
  );

  function savedRound(gameModel: Game | undefined) {
    return gameModel
      ? { gameModel, hostColor, whiteMovesCount: 0, blackMovesCount: 0 }
      : null;
  }
  if (replay && consistent(replay.round.gameModel)) {
    const game = replay.round.gameModel;
    if (replay.allSeen || (replay.exact && game.winner !== undefined))
      return replay.round;
    if (replay.exact) {
      const later = saved.find((position) => position.toFen() !== game.toFen());
      if (
        later &&
        (later.winner !== undefined ||
          (external &&
            later.isLaterThan(game) &&
            later.scores.white >= game.scores.white &&
            later.scores.black >= game.scores.black))
      )
        return savedRound(later);
      return replay.round;
    }
  }
  const [first, second] = saved;
  if (first?.winner && second?.winner && first.winner !== second.winner)
    return null;
  return savedRound(selectLaterGame(first, second));
}
