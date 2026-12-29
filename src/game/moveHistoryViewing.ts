import type { BoardRenderer } from "./board";
import type { Game } from "mons-rules";
import type { GameSessionState } from "./gameSessionState";

interface HistorySelectionDependencies {
  session: GameSessionState;
  game: Game;
  applyWagerState(reason?: "history"): void;
  clearBoardViewInputs(): void;
  setNewBoard(): void;
  syncInviteBotIntoLocalGameButton(): void;
}

export function createHistorySelection(deps: HistorySelectionDependencies) {
  const { session } = deps;
  function didSelectVerboseTrackingEntity(index: number) {
    if (!session.boardView.selectMove(deps.game, index)) return;
    deps.clearBoardViewInputs();
    deps.setNewBoard();
    session.refreshControls();
    deps.applyWagerState("history");
    deps.syncInviteBotIntoLocalGameButton();
  }
  return { didSelectVerboseTrackingEntity };
}

interface MoveHistoryViewingDependencies extends HistorySelectionDependencies {
  Board: Pick<
    BoardRenderer,
    "isFlipped" | "setBoardFlipped" | "setBoardMetadataDisplaySwapped"
  >;
  rematchViewing: Pick<
    ReturnType<typeof import("./rematchViewing").createRematchViewing>,
    "cancelPendingSelection"
  >;
  activeBoardShouldBeFlipped(): boolean;
  clearHistoryFlip(): boolean;
  triggerMoveHistoryPopupReload(): void;
  updateBoardMoveStatuses(): void;
}

export function createMoveHistoryViewing(deps: MoveHistoryViewingDependencies) {
  const { Board, session } = deps;
  const view = session.boardView;
  function didToggleMoveHistoryBoardFlip() {
    if (!view.historyOpen) return;
    if (!deps.clearHistoryFlip()) {
      session.boardView.flipOrigin = Board.isFlipped;
      Board.setBoardMetadataDisplaySwapped(true);
      Board.setBoardFlipped(!Board.isFlipped);
    }
    deps.setNewBoard();
    deps.applyWagerState("history");
    deps.triggerMoveHistoryPopupReload();
  }

  function didOpenMoveHistoryPopup() {
    if (view.historyOpen) return;
    view.openHistory();
    if (view.historyOpen) deps.updateBoardMoveStatuses();
  }

  function didDismissMoveHistoryPopup() {
    if (!view.historyOpen) return;
    const wasScrubbing = view.isScrubbing;
    view.closeHistory();
    if (!view.archive) deps.rematchViewing.cancelPendingSelection();
    if (view.archive) {
      deps.clearBoardViewInputs();
      deps.setNewBoard();
      if (wasScrubbing) session.refreshControls();
    } else if (wasScrubbing) {
      Board.setBoardFlipped(deps.activeBoardShouldBeFlipped());
      deps.setNewBoard();
      session.refreshControls();
    } else {
      deps.updateBoardMoveStatuses();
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
