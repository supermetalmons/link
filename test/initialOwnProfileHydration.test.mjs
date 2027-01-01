import {
  createTestConnection,
  createTestSessionAuth,
  createTestSessionUser,
} from "./fixtures/connection.mjs";
import { required } from "./fixtures/canonicalData.mjs";
import { canonicalAppearance } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import test from "node:test";

/** @type {import("@mons/shared/profiles").CompletePlayerProfile} */
const profile = {
  ...canonicalAppearance(),
  id: "profile",
  username: "Verified",
  eth: null,
  sol: null,
  emoji: 1,
  rating: 1500,
  nonce: 1,
  totalManaPoints: 0,
  win: false,
  mining: {
    lastRockDate: null,
    materials: { dust: 0, slime: 0, gum: 0, metal: 0, ice: 0 },
  },
};
const flush = () => new Promise((resolve) => setImmediate(resolve));
/**
 * @typedef {import("../src/services/initialIdentityBootstrap.ts").InitialIdentityRead} InitialRead
 * @typedef {import("../src/session/sessionAuth.ts").SessionUser} SessionUser
 * @typedef {typeof import("../src/connection/connection.ts").connection} ConnectionContract
 * @typedef {{hydrateSameProfilePlayer: ConnectionContract["hydrateSameProfilePlayer"];
 * sessionEpoch: number; sameProfilePlayerUid: string | null;
 * sameProfileHydrationRequest: ConnectionContract["sameProfileHydrationRequest"];
 * isSessionEpochActive: ConnectionContract["isSessionEpochActive"]; getLocalProfileId: ConnectionContract["getLocalProfileId"];
 * getPlayerProfileWithRetry: ConnectionContract["getPlayerProfileWithRetry"]}} HydrationConnection
 */
/** @param {{pending?: Promise<InitialRead> | null; stashed?: import("@mons/shared/profiles").PlayerProfile; consumed?: boolean; freshProfile?: import("@mons/shared/profiles").PlayerProfile | null}} [options] */
function harness({
  pending = null,
  stashed,
  consumed = true,
  freshProfile = profile,
} = {}) {
  /** @type {string[]} */
  const reads = [];
  /** @type {Array<{value: import("@mons/shared/profiles").PlayerProfile; uid: string}>} */
  const applied = [];
  const state = { consumed, profileId: "profile" };
  /** @type {Record<string, import("@mons/shared/profiles").PlayerProfile>} */
  const profiles = stashed ? { login: stashed } : {};
  const user = createTestSessionUser("login");
  const sessionAuth = createTestSessionAuth(user);
  /** @satisfies {import("./fixtures/connection.mjs").TestConnectionServices} */
  const dependencies = {
    sessionAuth,
    setupPlayerId: () => {},
    peekInitialIdentity: (/** @type {SessionUser} */ owner) => {
      assert.equal(owner, user);
      return pending;
    },
    wasInitialIdentityConsumed: () => state.consumed,
    profilesForUids: profiles,
    didGetPlayerProfile: (
      /** @type {import("@mons/shared/profiles").PlayerProfile} */ value,
      /** @type {string} */ uid,
    ) => applied.push({ value, uid }),
  };
  const instance = /** @type {HydrationConnection} */ (
    /** @type {unknown} */ (createTestConnection(dependencies))
  );
  Object.assign(
    instance,
    /** @satisfies {Partial<HydrationConnection>} */ ({
      sessionEpoch: 1,
      sameProfilePlayerUid: "login",
      sameProfileHydrationRequest: null,
      isSessionEpochActive: (epoch) => epoch === instance.sessionEpoch,
      getLocalProfileId: () => state.profileId,
      getPlayerProfileWithRetry: async (uid, _, onAttempt) => {
        onAttempt?.();
        reads.push(uid);
        return freshProfile;
      },
    }),
  );
  return { instance, sessionAuth, user, reads, applied, state, profiles };
}

test("first initial own invite hydration joins identity; subsequent hydration reads fresh data", async () => {
  /** @type {PromiseWithResolvers<InitialRead>} */
  const { promise: pending, resolve } = Promise.withResolvers();
  const h = harness({ pending });
  h.instance.hydrateSameProfilePlayer("login", true);
  await flush();
  assert.deepEqual(h.reads, []);
  required(resolve)({
    user: h.user,
    miningReadRevision: { order: 1, baseline: null },
    read: () => ({ ok: true, profile }),
  });
  await flush();
  assert.deepEqual(h.applied, [{ value: profile, uid: "login" }]);
  assert.deepEqual(h.reads, []);
  h.instance.hydrateSameProfilePlayer("login");
  await flush();
  assert.deepEqual(h.reads, ["login"]);
});

test("already-applied complete own startup profile avoids only the initial invite lookup", async () => {
  const h = harness({ stashed: profile });
  h.instance.hydrateSameProfilePlayer("login", true);
  await flush();
  assert.deepEqual(h.reads, []);
  assert.equal(required(h.applied[0]).value, profile);
  h.instance.hydrateSameProfilePlayer("login");
  await flush();
  assert.deepEqual(h.reads, ["login"]);
});

test("later first hydration reads fresh inventory instead of the consumed startup stash", async () => {
  const freshProfile = {
    ...profile,
    mining: {
      lastRockDate: "2026-09-16",
      materials: { ...profile.mining.materials, dust: 8 },
    },
  };
  const h = harness({ stashed: profile, freshProfile });
  h.instance.sessionEpoch++;
  h.instance.hydrateSameProfilePlayer("login");
  await flush();
  assert.deepEqual(h.reads, ["login"]);
  assert.deepEqual(h.applied, [{ value: freshProfile, uid: "login" }]);
});

test("alias actors, invalidated identities and foreign stashes keep normal profile reads", async () => {
  for (const options of [
    { stashed: { ...profile, id: "other-profile" } },
    {
      stashed: {
        ...canonicalAppearance(),
        id: "profile",
        username: "Partial",
        eth: null,
        sol: null,
      },
    },
    { stashed: profile, consumed: false },
  ]) {
    const h = harness(options);
    h.instance.hydrateSameProfilePlayer("login", true);
    await flush();
    assert.deepEqual(h.reads, ["login"]);
  }
  const alias = harness({ stashed: profile });
  alias.instance.sameProfilePlayerUid = "alias-login";
  alias.instance.hydrateSameProfilePlayer("alias-login", true);
  await flush();
  assert.deepEqual(alias.reads, ["alias-login"]);
});

test("a delayed startup hydration cannot apply after same-UID session replacement", async () => {
  /** @type {PromiseWithResolvers<InitialRead>} */
  const { promise, resolve } = Promise.withResolvers();
  const h = harness({ pending: promise });
  h.instance.hydrateSameProfilePlayer("login", true);
  h.sessionAuth.emit({ ...h.user, generation: "replacement" });
  required(resolve)({
    user: h.user,
    miningReadRevision: { order: 1, baseline: null },
    read: () => ({ ok: true, profile }),
  });
  await flush();
  assert.deepEqual(h.applied, []);
  assert.deepEqual(h.reads, []);
});

const newerProfile = {
  ...profile,
  username: "NewerVerifiedName",
  mining: {
    ...profile.mining,
    materials: { ...profile.mining.materials, dust: 99 },
  },
};

test("a mutation after reading the pending identity preserves newer name and mining data at commit", async () => {
  /** @type {PromiseWithResolvers<InitialRead>} */
  const gate = Promise.withResolvers();
  const h = harness({ pending: gate.promise });
  let valid = true;
  /** @type {InitialRead} */
  const result = {
    user: h.user,
    miningReadRevision: { order: 1, baseline: null },
    read: () => {
      if (!valid) throw new Error("authentication-changed");
      return { ok: true, profile };
    },
  };
  h.instance.hydrateSameProfilePlayer("login", true);
  gate.resolve(result);
  queueMicrotask(() => {
    valid = false;
    h.applied.push({ value: newerProfile, uid: "login" });
  });
  await flush();
  assert.throws(() => result.read(), /authentication-changed/);
  assert.equal(h.sessionAuth.currentUser, h.user);
  assert.equal(h.instance.sessionEpoch, 1);
  assert.deepEqual(h.applied, [{ value: newerProfile, uid: "login" }]);
  assert.deepEqual(h.reads, []);
});

for (const change of [
  "invalidation",
  "cache replacement",
  "profile replacement",
]) {
  test(`newer name and mining data survive ${change} after the startup cache is read`, async () => {
    const h = harness({ stashed: profile });
    queueMicrotask(() => {
      if (change === "invalidation") h.state.consumed = false;
      if (change === "cache replacement") h.profiles.login = newerProfile;
      if (change === "profile replacement") h.state.profileId = "new-profile";
      h.applied.push({ value: newerProfile, uid: "login" });
    });
    h.instance.hydrateSameProfilePlayer("login", true);
    await flush();
    assert.equal(h.sessionAuth.currentUser, h.user);
    assert.equal(h.instance.sessionEpoch, 1);
    assert.deepEqual(h.applied, [{ value: newerProfile, uid: "login" }]);
    assert.deepEqual(h.reads, []);
  });
}
