import assert from "node:assert/strict";
import test from "node:test";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";

registerTypeScriptTestHooks();

const { createDudeAnimation } =
  await import("../src/ui/island/dudeAnimation.ts");

function setup() {
  let nextId = 0;
  /** @type {Map<number, FrameRequestCallback>} */
  const frames = new Map();
  const layer = () => ({
    style: {
      transform: "",
      setProperty() {},
      removeProperty() {
        return "";
      },
    },
  });
  const strip = layer();
  const sheet = { naturalWidth: 400, naturalHeight: 500 };
  const sprite = { wrap: layer(), frame: layer(), strip, sheet };
  const animation = createDudeAnimation(() => sprite, {
    requestAnimationFrame(callback) {
      const id = nextId++;
      frames.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id) {
      frames.delete(id);
    },
  });
  function nextFrame() {
    assert.equal(frames.size, 1);
    const entry = frames.entries().next().value;
    assert.ok(entry);
    frames.delete(entry[0]);
    return entry[1];
  }
  return { animation, frames, nextFrame, strip, sheet };
}

test("stop cancels initialization, its retries, and active frames", () => {
  const { animation, frames, nextFrame, sheet, strip } = setup();
  animation.play("walking");
  animation.stop();
  assert.equal(frames.size, 0);

  sheet.naturalWidth = 0;
  animation.play("mining");
  nextFrame()(0);
  assert.equal(frames.size, 1);
  animation.stop();
  assert.equal(frames.size, 0);
  assert.equal(strip.style.transform, "");

  sheet.naturalWidth = 400;
  animation.play("standing");
  nextFrame()(10);
  animation.stop();
  animation.stop();
  assert.equal(frames.size, 0);
  assert.equal(animation.kind, undefined);
});

test("stale initialization and walking callbacks cannot replace a new action", () => {
  const { animation, frames, nextFrame, strip } = setup();
  animation.play("standing");
  const staleInit = nextFrame();
  let steps = 0;
  animation.play("walking", { onStep: () => steps++ });
  staleInit(0);
  assert.equal(strip.style.transform, "");
  nextFrame()(10);
  const staleWalk = nextFrame();
  animation.play("mining");
  nextFrame()(20);
  staleWalk(200);
  assert.equal(strip.style.transform, "translate(0%, 0%)");
  assert.equal(steps, 0);
  assert.equal(frames.size, 1);
});

test("walking loops from frame one and checks material pickup on every tick", () => {
  const { animation, nextFrame, strip } = setup();
  let steps = 0;
  animation.play("walking", { onStep: () => steps++ });
  animation.play("walking");
  nextFrame()(10);
  assert.equal(strip.style.transform, "translate(-25%, -20%)");
  nextFrame()(129);
  nextFrame()(130);
  assert.equal(steps, 2);
  strip.style.transform = "";
  animation.resize();
  assert.equal(strip.style.transform, "translate(-50%, -20%)");
  nextFrame()(370);
  assert.equal(strip.style.transform, "translate(0%, -20%)");
  nextFrame()(490);
  assert.equal(strip.style.transform, "translate(-25%, -20%)");
});

test("mining and petting play once, then return to the standing loop", () => {
  for (const kind of /** @type {const} */ (["mining", "petting"])) {
    const { animation, nextFrame, strip } = setup();
    const row = kind === "mining" ? 0 : -40;
    animation.play(kind);
    nextFrame()(0);
    nextFrame()(175);
    assert.equal(strip.style.transform, `translate(-25%, ${row}%)`);
    animation.play(kind);
    nextFrame()(699);
    assert.equal(strip.style.transform, `translate(-75%, ${row}%)`);
    nextFrame()(700);
    assert.equal(animation.kind, "standing");
    nextFrame()(710);
    assert.equal(strip.style.transform, "translate(0%, -60%)");
    nextFrame()(910);
    assert.equal(strip.style.transform, "translate(-25%, -60%)");
    nextFrame()(1510);
    assert.equal(strip.style.transform, "translate(0%, -60%)");
  }
});
