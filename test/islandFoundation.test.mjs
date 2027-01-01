import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";

registerTypeScriptTestHooks();

const {
  DISMISS_ALLOWED_TRIANGLE_A,
  ISLAND_HOTSPOTS,
  STAR_SHINE_PENTAGON,
  STAR_SHINE_PENTAGON_BOUNDS,
  clampWalkTarget,
  computeOverlapArea,
  createSafeAreaEllipse,
  isInsideEllipse,
  isInsideHole,
  isInsideSmoothEllipse,
  isInsideWalkArea,
  pointInPolygon,
  pointInTriangle,
} = await import("../src/ui/island/geometry.ts");
const { createWalk, finishWalk, sampleWalk, walkSpeed } =
  await import("../src/ui/island/walk.ts");
const { createInventoryStore } =
  await import("../src/services/inventoryStore.ts");
const {
  createEmptyMiningMaterials,
  getRockVariantIndex,
  loadStoredMiningState,
  shouldShowMiningRock,
} = await import("../src/island/miningState.ts");
const { createMiningClient } =
  await import("../src/connection/miningClient.ts");
const { getMonBoundsWidthFrac } = await import("../src/ui/island/layout.ts");

/** @param {string | null} [lastRockDate] */
const mining = (lastRockDate = null, dust = 0) => ({
  lastRockDate,
  materials: { dust, slime: 0, gum: 0, metal: 0, ice: 0 },
});

test("island geometry preserves hotspots, hit regions, and walk clamping", () => {
  assert.equal(ISLAND_HOTSPOTS.length, 11);
  assert.equal(pointInTriangle(0.05, 0.95, DISMISS_ALLOWED_TRIANGLE_A), true);
  assert.equal(pointInTriangle(0.5, 0.5, DISMISS_ALLOWED_TRIANGLE_A), false);
  assert.equal(pointInPolygon(0.7, 0.7, STAR_SHINE_PENTAGON), true);
  assert.deepEqual(STAR_SHINE_PENTAGON_BOUNDS, {
    minX: 0.465,
    maxX: 0.9532,
    minY: 0.2415,
    maxY: 0.9558,
  });

  assert.equal(isInsideSmoothEllipse(0.5, 0.2), true);
  assert.equal(isInsideHole(0.2, 0.45), true);
  assert.equal(isInsideWalkArea(0.2, 0.45), false);
  const from = { x: 0.5, y: 0.2 };
  const clamped = clampWalkTarget(from, { x: 2, y: 2 });
  assert.equal(isInsideWalkArea(clamped.x, clamped.y), true);
  const outsideHole = clampWalkTarget(from, { x: 0.2, y: 0.45 });
  assert.equal(isInsideHole(outsideHole.x, outsideHole.y), false);
});

test("island walks keep speed limits and retarget from the current eased position", () => {
  const size = { w: 180, h: 200 };
  const start = { x: 0, y: 0.5 };
  const end = { x: 0.5, y: 0.5 };
  assert.equal(walkSpeed(100), 60);
  assert.equal(walkSpeed(1000), 220);
  const walk = createWalk(start, end, size, 100, "start");
  assert.equal(walk.duration, 1000);
  const halfway = sampleWalk(walk, 600);
  assert.deepEqual(halfway, { position: { x: 0.4375, y: 0.5 }, done: false });
  assert.equal(sampleWalk(walk, 600, "linear").position.x, 0.25);
  const next = createWalk(halfway.position, end, size, 600, "drag");
  assert.equal(next.duration, 200);
  assert.deepEqual(sampleWalk(next, 600), halfway);
  assert.deepEqual(sampleWalk(next, 850), { position: end, done: true });
});

test("the latest walk decides whether to reset facing at the starting point", () => {
  const size = { w: 180, h: 200 };
  const initial = { x: 0.33, y: 0.18 };
  const end = { x: 0.7, y: 0.5 };
  for (const [outbound, returning, expectedLeft] of /** @type {const} */ ([
    ["drag", "start", false],
    ["start", "drag", true],
  ])) {
    const first = createWalk(initial, end, size, 0, outbound);
    const back = createWalk(
      sampleWalk(first, 200).position,
      initial,
      size,
      200,
      returning,
    );
    let facingLeft = true;
    finishWalk(back, initial, { current: null }, (left) => {
      facingLeft = left;
    });
    assert.equal(facingLeft, expectedLeft);
  }
});

test("a drag retargeted to the rock or pet fires the latest action exactly once", () => {
  const size = { w: 180, h: 200 };
  const start = { x: 0.2, y: 0.5 };
  const drag = createWalk(start, { x: 0.7, y: 0.5 }, size, 0, "drag");
  for (const action of ["mine", "pet"]) {
    /** @type {(boolean | string)[]} */
    const events = [];
    /** @type {{current: import("../src/ui/island/walk.ts").WalkTarget | null}} */
    const ref = { current: null };
    const finish = (/** @type {typeof drag} */ walk) =>
      finishWalk(walk, start, ref, (left) => events.push(left));
    const target = {
      x: action === "mine" ? 0.33 : 0.63,
      y: 0.2,
      facingLeft: action === "mine",
      onArrive: () => events.push(action),
    };
    ref.current = target;
    const next = createWalk(
      sampleWalk(drag, 200).position,
      target,
      size,
      200,
      "start",
    );
    assert.equal(finish(drag), false);
    assert.equal(finish(next), true);
    assert.equal(ref.current, null);
    assert.equal(finish(next), false);
    assert.deepEqual(events, [target.facingLeft, action]);
  }
});

test("island overlap and safe-area geometry retain exact calculations", () => {
  assert.equal(
    computeOverlapArea(
      { left: 0, top: 0, right: 0.5, bottom: 0.5 },
      { left: 0.25, top: 0.1, right: 0.75, bottom: 0.4 },
    ),
    0.07500000000000001,
  );
  const safeArea = createSafeAreaEllipse({
    left: 0.4,
    top: 0.1,
    right: 0.6,
    bottom: 0.3,
  });
  assert.ok(safeArea);
  assert.equal(safeArea.cx, 0.5);
  assert.ok(Math.abs(safeArea.cy - 0.242) < Number.EPSILON);
  assert.equal(safeArea.rx, 0.63);
  assert.equal(safeArea.ry, 0.36);
  assert.equal(isInsideEllipse(0.5, 0.242, safeArea), true);
  assert.equal(isInsideEllipse(2, 2, safeArea), false);
  assert.equal(getMonBoundsWidthFrac("royal_aguapwoshi_drainer"), 0.09);
  assert.equal(getMonBoundsWidthFrac("unknown"), 0.115);
});

test("mining state keeps anonymous storage empty and rock visibility gated", () => {
  /** @type {unknown} */
  const stored = Reflect.apply(loadStoredMiningState, undefined, [
    {
      profileId: "profile",
      lastRockDate: "2026-08-11",
      materials: { dust: "3" },
    },
  ]);
  assert.deepEqual(stored, mining("2026-08-11", 0));
  assert.deepEqual(
    loadStoredMiningState({
      profileId: "",
      lastRockDate: "2026-08-11",
      materials: { dust: 9 },
    }),
    mining("2026-08-11", 0),
  );
  assert.equal(
    shouldShowMiningRock({
      testingMode: false,
      profileId: "profile",
      serverSnapshotLoaded: false,
      snapshot: mining(null),
      today: "2026-08-12",
    }),
    false,
  );
  assert.equal(
    shouldShowMiningRock({
      testingMode: false,
      profileId: "profile",
      serverSnapshotLoaded: true,
      snapshot: mining("2026-08-11"),
      today: "2026-08-12",
    }),
    true,
  );
  assert.equal(
    shouldShowMiningRock({
      testingMode: false,
      profileId: "profile",
      serverSnapshotLoaded: true,
      snapshot: mining("2026-08-12"),
      today: "2026-08-12",
    }),
    false,
  );
  const firstVariant = getRockVariantIndex("profile", "2026-08-12");
  assert.ok(firstVariant >= 1 && firstVariant <= 27);
  assert.equal(getRockVariantIndex("profile", "2026-08-12"), firstVariant);
  assert.notStrictEqual(
    createEmptyMiningMaterials(),
    createEmptyMiningMaterials(),
  );
});

test("profile mining waits for the owner, copies pending data and discards other profiles", () => {
  let id = "";
  const store = createInventoryStore({
    getProfileId: () => id,
    load: () => null,
    save: () => {},
  });
  const profile = { id: "player", mining: mining("2026-08-12", 2) };
  store.flushProfile();
  store.hydrate(profile, store.beginRead());
  profile.mining.materials.dust = 5;
  store.flushProfile();
  assert.deepEqual(store.readMining(), mining());
  id = profile.id;
  store.flushProfile();
  assert.deepEqual(store.readMining(), mining("2026-08-12", 2));
  store.hydrate(profile, store.beginRead());
  assert.deepEqual(store.readMining(), profile.mining);
  id = "";
  store.resetProfile();
  store.hydrate(profile, store.beginRead());
  id = "other";
  store.flushProfile();
  store.hydrate(profile, store.beginRead());
  assert.deepEqual(store.readMining(), mining());
  id = profile.id;
  store.flushProfile();
  assert.deepEqual(store.readMining(), mining());
});

test("the mining client discards a result if the active profile changes before refresh", async () => {
  let profileId = "first";
  const client = createMiningClient({
    sessionAuth: {
      currentUser: {
        uid: "login",
        sessionId: "session",
        generation: "user",
        getIdToken: async () => "token",
      },
      isStoppedForLogout: false,
    },
    getLocalProfileId: () => profileId,
    mineRockViaApi: async () => ({ ok: false, reason: "date-not-advanced" }),
    getProfileByLoginIdViaApi: () =>
      assert.fail("no profile read for a stale result"),
    console: { error() {} },
  });
  const pending = client.mineRock("2026-09-16", mining().materials, () =>
    assert.fail("unexpected refresh"),
  );
  profileId = "second";
  await assert.rejects(pending, /authentication-changed/);
});
