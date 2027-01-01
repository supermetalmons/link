import { requestsOrderedRound } from "@mons/shared/data-contract";
import type { ApiQuery } from "@mons/shared/api-contracts";
import {
  isSessionBootstrap,
  isSessionBootstrapTarget,
  isSessionEventBootstrapTarget,
  isSessionIdentityBootstrap,
  SESSION_IDENTITY_BOOTSTRAP_MAX_RESPONSE_BYTES,
  type SessionIdentityBootstrap,
  type SessionBootstrap,
  type SessionBootstrapFailure,
  type SessionBootstrapTarget,
  type SessionEventBootstrap,
  type SessionEventBootstrapTarget,
} from "@mons/shared/session-bootstrap";
import {
  SESSION_ANONYMOUS_PATH,
  SESSION_REFRESH_PATH,
  type SessionTokenResponse,
} from "@mons/shared/session-auth";
import { AuthApiFailure } from "./authErrors.ts";
import {
  readRequestedAuthIdentity,
  type AuthIdentityReader,
} from "./authProfileRepository.ts";
import {
  GameBootstrapRateLimitFailure,
  readAuthenticatedGameBootstrap,
  type GameBootstrapDependencies,
  type GameBootstrapMeasure,
} from "./gameBootstrap.ts";
import {
  readOptionalEventSnapshotSeed,
  type EventSnapshotSeedDependencies,
} from "./eventSnapshotResponse.ts";
export const GAME_BOOTSTRAP_ENRICHMENT_TIMEOUT_MS = 10_000;
type SessionQuery = ApiQuery<
  "POST /auth/session/anonymous" | "POST /auth/session/refresh"
>;

type Timer = ReturnType<typeof setTimeout> | number;

export type SessionIdentityBootstrapDependencies = {
  readIdentity?: AuthIdentityReader;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => Timer;
  clearTimer?: (timer: Timer) => void;
};

export function readSessionIdentityBootstrapRequested(
  request: Request,
): boolean {
  const url = new URL(request.url);
  if (!url.searchParams.has("bootstrapIdentity" satisfies keyof SessionQuery))
    return false;
  if (
    (url.pathname !== SESSION_ANONYMOUS_PATH &&
      url.pathname !== SESSION_REFRESH_PATH) ||
    url.searchParams.getAll("bootstrapIdentity" satisfies keyof SessionQuery)
      .length !== 1 ||
    url.searchParams.get("bootstrapIdentity" satisfies keyof SessionQuery) !==
      ("1" satisfies NonNullable<SessionQuery["bootstrapIdentity"]>) ||
    [...url.searchParams.keys()].some(
      (key) =>
        ![
          "bootstrapIdentity" satisfies keyof SessionQuery,
          "bootstrapInviteId" satisfies keyof SessionQuery,
          "bootstrapSelection" satisfies keyof SessionQuery,
          "bootstrapEventId" satisfies keyof SessionQuery,
        ].includes(key),
    )
  ) {
    throw new AuthApiFailure(
      400,
      "invalid-argument",
      "invalid-bootstrap-request",
    );
  }
  return true;
}

export async function readSessionIdentityBootstrap(
  request: Request,
  uid: string,
  env: Env,
  dependencies: SessionIdentityBootstrapDependencies = {},
): Promise<SessionIdentityBootstrap> {
  const now = dependencies.now || Date.now;
  const deadline = now() + GAME_BOOTSTRAP_ENRICHMENT_TIMEOUT_MS;
  const unavailable = (): SessionIdentityBootstrap => ({
    ok: false,
    status: 503,
  });
  let resolveCancellation: (value: SessionIdentityBootstrap) => void = () =>
    undefined;
  let canceled = false;
  const cancellation = new Promise<SessionIdentityBootstrap>((resolve) => {
    resolveCancellation = resolve;
  });
  const cancel = () => {
    canceled = true;
    resolveCancellation(unavailable());
  };
  const timer = (dependencies.setTimer || setTimeout)(
    cancel,
    GAME_BOOTSTRAP_ENRICHMENT_TIMEOUT_MS,
  );
  request.signal.addEventListener("abort", cancel, { once: true });
  try {
    if (request.signal.aborted) return unavailable();
    const result = await Promise.race([
      readRequestedAuthIdentity(
        request,
        env.PROFILE_DB,
        uid,
        dependencies.readIdentity,
      ),
      cancellation,
    ]);
    if (
      canceled ||
      request.signal.aborted ||
      now() >= deadline ||
      !isSessionIdentityBootstrap(result) ||
      new TextEncoder().encode(JSON.stringify(result)).byteLength >
        SESSION_IDENTITY_BOOTSTRAP_MAX_RESPONSE_BYTES
    ) {
      return unavailable();
    }
    return result;
  } catch (error) {
    return !canceled &&
      !request.signal.aborted &&
      now() < deadline &&
      error instanceof AuthApiFailure &&
      error.status === 409 &&
      error.message === "profile-repair-required"
      ? { ok: false, status: 409 }
      : unavailable();
  } finally {
    (dependencies.clearTimer || clearTimeout)(timer);
    request.signal.removeEventListener("abort", cancel);
  }
}

export type SessionBootstrapDependencies = GameBootstrapDependencies &
  EventSnapshotSeedDependencies & {
    now?: () => number;
    logFailure?: () => void;
    setTimer?: (callback: () => void, delayMs: number) => Timer;
    clearTimer?: (timer: Timer) => void;
  };

export function readSessionBootstrapTarget(
  request: Request,
): SessionBootstrapTarget | SessionEventBootstrapTarget | null {
  const url = new URL(request.url);
  const params = url.searchParams;
  if (params.has("bootstrapEventId" satisfies keyof SessionQuery)) {
    const target = {
      eventId: params.get("bootstrapEventId" satisfies keyof SessionQuery),
    };
    if (
      (url.pathname !== SESSION_ANONYMOUS_PATH &&
        url.pathname !== SESSION_REFRESH_PATH) ||
      params.getAll("bootstrapEventId" satisfies keyof SessionQuery).length !==
        1 ||
      [...params.keys()].some(
        (key) =>
          key !== ("bootstrapEventId" satisfies keyof SessionQuery) &&
          key !== ("bootstrapIdentity" satisfies keyof SessionQuery),
      ) ||
      !isSessionEventBootstrapTarget(target)
    )
      throw new AuthApiFailure(
        400,
        "invalid-argument",
        "invalid-bootstrap-request",
      );
    return target satisfies {
      eventId: NonNullable<SessionQuery["bootstrapEventId"]>;
    };
  }
  if (
    !params.has("bootstrapInviteId" satisfies keyof SessionQuery) &&
    !params.has("bootstrapSelection" satisfies keyof SessionQuery)
  )
    return null;
  const target = {
    inviteId: params.get("bootstrapInviteId" satisfies keyof SessionQuery),
    selection:
      params.get("bootstrapSelection" satisfies keyof SessionQuery) ??
      ("current" satisfies NonNullable<SessionQuery["bootstrapSelection"]>),
  };
  if (
    (url.pathname !== SESSION_ANONYMOUS_PATH &&
      url.pathname !== SESSION_REFRESH_PATH) ||
    params.getAll("bootstrapInviteId" satisfies keyof SessionQuery).length !==
      1 ||
    params.getAll("bootstrapSelection" satisfies keyof SessionQuery).length >
      1 ||
    [...params.keys()].some(
      (key) =>
        key !== ("bootstrapInviteId" satisfies keyof SessionQuery) &&
        key !== ("bootstrapSelection" satisfies keyof SessionQuery) &&
        key !== ("bootstrapIdentity" satisfies keyof SessionQuery),
    ) ||
    !isSessionBootstrapTarget(target)
  )
    throw new AuthApiFailure(
      400,
      "invalid-argument",
      "invalid-bootstrap-request",
    );
  return target satisfies {
    inviteId: NonNullable<SessionQuery["bootstrapInviteId"]>;
    selection: NonNullable<SessionQuery["bootstrapSelection"]>;
  };
}

export async function readSessionEventBootstrap(
  request: Request,
  target: SessionEventBootstrapTarget,
  env: Env,
  dependencies: EventSnapshotSeedDependencies = {},
): Promise<SessionEventBootstrap> {
  const seed = await readOptionalEventSnapshotSeed(
    env,
    target.eventId,
    request.signal,
    dependencies,
  );
  return { ...target, result: seed || { ok: false, status: 503 } };
}

function failure(error: unknown): SessionBootstrapFailure {
  if (error instanceof GameBootstrapRateLimitFailure)
    return { ok: false, status: 429, retryAfterMs: error.retryAfterMs };
  if (error instanceof AuthApiFailure) {
    const status = error.status;
    if (
      status === 403 ||
      status === 404 ||
      status === 409 ||
      status === 429 ||
      status === 503
    )
      return { ok: false, status };
  }
  return { ok: false, status: 503 };
}

export async function readSessionBootstrap(
  request: Request,
  target: SessionBootstrapTarget,
  session: SessionTokenResponse,
  env: Env,
  dependencies: SessionBootstrapDependencies = {},
): Promise<SessionBootstrap> {
  const now = dependencies.now || Date.now;
  const deadline = now() + GAME_BOOTSTRAP_ENRICHMENT_TIMEOUT_MS;
  const controller = new AbortController();
  const timeout = () =>
    new AuthApiFailure(503, "unavailable", "game-bootstrap-timeout");
  let rejectCancellation: (error: Error) => void = () => undefined;
  const cancellation = new Promise<never>((_resolve, reject) => {
    rejectCancellation = reject;
  });
  const cancel = () => {
    controller.abort();
    rejectCancellation(timeout());
  };
  const assertCurrent = () => {
    if (
      controller.signal.aborted ||
      request.signal.aborted ||
      now() >= deadline
    ) {
      controller.abort();
      throw timeout();
    }
  };
  const measure: GameBootstrapMeasure = async (name, work) => {
    assertCurrent();
    const value = dependencies.measure
      ? await dependencies.measure(name, work)
      : await work();
    assertCurrent();
    return value;
  };
  const timer = (dependencies.setTimer || setTimeout)(
    cancel,
    GAME_BOOTSTRAP_ENRICHMENT_TIMEOUT_MS,
  );
  request.signal.addEventListener("abort", cancel, { once: true });
  try {
    assertCurrent();
    const result = await Promise.race([
      readAuthenticatedGameBootstrap(
        {
          ...target,
          identity: {
            uid: session.uid,
            sid: session.sessionId,
            authExpiresAtMs: session.accessExpiresAtMs,
          },
          signal: controller.signal,
        },
        env,
        { ...dependencies, measure, ordered: requestsOrderedRound(request) },
      ),
      cancellation,
    ]);
    assertCurrent();
    const bootstrap = { ...target, result };
    return isSessionBootstrap(bootstrap)
      ? bootstrap
      : { ...target, result: failure(null) };
  } catch (error) {
    if (!(error instanceof AuthApiFailure) && !controller.signal.aborted)
      (
        dependencies.logFailure ||
        (() => console.error({ event: "session_bootstrap_failure" }))
      )();
    return { ...target, result: failure(error) };
  } finally {
    (dependencies.clearTimer || clearTimeout)(timer);
    request.signal.removeEventListener("abort", cancel);
  }
}
