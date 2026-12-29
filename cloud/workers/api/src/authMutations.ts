import type {
  ApiRequestValidator,
  ApiResponse,
} from "@mons/shared/api-contracts";
import {
  isAppleAuthVerificationRequest,
  isAuthMethodUnlinkRequest,
  isEthereumAuthVerificationRequest,
  isSolanaAuthVerificationRequest,
  isXAuthCompletionRequest,
  type AuthVerificationResponse,
  type AuthProfileResponse,
  type LinkedAuthMethodsResponse,
} from "@mons/shared/auth";
import { PROFILE_REVISION_HEADER } from "@mons/shared/data-contract";
import { ParsedMessage } from "@spruceid/siwe-parser";
import bs58 from "bs58";
import { getAddress, verifyMessage } from "ethers";
import nacl from "tweetnacl";
import { verifyAppleIdToken } from "./appleAuth.ts";
import { AuthApiFailure } from "./authErrors.ts";
import { isAllowedAuthOrigin } from "./authHttp.ts";
import {
  AuthStateConflict,
  createAuthStateRepository,
  type AuthStateRepository,
  type XFlowUpdate,
  type XRedirectFlow,
} from "./authStateD1.ts";
import {
  createAuthIdentityService,
  type AuthIdentityService,
} from "./authIdentity.ts";
import type { RequestIdentity } from "./requestIdentity.ts";
import { readBoundedJson } from "./http.ts";
import {
  cleanString,
  normalizeMethodValue,
  readStoredLoginUid,
} from "./authPolicy.ts";
import { X_FLOW_TTL_MS } from "./xFlow.ts";
const AUTH_MUTATION_MAX_BODY_BYTES = 16 * 1024;
const AUTH_MUTATION_DEADLINE_MS = 40_000;

export type AuthMutationDependencies = {
  identityService?: AuthIdentityService;
  now?: () => number;
  operationDeadlineMs?: number;
  stateRepository?: AuthStateRepository;
  verifyApple?: typeof verifyAppleIdToken;
};

type AuthProfileReference = Pick<AuthProfileResponse, "profileId" | "opId">;

function authProfileReference(value: unknown): AuthProfileReference | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const fields = value as Record<string, unknown>;
  const profileId = cleanString(fields.profileId);
  const opId = cleanString(fields.opId);
  return profileId && opId ? { profileId, opId } : null;
}

function invalidRequest(): never {
  throw new AuthApiFailure(400, "invalid-argument", "invalid-request");
}

async function body(request: Request): Promise<unknown> {
  try {
    return await readBoundedJson(request, AUTH_MUTATION_MAX_BODY_BYTES);
  } catch {
    invalidRequest();
  }
}

async function consumeRejectedIntent(
  service: AuthIdentityService,
  uid: string,
  method: "eth" | "sol",
  intentId: string,
  consumedAtMs: number,
): Promise<void> {
  if (consumedAtMs <= 0) {
    await service.consumeIntent(uid, method, intentId);
  }
}

function validateSiweLocation(data: {
  scheme?: string;
  domain?: string;
  uri?: string;
}): void {
  const domain = cleanString(data.domain);
  const scheme = cleanString(data.scheme).toLowerCase();
  const domainAllowed = scheme
    ? isAllowedAuthOrigin(`${scheme}://${domain}`)
    : isAllowedAuthOrigin(`https://${domain}`) ||
      isAllowedAuthOrigin(`http://${domain}`);
  if (!domain || !domainAllowed) {
    throw new AuthApiFailure(
      403,
      "permission-denied",
      "siwe-domain-not-allowed",
    );
  }
  const uri = cleanString(data.uri);
  if (!uri) {
    throw new AuthApiFailure(403, "permission-denied", "siwe-uri-not-allowed");
  }
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    throw new AuthApiFailure(403, "permission-denied", "siwe-uri-not-allowed");
  }
  if (
    !isAllowedAuthOrigin(url.origin) ||
    url.username !== "" ||
    url.password !== ""
  ) {
    throw new AuthApiFailure(403, "permission-denied", "siwe-uri-not-allowed");
  }
}

function isExpiredFlow(
  fields: Pick<XRedirectFlow, "createdAtMs" | "expiresAtMs">,
  nowMs: number,
): boolean {
  const expiresAtMs = Number(fields.expiresAtMs);
  const createdAtMs = Number(fields.createdAtMs);
  return (
    !Number.isFinite(expiresAtMs) ||
    expiresAtMs <= 0 ||
    expiresAtMs < nowMs ||
    (Number.isFinite(createdAtMs) &&
      createdAtMs > 0 &&
      nowMs - createdAtMs > X_FLOW_TTL_MS * 2)
  );
}

async function executeAuthMutation(
  request: Request,
  identity: RequestIdentity,
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  dependencies: AuthMutationDependencies,
  operationSignal: AbortSignal,
): Promise<AuthVerificationResponse | LinkedAuthMethodsResponse> {
  const pathname = new URL(request.url).pathname;
  const payload = await body(request);
  const service =
    dependencies.identityService ||
    createAuthIdentityService(env, {
      ...(dependencies.stateRepository === undefined
        ? {}
        : { authState: dependencies.stateRepository }),
      signal: operationSignal,
    });
  if (pathname === "/auth/methods/sol/verify") {
    if (
      !(
        isSolanaAuthVerificationRequest satisfies ApiRequestValidator<`POST ${typeof pathname}`>
      )(payload)
    ) {
      invalidRequest();
    }
    const opId = `intent:${payload.intentId}`;
    const intent = await service.readIntent(
      identity.uid,
      "sol",
      payload.intentId,
      opId,
    );
    const target = `Sign in mons.link with Solana nonce ${intent.nonce}`;
    let valid: boolean;
    try {
      const publicKey = bs58.decode(payload.address);
      const signature = Uint8Array.from(
        Buffer.from(payload.signature, "base64"),
      );
      if (publicKey.byteLength !== 32 || signature.byteLength !== 64) {
        throw new Error("invalid-solana-proof");
      }
      valid = nacl.sign.detached.verify(
        new TextEncoder().encode(target),
        signature,
        publicKey,
      );
    } catch {
      await consumeRejectedIntent(
        service,
        identity.uid,
        "sol",
        payload.intentId,
        intent.consumedAtMs,
      );
      throw new AuthApiFailure(
        400,
        "invalid-argument",
        "Invalid Solana address.",
      );
    }
    if (!valid) {
      await consumeRejectedIntent(
        service,
        identity.uid,
        "sol",
        payload.intentId,
        intent.consumedAtMs,
      );
      return { ok: false } satisfies
        | ApiResponse<`POST ${typeof pathname}`>
        | Promise<ApiResponse<`POST ${typeof pathname}`>>;
    }
    const normalized = normalizeMethodValue("sol", payload.address);
    const input = {
      uid: identity.uid,
      method: "sol",
      methodValueRaw: payload.address,
      normalizedMethodValue: normalized,
      intentId: payload.intentId,
      requestEmoji: payload.emoji,
      requestAura: payload.aura,
      opId,
    } as const;
    const concurrentReplay = await service.prepareVerifiedMethod(input, intent);
    return (concurrentReplay || service.linkVerifiedMethod(input)) satisfies
      | ApiResponse<`POST ${typeof pathname}`>
      | Promise<ApiResponse<`POST ${typeof pathname}`>>;
  }
  if (pathname === "/auth/methods/eth/verify") {
    if (
      !(
        isEthereumAuthVerificationRequest satisfies ApiRequestValidator<`POST ${typeof pathname}`>
      )(payload)
    ) {
      invalidRequest();
    }
    const opId = `intent:${payload.intentId}`;
    let message: ParsedMessage;
    try {
      message = new ParsedMessage(payload.message);
      getAddress(message.address);
    } catch {
      throw new AuthApiFailure(
        400,
        "invalid-argument",
        "Invalid SIWE message.",
      );
    }
    let recoveredAddress: string;
    try {
      recoveredAddress = verifyMessage(payload.message, payload.signature);
    } catch {
      return { ok: false } satisfies
        | ApiResponse<`POST ${typeof pathname}`>
        | Promise<ApiResponse<`POST ${typeof pathname}`>>;
    }
    if (
      normalizeMethodValue("eth", recoveredAddress) !==
      normalizeMethodValue("eth", message.address)
    ) {
      return { ok: false } satisfies
        | ApiResponse<`POST ${typeof pathname}`>
        | Promise<ApiResponse<`POST ${typeof pathname}`>>;
    }
    const intent = await service.readIntent(
      identity.uid,
      "eth",
      payload.intentId,
      opId,
    );
    if (
      message.nonce !== intent.nonce ||
      message.statement !== "mons ftw" ||
      (message.expirationTime !== undefined &&
        Date.parse(message.expirationTime) <= Date.now()) ||
      (message.notBefore !== undefined &&
        Date.parse(message.notBefore) > Date.now())
    ) {
      await consumeRejectedIntent(
        service,
        identity.uid,
        "eth",
        payload.intentId,
        intent.consumedAtMs,
      );
      return { ok: false } satisfies
        | ApiResponse<`POST ${typeof pathname}`>
        | Promise<ApiResponse<`POST ${typeof pathname}`>>;
    }
    try {
      validateSiweLocation({
        ...(message.scheme === undefined ? {} : { scheme: message.scheme }),
        ...(message.domain === undefined ? {} : { domain: message.domain }),
        ...(message.uri === undefined ? {} : { uri: message.uri }),
      });
    } catch (error) {
      await consumeRejectedIntent(
        service,
        identity.uid,
        "eth",
        payload.intentId,
        intent.consumedAtMs,
      );
      throw error;
    }
    const address = normalizeMethodValue("eth", message.address);
    const input = {
      uid: identity.uid,
      method: "eth",
      methodValueRaw: address,
      methodValueLookupRaw: message.address,
      normalizedMethodValue: address,
      intentId: payload.intentId,
      requestEmoji: payload.emoji,
      requestAura: payload.aura,
      opId,
    } as const;
    const concurrentReplay = await service.prepareVerifiedMethod(input, intent);
    return (concurrentReplay || service.linkVerifiedMethod(input)) satisfies
      | ApiResponse<`POST ${typeof pathname}`>
      | Promise<ApiResponse<`POST ${typeof pathname}`>>;
  }
  if (pathname === "/auth/methods/apple/verify") {
    if (
      !(
        isAppleAuthVerificationRequest satisfies ApiRequestValidator<`POST ${typeof pathname}`>
      )(payload)
    ) {
      invalidRequest();
    }
    const opId = `intent:${payload.intentId}`;
    const intent = await service.readIntent(
      identity.uid,
      "apple",
      payload.intentId,
      opId,
    );
    const verified = await (dependencies.verifyApple || verifyAppleIdToken)(
      payload.idToken,
      intent.nonce,
      env,
      ctx,
    );
    const input = {
      uid: identity.uid,
      method: "apple",
      methodValueRaw: verified.sub,
      normalizedMethodValue: normalizeMethodValue("apple", verified.sub),
      intentId: payload.intentId,
      requestEmoji: payload.emoji,
      requestAura: payload.aura,
      appleEmailMasked: verified.emailMasked,
      consentSource: payload.consentSource,
      opId,
    } as const;
    const concurrentReplay = await service.prepareVerifiedMethod(input, intent);
    return (concurrentReplay || service.linkVerifiedMethod(input)) satisfies
      | ApiResponse<`POST ${typeof pathname}`>
      | Promise<ApiResponse<`POST ${typeof pathname}`>>;
  }
  if (pathname === "/auth/methods/unlink") {
    if (
      !(
        isAuthMethodUnlinkRequest satisfies ApiRequestValidator<`POST ${typeof pathname}`>
      )(payload)
    ) {
      invalidRequest();
    }
    return service.unlinkMethod(
      identity.uid,
      payload.method,
      payload.opId,
    ) satisfies
      | ApiResponse<`POST ${typeof pathname}`>
      | Promise<ApiResponse<`POST ${typeof pathname}`>>;
  }
  if (pathname !== "/auth/x/flows/complete") {
    throw new AuthApiFailure(404, "not-found", "not-found");
  }
  if (
    !(
      isXAuthCompletionRequest satisfies ApiRequestValidator<"POST /auth/x/flows/complete">
    )(payload)
  ) {
    invalidRequest();
  }
  const stateRepository =
    dependencies.stateRepository ||
    createAuthStateRepository(env.AUTH_STATE_DB);
  const loadFlow = async (): Promise<XRedirectFlow> => {
    const flow = await stateRepository.getXFlow(payload.flowId);
    if (!flow) {
      throw new AuthApiFailure(
        409,
        "failed-precondition",
        "x-redirect-flow-not-found",
      );
    }
    if (flow.dataEpoch !== 1)
      throw new AuthApiFailure(
        409,
        "failed-precondition",
        "application-data-reset",
      );
    return flow;
  };
  const completedFlowResult = async (
    flow: XRedirectFlow,
  ): Promise<AuthProfileResponse> => {
    const xUserId = cleanString(flow.xUserId);
    const opId = `x-redirect:${payload.flowId}`;
    const storedResult = authProfileReference(flow.result);
    if (!xUserId || !storedResult) {
      throw new AuthApiFailure(
        409,
        "failed-precondition",
        "x-redirect-result-stale",
      );
    }
    const candidate =
      (await service.peekVerifyReplay(opId, "x", identity.uid)) || storedResult;
    const result = await service.refreshCompletedVerifyResult(
      candidate,
      "x",
      identity.uid,
      xUserId,
    );
    if (result) {
      return result;
    }
    throw new AuthApiFailure(
      409,
      "failed-precondition",
      "x-redirect-result-stale",
    );
  };
  const writeTerminalFlow = (flow: XRedirectFlow, fields: XFlowUpdate) =>
    stateRepository.updateXFlow(payload.flowId, fields, flow.revision);
  const commitTerminalFlow = async (
    flow: XRedirectFlow,
    fields: XFlowUpdate,
  ): Promise<AuthProfileResponse | null> => {
    try {
      await writeTerminalFlow(flow, fields);
      return null;
    } catch (error) {
      if (!(error instanceof AuthStateConflict)) {
        throw error;
      }
      console.info(
        JSON.stringify({
          event: "auth_state_conflict",
          operation: "x_flow_completion",
        }),
      );
      const current = await loadFlow();
      if (readStoredLoginUid(current.uid) !== identity.uid) {
        throw new AuthApiFailure(
          403,
          "permission-denied",
          "x-redirect-flow-user-mismatch",
        );
      }
      const status = cleanString(current.status);
      if (status === "completed") {
        return completedFlowResult(current);
      }
      if (status === "failed" || status === "cancelled") {
        if (
          fields.status === "completed" &&
          cleanString(current.errorCode) === "x-redirect-flow-expired"
        ) {
          await writeTerminalFlow(current, fields);
          return null;
        }
        throw new AuthApiFailure(
          409,
          "failed-precondition",
          cleanString(current.errorCode) || "x-redirect-failed",
        );
      }
      if (
        status === "verified" &&
        cleanString(current.intentId) === cleanString(flow.intentId) &&
        cleanString(current.xUserId) === cleanString(flow.xUserId) &&
        cleanString(current.xUsername) === cleanString(flow.xUsername) &&
        current.consentSource === flow.consentSource
      ) {
        await writeTerminalFlow(current, fields);
        return null;
      }
      throw error;
    }
  };
  let flow = await loadFlow();
  let refreshedFlow = false;
  while (true) {
    if (readStoredLoginUid(flow.uid) !== identity.uid) {
      throw new AuthApiFailure(
        403,
        "permission-denied",
        "x-redirect-flow-user-mismatch",
      );
    }
    const status = cleanString(flow.status);
    if (status === "completed") {
      return completedFlowResult(flow) satisfies
        | ApiResponse<`POST ${typeof pathname}`>
        | Promise<ApiResponse<`POST ${typeof pathname}`>>;
    }
    if (status === "failed" || status === "cancelled") {
      throw new AuthApiFailure(
        409,
        "failed-precondition",
        cleanString(flow.errorCode) || "x-redirect-failed",
      );
    }
    if (status === "verified") {
      break;
    }
    const expiredAtMs = (dependencies.now || Date.now)();
    if (!isExpiredFlow(flow, expiredAtMs)) {
      throw new AuthApiFailure(
        409,
        "failed-precondition",
        "x-redirect-not-ready",
      );
    }
    try {
      await writeTerminalFlow(flow, {
        status: "failed",
        errorCode: "x-redirect-flow-expired",
        processingStartedAtMs: null,
        updatedAtMs: expiredAtMs,
      });
    } catch (error) {
      if (error instanceof AuthStateConflict && !refreshedFlow) {
        refreshedFlow = true;
        flow = await loadFlow();
        continue;
      }
      throw error;
    }
    throw new AuthApiFailure(
      504,
      "deadline-exceeded",
      "x-redirect-flow-expired",
    );
  }
  const nowMs = (dependencies.now || Date.now)();
  const xUserId = cleanString(flow.xUserId);
  const intentId = cleanString(flow.intentId);
  if (!intentId || !xUserId) {
    throw new AuthApiFailure(
      409,
      "failed-precondition",
      "x-redirect-missing-verified-data",
    );
  }
  const opId = `x-redirect:${payload.flowId}`;
  const replay = await service.peekVerifyReplay(opId, "x", identity.uid);
  if (replay) {
    return ((await commitTerminalFlow(flow, {
      status: "completed",
      result: { profileId: replay.profileId, opId: replay.opId },
      completedAtMs: nowMs,
      updatedAtMs: nowMs,
      errorCode: null,
    })) || replay) satisfies
      | ApiResponse<`POST ${typeof pathname}`>
      | Promise<ApiResponse<`POST ${typeof pathname}`>>;
  }
  const input = {
    uid: identity.uid,
    method: "x",
    methodValueRaw: xUserId,
    methodValueLookupRaw: xUserId,
    normalizedMethodValue: normalizeMethodValue("x", xUserId),
    intentId,
    requestEmoji: payload.emoji,
    requestAura: payload.aura,
    xUsername: cleanString(flow.xUsername) || null,
    consentSource: flow.consentSource === "settings" ? "settings" : "signin",
    opId,
  } as const;
  let response: AuthProfileResponse;
  try {
    const intent = await service.readIntent(identity.uid, "x", intentId, opId);
    response =
      (await service.prepareVerifiedMethod(input, intent)) ||
      (await service.linkVerifiedMethod(input));
  } catch (error) {
    if (error instanceof AuthApiFailure && error.message === "intent-expired") {
      const racedResult = await commitTerminalFlow(flow, {
        status: "failed",
        errorCode: "x-redirect-flow-expired",
        updatedAtMs: nowMs,
      });
      if (racedResult) {
        return racedResult satisfies
          | ApiResponse<`POST ${typeof pathname}`>
          | Promise<ApiResponse<`POST ${typeof pathname}`>>;
      }
      throw new AuthApiFailure(
        504,
        "deadline-exceeded",
        "x-redirect-flow-expired",
      );
    }
    throw error;
  }
  const completedAtMs = (dependencies.now || Date.now)();
  return ((await commitTerminalFlow(flow, {
    status: "completed",
    result: {
      profileId: response.profileId,
      opId: response.opId,
    },
    completedAtMs,
    updatedAtMs: completedAtMs,
    errorCode: null,
  })) || response) satisfies
    | ApiResponse<`POST ${typeof pathname}`>
    | Promise<ApiResponse<`POST ${typeof pathname}`>>;
}

export async function handleAuthMutation(
  request: Request,
  identity: RequestIdentity,
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  dependencies: AuthMutationDependencies = {},
): Promise<AuthVerificationResponse | LinkedAuthMethodsResponse> {
  const operationSignal = AbortSignal.timeout(
    dependencies.operationDeadlineMs ?? AUTH_MUTATION_DEADLINE_MS,
  );
  try {
    const response = await executeAuthMutation(
      request,
      identity,
      env,
      ctx,
      dependencies,
      operationSignal,
    );
    if (
      "uid" in response &&
      request.headers.get(PROFILE_REVISION_HEADER) !== "1"
    ) {
      const { profileRevision: _revision, win: _win, ...legacy } = response;
      return legacy;
    }
    return response;
  } catch (error) {
    if (operationSignal.aborted) {
      throw new AuthApiFailure(
        504,
        "deadline-exceeded",
        "auth-operation-timeout",
      );
    }
    throw error;
  }
}

export { validateSiweLocation };
