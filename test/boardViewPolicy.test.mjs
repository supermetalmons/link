import assert from "node:assert/strict";
import test from "node:test";
import { deriveBoardViewControls } from "../src/game/boardViewPolicy.ts";

/** @type {Parameters<typeof deriveBoardViewControls>[0]} */
const context = {
  mode: "activeLive",
  isOnlineGame: false,
  isWatchOnly: false,
  isGameWithBot: false,
  canEndMatch: false,
  isSeriesEnded: false,
};

/** @param {Partial<Parameters<typeof deriveBoardViewControls>[0]>} overrides */
const controls = (overrides) =>
  deriveBoardViewControls({ ...context, ...overrides });

const preservedGameControls = {
  hideGameControls: false,
  automoveVisible: null,
  undoVisible: null,
  undoEnabled: null,
  hideTimers: false,
};
const waitingGameControls = {
  hideGameControls: false,
  automoveVisible: false,
  undoVisible: false,
  undoEnabled: false,
  hideTimers: true,
};
const historicalGameControls = {
  hideGameControls: true,
  automoveVisible: null,
  undoVisible: null,
  undoEnabled: null,
  hideTimers: true,
};

test("live views preserve end controls and local reaction state", () => {
  for (const isGameWithBot of [false, true]) {
    assert.deepEqual(controls({ isGameWithBot, isSeriesEnded: true }), {
      endMatchVisible: null,
      endMatchConfirmed: null,
      voiceReactionVisible: null,
      ...preservedGameControls,
    });
  }
  for (const isWatchOnly of [false, true]) {
    assert.deepEqual(controls({ isOnlineGame: true, isWatchOnly }), {
      endMatchVisible: null,
      endMatchConfirmed: null,
      voiceReactionVisible: !isWatchOnly,
      ...preservedGameControls,
    });
  }
});

test("waiting and historical views only show End Match when the participant can end the series", () => {
  for (const mode of /** @type {const} */ (["waitingLive", "historicalView"])) {
    for (const canEndMatch of [false, true]) {
      assert.deepEqual(controls({ mode, isOnlineGame: true, canEndMatch }), {
        endMatchVisible: canEndMatch,
        endMatchConfirmed: null,
        voiceReactionVisible: true,
        ...(mode === "waitingLive"
          ? waitingGameControls
          : historicalGameControls),
      });
    }
  }
});

test("the ended series stays confirmed in history", () => {
  const historical = /** @type {const} */ ({
    mode: "historicalView",
    isOnlineGame: true,
  });
  assert.deepEqual(controls({ ...historical, isSeriesEnded: true }), {
    endMatchVisible: true,
    endMatchConfirmed: true,
    voiceReactionVisible: true,
    ...historicalGameControls,
  });
});

test("historical spectators and local games do not inherit online end controls", () => {
  for (const role of [
    { isOnlineGame: true, isWatchOnly: true },
    { isOnlineGame: false, isWatchOnly: false },
  ]) {
    assert.deepEqual(
      controls({
        mode: "historicalView",
        ...role,
        canEndMatch: true,
        isSeriesEnded: true,
      }),
      {
        endMatchVisible: false,
        endMatchConfirmed: null,
        voiceReactionVisible: false,
        ...historicalGameControls,
      },
    );
  }
  assert.deepEqual(controls({ mode: "historicalView", isGameWithBot: true }), {
    endMatchVisible: false,
    endMatchConfirmed: null,
    voiceReactionVisible: true,
    ...historicalGameControls,
  });
});
