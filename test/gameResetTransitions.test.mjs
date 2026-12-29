import { canonicalMatch, required } from "./fixtures/canonicalData.mjs";
import { createTestSession, showTestArchive } from "./fixtures/gameSession.mjs";
import { Game, Color } from "mons-rules";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";

registerTypeScriptTestHooks();

const { createGameControlsStore } =
  await import("../src/game/gameControlsStore.ts");
const { deriveGameControlsView, wagerActionsReadOnly } =
  await import("../src/game/gameControlsModel.ts");
const { createBoardInput, createBoardInputPolicy } =
  await import("../src/game/boardOrientation.ts");
const { createOnlineRematchControls } =
  await import("../src/game/onlineRematchControls.ts");
const { createOnlineRematch } = await import("../src/game/onlineRematch.ts");
const { createMatchResults, createResignAction } =
  await import("../src/game/matchResults.ts");
const { createMatchRecovery } = await import("../src/game/matchRecovery.ts");
const { createMatchUpdates } = await import("../src/game/matchUpdates.ts");
const { createPuzzleActions } = await import("../src/game/puzzleActions.ts");
const { buildGameSeedForStoredVariant } =
  await import("../src/game/gameVariants.ts");

/**
 * @typedef {import("../src/content/problems.ts").Problem} Problem
 * @typedef {import("@mons/shared/game-sessions").GameSessionMatch} Match
 * @typedef {import("../src/game/gameControlsModel.ts").GameControlsSnapshot} ControlsSnapshot
 * @typedef {ControlsSnapshot["presentation"]} Presentation
 * @typedef {Game & {id: string}} FixtureGame
 * @typedef {typeof import("../src/game/gameController.ts")} Controller
 * @typedef {Pick<ControlsSnapshot["context"], "isOnlineGame" | "isWatchOnly" | "isGameWithBot" | "isWaitingForRematchResponse" | "puzzleMode"> & {playerSideColor: Color; game: FixtureGame}} ControllerState
 * @typedef {ControllerState & Pick<ReturnType<typeof createTestSession>["boardView"], "isScrubbing"> & Pick<ReturnType<typeof createTestSession>, "selectedProblem" | "isGameOver" | "isReconnect" | "didConnect" | "isWaitingForInviteToGetAccepted" | "boardViewMode" | "currentInputs" | "resignedColor" | "winnerByTimerColor" | "wagerOutcomeAnimationAllowed">} ResetState
 * @typedef {Pick<Controller, "didSelectPuzzle" | "playSameCompletedPuzzleAgain" | "didJustCreateRematchProposalSuccessfully" | "didDiscoverExistingRematchProposalWaitingForResponse" | "failedToCreateRematchProposal" | "didUpdateRematchSeriesMetadata" | "didReceiveRematchesSeriesEndIndicator" | "didRecoverMyMatch" | "didDeferMatchResult" | "didClickConfirmResignButton" | "didClickClaimVictoryByTimerButton" | "setGameLoadStatus"> & ReturnType<typeof createMatchUpdates> & {handleVictoryByTimer(onConnect: boolean, color: Color): void; handleResignStatus(onConnect: boolean, sender: Color | "self"): void; resetToTheStartOfThePuzzle(): void; state(): ResetState; installGame(value: FixtureGame): void; onReady?: () => void}} ResetApi
 */
/** @type {Problem} */
const problem = {
  id: "lesson",
  icon: "",
  label: "Lesson",
  fen: "puzzle",
  description: "Learn a move",
};
/** @param {string} id @returns {FixtureGame} */
const makeGame = (id) => {
  const game = Object.assign(new Game(), { id });
  /** @type {Pick<Game, "winner" | "scores">} */
  const view = { winner: undefined, scores: { white: 3, black: 2 } };
  Object.defineProperties(game, {
    winner: { value: view.winner },
    scores: { value: view.scores },
  });
  return game;
};
/** @param {string} [fen] @param {Match["color"]} [color] @returns {Match} */
const match = (fen = "recovered", color = "white") =>
  canonicalMatch({ fen, color });

/** @param {Match | null} hostMatch @param {string} [matchId] @param {Match | null} [guestMatch] @returns {import("../src/connection/connectionModels.ts").LiveMatchUpdate} */
const update = (hostMatch, matchId = "live", guestMatch = null) => ({
  snapshot: {
    inviteId: "live",
    matchId,
    revision: 1,
    hostPlayerId: "player",
    guestPlayerId: "guest",
    hostMatch,
    guestMatch,
  },
  actorUid: null,
  ownChange: null,
});

/** @param {Partial<Omit<ResetState, "isWatchOnly" | "puzzleMode" | "isGameWithBot" | "isOnlineGame"> & Pick<ReturnType<typeof createTestSession>, "mode"> & {hasHistory: boolean}>} [overrides] @param {{presentation?: Partial<Presentation>; hydration?: boolean; hydratedGame?: FixtureGame}} [options] */
function harness(
  overrides = {},
  { presentation = {}, hydration = true, hydratedGame } = {},
) {
  const {
    mode = "onlinePlayer",
    hasHistory = false,
    isWaitingForRematchResponse = false,
    playerSideColor = Color.White,
    game = makeGame("old"),
    isGameOver = true,
    boardViewMode = "activeLive",
    isScrubbing = false,
    selectedProblem = null,
  } = overrides;
  const session = createTestSession();
  if (boardViewMode === "historicalView") showTestArchive(session);
  else if (boardViewMode === "waitingLive") session.boardView.showWaiting();
  else if (isScrubbing) {
    assert.equal(game.playFen("l10,5;l9,4").kind, "complete");
    session.boardView.selectMove(game, 0);
    assert.equal(session.boardView.isScrubbing, true);
  }
  if (mode === "onlinePlayer" || mode === "spectator") {
    if (overrides.isReconnect ?? true) session.recoverPlayer(true);
    session.admitOnlineBoard(mode);
    if (overrides.didConnect ?? true) {
      session.beginConnection(hasHistory);
      session.completeConnection();
    }
  } else if (mode === "puzzle") session.selectPuzzle(required(selectedProblem));
  else if (mode === "watch") session.openLocalBoard({ kind: "watch" });
  else session.beginLocalMatch(mode);
  if (isWaitingForRematchResponse) session.waitForRematch("requested");
  if (overrides.winnerByTimerColor !== undefined) {
    session.finishRound({
      reason: "timer",
      winner: overrides.winnerByTimerColor,
    });
    if (!isGameOver) session.deferResult();
  } else if (isGameOver || overrides.wagerOutcomeAnimationAllowed) {
    session.finishRound(
      { reason: "resignation", winner: Color.Black },
      overrides.wagerOutcomeAnimationAllowed,
    );
    if (!isGameOver) session.deferResult();
  }
  session.isWaitingForInviteToGetAccepted =
    overrides.isWaitingForInviteToGetAccepted ?? true;
  session.currentInputs = [{ i: 0, j: 0, equals: () => false }];
  session.lastReactionTime = 123;
  const store = createGameControlsStore({
    duration: 60,
    progress: 0,
    startedAt: { wallMs: 1000, monotonicMs: 1000 },
  });
  /** @type {Array<{name: string; args: unknown[]; state: ResetState; snapshot: ControlsSnapshot; notifications: number}>} */
  const events = [];
  /**
   * @type {import("../src/game/gameControlsModel.ts").GameControlsSnapshot[]}
   */
  const notifications = [];
  /** @type {ResetApi} */
  let api;
  let epoch = 0;
  const record = (
    /** @type {string} */ name,
    /** @type {unknown[]} */ ...args
  ) => {
    events.push({
      name,
      args,
      state: api.state(),
      snapshot: store.getSnapshot(),
      notifications: notifications.length,
    });
  };
  const effect =
    (/** @type {string} */ name) =>
    (/** @type {unknown[]} */ ...args) =>
      record(name, ...args);
  const setGame = (/** @type {FixtureGame} */ next) => {
    api.installGame(next);
    record("install-game", next.id);
  };
  const readGame = (/** @type {string} */ fen) => {
    record("parse-fen", fen);
    return fen === "invalid" ? null : makeGame(fen);
  };
  const changeView = (
    /** @type {"activeLive" | "waitingLive"} */ mode,
    /** @type {string} */ name,
  ) => {
    if (mode === "waitingLive") session.boardView.showWaiting();
    else session.boardView.showLive();
    session.refreshControls();
    record(name);
  };
  const connection = {
    getActiveMatchId: () => "live",
    isAwaitingMatchResult: () => false,
    surrender: () => true,
    sendEndMatchIndicator: () => false,
    getRematchSeriesDescriptor: () => ({
      matches: [{ isActiveMatch: true, isPendingResponse: true }],
    }),
    claimVictoryByTimer: async () => ({ ok: true }),
    rematchSeriesEndIsIndicated: () => false,
    isCurrentInviteEventOwned: () => false,
    tryNavigateWatchOnlyToLatestApprovedMatch: () => true,
  };
  const dependencies = {
    session,
    playerSideColor,
    game,
    batchGameControlsUpdates: store.batchUpdates,
    connection,
    Board: {
      removeHighlights: effect("removeHighlights"),
      hideItemSelectionOrConfirmationOverlay: effect(
        "hideItemSelectionOrConfirmationOverlay",
      ),
      setBoardFlipped: effect("setBoardFlipped"),
      setBoardMetadataDisplaySwapped: effect("setBoardMetadataDisplaySwapped"),
      stopMonsBoardAsDisplayAnimations: effect(
        "stopMonsBoardAsDisplayAnimations",
      ),
      hideTimerCountdownDigits: effect("hideTimerCountdownDigits"),
      recalculateDisplayNames: effect("recalculateDisplayNames"),
      updateEmojiAndAuraIfNeeded: effect("updateEmojiAndAuraIfNeeded"),
      setupPlayerId: effect("setupPlayerId"),
    },
    hideTimerButtons: () => store.dispatchGameControls({ type: "hideTimers" }),
    dismissNotificationBannerIfNeeded: effect("dismiss-banner"),
    clearHistoryFlip: () => {
      record("clear-flip-override");
      return false;
    },
    closeNavigationAndAppearancePopupIfAny: effect("close-popups"),
    setNewBoard: effect("render"),
    showPuzzleInstructions: effect("instructions"),
    triggerMoveHistoryPopupReload: effect("history-reload"),
    playUndoSound: () => record("sounds", ["undo"]),
    playResultSound: (/** @type {boolean} */ won) =>
      record("sounds", [won ? "victory" : "defeat"]),
    playConnectionSound: () => record("sounds", ["connected"]),
    loadCurrentGameFromFen: (/** @type {string} */ fen) => {
      const next = readGame(fen);
      if (!next) return false;
      setGame(next);
      return true;
    },
    gameModelFromFen: readGame,
    installCurrentGameModel: setGame,
    buildGameSeedForStoredVariant,
    applyGameSeedToCurrentGame: (/** @type {{gameVariant: string}} */ seed) =>
      setGame(makeGame(seed.gameVariant)),
    remoteMoveSync: {
      drain: () => false,
      hasPendingMoves: () => false,
      getSurrenderedMatchWhenDrained: () => undefined,
      hasInitializedBothSides: () => hydration,
      resetProgress: effect("reset-progress"),
      setProcessedCount: effect("processed-count"),
      remember: (/** @type {unknown[]} */ ...args) => {
        record("remember", ...args);
        return true;
      },
    },
    rematchViewing: {
      cancelPendingSelection: effect("cancel-pending-selection"),
      clearSelection: () => {
        if (session.boardView.archive) session.boardView.showLive();
        record("clear-selection");
      },
      seedProvisional: effect("seed-provisional"),
    },
    matchTimers: {
      captureCommandRecovery: () => effect("recover-timer"),
      cancelVictoryClaim: effect("cancel-claim"),
      setStash: effect("stash"),
      clearCooldown: effect("clear-cooldown"),
      reset: effect("reset-timer"),
      update: (/** @type {unknown[]} */ ...args) => {
        record("update-timer", ...args);
        return false;
      },
    },
    enterWaitingLiveView: () => changeView("waitingLive", "enter-waiting"),
    restoreLiveBoardView: () => changeView("activeLive", "restore-live"),
    nextBoardRenderSession: () => {
      record("next-render-session");
      return session.boardRenderSessionId;
    },
    activeBoardShouldBeFlipped: () => false,
    applyBoardUiForCurrentView: effect("apply-view-controls"),
    markMainGameWaiting: effect("mark-waiting"),
    markMainGameError: effect("mark-error"),
    shouldPreserveHistoricalViewForCurrentInvite: () =>
      session.boardView.archive !== null,
    installLiveMatch: effect("reset-wager"),
    verifyMovesIfNeeded: effect("verify-moves"),
    applyWagerState: effect("apply-wager"),
    markKnownWagerInitialStateReceived: effect("initial-wager"),
    preloadRematchScoresAfterGameLoaded: effect("preload-scores"),
    isTransitionInProgress: () => false,
    syncInviteBotIntoLocalGameButton: effect("sync-invite-bot"),
    finishOnlineMatch: effect("finish"),
    updateBoardScore: effect("updateScore"),
    updateBoardMoveStatuses: effect("move-statuses"),
    syncWagerOutcome: effect("wager-outcome"),
    getSessionGuard: () => {
      const expected = epoch;
      return () => expected === epoch;
    },
    prepareInitialGameHydration: (/** @type {Match} */ value) =>
      hydration
        ? {
            kind: /** @type {const} */ ("provisional"),
            gameModel: hydratedGame ?? makeGame(value.fen),
          }
        : null,
    didConnectTo: (
      /** @type {Match} */ _match,
      /** @type {string} */ _matchId,
      /** @type {import("../src/game/matchHydration.ts").InitialGameHydration} */ prepared,
    ) => {
      assert.equal(prepared.kind, "provisional");
      setGame(/** @type {FixtureGame} */ (prepared.gameModel));
      record("hydrate");
    },
    markMainGameContentReady: (/** @type {unknown[]} */ ...args) => {
      record("content-ready", ...args);
      api.onReady?.();
    },
  };
  const inputPolicy = createBoardInputPolicy(dependencies);
  const context = Object.assign(dependencies, inputPolicy, {
    clearBoardViewInputs: createBoardInput(dependencies).clearBoardViewInputs,
  });
  const outcome = createMatchResults(context);
  const controls = createOnlineRematchControls(context);
  const results = Object.assign(context, outcome, controls);
  const proposals = createOnlineRematch(results);
  const rematch = Object.assign(results, proposals);
  api = {
    ...createPuzzleActions(context),
    ...createResignAction(results),
    ...createMatchRecovery(rematch),
    ...createMatchUpdates(rematch),
    ...outcome,
    ...controls,
    ...proposals,
    state: () => ({
      isReconnect: session.isReconnect,
      didConnect: session.didConnect,
      isWaitingForInviteToGetAccepted: session.isWaitingForInviteToGetAccepted,
      currentInputs: session.currentInputs,
      resignedColor: session.resignedColor,
      winnerByTimerColor: session.winnerByTimerColor,
      wagerOutcomeAnimationAllowed: session.wagerOutcomeAnimationAllowed,
      isOnlineGame: session.isOnlineGame,
      isWatchOnly: session.isWatchOnly,
      isGameWithBot: session.isGameWithBot,
      isWaitingForRematchResponse: session.isWaitingForRematchResponse,
      puzzleMode: session.puzzleMode,
      isGameOver: session.isGameOver,
      boardViewMode: session.boardViewMode,
      isScrubbing: session.boardView.isScrubbing,
      selectedProblem: session.selectedProblem,
      playerSideColor: context.playerSideColor,
      game: context.game,
    }),
    installGame: (next) => {
      context.game = next;
    },
  };
  session.bindControls({
    getCurrentSessionId: () => 9,
    isAwaitingMatchResult: () => connection.isAwaitingMatchResult(),
    isSeriesEnded: () => connection.rematchSeriesEndIsIndicated(),
    updateGameControlsContext: (context, facts) =>
      store.publishSession(context, {
        ...facts,
        isPlayerSideTurn:
          dependencies.game.activeColor === dependencies.playerSideColor,
        canUndo: inputPolicy.canHandleUndo(),
        canEndMatch: controls.canEndOnlineMatch(),
        eventOwned: connection.isCurrentInviteEventOwned(),
      }),
  });
  store.updatePresentation(presentation);
  store.subscribe(() => notifications.push(store.getSnapshot()));
  return Object.assign(api, {
    boardView: session.boardView,
    store,
    events,
    notifications,
    connection,
    selection: () => session.boardView.archive,
    invalidate: () => epoch++,
  });
}

/** @param {ReturnType<typeof harness>} h */
function assertFinalNotification(h) {
  assert.deepEqual(h.notifications, [h.store.getSnapshot()]);
  assert.ok(
    h.events.every(
      (/** @type {{ notifications: number; }} */ event) =>
        event.notifications === 0,
    ),
  );
}

test("puzzle selection publishes once after rendering with the existing mode and installing the selected lesson", () => {
  const h = harness({ mode: "local", isReconnect: false });
  h.didSelectPuzzle(problem);
  assertFinalNotification(h);
  const render = h.events.find(({ name }) => name === "render");
  const instructions = h.events.find(({ name }) => name === "instructions");
  assert.equal(required(render).state.puzzleMode, false);
  assert.equal(required(render).snapshot.context.isGameOver, false);
  assert.equal(required(instructions).snapshot.context.puzzleMode, true);
  assert.equal(
    required(instructions).snapshot.context.selectedPuzzleId,
    problem.id,
  );
  assert.equal(h.state().game.id, problem.fen);
  assert.deepEqual(h.state().currentInputs, []);
  assert.deepEqual(h.store.getSnapshot().presentation.gameControls.undo, {
    visible: true,
    enabled: false,
  });
});

test("invalid puzzle selection publishes completed cleanup without replacing the game or selected lesson", () => {
  const h = harness({ mode: "puzzle", selectedProblem: problem });
  const previousGame = h.state().game;
  h.didSelectPuzzle({ ...problem, id: "invalid-lesson", fen: "invalid" });
  assertFinalNotification(h);
  assert.equal(h.state().game, previousGame);
  assert.equal(h.state().selectedProblem, problem);
  assert.equal(h.store.getSnapshot().context.isGameOver, false);
  assert.equal(
    h.events.some(({ name }) => name === "render"),
    false,
  );
  assert.equal(
    h.events.some(({ name }) => name === "instructions"),
    false,
  );
});

test("completed puzzle replay skips instructions and puzzle restart keeps its existing mode", () => {
  const replay = harness({ mode: "puzzle", selectedProblem: problem });
  replay.playSameCompletedPuzzleAgain();
  assertFinalNotification(replay);
  assert.equal(
    replay.events.some(({ name }) => name === "instructions"),
    false,
  );

  const restart = harness({ mode: "puzzle", selectedProblem: problem });
  restart.resetToTheStartOfThePuzzle();
  assert.deepEqual(restart.notifications, []);
  assert.equal(restart.state().isGameOver, true);
  assert.equal(restart.state().selectedProblem, problem);
  assert.deepEqual(
    restart.events
      .filter(({ name }) => ["render", "sounds"].includes(name))
      .map(({ name }) => name),
    ["render", "sounds"],
  );

  const invalid = harness({
    mode: "puzzle",
    selectedProblem: { ...problem, fen: "invalid" },
  });
  const before = invalid.store.getSnapshot();
  invalid.resetToTheStartOfThePuzzle();
  assert.equal(invalid.store.getSnapshot(), before);
  assert.deepEqual(invalid.notifications, []);
  assert.deepEqual(
    invalid.events.map(({ name }) => name),
    ["parse-fen"],
  );
});

for (const historical of [false, true]) {
  test(`successful online rematch publishes once and ${historical ? "retains the historical selection" : "enters the waiting view"}`, () => {
    const h = harness({
      boardViewMode: historical ? "historicalView" : "activeLive",
    });
    const selection = h.selection();
    const pair = {
      matchId: "previous",
      hostPlayerId: "host",
      guestPlayerId: "guest",
      hostMatch: match(),
      guestMatch: match("recovered", "black"),
    };
    h.didJustCreateRematchProposalSuccessfully(
      "live",
      match("invalid", "black"),
      "previous",
      pair,
    );
    assertFinalNotification(h);
    const state = h.state();
    assert.equal(state.isReconnect, true);
    assert.equal(state.didConnect, false);
    assert.equal(state.isWaitingForInviteToGetAccepted, false);
    assert.equal(state.isWaitingForRematchResponse, true);
    assert.equal(h.store.getSnapshot().presentation.endMatchVisible, true);
    assert.equal(h.store.getSnapshot().presentation.endMatchConfirmed, false);
    assert.equal(state.resignedColor, undefined);
    assert.equal(state.winnerByTimerColor, undefined);
    assert.equal(state.game.id, "Classic");
    assert.equal(state.playerSideColor, "black");
    assert.equal(
      state.boardViewMode,
      historical ? "historicalView" : "waitingLive",
    );
    assert.equal(h.selection(), selection);
    assert.equal(state.isScrubbing, false);
    assert.equal(state.isGameOver, false);
    assert.deepEqual(
      required(h.events.find(({ name }) => name === "reset-wager")).args,
      ["live"],
    );
    assert.deepEqual(
      required(h.events.find(({ name }) => name === "seed-provisional")).args,
      ["previous", pair, { white: 3, black: 2 }],
    );
    assert.deepEqual(
      h.events
        .filter(({ name }) =>
          [
            "seed-provisional",
            "reset-progress",
            "reset-timer",
            "mark-waiting",
          ].includes(name),
        )
        .map(({ name }) => name),
      ["seed-provisional", "reset-progress", "reset-timer", "mark-waiting"],
    );
  });
}

test("existing rematch discovery publishes waiting once and preserves historical viewing", () => {
  const h = harness({ boardViewMode: "historicalView" });
  const selection = h.selection();
  const game = h.state().game;
  h.didDiscoverExistingRematchProposalWaitingForResponse();
  assert.equal(h.state().isWaitingForRematchResponse, true);
  assert.equal(h.state().game, game);
  assert.equal(h.selection(), selection);
  assert.equal(h.store.getSnapshot().context.isWaitingForRematchResponse, true);
  assertFinalNotification(h);
  assert.deepEqual(
    h.events.map(({ name }) => name),
    ["history-reload"],
  );

  assert.equal(h.store.getSnapshot().presentation.endMatchVisible, true);
  assert.equal(
    h.store.getSnapshot().presentation.gameControls.primaryAction,
    "none",
  );
  h.didDiscoverExistingRematchProposalWaitingForResponse();
  assert.equal(h.notifications.length, 1);
  const live = harness();
  live.didDiscoverExistingRematchProposalWaitingForResponse();
  assertFinalNotification(live);
  assert.deepEqual(
    live.events.map(({ name }) => name),
    ["enter-waiting", "mark-waiting", "history-reload"],
  );
});

test("failed rematch clears pending navigation and publishes the restored action after board work", () => {
  const h = harness({
    boardViewMode: "waitingLive",
    isWaitingForRematchResponse: true,
  });
  h.connection.getRematchSeriesDescriptor = () => ({
    matches: [{ isActiveMatch: true, isPendingResponse: false }],
  });
  h.failedToCreateRematchProposal();
  assertFinalNotification(h);
  assert.equal(h.state().isWaitingForRematchResponse, false);
  assert.equal(h.store.getSnapshot().context.boardViewMode, "activeLive");
  assert.equal(
    h.store.getSnapshot().presentation.gameControls.primaryAction,
    "rematch",
  );
  assert.equal(
    required(h.events.find(({ name }) => name === "restore-live")).snapshot
      .context.boardViewMode,
    "activeLive",
  );
});

for (const historical of [false, true]) {
  test(`rematch acceptance waits for the approved board before leaving ${historical ? "history" : "the waiting screen"}`, () => {
    const h = harness({
      boardViewMode: historical ? "historicalView" : "waitingLive",
      isGameOver: false,
      didConnect: false,
      isWaitingForRematchResponse: true,
    });
    const selection = h.selection();
    h.connection.getRematchSeriesDescriptor = () => ({
      matches: [{ isActiveMatch: true, isPendingResponse: false }],
    });
    h.didUpdateRematchSeriesMetadata();
    assert.equal(h.store.getSnapshot().presentation.endMatchVisible, false);
    assert.equal(h.state().isWaitingForRematchResponse, true);
    assert.equal(h.selection(), selection);
    h.didReceiveMatchUpdates(update(match("approved", "black")), () => true);
    assert.equal(h.state().isWaitingForRematchResponse, false);
    assert.equal(h.selection(), null);
    assert.equal(h.store.getSnapshot().presentation.endMatchVisible, false);
    assert.equal(h.state().game.id, "approved");
  });
}

for (const spectator of [false, true]) {
  test(`series end confirms without changing the displayed board for a ${spectator ? "spectator" : "participant"}`, () => {
    const h = harness({
      mode: spectator ? "spectator" : "onlinePlayer",
      boardViewMode: "waitingLive",
      isGameOver: false,
      isWaitingForRematchResponse: !spectator,
    });
    h.connection.rematchSeriesEndIsIndicated = () => true;
    h.didReceiveRematchesSeriesEndIndicator();
    assertFinalNotification(h);
    const snapshot = h.store.getSnapshot();
    assert.equal(snapshot.context.isSeriesEnded, true);
    assert.equal(snapshot.presentation.endMatchConfirmed, true);
    assert.equal(h.state().isWaitingForRematchResponse, false);
    assert.equal(h.state().boardViewMode, "waitingLive");
  });
}

test("spectator rematch metadata resets only live progress while preserving its role and reconnect status", () => {
  const h = harness({
    mode: "spectator",
    boardViewMode: "historicalView",
  });
  h.didUpdateRematchSeriesMetadata();
  assertFinalNotification(h);
  assert.equal(h.state().boardViewMode, "historicalView");
  assert.equal(h.boardView.rematchChoiceFor("next"), null);
  assert.equal(h.state().isWatchOnly, true);
  assert.equal(h.state().isReconnect, true);
  assert.equal(h.state().didConnect, false);
  assert.equal(h.state().isGameOver, false);
  assert.deepEqual(h.state().currentInputs, []);
  assert.equal(h.state().resignedColor, undefined);
  assert.equal(h.state().winnerByTimerColor, undefined);
  assert.equal(
    required(h.events.find(({ name }) => name === "reset-progress")).snapshot
      .context.isGameOver,
    false,
  );
});

test("own-match recovery preserves historical selection and synchronously publishes role changes before hydration", () => {
  const h = harness({
    mode: "spectator",
    boardViewMode: "historicalView",
    isGameOver: false,
  });
  const selection = h.selection();
  h.didRecoverMyMatch(match(), "live", null);
  assertFinalNotification(h);
  assert.equal(h.selection(), selection);
  assert.equal(h.state().boardViewMode, "historicalView");
  assert.equal(h.state().isScrubbing, false);
  assert.equal(h.state().isReconnect, true);
  assert.equal(h.state().didConnect, false);
  assert.equal(h.state().game.id, "recovered");
  const watcher = h.events.find(({ name }) => name === "parse-fen");
  assert.equal(required(watcher).snapshot.presentation.watchOnlyVisible, false);
  assert.equal(required(watcher).snapshot.context.isWatchOnly, false);
  assert.equal(required(watcher).state.game.id, "old");
  assert.equal(
    h.events.some(({ name }) => name === "setBoardFlipped"),
    false,
  );
  assert.deepEqual(
    h.events
      .filter(({ name }) =>
        [
          "reset-wager",
          "install-game",
          "verify-moves",
          "update-timer",
          "preload-scores",
        ].includes(name),
      )
      .map(({ name }) => name),
    [
      "reset-wager",
      "install-game",
      "verify-moves",
      "update-timer",
      "preload-scores",
    ],
  );
});

test("recovered resignations update the live result without replaying feedback or rendering over history", () => {
  for (const historical of [false, true]) {
    for (const hydration of [false, true]) {
      const h = harness(
        {
          boardViewMode: historical ? "historicalView" : "activeLive",
          isGameOver: false,
          wagerOutcomeAnimationAllowed: true,
        },
        { hydration },
      );
      h.didRecoverMyMatch(
        { ...match("recovered", "black"), status: "surrendered" },
        "live",
        "live",
      );
      assert.equal(h.state().resignedColor, Color.Black);
      assert.equal(h.state().wagerOutcomeAnimationAllowed, false);
      assert.equal(h.store.getSnapshot().context.isGameOver, true);
      const actions = h.events.map(({ name }) => name);
      assert.ok(actions.includes("clear-cooldown"));
      assert.ok(!actions.includes("sounds"));
      assert.ok(!actions.includes("finish"));
      assert.equal(actions.includes("updateScore"), !historical && hydration);
      assert.equal(actions.includes("move-statuses"), !historical);
      assert.equal(
        h.store.getSnapshot().presentation.gameControls.primaryAction,
        "none",
      );
      assert.equal(actions.includes("wager-outcome"), !historical);
    }
  }
});

test("local resignation uses the active side for pass-and-play and the player side against a bot", () => {
  for (const isGameWithBot of [false, true]) {
    const h = harness({
      mode: isGameWithBot ? "bot" : "local",
      isGameOver: false,
      playerSideColor: Color.Black,
    });
    h.didClickConfirmResignButton();
    assert.equal(
      h.state().resignedColor,
      isGameWithBot ? Color.Black : Color.White,
    );
    assert.equal(h.state().wagerOutcomeAnimationAllowed, true);
    assert.deepEqual(
      h.events.slice(0, 4).map(({ name, args }) => [name, ...args]),
      [
        ["clear-cooldown"],
        ["sync-invite-bot"],
        ["sounds", [isGameWithBot ? "defeat" : "victory"]],
        ["finish"],
      ],
    );
    const count = h.events.length;
    h.didClickConfirmResignButton();
    assert.equal(h.events.length, count);
  }
});

test("live timer results follow the winner's color once and hydration stays silent", () => {
  for (const playerSideColor of [Color.White, Color.Black]) {
    for (const winner of [Color.White, Color.Black]) {
      for (const mode of ["live", "reconnect", "watch"]) {
        const h = harness({
          playerSideColor,
          mode: mode === "watch" ? "spectator" : "onlinePlayer",
          isGameOver: false,
        });
        h.handleVictoryByTimer(mode === "reconnect", winner);
        h.handleVictoryByTimer(false, winner);
        assert.equal(h.state().winnerByTimerColor, winner);
        const won = playerSideColor === winner;
        const feedback = h.events.filter(
          ({ name }) => name === "sounds" || name === "finish",
        );
        assert.deepEqual(
          feedback.map(({ args }) => args),
          mode === "live" ? [[[won ? "victory" : "defeat"]], []] : [],
        );
      }
    }
  }
});

test("a matching timer victory updates only the resignation marker", () => {
  for (const winner of [Color.White, Color.Black]) {
    const h = harness({
      isGameOver: false,
    });
    const loser = winner === Color.White ? Color.Black : Color.White;
    h.handleResignStatus(false, loser);
    const before = h.events.length;
    h.handleVictoryByTimer(false, loser);
    assert.equal(h.state().resignedColor, loser);
    h.handleVictoryByTimer(false, winner);
    h.handleVictoryByTimer(true, winner);
    assert.equal(h.state().resignedColor, undefined);
    assert.equal(h.state().winnerByTimerColor, winner);
    assert.deepEqual(
      h.events.slice(before).map(({ name }) => name),
      ["updateScore"],
    );
  }
});

test("live results finish the game without repainting the selected earlier move", () => {
  for (const ending of ["timer", "surrender"]) {
    const h = harness({
      isGameOver: false,
      isScrubbing: true,
    });
    h.connection.getRematchSeriesDescriptor = () => ({
      matches: [{ isActiveMatch: true, isPendingResponse: false }],
    });
    if (ending === "timer") h.handleVictoryByTimer(false, Color.White);
    else h.handleResignStatus(false, "self");
    assert.equal(h.state().isGameOver, true);
    assert.equal(h.state().isScrubbing, true);
    assert.equal(
      h.store.getSnapshot().presentation.gameControls.primaryAction,
      "rematch",
    );
    assert.deepEqual(
      h.events.filter(({ name }) => name === "finish").map(({ args }) => args),
      [[]],
    );
    assert.deepEqual(
      h.events.filter(({ name }) =>
        ["updateScore", "move-statuses", "wager-outcome"].includes(name),
      ),
      [],
    );
  }
});

test("deferring a result hides live actions and clears input without announcing a winner", () => {
  const h = harness({
    isGameOver: false,
  });
  const dispatch = h.store.dispatchGameControls;
  dispatch({ type: "showVictoryClaim" });
  dispatch({ type: "setConfirmation", confirmation: "claim" });
  h.notifications.length = 0;
  h.connection.isAwaitingMatchResult = () => true;
  h.didDeferMatchResult("live");
  assertFinalNotification(h);
  assert.equal(h.didClickClaimVictoryByTimerButton(), false);
  const controls = h.store.getSnapshot().presentation.gameControls;
  assert.equal(controls.timer.mode, "hidden");
  assert.equal(controls.resignVisible, false);
  assert.equal(controls.confirmation, "none");
  assert.equal(h.state().isGameOver, false);
  assert.deepEqual(h.state().currentInputs, []);
  assert.deepEqual(
    h.events.map(({ name }) => name),
    [
      "cancel-claim",
      "hideTimerCountdownDigits",
      "removeHighlights",
      "hideItemSelectionOrConfirmationOverlay",
    ],
  );
  h.handleVictoryByTimer(false, Color.White);
  assert.equal(h.state().winnerByTimerColor, Color.White);
  assert.equal(h.events.filter(({ name }) => name === "finish").length, 1);
});

test("deferred results lock wagers through reconnect and completion until a fresh round", () => {
  const h = harness({
    isGameOver: false,
    isWaitingForInviteToGetAccepted: false,
  });
  const check = (
    /** @type {boolean} */ pending,
    /** @type {boolean} */ over,
  ) => {
    const snapshot = h.store.getSnapshot();
    assert.equal(snapshot.context.isAwaitingMatchResult, pending);
    assert.equal(snapshot.context.isGameOver, over);
    assert.equal(wagerActionsReadOnly(snapshot.context), pending || over);
    assert.equal(
      deriveGameControlsView(snapshot).canWagerInCurrentGame,
      !pending && !over,
    );
  };
  check(false, false);
  h.connection.isAwaitingMatchResult = () => true;
  h.didDeferMatchResult("live");
  assertFinalNotification(h);
  check(true, false);
  h.didRecoverMyMatch(match(), "live", "live", true);
  check(true, false);
  h.handleVictoryByTimer(false, Color.White);
  check(false, true);
  h.connection.isAwaitingMatchResult = () => false;
  h.connection.getActiveMatchId = () => "live1";
  h.didRecoverMyMatch(match(), "live1", "live", true);
  h.didReceiveMatchUpdates(
    update(match("approved", "black"), "live1"),
    () => true,
  );
  check(false, false);
});

test("deferring a result leaves an archive, a selected move and spectator input alone", () => {
  for (const mode of /** @type {const} */ (["archive", "move", "spectator"])) {
    const h = harness({
      isGameOver: false,
      mode: mode === "spectator" ? "spectator" : "onlinePlayer",
      boardViewMode: mode === "archive" ? "historicalView" : "activeLive",
      isScrubbing: mode === "move",
    });
    const selection = h.selection();
    const inputs = h.state().currentInputs;
    h.connection.isAwaitingMatchResult = () => true;
    h.didDeferMatchResult("live");
    assert.equal(h.store.getSnapshot().context.isAwaitingMatchResult, true);
    assert.equal(wagerActionsReadOnly(h.store.getSnapshot().context), true);
    assert.equal(h.selection(), selection);
    assert.equal(h.state().isScrubbing, mode === "move");
    assert.equal(h.state().currentInputs, inputs);
    assert.deepEqual(
      h.events.map(({ name }) => name),
      mode === "archive"
        ? ["cancel-claim"]
        : ["cancel-claim", "hideTimerCountdownDigits"],
    );
  }
});

test("a deferred result cannot change a different game, a local board or a finished round", () => {
  const stale = harness({ isGameOver: false });
  const local = harness({ mode: "local", isGameOver: false });
  const finished = harness();
  stale.didDeferMatchResult("old");
  local.didDeferMatchResult("live");
  finished.didDeferMatchResult("live");
  for (const h of [stale, local, finished]) {
    assert.deepEqual(h.events, []);
    assert.deepEqual(h.notifications, []);
  }
});

test("a successful timer response alone cannot finish the current or replacement game", async () => {
  for (const rematch of [false, true]) {
    const h = harness({
      isGameOver: false,
    });
    assert.equal(h.didClickClaimVictoryByTimerButton(), true);
    if (rematch) h.connection.getActiveMatchId = () => "live1";
    await Promise.resolve();
    assert.equal(h.state().isGameOver, false);
    assert.equal(h.state().winnerByTimerColor, undefined);
    assert.ok(
      !h.events.some(
        ({ name }) => name === "recover-timer" || name === "finish",
      ),
    );
  }
});

test("an unaccepted timer claim restores controls without ending the game", async () => {
  const h = harness({ isGameOver: false });
  h.connection.claimVictoryByTimer = async () => ({ ok: false });
  h.didClickClaimVictoryByTimerButton();
  await Promise.resolve();
  assert.equal(h.state().isGameOver, false);
  assert.equal(
    h.events.filter(({ name }) => name === "recover-timer").length,
    1,
  );
});

test("a claim failure cannot restore controls once a result is pending", async () => {
  const h = harness({ isGameOver: false });
  h.connection.claimVictoryByTimer = async () => ({ ok: false });
  assert.equal(h.didClickClaimVictoryByTimerButton(), true);
  h.connection.isAwaitingMatchResult = () => true;
  h.didDeferMatchResult("live");
  await Promise.resolve();
  assert.equal(
    h.events.some(({ name }) => name === "recover-timer"),
    false,
  );
  assert.equal(h.state().isGameOver, false);
});

function finishedMatchHarness(historical = false) {
  const h = harness({
    boardViewMode: historical ? "historicalView" : "activeLive",
    isScrubbing: !historical,
  });
  h.connection.getRematchSeriesDescriptor = () => ({
    matches: [{ isActiveMatch: true, isPendingResponse: false }],
  });
  h.didUpdateRematchSeriesMetadata();
  assert.equal(
    h.store.getSnapshot().presentation.gameControls.primaryAction,
    "rematch",
  );
  h.connection.getRematchSeriesDescriptor = () => ({
    matches: [{ isActiveMatch: true, isPendingResponse: true }],
  });
  h.notifications.length = 0;
  return h;
}

test("a new writable match drops the old result and replay state while preserving an archived view", () => {
  for (const historical of [false, true]) {
    const h = finishedMatchHarness(historical);
    const selection = h.selection();
    h.didRecoverMyMatch(match("new"), "live", "previous");
    const state = h.state();
    assert.equal(state.isGameOver, false);
    assert.equal(h.store.getSnapshot().context.isGameOver, false);
    const { presentation } = h.store.getSnapshot();
    assert.equal(presentation.gameControls.primaryAction, "none");
    assert.equal(presentation.endMatchVisible, false);
    assert.equal(presentation.endMatchConfirmed, false);
    assert.equal(state.resignedColor, undefined);
    assert.equal(state.winnerByTimerColor, undefined);
    assert.equal(state.didConnect, false);
    assert.equal(state.isReconnect, true);
    assert.equal(state.isScrubbing, false);
    assert.equal(
      state.boardViewMode,
      historical ? "historicalView" : "activeLive",
    );
    assert.equal(h.selection(), selection);
    assert.deepEqual(
      h.events
        .filter(({ name }) =>
          [
            "reset-progress",
            "reset-timer",
            "install-game",
            "update-timer",
          ].includes(name),
        )
        .map(({ name }) => name),
      ["reset-progress", "reset-timer", "install-game", "update-timer"],
    );
    assertFinalNotification(h);
    h.didReceiveMatchUpdates(update(match("other", "black")), () => true);
    assert.equal(h.selection(), selection);
    const hydrated = h.store.getSnapshot().presentation;
    assert.equal(hydrated.gameControls.primaryAction, "none");
    assert.equal(hydrated.endMatchVisible, false);
  }
});

test("an approved rematch keeps play actions hidden until the opponent's board arrives", () => {
  for (const historical of [false, true]) {
    const h = finishedMatchHarness(historical);
    const selection = h.selection();
    const previous = h.state().game;
    const host = match("own");
    h.connection.getRematchSeriesDescriptor = () => ({
      matches: [{ isActiveMatch: true, isPendingResponse: false }],
    });
    h.didRecoverMyMatch(host, "live", "previous", true);
    assertFinalNotification(h);
    h.didReceiveMatchUpdates(
      { ...update(host), actorUid: "player" },
      () => true,
    );
    h.didUpdateRematchSeriesMetadata();
    assert.equal(h.notifications.length, 1);
    assert.equal(h.state().game, previous);
    assert.equal(h.state().didConnect, false);
    assert.equal(h.state().isScrubbing, !historical);
    assert.equal(h.store.getSnapshot().context.isReviewingMove, !historical);
    assert.equal(h.selection(), selection);
    const pending = h.store.getSnapshot().presentation;
    assert.equal(pending.gameControls.resignVisible, false);
    assert.equal(pending.gameControls.automove.visible, false);
    assert.equal(pending.gameControls.undo.visible, false);
    assert.equal(pending.gameControls.primaryAction, "none");
    assert.equal(pending.endMatchVisible, false);
    assert.equal(pending.moveHistoryVisible, true);
    assert.equal(pending.navigationPhase, "waiting");

    h.didReceiveMatchUpdates(
      {
        ...update(host, "live", match("approved", "black")),
        actorUid: "player",
      },
      () => true,
    );
    assert.equal(h.state().game.id, "approved");
    assert.equal(h.state().didConnect, true);
    assert.equal(h.selection(), selection);
    const ready = h.store.getSnapshot().presentation;
    assert.equal(ready.navigationPhase, "playing");
    assert.equal(ready.gameControls.resignVisible, !historical);
    assert.equal(ready.gameControls.automove.visible, !historical);
    assert.equal(ready.gameControls.undo.visible, !historical);
  }
});

test("reconnecting to an incomplete rematch keeps the installed round's seat and result", () => {
  const h = harness();
  h.boardView.installLiveMatch("previous");
  const host = match("own", "black");
  for (const previous of ["previous", "live"]) {
    h.didRecoverMyMatch(host, "live", previous, true);
    assert.equal(h.state().playerSideColor, Color.White);
    assert.equal(h.state().didConnect, false);
    assert.equal(h.state().isGameOver, false);
    assert.equal(h.state().resignedColor, undefined);
    assert.equal(h.boardView.retainedLiveResult?.resignedColor, Color.White);
    assert.equal(h.boardView.displayedMatchId, "previous");
  }
});

test("pending rematches keep End Match until acceptance, including while viewing an archive", () => {
  for (const historical of [false, true]) {
    const h = finishedMatchHarness(historical);
    const selection = h.selection();
    h.didRecoverMyMatch(match("new"), "live", "previous");
    h.didDiscoverExistingRematchProposalWaitingForResponse();
    assert.equal(h.selection(), selection);
    const pending = h.store.getSnapshot().presentation;
    assert.equal(pending.gameControls.primaryAction, "none");
    assert.equal(pending.endMatchVisible, true);
    assert.equal(pending.endMatchConfirmed, false);
    h.didReceiveMatchUpdates(update(match("accepted", "black")), () => true);
    h.didUpdateRematchSeriesMetadata();
    const accepted = h.store.getSnapshot().presentation;
    assert.equal(accepted.gameControls.primaryAction, "none");
    assert.equal(accepted.endMatchVisible, false);
  }
});

test("same-match recovery preserves a finished match's actions while viewing an earlier move or game", () => {
  for (const historical of [false, true]) {
    const h = finishedMatchHarness(historical);
    h.connection.getRematchSeriesDescriptor = () => ({
      matches: [{ isActiveMatch: true, isPendingResponse: false }],
    });
    h.didRecoverMyMatch(match(), "live", "live");
    h.didReceiveMatchUpdates(update(match("other", "black")), () => true);
    const { presentation } = h.store.getSnapshot();
    assert.equal(presentation.gameControls.primaryAction, "rematch");
    assert.equal(presentation.endMatchVisible, true);
    assert.equal(h.state().isGameOver, true);
  }
});

test("returning from a pending proposal to an ended series keeps the confirmation visible", () => {
  for (const historical of [false, true]) {
    const h = harness({
      boardViewMode: historical ? "historicalView" : "waitingLive",
      isWaitingForRematchResponse: true,
    });
    h.connection.rematchSeriesEndIsIndicated = () => true;
    h.didReceiveRematchesSeriesEndIndicator();
    h.didRecoverMyMatch(match("last"), "live", "proposal");
    h.didReceiveMatchUpdates(update(match("other", "black")), () => true);
    const { presentation } = h.store.getSnapshot();
    assert.equal(presentation.gameControls.primaryAction, "none");
    assert.equal(presentation.endMatchVisible, true);
    assert.equal(presentation.endMatchConfirmed, true);
  }
});

for (const historical of [false, true]) {
  for (const from of ["spectator", "host", "guest"]) {
    const asGuest = from === "host";
    test(`${from} becoming ${asGuest ? "guest" : "host"} blocks play and wagers until both records arrive in ${historical ? "history" : "live play"}`, () => {
      const h = harness({
        mode: from === "spectator" ? "spectator" : "onlinePlayer",
        playerSideColor: from === "spectator" ? Color.White : Color.Black,
        hasHistory: true,
        boardViewMode: historical ? "historicalView" : "activeLive",
        isGameOver: false,
      });
      if (historical && from !== "spectator")
        h.didDiscoverExistingRematchProposalWaitingForResponse();
      const selection = h.selection();
      const shown = h.state().game;
      const own = match("own", "white");
      const actorUid = asGuest ? "guest" : "player";
      h.didRecoverMyMatch(own, "live", "live", true);
      h.didReceiveMatchUpdates(
        {
          ...update(asGuest ? null : own, "live", asGuest ? own : null),
          actorUid,
        },
        () => true,
      );
      h.didUpdateRematchSeriesMetadata();
      const pending = h.store.getSnapshot();
      assert.equal(h.state().game, shown);
      assert.equal(h.selection(), selection);
      assert.equal(pending.context.didConnect, false);
      assert.equal(pending.context.isWatchOnly, false);
      assert.equal(pending.context.isWaitingForRematchResponse, false);
      assert.equal(pending.presentation.gameControls.automove.visible, false);
      assert.equal(pending.presentation.navigationPhase, "waiting");
      assert.equal(pending.presentation.voiceReactionVisible, false);
      assert.equal(pending.presentation.gameControls.resignVisible, false);
      assert.equal(pending.presentation.gameControls.undo.visible, false);
      assert.equal(pending.presentation.gameControls.timer.mode, "hidden");
      assert.equal(pending.presentation.gameControls.primaryAction, "none");
      assert.equal(pending.presentation.endMatchVisible, false);
      assert.equal(pending.presentation.moveHistoryVisible, true);
      assert.equal(wagerActionsReadOnly(pending.context), true);
      assert.equal(
        deriveGameControlsView(pending).canWagerInCurrentGame,
        false,
      );
      const opponent = match("opponent", "black");
      h.didReceiveMatchUpdates(
        {
          ...update(asGuest ? opponent : own, "live", asGuest ? own : opponent),
          actorUid,
        },
        () => true,
      );
      const ready = h.store.getSnapshot();
      assert.equal(h.selection(), selection);
      assert.equal(h.state().game.id, "opponent");
      assert.equal(ready.context.didConnect, true);
      assert.equal(ready.presentation.gameControls.resignVisible, !historical);
      assert.equal(
        ready.presentation.gameControls.automove.visible,
        !historical,
      );
      assert.equal(ready.presentation.voiceReactionVisible, true);
      assert.equal(
        deriveGameControlsView(ready).canWagerInCurrentGame,
        !historical,
      );
    });
  }
}

test("paired recovery defers model installation and timer resolution to the snapshot handler", () => {
  const h = harness({ didConnect: true, isGameOver: false });
  const before = h.state().game;
  const controls = h.store.getSnapshot().presentation.gameControls;
  h.didRecoverMyMatch(match("own"), "live", "live", true);
  assert.equal(h.state().game, before);
  assert.equal(h.state().didConnect, false);
  assert.equal(h.store.getSnapshot().presentation.gameControls, controls);
  assert.ok(
    !h.events.some(
      ({ name }) => name === "update-timer" || name === "install-game",
    ),
  );
  h.didReceiveMatchUpdates(
    {
      ...update(match("opponent", "black"), "live", match("own")),
      actorUid: "guest",
    },
    () => true,
  );
  assert.equal(h.state().didConnect, true);
  assert.equal(
    h.events.filter(({ name }) => name === "update-timer").length,
    1,
  );
  assert.equal(h.events.filter(({ name }) => name === "hydrate").length, 1);
});

test("a recovered surrender cannot replace a timer victory", () => {
  const h = harness({ isGameOver: false, winnerByTimerColor: Color.Black });
  h.didRecoverMyMatch({ ...match(), status: "surrendered" }, "live", "live");
  assert.equal(h.state().isGameOver, true);
  assert.equal(h.state().winnerByTimerColor, Color.Black);
  assert.equal(h.state().resignedColor, undefined);
  assert.ok(!h.events.some(({ name }) => name === "updateScore"));
});

test("stale recovery is a no-op and invalid recovery retains the role change completed before parsing", () => {
  const stale = harness({ mode: "spectator" });
  const before = stale.store.getSnapshot();
  stale.didRecoverMyMatch(match(), "old-match", "live");
  assert.equal(stale.store.getSnapshot(), before);
  assert.deepEqual(stale.notifications, []);
  assert.deepEqual(stale.events, []);

  const invalid = harness({ mode: "spectator" });
  const game = invalid.state().game;
  invalid.didRecoverMyMatch(match("invalid"), "live", "previous");
  assertFinalNotification(invalid);
  assert.equal(invalid.state().game, game);
  assert.equal(invalid.state().isGameOver, true);
  assert.equal(invalid.state().isWatchOnly, false);
  assert.equal(invalid.state().isReconnect, true);
  assert.equal(invalid.state().didConnect, false);
  assert.equal(
    invalid.events.some(({ name }) => name === "reset-wager"),
    false,
  );
});

test("first hydration publishes final controls only after the match becomes connected", () => {
  const h = harness({
    didConnect: false,
    isReconnect: false,
    isGameOver: false,
  });
  h.didReceiveMatchUpdates(update(match("initial")), () => true);
  assertFinalNotification(h);
  assert.equal(h.state().didConnect, true);
  assert.equal(h.state().isWaitingForInviteToGetAccepted, false);
  const ready = h.events.find(({ name }) => name === "content-ready");
  assert.equal(required(ready).state.didConnect, true);
  assert.equal(required(ready).state.game.id, "initial");
  assert.equal(required(ready).snapshot.context.isOnlineGame, true);
  assert.deepEqual(
    h.events
      .filter(({ name }) =>
        ["hydrate", "processed-count", "remember", "content-ready"].includes(
          name,
        ),
      )
      .map(({ name }) => name),
    ["hydrate", "processed-count", "remember", "content-ready"],
  );
});

test("unavailable hydration and stale match callbacks do not publish or install a model", () => {
  const h = harness({ didConnect: false }, { hydration: false });
  const before = h.store.getSnapshot();
  h.didReceiveMatchUpdates(update(match()), () => true);
  assert.equal(h.state().didConnect, false);
  assert.equal(h.store.getSnapshot(), before);
  assert.deepEqual(h.notifications, []);
  h.events.length = 0;
  h.didReceiveMatchUpdates(update(match(), "old-match"), () => true);
  h.didReceiveMatchUpdates(update(match()), () => false);
  assert.deepEqual(h.events, []);
});

test("session invalidation when content becomes ready suppresses the connection sound", () => {
  const h = harness({
    didConnect: false,
    isReconnect: false,
    isGameOver: false,
  });
  h.onReady = h.invalidate;
  h.didReceiveMatchUpdates(
    update(match("initial"), "live", match("later", "black")),
    () => true,
  );
  assertFinalNotification(h);
  assert.equal(h.events.filter(({ name }) => name === "hydrate").length, 1);
  assert.equal(
    h.events.filter(({ name }) => name === "content-ready").length,
    1,
  );
  assert.equal(h.state().game.id, "initial");
  assert.ok(!h.events.some(({ name }) => name === "sounds"));
});

for (const missing of [false, true]) {
  const status = missing ? "not-found" : "unavailable";
  test(`${status} hides gameplay controls and preserves history and navigation`, () => {
    const h = harness({ isGameOver: false });
    const before = h.store.getSnapshot().presentation;
    const dispatch = h.store.dispatchGameControls;
    assert.equal(before.gameControls.undo.visible, true);
    assert.equal(before.gameControls.resignVisible, true);
    if (!missing) dispatch({ type: "showVictoryClaim" });
    dispatch({
      type: "setConfirmation",
      confirmation: missing ? "resign" : "claim",
    });
    h.notifications.length = 0;
    h.setGameLoadStatus(status);
    assertFinalNotification(h);
    assert.ok(h.events.some(({ name }) => name === "cancel-pending-selection"));
    assert.deepEqual(h.state().currentInputs, []);
    assert.ok(h.events.some(({ name }) => name === "removeHighlights"));
    assert.ok(
      h.events.some(
        ({ name }) => name === "hideItemSelectionOrConfirmationOverlay",
      ),
    );
    assert.equal(h.state().isWaitingForInviteToGetAccepted, false);
    assert.equal(h.state().isReconnect, true);
    assert.equal(h.state().didConnect, false);
    const error = h.events.find(({ name }) => name === "mark-error");
    const { presentation } = required(error).snapshot;
    assert.equal(
      presentation.waitingText,
      missing
        ? "Game not found."
        : "Couldn't load this game. Reload to try again.",
    );
    assert.equal(presentation.homeVisible, true);
    assert.equal(presentation.inviteLinkVisible, false);
    assert.equal(presentation.automatch, "hidden");
    assert.equal(presentation.moveHistoryVisible, true);
    assert.equal(presentation.navigationPhase, before.navigationPhase);
    assert.equal(presentation.endMatchVisible, false);
    assert.equal(presentation.voiceReactionVisible, false);
    const { gameControls } = presentation;
    assert.deepEqual(gameControls.undo, { visible: false, enabled: false });
    assert.equal(gameControls.automove.visible, false);
    assert.equal(gameControls.resignVisible, false);
    assert.equal(gameControls.timer.mode, "hidden");
    assert.equal(gameControls.confirmation, "none");
    assert.ok(h.events.some(({ name }) => name === "hideTimerCountdownDigits"));
  });
}

test("a missing game hides Watching and keeps the selected archive read-only", () => {
  const h = harness({
    boardViewMode: "historicalView",
    mode: "spectator",
  });
  const selection = required(h.selection());
  h.setGameLoadStatus("not-found");
  assert.equal(h.store.getSnapshot().presentation.watchOnlyVisible, false);
  assert.equal(h.state().isWatchOnly, true);
  assert.equal(h.selection(), selection);
  assert.equal(h.state().boardViewMode, "historicalView");
});

test("temporary recovery preserves the selection and disables Undo until the restored position allows it", () => {
  const game = makeGame("undoable");
  assert.equal(game.playFen("l10,5;l9,4").kind, "complete");
  const restored = makeGame("restored");
  assert.equal(restored.playFen("l10,5;l9,4").kind, "complete");
  const h = harness({ isGameOver: false, game }, { hydratedGame: restored });
  assert.equal(
    h.store.getSnapshot().presentation.gameControls.undo.enabled,
    true,
  );
  h.setGameLoadStatus("retrying");
  assert.equal(h.state().currentInputs.length, 1);
  assert.equal(h.store.getSnapshot().presentation.waitingText, "");
  assert.ok(
    !h.events.some(({ name }) => name === "stopMonsBoardAsDisplayAnimations"),
  );
  assert.ok(!h.events.some(({ name }) => name === "removeHighlights"));
  assert.deepEqual(h.store.getSnapshot().presentation.gameControls.undo, {
    visible: true,
    enabled: false,
  });
  h.didRecoverMyMatch(match(), "live", "live", true);
  assert.equal(
    h.store.getSnapshot().presentation.gameControls.undo.enabled,
    false,
  );
  h.didReceiveMatchUpdates(update(match("restored", "black")), () => true);
  assert.equal(h.state().didConnect, true);
  assert.equal(h.state().game, restored);
  assert.equal(
    h.store.getSnapshot().presentation.gameControls.undo.enabled,
    true,
  );
});

test("a scheduled game retry stays silent and preserves the archive", () => {
  const h = harness(
    { boardViewMode: "historicalView" },
    { presentation: { moveHistoryVisible: true } },
  );
  const selection = h.selection();
  h.connection.rematchSeriesEndIsIndicated = () => true;
  h.setGameLoadStatus("retrying");
  assertFinalNotification(h);
  assert.ok(!h.events.some(({ name }) => name === "cancel-pending-selection"));
  assert.equal(h.store.getSnapshot().presentation.waitingText, "");
  h.didRecoverMyMatch(match("last"), "live", "proposal");
  h.didReceiveMatchUpdates(update(match("other", "black")), () => true);
  const { presentation } = h.store.getSnapshot();
  assert.equal(presentation.waitingText, "");
  assert.equal(presentation.endMatchConfirmed, true);
  assert.equal(presentation.moveHistoryVisible, true);
  assert.equal(h.selection(), selection);
  assert.equal(h.state().boardViewMode, "historicalView");
  assert.equal(h.state().isScrubbing, false);
});
