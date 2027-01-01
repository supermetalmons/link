import { requestsOrderedRound } from "@mons/shared/data-contract";
import { matchApiPath } from "./apiRoutes.ts";
import type { ApiParameters, ApiResponse } from "@mons/shared/api-contracts";
import { selectInviteMatch } from "@mons/shared/rematches";
import {
  MATCH_SYNC_MAX_MESSAGE_BYTES,
  isReadMatchSyncResponse,
} from "@mons/shared/match-sync";
import { AuthApiFailure } from "./authErrors.ts";
import type { WorkerExecutionContext } from "./sessionAuth.ts";
import { isSafeRecordKey } from "./recordKeys.ts";
import {
  handleInviteReadRoute,
  resolveInviteReadRole,
  type InviteReadRouteDependencies,
} from "./inviteReadRoute.ts";
import { normalizeInviteMetadata } from "./inviteMetadata.ts";
import {
  isRegisteredSyncMatch,
  type MatchSyncReadOptions,
  type MatchWireReadResult,
} from "./matchSync.ts";
type ReadMatchSyncResponse =
  ApiResponse<"GET /invites/:inviteId/matches/:matchId/snapshot">;

export type MatchSyncRouteDependencies = InviteReadRouteDependencies & {
  room?: {
    readMatches(
      inviteId: string,
      matchId: string,
      options?: MatchSyncReadOptions,
    ): Promise<MatchWireReadResult>;
    fetch(request: Request): Promise<Response>;
  };
};

function readRoute(
  request: Request,
): ApiParameters<"GET /invites/:inviteId/matches/:matchId/snapshot"> & {
  socket: boolean;
  checkResult: boolean;
} {
  const url = new URL(request.url);
  const match = matchApiPath(url.pathname, "matchSync");
  let inviteId: string;
  let matchId: string;
  try {
    inviteId = match ? decodeURIComponent(match.params.inviteId) : "";
    matchId = match ? decodeURIComponent(match.params.matchId) : "";
  } catch {
    throw new AuthApiFailure(400, "invalid-argument", "invalid-match-id");
  }
  const checkResult =
    match?.socket === false && url.search === "?checkResult=1";
  if (
    !isSafeRecordKey(inviteId) ||
    !isSafeRecordKey(matchId) ||
    inviteId !== inviteId.trim() ||
    matchId !== matchId.trim() ||
    (url.search && !checkResult)
  ) {
    throw new AuthApiFailure(400, "invalid-argument", "invalid-match-id");
  }
  return { inviteId, matchId, socket: !!match?.socket, checkResult };
}

export async function handleMatchSyncRoute(
  request: Request,
  env: Env,
  ctx: WorkerExecutionContext,
  dependencies: MatchSyncRouteDependencies = {},
): Promise<Response> {
  return handleInviteReadRoute(request, env, ctx, {
    channel: "matches",
    dependencies,
    readRoute,
    validateInvite(invite, { inviteId, matchId }) {
      const existence = normalizeInviteMetadata(inviteId, invite);
      if (existence.status === "missing") {
        throw new AuthApiFailure(404, "not-found", "invite-not-found");
      }
      if (existence.status !== "ok") {
        throw new AuthApiFailure(409, "failed-precondition", "invite-invalid");
      }
      if (!isRegisteredSyncMatch(existence, matchId)) {
        throw new AuthApiFailure(404, "not-found", "match-not-found");
      }
    },
    getRoom: (inviteId) =>
      dependencies.room || env.INVITE_REACTIONS.getByName(inviteId),
    async prepare(room, access, invite) {
      const { inviteId, matchId } = access;
      const checkResult =
        access.checkResult &&
        access.identity !== null &&
        invite.guestId !== null &&
        selectInviteMatch(inviteId, invite, null).matchId === matchId;
      const ordered = requestsOrderedRound(request);
      const read =
        checkResult || ordered
          ? await room.readMatches(inviteId, matchId, {
              ...(checkResult && { checkResult: true }),
              ...(ordered && { ordered: true }),
            })
          : await room.readMatches(inviteId, matchId);
      if (read.status === "missing") {
        throw new AuthApiFailure(404, "not-found", "match-not-found");
      }
      if (read.status !== "ok") {
        throw new AuthApiFailure(409, "failed-precondition", "match-invalid");
      }
      const metadata = read.metadata;
      const role = await resolveInviteReadRole(
        access,
        metadata.snapshot,
        metadata.passwordProtected,
      );
      const body: ReadMatchSyncResponse = { ok: true, snapshot: read.snapshot };
      if (
        checkResult &&
        read.unsealed &&
        role.role !== "watch" &&
        read.snapshot.hostPlayerId === invite.hostId &&
        read.snapshot.guestPlayerId === invite.guestId
      )
        body.unsealed = true;
      if (
        !isReadMatchSyncResponse(body) ||
        body.snapshot.inviteId !== inviteId ||
        body.snapshot.matchId !== matchId ||
        body.snapshot.hostPlayerId !== metadata.snapshot.hostId ||
        body.snapshot.guestPlayerId !== metadata.snapshot.guestId ||
        new TextEncoder().encode(JSON.stringify(body)).byteLength >
          MATCH_SYNC_MAX_MESSAGE_BYTES
      ) {
        throw new AuthApiFailure(503, "unavailable", "match-sync-unavailable");
      }
      return {
        body,
        role,
        revision: read.snapshot.revision,
        passwordProtected: metadata.passwordProtected,
        socketHeaders: { "X-Mons-Match-Match": encodeURIComponent(matchId) },
      };
    },
  });
}
