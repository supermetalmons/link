import { Game, resolveMatch } from "mons-rules";
import {
  resolveMatchOutcome,
  resolveSurrenderOrTimer,
} from "@mons/shared/match-protocol";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import { getTrustedGameFromMatchPair } from "../game/historicalMatchModels.ts";
import type { TrustedMatchPairGame } from "./connectionModels";

type MatchPair = Pick<MatchSyncSnapshot, "hostMatch" | "guestMatch">;

export function isCompletedMatchPair({
  hostMatch,
  guestMatch,
}: MatchPair): boolean {
  try {
    return !!resolveMatchOutcome(hostMatch, guestMatch, { Game, resolveMatch })
      .winner;
  } catch {
    return false;
  }
}

type LiveResult =
  | { phase: "completed"; game: TrustedMatchPairGame; scoreOnly: boolean }
  | { phase: "ongoing"; game: TrustedMatchPairGame }
  | { phase: "pending" | "unverified" | "unknown" };

export function inspectMatchResult(snapshot: MatchSyncSnapshot): LiveResult {
  const { hostMatch, guestMatch, guestPlayerId } = snapshot;
  if (!guestPlayerId) return { phase: "unknown" };
  const ending = resolveSurrenderOrTimer(hostMatch, guestMatch);
  let scored = false;
  const game = getTrustedGameFromMatchPair(snapshot, () => {
    scored = true;
  });
  if (!hostMatch || !guestMatch) {
    if (ending?.winner) return { phase: "pending" };
    return { phase: ending || scored ? "unverified" : "unknown" };
  }
  if (!ending && !scored)
    return game ? { phase: "ongoing", game } : { phase: "unknown" };
  if (
    game &&
    (ending?.winner ||
      (game.gameModel.winner && isCompletedMatchPair(snapshot)))
  )
    return { phase: "completed", game, scoreOnly: !ending };
  return { phase: ending ? "pending" : "unverified" };
}
