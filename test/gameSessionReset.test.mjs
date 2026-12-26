import { required } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";

registerTypeScriptTestHooks();

const { createGameControlsStore } =
  await import("../src/game/gameControlsStore.ts");
const { createSessionControlsPresenter } =
  await import("../src/game/sessionControls.ts");
const { createGameControlsContext } =
  await import("../src/game/gameControlsModel.ts");
const { GameSessionState } = await import("../src/game/gameSessionState.ts");
const { createGameSessionHost, createGameSessionLifecycle } =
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
const resolvedAutomatch = { inviteId: required(automatchTarget.inviteId) };

function harness({ waiting = false, snapshotValid = true } = {}) {
  /** @type {Array<[string, ...unknown[]]>} */
  const events = [];
  /** @type {Record<string, unknown>} */
  const ui = {};
  /** @type {Set<(value: Wager | null) => void>} */
  const subscriptions = new Set();
  /** @type {string | null} */
  let wagerMatch = "old";
  /** @type {Wager | null} */
  let wagerSnapshot = { state: "agreed" };
  /** @type {import("../src/game/gameControlsModel.ts").GameControlsContext[]} */
  const contexts = [];
  /** @type {InstanceType<typeof GameSessionState>[]} */
  const sessions = [];
  const controlsStore = createGameControlsStore({
    duration: 60,
    progress: 15,
    requestDate: 1000,
  });
  /**
   * @type {import("../src/game/gameControlsModel.ts").GameControlsSnapshot[]}
   */
  const observedSnapshots = [];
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
  const host = createGameSessionHost((session) => {
    const id = sessions.push(session);
    let watchOnly = false;
    const lifecycle = createGameSessionLifecycle(session, {
      ...createSessionControlsPresenter(controls),
      batch: controlsStore.batchUpdates,
      controls: {
        getCurrentSessionId: () => id,
        isSeriesEnded: () => false,
        updateGameControlsContext(context) {
          controlsStore.updateContext(context);
          contexts.push(context);
          events.push(["context", context]);
          if (watchOnly !== context.isWatchOnly) {
            watchOnly = context.isWatchOnly;
            events.push(["watcher", id, watchOnly]);
          }
        },
      },
      disposeResources: () => events.push(["dispose-resources", id]),
      setIslandButtonDimmed: controls.setIslandButtonDimmed,
      reloadHistory: () => events.push(["reload-history"]),
      setCurrentWagerMatch(matchId) {
        events.push(["wager-match", matchId]);
        if (wagerMatch === matchId) return;
        wagerMatch = matchId;
        wagerSnapshot = null;
        subscriptions.forEach((listener) => listener(wagerSnapshot));
      },
      subscribeToWagerState(listener) {
        events.push(["subscribe", id]);
        subscriptions.add(listener);
        listener(wagerSnapshot);
        return () => {
          events.push(["unsubscribe", id]);
          subscriptions.delete(listener);
        };
      },
      onWagerChange: () => events.push(["wager-notify", id, wagerSnapshot]),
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
        setBotStrengthControlVisible: recordBoard(
          "setBotStrengthControlVisible",
        ),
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
      installSeed: (route) => events.push(["apply-seed", route]),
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
    return { session, ...lifecycle };
  });
  return {
    host,
    go: host.go,
    disposeGameSession: host.disposeGameSession,
    get session() {
      return required(host.current).session;
    },
    sessions,
    controlsStore,
    observedSnapshots,
    contexts,
    events,
    ui,
    subscriptions,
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
}

test("restarting the same route replaces the controller and its session state", async () => {
  const h = harness();
  const initial = h.host.current;
  assert.equal(initial, null);
  await h.go(home);
  const first = required(h.host.current);
  const old = first.session;
  old.transition({
    mode: "spectator",
    isWaitingForRematchResponse: true,
    selectedProblem: oldProblem,
    isGameOver: true,
    boardViewMode: "historicalView",
  });
  old.beginReconnect("old", 123);
  old.currentInputs.push(oldSelection);
  old.botScoreReactionPlayedTurns.add(1);
  old.processedVoiceReactions.add("old");
  old.wagerMatchId = "old";
  old.flashbackMode = true;
  old.cancelRematchScoresPreload = () => h.events.push(["cancel-preload"]);
  h.events.length = 0;

  await h.go(home);
  const current = required(h.host.current);
  assert.notEqual(current, first);
  assert.notEqual(current.session, old);
  assert.equal(old.disposed, true);
  assert.equal(current.session.disposed, false);
  assert.equal(current.session.activeRouteState, home);
  assert.equal(current.session.beginReconnect("old", 124), true);
  assert.deepEqual(current.session.currentInputs, []);
  assert.equal(current.session.processedVoiceReactions.size, 0);
  assert.equal(current.session.botScoreReactionPlayedTurns.size, 0);
  assert.equal(current.session.wagerMatchId, null);
  assert.equal(current.session.flashbackMode, false);
  assert.equal(current.session.selectedProblem, null);
  assert.deepEqual(h.controlsStore.getSnapshot().context, {
    ...createGameControlsContext(),
    sessionId: 2,
  });
  assert.equal(h.ui.setBoardFlipped, false);
  assert.deepEqual(
    h.events.filter(([name]) =>
      ["dispose-resources", "subscribe", "cancel-preload"].includes(name),
    ),
    [["cancel-preload"], ["dispose-resources", 1], ["subscribe", 2]],
  );
});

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

test("disposal releases subscriptions and resets controls once with the outgoing session ID", async () => {
  const h = harness();
  await h.go(invite("old"));
  h.session.transition({ mode: "spectator", isGameOver: true });
  h.publishWager({ state: "agreed" });
  const old = h.session;
  h.events.length = 0;
  h.observedSnapshots.length = 0;
  h.disposeGameSession(home);
  assert.equal(old.disposed, true);
  assert.equal(h.host.current, null);
  assert.equal(h.subscriptions.size, 0);
  assert.deepEqual(h.observedSnapshots, [h.controlsStore.getSnapshot()]);
  assert.deepEqual(h.controlsStore.getSnapshot().context, {
    ...createGameControlsContext(),
    sessionId: 1,
  });
  assert.deepEqual(
    h.events.filter(([name]) =>
      ["unsubscribe", "wager-match", "wager-view", "wager-notify"].includes(
        name,
      ),
    ),
    [
      ["unsubscribe", 1],
      ["wager-match", null],
      ["wager-view", null],
    ],
  );
  assert.deepEqual(
    h.events.filter(([name]) => name === "dispose-resources"),
    [["dispose-resources", 1]],
  );
  h.events.length = 0;
  h.disposeGameSession(home);
  assert.deepEqual(h.events, []);
  assert.equal(h.observedSnapshots.length, 1);
});

test("late wager and control notifications cannot affect the next route", async () => {
  const h = harness();
  await h.go(invite("old"));
  const old = h.session;
  const stale = required(h.subscriptions.values().next().value);
  h.publishWager({ state: "agreed" });
  h.events.length = 0;
  await h.go(invite("new"));
  assert.equal(h.subscriptions.size, 1);
  assert.equal(h.subscriptions.has(stale), false);
  assert.deepEqual(
    h.events.filter(([name]) =>
      ["subscribe", "unsubscribe", "wager-notify"].includes(name),
    ),
    [
      ["unsubscribe", 1],
      ["subscribe", 2],
      ["wager-notify", 2, null],
    ],
  );
  const current = h.controlsStore.getSnapshot();
  h.events.length = 0;
  h.observedSnapshots.length = 0;
  old.transition({ mode: "watch", isGameOver: true });
  old.refreshControls();
  stale({ state: "settled" });
  assert.deepEqual(h.events, []);
  assert.deepEqual(h.observedSnapshots, []);
  assert.equal(h.controlsStore.getSnapshot(), current);
  h.publishWager({ state: "proposed" });
  assert.deepEqual(h.events, [["wager-notify", 2, { state: "proposed" }]]);
});

test("automatch handoff transfers only the waiting invite ID to one new session", async () => {
  const h = harness({ waiting: true });
  await h.go(home);
  const old = h.session;
  old.pendingAutomatch = {
    ...resolvedAutomatch,
    cancellation: Promise.resolve(),
  };
  old.isWaitingForInviteToGetAccepted = true;
  h.events.length = 0;
  const waitingInviteId = h.disposeGameSession(automatchTarget);
  assert.equal(waitingInviteId, resolvedAutomatch.inviteId);
  assert.equal(h.host.current, null);
  assert.equal(h.ui.preserveAnimation, true);
  assert.equal(h.ui.setHomeVisible, true);
  assert.equal(h.ui.setIslandButtonDimmed, true);
  assert.ok(
    !h.events.some(
      ([, method]) =>
        method === "setAutomatchWaitingState" ||
        method === "setAutomatchVisible",
    ),
  );
  h.events.length = 0;
  await h.go(automatchTarget, false, waitingInviteId);
  assert.notEqual(h.session, old);
  assert.deepEqual(
    h.events.find(([name]) => name === "setup-board"),
    ["setup-board", true],
  );
  assert.equal(h.ui.preserveAnimation, false);
  assert.equal(h.session.pendingAutomatch, null);
  assert.equal(h.session.isWaitingForInviteToGetAccepted, true);
  assert.equal(h.ui.setAutomatchWaitingState, true);
  assert.deepEqual(controlCalls(h.events), [
    ["setIslandButtonDimmed", false],
    ...automatchControls,
  ]);
  const setup = h.events.findIndex(([name]) => name === "setup-connection");
  assert.ok(setup >= 0);
  assert.deepEqual(
    h.events
      .slice(setup + 1)
      .filter(([name]) => name === "control" || name === "waiting-animation"),
    [
      ...automatchControls.map((call) => ["control", ...call]),
      ["waiting-animation"],
    ],
  );
  assert.equal(h.controlsStore.getSnapshot().context.isOnlineGame, true);
  assert.equal(h.disposeGameSession(automatchTarget), undefined);
  assert.equal(h.ui.setAutomatchWaitingState, false);
  h.events.length = 0;
  await h.go(automatchTarget);
  assert.equal(h.session.isWaitingForInviteToGetAccepted, false);
  assert.deepEqual(controlCalls(h.events), [
    ["setIslandButtonDimmed", false],
    ...inviteControls,
  ]);
  assert.ok(!h.events.some(([name]) => name === "waiting-animation"));
});

test("an immediate match keeps the loading animation and clears queue controls", async () => {
  const h = harness({ waiting: true });
  await h.go(home);
  h.session.pendingAutomatch = resolvedAutomatch;
  const waitingInviteId = h.disposeGameSession(automatchTarget);
  assert.equal(waitingInviteId, undefined);
  assert.equal(h.ui.preserveAnimation, true);
  await h.go(automatchTarget, false, waitingInviteId);
  assert.equal(h.ui.setAutomatchWaitingState, false);
  assert.equal(h.ui.setAutomatchVisible, false);
  assert.ok(!h.events.some(([name]) => name === "waiting-animation"));
});

test("direct route replacement carries waiting only when joining the queued invite", async () => {
  for (const skipAutojoin of [false, true]) {
    const h = harness({ waiting: true });
    await h.go(home);
    h.session.pendingAutomatch = resolvedAutomatch;
    h.session.isWaitingForInviteToGetAccepted = true;
    await h.go(automatchTarget, skipAutojoin);
    assert.equal(h.session.isWaitingForInviteToGetAccepted, !skipAutojoin);
    assert.equal(h.ui.setAutomatchWaitingState, !skipAutojoin);
    assert.equal(
      h.events.filter(([name]) => name === "waiting-animation").length,
      skipAutojoin ? 0 : 1,
    );
  }
});

test("unrelated routes drop automatch waiting even when the request has resolved", async () => {
  for (const target of [
    home,
    invite("auto_other", true),
    invite("auto_next", false),
  ]) {
    const h = harness({ waiting: true });
    await h.go(home);
    h.session.pendingAutomatch = resolvedAutomatch;
    h.session.isWaitingForInviteToGetAccepted = true;
    assert.equal(h.disposeGameSession(target), undefined);
    assert.equal(h.ui.preserveAnimation, false);
    assert.equal(h.ui.setAutomatchWaitingState, false);
    await h.go(target);
    assert.equal(h.session.isWaitingForInviteToGetAccepted, false);
    assert.ok(!h.events.some(([name]) => name === "waiting-animation"));
  }
});

test("spectator admission suppresses autojoin once without changing the invite route", async () => {
  const h = harness();
  await h.go(automatchTarget, true, resolvedAutomatch.inviteId);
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

test("startup consumes only the exact resolved autojoin invite", async () => {
  for (const target of [automatchTarget, invite("auto_other"), home]) {
    const h = harness();
    await h.go(target, false, "auto_other");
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
    const h = harness({ waiting: scenario.waiting });
    await h.go(scenario.route);
    h.events.length = 0;
    assert.equal(h.disposeGameSession(scenario.next), undefined);
    assert.equal(
      h.ui.preserveAnimation,
      scenario.preserve,
      JSON.stringify(scenario),
    );
    assert.equal(h.ui.setAutomatchWaitingState, false);
    assert.equal(
      Object.hasOwn(h.ui, "setDisplayedBoardSquareTypes"),
      !scenario.preserve,
    );
    if (scenario.preserve) {
      await h.go(required(scenario.next));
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
  required(h.host.current).prepareCompletedMove();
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
  required(h.host.current).prepareCompletedMove();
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
  required(h.host.current).prepareCompletedMove();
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
  test(`${scenario.name} startup publishes one ordered route preset`, async () => {
    const h = harness();
    const before = h.controlsStore.getSnapshot();
    await h.go(scenario.route);
    const after = h.controlsStore.getSnapshot();
    assert.deepEqual(h.observedSnapshots, [after]);
    assert.deepEqual(after.context, h.contexts.at(-1));
    assert.equal(after.context.isOnlineGame, scenario.name === "invite");
    assert.equal(after.context.isWatchOnly, scenario.name === "watch");
    assert.equal(
      h.session.didStartLocalGame,
      scenario.name === "snapshot" || scenario.name === "watch",
    );
    assert.deepEqual(
      h.events.filter(
        ([name]) => name === "apply-seed" || name === "setup-connection",
      ),
      [
        ["apply-seed", scenario.route],
        ["setup-connection", false, scenario.route],
      ],
    );
    assert.equal(
      after.presentation.gameControls.timer.config,
      before.presentation.gameControls.timer.config,
    );
    assert.deepEqual(controlCalls(h.events), [
      ["setIslandButtonDimmed", false],
      ...scenario.controls,
    ]);
    const setup = h.events.findIndex(([name]) => name === "setup-connection");
    const firstControl = h.events.findIndex(
      ([name], /** @type {number} */ index) =>
        index > setup && name === "control",
    );
    const lastControl = h.events.findLastIndex(([name]) => name === "control");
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
  });
}

test("single-use lifecycles reject a second start even after their session is disposed", async () => {
  const h = harness();
  await h.go(home);
  const first = required(h.host.current);
  h.events.length = 0;
  assert.throws(() => first.start(), /game-session-already-used/);
  assert.deepEqual(h.events, []);
  h.disposeGameSession();
  h.events.length = 0;
  assert.throws(() => first.start(), /game-session-already-used/);
  first.dispose();
  assert.deepEqual(h.events, []);
  assert.equal(h.subscriptions.size, 0);
});

test("invalid snapshot startup disposes the failed controller before recovery", async () => {
  /** @type {import("../src/navigation/routeState.ts").RouteState} */
  const route = {
    ...home,
    mode: "snapshot",
    path: "snapshot/bad",
    snapshotId: "bad",
  };
  const h = harness({ snapshotValid: false });
  await assert.rejects(h.go(route), /invalid-snapshot-route/);
  assert.equal(h.host.current, null);
  const failed = required(h.sessions[0]);
  assert.equal(failed.disposed, true);
  assert.equal(h.subscriptions.size, 0);
  assert.deepEqual(
    h.events.filter(([name]) =>
      [
        "load-snapshot",
        "subscribe",
        "unsubscribe",
        "dispose-resources",
      ].includes(name),
    ),
    [
      ["subscribe", 1],
      ["load-snapshot", "bad"],
      ["unsubscribe", 1],
      ["dispose-resources", 1],
    ],
  );
  assert.ok(!h.events.some(([name]) => name === "display-square-types"));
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
  assert.notEqual(h.session, failed);
  assert.equal(h.subscriptions.size, 1);
  assert.equal(h.controlsStore.getSnapshot().context.sessionId, 2);
  assert.deepEqual(h.observedSnapshots, [h.controlsStore.getSnapshot()]);
  assert.equal(
    h.controlsStore.getSnapshot().presentation.inviteLinkVisible,
    true,
  );
});

for (const preserve of [false, true]) {
  test(`disposal preserves command order and cleanup boundaries with automatch preservation ${preserve}`, async () => {
    const h = harness();
    await h.go(home);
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
    assert.equal(
      h.disposeGameSession(automatchTarget),
      preserve ? resolvedAutomatch.inviteId : undefined,
    );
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
      ([name, method]) => name === "control" && method === "showPrimaryAction",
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
  });
}
