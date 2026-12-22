import type * as MonsRules from "mons-rules";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";
import { MATCH_TIMER_DURATION_SECONDS } from "@mons/shared/timers";
import {
  deriveBoardViewControls,
  type BoardViewControls,
} from "./boardViewPolicy";

type BoardViewControlsDependencies = Pick<
  typeof import("../ui/controls/bottomControlsPort"),
  | "disableAndHideUndoResignAndTimerControls"
  | "hideTimerButtons"
  | "setAutomoveActionVisible"
  | "setEndMatchConfirmed"
  | "setEndMatchVisible"
  | "setUndoEnabled"
  | "setUndoVisible"
  | "showVoiceReactionButton"
  | "showWaitingStateText"
> & {
  Board: Pick<
    typeof import("./board"),
    | "hasMonsBoardDisplayAnimationRunning"
    | "hideAllMoveStatuses"
    | "hideBoardPlayersInfo"
    | "hideTimerCountdownDigits"
    | "runMonsBoardAsDisplayWaitingAnimation"
    | "showBoardPlayersInfo"
    | "stopMonsBoardAsDisplayAnimations"
  >;
  boardViewDebugLogsEnabled: boolean;
  connection: Pick<GameConnectionPort, "rematchSeriesEndIsIndicated">;
  matchTimers: Pick<
    ReturnType<
      typeof import("./matchTimerController").createMatchTimerController
    >,
    "cancelVictoryClaim"
  >;
  session: GameSessionState;
  isGameWithBot: boolean;
  isOnlineGame: boolean;
  isWatchOnly: boolean;
  canEndOnlineMatch(): boolean;
  syncInviteBotIntoLocalGameButton(): void;
};

export function createBoardViewControls(deps: BoardViewControlsDependencies) {
  const { Board, boardViewDebugLogsEnabled, connection, matchTimers, session } =
    deps;
  function applyBoardViewGameControlPolicy(controls: BoardViewControls) {
    if (controls.hideGameControls) {
      deps.disableAndHideUndoResignAndTimerControls();
    }
    if (controls.automoveVisible !== null) {
      deps.setAutomoveActionVisible(controls.automoveVisible);
    }
    if (controls.undoVisible !== null) {
      deps.setUndoVisible(controls.undoVisible);
    }
    if (controls.undoEnabled !== null) {
      deps.setUndoEnabled(controls.undoEnabled);
    }
    if (controls.hideTimers) {
      deps.hideTimerButtons();
    }
  }

  function applyBoardUiForCurrentView() {
    const controls = deriveBoardViewControls({
      mode: session.boardViewMode,
      isOnlineGame: deps.isOnlineGame,
      isWatchOnly: deps.isWatchOnly,
      isGameWithBot: deps.isGameWithBot,
      canEndMatch: deps.isOnlineGame && deps.canEndOnlineMatch(),
      isSeriesEnded:
        session.boardViewMode !== "activeLive" &&
        !deps.isWatchOnly &&
        deps.isOnlineGame &&
        !!connection.rematchSeriesEndIsIndicated(),
    });
    if (session.boardViewMode === "historicalView") {
      matchTimers.cancelVictoryClaim();
      Board.stopMonsBoardAsDisplayAnimations();
      Board.showBoardPlayersInfo();
      deps.showWaitingStateText("");
      if (controls.endMatchVisible !== null) {
        deps.setEndMatchVisible(controls.endMatchVisible);
      }
      if (controls.endMatchConfirmed !== null) {
        deps.setEndMatchConfirmed(controls.endMatchConfirmed);
      }
      if (controls.voiceReactionVisible !== null) {
        deps.showVoiceReactionButton(controls.voiceReactionVisible);
      }
      applyBoardViewGameControlPolicy(controls);
      Board.hideTimerCountdownDigits();
      Board.hideAllMoveStatuses();
      deps.syncInviteBotIntoLocalGameButton();
      return;
    }
    if (session.boardViewMode === "waitingLive") {
      matchTimers.cancelVictoryClaim();
      Board.runMonsBoardAsDisplayWaitingAnimation();
      Board.hideBoardPlayersInfo();
      if (controls.endMatchVisible !== null) {
        deps.setEndMatchVisible(controls.endMatchVisible);
      }
      deps.showWaitingStateText("");
      if (controls.voiceReactionVisible !== null) {
        deps.showVoiceReactionButton(controls.voiceReactionVisible);
      }
      applyBoardViewGameControlPolicy(controls);
      Board.hideTimerCountdownDigits();
      Board.hideAllMoveStatuses();
      deps.syncInviteBotIntoLocalGameButton();
      return;
    }
    Board.stopMonsBoardAsDisplayAnimations();
    Board.showBoardPlayersInfo();
    deps.showWaitingStateText("");
    if (controls.voiceReactionVisible !== null) {
      deps.showVoiceReactionButton(controls.voiceReactionVisible);
    }
    ensureBoardViewInvariants("applyBoardUiForCurrentView");
    deps.syncInviteBotIntoLocalGameButton();
  }

  function ensureBoardViewInvariants(source: string) {
    if (
      session.boardViewMode === "historicalView" &&
      Board.hasMonsBoardDisplayAnimationRunning()
    ) {
      Board.stopMonsBoardAsDisplayAnimations();
      if (boardViewDebugLogsEnabled) {
        console.warn(
          `[board-view] waiting animation stopped during historical view: ${source}`,
        );
      }
    }
  }
  return { applyBoardUiForCurrentView, ensureBoardViewInvariants };
}

type LiveBoardViewDependencies = Pick<
  typeof import("../ui/controls/bottomControlsPort"),
  | "hideTimerButtons"
  | "setAutomoveActionEnabled"
  | "setAutomoveActionVisible"
  | "setUndoVisible"
  | "showMoveHistoryButton"
  | "showResignButton"
  | "showTimerButtonProgressing"
  | "showVoiceReactionButton"
> & {
  Board: Pick<typeof import("./board"), "setBoardFlipped">;
  boardViewDebugLogsEnabled: boolean;
  connection: Pick<GameConnectionPort, "setWagerViewMatchId">;
  matchTimers: Pick<
    ReturnType<
      typeof import("./matchTimerController").createMatchTimerController
    >,
    | "clearCooldown"
    | "getMatchId"
    | "restore"
    | "restoreCooldown"
    | "waitsForStashes"
  >;
  rematchViewing: Pick<
    ReturnType<typeof import("./rematchViewing").createRematchViewing>,
    "clearSelection"
  >;
  session: GameSessionState;
  game: MonsRules.Game;
  isGameWithBot: boolean;
  isOnlineGame: boolean;
  isWaitingForRematchResponse: boolean;
  isWatchOnly: boolean;
  puzzleMode: boolean;
  activeBoardShouldBeFlipped(): boolean;
  applyBoardUiForCurrentView(): void;
  applyWagerState(): void;
  batchGameControlsUpdates<T>(work: () => T): T;
  clearBoardViewInputs(): void;
  isMoveHistoryPopupOpen(): boolean;
  isPlayerSideTurn(): boolean;
  markKnownWagerInitialStateReceived(): void;
  nextBoardRenderSession(): number;
  publishGameControlsContext(): void;
  refreshDisplayedMatchPresentation(): void;
  setMoveHistorySelection(value: "latest" | null): void;
  setNewBoard(flashback: boolean): void;
  triggerMoveHistoryPopupReload(): void;
  updateUndoButtonBasedOnGameState(): void;
};

export function createLiveBoardView(deps: LiveBoardViewDependencies) {
  const {
    Board,
    boardViewDebugLogsEnabled,
    connection,
    matchTimers,
    rematchViewing,
    session,
  } = deps;
  function prepareLiveBoardView(mode: "activeLive" | "waitingLive") {
    deps.nextBoardRenderSession();
    session.boardViewMode = mode;
    deps.publishGameControlsContext();
    rematchViewing.clearSelection();
    connection.setWagerViewMatchId(null);
    session.flashbackMode = false;
    deps.clearBoardViewInputs();
    Board.setBoardFlipped(deps.activeBoardShouldBeFlipped());
    deps.applyBoardUiForCurrentView();
  }

  function enterWaitingLiveView() {
    return deps.batchGameControlsUpdates(() => {
      prepareLiveBoardView("waitingLive");
      deps.refreshDisplayedMatchPresentation();
      if (boardViewDebugLogsEnabled) {
        console.log("[board-view] entered waitingLive");
      }
      deps.triggerMoveHistoryPopupReload();
    });
  }

  function restoreLiveBoardView() {
    return deps.batchGameControlsUpdates(() => {
      prepareLiveBoardView(
        deps.isWaitingForRematchResponse ? "waitingLive" : "activeLive",
      );
      deps.refreshDisplayedMatchPresentation();
      if (deps.isMoveHistoryPopupOpen()) deps.setMoveHistorySelection("latest");
      if (session.boardViewMode === "activeLive") {
        deps.setNewBoard(false);
        const didRestoreTimerState = matchTimers.restore();
        deps.applyWagerState();
        deps.markKnownWagerInitialStateReceived();
        deps.updateUndoButtonBasedOnGameState();
        if (
          !deps.isWatchOnly &&
          !session.isGameOver &&
          deps.game.winner === undefined
        ) {
          if (deps.isOnlineGame) {
            deps.showResignButton();
            deps.showMoveHistoryButton(true);
            if (deps.isPlayerSideTurn()) {
              matchTimers.clearCooldown();
              deps.hideTimerButtons();
              deps.setUndoVisible(true);
              deps.setAutomoveActionVisible(true);
            } else if (
              !didRestoreTimerState &&
              !matchTimers.waitsForStashes()
            ) {
              const timerMatchId = matchTimers.getMatchId();
              if (timerMatchId) {
                matchTimers.restoreCooldown(timerMatchId);
              } else {
                deps.showTimerButtonProgressing(
                  0,
                  MATCH_TIMER_DURATION_SECONDS,
                  true,
                );
              }
            }
          } else if (session.didStartLocalGame) {
            if (!deps.puzzleMode) {
              deps.showResignButton();
            }
            deps.showMoveHistoryButton(true);
            deps.setUndoVisible(true);
            deps.setAutomoveActionVisible(true);
            if (deps.isGameWithBot) {
              deps.showVoiceReactionButton(true);
              deps.setAutomoveActionEnabled(deps.isPlayerSideTurn());
            } else {
              deps.showVoiceReactionButton(false);
              deps.setAutomoveActionEnabled(true);
            }
          }
        }
      }
      if (boardViewDebugLogsEnabled) {
        console.log(`[board-view] restored ${session.boardViewMode}`);
      }
      deps.triggerMoveHistoryPopupReload();
    });
  }

  function prepareForNewLocalLiveMatch() {
    prepareLiveBoardView("activeLive");
  }
  return {
    enterWaitingLiveView,
    prepareForNewLocalLiveMatch,
    prepareLiveBoardView,
    restoreLiveBoardView,
  };
}
