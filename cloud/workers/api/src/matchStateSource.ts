import type {
  MatchStatePair,
  MatchStatePairRequest,
} from "./matchStateTypes.ts";
import type { MatchStatePort } from "./repositoryContracts.ts";
import { buildDurableMatchRouteStatements } from "./matchStateD1.ts";
import { requireActiveDurableMatchState } from "./matchStateAuthority.ts";
import {
  readCurrentMatchState,
  readMatchStateRecord,
  readMatchStateRecords,
  type MatchStateReadTiming,
} from "./matchStateRouting.ts";
import {
  getMatchStateRpc,
  unwrapMatchStateRpc,
  decodeMatchStatePair,
  decodeMatchStateCreateResult,
} from "./matchStateRpc.ts";
import {
  matchCreateWireRequest,
  matchEventEffectsWireRequest,
} from "./matchStateWire.ts";
import { runMatchStateReads } from "./matchStateReadPool.ts";

type MatchPairReadTiming = MatchStateReadTiming & { roomReadsMs: number };

async function readMatchStatePairs(
  env: Env,
  inputs: readonly Omit<MatchStatePairRequest, "epoch">[],
  signal?: AbortSignal,
  timing?: MatchPairReadTiming,
): Promise<MatchStatePair[]> {
  signal?.throwIfAborted();
  if (inputs.length === 0) return [];
  let roomReadsStartedAt: number | null = null;
  const finishRoomReads = () => {
    if (timing && roomReadsStartedAt !== null) {
      timing.roomReadsMs += Date.now() - roomReadsStartedAt;
      roomReadsStartedAt = null;
    }
  };
  try {
    return await readCurrentMatchState(
      env,
      async (control) => {
        if (timing) roomReadsStartedAt = Date.now();
        try {
          return await runMatchStateReads(
            inputs.map(
              (input) => async () =>
                unwrapMatchStateRpc(
                  await getMatchStateRpc(
                    env,
                    input.inviteId,
                  ).readCanonicalMatchPair({ ...input, epoch: control.epoch }),
                  decodeMatchStatePair,
                ),
            ),
            signal,
          );
        } finally {
          finishRoomReads();
        }
      },
      { ...(signal ? { signal } : {}), ...(timing ? { timing } : {}) },
    );
  } finally {
    finishRoomReads();
  }
}

export function createMatchStateSource(env: Env): MatchStatePort {
  const prepareExistingRematch: MatchStatePort["prepareExistingRematch"] =
    async (input) => {
      const result = await getMatchStateRpc(
        env,
        input.inviteId,
      ).prepareExistingRematch(input);
      unwrapMatchStateRpc(result, (value) => {
        if (typeof value !== "boolean")
          throw new Error("match-state-unavailable");
      });
    };
  return {
    async readMatchRecord(input, signal) {
      const value = await readMatchStateRecord(env, input, {
        ...(signal ? { signal } : {}),
      });
      return value;
    },
    async readMatchRecords(inputs, signal, rematchInviteId) {
      return await readMatchStateRecords(env, inputs, {
        ...(signal ? { signal } : {}),
        rematchInviteId,
      });
    },
    async readMatchPair(input, signal) {
      return (await readMatchStatePairs(env, [input], signal))[0]!;
    },
    async readMatchPairs(inputs, signal) {
      signal?.throwIfAborted();
      if (inputs.length === 0) return [];
      const startedAt = Date.now();
      const timing: MatchPairReadTiming = {
        attempts: 0,
        authorityReads: 0,
        authorityMs: 0,
        roomReadsMs: 0,
      };
      let succeeded = false;
      try {
        const pairs = await readMatchStatePairs(env, inputs, signal, timing);
        succeeded = true;
        return pairs;
      } finally {
        console.info(
          JSON.stringify({
            event: "match_state_batch_read",
            count: inputs.length,
            ...timing,
            durationMs: Date.now() - startedAt,
            outcome: succeeded ? "ok" : signal?.aborted ? "aborted" : "error",
          }),
        );
      }
    },
    prepareExistingRematch,
    async createMatchRecords(input, signal) {
      signal?.throwIfAborted();
      const control = await requireActiveDurableMatchState(
        env.PROFILE_GAMES_DB,
        input.sessionCommitEpoch,
      );
      const { approval } = input;
      const created = unwrapMatchStateRpc(
        await getMatchStateRpc(env, input.inviteId).createCanonicalMatch(
          matchCreateWireRequest({
            inviteId: input.inviteId,
            epoch: control.epoch,
            records: input.records,
            ...(approval && { checkRematchClock: approval.matchId }),
          }),
        ),
        decodeMatchStateCreateResult,
      );
      // Older rooms cannot attest to an empty clock, so use the guarded cleanup there too.
      if (approval && created.clockFreeMatchId !== approval.matchId)
        await prepareExistingRematch(approval);
      if (input.sessionCommitEpoch === undefined)
        await env.PROFILE_GAMES_DB.batch(
          buildDurableMatchRouteStatements(
            env.PROFILE_GAMES_DB,
            input.inviteId,
            input.records,
            control.epoch,
          ),
        );
    },
    async applyMatchEventEffects(input, signal) {
      signal?.throwIfAborted();
      const control = await requireActiveDurableMatchState(
        env.PROFILE_GAMES_DB,
      );
      unwrapMatchStateRpc(
        await getMatchStateRpc(
          env,
          input.inviteId,
        ).applyCanonicalMatchEventEffects(
          matchEventEffectsWireRequest({ ...input, epoch: control.epoch }),
          { deferNotifications: true },
        ),
        decodeMatchStateCreateResult,
      );
      if (input.creations?.length) {
        await env.PROFILE_GAMES_DB.batch(
          buildDurableMatchRouteStatements(
            env.PROFILE_GAMES_DB,
            input.inviteId,
            input.creations,
            control.epoch,
          ),
        );
      }
    },
  };
}
