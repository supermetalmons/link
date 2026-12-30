import {
  isMoveInput,
  type MoveInput,
  type SubmitMoveResponse,
} from "@mons/shared/game-sessions";
import { AuthApiFailure } from "./authErrors.ts";
import { enforceRateLimit } from "./rateLimit.ts";
import {
  authorizeMatchMutation,
  type MatchMutationAdmissionDependencies,
  type MatchMutationRepository,
} from "./matchMutationAdmission.ts";
import type { RequestIdentity } from "./requestIdentity.ts";

export type AdmittedMove = MoveInput & { opponentId: string | null };

export type SubmitMoveDependencies = MatchMutationAdmissionDependencies & {
  submitCanonical: (request: AdmittedMove) => Promise<SubmitMoveResponse>;
};

export async function enforceMatchMoveRateLimit(
  rateLimiter: RateLimit,
  uid: string,
): Promise<void> {
  return enforceRateLimit(
    rateLimiter,
    `match-move:${uid}`,
    "Too many move attempts.",
  );
}

export async function submitMove(
  identity: RequestIdentity,
  request: MoveInput,
  repository: MatchMutationRepository,
  dependencies: SubmitMoveDependencies,
): Promise<SubmitMoveResponse> {
  if (!isMoveInput(request)) {
    throw new AuthApiFailure(400, "invalid-argument", "invalid-request");
  }
  const { opponentId } = await authorizeMatchMutation(
    identity,
    request,
    repository,
    dependencies,
  );
  return dependencies.submitCanonical({ ...request, opponentId });
}
