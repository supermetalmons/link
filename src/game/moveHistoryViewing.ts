import type { BoardRenderer } from "./board";
import * as MonsRules from "mons-rules";
import type { GameSessionState } from "./gameSessionState";

interface HistorySelectionDependencies {
  session: GameSessionState;
  flashbackStateGame: MonsRules.Game;
  applyWagerState(): void;
  clearBoardViewInputs(): void;
  getMoveHistorySourceGame(): MonsRules.Game;
  setNewBoard(flashback: boolean): void;
  syncInviteBotIntoLocalGameButton(): void;
  updateUndoButtonBasedOnGameState(): void;
  updateWagerDisplayForMoveNavigation(index: number, total: number): void;
}

export function createHistorySelection(deps: HistorySelectionDependencies) {
  const { session } = deps;
  function didSelectVerboseTrackingEntity(index: number) {
    const entities = deps.getMoveHistorySourceGame().trackingEntries;
    const entity = entities[index];
    if (!entity) return;

    const live =
      session.boardViewMode === "activeLive" && index === entities.length - 1;
    session.flashbackMode = !live;
    if (!live) deps.flashbackStateGame = MonsRules.Game.fromFen(entity.fen)!;
    deps.clearBoardViewInputs();
    deps.setNewBoard(!live);
    if (live) {
      deps.updateUndoButtonBasedOnGameState();
      deps.applyWagerState();
    } else {
      deps.updateWagerDisplayForMoveNavigation(index, entities.length);
    }
    deps.syncInviteBotIntoLocalGameButton();
  }
  return { didSelectVerboseTrackingEntity };
}

interface MoveHistoryViewingDependencies {
  Board: Pick<
    BoardRenderer,
    "isFlipped" | "setBoardFlipped" | "setBoardMetadataDisplaySwapped"
  >;
  rematchViewing: Pick<
    ReturnType<typeof import("./rematchViewing").createRematchViewing>,
    "clearSelection" | "getSelection"
  >;
  session: GameSessionState;
  flashbackStateGame: MonsRules.Game;
  game: MonsRules.Game;
  activeBoardShouldBeFlipped(): boolean;
  applyWagerState(): void;
  clearBoardViewInputs(): void;
  clearMoveHistoryFlipOverrideForCurrentSession(): boolean;
  getMoveHistorySourceGame(): MonsRules.Game;
  isMoveHistoryPopupOpen(): boolean;
  setMoveHistorySelection(value: "latest" | null): void;
  setNewBoard(flashback: boolean): void;
  syncInviteBotIntoLocalGameButton(): void;
  triggerMoveHistoryPopupReload(): void;
  updateBoardMoveStatuses(game: MonsRules.Game, flashback: boolean): void;
  updateUndoButtonBasedOnGameState(): void;
  updateWagerDisplayForMoveNavigation(index: number, total: number): void;
}

export function createMoveHistoryViewing(deps: MoveHistoryViewingDependencies) {
  const { Board, rematchViewing, session } = deps;
  function didToggleMoveHistoryBoardFlip(selectedIndex?: number) {
    if (!deps.clearMoveHistoryFlipOverrideForCurrentSession()) {
      session.moveHistoryFlipOverrideSessionId = session.boardRenderSessionId;
      session.moveHistoryFlipOverrideEnabled = true;
      session.moveHistoryFlipOverrideBaseBoardFlipped = Board.isFlipped;
      Board.setBoardMetadataDisplaySwapped(true);
      Board.setBoardFlipped(!Board.isFlipped);
    }

    const inFlashbackMode = session.flashbackMode;
    deps.setNewBoard(inFlashbackMode);
    if (deps.isMoveHistoryPopupOpen() && inFlashbackMode) {
      const count = deps.getMoveHistorySourceGame().trackingEntries.length;
      if (
        selectedIndex !== undefined &&
        selectedIndex >= 0 &&
        selectedIndex < count
      ) {
        deps.updateWagerDisplayForMoveNavigation(selectedIndex, count);
      }
    } else {
      deps.applyWagerState();
    }
    deps.triggerMoveHistoryPopupReload();
  }

  function didOpenMoveHistoryPopup() {
    if (deps.isMoveHistoryPopupOpen()) {
      return;
    }
    deps.setMoveHistorySelection("latest");
    const displayGame = session.flashbackMode
      ? deps.flashbackStateGame
      : deps.getMoveHistorySourceGame();
    deps.updateBoardMoveStatuses(displayGame, session.flashbackMode);
  }

  function didDismissMoveHistoryPopup() {
    deps.setMoveHistorySelection(null);
    if (session.boardViewMode === "waitingLive") return;
    if (session.boardViewMode === "historicalView") {
      const selection = rematchViewing.getSelection();
      if (selection) {
        session.flashbackMode = true;
        deps.flashbackStateGame = selection.game;
        deps.clearBoardViewInputs();
        deps.setNewBoard(true);
      }
    } else {
      rematchViewing.clearSelection();
      if (session.flashbackMode) {
        session.flashbackMode = false;
        Board.setBoardFlipped(deps.activeBoardShouldBeFlipped());
        deps.setNewBoard(false);
        deps.updateUndoButtonBasedOnGameState();
      } else {
        deps.updateBoardMoveStatuses(deps.game, false);
      }
    }
    deps.applyWagerState();
    deps.syncInviteBotIntoLocalGameButton();
  }
  return {
    didDismissMoveHistoryPopup,
    didOpenMoveHistoryPopup,
    didToggleMoveHistoryBoardFlip,
  };
}
