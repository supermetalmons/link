import { requireMoveProtocolV2 } from "./moveProtocol.ts";
import { applicationContractResponse } from "./applicationDataHttp.ts";
import type { GameplayPath } from "@mons/shared/api-contracts";
import { MATCH_MOVE_PATH } from "@mons/shared/game-sessions";
import type { MoveAdmission } from "./applicationAdmissions.ts";
import { AuthApiFailure, authErrorResponse } from "./authErrors.ts";
import { authJsonResponse, getAuthCorsHeaders } from "./authHttp.ts";
import { authenticatedPost } from "./authenticatedPost.ts";
import { measureAutomatchPhase } from "./automatchTelemetry.ts";
import { GameSessionMutationLockFailure } from "./gameplayCoordinationD1.ts";
import { createGameplayRepository } from "./gameplayRepository.ts";
import { automatchRoutes } from "./gameplayRoutes/automatch.ts";
import {
  prepareGameplayRoute,
  type GameplayRoute,
} from "./gameplayRoutes/definition.ts";
import { matchRoutes } from "./gameplayRoutes/matches.ts";
import { navigationRoutes } from "./gameplayRoutes/navigation.ts";
import { ratingRoutes } from "./gameplayRoutes/ratings.ts";
import type { GameplayRouteDependencies } from "./gameplayRoutes/runtime.ts";
import { sessionRoutes } from "./gameplayRoutes/sessions.ts";
import { wagerRoutes } from "./gameplayRoutes/wagers.ts";
import {
  assertMoveWritesAllowed,
  requireActiveDurableMatchState,
  requireActiveMatchControl,
} from "./matchStateAuthority.ts";
import {
  MatchStateD1Failure,
  parseMatchStateControlResult,
  type MatchStateControl,
} from "./matchStateD1.ts";
import { assertProfileMutationAllowed } from "./profileCanonicalActivation.ts";
import { createRequestTiming } from "./requestTiming.ts";
import type { WorkerExecutionContext } from "./sessionAuth.ts";
import { WagerClientUpdateRequired } from "./wagerReservationRuntime.ts";
export { cancelAutomatch } from "./gameplayRoutes/automatch.ts";
export { removeNavigationGame } from "./gameplayRoutes/navigation.ts";
export type { GameplayRouteDependencies } from "./gameplayRoutes/runtime.ts";

const gameplayRoutes: ReadonlyMap<string, GameplayRoute> = new Map(
  [
    ...automatchRoutes,
    ...sessionRoutes,
    ...matchRoutes,
    ...navigationRoutes,
    ...ratingRoutes,
    ...wagerRoutes,
  ].map((route) => [route.path, route]),
);

export const GAMEPLAY_PATHS = new Set(gameplayRoutes.keys());

export async function handleGameplayRoute(
  request: Request,
  env: Env,
  ctx: WorkerExecutionContext,
  dependencies: GameplayRouteDependencies = {},
  move?: MoveAdmission,
): Promise<Response> {
  const route = gameplayRoutes.get(new URL(request.url).pathname);
  if (request.method === "POST" && route?.observePost)
    return route.observePost(env, (measuredEnv) =>
      handleGameplayRouteInternal(
        request,
        measuredEnv,
        ctx,
        dependencies,
        move,
      ),
    );
  return handleGameplayRouteInternal(request, env, ctx, dependencies, move);
}

async function handleGameplayRouteInternal(
  request: Request,
  env: Env,
  ctx: WorkerExecutionContext,
  dependencies: GameplayRouteDependencies,
  move?: MoveAdmission,
): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (
    request.method !== "POST" ||
    gameplayRoutes.get(pathname)?.readOnly ||
    !GAMEPLAY_PATHS.has(pathname)
  )
    return handleGameplayRequest(request, env, ctx, dependencies);
  try {
    const forMove = pathname === MATCH_MOVE_PATH;
    const timing = forMove
      ? (move?.timing ??
        createRequestTiming({ now: Date.now, repeated: "replace" }))
      : undefined;
    const checkMatch = () =>
      requireActiveDurableMatchState(env.PROFILE_GAMES_DB, undefined, forMove);
    const control =
      forMove && move
        ? requireActiveMatchControl(
            parseMatchStateControlResult(move.result, true),
          )
        : await (timing?.measure("match", checkMatch) ?? checkMatch());
    const response = await handleGameplayRequest(
      request,
      env,
      ctx,
      dependencies,
      control,
      timing?.measure,
    );
    return timing && response.ok ? timing.finish(response) : response;
  } catch (error) {
    return gameplayUnavailableResponse(request, error);
  }
}

export function gameplayUnavailableResponse(
  request: Request,
  error: unknown,
): Response {
  let headers: Record<string, string> = { Vary: "Origin" };
  try {
    headers = getAuthCorsHeaders(request);
  } catch {}
  return authErrorResponse(
    new AuthApiFailure(
      503,
      "unavailable",
      error instanceof MatchStateD1Failure
        ? error.message
        : "gameplay-service-unavailable",
    ),
    { ...headers, "Retry-After": "60" },
  );
}

async function handleGameplayRequest(
  request: Request,
  env: Env,
  ctx: WorkerExecutionContext,
  dependencies: GameplayRouteDependencies = {},
  matchControl?: MatchStateControl,
  measureMove?: ReturnType<typeof createRequestTiming>["measure"],
): Promise<Response> {
  return authenticatedPost(
    request,
    env,
    ctx,
    {
      failureMessage: "gameplay-service-unavailable",
      failureEvent: "gameplay_route_failure",
      ...(dependencies.logFailure === undefined
        ? {}
        : { logFailure: dependencies.logFailure }),
      ...(dependencies.verifyIdentity === undefined
        ? {}
        : { verifyIdentity: dependencies.verifyIdentity }),
      errorResponse: (error, corsHeaders) => {
        if (error instanceof WagerClientUpdateRequired) {
          return authJsonResponse(
            {
              ok: false,
              error: "client-update-required",
              message: error.message,
            },
            409,
            corsHeaders,
          );
        }
        if (error instanceof GameSessionMutationLockFailure) {
          (
            dependencies.logCoordinationFailure ||
            ((record) =>
              console.error(
                JSON.stringify({
                  event: "gameplay_coordination_failure",
                  ...record,
                }),
              ))
          )({
            operation: error.operation,
            store: "mutation-lock",
          });
        }
        return null;
      },
    },
    async ({ pathname, corsHeaders, authenticate }) => {
      const route = gameplayRoutes.get(pathname);
      if (!route) {
        throw new AuthApiFailure(404, "not-found", "not-found");
      }
      const identity = await measureAutomatchPhase("auth", authenticate);
      const repository =
        dependencies.repository || createGameplayRepository(env);
      const boundRoute = route.bindRequest({
        request,
        env,
        ctx,
        dependencies,
        pathname,
        identity,
        repository,
        ...(measureMove && { measureMove }),
        ...(matchControl && { matchControl }),
      });
      if (pathname === MATCH_MOVE_PATH) {
        assertMoveWritesAllowed(matchControl);
      } else if (!route.readOnly) {
        await assertProfileMutationAllowed(env);
      }
      await boundRoute.beforeBody?.();
      const prepared = await prepareGameplayRoute(request, boundRoute);
      if (
        pathname === MATCH_MOVE_PATH &&
        requireMoveProtocolV2(env) &&
        !("v" in prepared.body && prepared.body.v === 2)
      )
        return applicationContractResponse(request, "update-required");
      const response = await prepared.execute();
      return authJsonResponse<`POST ${GameplayPath}`, 200>(
        response,
        200,
        corsHeaders,
      );
    },
  );
}
