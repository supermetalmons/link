import type { GameplayPath } from "@mons/shared/api-contracts";
import { MATCH_MOVE_PATH } from "@mons/shared/game-sessions";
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
import { requireActiveDurableMatchState } from "./matchStateAuthority.ts";
import { MatchStateD1Failure } from "./matchStateD1.ts";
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
): Promise<Response> {
  const route = gameplayRoutes.get(new URL(request.url).pathname);
  if (request.method === "POST" && route?.observePost)
    return route.observePost(env, (measuredEnv) =>
      handleGameplayRouteInternal(request, measuredEnv, ctx, dependencies),
    );
  return handleGameplayRouteInternal(request, env, ctx, dependencies);
}

async function handleGameplayRouteInternal(
  request: Request,
  env: Env,
  ctx: WorkerExecutionContext,
  dependencies: GameplayRouteDependencies = {},
): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (
    request.method !== "POST" ||
    gameplayRoutes.get(pathname)?.readOnly ||
    !GAMEPLAY_PATHS.has(pathname)
  )
    return handleGameplayRequest(request, env, ctx, dependencies);
  try {
    const timing =
      pathname === MATCH_MOVE_PATH
        ? createRequestTiming({ now: Date.now, repeated: "replace" })
        : undefined;
    const moveProfileCheck = timing?.measure("profile", () =>
      assertProfileMutationAllowed(env),
    );
    // Early match or auth failures can return without awaiting this check.
    void moveProfileCheck?.catch(() => undefined);
    const checkMatch = () =>
      requireActiveDurableMatchState(env.PROFILE_GAMES_DB);
    const control = await (timing?.measure("match", checkMatch) ??
      checkMatch());
    const response = await handleGameplayRequest(
      request,
      env,
      ctx,
      dependencies,
      control.epoch,
      moveProfileCheck,
      timing?.measure,
    );
    return timing && response.ok ? timing.finish(response) : response;
  } catch (error) {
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
}

async function handleGameplayRequest(
  request: Request,
  env: Env,
  ctx: WorkerExecutionContext,
  dependencies: GameplayRouteDependencies = {},
  admittedMatchEpoch?: number,
  moveProfileCheck?: Promise<void>,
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
        ...(admittedMatchEpoch === undefined ? {} : { admittedMatchEpoch }),
      });
      if (!route.readOnly) {
        await (moveProfileCheck ?? assertProfileMutationAllowed(env));
      }
      await boundRoute.beforeBody?.();
      const prepared = await prepareGameplayRoute(request, boundRoute);
      const response = await prepared.execute();
      return authJsonResponse<`POST ${GameplayPath}`, 200>(
        response,
        200,
        corsHeaders,
      );
    },
  );
}
