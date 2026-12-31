import { isAutoInviteId } from "@mons/shared/ids";
import { parseInviteMatchIndex } from "@mons/shared/rematches";
import { authorizeMatchPlayer } from "../matchAdmission.ts";
import { readMatchRatings } from "../ratingCompletionD1.ts";
import type { RatingUpdateRequest } from "@mons/shared/ratings";
import { withD1OperationTelemetry } from "../d1Telemetry.ts";
import { isSafeRecordKey } from "../recordKeys.ts";
import { isSafeOperationId } from "../operationIds.ts";
import { createRatingRepository } from "../ratingRepository.ts";
import { createEventProgressOutboxWriter } from "../eventRepository.ts";
import {
  updateRatings,
  type RatingUpdateDependencies,
} from "../ratingUpdate.ts";
import { ensureEventProgressWorkflow } from "../eventProgressDispatch.ts";
import type { EventProgressPlan } from "../eventProgressCodec.ts";
import { defineGameplayRoute, invalidRequest } from "./definition.ts";
import {
  createGameplayProjectionDispatch,
  gameplayMutationGuard,
  type GameplayRequestContext,
} from "./runtime.ts";

function createRatingRuntime(context: GameplayRequestContext) {
  const { env, ctx, dependencies } = context;
  const dispatch = createGameplayProjectionDispatch(context);
  const enqueueEventProgress = async (plan: EventProgressPlan) => {
    ctx.waitUntil(
      ensureEventProgressWorkflow(env, plan).catch(() => {
        console.error(
          JSON.stringify({
            event: "event_progress_enqueue_failed",
            eventId: plan.params.eventId,
            sourceKey: plan.params.sourceKey,
          }),
        );
      }),
    );
  };
  const ratingDependencies: RatingUpdateDependencies = {
    ...dependencies.rating,
    assertMutationAllowed: gameplayMutationGuard(context),
    enqueueEventProgress:
      dependencies.rating?.enqueueEventProgress || enqueueEventProgress,
    enqueueProfileGameProjection:
      dependencies.rating?.enqueueProfileGameProjection ||
      dispatch.defaultEnqueueProfileGameProjection,
    enqueueTelegramProjection:
      dependencies.rating?.enqueueTelegramProjection ||
      dispatch.defaultEnqueueTelegramProjection,
  };
  return { ...context, ratingDependencies };
}

function parseRatingRequest(value: RatingUpdateRequest) {
  const playerId = value.playerId.trim();
  const opponentId = value.opponentId.trim();
  const inviteId = value.inviteId.trim();
  const matchId = value.matchId.trim();
  if (
    !isSafeRecordKey(playerId) ||
    !isSafeRecordKey(opponentId) ||
    !isSafeRecordKey(inviteId) ||
    !isSafeRecordKey(matchId) ||
    !isSafeOperationId(`${inviteId}__${matchId}`)
  ) {
    throw invalidRequest();
  }
  return { playerId, opponentId, inviteId, matchId };
}

export const ratingRoutes = [
  defineGameplayRoute({
    path: "/ratings/read",
    runtime: (context) => context,
    normalize(body) {
      const request = parseRatingRequest(body);
      if (
        request.playerId === request.opponentId ||
        !isAutoInviteId(request.inviteId) ||
        parseInviteMatchIndex(request.inviteId, request.matchId) === null
      )
        throw invalidRequest();
      return request;
    },
    async handle(body, { identity, env, repository, dependencies }) {
      await authorizeMatchPlayer(identity, body.playerId, repository);
      return (dependencies.readMatchRatings ?? readMatchRatings)(
        env.PROFILE_DB,
        body,
      );
    },
  }),
  defineGameplayRoute({
    path: "/ratings/update",
    observePost: (env, next) =>
      withD1OperationTelemetry("ratings.update", env, next),
    runtime: createRatingRuntime,
    normalize: parseRatingRequest,
    handle: (
      body,
      { identity, dependencies, env, repository, ratingDependencies },
    ) =>
      updateRatings(
        identity,
        body,
        dependencies.ratingRepository ||
          createRatingRepository(
            env.PROFILE_DB,
            repository,
            createEventProgressOutboxWriter(env.EVENT_DB),
          ),
        ratingDependencies,
      ),
  }),
];
