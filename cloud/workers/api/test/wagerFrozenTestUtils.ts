import {
  canApplyProposal,
  proposalIds,
  planProposal,
  type ReservationIds,
} from "../src/wagerProposalPlan.ts";
import { publishOpenStake, type WagerStake } from "../src/wagerPublication.ts";
import { consumeWagerReservationOperation } from "../src/wagerReservationOperations.ts";
import type { WagerWriter } from "../src/wagerStateRepository.ts";
import { retainedInviteSourceFixture } from "./inviteDocumentFixture.ts";
import { Game } from "mons-rules";
import { matchDocumentFixture } from "./matchRecordFixture.ts";
import {
  createMemoryWagerState,
  type WagerTestState,
} from "./wagerStateTestUtils.ts";
import {
  createEmptyMaterials,
  parseMiningMaterials,
} from "@mons/shared/mining";
import { createAutomatchPersistenceStub } from "./automatchPersistenceTestUtils.ts";
import type { WagerReservationRuntime } from "../src/wagerReservationRuntime.ts";
import type {
  GameplayRepository,
  WagerWriteRepository,
} from "../src/gameplayRepository.ts";
import { frozenOperationState } from "../src/wagerFrozenRecords.ts";
import {
  assertWagerFrozenKey,
  storedWagerFrozenOperation,
  type WagerFrozenSnapshot,
  type WagerFrozenStore,
} from "../src/wagerFrozenStore.ts";

export async function publishTestStake(
  repository: Pick<GameplayRepository, "readMatchPair">,
  stake: WagerStake,
  writer: WagerWriter,
  signal: AbortSignal,
) {
  const pair = await repository.readMatchPair({
    ...stake.key,
    playerId: stake.command.playerUid,
    opponentId: stake.command.opponentUid,
  });
  return publishOpenStake(pair, writer, stake, signal);
}

type Transaction = {
  committed: boolean;
  decision?: string;
  value: unknown;
};

type MemoryBackend = {
  read(playerUid: string): Promise<unknown>;
  transact(
    playerUid: string,
    update: (current: unknown) => unknown,
    signal?: AbortSignal,
  ): Promise<Transaction>;
};

export type TestGameplayRepository = WagerWriteRepository & WagerTestState;

export const readOpenWagerPair: GameplayRepository["readMatchPair"] = async (
  input,
) => {
  const fen = new Game().toFen();
  return {
    ...input,
    epoch: 1,
    revision: 1,
    claim: null,
    playerMatch: matchDocumentFixture({ color: "white", fen }),
    opponentMatch: matchDocumentFixture({ color: "black", fen }),
  };
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function frozenMaterialsFixture(value: unknown) {
  const materials = parseMiningMaterials({
    ...createEmptyMaterials(),
    ...record(value),
  });
  if (!materials) throw new TypeError("invalid-frozen-materials-fixture");
  return materials;
}

function snapshot(value: unknown, operationId: string): WagerFrozenSnapshot {
  const row = record(value);
  const operations = record(row.operations);
  return {
    frozen: frozenMaterialsFixture(row.frozen),
    operation:
      value !== null &&
      value !== undefined &&
      (typeof value !== "object" || Array.isArray(value))
        ? { status: "malformed" }
        : frozenOperationState(
            Object.hasOwn(operations, operationId)
              ? operations[operationId]
              : undefined,
          ),
  };
}

export function createMemoryWagerFrozenStore(
  backend?: MemoryBackend,
): WagerFrozenStore {
  const rows = new Map<string, unknown>();
  const revisions = new Map<string, number>();
  const memory: MemoryBackend = backend || {
    async read(playerUid) {
      return structuredClone(rows.get(playerUid));
    },
    async transact(playerUid, update, signal) {
      signal?.throwIfAborted();
      const current = structuredClone(rows.get(playerUid));
      const result = update(current) as {
        commit?: false;
        decision?: string;
        value?: unknown;
      };
      if (result.commit === false)
        return {
          committed: false,
          ...(result.decision === undefined
            ? {}
            : { decision: result.decision }),
          value: current,
        };
      rows.set(playerUid, structuredClone(result.value));
      return {
        committed: true,
        ...(result.decision === undefined ? {} : { decision: result.decision }),
        value: result.value,
      };
    },
  };
  return {
    async readBalance(playerUid) {
      assertWagerFrozenKey(playerUid);
      return {
        frozen: frozenMaterialsFixture(
          record(await memory.read(playerUid)).frozen,
        ),
        revision: revisions.get(playerUid) || 0,
      };
    },
    async read(playerUid, operationId) {
      assertWagerFrozenKey(playerUid);
      assertWagerFrozenKey(operationId);
      return snapshot(await memory.read(playerUid), operationId);
    },
    async transact(playerUid, operationId, update, signal) {
      assertWagerFrozenKey(playerUid);
      assertWagerFrozenKey(operationId);
      const result = await memory.transact(
        playerUid,
        (current) => {
          const decision = update(snapshot(current, operationId));
          if ("commit" in decision) return decision;
          const row = record(current);
          const operations = { ...record(row.operations) };
          const operation = storedWagerFrozenOperation(
            decision.value.operation,
          );
          if (operation) operations[operationId] = operation;
          else delete operations[operationId];
          return {
            ...(decision.decision === undefined
              ? {}
              : { decision: decision.decision }),
            value: { ...row, frozen: decision.value.frozen, operations },
          };
        },
        signal,
      );
      if (result.committed)
        revisions.set(playerUid, (revisions.get(playerUid) || 0) + 1);
      return { ...result, value: snapshot(result.value, operationId) };
    },
  };
}

export function attachMemoryWagerFrozenStore(
  state: WagerTestState &
    Pick<
      GameplayRepository,
      | "applyWagerTransferOnce"
      | "deleteNavigationGame"
      | "getNavigationGame"
      | "getMiningMaterials"
      | "getMiningSnapshot"
      | "readProfileOwnershipSnapshot"
    > &
    Partial<WagerWriteRepository>,
): TestGameplayRepository {
  const unexpected = async () => {
    throw new Error("unexpected-gameplay-operation");
  };
  const wagerState = createMemoryWagerState({
    transferFingerprint: (id) => state.transferFingerprint?.(id) ?? null,
    readState: (...args) => repository.readState(...args),
    transactState: (...args) => repository.transactState(...args),
    patchStateRoot: (...args) => repository.patchStateRoot(...args),
  });
  const repository: TestGameplayRepository = {
    automatchPersistence: createAutomatchPersistenceStub(),
    readAutomatchTelegramSource: unexpected,
    mergeAutomatchTelegramRatingResult: unexpected,
    repairInvalidAutomatchTelegramOutbox: unexpected,
    repairInvalidAutomatchProfileOutbox: unexpected,
    readAutomatchTelegramOutbox: unexpected,
    markAutomatchTelegramOutboxDead: unexpected,
    claimAutomatchTelegramOutbox: unexpected,
    acknowledgeAutomatchTelegramOutbox: unexpected,
    readAutomatchProfileOutbox: unexpected,
    settleAutomatchHistoricalDescriptor: unexpected,
    claimAutomatchProfileOutbox: unexpected,
    acknowledgeAutomatchProfileOutbox: unexpected,
    finishAutomatchProfileOutbox: unexpected,
    projectionRecovery: {
      listDueAutomatchTelegramOutboxes: unexpected,
      listDueAutomatchTelegramOutboxesPage: unexpected,
      listDueAutomatchProfileOutboxes: unexpected,
      listDueAutomatchProfileOutboxesPage: unexpected,
      listMalformedAutomatchProfileOutboxes: unexpected,
      listMalformedAutomatchProfileOutboxesPage: unexpected,
      repairInvalidAutomatchTelegramOutbox: unexpected,
      repairInvalidAutomatchProfileOutbox: unexpected,
    },
    readLoginProfileId: unexpected,
    readAutomatchEntry: unexpected,
    readAutomatchInvite: unexpected,
    listAutomatchEntriesByLogin: unexpected,
    readFirstAutomatchEntry: unexpected,
    readAutomatchReceipt: unexpected,
    readGameSessionMutationReceipt: unexpected,
    commitSessionChanges: unexpected,
    prepareExistingRematch: unexpected,
    createMatchRecords: unexpected,
    applyMatchEventEffects: unexpected,
    readMatchRecord: async (
      { playerId, matchId }: { playerId: string; matchId: string },
      signal?: AbortSignal,
    ) =>
      (await state.readState(
        `players/${playerId}/matches/${matchId}`,
        undefined,
        signal,
      )) as import("../src/matchStateTypes.ts").MatchStateRecord | null,
    ...state,
    readInviteMetadata:
      state.readInviteMetadata ??
      (async (inviteId, signal) =>
        retainedInviteSourceFixture(
          await repository.readState(`invites/${inviteId}`, undefined, signal),
        )),
    wagers: state.wagers ?? wagerState,
    wagerWriter: state.wagerWriter ?? wagerState,
    async transferWager(input, releases, verify) {
      const result = await repository.applyWagerTransferOnce(input, verify);
      if (result === "applied") {
        for (const { uid, operations } of releases)
          for (const { id } of operations)
            await consumeWagerReservationOperation(repository, uid, id, true);
      }
      return result;
    },
    publishWagerStake: (stake, signal) =>
      publishTestStake(repository, stake, wagerState, signal),
    readInviteMetadataMany:
      state.readInviteMetadataMany ??
      ((ids, signal) =>
        Promise.all(
          ids.map((id) => repository.readInviteMetadata(id, signal)),
        )),
    readMatchRecords:
      state.readMatchRecords ??
      ((inputs, signal) =>
        Promise.all(
          inputs.map((input) => repository.readMatchRecord(input, signal)),
        )),
    readMatchPair:
      state.readMatchPair ??
      (async (input, signal) => ({
        ...input,
        epoch: 1,
        revision: 0,
        claim: null,
        playerMatch: (await repository.readState(
          `players/${input.playerId}/matches/${input.matchId}`,
          undefined,
          signal,
        )) as import("../src/matchStateTypes.ts").MatchStateRecord | null,
        opponentMatch: input.opponentId
          ? ((await repository.readState(
              `players/${input.opponentId}/matches/${input.matchId}`,
              undefined,
              signal,
            )) as import("../src/matchStateTypes.ts").MatchStateRecord | null)
          : null,
      })),
    readMatchPairs:
      state.readMatchPairs ??
      ((inputs, signal) =>
        Promise.all(
          inputs.map((input) => repository.readMatchPair(input, signal)),
        )),
    wagerFrozen:
      state.wagerFrozen ??
      createMemoryWagerFrozenStore({
        read: (playerUid) => repository.readState(`reservations/${playerUid}`),
        transact: (playerUid, update, signal) =>
          repository.transactState(`reservations/${playerUid}`, update, signal),
      }),
  };
  wagerState.applyProposal = async (key, command, signal) => {
    signal.throwIfAborted();
    const ids = await proposalIds(key, command);
    const read = async (ids: ReservationIds) => {
      const uid = ids.uid;
      const value = await repository.readState("reservations/" + uid);
      const account = snapshot(value, ids.send);
      return {
        ids,
        frozen: account.frozen,
        availableTotal:
          "playerProfileId" in command
            ? await repository.getMiningMaterials(
                uid === command.playerUid
                  ? command.playerProfileId
                  : command.opponentProfileId,
              )
            : createEmptyMaterials(),
        send: account.operation,
        accept: snapshot(value, ids.accept).operation,
        adjustment: ids.adjustment
          ? snapshot(value, ids.adjustment).operation
          : { status: "absent" as const },
      };
    };
    const { wager: current, resolutionMarker } =
      await repository.wagers.readWagerSnapshot(key);
    if (!canApplyProposal(command, current, resolutionMarker)) return current;
    const plan = await planProposal(
      key,
      command,
      current,
      [await read(ids[0]), await read(ids[1])],
      resolutionMarker,
      current?.settlement
        ? (state.transferFingerprint?.(current.settlement.operationId) ?? null)
        : null,
    );
    signal.throwIfAborted();
    const updates: Record<string, unknown> = {};
    if (plan.wager !== current)
      updates["invites/" + key.inviteId + "/wagers/" + key.matchId] =
        plan.wager;
    if (plan.resolutionMarker !== resolutionMarker)
      updates[
        "invites/" + key.inviteId + "/matchesWagerResolutions/" + key.matchId
      ] = plan.resolutionMarker;
    for (const change of plan.changes) {
      const path = "reservations/" + change.uid;
      const row = record(await repository.readState(path));
      const operations = { ...record(row.operations) };
      for (const [id, operation] of change.operations) {
        const stored = storedWagerFrozenOperation(operation);
        if (stored) operations[id] = stored;
        else delete operations[id];
      }
      updates[path] = { ...row, frozen: change.frozen, operations };
    }
    if (Object.keys(updates).length) {
      signal.throwIfAborted();
      await repository.patchStateRoot(updates, signal);
    }
    return plan.result;
  };
  return repository;
}

export function createTestWagerReservationRuntime(
  repository: WagerWriteRepository,
): WagerReservationRuntime {
  return {
    readBalance: (playerUid) => repository.wagerFrozen.readBalance(playerUid),
    run: (_kind, work) => work(repository, async () => undefined),
  };
}
