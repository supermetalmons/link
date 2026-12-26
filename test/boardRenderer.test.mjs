import { required } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";

registerTypeScriptTestHooks();

const {
  bindBoardUiHandlers,
  createEmptyPlayerInfoOverlayState,
  getBoardPlayerInfoOverlayState,
  playerInfoOverlayStatesEqual,
  resetBoardUiHandlers,
  setBoardPlayerInfoOverlayState,
  setTopBoardOverlayVisible,
  showRaibowAura,
  unbindBoardUiHandlers,
  updateAuraForAvatarElement,
  updateBoardComponentForBoardStyleChange,
  updateWagerPlayerUids,
} = await import("../src/game/boardUiPort.ts");
const {
  bindBoardVideoReactionHandler,
  resetBoardVideoReactionHandler,
  showVideoReaction,
  unbindBoardVideoReactionHandler,
} = await import("../src/ui/controls/boardReactionPort.ts");
const {
  MAX_WAGER_PILE_ITEMS,
  buildWagerRenderState,
  computeWagerStackCenterUs,
  computeWagerStackHeights,
  createWagerPile,
  generateWagerPositions,
  getWagerIconLayout,
  getWagerStackColumnCount,
  syncWagerPileIcons,
  updateWagerPileLayout,
  wagerSlotLayoutsEqual,
} = await import("../src/game/boardWagerModels.ts");
const { createBoardRuntimeScheduler } =
  await import("../src/game/boardRuntimeScheduler.ts");
const { createConfetti } = await import("../src/game/confetti.ts");
const { getLifecycleCounters } =
  await import("../src/lifecycle/lifecycleDiagnostics.ts");

/** @param {unknown[][]} events @returns {import("../src/game/boardUiPort.ts").BoardUiHandlers} */
const recordingBoardUiHandlers = (events) => ({
  updateBoardComponentForBoardStyleChange: (...args) => {
    events.push(["updateBoardComponentForBoardStyleChange", ...args]);
  },
  setTopBoardOverlayVisible: (...args) => {
    events.push(["setTopBoardOverlayVisible", ...args]);
  },
  showRaibowAura: (...args) => {
    events.push(["showRaibowAura", ...args]);
  },
  updateAuraForAvatarElement: (...args) => {
    events.push(["updateAuraForAvatarElement", ...args]);
  },
  updateWagerPlayerUids: (...args) => {
    events.push(["updateWagerPlayerUids", ...args]);
  },
  setBoardPlayerInfoOverlayState: (...args) => {
    events.push(["setBoardPlayerInfoOverlayState", ...args]);
  },
});

test.afterEach(() => {
  resetBoardUiHandlers();
  setBoardPlayerInfoOverlayState(createEmptyPlayerInfoOverlayState());
  resetBoardVideoReactionHandler();
});

test("board UI port forwards exact arguments only while bound", () => {
  resetBoardUiHandlers();
  const empty = createEmptyPlayerInfoOverlayState();
  setBoardPlayerInfoOverlayState(empty);
  /** @type {unknown[][]} */
  const events = [];
  const handlers = recordingBoardUiHandlers(events);
  const svgElement = { id: "overlay" };
  const ok = () => {};
  const cancel = () => {};
  const sendCommands = () => {
    updateBoardComponentForBoardStyleChange();
    Reflect.apply(setTopBoardOverlayVisible, undefined, [
      true,
      svgElement,
      true,
      ok,
      cancel,
    ]);
    showRaibowAura(true, "aura.webp", false);
    Reflect.apply(updateAuraForAvatarElement, undefined, [true, svgElement]);
    updateWagerPlayerUids("player-1", "player-2");
    setBoardPlayerInfoOverlayState(empty);
  };

  assert.doesNotThrow(sendCommands);
  assert.deepEqual(events, []);
  assert.equal(bindBoardUiHandlers(handlers), handlers);
  assert.deepEqual(events, []);

  sendCommands();
  assert.deepEqual(events, [
    ["updateBoardComponentForBoardStyleChange"],
    ["setTopBoardOverlayVisible", true, svgElement, true, ok, cancel],
    ["showRaibowAura", true, "aura.webp", false],
    ["updateAuraForAvatarElement", true, svgElement],
    ["updateWagerPlayerUids", "player-1", "player-2"],
    ["setBoardPlayerInfoOverlayState", empty],
  ]);

  unbindBoardUiHandlers(handlers);
  events.length = 0;
  assert.doesNotThrow(sendCommands);
  assert.deepEqual(events, []);
});

test("board UI port preserves cached player info without dispatching on bind", () => {
  const state = createEmptyPlayerInfoOverlayState();
  state.player.nameText = "Player";
  state.player.visible = true;
  setBoardPlayerInfoOverlayState(state);
  assert.equal(getBoardPlayerInfoOverlayState(), state);

  /** @type {unknown[][]} */
  const firstEvents = [];
  const first = bindBoardUiHandlers(recordingBoardUiHandlers(firstEvents));
  assert.deepEqual(firstEvents, []);
  assert.equal(getBoardPlayerInfoOverlayState(), state);

  const updated = { ...state, wagerLayoutRevision: 1 };
  setBoardPlayerInfoOverlayState(updated);
  assert.equal(getBoardPlayerInfoOverlayState(), updated);
  assert.deepEqual(firstEvents.at(-1), [
    "setBoardPlayerInfoOverlayState",
    updated,
  ]);
  unbindBoardUiHandlers(first);
  assert.equal(getBoardPlayerInfoOverlayState(), updated);

  /** @type {import("../src/game/boardUiPort.ts").BoardPlayerInfoOverlayState} */
  const whileUnmounted = { ...updated, topControlSlot: "player" };
  setBoardPlayerInfoOverlayState(whileUnmounted);
  assert.equal(firstEvents.length, 1);
  /** @type {unknown[][]} */
  const secondEvents = [];
  bindBoardUiHandlers(recordingBoardUiHandlers(secondEvents));
  assert.deepEqual(secondEvents, []);
  assert.equal(getBoardPlayerInfoOverlayState(), whileUnmounted);

  resetBoardUiHandlers();
  assert.equal(getBoardPlayerInfoOverlayState(), whileUnmounted);
  updateBoardComponentForBoardStyleChange();
  assert.deepEqual(secondEvents, []);
  /** @type {unknown[][]} */
  const thirdEvents = [];
  bindBoardUiHandlers(recordingBoardUiHandlers(thirdEvents));
  assert.deepEqual(thirdEvents, []);
  assert.equal(getBoardPlayerInfoOverlayState(), whileUnmounted);
});

test("an older board UI binding cannot unbind its replacement", () => {
  /** @type {unknown[][]} */
  const firstEvents = [];
  /** @type {unknown[][]} */
  const secondEvents = [];
  const first = bindBoardUiHandlers(recordingBoardUiHandlers(firstEvents));
  const second = bindBoardUiHandlers(recordingBoardUiHandlers(secondEvents));
  firstEvents.length = 0;
  secondEvents.length = 0;

  unbindBoardUiHandlers(first);
  updateWagerPlayerUids("current-player", "current-opponent");
  assert.deepEqual(firstEvents, []);
  assert.deepEqual(secondEvents, [
    ["updateWagerPlayerUids", "current-player", "current-opponent"],
  ]);

  unbindBoardUiHandlers(second);
  updateWagerPlayerUids("ignored", "ignored");
  assert.equal(secondEvents.length, 1);
});

test("video reaction bindings forward exact arguments and unbind by identity", () => {
  resetBoardVideoReactionHandler();
  assert.doesNotThrow(() => showVideoReaction(true, 17));
  /** @type {unknown[][]} */
  const firstEvents = [];
  /** @type {unknown[][]} */
  const secondEvents = [];
  /** @type {Parameters<typeof bindBoardVideoReactionHandler>[0]} */
  const firstHandler = (...args) => {
    firstEvents.push(args);
  };
  /** @type {Parameters<typeof bindBoardVideoReactionHandler>[0]} */
  const secondHandler = (...args) => {
    secondEvents.push(args);
  };
  const first = bindBoardVideoReactionHandler(firstHandler);
  assert.equal(first, firstHandler);
  showVideoReaction(false, 20);
  assert.deepEqual(firstEvents, [[false, 20]]);

  const second = bindBoardVideoReactionHandler(secondHandler);
  assert.equal(second, secondHandler);
  unbindBoardVideoReactionHandler(first);
  showVideoReaction(true, 374);
  assert.deepEqual(firstEvents, [[false, 20]]);
  assert.deepEqual(secondEvents, [[true, 374]]);

  unbindBoardVideoReactionHandler(second);
  assert.doesNotThrow(() => showVideoReaction(false, 429));
  assert.deepEqual(secondEvents, [[true, 374]]);
  bindBoardVideoReactionHandler(secondHandler);
  resetBoardVideoReactionHandler();
  showVideoReaction(true, 465);
  assert.deepEqual(secondEvents, [[true, 374]]);
});

test("board player info comparison checks state values", () => {
  const empty = createEmptyPlayerInfoOverlayState();
  assert.equal(
    playerInfoOverlayStatesEqual(empty, createEmptyPlayerInfoOverlayState()),
    true,
  );
  assert.equal(
    playerInfoOverlayStatesEqual(empty, {
      ...empty,
      wagerLayoutRevision: 1,
    }),
    false,
  );
});

test("wager stacks retain their exact column and center layout", () => {
  assert.deepEqual(
    [1, 3, 4, 8, 9, 18, 19].map(getWagerStackColumnCount),
    [1, 1, 2, 2, 3, 3, 4],
  );
  assert.deepEqual(computeWagerStackHeights(11, 3), [4, 4, 3]);
  assert.deepEqual(computeWagerStackCenterUs(4), [0.12, 0.38, 0.62, 0.88]);

  const positions = generateWagerPositions(13);
  assert.equal(positions.length, 13);
  positions.forEach(({ u, v }) => {
    assert.ok(u >= 0.14 && u <= 0.86);
    assert.ok(v >= 0.14 && v <= 0.86);
  });
});

test("wager pile models cap visible icons while retaining totals and geometry", () => {
  const pile = createWagerPile();
  syncWagerPileIcons(pile, "metal", 40);
  assert.equal(pile.count, MAX_WAGER_PILE_ITEMS);
  assert.equal(pile.actualCount, 40);
  assert.equal(
    pile.materialUrl,
    "https://cdn.lil.org/mons/rocks/materials/metal.webp",
  );

  const rect = { x: 2, y: 3, w: 4, h: 2 };
  const layout = getWagerIconLayout(rect, 0.777);
  updateWagerPileLayout(pile, rect, 0.777);
  assert.equal(pile.frames.length, MAX_WAGER_PILE_ITEMS);
  assert.equal(pile.iconSize, layout.iconSize);
  assert.deepEqual(buildWagerRenderState(pile, "player", "appear", true), {
    side: "player",
    rect,
    iconSize: pile.iconSize,
    materialUrl: pile.materialUrl,
    frames: pile.frames,
    count: MAX_WAGER_PILE_ITEMS,
    actualCount: 40,
    animation: "appear",
    isPending: true,
  });
});

test("wager slot comparison uses value geometry rather than object identity", () => {
  const first = {
    player: {
      pile: { x: 1, y: 2, w: 3, h: 4 },
      winner: { x: 5, y: 6, w: 7, h: 8 },
    },
  };
  assert.equal(wagerSlotLayoutsEqual(first, structuredClone(first)), true);
  assert.equal(
    wagerSlotLayoutsEqual(first, {
      player: { ...first.player, pile: { ...first.player.pile, x: 2 } },
    }),
    false,
  );
});

function schedulerHarness(/** @type {test.TestContext} */ t) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const initial = getLifecycleCounters();
  /** @type {Map<number, () => void>} */
  const timers = new Map();
  /** @type {Map<number, FrameRequestCallback>} */
  const frames = new Map();
  const events = new EventTarget();
  let nextId = 0;
  function scheduleTimer(/** @type {() => void} */ callback) {
    const id = nextId++;
    timers.set(id, callback);
    return id;
  }
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      setTimeout: scheduleTimer,
      setInterval: scheduleTimer,
      clearTimeout: timers.delete.bind(timers),
      clearInterval: timers.delete.bind(timers),
      requestAnimationFrame(/** @type {FrameRequestCallback} */ callback) {
        const id = nextId++;
        frames.set(id, callback);
        return id;
      },
      cancelAnimationFrame: frames.delete.bind(frames),
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
    },
  });
  t.after(() => {
    if (previousWindow) {
      Object.defineProperty(globalThis, "window", previousWindow);
    } else {
      Reflect.deleteProperty(globalThis, "window");
    }
    assert.deepEqual(getLifecycleCounters(), initial);
    assert.equal(timers.size, 0);
    assert.equal(frames.size, 0);
    assert.equal(getEventListeners(events, "resize").length, 0);
  });
  return {
    timers,
    frames,
    initial,
    reuseIds: () => {
      nextId = 0;
    },
  };
}

test("board scheduler releases one-shot callbacks once and keeps intervals until canceled", (t) => {
  const { timers, frames, initial } = schedulerHarness(t);
  const board = createBoardRuntimeScheduler();
  const tick = t.mock.fn();
  const timeout = board.setManagedBoardTimeout(tick, 1);
  const raf = board.setManagedBoardRaf(tick);
  const interval = board.setManagedBoardInterval(tick, 10);
  assert.equal(getLifecycleCounters().boardTimeouts, initial.boardTimeouts + 1);
  assert.equal(getLifecycleCounters().boardRaf, initial.boardRaf + 1);
  assert.equal(
    getLifecycleCounters().boardIntervals,
    initial.boardIntervals + 1,
  );
  const once = required(timers.get(timeout));
  const frame = required(frames.get(raf));
  timers.delete(timeout);
  frames.delete(raf);
  once();
  once();
  frame(123);
  frame(456);
  assert.equal(tick.mock.callCount(), 2);
  assert.deepEqual(tick.mock.calls[1]?.arguments, [123]);
  assert.equal(getLifecycleCounters().boardTimeouts, initial.boardTimeouts);
  assert.equal(getLifecycleCounters().boardRaf, initial.boardRaf);
  const repeat = required(timers.get(interval));
  repeat();
  repeat();
  assert.equal(
    getLifecycleCounters().boardIntervals,
    initial.boardIntervals + 1,
  );
  board.cancelManagedBoardInterval(interval);
  board.cancelManagedBoardInterval(interval);
  repeat();
  assert.equal(tick.mock.callCount(), 4);
  board.dispose();
});

test("a queued callback cannot consume a reused timer or frame ID", (t) => {
  const { timers, frames, reuseIds } = schedulerHarness(t);
  const board = createBoardRuntimeScheduler();
  const tick = t.mock.fn();
  const timeout = board.setManagedBoardTimeout(tick, 1);
  const raf = board.setManagedBoardRaf(tick);
  const staleTimer = required(timers.get(timeout));
  const staleFrame = required(frames.get(raf));
  board.cancelManagedBoardTimeout(timeout);
  board.cancelManagedBoardRaf(raf);
  reuseIds();
  board.setManagedBoardTimeout(tick, 1);
  board.setManagedBoardRaf(tick);
  staleTimer();
  staleFrame(42);
  assert.equal(tick.mock.callCount(), 0);
  required(timers.get(timeout))();
  required(frames.get(raf))(43);
  timers.delete(timeout);
  frames.delete(raf);
  assert.equal(tick.mock.callCount(), 2);
  board.dispose();
});

test("disposing one board leaves the next board's scheduled work intact", (t) => {
  const { timers, frames, initial } = schedulerHarness(t);
  const old = createBoardRuntimeScheduler();
  const next = createBoardRuntimeScheduler();
  const tick = t.mock.fn();
  const schedule = (/** @type {typeof old} */ board) => ({
    timeout: board.setManagedBoardTimeout(tick, 1),
    interval: board.setManagedBoardInterval(tick, 1),
    raf: board.setManagedBoardRaf(tick),
  });
  schedule(old);
  const staleTimers = [...timers.values()];
  const staleFrames = [...frames.values()];
  const current = schedule(next);
  old.cancelManagedBoardTimeout(current.timeout);
  old.cancelManagedBoardInterval(current.interval);
  old.cancelManagedBoardRaf(current.raf);
  old.dispose();
  old.dispose();
  schedule(old);
  for (const callback of staleTimers) callback();
  for (const callback of staleFrames) callback(42);
  assert.equal(tick.mock.callCount(), 0);
  assert.deepEqual([...timers.keys()], [current.timeout, current.interval]);
  assert.deepEqual([...frames.keys()], [current.raf]);
  assert.equal(getLifecycleCounters().boardTimeouts, initial.boardTimeouts + 1);
  assert.equal(
    getLifecycleCounters().boardIntervals,
    initial.boardIntervals + 1,
  );
  assert.equal(getLifecycleCounters().boardRaf, initial.boardRaf + 1);
  next.dispose();
});

test("each board stops its own confetti canvas, resize listener and animation", (t) => {
  const { frames, initial } = schedulerHarness(t);
  const previousDocument = Object.getOwnPropertyDescriptor(
    globalThis,
    "document",
  );
  const canvases = new Set();
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      createElement() {
        return {
          style: {},
          getContext: () => ({ clearRect() {} }),
          remove() {
            canvases.delete(this);
          },
        };
      },
      body: { appendChild: canvases.add.bind(canvases) },
    },
  });
  t.after(() => {
    if (previousDocument)
      Object.defineProperty(globalThis, "document", previousDocument);
    else Reflect.deleteProperty(globalThis, "document");
  });
  const old = createBoardRuntimeScheduler();
  const next = createBoardRuntimeScheduler();
  const first = createConfetti(old);
  const second = createConfetti(next);
  first.launchConfetti(0);
  const staleFrame = required([...frames.values()][0]);
  second.launchConfetti(0, 0);
  assert.equal(canvases.size, 2);
  assert.equal(
    getLifecycleCounters().boardDomListeners,
    initial.boardDomListeners + 2,
  );
  first.stopConfetti();
  first.stopConfetti();
  old.dispose();
  first.launchConfetti(0);
  staleFrame(0);
  assert.equal(canvases.size, 1);
  assert.equal(frames.size, 1);
  assert.equal(
    getLifecycleCounters().boardDomListeners,
    initial.boardDomListeners + 1,
  );
  const [id, frame] = required([...frames][0]);
  frames.delete(id);
  frame(performance.now());
  assert.equal(canvases.size, 0);
  next.dispose();
});
