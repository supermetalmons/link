import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";

registerTypeScriptTestHooks();

const {
  createGameControlsState,
  gameControlsReducer,
  automatchCancellationReducer,
  initialAutomatchCancellation,
  deriveAutomatchControls,
} = await import("../src/ui/controls/bottomControlsState.ts");
const { PrimaryActionType } =
  await import("../src/ui/controls/primaryAction.ts");

const config = Object.freeze({
  duration: 60,
  progress: 10,
  startedAt: { wallMs: 1000, monotonicMs: 1000 },
});
/** @param {...Parameters<typeof gameControlsReducer>[1]} actions */
const gameState = (...actions) =>
  actions.reduce(gameControlsReducer, createGameControlsState(config));
/**
 * @template {object} T
 * @param {T} value
 * @returns {Readonly<T>}
 */
const freeze = (value) => {
  for (const child of Object.values(value)) {
    if (child && typeof child === "object") freeze(child);
  }
  return Object.freeze(value);
};

test("initial controls preserve independent button defaults and caller-supplied timer configuration", () => {
  assert.deepEqual(createGameControlsState(config), {
    undo: { visible: false, enabled: false },
    automove: { visible: false, enabled: true },
    resignVisible: false,
    primaryAction: PrimaryActionType.None,
    timer: {
      mode: "hidden",
      config,
      enableAfterMs: null,
      startEnabled: false,
      claimEnabled: true,
    },
    confirmation: "none",
  });
});

/** @param {ReturnType<typeof createGameControlsState>["confirmation"]} confirmation */
const controlsWithTimer = (confirmation) =>
  freeze({
    ...gameState(
      { type: "showTimerProgress", config, enableWhenTargetReached: true },
      {
        type: "checkTimerDeadline",
        now: { wallMs: 61000, monotonicMs: 61000 },
      },
      { type: "disableVictoryClaim" },
    ),
    undo: { visible: true, enabled: true },
    automove: { visible: true, enabled: false },
    resignVisible: true,
    primaryAction: PrimaryActionType.Rematch,
    confirmation,
  });

test("confirmation updates preserve derived actions and timer state", () => {
  const before = controlsWithTimer("none");
  const after = gameControlsReducer(before, {
    type: "setConfirmation",
    confirmation: "timer",
  });
  assert.deepEqual(after, { ...before, confirmation: "timer" });
  assert.equal(after.undo, before.undo);
  assert.equal(after.automove, before.automove);
  assert.equal(after.timer, before.timer);
});

test("timer transitions hide turn actions, preserve enablement and resign confirmation, and dismiss timer confirmations", () => {
  const nextConfig = {
    duration: 120,
    progress: 20,
    startedAt: { wallMs: 2000, monotonicMs: 2000 },
  };
  for (const confirmation of /** @type {const} */ ([
    "none",
    "resign",
    "timer",
    "claim",
  ])) {
    const initial = controlsWithTimer(confirmation);
    const progressing = gameControlsReducer(initial, {
      type: "showTimerProgress",
      config: nextConfig,
      enableWhenTargetReached: true,
    });
    const claim = gameControlsReducer(initial, { type: "showVictoryClaim" });
    for (const state of [progressing, claim]) {
      assert.deepEqual(state.undo, { visible: false, enabled: true });
      assert.deepEqual(state.automove, { visible: false, enabled: false });
      assert.equal(state.resignVisible, true);
      assert.equal(state.primaryAction, PrimaryActionType.Rematch);
      assert.equal(
        state.confirmation,
        confirmation === "resign" ? "resign" : "none",
      );
    }
    assert.deepEqual(progressing.timer, {
      mode: "progressing",
      config: nextConfig,
      enableAfterMs: 100000,
      startEnabled: false,
      claimEnabled: false,
    });
    assert.deepEqual(claim.timer, {
      mode: "claim",
      config,
      enableAfterMs: null,
      startEnabled: true,
      claimEnabled: true,
    });
  }
});

test("only progressing timers can be enabled, including after a stale deadline action", () => {
  assert.equal(
    gameState({
      type: "checkTimerDeadline",
      now: { wallMs: 61000, monotonicMs: 61000 },
    }).timer.startEnabled,
    false,
  );
  const state = gameState(
    { type: "showTimerProgress", config, enableWhenTargetReached: true },
    { type: "checkTimerDeadline", now: { wallMs: 61000, monotonicMs: 61000 } },
    { type: "hideTimers" },
    { type: "showVictoryClaim" },
    { type: "checkTimerDeadline", now: { wallMs: 61000, monotonicMs: 61000 } },
  );
  assert.equal(state.timer.mode, "claim");
  assert.equal(state.timer.startEnabled, false);
  assert.equal(state.timer.claimEnabled, true);
});

test("only the current cooldown can enable a timer, and the deadline is consumed once", () => {
  const cooldown = gameState({
    type: "showTimerProgress",
    config,
    enableWhenTargetReached: true,
  });
  assert.equal(cooldown.timer.enableAfterMs, 50000);
  const replacement = gameControlsReducer(cooldown, {
    type: "showTimerProgress",
    config: { ...config, startedAt: { wallMs: 5000, monotonicMs: 5000 } },
    enableWhenTargetReached: true,
  });
  assert.equal(
    gameControlsReducer(replacement, {
      type: "checkTimerDeadline",
      now: { wallMs: 51000, monotonicMs: 51000 },
    }),
    replacement,
  );
  const enabled = gameControlsReducer(replacement, {
    type: "checkTimerDeadline",
    now: { wallMs: 55000, monotonicMs: 55000 },
  });
  assert.equal(enabled.timer.startEnabled, true);
  assert.equal(enabled.timer.enableAfterMs, null);
  for (const state of [
    enabled,
    gameControlsReducer(enabled, { type: "disableTimer" }),
    gameControlsReducer(cooldown, { type: "disableTimer" }),
    gameControlsReducer(cooldown, { type: "showVictoryClaim" }),
    gameControlsReducer(cooldown, { type: "hideTimers" }),
    gameControlsReducer(cooldown, {
      type: "showTimerProgress",
      config,
      enableWhenTargetReached: false,
    }),
  ]) {
    assert.equal(state.timer.enableAfterMs, null);
    assert.equal(
      gameControlsReducer(state, {
        type: "checkTimerDeadline",
        now: { wallMs: 60000, monotonicMs: 60000 },
      }),
      state,
    );
  }
});

test("a cooldown ends when either elapsed time or the wall clock reaches the deadline", () => {
  const state = gameState({
    type: "showTimerProgress",
    config,
    enableWhenTargetReached: true,
  });
  for (const now of [
    { wallMs: -9000, monotonicMs: 51000 },
    { wallMs: 51000, monotonicMs: 1001 },
  ]) {
    const ready = gameControlsReducer(state, {
      type: "checkTimerDeadline",
      now,
    });
    assert.equal(ready.timer.startEnabled, true);
    assert.equal(ready.timer.enableAfterMs, null);
  }
});

test("hiding timers leaves independent controls and resign confirmation intact", () => {
  const initial = controlsWithTimer("resign");
  const state = gameControlsReducer(initial, { type: "hideTimers" });
  assert.equal(state.timer.mode, "hidden");
  assert.equal(state.timer.startEnabled, false);
  assert.equal(state.timer.claimEnabled, false);
  assert.equal(state.undo, initial.undo);
  assert.equal(state.automove, initial.automove);
  assert.equal(state.primaryAction, initial.primaryAction);
  assert.equal(state.resignVisible, true);
  assert.equal(state.confirmation, "resign");
  for (const confirmation of /** @type {const} */ (["timer", "claim"])) {
    assert.equal(
      gameControlsReducer({ ...state, confirmation }, { type: "hideTimers" })
        .confirmation,
      "none",
    );
  }
});

test("disabling pending timer actions leaves the other request and its configuration intact", () => {
  const initial = controlsWithTimer("none");
  const disabled = gameControlsReducer(initial, { type: "disableTimer" });
  assert.deepEqual(disabled.timer, { ...initial.timer, startEnabled: false });
  assert.equal(disabled.timer.config, initial.timer.config);
  assert.equal(
    gameControlsReducer(disabled, { type: "disableTimer" }),
    disabled,
  );
  const claim = gameControlsReducer(disabled, { type: "showVictoryClaim" });
  const pending = gameControlsReducer(claim, { type: "disableVictoryClaim" });
  assert.deepEqual(pending.timer, { ...claim.timer, claimEnabled: false });
  assert.equal(pending.timer.config, initial.timer.config);
  assert.equal(
    gameControlsReducer(pending, { type: "disableVictoryClaim" }),
    pending,
  );
});

test("opening and dismissing confirmations cannot retain a second game confirmation", () => {
  let state = createGameControlsState(config);
  for (const confirmation of /** @type {const} */ ([
    "resign",
    "timer",
    "claim",
    "resign",
    "none",
  ])) {
    state = gameControlsReducer(state, {
      type: "setConfirmation",
      confirmation,
    });
    assert.equal(state.confirmation, confirmation);
  }
});

test("repeated hide and claim actions preserve state identity once their changes are applied", () => {
  for (const type of /** @type {const} */ ([
    "hideTimers",
    "showVictoryClaim",
  ])) {
    for (const confirmation of /** @type {const} */ ([
      "none",
      "resign",
      "timer",
      "claim",
    ])) {
      const action = { type };
      const state = freeze(
        gameControlsReducer(controlsWithTimer(confirmation), action),
      );
      assert.strictEqual(gameControlsReducer(state, action), state);
    }
  }
});

test("confirmation completion wins after synchronous controller updates in the same dispatch batch", () => {
  const timer = gameState(
    { type: "showTimerProgress", config, enableWhenTargetReached: true },
    { type: "checkTimerDeadline", now: { wallMs: 61000, monotonicMs: 61000 } },
    { type: "setConfirmation", confirmation: "timer" },
    { type: "setConfirmation", confirmation: "none" },
    { type: "showTimerProgress", config, enableWhenTargetReached: true },
    { type: "checkTimerDeadline", now: { wallMs: 61000, monotonicMs: 61000 } },
    { type: "showVictoryClaim" },
    { type: "disableTimer" },
  );
  assert.equal(timer.timer.startEnabled, false);
  assert.equal(timer.timer.mode, "claim");
  const claim = gameState(
    { type: "showVictoryClaim" },
    { type: "setConfirmation", confirmation: "claim" },
    { type: "setConfirmation", confirmation: "none" },
    { type: "showVictoryClaim" },
    { type: "showTimerProgress", config, enableWhenTargetReached: true },
    { type: "disableVictoryClaim" },
  );
  assert.equal(claim.timer.claimEnabled, false);
  assert.equal(claim.timer.mode, "progressing");
  assert.equal(timer.confirmation, "none");
  assert.equal(claim.confirmation, "none");
});

/** @param {...Parameters<typeof automatchCancellationReducer>[1]} actions */
const cancellation = (...actions) =>
  actions.reduce(automatchCancellationReducer, initialAutomatchCancellation);

test("the current session determines automatch visibility and availability", () => {
  for (const [mode, visible, enabled, waiting] of /** @type {const} */ ([
    ["hidden", false, false, false],
    ["unavailable", false, false, false],
    ["available", true, true, false],
    ["waiting", true, false, true],
  ])) {
    assert.deepEqual(
      deriveAutomatchControls(mode, initialAutomatchCancellation),
      {
        visible,
        enabled,
        waiting,
        cancelVisible: false,
        cancelDisabled: false,
      },
    );
  }
});

test("a fresh wait only reveals Cancel at the deadline", () => {
  const before = initialAutomatchCancellation;
  assert.equal(
    automatchCancellationReducer(before, "requestCancellation"),
    before,
  );
  const ready = automatchCancellationReducer(before, "revealCancel");
  assert.deepEqual(deriveAutomatchControls("waiting", ready), {
    visible: true,
    enabled: false,
    waiting: true,
    cancelVisible: true,
    cancelDisabled: false,
  });
  assert.equal(
    automatchCancellationReducer(freeze(ready), "revealCancel"),
    ready,
  );
});

test("leaving a wait hides stale cancel state before cleanup", () => {
  for (const mode of /** @type {const} */ ([
    "hidden",
    "unavailable",
    "available",
  ])) {
    const expected = deriveAutomatchControls(
      mode,
      initialAutomatchCancellation,
    );
    for (const state of [
      cancellation("revealCancel"),
      cancellation("revealCancel", "requestCancellation"),
    ]) {
      assert.deepEqual(deriveAutomatchControls(mode, state), expected);
      assert.equal(
        automatchCancellationReducer(state, "reset"),
        initialAutomatchCancellation,
      );
    }
  }
});

test("pending navigation shows Cancel immediately until the session takes over", () => {
  const selected = cancellation(
    "revealCancel",
    "requestCancellation",
    "selectPending",
  );
  const waiting = deriveAutomatchControls(
    "waiting",
    cancellation("revealCancel"),
  );
  for (const mode of /** @type {const} */ ([
    "available",
    "hidden",
    "unavailable",
    "waiting",
  ])) {
    assert.deepEqual(deriveAutomatchControls(mode, selected), waiting);
  }
  const admitted = automatchCancellationReducer(selected, "revealCancel");
  assert.deepEqual(deriveAutomatchControls("waiting", admitted), waiting);
  assert.equal(deriveAutomatchControls("hidden", admitted).visible, false);
  assert.equal(deriveAutomatchControls("available", admitted).enabled, true);
});

test("repeated reveals cannot unlock an in-flight cancellation", () => {
  for (const initial of /** @type {const} */ ([
    "selectPending",
    "revealCancel",
  ])) {
    const pending = freeze(cancellation(initial, "requestCancellation"));
    assert.equal(
      automatchCancellationReducer(pending, "requestCancellation"),
      pending,
    );
    const revealed = automatchCancellationReducer(pending, "revealCancel");
    assert.deepEqual(deriveAutomatchControls("waiting", revealed), {
      visible: true,
      enabled: false,
      waiting: true,
      cancelVisible: true,
      cancelDisabled: true,
    });
  }
});

test("failed cancellation and profile reset restore retry without losing the selected match", () => {
  for (const initial of /** @type {const} */ ([
    "selectPending",
    "revealCancel",
  ])) {
    const ready = cancellation(initial);
    const pending = automatchCancellationReducer(ready, "requestCancellation");
    const retry = automatchCancellationReducer(pending, "finishCancellation");
    assert.deepEqual(retry, ready);
    assert.deepEqual(
      automatchCancellationReducer(retry, "requestCancellation"),
      pending,
    );
    assert.equal(
      automatchCancellationReducer(retry, "finishCancellation"),
      retry,
    );
  }
});

test("a fresh wait clears optimistic selection and ignores late cancellation completion", () => {
  const state = cancellation(
    "selectPending",
    "requestCancellation",
    "reset",
    "finishCancellation",
  );
  assert.equal(state, initialAutomatchCancellation);
  assert.equal(deriveAutomatchControls("waiting", state).cancelVisible, false);
  assert.equal(deriveAutomatchControls("hidden", state).visible, false);
});
