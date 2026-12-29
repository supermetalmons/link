import { Color, type Game, type Position } from "mons-rules";
import type { Location } from "../utils/gameModels";
import type { BoardRenderer } from "./board";
import type { BoardResult, ViewedRematch } from "./boardView";
import type { GameSessionState } from "./gameSessionState";

export function createBoardPosition({
  Board,
  session,
  getGame,
  archiveResult,
  updateSquareTypes,
  location,
}: {
  Board: Pick<
    BoardRenderer,
    | "removeItem"
    | "putItem"
    | "setupSquare"
    | "removeItemsNotPresentIn"
    | "updateScore"
    | "hideAllMoveStatuses"
    | "updateMoveStatuses"
  >;
  session: GameSessionState;
  getGame(): Game;
  location(at: Position): Location;
  archiveResult(archive: ViewedRematch): BoardResult;
  updateSquareTypes(game: Game): void;
}) {
  const view = session.boardView;
  const displayed = () => view.displayedGame(getGame());

  function paintSquare(game: Game, at: Location) {
    const position = { row: at.i, column: at.j };
    Board.removeItem(at);
    const item = game.itemAt(position);
    if (item !== undefined) Board.putItem(item, at);
    else Board.setupSquare(game.squareAt(position), at);
  }

  function renderPieces() {
    const game = displayed();
    if (!game) return;
    for (const at of game.contentPositions()) paintSquare(game, location(at));
  }

  function paintLiveChanges(changes: Iterable<Position>) {
    if (!view.isLivePosition) return;
    const game = getGame();
    for (const at of changes) paintSquare(game, location(at));
  }

  function refreshSquareTypes() {
    const game = displayed();
    if (game) updateSquareTypes(game);
  }

  function restoreBoardVariantAfterWaitingAnimation() {
    const live = getGame();
    updateSquareTypes(view.displayedGame(live) ?? live);
  }

  function updateBoardMoveStatuses() {
    const game = displayed();
    if (
      !game ||
      (!view.historyOpen &&
        (view.archive ||
          view.retainedLiveResult ||
          game.winner !== undefined ||
          session.resignedColor !== undefined ||
          session.winnerByTimerColor !== undefined))
    ) {
      Board.hideAllMoveStatuses();
      return;
    }
    const inactive =
      game.activeColor === Color.White ? Color.Black : Color.White;
    Board.updateMoveStatuses(
      game.activeColor,
      game.availableMoveCounts(),
      game.potions[inactive],
    );
  }

  function updateBoardScore() {
    const game = displayed();
    if (!game) return;
    const pending =
      view.isLivePosition &&
      !view.retainedLiveResult &&
      session.isAwaitingMatchResult;
    const result =
      view.isScrubbing || pending
        ? null
        : view.archive
          ? archiveResult(view.archive)
          : (view.retainedLiveResult ?? session);
    Board.updateScore(
      game.scores[Color.White],
      game.scores[Color.Black],
      pending ? undefined : game.winner,
      result?.resignedColor,
      result?.winnerByTimerColor,
    );
  }

  function setNewBoard() {
    const game = displayed();
    if (!game) return;
    updateSquareTypes(game);
    updateBoardScore();
    updateBoardMoveStatuses();
    const locations = game.contentPositions().map(location);
    Board.removeItemsNotPresentIn(locations);
    for (const at of locations) paintSquare(game, at);
  }

  return {
    setNewBoard,
    updateBoardScore,
    updateBoardMoveStatuses,
    refreshSquareTypes,
    restoreBoardVariantAfterWaitingAnimation,
    renderPieces,
    paintLiveChanges,
  };
}
