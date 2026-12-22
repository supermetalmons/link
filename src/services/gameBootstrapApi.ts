import type { ApiUrlPath, ApiResponse } from "@mons/shared/api-contracts";
import { normalizeRecordKey } from "@mons/shared/ids";
import {
  GAME_BOOTSTRAP_MAX_RESPONSE_BYTES,
  isReadGameBootstrapResponse,
} from "@mons/shared/game-bootstrap";
import {
  API_ROOT,
  SnapshotApiError,
  readSnapshotJson,
  type AuthTokenProvider,
  type EndpointSnapshotJsonRead,
} from "./apiTransport";
type ReadGameBootstrapResponse =
  ApiResponse<"GET /invites/:inviteId/bootstrap">;

export const GAME_BOOTSTRAP_REQUEST_TIMEOUT_MS = 10_000;

export class GameBootstrapApiError extends SnapshotApiError {
  override name = "GameBootstrapApiError";
}

function bootstrapPath(
  inviteId: string,
  selection: "current" | "approved",
): ApiUrlPath<"GET /invites/:inviteId/bootstrap"> {
  if (!inviteId || normalizeRecordKey(inviteId) !== inviteId) {
    throw new GameBootstrapApiError("invalid-invite");
  }
  return `/invites/${encodeURIComponent(inviteId)}/bootstrap${selection === "approved" ? "?selection=approved" : ""}`;
}

export async function readGameBootstrapViaApi(
  inviteId: string,
  tokenProvider?: AuthTokenProvider,
  options: { signal?: AbortSignal; selection?: "current" | "approved" } = {},
): Promise<ReadGameBootstrapResponse> {
  const path = bootstrapPath(inviteId, options.selection ?? "current");
  return readSnapshotJson({
    url: `${API_ROOT}${path}`,
    tokenProvider,
    signal: options.signal,
    timeoutMs: GAME_BOOTSTRAP_REQUEST_TIMEOUT_MS,
    maxResponseBytes: GAME_BOOTSTRAP_MAX_RESPONSE_BYTES,
    validate: (payload): payload is ReadGameBootstrapResponse =>
      isReadGameBootstrapResponse(payload) &&
      payload.metadata.inviteId === inviteId,
    createError: (code, status, retryAfterMs) =>
      new GameBootstrapApiError(code, status, retryAfterMs),
  } satisfies EndpointSnapshotJsonRead<"GET /invites/:inviteId/bootstrap">);
}
