import {
  isHistoricalMatchPair,
  normalizeHistoricalMatchRecord,
  type HistoricalMatchPair,
} from "@mons/shared/game-sessions";
import { createGameVariantHelpers } from "@mons/shared/game-variants";
import { reconstructMatch } from "@mons/shared/match-replay";
import { Game, GameVariant, resolveMatch } from "mons-rules";
import { isSafeRecordKey } from "./recordKeys.ts";

export type HistoricalMatchSource = "backfill" | "rating" | "transition";
export const HISTORICAL_MATCH_ARCHIVE_VERSION = 1;

export type HistoricalMatchDescriptor = {
  finalizedAtMs: number;
  guestPlayerId: string;
  hostPlayerId: string;
  matchId: string;
  retryNotBeforeMs?: number;
  source: HistoricalMatchSource;
};

const normalizeHistoricalMatch = normalizeHistoricalMatchRecord;

export function buildHistoricalMatchPair(input: {
  guestMatch: unknown;
  guestPlayerId: unknown;
  hostMatch: unknown;
  hostPlayerId: unknown;
  matchId: unknown;
}): HistoricalMatchPair | null {
  const matchId =
    typeof input.matchId === "string" && isSafeRecordKey(input.matchId)
      ? input.matchId
      : "";
  const hostPlayerId =
    typeof input.hostPlayerId === "string" &&
    isSafeRecordKey(input.hostPlayerId)
      ? input.hostPlayerId
      : "";
  const guestPlayerId =
    typeof input.guestPlayerId === "string" &&
    isSafeRecordKey(input.guestPlayerId) &&
    input.guestPlayerId !== hostPlayerId
      ? input.guestPlayerId
      : null;
  if (!matchId || !hostPlayerId) return null;
  const hostMatch = normalizeHistoricalMatch(input.hostMatch);
  const guestMatch = guestPlayerId
    ? normalizeHistoricalMatch(input.guestMatch)
    : null;
  const pair = {
    matchId,
    hostPlayerId,
    guestPlayerId,
    hostMatch,
    guestMatch,
  };
  return isHistoricalMatchPair(pair) ? pair : null;
}

const rules = {
  Game,
  resolveMatch,
  create: createGameVariantHelpers({ Game, GameVariant })
    .createGameModelForStoredVariant,
};

export function getHistoricalMatchScore(pair: HistoricalMatchPair) {
  const replay = reconstructMatch(pair, rules, "archive");
  if (!replay) return null;
  const { hostColor, gameModel } = replay;
  const { white, black } = gameModel.scores;
  return { white, black, ...(hostColor && { hostColor }) };
}

export type TransitionHistoricalMatchClassification =
  | { status: "ready"; pair: HistoricalMatchPair }
  | { status: "unready" | "unavailable" };

export function classifyTransitionHistoricalMatchPair(input: {
  guestMatch: unknown;
  guestPlayerId: unknown;
  hostMatch: unknown;
  hostPlayerId: unknown;
  matchId: unknown;
}): TransitionHistoricalMatchClassification {
  const pair = buildHistoricalMatchPair(input);
  const hostMatch = pair?.hostMatch;
  const guestMatch = pair?.guestMatch;
  if (!pair || !hostMatch || !guestMatch) return { status: "unavailable" };
  const replay = reconstructMatch(pair, rules, "transition")?.gameModel;
  if (!replay) return { status: "unavailable" };
  const stablePair = {
    ...pair,
    hostMatch: { ...hostMatch, gameVariant: replay.variant },
    guestMatch: { ...guestMatch, gameVariant: replay.variant },
  };
  const externallyFinal =
    hostMatch.status === "surrendered" ||
    guestMatch.status === "surrendered" ||
    hostMatch.timer.state === "finished" ||
    guestMatch.timer.state === "finished";
  return externallyFinal || replay.winner !== undefined
    ? { status: "ready", pair: stablePair }
    : { status: "unready" };
}
