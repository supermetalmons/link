import type {
  ApiRequestValidator,
  ApiResponse,
} from "@mons/shared/api-contracts";
import { PROFILE_REVISION_HEADER } from "@mons/shared/data-contract";
import {
  isLeaderboardReadRequest,
  isProfileCustomizationUpdateRequest,
  isProfileLookupRequest,
  isResolveProfileIdRequest,
  isResolveProfileIdsRequest,
  isResolveProfileIdsResponse,
  MAX_PROFILE_ID_REQUEST_BYTES,
} from "@mons/shared/profiles";
import { AuthApiFailure } from "./authErrors.ts";
import { authJsonResponse } from "./authHttp.ts";
import type { WorkerExecutionContext } from "./sessionAuth.ts";
import type { RequestIdentity } from "./requestIdentity.ts";
import { authenticatedPost } from "./authenticatedPost.ts";
import { readBoundedJson } from "./http.ts";
import {
  createProfileCustomizationRepository,
  type ProfileCustomizationRepository,
} from "./profileCustomizationRepository.ts";
import { authorizeProfileCustomization } from "./profileCustomizationPolicy.ts";
import { CanonicalProfileCorruption } from "./profileCanonicalD1.ts";
import {
  createProfileRepository,
  type ProfileRepository,
} from "./profileRepository.ts";
import {
  createUsernameRepository,
  type UsernameRepository,
} from "./usernameRepository.ts";
import {
  USERNAME_MAX_LENGTH,
  USERNAME_VALIDATION_MESSAGES,
  isAlphanumericUsername,
  isReservedExplicitUsername,
  isUsernameEditRequest,
} from "@mons/shared/usernames";
import { assertProfileMutationAllowed } from "./profileCanonicalActivation.ts";
type LeaderboardReadResponse = ApiResponse<"POST /leaderboards/read">;
type ProfileCustomizationUpdateResponse = ApiResponse<"POST /profiles/custom">;
type ProfileLookupWireResponse = ApiResponse<"POST /profiles/lookup">;
type CanonicalIdResponse = ApiResponse<"POST /profiles/canonical-id">;
type UsernameEditResponse = ApiResponse<"POST /profiles/username">;

export const PROFILE_PATHS = new Set([
  "/leaderboards/read",
  "/profiles/custom",
  "/profiles/lookup",
  "/profiles/canonical-id",
  "/profiles/username",
]);

const PROFILE_WRITE_PATHS = new Set(["/profiles/custom", "/profiles/username"]);

export type ProfileRouteDependencies = {
  logFailure?: (kind: string) => void;
  authorizeCustomization?: typeof authorizeProfileCustomization;
  customizationRepository?: ProfileCustomizationRepository;
  customizationSignal?: AbortSignal;
  repository?: ProfileRepository;
  usernameRepository?: UsernameRepository;
  verifyIdentity?: (
    request: Request,
    env: Env,
    ctx: WorkerExecutionContext,
  ) => Promise<RequestIdentity>;
};

const PROFILE_CUSTOMIZATION_TIMEOUT_MS = 12_000;

const isCanonicalIdRequest: ApiRequestValidator<
  "POST /profiles/canonical-id"
> = (value) =>
  isResolveProfileIdRequest(value) || isResolveProfileIdsRequest(value);

function validLookupId(kind: "login" | "profile", id: string): boolean {
  const bytes = new TextEncoder().encode(id);
  const characters = Array.from(id).length;
  const hasControlCharacter = Array.from(id).some((character) => {
    const code = character.codePointAt(0) || 0;
    return code <= 0x1f || code === 0x7f;
  });
  return (
    bytes.byteLength > 0 &&
    (kind === "login" ? characters <= 128 : bytes.byteLength <= 1_500) &&
    !hasControlCharacter &&
    (kind !== "profile" || (!id.includes("/") && id !== "." && id !== ".."))
  );
}

async function parseBody(
  request: Request,
  maxBytes?: number,
): Promise<unknown> {
  try {
    return await readBoundedJson(request, maxBytes);
  } catch {
    throw new AuthApiFailure(400, "invalid-argument", "invalid-request");
  }
}

export async function handleProfileRoute(
  request: Request,
  env: Env,
  ctx: WorkerExecutionContext,
  dependencies: ProfileRouteDependencies = {},
): Promise<Response> {
  return authenticatedPost(
    request,
    env,
    ctx,
    {
      failureMessage: "profile-service-unavailable",
      failureEvent: "profile_route_failure",
      ...(dependencies.logFailure === undefined
        ? {}
        : { logFailure: dependencies.logFailure }),
      ...(dependencies.verifyIdentity === undefined
        ? {}
        : { verifyIdentity: dependencies.verifyIdentity }),
    },
    async ({ pathname, corsHeaders, authenticate }) => {
      const identity = await authenticate();
      if (PROFILE_WRITE_PATHS.has(pathname)) {
        await assertProfileMutationAllowed(env);
      }
      const body = await parseBody(
        request,
        pathname === "/profiles/canonical-id"
          ? MAX_PROFILE_ID_REQUEST_BYTES
          : undefined,
      );

      if (pathname === "/profiles/username") {
        if (
          !(
            isUsernameEditRequest satisfies ApiRequestValidator<`POST ${typeof pathname}`>
          )(body)
        ) {
          throw new AuthApiFailure(400, "invalid-argument", "invalid-request");
        }
        const username = body.username.trim();
        let validationError = "";
        if (isReservedExplicitUsername(username)) {
          validationError = USERNAME_VALIDATION_MESSAGES.reserved;
        } else if (username.length > USERNAME_MAX_LENGTH) {
          validationError = USERNAME_VALIDATION_MESSAGES.tooLong;
        } else if (username && !isAlphanumericUsername(username)) {
          validationError = USERNAME_VALIDATION_MESSAGES.alphanumeric;
        }
        if (validationError) {
          const response: UsernameEditResponse = {
            ok: false,
            validationError,
          };
          return authJsonResponse<`POST ${typeof pathname}`, 200>(
            response,
            200,
            corsHeaders,
          );
        }
        const usernameRepository =
          dependencies.usernameRepository || createUsernameRepository(env);
        const includeProfileRevision =
          request.headers.get(PROFILE_REVISION_HEADER) === "1";
        const outcome = await usernameRepository.editUsername(
          identity.uid,
          username,
          includeProfileRevision,
        );
        if (outcome === "taken") {
          return authJsonResponse<`POST ${typeof pathname}`, 200>(
            {
              ok: false,
              validationError: "That name has been taken. Choose another.",
            } satisfies UsernameEditResponse,
            200,
            corsHeaders,
          );
        }
        if (outcome === "cannot-clear") {
          return authJsonResponse<`POST ${typeof pathname}`, 200>(
            {
              ok: false,
              validationError: "Can't be empty.",
            } satisfies UsernameEditResponse,
            200,
            corsHeaders,
          );
        }
        const response: UsernameEditResponse =
          includeProfileRevision && typeof outcome === "object"
            ? {
                ok: true,
                profileRevision: outcome.profileRevision,
                profile: outcome.profile,
              }
            : { ok: outcome !== "profile-not-found" };
        return authJsonResponse<`POST ${typeof pathname}`, 200>(
          response,
          200,
          corsHeaders,
        );
      }

      if (pathname === "/profiles/custom") {
        if (
          !(
            isProfileCustomizationUpdateRequest satisfies ApiRequestValidator<`POST ${typeof pathname}`>
          )(body)
        ) {
          throw new AuthApiFailure(400, "invalid-argument", "invalid-request");
        }
        const signal =
          dependencies.customizationSignal ||
          AbortSignal.timeout(PROFILE_CUSTOMIZATION_TIMEOUT_MS);
        const customizationRepository =
          dependencies.customizationRepository ||
          createProfileCustomizationRepository(env, {
            signal,
          });
        signal.throwIfAborted();
        const outcome = await customizationRepository.updateCustomization(
          identity.uid,
          body,
          (profile, selection) =>
            (
              dependencies.authorizeCustomization ||
              authorizeProfileCustomization
            )(selection ?? body, profile, env, { signal }),
        );
        if (outcome === "stale-edit") {
          throw new AuthApiFailure(
            409,
            "aborted",
            "profile-customization-stale",
          );
        }
        if (outcome === "edit-conflict") {
          throw new AuthApiFailure(
            409,
            "aborted",
            "profile-customization-conflict",
          );
        }
        if (outcome === "profile-not-found") {
          throw new AuthApiFailure(404, "not-found", "profile-not-found");
        }
        if (outcome === "login-profile-conflict") {
          throw new AuthApiFailure(
            409,
            "failed-precondition",
            "login-profile-conflict",
          );
        }
        const response: ProfileCustomizationUpdateResponse = { ok: true };
        if (outcome !== "updated") {
          const { revision, profile, ...applied } = outcome;
          response.profileRevision = revision;
          response.applied = applied;
          if (profile) response.profile = profile;
        }
        return authJsonResponse<`POST ${typeof pathname}`, 200>(
          response,
          200,
          corsHeaders,
        );
      }

      const repository =
        dependencies.repository || createProfileRepository(env);

      if (pathname === "/profiles/canonical-id") {
        if (!isCanonicalIdRequest(body)) {
          throw new AuthApiFailure(400, "invalid-argument", "invalid-request");
        }
        const ids = (
          "profileIds" in body ? body.profileIds : [body.profileId]
        ).map((id) => id.trim());
        if (!ids.every((id) => validLookupId("profile", id))) {
          throw new AuthApiFailure(400, "invalid-argument", "invalid-request");
        }
        let profileIds: (string | null)[];
        try {
          profileIds = await repository.resolveProfileIds(ids);
          if (
            !isResolveProfileIdsResponse({ ok: true, profileIds }) ||
            profileIds.length !== ids.length
          )
            throw new CanonicalProfileCorruption();
        } catch (error) {
          if (ids.length < 2 || !(error instanceof CanonicalProfileCorruption))
            throw error;
          throw new AuthApiFailure(
            503,
            "unavailable",
            "profile-id-batch-unresolvable",
            undefined,
            { cause: error },
          );
        }
        const response: CanonicalIdResponse =
          "profileIds" in body
            ? { ok: true, profileIds }
            : { ok: true, profileId: profileIds[0]! };
        return authJsonResponse<`POST ${typeof pathname}`, 200>(
          response,
          200,
          corsHeaders,
        );
      }

      if (pathname === "/profiles/lookup") {
        if (
          !(
            isProfileLookupRequest satisfies ApiRequestValidator<`POST ${typeof pathname}`>
          )(body)
        ) {
          throw new AuthApiFailure(400, "invalid-argument", "invalid-request");
        }
        const id = body.id.trim();
        if (!validLookupId(body.kind, id)) {
          throw new AuthApiFailure(400, "invalid-argument", "invalid-request");
        }
        const profile =
          body.kind === "login"
            ? await repository.getProfileByLoginId(
                id,
                body.includeProfileRevision,
              )
            : await repository.getProfileById(id, body.includeProfileRevision);
        const response: ProfileLookupWireResponse = { ok: true, profile };
        return authJsonResponse<`POST ${typeof pathname}`, 200>(
          response,
          200,
          corsHeaders,
        );
      }

      if (pathname === "/leaderboards/read") {
        if (
          !(
            isLeaderboardReadRequest satisfies ApiRequestValidator<`POST ${typeof pathname}`>
          )(body)
        ) {
          throw new AuthApiFailure(400, "invalid-argument", "invalid-request");
        }
        const response: LeaderboardReadResponse = {
          ok: true,
          profiles: await repository.readLeaderboard(
            body.type,
            body.includeProfileRevision,
          ),
        };
        return authJsonResponse<`POST ${typeof pathname}`, 200>(
          response,
          200,
          corsHeaders,
        );
      }

      throw new AuthApiFailure(404, "not-found", "not-found");
    },
  );
}

export { validLookupId };
