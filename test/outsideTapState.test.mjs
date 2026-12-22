import assert from "node:assert/strict";
import test from "node:test";
import * as timing from "../src/ui/controls/controlTiming.ts";

for (const mobile of [false, true]) {
  test(`first board input is available before a real popup dismissal (${mobile ? "mobile" : "desktop"})`, () => {
    let now = 0;
    const state = timing.createOutsideTapState(mobile, () => now);
    assert.equal(state.didNotDismissAnythingWithOutsideTapJustNow(), true);
    state.resetOutsideTapDismissTimeout();
    assert.equal(state.didNotDismissAnythingWithOutsideTapJustNow(), true);
    state.didDismissSomethingWithOutsideTapJustNow();
    assert.equal(state.didNotDismissAnythingWithOutsideTapJustNow(), false);
    now = timing.getOutsideTapDismissThresholdMs(mobile) - 1;
    assert.equal(state.didNotDismissAnythingWithOutsideTapJustNow(), false);
    now++;
    assert.equal(state.didNotDismissAnythingWithOutsideTapJustNow(), true);
    state.didDismissSomethingWithOutsideTapJustNow();
    state.resetOutsideTapDismissTimeout();
    assert.equal(state.didNotDismissAnythingWithOutsideTapJustNow(), !mobile);
  });
}
