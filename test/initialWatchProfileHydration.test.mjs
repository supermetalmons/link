import { canonicalProfile } from "./fixtures/canonicalData.mjs";
import { refreshSpectatorMining } from "../src/island/miningHydration.ts";
import assert from "node:assert/strict";
import test from "node:test";

const profile = canonicalProfile({
  id: "profile",
  mining: {
    lastRockDate: null,
    materials: { dust: 2, slime: 0, gum: 0, metal: 0, ice: 0 },
  },
});
/** @typedef {import("../src/session/sessionAuth.ts").SessionUser} SessionUser */
/** @typedef {import("../src/services/initialIdentityBootstrap.ts").InitialIdentityRead} InitialRead */
const deferred = () =>
  /** @type {PromiseWithResolvers<InitialRead>} */ (Promise.withResolvers());

/** @param {{pending?: Promise<InitialRead> | null; consumed?: boolean; mine?: Promise<void>}} [options] */
function harness({ pending = null, consumed = false, mine } = {}) {
  /** @type {SessionUser} */
  const user = {
    uid: "login",
    sessionId: "session",
    generation: "generation",
    getIdToken: async () => "token",
  };
  const state = { loginId: "login", profileId: "profile", epoch: 1 };
  /** @type {{currentUser: SessionUser | null}} */
  const auth = { currentUser: user };
  /** @type {string[]} */
  const reads = [];
  /** @type {import("@mons/shared/profiles").PlayerProfile[]} */
  const applied = [];
  /** @type {Parameters<typeof refreshSpectatorMining>[0]} */
  const dependencies = {
    storage: {
      getLoginId: () => state.loginId,
      getProfileId: () => state.profileId,
    },
    sessionAuth: auth,
    getPendingMine: () => mine,
    getSessionGuard: () => {
      const epoch = state.epoch;
      return () => state.epoch === epoch;
    },
    wasInitialIdentityConsumed: (owner) => {
      assert.equal(owner, user);
      return consumed;
    },
    peekInitialIdentity: (owner) => {
      assert.equal(owner, user);
      return pending;
    },
    syncOwnProfileMiningState: (value) => applied.push(value),
    connection: {
      getProfileByLoginId: async (uid) => {
        reads.push(uid);
        return profile;
      },
    },
  };
  const enter = (reuseInitialIdentity = false) =>
    refreshSpectatorMining(dependencies, reuseInitialIdentity);
  return { enter, reads, applied, state, auth, user };
}

test("initial spectator joins verified identity mining; later entry refreshes over the network", async () => {
  const gate = deferred();
  const h = harness({ pending: gate.promise });
  const entering = h.enter(true);
  assert.deepEqual(h.reads, []);
  gate.resolve({
    user: h.user,
    miningReadRevision: { order: 1, baseline: null },
    read: () => ({ ok: true, profile }),
  });
  await entering;
  assert.deepEqual(h.applied, [profile]);
  assert.deepEqual(h.reads, []);
  await h.enter();
  assert.deepEqual(h.reads, ["login"]);
});

test("initial spectator skips mining already applied by verified profile consumption", async () => {
  const h = harness({ consumed: true });
  await h.enter(true);
  assert.deepEqual(h.reads, []);
  assert.deepEqual(h.applied, []);
  await h.enter();
  assert.deepEqual(h.reads, ["login"]);
});

test("missing, unavailable and invalidated identity fall back to fresh own-profile reads", async () => {
  for (const value of /** @type {const} */ ([
    null,
    { ok: false, status: 503 },
    "invalidated",
  ])) {
    const gate = deferred();
    const h = harness({ pending: value === null ? null : gate.promise });
    const entering = h.enter(true);
    gate.resolve({
      user: h.user,
      miningReadRevision: { order: 1, baseline: null },
      read: () => {
        if (value === "invalidated") throw new Error("authentication-changed");
        return value ?? { ok: false, status: 503 };
      },
    });
    await entering;
    assert.deepEqual(h.reads, ["login"]);
    assert.deepEqual(h.applied, [profile]);
  }
});

test("later first spectator entry refreshes even with a consumed startup identity", async () => {
  const h = harness({ consumed: true });
  h.state.epoch++;
  await h.enter();
  assert.deepEqual(h.reads, ["login"]);
  assert.deepEqual(h.applied, [profile]);
});

test("stored alias identities cannot reuse startup mining", async () => {
  const h = harness({ consumed: true });
  h.state.loginId = "alias";
  await h.enter(true);
  assert.deepEqual(h.reads, ["alias"]);
});

test("a spectator waiting for mining skips the profile read after session replacement", async () => {
  const mine = /** @type {PromiseWithResolvers<void>} */ (
    Promise.withResolvers()
  );
  const h = harness({ mine: mine.promise });
  const entering = h.enter();
  assert.deepEqual(h.reads, []);
  h.auth.currentUser = { ...h.user, generation: "replacement" };
  mine.resolve();
  await entering;
  assert.deepEqual(h.reads, []);
  assert.deepEqual(h.applied, []);
});

test("late spectator identity cannot hydrate after logout, same-UID replacement, route teardown or changed profile", async () => {
  for (const change of /** @satisfies {Array<(h: ReturnType<typeof harness>) => void>} */ ([
    (h) => {
      h.auth.currentUser = null;
    },
    (h) => {
      h.auth.currentUser = { ...h.user, generation: "replacement" };
    },
    (h) => {
      h.state.epoch++;
    },
    (h) => {
      h.state.profileId = "replacement-profile";
    },
  ])) {
    const gate = deferred();
    const h = harness({ pending: gate.promise });
    const entering = h.enter(true);
    change(h);
    gate.resolve({
      user: h.user,
      miningReadRevision: { order: 1, baseline: null },
      read: () => ({ ok: true, profile }),
    });
    await entering;
    assert.deepEqual(h.reads, []);
    assert.deepEqual(h.applied, []);
  }
});
