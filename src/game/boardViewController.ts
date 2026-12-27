import type { BoardRenderer } from "./board";
import type * as MonsRules from "mons-rules";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";
import { turnCooldown, type LiveBoardUpdate } from "./boardViewPolicy";

type BoardViewControlsDependencies = {
  hideTimerButtons(): void;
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
  matchTimers: Pick<
    ReturnType<
      typeof import("./matchTimerController").createMatchTimerController
    >,
    "cancelVictoryClaim"
  >;
  session: GameSessionState;
  syncInviteBotIntoLocalGameButton(): void;
};

export function createBoardViewControls(deps: BoardViewControlsDependencies) {
  const { Board, boardViewDebugLogsEnabled, matchTimers, session } = deps;
  function applyBoardUiForCurrentView() {
    const mode = session.boardViewMode;
    const live = mode === "activeLive";
    if (!live) matchTimers.cancelVictoryClaim();
    if (mode === "waitingLive") {
      Board.runMonsBoardAsDisplayWaitingAnimation();
      Board.hideBoardPlayersInfo();
    } else {
      Board.stopMonsBoardAsDisplayAnimations();
      Board.showBoardPlayersInfo();
    }
    if (!live) {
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

type LiveBoardViewDependencies = {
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
    if (
      !session.isOnlineGame ||
      session.isWatchOnly ||
      session.isGameOver ||
      deps.game.winner !== undefined
    )
      return;
    const cooldown = turnCooldown(deps.isPlayerSideTurn(), update);
    deps.batchGameControlsUpdates(() => {
      if (cooldown)
        matchTimers.syncTurnCooldown(
          cooldown,
          update.type === "connect" ? update.matchId : undefined,
        );
      session.refreshControls();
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
          if (session.isOnlineGame)
            syncLiveControls({ type: "restore", timerRestored });
          else session.refreshControls();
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
