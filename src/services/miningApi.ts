import type {
  ApiHttpUrl,
  ApiRequest,
  ApiResponse,
} from "@mons/shared/api-contracts";
import { isMineRockResponse } from "@mons/shared/mining";
import {
  API_ROOT,
  ApiServiceError,
  authenticatedJsonRequest,
  type ApiErrorPolicy,
  type AuthTokenProvider,
} from "./apiTransport";
type MineRockRequest = ApiRequest<"POST /mining/rock">;
type MineRockResponse = ApiResponse<"POST /mining/rock">;

const MINING_API_URL =
  `${API_ROOT}/mining/rock` satisfies ApiHttpUrl<"POST /mining/rock">;
const MINING_API_TIMEOUT_MS = 45_000;
const MINING_API_MAX_RESPONSE_BYTES = 64 * 1024;

export class MiningApiError extends ApiServiceError {
  override name = "MiningApiError";
}

const miningErrorPolicy: ApiErrorPolicy = {
  createError: (code, message, details) =>
    new MiningApiError(code, message, details),
  normalizeError: (error) =>
    error instanceof MiningApiError ? error : undefined,
  unavailableMessage: "Mining service is unavailable.",
  timeoutMessage: "Mining request timed out.",
};

export async function mineRockViaApi(
  request: MineRockRequest,
  tokenProvider: AuthTokenProvider,
): Promise<MineRockResponse> {
  return authenticatedJsonRequest({
    url: MINING_API_URL,
    createRequestInit: () => ({
      method: "POST",
      body: JSON.stringify(request),
    }),
    tokenProvider,
    validate: isMineRockResponse,
    timeoutMs: MINING_API_TIMEOUT_MS,
    maxResponseBytes: MINING_API_MAX_RESPONSE_BYTES,
    errors: miningErrorPolicy,
  });
}
