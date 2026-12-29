import { canonicalMatch, required } from "./fixtures/canonicalData.mjs";
import { canonicalScoreMatchPair } from "./fixtures/completedMatchPair.mjs";
import { createTestSession } from "./fixtures/gameSession.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import * as MonsRules from "mons-rules";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import { createRematchViewingHarness } from "./fixtures/rematchViewingHarness.mjs";

registerTypeScriptTestHooks();

const { createBoardInput, createBoardOrientation } =
  await import("../src/game/boardOrientation.ts");
const { createArchiveRefresh } =
  await import("../src/game/rematchNavigation.ts");
const { createHistorySelection, createMoveHistoryViewing } =
  await import("../src/game/moveHistoryViewing.ts");

function gameWithMoves() {
  const game = new MonsRules.Game();
  for (const move of ["l10,5;l9,4", "l9,4;l8,5"]) {
    assert.equal(game.playFen(move).kind, "complete");
  }
  return game;
}

function harness({
  historical = true,
  online = true,
  flipped = true,
  activeIndex = 2,
} = {}) {
  const liveGame = gameWithMoves();
  const historicalGame = gameWithMoves();
  const session = createTestSession();
  /** @type {import("@mons/shared/game-sessions").HistoricalMatchPair} */
  const pair = {
    matchId: "match-0",
    hostPlayerId: "host",
    guestPlayerId: "guest",
    hostMatch: canonicalMatch({
      color: "white",
      emojiId: 1,
      aura: "none",
      fen: historicalGame.toFen(),
    }),
    guestMatch: canonicalMatch({
      color: "black",
      emojiId: 2,
      aura: "none",
      fen: historicalGame.toFen(),
    }),
  };
  /**
   * @type {import("@mons/shared/game-sessions").HistoricalMatchPair | PromiseLike<import("@mons/shared/game-sessions").HistoricalMatchPair | null> | null}
   */
  let archivedPair = null;
  let nextTimeoutId = 0;
  /** @type {Map<number, () => void>} */
  const timeouts = new Map();
  const viewer = createRematchViewingHarness({
    boardView: session.boardView,
    selection: historical
      ? { matchId: pair.matchId, pair, game: historicalGame }
      : null,
    loadMatchPair: async () => archivedPair,
    buildHistoricalGame: () => historicalGame,
    setTimeout: (callback) => {
      const id = ++nextTimeoutId;
      timeouts.set(id, callback);
      return id;
    },
    clearTimeout: (id) => timeouts.delete(id),
  });
  /** @type {Array<[string, ...unknown[]]>} */
  const events = [];
  session.transition({ mode: online ? "onlinePlayer" : "local" });
  session.boardRenderSessionId = 1;
  assert.ok(session.boardView.selectMove(liveGame, 0));
  const earlierGame = required(session.boardView.displayedGame(liveGame));
  session.currentInputs.push({ i: 1, j: 2, equals: () => false });
  const board = {
    isFlipped: flipped,
    metadataSwapped: false,
    /**
     * @param {boolean} value
     */
    setBoardFlipped(value) {
      board.isFlipped = value;
      events.push(["flip", value]);
    },
    /**
     * @param {boolean} value
     */
    setBoardMetadataDisplaySwapped(value) {
      board.metadataSwapped = value;
      events.push(["metadata", value]);
    },
    removeHighlights: () => events.push(["clearHighlights"]),
    hideItemSelectionOrConfirmationOverlay: () =>
      events.push(["clearSelection"]),
  };
  /** @typedef {{state(): Pick<typeof session, "boardViewMode" | "currentInputs"> & {flipOrigin: boolean | null; isMoveHistoryPopupOpen: boolean; isLivePosition: boolean; flipped: boolean; displayedGame: MonsRules.Game | null; selection: ReturnType<typeof viewer.getSelection>}; setPlayerSideColor(color: MonsRules.Color): void; flip: typeof import("../src/game/gameController.ts").didToggleMoveHistoryBoardFlip; dismiss: typeof import("../src/game/gameController.ts").didDismissMoveHistoryPopup; selectMove: typeof import("../src/game/gameController.ts").didSelectVerboseTrackingEntity; open: typeof import("../src/game/gameController.ts").didOpenMoveHistoryPopup; orientation(matchId: string, pair: import("@mons/shared/game-sessions").HistoricalMatchPair): boolean; navigator: typeof import("../src/game/gameController.ts").getRematchSeriesNavigatorItems; refreshArchive(): void; nextRender(): void}} HistoryApi */
  /** @type {HistoryApi} */
  let api;
  const dependencies = {
    session,
    playerSideColor: /** @type {MonsRules.Color} */ (MonsRules.Color.White),
    game: liveGame,
    Board: board,
    rematchViewing: viewer,
    connection: {
      isAwaitingMatchResult: () => false,
      getRematchSeriesDescriptor: () => ({
        inviteId: "match-",
        activeMatchId: `match-${activeIndex}`,
        activeMatchIndex: activeIndex,
        latestApprovedMatchId: "match-2",
        hasSeries: true,
        matches: [0, 1, 2].map((index) => ({
          matchId: `match-${index}`,
          index,
          isActiveMatch: index === activeIndex,
          isPendingResponse: false,
        })),
      }),
    },
    isCreateInviteRoute: () => true,
    isTransitionInProgress: () => false,
    getViewedMatchPlayerColor: (/** @type {string} */ id) =>
      id === "unlisted" ? /** @type {const} */ ("black") : null,
    setNewBoard: () => events.push(["board", api.state().displayedGame]),
    applyWagerState: () =>
      events.push(["wager", session.boardView.historySelection]),
    triggerMoveHistoryPopupReload: () => events.push(["reload"]),
    syncInviteBotIntoLocalGameButton: () => events.push(["inviteBot"]),
    updateBoardMoveStatuses: (/** @type {unknown[]} */ ...args) =>
      events.push(["statuses", ...args]),
    refreshDisplayedMatchPresentation: () =>
      events.push(["appearance", required(viewer.getSelection()).pair]),
  };
  const context = Object.assign(
    dependencies,
    createBoardInput(dependencies),
    createBoardOrientation(dependencies),
    createArchiveRefresh(dependencies),
  );
  session.bindControls({
    getCurrentSessionId: () => 1,
    isAwaitingMatchResult: () => false,
    isSeriesEnded: () => false,
    updateGameControlsContext: () =>
      events.push(["undo", context.canHandleUndo()]),
  });
  events.length = 0;
  const history = createMoveHistoryViewing(context);
  api = {
    state: () => ({
      boardViewMode: session.boardViewMode,
      currentInputs: session.currentInputs,
      isLivePosition: session.boardView.isLivePosition,
      flipped: session.boardView.flipOrigin !== null,
      flipOrigin: session.boardView.flipOrigin,
      isMoveHistoryPopupOpen: session.boardView.historyOpen,
      displayedGame: session.boardView.displayedGame(liveGame),
      selection: viewer.getSelection(),
    }),
    setPlayerSideColor: (color) => {
      context.playerSideColor = color;
    },
    flip: history.didToggleMoveHistoryBoardFlip,
    dismiss: history.didDismissMoveHistoryPopup,
    selectMove: createHistorySelection(context).didSelectVerboseTrackingEntity,
    open: history.didOpenMoveHistoryPopup,
    orientation: (id, pair) =>
      context.getViewedMatchBoardFlipped(id, pair, "host"),
    navigator: context.getRematchSeriesNavigatorItems,
    refreshArchive: context.scheduleHistoricalMatchArchiveRefresh,
    nextRender: context.nextBoardRenderSession,
  };
  return {
    ...api,
    session,
    boardView: session.boardView,
    viewer,
    board,
    pair,
    liveGame,
    historicalGame,
    earlierGame,
    events,
    archive: (/** @type {typeof archivedPair} */ value) => {
      archivedPair = value;
    },
    runArchive: async () => {
      const [id, callback] = required(timeouts.entries().next().value);
      timeouts.delete(id);
      callback();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test("dismissing historical move history restores the selected complete game and retains its view", () => {
  const h = harness();
  h.dismiss();
  const state = h.state();
  assert.equal(state.boardViewMode, "historicalView");
  assert.equal(required(state.selection).game, h.historicalGame);
  assert.equal(state.displayedGame, h.historicalGame);
  assert.equal(state.isLivePosition, false);
  assert.equal(state.isMoveHistoryPopupOpen, false);
  assert.deepEqual(state.currentInputs, []);
  assert.equal(h.board.isFlipped, true);
  assert.deepEqual(
    h.events.map(([name]) => name),
    [
      "clearHighlights",
      "clearSelection",
      "board",
      "undo",
      "wager",
      "inviteBot",
    ],
  );
  assert.equal(required(h.events[2])[1], h.historicalGame);
});

test("dismissing live flashback restores live orientation and board without entering historical view", () => {
  const h = harness({ historical: false });
  h.dismiss();
  assert.equal(h.state().boardViewMode, "activeLive");
  assert.equal(h.state().selection, null);
  assert.equal(h.state().isLivePosition, true);
  assert.equal(h.board.isFlipped, false);
  assert.deepEqual(
    h.events.map(([name]) => name),
    ["flip", "board", "undo", "wager", "inviteBot"],
  );
  assert.equal(required(h.events[1])[1], h.liveGame);
  assert.deepEqual(h.events[2], ["undo", true]);
});

test("selecting the latest live position restores Undo after another tab takes back a move", () => {
  const h = harness({ historical: false });
  assert.equal(h.liveGame.playFen("z").kind, "complete");
  h.selectMove(h.liveGame.trackingEntries.length - 1);
  assert.equal(h.state().isLivePosition, true);
  assert.deepEqual(
    h.events.find(([name]) => name === "undo"),
    ["undo", true],
  );
});

test("flip toggles restore the original orientation and metadata while retaining a scrubbed game", () => {
  const h = harness();
  h.flip();
  assert.equal(h.board.isFlipped, false);
  assert.equal(h.board.metadataSwapped, true);
  assert.equal(required(h.state().selection).game, h.historicalGame);
  assert.equal(h.state().displayedGame, h.earlierGame);
  assert.deepEqual(
    h.events.map(([name]) => name),
    ["metadata", "flip", "board", "wager", "reload"],
  );
  assert.deepEqual(h.events[3], ["wager", 0]);
  h.events.length = 0;
  h.flip();
  assert.equal(h.board.isFlipped, true);
  assert.equal(h.board.metadataSwapped, false);
  assert.equal(h.state().flipped, false);
  assert.deepEqual(
    h.events.map(([name]) => name),
    ["metadata", "flip", "board", "wager", "reload"],
  );
});

test("a new board render clears flip override metadata before subsequent view orientation", () => {
  const h = harness();
  h.flip();
  h.nextRender();
  assert.equal(h.state().flipped, false);
  assert.equal(h.state().flipOrigin, null);
  assert.equal(h.board.metadataSwapped, false);
  assert.equal(h.orientation("match-0", h.pair), false);
  assert.equal(h.orientation("match-1", h.pair), true);
});

test("online rematch orientation and navigator side alternate by match index", () => {
  const h = harness();
  assert.equal(h.orientation("match-0", h.pair), false);
  assert.equal(h.orientation("match-1", h.pair), true);
  assert.equal(h.orientation("unlisted", h.pair), true);
  assert.deepEqual(
    h.navigator().map((item) => item.playerIsWhite),
    [true, false, true],
  );
  h.setPlayerSideColor(MonsRules.Color.Black);
  assert.equal(h.orientation("match-0", h.pair), true);
  assert.equal(h.orientation("match-1", h.pair), false);
  assert.deepEqual(
    h.navigator().map((item) => item.playerIsWhite),
    [false, true, false],
  );
});

test("the series shows scores and sides relative to the installed board during rematch approval", () => {
  const h = harness({ historical: false });
  h.viewer.setScore("match-2", { white: 2, black: 3 });
  const loading = required(h.navigator()[2]);
  assert.equal(loading.isSelected, true);
  assert.equal(loading.whiteScore, null);
  assert.equal(loading.blackScore, null);
  h.boardView.installLiveMatch("match-1");
  const rounds = h.navigator();
  assert.deepEqual(
    rounds.map((item) => item.isSelected),
    [false, true, false],
  );
  assert.deepEqual(
    rounds.map((item) => item.playerIsWhite),
    [false, true, false],
  );
  assert.equal(h.orientation("match-0", h.pair), true);
  assert.equal(required(rounds[1]).whiteScore, h.liveGame.scores.white);
  assert.equal(required(rounds[2]).whiteScore, null);
  assert.equal(required(rounds[2]).blackScore, null);
  h.boardView.installLiveMatch("match-2");
  h.setPlayerSideColor(MonsRules.Color.Black);
  assert.equal(h.orientation("match-0", h.pair), true);
  const active = required(h.navigator()[2]);
  assert.equal(active.isSelected, true);
  assert.equal(active.whiteScore, h.liveGame.scores.white);
  assert.equal(active.blackScore, h.liveGame.scores.black);
});

test("the navigator uses the final score as soon as the next round is approved, before the connection switches", () => {
  const h = harness({ activeIndex: 1 });
  h.boardView.installLiveMatch("match-1");
  h.viewer.setScore("match-1", { white: 3, black: 5 });
  h.viewer.setScore("match-2", { white: 1, black: 2 });
  const rounds = h.navigator();
  assert.equal(required(rounds[1]).whiteScore, 3);
  assert.equal(required(rounds[1]).blackScore, 5);
  assert.equal(required(rounds[2]).whiteScore, null);
  assert.equal(required(rounds[2]).blackScore, null);
});

test("the navigator keeps a missed final score across archive switches while a rematch loads", () => {
  const h = harness({ historical: false });
  h.session.transition({ mode: "spectator" });
  const matchId = "match-1";
  h.boardView.installLiveMatch(matchId);
  const pair = { ...h.pair, ...canonicalScoreMatchPair(), matchId };
  const game = required(MonsRules.Game.fromFen(pair.guestMatch.fen));
  h.boardView.showArchive({ matchId, game, pair });
  const rounds = h.navigator();
  assert.equal(required(rounds[1]).isSelected, true);
  assert.equal(required(rounds[1]).whiteScore, 3);
  assert.equal(required(rounds[1]).blackScore, 5);
  assert.equal(required(rounds[2]).whiteScore, null);
  assert.equal(required(rounds[2]).blackScore, null);
  h.viewer.setScore(matchId, game.scores);
  h.boardView.showArchive({
    matchId: h.pair.matchId,
    game: h.historicalGame,
    pair: h.pair,
  });
  const previous = required(h.navigator()[1]);
  assert.equal(previous.isSelected, false);
  assert.equal(previous.whiteScore, 3);
  assert.equal(previous.blackScore, 5);
  h.boardView.installLiveMatch("match-2");
  assert.equal(required(h.navigator()[1]).whiteScore, 3);
  assert.equal(required(h.navigator()[1]).blackScore, 5);
});

test("local historical orientation uses its saved base side while the navigator alternates sides", () => {
  const h = harness({ online: false });
  h.viewer.advanceLocalSeries({
    gameVariant: h.historicalGame.variant,
    gameModel: h.historicalGame,
    boardFlipped: true,
    resignedColor: null,
  });
  assert.equal(h.orientation("local-1", h.pair), true);
  assert.deepEqual(
    h.navigator().map((item) => item.playerIsWhite),
    [false, true],
  );
  h.flip();
  assert.equal(h.orientation("local-1", h.pair), true);
});

test("archival appearance refresh preserves the selected and scrubbed gameplay models", async () => {
  const h = harness();
  h.viewer.seedProvisional(h.pair);
  h.refreshArchive();
  h.selectMove(0);
  const scrubbed = h.state().displayedGame;
  h.events.length = 0;
  h.archive({
    ...h.pair,
    hostMatch: {
      ...required(h.pair.hostMatch),
      emojiId: 7,
      aura: "rainbow",
      fen: "new-fen",
    },
  });
  await h.runArchive();
  assert.equal(h.state().displayedGame, scrubbed);
  assert.equal(required(h.state().selection).game, h.historicalGame);
  assert.equal(
    required(required(h.state().selection).pair.hostMatch).fen,
    required(h.pair.hostMatch).fen,
  );
  assert.equal(
    required(required(h.state().selection).pair.hostMatch).emojiId,
    7,
  );
  assert.deepEqual(
    h.events.map(([name]) => name),
    ["appearance", "reload"],
  );
});

test("dismissing live history cancels an outstanding archive selection", async () => {
  const h = harness({ historical: false });
  const request = h.viewer.beginSelection(() => true);
  h.archive(h.pair);
  const loading = h.viewer.loadSelection(request, h.pair.matchId, {
    online: true,
    localPlayerUid: "host",
  });
  h.dismiss();
  assert.equal(await loading, null);
  assert.equal(h.state().isLivePosition, true);
  assert.equal(h.state().displayedGame, h.liveGame);
});
