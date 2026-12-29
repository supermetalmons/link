import { required, canonicalMatch } from "./fixtures/canonicalData.mjs";
import { createTestSession } from "./fixtures/gameSession.mjs";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";
import * as MonsRules from "mons-rules";
import { createGameVariantHelpers } from "@mons/shared/game-variants";
import { createMatchTimerHarness } from "./fixtures/matchTimerHarness.mjs";
import { createRematchViewingHarness } from "./fixtures/rematchViewingHarness.mjs";

registerTypeScriptTestHooks();

const { createGameControlsStore } =
  await import("../src/game/gameControlsStore.ts");
const { createRemoteMoveSyncController } =
  await import("../src/game/remoteMoveSyncController.ts");

const variants = createGameVariantHelpers(MonsRules);
const randomVariant = required(
  variants
    .getAllGameVariantNames()
    .find((variant) => variant !== variants.legacyDefaultGameVariant),
);
assert.ok(randomVariant);

const { createGameModelController } =
  await import("../src/game/gameplaySession.ts");
const { createBoardInput, createBoardOrientation } =
  await import("../src/game/boardOrientation.ts");
const { createLiveBoardView } =
  await import("../src/game/boardViewController.ts");
const { createLocalMatch, createRematchAction } =
  await import("../src/game/localMatchController.ts");

function harness({ bot = false, reconnecting = false } = {}) {
  const originalGame = variants.createGameModelForStoredVariant(randomVariant);
  const session = createTestSession();
  session.transition({
    mode: bot ? "bot" : "local",
    phase: "playing",
    isGameOver: true,
    isWaitingForRematchResponse: true,
  });
  session.isReconnect = true;
  session.didConnect = !reconnecting;
  session.isWaitingForInviteToGetAccepted = true;
  session.resignedColor = MonsRules.Color.White;
  session.winnerByTimerColor = MonsRules.Color.Black;
  session.isInviteBotIntoLocalGameUnavailable = !bot;
  session.didMakeFirstLocalPlayerMoveOnLocalBoard = true;
  session.currentInputs.push({ i: 1, j: 2, equals: () => false });
  session.botScoreReactionPlayedTurns.add(1);
  session.boardRenderSessionId = 4;
  session.boardView.flipOrigin = false;
  session.lastBotMoveTimestamp = 1234;
  const initial = {
    game: originalGame,
    currentGameVariant: randomVariant,
    playerSideColor: bot ? MonsRules.Color.Black : MonsRules.Color.White,
    botPlayerColor: MonsRules.Color.White,
  };
  const controlsStore = createGameControlsStore({
    duration: 60,
    progress: 15,
    startedAt: { wallMs: 1000, monotonicMs: 1000 },
  });
  /**
   * @type {import("../src/game/gameControlsModel.ts").GameControlsSnapshot[]}
   */
  const observedSnapshots = [];
  /** @typedef {Record<string, boolean | string | null | undefined>} UiState */
  /** @type {UiState} */
  const ui = {};
  const sessionSnapshot = () => ({
    boardViewMode: session.boardViewMode,
    boardRenderSessionId: session.boardRenderSessionId,
    isGameOver: session.isGameOver,
    isGameWithBot: session.isGameWithBot,
    isWaitingForRematchResponse: session.isWaitingForRematchResponse,
    isWaitingForInviteToGetAccepted: session.isWaitingForInviteToGetAccepted,
    isReconnect: session.isReconnect,
    didConnect: session.didConnect,
    didStartLocalGame: session.didStartLocalGame,
    isLivePosition: session.boardView.isLivePosition,
    flipOrigin: session.boardView.flipOrigin,
    currentInputs: session.currentInputs,
    resignedColor: session.resignedColor,
    winnerByTimerColor: session.winnerByTimerColor,
    lastBotMoveTimestamp: session.lastBotMoveTimestamp,
    isInviteBotIntoLocalGameUnavailable:
      session.isInviteBotIntoLocalGameUnavailable,
    didMakeFirstLocalPlayerMoveOnLocalBoard:
      session.didMakeFirstLocalPlayerMoveOnLocalBoard,
    botScoreReactionPlayedTurnCount: session.botScoreReactionPlayedTurns.size,
  });
  /** @typedef {typeof initial & ReturnType<typeof sessionSnapshot> & {whiteProcessedMovesCount: number, blackProcessedMovesCount: number, remoteMovesInitialized: boolean, hasPendingRemoteMoves: boolean, selection: ReturnType<ReturnType<typeof createRematchViewingHarness>["getSelection"]>, localSeries: ReturnType<ReturnType<typeof createRematchViewingHarness>["getLocalSeriesDescriptor"]>}} LocalState */
  /** @typedef {LocalState & {timerMatchId: string | null, ui: UiState, renderCount: number, snapshot: ReturnType<typeof controlsStore.getSnapshot>, notifications: number}} Capture */
  /** @type {Capture[]} */
  const renders = [];
  /** @type {Capture[]} */
  const automoves = [];
  /**
   * @type {string[]}
   */
  const seeds = [];
  const rematchViewing = createRematchViewingHarness({
    boardView: session.boardView,
    selection: {
      matchId: "older-match",
      pair: {
        matchId: "older-match",
        hostPlayerId: "host",
        guestPlayerId: "guest",
        hostMatch: null,
        guestMatch: null,
      },
      game: originalGame,
    },
  });
  rematchViewing.ensureLocalSeries();
  /** @type {{state: () => LocalState, startBot: () => void, rematch: () => boolean} | undefined} */
  let api;
  const remoteMoveSync = createRemoteMoveSyncController({
    getGame: () => api?.state().game ?? initial.game,
    getActiveMatchId: () => "previous-match",
    createSessionGuard: () => () => true,
    isGameOver: () => session.isGameOver,
    onReplayOutput: () => assert.fail("unexpected replay during local startup"),
  });
  remoteMoveSync.setProcessedCounts(8, 7);
  remoteMoveSync.remember(
    canonicalMatch({
      color: "white",
      flatMovesString: Array(9).fill("old").join("-"),
    }),
    "previous-match",
  );
  Reflect.apply(remoteMoveSync.verifyHistory, remoteMoveSync, [
    { historyVerified: false },
    "previous-match",
    "old-white",
    "white",
  ]);
  const timerHarness = createMatchTimerHarness({
    activeMatchId: null,
    isOnlineGame: session.isOnlineGame,
  });
  timerHarness.controller.setStash("previous-match", "white", {
    state: "running",
    turnNumber: 1,
    deadlineAtMs: 100,
  });
  timerHarness.controller.setStash("previous-match", "black", {
    state: "running",
    turnNumber: 2,
    deadlineAtMs: 200,
  });
  /** @returns {Capture} */
  const capture = () => ({
    ...required(api).state(),
    timerMatchId: timerHarness.controller.getMatchId(),
    ui: { ...ui },
    renderCount: renders.length,
    snapshot: controlsStore.getSnapshot(),
    notifications: observedSnapshots.length,
  });
  const noop = () => {};
  /** @type {Capture[]} */
  const historyReloads = [];
  const dependencies = {
    remoteMoveSync,
    rematchViewing,
    matchTimers: timerHarness.controller,
    batchGameControlsUpdates: controlsStore.batchUpdates,
    ...initial,
    session,
    isTransitionInProgress: () => false,
    getViewedMatchPlayerColor: () => null,
    boardViewDebugLogsEnabled: false,
    isPlayerSideTurn() {
      return this.game.activeColor === this.playerSideColor;
    },
    refreshDisplayedMatchPresentation: noop,
    applyWagerState: noop,
    markKnownWagerInitialStateReceived: noop,
    canEndOnlineMatch: () => false,
    getNextProblem: () => null,
    showNextProblem: noop,
    transitionToHome: noop,
    ...variants,
    buildRandomGameSeed: () => {
      seeds.push("random");
      return variants.buildGameSeedForStoredVariant(randomVariant);
    },
    buildGameSeedForStoredVariant: (
      /** @type {Parameters<typeof variants.buildGameSeedForStoredVariant>[0]} */ variant,
    ) => {
      assert.ok(typeof variant === "string");
      seeds.push(variant);
      return variants.buildGameSeedForStoredVariant(variant);
    },
    isCreateInviteRoute: () => true,
    Board: {
      isFlipped: false,
      setBoardMetadataDisplaySwapped: (/** @type {boolean} */ value) =>
        (ui.metadataSwapped = value),
      setBoardFlipped: (/** @type {boolean} */ value) => (ui.flipped = value),
      removeHighlights: () => (ui.highlights = false),
      hideItemSelectionOrConfirmationOverlay: () => (ui.selection = false),
      showOpponentAsBotPlayer: () => (ui.opponentIsBot = true),
      resetForNewGame: () => (ui.reset = true),
    },
    connection: {
      getHostColorForMatch: () => null,
      getPlayerColorForMatch: () => null,
      getRematchSeriesDescriptor: () => null,
      isAwaitingMatchResult: () => false,
      sendRematchProposal: () => false,
    },
    bindDisplayedMatch: () =>
      (ui.wagerMatch = session.boardView.displayedMatchId),
    applyBoardUiForCurrentView: noop,
    setNewBoard: () => renders.push(capture()),
    syncInviteBotIntoLocalGameButton: () => (ui.inviteBotSynchronized = true),
    triggerMoveHistoryPopupReload: () => historyReloads.push(capture()),
    dismissNotificationBannerIfNeeded: noop,
    automove: () => automoves.push(capture()),
  };
  const context = Object.assign(
    dependencies,
    createGameModelController(dependencies),
  );
  const orientation = createBoardOrientation(context);
  session.bindControls({
    getCurrentSessionId: () => 1,
    isAwaitingMatchResult: () => false,
    isSeriesEnded: () => false,
    updateGameControlsContext(controls, facts) {
      controlsStore.publishSession(controls, {
        ...facts,
        isPlayerSideTurn: context.isPlayerSideTurn(),
        canUndo: orientation.canHandleUndo(),
      });
    },
  });
  controlsStore.subscribe(() =>
    observedSnapshots.push(controlsStore.getSnapshot()),
  );
  const view = Object.assign(context, createBoardInput(context), {
    activeBoardShouldBeFlipped: orientation.activeBoardShouldBeFlipped,
    baseBoardShouldBeFlipped: orientation.baseBoardShouldBeFlipped,
    canTrackLocalRematchSeries: orientation.canTrackLocalRematchSeries,
    ensureLocalRematchSeriesInitialized:
      orientation.ensureLocalRematchSeriesInitialized,
  });
  const live = Object.assign(view, createLiveBoardView(view));
  const local = Object.assign(live, createLocalMatch(live));
  api = {
    state: () => ({
      ...sessionSnapshot(),
      game: local.game,
      currentGameVariant: local.currentGameVariant,
      playerSideColor: local.playerSideColor,
      botPlayerColor: local.botPlayerColor,
      whiteProcessedMovesCount: remoteMoveSync.getProcessedCount("white"),
      blackProcessedMovesCount: remoteMoveSync.getProcessedCount("black"),
      remoteMovesInitialized: remoteMoveSync.hasInitializedBothSides(),
      hasPendingRemoteMoves: remoteMoveSync.hasPendingMoves(),
      selection: rematchViewing.getSelection(),
      localSeries: rematchViewing.getLocalSeriesDescriptor(),
    }),
    startBot: local.didClickStartBotGameButton,
    rematch: createRematchAction(local).didConfirmRematchProposal,
  };
  return {
    ...required(api),
    session,
    state: () => ({
      ...required(api).state(),
      timerMatchId: timerHarness.controller.getMatchId(),
    }),
    controlsStore,
    observedSnapshots,
    originalGame,
    ui,
    renders,
    historyReloads,
    automoves,
    seeds,
    rematchViewing,
    assertVerificationReset: () => {
      Reflect.apply(remoteMoveSync.verifyHistory, remoteMoveSync, [
        {
          historyVerified: false,
          verifyHistory: () =>
            assert.fail("previous match verification was retained"),
        },
        "previous-match",
        "new-black",
        "black",
      ]);
    },
  };
}

/** @param {ReturnType<ReturnType<typeof harness>["state"]>} state @param {boolean} bot */
function assertFreshMatch(state, bot) {
  for (const name of /** @type {const} */ ([
    "isGameOver",
    "isReconnect",
    "didConnect",
    "isWaitingForInviteToGetAccepted",
    "isWaitingForRematchResponse",
    "didMakeFirstLocalPlayerMoveOnLocalBoard",
    "remoteMovesInitialized",
    "hasPendingRemoteMoves",
  ]))
    assert.equal(state[name], false, name);
  assert.equal(state.timerMatchId, null);
  assert.equal(state.flipOrigin, null);
  assert.equal(state.resignedColor, undefined);
  assert.equal(state.winnerByTimerColor, undefined);
  assert.equal(state.whiteProcessedMovesCount, 0);
  assert.equal(state.blackProcessedMovesCount, 0);
  assert.equal(state.botScoreReactionPlayedTurnCount, 0);
  assert.deepEqual(state.currentInputs, []);
  assert.equal(state.didStartLocalGame, true);
  assert.equal(state.selection, null);
  assert.equal(state.isLivePosition, true);
  assert.equal(state.isGameWithBot, bot);
  assert.equal(state.isInviteBotIntoLocalGameUnavailable, bot);
  assert.equal(state.boardViewMode, "activeLive");
  assert.equal(state.boardRenderSessionId, 5);
}

/** @param {import("../src/game/gameControlsModel.ts").GameControlsSnapshot} snapshot @param {boolean} bot @param {boolean} automoveEnabled */
function assertPlayableControls(
  { context, presentation },
  bot,
  automoveEnabled,
) {
  assert.equal(context.boardViewMode, "activeLive");
  assert.equal(context.isGameOver, false);
  assert.equal(context.isGameWithBot, bot);
  assert.equal(context.isWaitingForRematchResponse, false);
  assert.equal(presentation.homeVisible, true);
  assert.equal(presentation.navigationDimmed, true);
  assert.equal(presentation.appearanceDimmed, true);
  assert.equal(presentation.navigationPhase, "playing");
  assert.equal(presentation.inviteLinkVisible, false);
  assert.equal(presentation.automatch, "hidden");
  assert.equal(presentation.botGameVisible, false);
  assert.equal(presentation.voiceReactionVisible, bot);
  assert.equal(presentation.moveHistoryVisible, true);
  assert.equal(presentation.endMatchVisible, false);
  assert.equal(presentation.endMatchConfirmed, false);
  assert.equal(presentation.waitingText, "");
  assert.equal(presentation.watchOnlyVisible, false);
  assert.equal(presentation.replayPuzzleVisible, false);
  const { gameControls } = presentation;
  assert.deepEqual(gameControls.undo, { visible: true, enabled: false });
  assert.equal(gameControls.automove.visible, true);
  assert.equal(gameControls.automove.enabled, automoveEnabled);
  assert.equal(gameControls.resignVisible, true);
  assert.equal(gameControls.primaryAction, "none");
  assert.equal(gameControls.timer.mode, "hidden");
  assert.equal(gameControls.confirmation, "none");
}

/** @param {ReturnType<typeof harness>} h @param {MonsRules.Color | null} botColor */
function assertInitialRender(h, botColor) {
  const snapshot = h.controlsStore.getSnapshot();
  assert.deepEqual(h.observedSnapshots, [snapshot]);
  const bot = botColor !== null;
  const automoveEnabled = h.state().game.activeColor !== botColor;
  assertPlayableControls(snapshot, bot, automoveEnabled);
  assert.equal(h.renders.length, 1);
  const render = required(h.renders[0]);
  assert.equal(render.notifications, 0);
  assertPlayableControls(render.snapshot, bot, automoveEnabled);
  return render;
}

test("local rematch clears historical and terminal state while preserving history and alternating sides", () => {
  const h = harness();
  h.rematch();
  h.assertVerificationReset();
  const render = assertInitialRender(h, null);
  const state = h.state();
  assertFreshMatch(state, false);
  assertFreshMatch(render, false);
  assert.notEqual(state.game, h.originalGame);
  assert.deepEqual(h.seeds, [variants.legacyDefaultGameVariant]);
  assert.equal(state.game.variant, variants.legacyDefaultGameVariant);
  assert.equal(state.playerSideColor, MonsRules.Color.Black);
  assert.equal(h.ui.flipped, true);
  assert.deepEqual(
    required(state.localSeries).matches.map((match) => match.matchId),
    ["local-1", "local-11"],
  );
  assert.equal(required(state.localSeries).inviteId, "local-1");
  assert.equal(required(state.localSeries).activeMatchId, "local-11");
  const previous = required(h.rematchViewing.getLocalSnapshot("local-1"));
  assert.equal(previous.gameModel, h.originalGame);
  assert.equal(previous.fen, h.originalGame.toFen());
  assert.equal(previous.resignedColor, "white");
  assert.equal(previous.boardFlipped, false);
  assert.ok(h.rematchViewing.getScore("local-1"));
  assert.equal(h.automoves.length, 0);
});

test("white bot start opens with one automove only after the new model, colors and controls are ready", () => {
  const h = harness();
  h.startBot();
  h.assertVerificationReset();
  const render = assertInitialRender(h, MonsRules.Color.White);
  assert.equal(h.automoves.length, 1);
  const started = required(h.automoves[0]);
  assert.equal(started.notifications, 0);
  assert.equal(started.snapshot, h.controlsStore.getSnapshot());
  assertFreshMatch(started, true);
  assert.notEqual(started.game, h.originalGame);
  assert.equal(started.game.variant, randomVariant);
  assert.deepEqual(h.seeds, ["random"]);
  assert.equal(started.botPlayerColor, MonsRules.Color.White);
  assert.equal(started.playerSideColor, MonsRules.Color.Black);
  assert.equal(started.game.activeColor, started.botPlayerColor);
  assert.equal(started.lastBotMoveTimestamp, 0);
  assert.equal(started.renderCount, 1);
  assert.equal(render.game, started.game);
  assert.equal(started.ui.flipped, true);
  assert.equal(started.ui.opponentIsBot, true);
  assert.equal(started.ui.reset, true);
  assert.equal(started.ui.inviteBotSynchronized, true);
});

test("bot rematch preserves the previous game, switches the bot to black and waits for the human", () => {
  const h = harness({ bot: true });
  h.session.boardView.openHistory();
  h.rematch();
  h.assertVerificationReset();
  const render = assertInitialRender(h, MonsRules.Color.Black);
  const state = h.state();
  assertFreshMatch(state, true);
  assert.equal(h.session.boardView.historySelection, "latest");
  assert.equal(h.historyReloads.length, 1);
  assert.equal(required(h.historyReloads[0]).game, state.game);
  assert.equal(state.botPlayerColor, MonsRules.Color.Black);
  assert.equal(state.playerSideColor, MonsRules.Color.White);
  assert.equal(state.game.activeColor, state.playerSideColor);
  assert.equal(h.ui.flipped, false);
  assert.deepEqual(h.seeds, ["random"]);
  assert.equal(state.game.variant, randomVariant);
  assert.deepEqual(
    required(state.localSeries).matches.map((match) => match.matchId),
    ["local-1", "local-11"],
  );
  const previous = required(h.rematchViewing.getLocalSnapshot("local-1"));
  assert.equal(previous.gameModel, h.originalGame);
  assert.equal(previous.boardFlipped, true);
  assert.notEqual(render.game, h.originalGame);
  assert.equal(h.automoves.length, 0);
});

test("a rematch while reconnecting returns without publishing controls or starting a match", () => {
  const h = harness({ reconnecting: true });
  const before = h.controlsStore.getSnapshot();
  const state = h.state();
  h.controlsStore.batchUpdates(() => {
    assert.equal(h.rematch(), false);
    assert.equal(h.controlsStore.getSnapshot(), before);
    assert.deepEqual(h.observedSnapshots, []);
  });
  assert.deepEqual(h.state(), state);
  assert.deepEqual(h.renders, []);
  assert.deepEqual(h.seeds, []);
  assert.deepEqual(h.observedSnapshots, []);
  h.session.boardView.showLive();
  h.session.refreshControls();
  assert.deepEqual(h.observedSnapshots, [h.controlsStore.getSnapshot()]);
});
