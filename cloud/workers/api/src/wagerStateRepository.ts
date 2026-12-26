import type { FrozenOperationState } from "./wagerFrozenRecords.ts";
import type { ReservationDeficit } from "./wagerReservationOperations.ts";
import type { ProposalCommand, ProposalResult } from "./wagerProposalPlan.ts";
import {
  createEmptyWager,
  decodeWager,
  hasUncertainWagerMarker,
  type DecodedWager,
} from "./wagerModel.ts";
import type {
  TransactionDecision,
  TransactionResult,
} from "./repositoryContracts.ts";
import { runOptimisticTransaction } from "./optimisticTransaction.ts";
import {
  createWagerStateD1Store,
  WagerStateD1Failure,
  type ReservationRepairCandidate,
  type WagerStateD1Options,
} from "./wagerStateD1.ts";
import {
  sendProposalDecision,
  acceptProposalDecision,
  removeProposalDecision,
  markLineageReadyDecision,
  claimSettlementDecision,
  completeSettlementDecision,
  type WagerKey,
  type WagerRecord,
  type SendWagerProposalCommand,
  type AcceptWagerProposalCommand,
  type RemoveWagerProposalCommand,
  type MarkWagerLineageReadyCommand,
  type ClaimWagerSettlementCommand,
  type CompleteWagerSettlementCommand,
} from "./wagerStateCommands.ts";
export type { WagerKey, WagerRecord } from "./wagerStateCommands.ts";
export type WagerReadSnapshot = {
  wager: DecodedWager | null;
  resolutionMarker: boolean | null;
};
type WagerFunding = {
  operations: ReadonlyMap<string, FrozenOperationState>;
  transferFingerprint: string | null;
};
export type WagerReader = {
  readAgreementFunding(
    settlementId: string,
    reservations: readonly { uid: string; operationId: string }[],
  ): Promise<WagerFunding>;
  needsReservationRepair(
    candidates: readonly ReservationRepairCandidate[],
    signal?: AbortSignal,
  ): Promise<boolean>;
  readWager(key: WagerKey, signal?: AbortSignal): Promise<DecodedWager | null>;
  readWagerSnapshot(
    key: WagerKey,
    signal?: AbortSignal,
  ): Promise<WagerReadSnapshot>;
};
export type WagerWriter = WagerReader & {
  blockDeficit(
    key: WagerKey,
    operationId: string,
    deficit: ReservationDeficit,
  ): Promise<void>;
  applyProposal(
    key: WagerKey,
    command: ProposalCommand,
    signal: AbortSignal,
  ): Promise<ProposalResult>;

  prepareSettlement(
    key: WagerKey,
    proposalClaim: ClaimWagerSettlementCommand,
  ): Promise<WagerReadSnapshot>;
  sendProposal(
    key: WagerKey,
    input: SendWagerProposalCommand,
    signal?: AbortSignal,
  ): Promise<TransactionResult<DecodedWager>>;
  acceptProposal(
    key: WagerKey,
    input: AcceptWagerProposalCommand,
    signal?: AbortSignal,
  ): Promise<TransactionResult<DecodedWager>>;
  removeProposal(
    key: WagerKey,
    input: RemoveWagerProposalCommand,
    signal?: AbortSignal,
  ): Promise<TransactionResult<DecodedWager>>;
  markLineageReady(
    key: WagerKey,
    input: MarkWagerLineageReadyCommand,
    signal?: AbortSignal,
  ): Promise<TransactionResult<DecodedWager>>;
  claimSettlement(
    key: WagerKey,
    input: ClaimWagerSettlementCommand,
    signal?: AbortSignal,
  ): Promise<TransactionResult<DecodedWager>>;
  completeSettlement(
    key: WagerKey,
    input: CompleteWagerSettlementCommand,
    signal?: AbortSignal,
  ): Promise<TransactionResult<DecodedWager>>;
};
export type WagerStateRepositoryOptions = WagerStateD1Options & {
  notify?: (inviteId: string, committed: boolean) => Promise<void>;
};
export function createWagerStateReader(db: D1Database): WagerReader {
  const store = createWagerStateD1Store(db);
  const readWagerSnapshot = async (
    key: WagerKey,
    signal?: AbortSignal,
  ): Promise<WagerReadSnapshot> => {
    const snapshot = await store.read(key, signal);
    return {
      wager: decodeWager(snapshot.wager),
      resolutionMarker: snapshot.resolutionMarker,
    };
  };
  return {
    readAgreementFunding: store.readAgreementFunding,
    needsReservationRepair: store.needsReservationRepair,
    readWager: async (key, signal) =>
      (await readWagerSnapshot(key, signal)).wager,
    readWagerSnapshot,
  };
}
export function createWagerStateRepository(
  db: D1Database,
  options: WagerStateRepositoryOptions,
): WagerWriter {
  const store = createWagerStateD1Store(db, options);
  const notify = async (inviteId: string, committed: boolean) => {
    try {
      await options.notify?.(inviteId, committed);
    } catch {}
  };
  async function commitDecision(
    key: WagerKey,
    reduce: (
      current: DecodedWager | null,
      marker: boolean | null,
    ) => TransactionDecision<WagerRecord>,
    signal?: AbortSignal,
    complete = false,
  ): Promise<TransactionResult<DecodedWager>> {
    if (!options.writeGuards)
      throw new WagerStateD1Failure("wager-state-read-only");
    const result = await runOptimisticTransaction({
      maxAttempts: 25,
      ...(signal === undefined ? {} : { signal }),
      read: () => store.read(key, signal),
      getValue: ({ wager, resolutionMarker }) => ({ wager, resolutionMarker }),
      decide: ({ wager, resolutionMarker }) =>
        reduce(structuredClone(wager), resolutionMarker),
      async write(current, next) {
        const value = {
          wager: decodeWager(next),
          resolutionMarker: complete ? true : current.resolutionMarker,
        };
        let committed: boolean;
        try {
          committed = await store.commit([{ current, value }], signal);
        } catch (error) {
          if (value.wager) await notify(key.inviteId, false);
          throw error;
        }
        if (committed && value.wager) {
          await notify(key.inviteId, true);
        }
        return { applied: committed, value };
      },
      conflictError: () => new WagerStateD1Failure("wager-state-conflict"),
    });
    return { ...result, value: result.value.wager };
  }
  return {
    ...createWagerStateReader(db),
    async blockDeficit(key, operationId, deficit) {
      if (await store.blockDeficit(key, operationId, deficit))
        await notify(key.inviteId, true);
    },
    async applyProposal(key, command, signal) {
      try {
        const { result, changed } = await store.applyProposal(
          key,
          command,
          signal,
        );
        if (changed) await notify(key.inviteId, true);
        return result;
      } catch (error) {
        await notify(key.inviteId, false);
        throw error;
      }
    },
    async prepareSettlement(key, proposalClaim) {
      if (!options.writeGuards)
        throw new WagerStateD1Failure("wager-state-read-only");
      const decision = claimSettlementDecision(
        createEmptyWager(),
        proposalClaim,
      );
      if (
        "commit" in decision ||
        decision.value?.settlement?.kind !== "proposals" ||
        decision.value.settlement.state !== "pending"
      )
        throw new WagerStateD1Failure("invalid-proposal-settlement");
      try {
        const { wager, resolutionMarker, changed } = await store.closeProposals(
          key,
          decision.value.settlement,
          proposalClaim.reservationOperationIdsByUid,
        );
        if (changed && wager) await notify(key.inviteId, true);
        return { wager, resolutionMarker };
      } catch (error) {
        await notify(key.inviteId, false);
        throw error;
      }
    },
    sendProposal: (key, input, signal) =>
      commitDecision(
        key,
        (current, marker) =>
          marker
            ? { commit: false, decision: "unavailable" }
            : sendProposalDecision(current, input),
        signal,
      ),
    acceptProposal: (key, input, signal) =>
      commitDecision(
        key,
        (current, marker) =>
          marker
            ? { commit: false, decision: "proposal-unavailable" }
            : acceptProposalDecision(current, input),
        signal,
      ),
    removeProposal: (key, input, signal) =>
      commitDecision(
        key,
        (current) => removeProposalDecision(current, input),
        signal,
      ),
    markLineageReady: (key, input, signal) =>
      commitDecision(
        key,
        (current) => markLineageReadyDecision(current, input),
        signal,
      ),
    claimSettlement: (key, input, signal) =>
      commitDecision(
        key,
        (current, marker) =>
          hasUncertainWagerMarker(current, marker)
            ? { commit: false, decision: "manual-required" }
            : claimSettlementDecision(current, input),
        signal,
      ),
    completeSettlement: (key, input, signal) =>
      commitDecision(
        key,
        (current) => completeSettlementDecision(current, input),
        signal,
        true,
      ),
  };
}
