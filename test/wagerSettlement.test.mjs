import { canonicalProfile, required } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  createWagerClientHarness,
  deferred,
  flush,
} from "./wagerClientHarness.mjs";

const materials = { dust: 8, slime: 0, gum: 0, metal: 0, ice: 0 };
const mining = { materials, lastRockDate: null };
/** @type {import("@mons/shared/invite-wagers").PublicMatchWagerState} */
const agreedState = {
  schemaVersion: 1,
  state: "agreed",
  proposals: {},
  proposedBy: {},
  resolved: null,
  blocked: null,
  agreed: {
    material: "dust",
    count: 3,
    total: 6,
    proposerId: "actor",
    accepterId: "opponent",
    acceptedAt: 1,
  },
};

/** @type {import("@mons/shared/invite-wagers").PublicMatchWagerState} */
const settledState = {
  ...agreedState,
  state: "settled",
  resolved: {
    material: "dust",
    count: 3,
    total: 6,
    winnerId: "opponent",
    loserId: "actor",
    resolvedAt: 3,
  },
};

/**
 * @param {string} player
 * @returns {import("@mons/shared/invite-wagers").PublicMatchWagerState}
 */
function proposal(player, count = 3) {
  return {
    ...agreedState,
    state: "proposed",
    agreed: null,
    proposedBy: { [player]: true },
    proposals: { [player]: { material: "dust", count, createdAt: 1 } },
  };
}

/** @param {test.TestContext} t @param {number} held */
function legacyBalance(t, held) {
  const balance = { total: materials.dust, held, revision: 1 };
  const profile = t.mock.fn(async () =>
    canonicalProfile({
      mining: { ...mining, materials: { ...materials, dust: balance.total } },
    }),
  );
  const h = createWagerClientHarness({ readSettlementProfile: profile });
  t.after(h.stop);
  const { inventory, api } = h.dependencies;
  api.readWagerFrozenViaApi = async ({ playerUid }) => ({
    ok: true,
    playerUid,
    revision: balance.revision,
    frozen: { ...materials, dust: balance.held },
  });
  const poll = async () => {
    const [id, timer] = required([...h.timers][0]);
    h.timers.delete(id);
    timer.callback();
    await flush();
    return inventory.read();
  };
  const confirmBalance = async (
    /** @type {number} */ before,
    failFirst = false,
  ) => {
    const { total, held } = balance;
    const reads = profile.mock.callCount();
    if (failFirst) {
      profile.mock.mockImplementationOnce(async () => {
        throw new Error("profile unavailable");
      });
      const failed = await poll();
      assert.equal(failed.frozenMaterialsStatus, "unavailable");
      assert.equal(failed.frozen.dust, before);
      assert.equal(failed.availableMaterials.dust, materials.dust - before);
    }
    const confirmed = await poll();
    assert.equal(confirmed.frozenMaterialsStatus, "ready");
    assert.equal(confirmed.total.dust, total);
    assert.equal(confirmed.frozen.dust, held);
    assert.equal(confirmed.availableMaterials.dust, total - held);
    assert.deepEqual(await poll(), confirmed);
    assert.equal(profile.mock.callCount() - reads, failFirst ? 2 : 1);
  };
  h.client.observeMiningFrozen("actor");
  return { ...h, balance, inventory, api, poll, profile, confirmBalance };
}

for (const action of ["send", "accept"]) {
  for (const replay of [false, true]) {
    test(`legacy ${action} ${replay ? "does not reserve a replayed stake twice" : "cannot mask a linked loss behind a larger hold"}`, async (t) => {
      const stake = 3;
      const previousHolds = 3;
      const linkedLoss = replay ? 0 : 2;
      const total = materials.dust - linkedLoss;
      const held = previousHolds + (replay ? 0 : stake) - linkedLoss;
      const accepting = action === "accept";
      const h = legacyBalance(t, previousHolds);
      h.observe(accepting ? { finished: proposal("opponent", stake) } : {});
      assert.equal((await h.poll()).availableMaterials.dust, 5);
      const receipt = await (accepting
        ? h.client.acceptWagerProposal(stake)
        : h.client.sendWagerProposal("dust", stake));
      assert.deepEqual(receipt, { ok: true, count: stake });
      assert.equal(h.profile.mock.callCount(), 0);
      if (replay) assert.equal(h.inventory.read().frozen.dust, previousHolds);
      else Object.assign(h.balance, { total, held, revision: 2 });
      await h.confirmBalance(previousHolds, accepting);
    });
  }
}

for (const transition of ["reconnect", "rematch"]) {
  for (const { action, before, preview, total, held } of [
    { action: "send", before: 2, preview: 5, total: 6, held: 3 },
    { action: "cancel", before: 3, preview: 0, total: 5, held: 0 },
  ]) {
    test(`a same-player ${transition} during a legacy ${action} cannot mask a linked loss`, async (t) => {
      const sending = action === "send";
      const h = legacyBalance(t, sending ? before : 6);
      const offer = proposal("actor");
      h.observe(sending ? {} : { finished: offer });
      if (!sending) {
        assert.equal((await h.poll()).availableMaterials.dust, 2);
        h.balance.held = before;
        h.balance.revision++;
      }
      const available = materials.dust - before;
      assert.equal((await h.poll()).availableMaterials.dust, available);
      const gate = deferred();
      h.api.sendWagerProposalViaApi = async () => {
        await gate.promise;
        return { ok: true, count: 3 };
      };
      h.api.cancelWagerProposalViaApi = async () => {
        await gate.promise;
        return { ok: true };
      };
      const write = sending
        ? h.client.sendWagerProposal("dust", 3)
        : h.client.cancelWagerProposal();
      await flush();
      const old = required(h.session.activeContext);
      h.client.bindContext(old);
      assert.equal(h.inventory.read().frozen.dust, preview);
      h.client.cleanupWagerObserver(old.contextId);
      h.session.activeContext = {
        ...old,
        contextId: old.contextId + 1,
        matchId: transition === "reconnect" ? old.matchId : "rematch",
      };
      h.client.bindContext(h.session.activeContext);
      if (sending && transition === "rematch")
        h.inventory.hydrate(
          canonicalProfile({ mining }),
          h.inventory.beginRead(),
        );
      const rebound = h.inventory.read();
      assert.equal(h.client.hasConfirmedSnapshot(), false);
      assert.equal(rebound.frozen.dust, before);
      assert.equal(rebound.availableMaterials.dust, available);
      gate.resolve();
      assert.deepEqual(await write, { ok: false });
      assert.equal(h.inventory.read().frozen.dust, before);
      h.observe({ finished: sending ? offer : { ...offer, proposals: {} } }, 2);
      Object.assign(h.balance, {
        total,
        held,
        revision: h.balance.revision + 1,
      });
      await h.confirmBalance(before, transition === "rematch");
    });
  }
}

test("only a confirmed server payout shows the winner and refreshes mining once", async (t) => {
  const profile = canonicalProfile({ mining });
  const reads = t.mock.fn(async (/** @type {string} */ uid) => {
    assert.equal(uid, "login");
    return profile;
  });
  const h = createWagerClientHarness({ readSettlementProfile: reads });
  t.after(h.stop);
  h.observe({ finished: agreedState });
  const wager = () => h.dependencies.wagerStore.getWagerState()?.resolved;
  h.client.trackMatchEnd(
    required(h.dependencies.requireWritableContext()),
    Promise.resolve(),
  );
  await flush();
  assert.equal(wager(), null);
  assert.equal(h.client.hasConfirmedSnapshot(), true);
  assert.equal(required(h.events.channels[0]).refreshes, 0);
  assert.equal(reads.mock.callCount(), 0);
  h.observe({ finished: { ...agreedState, state: "settling" } }, 2);
  assert.equal(wager(), null);
  assert.ok(h.events.states.every(({ state }) => !state?.resolved));
  assert.equal(reads.mock.callCount(), 0);
  h.observe({ finished: settledState }, 3);
  assert.deepEqual(wager(), settledState.resolved);
  h.observe({ finished: settledState }, 4);
  await flush();
  assert.equal(reads.mock.callCount(), 1);
  assert.deepEqual(h.events.inventory, [mining]);
});

test("the first snapshot coalesces earlier payouts for this actor only", async (t) => {
  for (const actorUid of ["actor", "opponent", "unrelated"]) {
    const reads = t.mock.fn(async () => canonicalProfile());
    const h = createWagerClientHarness({ readSettlementProfile: reads });
    t.after(h.stop);
    h.session.actorUid = actorUid;
    h.session.activeContext = {
      ...required(h.session.activeContext),
      actorUid,
    };
    const wagers = {
      first: settledState,
      second: settledState,
      finished: agreedState,
    };
    h.observe(wagers);
    await flush();
    h.observe(wagers, 2);
    await flush();
    assert.equal(reads.mock.callCount(), actorUid === "unrelated" ? 0 : 1);
  }
});

test("a payout arriving before profile activation waits to read the matching balance", async (t) => {
  const read = t.mock.fn(async () => canonicalProfile({ mining }));
  const h = createWagerClientHarness({ readSettlementProfile: read });
  t.after(h.stop);
  h.session.profileId = "";
  h.observe({ earlier: settledState });
  await flush();
  assert.equal(read.mock.callCount(), 0);
  h.session.profileId = "profile";
  const [id, timer] = required([...h.timers][0]);
  h.timers.delete(id);
  timer.callback();
  await flush();
  assert.equal(read.mock.callCount(), 1);
  assert.deepEqual(h.events.inventory, [mining]);
  assert.equal(h.timers.size, 0);
});

function failingBalanceRead() {
  const state = {
    online: true,
    visible: true,
    healthy: false,
    reads: 0,
    now: 100,
  };
  /** @type {Set<() => void>} */
  const listeners = new Set();
  const h = createWagerClientHarness({
    now: () => state.now,
    isOnline: () => state.online,
    isVisible: () => state.visible,
    addWakeListener: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    readSettlementProfile: async () => {
      state.reads++;
      if (!state.healthy) throw new Error("profile unavailable");
      return canonicalProfile({ mining });
    },
  });
  h.observe({ finished: agreedState });
  h.observe({ finished: settledState }, 2);
  return {
    ...h,
    state,
    listeners,
    wake: () => listeners.forEach((listener) => listener()),
    tick: async () => {
      assert.equal(h.timers.size, 1);
      const [id, { callback, ms }] = required([...h.timers][0]);
      h.timers.delete(id);
      state.now += ms;
      callback();
      await flush();
      return ms;
    },
  };
}

test("settled inventory retries after a failed profile read without another wager revision", async (t) => {
  const h = failingBalanceRead();
  t.after(h.stop);
  await flush();
  h.observe({ finished: settledState }, 2);
  h.observe({ finished: settledState }, 3);
  assert.equal(h.state.reads, 1);
  h.state.healthy = true;
  assert.equal(await h.tick(), 2_000);
  assert.deepEqual(h.events.inventory, [mining]);
  assert.equal(h.timers.size, 0);
  assert.equal(h.listeners.size, 0);
  h.observe({ finished: settledState }, 4);
  h.wake();
  assert.equal(h.state.reads, 2);
});

test("a preserved invite keeps a single profile retry through reconnect even without a new revision", async (t) => {
  const h = failingBalanceRead();
  t.after(h.stop);
  await flush();
  const context = required(h.session.activeContext);
  h.session.epoch++;
  h.client.observeMiningFrozen(null);
  h.client.resetMatch({ preserveInvite: context });
  assert.equal(h.timers.size, 1);
  assert.equal(h.listeners.size, 1);
  h.session.activeContext = {
    ...context,
    contextId: 2,
    matchId: "rematch",
    sessionEpoch: h.session.epoch,
  };
  h.client.bindContext(h.session.activeContext);
  h.client.observeWagers();
  await flush();
  assert.equal(h.state.reads, 1);
  h.state.healthy = true;
  h.wake();
  await flush();
  h.observe({ finished: settledState }, 2);
  h.observe({ finished: settledState }, 3);
  assert.equal(h.state.reads, 2);
  assert.deepEqual(h.events.inventory, [mining]);
  assert.equal(h.timers.size, 0);
  assert.equal(h.listeners.size, 0);
});

test("a balance refresh waits for visible connectivity and coalesces simultaneous wake events", async (t) => {
  const h = failingBalanceRead();
  t.after(h.stop);
  await flush();
  h.state.online = false;
  h.wake();
  assert.equal(h.timers.size, 0);
  h.state.healthy = true;
  h.state.visible = false;
  h.state.online = true;
  h.wake();
  assert.equal(h.state.reads, 1);
  h.state.visible = true;
  h.wake();
  h.wake();
  h.observe({ finished: settledState }, 2);
  await flush();
  assert.equal(h.state.reads, 2);
  assert.deepEqual(h.events.inventory, [mining]);
  assert.equal(h.listeners.size, 0);
});

test("failed balance reads have bounded automatic retries and resume after a healthy snapshot or wake", async (t) => {
  for (const recovery of ["snapshot", "wake"]) {
    const h = failingBalanceRead();
    t.after(h.stop);
    await flush();
    for (const delay of [2_000, 4_000, 8_000, 16_000, 30_000])
      assert.equal(await h.tick(), delay);
    assert.equal(h.timers.size, 0);
    h.observe({ finished: settledState }, 2);
    assert.equal(h.state.reads, 6);
    h.state.healthy = true;
    if (recovery === "snapshot") {
      h.state.now += 30_000;
      h.observe({ finished: settledState }, 2);
    } else h.wake();
    await flush();
    assert.equal(h.state.reads, 7);
    assert.deepEqual(h.events.inventory, [mining]);
    assert.equal(h.listeners.size, 0);
  }
});

test("a pending payout follows the authenticated profile through a route change", async (t) => {
  for (const target of ["home", "other invite"]) {
    const h = failingBalanceRead();
    t.after(h.stop);
    await flush();
    const context = required(h.session.activeContext);
    h.session.epoch++;
    h.session.activeContext = null;
    h.session.actorUid = null;
    h.client.observeMiningFrozen(null);
    h.client.resetMatch();
    if (target === "other invite") {
      h.session.activeContext = {
        ...context,
        inviteId: "other",
        actorUid: "alias",
        sessionEpoch: h.session.epoch,
      };
      h.session.actorUid = "alias";
      h.client.bindContext(h.session.activeContext);
    }
    h.state.healthy = true;
    h.wake();
    await flush();
    assert.equal(h.state.reads, 2);
    assert.deepEqual(h.events.inventory, [mining]);
    assert.equal(h.timers.size, 0);
    assert.equal(h.listeners.size, 0);
  }
});

test("profile teardown and replacement identities cancel pending balance retries", async (t) => {
  for (const change of ["profile", "session", "reset", "logout"]) {
    const h = failingBalanceRead();
    t.after(h.stop);
    await flush();
    const stale = required([...h.timers.values()][0]).callback;
    h.state.healthy = true;
    if (change === "profile") h.session.profileId = "different";
    if (change === "session")
      h.session.auth.currentUser = {
        ...required(h.session.auth.currentUser),
        generation: "new",
      };
    if (change === "reset") h.client.resetProfile();
    if (change === "logout") {
      h.session.auth.currentUser = null;
      h.client.handleAuthChange(null);
      assert.equal(h.listeners.size, 0);
    }
    h.wake();
    stale();
    await flush();
    assert.equal(h.state.reads, 1);
    assert.equal(h.timers.size, 0);
    assert.equal(h.listeners.size, 0);
    assert.deepEqual(h.events.inventory, []);
  }
});

test("a voided agreement refreshes the actual balance without showing a payout", async (t) => {
  const h = createWagerClientHarness({
    readSettlementProfile: async () => canonicalProfile({ mining }),
  });
  t.after(h.stop);
  h.observe({ finished: agreedState });
  h.observe({ finished: { ...settledState, resolved: null, agreed: null } }, 2);
  await flush();
  assert.equal(h.dependencies.wagerStore.getWagerState()?.resolved, null);
  assert.deepEqual(h.events.inventory, [mining]);
});

test("settled mining follows a rematch but rejects stale identities and newer balances", async (t) => {
  for (const change of [
    "rematch",
    "profile",
    "session",
    "mined",
    "newer",
    "unrelated",
  ]) {
    /** @type {PromiseWithResolvers<import("../src/connection/connectionModels.ts").PlayerProfile>} */
    const pending = deferred();
    const newer = canonicalProfile({
      mining: {
        ...mining,
        lastRockDate: null,
        materials: { ...materials, dust: 15 },
      },
    });
    let reads = 0;
    const h = createWagerClientHarness({
      readSettlementProfile: async () =>
        ++reads === 1 ? pending.promise : newer,
    });
    t.after(h.stop);
    h.observe({ finished: agreedState });
    h.observe({ finished: settledState }, 2);
    if (change === "profile") h.session.profileId = "other";
    if (change === "mined")
      h.dependencies.inventory.hydrate(
        newer,
        h.dependencies.inventory.beginRead(),
      );
    if (change === "session")
      h.session.auth.currentUser = {
        ...required(h.session.auth.currentUser),
        generation: "replacement",
      };
    if (change === "rematch" || change === "newer") {
      h.session.activeContext = {
        ...required(h.session.activeContext),
        contextId: 2,
        matchId: "rematch",
      };
      h.client.bindContext(h.session.activeContext);
      if (change === "newer")
        h.observe({ finished: settledState, rematch: settledState }, 3);
    }
    pending.resolve(
      canonicalProfile({
        id: change === "unrelated" ? "other" : "profile",
        mining,
      }),
    );
    await flush();
    assert.deepEqual(
      h.events.inventory,
      change === "rematch"
        ? [mining]
        : change === "newer" || change === "mined"
          ? [newer.mining]
          : [],
    );
  }
});
