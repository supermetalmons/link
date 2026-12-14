import assert from "node:assert/strict";
import test from "node:test";
import {
  resetWagerStore,
  subscribeToWagerState,
} from "../src/game/wagerState.ts";

test("a new wager listener receives nested updates and is removed if setup fails", () => {
  const failure = new Error("initial callback failed");
  let calls = 0;
  const listener = () => {
    if (++calls === 1) {
      resetWagerStore();
      throw failure;
    }
  };
  assert.throws(
    () => subscribeToWagerState(listener),
    (error) => error === failure,
  );
  assert.equal(calls, 2);
  resetWagerStore();
  assert.equal(calls, 2);
});

test("a failed repeat subscription preserves the original wager listener", () => {
  let calls = 0;
  const listener = () => {
    if (++calls === 2) throw new Error("repeat subscription");
  };
  const unsubscribe = subscribeToWagerState(listener);
  try {
    assert.throws(() => subscribeToWagerState(listener), /repeat subscription/);
    resetWagerStore();
    assert.equal(calls, 3);
  } finally {
    unsubscribe();
  }
  resetWagerStore();
  assert.equal(calls, 3);
});
