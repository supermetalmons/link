import assert from "node:assert/strict";
import test from "node:test";
import { createInventoryStore } from "../src/services/inventoryStore.ts";
import { orders } from "./support/recoveryOrders.ts";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import { confirmBalance } from "./fixtures/inventory.ts";
import { storage } from "../src/utils/storage.ts";

const empty = { dust: 0, slime: 0, gum: 0, metal: 0, ice: 0 };
const mining = (dust = 10) => ({
  lastRockDate: null,
  materials: { ...empty, dust },
});

function setup() {
  const store = createInventoryStore({
    getProfileId: () => "player",
    load: () => mining(),
    save: () => {},
  });
  return store;
}

test("distinguishes unknown balances from authoritative zero reservations", () => {
  const store = setup();
  store.changeActor("loading");
  assert.equal(store.read().hasConfirmedSnapshot, false);
  assert.equal(store.read().frozenMaterialsStatus, "loading");
  store.setStatus("unavailable");
  assert.equal(store.read().hasConfirmedSnapshot, false);
  confirmBalance(store, empty);
  assert.equal(store.read().hasConfirmedSnapshot, true);
  assert.deepEqual(store.read().frozen, empty);
});

test("publishes optimistic deltas without falsely confirming them and clears actor state", () => {
  const store = setup();
  /** @type {ReturnType<typeof store.read>[]} */
  const changes = [];
  const unsubscribe = store.subscribe(() => changes.push(store.read()));
  confirmBalance(store, { ...empty, dust: 2 });
  store.setStatus("updating");
  const change = store.previewHolds({ dust: 3 });
  assert.deepEqual(changes.at(-1), {
    total: { ...empty, dust: 10 },
    frozen: { ...empty, dust: 5 },
    availableMaterials: { ...empty, dust: 5 },
    frozenMaterialsStatus: "updating",
    hasConfirmedSnapshot: true,
  });
  assert.ok(change);
  change.rollback();
  store.setStatus("unavailable");
  assert.equal(store.read().hasConfirmedSnapshot, true);
  assert.equal(store.read().frozen.dust, 2);
  store.clearWagers();
  assert.equal(store.read().hasConfirmedSnapshot, false);
  assert.equal(store.read().frozen.dust, 0);
  unsubscribe();
});

test("rejects malformed holds before changing either half of the inventory", () => {
  const store = setup();
  confirmBalance(store, { ...empty, dust: 4 });
  const before = store.read();
  let changes = 0;
  store.subscribe(() => changes++);
  for (const value of [
    { dust: 7 },
    { ...empty, dust: "7" },
    { ...empty, dust: -1 },
    { ...empty, dust: 1.5 },
  ])
    assert.throws(
      () =>
        Reflect.apply(confirmBalance, undefined, [store, value, mining(40)]),
      /invalid-mining-materials/,
    );
  assert.deepEqual(store.read(), before);
  assert.deepEqual(store.readMining(), mining());
  assert.equal(changes, 0);
});

test("a profile copy cannot turn an old read into a fresh balance", () => {
  const store = setup();
  const old = {
    profile: { id: "player", mining: mining(50) },
    readRevision: store.beginRead(),
  };
  confirmBalance(store, { ...empty, dust: 2 }, mining(7));
  const before = store.read();
  const copy = structuredClone(old);
  store.hydrate(copy.profile, copy.readRevision);
  assert.deepEqual(store.read(), before);
  assert.deepEqual(store.readMining(), mining(7));
});

test("equivalent balance polls keep the same view but supersede pending profile reads", () => {
  const store = setup();
  const frozen = { ...empty, dust: 4 };
  confirmBalance(store, frozen, mining(10));
  const visible = store.read();
  const earlier = store.beginRead();
  confirmBalance(store, frozen, mining(10));
  store.hydrate({ id: "player", mining: mining(20) }, earlier);
  assert.equal(store.read(), visible);
  assert.equal(store.balance?.revision, 2);
  assert.ok(Object.isFrozen(visible));
  assert.ok(Object.isFrozen(visible.frozen));
  assert.ok(Object.isFrozen(visible.availableMaterials));
  assert.ok(Object.isFrozen(visible.total));
  frozen.dust = 30;
  assert.equal(store.read().frozen.dust, 4);
  assert.equal(store.read().total.dust, 10);
  store.setStatus("updating");
  assert.notEqual(store.read(), visible);
});

test("a matching profile read repairs mining data overwritten by another tab", async (t) => {
  const hooks = registerTypeScriptTestHooks();
  t.after(() => hooks.deregister());
  /** @type {import("@mons/shared/mining").MiningSnapshot} */
  const shared = mining(8);
  t.mock.method(storage, "getProfileId", () => "player");
  t.mock.method(storage, "getMiningLastRockDate", () => shared.lastRockDate);
  t.mock.method(
    storage,
    "setMiningLastRockDate",
    (/** @type {string | null} */ value) => {
      shared.lastRockDate = value;
    },
  );
  const reads = t.mock.method(
    storage,
    "getMiningMaterials",
    () => shared.materials,
  );
  const writes = t.mock.method(
    storage,
    "setMiningMaterials",
    (/** @type {typeof empty} */ value) => {
      shared.materials = { ...value };
    },
  );
  const { inventory } = await import("../src/services/availableMaterials.ts");
  const latest = { ...mining(5), lastRockDate: "2026-12-31" };
  const reconnect = () =>
    inventory.hydrate({ id: "player", mining: latest }, inventory.beginRead());
  confirmBalance(inventory, empty, latest);
  storage.setMiningMaterials(mining(8).materials);
  reconnect();
  assert.deepEqual(shared, latest);
  storage.setMiningLastRockDate(null);
  reconnect();
  assert.deepEqual(shared, latest);
  const count = writes.mock.callCount();
  reconnect();
  assert.equal(writes.mock.callCount(), count);
  storage.setMiningMaterials(mining(8).materials);
  reads.mock.mockImplementationOnce(() => {
    throw new DOMException("storage unavailable", "SecurityError");
  });
  reconnect();
  assert.deepEqual(inventory.readMining(), latest);
  confirmBalance(inventory, empty, latest);
  inventory.resetProfile();
  assert.deepEqual(inventory.readMining(), latest);
});

function sharedCache() {
  /** @type {import("@mons/shared/mining").MiningSnapshot} */
  let saved = mining(8);
  const open = () =>
    createInventoryStore({
      getProfileId: () => "player",
      load: () => saved,
      save: (value) => {
        saved = value;
      },
    });
  return open;
}

for (const source of [
  "unchanged poll",
  "changed poll",
  "profile",
  "settlement",
]) {
  test(`a delayed ${source} cannot overwrite another tab's payout`, () => {
    const open = sharedCache();
    const first = open();
    const second = open();
    const held = { ...empty, dust: 3 };
    confirmBalance(first, held, mining(8));
    confirmBalance(second, held, mining(8));
    const read = first.beginRead();
    const settle = first.beginSettlementRead();
    confirmBalance(second, empty, mining(5));
    if (source === "settlement") settle(mining(8));
    else if (source === "profile")
      first.hydrate({ id: "player", mining: mining(7) }, read);
    else
      confirmBalance(
        first,
        held,
        mining(source === "changed poll" ? 9 : 8),
        read,
      );
    assert.deepEqual(open().readMining(), mining(5));
    confirmBalance(first, empty, mining(5));
    assert.equal(first.read().availableMaterials.dust, 5);
    assert.deepEqual(open().readMining(), mining(5));
  });
}

test("overlapping profile reads can supersede earlier local writes", () => {
  const open = sharedCache();
  const tab = open();
  const earlier = tab.beginRead();
  const later = tab.beginRead();
  tab.hydrate({ id: "player", mining: mining(6) }, earlier);
  assert.deepEqual(open().readMining(), mining(6));
  tab.hydrate({ id: "player", mining: mining(5) }, later);
  assert.deepEqual(open().readMining(), mining(5));
});

test("a temporary cache read failure allows saving only over the last known balance", () => {
  const open = sharedCache();
  const first = open();
  const second = open();
  const unavailable = { ...first.beginRead(), baseline: null };
  const settlement = { ...second.beginRead(), baseline: null };
  confirmBalance(second, empty, mining(5), settlement);
  assert.deepEqual(open().readMining(), mining(5));
  confirmBalance(first, empty, mining(8), unavailable);
  assert.deepEqual(open().readMining(), mining(5));
});

for (const dust of [7, 8]) {
  test(`a mine response preserves a later settlement at ${dust} dust even if it offsets the drops`, async () => {
    const open = sharedCache();
    const first = open();
    const second = open();
    const lastRockDate = "2026-12-31";
    const mined = { ...mining(10), lastRockDate };
    const settled = { ...mining(dust), lastRockDate };
    first.mine(lastRockDate, { ...empty, dust: 2 }, async () => mined);
    assert.equal(first.readMining().lastRockDate, lastRockDate);
    assert.deepEqual(open().readMining(), mining(8));
    confirmBalance(second, empty, settled);
    await first.getPendingMine("player");
    assert.deepEqual(first.readMining(), mined);
    assert.deepEqual(open().readMining(), settled);
  });
}

test("a confirmed mine supersedes a pre-mine payout cached by another tab", async () => {
  const open = sharedCache();
  const first = open();
  const second = open();
  const mined = { ...mining(7), lastRockDate: "2026-12-31" };
  first.mine(mined.lastRockDate, { ...empty, dust: 2 }, async () => mined);
  confirmBalance(second, empty, mining(5));
  await first.getPendingMine("player");
  assert.deepEqual(open().readMining(), mined);
});

test("an older rock date cannot replace a confirmed mine even on a new poll", async () => {
  const open = sharedCache();
  const store = open();
  const mined = { ...mining(9), lastRockDate: "2026-12-31" };
  await store.mine(
    mined.lastRockDate,
    { ...empty, dust: 1 },
    async () => mined,
  );
  assert.throws(
    () => confirmBalance(store, empty, mining(8)),
    /wager-inventory-unavailable/,
  );
  assert.deepEqual(store.readMining(), mined);
  assert.deepEqual(open().readMining(), mined);
  assert.equal(store.pending, "inventory");
  confirmBalance(store, empty, mined);
  assert.equal(store.pending, null);
});

for (const refreshed of [true, false]) {
  for (const source of ["profile", "poll", "receipt"]) {
    test(`a delayed ${source} cannot undo a duplicate mine (refreshed=${refreshed})`, async () => {
      const open = sharedCache();
      const store = open();
      const old = mining(8);
      const today = { ...mining(10), lastRockDate: "2026-12-31" };
      confirmBalance(store, empty, old);
      store.mine(today.lastRockDate, { ...empty, dust: 2 }, async () => ({
        alreadyMined: refreshed ? today : undefined,
      }));
      const readRevision = store.beginRead();
      if (!refreshed) confirmBalance(open(), empty, today);
      await store.getPendingMine("player");
      if (source === "profile") {
        store.hydrate({ id: "player", mining: old }, readRevision);
      } else {
        const stale = {
          ok: /** @type {const} */ (true),
          playerUid: "actor",
          revision: 2,
          frozen: empty,
          inventory: { profileId: "player", mining: old },
        };
        assert.throws(
          () =>
            store.commitBalance(stale, {
              profileId: "player",
              readRevision,
              owns: () => true,
              active: () => true,
              updating: false,
              receipt: source === "receipt",
            }),
          /wager-inventory-unavailable/,
        );
      }
      assert.deepEqual(
        store.readMining(),
        refreshed ? today : { ...old, lastRockDate: today.lastRockDate },
      );
      assert.deepEqual(open().readMining(), today);
    });
  }
}

test("reverting an optimistic hold cannot undo a subsequent settlement", () => {
  const store = setup();
  confirmBalance(store, { ...empty, dust: 1 }, mining(10));
  const undo = store.previewHolds({ dust: 3 });
  assert.equal(store.read().availableMaterials.dust, 6);
  confirmBalance(store, { ...empty, dust: 2 }, mining(7));
  const latest = store.read();
  assert.ok(undo);
  undo.rollback();
  assert.equal(store.read(), latest);
  assert.equal(latest.availableMaterials.dust, 5);
});

test("pending profile reads and balance replies cannot cross a reset or a different profile", () => {
  let id = "a";
  const store = createInventoryStore({
    getProfileId: () => id,
    load: () => mining(15),
    save: () => {},
  });
  confirmBalance(store, { ...empty, dust: 4 }, mining(10));
  const stale = store.beginRead();
  id = "b";
  assert.equal(store.read().availableMaterials.dust, 0);
  store.resetProfile();
  assert.equal(store.readMining().materials.dust, 0);
  assert.equal(store.read().hasConfirmedSnapshot, false);
  assert.equal(store.read().frozen.dust, 0);
  store.hydrate({ id: "b", mining: mining(8) }, stale);
  assert.equal(store.read().total.dust, 0);
  assert.throws(
    () => confirmBalance(store, empty, undefined, stale),
    /owner-changed/,
  );
  store.hydrate({ id: "b", mining: mining(8) }, store.beginRead());
  assert.equal(store.read().total.dust, 8);
});

test("all observers see only matching inventory and holds while a loss and a mine overlap", async () => {
  const store = setup();
  confirmBalance(store, { ...empty, dust: 4 }, mining(10));
  /** @type {Array<[number, number, number]>} */
  const observations = [];
  store.subscribe(() => {
    const view = store.read();
    observations.push([
      view.total.dust,
      view.frozen.dust,
      view.availableMaterials.dust,
    ]);
  });
  store.mine("2026-01-01", { ...empty, dust: 2 }, async () => ({
    ...mining(9),
    lastRockDate: "2026-01-01",
  }));
  await store.getPendingMine("player");
  assert.equal(store.read().hasConfirmedSnapshot, false);
  assert.equal(store.readMining().materials.dust, 9);
  confirmBalance(store, { ...empty, dust: 1 }, store.readMining());
  assert.equal(store.read().hasConfirmedSnapshot, true);
  assert.deepEqual(observations, [
    [10, 4, 6],
    [12, 4, 8],
    [9, 1, 8],
  ]);
});

test("a new offer after mining uses the full balance when no earlier hold needs reconciliation", async () => {
  const store = setup();
  confirmBalance(store, empty, mining(8));
  store.mine("2026-01-01", { ...empty, dust: 1 }, async () => mining(10));
  await store.getPendingMine("player");
  assert.equal(store.read().availableMaterials.dust, 10);
  store.previewHolds({ dust: 2 });
  assert.equal(store.read().availableMaterials.dust, 8);
  assert.equal(store.read().hasConfirmedSnapshot, true);
});

for (const mineFirst of [true, false]) {
  for (const includesMine of [true, false]) {
    test(`a wager during a mine and a separate loss counts the drops once (mine first=${mineFirst}, receipt includes mine=${includesMine})`, async () => {
      const store = setup();
      const held = (dust = 0) => ({ ...empty, dust });
      const mined = { ...mining(7), lastRockDate: "2026-12-31" };
      confirmBalance(store, held(2), mining(8));
      const preview = store.previewHolds({ dust: 3 });
      const readRevision = store.beginRead();
      const receipt = () =>
        store.commitBalance(
          {
            ok: true,
            playerUid: "actor",
            revision: includesMine ? 3 : 2,
            frozen: held(includesMine ? 3 : 5),
            inventory: {
              profileId: "player",
              mining: includesMine ? mined : mining(8),
            },
          },
          {
            profileId: "player",
            readRevision,
            owns: () => true,
            active: () => true,
            updating: false,
            receipt: true,
          },
        );
      const mineResult =
        includesMine && !mineFirst ? { ...mined, materials: held(9) } : mined;
      const earned = store.mine(
        mined.lastRockDate,
        held(1),
        async () => mineResult,
      );
      if (!mineFirst) {
        receipt();
        assert.equal(
          store.getPendingMine("player"),
          includesMine ? undefined : earned,
        );
      }
      assert.equal(await earned, true);
      if (mineFirst) receipt();
      preview?.rollback();
      assert.deepEqual(store.readMining(), mined);
      assert.equal(store.read().availableMaterials.dust, 4);
      assert.equal(store.read().hasConfirmedSnapshot, includesMine);
      confirmBalance(store, held(3), mined);
      assert.equal(store.read().availableMaterials.dust, 4);
      assert.equal(store.read().hasConfirmedSnapshot, true);
    });
  }
}

for (const change of ["profile reset", "another mine"]) {
  test(`a late successful mine awards no collectibles after ${change}`, async () => {
    const store = setup();
    const date = "2026-12-31";
    const drops = { ...empty, dust: 1 };
    const send = async () => ({ ...mining(11), lastRockDate: date });
    const first = store.mine(date, drops, send);
    if (change === "profile reset") store.resetProfile();
    else assert.equal(await store.mine(date, drops, send), true);
    assert.equal(await first, false);
    assert.equal(store.read().total.dust, change === "profile reset" ? 10 : 11);
  });
}

test("a temporary cancellation cannot pair a newer loss with the original stake on rollback", () => {
  const store = setup();
  confirmBalance(store, { ...empty, dust: 3 }, mining(8));
  const change = store.previewHolds({ dust: -3 });
  store.hydrate({ id: "player", mining: mining(5) }, store.beginRead());
  assert.ok(change);
  change.rollback();
  assert.equal(store.read().availableMaterials.dust, 5);
  assert.equal(store.read().hasConfirmedSnapshot, false);
  confirmBalance(store, empty, mining(5));
  assert.equal(store.read().availableMaterials.dust, 5);
  assert.equal(store.read().hasConfirmedSnapshot, true);
});

/**
 * @param {string[]} order
 * @param {number} outcome
 * @param {number} unrelated
 * @param {number} drops
 */
async function checkInventoryOrder(order, outcome, unrelated, drops) {
  const store = setup();
  const stake = 3;
  const initial = 8;
  const trace = [outcome, unrelated, drops, ...order].join(" ");
  confirmBalance(store, { ...empty, dust: stake + unrelated }, mining(initial));
  /** @type {PromiseWithResolvers<import("@mons/shared/mining").MiningSnapshot>} */
  const mine = Promise.withResolvers();
  let mined = 0;
  let attached = true;
  let settled = false;
  const read = () => ({
    revision: store.beginRead(),
    total: mining(initial + outcome + mined),
    attached,
  });
  /** @type {ReturnType<typeof read> | undefined} */
  let poll;
  /** @type {ReturnType<typeof read> | undefined} */
  let lookup;
  const holds = { ...empty, dust: unrelated };
  for (const step of order) {
    switch (step) {
      case "mine":
        store.mine("2026-01-01", { ...empty, dust: 2 }, () => mine.promise);
        break;
      case "mined":
        mined = drops;
        if (drops) mine.resolve(mining(initial + outcome + drops));
        else mine.reject(new Error("offline"));
        await store.getPendingMine("player");
        break;
      case "lookup":
        lookup = read();
        break;
      case "profile":
        assert.ok(lookup);
        store.hydrate({ id: "player", mining: lookup.total }, lookup.revision);
        break;
      case "poll":
        poll = read();
        break;
      case "polled":
        assert.ok(poll);
        if (poll.attached !== attached) break;
        try {
          confirmBalance(store, holds, poll.total, poll.revision, attached);
          settled = true;
        } catch (error) {
          assert.ok(
            error instanceof Error &&
              error.message === "wager-inventory-unavailable",
            trace,
          );
        }
        break;
      case "leave":
        attached = false;
        store.changeActor("idle");
        break;
    }
    assert.equal(
      store.read().availableMaterials.dust,
      initial + mined - unrelated + (settled ? outcome : -stake),
      trace,
    );
  }
  confirmBalance(
    store,
    holds,
    mining(initial + outcome + mined),
    store.beginRead(),
    false,
  );
  assert.equal(
    store.read().availableMaterials.dust,
    initial + outcome + mined - unrelated,
    trace,
  );
}

test("every ordering of mining, payout, profile hydration and navigation preserves spendable materials", async () => {
  const steps = orders([
    "mine",
    "mined",
    "poll",
    "polled",
    "lookup",
    "profile",
    "leave",
  ]).filter(
    (order) =>
      order.indexOf("mine") < order.indexOf("mined") &&
      order.indexOf("poll") < order.indexOf("polled") &&
      order.indexOf("lookup") < order.indexOf("profile"),
  );
  for (const outcome of [-3, 0, 3])
    for (const unrelated of [0, 1])
      for (const drops of [0, 2])
        for (const order of steps)
          await checkInventoryOrder(order, outcome, unrelated, drops);
});

for (const finish of [
  "rollback",
  "detach",
  "refresh failure",
  "cancel confirmed",
]) {
  test(`the last temporary hold releases the latest total on ${finish}`, () => {
    const store = setup();
    const cancelling = finish === "cancel confirmed";
    confirmBalance(store, { ...empty, dust: cancelling ? 3 : 0 }, mining(8));
    const receipt = store.beginRead();
    const change = store.previewHolds({ dust: cancelling ? -3 : 3 });
    assert.ok(change);
    store.hydrate({ id: "player", mining: mining(5) }, store.beginRead());
    assert.equal(store.read().total.dust, 8);
    /** @type {number[]} */
    const notifications = [];
    store.subscribe(() =>
      notifications.push(store.read().availableMaterials.dust),
    );
    if (finish === "detach") store.changeActor("idle");
    else if (finish === "refresh failure") store.failRefresh();
    else if (cancelling) confirmBalance(store, empty, mining(5));
    else change.rollback();
    assert.deepEqual(notifications, [5]);
    assert.equal(store.read().frozen.dust, 0);
    assert.equal(store.read().availableMaterials.dust, 5);
    store.reserveStake(receipt, "dust", 3);
    change.rollback();
    assert.deepEqual(notifications, [5]);
  });
}

test("cancelling an ambiguous offer cannot preview the release of another game's hold", () => {
  const store = setup();
  const held = { ...empty, dust: 3 };
  confirmBalance(store, held, mining(8));
  store.requireSync("inventory");
  store.reserveStake(store.beginRead(), "dust", 3);
  const cancel = store.previewHolds({ dust: -3 });
  assert.equal(store.read().availableMaterials.dust, 5);
  cancel?.rollback();
  assert.deepEqual(store.read().frozen, held);
});

test("discarding a preview leaves verification pending and a bare receipt leaves server holds intact", () => {
  const store = setup();
  confirmBalance(store, { ...empty, dust: 1 }, mining(10));
  store.requireSync("inventory");
  const receipt = store.beginRead();
  const first = store.previewHolds({ dust: 3 });
  assert.ok(first);
  store.discardPreview();
  assert.equal(store.pending, "inventory");
  assert.equal(store.read().frozen.dust, 1);
  store.reserveStake(receipt, "dust", 2);
  assert.equal(store.balance?.frozen.dust, 1);
  assert.equal(store.pending, "inventory");
  assert.equal(store.read().frozen.dust, 3);
  const cancel = store.previewHolds({ dust: -2 });
  assert.ok(cancel);
  assert.equal(store.read().frozen.dust, 1);
  first.rollback();
  assert.equal(store.read().frozen.dust, 1);
  store.changeActor("loading");
  assert.equal(store.read().frozen.dust, 3);
  confirmBalance(store, { ...empty, dust: 2 }, mining(9));
  assert.equal(store.pending, null);
  const latest = store.read();
  store.reserveStake(receipt, "dust", 4);
  cancel.rollback();
  assert.equal(store.read(), latest);
  assert.equal(store.read().availableMaterials.dust, 7);
});
