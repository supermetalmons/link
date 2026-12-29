import { required } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";

registerTypeScriptTestHooks();

const { createGameControlsStore } =
  await import("../src/game/gameControlsStore.ts");
const {
  deriveGameControlsView,
  createGameControlsContext,
  createSessionControlFacts,
} = await import("../src/game/gameControlsModel.ts");

const config = {
  duration: 60,
  progress: 0,
  startedAt: { wallMs: 1000, monotonicMs: 1000 },
};

test("snapshots retain identity until state changes and unsubscribe does not reset state", () => {
  const store = createGameControlsStore(config);
  const initial = store.getSnapshot();
  assert.equal(store.getSnapshot(), initial);
  const snapshots = [];
  const stop = store.subscribe(() => snapshots.push(store.getSnapshot()));
  store.updateContext({ isOnlineGame: false });
  store.updatePresentation({ endMatchVisible: false });
  assert.equal(store.getSnapshot(), initial);
  assert.equal(snapshots.length, 0);
  store.updateContext({ isOnlineGame: true, sessionId: 2 });
  store.updatePresentation({ endMatchVisible: true, endMatchConfirmed: true });
  assert.equal(snapshots.length, 2);
  assert.equal(initial.context.isOnlineGame, false);
  assert.equal(initial.presentation.endMatchVisible, false);
  const retained = store.getSnapshot();
  stop();
  const stopAgain = store.subscribe(() => {});
  assert.equal(store.getSnapshot(), retained);
  store.updateContext({ isOnlineGame: false });
  assert.equal(snapshots.length, 2);
  stopAgain();
});

test("synchronous presentation updates expose current context and preserve unrelated retained controls", () => {
  const store = createGameControlsStore(config);
  /** @type {Array<import("../src/game/gameControlsModel.ts").GameControlsSnapshot>} */
  const observed = [];
  store.updatePresentation({ endMatchConfirmed: true, homeVisible: true });
  store.subscribe(() => observed.push(store.getSnapshot()));
  store.updateContext({ isWatchOnly: true, isOnlineGame: true });
  store.updatePresentation({ watchOnlyVisible: true });
  store.updateContext({ isWatchOnly: false, isGameWithBot: true });
  store.updatePresentation({ voiceReactionVisible: true });
  const context = required(observed.at(-1)).context;
  assert.equal(context.isWatchOnly, false);
  assert.equal(context.isGameWithBot, true);
  assert.equal(required(observed.at(-1)).presentation.endMatchConfirmed, true);
  assert.equal(required(observed.at(-1)).presentation.homeVisible, true);
});

test("publishing a round replaces lobby actions atomically and preserves identity on repeated reads", () => {
  const store = createGameControlsStore(config);
  const context = { ...createGameControlsContext(), sessionId: 3 };
  const facts = createSessionControlFacts();
  store.publishSession(context, { ...facts, phase: "lobby" });
  const lobby = store.getSnapshot();
  assert.equal(lobby.presentation.botGameVisible, true);
  let notifications = 0;
  store.subscribe(() => notifications++);
  const turn = {
    ...facts,
    phase: /** @type {const} */ ("playing"),
    isPlayerSideTurn: true,
    canUndo: true,
  };
  store.publishSession({ ...context, isOnlineGame: true }, turn);
  const snapshot = store.getSnapshot();
  assert.equal(snapshot.presentation.botGameVisible, false);
  assert.equal(snapshot.presentation.gameControls.resignVisible, true);
  assert.deepEqual(snapshot.presentation.gameControls.undo, {
    visible: true,
    enabled: true,
  });
  assert.equal(lobby.presentation.gameControls.undo.visible, false);
  store.publishSession({ ...context, isOnlineGame: true }, { ...turn });
  assert.equal(store.getSnapshot(), snapshot);
  assert.equal(notifications, 1);
});

test("a live timer survives non-turn updates and clears with its confirmation when the turn changes", () => {
  const store = createGameControlsStore(config);
  const context = { ...createGameControlsContext(), isOnlineGame: true };
  const facts = {
    ...createSessionControlFacts(),
    phase: /** @type {const} */ ("playing"),
  };
  store.publishSession(context, facts);
  store.dispatchGameControls({
    type: "showTimerProgress",
    config,
    enableWhenTargetReached: true,
  });
  store.dispatchGameControls({
    type: "checkTimerDeadline",
    now: { wallMs: 61000, monotonicMs: 61000 },
  });
  store.dispatchGameControls({
    type: "setConfirmation",
    confirmation: "timer",
  });
  const timer = store.getSnapshot().presentation.gameControls.timer;
  store.publishSession(context, { ...facts, hasHistory: true });
  assert.equal(store.getSnapshot().presentation.gameControls.timer, timer);
  store.publishSession(context, { ...facts, isPlayerSideTurn: true });
  const actions = store.getSnapshot().presentation.gameControls;
  assert.equal(actions.timer.mode, "hidden");
  assert.equal(actions.timer.startEnabled, false);
  assert.equal(actions.confirmation, "none");
  assert.equal(actions.undo.visible, true);
});

test("context changes never recreate timer configuration or reset disabled requests", () => {
  const store = createGameControlsStore(config);
  const dispatch = store.dispatchGameControls;
  const timer = {
    duration: 60,
    progress: 15,
    startedAt: { wallMs: 5000, monotonicMs: 5000 },
  };
  dispatch({
    type: "showTimerProgress",
    config: timer,
    enableWhenTargetReached: true,
  });
  dispatch({
    type: "checkTimerDeadline",
    now: { wallMs: 61000, monotonicMs: 61000 },
  });
  dispatch({ type: "disableTimer" });
  const gameControls = store.getSnapshot().presentation.gameControls;
  store.updateContext({ isOnlineGame: true, boardViewMode: "historicalView" });
  store.updateContext({ boardViewMode: "activeLive" });
  assert.equal(store.getSnapshot().presentation.gameControls, gameControls);
  assert.deepEqual(gameControls.timer.config, timer);
  assert.equal(gameControls.timer.startEnabled, false);
  dispatch({
    type: "showTimerProgress",
    config: timer,
    enableWhenTargetReached: true,
  });
  assert.notEqual(store.getSnapshot().presentation.gameControls, gameControls);
});

test("a pending command and an old end confirmation cannot leak into the next game", () => {
  const store = createGameControlsStore(config);
  const context = { ...createGameControlsContext(), isOnlineGame: true };
  const facts = {
    ...createSessionControlFacts(),
    phase: /** @type {const} */ ("playing"),
  };
  store.publishSession(context, {
    ...facts,
    isPlayerSideTurn: true,
    automovePending: true,
  });
  assert.equal(
    store.getSnapshot().presentation.gameControls.automove.enabled,
    false,
  );
  store.publishSession(
    { ...context, isGameOver: true, isSeriesEnded: true },
    facts,
  );
  assert.equal(store.getSnapshot().presentation.endMatchConfirmed, true);
  store.publishSession(
    createGameControlsContext(),
    createSessionControlFacts(),
  );
  assert.deepEqual(
    store.getSnapshot(),
    createGameControlsStore(config).getSnapshot(),
  );
});

test("view selectors use published role, completion, series and puzzle facts", () => {
  const store = createGameControlsStore(config);
  store.updateContext({ isOnlineGame: true });
  assert.equal(
    deriveGameControlsView(store.getSnapshot()).canWagerInCurrentGame,
    false,
  );
  store.updateContext({ didConnect: true });
  assert.equal(
    deriveGameControlsView(store.getSnapshot()).canWagerInCurrentGame,
    true,
  );
  store.updateContext({ isReviewingMove: true });
  assert.equal(
    deriveGameControlsView(store.getSnapshot()).canWagerInCurrentGame,
    false,
  );
  store.updateContext({
    isReviewingMove: false,
    isWatchOnly: true,
    isGameOver: true,
    isSeriesEnded: true,
  });
  let view = deriveGameControlsView(store.getSnapshot());
  assert.equal(view.canWagerInCurrentGame, false);
  assert.equal(view.isWatchOnlyMatchFinished, true);
  store.publishSession(
    {
      ...createGameControlsContext(),
      puzzleMode: true,
      selectedPuzzleId: "lesson",
      isGameOver: true,
    },
    { ...createSessionControlFacts(), phase: "playing" },
  );
  view = deriveGameControlsView(store.getSnapshot());
  assert.equal(view.primaryActionText, "Next Lesson");
});

test("disposal resets the session and keeps the timer configuration without any timer action", () => {
  const store = createGameControlsStore(config);
  store.updateContext({ isOnlineGame: true, sessionId: 7 });
  store.updatePresentation({ endMatchConfirmed: true, waitingText: "waiting" });
  const resetConfig = {
    ...config,
    startedAt: { wallMs: 9000, monotonicMs: 9000 },
  };
  store.dispatchGameControls({
    type: "showTimerProgress",
    enableWhenTargetReached: true,
    config: resetConfig,
  });
  assert.equal(
    store.getSnapshot().presentation.gameControls.timer.enableAfterMs,
    60000,
  );
  store.publishSession(
    { ...createGameControlsContext(), sessionId: 7 },
    createSessionControlFacts(),
  );
  assert.equal(store.getSnapshot().context.isOnlineGame, false);
  const { timer } = store.getSnapshot().presentation.gameControls;
  assert.equal(timer.mode, "hidden");
  assert.equal(timer.enableAfterMs, null);
  assert.equal(store.getSnapshot().presentation.endMatchConfirmed, false);
  assert.equal(store.getSnapshot().presentation.waitingText, "");
  assert.deepEqual(timer.config, resetConfig);
});

test("batches expose immutable current snapshots immediately and notify once with the final state", () => {
  const store = createGameControlsStore(config);
  const initial = store.getSnapshot();
  /** @type {Array<import("../src/game/gameControlsModel.ts").GameControlsSnapshot>} */
  const observed = [];
  store.subscribe(() => observed.push(store.getSnapshot()));
  /** @type {import("../src/game/gameControlsModel.ts").GameControlsSnapshot | undefined} */
  let beforeEnablingUndo;

  store.batchUpdates(() => {
    const context = {
      ...createGameControlsContext(),
      sessionId: 3,
      isOnlineGame: true,
    };
    const facts = {
      ...createSessionControlFacts(),
      phase: /** @type {const} */ ("playing"),
      isPlayerSideTurn: true,
    };
    store.publishSession(context, facts);
    beforeEnablingUndo = store.getSnapshot();
    assert.equal(beforeEnablingUndo.context.sessionId, 3);
    assert.equal(beforeEnablingUndo.presentation.homeVisible, true);
    assert.equal(
      beforeEnablingUndo.presentation.gameControls.undo.visible,
      true,
    );
    store.publishSession(context, { ...facts, canUndo: true });
    assert.deepEqual(store.getSnapshot().presentation.gameControls.undo, {
      visible: true,
      enabled: true,
    });
    assert.deepEqual(observed, []);
  });

  assert.deepEqual(observed, [store.getSnapshot()]);
  assert.equal(observed[0], store.getSnapshot());
  assert.equal(initial.context.sessionId, 0);
  assert.equal(initial.presentation.waitingText, "");
  assert.deepEqual(initial.presentation.gameControls.undo, {
    visible: false,
    enabled: false,
  });
  assert.equal(
    required(beforeEnablingUndo).presentation.gameControls.undo.enabled,
    false,
  );
});

test("empty and no-op batches retain identity while reverted changes still publish once", () => {
  const store = createGameControlsStore(config);
  const initial = store.getSnapshot();
  /** @type {Array<import("../src/game/gameControlsModel.ts").GameControlsSnapshot>} */
  const observed = [];
  store.subscribe(() => observed.push(store.getSnapshot()));

  store.batchUpdates(() => {});
  store.batchUpdates(() => {
    store.updateContext({ isOnlineGame: false });
    store.updatePresentation({ homeVisible: false });
    store.batchUpdates(() => {
      store.dispatchGameControls({ type: "hideTimers" });
    });
  });
  assert.equal(store.getSnapshot(), initial);
  assert.deepEqual(observed, []);

  store.batchUpdates(() => {
    store.updateContext({ isOnlineGame: true });
    store.updateContext({ isOnlineGame: false });
    store.updatePresentation({ homeVisible: true });
    store.updatePresentation({ homeVisible: false });
    store.dispatchGameControls({ type: "showVictoryClaim" });
    store.dispatchGameControls({ type: "hideTimers" });
  });
  assert.deepEqual(store.getSnapshot(), initial);
  assert.notEqual(store.getSnapshot(), initial);
  assert.deepEqual(observed, [store.getSnapshot()]);
});

test("nested batches and presentation resets publish only at the outer exit", () => {
  const store = createGameControlsStore(config);
  const resetConfig = {
    ...config,
    startedAt: { wallMs: 9000, monotonicMs: 9000 },
  };
  /** @type {Array<import("../src/game/gameControlsModel.ts").GameControlsSnapshot>} */
  const observed = [];
  store.subscribe(() => observed.push(store.getSnapshot()));

  store.batchUpdates(() => {
    store.updateContext({ sessionId: 7, isOnlineGame: true });
    store.updatePresentation({ waitingText: "old", endMatchConfirmed: true });
    store.batchUpdates(() => {
      store.publishSession(store.getSnapshot().context, {
        ...createSessionControlFacts(),
        phase: "playing",
      });
      store.dispatchGameControls({
        type: "showTimerProgress",
        enableWhenTargetReached: true,
        config: resetConfig,
      });
      assert.equal(store.getSnapshot().context.sessionId, 7);
      assert.equal(store.getSnapshot().presentation.waitingText, "");
      store.dispatchGameControls({ type: "showVictoryClaim" });
    });
    assert.deepEqual(observed, []);
    store.updatePresentation({ homeVisible: true });
  });

  const final = store.getSnapshot();
  assert.deepEqual(observed, [final]);
  assert.equal(final.context.isOnlineGame, true);
  assert.equal(final.presentation.endMatchConfirmed, false);
  assert.equal(final.presentation.homeVisible, true);
  assert.equal(final.presentation.gameControls.timer.mode, "claim");
  assert.deepEqual(final.presentation.gameControls.timer.config, resetConfig);
});

test("batches return callback values without changing notification boundaries", () => {
  const store = createGameControlsStore(config);
  const result = { selectedMatchId: "match-2" };
  /** @type {Array<import("../src/game/gameControlsModel.ts").GameControlsSnapshot>} */
  const observed = [];
  store.subscribe(() => observed.push(store.getSnapshot()));

  assert.equal(
    store.batchUpdates(() => result),
    result,
  );
  assert.deepEqual(observed, []);
  assert.equal(
    store.batchUpdates(() => {
      store.updateContext({ sessionId: 2 });
      const nestedResult = store.batchUpdates(() => {
        store.updatePresentation({ homeVisible: true });
        return result;
      });
      assert.equal(nestedResult, result);
      assert.deepEqual(observed, []);
      return nestedResult;
    }),
    result,
  );
  assert.deepEqual(observed, [store.getSnapshot()]);
});

test("early returns publish completed writes and leave later batches usable", () => {
  const store = createGameControlsStore(config);
  /** @type {Array<import("../src/game/gameControlsModel.ts").GameControlsSnapshot>} */
  const observed = [];
  store.subscribe(() => observed.push(store.getSnapshot()));
  const initialize = (/** @type {number} */ sessionId) =>
    store.batchUpdates(() => {
      if (sessionId === store.getSnapshot().context.sessionId) return false;
      store.updateContext({ sessionId });
      if (sessionId === 1) return true;
      store.updatePresentation({ homeVisible: true });
      return true;
    });

  assert.equal(initialize(0), false);
  assert.deepEqual(observed, []);
  assert.equal(initialize(1), true);
  assert.deepEqual(observed, [store.getSnapshot()]);
  assert.equal(store.getSnapshot().presentation.homeVisible, false);
  assert.equal(initialize(2), true);
  assert.equal(observed.length, 2);
  assert.equal(observed.at(-1), store.getSnapshot());
  assert.equal(store.getSnapshot().presentation.homeVisible, true);
});

test("a caught nested batch error keeps completed writes in the outer publication", () => {
  const store = createGameControlsStore(config);
  const failure = new Error("nested callback failed");
  /** @type {Array<import("../src/game/gameControlsModel.ts").GameControlsSnapshot>} */
  const observed = [];
  store.subscribe(() => observed.push(store.getSnapshot()));

  store.batchUpdates(() => {
    store.updateContext({ sessionId: 2 });
    assert.throws(
      () =>
        store.batchUpdates(() => {
          store.updatePresentation({ homeVisible: true });
          throw failure;
        }),
      (error) => error === failure,
    );
    assert.equal(store.getSnapshot().presentation.homeVisible, true);
    assert.deepEqual(observed, []);
    store.updatePresentation({ waitingText: "continued" });
  });

  assert.deepEqual(observed, [store.getSnapshot()]);
  assert.equal(required(observed[0]).context.sessionId, 2);
  assert.equal(required(observed[0]).presentation.homeVisible, true);
  assert.equal(required(observed[0]).presentation.waitingText, "continued");
});

test("an uncaught nested batch error publishes completed writes and leaves later updates usable", () => {
  const store = createGameControlsStore(config);
  const failure = new Error("callback failed");
  /** @type {Array<import("../src/game/gameControlsModel.ts").GameControlsSnapshot>} */
  const observed = [];
  store.subscribe(() => observed.push(store.getSnapshot()));

  assert.throws(
    () =>
      store.batchUpdates(() => {
        store.updateContext({ sessionId: 2 });
        store.batchUpdates(() => {
          store.updatePresentation({ homeVisible: true });
          throw failure;
        });
        store.updatePresentation({ waitingText: "unreachable" });
      }),
    (error) => error === failure,
  );
  assert.deepEqual(observed, [store.getSnapshot()]);
  assert.equal(required(observed[0]).context.sessionId, 2);
  assert.equal(required(observed[0]).presentation.homeVisible, true);
  assert.equal(required(observed[0]).presentation.waitingText, "");

  store.updateContext({ sessionId: 3 });
  assert.equal(observed.length, 2);
  store.batchUpdates(() => {
    store.updatePresentation({ homeVisible: false, waitingText: "recovered" });
  });
  assert.equal(observed.length, 3);
  assert.equal(observed.at(-1), store.getSnapshot());
});

for (const nestedBatch of [false, true]) {
  test(`subscriber updates remain reentrant when ${nestedBatch ? "batched" : "direct"}`, () => {
    const store = createGameControlsStore(config);
    /** @type {Array<(string | number)[]>} */
    const calls = [];
    store.subscribe(() => {
      const sessionId = store.getSnapshot().context.sessionId;
      calls.push(["first", sessionId]);
      if (sessionId === 1) {
        const update = () => store.updateContext({ sessionId: 2 });
        if (nestedBatch) store.batchUpdates(update);
        else update();
      }
    });
    store.subscribe(() => {
      calls.push(["second", store.getSnapshot().context.sessionId]);
    });

    store.batchUpdates(() => store.updateContext({ sessionId: 1 }));
    assert.deepEqual(calls, [
      ["first", 1],
      ["first", 2],
      ["second", 2],
      ["second", 2],
    ]);
  });
}

test("a throwing subscriber does not leave a batch pending or suppress later notifications", () => {
  const store = createGameControlsStore(config);
  const failure = new Error("subscriber failed");
  const stopThrowing = store.subscribe(() => {
    throw failure;
  });
  assert.throws(
    () =>
      store.batchUpdates(() => {
        store.updateContext({ sessionId: 1 });
        store.updatePresentation({ homeVisible: true });
      }),
    (error) => error === failure,
  );
  assert.equal(store.getSnapshot().context.sessionId, 1);
  assert.equal(store.getSnapshot().presentation.homeVisible, true);
  stopThrowing();

  /** @type {Array<import("../src/game/gameControlsModel.ts").GameControlsSnapshot>} */
  const observed = [];
  const unsubscribe = store.subscribe(() => observed.push(store.getSnapshot()));
  store.batchUpdates(() => {});
  assert.deepEqual(observed, []);
  store.updateContext({ sessionId: 2 });
  assert.equal(observed.length, 1);
  store.batchUpdates(() => {
    store.updateContext({ sessionId: 3 });
    store.updatePresentation({ homeVisible: false });
  });
  assert.equal(observed.length, 2);
  assert.equal(observed.at(-1), store.getSnapshot());
  unsubscribe();
  store.batchUpdates(() => store.updateContext({ sessionId: 4 }));
  assert.equal(observed.length, 2);
});
