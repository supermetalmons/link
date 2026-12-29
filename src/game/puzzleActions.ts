import type { BoardRenderer } from "./board";
import type { GameSessionState } from "./gameSessionState";
import type { Problem } from "../content/problems";

type PuzzleActionsDependencies = {
  closeNavigationAndAppearancePopupIfAny(): void;
  Board: Pick<
    BoardRenderer,
    "hideItemSelectionOrConfirmationOverlay" | "removeHighlights"
  >;
  session: GameSessionState;
  batchGameControlsUpdates<T>(work: () => T): T;
  clearHistoryFlip(): boolean;
  dismissNotificationBannerIfNeeded(): void;
  loadCurrentGameFromFen(fen: string): boolean;
  playUndoSound(): void;
  setNewBoard(): void;
  showPuzzleInstructions(): void;
  triggerMoveHistoryPopupReload(): void;
};

export function createPuzzleActions(deps: PuzzleActionsDependencies) {
  const { Board, session } = deps;
  function playSameCompletedPuzzleAgain() {
    if (session.selectedProblem) {
      didSelectPuzzle(session.selectedProblem, true);
    }
  }

  function resetToTheStartOfThePuzzle() {
    return deps.batchGameControlsUpdates(() => {
      if (!deps.loadCurrentGameFromFen(session.selectedProblem!.fen)) {
        return;
      }
      deps.setNewBoard();
      deps.playUndoSound();
      Board.removeHighlights();
      Board.hideItemSelectionOrConfirmationOverlay();
      session.refreshControls();
    });
  }

  function didSelectPuzzle(
    problem: Problem,
    skipInstructions: boolean = false,
  ) {
    return deps.batchGameControlsUpdates(() => {
      deps.dismissNotificationBannerIfNeeded();
      session.transition({ isGameOver: false });
      session.currentInputs = [];

      if (!deps.loadCurrentGameFromFen(problem.fen)) return;
      deps.clearHistoryFlip();
      session.boardView.showLive();
      session.didStartLocalGame = true;
      deps.closeNavigationAndAppearancePopupIfAny();

      deps.setNewBoard();

      session.transition({
        phase: "playing",
        mode: "puzzle",
        selectedProblem: problem,
      });

      if (!skipInstructions) {
        deps.showPuzzleInstructions();
      }
      Board.removeHighlights();
      Board.hideItemSelectionOrConfirmationOverlay();
      session.refreshControls();
      deps.triggerMoveHistoryPopupReload();
    });
  }
  return {
    didSelectPuzzle,
    playSameCompletedPuzzleAgain,
    resetToTheStartOfThePuzzle,
  };
}
