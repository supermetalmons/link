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
const { playersForBoard } = await import("../src/game/matchAppearance.ts");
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

/**
 * @typedef {import("../src/game/gameConnectionPort.ts").GameConnectionPort} GameConnectionPort
 * @param {{historical?: boolean, online?: boolean, flipped?: boolean, activeIndex?: number,
 * series?: Pick<GameConnectionPort, "getHostColorForMatch" | "getPlayerColorForMatch" | "getRematchSeriesDescriptor">,
 * loadScores?: GameConnectionPort["loadHistoricalMatchScores"]}} [options]
 */
function harness({
  historical = true,
  online = true,
  flipped = true,
  activeIndex = 2,
  series,
  loadScores = async () => [],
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
    loadScores,
    buildArchivedRound: (pair) => ({
      matchId: pair.matchId,
      pair,
      game: historicalGame,
    }),
    setTimeout: (callback) => {
      const id = ++nextTimeoutId;
      timeouts.set(id, callback);
      return id;
    },
    clearTimeout: (id) => timeouts.delete(id),
  });
  /** @type {Array<[string, ...unknown[]]>} */
  const events = [];
  if (online) session.openInvite(false);
  else session.beginLocalMatch("local");
  session.boardRenderSessionId = 1;
  assert.ok(session.boardView.selectMove(liveGame, 0));
  const earlierGame = required(session.boardView.displayedGame(liveGame));
  session.currentInputs.push({ i: 1, j: 2, equals: () => false });
  const board = {
    playerSideMetadata: { uid: "host" },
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
  /** @typedef {{state(): Pick<typeof session, "boardViewMode" | "currentInputs"> & {flipOrigin: boolean | null; isMoveHistoryPopupOpen: boolean; isLivePosition: boolean; flipped: boolean; displayedGame: MonsRules.Game | null; selection: ReturnType<typeof viewer.getSelection>}; setPlayerSideColor(color: MonsRules.Color): void; flip: typeof import("../src/game/gameController.ts").didToggleMoveHistoryBoardFlip; dismiss: typeof import("../src/game/gameController.ts").didDismissMoveHistoryPopup; selectMove: typeof import("../src/game/gameController.ts").didSelectVerboseTrackingEntity; open: typeof import("../src/game/gameController.ts").didOpenMoveHistoryPopup; orientation(matchId: string, pair: import("@mons/shared/game-sessions").HistoricalMatchPair, playerUid?: string): boolean; navigator: typeof import("../src/game/gameController.ts").getRematchSeriesNavigatorItems; refreshArchive(): void; nextRender(): void}} HistoryApi */
  /** @type {HistoryApi} */
  let api;
  const dependencies = {
    session,
    /** @type {Parameters<typeof createArchiveRefresh>[0]["batchGameControlsUpdates"]} */
    batchGameControlsUpdates: (work) => work(),
    bindDisplayedMatch: (/** @type {string} */ uid) =>
      events.push(["bind", uid]),
    playerSideColor: /** @type {MonsRules.Color} */ (MonsRules.Color.White),
    game: liveGame,
    Board: board,
    rematchViewing: viewer,
    connection: {
      isAwaitingMatchResult: () => false,
      getHostColorForMatch: () => MonsRules.Color.Black,
      getPlayerColorForMatch: () => null,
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
      ...series,
    },
    isCreateInviteRoute: () => true,
    isTransitionInProgress: () => false,
    /** @type {Parameters<typeof createBoardOrientation>[0]["getViewedMatchPlayerColor"]} */
    getViewedMatchPlayerColor: (id, _pair, playerUid) =>
      id === "unlisted" || playerUid === "guest" ? "black" : null,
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
  const oriented = Object.assign(
    dependencies,
    createBoardInput(dependencies),
    createBoardOrientation(dependencies),
  );
  const context = Object.assign(oriented, createArchiveRefresh(oriented));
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
      displayedGame: session.boardView.displayedGame(context.game),
      selection: viewer.getSelection(),
    }),
    setPlayerSideColor: (color) => {
      context.playerSideColor = color;
    },
    flip: history.didToggleMoveHistoryBoardFlip,
    dismiss: history.didDismissMoveHistoryPopup,
    selectMove: createHistorySelection(context).didSelectVerboseTrackingEntity,
    open: history.didOpenMoveHistoryPopup,
    orientation: (id, pair, playerUid = "host") =>
      context.getViewedMatchBoardFlipped(id, pair, playerUid),
    navigator: context.getRematchSeriesNavigatorItems,
    refreshArchive: context.scheduleHistoricalMatchArchiveRefresh,
    nextRender: context.nextBoardRenderSession,
  };
  return {
    ...api,
    setLiveGame: (/** @type {MonsRules.Game} */ game) => {
      context.game = game;
    },
    session,
    boardView: session.boardView,
    viewer,
    board,
    pair,
    get liveGame() {
      return context.game;
    },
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

test("one recovered seat cannot reverse the rest of the navigator", () => {
  const h = harness({ historical: false, flipped: false });
  h.boardView.installLiveMatch("match-2");
  const sides = () => h.navigator().map((item) => item.playerIsWhite);
  assert.deepEqual(sides(), [true, false, true]);
  h.viewer.setScore("match-0", { white: 3, black: 5, hostColor: "white" });
  assert.deepEqual(sides(), [false, false, true]);
  h.boardView.showArchive({
    matchId: "match-0",
    game: h.historicalGame,
    pair: h.pair,
    recoveredHostColor: "white",
  });
  h.board.setBoardFlipped(true);
  assert.deepEqual(sides(), [false, false, true]);
  h.flip();
  assert.deepEqual(sides(), [false, false, true]);
  h.boardView.showLive();
  assert.deepEqual(sides(), [false, false, true]);
});

test("a spectator awaiting live player IDs opens the archive on the seat shown in the navigator", () => {
  const h = harness({ historical: false, flipped: false });
  h.session.admitOnlineBoard("spectator");
  const matchId = "match-1";
  const pair = { ...h.pair, matchId };
  const sides = () => h.navigator().map((item) => item.playerIsWhite);
  assert.equal(h.boardView.livePlayers, null);
  assert.deepEqual(sides(), [true, false, true]);
  h.viewer.setScore(matchId, { white: 3, black: 5, hostColor: "white" });
  const before = sides();
  assert.deepEqual(before, [true, true, true]);
  h.boardView.showArchive({
    matchId,
    pair,
    game: h.historicalGame,
    recoveredHostColor: "white",
  });
  h.nextRender();
  h.board.setBoardFlipped(h.orientation(matchId, pair, ""));
  assert.deepEqual(
    playersForBoard(pair, h.board.isFlipped ? "black" : "white", ""),
    { player: "host", opponent: "guest" },
  );
  assert.deepEqual(sides(), before);
  assert.equal(h.orientation(matchId, pair, "guest"), true);
  h.flip();
  assert.equal(h.board.isFlipped, true);
  assert.deepEqual(sides(), before);
  h.boardView.showLive();
  assert.deepEqual(sides(), before);
});

for (const hostColor of [MonsRules.Color.White, MonsRules.Color.Black]) {
  for (const timing of ["cached", "delayed"]) {
    for (const player of ["host", "guest"]) {
      test(`ending a pending rematch retains the ${player}'s scores with a ${timing} summary and a ${hostColor} host in the restored round`, async () => {
        const guest = player === "guest";
        const playerIsWhite = (hostColor === "white") !== guest;
        let pending = true;
        /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").ReadMatchScoresResponse["scores"]>} */
        const summary = Promise.withResolvers();
        const h = harness({
          historical: false,
          flipped: guest,
          loadScores: () => summary.promise,
          series: {
            getHostColorForMatch: (id) =>
              id === "series1" ? "black" : "white",
            getPlayerColorForMatch: (id, uid) =>
              (id === "series1") !== (uid === "guest") ? "black" : "white",
            getRematchSeriesDescriptor() {
              const active = pending ? 2 : 1;
              return {
                inviteId: "series",
                activeMatchId: `series${active}`,
                activeMatchIndex: active,
                latestApprovedMatchId: "series1",
                hasSeries: true,
                matches: (pending ? [0, 1, 2] : [0, 1]).map((index) => ({
                  matchId: index ? `series${index}` : "series",
                  index,
                  isActiveMatch: index === active,
                  isPendingResponse: index === 2,
                })),
              };
            },
          },
        });
        const scores = () =>
          h
            .navigator()
            .slice(0, 2)
            .map((round) =>
              round.playerIsWhite ? round.whiteScore : round.blackScore,
            );
        h.boardView.installLiveMatch("series2");
        h.boardView.showWaiting();
        h.setPlayerSideColor(guest ? "black" : "white");
        h.viewer.setScore("series", { white: 3, black: 5, hostColor: "white" });
        const preload = h.viewer.prefetchScores(
          "series2",
          ["series1"],
          () => {},
        );
        const row = { matchId: "series1", white: 3, black: 5, hostColor };
        const expected = [guest ? 5 : 3, playerIsWhite ? 3 : 5];
        if (timing === "cached") {
          summary.resolve([row]);
          await preload;
          assert.deepEqual(scores(), expected);
        }

        pending = false;
        const { hostMatch, guestMatch } = canonicalScoreMatchPair({
          hostColor,
        });
        const winning = hostColor === "black" ? hostMatch : guestMatch;
        h.setLiveGame(required(MonsRules.Game.fromFen(winning.fen)));
        h.setPlayerSideColor(playerIsWhite ? "white" : "black");
        h.board.setBoardFlipped(!playerIsWhite);
        h.boardView.installLiveMatch("series1", {
          player,
          opponent: guest ? "host" : "guest",
        });
        h.boardView.showLive();
        assert.deepEqual(scores(), expected);
        if (timing === "delayed") {
          summary.resolve([row]);
          await preload;
          assert.deepEqual(scores(), expected);
        }
        h.open();
        h.flip();
        assert.equal(h.board.isFlipped, playerIsWhite);
        assert.deepEqual(scores(), expected);

        if (playerIsWhite) {
          h.session.admitOnlineBoard("spectator");
          const pair = {
            ...h.pair,
            ...canonicalScoreMatchPair(),
            matchId: "series",
          };
          h.boardView.showArchive({
            matchId: pair.matchId,
            pair,
            game: required(MonsRules.Game.fromFen(pair.guestMatch.fen)),
            recoveredHostColor: "white",
          });
          h.nextRender();
          h.board.setBoardFlipped(h.orientation(pair.matchId, pair, ""));
          assert.equal(h.board.isFlipped, guest);
          assert.equal(
            playersForBoard(pair, guest ? "black" : "white", "")?.player,
            player,
          );
          assert.deepEqual(scores(), expected);
          h.flip();
          assert.deepEqual(scores(), expected);
        }
      });
    }
  }
}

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
  h.session.admitOnlineBoard("spectator");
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

test("a late summary corrects the open provisional round without flipping the rest of the series", async () => {
  const matchId = "match-1";
  const h = harness({
    flipped: false,
    loadScores: async () => [
      { matchId, white: 3, black: 5, hostColor: "black" },
    ],
  });
  const pair = { ...h.pair, matchId };
  h.viewer.seedProvisional(matchId, pair, h.historicalGame.scores);
  h.boardView.showArchive({
    matchId,
    pair,
    game: h.historicalGame,
    recoveredHostColor: "white",
  });
  const [first, before, last] = h.navigator();
  assert.equal(before?.playerIsWhite, true);
  await h.viewer.prefetchScores("match-2", [matchId], () => {});
  const [a, selected, b] = h.navigator();
  assert.equal(selected?.whiteScore, 3);
  assert.equal(selected?.blackScore, 5);
  assert.equal(selected?.playerIsWhite, false);
  assert.deepEqual([a, b], [first, last]);
});

test("archival appearance refresh preserves the selected and scrubbed gameplay models", async () => {
  const h = harness();
  h.viewer.seedProvisional(h.pair.matchId, h.pair, h.historicalGame.scores);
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
