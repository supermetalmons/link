import {
  isMatchTimer,
  type IdleMatchTimer,
  type MatchTimer,
} from "./timers.js";
import type { Aura, EmojiId } from "./appearance.js";
import type { PlayerColor } from "./ids.js";
export type MatchSeedRecord<TGameVariant extends string = string> = {
  gameVariant: TGameVariant;
  fen: string;
};

export type FreshMatchRecord<
  TEmojiId = EmojiId,
  TAura = Aura,
  TGameVariant extends string = string,
  TColor extends string = "white" | "black",
> = {
  schemaVersion: 1;
  version: typeof CONTROLLER_VERSION;
  color: TColor;
  emojiId: TEmojiId;
  aura: TAura;
  gameVariant: TGameVariant;
  fen: string;
  status: "active";
  flatMovesString: "";
  timer: IdleMatchTimer;
};

export type MatchCreationRecord = {
  schemaVersion: 1;
  version: number;
  color: "white" | "black";
  emojiId: EmojiId;
  aura: Aura;
  gameVariant: string;
  fen: string;
  status: "active" | "surrendered";
  flatMovesString: string;
  timer: MatchTimer;
};

export type MatchHistoryRecord = {
  color?: unknown;
  fen?: unknown;
  flatMovesString?: unknown;
};

export type MatchOutcomeRecord = MatchHistoryRecord & {
  status?: unknown;
  timer?: unknown;
};

export type MatchWinnerResolution =
  | {
      winner: "player" | "opponent";
      reason: "surrender-or-timer" | "winner-color";
    }
  | {
      winner: null;
      reason:
        | "missing-match"
        | "missing-color"
        | "invalid-colors"
        | "missing-fen"
        | "invalid-game"
        | "conflicting-results"
        | "pending";
    };

export type MatchRules = {
  Game: {
    fromFen(
      fen: string,
    ): { readonly winner: PlayerColor | undefined } | undefined;
  };
  resolveMatch: (
    submission: Record<PlayerColor, { fen: string; moves: readonly string[] }>,
  ) =>
    { kind: "winner"; winner: PlayerColor } | { kind: "ongoing" | "invalid" };
};

const CONTROLLER_VERSION = 2;
const MAX_MATCH_FEN_BYTES: 16384 = (16 * 1024) as 16384;
const MAX_MATCH_HISTORY_BYTES: 65536 = (64 * 1024) as 65536;
const MAX_MATCH_HISTORY_ENTRIES = 2_048;

function fitsBytes(value: unknown, limit: number): value is string {
  return (
    typeof value === "string" &&
    value.length <= limit &&
    (value.length * 3 <= limit ||
      new TextEncoder().encode(value).byteLength <= limit)
  );
}

function isMatchFenWithinLimit(value: unknown): value is string {
  return fitsBytes(value, MAX_MATCH_FEN_BYTES);
}

function isMatchHistoryWithinLimits(value: unknown): value is string {
  if (!fitsBytes(value, MAX_MATCH_HISTORY_BYTES)) return false;
  if (value.length < MAX_MATCH_HISTORY_ENTRIES) return true;
  let remaining = MAX_MATCH_HISTORY_ENTRIES;
  for (let i = value.indexOf("-"); i !== -1; i = value.indexOf("-", i + 1))
    if (--remaining === 0) return false;
  return true;
}

function buildFreshMatchRecord<
  TEmojiId,
  TAura,
  TGameVariant extends string,
  TColor extends string,
>({
  color,
  emojiId,
  aura,
  seed,
}: {
  color: TColor;
  emojiId: TEmojiId;
  aura: TAura;
  seed: MatchSeedRecord<TGameVariant>;
}): FreshMatchRecord<TEmojiId, TAura, TGameVariant, TColor> {
  return {
    schemaVersion: 1,
    version: CONTROLLER_VERSION,
    color,
    emojiId,
    aura,
    gameVariant: seed.gameVariant,
    fen: seed.fen,
    status: "active",
    flatMovesString: "",
    timer: { state: "idle" },
  };
}

function movesFromFlatString(value: unknown): string[] {
  return typeof value !== "string" || value === "" ? [] : value.split("-");
}

function submission(fen: string, record: MatchHistoryRecord) {
  return {
    fen,
    get moves() {
      return movesFromFlatString(record.flatMovesString);
    },
  };
}

export function resolveSurrenderOrTimer(
  player: MatchOutcomeRecord | null | undefined,
  opponent: MatchOutcomeRecord | null | undefined,
) {
  const lost =
    player?.status === "surrendered" ||
    (isMatchTimer(opponent?.timer) && opponent.timer.state === "finished");
  const won =
    opponent?.status === "surrendered" ||
    (isMatchTimer(player?.timer) && player.timer.state === "finished");
  if (won && lost)
    return { winner: null, reason: "conflicting-results" } as const;
  if (!won && !lost) return null;
  return {
    winner: won ? "player" : "opponent",
    reason: "surrender-or-timer",
  } as const;
}

export function resolveMatchOutcome(
  player: MatchOutcomeRecord | null | undefined,
  opponent: MatchOutcomeRecord | null | undefined,
  rules: MatchRules,
): MatchWinnerResolution {
  const external = resolveSurrenderOrTimer(player, opponent);
  if (external?.reason === "conflicting-results") return external;
  if (!player || !opponent) return { winner: null, reason: "missing-match" };
  const score = resolveScore(player, opponent, rules);
  if (!external) return score;
  if (score.winner && score.winner !== external.winner)
    return { winner: null, reason: "conflicting-results" };
  return external;
}

function resolveScore(
  player: MatchHistoryRecord,
  opponent: MatchHistoryRecord,
  { Game, resolveMatch }: MatchRules,
): MatchWinnerResolution {
  if (
    (player.color !== "white" && player.color !== "black") ||
    (opponent.color !== "white" && opponent.color !== "black")
  )
    return { winner: null, reason: "missing-color" };
  if (player.color === opponent.color)
    return { winner: null, reason: "invalid-colors" };
  if (
    typeof player.fen !== "string" ||
    !player.fen ||
    typeof opponent.fen !== "string" ||
    !opponent.fen
  )
    return { winner: null, reason: "missing-fen" };

  const own = submission(player.fen, player);
  const other = submission(opponent.fen, opponent);
  const result = resolveMatch(
    player.color === "white"
      ? { white: own, black: other }
      : { white: other, black: own },
  );
  if (result.kind === "winner") {
    const [winner, loser] =
      result.winner === player.color ? [own, other] : [other, own];
    if (
      Game.fromFen(winner.fen)?.winner !== result.winner ||
      !Game.fromFen(loser.fen)
    )
      return { winner: null, reason: "invalid-game" };
    return {
      winner: result.winner === player.color ? "player" : "opponent",
      reason: "winner-color",
    };
  }
  return {
    winner: null,
    reason: result.kind === "invalid" ? "invalid-game" : "pending",
  };
}

function buildOrderedMoveHistory(
  player: MatchHistoryRecord,
  opponent: MatchHistoryRecord,
  parseMoves: (value: unknown) => string[] = movesFromFlatString,
): { white: string[]; black: string[] } {
  if (player.color === "white") {
    return {
      white: parseMoves(player.flatMovesString),
      black: parseMoves(opponent.flatMovesString),
    };
  }
  return {
    white: parseMoves(opponent.flatMovesString),
    black: parseMoves(player.flatMovesString),
  };
}

function parseGameFromMatchData<TGame>(
  mons: { Game: { fromFen(fen: string): TGame | undefined } },
  matchData: MatchHistoryRecord | null | undefined,
): TGame | undefined {
  return typeof matchData?.fen === "string"
    ? mons.Game.fromFen(matchData.fen)
    : undefined;
}

function selectLaterGame<TGame extends { isLaterThan(other: TGame): boolean }>(
  playerGame: TGame | undefined,
  opponentGame: TGame | undefined,
): TGame | undefined {
  if (!playerGame) {
    return opponentGame;
  }
  if (!opponentGame) {
    return playerGame;
  }
  return playerGame.isLaterThan(opponentGame) ? playerGame : opponentGame;
}

export {
  CONTROLLER_VERSION,
  MAX_MATCH_FEN_BYTES,
  MAX_MATCH_HISTORY_BYTES,
  MAX_MATCH_HISTORY_ENTRIES,
  buildOrderedMoveHistory,
  buildFreshMatchRecord,
  isMatchFenWithinLimit,
  isMatchHistoryWithinLimits,
  movesFromFlatString,
  parseGameFromMatchData,
  selectLaterGame,
};
