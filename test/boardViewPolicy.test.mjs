import assert from "node:assert/strict";
import test from "node:test";
import { deriveBoardViewControls } from "../src/game/boardViewPolicy.ts";
import {
  createGameControlsContext,
  createSessionControlFacts,
} from "../src/game/gameControlsModel.ts";

/** @type {Parameters<typeof deriveBoardViewControls>[2]} */
const idle = {
  timer: {
    mode: "hidden",
    config: {
      duration: 60,
      progress: 0,
      startedAt: { wallMs: 0, monotonicMs: 0 },
    },
    startEnabled: false,
    enableAfterMs: null,
    claimEnabled: true,
  },
  confirmation: "none",
  inviteReadyToCopy: false,
};

/**
 * @param {Partial<Parameters<typeof deriveBoardViewControls>[0]>} context
 * @param {Partial<Parameters<typeof deriveBoardViewControls>[1]>} [facts]
 */
const controls = (context, facts = {}) =>
  deriveBoardViewControls(
    { ...createGameControlsContext(), ...context },
    { ...createSessionControlFacts(), phase: "playing", ...facts },
    idle,
  );

test("the side to move controls live actions, independently of timer delivery", () => {
  for (const isPlayerSideTurn of [true, false]) {
    const view = controls(
      { isOnlineGame: true },
      { isPlayerSideTurn, canUndo: true },
    );
    assert.equal(view.gameControls.undo.visible, isPlayerSideTurn);
    assert.equal(view.gameControls.undo.enabled, isPlayerSideTurn);
    assert.equal(view.gameControls.automove.visible, isPlayerSideTurn);
    assert.equal(view.gameControls.resignVisible, true);
    assert.equal(view.moveHistoryVisible, true);
    assert.equal(view.voiceReactionVisible, true);
  }
});

test("pending rematches only expose move history on the selected archive", () => {
  const pending = { isOnlineGame: true, isWaitingForRematchResponse: true };
  for (const hasHistory of [false, true]) {
    assert.equal(
      controls({ ...pending, boardViewMode: "waitingLive" }, { hasHistory })
        .moveHistoryVisible,
      false,
    );
    assert.equal(
      controls({ ...pending, boardViewMode: "historicalView" }, { hasHistory })
        .moveHistoryVisible,
      true,
    );
  }
});

test("only an eligible online player can end a pending proposal or resume a completed round", () => {
  for (const boardViewMode of /** @type {const} */ ([
    "activeLive",
    "historicalView",
    "waitingLive",
  ])) {
    const context = { isOnlineGame: true, boardViewMode };
    const waiting = { ...context, isWaitingForRematchResponse: true };
    const pending = controls(waiting, { canEndMatch: true });
    assert.equal(pending.endMatchVisible, true);
    assert.equal(pending.endMatchConfirmed, false);
    assert.equal(pending.gameControls.primaryAction, "none");
    assert.equal(pending.gameControls.resignVisible, false);
    assert.equal(
      controls(waiting, { canEndMatch: true, ending: true }).endMatchVisible,
      false,
    );
    assert.equal(
      controls({ ...waiting, isWatchOnly: true }, { canEndMatch: true })
        .endMatchVisible,
      false,
    );
    const ended = controls({
      ...context,
      isSeriesEnded: true,
      isGameOver: true,
    });
    assert.equal(ended.endMatchVisible, true);
    assert.equal(ended.endMatchConfirmed, true);
    assert.equal(ended.gameControls.primaryAction, "none");
    const event = controls(
      { ...context, isGameOver: true },
      { eventOwned: true, canEndMatch: true },
    );
    assert.equal(event.endMatchConfirmed, true);
    assert.equal(event.gameControls.primaryAction, "none");
  }
});

test("spectating, inspecting an archive and awaiting the final pair block all play commands", () => {
  for (const state of /** @type {const} */ ([
    { isWatchOnly: true },
    { boardViewMode: "historicalView" },
    { isAwaitingMatchResult: true },
  ])) {
    const view = controls(
      { isOnlineGame: true, ...state },
      { isPlayerSideTurn: true, canUndo: true, hasHistory: true },
    );
    assert.equal(view.gameControls.resignVisible, false);
    assert.equal(view.gameControls.automove.visible, false);
    assert.equal(view.gameControls.undo.visible, false);
    assert.equal(view.moveHistoryVisible, true);
    assert.equal(view.voiceReactionVisible, !view.watchOnlyVisible);
    assert.equal(view.gameControls.timer.mode, "hidden");
  }
});

test("missing invites clear both wait modes, while unavailable invites keep their recovery actions", () => {
  for (const loadStatus of /** @type {const} */ ([
    "unavailable",
    "not-found",
  ])) {
    const missing = loadStatus === "not-found";
    assert.equal(
      controls({ isOnlineGame: true }, { phase: "invite", loadStatus })
        .automatch,
      missing ? "hidden" : "unavailable",
    );
    assert.equal(
      controls({ isOnlineGame: true }, { phase: "playing", loadStatus })
        .automatch,
      "hidden",
    );
    const invite = controls(
      { isOnlineGame: true },
      { phase: "ownInvite", loadStatus },
    );
    assert.equal(invite.inviteLinkVisible, !missing);
    assert.equal(invite.inviteReadyToCopy, !missing);
    const queue = controls(
      { isOnlineGame: true },
      { phase: "automatch", loadStatus },
    );
    assert.equal(queue.automatch, missing ? "hidden" : "waiting");
    assert.equal(
      queue.waitingText,
      missing
        ? "Game not found."
        : "Couldn't load this game. Reload to try again.",
    );
  }
});

test("local modes keep their own choices across live and archive views", () => {
  const bot = controls({ isGameWithBot: true });
  assert.equal(bot.voiceReactionVisible, true);
  assert.equal(bot.gameControls.automove.enabled, false);
  assert.equal(
    controls({ isGameWithBot: true, boardViewMode: "historicalView" })
      .voiceReactionVisible,
    true,
  );
  const local = controls({}, { phase: "snapshot" });
  assert.equal(local.gameControls.resignVisible, false);
  assert.equal(local.gameControls.automove.visible, true);
  assert.equal(local.endMatchVisible, false);
  const puzzle = controls({ puzzleMode: true });
  assert.equal(puzzle.gameControls.undo.visible, true);
  assert.equal(puzzle.gameControls.automove.visible, false);
  assert.equal(puzzle.voiceReactionVisible, false);
  assert.equal(puzzle.moveHistoryVisible, false);
  assert.equal(
    controls({ puzzleMode: true, isGameOver: true }).replayPuzzleVisible,
    true,
  );
});

test("completed event games show Finished to spectators without offering any player commands", () => {
  const spectator = { isOnlineGame: true, isWatchOnly: true, isGameOver: true };
  const event = controls(spectator, { eventOwned: true, canEndMatch: true });
  assert.equal(event.endMatchVisible, true);
  assert.equal(event.endMatchConfirmed, true);
  assert.equal(event.gameControls.primaryAction, "none");
  assert.equal(event.gameControls.resignVisible, false);
  assert.equal(controls(spectator).endMatchVisible, false);
  assert.equal(
    controls({ ...spectator, isGameOver: false }, { eventOwned: true })
      .endMatchVisible,
    false,
  );
});

test("the navigation phase changes when an opponent arrives and stays stable across turns", () => {
  const online = { isOnlineGame: true };
  for (const phase of /** @type {const} */ ([
    "ownInvite",
    "automatch",
    "joining",
  ])) {
    assert.equal(controls(online, { phase }).navigationPhase, "waiting");
  }
  for (const isPlayerSideTurn of [true, false]) {
    assert.equal(
      controls(online, { isPlayerSideTurn }).navigationPhase,
      "playing",
    );
  }
});

test("an earlier move disables play without discarding the live timer", () => {
  const reviewing = {
    isOnlineGame: true,
    isReviewingMove: true,
    didConnect: true,
  };
  const player = controls(reviewing, { isPlayerSideTurn: true, canUndo: true });
  assert.equal(player.gameControls.undo.enabled, false);
  assert.equal(player.gameControls.automove.enabled, false);
  const timer = { ...idle.timer, mode: /** @type {const} */ ("claim") };
  const opponent = deriveBoardViewControls(
    { ...createGameControlsContext(), ...reviewing },
    { ...createSessionControlFacts(), phase: "playing" },
    { ...idle, timer },
  );
  assert.equal(opponent.gameControls.timer, timer);
});
