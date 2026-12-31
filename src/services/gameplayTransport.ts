import {
  API_ROOT,
  ApiServiceError,
  fetchJsonResponse,
  readBoundedJson,
  responseError as apiResponseError,
  withJsonRequest,
  type ApiErrorPolicy,
} from "./apiTransport";
import { cancelBody } from "./applicationTransport.ts";
import {
  EVENT_BOOKMARK_HEADER,
  EVENT_ETAG_HEADER,
  MAX_EVENT_READ_RESPONSE_BYTES,
} from "@mons/shared/events";
import { AuthApiError, type AuthTokenProvider } from "./authApi";

export const GAMEPLAY_API_ROOT = API_ROOT;
export const GAMEPLAY_API_TIMEOUT_MS = 30_000;

export type ConditionalRead<T> =
  | {
      kind: "modified";
      value: T;
      etag: string;
      bookmark: string;
    }
  | {
      kind: "not-modified";
      etag: string;
      bookmark: string;
    };

export type ConditionalReadOptions = {
  etag?: string | null;
  bookmark?: string | null;
  signal?: AbortSignal;
};

export class GameplayApiError extends ApiServiceError {
  override name = "GameplayApiError";

  get sessionFailure():
    "leaseContention" | "targetChanged" | "proposalGone" | null {
    switch (this.message) {
      case "invite-busy":
      case "invite-lease-lost":
        return this.code === "aborted" ? "leaseContention" : null;
      case "rematch-target-changed":
        return "targetChanged";
      case "rematch-no-longer-pending":
        return "proposalGone";
      default:
        return null;
    }
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const gameplayErrorPolicy: ApiErrorPolicy<GameplayApiError> = {
  createError: (code, message, details) =>
    new GameplayApiError(code, message, details),
  normalizeError: (error) => {
    if (error instanceof GameplayApiError) return error;
    if (error instanceof AuthApiError) {
      return new GameplayApiError(error.code, error.message, error.details);
    }
    return undefined;
  },
  unavailableMessage: "Gameplay service is unavailable.",
  timeoutMessage: "Gameplay request timed out.",
};

function unavailable() {
  return new GameplayApiError(
    "unavailable",
    gameplayErrorPolicy.unavailableMessage,
  );
}

function cancellationError(code: "aborted" | "timeout") {
  return code === "aborted"
    ? new GameplayApiError("aborted", "request-aborted")
    : new GameplayApiError("unavailable", gameplayErrorPolicy.timeoutMessage);
}

export function responseError(
  value: unknown,
  status: number,
): GameplayApiError {
  return apiResponseError(value, status, gameplayErrorPolicy);
}

export function readGameplayJson(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
) {
  return readBoundedJson(response, maxBytes, {
    signal,
    invalid: unavailable,
    finiteLengthOnly: true,
  });
}

export async function readPublicGameplay<T>(
  createUrl: () => URL,
  maxBytes: number,
  validate: (value: unknown) => value is T,
  timing?: { timeoutMs: number; signal: AbortSignal | undefined },
): Promise<T> {
  const read = async (signal: AbortSignal, check?: () => void) => {
    try {
      const response = await fetchJsonResponse(createUrl(), {
        method: "GET",
        signal,
      });
      if (check && signal.aborted) cancelBody(response);
      check?.();
      const payload = await readGameplayJson(
        response,
        maxBytes,
        check ? signal : undefined,
      );
      check?.();
      if (!response.ok) throw responseError(payload, response.status);
      if (!validate(payload)) throw unavailable();
      return payload;
    } catch (error) {
      check?.();
      throw error instanceof GameplayApiError ? error : unavailable();
    }
  };
  if (timing)
    return withJsonRequest(timing, cancellationError, ({ signal, check }) =>
      read(signal, check),
    );
  // History reads rely on fetch abort and report a generic service error.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GAMEPLAY_API_TIMEOUT_MS);
  try {
    return await read(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

function conditionalHeader(response: Response, name: string): string | null {
  const value = response.headers.get(name)?.trim() || "";
  return value && value.length <= 4_096 ? value : null;
}

type ConditionalGameplayReader = <T>(
  url: URL,
  validate: (value: unknown) => value is T,
  options?: Pick<ConditionalReadOptions, "etag" | "bookmark">,
) => Promise<ConditionalRead<T>>;

export async function withConditionalGameplayReads<T>(
  tokenProvider: AuthTokenProvider,
  options: ConditionalReadOptions,
  operation: (read: ConditionalGameplayReader) => Promise<T>,
): Promise<T> {
  return withJsonRequest(
    {
      signal: options.signal,
      timeoutMs: GAMEPLAY_API_TIMEOUT_MS,
      tokenProvider,
    },
    cancellationError,
    async ({ signal, check, send }) => {
      let initialized = false;
      const read: ConditionalGameplayReader = async (
        url,
        validate,
        readOptions = {},
      ) => {
        let etag: string | undefined;
        const response = await send(async (refresh) => {
          check();
          if (initialized) tokenProvider.assertCurrentUser?.();
          const token = await tokenProvider(refresh);
          check();
          tokenProvider.assertCurrentUser?.();
          initialized = true;
          const headers = new Headers();
          etag = readOptions.etag?.trim();
          const bookmark = readOptions.bookmark?.trim();
          if (etag) headers.set("If-None-Match", etag);
          if (bookmark) headers.set(EVENT_BOOKMARK_HEADER, bookmark);
          const result = await fetchJsonResponse(
            url,
            { method: "GET", headers, signal },
            token,
          );
          if (signal.aborted) cancelBody(result);
          check();
          return result;
        });
        const modified = response.status !== 304;
        let payload: unknown;
        if (modified) {
          payload = await readGameplayJson(
            response,
            MAX_EVENT_READ_RESPONSE_BYTES,
            signal,
          );
          check();
          if (!response.ok) throw responseError(payload, response.status);
        }
        const responseEtag = conditionalHeader(response, EVENT_ETAG_HEADER);
        const bookmark = conditionalHeader(response, EVENT_BOOKMARK_HEADER);
        if (!responseEtag || !bookmark) throw unavailable();
        if (!modified) {
          if (!etag) throw unavailable();
          tokenProvider.assertCurrentUser?.();
          return { kind: "not-modified", etag: responseEtag, bookmark };
        }
        if (!validate(payload)) throw unavailable();
        tokenProvider.assertCurrentUser?.();
        return {
          kind: "modified",
          value: payload,
          etag: responseEtag,
          bookmark,
        };
      };
      try {
        const result = await operation(read);
        check();
        tokenProvider.assertCurrentUser?.();
        return result;
      } catch (error) {
        check();
        throw gameplayErrorPolicy.normalizeError(error) ?? unavailable();
      }
    },
  );
}

export function conditionalGameplayRead<T>(
  url: URL,
  tokenProvider: AuthTokenProvider,
  validate: (value: unknown) => value is T,
  options: ConditionalReadOptions,
): Promise<ConditionalRead<T>> {
  return withConditionalGameplayReads(tokenProvider, options, (read) =>
    read(url, validate, options),
  );
}
