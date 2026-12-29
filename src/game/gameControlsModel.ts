import type {
  AutomatchMode,
  GameControlsState,
} from "../ui/controls/bottomControlsState";

import type { BoardViewMode } from "./boardView";
export type { BoardViewMode } from "./boardView";

export type SessionControlFacts = {
  phase:
    | "inactive"
    | "lobby"
    | "snapshot"
    | "playing"
    | "invite"
    | "creatingInvite"
    | "ownInvite"
    | "joinable"
    | "joining"
    | "automatch";
  loadStatus: "ready" | "retrying" | "unavailable" | "not-found";
  isPlayerSideTurn: boolean;
  canUndo: boolean;
  canEndMatch: boolean;
  eventOwned: boolean;
  hasHistory: boolean;
  ending: boolean;
  automovePending: boolean;
  matchRepairStalled: boolean;
};

export const createSessionControlFacts = (): SessionControlFacts => ({
  phase: "inactive",
  loadStatus: "ready",
  isPlayerSideTurn: false,
  canUndo: false,
  canEndMatch: false,
  eventOwned: false,
  hasHistory: false,
  ending: false,
  automovePending: false,
  matchRepairStalled: false,
});

export type GameControlsContext = {
  sessionId: number;
  didConnect: boolean;
  isOnlineGame: boolean;
  isWatchOnly: boolean;
  isGameWithBot: boolean;
  isWaitingForRematchResponse: boolean;
  isAwaitingMatchResult: boolean;
  puzzleMode: boolean;
  isGameOver: boolean;
  boardViewMode: BoardViewMode;
  isReviewingMove: boolean;
  isSeriesEnded: boolean;
  selectedPuzzleId: string | null;
};

export type GameControlsPresentation = {
  gameControls: GameControlsState;
  endMatchVisible: boolean;
  endMatchConfirmed: boolean;
  inviteLinkVisible: boolean;
  inviteReadyToCopy: boolean;
  automatch: AutomatchMode;
  botGameVisible: boolean;
  watchOnlyVisible: boolean;
  homeVisible: boolean;
  navigationDimmed: boolean;
  appearanceDimmed: boolean;
  navigationPhase: "inactive" | "lobby" | "waiting" | "playing";
  waitingText: string;
  matchRepairStalled: boolean;
  voiceReactionVisible: boolean;
  moveHistoryVisible: boolean;
  replayPuzzleVisible: boolean;
};

export type GameControlsSnapshot = {
  context: GameControlsContext;
  presentation: GameControlsPresentation;
};

export const createGameControlsContext = (): GameControlsContext => ({
  sessionId: 0,
  didConnect: false,
  isOnlineGame: false,
  isWatchOnly: false,
  isGameWithBot: false,
  isWaitingForRematchResponse: false,
  isAwaitingMatchResult: false,
  puzzleMode: false,
  isGameOver: false,
  boardViewMode: "activeLive",
  isReviewingMove: false,
  isSeriesEnded: false,
  selectedPuzzleId: null,
});

export const wagerActionsReadOnly = (context: GameControlsContext) =>
  !context.didConnect ||
  context.isWatchOnly ||
  context.isGameOver ||
  context.isAwaitingMatchResult ||
  context.isReviewingMove ||
  context.boardViewMode !== "activeLive";

export const deriveGameControlsView = ({
  context,
  presentation,
}: GameControlsSnapshot) => ({
  canWagerInCurrentGame:
    context.isOnlineGame &&
    !context.isGameWithBot &&
    !wagerActionsReadOnly(context),
  isWatchOnlyMatchFinished:
    context.isWatchOnly && context.isGameOver && context.isSeriesEnded,
  primaryActionText:
    presentation.gameControls.primaryAction === "joinGame"
      ? "Join Game"
      : presentation.gameControls.primaryAction === "rematch"
        ? context.puzzleMode
          ? "Next Lesson"
          : "Play Again"
        : "",
});
