import {
  parseApiErrorDetails,
  type ApiErrorDetails,
} from "@mons/shared/api-errors";
import { cancelBody, fetchApplicationData } from "./applicationTransport.ts";
import type {
  ApiEndpoint,
  ApiHttpUrl,
  ApiResponse,
} from "@mons/shared/api-contracts";

export { API_ROOT } from "./applicationTransport.ts";

export class ApiServiceError extends Error {
  readonly code: string;
  readonly details: ApiErrorDetails | undefined;

  constructor(code: string, message: string, details?: ApiErrorDetails) {
    super(message);
    this.code = code;
    this.details = parseApiErrorDetails(code, details);
  }
}

export class SnapshotApiError extends Error {
  readonly code: string;
  readonly status: number | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(code: string, status?: number, retryAfterMs?: number) {
    super(code);
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export type AuthTokenProvider = ((forceRefresh: boolean) => Promise<string>) & {
  readonly assertCurrentUser?: () => void;
};

export type ApiErrorPolicy<E extends Error = Error> = {
  createError: (code: string, message: string, details?: ApiErrorDetails) => E;
  normalizeError: (error: unknown) => Error | undefined;
  normalizeResponseError?: (error: unknown) => Error | undefined;
  unavailableMessage: string;
  timeoutMessage: string;
  timeoutCode?: string;
};

export type JsonDelivery<T> = {
  createRequestInit: () => Omit<RequestInit, "cache" | "signal">;
  tryLive?: (signal: AbortSignal, remainingMs: number) => Promise<T | null>;
};

type AuthenticatedJsonRequest<T> = {
  url: string;
  cache?: "default" | "no-store";
  tokenProvider: AuthTokenProvider;
  validate: (value: unknown) => value is T;
  timeoutMs: number;
  maxResponseBytes: number;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
  readJson?: (
    response: Response,
    maxResponseBytes: number,
    signal: AbortSignal,
  ) => Promise<unknown>;
  assertCurrentUser?: () => void;
  errors: ApiErrorPolicy;
} & (JsonDelivery<T> | { prepare: () => Promise<JsonDelivery<T>> });

type ChannelJsonRequest<T> = RequestOptions & {
  maxResponseBytes: number;
  validate: (value: unknown) => value is T;
  createError: (code: string, status?: number, retryAfterMs?: number) => Error;
};

type SnapshotJsonRead<T> = ChannelJsonRequest<T> & { url: string };

export type EndpointSnapshotJsonRead<
  Key extends Extract<ApiEndpoint, `GET ${string}`>,
> = ChannelJsonRequest<ApiResponse<Key>> & { url: ApiHttpUrl<Key> };

type RequestOptions = {
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  tokenProvider?: AuthTokenProvider | undefined;
};

type RequestScope = {
  signal: AbortSignal;
  check: (expired?: boolean) => void;
  send: (attempt: (refresh: boolean) => Promise<Response>) => Promise<Response>;
};

export async function withJsonRequest<T>(
  { timeoutMs, signal, tokenProvider }: RequestOptions,
  createError: (reason: "aborted" | "timeout") => Error,
  run: (scope: RequestScope) => Promise<T>,
): Promise<T> {
  if (signal?.aborted) throw createError("aborted");
  const controller = new AbortController();
  let failure: Error | undefined;
  let rejectCancellation: (error: Error) => void;
  const cancellation = new Promise<never>((_, reject) => {
    rejectCancellation = reject;
  });
  const cancel = (reason: "aborted" | "timeout") => {
    if (failure) return failure;
    failure = createError(reason);
    rejectCancellation(failure);
    controller.abort();
    return failure;
  };
  const onAbort = () => cancel("aborted");
  const timer = setTimeout(() => cancel("timeout"), timeoutMs);
  signal?.addEventListener("abort", onAbort, { once: true });
  const check = (expired = false) => {
    if (failure) throw failure;
    if (expired) throw cancel("timeout");
  };
  // All pages of a conditional read share one refresh and one deadline.
  let canRefresh = !!tokenProvider;
  const send: RequestScope["send"] = async (attempt) => {
    const response = await attempt(false);
    if (response.status !== 401 || !canRefresh) return response;
    canRefresh = false;
    cancelBody(response);
    return attempt(true);
  };
  try {
    return await Promise.race([
      run({ signal: controller.signal, check, send }),
      cancellation,
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function readBoundedJson(
  response: Response,
  maxResponseBytes: number,
  {
    signal,
    invalid,
    normalizeError,
    finiteLengthOnly,
  }: {
    signal?: AbortSignal | undefined;
    invalid: () => Error;
    normalizeError?:
      | ((error: unknown, readingChunk: boolean) => Error | undefined)
      | undefined;
    finiteLengthOnly?: boolean;
  },
): Promise<unknown> {
  const contentLength = Number(response.headers.get("Content-Length"));
  if (
    contentLength > maxResponseBytes &&
    (!finiteLengthOnly || Number.isFinite(contentLength))
  ) {
    cancelBody(response);
    throw invalid();
  }
  if (!response.body) {
    throw invalid();
  }
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: string[] = [];
  let bytesRead = 0;
  let readingChunk = false;
  try {
    if (signal?.aborted) {
      throw invalid();
    }
    while (true) {
      readingChunk = true;
      const { done, value } = await reader.read();
      readingChunk = false;
      if (done) break;
      bytesRead += value.byteLength;
      if (bytesRead > maxResponseBytes) {
        throw invalid();
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return JSON.parse(chunks.join("")) as unknown;
  } catch (error) {
    cancel();
    throw normalizeError?.(error, readingChunk) ?? invalid();
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

export function responseError<E extends Error>(
  payload: unknown,
  status: number,
  errors: Pick<ApiErrorPolicy<E>, "createError" | "unavailableMessage">,
): E {
  const body =
    typeof payload === "object" && payload !== null && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  const code =
    typeof body.error === "string" && body.error.trim()
      ? body.error.trim()
      : status === 401
        ? "unauthenticated"
        : "unavailable";
  const message =
    typeof body.message === "string" && body.message.trim()
      ? body.message.trim()
      : errors.unavailableMessage;
  try {
    return errors.createError(
      code,
      message,
      parseApiErrorDetails(code, body.details),
    );
  } catch {
    return errors.createError("unavailable", errors.unavailableMessage);
  }
}

export function retryAfterMs(response: Response): number | undefined {
  const value = response.headers.get("Retry-After");
  if (!value) return undefined;
  const seconds = Number(value);
  const delay = Number.isFinite(seconds)
    ? seconds * 1_000
    : Date.parse(value) - Date.now();
  return Number.isFinite(delay) && delay >= 0 ? delay : undefined;
}

export function fetchJsonResponse(
  url: string | URL,
  init: RequestInit,
  token?: string | null,
  {
    fetcher,
    ...overrides
  }: {
    fetcher?: typeof fetch | undefined;
    cache?: RequestCache;
    signal?: AbortSignal;
  } = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  if (token != null) headers.set("Authorization", `Bearer ${token}`);
  if (init.body !== undefined) headers.set("Content-Type", "application/json");
  return fetchApplicationData(
    url,
    { cache: "no-store", ...init, ...overrides, headers },
    fetcher,
  );
}

export function readSnapshotJson<T>(request: SnapshotJsonRead<T>): Promise<T> {
  const { url } = request;
  return requestChannelJson(request, {
    snapshot: true,
    fetchResponse: (token, signal) =>
      fetchJsonResponse(
        url,
        { method: "GET", redirect: "error", signal },
        token || null,
      ),
  });
}

export function requestChannelJson<T>(
  request: ChannelJsonRequest<T>,
  {
    fetchResponse,
    conflict,
    snapshot,
  }: {
    fetchResponse: (
      token: string | null,
      signal: AbortSignal,
      assertCurrent: () => void,
    ) => Promise<Response>;
    conflict?: (payload: unknown) => Error;
    snapshot?: boolean;
  },
): Promise<T> {
  const { tokenProvider, createError, validate, maxResponseBytes } = request;
  const invalid = () => createError("invalid-response");
  return withJsonRequest(
    request,
    createError,
    async ({ signal, check, send }) => {
      const deadline = Date.now() + request.timeoutMs;
      const assertCurrent = () => {
        check(Date.now() >= deadline);
        tokenProvider?.assertCurrentUser?.();
      };
      const response = await send(async (refresh) => {
        assertCurrent();
        const token = tokenProvider ? await tokenProvider(refresh) : null;
        assertCurrent();
        const result = await fetchResponse(token, signal, assertCurrent);
        try {
          assertCurrent();
        } catch (error) {
          cancelBody(result);
          throw error;
        }
        return result;
      });
      const onConflict = response.status === 409 ? conflict : undefined;
      if (!response.ok && !onConflict) {
        cancelBody(response);
        const code = `http-${response.status}`;
        throw snapshot
          ? createError(code, response.status, retryAfterMs(response))
          : createError(code);
      }
      const payload = await readBoundedJson(response, maxResponseBytes, {
        signal: snapshot ? signal : undefined,
        invalid,
        normalizeError: (error, readingChunk) =>
          snapshot && readingChunk && error instanceof TypeError
            ? error
            : undefined,
      });
      assertCurrent();
      if (onConflict) throw onConflict(payload);
      if (!validate(payload)) throw invalid();
      return payload;
    },
  );
}

export function authenticatedJsonRequest<T>(
  request: AuthenticatedJsonRequest<T>,
): Promise<T> {
  const {
    url,
    cache = "no-store",
    tokenProvider,
    validate,
    maxResponseBytes,
    fetcher,
    readJson,
    assertCurrentUser,
    errors,
  } = request;
  const invalid = () =>
    errors.createError("unavailable", errors.unavailableMessage);
  const cancelled = (code: "timeout" | "aborted") =>
    code === "aborted"
      ? errors.createError("aborted", "request-aborted")
      : errors.createError(
          errors.timeoutCode ?? "unavailable",
          errors.timeoutMessage,
        );

  return withJsonRequest(request, cancelled, async ({ signal, send }) => {
    const deadline = performance.now() + request.timeoutMs;
    const remainingMs = () => {
      const ms = deadline - performance.now();
      if (signal.aborted || ms <= 0) throw cancelled("timeout");
      return ms;
    };
    const assertActive = () => {
      const remaining = remainingMs();
      assertCurrentUser?.();
      return remaining;
    };
    try {
      const { createRequestInit, tryLive } =
        "prepare" in request ? await request.prepare() : request;
      remainingMs();
      if (tryLive) {
        await tokenProvider(false);
        const budget = assertActive();
        let reply: T | null;
        try {
          reply = await tryLive(signal, budget);
        } finally {
          assertActive();
        }
        if (reply !== null) {
          if (!validate(reply)) throw invalid();
          return reply;
        }
      }
      const response = await send(async (refresh) => {
        if (refresh) remainingMs();
        const token = await tokenProvider(refresh);
        assertActive();
        return fetchJsonResponse(url, createRequestInit(), token, {
          cache,
          signal,
          fetcher,
        });
      });
      const payload = await (readJson
        ? readJson(response, maxResponseBytes, signal)
        : readBoundedJson(response, maxResponseBytes, {
            signal,
            invalid,
            normalizeError: errors.normalizeResponseError,
          }));
      if (!response.ok) {
        assertActive();
        throw responseError(payload, response.status, errors);
      }
      if (!validate(payload)) throw invalid();
      assertActive();
      return payload;
    } catch (error) {
      throw errors.normalizeError(error) ?? invalid();
    }
  });
}
