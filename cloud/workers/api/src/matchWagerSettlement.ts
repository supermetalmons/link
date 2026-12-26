import { CompletionReviewRequired } from "./matchCompletionReview.ts";
import { isRegisteredMatch } from "./inviteMatchPolicy.ts";
import { inviteMatchesParticipants } from "@mons/shared/invite-records";
import { createGameplayRepository } from "./gameplayRepository.ts";
import type { MatchCompletion } from "./matchCompletion.ts";
import { isSafeRecordKey } from "./recordKeys.ts";
import { resolveWagerParticipantProfiles } from "./wagerProposal.ts";
import { createWagerReservationRuntime } from "./wagerReservationRuntime.ts";
import { buildWagerClaim, settleVerifiedWager } from "./wagerOutcome.ts";
import {
  hasUncertainWagerMarker,
  WagerReservationLineageError,
} from "./wagerModel.ts";

export async function settleMatchWagers(
  env: Env,
  {
    inviteId,
    matchId,
    winnerUid,
    loserUid,
    invite,
  }: Pick<
    MatchCompletion,
    "inviteId" | "matchId" | "winnerUid" | "loserUid" | "invite"
  >,
  notifyWagersChanged: () => Promise<void>,
): Promise<void> {
  if (!isRegisteredMatch(invite, inviteId, matchId))
    throw new CompletionReviewRequired("unregistered-match");
  if (
    !inviteMatchesParticipants(invite, winnerUid, loserUid) ||
    !isSafeRecordKey(winnerUid) ||
    !isSafeRecordKey(loserUid) ||
    winnerUid === loserUid
  )
    throw new Error("invalid-wager-completion");
  const key = { inviteId, matchId };
  let changed = false;
  const reservations = createWagerReservationRuntime(
    env,
    createGameplayRepository(env),
    {
      notify: async () => {
        changed = true;
      },
    },
  );
  try {
    await reservations.run(
      "wager-settlement",
      async (repository, assertMutationAllowed) => {
        const proposalClaim = await buildWagerClaim(
          key,
          { winnerUid, loserUid },
          Date.now(),
        );
        const snapshot = await repository.wagerWriter.prepareSettlement(
          key,
          proposalClaim,
        );
        const { wager } = snapshot;
        if (wager?.state === "blocked")
          throw new CompletionReviewRequired("wager-blocked");
        if (hasUncertainWagerMarker(wager, snapshot.resolutionMarker))
          throw new CompletionReviewRequired("wager-settlement-uncertain");
        if (!wager) return;
        let claim = proposalClaim;
        if (wager.state === "agreed") {
          const participants = await resolveWagerParticipantProfiles(
            { playerUid: winnerUid, opponentUid: loserUid, ownership: null },
            repository,
          );
          if ("ok" in participants)
            throw new Error("wager-settlement-profiles-unavailable");
          claim = {
            ...proposalClaim,
            resolution: {
              winnerUid,
              winnerProfileId: participants.playerProfileId,
              loserUid,
              loserProfileId: participants.opponentProfileId,
            },
          };
        }
        const result = await settleVerifiedWager(
          key,
          claim,
          snapshot,
          repository,
          {
            assertMutationAllowed,
            registered: true,
          },
        );
        if (result === "settlement-conflict")
          throw new CompletionReviewRequired("wager-settlement-conflict");
        if (result === "manual-review-required")
          throw new CompletionReviewRequired("wager-blocked");
      },
    );
  } catch (error) {
    if (error instanceof WagerReservationLineageError)
      throw new CompletionReviewRequired("wager-reservation-lineage-invalid");
    throw error;
  } finally {
    if (changed)
      await notifyWagersChanged().catch(() => {
        console.error({ event: "invite_wagers_notify_failed", inviteId });
      });
  }
}
