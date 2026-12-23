import { Color, Game } from "mons-rules";
import { GameSessionState } from "../src/game/gameSessionState.ts";
import { canonicalMatch } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";
import { createMatchTimerHarness } from "./fixtures/matchTimerHarness.mjs";
import { createRematchViewingHarness } from "./fixtures/rematchViewingHarness.mjs";

registerTypeScriptTestHooks();

const { createGameControlsStore } =
  await import("../src/game/gameControlsStore.ts");
const { createSessionControlsPresenter } =
  await import("../src/game/sessionControls.ts");
const { createRemoteMoveSyncController } =
  await import("../src/game/remoteMoveSyncController.ts");

const { createGameSessionLifecycle } =
  await import("../src/game/gameSessionLifecycle.ts");

const oldProblem = {
  id: "old-problem",
  icon: "",
  label: "Lesson",
  fen: "old",
  description: "",
};
const oldSelection = { i: 0, j: 1, equals: () => false };

/** @typedef {import("../src/connection/connectionModels.ts").MatchWagerState} Wager */
/** @type {import("../src/navigation/routeState.ts").RouteState} */
const home = {
  mode: "home",
  path: "",
  autojoin: false,
  inviteId: null,
  snapshotId: null,
  eventId: null,
};
/** @returns {import("../src/navigation/routeState.ts").RouteState} */
const invite = (inviteId = "next", autojoin = false) => ({
  ...home,
  mode: "invite",
  path: inviteId,
  inviteId,
  autojoin,
});

const automatchTarget = invite("auto_next", true);
const resolvedAutomatch = { inviteId: automatchTarget.inviteId };

/** @param {{pendingAutomatch?: GameSessionState["pendingAutomatch"]; route?: import("../src/navigation/routeState.ts").RouteState; waiting?: boolean; snapshotValid?: boolean}} [options] */
function harness({
  pendingAutomatch = null,
  route = home,
  waiting = false,
  snapshotValid = true,
} = {}) {
  /** @type {Array<[string, ...unknown[]]>} */
  const events = [];
  /** @type {Record<string, unknown>} */
  const ui = {};
  /** @type {Set<(value: Wager | null) => void>} */
  const subscriptions = new Set();
  const pendingTimeouts = new Set([1, 2]);
  /** @type {string | null} */
  let wagerMatch = "old";
  /** @type {Wager | null} */
  let wagerSnapshot = { state: "agreed" };
  /** @type {import("../src/game/gameControlsModel.ts").GameControlsContext[]} */
  const contexts = [];
  const session = new GameSessionState(route);
  const game = new Game();
  session.transition({
    mode: "spectator",
    isWaitingForRematchResponse: true,
    selectedProblem: oldProblem,
    isGameOver: true,
    boardViewMode: "historicalView",
  });
  Object.assign(
    session,
    /** @satisfies {Partial<GameSessionState>} */ ({
      initialWagersMatchId: "old",
      cancelRematchScoresPreload: () =>
        events.push(["preload-cancel", session.initialWagersMatchId]),
      didStartLocalGame: true,
      isReconnect: true,
      didConnect: true,
      isWaitingForInviteToGetAccepted: true,
      pendingAutomatch,
      isInviteBotIntoLocalGameUnavailable: true,
      didMakeFirstLocalPlayerMoveOnLocalBoard: true,
      boardRenderSessionId: 4,
      moveHistoryFlipOverrideEnabled: true,
      moveHistoryFlipOverrideSessionId: 4,
      moveHistoryFlipOverrideBaseBoardFlipped: true,
      flashbackMode: true,
      resignedColor: Color.White,
      winnerByTimerColor: Color.Black,
      currentInputs: [oldSelection],
      wagerOutcomeAnimationAllowed: true,
      wagerMatchId: "old",
      lastReactionTime: 123,
      lastBotMoveTimestamp: 123,
      consecutiveWatchAutomoveWorkerFailures: 3,
    }),
  );
  session.beginReconnect("old", 123);
  session.botScoreReactionPlayedTurns.add(1);
  session.processedVoiceReactions.add("old");
  const controlsStore = createGameControlsStore({
    duration: 60,
    progress: 15,
    requestDate: 1000,
  });
  /**
   * @type {import("../src/game/gameControlsModel.ts").GameControlsSnapshot[]}
   */
  const observedSnapshots = [];
  /** @type {Array<{ name: string; snapshot: import("../src/game/gameControlsModel.ts").GameControlsSnapshot; notifications: number; }>} */
  const observerSnapshots = [];
  const remoteMoveSync = createRemoteMoveSyncController({
    getGame: () => game,
    getActiveMatchId: () => "old",
    createSessionGuard: () => () => true,
    isGameOver: () => session.isGameOver,
    onReplayOutput: () => assert.fail("unexpected replay during reset"),
  });
  remoteMoveSync.setProcessedCounts(5, 4);
  remoteMoveSync.remember(
    canonicalMatch({
      color: "white",
      flatMovesString: Array(6).fill("old").join("-"),
    }),
    "old",
  );
  remoteMoveSync.verifyHistory(
    Object.defineProperty(new Game(), "historyVerified", { value: false }),
    "old",
    "old-white",
    "white",
  );
  const rematchViewing = createRematchViewingHarness({
    selection: {
      matchId: "old",
      pair: {
        matchId: "old",
        hostPlayerId: "host",
        guestPlayerId: null,
        hostMatch: canonicalMatch(),
        guestMatch: null,
      },
      game: new Game(),
    },
  });
  const timerHarness = createMatchTimerHarness({ activeMatchId: null }, () => ({
    isOnlineGame: session.isOnlineGame,
    isReconnect: session.isReconnect,
    isWatchOnly: session.isWatchOnly,
    boardViewMode: session.boardViewMode,
    isGameOver: session.isGameOver,
  }));
  timerHarness.controller.setStash("old", "white", {
    state: "running",
    turnNumber: 4,
    deadlineAtMs: 1000,
  });
  timerHarness.controller.setStash("old", "black", {
    state: "running",
    turnNumber: 4,
    deadlineAtMs: 1000,
  });
  timerHarness.controller.startCooldown("old");
  const capture = (/** @type {string} */ name) => {
    observerSnapshots.push({
      name,
      snapshot: controlsStore.getSnapshot(),
      notifications: observedSnapshots.length,
    });
    events.push([
      name,
      {
        watchOnly: session.isWatchOnly,
        flashback: session.flashbackMode,
        inputs: [...session.currentInputs],
        timer: timerHarness.controller.getMatchId(),
        wager: wagerSnapshot,
        selectedProblem: session.selectedProblem,
        waiting: session.isWaitingForInviteToGetAccepted,
      },
    ]);
  };
  let watchOnly = session.isWatchOnly;
  session.bindControls({
    getCurrentSessionId: () => 1,
    isSeriesEnded: () => false,
    updateGameControlsContext(context) {
      controlsStore.updateContext(context);
      contexts.push(context);
      events.push(["context", context]);
      if (watchOnly !== context.isWatchOnly) {
        watchOnly = context.isWatchOnly;
        capture("watcher");
      }
    },
  });
  events.length = 0;
  controlsStore.subscribe(() =>
    observedSnapshots.push(controlsStore.getSnapshot()),
  );
  const noop = () => {};
  const recordControl = (
    /** @type {string} */ name,
    /** @type {unknown[]} */ ...args
  ) => {
    ui[name] = args[0];
    events.push(["control", name, ...args]);
  };
  /** @template {keyof import("../src/game/gameControlsModel.ts").GameControlsPresentation} K
   * @param {string} name
   * @param {K} field
   */
  const present =
    (name, field) =>
    (
      /** @type {import("../src/game/gameControlsModel.ts").GameControlsPresentation[K]} */ value,
    ) => {
      controlsStore.updatePresentation({ [field]: value });
      recordControl(name, value);
    };
  const { dispatchGameControls } = controlsStore;
  /** @type {Parameters<typeof createSessionControlsPresenter>[0]} */
  const controls = {
    setHomeVisible: present("setHomeVisible", "homeVisible"),
    setNavigationListButtonVisible: present(
      "setNavigationListButtonVisible",
      "navigationVisible",
    ),
    setBotGameOptionVisible: present(
      "setBotGameOptionVisible",
      "botGameVisible",
    ),
    setPlaySamePuzzleAgainButtonVisible: present(
      "setPlaySamePuzzleAgainButtonVisible",
      "replayPuzzleVisible",
    ),
    setWatchOnlyVisible: present("setWatchOnlyVisible", "watchOnlyVisible"),
    showVoiceReactionButton: present(
      "showVoiceReactionButton",
      "voiceReactionVisible",
    ),
    showMoveHistoryButton: present(
      "showMoveHistoryButton",
      "moveHistoryVisible",
    ),
    setEndMatchVisible: present("setEndMatchVisible", "endMatchVisible"),
    setEndMatchConfirmed: present("setEndMatchConfirmed", "endMatchConfirmed"),
    showWaitingStateText: present("showWaitingStateText", "waitingText"),
    setIslandButtonDimmed: (value) =>
      recordControl("setIslandButtonDimmed", value),
    setAutomatchVisible: (value) => recordControl("setAutomatchVisible", value),
    setAutomatchEnabled: (value) => recordControl("setAutomatchEnabled", value),
    setAutomatchWaitingState: (value) =>
      recordControl("setAutomatchWaitingState", value),
    showResignButton() {
      dispatchGameControls({ type: "showResign" });
      recordControl("showResignButton");
    },
    showPrimaryAction(action) {
      dispatchGameControls({ type: "setPrimaryAction", action });
      recordControl("showPrimaryAction", action);
    },
    setUndoVisible(visible) {
      dispatchGameControls({ type: "setUndoVisible", visible });
      recordControl("setUndoVisible", visible);
    },
    setUndoEnabled(enabled) {
      dispatchGameControls({ type: "setUndoEnabled", enabled });
      recordControl("setUndoEnabled", enabled);
    },
    setAutomoveActionVisible(visible) {
      dispatchGameControls({ type: "setAutomoveVisible", visible });
      recordControl("setAutomoveActionVisible", visible);
    },
    setAutomoveActionEnabled(enabled) {
      dispatchGameControls({ type: "setAutomoveEnabled", enabled });
      recordControl("setAutomoveActionEnabled", enabled);
    },
    hideTimerButtons() {
      dispatchGameControls({ type: "hideTimers" });
      recordControl("hideTimerButtons");
    },
    disableAndHideUndoResignAndTimerControls() {
      dispatchGameControls({ type: "hideGameControls" });
      recordControl("disableAndHideUndoResignAndTimerControls");
    },
    setBrushAndNavigationButtonDimmed(dimmed) {
      controlsStore.updatePresentation({
        navigationDimmed: dimmed,
        appearanceDimmed: dimmed,
      });
      recordControl("setBrushAndNavigationButtonDimmed", dimmed);
    },
    setInviteLinkActionVisible(visible) {
      controlsStore.updatePresentation({
        inviteLinkVisible: visible,
        ...(!visible ? { inviteReadyToCopy: false } : {}),
      });
      recordControl("setInviteLinkActionVisible", visible);
    },
  };
  const recordBoard =
    (/** @type {string} */ name) =>
    (/** @type {unknown[]} */ ...args) => {
      ui[name] = args[0];
      events.push(["board", name, ...args]);
    };
  const lifecycle = createGameSessionLifecycle(session, {
    ...createSessionControlsPresenter(controls),
    batch: controlsStore.batchUpdates,
    currentRoute: () => route,
    moves: remoteMoveSync,
    timers: timerHarness.controller,
    clearTimeouts() {
      events.push(["timeouts-clear"]);
      pendingTimeouts.clear();
    },
    resetRematchViewing: rematchViewing.reset,
    setIslandButtonDimmed: controls.setIslandButtonDimmed,
    setAutomatchWaitingState: controls.setAutomatchWaitingState,
    reloadHistory: () => events.push(["reload-history"]),
    setCurrentWagerMatch(matchId) {
      events.push(["wager-match", matchId]);
      if (wagerMatch === matchId) return;
      wagerMatch = matchId;
      wagerSnapshot = null;
      subscriptions.forEach((listener) => listener(wagerSnapshot));
    },
    subscribeToWagerState(listener) {
      events.push(["subscribe"]);
      subscriptions.add(listener);
      listener(wagerSnapshot);
      return () => {
        events.push(["unsubscribe"]);
        subscriptions.delete(listener);
      };
    },
    onWagerChange: () => capture("wager-notify"),
    connection: {
      setWagerViewMatchId(id) {
        events.push(["wager-view", id]);
        subscriptions.forEach((listener) => listener(wagerSnapshot));
      },
      setupConnection: (reconnect, target) =>
        events.push(["setup-connection", reconnect, target]),
      signInIfNeededAndConnectToGame: (id, autojoin) =>
        events.push(["connect", id, autojoin]),
      hasPendingInviteCreationFor: (id) => id === "next",
    },
    board: {
      setBoardMetadataDisplaySwapped: recordBoard(
        "setBoardMetadataDisplaySwapped",
      ),
      async setupGameInfoElements(online) {
        recordBoard("setupGameInfoElements")(online);
      },
      resetPlayersMetadataForSession: recordBoard(
        "resetPlayersMetadataForSession",
      ),
      resetLocalHumanSeriesOpponentAvatar: recordBoard(
        "resetLocalHumanSeriesOpponentAvatar",
      ),
      setBoardFlipped: recordBoard("setBoardFlipped"),
      setBotStrengthControlVisible: recordBoard("setBotStrengthControlVisible"),
      hideTimerCountdownDigits: recordBoard("hideTimerCountdownDigits"),
      hideAllMoveStatuses: recordBoard("hideAllMoveStatuses"),
      setInviteBotButtonVisible: recordBoard("setInviteBotButtonVisible"),
      removeHighlights: recordBoard("removeHighlights"),
      hideItemSelectionOrConfirmationOverlay: recordBoard(
        "hideItemSelectionOrConfirmationOverlay",
      ),
      showRandomEmojisForLoopMode: recordBoard("showRandomEmojisForLoopMode"),
      setupBoard: () => events.push(["setup-board", ui.preserveAnimation]),
      hasMonsBoardDisplayAnimationRunning: () => waiting,
      setPreserveDisplayAnimation(value) {
        ui.preserveAnimation = value;
        events.push(["preserve-animation", value]);
      },
      stopMonsBoardAsDisplayAnimations() {
        events.push(["stop-animation"]);
        if (!ui.preserveAnimation) waiting = false;
      },
      runMonsBoardAsDisplayWaitingAnimation() {
        waiting = true;
        events.push(["waiting-animation"]);
      },
    },
    setupBotStrength: recordBoard("setBotStrengthControlMode"),
    installSeed() {
      remoteMoveSync.clearHistories();
      events.push(["apply-seed"]);
    },
    loadSnapshot(fen) {
      events.push(["load-snapshot", fen]);
      return snapshotValid;
    },
    initializeLocalSeries: () => events.push(["local-history"]),
    dismissNotificationBanner: () => events.push(["dismiss-banner"]),
    renderPieces: noop,
    updateSquareTypes: () => events.push(["display-square-types"]),
    scheduleWatchAutomove: () => events.push(["schedule-watch"]),
    updateScoreAndMoves: () => events.push(["update-move-statuses"]),
    syncBotControls: noop,
    markContentReady: (watch) => events.push(["content-ready", !watch]),
    resetBoardVariant(preserve, wasWaiting) {
      if (!preserve)
        recordControl(
          "setDisplayedBoardSquareTypes",
          wasWaiting ? "legacy-grid" : null,
        );
    },
  });
  return {
    ...lifecycle,
    session,
    rematchViewing,
    remoteMoveSync,
    controlsStore,
    observedSnapshots,
    observerSnapshots,
    contexts,
    events,
    ui,
    subscriptions,
    pendingTimeouts,
    timerHarness,
    publishWager: (/** @type {Wager} */ state) => {
      wagerMatch = "old";
      wagerSnapshot = state;
      subscriptions.forEach((listener) => listener(state));
    },
  };
}

for (const action of /** @type {const} */ (["go", "disposeGameSession"])) {
  test(`${action} clears bot and puzzle controls when returning to the lobby`, async () => {
    for (const mode of /** @type {const} */ (["bot", "puzzle"])) {
      const h = harness();
      await h.go(home);
      h.session.transition({ mode, selectedProblem: oldProblem });
      const before = h.controlsStore.getSnapshot().context;
      assert.equal(before.isOnlineGame, false);
      assert.equal(before.isWatchOnly, false);
      assert.equal(before.isGameWithBot, mode === "bot");
      assert.equal(before.puzzleMode, mode === "puzzle");
      assert.equal(
        before.selectedPuzzleId,
        mode === "puzzle" ? oldProblem.id : null,
      );
      await h[action](home);
      const after = h.controlsStore.getSnapshot().context;
      assert.equal(after.isGameWithBot, false);
      assert.equal(after.puzzleMode, false);
      assert.equal(after.selectedPuzzleId, null);
    }
  });

  test(`${action} clears the dirty session baseline and cancels old work`, async () => {
    const h = harness();
    assert.equal(h.remoteMoveSync.hasPendingMoves(), true);
    await h[action](home);
    assert.equal(h.remoteMoveSync.hasPendingMoves(), false);
    const state = h.session;
    assert.deepEqual(h.observedSnapshots, [h.controlsStore.getSnapshot()]);
    assert.deepEqual(h.contexts.at(-1), {
      sessionId: 1,
      isOnlineGame: false,
      isWatchOnly: false,
      isGameWithBot: false,
      isWaitingForRematchResponse: false,
      puzzleMode: false,
      isGameOver: false,
      boardViewMode: "activeLive",
      isSeriesEnded: false,
      selectedPuzzleId: null,
    });
    assert.deepEqual(h.events.slice(0, 2), [
      ["preload-cancel", null],
      ["timeouts-clear"],
    ]);
    assert.equal(h.pendingTimeouts.size, 0);
    for (const flag of /** @type {const} */ ([
      "isOnlineGame",
      "isGameWithBot",
      "isWaitingForRematchResponse",
      "puzzleMode",
      "didStartLocalGame",
      "isGameOver",
      "isReconnect",
      "didConnect",
      "isWatchOnly",
      "flashbackMode",
    ])) {
      assert.equal(state[flag], false, flag);
    }
    assert.equal(state.boardViewMode, "activeLive");
    assert.equal(state.boardRenderSessionId, 5);
    assert.equal(state.wagerMatchId, null);
    assert.equal(state.wagerOutcomeAnimationAllowed, false);
    assert.equal(h.rematchViewing.getSelection(), null);
    assert.equal(state.moveHistoryFlipOverrideEnabled, false);
    assert.equal(state.botScoreReactionPlayedTurns.size, 0);
    assert.equal(h.session.beginReconnect("old", 124), true);
    assert.deepEqual(state.currentInputs, []);
    assert.equal(state.resignedColor, undefined);
    assert.equal(state.winnerByTimerColor, undefined);
    assert.equal(h.timerHarness.controller.getMatchId(), null);
    assert.equal(h.timerHarness.controller.restore(), false);
    assert.equal(state.cancelRematchScoresPreload, null);
    assert.equal(h.ui.setBoardFlipped, false);
    assert.equal(state.selectedProblem, action === "go" ? oldProblem : null);
  });
}

test("reconnect attempts share a cooldown only within the same invite and session", () => {
  const session = new GameSessionState(home);
  assert.equal(session.beginReconnect("game", 0), true);
  assert.equal(session.beginReconnect("game", 2_999), false);
  assert.equal(session.beginReconnect("game", 3_000), true);
  assert.equal(session.beginReconnect("other", 3_001), true);
  assert.equal(new GameSessionState(home).beginReconnect("other", 3_001), true);
  session.resetReconnectRequest();
  assert.equal(session.beginReconnect("other", 3_002), true);
});

test("wager subscriptions survive repeated startup and are replaced once after disposal", async () => {
  const h = harness();
  await h.go(home);
  await h.go(home);
  assert.equal(h.subscriptions.size, 1);
  assert.equal(h.events.filter(([name]) => name === "subscribe").length, 1);
  h.disposeGameSession(home);
  h.disposeGameSession(home);
  assert.equal(h.subscriptions.size, 0);
  assert.equal(h.events.filter(([name]) => name === "unsubscribe").length, 1);
  assert.equal(
    h.events.filter(([name]) => name === "preload-cancel").length,
    1,
  );
  assert.equal(h.pendingTimeouts.size, 0);
  assert.equal(h.remoteMoveSync.hasPendingMoves(), false);
  assert.equal(h.remoteMoveSync.getProcessedCount("white"), 0);
  assert.equal(h.remoteMoveSync.getProcessedCount("black"), 0);
  assert.equal(h.remoteMoveSync.hasInitializedBothSides(), false);
  assert.equal(h.session.processedVoiceReactions.size, 0);
  h.remoteMoveSync.verifyHistory(
    Object.defineProperties(new Game(), {
      historyVerified: { value: false },
      verifyHistory: {
        value: () => assert.fail("disposed history was retained"),
      },
    }),
    "old",
    "new-black",
    "black",
  );
  await h.go(home);
  assert.equal(h.subscriptions.size, 1);
  assert.equal(h.events.filter(([name]) => name === "subscribe").length, 2);
});

test("startup retains move progress until the disposal lifecycle resets it", async () => {
  const h = harness();
  await h.go(home);
  assert.equal(h.remoteMoveSync.getProcessedCount("white"), 5);
  assert.equal(h.remoteMoveSync.getProcessedCount("black"), 4);
  assert.equal(h.remoteMoveSync.hasInitializedBothSides(), true);
  /** @type {Array<Parameters<Game["verifyHistory"]>[0]>} */
  const histories = [];
  h.remoteMoveSync.verifyHistory(
    Object.defineProperties(new Game(), {
      historyVerified: { value: false },
      verifyHistory: {
        value: (/** @type {Parameters<Game["verifyHistory"]>[0]} */ value) => {
          histories.push(value);
          return false;
        },
      },
    }),
    "old",
    "new-black",
    "black",
  );
  assert.deepEqual(histories, [
    { white: ["old", "white"], black: ["new", "black"] },
  ]);
  h.disposeGameSession(home);
  await h.go(home);
  assert.equal(h.remoteMoveSync.getProcessedCount("white"), 0);
  assert.equal(h.remoteMoveSync.getProcessedCount("black"), 0);
  assert.equal(h.remoteMoveSync.hasInitializedBothSides(), false);
});

for (const [action, pendingAutomatch] of /** @type {const} */ ([
  ["go", false],
  ["go", true],
  ["disposeGameSession", false],
  ["disposeGameSession", true],
])) {
  test(`${action} preserves synchronous wager and watch-only notification ordering with pending automatch ${pendingAutomatch}`, async () => {
    const h = harness();
    await h.go(home);
    const wager = /** @type {const} */ ({ state: "agreed" });
    h.publishWager(wager);
    h.timerHarness.controller.setStash("old", "white", {
      state: "running",
      turnNumber: 4,
      deadlineAtMs: 1000,
    });
    h.session.transition({ mode: "watch", selectedProblem: oldProblem });
    Object.assign(h.session, {
      pendingAutomatch: pendingAutomatch ? resolvedAutomatch : null,
      isWaitingForInviteToGetAccepted: pendingAutomatch,
      flashbackMode: true,
      currentInputs: [oldSelection],
    });
    h.observedSnapshots.length = 0;
    h.observerSnapshots.length = 0;
    h.events.length = 0;
    await h[action](pendingAutomatch ? automatchTarget : home);
    assert.deepEqual(h.observedSnapshots, [h.controlsStore.getSnapshot()]);
    assert.ok(
      h.observerSnapshots.every(({ notifications }) => notifications === 0),
    );
    assert.deepEqual(
      h.observerSnapshots.map(({ name, snapshot }) => [
        name,
        snapshot.context.isWatchOnly,
      ]),
      action === "go"
        ? [
            ["wager-notify", true],
            ["wager-notify", true],
            ["watcher", false],
          ]
        : [["watcher", false]],
    );
    const meaningful = h.events.filter(([name]) =>
      [
        "unsubscribe",
        "wager-match",
        "wager-view",
        "wager-notify",
        "watcher",
      ].includes(name),
    );
    if (action === "go") {
      const cleared = {
        watchOnly: true,
        flashback: false,
        inputs: [],
        timer: "old",
        wager: null,
        selectedProblem: oldProblem,
        waiting: false,
      };
      assert.deepEqual(meaningful, [
        ["wager-match", null],
        ["wager-notify", cleared],
        ["wager-view", null],
        ["wager-notify", cleared],
        ["watcher", { ...cleared, watchOnly: false }],
      ]);
    } else {
      assert.deepEqual(meaningful, [
        ["unsubscribe"],
        [
          "watcher",
          {
            watchOnly: false,
            flashback: true,
            inputs: [oldSelection],
            timer: "old",
            wager,
            selectedProblem: null,
            waiting: pendingAutomatch,
          },
        ],
        ["wager-match", null],
        ["wager-view", null],
      ]);
    }
  });
}

test("automatch waiting survives disposal and is consumed by startup once", async () => {
  const h = harness({ pendingAutomatch: resolvedAutomatch });
  h.disposeGameSession(automatchTarget);
  assert.equal(h.session.pendingAutomatch, resolvedAutomatch);
  assert.equal(h.session.isWaitingForInviteToGetAccepted, true);
  assert.equal(h.ui.preserveAnimation, true);
  assert.equal(h.ui.setHomeVisible, true);
  assert.equal(h.ui.setIslandButtonDimmed, true);
  assert.equal(Object.hasOwn(h.ui, "setAutomatchWaitingState"), false);
  assert.equal(Object.hasOwn(h.ui, "setAutomatchVisible"), false);
  await h.go(automatchTarget);
  assert.deepEqual(
    h.events.find(([name]) => name === "setup-board"),
    ["setup-board", true],
  );
  assert.equal(h.ui.preserveAnimation, false);
  assert.equal(h.session.pendingAutomatch, null);
  assert.equal(h.session.isWaitingForInviteToGetAccepted, true);
  assert.equal(h.ui.setAutomatchWaitingState, true);
  const animationStarts = h.events.filter(
    ([name]) => name === "waiting-animation",
  ).length;
  assert.ok(animationStarts > 0);
  h.disposeGameSession(home);
  assert.equal(h.ui.setAutomatchWaitingState, false);
  await h.go(home);
  assert.equal(h.session.isWaitingForInviteToGetAccepted, false);
  assert.equal(
    h.events.filter(([name]) => name === "waiting-animation").length,
    animationStarts,
  );
});

test("an immediate match keeps the loading animation and clears queue controls", async () => {
  const h = harness({ pendingAutomatch: resolvedAutomatch, waiting: true });
  h.session.isWaitingForInviteToGetAccepted = false;
  h.disposeGameSession(automatchTarget);
  assert.equal(h.ui.preserveAnimation, true);
  assert.equal(h.session.pendingAutomatch, null);
  await h.go(automatchTarget);
  assert.equal(h.ui.setAutomatchWaitingState, false);
  assert.equal(h.ui.setAutomatchVisible, false);
});

test("unrelated routes drop automatch waiting even when the request has resolved", async () => {
  for (const target of [
    home,
    invite("auto_other", true),
    invite("auto_next", false),
  ]) {
    const h = harness({ pendingAutomatch: resolvedAutomatch, waiting: true });
    h.disposeGameSession(target);
    assert.equal(h.session.pendingAutomatch, null);
    assert.equal(h.ui.preserveAnimation, false);
    assert.equal(h.ui.setAutomatchWaitingState, false);
    await h.go(target);
    assert.equal(h.session.isWaitingForInviteToGetAccepted, false);
    assert.ok(!h.events.some(([name]) => name === "waiting-animation"));
  }
});

test("spectator admission suppresses autojoin once without changing the invite route", async () => {
  const h = harness({ pendingAutomatch: resolvedAutomatch });
  await h.go(automatchTarget, true);
  assert.equal(h.session.activeRouteState, automatchTarget);
  assert.equal(h.session.isWaitingForInviteToGetAccepted, false);
  await h.go(automatchTarget);
  assert.deepEqual(
    h.events.filter(
      ([name]) => name === "connect" || name === "setup-connection",
    ),
    [
      ["connect", automatchTarget.inviteId, false],
      ["setup-connection", false, automatchTarget],
    ],
  );
});

test("startup consumes only the exact resolved automatch invite", async () => {
  for (const pendingAutomatch of [
    { inviteId: null },
    { inviteId: "auto_other" },
  ]) {
    const h = harness({ pendingAutomatch });
    await h.go(automatchTarget);
    assert.equal(h.session.pendingAutomatch, null);
    assert.equal(h.session.isWaitingForInviteToGetAccepted, false);
    assert.ok(!h.events.some(([name]) => name === "waiting-animation"));
  }
});

test("manual invite animation is preserved only for a matching pending creation from the lobby", async () => {
  const cases = [
    { route: home, waiting: true, next: invite(), preserve: true },
    { route: home, waiting: true, next: invite("next", true), preserve: false },
    { route: home, waiting: true, next: invite("other"), preserve: false },
    { route: home, waiting: false, next: invite(), preserve: false },
    { route: invite("old"), waiting: true, next: invite(), preserve: false },
    { route: home, waiting: true, next: home, preserve: false },
    { route: home, waiting: true, next: undefined, preserve: false },
  ];
  for (const scenario of cases) {
    const h = harness(scenario);
    h.disposeGameSession(scenario.next);
    assert.equal(
      h.ui.preserveAnimation,
      scenario.preserve,
      JSON.stringify(scenario),
    );
    assert.equal(h.session.isWaitingForInviteToGetAccepted, false);
    assert.equal(h.ui.setAutomatchWaitingState, false);
    assert.equal(
      Object.hasOwn(h.ui, "setDisplayedBoardSquareTypes"),
      !scenario.preserve,
    );
    if (scenario.preserve) {
      await h.go(scenario.next);
      assert.deepEqual(
        h.events.find(([name]) => name === "setup-board"),
        ["setup-board", true],
      );
      assert.equal(h.ui.preserveAnimation, false);
    }
  }
});

/** @param {Array<[string, ...unknown[]]>} events */
const controlCalls = (events) =>
  events.filter(([name]) => name === "control").map(([, ...call]) => call);

test("first local move publishes controls once before clearing inputs", async () => {
  const h = harness();
  await h.go(home);
  h.events.length = 0;
  h.observedSnapshots.length = 0;
  h.session.currentInputs.push(oldSelection);
  h.controlsStore.subscribe(() => {
    assert.equal(h.session.didStartLocalGame, true);
    assert.deepEqual(h.session.currentInputs, [oldSelection]);
  });
  h.prepareCompletedMove();
  const snapshot = h.controlsStore.getSnapshot();
  assert.deepEqual(h.observedSnapshots, [snapshot]);
  assert.deepEqual(h.events.slice(0, 2), [
    ["local-history"],
    ["dismiss-banner"],
  ]);
  assert.equal(h.session.currentInputs.length, 0);
  const { presentation } = snapshot;
  assert.equal(presentation.homeVisible, true);
  assert.equal(presentation.inviteLinkVisible, false);
  assert.equal(presentation.botGameVisible, false);
  assert.equal(presentation.navigationVisible, false);
  assert.equal(presentation.moveHistoryVisible, true);
  assert.equal(presentation.gameControls.undo.visible, true);
  assert.equal(presentation.gameControls.automove.visible, true);
  assert.equal(presentation.gameControls.resignVisible, true);
  h.events.length = 0;
  h.session.currentInputs.push(oldSelection);
  h.prepareCompletedMove();
  assert.strictEqual(h.controlsStore.getSnapshot(), snapshot);
  assert.equal(h.observedSnapshots.length, 1);
  assert.deepEqual(h.events, []);
  assert.deepEqual(h.session.currentInputs, []);
});

test("online moves clear inputs without starting a local game", async () => {
  const h = harness();
  await h.go(invite());
  h.events.length = 0;
  const snapshot = h.controlsStore.getSnapshot();
  h.session.currentInputs.push(oldSelection);
  h.prepareCompletedMove();
  assert.equal(h.session.didStartLocalGame, false);
  assert.deepEqual(h.session.currentInputs, []);
  assert.strictEqual(h.controlsStore.getSnapshot(), snapshot);
  assert.deepEqual(h.events, []);
});

const lobbyControls = [
  ["setInviteLinkActionVisible", true],
  ["setAutomatchVisible", true],
  ["setBotGameOptionVisible", true],
  ["setNavigationListButtonVisible", true],
];
const inviteControls = [
  ["setHomeVisible", true],
  ["setIslandButtonDimmed", true],
  ["setBrushAndNavigationButtonDimmed", true],
  ["setNavigationListButtonVisible", false],
];
const automatchControls = [
  ...inviteControls,
  ["setAutomatchWaitingState", true],
];
/** @type {Array<{name: string; route: import("../src/navigation/routeState.ts").RouteState; controls: unknown[][]; local: boolean}>} */
const routeCases = [
  { name: "home", route: home, controls: lobbyControls, local: true },
  {
    name: "event",
    route: { ...home, mode: "event", path: "event/party", eventId: "party" },
    controls: lobbyControls,
    local: true,
  },
  {
    name: "watch",
    route: { ...home, mode: "watch", path: "watch" },
    controls: [
      ["setHomeVisible", true],
      ["setIslandButtonDimmed", true],
      ["setBrushAndNavigationButtonDimmed", true],
      ["setInviteLinkActionVisible", false],
      ["setAutomatchVisible", false],
      ["setBotGameOptionVisible", false],
      ["setNavigationListButtonVisible", false],
    ],
    local: true,
  },
  {
    name: "snapshot",
    route: {
      ...home,
      mode: "snapshot",
      path: "snapshot/saved",
      snapshotId: "saved",
    },
    controls: [
      ["setHomeVisible", true],
      ["setIslandButtonDimmed", true],
      ["setBrushAndNavigationButtonDimmed", true],
      ["setUndoVisible", true],
      ["setInviteLinkActionVisible", false],
      ["setAutomatchVisible", false],
      ["setBotGameOptionVisible", false],
      ["setNavigationListButtonVisible", false],
      ["setAutomoveActionVisible", true],
      ["showMoveHistoryButton", true],
    ],
    local: true,
  },
  { name: "invite", route: invite(), controls: inviteControls, local: false },
];

for (const scenario of routeCases) {
  test(`${scenario.name} startup preserves ordered controls and unrelated dirty presentation on repeated calls`, async () => {
    const h = harness({ route: scenario.route });
    for (let iteration = 0; iteration < 2; iteration += 1) {
      h.events.length = 0;
      Object.assign(h.ui, {
        setEndMatchVisible: true,
        setEndMatchConfirmed: true,
        setAutomoveActionEnabled: false,
        setUndoEnabled: true,
        setAutomatchEnabled: false,
        showWaitingStateText: "retained",
        showPrimaryAction: "rematch",
      });
      h.controlsStore.updatePresentation({
        endMatchVisible: true,
        endMatchConfirmed: true,
        waitingText: "retained",
      });
      h.controlsStore.dispatchGameControls({
        type: "setAutomoveEnabled",
        enabled: false,
      });
      h.controlsStore.dispatchGameControls({
        type: "setUndoEnabled",
        enabled: true,
      });
      h.controlsStore.dispatchGameControls({
        type: "setPrimaryAction",
        action: "rematch",
      });
      h.observedSnapshots.length = 0;
      const before = h.controlsStore.getSnapshot();
      await h.go(scenario.route);
      const after = h.controlsStore.getSnapshot();
      assert.deepEqual(h.observedSnapshots, after === before ? [] : [after]);
      assert.deepEqual(after.context, h.contexts.at(-1));
      assert.equal(after.presentation.endMatchVisible, true);
      assert.equal(after.presentation.endMatchConfirmed, true);
      assert.equal(after.presentation.waitingText, "retained");
      assert.equal(after.presentation.gameControls.automove.enabled, false);
      assert.equal(after.presentation.gameControls.undo.enabled, true);
      assert.equal(after.presentation.gameControls.primaryAction, "rematch");
      assert.equal(
        after.presentation.gameControls.timer.config,
        before.presentation.gameControls.timer.config,
      );
      assert.deepEqual(controlCalls(h.events), [
        ["setIslandButtonDimmed", false],
        ...scenario.controls,
      ]);
      assert.equal(h.ui.setEndMatchVisible, true);
      assert.equal(h.ui.setEndMatchConfirmed, true);
      assert.equal(h.ui.setAutomoveActionEnabled, false);
      assert.equal(h.ui.setUndoEnabled, true);
      assert.equal(h.ui.setAutomatchEnabled, false);
      assert.equal(h.ui.showWaitingStateText, "retained");
      assert.equal(h.ui.showPrimaryAction, "rematch");
      const setup = h.events.findIndex(([name]) => name === "setup-connection");
      const firstControl = h.events.findIndex(
        ([name], /** @type {number} */ index) =>
          index > setup && name === "control",
      );
      const lastControl = h.events.findLastIndex(
        ([name]) => name === "control",
      );
      const info = h.events.findIndex(
        ([name, method]) =>
          name === "board" && method === "setupGameInfoElements",
      );
      assert.ok(setup < firstControl);
      assert.ok(lastControl < info);
      if (scenario.local) {
        const squares = h.events.findIndex(
          ([name]) => name === "display-square-types",
        );
        assert.ok(setup < squares && squares < firstControl);
      } else {
        const squares = h.events.findIndex(
          ([name]) => name === "display-square-types",
        );
        assert.ok(lastControl < squares && squares < info);
      }
      if (scenario.name === "watch") {
        const watchNotification = h.events.findLastIndex(
          ([name]) => name === "watcher",
        );
        const schedule = h.events.findIndex(
          ([name]) => name === "schedule-watch",
        );
        assert.ok(
          lastControl < watchNotification && watchNotification < schedule,
        );
        assert.equal(h.session.isWatchOnly, true);
      }
      if (scenario.name === "snapshot") {
        const load = h.events.findIndex(([name]) => name === "load-snapshot");
        assert.ok(setup < load && load < firstControl);
      }
    }
  });
}

test("invalid snapshot startup throws before route controls and board completion", async () => {
  /** @type {import("../src/navigation/routeState.ts").RouteState} */
  const route = {
    ...home,
    mode: "snapshot",
    path: "snapshot/bad",
    snapshotId: "bad",
  };
  const h = harness({ route, snapshotValid: false });
  await assert.rejects(h.go(route), /invalid-snapshot-route/);
  assert.deepEqual(h.observedSnapshots, [h.controlsStore.getSnapshot()]);
  assert.deepEqual(controlCalls(h.events), [["setIslandButtonDimmed", false]]);
  assert.deepEqual(h.events.at(-1), ["load-snapshot", "bad"]);
  assert.equal(
    h.events.some(
      ([name, method]) =>
        name === "board" && method === "setupGameInfoElements",
    ),
    false,
  );
  assert.equal(
    h.events.some(([name]) => name === "content-ready"),
    false,
  );
  h.observedSnapshots.length = 0;
  await h.go(home);
  assert.deepEqual(h.observedSnapshots, [h.controlsStore.getSnapshot()]);
  assert.equal(
    h.controlsStore.getSnapshot().presentation.inviteLinkVisible,
    true,
  );
});

test("automatch invite startup retains both waiting commands and their animation boundaries", async () => {
  const h = harness({
    route: automatchTarget,
    pendingAutomatch: resolvedAutomatch,
  });
  await h.go(automatchTarget);
  assert.deepEqual(controlCalls(h.events), [
    ["setIslandButtonDimmed", false],
    ...automatchControls,
    ...inviteControls,
    ["setAutomatchWaitingState", true],
  ]);
  const connection = h.events.findIndex(
    ([name]) => name === "setup-connection",
  );
  const controlsAndAnimations = h.events
    .slice(connection + 1)
    .filter(([name]) => name === "control" || name === "waiting-animation");
  assert.deepEqual(controlsAndAnimations, [
    ...automatchControls.map((call) => ["control", ...call]),
    ["waiting-animation"],
    ...inviteControls.map((call) => ["control", ...call]),
    ["control", "setAutomatchWaitingState", true],
    ["waiting-animation"],
  ]);
  const contexts = h.events
    .slice(connection + 1)
    .filter(([name]) => name === "context");
  const { context } = h.controlsStore.getSnapshot();
  assert.deepEqual(contexts, [["context", context]]);
  assert.equal(context.isOnlineGame, true);
  assert.equal(h.session.pendingAutomatch, null);
  h.events.length = 0;
  await h.go(automatchTarget);
  assert.deepEqual(controlCalls(h.events), [
    ["setIslandButtonDimmed", false],
    ...inviteControls,
  ]);
  assert.equal(
    h.events.some(([name]) => name === "waiting-animation"),
    false,
  );
});

for (const preserve of [false, true]) {
  test(`disposal preserves command order and cleanup boundaries with automatch preservation ${preserve}`, async () => {
    const h = harness();
    await h.go(home);
    for (let iteration = 0; iteration < 2; iteration += 1) {
      h.session.pendingAutomatch = preserve ? resolvedAutomatch : null;
      h.session.isWaitingForInviteToGetAccepted = preserve;
      h.session.transition({ mode: "watch" });
      Object.assign(h.ui, {
        setAutomatchVisible: true,
        setAutomatchWaitingState: true,
        setAutomatchEnabled: false,
        setUndoVisible: true,
        setAutomoveActionVisible: true,
        setAutomoveActionEnabled: false,
        setUndoEnabled: true,
        setWatchOnlyVisible: true,
        showVoiceReactionButton: true,
        showMoveHistoryButton: true,
        setEndMatchVisible: true,
        setEndMatchConfirmed: true,
        showWaitingStateText: "old",
        showPrimaryAction: "rematch",
      });
      h.controlsStore.updatePresentation({
        watchOnlyVisible: true,
        voiceReactionVisible: true,
        moveHistoryVisible: true,
        endMatchVisible: true,
        endMatchConfirmed: true,
        waitingText: "old",
      });
      h.controlsStore.dispatchGameControls({
        type: "setUndoVisible",
        visible: true,
      });
      h.controlsStore.dispatchGameControls({
        type: "setUndoEnabled",
        enabled: true,
      });
      h.controlsStore.dispatchGameControls({
        type: "setAutomoveVisible",
        visible: true,
      });
      h.controlsStore.dispatchGameControls({
        type: "setAutomoveEnabled",
        enabled: false,
      });
      h.controlsStore.dispatchGameControls({
        type: "setPrimaryAction",
        action: "rematch",
      });
      h.observedSnapshots.length = 0;
      h.events.length = 0;
      h.disposeGameSession(automatchTarget);
      assert.deepEqual(h.observedSnapshots, [h.controlsStore.getSnapshot()]);
      const { presentation } = h.controlsStore.getSnapshot();
      assert.equal(presentation.watchOnlyVisible, false);
      assert.equal(presentation.voiceReactionVisible, false);
      assert.equal(presentation.moveHistoryVisible, false);
      assert.equal(presentation.endMatchVisible, false);
      assert.equal(presentation.endMatchConfirmed, false);
      assert.equal(presentation.waitingText, "");
      assert.deepEqual(presentation.gameControls.undo, {
        visible: false,
        enabled: false,
      });
      assert.deepEqual(presentation.gameControls.automove, {
        visible: false,
        enabled: true,
      });
      assert.equal(presentation.gameControls.primaryAction, "none");
      assert.deepEqual(controlCalls(h.events), [
        ["setIslandButtonDimmed", preserve],
        ["setHomeVisible", preserve],
        ["setInviteLinkActionVisible", false],
        ...(!preserve ? [["setAutomatchVisible", false]] : []),
        ["setBotGameOptionVisible", false],
        ["setNavigationListButtonVisible", false],
        ["setPlaySamePuzzleAgainButtonVisible", false],
        ...(!preserve
          ? [
              ["setAutomatchWaitingState", false],
              ["setAutomatchEnabled", true],
            ]
          : []),
        ["setBrushAndNavigationButtonDimmed", preserve],
        ["setUndoVisible", false],
        ["setAutomoveActionVisible", false],
        ["setAutomoveActionEnabled", true],
        ["setUndoEnabled", false],
        ["setWatchOnlyVisible", false],
        ["showVoiceReactionButton", false],
        ["showMoveHistoryButton", false],
        ["hideTimerButtons"],
        ["disableAndHideUndoResignAndTimerControls"],
        ["setEndMatchVisible", false],
        ["setEndMatchConfirmed", false],
        ["showWaitingStateText", ""],
        ["showPrimaryAction", "none"],
        ...(!preserve ? [["setDisplayedBoardSquareTypes", null]] : []),
      ]);
      assert.equal(h.ui.setAutomatchVisible, preserve);
      assert.equal(h.ui.setAutomatchWaitingState, preserve);
      assert.equal(h.ui.setAutomatchEnabled, !preserve);
      const notifications = h.events.findLastIndex(
        ([name]) => name === "watcher" || name === "wager-view",
      );
      const controls = h.events.findIndex(
        ([name, method]) => name === "control" && method === "setHomeVisible",
      );
      const clearedPrimary = h.events.findIndex(
        ([name, method]) =>
          name === "control" && method === "showPrimaryAction",
      );
      const animation = h.events.findIndex(
        ([name]) => name === "preserve-animation",
      );
      const cleanup = h.events.findIndex(
        ([name, method]) =>
          name === "board" && method === "hideTimerCountdownDigits",
      );
      assert.ok(notifications < controls);
      assert.ok(clearedPrimary < animation && animation < cleanup);
      assert.deepEqual(h.events.at(-1), ["reload-history"]);
    }
  });
}
