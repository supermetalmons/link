import type { BoardRenderer } from "./board";
import type { GameSessionState } from "./gameSessionState";
import type {
  HistoricalMatchPair,
  RematchSeriesDescriptor,
} from "../connection/connectionModels";
import type { RematchSelectionRequest, ViewedRematch } from "./rematchViewing";

type ArchiveRefreshDependencies = Pick<
  RematchNavigationDependencies,
  | "session"
  | "batchGameControlsUpdates"
  | "bindDisplayedMatch"
  | "getViewedMatchBoardFlipped"
  | "refreshDisplayedMatchPresentation"
  | "setNewBoard"
  | "applyWagerState"
  | "triggerMoveHistoryPopupReload"
> & {
  Board: Pick<BoardRenderer, "setBoardFlipped"> & {
    playerSideMetadata: { uid: string };
  };
  rematchViewing: Pick<
    ReturnType<typeof import("./rematchViewing").createRematchViewing>,
    "refreshSelectedArchive"
  >;
};

export function createArchiveRefresh(deps: ArchiveRefreshDependencies) {
  const { Board, rematchViewing, session } = deps;
  const view = session.boardView;

  function refreshArchive(gameplayChanged: boolean) {
    const archive = view.archive;
    if (!archive) return;
    if (gameplayChanged) {
      const uid = Board.playerSideMetadata.uid;
      const flipped = deps.getViewedMatchBoardFlipped(
        archive.matchId,
        archive.pair,
        uid,
      );
      const override = view.flipOrigin !== null;
      if (override) view.flipOrigin = flipped;
      Board.setBoardFlipped(override ? !flipped : flipped);
      deps.bindDisplayedMatch(uid);
      session.refreshControls();
      deps.setNewBoard();
      deps.applyWagerState();
    }
    deps.refreshDisplayedMatchPresentation();
    deps.triggerMoveHistoryPopupReload();
  }

  function scheduleHistoricalMatchArchiveRefresh(): void {
    if (!session.isOnlineGame) return;
    rematchViewing.refreshSelectedArchive(
      () => view.archive !== null,
      (changed) => deps.batchGameControlsUpdates(() => refreshArchive(changed)),
      (error) => console.error("Error refreshing historical match:", error),
    );
  }
  return { scheduleHistoricalMatchArchiveRefresh };
}

interface RematchNavigationDependencies {
  Board: Pick<BoardRenderer, "setBoardFlipped">;
  boardViewDebugLogsEnabled: boolean;
  bindDisplayedMatch(playerUid: string): void;
  rematchViewing: Pick<
    ReturnType<typeof import("./rematchViewing").createRematchViewing>,
    "beginSelection" | "commitSelection" | "loadSelection"
  >;
  session: GameSessionState;
  applyBoardUiForCurrentView(): void;
  applyWagerState(): void;
  batchGameControlsUpdates<T>(work: () => T): T;
  clearBoardViewInputs(): void;
  getActiveRematchSeriesDescriptor(): Pick<
    RematchSeriesDescriptor,
    | "activeMatchId"
    | "activeWhitePlayerId"
    | "latestApprovedMatchId"
    | "matches"
  > | null;
  getArchivePlayerUid(): string;
  getViewedMatchBoardFlipped(
    matchId: string,
    pair: HistoricalMatchPair,
    playerUid: string,
  ): boolean;
  isBoardRenderSessionActive(id: number): boolean;
  nextBoardRenderSession(): number;
  refreshDisplayedMatchPresentation(): void;
  restoreLiveBoardView(): void;
  scheduleHistoricalMatchArchiveRefresh(): void;
  setNewBoard(): void;
  triggerMoveHistoryPopupReload(): void;
}

export function createRematchNavigation(deps: RematchNavigationDependencies) {
  const { Board, boardViewDebugLogsEnabled, rematchViewing, session } = deps;
  function enterHistoricalView(
    selection: ViewedRematch,
    request: RematchSelectionRequest,
    playerUid: string,
    pinnedForMatchId: string | null = null,
  ): boolean {
    return deps.batchGameControlsUpdates(() => {
      if (
        !rematchViewing.commitSelection(request, selection, pinnedForMatchId)
      ) {
        return false;
      }
      const { matchId, pair } = selection;
      const seatUid =
        session.mode === "spectator" &&
        playerUid !== pair.hostPlayerId &&
        playerUid !== pair.guestPlayerId
          ? ""
          : playerUid;
      session.refreshControls();
      deps.nextBoardRenderSession();
      Board.setBoardFlipped(
        deps.getViewedMatchBoardFlipped(matchId, pair, seatUid),
      );
      deps.bindDisplayedMatch(seatUid);
      deps.clearBoardViewInputs();
      deps.applyBoardUiForCurrentView();
      deps.applyWagerState();
      deps.refreshDisplayedMatchPresentation();
      deps.setNewBoard();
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
    const series = deps.getActiveRematchSeriesDescriptor();
    const targetMatchId = session.rematchTargetId(series);
    if (!targetMatchId) return false;
    const { boardView: view, mode } = session;
    const awaitingRematch =
      series?.latestApprovedMatchId === targetMatchId &&
      session.isLoadingApprovedRound(targetMatchId);
    if (view.archive?.matchId === matchId)
      return (
        awaitingRematch && view.chooseRematchView(targetMatchId, "archive")
      );
    if (matchId === targetMatchId) {
      if (awaitingRematch && view.archive && view.liveMatchId !== targetMatchId)
        return view.chooseRematchView(targetMatchId, "live");
      if (session.isOnlineGame && view.liveMatchId !== matchId) return false;
      if (!view.archive && !view.isScrubbing) return false;
      deps.restoreLiveBoardView();
      return true;
    }
    const renderSessionId = session.boardRenderSessionId;
    const playerUid =
      mode === "spectator" && !view.archive
        ? (view.livePlayers?.player ??
          series?.activeWhitePlayerId ??
          deps.getArchivePlayerUid())
        : deps.getArchivePlayerUid();
    const request = rematchViewing.beginSelection(() => {
      const sameRender = deps.isBoardRenderSessionActive(renderSessionId);
      if (!awaitingRematch) return sameRender;
      const currentSeries = deps.getActiveRematchSeriesDescriptor();
      return (
        session.mode === mode &&
        (sameRender || view.liveMatchId === targetMatchId) &&
        currentSeries?.latestApprovedMatchId === targetMatchId &&
        session.rematchTargetId(currentSeries) === targetMatchId
      );
    });
    const selection = await rematchViewing.loadSelection(request, matchId, {
      online: session.isOnlineGame,
      localPlayerUid: playerUid,
    });
    return selection
      ? enterHistoricalView(
          selection,
          request,
          playerUid,
          awaitingRematch ? targetMatchId : null,
        )
      : false;
  }
  return { didSelectRematchSeriesMatch, enterHistoricalView };
}
