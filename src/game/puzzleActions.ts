import type { BoardRenderer } from "./board";
import { PrimaryActionType } from "../ui/controls/primaryAction";
import type { GameSessionState } from "./gameSessionState";
import type { Problem } from "../content/problems";

type PuzzleActionsDependencies = Pick<
  typeof import("../ui/controls/bottomControlsPort"),
  | "closeNavigationAndAppearancePopupIfAny"
  | "setPlaySamePuzzleAgainButtonVisible"
  | "showPrimaryAction"
> & {
  Board: Pick<
    BoardRenderer,
    "hideItemSelectionOrConfirmationOverlay" | "removeHighlights"
  >;
  session: GameSessionState;
  applyGameplayControlsPreset(preset: "puzzle" | "localMatch"): void;
  batchGameControlsUpdates<T>(work: () => T): T;
  clearMoveHistoryFlipOverrideForCurrentSession(): boolean;
  dismissNotificationBannerIfNeeded(): void;
  loadCurrentGameFromFen(fen: string): boolean;
  playUndoSound(): void;
  setNewBoard(flashback: boolean): void;
  showPuzzleInstructions(): void;
  triggerMoveHistoryPopupReload(): void;
  updateUndoButtonBasedOnGameState(): void;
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
      deps.setNewBoard(false);
      deps.playUndoSound();
      Board.removeHighlights();
      Board.hideItemSelectionOrConfirmationOverlay();
      deps.updateUndoButtonBasedOnGameState();
    });
  }

  function didSelectPuzzle(
    problem: Problem,
    skipInstructions: boolean = false,
  ) {
    return deps.batchGameControlsUpdates(() => {
      deps.dismissNotificationBannerIfNeeded();
      deps.showPrimaryAction(PrimaryActionType.None);
      deps.setPlaySamePuzzleAgainButtonVisible(false);
      session.transition({ isGameOver: false });
      session.currentInputs = [];

      if (!deps.loadCurrentGameFromFen(problem.fen)) return;
      deps.clearMoveHistoryFlipOverrideForCurrentSession();
      session.flashbackMode = false;
      session.didStartLocalGame = true;
      deps.applyGameplayControlsPreset("puzzle");
      deps.closeNavigationAndAppearancePopupIfAny();

      deps.setNewBoard(false);

      session.transition({ mode: "puzzle", selectedProblem: problem });

      if (!skipInstructions) {
        deps.showPuzzleInstructions();
      }
      Board.removeHighlights();
      Board.hideItemSelectionOrConfirmationOverlay();
      deps.updateUndoButtonBasedOnGameState();
      deps.triggerMoveHistoryPopupReload();
    });
  }
  return {
    didSelectPuzzle,
    playSameCompletedPuzzleAgain,
    resetToTheStartOfThePuzzle,
  };
}
