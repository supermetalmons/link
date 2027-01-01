import type { ApiRouteGroup } from "@mons/shared/api-contracts";
import { matchApiPath } from "./apiRoutes.ts";
import { requireMoveProtocolV2 } from "./moveProtocol.ts";
import { MATCH_MOVE_PATH } from "@mons/shared/game-sessions";
import {
  APPLICATION_DATA_EPOCH,
  GAME_PROTOCOL_ACCEPT,
  requestsOrderedRound,
  usesGameProtocol,
} from "@mons/shared/data-contract";
import {
  ApplicationDataUnavailable,
  readApplicationDataControl,
} from "./applicationDataControl.ts";
import { runApplicationOperation } from "./applicationExecution.ts";
import { readOnlyApplicationEnv } from "./applicationReadOnly.ts";
import type { MoveAdmission } from "./applicationAdmissions.ts";
import {
  applicationContractResponse,
  gateApplicationRequest,
  hasApplicationRequestEpoch,
} from "./applicationDataHttp.ts";
import { jsonResponse } from "./http.ts";
import { handleNftRoute } from "./nftRoute.ts";
import type { WorkerDependencies } from "./provider.ts";
import {
  handleXCallback,
  type XCallbackDependencyOverrides,
} from "./xCallback.ts";
import {
  handleSessionRoute,
  type SessionRouteDependencies,
} from "./sessionRoutes.ts";
import { handleAuthRoute, type AuthRouteDependencies } from "./authRoutes.ts";
import {
  handleMiningRoute,
  type MiningRouteDependencies,
} from "./miningRoute.ts";
import {
  gameplayUnavailableResponse,
  handleGameplayRoute,
  type GameplayRouteDependencies,
} from "./gameplayRoute.ts";
import { MatchStateD1Failure } from "./matchStateD1.ts";
import {
  handleProfileRoute,
  type ProfileRouteDependencies,
} from "./profileRoute.ts";
import type { WorkerExecutionContext } from "./sessionAuth.ts";
import { handleEventRoute } from "./eventRoute.ts";
import {
  handleEventUpdatesRoute,
  type EventUpdatesRouteDependencies,
} from "./eventUpdatesRoute.ts";
import { handleEventReadRoute } from "./eventReadRoute.ts";
import { handleEventPrizeWithdrawalRoute } from "./eventPrizeWithdrawal/route.ts";
import {
  handleInviteReactionRoute,
  type InviteReactionRouteDependencies,
} from "./inviteReactionRoute.ts";
import {
  handleMatchPresentationRoute,
  type MatchPresentationRouteDependencies,
} from "./matchPresentationRoute.ts";
import {
  handleInviteMetadataRoute,
  type InviteMetadataRouteDependencies,
} from "./inviteMetadataRoute.ts";
import {
  handleInviteWagersRoute,
  type InviteWagersRouteDependencies,
} from "./inviteWagersRoute.ts";
import {
  handleMatchSyncRoute,
  type MatchSyncRouteDependencies,
} from "./matchSyncRoute.ts";
import {
  handleGameBootstrapRoute,
  type GameBootstrapRouteDependencies,
} from "./gameBootstrapRoute.ts";
import {
  handleGameSocketRoute,
  type GameSocketRouteDependencies,
} from "./gameSocketRoute.ts";
import { handleMatchSnapshotRoute } from "./matchSnapshotRoute.ts";
import { handleHistoricalMatchRoute } from "./historicalMatchRoute.ts";
import { handleTelegramCommand } from "./telegramCommand.ts";

type RequestDependencies = Partial<WorkerDependencies> & {
  auth?: AuthRouteDependencies;
  session?: SessionRouteDependencies;
  gameplay?: GameplayRouteDependencies;
  mining?: MiningRouteDependencies;
  profile?: ProfileRouteDependencies;
  reactions?: InviteReactionRouteDependencies;
  presentation?: MatchPresentationRouteDependencies;
  metadata?: InviteMetadataRouteDependencies;
  wagers?: InviteWagersRouteDependencies;
  matchSync?: MatchSyncRouteDependencies;
  eventUpdates?: EventUpdatesRouteDependencies;
  gameBootstrap?: GameBootstrapRouteDependencies;
  gameSocket?: GameSocketRouteDependencies;
  xCallback?: XCallbackDependencyOverrides;
};

type RouteInput = {
  request: Request;
  env: Env;
  overrides: RequestDependencies;
  move?: MoveAdmission;
};

async function readActiveGeneration(database: D1Database): Promise<number> {
  const control = await readApplicationDataControl(database).catch(() => null);
  if (
    control?.phase !== "active" ||
    control.dataEpoch !== APPLICATION_DATA_EPOCH
  )
    throw new ApplicationDataUnavailable();
  return control.generation;
}

type HttpRoute = {
  fetchOnly?: true;
} & (
  | {
      needsContext: false;
      run: (input: RouteInput) => Promise<Response>;
    }
  | {
      needsContext: true;
      run: (
        input: RouteInput & { ctx: WorkerExecutionContext },
      ) => Promise<Response>;
    }
);

const eventRoute: HttpRoute = {
  needsContext: true,
  run: ({ request, env, ctx }) => handleEventRoute(request, env, ctx),
};

const routes = {
  eventUpdates: {
    needsContext: true,
    run: ({ request, env, ctx, overrides }) =>
      handleEventUpdatesRoute(request, env, ctx, overrides.eventUpdates),
  },
  snapshot: {
    fetchOnly: true,
    needsContext: false,
    run: ({ request, env }) => handleMatchSnapshotRoute(request, env),
  },
  history: {
    fetchOnly: true,
    needsContext: false,
    run: ({ request, env }) => handleHistoricalMatchRoute(request, env),
  },
  telegram: {
    fetchOnly: true,
    needsContext: false,
    run: ({ request, env }) => handleTelegramCommand(request, env),
  },
  session: {
    needsContext: false,
    run: ({ request, env, overrides }) =>
      handleSessionRoute(request, env, overrides.session),
  },
  gameBootstrap: {
    needsContext: true,
    run: ({ request, env, ctx, overrides }) =>
      handleGameBootstrapRoute(request, env, ctx, overrides.gameBootstrap),
  },
  gameSocket: {
    needsContext: true,
    run: ({ request, env, ctx, overrides }) =>
      handleGameSocketRoute(request, env, ctx, overrides.gameSocket),
  },
  matchSync: {
    needsContext: true,
    run: ({ request, env, ctx, overrides }) =>
      handleMatchSyncRoute(request, env, ctx, overrides.matchSync),
  },
  wagers: {
    needsContext: true,
    run: ({ request, env, ctx, overrides }) =>
      handleInviteWagersRoute(request, env, ctx, overrides.wagers),
  },
  metadata: {
    needsContext: true,
    run: ({ request, env, ctx, overrides }) =>
      handleInviteMetadataRoute(request, env, ctx, overrides.metadata),
  },
  presentation: {
    needsContext: true,
    run: ({ request, env, ctx, overrides }) =>
      handleMatchPresentationRoute(request, env, ctx, overrides.presentation),
  },
  reactions: {
    needsContext: true,
    run: ({ request, env, ctx, overrides }) =>
      handleInviteReactionRoute(request, env, ctx, overrides.reactions),
  },
  eventRead: {
    needsContext: true,
    run: ({ request, env, ctx }) => handleEventReadRoute(request, env, ctx),
  },
  xCallback: {
    needsContext: false,
    run: ({ request, env, overrides }) =>
      handleXCallback(request, env, overrides.xCallback),
  },
  auth: {
    needsContext: true,
    run: ({ request, env, ctx, overrides }) =>
      handleAuthRoute(request, env, ctx, overrides.auth),
  },
  gameplay: {
    needsContext: true,
    run: ({ request, env, ctx, overrides, move }) =>
      handleGameplayRoute(request, env, ctx, overrides.gameplay, move),
  },
  profile: {
    needsContext: true,
    run: ({ request, env, ctx, overrides }) =>
      handleProfileRoute(request, env, ctx, overrides.profile),
  },
  eventControl: eventRoute,
  eventParticipation: eventRoute,
  withdrawal: {
    needsContext: true,
    run: ({ request, env, ctx }) =>
      handleEventPrizeWithdrawalRoute(request, env, ctx),
  },
  mining: {
    needsContext: true,
    run: ({ request, env, ctx, overrides }) =>
      handleMiningRoute(request, env, ctx, overrides.mining),
  },
  nft: {
    needsContext: false,
    run: ({ request, env, overrides }) =>
      handleNftRoute(request, env, overrides),
  },
} satisfies Record<Exclude<ApiRouteGroup, "release">, HttpRoute>;

async function dispatchRequest(
  entrypoint: "request" | "fetch",
  request: Request,
  env: Env,
  overrides: RequestDependencies,
  ctx?: WorkerExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const pathname = url.pathname;
  const match = matchApiPath(pathname);
  const route: HttpRoute | undefined =
    match && match.group !== "release" ? routes[match.group] : undefined;
  if (!match || (entrypoint !== "fetch" && route?.fetchOnly)) {
    return jsonResponse({ ok: false, error: "not-found" }, 404);
  }
  const admission = match.methods.get(request.method);
  if (route?.needsContext && !ctx)
    return jsonResponse({ ok: false, error: "unavailable" }, 503);
  const run = async (
    admittedEnv: Env,
    admittedContext: WorkerExecutionContext | undefined,
    move?: MoveAdmission,
  ) => {
    if (!route) return jsonResponse({ ok: false, error: "not-found" }, 404);
    if (
      request.method !== "OPTIONS" &&
      pathname !== MATCH_MOVE_PATH &&
      usesGameProtocol(url) &&
      requireMoveProtocolV2(admittedEnv) &&
      request.headers.get("Accept") !== GAME_PROTOCOL_ACCEPT &&
      !requestsOrderedRound(request)
    )
      return applicationContractResponse(request, "update-required");
    if (route.needsContext) {
      if (!admittedContext)
        return jsonResponse({ ok: false, error: "unavailable" }, 503);
      return route.run({
        request,
        env: admittedEnv,
        overrides,
        ctx: admittedContext,
        ...(move && { move }),
      });
    }
    return route.run({ request, env: admittedEnv, overrides });
  };
  if (request.method === "OPTIONS") return run(env, ctx);
  if (
    match.group === "release" ||
    !hasApplicationRequestEpoch(request, pathname)
  ) {
    try {
      const control = await readApplicationDataControl(env.PROFILE_GAMES_DB);
      const gate = gateApplicationRequest(request, control);
      if (gate) return gate;
    } catch {
      return applicationContractResponse(request, "maintenance");
    }
  }
  try {
    if (admission === "read") {
      const generation = await readActiveGeneration(env.PROFILE_GAMES_DB);
      const response = await run(readOnlyApplicationEnv(env), {
        waitUntil() {
          throw new Error("application-read-only-operation");
        },
      });
      if ((await readActiveGeneration(env.PROFILE_GAMES_DB)) !== generation)
        throw new ApplicationDataUnavailable();
      return response;
    }
    return await runApplicationOperation(
      env,
      admission === "move" ? { kind: "http", move: true } : "http",
      APPLICATION_DATA_EPOCH,
      run,
      ctx,
    );
  } catch (error) {
    if (pathname === MATCH_MOVE_PATH && error instanceof MatchStateD1Failure)
      return gameplayUnavailableResponse(request, error);
    if (error instanceof ApplicationDataUnavailable)
      return applicationContractResponse(request, "maintenance");
    throw error;
  }
}

export async function handleRequest(
  request: Request,
  env: Env,
  dependencyOverrides: RequestDependencies = {},
  ctx?: WorkerExecutionContext,
): Promise<Response> {
  return dispatchRequest("request", request, env, dependencyOverrides, ctx);
}

export function handleFetch(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  return dispatchRequest("fetch", request, env, {}, ctx);
}
