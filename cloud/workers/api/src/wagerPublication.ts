import { completionVerdict } from "./matchCompletion.ts";
import type { MatchStatePair } from "./matchStateTypes.ts";
import type { WagerReservationAdmission } from "./wagerReservationControl.ts";
import type { StakeCommand } from "./wagerProposalPlan.ts";
import type { WagerKey, WagerWriter } from "./wagerStateRepository.ts";

export const WAGER_CRITICAL_PHASE_TIMEOUT_MS = 30_000;

export type WagerStake = {
  key: WagerKey;
  epoch: number;
  command: StakeCommand;
};
export type WagerPublication = WagerStake & {
  admission: WagerReservationAdmission;
};

export function canPublishStake(
  pair: MatchStatePair,
  key: WagerKey,
  { playerUid, opponentUid }: { playerUid: string; opponentUid: string },
) {
  return (
    pair.inviteId === key.inviteId &&
    pair.matchId === key.matchId &&
    pair.playerId === playerUid &&
    pair.opponentId === opponentUid &&
    !!pair.playerMatch &&
    !!pair.opponentMatch &&
    pair.claim?.status !== "claimed" &&
    completionVerdict(pair.playerMatch, pair.opponentMatch).reason === "pending"
  );
}

export async function publishOpenStake(
  pair: MatchStatePair,
  writer: Pick<WagerWriter, "applyProposal">,
  stake: WagerStake,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (
    pair.epoch !== stake.epoch ||
    !canPublishStake(pair, stake.key, stake.command)
  )
    return null;
  return writer.applyProposal(stake.key, stake.command, signal);
}
