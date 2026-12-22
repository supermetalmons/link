import { APPLICATION_DATA_SOCKET_PROTOCOL } from "@mons/shared/data-contract";
import type {
  ApiSocketUrl,
  ApiRoutePath,
  ApiResponse,
} from "@mons/shared/api-contracts";
import { normalizeRecordKey } from "@mons/shared/ids";
import {
  INVITE_WAGERS_MAX_MESSAGE_BYTES,
  INVITE_WAGERS_SOCKET_PROTOCOL,
  isReadInviteWagersResponse,
} from "@mons/shared/invite-wagers";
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
type ReadInviteWagersResponse = ApiResponse<"GET /invites/:inviteId/wagers">;

export const INVITE_WAGERS_REQUEST_TIMEOUT_MS = 10_000;

export class InviteWagersApiError extends SnapshotApiError {
  override name = "InviteWagersApiError";
}

function wagersPath(
  inviteId: string,
): ApiRoutePath<"GET /invites/:inviteId/wagers"> {
  if (!inviteId || normalizeRecordKey(inviteId) !== inviteId) {
    throw new InviteWagersApiError("invalid-invite");
  }
  return `/invites/${encodeURIComponent(inviteId)}/wagers`;
}

export function getInviteWagersSocketUrl(
  inviteId: string,
): ApiSocketUrl<"GET /invites/:inviteId/wagers/socket"> {
  return `${API_ROOT.replace("https:", "wss:")}${wagersPath(inviteId)}/socket`;
}

export function createInviteWagersSocketProtocols(token: string): string[] {
  if (!isReactionSocketToken(token)) {
    throw new InviteWagersApiError("invalid-wagers-socket-token");
  }
  return [
    INVITE_WAGERS_SOCKET_PROTOCOL,
    `${REACTION_AUTH_PROTOCOL_PREFIX}${token}`,
    APPLICATION_DATA_SOCKET_PROTOCOL,
  ];
}

export async function readInviteWagersViaApi(
  inviteId: string,
  tokenProvider?: AuthTokenProvider,
  options: { signal?: AbortSignal } = {},
): Promise<ReadInviteWagersResponse> {
  const path = wagersPath(inviteId);
  return readSnapshotJson({
    url: `${API_ROOT}${path}`,
    tokenProvider,
    signal: options.signal,
    timeoutMs: INVITE_WAGERS_REQUEST_TIMEOUT_MS,
    maxResponseBytes: INVITE_WAGERS_MAX_MESSAGE_BYTES,
    validate: (payload): payload is ReadInviteWagersResponse =>
      isReadInviteWagersResponse(payload) &&
      payload.snapshot.inviteId === inviteId,
    createError: (code, status, retryAfterMs) =>
      new InviteWagersApiError(code, status, retryAfterMs),
  } satisfies EndpointSnapshotJsonRead<"GET /invites/:inviteId/wagers">);
}
