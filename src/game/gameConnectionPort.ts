import type { Aura } from "@mons/shared/appearance";
import type { ReadMatchScoresResponse } from "@mons/shared/game-sessions";
import type { PlayerColor } from "@mons/shared/ids";
import type {
  StartAutomatchResponse,
  CancelAutomatchResponse,
} from "@mons/shared/navigation";
import type { StartMatchTimerResponse } from "@mons/shared/timers";
import type { MatchPresentation } from "@mons/shared/match-presentation";
import type {
  HistoricalMatchPair,
  PlayerProfile,
  RematchSeriesDescriptor,
} from "../connection/connectionModels";
import type { TutorialProgress } from "../content/problems";
import type { PlayerMetadataUpdater } from "../utils/playerMetadata";
import type { RouteState } from "../navigation/routeState";

type TimerStartResponse = StartMatchTimerResponse | { ok: false };

type TimerClaimResponse = { ok: boolean };

export interface GameConnectionPort {
  getActiveMatchId(): string | null;
  isAwaitingMatchResult(): boolean;
  getMatchPresentation(
    matchId: string,
    actorUid: string,
  ): MatchPresentation | null;
  matchBelongsToCurrentInvite(matchId: string): boolean;
  rematchSeriesEndIsIndicated(): boolean | null;
  getRematchSeriesDescriptor(): RematchSeriesDescriptor | null;
  getSameProfilePlayerUid(): string | null;
  getHostColorForMatch(matchId: string): PlayerColor | null;
  loadHistoricalMatchPair(matchId: string): Promise<HistoricalMatchPair | null>;
  loadHistoricalMatchScores(
    matchIds: readonly string[],
  ): Promise<ReadMatchScoresResponse["scores"]>;
  tryNavigateWatchOnlyToLatestApprovedMatch(): boolean;
  sendRematchProposal(onAccepted: () => void): boolean;
  sendEndMatchIndicator(cancelPending: boolean): boolean;
  surrender(): boolean;
  updateEmoji(newId: number, matchOnly: boolean, aura: Aura | undefined): void;
  canSendMove(expectedMatchId: string): boolean;
  prepareMove(expectedMatchId: string): boolean;
  sendMove(moveFen: string, newBoardFen: string, expectedMatchId: string): void;
  finishMatch(): Promise<void>;
  isCurrentInviteEventOwned(): boolean;
  getPlayerColorForMatch(
    matchId: string,
    playerUid: string,
  ): PlayerColor | null;
  claimVictoryByTimer(): Promise<TimerClaimResponse>;
  startTimer(): Promise<TimerStartResponse>;
}

export type BoardClients = {
  matchClient: Pick<
    GameConnectionPort,
    "getSameProfilePlayerUid" | "getActiveMatchId"
  >;
  updatePlayerMetadataWithProfile: PlayerMetadataUpdater;
};

export type GameClients = {
  tutorial: TutorialProgress;
  updatePlayerMetadataWithProfile: PlayerMetadataUpdater;
  matchClient: GameConnectionPort;
  connection: {
    setupConnection(autojoin: boolean, routeStateOverride?: RouteState): void;
    signInIfNeededAndConnectToGame(inviteId: string, autojoin: boolean): void;
  };
  inviteClient: {
    hasPendingInviteCreationFor(inviteId: string): boolean;
    connectToAutomatch(inviteId: string): void;
  };
  wagerClient: { setWagerViewMatchId(matchId: string | null): void };
  profileClient: {
    getProfileByLoginId(
      loginId: string,
      beforeSend?: () => void,
    ): Promise<PlayerProfile>;
  };
  automatchClient: {
    automatch(): Promise<StartAutomatchResponse>;
    cancelAutomatch(): Promise<CancelAutomatchResponse>;
  };
};
