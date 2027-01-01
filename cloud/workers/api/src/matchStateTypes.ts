import type { AdmittedMove } from "./matchMove.ts";
import type { SurrenderMatchRequest } from "@mons/shared/game-sessions";
import type {
  ClaimMatchVictoryByTimerRequest,
  StartMatchTimerRequest,
} from "@mons/shared/timers";

import type {
  MatchCreationInput,
  RetainedMatchValue,
} from "./matchRecordCodec.ts";
import type {
  RetainedTimerClaim,
  TimerClaimDocument,
} from "./matchClaimCodec.ts";

export type MatchStateRecord = import("./matchRecordCodec.ts").MatchDocument;

export type MatchStateAuthority = { inviteId: string; epoch: number };

export type MatchStateRecordRequest = MatchStateAuthority & {
  matchId: string;
  playerId: string;
};

export type CommittedMatchMove = MatchStateRecordRequest & {
  append: string;
  finished?: { winnerUid: string; loserUid: string };
  revision: number;
  value: MatchStateRecord;
};

export const MAX_MATCH_STATE_RECORD_READS = 8;

export type MatchStateRecordsRequest = MatchStateAuthority & {
  requests: readonly { playerId: string; matchId: string }[];
};

export type MatchStatePairRequest = MatchStateRecordRequest & {
  opponentId: string | null;
};

export type MatchSettlementTarget = "ratings" | "wagers";

export type MatchStatePair = MatchStatePairRequest & {
  revision: number;
  settlementDisposition?: "waiting" | "review" | "done";
  ratingDisposition?: "waiting" | "review";
  outcomeUnderReview?: true;
  playerMatch: RetainedMatchValue;
  opponentMatch: RetainedMatchValue;
  claim: RetainedTimerClaim;
};

export type MatchStateSyncReadRequest = MatchStatePairRequest & {
  knownRevision?: number;
};

export type MatchStateSyncReadResult = {
  epoch: number;
  revision: number;
} & (
  | { status: "unchanged" }
  | {
      status: "changed";
      playerMatch: RetainedMatchValue;
      opponentMatch: RetainedMatchValue;
    }
);

export type MatchStateSource = {
  inviteId: string | null;
  epoch: number;
  status: "empty" | "staged" | "active";
  importId: string | null;
  stagedEpoch: number | null;
  digest: string | null;
};

export type MatchStateCreation = {
  matchId: string;
  playerId: string;
  value: MatchCreationInput;
  marker: string;
};

export type MatchStateCreateRequest = MatchStateAuthority & {
  checkRematchClock?: string;
  records: MatchStateCreation[];
};

export type MatchStateCreateResult = {
  clockFreeMatchId?: string;
  records: Array<{
    matchId: string;
    playerId: string;
    outcome: "created" | "already-created";
    value: RetainedMatchValue;
  }>;
  changedMatchIds: string[];
};

export type MatchStateMoveRequest = AdmittedMove & { epoch: number };
export type MatchStateSurrenderRequest = SurrenderMatchRequest & {
  epoch: number;
};
export type RematchTimerAdmission = "approved" | "recovery";
export type MatchStateStartTimerRequest = StartMatchTimerRequest & {
  epoch: number;
  rematch?: RematchTimerAdmission;
};
export type MatchStateClaimTimerRequest = ClaimMatchVictoryByTimerRequest & {
  epoch: number;
  rematch?: RematchTimerAdmission;
  eventId?: string | null;
};

export type ExistingRematchApproval = MatchStateAuthority & {
  matchId: string;
  transitionId: string;
  hostId: string;
  guestId: string;
};

export type MatchStateEffect = import("./matchEffectCodec.ts").DueMatchEffect;

export type MatchStateEventEffectsRequest = MatchStateAuthority & {
  schemaVersion: 1;
  operationId: string;
  creations: MatchStateCreation[];
  terminalTimers: Array<{ matchId: string; playerId: string }>;
  claims: Array<{
    matchId: string;
    playerId: string;
    opponentId: string;
    claim: TimerClaimDocument;
  }>;
};
