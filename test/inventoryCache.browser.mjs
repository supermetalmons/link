import assert from "node:assert/strict";
import test from "node:test";
import {
  createBrowserViteServer,
  createSharedBrowser,
  startBrowser,
} from "./browserViteServer.mjs";

const shared = createSharedBrowser(async () =>
  startBrowser(await createBrowserViteServer()),
);

/** @param {import("node:test").TestContext} t */
async function open(t) {
  const { browser, origin } = await shared();
  const context = await browser.newContext();
  t.after(() => context.close());
  const url = origin + "/__inventory-cache";
  await context.route(url, (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
  );
  const page = await context.newPage();
  await page.goto(url);
  await page.evaluate(async () => {
    const { storage } = await import("/src/utils/storage.ts");
    storage.setProfileId("first");
  });
  return page;
}

async function readMining() {
  const { inventory } = await import("/src/services/availableMaterials.ts");
  return { id: inventory.getProfileId(), mining: inventory.readMining() };
}

test("a profile switch keeps the new balance after a late update to the old profile", async (t) => {
  const page = await open(t);
  await page.evaluate(async () => {
    const { inventory } = await import("/src/services/availableMaterials.ts");
    const { storage } = await import("/src/utils/storage.ts");
    const empty = inventory.readMining().materials;
    const hydrate = (dust = 10, read = inventory.beginRead()) => {
      const mining = { lastRockDate: null, materials: { ...empty, dust } };
      inventory.hydrate({ id: inventory.getProfileId(), mining }, read);
    };
    hydrate();
    const pending = inventory.beginRead();
    hydrate(8);
    storage.setProfileId("second");
    hydrate(7, pending);
  });
  const current = await page.evaluate(readMining);
  assert.equal(current.id, "second");
  assert.equal(current.mining.materials.dust, 7);
  await page.reload();
  assert.deepEqual(await page.evaluate(readMining), current);
});

test("only a successful retry produces collectible drops", async (t) => {
  const page = await open(t);
  const result = await page.evaluate(async () => {
    const { inventory } = await import("/src/services/availableMaterials.ts");
    const { bindMiningConnection } =
      await import("/src/island/miningConnectionPort.ts");
    const { rocksMiningService } =
      await import("/src/services/rocksMiningService.ts");
    inventory.hydrate(
      { id: "first", mining: inventory.readMining() },
      inventory.beginRead(),
    );
    let offline = true;
    bindMiningConnection({
      mineRock: async (date, materials) => {
        if (offline) throw new Error("offline");
        return { ok: true, mining: { lastRockDate: date, materials } };
      },
    });
    const failed = await rocksMiningService.didBreakRock().drops;
    const retryable = rocksMiningService.shouldShowRock();
    offline = false;
    const earned = await rocksMiningService.didBreakRock().drops;
    return {
      failed,
      retryable,
      earned,
      dust: inventory.read().availableMaterials.dust,
    };
  });
  assert.deepEqual(result, {
    failed: [],
    retryable: true,
    earned: ["dust"],
    dust: 1,
  });
});

test("confirmed drops survive reload when another tab polls during mining", async (t) => {
  const page = await open(t);
  const other = await page.context().newPage();
  await other.goto(page.url());
  async function poll() {
    const { inventory } = await import("/src/services/availableMaterials.ts");
    const { confirmBalance } = await import("../test/fixtures/inventory.ts");
    const empty = { dust: 0, slime: 0, gum: 0, metal: 0, ice: 0 };
    confirmBalance(inventory, empty, { lastRockDate: null, materials: empty });
  }
  await page.evaluate(poll);
  await other.evaluate(poll);
  const mine = await page.evaluateHandle(async () => {
    const { inventory } = await import("/src/services/availableMaterials.ts");
    const { bindMiningConnection } =
      await import("/src/island/miningConnectionPort.ts");
    const { rocksMiningService } =
      await import("/src/services/rocksMiningService.ts");
    const gate = Promise.withResolvers();
    bindMiningConnection({
      mineRock: async (date, materials) => {
        await gate.promise;
        return { ok: true, mining: { lastRockDate: date, materials } };
      },
    });
    const { date, delta } = rocksMiningService.didBreakRock();
    return async () => {
      gate.resolve(undefined);
      await inventory.getPendingMine("first");
      return { lastRockDate: date, materials: delta };
    };
  });
  await other.evaluate(poll);
  const expected = await mine.evaluate((finish) => finish());
  assert.equal(expected.materials.dust, 1);
  assert.deepEqual((await page.evaluate(readMining)).mining, expected);
  await page.reload();
  assert.deepEqual((await page.evaluate(readMining)).mining, expected);
});
