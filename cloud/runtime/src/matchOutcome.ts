import {
  resolveMatchOutcome,
  type MatchOutcomeRecord,
  type MatchWinnerResolution,
} from "@mons/shared/match-protocol";
import { loadMonsRules } from "./monsRules.ts";

export type { MatchOutcomeRecord, MatchWinnerResolution };

export async function resolveMatchWinner(
  player: MatchOutcomeRecord | null | undefined,
  opponent: MatchOutcomeRecord | null | undefined,
): Promise<MatchWinnerResolution> {
  return resolveMatchOutcome(player, opponent, await loadMonsRules());
}
