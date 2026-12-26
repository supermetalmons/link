import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";
import { canonicalProfile, required } from "./fixtures/canonicalData.mjs";
import { createTimerHandle } from "./fixtures/timerHandle.mjs";
import {
  createWagerClientHarness,
  deferred,
  flush,
} from "./wagerClientHarness.mjs";

registerTypeScriptTestHooks();

const previousLocalStorage = Object.getOwnPropertyDescriptor(
  globalThis,
  "localStorage",
);
/** @type {Map<string, string>} */
const storedValues = new Map();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (/** @type {string} */ key) => storedValues.get(key) ?? null,
    setItem: (/** @type {string} */ key, /** @type {string} */ value) =>
      storedValues.set(key, String(value)),
    removeItem: (/** @type {string} */ key) => storedValues.delete(key),
  },
});

const { readAvailableMaterials, subscribeAvailableMaterials } =
  await import("../src/services/availableMaterials.ts");
const { rocksMiningService } =
  await import("../src/services/rocksMiningService.ts");
const { bindMiningConnection } =
  await import("../src/island/miningConnectionPort.ts");
const {
  harness: inviteSession,
  response: inviteResponse,
  snapshot: inviteSnapshot,
} = await import("./fixtures/inviteSession.ts");
const { FrozenMaterialsPoller } =
  await import("../src/connection/frozenMaterialsPoller.ts");
const { createAuthRestoration } =
  await import("../src/connection/authRestoration.ts");
const { createInitialIdentityBootstrap } =
  await import("../src/services/initialIdentityBootstrap.ts");
const { syncOwnProfileMiningState, flushPendingOwnProfileMiningState } =
  await import("../src/services/ownProfileMiningHydration.ts");
const materialStore = await import("../src/services/wagerMaterialsService.ts");
const {
  applyFrozenMaterialsDelta,
  resetWagerMaterialsState,
  setFrozenMaterials,
  setFrozenMaterialsStatus,
} = materialStore;
const { storage } = await import("../src/utils/storage.ts");
const { InviteWagersApiError } =
  await import("../src/services/inviteWagersApi.ts");
const { InviteWagersChannel } =
  await import("../src/connection/inviteWagersChannel.ts");
const { refreshSpectatorMining } =
  await import("../src/island/miningHydration.ts");

const materials = (dust = 0) => ({ dust, slime: 0, gum: 0, metal: 0, ice: 0 });
const mining = (dust = 0) => ({
  lastRockDate: null,
  materials: materials(dust),
});
const profile = (dust = 0) =>
  canonicalProfile({ id: "profile-a", mining: mining(dust) });
/** @type {import("@mons/shared/invite-wagers").PublicMatchWagerState} */
const settled = {
  schemaVersion: 1,
  state: "settled",
  proposals: {},
  proposedBy: {},
  agreed: null,
  blocked: null,
  resolved: {
    material: "dust",
    count: 3,
    total: 6,
    winnerId: "opponent",
    loserId: "actor",
    resolvedAt: 1,
  },
};

/** @type {import("@mons/shared/invite-wagers").PublicMatchWagerState} */
const settling = {
  ...settled,
  state: "settling",
  agreed: {
    material: "dust",
    count: 3,
    total: 6,
    proposerId: "actor",
    accepterId: "opponent",
    acceptedAt: 1,
  },
  resolved: null,
};

/** @type {import("@mons/shared/invite-wagers").PublicMatchWagerState} */
const proposed = {
  ...settled,
  state: "proposed",
  resolved: null,
  proposals: { actor: { material: "dust", count: 3, createdAt: 1 } },
  proposedBy: { actor: true },
};

test.beforeEach(() => {
  storedValues.clear();
  storage.setProfileId("profile-a");
  rocksMiningService.setFromServer(mining(10), { persist: false });
  resetWagerMaterialsState();
});

test.after(() => {
  if (previousLocalStorage) {
    Object.defineProperty(globalThis, "localStorage", previousLocalStorage);
  } else {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("reads current availability and distinguishes unknown from confirmed zero reservations", () => {
  assert.deepEqual(readAvailableMaterials(), {
    availableMaterials: materials(10),
    frozenMaterialsStatus: "idle",
    hasConfirmedSnapshot: false,
  });
  setFrozenMaterials(materials(), "ready");
  const confirmed = readAvailableMaterials();
  assert.equal(confirmed.hasConfirmedSnapshot, true);
  assert.equal(confirmed.frozenMaterialsStatus, "ready");
  confirmed.availableMaterials.dust = 100;
  assert.equal(readAvailableMaterials().availableMaterials.dust, 10);
  setFrozenMaterials(materials(15), "ready");
  assert.equal(readAvailableMaterials().availableMaterials.dust, 0);
});

/** @param {import("@mons/shared/invite-wagers").InviteWagersSnapshot["wagers"]} [initialWagers] */
function balanceHarness(serverSettlesMatches = true, initialWagers = {}) {
  /** @type {Set<() => void>} */
  const wakeListeners = new Set();
  const state = {
    held: 3,
    total: 8,
    available: true,
    reads: 0,
    revision: 1,
    paired: true,
    profileId: "profile-a",
    visible: true,
    visibilityChanged: () => {},
    online: () => {},
  };
  rocksMiningService.setFromServer(mining(state.total));
  const h = createWagerClientHarness({
    mining: rocksMiningService,
    materialStore,
    getProfileId: () => storage.getProfileId(""),
    serverSettlesMatches,
    isVisible: () => state.visible,
    addWakeListener: (listener) => {
      wakeListeners.add(listener);
      return () => wakeListeners.delete(listener);
    },
    addVisibilityListener: (listener) => {
      state.visibilityChanged = listener;
      return () => {
        state.visibilityChanged = () => {};
      };
    },
    addOnlineListener: (listener) => {
      state.online = listener;
      return () => {
        state.online = () => {};
      };
    },
    readSettlementProfile: async () => {
      state.reads++;
      if (!state.available) throw new Error("offline");
      return profile(state.total);
    },
  });
  h.dependencies.api.readWagerFrozenViaApi = async (
    { playerUid },
    _,
    options,
  ) => {
    assert.equal(options?.inventory, true);
    return {
      ok: true,
      playerUid,
      revision: state.revision,
      frozen: materials(state.held),
      ...(state.paired && {
        inventory: state.profileId
          ? { profileId: state.profileId, mining: mining(state.total) }
          : null,
      }),
    };
  };
  /** @type {Map<string, import("@mons/shared/invite-wagers").InviteWagersSnapshot>} */
  const snapshots = new Map();
  /**
   * @param {import("@mons/shared/invite-wagers").InviteWagersSnapshot["wagers"]} wagers
   * @param {number} revision
   */
  const publish = (wagers, revision, inviteId = "invite") =>
    snapshots.set(inviteId, { inviteId, revision, wagers });
  /** @type {typeof h.observe} */
  const observe = (wagers = {}, revision = 1) => {
    publish(wagers, revision, required(h.session.activeContext).inviteId);
    h.observe(wagers, revision);
  };
  h.dependencies.api.readInviteWagersViaApi = async (inviteId) => ({
    ok: true,
    snapshot: required(snapshots.get(inviteId)),
  });
  h.client.observeMiningFrozen("actor");
  observe(initialWagers);
  const tick = async () => {
    const [id, timer] = required([...h.timers][0]);
    h.timers.delete(id);
    timer.callback();
    await flush();
  };
  const leave = () => {
    h.session.epoch++;
    h.session.actorUid = null;
    h.session.activeContext = null;
    h.client.observeMiningFrozen(null);
    h.client.resetMatch();
    resetWagerMaterialsState();
  };
  const reconnect = () => {
    const context = required(h.session.activeContext);
    h.session.epoch++;
    h.client.observeMiningFrozen(null);
    h.client.resetMatch({ preserveInvite: context });
    h.session.activeContext = {
      ...context,
      contextId: context.contextId + 1,
      sessionEpoch: h.session.epoch,
    };
    h.client.bindContext(h.session.activeContext);
    h.client.observeMiningFrozen("actor");
  };
  const wake = () => wakeListeners.forEach((listener) => listener());
  return {
    ...h,
    state,
    tick,
    reconnect,
    leave,
    observe,
    publish,
    wake,
    wakeListeners,
  };
}

for (const phase of ["agreed", "settling"]) {
  for (const paired of [true, false]) {
    test(`home keeps an ${phase} stake until release with ${paired ? "paired" : "legacy"} reads`, async (t) => {
      const h = balanceHarness(paired);
      t.after(h.stop);
      h.state.paired = paired;
      h.state.revision = 5;
      await h.tick();
      if (phase === "settling") h.observe({ finished: settling }, 2);
      else {
        h.observe({ finished: { ...settling, state: "agreed" } }, 2);
        h.client.trackMatchEnd(
          required(h.dependencies.requireWritableContext()),
        );
      }
      const read = t.mock.method(h.dependencies.api, "readWagerFrozenViaApi");
      h.leave();
      await flush();
      assert.equal(h.events.observers, 0);
      assert.equal(read.mock.callCount(), paired ? 1 : 2);
      const before = readAvailableMaterials();
      assert.deepEqual(before, {
        availableMaterials: materials(5),
        frozenMaterialsStatus: "updating",
        hasConfirmedSnapshot: false,
      });
      h.publish({ finished: settled }, 3);
      h.state.revision = 4;
      h.state.held = 0;
      await h.tick();
      assert.deepEqual(readAvailableMaterials(), before);
      h.state.revision = 5;
      h.state.total = 5;
      await h.tick();
      assert.equal(read.mock.callCount(), paired ? 3 : 5);
      assert.equal(h.timers.size, 0);
      assert.equal(storage.getMiningMaterials(materials()).dust, 5);
      assert.deepEqual(readAvailableMaterials(), {
        availableMaterials: materials(5),
        frozenMaterialsStatus: "idle",
        hasConfirmedSnapshot: false,
      });
    });
  }
}

for (const phase of ["proposed", "settling", "settled", "refreshed"]) {
  test(`home releases only the player's unaccepted offer when leaving at ${phase}`, async (t) => {
    const h = balanceHarness();
    t.after(h.stop);
    h.state.held = 4;
    await h.tick();
    h.observe({ finished: proposed }, 2);
    h.client.trackMatchEnd(required(h.dependencies.requireWritableContext()));
    if (phase !== "proposed")
      h.observe({ finished: { ...proposed, state: "settling" } }, 3);
    if (phase === "settled" || phase === "refreshed") {
      h.state.held = 1;
      h.state.revision++;
      h.observe({ finished: { ...settled, resolved: null } }, 4);
    }
    if (phase === "refreshed") await h.tick();
    const read = t.mock.method(h.dependencies.api, "readWagerFrozenViaApi");
    h.leave();
    await flush();
    if (phase === "proposed" || phase === "settling") {
      assert.equal(readAvailableMaterials().availableMaterials.dust, 4);
      assert.equal(h.timers.size, 1);
      h.state.held = 1;
      h.state.revision++;
      h.publish({ finished: { ...settled, resolved: null } }, 4);
      await h.tick();
    }
    assert.deepEqual(readAvailableMaterials(), {
      availableMaterials: materials(7),
      frozenMaterialsStatus: "idle",
      hasConfirmedSnapshot: false,
    });
    assert.equal(
      read.mock.callCount(),
      phase === "refreshed" ? 0 : phase === "settled" ? 1 : 2,
    );
    assert.equal(h.timers.size, 0);
  });
}

for (const action of ["send", "cancel", "accept"]) {
  for (const phase of ["in flight", "acknowledged", "refreshed"]) {
    test(`home confirms the balance after ${action} when leaving at ${phase}`, async (t) => {
      const h = balanceHarness();
      t.after(h.stop);
      h.state.held = action === "cancel" ? 4 : 1;
      await h.tick();
      const gate = deferred();
      const started = deferred();
      const update = async () => {
        started.resolve();
        await gate.promise;
        h.state.held = action === "cancel" ? 1 : 4;
        h.state.revision++;
        return { ok: true, count: 3 };
      };
      const api = h.dependencies.api;
      const read = t.mock.method(api, "readWagerFrozenViaApi");
      t.mock.method(api, "sendWagerProposalViaApi", update);
      t.mock.method(api, "cancelWagerProposalViaApi", update);
      t.mock.method(api, "acceptWagerProposalViaApi", update);
      if (action === "cancel") h.observe({ finished: proposed }, 2);
      if (action === "accept")
        h.observe(
          {
            finished: {
              ...proposed,
              proposals: { opponent: required(proposed.proposals.actor) },
              proposedBy: { opponent: true },
            },
          },
          2,
        );
      const mutation =
        action === "send"
          ? h.client.sendWagerProposal("dust", 3)
          : action === "cancel"
            ? h.client.cancelWagerProposal()
            : h.client.acceptWagerProposal();
      await started.promise;
      const expected = action === "cancel" ? 7 : 4;
      if (phase === "in flight") {
        h.leave();
        await flush();
        assert.equal(read.mock.callCount(), 0);
      }
      gate.resolve();
      const result = await mutation;
      if (phase !== "in flight") {
        assert.equal(result.ok, true);
        if (phase === "refreshed") await h.tick();
        h.leave();
        assert.equal(
          readAvailableMaterials().availableMaterials.dust,
          expected,
        );
      }
      await flush();
      assert.deepEqual(readAvailableMaterials(), {
        availableMaterials: materials(expected),
        hasConfirmedSnapshot: false,
        frozenMaterialsStatus: "idle",
      });
      assert.equal(read.mock.callCount(), 1);
      assert.equal(h.timers.size, 0);
    });
  }
}

for (const replacement of ["linked actor", "new session"]) {
  test(`a pending proposal write only delays balance reads for its owner (${replacement})`, async (t) => {
    const h = balanceHarness();
    t.after(h.stop);
    h.state.held = 1;
    await h.tick();
    const context = required(h.session.activeContext);
    const started = deferred();
    const release = deferred();
    const api = h.dependencies.api;
    t.mock.method(api, "sendWagerProposalViaApi", async () => {
      started.resolve();
      await release.promise;
      return { ok: true, count: 3 };
    });
    const read = t.mock.method(api, "readWagerFrozenViaApi");
    const sent = h.client.sendWagerProposal("dust", 3);
    await started.promise;
    h.leave();
    await flush();
    if (replacement === "new session") {
      h.session.auth.currentUser = {
        ...required(h.session.auth.currentUser),
        sessionId: "replacement",
      };
      h.client.handleAuthChange("login");
      h.state.held = 2;
    }
    h.session.actorUid = "alias";
    h.session.activeContext = {
      ...context,
      inviteId: "other",
      matchId: "other",
      actorUid: "alias",
      contextId: context.contextId + 1,
      sessionEpoch: h.session.epoch,
    };
    h.client.bindContext(h.session.activeContext);
    h.client.observeMiningFrozen("alias");
    await h.tick();
    assert.equal(read.mock.callCount(), replacement === "new session" ? 1 : 0);
    h.state.held = 4;
    release.resolve();
    await sent;
    await flush();
    assert.equal(read.mock.callCount(), 1);
    assert.equal(read.mock.calls[0]?.arguments[0].playerUid, "alias");
    assert.equal(
      readAvailableMaterials().availableMaterials.dust,
      replacement === "new session" ? 6 : 4,
    );
  });
}

for (const [action, held, expectedReads] of /** @type {const} */ ([
  ["declined", 1, 1],
  ["accepted in part", 3, 1],
  ["accepted in full", 4, 0],
])) {
  test(`home preserves other holds when an offer is ${action} just before leaving`, async (t) => {
    const h = balanceHarness();
    t.after(h.stop);
    h.observe({ finished: proposed }, 2);
    h.state.held = 4;
    await h.tick();
    const read = t.mock.method(h.dependencies.api, "readWagerFrozenViaApi");
    const count = held - 1;
    h.state.held = held;
    h.state.revision++;
    h.observe(
      {
        finished: {
          ...proposed,
          state: count ? "agreed" : "proposed",
          proposals: {},
          agreed: count
            ? { ...required(settling.agreed), count, total: count * 2 }
            : null,
        },
      },
      3,
    );
    h.leave();
    await flush();
    assert.equal(readAvailableMaterials().availableMaterials.dust, 8 - held);
    assert.equal(read.mock.callCount(), expectedReads);
    assert.equal(h.timers.size, 0);
  });
}

const opponentOffer = {
  ...proposed,
  proposals: { opponent: required(proposed.proposals.actor) },
  proposedBy: { opponent: true },
};

test("an opponent's unaccepted offer requires no home balance refresh", async (t) => {
  const h = balanceHarness();
  t.after(h.stop);
  await h.tick();
  const read = t.mock.method(h.dependencies.api, "readWagerFrozenViaApi");
  h.observe({ finished: opponentOffer }, 2);
  h.client.trackMatchEnd(required(h.dependencies.requireWritableContext()));
  h.observe({ finished: { ...settled, resolved: null } }, 3);
  h.leave();
  await flush();
  assert.equal(read.mock.callCount(), 0);
  assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
  assert.equal(h.timers.size, 0);
});

for (const previous of ["empty", "opponent offer"]) {
  for (const phase of /** @type {const} */ ([
    "unchanged",
    "agreed",
    "settling",
    "settled",
  ])) {
    test(`home checks for acceptance in another tab after a match ends (${previous} → ${phase})`, async (t) => {
      const h = balanceHarness();
      t.after(h.stop);
      if (previous === "opponent offer")
        h.observe({ finished: opponentOffer }, 2);
      h.state.held =
        previous === "opponent offer" && phase !== "unchanged" ? 4 : 1;
      await h.tick();
      const status = t.mock.method(
        h.dependencies.api,
        "readInviteWagersViaApi",
      );
      const balance = t.mock.method(
        h.dependencies.api,
        "readWagerFrozenViaApi",
      );
      h.client.trackMatchEnd(required(h.dependencies.requireWritableContext()));
      const agreed = {
        ...required(settling.agreed),
        proposerId: "opponent",
        accepterId: "actor",
      };
      const pay = () => {
        h.publish(
          {
            finished: {
              ...settled,
              agreed,
              resolved: {
                ...required(settled.resolved),
                winnerId: "actor",
                loserId: "opponent",
              },
            },
          },
          4,
        );
        h.state.total = 11;
        h.state.held = 1;
        h.state.revision++;
      };
      if (phase === "settled") pay();
      else if (phase !== "unchanged") {
        h.publish({ finished: { ...settling, state: phase, agreed } }, 3);
        h.state.held = 4;
        h.state.revision++;
      }
      h.leave();
      await flush();
      assert.equal(status.mock.callCount(), 1);
      const pending = phase === "agreed" || phase === "settling";
      if (pending) {
        assert.equal(readAvailableMaterials().availableMaterials.dust, 4);
        assert.equal(
          readAvailableMaterials().frozenMaterialsStatus,
          "updating",
        );
        pay();
        await h.tick();
      }
      assert.deepEqual(readAvailableMaterials(), {
        availableMaterials: materials(phase === "unchanged" ? 7 : 10),
        frozenMaterialsStatus: "idle",
        hasConfirmedSnapshot: false,
      });
      assert.equal(status.mock.callCount(), pending ? 2 : 1);
      assert.equal(
        balance.mock.callCount(),
        phase === "unchanged" ? 0 : pending ? 2 : 1,
      );
      assert.equal(h.timers.size, 0);
    });
  }
}

test("anonymous games without stakes leave no work for a later profile", async (t) => {
  storage.setProfileId("");
  const h = balanceHarness();
  t.after(h.stop);
  h.state.profileId = "";
  h.state.held = 0;
  const first = required(h.dependencies.requireWritableContext());
  const status = t.mock.method(h.dependencies.api, "readInviteWagersViaApi");
  for (let i = 0; i < 10; i++) {
    if (i) {
      h.session.actorUid = first.actorUid;
      h.session.activeContext = {
        ...first,
        inviteId: "invite" + i,
        matchId: "match" + i,
        contextId: first.contextId + i,
        sessionEpoch: h.session.epoch,
      };
      h.client.bindContext(h.session.activeContext);
      h.client.observeMiningFrozen(first.actorUid);
      h.observe();
    }
    await h.tick();
    h.client.trackMatchEnd(required(h.dependencies.requireWritableContext()));
    h.leave();
    await flush();
    assert.equal(h.timers.size, 0);
    assert.equal(h.wakeListeners.size, 0);
  }
  storage.setProfileId("profile-a");
  h.state.profileId = "profile-a";
  h.wake();
  materialStore.refreshRetainedHolds();
  await flush();
  assert.equal(status.mock.callCount(), 0);
});

for (const leaving of ["before", "after"]) {
  test(`an offer in a finished game survives going home ${leaving} profile activation`, async (t) => {
    storage.setProfileId("");
    const h = balanceHarness();
    t.after(h.stop);
    h.state.held = 4;
    h.observe({ finished: proposed }, 2);
    h.client.trackMatchEnd(required(h.dependencies.requireWritableContext()));
    if (leaving === "before") {
      h.leave();
      await flush();
    }
    storage.setProfileId("profile-a");
    await h.tick();
    if (leaving === "after") {
      h.leave();
      await flush();
    }
    assert.equal(readAvailableMaterials().frozenMaterialsStatus, "updating");
    assert.equal(readAvailableMaterials().availableMaterials.dust, 4);
    h.publish({ finished: { ...settled, resolved: null } }, 3);
    h.state.held = 1;
    h.state.revision++;
    await h.tick();
    assert.equal(readAvailableMaterials().availableMaterials.dust, 7);
    assert.equal(h.timers.size, 0);
  });
}

test("home retries only unconfirmed wager states and reads the balance after confirmation", async (t) => {
  const h = balanceHarness();
  t.after(h.stop);
  h.observe({ finished: proposed }, 5);
  await h.tick();
  const context = required(h.dependencies.requireWritableContext());
  h.client.trackMatchEnd(context);
  h.client.trackMatchEnd(context);
  const api = h.dependencies.api;
  const status = t.mock.method(api, "readInviteWagersViaApi");
  status.mock.mockImplementationOnce(async () => {
    throw new Error("offline");
  });
  const read = t.mock.method(api, "readWagerFrozenViaApi");
  h.state.held = 1;
  h.leave();
  await flush();
  assert.equal(readAvailableMaterials().frozenMaterialsStatus, "updating");
  h.publish({ finished: settled }, 4);
  await h.tick();
  assert.equal(readAvailableMaterials().frozenMaterialsStatus, "updating");
  h.publish({ finished: settled }, 6);
  read.mock.mockImplementationOnce(async () => {
    throw new Error("offline");
  });
  await h.tick();
  assert.equal(readAvailableMaterials().frozenMaterialsStatus, "updating");
  h.state.total = 5;
  await h.tick();
  assert.equal(readAvailableMaterials().availableMaterials.dust, 4);
  assert.equal(readAvailableMaterials().frozenMaterialsStatus, "idle");
  assert.equal(status.mock.callCount(), 3);
  assert.equal(read.mock.callCount(), 4);
  assert.equal(h.timers.size, 0);
});

/** @param {import("node:test").TestContext} t */
async function rateLimitedWagerHarness(
  t,
  retryAfterMs = 60_000,
  initial = settling,
) {
  const h = balanceHarness(true, { finished: initial });
  t.after(h.stop);
  const clock = { now: 100 };
  h.dependencies.now = () => clock.now;
  h.state.held = initial.agreed?.count ?? 0;
  await h.tick();
  const status = t.mock.method(h.dependencies.api, "readInviteWagersViaApi");
  status.mock.mockImplementationOnce(async () => {
    throw new InviteWagersApiError("http-429", 429, retryAfterMs);
  });
  const openChannel = () =>
    new InviteWagersChannel({
      ...required(h.events.channels.at(-1)).options,
      now: h.dependencies.now,
    });
  return { h, status, clock, openChannel };
}

for (const initial of [settling, opponentOffer]) {
  test(`Island shows a win during a live wager Retry-After and reconciles at the deadline (last snapshot ${initial.state})`, async (t) => {
    const { h, status, clock, openChannel } = await rateLimitedWagerHarness(
      t,
      60_000,
      initial,
    );
    if (initial === opponentOffer) {
      h.dependencies.api.acceptWagerProposalViaApi = async () => {
        h.state.held = 3;
        h.state.revision++;
        return { ok: true, count: 3 };
      };
      assert.equal((await h.client.acceptWagerProposal()).ok, true);
      await h.tick();
      assert.equal(h.client.hasConfirmedSnapshot(), false);
      assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
      h.client.trackMatchEnd(required(h.dependencies.requireWritableContext()));
    }
    const live = openChannel();
    await flush();
    live.stop();
    const balance = t.mock.method(h.dependencies.api, "readWagerFrozenViaApi");
    h.leave();
    await flush();
    assert.equal(balance.mock.callCount(), 1);
    assert.equal(readAvailableMaterials().frozenMaterialsStatus, "updating");
    clock.now += 1_000;
    materialStore.refreshRetainedHolds();
    await flush();
    assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
    assert.equal(required([...h.timers.values()][0]).ms, 2_000);
    h.state.total = 11;
    h.state.held = 0;
    h.state.revision++;
    h.publish(
      {
        finished: {
          ...settled,
          resolved: {
            ...required(settled.resolved),
            winnerId: "actor",
            loserId: "opponent",
          },
        },
      },
      2,
    );
    clock.now += 2_000;
    await h.tick();
    assert.equal(readAvailableMaterials().availableMaterials.dust, 11);
    assert.equal(balance.mock.callCount(), 3);
    assert.equal(status.mock.callCount(), 1);
    assert.equal(required([...h.timers.values()][0]).ms, 57_000);
    clock.now += 57_000;
    await h.tick();
    assert.equal(status.mock.callCount(), 2);
    assert.equal(h.timers.size, 0);
    assert.equal(h.wakeListeners.size, 0);
  });
}

test("home retains a long wager deadline after bounded balance retries run out", async (t) => {
  const { h, status, clock } = await rateLimitedWagerHarness(t, 120_000);
  const balance = t.mock.method(h.dependencies.api, "readWagerFrozenViaApi");
  h.leave();
  await flush();
  for (const delay of [2_000, 4_000, 8_000, 16_000, 30_000]) {
    assert.equal(required([...h.timers.values()][0]).ms, delay);
    clock.now += delay;
    await h.tick();
  }
  assert.equal(status.mock.callCount(), 1);
  assert.equal(balance.mock.callCount(), 6);
  assert.equal(required([...h.timers.values()][0]).ms, 60_000);
  h.state.held = 0;
  h.state.total = 5;
  h.state.revision++;
  h.publish({ finished: settled }, 2);
  clock.now += 60_000;
  await h.tick();
  assert.equal(status.mock.callCount(), 2);
  assert.equal(h.timers.size, 0);
});

for (const sameLogin of [true, false]) {
  test(`a home wager Retry-After follows only its login into a new invite (same login=${sameLogin})`, async (t) => {
    const { h, status, clock, openChannel } = await rateLimitedWagerHarness(t);
    const initial = required(h.session.activeContext);
    h.leave();
    await flush();
    clock.now += 15_000;
    const loginUid = sameLogin ? initial.loginUid : "another-login";
    h.session.auth.currentUser = {
      ...required(h.session.auth.currentUser),
      uid: loginUid,
    };
    h.client.handleAuthChange(loginUid);
    h.session.actorUid = initial.actorUid;
    h.session.activeContext = {
      ...initial,
      loginUid,
      inviteId: "next",
      matchId: "next",
      contextId: initial.contextId + 1,
      sessionEpoch: h.session.epoch,
    };
    h.client.bindContext(h.session.activeContext);
    h.client.observeMiningFrozen(initial.actorUid);
    h.client.observeWagers();
    h.publish({}, 1, "next");
    const live = openChannel();
    t.after(() => live.stop());
    await flush();
    if (sameLogin) {
      assert.equal(status.mock.callCount(), 1);
      assert.equal(live.retryDelayMs, 45_000);
      clock.now += 45_000;
      live.requestRefresh();
      await flush();
    }
    assert.equal(status.mock.callCount(), 2);
    assert.equal(status.mock.calls[1]?.arguments[0], "next");
  });
}

test("home honors the wager Retry-After across wakes without delaying balance reads", async (t) => {
  const { h, status, clock } = await rateLimitedWagerHarness(t);
  const balance = t.mock.method(h.dependencies.api, "readWagerFrozenViaApi");
  h.leave();
  await flush();
  assert.equal(required([...h.timers.values()][0]).ms, 2_000);
  clock.now += 10_000;
  h.wake();
  await flush();
  clock.now += 20_000;
  materialStore.refreshRetainedHolds();
  await flush();
  assert.equal(status.mock.callCount(), 1);
  assert.equal(balance.mock.callCount(), 3);
  assert.equal(required([...h.timers.values()][0]).ms, 2_000);
  h.state.held = 0;
  h.state.total = 5;
  h.state.revision++;
  h.publish({ finished: settled }, 2);
  clock.now += 30_000;
  await h.tick();
  assert.equal(status.mock.callCount(), 2);
  assert.equal(h.timers.size, 0);
  assert.equal(h.wakeListeners.size, 0);
  assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
});

test("a cancelled home status read cannot retire an identically named round on another invite", async (t) => {
  const h = balanceHarness();
  t.after(h.stop);
  const first = required(h.dependencies.requireWritableContext());
  h.observe({ finished: settling }, 2);
  await h.tick();
  const gate = deferred();
  const api = h.dependencies.api;
  const status = t.mock.method(api, "readInviteWagersViaApi");
  status.mock.mockImplementationOnce(async (inviteId) => {
    await gate.promise;
    return {
      ok: true,
      snapshot: { inviteId, revision: 10, wagers: { finished: settled } },
    };
  });
  const balance = t.mock.method(api, "readWagerFrozenViaApi");
  h.leave();
  await flush();
  h.session.actorUid = first.actorUid;
  h.session.activeContext = {
    ...first,
    inviteId: "other",
    contextId: 2,
    sessionEpoch: h.session.epoch,
  };
  h.client.bindContext(h.session.activeContext);
  h.client.observeMiningFrozen(first.actorUid);
  h.observe({ finished: settling }, 2);
  await h.tick();
  assert.equal(status.mock.calls[0]?.arguments[2]?.signal?.aborted, true);
  gate.resolve();
  await flush();
  assert.equal(balance.mock.callCount(), 1);
  h.publish({ finished: settled }, 3, "other");
  h.leave();
  await flush();
  assert.equal(h.timers.size, 1);
  h.publish({ finished: settled }, 3);
  h.state.total = 5;
  h.state.held = 0;
  await h.tick();
  assert.deepEqual(
    status.mock.calls.map((c) => c.arguments[0]),
    ["invite", "invite", "other", "invite"],
  );
  assert.equal(balance.mock.callCount(), 3);
  assert.equal(h.timers.size, 0);
  assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
});

test("home reconciles overlapping rematch losses and retains an unrelated hold", async (t) => {
  const h = balanceHarness();
  t.after(h.stop);
  h.state.held = 6;
  await h.tick();
  const next = {
    ...settling,
    agreed: { ...required(settling.agreed), count: 2, total: 4 },
  };
  h.observe({ finished: settling, rematch: next }, 2);
  const read = t.mock.method(h.dependencies.api, "readInviteWagersViaApi");
  h.publish({ finished: settled, rematch: next }, 3);
  h.state.held = 3;
  h.state.total = 5;
  h.leave();
  await flush();
  assert.equal(readAvailableMaterials().availableMaterials.dust, 2);
  assert.equal(h.timers.size, 1);
  h.state.held = 1;
  h.state.total = 3;
  h.publish(
    {
      finished: settled,
      rematch: {
        ...settled,
        resolved: { ...required(settled.resolved), count: 2, total: 4 },
      },
    },
    4,
  );
  await h.tick();
  assert.equal(read.mock.callCount(), 2);
  assert.equal(h.timers.size, 0);
  assert.equal(storage.getMiningMaterials(materials()).dust, 3);
  assert.deepEqual(readAvailableMaterials(), {
    availableMaterials: materials(2),
    frozenMaterialsStatus: "idle",
    hasConfirmedSnapshot: false,
  });
  storage.setProfileId("profile-b");
  assert.equal(materialStore.getFrozenMaterials().dust, 0);
});

for (const change of ["new session", "different profile", "another match"]) {
  test(`a slow detached hold read cannot overwrite a ${change}`, async (t) => {
    const h = balanceHarness();
    t.after(h.stop);
    await h.tick();
    const previous = required(h.session.activeContext);
    h.observe({ finished: settling }, 2);
    const gate = deferred();
    const read = h.dependencies.api.readWagerFrozenViaApi;
    h.dependencies.api.readWagerFrozenViaApi = async (...args) => {
      const result = await read(...args);
      await gate.promise;
      return result;
    };
    h.state.total = 5;
    h.state.held = 0;
    h.publish({ finished: settled }, 3);
    h.leave();
    await flush();
    if (change === "different profile") storage.setProfileId("profile-b");
    if (change === "new session") {
      h.session.auth.currentUser = {
        ...required(h.session.auth.currentUser),
        sessionId: "replacement",
      };
      h.client.handleAuthChange("login");
    }
    if (change === "another match") {
      h.dependencies.api.readWagerFrozenViaApi = read;
      h.session.actorUid = "alias";
      h.session.activeContext = {
        ...previous,
        inviteId: "other",
        actorUid: "alias",
        sessionEpoch: h.session.epoch,
        contextId: 2,
      };
      h.client.bindContext(h.session.activeContext);
      h.client.observeMiningFrozen("alias");
      h.state.total = 12;
      h.state.held = 2;
      await h.tick();
    } else rocksMiningService.setFromServer(mining(12));
    gate.resolve();
    await flush();
    assert.equal(storage.getMiningMaterials(materials()).dust, 12);
    assert.equal(
      readAvailableMaterials().availableMaterials.dust,
      change === "another match" ? 10 : 12,
    );
    assert.equal(h.timers.size, change === "another match" ? 1 : 0);
  });
}

test("home stops automatic checks for a wager held for review", async (t) => {
  const h = balanceHarness();
  t.after(h.stop);
  await h.tick();
  h.observe({ finished: settling }, 2);
  const read = t.mock.method(h.dependencies.api, "readWagerFrozenViaApi");
  h.leave();
  await flush();
  for (const delay of [2000, 4000, 8000, 16000, 30000]) {
    assert.equal(required([...h.timers.values()][0]).ms, delay);
    await h.tick();
  }
  assert.equal(h.timers.size, 0);
  assert.equal(h.events.observers, 0);
  assert.equal(read.mock.callCount(), 6);
  assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
});

test("an optimistic rock date and failed mine preserve a confirmed loss while offline", async (t) => {
  const h = balanceHarness();
  t.after(h.stop);
  await h.tick();
  h.state.paired = false;
  h.state.available = false;
  h.state.total = 5;
  h.state.held = 0;
  h.observe({ finished: settled }, 2);
  h.leave();
  await flush();
  const before = readAvailableMaterials();
  assert.equal(before.availableMaterials.dust, 5);
  assert.equal(rocksMiningService.shouldShowRock(), true);
  /** @type {PromiseWithResolvers<import("@mons/shared/mining").MineRockResponse>} */
  const mine = deferred();
  bindMiningConnection({
    createSessionGuard: () => () => true,
    mineRock: () => mine.promise,
  });
  rocksMiningService.didBreakRock();
  assert.deepEqual(readAvailableMaterials(), before);
  mine.reject(new Error("offline"));
  await flush();
  assert.deepEqual(readAvailableMaterials(), before);
  h.state.available = true;
  await h.tick();
  assert.equal(storage.getMiningMaterials(materials()).dust, 5);
  assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
  assert.equal(h.timers.size, 0);
});

for (const paired of [true, false]) {
  test(`going home before the first ${paired ? "paired" : "legacy"} poll reads remaining holds`, async (t) => {
    const h = balanceHarness();
    t.after(h.stop);
    h.state.paired = paired;
    h.state.held = 1;
    h.state.total = 5;
    h.observe({ finished: settled }, 2);
    h.leave();
    await flush();
    assert.equal(h.timers.size, 0);
    assert.equal(h.state.reads, paired ? 0 : 1);
    assert.equal(readAvailableMaterials().availableMaterials.dust, 4);
    assert.equal(readAvailableMaterials().hasConfirmedSnapshot, false);
  });
  for (const phase of ["scheduled", "in flight", "complete"]) {
    test(`going home retains other holds when the final poll is ${phase} (${paired ? "paired" : "legacy"} reads)`, async (t) => {
      const h = balanceHarness(paired);
      t.after(h.stop);
      h.state.paired = paired;
      h.state.held = 4;
      await h.tick();
      assert.equal(readAvailableMaterials().availableMaterials.dust, 4);
      const gate = deferred();
      const read = h.dependencies.api.readWagerFrozenViaApi;
      const balanceRead = t.mock.fn(
        async (/** @type {Parameters<typeof read>} */ ...args) => {
          const result = await read(...args);
          if (phase === "in flight" && h.session.activeContext)
            await gate.promise;
          return result;
        },
      );
      h.dependencies.api.readWagerFrozenViaApi = balanceRead;
      h.state.total = 5;
      h.state.held = 1;
      h.state.revision++;
      h.observe({ finished: settled }, 2);
      if (phase !== "scheduled") await h.tick();
      /** @type {number[]} */
      const observed = [];
      t.after(
        subscribeAvailableMaterials(({ availableMaterials }) =>
          observed.push(availableMaterials.dust),
        ),
      );
      h.leave();
      assert.equal(readAvailableMaterials().availableMaterials.dust, 4);
      assert.equal(readAvailableMaterials().hasConfirmedSnapshot, false);
      await flush();
      assert.equal(
        balanceRead.mock.callCount(),
        (paired ? 1 : 2) + Number(phase === "in flight"),
      );
      assert.equal(h.state.reads, paired ? 0 : 1);
      assert.deepEqual(readAvailableMaterials(), {
        availableMaterials: materials(4),
        frozenMaterialsStatus: "idle",
        hasConfirmedSnapshot: false,
      });
      assert.equal(storage.getMiningMaterials(materials()).dust, 5);
      h.state.total = 8;
      gate.resolve();
      await flush();
      assert.deepEqual(new Set(observed), new Set([4]));
      assert.equal(readAvailableMaterials().availableMaterials.dust, 4);
      assert.equal(storage.getMiningMaterials(materials()).dust, 5);
      assert.equal(h.timers.size, 0);
      assert.equal(h.events.observers, 0);
      rocksMiningService.setFromServer(mining(6));
      assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
      h.client.resetProfile();
      assert.equal(materialStore.getFrozenMaterials().dust, 0);
    });
  }
}

for (const serverSettlesMatches of [true, false]) {
  for (const scenario of [
    "missed balance revisions",
    "one unexplained revision",
    "linked loss while hidden",
    "linked loss while offline",
  ]) {
    test(`holds-only polling reconciles ${scenario} (server settlement ${serverSettlesMatches})`, async (t) => {
      const h = balanceHarness(serverSettlesMatches);
      t.after(h.stop);
      h.state.held = 0;
      h.state.paired = false;
      await h.tick();
      assert.equal(readAvailableMaterials().availableMaterials.dust, 8);
      assert.equal(h.state.reads, 0);
      if (scenario === "linked loss while hidden") {
        h.state.visible = false;
        h.state.visibilityChanged();
        assert.equal(h.timers.size, 0);
      }
      h.state.total = 5;
      h.state.available = false;
      if (scenario === "missed balance revisions") h.state.revision += 2;
      if (scenario === "one unexplained revision") h.state.revision++;
      if (scenario === "linked loss while hidden") {
        h.state.visible = true;
        h.state.visibilityChanged();
      }
      if (scenario === "linked loss while offline") h.state.online();
      await h.tick();
      assert.equal(h.state.reads, 1);
      assert.equal(
        readAvailableMaterials().frozenMaterialsStatus,
        "unavailable",
      );
      h.state.available = true;
      await h.tick();
      assert.equal(readAvailableMaterials().frozenMaterialsStatus, "ready");
      assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
      await h.tick();
      await h.tick();
      assert.equal(h.state.reads, 2);
    });
  }

  test(`a pending holds-only reconciliation survives same-invite reconnect (server settlement ${serverSettlesMatches})`, async (t) => {
    const h = balanceHarness(serverSettlesMatches);
    t.after(h.stop);
    h.state.paired = false;
    await h.tick();
    h.state.held = 0;
    h.state.total = 5;
    h.state.available = false;
    h.observe({ finished: settled }, 2);
    await h.tick();
    assert.equal(readAvailableMaterials().frozenMaterialsStatus, "unavailable");
    assert.equal(h.state.reads, 1);
    h.reconnect();
    h.observe({ finished: settled }, 2);
    await h.tick();
    assert.equal(readAvailableMaterials().frozenMaterialsStatus, "unavailable");
    assert.equal(h.state.reads, 2);
    h.state.available = true;
    await h.tick();
    assert.equal(h.state.reads, 3);
    assert.equal(readAvailableMaterials().frozenMaterialsStatus, "ready");
    assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
    await h.tick();
    assert.equal(h.state.reads, 3);
  });
}

test("home retries a failed holds-only inventory check even with zero holds", async (t) => {
  const h = balanceHarness(false);
  t.after(h.stop);
  h.state.paired = false;
  h.state.held = 0;
  await h.tick();
  h.state.total = 5;
  h.state.revision += 2;
  h.state.available = false;
  await h.tick();
  assert.equal(h.state.reads, 1);
  h.leave();
  await flush();
  h.state.available = true;
  h.wake();
  await flush();
  assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
  assert.equal(readAvailableMaterials().frozenMaterialsStatus, "idle");
  assert.equal(h.wakeListeners.size, 0);
  assert.equal(h.timers.size, 0);
});

test("home keeps the newer paired balance when an earlier profile hydrates during a zero-hold poll", async (t) => {
  const h = balanceHarness();
  t.after(h.stop);
  h.state.held = 0;
  await h.tick();
  const { nextMiningRevision, recordMiningRead } =
    await import("../src/island/miningRevision.ts");
  const earlier = profile(8);
  recordMiningRead(earlier.mining, nextMiningRevision());
  const api = h.dependencies.api;
  const read = api.readWagerFrozenViaApi;
  const balances = t.mock.method(api, "readWagerFrozenViaApi");
  balances.mock.mockImplementationOnce(async (...args) => {
    const snapshot = await read(...args);
    syncOwnProfileMiningState(earlier);
    return snapshot;
  });
  h.state.total = 5;
  h.state.revision += 2;
  await h.tick();
  assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
  assert.equal(readAvailableMaterials().frozenMaterialsStatus, "ready");
  h.leave();
  await flush();
  h.wake();
  await flush();
  assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
  assert.equal(balances.mock.callCount(), 1);
  assert.equal(h.state.reads, 0);
  assert.equal(h.timers.size, 0);
});

test("opening Island retries a confirmed payout after home exhausts automatic retries", async (t) => {
  const h = balanceHarness(true, {
    finished: { ...settling, state: "agreed" },
  });
  t.after(h.stop);
  h.state.held = 4;
  await h.tick();
  h.observe(
    {
      finished: {
        ...settled,
        agreed: settling.agreed,
        resolved: {
          ...required(settled.resolved),
          winnerId: "actor",
          loserId: "opponent",
        },
      },
    },
    2,
  );
  const api = h.dependencies.api;
  const read = api.readWagerFrozenViaApi;
  const balances = t.mock.method(api, "readWagerFrozenViaApi", async () => {
    throw new Error("offline");
  });
  h.leave();
  await flush();
  for (let n = 0; n < 5; n++) await h.tick();
  assert.equal(balances.mock.callCount(), 6);
  assert.equal(h.timers.size, 0);
  assert.equal(readAvailableMaterials().availableMaterials.dust, 4);
  balances.mock.mockImplementation(read);
  h.state.total = 11;
  h.state.held = 1;
  h.state.revision++;
  materialStore.refreshRetainedHolds();
  await flush();
  assert.equal(readAvailableMaterials().availableMaterials.dust, 10);
  assert.equal(readAvailableMaterials().frozenMaterialsStatus, "idle");
  assert.equal(balances.mock.callCount(), 7);
  assert.equal(h.timers.size, 0);
});

test("home keeps the last available balance during an offline settlement without polling the match", async (t) => {
  const h = balanceHarness();
  t.after(h.stop);
  h.state.held = 4;
  await h.tick();
  const read = h.dependencies.api.readWagerFrozenViaApi;
  const balances = t.mock.method(
    h.dependencies.api,
    "readWagerFrozenViaApi",
    async (/** @type {Parameters<typeof read>} */ ...args) => {
      if (!h.state.available) throw new Error("offline");
      return read(...args);
    },
  );
  h.state.available = false;
  h.state.total = 5;
  h.state.held = 1;
  h.observe({ finished: settled }, 2);
  h.leave();
  await flush();
  assert.equal(balances.mock.callCount(), 1);
  assert.equal(h.events.observers, 0);
  assert.deepEqual(readAvailableMaterials(), {
    availableMaterials: materials(4),
    frozenMaterialsStatus: "updating",
    hasConfirmedSnapshot: false,
  });
  h.state.available = true;
  await h.tick();
  assert.equal(balances.mock.callCount(), 2);
  assert.equal(h.state.reads, 0);
  assert.deepEqual(readAvailableMaterials(), {
    availableMaterials: materials(4),
    frozenMaterialsStatus: "idle",
    hasConfirmedSnapshot: false,
  });
  assert.equal(storage.getMiningMaterials(materials()).dust, 5);
  assert.equal(h.timers.size, 0);
});

for (const change of [
  "logout",
  "session",
  "profile",
  "reset",
  "new inventory",
]) {
  test(`a late home settlement cannot overwrite a ${change} change`, async (t) => {
    const h = balanceHarness();
    t.after(h.stop);
    await h.tick();
    h.state.paired = false;
    h.state.held = 0;
    const gate = deferred();
    let latest = 5;
    const read = t.mock.fn(async () => {
      const total = latest;
      await gate.promise;
      return profile(total);
    });
    h.dependencies.readSettlementProfile = read;
    h.observe({ finished: settled }, 2);
    h.leave();
    await flush();
    assert.equal(read.mock.callCount(), 1);
    assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
    if (change === "logout") {
      h.session.auth.currentUser = null;
      h.client.handleAuthChange(null);
    }
    if (change === "session") {
      h.session.auth.currentUser = {
        ...required(h.session.auth.currentUser),
        sessionId: "another-session",
      };
      h.client.handleAuthChange("login");
    }
    if (change === "profile") storage.setProfileId("profile-b");
    if (change === "reset") h.client.resetProfile();
    if (change !== "new inventory")
      assert.equal(materialStore.getFrozenMaterials().dust, 0);
    latest = 12;
    rocksMiningService.setFromServer(mining(latest));
    assert.equal(readAvailableMaterials().availableMaterials.dust, 12);
    gate.resolve();
    await flush();
    assert.equal(rocksMiningService.getSnapshot().materials.dust, 12);
    assert.equal(storage.getMiningMaterials(materials()).dust, 12);
    if (change === "new inventory") {
      assert.equal(readAvailableMaterials().availableMaterials.dust, 12);
      await h.tick();
      assert.equal(read.mock.callCount(), 2);
      assert.equal(readAvailableMaterials().availableMaterials.dust, 12);
    }
    assert.equal(h.timers.size, 0);
  });
}

test("a legacy-started tab can recover a linked loss from the upgraded worker in one read", async (t) => {
  const h = balanceHarness(false);
  t.after(h.stop);
  h.state.held = 0;
  h.state.paired = false;
  await h.tick();
  h.state.total = 5;
  h.state.paired = true;
  h.state.online();
  await h.tick();
  assert.equal(h.state.reads, 0);
  assert.equal(readAvailableMaterials().frozenMaterialsStatus, "ready");
  assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
});

for (const detached of [false, true]) {
  test(`a legacy balance read spanning a payout stays coherent ${detached ? "at home" : "in play"}`, async (t) => {
    const h = balanceHarness(false, {
      finished: { ...settling, state: "agreed" },
    });
    t.after(h.stop);
    h.state.paired = false;
    await h.tick();
    const read = t.mock.method(h.dependencies.api, "readWagerFrozenViaApi");
    const getProfile = t.mock.fn(
      required(h.dependencies.readSettlementProfile),
    );
    h.dependencies.readSettlementProfile = getProfile;
    getProfile.mock.mockImplementationOnce(async () => {
      h.state.held = 0;
      h.state.revision++;
      h.state.total = 5;
      return profile(5);
    });
    if (detached) {
      h.leave();
      materialStore.refreshRetainedHolds();
      await flush();
    } else {
      h.state.online();
      await h.tick();
    }
    assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
    assert.equal(storage.getMiningMaterials(materials()).dust, 8);
    assert.equal(h.timers.size, 1);
    await h.tick();
    assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
    assert.equal(storage.getMiningMaterials(materials()).dust, 5);
    assert.equal(read.mock.callCount(), 4);
    assert.equal(getProfile.mock.callCount(), 2);
    assert.equal(h.timers.size, detached ? 0 : 1);
  });
}

/** @param {import("node:test").TestContext} t */
function liveBalanceHarness(t) {
  /** @type {Map<ReturnType<typeof setTimeout>, () => void>} */
  const timers = new Map();
  const h = inviteSession({
    wagers: {},
    createFrozenPoller: (options) =>
      new FrozenMaterialsPoller({
        ...options,
        setTimer: (callback) => {
          const handle = createTimerHandle();
          timers.set(handle, callback);
          return handle;
        },
        clearTimer: (handle) => timers.delete(handle),
      }),
  });
  const connection = h.instance;
  const teardown = () => {
    connection.beginMatchSessionTeardown();
    connection.detachFromMatchSession();
    resetWagerMaterialsState();
    assert.equal(timers.size, 0);
  };
  t.after(() => {
    teardown();
    connection.detachFromProfileSession();
  });
  const services = connection["services"];
  Object.assign(services.rocksMiningService, rocksMiningService);
  services.storage.getProfileId = () => storage.getProfileId("");
  services.didGetPlayerProfile = (player, _, own) => {
    if (own) syncOwnProfileMiningState(player);
  };
  const deps = connection["wagerClient"]["dependencies"];
  deps.materialStore = materialStore;
  const tick = async () => {
    const [handle, callback] = required([...timers][0]);
    timers.delete(handle);
    callback();
    await flush();
    return readAvailableMaterials();
  };

  return { h, connection, teardown, deps, tick };
}

test("a delayed rematch profile cannot undo a paired payout that cleared the last hold", async (t) => {
  const { h, connection, teardown, deps, tick } = liveBalanceHarness(t);
  const balanceGate = deferred();
  const profileGate = deferred();
  let reads = 0;
  deps.api.readWagerFrozenViaApi = async ({ playerUid }) => {
    const revision = ++reads;
    if (revision > 1) await balanceGate.promise;
    return {
      ok: true,
      playerUid,
      revision,
      frozen: materials(revision === 1 ? 3 : 0),
      inventory: {
        profileId: "profile-a",
        mining: mining(revision === 1 ? 8 : 5),
      },
    };
  };
  await h.connect();
  await tick();
  await tick();
  assert.equal(reads, 2);

  const stale = profile(8);
  const api = connection["profileClient"]["dependencies"].api;
  let requested = false;
  api.getProfileByLoginIdViaApi = async (uid) => {
    if (uid !== "host") return canonicalProfile({ id: uid });
    requested = true;
    await profileGate.promise;
    return stale;
  };
  const applied = t.mock.method(connection["services"], "didGetPlayerProfile");
  assert.equal(connection.sendRematchProposal(), true);
  await flush();
  assert.equal(requested, true);
  balanceGate.resolve();
  await flush();
  assert.equal(rocksMiningService.getSnapshot().materials.dust, 5);
  assert.equal(materialStore.getFrozenMaterials().dust, 0);
  profileGate.resolve();
  await flush();
  assert.ok(
    applied.mock.calls.some(({ arguments: [player] }) => player === stale),
  );
  assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
  assert.equal(readAvailableMaterials().frozenMaterialsStatus, "ready");
  teardown();
  materialStore.refreshRetainedHolds();
  await flush();
  assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
  assert.equal(storage.getMiningMaterials(materials()).dust, 5);
  assert.equal(reads, 2);

  api.getProfileByLoginIdViaApi = async () => profile(9);
  syncOwnProfileMiningState(await connection.getProfileByLoginId("host"));
  assert.equal(readAvailableMaterials().availableMaterials.dust, 9);
});

for (const overlap of [false, true]) {
  test(`rematch hydration keeps the previous holds paired across a loss (poll in flight=${overlap})`, async (t) => {
    const { h, connection, teardown, deps, tick } = liveBalanceHarness(t);
    let total = 8;
    connection["getPlayerProfileWithRetry"] = async () => profile(total);
    const gate = deferred();
    deps.api.readWagerFrozenViaApi = async ({ playerUid }) => {
      if (overlap && total === 5) await gate.promise;
      return {
        ok: true,
        playerUid,
        revision: total === 8 ? 1 : 2,
        frozen: materials(total === 8 ? 4 : 1),
        inventory: { profileId: "profile-a", mining: mining(total) },
      };
    };
    await h.connect();
    assert.equal((await tick()).availableMaterials.dust, 4);
    /** @type {number[]} */
    const visible = [];
    t.after(
      subscribeAvailableMaterials(({ availableMaterials }) =>
        visible.push(availableMaterials.dust),
      ),
    );
    total = 5;
    if (overlap) await tick();
    assert.equal(connection.sendRematchProposal(), true);
    await flush();
    assert.equal(h.context()?.matchId, "invite1");
    assert.equal(rocksMiningService.getSnapshot().materials.dust, 5);
    assert.equal(readAvailableMaterials().availableMaterials.dust, 4);
    assert.equal(readAvailableMaterials().hasConfirmedSnapshot, false);
    gate.resolve();
    await flush();
    teardown();
    assert.equal(readAvailableMaterials().availableMaterials.dust, 4);
    materialStore.refreshRetainedHolds();
    await flush();
    assert.equal(materialStore.getFrozenMaterials().dust, 1);
    assert.deepEqual(new Set(visible), new Set([4]));
  });
}

test("a changed profile requires fresh holds before another offer", async (t) => {
  const h = balanceHarness();
  t.after(h.stop);
  await h.tick();
  h.state.total = 5;
  h.state.held = 0;
  h.state.revision++;
  syncOwnProfileMiningState(profile(5));
  const api = h.dependencies.api;
  const send = t.mock.method(api, "sendWagerProposalViaApi");
  const read = t.mock.method(api, "readWagerFrozenViaApi");
  read.mock.mockImplementationOnce(async () => {
    throw new Error("offline");
  });
  await assert.rejects(
    h.client.sendWagerProposal("dust", 3),
    /wager-balance-unavailable/,
  );
  assert.equal(send.mock.callCount(), 0);
  assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
  await h.tick();
  assert.equal(readAvailableMaterials().frozenMaterialsStatus, "ready");
  assert.equal((await h.client.sendWagerProposal("dust", 3)).ok, true);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(read.mock.callCount(), 2);
});

for (const scenario of [
  "reopening the same invite",
  "switching to a new invite with a linked actor",
  "losing a stake while away",
]) {
  test(`a balance check survives full route teardown when ${scenario}`, async (t) => {
    const { h, connection, teardown, deps, tick } = liveBalanceHarness(t);
    let held = 3,
      total = 8,
      online = true,
      checks = 0;
    connection["getPlayerProfileWithRetry"] = async (uid) => {
      if (uid === "login") checks++;
      return online ? profile(total) : null;
    };
    deps.api.readWagerFrozenViaApi = async ({ playerUid }) => ({
      ok: true,
      playerUid,
      revision: 1,
      frozen: materials(held),
    });
    await h.connect();
    assert.equal((await tick()).availableMaterials.dust, 5);
    held = 0;
    total = 5;
    online = false;
    const observedLoss = scenario !== "losing a stake while away";
    if (observedLoss) {
      assert.equal((await tick()).frozenMaterialsStatus, "unavailable");
      assert.equal(checks, 1);
    }
    teardown();

    if (scenario !== "switching to a new invite with a linked actor")
      await h.connect();
    else {
      const next = inviteSnapshot({ inviteId: "other", hostId: "alias" });
      h.setResponse(inviteResponse(next, { actorUid: "alias" }));
      connection.connectToGame("login", next.inviteId, false);
      await flush();
      assert.equal(h.context()?.actorUid, "alias");
    }
    assert.equal((await tick()).frozenMaterialsStatus, "unavailable");
    assert.equal(checks, observedLoss ? 2 : 1);
    online = true;
    h.wake();
    assert.deepEqual(await tick(), {
      availableMaterials: materials(5),
      frozenMaterialsStatus: "ready",
      hasConfirmedSnapshot: true,
    });
    await tick();
    assert.equal(checks, observedLoss ? 3 : 2);
  });
}

for (const change of ["session", "profile", "no pending loss"]) {
  test(`navigation skips redundant balance checks (${change})`, async (t) => {
    const h = balanceHarness(false);
    t.after(h.stop);
    h.state.paired = false;
    const loss = change !== "no pending loss";
    if (!loss) h.state.held = 0;
    await h.tick();
    if (loss) {
      h.state.held = 0;
      h.state.available = false;
      await h.tick();
      assert.equal(h.state.reads, 1);
    }
    const context = required(h.session.activeContext);
    h.session.epoch++;
    h.client.observeMiningFrozen(null);
    h.client.resetMatch();
    resetWagerMaterialsState();
    if (change === "session") {
      h.session.auth.currentUser = {
        ...required(h.session.auth.currentUser),
        sessionId: "another",
      };
    }
    if (change === "profile") storage.setProfileId("profile-b");
    rocksMiningService.setFromServer(mining(6));
    h.session.activeContext = {
      ...context,
      contextId: 2,
      sessionEpoch: h.session.epoch,
    };
    h.client.bindContext(h.session.activeContext);
    h.client.observeMiningFrozen("actor");
    h.observe();
    await h.tick();
    assert.equal(h.state.reads, loss ? 1 : 0);
    assert.equal(readAvailableMaterials().frozenMaterialsStatus, "ready");
    assert.equal(readAvailableMaterials().availableMaterials.dust, 6);
  });
}

for (const paired of [true, false]) {
  test(`a linked stake settling during reconnect refreshes once with ${paired ? "paired reads" : "holds-only reads"}`, async (t) => {
    const h = balanceHarness();
    t.after(h.stop);
    h.state.paired = paired;
    await h.tick();
    h.reconnect();
    h.state.total = 5;
    h.state.held = 0;
    h.observe();
    await h.tick();
    assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
    assert.equal(readAvailableMaterials().frozenMaterialsStatus, "ready");
    await h.tick();
    assert.equal(h.state.reads, paired ? 0 : 1);
  });
}

for (const change of ["link", "session"]) {
  test(`a ${change} change retires the previous poll confirmation before the next read`, async (t) => {
    const h = balanceHarness();
    t.after(h.stop);
    if (change === "link") {
      storage.setProfileId("");
      h.state.profileId = "";
      h.state.held = 0;
    }
    await h.tick();
    assert.equal(readAvailableMaterials().frozenMaterialsStatus, "ready");
    if (change === "link") {
      h.state.profileId = "profile-a";
      storage.setProfileId(h.state.profileId);
      rocksMiningService.setFromServer(mining(8));
      h.state.held = 3;
    } else {
      h.session.auth.currentUser = {
        ...required(h.session.auth.currentUser),
        sessionId: "new-session",
      };
    }
    assert.equal(readAvailableMaterials().hasConfirmedSnapshot, false);
    assert.notEqual(readAvailableMaterials().frozenMaterialsStatus, "ready");
    const read = h.dependencies.api.readWagerFrozenViaApi;
    h.dependencies.api.readWagerFrozenViaApi = async () => {
      throw new Error("offline");
    };
    const send = t.mock.method(h.dependencies.api, "sendWagerProposalViaApi");
    await assert.rejects(
      h.client.sendWagerProposal("dust", 2),
      /wager-balance-unavailable/,
    );
    assert.equal(send.mock.callCount(), 0);
    await h.tick();
    await h.tick();
    assert.equal(readAvailableMaterials().frozenMaterialsStatus, "unavailable");
    assert.equal(readAvailableMaterials().hasConfirmedSnapshot, false);
    h.dependencies.api.readWagerFrozenViaApi = read;
    await h.tick();
    assert.equal(readAvailableMaterials().frozenMaterialsStatus, "ready");
    assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
  });
}

for (const paired of [true, false]) {
  for (const linked of [true, false]) {
    test(`a ${linked ? "linked-login" : "current-invite"} loss keeps availability coherent with ${paired ? "paired reads" : "a legacy worker"}`, async (t) => {
      const h = balanceHarness();
      t.after(h.stop);
      h.state.paired = paired;
      await h.tick();
      assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
      /** @type {number[]} */
      const ready = [];
      t.after(
        subscribeAvailableMaterials((value) => {
          if (value.frozenMaterialsStatus === "ready")
            ready.push(value.availableMaterials.dust);
        }),
      );
      h.state.held = 0;
      h.state.total = 5;
      h.state.available = false;
      if (!linked) h.observe({ finished: settled }, 2);
      await h.tick();
      if (!paired) {
        assert.equal(
          readAvailableMaterials().frozenMaterialsStatus,
          "unavailable",
        );
        assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
        h.state.available = true;
        await h.tick();
      }
      assert.equal(readAvailableMaterials().frozenMaterialsStatus, "ready");
      assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
      assert.equal(rocksMiningService.getSnapshot().materials.dust, 5);
      assert.equal(storage.getMiningMaterials(materials()).dust, 5);
      const writes = t.mock.method(storage, "setMiningMaterials");
      await h.tick();
      await h.tick();
      assert.equal(writes.mock.callCount(), 0);
      assert.equal(h.state.reads, paired ? 0 : 2);
      assert.ok(ready.every((count) => count === 5));
    });
  }
}

for (const home of [false, true]) {
  test(`a full mining cache preserves the paired payout ${home ? "at home" : "in game"} and recovers on the next read`, async (t) => {
    const h = balanceHarness(true, {
      finished: { ...settling, state: "agreed" },
    });
    t.after(h.stop);
    h.state.held = 4;
    await h.tick();
    const writes = t.mock.method(storage, "setMiningMaterials");
    writes.mock.mockImplementationOnce(() => {
      throw new DOMException("storage full", "QuotaExceededError");
    });
    /** @type {number[]} */
    const visible = [];
    t.after(
      subscribeAvailableMaterials(({ availableMaterials }) =>
        visible.push(availableMaterials.dust),
      ),
    );
    h.state.total = 11;
    h.state.held = 1;
    h.state.revision++;
    h.observe(
      {
        finished: {
          ...settled,
          resolved: {
            ...required(settled.resolved),
            winnerId: "actor",
            loserId: "opponent",
          },
        },
      },
      2,
    );
    if (home) {
      h.leave();
      await flush();
    } else await h.tick();
    assert.deepEqual(readAvailableMaterials(), {
      availableMaterials: materials(10),
      frozenMaterialsStatus: home ? "idle" : "ready",
      hasConfirmedSnapshot: !home,
    });
    assert.equal(storage.getMiningMaterials(materials()).dust, 8);
    assert.equal(writes.mock.callCount(), 1);
    const refresh = async () => {
      if (!home) return h.tick();
      materialStore.refreshRetainedHolds();
      await flush();
    };
    await refresh();
    assert.equal(storage.getMiningMaterials(materials()).dust, 11);
    await refresh();
    assert.equal(writes.mock.callCount(), 2);
    assert.deepEqual(new Set(visible), new Set([4, 10]));
  });
}

test("a conflicting profile or unavailable inventory cannot unfreeze a stale balance", async (t) => {
  const h = balanceHarness();
  t.after(h.stop);
  await h.tick();
  h.state.total = 30;
  h.state.held = 0;
  for (const profileId of ["profile-b", ""]) {
    h.state.profileId = profileId;
    await h.tick();
    assert.equal(readAvailableMaterials().frozenMaterialsStatus, "unavailable");
    assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
    assert.equal(rocksMiningService.getSnapshot().materials.dust, 8);
  }
  h.state.profileId = "profile-a";
  await h.tick();
  assert.equal(readAvailableMaterials().availableMaterials.dust, 30);
});

test("a replaced session cannot apply the previous poll and recovers on the next read", async (t) => {
  const h = balanceHarness();
  t.after(h.stop);
  await h.tick();
  const read = h.dependencies.api.readWagerFrozenViaApi;
  h.dependencies.api.readWagerFrozenViaApi = async (...args) => {
    const result = await read(...args);
    h.session.auth.currentUser = {
      ...required(h.session.auth.currentUser),
      sessionId: "replacement",
    };
    return result;
  };
  h.state.total = 20;
  h.state.held = 0;
  await h.tick();
  assert.equal(readAvailableMaterials().frozenMaterialsStatus, "unavailable");
  assert.equal(rocksMiningService.getSnapshot().materials.dust, 8);
  h.dependencies.api.readWagerFrozenViaApi = read;
  h.state.total = 5;
  await h.tick();
  assert.equal(readAvailableMaterials().frozenMaterialsStatus, "ready");
  assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
});

test("a known cancellation needs no fallback inventory lookup", async (t) => {
  const h = balanceHarness();
  t.after(h.stop);
  h.state.paired = false;
  h.observe(
    {
      finished: {
        ...settled,
        state: "proposed",
        resolved: null,
        proposals: { actor: { material: "dust", count: 3, createdAt: 1 } },
        proposedBy: { actor: true },
      },
    },
    2,
  );
  await h.tick();
  assert.deepEqual(await h.client.cancelWagerProposal(), { ok: true });
  h.state.revision++;
  h.state.held = 0;
  await h.tick();
  assert.equal(h.state.reads, 0);
  assert.equal(readAvailableMaterials().frozenMaterialsStatus, "ready");
  assert.equal(readAvailableMaterials().availableMaterials.dust, 8);
});

test("an older frozen read cannot replace a newer mining update or release the hold", async (t) => {
  const h = balanceHarness();
  t.after(h.stop);
  await h.tick();
  const read = h.dependencies.api.readWagerFrozenViaApi;
  h.dependencies.api.readWagerFrozenViaApi = async (...args) => {
    const snapshot = await read(...args);
    rocksMiningService.setFromServer(mining(15));
    return snapshot;
  };
  h.state.held = 0;
  h.state.total = 5;
  await h.tick();
  assert.equal(readAvailableMaterials().frozenMaterialsStatus, "unavailable");
  assert.equal(rocksMiningService.getSnapshot().materials.dust, 15);
  assert.equal(readAvailableMaterials().availableMaterials.dust, 12);
  h.dependencies.api.readWagerFrozenViaApi = read;
  h.state.total = 12;
  await h.tick();
  assert.equal(readAvailableMaterials().frozenMaterialsStatus, "ready");
  assert.equal(readAvailableMaterials().availableMaterials.dust, 12);
});

test("delivers mining and reservation changes synchronously with status and confirmation", (t) => {
  /** @type {import("../src/services/availableMaterials.ts").AvailableMaterialsSnapshot[]} */
  const changes = [];
  t.after(subscribeAvailableMaterials((snapshot) => changes.push(snapshot)));
  assert.equal(changes.length, 1);

  rocksMiningService.setFromServer(mining(12), { persist: false });
  assert.equal(required(changes.at(-1)).availableMaterials.dust, 12);
  setFrozenMaterials(materials(3), "ready");
  assert.deepEqual(changes.at(-1), {
    availableMaterials: materials(9),
    frozenMaterialsStatus: "ready",
    hasConfirmedSnapshot: true,
  });
  setFrozenMaterialsStatus("updating");
  applyFrozenMaterialsDelta({ dust: 2 });
  assert.deepEqual(changes.at(-1), {
    availableMaterials: materials(7),
    frozenMaterialsStatus: "updating",
    hasConfirmedSnapshot: true,
  });
  setFrozenMaterialsStatus("unavailable");
  assert.equal(required(changes.at(-1)).hasConfirmedSnapshot, true);
  setFrozenMaterials(null, "loading");
  assert.deepEqual(changes.at(-1), {
    availableMaterials: materials(12),
    frozenMaterialsStatus: "loading",
    hasConfirmedSnapshot: false,
  });
});

test("fresh reads and subsequent reservation events include silent mining corrections", (t) => {
  /** @type {import("../src/services/availableMaterials.ts").AvailableMaterialsSnapshot[]} */
  const changes = [];
  t.after(subscribeAvailableMaterials((snapshot) => changes.push(snapshot)));
  rocksMiningService.setFromServer(mining(18), {
    persist: false,
    notify: false,
  });
  assert.equal(changes.length, 1);
  assert.equal(readAvailableMaterials().availableMaterials.dust, 18);
  setFrozenMaterials(materials(4), "ready");
  assert.equal(required(changes.at(-1)).availableMaterials.dust, 14);
});

for (const inline of [true, false]) {
  test(`auth retry preserves the newer rematch balance with ${inline ? "an inline identity" : "a fallback identity read"}`, async (t) => {
    const h = createWagerClientHarness({
      mining: rocksMiningService,
      getProfileId: () => "profile-a",
      readSettlementProfile: async () => profile(5),
    });
    t.after(h.stop);
    const user = required(h.session.auth.currentUser);
    const gate = deferred();
    const identity = { ok: /** @type {const} */ (true), profile: profile(8) };
    const bootstrap = createInitialIdentityBootstrap({
      auth: {
        currentUser: user,
        prepareInitialIdentity: async () => {
          if (inline) await gate.promise;
          return {
            user,
            bootstrap: inline ? identity : undefined,
          };
        },
      },
      read: async () => {
        await gate.promise;
        return identity;
      },
    });
    let epoch = 1;
    const applied = t.mock.fn(syncOwnProfileMiningState);
    const restoration = createAuthRestoration({
      storage,
      connection: {
        createSessionGuard() {
          const current = epoch;
          return () => current === epoch;
        },
        isCurrentAuthUser: (uid) => uid === user.uid,
        subscribeToAuthChanges(callback) {
          callback(user.uid);
          return () => {};
        },
        syncProfile: async () => {
          throw new Error("unexpected repair");
        },
      },
      setAuthState() {},
      didAttemptAuthentication() {},
      applyVerifiedProfile: (profile) => applied({ ...profile }),
      readInitialIdentity: bootstrap.read,
      repairInitialIdentity: bootstrap.repair,
      consumeInitialIdentity: bootstrap.consume,
    });
    /** @type {Array<() => void>} */
    const retries = [];
    const events = { addEventListener() {}, removeEventListener() {} };
    t.after(
      restoration.subscribe({
        navigator: { onLine: true },
        document: { ...events, visibilityState: "visible" },
        window: {
          ...events,
          clearTimeout() {},
          setTimeout(callback, delay) {
            if (delay === 1000) retries.push(callback);
            return 1;
          },
        },
      }),
    );
    await flush();
    epoch++;
    syncOwnProfileMiningState(profile(8));
    h.observe({ earlier: settled });
    await flush();
    assert.deepEqual(rocksMiningService.getSnapshot(), mining(5));
    gate.resolve();
    await flush();
    required(retries.shift())();
    await flush();
    assert.equal(applied.mock.callCount(), 1);
    assert.equal(bootstrap.wasConsumed(user), true);
    assert.deepEqual(rocksMiningService.getSnapshot(), mining(5));
    assert.deepEqual(storage.getMiningMaterials(materials()), materials(5));
    assert.equal(h.timers.size, 0);
  });
}

/** @param {number[]} values @returns {number[][]} */
function permutations(values) {
  if (!values.length) return [[]];
  return values.flatMap((value) =>
    permutations(values.filter((other) => other !== value)).map((rest) => [
      value,
      ...rest,
    ]),
  );
}

test("inventory never regresses across permutations of identity reads, cached replays, and a payout", async () => {
  const user = {
    uid: "login",
    generation: "g",
    sessionId: "s",
    getIdToken: async () => "token",
  };
  for (const order of permutations([1, 2, 3, 4])) {
    for (const delayedProfile of [false, true]) {
      storage.setProfileId("profile-a");
      rocksMiningService.setFromServer(mining(0));
      if (delayedProfile) storage.setProfileId("");
      const reads = [1, 2, 3].map((dust) =>
        createInitialIdentityBootstrap({
          auth: {
            currentUser: user,
            prepareInitialIdentity: async () => ({
              user,
              bootstrap: { ok: true, profile: profile(dust) },
            }),
          },
          read: async () => {
            throw new Error("unexpected fallback");
          },
        }).read(),
      );
      let expected = 0;
      for (const value of [...order, ...order]) {
        if (value === 4) {
          storage.setProfileId("profile-a");
          if (expected !== 4) rocksMiningService.setFromServer(mining(4));
          flushPendingOwnProfileMiningState();
        } else {
          const identity = (await required(reads[value - 1])).read();
          assert.ok(identity.ok && identity.profile);
          syncOwnProfileMiningState({ ...identity.profile });
        }
        expected = Math.max(expected, value);
        if (storage.getProfileId("")) {
          assert.deepEqual(
            rocksMiningService.getSnapshot(),
            mining(expected),
            order.join(),
          );
          assert.deepEqual(
            storage.getMiningMaterials(materials()),
            materials(expected),
          );
        }
      }
    }
  }
});

test("read order is scoped to the profile and a reset retires cached reads for that profile", async () => {
  const user = {
    uid: "login",
    generation: "g",
    sessionId: "s",
    getIdToken: async () => "token",
  };
  const pendingIdentity = createInitialIdentityBootstrap({
    auth: {
      currentUser: user,
      prepareInitialIdentity: async () => ({
        user,
        bootstrap: {
          ok: true,
          profile: canonicalProfile({ id: "profile-b", mining: mining(7) }),
        },
      }),
    },
    read: async () => {
      throw new Error("unexpected fallback");
    },
  }).read();
  rocksMiningService.setFromServer(mining(8));
  storage.setProfileId("profile-b");
  assert.deepEqual(rocksMiningService.getSnapshot(), mining(0));
  const identity = (await pendingIdentity).read();
  assert.ok(identity.ok && identity.profile);
  syncOwnProfileMiningState(identity.profile);
  assert.deepEqual(rocksMiningService.getSnapshot(), mining(7));
  storage.setMiningMaterials(materials(5));
  rocksMiningService.resetProfileMiningState();
  syncOwnProfileMiningState(identity.profile);
  assert.deepEqual(rocksMiningService.getSnapshot(), mining(5));
  assert.deepEqual(storage.getMiningMaterials(materials()), materials(5));
});

test("a reconnect during mining refreshes the linked player after the mine settles", async (t) => {
  const h = inviteSession();
  t.after(() => h.instance.detachFromMatchSession());
  const services = h.instance["services"];
  Object.assign(services.rocksMiningService, rocksMiningService);
  services.storage.getProfileId = () => storage.getProfileId("");
  services.didGetPlayerProfile = (player, _, own) => {
    if (own) syncOwnProfileMiningState(player);
  };
  let reads = 0;
  let current = profile(8);
  h.instance["getPlayerProfileWithRetry"] = async (uid) => {
    if (uid !== "host") return null;
    reads++;
    return current;
  };
  await h.connect();
  assert.equal(reads, 1);
  /** @type {PromiseWithResolvers<import("@mons/shared/mining").MineRockResponse>} */
  const mine = deferred();
  bindMiningConnection({
    createSessionGuard: () => h.instance.createSessionGuard(),
    mineRock: () => mine.promise,
  });
  const { date } = rocksMiningService.didBreakRock();
  await h.connect();
  assert.equal(reads, 1);
  const reward = { lastRockDate: date, materials: materials(12) };
  current = { ...current, mining: reward };
  mine.resolve({ ok: true, mining: reward });
  await flush();
  assert.equal(reads, 2);
  assert.deepEqual(rocksMiningService.getSnapshot(), reward);
  assert.deepEqual(storage.getMiningMaterials(materials()), reward.materials);
});

for (const change of ["pending mine", "new mine", "same-day correction"]) {
  test(`a settlement read preserves the latest balance across a ${change}`, async (t) => {
    /** @type {PromiseWithResolvers<import("@mons/shared/mining").MineRockResponse>} */
    const mine = deferred();
    bindMiningConnection({
      createSessionGuard: () => () => true,
      mineRock: () => mine.promise,
    });
    const waitForMine = change === "pending mine";
    const date = waitForMine
      ? rocksMiningService.didBreakRock().date
      : rocksMiningService.formatMiningDate(new Date());
    if (change === "same-day correction")
      rocksMiningService.setFromServer({ ...mining(10), lastRockDate: date });
    const reward = { lastRockDate: date, materials: materials(15) };
    const payout = { lastRockDate: date, materials: materials(12) };
    /** @type {PromiseWithResolvers<import("@mons/shared/profiles").PlayerProfile>} */
    const pending = deferred();
    let reads = 0;
    const h = createWagerClientHarness({
      mining: rocksMiningService,
      getProfileId: () => "profile-a",
      readSettlementProfile: async () =>
        ++reads === 1
          ? pending.promise
          : canonicalProfile({ id: "profile-a", mining: payout }),
    });
    t.after(h.stop);
    h.observe({ finished: settled });
    assert.equal(reads, waitForMine ? 0 : 1);
    if (change === "new mine") rocksMiningService.didBreakRock();
    if (change === "same-day correction")
      rocksMiningService.setFromServer(reward, { notify: false });
    else mine.resolve({ ok: true, mining: reward });
    await flush();
    assert.equal(reads, 1);
    pending.resolve(
      canonicalProfile({
        id: "profile-a",
        mining: waitForMine ? payout : mining(7),
      }),
    );
    await flush();
    if (!waitForMine) {
      assert.deepEqual(rocksMiningService.getSnapshot(), reward);
      assert.deepEqual(
        storage.getMiningMaterials(materials()),
        reward.materials,
      );
      const [id, timer] = required([...h.timers][0]);
      h.timers.delete(id);
      timer.callback();
      await flush();
      assert.equal(reads, 2);
    }
    assert.deepEqual(rocksMiningService.getSnapshot(), payout);
    assert.deepEqual(storage.getMiningMaterials(materials()), payout.materials);
    assert.equal(h.timers.size, 0);
  });
}

test("follows profile resets without retaining the previous balance or confirmation", (t) => {
  /** @type {import("../src/services/availableMaterials.ts").AvailableMaterialsSnapshot[]} */
  const changes = [];
  t.after(subscribeAvailableMaterials((snapshot) => changes.push(snapshot)));
  setFrozenMaterials(materials(4), "ready");
  storage.setProfileId("");
  rocksMiningService.resetProfileMiningState();
  resetWagerMaterialsState();
  assert.deepEqual(changes.at(-1), {
    availableMaterials: materials(),
    frozenMaterialsStatus: "idle",
    hasConfirmedSnapshot: false,
  });

  storage.setProfileId("profile-b");
  rocksMiningService.resetProfileMiningState();
  rocksMiningService.setFromServer(mining(2), { persist: false });
  setFrozenMaterials(materials(), "ready");
  assert.deepEqual(changes.at(-1), {
    availableMaterials: materials(2),
    frozenMaterialsStatus: "ready",
    hasConfirmedSnapshot: true,
  });
});

test("cleans up both subscriptions and can subscribe again with a fresh snapshot", () => {
  /** @type {import("../src/services/availableMaterials.ts").AvailableMaterialsSnapshot[]} */
  const oldChanges = [];
  const unsubscribe = subscribeAvailableMaterials((snapshot) =>
    oldChanges.push(snapshot),
  );
  unsubscribe();
  unsubscribe();
  rocksMiningService.setFromServer(mining(7), { persist: false });
  setFrozenMaterials(materials(3), "ready");
  assert.equal(oldChanges.length, 1);

  /** @type {import("../src/services/availableMaterials.ts").AvailableMaterialsSnapshot[]} */
  const nextChanges = [];
  const dispose = subscribeAvailableMaterials((snapshot) =>
    nextChanges.push(snapshot),
  );
  assert.equal(nextChanges.length, 1);
  assert.equal(required(nextChanges[0]).availableMaterials.dust, 4);
  dispose();
});

test("rejects malformed server mining snapshots without publishing or replacing balances", () => {
  for (const value of [
    { lastRockDate: null, materials: { dust: 7 } },
    { lastRockDate: null, materials: { ...materials(), dust: "7" } },
    { lastRockDate: 123, materials: materials(7) },
  ])
    assert.throws(
      () =>
        Reflect.apply(rocksMiningService.setFromServer, rocksMiningService, [
          value,
          { persist: false },
        ]),
      /invalid-mining-snapshot/,
    );
  assert.deepEqual(rocksMiningService.getSnapshot(), mining(10));
  rocksMiningService.setFromServer(null, { persist: false });
  assert.deepEqual(rocksMiningService.getSnapshot(), mining());
});

for (const timing of ["during", "after"]) {
  test(`legacy payout arriving ${timing} the first home read preserves unrelated holds`, async (t) => {
    const h = balanceHarness(false);
    t.after(h.stop);
    h.state.paired = false;
    h.state.held = 4;
    h.observe({ finished: { ...settling, state: "agreed" } }, 2);
    await h.tick();

    const payout = deferred();
    const firstRead = deferred();
    const api = h.dependencies.api;
    api.resolveWagerOutcomeViaApi = async () => {
      await payout.promise;
      return { ok: true, mining: mining(5) };
    };
    const read = api.readWagerFrozenViaApi;
    api.readWagerFrozenViaApi = async (...args) => {
      const result = await read(...args);
      if (result.revision === 1 && timing === "during") await firstRead.promise;
      return result;
    };
    /** @type {ReturnType<typeof readAvailableMaterials>[]} */
    const observed = [];
    t.after(subscribeAvailableMaterials((value) => observed.push(value)));
    h.client.trackMatchEnd(required(h.dependencies.requireWritableContext()));
    const result = h.client.resolveWagerOutcome(false);
    await flush();
    h.publish({ finished: settling }, 3);
    h.leave();
    await flush();
    assert.equal(readAvailableMaterials().frozenMaterialsStatus, "updating");

    h.state.total = 5;
    h.state.held = 1;
    h.state.revision++;
    h.publish({ finished: settled }, 4);
    payout.resolve();
    assert.equal((await result).ok, true);
    firstRead.resolve();
    await flush();
    if (h.timers.size) await h.tick();
    assert.deepEqual(readAvailableMaterials(), {
      availableMaterials: materials(4),
      frozenMaterialsStatus: "idle",
      hasConfirmedSnapshot: false,
    });
    assert.deepEqual(observed.at(-1), readAvailableMaterials());
    assert.deepEqual(
      new Set(observed.map((v) => v.availableMaterials.dust)),
      new Set([4]),
    );
    assert.equal(storage.getMiningMaterials(materials()).dust, 5);
    assert.equal(h.timers.size, 0);
  });
}

for (const paired of [true, false]) {
  test(`opening inventory rechecks retained holds once and stops after release (paired=${paired})`, async (t) => {
    const h = balanceHarness();
    t.after(h.stop);
    h.state.paired = paired;
    h.observe({ finished: proposed }, 2);
    await h.tick();
    const balance = t.mock.method(h.dependencies.api, "readWagerFrozenViaApi");
    const status = t.mock.method(h.dependencies.api, "readInviteWagersViaApi");
    h.leave();
    await flush();
    assert.equal(h.wakeListeners.size, 1);
    assert.equal(h.timers.size, 0);
    assert.equal(balance.mock.callCount(), 0);
    h.state.visible = false;
    h.wake();
    assert.equal(balance.mock.callCount(), 0);
    h.state.visible = true;
    materialStore.refreshRetainedHolds();
    h.wake();
    materialStore.refreshRetainedHolds();
    await flush();
    assert.equal(balance.mock.callCount(), paired ? 1 : 2);
    assert.equal(h.wakeListeners.size, 1);
    assert.equal(h.timers.size, 0);
    h.state.held = 0;
    h.state.total = 11;
    h.state.revision++;
    materialStore.refreshRetainedHolds();
    await flush();
    assert.equal(readAvailableMaterials().availableMaterials.dust, 11);
    assert.equal(h.wakeListeners.size, 0);
    h.wake();
    materialStore.refreshRetainedHolds();
    await flush();
    assert.equal(balance.mock.callCount(), paired ? 2 : 4);
    assert.equal(status.mock.callCount(), 0);
    assert.equal(h.timers.size, 0);
  });
}

test("idle holds outlive one payout and stop watching on profile reset", async (t) => {
  const h = balanceHarness();
  t.after(h.stop);
  h.state.held = 4;
  await h.tick();
  h.observe({ finished: settled }, 2);
  h.state.total = 5;
  h.state.held = 1;
  h.leave();
  await flush();
  assert.equal(h.wakeListeners.size, 1);
  const gate = deferred();
  const read = h.dependencies.api.readWagerFrozenViaApi;
  h.dependencies.api.readWagerFrozenViaApi = async (...args) => {
    const result = await read(...args);
    await gate.promise;
    return result;
  };
  h.state.total = 4;
  h.state.held = 0;
  h.wake();
  h.client.resetProfile();
  assert.equal(h.wakeListeners.size, 0);
  storage.setProfileId("other");
  rocksMiningService.setFromServer(mining(12));
  gate.resolve();
  await flush();
  assert.equal(readAvailableMaterials().availableMaterials.dust, 12);
  assert.equal(h.timers.size, 0);
});

for (const next of ["new attempt", "confirmed", "settling"]) {
  test(`a stale rejection cannot cancel a later result (${next})`, async (t) => {
    const h = balanceHarness();
    t.after(h.stop);
    const context = required(h.dependencies.requireWritableContext());
    h.observe({ finished: { ...settling, state: "agreed" } }, 2);
    await h.tick();
    const first = deferred();
    const cancel = required(h.client.trackMatchEnd(context, first.promise));
    if (next === "settling") h.observe({ finished: settling }, 3);
    else
      h.client.trackMatchEnd(
        context,
        next === "confirmed" ? undefined : Promise.resolve(),
      );
    cancel();
    first.resolve();
    if (next !== "new attempt") h.client.cancelProvisionalEnd(context);
    h.state.total = 5;
    h.state.held = 0;
    h.publish({ finished: settled }, 4);
    h.leave();
    await flush();
    assert.equal(rocksMiningService.getSnapshot().materials.dust, 5);
    assert.equal(h.wakeListeners.size, 0);
    assert.equal(h.timers.size, 0);
  });
}

test("a rejected result stops home settlement checks but keeps the active hold refreshable", async (t) => {
  const h = balanceHarness();
  t.after(h.stop);
  h.observe({ finished: { ...settling, state: "agreed" } }, 2);
  await h.tick();
  const status = t.mock.method(h.dependencies.api, "readInviteWagersViaApi");
  const cancel = required(
    h.client.trackMatchEnd(
      required(h.dependencies.requireWritableContext()),
      Promise.reject(new Error("unconfirmed")),
    ),
  );
  h.leave();
  await flush();
  assert.equal(readAvailableMaterials().frozenMaterialsStatus, "updating");
  assert.equal(h.timers.size, 1);
  cancel();
  await flush();
  assert.equal(readAvailableMaterials().frozenMaterialsStatus, "idle");
  assert.equal(h.timers.size, 0);
  h.state.held = 0;
  h.wake();
  await flush();
  assert.equal(readAvailableMaterials().availableMaterials.dust, 8);
  assert.equal(status.mock.callCount(), 1);
  assert.equal(h.wakeListeners.size, 0);
});

test("going home after the initial wager snapshot preserves an offer before the first balance poll", async (t) => {
  const h = balanceHarness(true, { finished: proposed });
  t.after(h.stop);
  const read = t.mock.method(h.dependencies.api, "readWagerFrozenViaApi");
  const status = t.mock.method(h.dependencies.api, "readInviteWagersViaApi");
  h.leave();
  await flush();
  assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
  assert.equal(h.timers.size, 0);
  assert.equal(h.wakeListeners.size, 1);
  h.state.total = 11;
  h.state.held = 0;
  h.state.revision++;
  h.wake();
  await flush();
  assert.equal(readAvailableMaterials().availableMaterials.dust, 11);
  assert.equal(h.wakeListeners.size, 0);
  assert.equal(read.mock.callCount(), 2);
  assert.equal(status.mock.callCount(), 0);
});

for (const trigger of ["visibility", "online", "inventory"]) {
  test(`a home refresh replaces an older read without publishing its result (${trigger})`, async (t) => {
    const h = balanceHarness(true, { finished: proposed });
    t.after(h.stop);
    await h.tick();
    h.leave();
    await flush();
    const gate = deferred();
    const api = h.dependencies.api;
    const read = api.readWagerFrozenViaApi;
    const requests = t.mock.method(api, "readWagerFrozenViaApi");
    requests.mock.mockImplementationOnce(async (...args) => {
      const value = await read(...args);
      await gate.promise;
      return value;
    });
    const displayed = t.mock.fn();
    t.after(subscribeAvailableMaterials(displayed));
    h.wake();
    await flush();
    assert.equal(requests.mock.callCount(), 1);
    if (trigger === "visibility") {
      h.state.visible = false;
      h.wake();
      await flush();
      h.state.visible = true;
    }
    h.state.held = 0;
    h.state.revision++;
    if (trigger === "inventory") materialStore.refreshRetainedHolds();
    else h.wake();
    h.wake();
    await flush();
    assert.equal(requests.mock.calls[0]?.arguments[2]?.signal?.aborted, true);
    assert.equal(requests.mock.callCount(), 2);
    assert.equal(readAvailableMaterials().availableMaterials.dust, 8);
    const count = displayed.mock.callCount();
    gate.resolve();
    await flush();
    assert.equal(displayed.mock.callCount(), count);
    assert.equal(readAvailableMaterials().availableMaterials.dust, 8);
    assert.equal(h.wakeListeners.size, 0);
    assert.equal(h.timers.size, 0);
  });
}

for (const outcome of [
  "accepted",
  "unchanged",
  "ambiguous",
  "replaced session",
]) {
  test(`leaving before the last move verifies the stake after delivery (${outcome})`, async (t) => {
    const h = balanceHarness(true, { finished: opponentOffer });
    t.after(h.stop);
    h.state.held = 0;
    await h.tick();
    const status = t.mock.method(h.dependencies.api, "readInviteWagersViaApi");
    const balance = t.mock.method(h.dependencies.api, "readWagerFrozenViaApi");
    const write = deferred();
    h.client.trackMatchEnd(
      required(h.dependencies.requireWritableContext()),
      write.promise,
    );
    h.leave();
    await flush();
    h.wake();
    await flush();
    assert.equal(status.mock.callCount(), 0);
    assert.equal(balance.mock.callCount(), 0);
    assert.equal(h.timers.size, 0);
    if (outcome === "replaced session") {
      h.session.auth.currentUser = {
        ...required(h.session.auth.currentUser),
        sessionId: "replacement",
      };
      h.client.handleAuthChange("login");
    }
    if (outcome !== "unchanged") {
      h.publish({ finished: settled }, 2);
      h.state.total = 5;
    }
    if (outcome === "ambiguous") write.reject(new Error("disconnected"));
    else write.resolve();
    await flush();
    const affected = outcome === "accepted" || outcome === "ambiguous";
    assert.equal(
      status.mock.callCount(),
      outcome === "replaced session" ? 0 : 1,
    );
    assert.equal(balance.mock.callCount(), affected ? 1 : 0);
    assert.equal(
      readAvailableMaterials().availableMaterials.dust,
      affected ? 5 : 8,
    );
    assert.equal(h.wakeListeners.size, 0);
    assert.equal(h.timers.size, 0);
  });
}

test("a pending winning move lets a different settled round retry its balance independently", async (t) => {
  const h = balanceHarness();
  t.after(h.stop);
  h.observe({ finished: opponentOffer, earlier: settling }, 2);
  await h.tick();
  const status = t.mock.method(h.dependencies.api, "readInviteWagersViaApi");
  const balance = t.mock.method(h.dependencies.api, "readWagerFrozenViaApi");
  balance.mock.mockImplementationOnce(async () => {
    throw new Error("offline");
  });
  const write = deferred();
  h.client.trackMatchEnd(
    required(h.dependencies.requireWritableContext()),
    write.promise,
  );
  h.publish({ finished: opponentOffer, earlier: settled }, 3);
  h.state.total = 5;
  h.state.held = 0;
  h.leave();
  await flush();
  await h.tick();
  assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
  assert.equal(status.mock.callCount(), 1);
  assert.equal(balance.mock.callCount(), 2);
  assert.equal(h.timers.size, 0);
  h.publish({ finished: settled, earlier: settled }, 4);
  h.state.total = 2;
  write.resolve();
  await flush();
  assert.equal(status.mock.callCount(), 2);
  assert.equal(balance.mock.callCount(), 3);
  assert.equal(readAvailableMaterials().availableMaterials.dust, 2);
  assert.equal(h.wakeListeners.size, 0);
});

test("an acknowledgement supersedes an earlier wager read shared with another round", async (t) => {
  const h = balanceHarness();
  t.after(h.stop);
  h.observe({ finished: opponentOffer, earlier: settling }, 2);
  await h.tick();
  const gate = deferred();
  const write = deferred();
  const api = h.dependencies.api;
  const read = api.readInviteWagersViaApi;
  const status = t.mock.method(api, "readInviteWagersViaApi");
  status.mock.mockImplementationOnce(async (...args) => {
    const snapshot = await read(...args);
    await gate.promise;
    return snapshot;
  });
  const balance = t.mock.method(api, "readWagerFrozenViaApi");
  h.client.trackMatchEnd(
    required(h.dependencies.requireWritableContext()),
    write.promise,
  );
  h.publish({ finished: opponentOffer, earlier: settled }, 3);
  h.leave();
  await flush();
  assert.equal(status.mock.callCount(), 1);
  h.publish({ finished: settled, earlier: settled }, 4);
  h.state.total = 2;
  h.state.held = 0;
  write.resolve();
  await flush();
  assert.equal(status.mock.calls[0]?.arguments[2]?.signal?.aborted, true);
  assert.equal(readAvailableMaterials().availableMaterials.dust, 2);
  gate.resolve();
  await flush();
  assert.equal(status.mock.callCount(), 2);
  assert.equal(balance.mock.callCount(), 1);
  assert.equal(h.timers.size, 0);
  assert.equal(h.wakeListeners.size, 0);
});

for (const trigger of ["wake", "inventory", "immediate inventory"]) {
  test(`retained holds refresh independently of an unrelated final write (${trigger})`, async (t) => {
    const h = balanceHarness(true, { finished: opponentOffer });
    t.after(h.stop);
    await h.tick();
    const status = t.mock.method(h.dependencies.api, "readInviteWagersViaApi");
    const balance = t.mock.method(h.dependencies.api, "readWagerFrozenViaApi");
    const write = deferred();
    h.client.trackMatchEnd(
      required(h.dependencies.requireWritableContext()),
      write.promise,
    );
    h.leave();
    if (trigger !== "immediate inventory") await flush();
    assert.equal(balance.mock.callCount(), 0);
    h.state.held = 0;
    h.state.revision++;
    if (trigger === "wake") h.wake();
    else materialStore.refreshRetainedHolds();
    await flush();
    assert.equal(readAvailableMaterials().availableMaterials.dust, 8);
    assert.equal(balance.mock.callCount(), 1);
    assert.equal(status.mock.callCount(), 0);
    assert.equal(h.timers.size, 0);
    write.resolve();
    await flush();
    assert.equal(balance.mock.callCount(), 1);
    assert.equal(status.mock.callCount(), 1);
    assert.equal(readAvailableMaterials().frozenMaterialsStatus, "idle");
    assert.equal(h.wakeListeners.size, 0);
  });
}

test("a status-only acknowledgement cannot drop an in-flight inventory refresh", async (t) => {
  const h = balanceHarness(true, { finished: opponentOffer });
  t.after(h.stop);
  await h.tick();
  const api = h.dependencies.api;
  const read = api.readWagerFrozenViaApi;
  const balance = t.mock.method(api, "readWagerFrozenViaApi");
  const gate = deferred();
  balance.mock.mockImplementationOnce(async (...args) => {
    const snapshot = await read(...args);
    await gate.promise;
    return snapshot;
  });
  const write = deferred();
  h.client.trackMatchEnd(
    required(h.dependencies.requireWritableContext()),
    write.promise,
  );
  h.leave();
  await flush();
  materialStore.refreshRetainedHolds();
  await flush();
  assert.equal(balance.mock.callCount(), 1);
  h.state.held = 0;
  h.state.revision++;
  write.resolve();
  await flush();
  assert.equal(balance.mock.calls[0]?.arguments[2]?.signal?.aborted, true);
  gate.resolve();
  await flush();
  assert.equal(balance.mock.callCount(), 2);
  assert.equal(readAvailableMaterials().availableMaterials.dust, 8);
  assert.equal(h.wakeListeners.size, 0);
});

test("readmitting a playable snapshot cannot cancel a claim that is still in flight", async (t) => {
  const h = balanceHarness(true, { finished: opponentOffer });
  t.after(h.stop);
  h.state.held = 0;
  await h.tick();
  const claim = deferred();
  h.client.trackMatchEnd(
    required(h.dependencies.requireWritableContext()),
    claim.promise,
  );
  h.reconnect();
  h.client.cancelProvisionalEnd(
    required(h.dependencies.requireWritableContext()),
  );
  h.observe({ finished: opponentOffer }, 2);
  await h.tick();
  const balance = t.mock.method(h.dependencies.api, "readWagerFrozenViaApi");
  h.leave();
  await flush();
  assert.equal(balance.mock.callCount(), 0);
  h.publish(
    {
      finished: {
        ...settled,
        resolved: {
          ...required(settled.resolved),
          winnerId: "actor",
          loserId: "opponent",
        },
      },
    },
    3,
  );
  h.state.total = 11;
  claim.resolve();
  await flush();
  assert.equal(balance.mock.callCount(), 1);
  assert.equal(readAvailableMaterials().availableMaterials.dust, 11);
  assert.equal(h.wakeListeners.size, 0);
});

for (const order of ["oldest", "newest"]) {
  for (const first of ["confirmed", "rejected", "uncertain"]) {
    for (const second of ["confirmed", "rejected", "uncertain"]) {
      test(`overlapping endings settle once (${order} first, ${first} then ${second})`, async (t) => {
        const h = balanceHarness(true, { finished: opponentOffer });
        t.after(h.stop);
        h.state.held = 0;
        await h.tick();
        const context = required(h.dependencies.requireWritableContext());
        const status = t.mock.method(
          h.dependencies.api,
          "readInviteWagersViaApi",
        );
        const balance = t.mock.method(
          h.dependencies.api,
          "readWagerFrozenViaApi",
        );
        const start = () => {
          const write = deferred();
          const cancel = required(
            h.client.trackMatchEnd(context, write.promise),
          );
          return (/** @type {string} */ result) => {
            if (result === "confirmed") return write.resolve();
            if (result === "rejected") cancel();
            write.reject(new Error(result));
          };
        };
        const older = start();
        const newer = start();
        h.leave();
        await flush();
        assert.equal(status.mock.callCount(), 0);
        const [one, two] = order === "oldest" ? [older, newer] : [newer, older];
        const pay = () => {
          h.publish({ finished: settled }, 2);
          h.state.total = 5;
        };
        if (first === "confirmed") pay();
        one(first);
        await flush();
        assert.equal(status.mock.callCount(), first === "confirmed" ? 1 : 0);
        const check = first !== "rejected" || second !== "rejected";
        if (check) pay();
        two(second);
        await flush();
        assert.equal(status.mock.callCount(), check ? 1 : 0);
        assert.equal(balance.mock.callCount(), check ? 1 : 0);
        assert.equal(
          readAvailableMaterials().availableMaterials.dust,
          check ? 5 : 8,
        );
        assert.equal(h.timers.size, 0);
        assert.equal(h.wakeListeners.size, 0);
      });
    }
  }
}

test("registering the same end twice still needs only one verified rejection", async (t) => {
  const h = balanceHarness(true, { finished: opponentOffer });
  t.after(h.stop);
  h.state.held = 0;
  await h.tick();
  const context = required(h.dependencies.requireWritableContext());
  const status = t.mock.method(h.dependencies.api, "readInviteWagersViaApi");
  const write = deferred();
  const cancel = required(h.client.trackMatchEnd(context, write.promise));
  h.client.trackMatchEnd(context, write.promise);
  h.leave();
  await flush();
  cancel();
  write.reject(new Error("rejected"));
  await flush();
  assert.equal(status.mock.callCount(), 0);
  assert.equal(h.wakeListeners.size, 0);
});

for (const [phase, timing] of /** @type {const} */ ([
  ["settling", "before"],
  ["settling", "after"],
  ["agreed", "after"],
])) {
  test(`mining ${timing} a loss preserves availability when leaving at ${phase}`, async (t) => {
    const h = balanceHarness(true, { finished: { ...settling, state: phase } });
    t.after(h.stop);
    h.state.held = 4;
    await h.tick();
    h.leave();
    await flush();
    const status = phase === "settling" ? "updating" : "idle";
    assert.equal(readAvailableMaterials().frozenMaterialsStatus, status);

    const total = timing === "before" ? 8 : 5;
    bindMiningConnection({
      createSessionGuard: () => () => true,
      mineRock: async (date, drops) => ({
        ok: true,
        mining: {
          lastRockDate: date,
          materials: { ...drops, dust: total + drops.dust },
        },
      }),
    });
    const { date, delta } = rocksMiningService.didBreakRock();
    await flush();
    assert.equal(
      rocksMiningService.getSnapshot().materials.dust,
      total + delta.dust,
    );
    const pending = {
      availableMaterials: { ...delta, dust: 4 + delta.dust },
      frozenMaterialsStatus: status,
      hasConfirmedSnapshot: false,
    };
    assert.deepEqual(readAvailableMaterials(), pending);
    const reads = t.mock.method(h.dependencies.api, "readWagerFrozenViaApi");
    reads.mock.mockImplementationOnce(async () => {
      throw new Error("offline");
    });
    materialStore.refreshRetainedHolds();
    await flush();
    assert.deepEqual(readAvailableMaterials(), pending);

    h.publish({ finished: settled }, 2);
    reads.mock.mockImplementationOnce(async ({ playerUid }) => ({
      ok: true,
      playerUid,
      revision: 2,
      frozen: materials(1),
      inventory: {
        profileId: h.state.profileId,
        mining: {
          lastRockDate: date,
          materials: { ...delta, dust: 5 + delta.dust },
        },
      },
    }));
    await h.tick();
    assert.deepEqual(readAvailableMaterials(), {
      ...pending,
      frozenMaterialsStatus: "idle",
    });
    assert.equal(materialStore.getFrozenMaterials().dust, 1);
    assert.equal(reads.mock.callCount(), 2);
    assert.equal(h.timers.size, 0);
  });
}

test("entering spectator mode during a mine refreshes the profile after the write", async (t) => {
  const h = balanceHarness();
  t.after(h.stop);
  /** @type {PromiseWithResolvers<import("@mons/shared/mining").MineRockResponse>} */
  const mine = deferred();
  bindMiningConnection({
    createSessionGuard: h.dependencies.createSessionGuard,
    mineRock: () => mine.promise,
  });
  const { date } = rocksMiningService.didBreakRock();
  h.leave();
  const reward = { ...mining(12), lastRockDate: date };
  const getProfileByLoginId = t.mock.fn(async () => ({
    ...profile(12),
    mining: reward,
  }));
  const refresh = refreshSpectatorMining(
    {
      storage: {
        getLoginId: () => "login",
        getProfileId: () => h.state.profileId,
      },
      sessionAuth: h.session.auth,
      getSessionGuard: h.dependencies.createSessionGuard,
      getPendingMine: rocksMiningService.getPendingMine,
      wasInitialIdentityConsumed: () => true,
      peekInitialIdentity: () => null,
      connection: { getProfileByLoginId },
      syncOwnProfileMiningState,
    },
    true,
  );
  await flush();
  assert.equal(getProfileByLoginId.mock.callCount(), 0);
  mine.resolve({ ok: true, mining: reward });
  await refresh;
  assert.equal(getProfileByLoginId.mock.callCount(), 1);
  assert.deepEqual(rocksMiningService.getSnapshot(), reward);
  assert.deepEqual(storage.getMiningMaterials(materials()), reward.materials);
});

test("a spectator profile refresh cannot apply a loss to the previous game's retained holds", async (t) => {
  const h = balanceHarness(true, {
    finished: { ...settling, state: "agreed" },
  });
  t.after(h.stop);
  h.state.held = 4;
  await h.tick();
  h.leave();
  await flush();

  await refreshSpectatorMining({
    storage: {
      getLoginId: () => "login",
      getProfileId: () => h.state.profileId,
    },
    sessionAuth: h.session.auth,
    getSessionGuard: () => () => true,
    getPendingMine: rocksMiningService.getPendingMine,
    wasInitialIdentityConsumed: () => false,
    peekInitialIdentity: () => null,
    connection: { getProfileByLoginId: async () => profile(5) },
    syncOwnProfileMiningState,
  });
  assert.equal(rocksMiningService.getSnapshot().materials.dust, 5);
  assert.equal(readAvailableMaterials().availableMaterials.dust, 4);
  h.state.held = 1;
  h.state.total = 5;
  h.state.revision++;
  materialStore.refreshRetainedHolds();
  await flush();
  assert.equal(readAvailableMaterials().availableMaterials.dust, 4);
  assert.equal(materialStore.getFrozenMaterials().dust, 1);
  h.client.resetProfile();
  assert.equal(readAvailableMaterials().availableMaterials.dust, 5);
});

test("a failed Island refresh after mining preserves the offer until release", async (t) => {
  const h = balanceHarness(true, { finished: proposed });
  t.after(h.stop);
  await h.tick();
  h.leave();
  await flush();
  /** @type {number[]} */
  const displayed = [];
  t.after(
    subscribeAvailableMaterials(({ availableMaterials }) =>
      displayed.push(availableMaterials.dust),
    ),
  );
  bindMiningConnection({
    createSessionGuard: () => () => true,
    mineRock: async (date, drops) => ({
      ok: true,
      mining: {
        lastRockDate: date,
        materials: { ...drops, dust: 8 + drops.dust },
      },
    }),
  });
  const { delta } = rocksMiningService.didBreakRock();
  const reward = { ...delta, dust: 8 + delta.dust };
  await flush();
  const mined = rocksMiningService.getSnapshot();
  assert.deepEqual(mined.materials, reward);
  const reads = t.mock.method(h.dependencies.api, "readWagerFrozenViaApi");
  reads.mock.mockImplementationOnce(async () => {
    throw new Error("offline");
  });
  materialStore.refreshRetainedHolds();
  await flush();
  assert.equal(reads.mock.callCount(), 1);
  assert.deepEqual(readAvailableMaterials().availableMaterials, {
    ...delta,
    dust: 5 + delta.dust,
  });
  assert.deepEqual(new Set(displayed), new Set([5]));

  reads.mock.mockImplementationOnce(async ({ playerUid }) => ({
    ok: true,
    playerUid,
    revision: 2,
    frozen: materials(),
    inventory: { profileId: h.state.profileId, mining: mined },
  }));
  await h.tick();
  assert.deepEqual(readAvailableMaterials().availableMaterials, reward);
  assert.equal(displayed.at(-1), reward.dust);
  assert.equal(h.timers.size, 0);
});
