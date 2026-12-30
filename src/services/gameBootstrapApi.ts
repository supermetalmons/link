import type { ApiUrlPath, ApiResponse } from "@mons/shared/api-contracts";
import { normalizeRecordKey } from "@mons/shared/ids";
import {
  GAME_BOOTSTRAP_MAX_RESPONSE_BYTES,
  isLegacyPendingBootstrap,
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

class LegacyPendingRound extends Error {}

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
  const read = (selection: "current" | "approved", timeoutMs: number) =>
    readSnapshotJson({
      url: `${API_ROOT}${bootstrapPath(inviteId, selection)}`,
      tokenProvider,
      signal: options.signal,
      timeoutMs,
      maxResponseBytes: GAME_BOOTSTRAP_MAX_RESPONSE_BYTES,
      validate(payload): payload is ReadGameBootstrapResponse {
        if (isReadGameBootstrapResponse(payload))
          return (
            payload.metadata.inviteId === inviteId &&
            (selection === "current" || !payload.hasPendingProposal)
          );
        if (
          selection === "current" &&
          isLegacyPendingBootstrap(payload, inviteId)
        )
          throw new LegacyPendingRound();
        return false;
      },
      createError: (code, status, retryAfterMs) =>
        new GameBootstrapApiError(code, status, retryAfterMs),
    } satisfies EndpointSnapshotJsonRead<"GET /invites/:inviteId/bootstrap">);
  const deadline = Date.now() + GAME_BOOTSTRAP_REQUEST_TIMEOUT_MS;
  try {
    return await read(
      options.selection ?? "current",
      GAME_BOOTSTRAP_REQUEST_TIMEOUT_MS,
    );
  } catch (error) {
    if (!(error instanceof LegacyPendingRound)) throw error;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new GameBootstrapApiError("timeout");
    return read("approved", remaining);
  }
}
