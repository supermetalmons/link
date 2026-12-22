import {
  API_ROOT,
  fetchJsonResponse,
  requestChannelJson,
  type AuthTokenProvider,
} from "./apiTransport.ts";
import type {
  ApiUrlPath,
  ApiRequest,
  ApiResponse,
} from "@mons/shared/api-contracts";
import {
  PRESENTATION_MAX_MESSAGE_BYTES,
  isMatchPresentationConflictResponse,
  isReadMatchPresentationResponse,
  isUpdateMatchPresentationRequest,
  isUpdateMatchPresentationResponse,
  type MatchPresentation,
} from "@mons/shared/match-presentation";
import { normalizeRecordKey } from "@mons/shared/ids";
import { parseInviteMatchIndex } from "@mons/shared/rematches";

type ReadMatchPresentationResponse =
  ApiResponse<"GET /invites/:inviteId/matches/:matchId/presentation">;
type UpdateMatchPresentationRequest =
  ApiRequest<"POST /invites/:inviteId/matches/:matchId/presentation">;
type UpdateMatchPresentationResponse =
  ApiResponse<"POST /invites/:inviteId/matches/:matchId/presentation">;

export const PRESENTATION_REQUEST_TIMEOUT_MS = 5_000;

export class MatchPresentationApiError extends Error {
  readonly code: string;
  readonly presentation: MatchPresentation | undefined;

  constructor(code: string, presentation?: MatchPresentation) {
    super(code);
    this.name = "MatchPresentationApiError";
    this.code = code;
    this.presentation = presentation;
  }
}

function presentationPath(
  inviteId: string,
  matchId: string,
): ApiUrlPath<"GET /invites/:inviteId/matches/:matchId/presentation"> {
  if (
    normalizeRecordKey(inviteId) !== inviteId ||
    normalizeRecordKey(matchId) !== matchId ||
    parseInviteMatchIndex(inviteId, matchId) === null
  ) {
    throw new MatchPresentationApiError("invalid-match-presentation");
  }
  return `/invites/${encodeURIComponent(inviteId)}/matches/${encodeURIComponent(matchId)}/presentation`;
}

function requestPresentation<T>(
  inviteId: string,
  matchId: string,
  body: UpdateMatchPresentationRequest | undefined,
  tokenProvider: AuthTokenProvider | undefined,
  signal: AbortSignal | undefined,
  validate: (payload: unknown) => payload is T,
): Promise<T> {
  const url = `${API_ROOT}${presentationPath(inviteId, matchId)}`;
  return requestChannelJson(
    {
      tokenProvider,
      signal,
      timeoutMs: PRESENTATION_REQUEST_TIMEOUT_MS,
      maxResponseBytes: PRESENTATION_MAX_MESSAGE_BYTES,
      createError: (code) => new MatchPresentationApiError(code),
      validate,
    },
    {
      fetchResponse: (token, signal) =>
        fetchJsonResponse(
          url,
          {
            ...(body
              ? { method: "POST", body: JSON.stringify(body) }
              : { method: "GET" }),
            redirect: "error",
            signal,
          },
          token || null,
        ),
      conflict: (payload) =>
        body &&
        isMatchPresentationConflictResponse(payload) &&
        payload.presentation.matchId === matchId
          ? new MatchPresentationApiError(
              "presentation-conflict",
              payload.presentation,
            )
          : new MatchPresentationApiError("http-409"),
    },
  );
}

export async function readMatchPresentationViaApi(
  inviteId: string,
  matchId: string,
  tokenProvider?: AuthTokenProvider,
  options: { signal?: AbortSignal } = {},
): Promise<ReadMatchPresentationResponse> {
  return requestPresentation(
    inviteId,
    matchId,
    undefined,
    tokenProvider,
    options.signal,
    (payload): payload is ReadMatchPresentationResponse =>
      isReadMatchPresentationResponse(payload) &&
      payload.presentation.matchId === matchId,
  );
}

export async function updateMatchPresentationViaApi(
  inviteId: string,
  matchId: string,
  request: UpdateMatchPresentationRequest,
  tokenProvider: AuthTokenProvider,
  options: { signal?: AbortSignal } = {},
): Promise<UpdateMatchPresentationResponse> {
  if (!isUpdateMatchPresentationRequest(request)) {
    throw new MatchPresentationApiError("invalid-match-presentation");
  }
  return requestPresentation(
    inviteId,
    matchId,
    request,
    tokenProvider,
    options.signal,
    (payload): payload is UpdateMatchPresentationResponse =>
      isUpdateMatchPresentationResponse(payload) &&
      payload.presentation.matchId === matchId,
  );
}
