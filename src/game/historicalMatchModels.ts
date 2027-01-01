import { replayOrderedRound } from "./orderedReplay.ts";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import * as MonsRules from "mons-rules";
import type { ViewedRematch } from "./boardView";
import {
  reconstructMatch,
  type LiveReplayPrefix,
} from "@mons/shared/match-replay";
import { movesFromFlatString } from "@mons/shared/match-protocol";
import type {
  HistoricalMatchPair,
  Match,
  TrustedMatchPairGame,
} from "../connection/connectionModels";
import { createGameModelForStoredVariant } from "./gameVariants.ts";

const rules = {
  Game: MonsRules.Game,
  resolveMatch: MonsRules.resolveMatch,
  create: createGameModelForStoredVariant,
};

export const normalizePersistedMoveHistory = (
  value: unknown,
): string | null => {
  return typeof value === "string" ? value : null;
};

export const movesArrayForHistoryVerification = movesFromFlatString;

export const movesArrayFromFlatString = (value: unknown): string[] =>
  movesFromFlatString(value).filter((move) => move !== "");

export const getTrustedGameFromMatchPair = (
  pair: HistoricalMatchPair,
  onScore?: () => void,
  livePrefix?: LiveReplayPrefix<MonsRules.Game>,
): TrustedMatchPairGame | null =>
  reconstructMatch(pair, rules, "live", onScore, livePrefix);

export function hasVerifiedMatchPositions(pair: MatchSyncSnapshot) {
  if (pair.ordered) return replayOrderedRound(pair) !== null;
  return reconstructMatch(pair, rules, "transition") !== null;
}

function withArchiveSeats(
  pair: HistoricalMatchPair,
  hostColor: MonsRules.Color | null,
): HistoricalMatchPair {
  if (!hostColor) return pair;
  const { hostMatch, guestMatch } = pair;
  const guestColor = opposite(hostColor);
  if (
    (!hostMatch || hostMatch.color === hostColor) &&
    (!guestMatch || guestMatch.color === guestColor)
  )
    return pair;
  return {
    ...pair,
    hostMatch: hostMatch && { ...hostMatch, color: hostColor },
    guestMatch: guestMatch && { ...guestMatch, color: guestColor },
  };
}

export function buildArchivedRound(
  pair: HistoricalMatchPair,
  hostColorBySeries: MonsRules.Color | null = null,
): ViewedRematch | null {
  const replay = reconstructMatch(pair, rules, "archive");
  if (!replay) return null;
  return {
    matchId: pair.matchId,
    pair: withArchiveSeats(pair, replay.hostColor ?? hostColorBySeries),
    game: replay.gameModel,
    ...(replay.hostColor && { recoveredHostColor: replay.hostColor }),
  };
}

function opposite(color: MonsRules.Color): MonsRules.Color {
  return color === "white" ? "black" : "white";
}

function hostSeat(
  { hostMatch, guestMatch }: HistoricalMatchPair,
  series: MonsRules.Color | null,
) {
  const host = hostMatch?.color;
  const guest = guestMatch?.color;
  if (host === guest && series) return series;
  if (host === "white" || host === "black") return host;
  if (guest === "white" || guest === "black") return opposite(guest);
  return series;
}

export function countRecordedMovesInHistoricalPair(pair: HistoricalMatchPair) {
  return (
    movesArrayFromFlatString(pair.hostMatch?.flatMovesString).length +
    movesArrayFromFlatString(pair.guestMatch?.flatMovesString).length
  );
}

function getHistoricalTerminalColor(
  pair: HistoricalMatchPair,
  series: MonsRules.Color | null,
  terminal: (match: Match) => boolean,
) {
  const host = hostSeat(pair, series);
  if (!host) return undefined;
  if (pair.hostMatch && terminal(pair.hostMatch)) return host;
  if (pair.guestMatch && terminal(pair.guestMatch)) return opposite(host);
  return undefined;
}

export const getHistoricalResignedColor = (
  pair: HistoricalMatchPair,
  series: MonsRules.Color | null,
) =>
  getHistoricalTerminalColor(
    pair,
    series,
    (match) => match.status === "surrendered",
  );

export const getHistoricalWinnerByTimerColor = (
  pair: HistoricalMatchPair,
  series: MonsRules.Color | null,
) =>
  getHistoricalTerminalColor(
    pair,
    series,
    (match) => match.timer.state === "finished",
  );
