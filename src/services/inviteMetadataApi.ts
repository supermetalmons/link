import { APPLICATION_DATA_SOCKET_PROTOCOL } from "@mons/shared/data-contract";
import type {
  ApiSocketUrl,
  ApiRoutePath,
  ApiResponse,
} from "@mons/shared/api-contracts";
import { normalizeRecordKey } from "@mons/shared/ids";
import {
  INVITE_METADATA_MAX_MESSAGE_BYTES,
  INVITE_METADATA_SOCKET_PROTOCOL,
  isReadInviteMetadataResponse,
} from "@mons/shared/invite-metadata";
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
type ReadInviteMetadataResponse =
  ApiResponse<"GET /invites/:inviteId/metadata">;

export const INVITE_METADATA_REQUEST_TIMEOUT_MS = 10_000;

export class InviteMetadataApiError extends SnapshotApiError {
  override name = "InviteMetadataApiError";
}

function metadataPath(
  inviteId: string,
): ApiRoutePath<"GET /invites/:inviteId/metadata"> {
  if (!inviteId || normalizeRecordKey(inviteId) !== inviteId) {
    throw new InviteMetadataApiError("invalid-invite");
  }
  return `/invites/${encodeURIComponent(inviteId)}/metadata`;
}

export function getInviteMetadataSocketUrl(
  inviteId: string,
): ApiSocketUrl<"GET /invites/:inviteId/metadata/socket"> {
  return `${API_ROOT.replace("https:", "wss:")}${metadataPath(inviteId)}/socket`;
}

export function createInviteMetadataSocketProtocols(token: string): string[] {
  if (!isReactionSocketToken(token)) {
    throw new InviteMetadataApiError("invalid-metadata-socket-token");
  }
  return [
    INVITE_METADATA_SOCKET_PROTOCOL,
    `${REACTION_AUTH_PROTOCOL_PREFIX}${token}`,
    APPLICATION_DATA_SOCKET_PROTOCOL,
  ];
}

export async function readInviteMetadataViaApi(
  inviteId: string,
  tokenProvider?: AuthTokenProvider,
  options: { signal?: AbortSignal } = {},
): Promise<ReadInviteMetadataResponse> {
  const path = metadataPath(inviteId);
  return readSnapshotJson({
    url: `${API_ROOT}${path}`,
    tokenProvider,
    signal: options.signal,
    timeoutMs: INVITE_METADATA_REQUEST_TIMEOUT_MS,
    maxResponseBytes: INVITE_METADATA_MAX_MESSAGE_BYTES,
    validate: (payload): payload is ReadInviteMetadataResponse =>
      isReadInviteMetadataResponse(payload) &&
      payload.snapshot.inviteId === inviteId,
    createError: (code, status, retryAfterMs) =>
      new InviteMetadataApiError(code, status, retryAfterMs),
  } satisfies EndpointSnapshotJsonRead<"GET /invites/:inviteId/metadata">);
}
