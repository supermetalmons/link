import { orderedRoundsEnabled } from "../session/applicationDataLifecycle.ts";
import { APPLICATION_DATA_SOCKET_PROTOCOL } from "@mons/shared/data-contract";
import {
  GAME_SOCKET_PROTOCOL,
  ORDERED_GAME_SOCKET_PROTOCOL,
} from "@mons/shared/game-socket";
import type {
  ApiHttpUrl,
  ApiSocketUrl,
  ApiResponse,
} from "@mons/shared/api-contracts";
import { normalizeRecordKey } from "@mons/shared/ids";
import { parseInviteMatchIndex } from "@mons/shared/rematches";
import {
  MATCH_SYNC_MAX_MESSAGE_BYTES,
  MATCH_SYNC_SOCKET_PROTOCOL,
  ROUND_SYNC_SOCKET_PROTOCOL,
  isReadMatchSyncResponse,
  materializeMatch,
  type ReadMatchSyncResponse,
} from "@mons/shared/match-sync";
import {
  REACTION_AUTH_PROTOCOL_PREFIX,
  isReactionSocketToken,
} from "@mons/shared/reactions";
import {
  API_ROOT,
  SnapshotApiError,
  fetchJsonResponse,
  requestChannelJson,
  type AuthTokenProvider,
} from "./apiTransport";
import { cancelBody } from "./applicationTransport";
type SnapshotEndpoint = "GET /invites/:inviteId/matches/:matchId/snapshot";
type MatchWireResponse = ApiResponse<SnapshotEndpoint>;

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

export const matchSocketProtocol = () =>
  orderedRoundsEnabled
    ? ROUND_SYNC_SOCKET_PROTOCOL
    : MATCH_SYNC_SOCKET_PROTOCOL;
export const gameSocketProtocol = () =>
  orderedRoundsEnabled ? ORDERED_GAME_SOCKET_PROTOCOL : GAME_SOCKET_PROTOCOL;

export function createMatchSyncSocketProtocols(token: string): string[] {
  return socketProtocols(matchSocketProtocol(), token);
}

export function createGameSocketProtocols(token: string): string[] {
  return socketProtocols(gameSocketProtocol(), token);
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
  const url =
    `${API_ROOT}${matchSyncPath(inviteId, matchId)}/snapshot` as const;
  let checkResult = options.checkResult === true;
  const response = await requestChannelJson(
    {
      tokenProvider,
      signal: options.signal,
      timeoutMs: MATCH_SYNC_REQUEST_TIMEOUT_MS,
      maxResponseBytes: MATCH_SYNC_MAX_MESSAGE_BYTES,
      validate: (payload): payload is MatchWireResponse =>
        isReadMatchSyncResponse(payload) &&
        (checkResult || !payload.unsealed) &&
        payload.snapshot.inviteId === inviteId &&
        payload.snapshot.matchId === matchId,
      createError: (code, status, retryAfterMs) =>
        new MatchSyncApiError(code, status, retryAfterMs),
    },
    {
      snapshot: true,
      async fetchResponse(token, signal, assertCurrent) {
        const read = (target: ApiHttpUrl<SnapshotEndpoint>) =>
          fetchJsonResponse(
            target,
            { method: "GET", redirect: "error", signal },
            token || null,
          );
        if (checkResult) {
          // Older APIs reject the query with 400, exposed as TypeError on a failed preflight.
          try {
            const response = await read(`${url}?checkResult=1`);
            if (response.status !== 400) return response;
            cancelBody(response);
          } catch (error) {
            if (!(error instanceof TypeError)) throw error;
          }
          assertCurrent();
          checkResult = false;
        }
        return read(url);
      },
    },
  );
  return { ...response, snapshot: materializeMatch(response.snapshot) };
}
