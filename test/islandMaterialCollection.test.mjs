import { required } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import { preserveGlobals } from "./support/browserGlobals.mjs";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";

registerTypeScriptTestHooks();

const imageResources =
  await import("../src/resources/materialImageResources.ts");

const { createMaterialCollection } =
  await import("../src/ui/island/materialCollection.ts");

/** @typedef {{style: Record<string, string>; isConnected: boolean; src?: string;
 * setAttribute(): void; appendChild(): void; remove(): void; querySelector: () => null;
 * getBoundingClientRect(): {left: number; top: number; right: number; bottom: number; width: number; height: number}}} TestNode */
/** @returns {TestNode} */
const createNode = () => ({
  style: {},
  isConnected: true,
  querySelector: () => null,
  setAttribute() {},
  appendChild() {},
  remove() {
    this.isConnected = false;
  },
  getBoundingClientRect: () => ({
    left: 0,
    top: 0,
    right: 10,
    bottom: 10,
    width: 10,
    height: 10,
  }),
});

/** @param {import("node:test").TestContext} t */
function mockFrames(t) {
  preserveGlobals(t, ["requestAnimationFrame", "cancelAnimationFrame"]);
  /** @type {Map<number, FrameRequestCallback>} */
  const frames = new Map();
  let time = 0;
  t.mock.method(performance, "now", () => time);
  let nextId = 0;
  Object.assign(globalThis, {
    requestAnimationFrame(/** @type {FrameRequestCallback} */ callback) {
      const id = ++nextId;
      frames.set(id, callback);
      return id;
    },
    cancelAnimationFrame(/** @type {number} */ id) {
      frames.delete(id);
    },
  });
  return {
    frames,
    get requested() {
      return nextId;
    },
    advance(/** @type {number} */ now) {
      time = now;
      for (const [id, callback] of [...frames]) {
        if (frames.delete(id)) callback(now);
      }
    },
  };
}

/** @param {import("@mons/shared/mining").MiningMaterialName} [name] */
const makeDrop = (name = "ice") => ({
  name,
  el: createNode(),
  shadow: createNode(),
});

/** @param {import("node:test").TestContext} t */
function setup(t) {
  const clock = mockFrames(t);
  /** @type {(() => void) | undefined} */
  let walkingStep;
  let amounts = { dust: 0, gum: 0, ice: 0, slime: 0, metal: 0 };
  let sounds = 0;
  /** @type {TestNode[]} */
  const effectImages = [];
  /** @type {{current: HTMLDivElement | null}} */
  const fxContainerRef = { current: null };
  /** @type {{current: Array<ReturnType<typeof makeDrop>>}} */
  const materialDropsRef = { current: [] };
  preserveGlobals(t, ["document"]);
  Object.assign(globalThis, {
    document: {
      body: { appendChild() {} },
      createElement: (/** @type {string} */ tag) => {
        const element = createNode();
        if (tag === "img") effectImages.push(element);
        return element;
      },
    },
  });

  const collection = createMaterialCollection({
    materialDropsRef,
    materialItemRefs: { current: { dust: createNode(), ice: createNode() } },
    fxContainerRef,
    amountsDecoupledRef: { current: true },
    setMaterialAmounts(update) {
      amounts = update(amounts);
    },
    getHeroRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    getDudeBounds: () => ({ left: 0, top: 0, right: 0.5, bottom: 1 }),
    playCollectionSound: () => sounds++,
    playSheetAnimation(kind, options) {
      assert.equal(kind, "walking");
      walkingStep = options?.onStep;
    },
  });
  collection.startWalkingAnimation();
  return {
    clock,
    collection,
    materialDropsRef,
    fxContainerRef,
    effectImages,
    step: () => required(walkingStep)(),
    get amounts() {
      return amounts;
    },
    get sounds() {
      return sounds;
    },
  };
}

test("retained walking animation collects a material recovered after an image-load failure", async (t) => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests += 1;
    if (requests === 1) throw new TypeError("network unavailable");
    return new Response("dust-image");
  });
  t.mock.method(URL, "createObjectURL", () => "blob:recovered-dust");
  assert.equal(await imageResources.getMaterialImageUrl("dust"), null);

  const fixture = setup(t);
  const { clock, materialDropsRef, effectImages } = fixture;
  assert.equal(
    await imageResources.getMaterialImageUrl("dust"),
    "blob:recovered-dust",
  );
  const drop = makeDrop("dust");
  materialDropsRef.current.push(drop);

  fixture.step();
  assert.equal(materialDropsRef.current.length, 0);
  assert.equal(drop.el.isConnected, false);
  assert.equal(drop.shadow.isConnected, false);
  assert.equal(fixture.amounts.dust, 0);
  clock.advance(0);

  assert.equal(fixture.amounts.dust, 1);
  assert.equal(effectImages.length, 1);
  assert.equal(required(effectImages[0]).src, "blob:recovered-dust");
  assert.equal(requests, 2);
  clock.advance(500);
  assert.equal(required(effectImages[0]).isConnected, false);
  assert.equal(clock.frames.size, 0);
});

test("walking only pulls overlapping drops and cancels queued work when unmounted", (t) => {
  const fixture = setup(t);
  const { clock, collection, materialDropsRef } = fixture;
  const distant = makeDrop();
  distant.el.getBoundingClientRect = () => ({
    left: 90,
    right: 100,
    top: 0,
    bottom: 10,
    width: 10,
    height: 10,
  });
  const detached = makeDrop();
  detached.el.remove();
  materialDropsRef.current.push(distant, detached, makeDrop(), makeDrop());
  fixture.step();
  fixture.step();
  assert.equal(detached.shadow.isConnected, false);
  assert.deepEqual(materialDropsRef.current, [distant]);
  assert.equal(distant.el.isConnected, true);
  assert.equal(fixture.sounds, 1);
  assert.equal(clock.frames.size, 1);
  assert.equal(clock.requested, 1);
  collection.dispose();
  collection.dispose();
  assert.equal(clock.frames.size, 0);
});

test("disposing active pulls preserves the shared effects container and allows new pulls on reopening", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("ice-image"));
  t.mock.method(URL, "createObjectURL", () => "blob:ice");
  await imageResources.getMaterialImageUrl("ice");
  const fixture = setup(t);
  const {
    collection,
    materialDropsRef,
    fxContainerRef,
    effectImages,
    step,
    clock,
  } = fixture;
  const { frames, advance } = clock;
  materialDropsRef.current.push(makeDrop(), makeDrop());
  step();
  advance(0);
  advance(100);
  const container = required(fxContainerRef.current);
  assert.equal(effectImages.length, 2);
  assert.ok(effectImages.every((image) => image.isConnected));
  const staleFrame = required(frames.values().next().value);
  materialDropsRef.current.push(makeDrop());
  step();
  assert.equal(frames.size, 3);

  collection.dispose();
  collection.dispose();
  assert.equal(frames.size, 0);
  assert.ok(effectImages.every((image) => !image.isConnected));
  assert.equal(fxContainerRef.current, container);
  assert.equal(container.isConnected, true);

  collection.startWalkingAnimation();
  materialDropsRef.current.push(makeDrop());
  step();
  staleFrame(200);
  advance(200);
  assert.equal(effectImages.length, 3);
  assert.equal(fixture.amounts.ice, 3);
  assert.equal(required(effectImages[2]).isConnected, true);
  assert.equal(frames.size, 1);
  advance(700);
  assert.equal(required(effectImages[2]).isConnected, false);
  assert.equal(frames.size, 0);
});

test("closing cancels every material icon burst and stale frames cannot touch images after reopening", (t) => {
  const { clock, collection, effectImages, fxContainerRef } = setup(t);
  const { frames, advance } = clock;
  collection.spawnIconParticles(createNode(), "blob:ice");
  advance(100);
  collection.spawnIconParticles(createNode(), "blob:dust");
  const staleFrames = [...frames.values()];
  assert.equal(staleFrames.length, 2);
  assert.equal(effectImages.length, 20);
  const closedImages = effectImages.slice();
  const transforms = closedImages.map((image) => image.style.transform);

  collection.dispose();
  collection.dispose();
  assert.equal(frames.size, 0);
  assert.ok(closedImages.every((image) => !image.isConnected));

  required(fxContainerRef.current).remove();
  fxContainerRef.current = null;
  collection.spawnIconParticles(createNode(), "blob:metal");
  for (const stale of staleFrames) stale(200);
  assert.deepEqual(
    closedImages.map((image) => image.style.transform),
    transforms,
  );
  assert.equal(frames.size, 1);
  const newImages = effectImages.slice(closedImages.length);
  assert.equal(newImages.length, 10);
  advance(310);
  assert.ok(
    newImages.every(
      (image) => image.isConnected && image.style.opacity === "0.125",
    ),
  );
  advance(520);
  assert.ok(newImages.every((image) => !image.isConnected));
  assert.equal(frames.size, 0);
});
