import {
  required,
  canonicalNavigationGame,
} from "./fixtures/canonicalData.mjs";
import { applicationStorageKey } from "../src/session/applicationDataStorage.ts";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";

registerTypeScriptTestHooks();

const {
  bindBottomControlsApi,
  hasBottomPopupsVisible,
  hasNavigationPopupVisible,
  enableTimerVictoryClaim,
  hideTimerButtons,
  showTimerButtonProgressing,
  setWagerPanelOutsideTapHandler,
  setWagerPanelVisibilityChecker,
  unbindBottomControlsApi,
  isWagerPanelVisible,
  handleWagerPanelOutsideTap,
  resetWagerPanelApi,
} = await import("../src/ui/controls/bottomControlsPort.ts");
const {
  getGameControlsSnapshot,
  publishSessionControls,
  subscribeGameControls,
} = await import("../src/game/gameControlsStore.ts");
const { createGameControlsContext, createSessionControlFacts } =
  await import("../src/game/gameControlsModel.ts");
const {
  CANCEL_AUTOMATCH_REVEAL_DELAY_MS,
  NAVIGATION_PENDING_CANCEL_INTENT_TTL_MS,
  didOutsideTapDismissWindowPass,
  getCancelAutomatchRevealDeadlineMs,
  getOutsideTapDismissThresholdMs,
  getTimerEnableDelayMs,
  hasControlDeadlineElapsed,
  rewindOutsideTapDismissedAtForReset,
} = await import("../src/ui/controls/controlTiming.ts");
const {
  getMoveHistorySelection,
  isMoveHistoryPopupOpen,
  setMoveHistorySelection,
  subscribeMoveHistoryPopupReload,
  triggerMoveHistoryPopupReload,
} = await import("../src/ui/controls/moveHistoryPopupStore.ts");
const {
  clearNavigationGamesRuntimeCacheScope,
  readNavigationGamesCacheSnapshot,
  resolveNavigationGamesCacheScope,
  writeNavigationGamesPersistedTopCache,
  writeNavigationGamesRuntimeCache,
} = await import("../src/services/navigationGamesCache.ts");

/** @param {() => void} hideTimerButtons @returns {import("../src/ui/controls/bottomControlsPort.ts").BottomControlsApi} */
const controlsOwner = (hideTimerButtons) => ({
  closeNavigationAndAppearancePopupIfAny() {},
  hasBottomPopupsVisible: () => true,
  hasNavigationPopupVisible: () => true,
  hideTimerButtons,
  showTimerButtonProgressing() {},
  toggleReactionPicker() {},
});

test("only the current bottom controls owner receives timer and popup commands", () => {
  /** @type {string[]} */
  const events = [];
  const first = bindBottomControlsApi(
    controlsOwner(() => events.push("first")),
  );
  const second = bindBottomControlsApi(
    controlsOwner(() => events.push("second")),
  );
  try {
    unbindBottomControlsApi(first);
    hideTimerButtons();
    assert.deepEqual(events, ["second"]);
    assert.equal(hasBottomPopupsVisible(), true);
    assert.equal(hasNavigationPopupVisible(), true);
  } finally {
    unbindBottomControlsApi(second);
  }
  assert.equal(hasBottomPopupsVisible(), false);
  assert.equal(hasNavigationPopupVisible(), false);
  hideTimerButtons();
  assert.deepEqual(events, ["second"]);
});

test("victory claims publish once, only while mounted, and leave session controls intact", () => {
  publishSessionControls(
    { ...createGameControlsContext(), sessionId: 6, isOnlineGame: true },
    { ...createSessionControlFacts(), phase: "playing" },
  );
  const before = getGameControlsSnapshot();
  let notifications = 0;
  const unsubscribe = subscribeGameControls(() => notifications++);
  try {
    enableTimerVictoryClaim();
    assert.equal(getGameControlsSnapshot(), before);
    assert.equal(notifications, 0);

    const owner = bindBottomControlsApi(controlsOwner(() => {}));
    try {
      enableTimerVictoryClaim();
      const after = getGameControlsSnapshot();
      const controls = before.presentation.gameControls;
      assert.equal(after.context, before.context);
      assert.deepEqual(after.presentation, {
        ...before.presentation,
        gameControls: {
          ...controls,
          timer: { ...controls.timer, mode: "claim" },
        },
      });
      assert.equal(
        after.presentation.gameControls.timer.config,
        controls.timer.config,
      );
      enableTimerVictoryClaim();
      assert.equal(getGameControlsSnapshot(), after);
      assert.equal(notifications, 1);
    } finally {
      unbindBottomControlsApi(owner);
    }
    publishSessionControls(
      createGameControlsContext(),
      createSessionControlFacts(),
    );
    const disposed = getGameControlsSnapshot();
    assert.equal(disposed.presentation.gameControls.timer.mode, "hidden");
    showTimerButtonProgressing(10, 20, true);
    enableTimerVictoryClaim();
    assert.equal(getGameControlsSnapshot(), disposed);
    assert.equal(notifications, 2);
  } finally {
    unsubscribe();
  }
});

test("wager outside-tap registration remains independently replaceable", () => {
  resetWagerPanelApi();
  assert.equal(isWagerPanelVisible(), false);
  assert.equal(
    Reflect.apply(handleWagerPanelOutsideTap, undefined, [{}]),
    false,
  );

  let handled = 0;
  setWagerPanelVisibilityChecker(() => true);
  setWagerPanelOutsideTapHandler(() => {
    handled += 1;
    return true;
  });
  assert.equal(isWagerPanelVisible(), true);
  assert.equal(
    Reflect.apply(handleWagerPanelOutsideTap, undefined, [{}]),
    true,
  );
  assert.equal(handled, 1);

  setWagerPanelOutsideTapHandler(null);
  assert.equal(isWagerPanelVisible(), true);
  assert.equal(
    Reflect.apply(handleWagerPanelOutsideTap, undefined, [{}]),
    false,
  );
  resetWagerPanelApi();
});

test("control deadlines retain exact timer, cancellation, and outside-tap timing", () => {
  assert.equal(getTimerEnableDelayMs(3.25, 7), 3750);
  assert.equal(getTimerEnableDelayMs(8, 7), 0);
  assert.equal(hasControlDeadlineElapsed(null, 100), false);
  assert.equal(hasControlDeadlineElapsed(101, 100), false);
  assert.equal(hasControlDeadlineElapsed(100, 100), true);
  assert.equal(
    getCancelAutomatchRevealDeadlineMs(null, 500),
    500 + CANCEL_AUTOMATCH_REVEAL_DELAY_MS,
  );
  assert.equal(getCancelAutomatchRevealDeadlineMs(777, 500), 777);
  assert.equal(NAVIGATION_PENDING_CANCEL_INTENT_TTL_MS, 60000);

  assert.equal(getOutsideTapDismissThresholdMs(true), 42);
  assert.equal(getOutsideTapDismissThresholdMs(false), 420);
  assert.equal(didOutsideTapDismissWindowPass(1000, 1041, true), false);
  assert.equal(didOutsideTapDismissWindowPass(1000, 1042, true), true);
  assert.equal(didOutsideTapDismissWindowPass(1000, 1419, false), false);
  assert.equal(didOutsideTapDismissWindowPass(1000, 1420, false), true);
  assert.equal(rewindOutsideTapDismissedAtForReset(1000, true), 1000);
  assert.equal(rewindOutsideTapDismissedAtForReset(1000, false), 0);
});

test("move-history state follows the latest entry only while its popup is open", () => {
  let reloads = 0;
  const unsubscribeReload = subscribeMoveHistoryPopupReload(() => {
    reloads += 1;
  });
  setMoveHistorySelection("latest");
  assert.equal(isMoveHistoryPopupOpen(), true);
  assert.equal(getMoveHistorySelection(), "latest");
  setMoveHistorySelection(0);
  assert.equal(isMoveHistoryPopupOpen(), true);
  assert.equal(getMoveHistorySelection(), 0);
  triggerMoveHistoryPopupReload();
  assert.equal(reloads, 1);

  unsubscribeReload();
  triggerMoveHistoryPopupReload();
  assert.equal(reloads, 1);
  setMoveHistorySelection(null);
  assert.equal(isMoveHistoryPopupOpen(), false);
  assert.equal(getMoveHistorySelection(), null);
});

test("navigation cache stays profile-scoped, sanitized, cloned, and bounded", () => {
  const previousLocalStorage = Object.getOwnPropertyDescriptor(
    globalThis,
    "localStorage",
  );
  /** @type {Map<string, string>} */
  const values = new Map();
  /** @type {Pick<Storage, "getItem" | "setItem" | "removeItem">} */
  const localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: localStorage,
  });

  const scope = resolveNavigationGamesCacheScope("profile-1");
  assert.deepEqual(scope, {
    kind: "profile",
    scopeId: "profile-1",
    scopeKey: "profile:profile-1",
  });
  assert.equal(resolveNavigationGamesCacheScope("") ?? null, null);
  assert.deepEqual(readNavigationGamesCacheSnapshot(null), {
    topGames: [],
    pagedGames: [],
  });

  const game = canonicalNavigationGame({
    id: "game-1",
    entityType: "game",
    inviteId: "invite-1",
    kind: "direct",
    status: "waiting",
    sortBucket: 30,
    listSortAtMs: 9,
    hostLoginId: null,
    guestLoginId: null,
    opponentProfileId: null,
    opponentName: null,
    opponentEmoji: null,
    automatchStateHint: null,
    isPendingAutomatch: false,
  });
  const fallbackGame = {
    ...game,
    id: "fallback-game",
    inviteId: "fallback-invite",
    isFallback: true,
  };
  try {
    Reflect.apply(writeNavigationGamesRuntimeCache, undefined, [
      scope,
      [game, game, fallbackGame, { id: "invalid" }],
      [],
    ]);
    const runtimeSnapshot = readNavigationGamesCacheSnapshot(scope);
    assert.equal(runtimeSnapshot.topGames.length, 1);
    assert.equal("isFallback" in required(runtimeSnapshot.topGames[0]), false);
    runtimeSnapshot.topGames.length = 0;
    assert.equal(readNavigationGamesCacheSnapshot(scope).topGames.length, 1);

    writeNavigationGamesPersistedTopCache(
      scope,
      [game, { ...game, id: "optimistic", isOptimistic: true }],
      1,
    );
    clearNavigationGamesRuntimeCacheScope(scope.scopeKey);
    const persistedSnapshot = readNavigationGamesCacheSnapshot(scope);
    assert.deepEqual(
      persistedSnapshot.topGames.map(({ id }) => id),
      ["game-1"],
    );

    values.set(
      applicationStorageKey("navigationGamesTopCache:profile:profile-1"),
      JSON.stringify({
        version: 3,
        updatedAtMs: Date.now(),
        topGames: [fallbackGame, game],
      }),
    );
    const legacySnapshot = readNavigationGamesCacheSnapshot(scope);
    assert.deepEqual(
      legacySnapshot.topGames.map(({ id }) => id),
      ["game-1"],
    );
  } finally {
    clearNavigationGamesRuntimeCacheScope(scope.scopeKey);
    if (previousLocalStorage) {
      Object.defineProperty(globalThis, "localStorage", previousLocalStorage);
    } else {
      Reflect.deleteProperty(globalThis, "localStorage");
    }
  }
});
