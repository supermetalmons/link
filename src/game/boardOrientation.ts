import * as MonsRules from "mons-rules";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";
import type {
  HistoricalMatchPair,
  RematchSeriesDescriptor,
  RematchSeriesMatchDescriptor,
} from "../connection/connectionModels";
export type RematchSeriesNavigatorItem = {
  matchId: string;
  index: number;
  whiteScore: number | null;
  blackScore: number | null;
  isPendingResponse: boolean;
  isActiveMatch: boolean;
  isSelected: boolean;
  playerIsWhite: boolean;
};

interface BoardInputDependencies {
  Board: Pick<
    typeof import("./board"),
    | "hideItemSelectionOrConfirmationOverlay"
    | "removeHighlights"
    | "setBoardMetadataDisplaySwapped"
  >;
  session: GameSessionState;
}

export function createBoardInput(deps: BoardInputDependencies) {
  const { Board, session } = deps;
  function nextBoardRenderSession(): number {
    return session.beginBoardRender(Board.setBoardMetadataDisplaySwapped);
  }

  function isBoardRenderSessionActive(sessionId: number): boolean {
    return sessionId === session.boardRenderSessionId;
  }

  function clearBoardViewInputs() {
    session.currentInputs = [];
    Board.removeHighlights();
    Board.hideItemSelectionOrConfirmationOverlay();
  }
  return {
    clearBoardViewInputs,
    isBoardRenderSessionActive,
    nextBoardRenderSession,
  };
}

type BoardOrientationDependencies = Pick<
  typeof import("../ui/controls/bottomControlsPort"),
  "setUndoEnabled"
> & {
  Board: Pick<
    typeof import("./board"),
    "isFlipped" | "setBoardFlipped" | "setBoardMetadataDisplaySwapped"
  >;
  connection: Pick<GameConnectionPort, "getRematchSeriesDescriptor">;
  rematchViewing: Pick<
    ReturnType<typeof import("./rematchViewing").createRematchViewing>,
    | "ensureLocalSeries"
    | "getLocalSeriesDescriptor"
    | "getLocalSnapshot"
    | "getScore"
    | "getSelection"
  >;
  session: GameSessionState;
  game: MonsRules.Game;
  isGameWithBot: boolean;
  isOnlineGame: boolean;
  isWatchOnly: boolean;
  playerSideColor: MonsRules.Color;
  puzzleMode: boolean;
  getViewedMatchPlayerColor(
    matchId: string,
    pair: HistoricalMatchPair,
  ): "white" | "black" | null;
  isCreateInviteRoute(): boolean;
  isTransitionInProgress(): boolean;
};

export function createBoardOrientation(deps: BoardOrientationDependencies) {
  const { Board, connection, rematchViewing, session } = deps;
  function hasMoveHistoryFlipOverrideForCurrentSession(): boolean {
    return (
      session.moveHistoryFlipOverrideEnabled &&
      session.moveHistoryFlipOverrideSessionId === session.boardRenderSessionId
    );
  }

  function clearMoveHistoryFlipOverrideForCurrentSession(): boolean {
    if (!hasMoveHistoryFlipOverrideForCurrentSession()) {
      return false;
    }
    const baseBoardFlipped = session.moveHistoryFlipOverrideBaseBoardFlipped;
    session.clearFlipOverride();
    Board.setBoardMetadataDisplaySwapped(false);
    if (baseBoardFlipped !== null) {
      Board.setBoardFlipped(baseBoardFlipped);
    } else {
      Board.setBoardFlipped(!Board.isFlipped);
    }
    return true;
  }

  function canTrackLocalRematchSeries(): boolean {
    if (deps.isOnlineGame || deps.isWatchOnly || deps.puzzleMode) {
      return false;
    }
    return deps.isCreateInviteRoute() || deps.isGameWithBot;
  }

  function ensureLocalRematchSeriesInitialized() {
    if (canTrackLocalRematchSeries()) {
      rematchViewing.ensureLocalSeries();
    }
  }

  function getLocalRematchSeriesDescriptor(): RematchSeriesDescriptor | null {
    if (!canTrackLocalRematchSeries()) {
      return null;
    }
    rematchViewing.ensureLocalSeries();
    return rematchViewing.getLocalSeriesDescriptor();
  }

  function getActiveRematchSeriesDescriptor(): RematchSeriesDescriptor | null {
    if (deps.isOnlineGame) {
      return connection.getRematchSeriesDescriptor();
    }
    return getLocalRematchSeriesDescriptor();
  }

  function baseBoardShouldBeFlipped(): boolean {
    return deps.playerSideColor === MonsRules.Color.Black;
  }

  function activeBoardShouldBeFlipped(): boolean {
    return hasMoveHistoryFlipOverrideForCurrentSession()
      ? !baseBoardShouldBeFlipped()
      : baseBoardShouldBeFlipped();
  }

  function canHandleLiveBoardInput(): boolean {
    return (
      session.boardViewMode === "activeLive" &&
      !session.flashbackMode &&
      (!session.isReconnect || session.didConnect) &&
      !deps.isTransitionInProgress()
    );
  }

  function getMoveHistorySourceGame(): MonsRules.Game {
    return rematchViewing.getSelection()?.game ?? deps.game;
  }

  function getViewedMatchBoardFlipped(
    matchId: string,
    pair: HistoricalMatchPair,
  ): boolean {
    const localSnapshot = rematchViewing.getLocalSnapshot(matchId);
    if (localSnapshot) {
      return localSnapshot.boardFlipped;
    }
    const descriptor = getActiveRematchSeriesDescriptor();
    const target = descriptor?.matches.find((item) => item.matchId === matchId);
    const activeIndex = descriptor?.activeMatchIndex;
    if (target && activeIndex != null) {
      const flipParityChanged = Math.abs(target.index - activeIndex) % 2 === 1;
      return flipParityChanged
        ? !activeBoardShouldBeFlipped()
        : activeBoardShouldBeFlipped();
    }
    const viewedPlayerColor = deps.getViewedMatchPlayerColor(matchId, pair);
    if (viewedPlayerColor) {
      return viewedPlayerColor === "black";
    }
    return activeBoardShouldBeFlipped();
  }

  function getRematchSeriesNavigatorItems(): RematchSeriesNavigatorItem[] {
    const descriptor = getActiveRematchSeriesDescriptor();
    if (!descriptor || !descriptor.hasSeries) {
      return [];
    }
    const activeMatchId = descriptor.activeMatchId;
    const selectedMatchId =
      rematchViewing.getSelection()?.matchId ?? activeMatchId;
    const activeMatchIndex = descriptor.activeMatchIndex ?? 0;
    const activePlayerIsWhite = deps.playerSideColor !== MonsRules.Color.Black;
    return descriptor.matches.map(
      (descriptorItem: RematchSeriesMatchDescriptor) => {
        let whiteScore: number | null = null;
        let blackScore: number | null = null;
        if (descriptorItem.matchId === activeMatchId) {
          whiteScore = deps.game.scores[MonsRules.Color.White];
          blackScore = deps.game.scores[MonsRules.Color.Black];
        } else {
          const localSnapshot = rematchViewing.getLocalSnapshot(
            descriptorItem.matchId,
          );
          if (localSnapshot) {
            whiteScore = localSnapshot.whiteScore;
            blackScore = localSnapshot.blackScore;
          }
          const cachedScore = rematchViewing.getScore(descriptorItem.matchId);
          if (!localSnapshot && cachedScore) {
            whiteScore = cachedScore.white;
            blackScore = cachedScore.black;
          }
        }
        const indexDiff = Math.abs(descriptorItem.index - activeMatchIndex);
        const playerIsWhite =
          indexDiff % 2 === 0 ? activePlayerIsWhite : !activePlayerIsWhite;
        return {
          matchId: descriptorItem.matchId,
          index: descriptorItem.index,
          whiteScore,
          blackScore,
          isPendingResponse: descriptorItem.isPendingResponse,
          isActiveMatch: descriptorItem.isActiveMatch,
          isSelected: selectedMatchId === descriptorItem.matchId,
          playerIsWhite,
        };
      },
    );
  }

  function canHandleUndo(): boolean {
    if (!canHandleLiveBoardInput() || deps.isWatchOnly || session.isGameOver) {
      return false;
    } else if (deps.isOnlineGame || deps.isGameWithBot) {
      return deps.game.canTakeback(deps.playerSideColor);
    } else {
      return deps.game.canTakeback(deps.game.activeColor);
    }
  }

  function updateUndoButtonBasedOnGameState() {
    deps.setUndoEnabled(canHandleUndo());
  }
  return {
    activeBoardShouldBeFlipped,
    baseBoardShouldBeFlipped,
    canHandleLiveBoardInput,
    canHandleUndo,
    canTrackLocalRematchSeries,
    clearMoveHistoryFlipOverrideForCurrentSession,
    ensureLocalRematchSeriesInitialized,
    getActiveRematchSeriesDescriptor,
    getLocalRematchSeriesDescriptor,
    getMoveHistorySourceGame,
    getRematchSeriesNavigatorItems,
    getViewedMatchBoardFlipped,
    hasMoveHistoryFlipOverrideForCurrentSession,
    updateUndoButtonBasedOnGameState,
  };
}
