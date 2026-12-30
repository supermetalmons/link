import { AuthApiFailure } from "./authErrors.ts";
import {
  loginsShareProfile,
  requireProfileOwnershipSnapshot,
  type ProfileOwnershipReader,
} from "./profileOwnership.ts";
import type { RequestIdentity } from "./requestIdentity.ts";

const MATCH_ADMISSION_TIMEOUT_MS = 20_000;

export type MatchAdmissionDependencies = {
  assertMutationAllowed?: () => Promise<void>;
  signal?: AbortSignal;
};

export async function withMatchAdmission<T>(
  { signal: parent, assertMutationAllowed }: MatchAdmissionDependencies,
  authorize: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  parent?.throwIfAborted();
  const controller = new AbortController();
  const signal = parent
    ? AbortSignal.any([parent, controller.signal])
    : controller.signal;
  // An uncancelled deadline keeps the socket's Durable Object awake after the reply.
  const timer = setTimeout(
    () =>
      controller.abort(
        new DOMException("The operation timed out.", "TimeoutError"),
      ),
    MATCH_ADMISSION_TIMEOUT_MS,
  );
  try {
    const admission = await authorize(signal);
    signal.throwIfAborted();
    await assertMutationAllowed?.();
    signal.throwIfAborted();
    return admission;
  } finally {
    clearTimeout(timer);
  }
}

export async function authorizeMatchPlayer(
  identity: RequestIdentity,
  playerId: string,
  repository: ProfileOwnershipReader,
  {
    signal,
    additionalLoginUids = [],
  }: {
    signal?: AbortSignal;
    additionalLoginUids?: readonly string[];
  } = {},
): Promise<void> {
  if (identity.uid === playerId) return;
  signal?.throwIfAborted();
  const ownership = await requireProfileOwnershipSnapshot(repository, {
    loginUids: [identity.uid, playerId, ...additionalLoginUids],
    profileIds: [],
  });
  if (!loginsShareProfile(ownership, identity.uid, playerId)) {
    throw new AuthApiFailure(403, "permission-denied", "permission-denied");
  }
}
