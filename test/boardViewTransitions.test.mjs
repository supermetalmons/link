import { required } from "./fixtures/canonicalData.mjs";
import { createTestSession, testProblem } from "./fixtures/gameSession.mjs";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";
import { Game } from "mons-rules";
import {
  MATCH_TIMER_DURATION_SECONDS,
  MATCH_TIMER_TERMINAL,
  formatMatchTimer,
} from "@mons/shared/timers";
import { createMatchTimerHarness } from "./fixtures/matchTimerHarness.mjs";
import { createRematchViewingHarness } from "./fixtures/rematchViewingHarness.mjs";

registerTypeScriptTestHooks();

const { createGameControlsStore } =
  await import("../src/game/gameControlsStore.ts");
const timerConfig = {
  duration: 60,
  progress: 15,
  startedAt: { wallMs: 1000, monotonicMs: 1000 },
};

const { createBoardInput } = await import("../src/game/boardOrientation.ts");
const { createBoardViewControls, createLiveBoardView } =
  await import("../src/game/boardViewController.ts");
const { createOnlineRematchControls } =
  await import("../src/game/onlineRematchControls.ts");
const { createRematchNavigation } =
  await import("../src/game/rematchNavigation.ts");
const { createHistorySelection } =
  await import("../src/game/moveHistoryViewing.ts");

/**
 * @typedef {import("../src/game/gameControlsModel.ts").BoardViewMode} ViewMode
 * @typedef {import("@mons/shared/game-sessions").HistoricalMatchPair} MatchPair
 * @typedef {import("../src/game/gameControlsModel.ts").GameControlsSnapshot} ControlsSnapshot
 * @typedef {Pick<ReturnType<typeof createTestSession>, "boardViewMode" | "mode" | "isReconnect" | "isGameOver" | "isWaitingForRematchResponse"> & { phase: "playing" | "lobby" }} ViewOptions
 * @typedef {Pick<ReturnType<typeof createTestSession>, "boardViewMode" | "boardRenderSessionId" | "currentInputs"> & { isScrubbing: boolean, flipped: boolean, displayedGame: Game | null, selection: ReturnType<ReturnType<typeof createRematchViewingHarness>["getSelection"]> }} HarnessState
 * @typedef {{ state(): HarnessState, setWaiting(value: boolean): void, wait(): void, restore(): void, prepareLocal(): void, history(matchId: string, pair: MatchPair, game: Game, sessionId: number): boolean, applyUi(): void, selectMove: typeof import("../src/game/gameController.ts").didSelectVerboseTrackingEntity }} HarnessApi
 * @typedef {{ name: string, args: unknown[], state: HarnessState, snapshot: ControlsSnapshot, notifications: number }} RecordedEvent
 */
/** @param {string} id */
const labelledGame = (id) => Object.assign(new Game(), { id });
/** @param {string} matchId @returns {MatchPair} */
const matchPair = (matchId) => ({
  matchId,
  hostPlayerId: "host",
  guestPlayerId: null,
  hostMatch: null,
  guestMatch: null,
});

/** @param {Partial<ViewOptions>} [overrides] @param {{ rejectHistoricalCommit?: boolean; awaitingMatchResult?: boolean; automovePending?: boolean; playerTurn?: boolean }} [options] */
function harness(
  overrides = {},
  {
    rejectHistoricalCommit = false,
    awaitingMatchResult = false,
    automovePending = false,
    playerTurn = false,
  } = {},
) {
  /** @type {RecordedEvent[]} */
  const events = [];
  const session = createTestSession();
  const mode = overrides.mode ?? "onlinePlayer";
  if (overrides.phase === "lobby") session.openLocalBoard({ kind: "lobby" });
  else if (mode === "puzzle") session.selectPuzzle(testProblem);
  else if (mode === "watch") session.openLocalBoard({ kind: "watch" });
  else if (mode === "local" || mode === "bot") session.beginLocalMatch(mode);
  else {
    session.admitOnlineBoard(mode);
    if (overrides.isReconnect) session.reportLoadFailure("retrying");
    session.beginConnection(false);
  }
  if (overrides.isGameOver ?? true)
    session.finishRound({ reason: "timer", winner: "white" });
  if (overrides.isWaitingForRematchResponse)
    session.waitForRematch("requested");
  session.boardRenderSessionId = 5;
  session.currentInputs.push({ i: 1, j: 2, equals: () => false });
  session.boardView.flipOrigin = false;
  const controlsStore = createGameControlsStore(timerConfig);
  /** @type {ControlsSnapshot[]} */
  const observedSnapshots = [];
  const rematchViewing = createRematchViewingHarness({
    boardView: session.boardView,
    selection:
      (overrides.boardViewMode ?? "historicalView") === "historicalView"
        ? { matchId: "old", pair: matchPair("old"), game: labelledGame("old") }
        : null,
  });
  if (overrides.boardViewMode === "waitingLive")
    session.boardView.showWaiting();
  if (rejectHistoricalCommit) {
    rematchViewing.commitSelection = () => false;
  }
  /** @type {HarnessApi | undefined} */
  let api;
  /** @param {string} name @returns {(...args: unknown[]) => void} */
  const record =
    (name) =>
    (...args) => {
      events.push({
        name,
        args,
        state: required(api).state(),
        snapshot: controlsStore.getSnapshot(),
        notifications: observedSnapshots.length,
      });
    };
  let seedingTimer = true;
  const timerHarness = createMatchTimerHarness(
    {
      activeMatchId: "live",
      isOnlineGame: session.isOnlineGame,
      isPlayerSideTurn: playerTurn,
    },
    () => ({
      boardViewMode: seedingTimer ? "historicalView" : session.boardViewMode,
      isReconnect: session.isReconnect,
      isWatchOnly: session.isWatchOnly,
      isGameOver: session.isGameOver,
    }),
    (event) => {
      if (event[0] === "progress") {
        const [, progress, duration, enableWhenTargetReached, timing] = event;
        controlsStore.dispatchGameControls({
          type: "showTimerProgress",
          enableWhenTargetReached,
          config: { ...timing, progress, duration },
        });
      } else if (event[0] === "claim") {
        controlsStore.dispatchGameControls({ type: "showVictoryClaim" });
      } else if (event[0] === "hideButtons") {
        controlsStore.dispatchGameControls({ type: "hideTimers" });
      }
      const [name, ...args] = event;
      record(name === "terminal" ? "restoreTimer" : name)(...args);
    },
  );
  if (session.isGameOver) {
    timerHarness.controller.update(
      true,
      [{ color: "white", timer: MATCH_TIMER_TERMINAL }],
      "live",
    );
  }
  seedingTimer = false;
  const historyGame = new Game();
  for (const move of ["l10,5;l9,4", "l9,4;l8,5"]) {
    assert.equal(historyGame.playFen(move).kind, "complete");
  }
  const board = {
    playerSideMetadata: { uid: "host" },
    setBoardMetadataDisplaySwapped: record("setBoardMetadataDisplaySwapped"),
    setBoardFlipped: record("setBoardFlipped"),
    removeHighlights: record("removeHighlights"),
    hideItemSelectionOrConfirmationOverlay: record(
      "hideItemSelectionOrConfirmationOverlay",
    ),
    stopMonsBoardAsDisplayAnimations: record(
      "stopMonsBoardAsDisplayAnimations",
    ),
    runMonsBoardAsDisplayWaitingAnimation: record(
      "runMonsBoardAsDisplayWaitingAnimation",
    ),
    showBoardPlayersInfo: record("showBoardPlayersInfo"),
    hideBoardPlayersInfo: record("hideBoardPlayersInfo"),
    hideTimerCountdownDigits: record("hideTimerCountdownDigits"),
    hideAllMoveStatuses: record("hideAllMoveStatuses"),
    hasMonsBoardDisplayAnimationRunning: () => false,
  };
  const dependencies = {
    rematchViewing,
    matchTimers: {
      ...timerHarness.controller,
      cancelVictoryClaim() {
        record("cancelTimerVictoryClaim")();
        timerHarness.controller.cancelVictoryClaim();
      },
    },
    batchGameControlsUpdates: controlsStore.batchUpdates,
    session,
    boardViewDebugLogsEnabled: false,
    game: historyGame,
    isPlayerSideTurn: () => timerHarness.context.isPlayerSideTurn,
    getActiveRematchSeriesDescriptor: () => null,
    getArchivePlayerUid: () => board.playerSideMetadata.uid,
    restoreLiveBoardView: () => required(api).restore(),
    Board: board,
    bindDisplayedMatch: () =>
      record("wagerView")(session.boardView.displayedMatchId),
    connection: {
      sendEndMatchIndicator: () => false,
      isAwaitingMatchResult: () => awaitingMatchResult,
      getRematchSeriesDescriptor: () => ({
        matches: [
          {
            isActiveMatch: true,
            isPendingResponse: session.isWaitingForRematchResponse,
          },
        ],
      }),
    },
    activeBoardShouldBeFlipped: () => false,
    getViewedMatchBoardFlipped: () => true,
    syncInviteBotIntoLocalGameButton: record(
      "syncInviteBotIntoLocalGameButton",
    ),
    refreshDisplayedMatchPresentation: record(
      "refreshDisplayedMatchPresentation",
    ),
    triggerMoveHistoryPopupReload: record("triggerMoveHistoryPopupReload"),
    setNewBoard: record("setNewBoard"),
    applyWagerState: record("applyWagerState"),
    markKnownWagerInitialStateReceived: record(
      "markKnownWagerInitialStateReceived",
    ),
    scheduleHistoricalMatchArchiveRefresh: record(
      "scheduleHistoricalMatchArchiveRefresh",
    ),
    hideTimerButtons() {
      record("hideTimerButtons")();
      controlsStore.dispatchGameControls({ type: "hideTimers" });
    },
  };

  const context = Object.assign(dependencies, createBoardInput(dependencies));
  const rematch = Object.assign(context, createOnlineRematchControls(context));
  let ended = false;
  session.bindControls({
    getCurrentSessionId: () => 1,
    isAwaitingMatchResult: () => awaitingMatchResult,
    isSeriesEnded: () => ended,
    updateGameControlsContext(context, facts) {
      controlsStore.publishSession(context, {
        ...facts,
        isPlayerSideTurn: dependencies.isPlayerSideTurn(),
        canEndMatch: context.isOnlineGame && rematch.canEndOnlineMatch(),
        automovePending,
      });
    },
  });
  controlsStore.subscribe(() =>
    observedSnapshots.push(controlsStore.getSnapshot()),
  );
  const controls = Object.assign(rematch, createBoardViewControls(rematch));
  const live = createLiveBoardView(controls);
  const navigation = createRematchNavigation(controls);
  api = {
    state: () => ({
      boardViewMode: session.boardViewMode,
      boardRenderSessionId: session.boardRenderSessionId,
      isScrubbing: session.boardView.isScrubbing,
      currentInputs: session.currentInputs,
      flipped: session.boardView.flipOrigin !== null,
      displayedGame: session.boardView.displayedGame(historyGame),
      selection: rematchViewing.getSelection(),
    }),
    setWaiting: (value) => {
      if (value) session.waitForRematch("requested");
      else session.clearRematch();
    },
    wait: live.enterWaitingLiveView,
    restore: live.restoreLiveBoardView,
    prepareLocal: live.prepareForNewLocalLiveMatch,
    history: (matchId, pair, game, sessionId) =>
      navigation.enterHistoricalView(
        { matchId, pair, game },
        rematchViewing.beginSelection(() =>
          controls.isBoardRenderSessionActive(sessionId),
        ),
        controls.getArchivePlayerUid(),
      ),
    applyUi: controls.applyBoardUiForCurrentView,
    selectMove: createHistorySelection(controls).didSelectVerboseTrackingEntity,
  };
  return {
    ...api,
    historyGame,
    timerHarness,
    syncLiveControls: live.syncLiveControls,
    endSeries() {
      ended = true;
      controls.didReceiveRematchesSeriesEndIndicator();
    },
    controlsStore,
    observedSnapshots,
    events,
    controls: () => controlsStore.getSnapshot().presentation.gameControls,
    presentation: () => controlsStore.getSnapshot().presentation,
    names: () => events.map(({ name }) => name),
  };
}

/** @param {ReturnType<typeof harness>} h @param {ViewMode} mode */
function assertLivePreparation(h, mode) {
  const state = h.state();
  assert.equal(state.boardViewMode, mode);
  assert.equal(state.boardRenderSessionId, 6);
  assert.equal(state.selection, null);
  assert.equal(state.isScrubbing, false);
  assert.equal(state.flipped, false);
  assert.deepEqual(state.currentInputs, []);
  assert.deepEqual(h.names().slice(0, 5), [
    "setBoardMetadataDisplaySwapped",
    "wagerView",
    "removeHighlights",
    "hideItemSelectionOrConfirmationOverlay",
    "setBoardFlipped",
  ]);
  const wagerView = h.events.find(({ name }) => name === "wagerView");
  assert.deepEqual(required(wagerView).args, [null]);
  assert.equal(required(wagerView).state.selection, null);
  assert.equal(required(wagerView).snapshot.context.boardViewMode, mode);
  const flip = h.events.find(({ name }) => name === "setBoardFlipped");
  assert.equal(required(flip).state.isScrubbing, false);
  assert.deepEqual(required(flip).state.currentInputs, []);
}

test("waiting entry clears historical input and orientation before waiting UI and appearance", () => {
  const h = harness({ isWaitingForRematchResponse: true });
  h.wait();
  assert.deepEqual(h.observedSnapshots, [h.controlsStore.getSnapshot()]);
  assert.ok(h.events.every(({ notifications }) => notifications === 0));
  assertLivePreparation(h, "waitingLive");
  assert.equal(
    h.controlsStore.getSnapshot().context.boardViewMode,
    "waitingLive",
  );
  const { gameControls, endMatchVisible, voiceReactionVisible, waitingText } =
    h.presentation();
  assert.equal(endMatchVisible, true);
  assert.equal(voiceReactionVisible, true);
  assert.equal(waitingText, "");
  assert.deepEqual(gameControls.undo, { visible: false, enabled: false });
  assert.equal(gameControls.automove.visible, false);
  assert.equal(gameControls.primaryAction, "none");
  assert.deepEqual(h.names().slice(5), [
    "cancelTimerVictoryClaim",
    "runMonsBoardAsDisplayWaitingAnimation",
    "hideBoardPlayersInfo",
    "hideTimerButtons",
    "hideTimerCountdownDigits",
    "hideAllMoveStatuses",
    "syncInviteBotIntoLocalGameButton",
    "refreshDisplayedMatchPresentation",
    "triggerMoveHistoryPopupReload",
  ]);
});

test("active restoration refreshes appearance before rendering and restores timers before wagers", () => {
  const h = harness();
  h.restore();
  assert.deepEqual(h.observedSnapshots, [h.controlsStore.getSnapshot()]);
  assert.ok(h.events.every(({ notifications }) => notifications === 0));
  const rendered = h.events.find(({ name }) => name === "setNewBoard");
  assert.equal(required(rendered).snapshot.context.boardViewMode, "activeLive");
  assert.equal(
    required(rendered).snapshot.presentation.voiceReactionVisible,
    true,
  );
  assertLivePreparation(h, "activeLive");
  assert.equal(
    h.controlsStore.getSnapshot().context.boardViewMode,
    "activeLive",
  );
  const refreshIndex = h.names().indexOf("refreshDisplayedMatchPresentation");
  assert.deepEqual(h.names().slice(refreshIndex), [
    "refreshDisplayedMatchPresentation",
    "setNewBoard",
    "restoreTimer",
    "applyWagerState",
    "markKnownWagerInitialStateReceived",
    "triggerMoveHistoryPopupReload",
  ]);
  assert.deepEqual(
    required(h.events.find(({ name }) => name === "restoreTimer")).args,
    [true, "white"],
  );
});

test("syncLiveControls restores the reconnect cooldown and publishes once per turn sync", () => {
  const h = harness({
    boardViewMode: "activeLive",
    isGameOver: false,
    isReconnect: true,
  });
  const { controller, context, advance } = h.timerHarness;
  controller.seed("live", [
    { color: "white", timer: { state: "idle" } },
    { color: "black", timer: { state: "idle" } },
  ]);
  context.activeMatchId = "old";
  controller.startCooldown("old");
  advance(3000);
  h.syncLiveControls({ type: "connect", matchId: "live" });
  const cooldown = h.controls().timer.config;
  assert.deepEqual(cooldown, {
    duration: MATCH_TIMER_DURATION_SECONDS,
    progress: 0,
    startedAt: { wallMs: 4_000, monotonicMs: 3_000 },
  });
  assert.equal(h.controls().resignVisible, true);
  context.activeMatchId = "live";
  advance(1500);
  h.syncLiveControls({ type: "connect", matchId: "live" });
  assert.deepEqual(h.controls().timer.config, cooldown);
  assert.equal(h.observedSnapshots.length, 2);

  context.isPlayerSideTurn = true;
  context.turnNumber++;
  h.syncLiveControls({ type: "turn" });
  assert.equal(h.observedSnapshots.length, 3);
  assert.equal(h.controls().timer.mode, "hidden");
  assert.equal(h.controls().undo.visible, true);
  assert.equal(h.controls().automove.visible, true);

  context.isPlayerSideTurn = false;
  context.turnNumber++;
  h.syncLiveControls({ type: "turn" });
  assert.equal(h.observedSnapshots.length, 4);
  assert.equal(h.controls().timer.mode, "progressing");
  assert.deepEqual(h.controls().timer.config, {
    duration: MATCH_TIMER_DURATION_SECONDS,
    progress: 0,
    startedAt: { wallMs: 5_500, monotonicMs: 4_500 },
  });
  assert.equal(h.controls().undo.visible, false);
  assert.equal(h.controls().automove.visible, false);
});

test("spectator turns and inactive boards preserve existing controls", () => {
  for (const overrides of /** @type {const} */ ([
    { mode: "spectator", isGameOver: false },
    {
      mode: "local",
      phase: "lobby",
      isGameOver: false,
    },
    { mode: "onlinePlayer", isGameOver: true },
  ])) {
    const h = harness({ ...overrides, boardViewMode: "activeLive" });
    const before = h.controlsStore.getSnapshot();
    h.syncLiveControls({ type: "restore", timerRestored: false });
    if (overrides.mode === "spectator") {
      h.syncLiveControls({ type: "connect", matchId: "live" });
      h.syncLiveControls({ type: "turn" });
    }
    assert.equal(h.controlsStore.getSnapshot(), before);
    assert.deepEqual(h.observedSnapshots, []);
    assert.deepEqual(h.timerHarness.events, []);
  }
});

test("restoring an opponent's turn resumes the cooldown unless reconnect is missing a timer", () => {
  for (const isReconnect of [false, true]) {
    const h = harness({ isGameOver: false, isReconnect });
    const { controller, advance, events } = h.timerHarness;
    controller.setStash("live", "white", { state: "idle" });
    controller.startCooldown("live");
    advance(3_500);
    h.restore();
    const snapshot = h.controlsStore.getSnapshot();
    assert.deepEqual(h.observedSnapshots, [snapshot]);
    assert.equal(snapshot.presentation.moveHistoryVisible, true);
    assert.equal(h.controls().resignVisible, true);
    assert.equal(
      h.controls().timer.mode,
      isReconnect ? "hidden" : "progressing",
    );
    assert.deepEqual(
      events,
      isReconnect
        ? []
        : [
            [
              "progress",
              0,
              MATCH_TIMER_DURATION_SECONDS,
              true,
              { startedAt: { wallMs: 1_000, monotonicMs: 0 } },
            ],
          ],
    );
  }
});

test("reconnecting and returning from history publish the same controls on either turn", () => {
  for (const playerTurn of [true, false]) {
    const h = harness(
      {
        boardViewMode: "activeLive",
        isGameOver: false,
        isReconnect: true,
      },
      { playerTurn },
    );
    h.timerHarness.controller.seed("live", [
      { color: "white", timer: { state: "idle" } },
      { color: "black", timer: { state: "idle" } },
    ]);
    h.syncLiveControls({ type: "connect", matchId: "live" });
    const connected = h.controlsStore.getSnapshot();
    assert.equal(h.controls().undo.visible, playerTurn);
    assert.equal(h.controls().automove.visible, playerTurn);
    assert.equal(
      h.controls().timer.mode,
      playerTurn ? "hidden" : "progressing",
    );
    assert.equal(h.history("old", matchPair("old"), h.historyGame, 5), true);
    assert.equal(h.controls().undo.visible, false);
    assert.equal(h.controls().resignVisible, false);
    assert.equal(h.controls().timer.mode, "hidden");
    h.observedSnapshots.length = 0;
    h.restore();
    assert.deepEqual(h.observedSnapshots, [connected]);
  }
});

for (const mode of /** @type {const} */ (["onlinePlayer", "spectator"])) {
  test(`returning from an archive keeps ${mode} controls hidden while waiting for the final pair`, () => {
    const h = harness(
      { mode, isGameOver: false },
      { awaitingMatchResult: true },
    );
    const { controller, context, events, timers } = h.timerHarness;
    controller.seed("live", [
      { color: "white", timer: formatMatchTimer(context.turnNumber, 500) },
      { color: "black", timer: { state: "idle" } },
    ]);
    h.restore();
    assertLivePreparation(h, "activeLive");
    assert.ok(h.names().includes("setNewBoard"));
    assert.ok(h.names().includes("applyWagerState"));
    assert.ok(h.names().includes("triggerMoveHistoryPopupReload"));
    h.syncLiveControls({ type: "connect", matchId: "live" });
    context.isPlayerSideTurn = true;
    h.syncLiveControls({ type: "turn" });
    assert.deepEqual(events, []);
    assert.equal(timers.size, 0);
    assert.equal(h.controls().timer.mode, "hidden");
    assert.equal(h.controls().resignVisible, false);
    assert.equal(h.controls().undo.visible, false);
    assert.equal(h.controls().automove.visible, false);
  });
}

test("returning from history keeps timer controls hidden for future or malformed timers", () => {
  for (const timer of [
    formatMatchTimer(6, 11_000),
    { ...formatMatchTimer(4, 11_000), deadlineAtMs: -1 },
  ]) {
    const h = harness({ isGameOver: false });
    const { controller, events, timers } = h.timerHarness;
    controller.update(false, [{ color: "white", timer }], "live");
    h.restore();
    assert.equal(h.controls().timer.mode, "hidden");
    assert.equal(
      events.some(([name]) => name === "progress"),
      false,
    );
    assert.equal(timers.size, 0);
  }
});

test("history restores a running countdown and follows a turn change without giving spectators controls", () => {
  for (const isWatchOnly of [false, true]) {
    const h = harness({
      isGameOver: false,
      mode: isWatchOnly ? "spectator" : "onlinePlayer",
    });
    const { controller, context, timers, events } = h.timerHarness;
    controller.seed("live", [
      { color: "white", timer: formatMatchTimer(context.turnNumber, 11_000) },
      { color: "black", timer: { state: "idle" } },
    ]);
    h.restore();
    const duration = MATCH_TIMER_DURATION_SECONDS;
    assert.deepEqual(events[0], ["countdown", "white", 10]);
    assert.deepEqual(
      events.slice(1),
      isWatchOnly
        ? []
        : [
            [
              "progress",
              duration - 10,
              duration,
              false,
              { deadline: { wallMs: 11_000, monotonicMs: 90_500 } },
            ],
          ],
    );
    assert.equal(
      h.controls().timer.mode,
      isWatchOnly ? "hidden" : "progressing",
    );
    assert.equal(timers.size, isWatchOnly ? 0 : 1);
    assert.equal(h.controls().resignVisible, !isWatchOnly);

    const renderId = h.state().boardRenderSessionId;
    assert.equal(
      h.history("old", matchPair("old"), h.historyGame, renderId),
      true,
    );
    assert.equal(h.controls().timer.mode, "hidden");
    assert.equal(timers.size, 0);
    context.turnNumber++;
    context.activeColor = "white";
    context.isPlayerSideTurn = true;
    h.restore();
    assert.equal(h.controls().timer.mode, "hidden");
    assert.equal(h.controls().undo.visible, !isWatchOnly);
    assert.equal(h.controls().automove.visible, !isWatchOnly);
    assert.equal(
      h.controlsStore.getSnapshot().presentation.voiceReactionVisible,
      !isWatchOnly,
    );
  }
});

test("a timer expiring in history can only offer a claim after returning to live play", () => {
  const h = harness({ isGameOver: false });
  const { controller, context, timers, advance } = h.timerHarness;
  controller.seed("live", [
    { color: "white", timer: formatMatchTimer(context.turnNumber, 11_000) },
    { color: "black", timer: { state: "idle" } },
  ]);
  h.restore();
  assert.equal(h.controls().timer.mode, "progressing");
  const staleClaim = required(timers.values().next().value);
  assert.equal(h.history("old", matchPair("old"), h.historyGame, 6), true);
  assert.equal(timers.size, 0);
  advance(10_000);
  staleClaim.run();
  controller.recheckClaimDeadline();
  assert.equal(h.controls().timer.mode, "hidden");
  h.restore();
  controller.recheckClaimDeadline();
  assert.equal(timers.size, 0);
  assert.equal(h.controls().timer.mode, "claim");
  assert.equal(h.controls().timer.claimEnabled, true);
  assert.equal(h.controls().undo.visible, false);
  assert.equal(h.controls().automove.visible, false);
});

test("local restoration hides Resign in puzzles and disables Automove during the bot's turn", () => {
  for (const { mode, playerTurn, enabled } of /** @type {const} */ ([
    { mode: "bot", playerTurn: false, enabled: false },
    { mode: "bot", playerTurn: true, enabled: true },
    { mode: "local", playerTurn: false, enabled: true },
    { mode: "puzzle", playerTurn: false, enabled: true },
  ])) {
    const session = { mode, isGameOver: false };
    const h = harness(session);
    h.timerHarness.context.isPlayerSideTurn = playerTurn;
    h.controlsStore.updatePresentation({
      voiceReactionVisible: mode !== "bot",
      gameControls: {
        ...h.controls(),
        automove: { visible: true, enabled: !enabled },
      },
    });
    h.restore();
    const { presentation } = h.controlsStore.getSnapshot();
    const direct = harness(
      { ...session, boardViewMode: "activeLive" },
      { playerTurn },
    );
    assert.deepEqual(presentation, direct.presentation());
    assert.equal(presentation.moveHistoryVisible, mode !== "puzzle");
    assert.equal(presentation.voiceReactionVisible, mode === "bot");
    assert.equal(h.controls().undo.visible, true);
    assert.equal(h.controls().resignVisible, mode !== "puzzle");
    assert.deepEqual(h.controls().automove, {
      visible: mode !== "puzzle",
      enabled,
    });
    assert.equal(h.controls().timer.mode, "hidden");
  }
});

test("pending restoration stays waiting without restoring a live board or consuming its timer", () => {
  const h = harness({ isWaitingForRematchResponse: true });
  h.controlsStore.batchUpdates(() => {
    h.restore();
    assert.deepEqual(h.observedSnapshots, []);
    assert.equal(
      h.controlsStore.getSnapshot().context.boardViewMode,
      "waitingLive",
    );
  });
  assert.deepEqual(h.observedSnapshots, [h.controlsStore.getSnapshot()]);
  assertLivePreparation(h, "waitingLive");
  assert.equal(h.names().includes("setNewBoard"), false);
  assert.equal(h.names().includes("restoreTimer"), false);
  h.setWaiting(false);
  h.restore();
  assert.deepEqual(
    required(h.events.find(({ name }) => name === "restoreTimer")).args,
    [true, "white"],
  );
});

test("ending a pending rematch restores the live view and timer in a single controls update", () => {
  const h = harness({ isWaitingForRematchResponse: true });
  h.wait();
  assert.equal(h.state().boardViewMode, "waitingLive");
  assert.equal(
    h.controlsStore.getSnapshot().context.isWaitingForRematchResponse,
    true,
  );
  h.events.length = 0;
  h.observedSnapshots.length = 0;
  h.endSeries();
  assert.equal(h.state().boardViewMode, "activeLive");
  assert.equal(
    h.controlsStore.getSnapshot().context.isWaitingForRematchResponse,
    false,
  );
  assert.equal(h.state().selection, null);
  assert.equal(
    h.controlsStore.getSnapshot().presentation.endMatchConfirmed,
    true,
  );
  assert.equal(h.names().filter((name) => name === "restoreTimer").length, 1);
  assert.ok(h.events.every(({ notifications }) => notifications === 0));
  assert.deepEqual(h.observedSnapshots, [h.controlsStore.getSnapshot()]);
});

test("new local preparation stops after base UI without restoring the previous game's timer or appearance", () => {
  const h = harness({ mode: "local" });
  h.prepareLocal();
  assertLivePreparation(h, "activeLive");
  assert.equal(h.names().at(-1), "syncInviteBotIntoLocalGameButton");
  assert.equal(h.names().includes("refreshDisplayedMatchPresentation"), false);
  assert.equal(h.names().includes("setNewBoard"), false);
  assert.equal(h.names().includes("restoreTimer"), false);
});

test("historical entry installs the selection before effects and renders before archive refresh", () => {
  const h = harness({ boardViewMode: "activeLive" });
  const pair = matchPair("older");
  const historicalGame = labelledGame("older");
  assert.equal(h.history("older", pair, historicalGame, 5), true);
  assert.deepEqual(h.observedSnapshots, [h.controlsStore.getSnapshot()]);
  assert.ok(h.events.every(({ notifications }) => notifications === 0));
  assert.equal(
    required(h.events[0]).snapshot.context.boardViewMode,
    "historicalView",
  );
  const state = h.state();
  assert.equal(state.boardViewMode, "historicalView");
  assert.equal(state.boardRenderSessionId, 6);
  assert.equal(state.flipped, false);
  assert.equal(state.displayedGame, historicalGame);
  assert.deepEqual(h.names().slice(0, 5), [
    "setBoardMetadataDisplaySwapped",
    "setBoardFlipped",
    "wagerView",
    "removeHighlights",
    "hideItemSelectionOrConfirmationOverlay",
  ]);
  assert.equal(
    required(required(h.events[0]).state.selection).matchId,
    "older",
  );
  assert.equal(required(required(h.events[2]).state.selection).pair, pair);
  assert.deepEqual(required(h.events[2]).args, ["older"]);
  assert.equal(required(h.events[3]).state.displayedGame, historicalGame);
  assert.deepEqual(required(h.events[3]).state.currentInputs, []);
  assert.deepEqual(h.names().slice(-5), [
    "applyWagerState",
    "refreshDisplayedMatchPresentation",
    "setNewBoard",
    "scheduleHistoricalMatchArchiveRefresh",
    "triggerMoveHistoryPopupReload",
  ]);
  assert.deepEqual(
    required(
      h.events.find(
        ({ name }) => name === "scheduleHistoricalMatchArchiveRefresh",
      ),
    ).args,
    [],
  );
});

test("a stale historical entry cannot change state or emit effects", () => {
  const h = harness();
  const before = h.state();
  const snapshot = h.controlsStore.getSnapshot();
  assert.equal(
    Reflect.apply(h.history, undefined, ["older", {}, {}, 4]),
    false,
  );
  assert.deepEqual(h.state(), before);
  assert.deepEqual(h.events, []);
  assert.equal(h.controlsStore.getSnapshot(), snapshot);
  assert.deepEqual(h.observedSnapshots, []);
});

test("active local board effects preserve the local rematch and hide online actions", () => {
  const h = harness({ boardViewMode: "activeLive", mode: "local" });
  const before = h.controlsStore.getSnapshot();
  h.applyUi();
  assert.equal(h.controlsStore.getSnapshot(), before);
  assert.equal(h.presentation().endMatchVisible, false);
  assert.equal(h.presentation().voiceReactionVisible, false);
  assert.equal(h.controls().primaryAction, "rematch");
  assert.deepEqual(h.names(), [
    "stopMonsBoardAsDisplayAnimations",
    "showBoardPlayersInfo",
    "syncInviteBotIntoLocalGameButton",
  ]);
});

test("historical UI clears timer claims before presentation and hides controls before board digits", () => {
  const h = harness();
  h.applyUi();
  assert.deepEqual(h.names(), [
    "cancelTimerVictoryClaim",
    "stopMonsBoardAsDisplayAnimations",
    "showBoardPlayersInfo",
    "hideTimerButtons",
    "hideTimerCountdownDigits",
    "hideAllMoveStatuses",
    "syncInviteBotIntoLocalGameButton",
  ]);
  const { presentation } = required(
    h.events.find(({ name }) => name === "hideTimerCountdownDigits"),
  ).snapshot;
  assert.equal(presentation.endMatchVisible, true);
  assert.equal(presentation.endMatchConfirmed, false);
  assert.equal(presentation.voiceReactionVisible, true);
  assert.equal(presentation.waitingText, "");
  assert.equal(presentation.gameControls.primaryAction, "rematch");
  assert.equal(presentation.gameControls.undo.visible, false);
  assert.equal(presentation.gameControls.resignVisible, false);
  assert.equal(presentation.gameControls.timer.mode, "hidden");
});

test("active online controls reflect the viewer's role before board effects", () => {
  for (const isWatchOnly of [false, true]) {
    const h = harness({
      boardViewMode: "activeLive",
      mode: isWatchOnly ? "spectator" : "onlinePlayer",
    });
    h.applyUi();
    assert.deepEqual(h.names(), [
      "stopMonsBoardAsDisplayAnimations",
      "showBoardPlayersInfo",
      "syncInviteBotIntoLocalGameButton",
    ]);
    for (const { snapshot } of h.events) {
      assert.equal(snapshot.presentation.voiceReactionVisible, !isWatchOnly);
      assert.equal(snapshot.presentation.watchOnlyVisible, isWatchOnly);
      assert.equal(snapshot.presentation.waitingText, "");
    }
  }
});

test("switching views clears unavailable confirmations without resetting timer data or pending commands", () => {
  for (const confirmation of /** @type {const} */ ([
    "none",
    "resign",
    "timer",
    "claim",
  ])) {
    for (const boardViewMode of /** @type {const} */ ([
      "activeLive",
      "waitingLive",
      "historicalView",
    ])) {
      const h = harness(
        {
          boardViewMode: "activeLive",
          isGameOver: false,
        },
        { automovePending: true },
      );
      const { dispatchGameControls } = h.controlsStore;
      dispatchGameControls({
        type: "showTimerProgress",
        config: timerConfig,
        enableWhenTargetReached: true,
      });
      dispatchGameControls({
        type: "checkTimerDeadline",
        now: { wallMs: 61000, monotonicMs: 61000 },
      });
      if (confirmation === "claim")
        dispatchGameControls({ type: "showVictoryClaim" });
      dispatchGameControls({ type: "disableVictoryClaim" });
      dispatchGameControls({ type: "setConfirmation", confirmation });
      const initial = h.controls();
      h.observedSnapshots.length = 0;
      if (boardViewMode === "activeLive") {
        h.syncLiveControls({ type: "restore", timerRestored: true });
        h.applyUi();
        assert.equal(h.controls(), initial);
        assert.deepEqual(h.observedSnapshots, []);
      } else if (boardViewMode === "waitingLive") {
        h.wait();
      } else {
        assert.equal(
          h.history("old", matchPair("old"), h.historyGame, 5),
          true,
        );
      }
      const controls = h.controls();
      const active = boardViewMode === "activeLive";
      assert.deepEqual(controls.undo, { visible: false, enabled: false });
      assert.deepEqual(controls.automove, { visible: false, enabled: false });
      assert.equal(controls.primaryAction, "none");
      assert.equal(controls.timer.config, initial.timer.config);
      assert.deepEqual(
        controls.timer,
        active
          ? initial.timer
          : {
              ...initial.timer,
              mode: "hidden",
              startEnabled: false,
            },
      );
      assert.equal(controls.resignVisible, active);
      assert.equal(controls.confirmation, active ? confirmation : "none");
      if (!active)
        assert.deepEqual(h.observedSnapshots, [h.controlsStore.getSnapshot()]);
    }
  }
});

test("scrubbing a live match pins a move without entering an archive", () => {
  const h = harness({ boardViewMode: "activeLive" });
  h.selectMove(0);
  assert.equal(h.state().boardViewMode, "activeLive");
  assert.equal(h.state().isScrubbing, true);
  assert.equal(
    required(h.state().displayedGame).toFen(),
    required(h.historyGame.trackingEntries[0]).fen,
  );
  h.selectMove(h.historyGame.trackingEntries.length - 1);
  assert.equal(h.state().boardViewMode, "activeLive");
  assert.equal(h.state().isScrubbing, false);
});

test("a rejected historical selection preserves the live board and controls", () => {
  const h = harness(
    { boardViewMode: "activeLive" },
    { rejectHistoricalCommit: true },
  );
  const before = h.state();
  const snapshot = h.controlsStore.getSnapshot();
  assert.equal(
    h.history("older", matchPair("older"), labelledGame("older"), 5),
    false,
  );
  assert.deepEqual(h.state(), before);
  assert.deepEqual(h.events, []);
  assert.equal(h.controlsStore.getSnapshot(), snapshot);
  assert.deepEqual(h.observedSnapshots, []);
});
