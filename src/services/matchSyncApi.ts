import { APPLICATION_DATA_SOCKET_PROTOCOL } from "@mons/shared/data-contract";
import { GAME_SOCKET_PROTOCOL } from "@mons/shared/game-socket";
import type { ApiSocketUrl, ApiResponse } from "@mons/shared/api-contracts";
import { normalizeRecordKey } from "@mons/shared/ids";
import { parseInviteMatchIndex } from "@mons/shared/rematches";
import {
  MATCH_SYNC_MAX_MESSAGE_BYTES,
  MATCH_SYNC_SOCKET_PROTOCOL,
  isReadMatchSyncResponse,
} from "@mons/shared/match-sync";
import {
  REACTION_AUTH_PROTOCOL_PREFIX,
  isReactionSocketToken,
} from "@mons/shared/reactions";
import {
  API_ROOT,
  SnapshotApiError,
  readSnapshotJson,
  type AuthTokenProvider,
  type EndpointSnapshotJsonRead,
} from "./apiTransport";
type ReadMatchSyncResponse =
  ApiResponse<"GET /invites/:inviteId/matches/:matchId/snapshot">;

export const MATCH_SYNC_REQUEST_TIMEOUT_MS = 10_000;

export class MatchSyncApiError extends SnapshotApiError {
  override name = "MatchSyncApiError";
}

function matchSyncPath(
  inviteId: string,
  matchId: string,
): `/invites/${string}/matches/${string}` {
  if (
    !inviteId ||
    normalizeRecordKey(inviteId) !== inviteId ||
    normalizeRecordKey(matchId) !== matchId ||
    parseInviteMatchIndex(inviteId, matchId) === null
  ) {
    throw new MatchSyncApiError("invalid-invite");
  }
  return `/invites/${encodeURIComponent(inviteId)}/matches/${encodeURIComponent(matchId)}`;
}

export function getMatchSyncSocketUrl(
  inviteId: string,
  matchId: string,
): ApiSocketUrl<"GET /invites/:inviteId/matches/:matchId/socket"> {
  return `${API_ROOT.replace("https:", "wss:")}${matchSyncPath(inviteId, matchId)}/socket`;
}

export function getGameSocketUrl(
  inviteId: string,
  matchId: string,
): ApiSocketUrl<"GET /invites/:inviteId/matches/:matchId/live"> {
  return `${API_ROOT.replace("https:", "wss:")}${matchSyncPath(inviteId, matchId)}/live`;
}

export function createMatchSyncSocketProtocols(token: string): string[] {
  return socketProtocols(MATCH_SYNC_SOCKET_PROTOCOL, token);
}

export function createGameSocketProtocols(token: string): string[] {
  return socketProtocols(GAME_SOCKET_PROTOCOL, token);
}

function socketProtocols(protocol: string, token: string): string[] {
  if (!isReactionSocketToken(token)) {
    throw new MatchSyncApiError("invalid-match-sync-socket-token");
  }
  return [
    protocol,
    `${REACTION_AUTH_PROTOCOL_PREFIX}${token}`,
    APPLICATION_DATA_SOCKET_PROTOCOL,
  ];
}

export async function readMatchSyncViaApi(
  inviteId: string,
  matchId: string,
  tokenProvider?: AuthTokenProvider,
  options: { signal?: AbortSignal; checkResult?: boolean } = {},
): Promise<ReadMatchSyncResponse> {
  const path = matchSyncPath(inviteId, matchId);
  const read = (checkResult: boolean) =>
    readSnapshotJson({
      url: `${API_ROOT}${path}/snapshot${checkResult ? "?checkResult=1" : ""}`,
      tokenProvider,
      signal: options.signal,
      timeoutMs: MATCH_SYNC_REQUEST_TIMEOUT_MS,
      maxResponseBytes: MATCH_SYNC_MAX_MESSAGE_BYTES,
      validate: (payload): payload is ReadMatchSyncResponse =>
        isReadMatchSyncResponse(payload) &&
        (checkResult || !payload.unsealed) &&
        payload.snapshot.inviteId === inviteId &&
        payload.snapshot.matchId === matchId,
      createError: (code, status, retryAfterMs) =>
        new MatchSyncApiError(code, status, retryAfterMs),
    } satisfies EndpointSnapshotJsonRead<"GET /invites/:inviteId/matches/:matchId/snapshot">);
  if (!options.checkResult) return read(false);
  try {
    return await read(true);
  } catch (error) {
    // An older API rejects the optional query. Its regular snapshot may still supply the ending.
    if (!(error instanceof MatchSyncApiError) || error.status !== 400)
      throw error;
    return read(false);
  }
}
