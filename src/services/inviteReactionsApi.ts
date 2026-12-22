import { APPLICATION_DATA_SOCKET_PROTOCOL } from "@mons/shared/data-contract";
import {
  API_ROOT,
  fetchJsonResponse,
  requestChannelJson,
  type AuthTokenProvider,
} from "./apiTransport.ts";
import type {
  ApiSocketUrl,
  ApiRoutePath,
  ApiRequest,
  ApiResponse,
} from "@mons/shared/api-contracts";
import {
  REACTION_AUTH_PROTOCOL_PREFIX,
  REACTION_MAX_MESSAGE_BYTES,
  REACTION_SOCKET_PROTOCOL,
  isInviteReactionForInvite,
  isReactionSocketToken,
  isSendInviteReactionResponse,
} from "@mons/shared/reactions";

type InviteReaction = ApiRequest<"POST /invites/:inviteId/reactions">;
type SendInviteReactionResponse =
  ApiResponse<"POST /invites/:inviteId/reactions">;

export const REACTION_SEND_TIMEOUT_MS = 5_000;

export class InviteReactionApiError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = "InviteReactionApiError";
    this.code = code;
  }
}

function reactionPath(
  inviteId: string,
): ApiRoutePath<"POST /invites/:inviteId/reactions"> {
  return `/invites/${encodeURIComponent(inviteId)}/reactions`;
}

export function getInviteReactionSocketUrl(
  inviteId: string,
): ApiSocketUrl<"GET /invites/:inviteId/reactions/socket"> {
  return `${API_ROOT.replace("https:", "wss:")}${reactionPath(inviteId)}/socket`;
}

export function createInviteReactionSocketProtocols(token: string): string[] {
  if (!isReactionSocketToken(token)) {
    throw new InviteReactionApiError("invalid-reaction-socket-token");
  }
  return [
    REACTION_SOCKET_PROTOCOL,
    `${REACTION_AUTH_PROTOCOL_PREFIX}${token}`,
    APPLICATION_DATA_SOCKET_PROTOCOL,
  ];
}

export async function sendInviteReactionViaApi(
  inviteId: string,
  reaction: InviteReaction,
  tokenProvider: AuthTokenProvider,
  options: { signal?: AbortSignal } = {},
): Promise<SendInviteReactionResponse> {
  if (!isInviteReactionForInvite(inviteId, reaction)) {
    throw new InviteReactionApiError("invalid-reaction");
  }
  return requestChannelJson(
    {
      tokenProvider,
      signal: options.signal,
      timeoutMs: REACTION_SEND_TIMEOUT_MS,
      maxResponseBytes: REACTION_MAX_MESSAGE_BYTES,
      createError: (code) => new InviteReactionApiError(code),
      validate: isSendInviteReactionResponse,
    },
    {
      fetchResponse: (token, signal) => {
        if (token == null) throw new TypeError("Reaction token required");
        return fetchJsonResponse(
          `${API_ROOT}${reactionPath(inviteId)}`,
          { method: "POST", body: JSON.stringify(reaction), signal },
          token,
        );
      },
    },
  );
}
