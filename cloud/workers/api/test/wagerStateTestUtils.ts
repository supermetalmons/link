import type {
  WagerWriter,
  WagerKey,
  WagerRecord,
} from "../src/wagerStateRepository.ts";
import {
  sendProposalDecision,
  acceptProposalDecision,
  removeProposalDecision,
  markLineageReadyDecision,
  claimSettlementDecision,
  completeSettlementDecision,
} from "../src/wagerStateCommands.ts";
import type {
  TransactionDecision,
  TransactionResult,
} from "../src/repositoryContracts.ts";
import { decodeWager, type DecodedWager } from "../src/wagerModel.ts";
import { frozenOperationState } from "../src/wagerFrozenRecords.ts";
import { reservationReview } from "../src/wagerReservationOperations.ts";

export type WagerTestState = {
  transferFingerprint?(operationId: string): string | null;
  readState(
    path: string,
    query?: {
      shallow?: boolean;
      orderBy?: string;
      equalTo?: string | number | boolean | null;
      limitToFirst?: number;
    },
    signal?: AbortSignal,
  ): Promise<unknown>;
  transactState(
    path: string,
    update: (current: unknown) => unknown,
    signal?: AbortSignal,
  ): Promise<{ committed: boolean; decision?: string; value: unknown }>;
  patchStateRoot(
    updates: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<void>;
};

export function createMemoryWagerState(state: WagerTestState): WagerWriter {
  const path = (key: WagerKey) =>
    `invites/${key.inviteId}/wagers/${key.matchId}`;
  const transact = async (
    key: WagerKey,
    reduce: (current: DecodedWager | null) => TransactionDecision<WagerRecord>,
    signal?: AbortSignal,
  ): Promise<TransactionResult<DecodedWager>> => {
    const result = await state.transactState(
      path(key),
      (current) => reduce(decodeWager(current ?? null)),
      signal,
    );
    return { ...result, value: decodeWager(result.value ?? null) };
  };
  return {
    async blockDeficit(key, operationId, error) {
      const blocked = await reservationReview(operationId, Date.now(), [
        operationId,
        error,
      ]);
      await transact(key, (current) => {
        if (
          !current ||
          current.state === "blocked" ||
          current.state === "settled" ||
          (current.agreementOperation?.id !== operationId &&
            current.settlement?.operationId !== operationId) ||
          (current.settlement &&
            state.transferFingerprint?.(current.settlement.operationId))
        )
          return { commit: false };
        return { value: { ...current, state: "blocked", blocked } };
      });
    },
    async readAgreementFunding(settlementId, reservations) {
      const operations = await Promise.all(
        reservations.map(async ({ uid, operationId }) => {
          const row = (await state.readState("reservations/" + uid)) as {
            operations?: Record<string, unknown>;
          } | null;
          return [
            operationId,
            frozenOperationState(row?.operations?.[operationId]),
          ] as const;
        }),
      );
      return {
        operations: new Map(operations),
        transferFingerprint: state.transferFingerprint?.(settlementId) ?? null,
      };
    },
    async needsReservationRepair(candidates, signal) {
      for (const { uid, operationId, fenceMissing } of candidates) {
        const row = (await state.readState(
          "reservations/" + uid,
          undefined,
          signal,
        )) as { operations?: Record<string, unknown> } | null;
        const operation = frozenOperationState(row?.operations?.[operationId]);
        if (
          operation.status === "active" ||
          operation.status === "malformed" ||
          (fenceMissing && operation.status === "absent")
        )
          return true;
      }
      return false;
    },
    async applyProposal() {
      throw new Error("unexpected-proposal");
    },
    async prepareSettlement(key, proposalClaim) {
      const snapshot = await this.readWagerSnapshot(key);
      if (!snapshot.resolutionMarker && snapshot.wager?.state === "proposed") {
        const { value } = await transact(key, (current) =>
          current?.state === "proposed"
            ? claimSettlementDecision(current, proposalClaim)
            : { commit: false },
        );
        return { ...snapshot, wager: value };
      }
      if (snapshot.wager || snapshot.resolutionMarker) return snapshot;
      await state.patchStateRoot({
        [`invites/${key.inviteId}/matchesWagerResolutions/${key.matchId}`]: true,
      });
      return { wager: null, resolutionMarker: true };
    },
    readWager: async (key, signal) =>
      decodeWager(
        (await state.readState(path(key), undefined, signal)) ?? null,
      ),
    readWagerSnapshot: async (key, signal) => {
      const [wager, resolutionMarker] = await Promise.all([
        state.readState(path(key), undefined, signal),
        state.readState(
          `invites/${key.inviteId}/matchesWagerResolutions/${key.matchId}`,
          undefined,
          signal,
        ),
      ]);
      return {
        wager: decodeWager(wager ?? null),
        resolutionMarker: resolutionMarker as boolean | null,
      };
    },
    sendProposal: (key, input, signal) =>
      transact(key, (current) => sendProposalDecision(current, input), signal),
    acceptProposal: (key, input, signal) =>
      transact(
        key,
        (current) => acceptProposalDecision(current, input),
        signal,
      ),
    removeProposal: (key, input, signal) =>
      transact(
        key,
        (current) => removeProposalDecision(current, input),
        signal,
      ),
    markLineageReady: (key, input, signal) =>
      transact(
        key,
        (current) => markLineageReadyDecision(current, input),
        signal,
      ),
    claimSettlement: (key, input, signal) =>
      transact(
        key,
        (current) => claimSettlementDecision(current, input),
        signal,
      ),
    async completeSettlement(key, input, signal) {
      const current = decodeWager(
        await state.readState(path(key), undefined, signal),
      );
      const decision = completeSettlementDecision(current, input);
      if ("commit" in decision)
        return {
          committed: false,
          ...(decision.decision === undefined
            ? {}
            : { decision: decision.decision }),
          value: current,
        };
      const updates: Record<string, unknown> = {
        [path(key)]: decision.value,
        [`invites/${key.inviteId}/matchesWagerResolutions/${key.matchId}`]: true,
      };
      await state.patchStateRoot(updates, signal);
      return { committed: true, value: decodeWager(decision.value) };
    },
  };
}
