import { isAutoInviteId } from "@mons/shared/ids";
import { inviteMatchesParticipants } from "@mons/shared/invite-records";
import { parseInviteMatchIndex } from "@mons/shared/rematches";
import { buildRatingEventProgressPlan } from "./eventProgressCodec.ts";
import { deliverMatchEventProgress } from "./eventProgressDispatch.ts";
import { createEventProgressOutboxWriter } from "./eventRepository.ts";
import { createGameplayRepository } from "./gameplayRepository.ts";
import { buildHistoricalMatchPair } from "./historicalMatches.ts";
import type { MatchCompletion } from "./matchCompletion.ts";
import { CompletionReviewRequired } from "./matchCompletionReview.ts";
import { isSafeOperationId } from "./operationIds.ts";
import { assertProfileBackgroundMutationsEnabled } from "./profileCanonicalActivation.ts";
import { queueFor } from "./queueProducers.ts";
import { createRatingRepository } from "./ratingRepository.ts";
import {
  commitResolvedRating,
  type RatingUpdateDependencies,
} from "./ratingUpdate.ts";

function assertParticipants(match: MatchCompletion) {
  if (
    match.hostId !== match.invite.hostId ||
    match.guestId !== match.invite.guestId ||
    !inviteMatchesParticipants(match.invite, match.winnerUid, match.loserUid) ||
    parseInviteMatchIndex(match.inviteId, match.matchId) === null
  )
    throw new TypeError("invalid-match-completion");
}

export async function settleMatchEvent(
  env: Env,
  match: MatchCompletion,
): Promise<void> {
  if (match.invite.kind !== "event") return;
  assertParticipants(match);
  const plan = await buildRatingEventProgressPlan(
    match.invite.eventId,
    match,
    match.completedAtMs,
  );
  await deliverMatchEventProgress(env, plan);
}

export async function settleMatchRatings(
  env: Env,
  match: MatchCompletion,
  ordering: Pick<
    RatingUpdateDependencies,
    "commitIfCurrent" | "createOwnerToken"
  > = {},
): Promise<void> {
  const { inviteId, matchId, hostId, guestId, hostMatch, guestMatch, invite } =
    match;
  if (!isAutoInviteId(inviteId)) return;
  assertParticipants(match);
  if (!isSafeOperationId(`${inviteId}__${matchId}`))
    throw new CompletionReviewRequired(
      "invalid-rating-match",
      "invalid-rating-operation",
    );
  const historicalMatchPair = buildHistoricalMatchPair({
    matchId,
    hostPlayerId: hostId,
    guestPlayerId: guestId,
    hostMatch,
    guestMatch,
  });
  if (!historicalMatchPair?.hostMatch || !historicalMatchPair.guestMatch)
    throw new CompletionReviewRequired("invalid-rating-match");

  const gameplay = createGameplayRepository(env);
  const repository = createRatingRepository(
    env.PROFILE_DB,
    gameplay,
    createEventProgressOutboxWriter(env.EVENT_DB),
  );
  let enabled: Promise<boolean> | undefined;
  const canDispatch = () =>
    (enabled ??= gameplay.automatchPersistence.writesEnabled());
  const result = await commitResolvedRating(
    {
      historicalMatchPair,
      invite,
      playerMatch: hostMatch,
      opponentMatch: guestMatch,
      request: { inviteId, matchId, playerId: hostId, opponentId: guestId },
      result: match.winnerUid === hostId ? "win" : "gg",
    },
    { kind: "match-effect" },
    repository,
    {
      ...(matchId !== inviteId && ordering),
      assertMutationAllowed: () => assertProfileBackgroundMutationsEnabled(env),
      async enqueueProfileGameProjection(task) {
        if (await canDispatch())
          await queueFor(env, "PROFILE_GAME_PROJECTION_QUEUE").send(task);
      },
      async enqueueTelegramProjection(task) {
        if (await canDispatch())
          await queueFor(env, "TELEGRAM_PROJECTION_QUEUE").send(task);
      },
    },
  );
  if (!result.ok || "skipped" in result)
    throw new Error("match-rating-lease-contended");
}
