import { required } from "./fixtures/canonicalData.mjs";
import { showTestArchive, testProblem } from "./fixtures/gameSession.mjs";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";

registerTypeScriptTestHooks();

const { createGameControlsStore } =
  await import("../src/game/gameControlsStore.ts");
const { createGameControlsContext } =
  await import("../src/game/gameControlsModel.ts");
const { GameSessionState } = await import("../src/game/gameSessionState.ts");
const { createGameSessionHost, createGameSessionLifecycle } =
  await import("../src/game/gameSessionLifecycle.ts");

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

function harness({
  waiting = false,
  snapshotValid = true,
  snapshotFinished = false,
} = {}) {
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
    startedAt: { wallMs: 1000, monotonicMs: 1000 },
  });
  /**
   * @type {import("../src/game/gameControlsModel.ts").GameControlsSnapshot[]}
   */
  const observedSnapshots = [];
  controlsStore.subscribe(() =>
    observedSnapshots.push(controlsStore.getSnapshot()),
  );
  const noop = () => {};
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
      batch: controlsStore.batchUpdates,
      controls: {
        getCurrentSessionId: () => id,
        isAwaitingMatchResult: () => false,
        isSeriesEnded: () => false,
        updateGameControlsContext(context, facts) {
          controlsStore.publishSession(context, facts);
          contexts.push(context);
          events.push(["controls", controlsStore.getSnapshot()]);
          if (watchOnly !== context.isWatchOnly) {
            watchOnly = context.isWatchOnly;
            events.push(["watcher", id, watchOnly]);
          }
        },
      },
      disposeResources: () => events.push(["dispose-resources", id]),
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
      wagerClient: {
        setWagerViewMatchId(id) {
          events.push(["wager-view", id]);
          subscriptions.forEach((listener) => listener(wagerSnapshot));
        },
      },
      connection: {
        setupConnection: (reconnect, target) =>
          events.push(["setup-connection", reconnect, target]),
        signInIfNeededAndConnectToGame: (id, autojoin) =>
          events.push(["connect", id, autojoin]),
      },
      inviteClient: {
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
        setBotStrengthControlVisible: recordBoard(
          "setBotStrengthControlVisible",
        ),
        showRandomEmojisForLoopMode: recordBoard("showRandomEmojisForLoopMode"),
        setupBoard() {
          events.push(["setup-board", ui.preserveAnimation]);
          ui.preserveAnimation = false;
        },
        hasMonsBoardDisplayAnimationRunning: () => waiting,
        dispose(target) {
          ui.preserveAnimation = !!target;
          events.push(["dispose-board", target]);
          if (!target) waiting = false;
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
        return snapshotValid
          ? { winner: snapshotFinished ? "white" : undefined }
          : null;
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
          recordBoard("setDisplayedBoardSquareTypes")(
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
    presentation: () => controlsStore.getSnapshot().presentation,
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
      if (mode === "puzzle") h.session.selectPuzzle(testProblem);
      else h.session.beginLocalMatch("bot");
      const before = h.controlsStore.getSnapshot().context;
      assert.equal(before.isOnlineGame, false);
      assert.equal(before.isWatchOnly, false);
      assert.equal(before.isGameWithBot, mode === "bot");
      assert.equal(before.puzzleMode, mode === "puzzle");
      assert.equal(
        before.selectedPuzzleId,
        mode === "puzzle" ? testProblem.id : null,
      );
      await h[action](home);
      const after = h.controlsStore.getSnapshot().context;
      assert.equal(after.isGameWithBot, false);
      assert.equal(after.puzzleMode, false);
      assert.equal(after.selectedPuzzleId, null);
      assertRouteControls(
        h.presentation(),
        action === "go" ? "lobby" : "inactive",
      );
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
  showTestArchive(old);
  old.boardView.openHistory();
  old.admitOnlineBoard("spectator");
  old.finishRound({ reason: "score", winner: "white" });
  old.waitForRematch("discovered");
  old.beginReconnect("old", 123);
  old.currentInputs.push(oldSelection);
  old.botScoreReactionPlayedTurns.add(1);
  old.processedVoiceReactions.add("old");
  old.boardView.installLiveMatch("old");
  old.cancelRematchScoresPreload = () => h.events.push(["cancel-preload"]);
  h.events.length = 0;

  await h.go(home);
  const current = required(h.host.current);
  assert.notEqual(current, first);
  assert.notEqual(current.session, old);
  assert.equal(old.disposed, true);
  assert.equal(old.boardView.historyOpen, false);
  assert.equal(old.boardView.archive, null);
  assert.equal(old.boardView.liveMatchId, null);
  assert.equal(current.session.disposed, false);
  assert.notEqual(old.boardView, current.session.boardView);
  assert.equal(current.session.boardView.historyOpen, false);
  assert.equal(current.session.activeRouteState, home);
  assert.equal(current.session.beginReconnect("old", 124), true);
  assert.deepEqual(current.session.currentInputs, []);
  assert.equal(current.session.processedVoiceReactions.size, 0);
  assert.equal(current.session.botScoreReactionPlayedTurns.size, 0);
  assert.equal(current.session.boardView.liveMatchId, null);
  assert.equal(current.session.boardView.isLivePosition, true);
  assert.equal(current.session.boardView.archive, null);
  assert.equal(current.session.selectedProblem, null);
  assert.deepEqual(h.controlsStore.getSnapshot().context, {
    ...createGameControlsContext(),
    sessionId: 2,
  });
  assert.deepEqual(
    h.events.filter(([name]) => name === "dispose-board"),
    [["dispose-board", null]],
  );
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
  h.session.admitOnlineBoard("spectator");
  h.session.finishRound({ reason: "score", winner: "white" });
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
  old.openLocalBoard({ kind: "watch" });
  old.finishRound({ reason: "score", winner: "white" });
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
  old.showInvitePhase("automatch");
  assertRouteControls(h.presentation(), "automatch");
  h.events.length = 0;
  const waitingInviteId = h.disposeGameSession(automatchTarget);
  assert.equal(waitingInviteId, resolvedAutomatch.inviteId);
  assert.equal(h.host.current, null);
  assert.equal(h.ui.preserveAnimation, true);
  assertRouteControls(h.presentation(), "automatch");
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
  assert.equal(h.session.boardView.mode, "waitingLive");
  assertRouteControls(h.presentation(), "automatch");
  const setup = h.events.findIndex(([name]) => name === "setup-connection");
  const controls = h.events.findIndex(
    ([name, value]) =>
      name === "controls" && value === h.controlsStore.getSnapshot(),
  );
  const animation = h.events.findIndex(
    ([name]) => name === "waiting-animation",
  );
  assert.ok(setup >= 0 && setup < controls && controls < animation);
  assert.equal(h.controlsStore.getSnapshot().context.isOnlineGame, true);
  assert.equal(h.disposeGameSession(automatchTarget), undefined);
  assert.equal(h.presentation().automatch, "hidden");
  h.events.length = 0;
  await h.go(automatchTarget);
  assert.equal(h.session.isWaitingForInviteToGetAccepted, false);
  assertRouteControls(h.presentation(), "invite");
  assert.ok(!h.events.some(([name]) => name === "waiting-animation"));
});

test("an immediate match keeps the loading animation and clears queue controls", async () => {
  const h = harness({ waiting: true });
  await h.go(home);
  h.session.showInvitePhase("automatch");
  h.session.pendingAutomatch = resolvedAutomatch;
  const waitingInviteId = h.disposeGameSession(automatchTarget);
  assert.equal(waitingInviteId, undefined);
  assert.equal(h.ui.preserveAnimation, true);
  await h.go(automatchTarget, false, waitingInviteId);
  assertRouteControls(h.presentation(), "invite");
  assert.ok(!h.events.some(([name]) => name === "waiting-animation"));
});

test("direct route replacement carries waiting only when joining the queued invite", async () => {
  for (const skipAutojoin of [false, true]) {
    const h = harness({ waiting: true });
    await h.go(home);
    h.session.showInvitePhase("automatch");
    h.session.pendingAutomatch = resolvedAutomatch;
    h.session.isWaitingForInviteToGetAccepted = true;
    await h.go(automatchTarget, skipAutojoin);
    assert.equal(h.session.isWaitingForInviteToGetAccepted, !skipAutojoin);
    assertRouteControls(
      h.presentation(),
      skipAutojoin ? "invite" : "automatch",
    );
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
    h.session.showInvitePhase("automatch");
    h.session.pendingAutomatch = resolvedAutomatch;
    h.session.isWaitingForInviteToGetAccepted = true;
    assert.equal(h.disposeGameSession(target), undefined);
    assert.equal(h.ui.preserveAnimation, false);
    assert.equal(h.presentation().automatch, "hidden");
    await h.go(target);
    assert.equal(h.session.isWaitingForInviteToGetAccepted, false);
    assertRouteControls(
      h.presentation(),
      target.mode === "home" ? "lobby" : "invite",
    );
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
    assertRouteControls(
      h.presentation(),
      target.mode === "home" ? "lobby" : "invite",
    );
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
    assert.equal(h.presentation().automatch, "hidden");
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
  assert.equal(presentation.navigationDimmed, true);
  assert.equal(presentation.appearanceDimmed, true);
  assert.equal(presentation.automatch, "hidden");
  assert.equal(presentation.inviteLinkVisible, false);
  assert.equal(presentation.botGameVisible, false);
  assert.equal(presentation.navigationPhase, "playing");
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

/**
 * @param {import("../src/game/gameControlsModel.ts").GameControlsPresentation} presentation
 * @param {"lobby" | "snapshot" | "watch" | "invite" | "automatch" | "inactive"} route
 */
function assertRouteControls(presentation, route) {
  const lobby = route === "lobby";
  const dimmed = !lobby && route !== "inactive";
  const snapshot = route === "snapshot";
  assert.equal(presentation.homeVisible, dimmed);
  assert.equal(presentation.navigationDimmed, dimmed);
  assert.equal(presentation.appearanceDimmed, dimmed);
  assert.equal(
    presentation.navigationPhase,
    route === "lobby" || route === "inactive"
      ? route
      : snapshot || route === "watch"
        ? "playing"
        : "waiting",
  );
  assert.equal(presentation.inviteLinkVisible, lobby);
  assert.equal(presentation.inviteReadyToCopy, false);
  assert.equal(
    presentation.automatch,
    lobby ? "available" : route === "automatch" ? "waiting" : "hidden",
  );
  assert.equal(presentation.botGameVisible, lobby);
  assert.equal(presentation.moveHistoryVisible, snapshot);
  assert.equal(presentation.watchOnlyVisible, false);
  assert.equal(presentation.voiceReactionVisible, false);
  assert.equal(presentation.replayPuzzleVisible, false);
  assert.equal(presentation.endMatchVisible, false);
  assert.equal(presentation.endMatchConfirmed, false);
  assert.equal(presentation.waitingText, "");
  assert.equal(presentation.matchRepairStalled, false);
  const { gameControls } = presentation;
  assert.equal(gameControls.primaryAction, "none");
  assert.equal(gameControls.undo.visible, snapshot);
  assert.equal(gameControls.automove.visible, snapshot);
  assert.equal(gameControls.resignVisible, false);
  assert.equal(gameControls.timer.mode, "hidden");
  assert.equal(gameControls.confirmation, "none");
}

/** @type {import("../src/navigation/routeState.ts").RouteState[]} */
const routeCases = [
  home,
  { ...home, mode: "event", path: "event/party", eventId: "party" },
  { ...home, mode: "watch", path: "watch" },
  { ...home, mode: "snapshot", path: "snapshot/saved", snapshotId: "saved" },
  invite(),
];

for (const route of routeCases) {
  test(`${route.mode} startup prepares controls before board info and publishes once`, async () => {
    const h = harness();
    const before = h.controlsStore.getSnapshot();
    await h.go(route);
    const after = h.controlsStore.getSnapshot();
    assert.deepEqual(h.observedSnapshots, [after]);
    assert.deepEqual(after.context, h.contexts.at(-1));
    assert.equal(after.context.isOnlineGame, route.mode === "invite");
    assert.equal(after.context.isWatchOnly, route.mode === "watch");
    assert.equal(
      h.session.didStartLocalGame,
      route.mode === "snapshot" || route.mode === "watch",
    );
    assert.deepEqual(
      h.events.filter(
        ([name]) => name === "apply-seed" || name === "setup-connection",
      ),
      [
        ["apply-seed", route],
        ["setup-connection", false, route],
      ],
    );
    assert.equal(
      after.presentation.gameControls.timer.config,
      before.presentation.gameControls.timer.config,
    );
    assertRouteControls(
      after.presentation,
      route.mode === "home" || route.mode === "event" ? "lobby" : route.mode,
    );
    const setup = h.events.findIndex(([name]) => name === "setup-connection");
    const controls = h.events.findIndex(
      ([name, value]) => name === "controls" && value === after,
    );
    const info = h.events.findIndex(
      ([name, method]) =>
        name === "board" && method === "setupGameInfoElements",
    );
    assert.ok(setup < controls && controls < info);
    const squares = h.events.findIndex(
      ([name]) => name === "display-square-types",
    );
    if (route.mode === "invite") {
      assert.ok(controls < squares && squares < info);
    } else {
      assert.ok(setup < squares && squares < controls);
    }
    if (route.mode === "watch") {
      const watchNotification = h.events.findLastIndex(
        ([name]) => name === "watcher",
      );
      const schedule = h.events.findIndex(
        ([name]) => name === "schedule-watch",
      );
      assert.ok(controls < watchNotification && watchNotification < schedule);
      assert.equal(h.session.isWatchOnly, true);
    }
    if (route.mode === "snapshot") {
      const load = h.events.findIndex(([name]) => name === "load-snapshot");
      assert.ok(setup < load && load < controls);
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
  test(`disposal clears controls before board cleanup with automatch preservation ${preserve}`, async () => {
    const h = harness();
    await h.go(home);
    h.session.pendingAutomatch = preserve ? resolvedAutomatch : null;
    h.session.isWaitingForInviteToGetAccepted = preserve;
    h.session.openLocalBoard({ kind: "watch" });
    h.session.showInvitePhase("automatch");
    const { timer } = h.presentation().gameControls;
    h.controlsStore.updatePresentation({
      gameControls: {
        undo: { visible: true, enabled: true },
        automove: { visible: true, enabled: false },
        primaryAction: "rematch",
        resignVisible: true,
        confirmation: "resign",
        timer: { ...timer, mode: "progressing", startEnabled: true },
      },
      matchRepairStalled: true,
      watchOnlyVisible: true,
      voiceReactionVisible: true,
      moveHistoryVisible: true,
      endMatchVisible: true,
      endMatchConfirmed: true,
      waitingText: "old",
      replayPuzzleVisible: true,
      inviteLinkVisible: true,
      inviteReadyToCopy: true,
      botGameVisible: true,
      navigationPhase: "lobby",
    });
    h.observedSnapshots.length = 0;
    h.events.length = 0;
    assert.equal(
      h.disposeGameSession(automatchTarget),
      preserve ? resolvedAutomatch.inviteId : undefined,
    );
    const snapshot = h.controlsStore.getSnapshot();
    assert.deepEqual(h.observedSnapshots, [snapshot]);
    assertRouteControls(
      snapshot.presentation,
      preserve ? "automatch" : "inactive",
    );
    assert.equal(snapshot.presentation.gameControls.timer.config, timer.config);
    assert.equal(snapshot.presentation.gameControls.timer.startEnabled, false);
    assert.equal(snapshot.presentation.gameControls.undo.enabled, false);
    assert.equal(snapshot.presentation.gameControls.automove.enabled, true);
    assert.deepEqual(
      h.events.filter(
        ([, method]) => method === "setDisplayedBoardSquareTypes",
      ),
      preserve ? [] : [["board", "setDisplayedBoardSquareTypes", null]],
    );
    const controls = h.events.findIndex(
      ([name, value]) => name === "controls" && value === snapshot,
    );
    const watcher = h.events.findIndex(([name]) => name === "watcher");
    const wager = h.events.findIndex(([name]) => name === "wager-view");
    const cleanup = h.events.findIndex(([name]) => name === "dispose-board");
    assert.ok(controls >= 0 && controls < cleanup);
    assert.ok(watcher >= 0 && watcher < wager && wager < cleanup);
    assert.deepEqual(h.events.at(-1), ["reload-history"]);
  });
}

test("a winning snapshot is finished on its first controls publication", async () => {
  const h = harness({ snapshotFinished: true });
  await h.go({
    ...home,
    mode: "snapshot",
    path: "snapshot/won",
    snapshotId: "won",
  });
  const snapshot = h.controlsStore.getSnapshot();
  assert.deepEqual(h.observedSnapshots, [snapshot]);
  assert.equal(snapshot.context.isGameOver, true);
  assert.deepEqual(h.session.roundResult, {
    kind: "finished",
    outcome: { reason: "score", winner: "white" },
    animateWager: false,
  });
  assert.equal(snapshot.presentation.moveHistoryVisible, true);
  const { gameControls } = snapshot.presentation;
  assert.equal(gameControls.primaryAction, "rematch");
  assert.equal(gameControls.undo.visible, false);
  assert.equal(gameControls.automove.visible, false);
  assert.equal(gameControls.resignVisible, false);
});
