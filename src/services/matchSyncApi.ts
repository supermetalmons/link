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
  readSnapshotJson,
  type AuthTokenProvider,
  type EndpointSnapshotJsonRead,
} from "./apiTransport";
type ReadMatchSyncResponse =
  ApiResponse<"GET /invites/:inviteId/matches/:matchId/snapshot">;

const MATCH_SYNC_API_ROOT = "https://api.mons.link";
export const MATCH_SYNC_REQUEST_TIMEOUT_MS = 10_000;

export class MatchSyncApiError extends Error {
  readonly code: string;
  readonly status: number | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(code: string, status?: number, retryAfterMs?: number) {
    super(code);
    this.name = "MatchSyncApiError";
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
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
  return `${MATCH_SYNC_API_ROOT.replace("https:", "wss:")}${matchSyncPath(inviteId, matchId)}/socket`;
}

export function getGameSocketUrl(
  inviteId: string,
  matchId: string,
): ApiSocketUrl<"GET /invites/:inviteId/matches/:matchId/live"> {
  return `${MATCH_SYNC_API_ROOT.replace("https:", "wss:")}${matchSyncPath(inviteId, matchId)}/live`;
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
  options: { signal?: AbortSignal } = {},
): Promise<ReadMatchSyncResponse> {
  const path = matchSyncPath(inviteId, matchId);
  return readSnapshotJson({
    url: `${MATCH_SYNC_API_ROOT}${path}/snapshot`,
    ...(tokenProvider ? { tokenProvider } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    timeoutMs: MATCH_SYNC_REQUEST_TIMEOUT_MS,
    maxResponseBytes: MATCH_SYNC_MAX_MESSAGE_BYTES,
    validate: (payload): payload is ReadMatchSyncResponse =>
      isReadMatchSyncResponse(payload) &&
      payload.snapshot.inviteId === inviteId &&
      payload.snapshot.matchId === matchId,
    createError: (code, status, retryAfterMs) =>
      new MatchSyncApiError(code, status, retryAfterMs),
  } satisfies EndpointSnapshotJsonRead<"GET /invites/:inviteId/matches/:matchId/snapshot">);
}
