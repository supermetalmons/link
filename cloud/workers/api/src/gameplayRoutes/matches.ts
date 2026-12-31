import {
  MATCH_MOVE_PATH,
  MAX_MATCH_MOVE_REQUEST_BYTES,
} from "@mons/shared/game-sessions";
import { enforceGameSessionMutationRateLimit } from "../gameSessionMutationRunner.ts";
import {
  enforceMatchMoveRateLimit,
  submitMove,
  type AdmittedMove,
} from "../matchMove.ts";
import { surrenderMatch } from "../matchSurrender.ts";
import {
  claimMatchVictoryByTimer,
  enforceMatchTimerClaimRateLimit,
  enforceMatchTimerRateLimit,
  startMatchTimer,
} from "../matchTimer.ts";
import { defineGameplayRoute } from "./definition.ts";
import { canonicalMatchOperations } from "../matchStateClient.ts";
import {
  gameplayMutationGuard,
  type GameplayRequestContext,
} from "./runtime.ts";

async function createMatchRuntime(context: GameplayRequestContext) {
  return {
    ...context,
    assertMutationAllowed: gameplayMutationGuard(context),
    canonical: await canonicalMatchOperations(
      context.env,
      context.matchControl?.epoch,
      context.matchControl?.moveRevision,
    ),
  };
}

export const matchRoutes = [
  defineGameplayRoute({
    path: MATCH_MOVE_PATH,
    maxBodyBytes: MAX_MATCH_MOVE_REQUEST_BYTES,
    runtime: createMatchRuntime,
    handle: async (body, runtime) => {
      const { canonical, dependencies, measureMove } = runtime;
      await enforceMatchMoveRateLimit(
        runtime.env.MOVE_RATE_LIMITER,
        runtime.identity.uid,
      );
      const submit = (move: AdmittedMove) =>
        canonical.submitCanonical(move, dependencies.move?.submitCanonical);
      return submitMove(runtime.identity, body, runtime.repository, {
        submitCanonical: measureMove
          ? (move) => measureMove("submit", () => submit(move))
          : submit,
        ...(dependencies.assertMutationAllowed && {
          assertMutationAllowed: dependencies.assertMutationAllowed,
        }),
        signal: dependencies.move?.signal || runtime.request.signal,
      });
    },
  }),
  defineGameplayRoute({
    path: "/matches/surrender",
    runtime: createMatchRuntime,
    handle: async (body, runtime) => {
      const { canonical, dependencies } = runtime;
      await enforceGameSessionMutationRateLimit(
        runtime.env.AUTH_RATE_LIMITER,
        runtime.identity.uid,
      );
      return surrenderMatch(runtime.identity, body, runtime.repository, {
        surrenderCanonical:
          dependencies.surrender?.surrenderCanonical ||
          canonical.surrenderCanonical,
        assertMutationAllowed: runtime.assertMutationAllowed,
        signal: dependencies.surrender?.signal || runtime.request.signal,
      });
    },
  }),
  defineGameplayRoute({
    path: "/matches/timer/start",
    runtime: createMatchRuntime,
    normalize(value) {
      return {
        playerId: value.playerId.trim(),
        opponentId: value.opponentId.trim(),
        matchId: value.matchId.trim(),
        inviteId: value.inviteId.trim(),
      };
    },
    handle: async (body, runtime) => {
      const { canonical, dependencies } = runtime;
      await enforceMatchTimerRateLimit(
        runtime.env.AUTH_RATE_LIMITER,
        runtime.identity.uid,
      );
      return startMatchTimer(runtime.identity, body, runtime.repository, {
        startCanonical:
          dependencies.timer?.startCanonical || canonical.startCanonical,
        assertMutationAllowed: runtime.assertMutationAllowed,
        signal: dependencies.timer?.signal || runtime.request.signal,
      });
    },
  }),
  defineGameplayRoute({
    path: "/matches/timer/claim",
    runtime: createMatchRuntime,
    normalize(value) {
      return {
        playerId: value.playerId.trim(),
        opponentId: value.opponentId.trim(),
        matchId: value.matchId.trim(),
        inviteId: value.inviteId.trim(),
      };
    },
    handle: async (body, runtime) => {
      const { canonical, dependencies } = runtime;
      await enforceMatchTimerClaimRateLimit(
        runtime.env.AUTH_RATE_LIMITER,
        runtime.identity.uid,
      );
      const claim = claimMatchVictoryByTimer(
        runtime.identity,
        body,
        runtime.repository,
        {
          claimCanonical:
            dependencies.timer?.claimCanonical || canonical.claimCanonical,
          assertMutationAllowed: runtime.assertMutationAllowed,
          signal: dependencies.timer?.signal || runtime.request.signal,
        },
      );
      runtime.ctx.waitUntil(claim.catch(() => undefined));
      return claim;
    },
  }),
];
