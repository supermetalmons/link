import {
  inviteTimerEventId,
  type InviteDocument,
} from "@mons/shared/invite-records";
import type { RematchTimerAdmission } from "./matchStateTypes.ts";
import type { AdmittedMove, SubmitMoveDependencies } from "./matchMove.ts";
import {
  assertMoveWritesAllowed,
  requireActiveDurableMatchState,
} from "./matchStateAuthority.ts";
import {
  getMatchStateRpc,
  unwrapMatchStateRpc,
  unwrapAdmittedMutation,
  decodeMatchMoveResponse,
  decodeMatchSurrenderResponse,
  decodeMatchTimerStartResponse,
  decodeMatchTimerClaimResponse,
} from "./matchStateRpc.ts";
import type { SurrenderMatchRequest } from "@mons/shared/game-sessions";
import type {
  StartMatchTimerRequest,
  ClaimMatchVictoryByTimerRequest,
} from "@mons/shared/timers";

export async function canonicalMatchOperations(
  env: Env,
  admittedEpoch?: number,
  admittedMoveRevision?: number,
) {
  const epoch =
    admittedEpoch ??
    (await requireActiveDurableMatchState(env.PROFILE_GAMES_DB)).epoch;
  const execute = async <T>(
    work: (epoch: number) => Promise<T>,
  ): Promise<T> => {
    await requireActiveDurableMatchState(env.PROFILE_GAMES_DB, epoch);
    return work(epoch);
  };
  return {
    submitCanonical: async (
      request: AdmittedMove,
      override?: SubmitMoveDependencies["submitCanonical"],
    ) => {
      const control = await requireActiveDurableMatchState(
        env.PROFILE_GAMES_DB,
        epoch,
        true,
      );
      assertMoveWritesAllowed(control, admittedMoveRevision);
      if (override) return override(request);
      const result = await getMatchStateRpc(
        env,
        request.inviteId,
      ).submitCanonicalMove({
        ...request,
        epoch,
      });
      return unwrapAdmittedMutation(result, decodeMatchMoveResponse);
    },
    surrenderCanonical: (request: SurrenderMatchRequest) =>
      execute(async (epoch) =>
        unwrapMatchStateRpc(
          await getMatchStateRpc(env, request.inviteId).surrenderCanonicalMatch(
            { ...request, epoch },
          ),
          decodeMatchSurrenderResponse,
        ),
      ),
    startCanonical: (
      request: StartMatchTimerRequest,
      rematch?: RematchTimerAdmission,
    ) =>
      execute(async (epoch) =>
        (rematch ? unwrapAdmittedMutation : unwrapMatchStateRpc)(
          await getMatchStateRpc(
            env,
            request.inviteId,
          ).startCanonicalMatchTimer({
            ...request,
            epoch,
            ...(rematch && { rematch }),
          }),
          decodeMatchTimerStartResponse,
        ),
      ),
    claimCanonical: (
      request: ClaimMatchVictoryByTimerRequest,
      inviteValue: InviteDocument,
      rematch?: RematchTimerAdmission,
    ) =>
      execute(async (epoch) => {
        return (rematch ? unwrapAdmittedMutation : unwrapMatchStateRpc)(
          await getMatchStateRpc(
            env,
            request.inviteId,
          ).claimCanonicalMatchTimer({
            ...request,
            epoch,
            eventId: inviteTimerEventId(inviteValue),
            ...(rematch && { rematch }),
          }),
          decodeMatchTimerClaimResponse,
        );
      }),
  };
}
