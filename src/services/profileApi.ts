import type {
  ApiPathRequest,
  ApiPathResponse,
} from "@mons/shared/api-contracts";
import {
  isLeaderboardReadResponse,
  isProfileCustomizationUpdateResponse,
  isProfileLookupWireResponse,
  isResolveProfileIdsResponse,
  MAX_PROFILE_ID_BATCH_SIZE,
  MAX_PROFILE_ID_REQUEST_BYTES,
  type ReadablePlayerProfile,
  type LeaderboardProfile,
  type LeaderboardReadResponse,
  type LeaderboardReadType,
  type ProfileLookupRequest,
  type ProfileLookupWireResponse,
  type ProfileCustomizationUpdateRequest,
  type ProfileCustomizationUpdateResponse,
  type ResolveProfileIdsResponse,
} from "@mons/shared/profiles";
import {
  API_ROOT,
  ApiServiceError,
  authenticatedJsonRequest,
  type ApiErrorPolicy,
  type AuthTokenProvider,
} from "./apiTransport";
import {
  isUsernameEditResponse,
  type UsernameEditResponse,
} from "@mons/shared/usernames";
const PROFILE_API_TIMEOUT_MS = 15_000;
const PROFILE_API_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export class ProfileApiError extends ApiServiceError {
  override name = "ProfileApiError";
}

const profileErrorPolicy: ApiErrorPolicy = {
  createError: (code, message, details) =>
    new ProfileApiError(code, message, details),
  normalizeError: (error) =>
    error instanceof ProfileApiError ? error : undefined,
  unavailableMessage: "Profile service is unavailable.",
  timeoutMessage: "Profile request timed out.",
};

type ProfilePath =
  | "/profiles/lookup"
  | "/profiles/canonical-id"
  | "/leaderboards/read"
  | "/profiles/custom"
  | "/profiles/username";

async function profileRequest<
  const Path extends ProfilePath,
  Result extends ApiPathResponse<"POST", NoInfer<Path>>,
>(
  path: Path,
  body: ApiPathRequest<"POST", NoInfer<Path>>,
  tokenProvider: AuthTokenProvider,
  validate: (value: unknown) => value is Result,
  options: {
    keepalive?: boolean;
    timeoutMs?: number;
    beforeSend?: (() => void) | undefined;
  } = {},
): Promise<Result> {
  const reusePreflight =
    path === "/profiles/lookup" ||
    path === "/profiles/canonical-id" ||
    path === "/leaderboards/read";
  return authenticatedJsonRequest({
    url: `${API_ROOT}${path}`,
    cache: reusePreflight ? "default" : "no-store",
    createRequestInit: () => {
      options.beforeSend?.();
      return {
        method: "POST",
        body: JSON.stringify(body),
        ...(options.keepalive === undefined
          ? {}
          : { keepalive: options.keepalive }),
      };
    },
    tokenProvider,
    validate,
    timeoutMs: options.timeoutMs ?? PROFILE_API_TIMEOUT_MS,
    maxResponseBytes: PROFILE_API_MAX_RESPONSE_BYTES,
    errors: profileErrorPolicy,
  });
}

async function readWithProfileRevision<T>(
  tokenProvider: AuthTokenProvider,
  read: (
    fields: { includeProfileRevision?: true },
    timeoutMs: number,
  ) => Promise<T>,
): Promise<T> {
  const deadline = performance.now() + PROFILE_API_TIMEOUT_MS;
  try {
    return await read({ includeProfileRevision: true }, PROFILE_API_TIMEOUT_MS);
  } catch (error) {
    if (
      !(error instanceof ProfileApiError) ||
      error.code !== "invalid-argument" ||
      error.message !== "invalid-request"
    )
      throw error;
    tokenProvider.assertCurrentUser?.();
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw error;
    return read({}, remaining);
  }
}

async function lookupProfile(
  request: ProfileLookupRequest,
  tokenProvider: AuthTokenProvider,
  beforeSend?: () => void,
): Promise<ProfileLookupWireResponse> {
  return readWithProfileRevision(tokenProvider, (fields, timeoutMs) =>
    profileRequest(
      "/profiles/lookup",
      { ...request, ...fields },
      tokenProvider,
      isProfileLookupWireResponse,
      { timeoutMs, beforeSend },
    ),
  );
}

export async function getProfileByLoginIdViaApi(
  loginId: string,
  tokenProvider: AuthTokenProvider,
  beforeSend?: () => void,
): Promise<ReadablePlayerProfile> {
  const response = await lookupProfile(
    { kind: "login", id: loginId },
    tokenProvider,
    beforeSend,
  );
  if (!response.profile) {
    throw new ProfileApiError("not-found", "Profile not found");
  }
  return response.profile;
}

export async function getProfileByIdViaApi(
  profileId: string,
  tokenProvider: AuthTokenProvider,
): Promise<ReadablePlayerProfile | null> {
  return (
    await lookupProfile({ kind: "profile", id: profileId }, tokenProvider)
  ).profile;
}

export function isUnresolvableProfileBatch(error: unknown): boolean {
  return (
    error instanceof ProfileApiError &&
    error.code === "unavailable" &&
    error.message === "profile-id-batch-unresolvable"
  );
}

export function* profileIdBatches(profileIds: readonly string[]) {
  const encoder = new TextEncoder();
  const overhead = JSON.stringify({ profileIds: [] }).length;
  let batch: string[] = [];
  let bytes = overhead;
  for (const id of profileIds) {
    const size = encoder.encode(JSON.stringify(id)).byteLength;
    if (size + overhead > MAX_PROFILE_ID_REQUEST_BYTES) {
      throw new ProfileApiError("invalid-argument", "Profile ID is too long");
    }
    if (
      batch.length === MAX_PROFILE_ID_BATCH_SIZE ||
      (batch.length && bytes + 1 + size > MAX_PROFILE_ID_REQUEST_BYTES)
    ) {
      yield batch;
      batch = [];
      bytes = overhead;
    }
    bytes += size + (batch.length ? 1 : 0);
    batch.push(id);
  }
  if (batch.length) yield batch;
}

export async function resolveProfileIdsViaApi(
  profileIds: readonly string[],
  tokenProvider: AuthTokenProvider,
): Promise<(string | null)[]> {
  const resolved: (string | null)[] = [];
  for (const batch of profileIdBatches(profileIds)) {
    const response = await profileRequest(
      "/profiles/canonical-id",
      { profileIds: batch },
      tokenProvider,
      (value): value is ResolveProfileIdsResponse =>
        isResolveProfileIdsResponse(value) &&
        value.profileIds.length === batch.length,
    );
    resolved.push(...response.profileIds);
  }
  return resolved;
}

export async function readLeaderboardViaApi(
  type: LeaderboardReadType,
  tokenProvider: AuthTokenProvider,
): Promise<LeaderboardProfile[]> {
  const response = await readWithProfileRevision(
    tokenProvider,
    (fields, timeoutMs) =>
      profileRequest(
        "/leaderboards/read",
        { type, ...fields },
        tokenProvider,
        (value): value is LeaderboardReadResponse =>
          isLeaderboardReadResponse(value) &&
          (!fields.includeProfileRevision ||
            value.profiles.every(
              (profile) => profile.profileRevision !== undefined,
            )),
        { timeoutMs },
      ),
  );
  return response.profiles;
}

export function editUsernameViaApi(
  username: string,
  tokenProvider: AuthTokenProvider,
): Promise<UsernameEditResponse> {
  return profileRequest(
    "/profiles/username",
    { username },
    tokenProvider,
    isUsernameEditResponse,
  );
}

export function updateProfileCustomizationViaApi(
  request: ProfileCustomizationUpdateRequest,
  tokenProvider: AuthTokenProvider,
): Promise<ProfileCustomizationUpdateResponse> {
  return profileRequest(
    "/profiles/custom",
    request,
    tokenProvider,
    (result): result is ProfileCustomizationUpdateResponse => {
      if (!isProfileCustomizationUpdateResponse(result)) return false;
      if (
        request.ifCurrent === undefined &&
        !("slot" in request && request.slot)
      )
        return result.applied === undefined;
      if (result.applied?.field !== request.field) return false;
      if (!request.ifProfileId) return !result.profile;
      const base = request.ifProfileRevision;
      return (
        !!base &&
        !!result.profileRevision &&
        result.profileRevision > base &&
        (result.profile
          ? result.profile.id === request.ifProfileId
          : result.profileRevision === base + 1)
      );
    },
    { keepalive: true },
  );
}

export { PROFILE_API_MAX_RESPONSE_BYTES };
