import { Game, resolveMatch } from "mons-rules";
import { resolveMatchOutcome } from "@mons/shared/match-protocol";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";

type MatchPair = Pick<MatchSyncSnapshot, "hostMatch" | "guestMatch">;

export function hasSurrenderOrTimerResult({
  hostMatch,
  guestMatch,
}: MatchPair): boolean {
  return (
    hostMatch?.status === "surrendered" ||
    guestMatch?.status === "surrendered" ||
    hostMatch?.timer.state === "finished" ||
    guestMatch?.timer.state === "finished"
  );
}

export function matchPairState({ hostMatch, guestMatch }: MatchPair) {
  try {
    const outcome = resolveMatchOutcome(hostMatch, guestMatch, {
      Game,
      resolveMatch,
    });
    if (outcome.winner) return "completed";
    return outcome.reason === "pending" ? "ongoing" : "unknown";
  } catch {
    return "unknown";
  }
}

export function isCompletedMatchPair(pair: MatchPair): boolean {
  return matchPairState(pair) === "completed";
}
