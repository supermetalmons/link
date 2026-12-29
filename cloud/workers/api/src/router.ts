import type { ApiEndpoint } from "@mons/shared/api-contracts";
import { requireMoveProtocolV2 } from "./moveProtocol.ts";
import {
  MATCH_MOVE_PATH,
  MATCH_SNAPSHOT_PATH,
} from "@mons/shared/game-sessions";
import {
  APPLICATION_DATA_EPOCH,
  APPLICATION_RELEASE_PATH,
  GAME_PROTOCOL_ACCEPT,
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
import { AUTH_PATHS } from "./authHttp.ts";
import { SESSION_PATHS } from "@mons/shared/session-auth";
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
  GAMEPLAY_PATHS,
  gameplayUnavailableResponse,
  handleGameplayRoute,
  type GameplayRouteDependencies,
} from "./gameplayRoute.ts";
import { MatchStateD1Failure } from "./matchStateD1.ts";
import {
  PROFILE_PATHS,
  handleProfileRoute,
  type ProfileRouteDependencies,
} from "./profileRoute.ts";
import type { WorkerExecutionContext } from "./sessionAuth.ts";
import { EVENT_PATHS, handleEventRoute } from "./eventRoute.ts";
import {
  handleEventUpdatesRoute,
  isEventUpdatesPath,
  type EventUpdatesRouteDependencies,
} from "./eventUpdatesRoute.ts";
import {
  EVENT_SNAPSHOT_PATH,
  PROFILE_EVENT_PRIZES_PATH,
  handleEventReadRoute,
} from "./eventReadRoute.ts";
import {
  EVENT_PRIZE_WITHDRAWAL_PATH,
  EVENT_PRIZE_WITHDRAWAL_STATUS_PATH,
  handleEventPrizeWithdrawalRoute,
} from "./eventPrizeWithdrawal/route.ts";
import {
  handleInviteReactionRoute,
  isInviteReactionPath,
  type InviteReactionRouteDependencies,
} from "./inviteReactionRoute.ts";
import {
  handleMatchPresentationRoute,
  isMatchPresentationPath,
  type MatchPresentationRouteDependencies,
} from "./matchPresentationRoute.ts";
import {
  handleInviteMetadataRoute,
  isInviteMetadataPath,
  type InviteMetadataRouteDependencies,
} from "./inviteMetadataRoute.ts";
import {
  handleInviteWagersRoute,
  isInviteWagersPath,
  type InviteWagersRouteDependencies,
} from "./inviteWagersRoute.ts";
import {
  handleMatchSyncRoute,
  isMatchSyncPath,
  type MatchSyncRouteDependencies,
} from "./matchSyncRoute.ts";
import {
  handleGameBootstrapRoute,
  isGameBootstrapPath,
  type GameBootstrapRouteDependencies,
} from "./gameBootstrapRoute.ts";
import {
  handleGameSocketRoute,
  isGameSocketPath,
  type GameSocketRouteDependencies,
} from "./gameSocketRoute.ts";
import { handleMatchSnapshotRoute } from "./matchSnapshotRoute.ts";
import {
  handleHistoricalMatchRoute,
  HISTORICAL_MATCH_PATH,
  MATCH_SCORES_PATH,
} from "./historicalMatchRoute.ts";
import {
  handleTelegramCommand,
  TELEGRAM_COMMAND_PATH,
} from "./telegramCommand.ts";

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

const readOnlyEndpoints = new Set<string>([
  "GET /auth/identity",
  "GET /auth/methods",
  "GET /events/prizes",
  "GET /events/snapshot",
  "GET /matches/history",
  "GET /matches/scores",
  "POST /invites/role/read",
  "POST /leaderboards/read",
  "POST /navigation/games/read",
  "POST /profiles/canonical-id",
  "POST /profiles/lookup",
  "POST /ratings/read",
  "POST /wagers/frozen/read",
] satisfies ApiEndpoint[]);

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
  matches: (pathname: string) => boolean;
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

const routes: readonly HttpRoute[] = [
  {
    matches: isEventUpdatesPath,
    needsContext: true,
    run: ({ request, env, ctx, overrides }) =>
      handleEventUpdatesRoute(request, env, ctx, overrides.eventUpdates),
  },
  {
    matches: (path) => path === MATCH_SNAPSHOT_PATH,
    fetchOnly: true,
    needsContext: false,
    run: ({ request, env }) => handleMatchSnapshotRoute(request, env),
  },
  {
    matches: (path) =>
      path === HISTORICAL_MATCH_PATH || path === MATCH_SCORES_PATH,
    fetchOnly: true,
    needsContext: false,
    run: ({ request, env }) => handleHistoricalMatchRoute(request, env),
  },
  {
    matches: (path) => path === TELEGRAM_COMMAND_PATH,
    fetchOnly: true,
    needsContext: false,
    run: ({ request, env }) => handleTelegramCommand(request, env),
  },
  {
    matches: (path) => SESSION_PATHS.includes(path),
    needsContext: false,
    run: ({ request, env, overrides }) =>
      handleSessionRoute(request, env, overrides.session),
  },
  {
    matches: isGameBootstrapPath,
    needsContext: true,
    run: ({ request, env, ctx, overrides }) =>
      handleGameBootstrapRoute(request, env, ctx, overrides.gameBootstrap),
  },
  {
    matches: isGameSocketPath,
    needsContext: true,
    run: ({ request, env, ctx, overrides }) =>
      handleGameSocketRoute(request, env, ctx, overrides.gameSocket),
  },
  {
    matches: isMatchSyncPath,
    needsContext: true,
    run: ({ request, env, ctx, overrides }) =>
      handleMatchSyncRoute(request, env, ctx, overrides.matchSync),
  },
  {
    matches: isInviteWagersPath,
    needsContext: true,
    run: ({ request, env, ctx, overrides }) =>
      handleInviteWagersRoute(request, env, ctx, overrides.wagers),
  },
  {
    matches: isInviteMetadataPath,
    needsContext: true,
    run: ({ request, env, ctx, overrides }) =>
      handleInviteMetadataRoute(request, env, ctx, overrides.metadata),
  },
  {
    matches: isMatchPresentationPath,
    needsContext: true,
    run: ({ request, env, ctx, overrides }) =>
      handleMatchPresentationRoute(request, env, ctx, overrides.presentation),
  },
  {
    matches: isInviteReactionPath,
    needsContext: true,
    run: ({ request, env, ctx, overrides }) =>
      handleInviteReactionRoute(request, env, ctx, overrides.reactions),
  },
  {
    matches: (path) =>
      path === EVENT_SNAPSHOT_PATH || path === PROFILE_EVENT_PRIZES_PATH,
    needsContext: true,
    run: ({ request, env, ctx }) => handleEventReadRoute(request, env, ctx),
  },
  {
    matches: (path) => path === "/auth/x/callback",
    needsContext: false,
    run: ({ request, env, overrides }) =>
      handleXCallback(request, env, overrides.xCallback),
  },
  {
    matches: (path) => AUTH_PATHS.has(path),
    needsContext: true,
    run: ({ request, env, ctx, overrides }) =>
      handleAuthRoute(request, env, ctx, overrides.auth),
  },
  {
    matches: (path) => GAMEPLAY_PATHS.has(path),
    needsContext: true,
    run: ({ request, env, ctx, overrides, move }) =>
      handleGameplayRoute(request, env, ctx, overrides.gameplay, move),
  },
  {
    matches: (path) => PROFILE_PATHS.has(path),
    needsContext: true,
    run: ({ request, env, ctx, overrides }) =>
      handleProfileRoute(request, env, ctx, overrides.profile),
  },
  {
    matches: (path) => EVENT_PATHS.has(path),
    needsContext: true,
    run: ({ request, env, ctx }) => handleEventRoute(request, env, ctx),
  },
  {
    matches: (path) =>
      path === EVENT_PRIZE_WITHDRAWAL_PATH ||
      path === EVENT_PRIZE_WITHDRAWAL_STATUS_PATH,
    needsContext: true,
    run: ({ request, env, ctx }) =>
      handleEventPrizeWithdrawalRoute(request, env, ctx),
  },
  {
    matches: (path) => path === "/mining/rock",
    needsContext: true,
    run: ({ request, env, ctx, overrides }) =>
      handleMiningRoute(request, env, ctx, overrides.mining),
  },
  {
    matches: (path) => path === "/nfts",
    needsContext: false,
    run: ({ request, env, overrides }) =>
      handleNftRoute(request, env, overrides),
  },
];

async function dispatchRequest(
  entrypoint: "request" | "fetch",
  request: Request,
  env: Env,
  overrides: RequestDependencies,
  ctx?: WorkerExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const pathname = url.pathname;
  const route = routes.find(
    (candidate) =>
      (entrypoint === "fetch" || !candidate.fetchOnly) &&
      candidate.matches(pathname),
  );
  if (!route && pathname !== APPLICATION_RELEASE_PATH) {
    return jsonResponse({ ok: false, error: "not-found" }, 404);
  }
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
      request.headers.get("Accept") !== GAME_PROTOCOL_ACCEPT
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
    pathname === APPLICATION_RELEASE_PATH ||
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
    if (readOnlyEndpoints.has(`${request.method} ${pathname}`)) {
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
      request.method === "POST" && pathname === MATCH_MOVE_PATH
        ? { kind: "http", move: true }
        : "http",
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
