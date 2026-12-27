import type { BoardRenderer } from "./board";
import type * as MonsRules from "mons-rules";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";
import {
  deriveBoardViewControls,
  deriveLiveBoardControls,
  type LiveBoardUpdate,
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
    BoardRenderer,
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
  canEndOnlineMatch(): boolean;
  syncInviteBotIntoLocalGameButton(): void;
};

export function createBoardViewControls(deps: BoardViewControlsDependencies) {
  const { Board, boardViewDebugLogsEnabled, connection, matchTimers, session } =
    deps;
  function applyBoardUiForCurrentView() {
    const mode = session.boardViewMode;
    const live = mode === "activeLive";
    const participant = session.mode === "onlinePlayer";
    const controls = deriveBoardViewControls({
      mode,
      isOnlineGame: session.isOnlineGame,
      isWatchOnly: session.isWatchOnly,
      isGameWithBot: session.isGameWithBot,
      canEndMatch: !live && participant && deps.canEndOnlineMatch(),
      isSeriesEnded:
        !live && participant && !!connection.rematchSeriesEndIsIndicated(),
    });

    if (!live) matchTimers.cancelVictoryClaim();
    if (mode === "waitingLive") {
      Board.runMonsBoardAsDisplayWaitingAnimation();
      Board.hideBoardPlayersInfo();
      if (controls.endMatchVisible !== null)
        deps.setEndMatchVisible(controls.endMatchVisible);
    } else {
      Board.stopMonsBoardAsDisplayAnimations();
      Board.showBoardPlayersInfo();
    }
    deps.showWaitingStateText("");
    if (mode === "historicalView" && controls.endMatchVisible !== null)
      deps.setEndMatchVisible(controls.endMatchVisible);
    if (controls.endMatchConfirmed !== null)
      deps.setEndMatchConfirmed(controls.endMatchConfirmed);
    if (controls.voiceReactionVisible !== null)
      deps.showVoiceReactionButton(controls.voiceReactionVisible);
    if (controls.hideGameControls)
      deps.disableAndHideUndoResignAndTimerControls();
    if (controls.automoveVisible !== null)
      deps.setAutomoveActionVisible(controls.automoveVisible);
    if (controls.undoVisible !== null)
      deps.setUndoVisible(controls.undoVisible);
    if (controls.undoEnabled !== null)
      deps.setUndoEnabled(controls.undoEnabled);
    if (controls.hideTimers) {
      deps.hideTimerButtons();
      Board.hideTimerCountdownDigits();
      Board.hideAllMoveStatuses();
    }
    if (live) ensureBoardViewInvariants("applyBoardUiForCurrentView");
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
  | "setAutomoveActionEnabled"
  | "setAutomoveActionVisible"
  | "setUndoVisible"
  | "showMoveHistoryButton"
  | "showResignButton"
  | "showVoiceReactionButton"
> & {
  Board: Pick<BoardRenderer, "setBoardFlipped">;
  boardViewDebugLogsEnabled: boolean;
  connection: Pick<
    GameConnectionPort,
    "setWagerViewMatchId" | "isAwaitingMatchResult"
  >;
  matchTimers: Pick<
    ReturnType<
      typeof import("./matchTimerController").createMatchTimerController
    >,
    "restore" | "syncTurnCooldown"
  >;
  rematchViewing: Pick<
    ReturnType<typeof import("./rematchViewing").createRematchViewing>,
    "clearSelection"
  >;
  session: GameSessionState;
  game: MonsRules.Game;
  activeBoardShouldBeFlipped(): boolean;
  applyBoardUiForCurrentView(): void;
  applyWagerState(): void;
  batchGameControlsUpdates<T>(work: () => T): T;
  clearBoardViewInputs(): void;
  isMoveHistoryPopupOpen(): boolean;
  isPlayerSideTurn(): boolean;
  markKnownWagerInitialStateReceived(): void;
  nextBoardRenderSession(): number;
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
  const awaitingMatchResult = () =>
    session.isOnlineGame && connection.isAwaitingMatchResult();

  function prepareLiveBoardView(mode: "activeLive" | "waitingLive") {
    deps.nextBoardRenderSession();
    session.transition({ boardViewMode: mode });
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

  function syncLiveControls(update: LiveBoardUpdate) {
    if (awaitingMatchResult()) return;
    const controls = deriveLiveBoardControls(
      {
        isOnlineGame: session.isOnlineGame,
        isWatchOnly: session.isWatchOnly,
        isGameWithBot: session.isGameWithBot,
        puzzleMode: session.puzzleMode,
        didStartLocalGame: session.didStartLocalGame,
        isGameOver: session.isGameOver || deps.game.winner !== undefined,
        isPlayerSideTurn: deps.isPlayerSideTurn(),
      },
      update,
    );
    if (!controls) return;
    deps.batchGameControlsUpdates(() => {
      if (controls.showResign) deps.showResignButton();
      if (controls.showHistory) deps.showMoveHistoryButton(true);
      if (controls.cooldown)
        matchTimers.syncTurnCooldown(
          controls.cooldown,
          update.type === "connect" ? update.matchId : undefined,
        );
      if (controls.showMoves) {
        deps.setUndoVisible(true);
        deps.setAutomoveActionVisible(true);
      }
      if (controls.voiceReactionVisible !== null)
        deps.showVoiceReactionButton(controls.voiceReactionVisible);
      if (controls.automoveEnabled !== null)
        deps.setAutomoveActionEnabled(controls.automoveEnabled);
    });
  }

  function restoreLiveBoardView() {
    return deps.batchGameControlsUpdates(() => {
      prepareLiveBoardView(
        session.isWaitingForRematchResponse ? "waitingLive" : "activeLive",
      );
      deps.refreshDisplayedMatchPresentation();
      if (deps.isMoveHistoryPopupOpen()) deps.setMoveHistorySelection("latest");
      if (session.boardViewMode === "activeLive") {
        deps.setNewBoard(false);
        const awaitingResult = awaitingMatchResult();
        const timerRestored = !awaitingResult && matchTimers.restore();
        deps.applyWagerState();
        deps.markKnownWagerInitialStateReceived();
        if (!awaitingResult) {
          deps.updateUndoButtonBasedOnGameState();
          syncLiveControls({ type: "restore", timerRestored });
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
    syncLiveControls,
  };
}
