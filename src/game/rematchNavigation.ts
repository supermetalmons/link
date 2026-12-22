import type * as MonsRules from "mons-rules";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";
import type { HistoricalMatchPair } from "../connection/connectionModels";
import type { RematchSelectionRequest, ViewedRematch } from "./rematchViewing";

interface ArchiveRefreshDependencies {
  rematchViewing: Pick<
    ReturnType<typeof import("./rematchViewing").createRematchViewing>,
    "refreshSelectedArchive"
  >;
  session: GameSessionState;
  isOnlineGame: boolean;
  refreshDisplayedMatchPresentation(): void;
  triggerMoveHistoryPopupReload(): void;
}

export function createArchiveRefresh(deps: ArchiveRefreshDependencies) {
  const { rematchViewing, session } = deps;
  function scheduleHistoricalMatchArchiveRefresh(): void {
    if (!deps.isOnlineGame) return;
    rematchViewing.refreshSelectedArchive(
      () => session.boardViewMode === "historicalView",
      () => {
        deps.refreshDisplayedMatchPresentation();
        deps.triggerMoveHistoryPopupReload();
      },
      (error) =>
        console.error("Error refreshing historical match appearance:", error),
    );
  }
  return { scheduleHistoricalMatchArchiveRefresh };
}

interface RematchNavigationDependencies {
  Board: Pick<typeof import("./board"), "setBoardFlipped"> & {
    playerSideMetadata: { uid: string };
  };
  boardViewDebugLogsEnabled: boolean;
  connection: Pick<GameConnectionPort, "setWagerViewMatchId">;
  rematchViewing: Pick<
    ReturnType<typeof import("./rematchViewing").createRematchViewing>,
    "beginSelection" | "commitSelection" | "getSelection" | "loadSelection"
  >;
  session: GameSessionState;
  flashbackStateGame: MonsRules.Game;
  isOnlineGame: boolean;
  activeBoardShouldBeFlipped(): boolean;
  applyBoardUiForCurrentView(): void;
  applyWagerState(): void;
  batchGameControlsUpdates<T>(work: () => T): T;
  clearBoardViewInputs(): void;
  clearMoveHistoryFlipOverrideForCurrentSession(): boolean;
  ensureBoardViewInvariants(source: string): void;
  getActiveRematchSeriesDescriptor(): { activeMatchId: string | null } | null;
  getViewedMatchBoardFlipped(
    matchId: string,
    pair: HistoricalMatchPair,
  ): boolean;
  hasMoveHistoryFlipOverrideForCurrentSession(): boolean;
  isBoardRenderSessionActive(id: number): boolean;
  isMoveHistoryPopupOpen(): boolean;
  nextBoardRenderSession(): number;
  publishGameControlsContext(): void;
  refreshDisplayedMatchPresentation(): void;
  restoreLiveBoardView(): void;
  scheduleHistoricalMatchArchiveRefresh(): void;
  setMoveHistorySelection(value: "latest" | null): void;
  setNewBoard(flashback: boolean): void;
  triggerMoveHistoryPopupReload(): void;
}

export function createRematchNavigation(deps: RematchNavigationDependencies) {
  const {
    Board,
    boardViewDebugLogsEnabled,
    connection,
    rematchViewing,
    session,
  } = deps;
  function enterHistoricalView(
    selection: ViewedRematch,
    request: RematchSelectionRequest,
  ): boolean {
    return deps.batchGameControlsUpdates(() => {
      if (!request.isCurrent()) {
        return false;
      }
      const { matchId, pair, game: historicalGame } = selection;
      session.boardViewMode = "historicalView";
      deps.publishGameControlsContext();
      if (!rematchViewing.commitSelection(request, selection)) {
        return false;
      }
      if (deps.isMoveHistoryPopupOpen()) deps.setMoveHistorySelection("latest");
      connection.setWagerViewMatchId(matchId);
      Board.setBoardFlipped(deps.getViewedMatchBoardFlipped(matchId, pair));
      session.flashbackMode = true;
      deps.flashbackStateGame = historicalGame;
      deps.clearBoardViewInputs();
      deps.applyBoardUiForCurrentView();
      deps.applyWagerState();
      deps.refreshDisplayedMatchPresentation();
      deps.ensureBoardViewInvariants("enterHistoricalView");
      deps.setNewBoard(true);
      deps.scheduleHistoricalMatchArchiveRefresh();
      if (boardViewDebugLogsEnabled) {
        console.log(`[board-view] entered historicalView for ${matchId}`);
      }
      deps.triggerMoveHistoryPopupReload();
      return true;
    });
  }

  async function didSelectRematchSeriesMatch(
    matchId: string,
  ): Promise<boolean> {
    const startedFromHistoricalView =
      session.boardViewMode === "historicalView";
    const hadMoveHistoryFlipOverride =
      deps.hasMoveHistoryFlipOverrideForCurrentSession();
    const descriptor = deps.getActiveRematchSeriesDescriptor();
    const activeMatchId = descriptor?.activeMatchId ?? null;
    if (!activeMatchId) {
      return false;
    }
    const selectedMatchId = rematchViewing.getSelection()?.matchId ?? null;
    if (
      session.boardViewMode === "historicalView" &&
      selectedMatchId === matchId
    ) {
      return false;
    }
    if (matchId === activeMatchId) {
      const didHaveHistoricalSelection =
        session.boardViewMode === "historicalView" ||
        selectedMatchId !== null ||
        session.flashbackMode;
      if (!didHaveHistoricalSelection) {
        return false;
      }
      deps.restoreLiveBoardView();
      return didHaveHistoricalSelection;
    }
    if (
      hadMoveHistoryFlipOverride &&
      deps.clearMoveHistoryFlipOverrideForCurrentSession()
    ) {
      deps.setNewBoard(startedFromHistoricalView);
      deps.triggerMoveHistoryPopupReload();
    }
    const renderSessionId = deps.nextBoardRenderSession();
    const request = rematchViewing.beginSelection(() =>
      deps.isBoardRenderSessionActive(renderSessionId),
    );
    if (session.boardViewMode !== "historicalView") {
      Board.setBoardFlipped(deps.activeBoardShouldBeFlipped());
    }
    const selection = await rematchViewing.loadSelection(request, matchId, {
      online: deps.isOnlineGame,
      localPlayerUid: Board.playerSideMetadata.uid,
    });
    return selection ? enterHistoricalView(selection, request) : false;
  }
  return { didSelectRematchSeriesMatch, enterHistoricalView };
}
