import type { Color } from "mons-rules";
import type { MatchWagerState } from "../connection/connectionModels";
import type { Problem } from "../content/problems";
import type { RouteState } from "../navigation/routeState";
import type { Location } from "../utils/gameModels";
import type { BoardViewMode } from "./boardViewPolicy";

const reconnectCooldownMs = 3_000;

export type PendingAutomatch = {
  inviteId: string | null;
  cancellation?: Promise<void>;
};

export class GameSessionState {
  activeRouteState: RouteState;
  pendingAutomatch: PendingAutomatch | null = null;
  isWaitingForInviteToGetAccepted = false;
  private reconnectRequest: { inviteId: string; requestedAt: number } | null =
    null;
  lastObservedMatchSideFallbackWarningKey = "";

  isGameOver = false;
  isReconnect = false;
  didConnect = false;
  didStartLocalGame = false;
  pendingRematchNavigationToLiveBoard = false;
  selectedProblem: Problem | null = null;
  isInviteBotIntoLocalGameUnavailable = false;
  didMakeFirstLocalPlayerMoveOnLocalBoard = false;
  resignedColor: Color | undefined;
  winnerByTimerColor: Color | undefined;
  currentInputs: Location[] = [];

  boardViewMode: BoardViewMode = "activeLive";
  flashbackMode = false;
  boardRenderSessionId = 0;
  moveHistoryFlipOverrideSessionId: number | null = null;
  moveHistoryFlipOverrideEnabled = false;
  moveHistoryFlipOverrideBaseBoardFlipped: boolean | null = null;

  initialWagersMatchId: string | null = null;
  cancelRematchScoresPreload: (() => void) | null = null;
  currentWagerState: MatchWagerState | null = null;
  wagerMatchId: string | null = null;
  wagerOutcomeShown = false;
  wagerOutcomeAnimating = false;
  wagerOutcomeAnimationAllowed = false;
  wagerOutcomeAnimTimer: number | null = null;

  lastReactionTime = 0;
  lastBotMoveTimestamp = 0;
  consecutiveWatchAutomoveWorkerFailures = 0;
  readonly botScoreReactionPlayedTurns = new Set<number>();
  readonly processedVoiceReactions = new Set<string>();

  constructor(route: RouteState) {
    this.activeRouteState = route;
  }

  isAutomatchTarget(route?: RouteState): boolean {
    const inviteId = this.pendingAutomatch?.inviteId;
    return (
      !!inviteId &&
      route?.mode === "invite" &&
      route.autojoin &&
      route.inviteId === inviteId
    );
  }

  cancelPreload() {
    this.initialWagersMatchId = null;
    this.cancelRematchScoresPreload?.();
    this.cancelRematchScoresPreload = null;
  }

  beginReconnect(inviteId: string, now: number): boolean {
    const previous = this.reconnectRequest;
    if (
      previous?.inviteId === inviteId &&
      now - previous.requestedAt < reconnectCooldownMs
    )
      return false;
    this.reconnectRequest = { inviteId, requestedAt: now };
    return true;
  }

  resetReconnectRequest() {
    this.reconnectRequest = null;
  }

  clearFlipOverride() {
    this.moveHistoryFlipOverrideEnabled = false;
    this.moveHistoryFlipOverrideSessionId = null;
    this.moveHistoryFlipOverrideBaseBoardFlipped = null;
  }

  beginBoardRender(setMetadataSwapped: (swapped: boolean) => void) {
    this.boardRenderSessionId += 1;
    setMetadataSwapped(false);
    this.clearFlipOverride();
    return this.boardRenderSessionId;
  }

  resetMatch() {
    this.pendingRematchNavigationToLiveBoard = false;
    this.didStartLocalGame = false;
    this.isGameOver = false;
    this.isReconnect = false;
    this.didConnect = false;
    this.resetReconnectRequest();
    this.isInviteBotIntoLocalGameUnavailable = false;
    this.didMakeFirstLocalPlayerMoveOnLocalBoard = false;
  }

  clearInputsAndResult() {
    this.resignedColor = undefined;
    this.winnerByTimerColor = undefined;
    this.currentInputs = [];
  }

  clearWagerOutcome() {
    this.wagerOutcomeShown = false;
    this.wagerOutcomeAnimating = false;
    this.wagerOutcomeAnimationAllowed = false;
    this.wagerOutcomeAnimTimer = null;
  }

  clearReactions() {
    this.lastReactionTime = 0;
    this.lastBotMoveTimestamp = 0;
    this.processedVoiceReactions.clear();
  }
}
