import { queueFor } from "../queueProducers.ts";
import {
  WAGER_FROZEN_READ_PATH,
  isWagerFrozenReadResponse,
} from "@mons/shared/wagers";
import { AuthApiFailure } from "../authErrors.ts";
import type { WagerWriteRepository } from "../gameplayRepository.ts";
import {
  getLoginProfileId,
  requireProfileOwnershipSnapshot,
} from "../profileOwnership.ts";
import { isSafeRecordKey } from "../recordKeys.ts";
import {
  enforceWagerOutcomeRateLimit,
  resolveWagerOutcome,
  WAGER_SETTLEMENT_INITIAL_RETRY_DELAY_SECONDS,
} from "../wagerOutcome.ts";
import {
  acceptWagerProposal,
  removeWagerProposal,
  sendWagerProposal,
  type WagerProposalDependencies,
} from "../wagerProposal.ts";
import {
  assertWagerClientVersion,
  createWagerReservationRuntime,
  type WagerReservationRuntime,
} from "../wagerReservationRuntime.ts";
import { defineGameplayRoute, invalidRequest } from "./definition.ts";
import {
  createGameplayMutationLocks,
  gameplayMutationGuard,
  type GameplayRequestContext,
} from "./runtime.ts";

type WagerRequestContext = GameplayRequestContext & {
  reservations: WagerReservationRuntime;
};

function prepareWagerRequest(
  context: GameplayRequestContext,
): WagerRequestContext {
  const reservations =
    context.dependencies.wagerReservations ||
    createWagerReservationRuntime(context.env, context.repository);
  return { ...context, reservations };
}

function prepareWagerMutation(
  context: GameplayRequestContext,
): WagerRequestContext {
  const prepared = prepareWagerRequest(context);
  assertWagerClientVersion(context.request);
  return prepared;
}

function createWagerRuntime(context: WagerRequestContext) {
  return {
    ...context,
    assertMutationAllowed: gameplayMutationGuard(context),
  };
}

function createWagerProposalRuntime(context: WagerRequestContext) {
  const runtime = createWagerRuntime(context);
  const wagerDependencies: WagerProposalDependencies = {
    ...context.dependencies.wager,
    assertMutationAllowed: runtime.assertMutationAllowed,
    mutationLocks: createGameplayMutationLocks(context),
  };
  return { ...runtime, wagerDependencies };
}

function prepareWagerProposalRequest(context: GameplayRequestContext) {
  const prepared = prepareWagerMutation(context);
  return { runtime: () => createWagerProposalRuntime(prepared) };
}

function normalizeWagerIds<T extends { inviteId: string; matchId: string }>(
  value: T,
) {
  const inviteId = value.inviteId.trim();
  const matchId = value.matchId.trim();
  if (!isSafeRecordKey(inviteId) || !isSafeRecordKey(matchId)) {
    throw invalidRequest();
  }
  return { ...value, inviteId, matchId };
}

function runWager<T>(
  runtime: ReturnType<typeof createWagerRuntime>,
  work: (
    admittedRepository: WagerWriteRepository,
    guard: () => Promise<void>,
  ) => Promise<T>,
): Promise<T> {
  const { reservations } = runtime;
  return reservations.run(
    runtime.pathname,
    async (admittedRepository, admissionGuard) => {
      return work(admittedRepository, async () => {
        await runtime.assertMutationAllowed();
        await admissionGuard();
      });
    },
  );
}

async function runProposal<T extends { ok: boolean }>(
  runtime: ReturnType<typeof createWagerProposalRuntime>,
  command: (
    repository: WagerWriteRepository,
    dependencies: WagerProposalDependencies,
  ) => Promise<T>,
) {
  const includeBalance =
    runtime.pathname !== "/wagers/proposals/decline" &&
    new URL(runtime.request.url).searchParams.get("inventory") === "1";
  let playerUid: string | undefined;
  const receipt = await runWager(runtime, (repository, guard) =>
    command(repository, {
      ...runtime.wagerDependencies,
      assertMutationAllowed: guard,
      ...(includeBalance && {
        onPlayerResolved: (uid) => {
          playerUid = uid;
        },
      }),
    }),
  );
  if (!includeBalance || !receipt.ok) return receipt;
  // A failed read after commit must not turn an accepted command into a retry.
  if (playerUid) {
    try {
      const value = await runtime.reservations.readBalance(
        playerUid,
        runtime.identity.uid,
      );
      const balance = { ...value, ok: true, playerUid };
      if (isWagerFrozenReadResponse(balance) && balance.inventory)
        return { ...receipt, balance };
    } catch {}
  }
  return { ...receipt, balance: null };
}

export const wagerRoutes = [
  defineGameplayRoute({
    path: WAGER_FROZEN_READ_PATH,
    prepareRequest(context) {
      const prepared = prepareWagerRequest(context);
      return { runtime: () => prepared };
    },
    handle: async (body, runtime) => {
      const { identity, repository, reservations } = runtime;
      if (body.playerUid !== identity.uid) {
        const ownership = await requireProfileOwnershipSnapshot(repository, {
          loginUids: [identity.uid, body.playerUid],
          profileIds: [],
        });
        const profileId = getLoginProfileId(ownership, identity.uid);
        if (
          !profileId ||
          profileId !== getLoginProfileId(ownership, body.playerUid)
        ) {
          throw new AuthApiFailure(
            403,
            "permission-denied",
            "wager-player-not-owned",
          );
        }
      }
      const inventory =
        new URL(runtime.request.url).searchParams.get("inventory") === "1";
      const balance = await reservations.readBalance(
        body.playerUid,
        inventory ? identity.uid : undefined,
      );
      const response = { ok: true, playerUid: body.playerUid, ...balance };
      if (!isWagerFrozenReadResponse(response)) {
        throw new AuthApiFailure(
          503,
          "unavailable",
          "wager-reservation-unavailable",
        );
      }
      return response;
    },
  }),
  defineGameplayRoute({
    path: "/wagers/proposals/send",
    prepareRequest: prepareWagerProposalRequest,
    normalize: normalizeWagerIds,
    handle: (body, runtime) =>
      runProposal(runtime, (repository, dependencies) =>
        sendWagerProposal(runtime.identity, body, repository, dependencies),
      ),
  }),
  defineGameplayRoute({
    path: "/wagers/proposals/accept",
    prepareRequest: prepareWagerProposalRequest,
    normalize: normalizeWagerIds,
    handle: (body, runtime) =>
      runProposal(runtime, (repository, dependencies) =>
        acceptWagerProposal(runtime.identity, body, repository, dependencies),
      ),
  }),
  defineGameplayRoute({
    path: "/wagers/proposals/cancel",
    prepareRequest: prepareWagerProposalRequest,
    normalize: normalizeWagerIds,
    handle: (body, runtime) =>
      runProposal(runtime, (repository, dependencies) =>
        removeWagerProposal(
          runtime.identity,
          body,
          "cancel",
          repository,
          dependencies,
        ),
      ),
  }),
  defineGameplayRoute({
    path: "/wagers/proposals/decline",
    prepareRequest: prepareWagerProposalRequest,
    normalize: normalizeWagerIds,
    handle: (body, runtime) =>
      runProposal(runtime, (repository, dependencies) =>
        removeWagerProposal(
          runtime.identity,
          body,
          "decline",
          repository,
          dependencies,
        ),
      ),
  }),
  defineGameplayRoute({
    path: "/wagers/outcomes/resolve",
    prepareRequest(context) {
      const prepared = prepareWagerMutation(context);
      return {
        beforeBody: () =>
          enforceWagerOutcomeRateLimit(
            context.env.AUTH_RATE_LIMITER,
            context.identity.uid,
          ),
        runtime: () => createWagerRuntime(prepared),
      };
    },
    normalize: normalizeWagerIds,
    handle: (body, runtime) =>
      runWager(runtime, (admittedRepository, guard) =>
        resolveWagerOutcome(runtime.identity, body, admittedRepository, {
          ...runtime.dependencies.wagerOutcome,
          assertMutationAllowed: guard,
          scheduleRetry:
            runtime.dependencies.wagerOutcome?.scheduleRetry ||
            (async (task) => {
              await queueFor(runtime.env, "WAGER_SETTLEMENT_QUEUE").send(task, {
                delaySeconds: WAGER_SETTLEMENT_INITIAL_RETRY_DELAY_SECONDS,
              });
            }),
          signal:
            runtime.dependencies.wagerOutcome?.signal || runtime.request.signal,
        }),
      ),
  }),
];
