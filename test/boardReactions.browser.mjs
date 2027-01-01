import { createComponentFixture } from "./support/componentFixture.ts";
import { required } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import test from "node:test";

const fixture = createComponentFixture({
  route: "/__reactions",
  harness: "boardReactionsHarness.tsx",
  ready: () => !!window.boardReactionsHarness,
});

/**
 * @template {keyof typeof window.boardReactionsHarness} K
 * @param {import("playwright").Page} page
 * @param {K} method
 * @param {Parameters<(typeof window.boardReactionsHarness)[K]>} args
 * @returns {Promise<Awaited<ReturnType<(typeof window.boardReactionsHarness)[K]>>>}
 */
const invoke = async (page, method, ...args) =>
  await page.evaluate(
    async ({ method, args }) => {
      /** @type {ReturnType<(typeof window.boardReactionsHarness)[K]>} */
      const result = Reflect.apply(
        window.boardReactionsHarness[method],
        window.boardReactionsHarness,
        args,
      );
      return await result;
    },
    {
      method,
      args,
    },
  );
/** @param {import("playwright").Page} page */
const snapshot = (page) => invoke(page, "snapshot");
/** @param {ReturnType<typeof window.boardReactionsHarness.snapshot>} state */
const videoIds = (state) => state.videos.map((video) => video.id);

test("reactions retain pre-layout state, placement, media sources, and isolate parent renders", async () => {
  await fixture(async (page) => {
    await invoke(page, "render", false);
    await invoke(page, "show", true, 17);
    await invoke(page, "show", false, 20);
    assert.deepEqual(videoIds(await snapshot(page)), []);
    await invoke(page, "render", true);
    const state = await snapshot(page);
    assert.deepEqual(videoIds(state), [17, 20]);
    assert.deepEqual(state.children, ["wagers", "DIV", "DIV", "overlay"]);
    assert.deepEqual(state.wrappers, [
      { top: "7.02%", height: "12.5%", transform: "translate(-50%, -100%)" },
      { top: "85.22%", height: "12.5%", transform: "translateX(-50%)" },
    ]);
    assert.ok(state.videos.every((video) => video.muted && video.playsInline));
    assert.deepEqual(required(state.videos[0]).sources, [
      'video/quicktime; codecs="hvc1"',
      "video/webm",
    ]);
    await invoke(page, "advance", 400);
    const appeared = await snapshot(page);
    assert.ok(appeared.videos.every((video) => video.opacity === "1"));
    assert.equal(appeared.parentRenders, state.parentRenders);
    await invoke(page, "render", true, true);
    assert.deepEqual((await snapshot(page)).wrappers, [
      { top: "7.05%", height: "13.5%", transform: "translate(-50%, -100%)" },
      { top: "89.65%", height: "13.5%", transform: "translateX(-50%)" },
    ]);
  });
});

test("playback updates lifetime and replacement ignores stale playback failures", async () => {
  await fixture(async (page) => {
    await invoke(page, "render");
    await invoke(page, "pendingPlayback", true);
    await invoke(page, "show", false, 1);
    await invoke(page, "show", false, 2);
    await invoke(page, "rejectPlay", 0, "NotAllowedError");
    assert.deepEqual(videoIds(await snapshot(page)), [2]);
    await invoke(page, "advance", 400);
    assert.equal(required((await snapshot(page)).videos[0]).opacity, "1");
    await invoke(page, "playing", false, 2, 1);
    assert.deepEqual((await snapshot(page)).timers, [1700]);
    await invoke(page, "advance", 1699);
    assert.equal(required((await snapshot(page)).videos[0]).opacity, "1");
    await invoke(page, "advance", 1);
    assert.equal(required((await snapshot(page)).videos[0]).opacity, "0");
    await invoke(page, "advance", 200);
    assert.deepEqual(videoIds(await snapshot(page)), []);
    await invoke(page, "show", false, 3);
    await invoke(page, "playing", false, 30);
    assert.deepEqual((await snapshot(page)).timers, [400, 12000]);
    await invoke(page, "playing", false, 0.1);
    assert.deepEqual((await snapshot(page)).timers, [400, 1000]);
  });
});

test("page resume resumes active playback and expires suspended reactions", async () => {
  await fixture(async (page) => {
    await invoke(page, "render");
    await invoke(page, "show", true, 17);
    const first = await snapshot(page);
    await invoke(page, "resume", "visibilitychange", "hidden");
    assert.equal((await snapshot(page)).playCount, first.playCount);
    await invoke(page, "resume", "focus");
    assert.equal((await snapshot(page)).playCount, first.playCount + 1);
    await invoke(page, "advance", 7001, false);
    await invoke(page, "resume", "pageshow");
    assert.equal(required((await snapshot(page)).videos[0]).opacity, "0");
    await invoke(page, "advance", 121, false);
    await invoke(page, "resume", "visibilitychange");
    assert.deepEqual(videoIds(await snapshot(page)), []);
  });
});

test("clearing both reactions cancels old timers and preserves new reactions", async () => {
  await fixture(async (page) => {
    await invoke(page, "render");
    await invoke(page, "show", false, 1);
    await invoke(page, "show", true, 2);
    await invoke(page, "clear", true);
    assert.deepEqual((await snapshot(page)).timers, [120, 120]);
    await invoke(page, "advance", 120);
    assert.deepEqual(videoIds(await snapshot(page)), []);
    await invoke(page, "show", false, 3);
    await invoke(page, "clear", false);
    assert.deepEqual((await snapshot(page)).timers, []);
    assert.deepEqual(videoIds(await snapshot(page)), []);
    await invoke(page, "show", false, 4);
    await invoke(page, "advance", 400);
    assert.deepEqual(videoIds(await snapshot(page)), [4]);
    assert.equal(required((await snapshot(page)).videos[0]).opacity, "1");
    await invoke(page, "dispose");
    await invoke(page, "show", false, 5);
    assert.deepEqual((await snapshot(page)).timers, []);
    assert.deepEqual(videoIds(await snapshot(page)), []);
  });
});

test("source errors do not dismiss a reaction but media element errors do", async () => {
  await fixture(async (page) => {
    await invoke(page, "render");
    await invoke(page, "show", false, 1);
    await invoke(page, "advance", 400);
    await invoke(page, "error", false, true);
    assert.equal(required((await snapshot(page)).videos[0]).opacity, "1");
    await invoke(page, "error", false);
    assert.equal(required((await snapshot(page)).videos[0]).opacity, "0");
    await invoke(page, "advance", 200);
    assert.deepEqual(videoIds(await snapshot(page)), []);
  });
});

test("StrictMode mount replay replaces canceled reaction timers and unmount releases them", async () => {
  await fixture(async (page) => {
    await invoke(page, "render", true, false, 17);
    const state = await snapshot(page);
    assert.equal(state.mountSetups, 2);
    assert.deepEqual(videoIds(state), [17]);
    assert.deepEqual(state.timers, [400, 7000]);
    await invoke(page, "advance", 400);
    assert.equal(required((await snapshot(page)).videos[0]).opacity, "1");
    await invoke(page, "playing", false, 2);
    assert.deepEqual((await snapshot(page)).timers, [2700]);
    await invoke(page, "dispose");
    await invoke(page, "advance", 10000);
    await invoke(page, "resume", "pageshow");
    assert.deepEqual((await snapshot(page)).timers, []);
    assert.deepEqual(videoIds(await snapshot(page)), []);
  });
});
