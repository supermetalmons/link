import type {
  Transaction,
  TransactionBuilder,
  Umi,
} from "@metaplex-foundation/umi";
import type { EventPrizeStandard } from "@mons/shared/event-prizes";
import type {
  WithdrawalCompletionDependencies,
  SubmittedTransactionStatus,
} from "./types.ts";
import type { WithdrawalDocument } from "./records.ts";
import type { EventPrizeAssignmentRecord } from "../eventReads.ts";

export type WithdrawalRuntimeDependencies = WithdrawalCompletionDependencies & {
  readProfileEventPrizeAssignment(
    profileId: string,
    eventId: string,
  ): Promise<EventPrizeAssignmentRecord | null>;
  createEventPrizeUmi(standard: EventPrizeStandard): Umi;
  resolveWithdrawalProfileId(profileId: string): Promise<string>;
};

export type SubmittedTransaction = {
  signedTransaction: Transaction;
  transactionSignature: string;
  blockhash: string;
  lastValidBlockHeight: number;
  persistedWithdrawal?: WithdrawalDocument;
};

export type PrizeAssetState = {
  assetOwner: string;
  blocked: boolean;
  message?: string;
  buildTransferBuilder?: () => Promise<TransactionBuilder>;
};

export type SubmittedInspection = {
  submitted: SubmittedTransaction;
  status: SubmittedTransactionStatus;
};
