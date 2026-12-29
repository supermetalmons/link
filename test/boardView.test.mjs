import test from "node:test";
import assert from "node:assert/strict";
import { Color, Game } from "mons-rules";
import { BoardView } from "../src/game/boardView.ts";
import { createBoardPosition } from "../src/game/boardPosition.ts";
import { required } from "./fixtures/canonicalData.mjs";
import { createTestSession, showTestArchive } from "./fixtures/gameSession.mjs";

function opening(column = 4) {
  const game = new Game();
  for (const action of [`l10,5;l9,${column}`, `l9,${column};l8,5`])
    assert.equal(game.playFen(action).kind, "complete");
  return game;
}

test("replacing the live model keeps an unchanged selection and refreshes a changed one", () => {
  const view = new BoardView();
  const game = opening();
  view.installLiveMatch("live");
  view.openHistory();
  assert.equal(view.historySelection, "latest");
  assert.equal(view.selectMove(game, 1), true);
  const original = required(view.displayedGame(game));
  assert.equal(view.isLivePosition, false);
  assert.equal(view.installLiveMatch("live"), false);
  view.reconcileLiveHistory(opening());
  assert.equal(view.displayedGame(game), original);
  const replacement = opening(5);
  view.reconcileLiveHistory(replacement);
  const refreshed = required(view.displayedGame(replacement));
  assert.notEqual(refreshed, original);
  assert.equal(refreshed.toFen(), required(replacement.trackingEntries[1]).fen);
  for (const index of [-1, 0.1, NaN, 3]) {
    assert.equal(view.selectMove(replacement, index), false);
    assert.equal(view.displayedGame(replacement), refreshed);
  }
  assert.equal(view.installLiveMatch("next"), true);
  assert.equal(view.historySelection, "latest");
  assert.equal(view.isLivePosition, true);
});

test("a takeback that reaches a pinned move resumes following the same mutable game", () => {
  const game = opening();
  const view = new BoardView();
  view.selectMove(game, 1);
  assert.equal(game.playFen("z").kind, "complete");
  view.reconcileLiveHistory(game);
  assert.equal(view.historySelection, "latest");
  assert.equal(game.playFen("l9,4;l9,5").kind, "complete");
  assert.equal(view.displayedGame(game), game);
  assert.equal(view.isLivePosition, true);
});

test("the archive choice survives confirmation and only applies to the selected round", () => {
  const session = createTestSession();
  const view = session.boardView;
  view.installLiveMatch("live");
  showTestArchive(session);
  view.showArchive(required(view.archive), "next");
  const confirmed = { ...required(view.archive), game: opening() };
  view.refreshArchive(confirmed);
  assert.equal(view.archive?.game, confirmed.game);
  assert.equal(view.historySelection, null);
  assert.equal(view.rematchChoiceFor("live"), null);
  assert.equal(view.rematchChoiceFor("next"), "archive");
  showTestArchive(session);
  assert.equal(view.rematchChoiceFor("next"), null);
});

test("choosing which round to follow keeps the current archive, move and flip intact", () => {
  const session = createTestSession();
  const view = session.boardView;
  const game = opening();
  view.installLiveMatch("live");
  showTestArchive(session);
  view.showArchive({ ...required(view.archive), game });
  view.selectMove(game, 1);
  view.flipOrigin = false;
  const selected = view.displayedGame(game);
  assert.equal(view.chooseRematchView("next", "archive"), true);
  assert.equal(view.rematchChoiceFor("next"), "archive");
  assert.equal(view.chooseRematchView("next", "live"), true);
  assert.equal(view.chooseRematchView("next", "live"), false);
  view.refreshArchive({ ...required(view.archive), game: opening() });
  assert.equal(view.rematchChoiceFor("next"), "live");
  assert.equal(view.rematchChoiceFor("later"), null);
  assert.equal(view.displayedGame(game), selected);
  assert.equal(view.historySelection, 1);
  assert.equal(view.flipOrigin, false);
  assert.equal(view.displayedMatchId, "previous");
  view.showLive();
  assert.equal(view.rematchChoiceFor("next"), null);
  assert.equal(view.chooseRematchView("next", "archive"), false);
});

test("a flipped archive reloads a corrected move and follows the end if the move disappears", () => {
  const session = createTestSession();
  const view = session.boardView;
  const live = new Game();
  view.installLiveMatch("live");
  showTestArchive(session);
  const archive = { ...required(view.archive), game: opening() };
  view.showArchive(archive, "next");
  view.flipOrigin = false;
  assert.equal(view.selectMove(live, 1), true);
  const pinned = view.displayedGame(live);
  const corrected = opening(5);
  view.refreshArchive({ ...archive, game: corrected });
  assert.equal(view.historySelection, 1);
  assert.notEqual(view.displayedGame(live), pinned);
  assert.equal(
    view.displayedGame(live)?.toFen(),
    required(corrected.trackingEntries[1]).fen,
  );
  const shortened = new Game();
  view.refreshArchive({ ...archive, game: shortened });
  assert.equal(view.historySelection, "latest");
  assert.equal(view.displayedGame(live), shortened);
  assert.equal(view.flipOrigin, false);
  assert.equal(view.rematchChoiceFor("next"), "archive");
  assert.equal(view.liveMatchId, "live");
});

test("waiting drops both the archive and pinned position and ignores stale history input", () => {
  const session = createTestSession();
  const view = session.boardView;
  const live = opening();
  view.installLiveMatch("next");
  showTestArchive(session);
  view.showArchive({ ...required(view.archive), game: opening(5) });
  view.selectMove(live, 0);
  assert.equal(view.displayedMatchId, "previous");
  assert.equal(view.isScrubbing, true);
  view.showWaiting();
  view.openHistory();
  assert.equal(view.selectMove(live, 0), false);
  assert.equal(view.displayedMatchId, null);
  assert.equal(view.archive, null);
  assert.equal(view.displayedGame(live), null);
  assert.equal(view.historySelection, null);
  assert.equal(view.isLivePosition, false);
  view.showLive();
  assert.equal(view.displayedMatchId, "next");
  assert.equal(view.displayedGame(live), live);
});

test("repainting always reads the selected position and only shows the result of its round", () => {
  const session = createTestSession();
  const view = session.boardView;
  const live = opening();
  const archived = opening(5);
  session.finishRound({ reason: "timer", winner: Color.Black });
  view.installLiveMatch("live");
  showTestArchive(session);
  view.showArchive({ ...required(view.archive), game: archived });
  /** @type {Array<unknown[]>} */
  const events = [];
  const position = createBoardPosition({
    session,
    getGame: () => live,
    location: ({ row, column }) => ({ i: row, j: column, equals: () => false }),
    archiveResult: () => ({
      resignedColor: Color.White,
      winnerByTimerColor: undefined,
    }),
    updateSquareTypes: (game) => events.push(["squares", game]),
    Board: {
      removeItem: (at) => events.push(["remove", at.i, at.j]),
      putItem: (_, at) => events.push(["put", at.i, at.j]),
      setupSquare: (_, at) => events.push(["empty", at.i, at.j]),
      removeItemsNotPresentIn: () => events.push(["prune"]),
      updateScore: (_, __, winner, resigned, timer) =>
        events.push(["result", winner, resigned, timer]),
      hideAllMoveStatuses: () => events.push(["hide"]),
      updateMoveStatuses: () => events.push(["moves"]),
    },
  });
  position.setNewBoard();
  assert.deepEqual(events.slice(0, 3), [
    ["squares", archived],
    ["result", undefined, Color.White, undefined],
    ["hide"],
  ]);
  events.length = 0;
  view.selectMove(live, 1);
  const pinned = required(view.displayedGame(live));
  assert.equal(pinned.toFen(), required(archived.trackingEntries[1]).fen);
  view.installLiveMatch("next");
  view.reconcileLiveHistory(live);
  assert.equal(view.displayedGame(live), pinned);
  position.restoreBoardVariantAfterWaitingAnimation();
  assert.deepEqual(events.splice(0), [["squares", pinned]]);
  position.paintLiveChanges(live.contentPositions());
  assert.equal(events.length, 0);
  position.setNewBoard();
  assert.deepEqual(events.slice(0, 3), [
    ["squares", pinned],
    ["result", undefined, undefined, undefined],
    ["moves"],
  ]);
  events.length = 0;
  position.renderPieces();
  assert.ok(
    events.some(
      ([event, row, column]) => event === "put" && row === 9 && column === 5,
    ),
  );
  events.length = 0;
  view.showWaiting();
  position.setNewBoard();
  position.renderPieces();
  position.refreshSquareTypes();
  position.paintLiveChanges(live.contentPositions());
  assert.equal(events.length, 0);
  position.restoreBoardVariantAfterWaitingAnimation();
  assert.deepEqual(events.splice(0), [["squares", live]]);
  assert.equal(view.displayedGame(live), null);
  assert.equal(view.isLivePosition, false);
  view.showLive();
  view.retainLiveResult(session);
  session.resetRound();
  position.setNewBoard();
  assert.deepEqual(events.slice(0, 3), [
    ["squares", live],
    ["result", undefined, undefined, Color.Black],
    ["hide"],
  ]);
  events.length = 0;
  view.installLiveMatch("replacement");
  position.setNewBoard();
  assert.deepEqual(events.slice(0, 3), [
    ["squares", live],
    ["result", undefined, undefined, undefined],
    ["moves"],
  ]);
});
