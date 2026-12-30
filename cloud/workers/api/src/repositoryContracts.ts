import type { RetainedMatchValue } from "./matchRecordCodec.ts";
import type {
  ExistingRematchApproval,
  MatchStateCreation,
  MatchStateEventEffectsRequest,
  MatchStatePair,
  MatchStatePairRequest,
  MatchSettlementTarget,
} from "./matchStateTypes.ts";

export type {
  TransactionDecision,
  TransactionResult,
} from "../../../runtime/transactions.js";

export type MatchStatePort = {
  readMatchRecord(
    input: { playerId: string; matchId: string },
    signal?: AbortSignal,
  ): Promise<RetainedMatchValue>;
  readMatchRecords(
    inputs: readonly { playerId: string; matchId: string }[],
    signal?: AbortSignal,
    rematchInviteId?: string,
  ): Promise<RetainedMatchValue[]>;
  readMatchPair(
    input: Omit<MatchStatePairRequest, "epoch"> & {
      forSettlement?: MatchSettlementTarget;
    },
    signal?: AbortSignal,
  ): Promise<MatchStatePair>;
  readMatchPairs(
    inputs: readonly Omit<MatchStatePairRequest, "epoch">[],
    signal?: AbortSignal,
  ): Promise<MatchStatePair[]>;
  prepareExistingRematch(input: ExistingRematchApproval): Promise<void>;
  createMatchRecords(
    input: {
      inviteId: string;
      transitionId: string;
      records: MatchStateCreation[];
      sessionCommitEpoch?: number;
      approval?: ExistingRematchApproval;
    },
    signal?: AbortSignal,
  ): Promise<void>;
  applyMatchEventEffects(
    input: Omit<MatchStateEventEffectsRequest, "epoch">,
    signal?: AbortSignal,
  ): Promise<void>;
};
