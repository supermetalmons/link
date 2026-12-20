import type { ApiParameters } from "@mons/shared/api-contracts";
import {
  GAME_SOCKET_PROTOCOL,
  GAME_SOCKET_LEGACY_PROTOCOL,
} from "@mons/shared/game-socket";
import { AuthApiFailure, authErrorResponse } from "./authErrors.ts";
import {
  authJsonResponse,
  authPreflightResponse,
  getAuthCorsHeaders,
  isAllowedAuthOrigin,
} from "./authHttp.ts";
import { isPendingTransition } from "./gameSessionIntentRecords.ts";
import { normalizeInviteMetadata } from "./inviteMetadata.ts";
import type { InviteReactions } from "./inviteReactions.ts";
import { createInviteReadRepository } from "./inviteReadRepository.ts";
import {
  type InviteReadRouteDependencies,
  resolveInviteReadRole,
} from "./inviteReadRoute.ts";
import { requireMoveProtocolV2 } from "./moveProtocol.ts";
import {
  readInviteSocketToken,
  selectMatchSocketProtocol,
} from "./inviteSocketAuth.ts";
import { isPresentationMatchId } from "./matchPresentationAccess.ts";
import { isRegisteredSyncMatch } from "./matchSync.ts";
import { enforceRateLimit } from "./rateLimit.ts";
import { isSafeRecordKey } from "./recordKeys.ts";
import {
  verifySessionRequest,
  type WorkerExecutionContext,
} from "./sessionAuth.ts";
import { socketSessionHeaders } from "./socketSession.ts";

const GAME_SOCKET_PATH = /^\/invites\/([^/]+)\/matches\/([^/]+)\/live$/;

export type GameSocketRouteDependencies = InviteReadRouteDependencies & {
  room?: Pick<InviteReactions, "fetch">;
};

export function isGameSocketPath(pathname: string): boolean {
  return GAME_SOCKET_PATH.test(pathname);
}

function readTarget(
  request: Request,
): ApiParameters<"GET /invites/:inviteId/matches/:matchId/live"> {
  const url = new URL(request.url);
  const parts = GAME_SOCKET_PATH.exec(url.pathname);
  const invalid = () =>
    new AuthApiFailure(400, "invalid-argument", "invalid-match-id");
  if (!parts || url.search) throw invalid();
  let inviteId: string;
  let matchId: string;
  try {
    inviteId = decodeURIComponent(parts[1]!);
    matchId = decodeURIComponent(parts[2]!);
  } catch {
    throw invalid();
  }
  if (
    !isSafeRecordKey(inviteId) ||
    inviteId.trim() !== inviteId ||
    !isPresentationMatchId(inviteId, matchId)
  )
    throw invalid();
  return { inviteId, matchId };
}

async function limitConnections(
  limiter: RateLimit,
  key: string,
): Promise<void> {
  await Promise.all(
    [
      "match-connect",
      "metadata:connect",
      "wagers:connect",
      "reactions:connect",
    ].map((prefix) =>
      enforceRateLimit(limiter, `${prefix}:${key}`, "rate-limited"),
    ),
  );
}

export async function handleGameSocketRoute(
  request: Request,
  env: Env,
  ctx: WorkerExecutionContext,
  dependencies: GameSocketRouteDependencies = {},
): Promise<Response> {
  let headers: Record<string, string> = { Vary: "Origin" };
  try {
    headers = {
      ...getAuthCorsHeaders(request),
      "Access-Control-Expose-Headers": "Retry-After",
    };
    const { inviteId, matchId } = readTarget(request);
    if (request.method === "OPTIONS") return authPreflightResponse(headers);
    if (request.method !== "GET")
      throw new AuthApiFailure(405, "method-not-allowed", "method-not-allowed");
    if (!isAllowedAuthOrigin(request.headers.get("Origin") ?? ""))
      throw new AuthApiFailure(403, "permission-denied", "origin-not-allowed");
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return authJsonResponse(
        { ok: false, error: "websocket-upgrade-required" },
        426,
        headers,
      );
    const ip = request.headers.get("CF-Connecting-IP")?.trim() || "unknown";
    if (ip.length > 64)
      throw new AuthApiFailure(400, "invalid-argument", "invalid-ip");
    const protocol = selectMatchSocketProtocol(
      request,
      GAME_SOCKET_PROTOCOL,
      GAME_SOCKET_LEGACY_PROTOCOL,
      requireMoveProtocolV2(env),
    );
    const token = readInviteSocketToken(request, protocol, "invalid-game-auth");
    const identity = token
      ? await (dependencies.verifyIdentity || verifySessionRequest)(
          new Request(request.url, {
            headers: { Authorization: `Bearer ${token}` },
          }),
          env,
          ctx,
        )
      : null;
    const limiter = env.REACTION_RATE_LIMITER;
    await limitConnections(
      limiter,
      identity ? `identity:${identity.uid}` : `spectator:${ip}`,
    );

    const repository =
      dependencies.repository || createInviteReadRepository(env);
    const metadata = normalizeInviteMetadata(
      inviteId,
      await repository.readInviteMetadata(inviteId),
    );
    if (metadata.status === "missing")
      throw new AuthApiFailure(404, "not-found", "invite-not-found");
    if (metadata.status !== "ok")
      throw new AuthApiFailure(409, "failed-precondition", "invite-invalid");
    const { hostId, guestId } = metadata.snapshot;
    if (!guestId)
      throw new AuthApiFailure(403, "permission-denied", "permission-denied");
    if (!isRegisteredSyncMatch(metadata, matchId))
      throw new AuthApiFailure(404, "not-found", "match-not-found");
    const { role, actorUid } = await resolveInviteReadRole(
      { inviteId, identity, repository },
      metadata.snapshot,
      metadata.passwordProtected,
    );
    if (actorUid)
      await enforceRateLimit(
        limiter,
        `reactions:connect:participant:${actorUid}`,
        "rate-limited",
      );
    else if (identity) await limitConnections(limiter, `spectator:${ip}`);

    const room = dependencies.room || env.INVITE_REACTIONS.getByName(inviteId);
    return await room.fetch(
      new Request("https://room.internal/game/socket", {
        headers: {
          Upgrade: "websocket",
          "Sec-WebSocket-Protocol": protocol,
          "X-Mons-Game-Invite": encodeURIComponent(inviteId),
          "X-Mons-Game-Match": encodeURIComponent(matchId),
          "X-Mons-Game-Host": encodeURIComponent(hostId),
          "X-Mons-Game-Guest": encodeURIComponent(guestId),
          "X-Mons-Game-Role": role === "watch" ? "spectator" : role,
          "X-Mons-Game-IP": ip,
          "X-Mons-Game-Authenticated": identity ? "1" : "0",
          ...(actorUid
            ? { "X-Mons-Game-Actor": encodeURIComponent(actorUid) }
            : {}),
          ...(protocol === GAME_SOCKET_PROTOCOL && actorUid && identity
            ? { "X-Mons-Game-Login": encodeURIComponent(identity.uid) }
            : {}),
          ...socketSessionHeaders(identity),
        },
      }),
    );
  } catch (error) {
    if (error instanceof AuthApiFailure)
      return authErrorResponse(
        error,
        error.status === 429 ? { ...headers, "Retry-After": "60" } : headers,
      );
    if (!isPendingTransition(error)) {
      if (dependencies.logFailure) dependencies.logFailure();
      else console.error({ event: "game_socket_failure" });
    }
    return authErrorResponse(
      new AuthApiFailure(503, "unavailable", "game-socket-unavailable"),
      headers,
    );
  }
}
