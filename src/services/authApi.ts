import type {
  ApiPath,
  ApiPathRequest,
  ApiPathResponse,
} from "@mons/shared/api-contracts";
import { nextMiningRevision, type MiningRead } from "../island/miningRevision";
import { storage } from "../utils/storage";
import { captureIdentityHydration } from "./identityHydration";
import {
  isAuthVerificationResponse,
  isLinkedAuthMethodsResponse,
  isAuthIntentResponse,
  type AppleAuthVerificationRequest,
  type AuthMethodUnlinkRequest,
  type AuthVerificationResponse,
  type AuthProfileResponse,
  type AuthIntentResponse,
  type AuthMethodKey,
  type EthereumAuthVerificationRequest,
  type LinkedAuthMethodsResponse,
  type SolanaAuthVerificationRequest,
  type XAuthCompletionRequest,
} from "@mons/shared/auth";
import {
  isXRedirectStartResponse,
  type XRedirectStartRequest,
  type XRedirectStartResponse,
} from "@mons/shared/x-redirect";
import {
  isProfileLookupWireResponse,
  type PlayerProfile,
  type ProfileLookupWireResponse,
} from "@mons/shared/profiles";
import {
  API_ROOT,
  ApiServiceError,
  authenticatedJsonRequest,
  type ApiErrorPolicy,
  type AuthTokenProvider,
} from "./apiTransport";
export type { AuthTokenProvider } from "./apiTransport";

const AUTH_API_TIMEOUT_MS = 15_000;
const PROFILE_SYNC_TIMEOUT_MS = 30_000;
const AUTH_MUTATION_TIMEOUT_MS = 60_000;
const AUTH_API_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export type AuthSessionBoundResult<T> = {
  readonly read: () => T;
};

type AuthTokenUser = {
  readonly uid: string;
  getIdToken(forceRefresh?: boolean): Promise<string>;
};

type AuthGetPath = "/auth/identity" | "/auth/methods";
type AuthPostPath = Exclude<
  Extract<ApiPath<"POST">, `/auth/${string}`>,
  `/auth/session/${string}`
>;

export class AuthApiError extends ApiServiceError {
  override name = "AuthApiError";
}

export function createUserBoundAuthTokenProvider(
  user: AuthTokenUser,
  getCurrentUser: () => AuthTokenUser | null,
): AuthTokenProvider & { readonly assertCurrentUser: () => void } {
  const uid = user.uid;
  const assertCurrentUser = (): void => {
    const currentUser = getCurrentUser();
    if (currentUser !== user || currentUser.uid !== uid) {
      throw new AuthApiError("unauthenticated", "authentication-changed");
    }
  };
  return Object.assign(
    async (forceRefresh: boolean) => {
      assertCurrentUser();
      const token = await user.getIdToken(forceRefresh);
      assertCurrentUser();
      return token;
    },
    { assertCurrentUser },
  );
}

export function bindAuthSessionResult<T>(
  value: T,
  assertCurrentUser: () => void,
): AuthSessionBoundResult<T> {
  return {
    read: () => {
      assertCurrentUser();
      return value;
    },
  };
}

const authErrorPolicy: ApiErrorPolicy = {
  createError: (code, message, details) =>
    new AuthApiError(code, message, details),
  normalizeError: (error) =>
    error instanceof AuthApiError ? error : undefined,
  unavailableMessage: "Auth service is unavailable.",
  timeoutMessage: "Auth request timed out.",
};

type AuthRequestInit<Method extends "GET" | "POST"> = () => Omit<
  RequestInit,
  "cache" | "headers" | "signal" | "method"
> & { method: Method };

async function authRequest<const Path extends AuthGetPath>(
  path: Path,
  createRequestInit: AuthRequestInit<"GET">,
  tokenProvider: AuthTokenProvider,
  validate: (value: unknown) => value is ApiPathResponse<"GET", NoInfer<Path>>,
  timeoutMs?: number,
  maxResponseBytes?: number,
): Promise<ApiPathResponse<"GET", Path>>;
async function authRequest<const Path extends AuthPostPath>(
  path: Path,
  createRequestInit: AuthRequestInit<"POST">,
  tokenProvider: AuthTokenProvider,
  validate: (value: unknown) => value is ApiPathResponse<"POST", NoInfer<Path>>,
  timeoutMs?: number,
  maxResponseBytes?: number,
): Promise<ApiPathResponse<"POST", Path>>;
async function authRequest<T>(
  path: string,
  createRequestInit: AuthRequestInit<"GET" | "POST">,
  tokenProvider: AuthTokenProvider,
  validate: (value: unknown) => value is T,
  timeoutMs = AUTH_API_TIMEOUT_MS,
  maxResponseBytes = AUTH_API_MAX_RESPONSE_BYTES,
): Promise<T> {
  return authenticatedJsonRequest({
    url: `${API_ROOT}${path}`,
    createRequestInit,
    tokenProvider,
    validate,
    timeoutMs,
    maxResponseBytes,
    assertCurrentUser: () => tokenProvider.assertCurrentUser?.(),
    errors: authErrorPolicy,
  });
}

type LoginHydration = {
  hydrate: ReturnType<typeof captureIdentityHydration>;
  miningReadRevision: MiningRead;
  assertCurrentUser: AuthTokenProvider["assertCurrentUser"];
};
const loginHydrations = new WeakMap<AuthProfileResponse, LoginHydration>();

export function isCurrentLoginResponse(response: AuthProfileResponse): boolean {
  try {
    loginHydrations.get(response)?.assertCurrentUser?.();
    return true;
  } catch {
    return false;
  }
}

export function hydrateLoginProfile(
  response: AuthProfileResponse,
  profile: PlayerProfile,
) {
  const read = loginHydrations.get(response);
  return {
    profile: read?.hydrate(response.uid, profile) ?? profile,
    miningReadRevision: read?.miningReadRevision ?? nextMiningRevision(),
  };
}

async function authMutationRequest<const Path extends AuthPostPath>(
  path: Path,
  request: ApiPathRequest<"POST", NoInfer<Path>>,
  tokenProvider: AuthTokenProvider,
  validate: (value: unknown) => value is ApiPathResponse<"POST", NoInfer<Path>>,
  timeoutMs = AUTH_MUTATION_TIMEOUT_MS,
): Promise<ApiPathResponse<"POST", Path>> {
  const hydrate =
    validate === isAuthVerificationResponse
      ? captureIdentityHydration(storage)
      : null;
  const body = JSON.stringify(request);
  let login: LoginHydration | undefined;
  const result = await authRequest(
    path,
    () => {
      if (hydrate)
        login = {
          hydrate,
          miningReadRevision: nextMiningRevision(),
          assertCurrentUser: tokenProvider.assertCurrentUser,
        };
      return { method: "POST", body };
    },
    tokenProvider,
    validate,
    timeoutMs,
  );
  if (login && "uid" in result) loginHydrations.set(result, login);
  return result;
}

export function beginAuthIntentViaApi(
  method: AuthMethodKey,
  tokenProvider: AuthTokenProvider,
): Promise<AuthIntentResponse> {
  return authMutationRequest(
    "/auth/intents",
    { method },
    tokenProvider,
    isAuthIntentResponse,
    AUTH_API_TIMEOUT_MS,
  );
}

export function getLinkedAuthMethodsViaApi(
  tokenProvider: AuthTokenProvider,
): Promise<LinkedAuthMethodsResponse> {
  return authRequest(
    "/auth/methods",
    () => ({ method: "GET" }),
    tokenProvider,
    isLinkedAuthMethodsResponse,
  );
}

export function syncProfileViaApi(
  tokenProvider: AuthTokenProvider,
): Promise<LinkedAuthMethodsResponse> {
  return authMutationRequest(
    "/auth/profile/sync",
    {},
    tokenProvider,
    isLinkedAuthMethodsResponse,
    PROFILE_SYNC_TIMEOUT_MS,
  );
}

export function getIdentityViaApi(
  tokenProvider: AuthTokenProvider,
  beforeSend?: () => void,
): Promise<ProfileLookupWireResponse> {
  return authRequest(
    "/auth/identity",
    () => {
      beforeSend?.();
      return { method: "GET" };
    },
    tokenProvider,
    isProfileLookupWireResponse,
    AUTH_API_TIMEOUT_MS,
    4 * 1024 * 1024,
  );
}

export function beginXRedirectAuthViaApi(
  request: XRedirectStartRequest,
  tokenProvider: AuthTokenProvider,
): Promise<XRedirectStartResponse> {
  return authMutationRequest(
    "/auth/x/flows",
    request,
    tokenProvider,
    isXRedirectStartResponse,
    AUTH_API_TIMEOUT_MS,
  );
}

export function verifySolanaAddressViaApi(
  request: SolanaAuthVerificationRequest,
  tokenProvider: AuthTokenProvider,
): Promise<AuthVerificationResponse> {
  return authMutationRequest(
    "/auth/methods/sol/verify",
    request,
    tokenProvider,
    isAuthVerificationResponse,
  );
}

export function verifyEthereumAddressViaApi(
  request: EthereumAuthVerificationRequest,
  tokenProvider: AuthTokenProvider,
): Promise<AuthVerificationResponse> {
  return authMutationRequest(
    "/auth/methods/eth/verify",
    request,
    tokenProvider,
    isAuthVerificationResponse,
  );
}

export function verifyAppleTokenViaApi(
  request: AppleAuthVerificationRequest,
  tokenProvider: AuthTokenProvider,
): Promise<AuthVerificationResponse> {
  return authMutationRequest(
    "/auth/methods/apple/verify",
    request,
    tokenProvider,
    isAuthVerificationResponse,
  );
}

export function completeXRedirectAuthViaApi(
  request: XAuthCompletionRequest,
  tokenProvider: AuthTokenProvider,
): Promise<AuthVerificationResponse> {
  return authMutationRequest(
    "/auth/x/flows/complete",
    request,
    tokenProvider,
    isAuthVerificationResponse,
  );
}

export function unlinkAuthMethodViaApi(
  method: AuthMethodKey,
  tokenProvider: AuthTokenProvider,
): Promise<LinkedAuthMethodsResponse> {
  const request: AuthMethodUnlinkRequest = {
    method,
    opId: crypto.randomUUID(),
  };
  return authMutationRequest(
    "/auth/methods/unlink",
    request,
    tokenProvider,
    isLinkedAuthMethodsResponse,
  );
}
