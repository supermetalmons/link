import assert from "node:assert/strict";
import test from "node:test";
import { resolveResignation } from "../src/game/resignation.ts";

/** @type {Parameters<typeof resolveResignation>[0]} */
const context = {
  sender: "white",
  playerSideColor: "black",
  isGameOver: false,
  hasWinner: false,
  onConnect: false,
  isWatchOnly: false,
};

test("live resignation feedback follows the sender and skips match completion for spectators", () => {
  const victory = {
    kind: "resigned",
    color: "white",
    animateWager: true,
    result: "victory",
    shouldFinishMatch: true,
  };
  assert.deepEqual(resolveResignation(context), victory);
  assert.deepEqual(resolveResignation({ ...context, isWatchOnly: true }), {
    ...victory,
    shouldFinishMatch: false,
  });
  assert.deepEqual(resolveResignation({ ...context, sender: "self" }), {
    ...victory,
    color: "black",
    result: "defeat",
  });
});

test("reconnect restores the resigned side silently", () => {
  assert.deepEqual(resolveResignation({ ...context, onConnect: true }), {
    kind: "resigned",
    color: "white",
    animateWager: false,
    result: null,
    shouldFinishMatch: false,
  });
});

test("an existing winner takes priority and repeated terminal events are ignored", () => {
  assert.deepEqual(resolveResignation({ ...context, hasWinner: true }), {
    kind: "existing-winner",
  });
  for (const hasWinner of [false, true]) {
    assert.equal(
      resolveResignation({ ...context, isGameOver: true, hasWinner }),
      null,
    );
  }
});
