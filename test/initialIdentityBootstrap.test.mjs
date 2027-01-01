import { required, canonicalProfile } from "./fixtures/canonicalData.mjs";
import {
  createTestConnection,
  createTestSessionAuth,
} from "./fixtures/connection.mjs";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";
import {
  captureRatingRead,
  getServerRating,
  rememberServerRating,
} from "../src/utils/playerRatings.ts";
import { resetPlayerMetadataCaches } from "../src/utils/playerMetadataCache.ts";
import { profileEditScope } from "../src/session/applicationDataStorage.ts";

registerTypeScriptTestHooks();

const { createInitialIdentityBootstrap } =
  await import("../src/services/initialIdentityBootstrap.ts");
const { AuthApiError } = await import("../src/services/authApi.ts");
/** @typedef {Parameters<typeof createInitialIdentityBootstrap>[0]} Dependencies */
/** @template [T=Awaited<ReturnType<Dependencies["read"]>>] @returns {PromiseWithResolvers<T>} */
const deferred = () => Promise.withResolvers();
/** @param {{ bootstrap?: import("../src/session/sessionAuth.ts").InitialIdentitySession["bootstrap"] | null, fetch?: () => ReturnType<Dependencies["read"]>, storage?: Dependencies["storage"], lookup?: Dependencies["lookup"] }} [options] */
const make = ({
  bootstrap = { ok: true, profile: null },
  fetch = async () => ({ ok: true, profile: null }),
  storage,
  lookup,
} = {}) => {
  const user = {
    uid: "u",
    sessionId: "s",
    generation: "g",
    getIdToken: async () => "token",
  };
  let preparations = 0;
  let reads = 0;
  /** @type {Omit<Dependencies["auth"], "currentUser" | "prepareInitialIdentity"> & { currentUser: import("../src/session/sessionAuth.ts").SessionUser | null, prepareInitialIdentity: () => Promise<Omit<import("../src/session/sessionAuth.ts").InitialIdentitySession, "bootstrap"> & { bootstrap: import("../src/session/sessionAuth.ts").InitialIdentitySession["bootstrap"] | null }> }} */
  const auth = {
    currentUser: user,
    prepareInitialIdentity: async () => {
      preparations++;
      return { user: required(auth.currentUser), bootstrap };
    },
  };
  /** @type {Omit<Dependencies, "auth"> & { auth: typeof auth }} */
  const input = {
    auth,
    ...(storage && { storage }),
    ...(lookup && { lookup }),
    read: async (provider) => {
      reads++;
      await provider(false);
      return fetch();
    },
  };
  /** @type {ReturnType<typeof createInitialIdentityBootstrap>} */
  const helper = Reflect.apply(createInitialIdentityBootstrap, undefined, [
    input,
  ]);
  return { helper, auth, user, counts: () => ({ preparations, reads }) };
};

test("startup and simultaneous consumers share a verified seed until successful consumption", async () => {
  const h = make();
  h.helper.start();
  const first = h.helper.read();
  assert.equal(first, h.helper.read());
  const result = await first;
  assert.deepEqual(result.read(), { ok: true, profile: null });
  assert.deepEqual(h.counts(), { preparations: 1, reads: 0 });
  h.helper.consume(result);
  assert.deepEqual(result.read(), { ok: true, profile: null });
  await h.helper.read();
  assert.equal(h.counts().preparations, 2);
});

test("a retained identity only rechecks saves for the current session and profile", async (t) => {
  const profile = canonicalProfile({ username: "Alice", rating: 1610 });
  let marker = "";
  const lookup = t.mock.fn(async () => ({
    ...profile,
    username: "Ava",
    profileRevision: 2,
    rating: 1500,
  }));
  const h = make({
    bootstrap: { ok: true, profile },
    storage: {
      getLoginId: () => "u",
      getLastProfileSave: () => marker,
      getPlayerRatingSnapshot: () => null,
    },
    lookup,
  });
  const retained = await h.helper.read();
  const refresh = required(retained.refreshIfEdited);
  assert.equal(refresh(), undefined);
  marker =
    profileEditScope({ ...h.user, generation: "previous" }, profile.id) + "old";
  assert.equal(refresh(), undefined);
  marker = profileEditScope(h.user, "other") + "other";
  assert.equal(refresh(), undefined);
  marker = profileEditScope(h.user, profile.id) + "new";
  await refresh();
  assert.deepEqual(retained.read(), {
    ok: true,
    profile: { ...profile, username: "Ava" },
  });
  assert.equal(refresh(), undefined);
  assert.equal(lookup.mock.callCount(), 1);
});

for (const latest of ["refresh", "reconnect"]) {
  test(`startup keeps the newer ${latest} presentation when the other lookup finishes last`, async (t) => {
    t.after(resetPlayerMetadataCaches);
    const profile = canonicalProfile({ username: "Alice" });
    const versioned = latest === "reconnect";
    let marker = "";
    const h = make({
      bootstrap: { ok: true, profile },
      storage: {
        getLoginId: () => "u",
        getLastProfileSave: () => marker,
        getPlayerRatingSnapshot: () => null,
      },
      lookup: async () => ({
        ...profile,
        username: "refresh",
        ...(versioned && { profileRevision: 2 }),
      }),
    });
    const retained = await h.helper.read();
    const reconnect = captureRatingRead();
    marker = profileEditScope(h.user, profile.id) + "new";
    const refresh = required(retained.refreshIfEdited?.());
    const rating = versioned ? { rating: 1610, profileRevision: 4 } : {};
    if (versioned) rememberServerRating({ ...profile, ...rating });
    if (latest === "refresh") await refresh;
    h.helper.rememberOwnLookup(
      h.user,
      reconnect.reconcile({
        ...profile,
        username: "reconnect",
        ...(versioned && { profileRevision: 3 }),
      }).value,
    );
    await refresh;
    assert.deepEqual(retained.read(), {
      ok: true,
      profile: { ...profile, ...rating, username: latest },
    });
    assert.equal(retained.refreshIfEdited?.(), undefined);
  });
}

test("pre-startup and unrelated lookups cannot displace a current lookup", async () => {
  const profile = canonicalProfile({ username: "Alice" });
  const h = make({ bootstrap: { ok: true, profile } });
  const older = captureRatingRead();
  const retained = await h.helper.read();
  const current = { ...profile, username: "Ava" };
  h.helper.rememberOwnLookup(
    h.user,
    captureRatingRead().reconcile({ ...current, profileRevision: 2 }).value,
  );
  h.helper.rememberOwnLookup(
    h.user,
    older.reconcile({ ...profile, profileRevision: 3 }).value,
  );
  h.helper.rememberOwnLookup(
    h.user,
    captureRatingRead().reconcile({ ...profile, id: "other" }).value,
  );
  assert.deepEqual(retained.read(), { ok: true, profile: current });
});

test("a failed peer refresh cannot apply the stale identity or block a fresh read", async () => {
  const profile = canonicalProfile();
  let marker = "";
  const h = make({
    bootstrap: { ok: true, profile },
    storage: {
      getLoginId: () => "u",
      getLastProfileSave: () => marker,
      getPlayerRatingSnapshot: () => null,
    },
    lookup: async () => {
      throw new Error("offline");
    },
  });
  const retained = await h.helper.read();
  marker = profileEditScope(h.user, profile.id) + "new";
  await assert.rejects(
    required(retained.refreshIfEdited?.()),
    /authentication-changed/,
  );
  assert.throws(retained.read, /authentication-changed/);
  const fresh = await h.helper.read();
  assert.equal(fresh.refreshIfEdited?.(), undefined);
  assert.equal(h.counts().preparations, 2);
});

test("a retained identity uses the original request when reconciling confirmed ratings on peek and retry", async (t) => {
  t.after(resetPlayerMetadataCaches);
  const profile = canonicalProfile({ username: "Alice", rating: 1500 });
  const h = make({ bootstrap: { ok: true, profile } });
  h.helper.start();
  const first = await h.helper.read();
  assert.deepEqual(first.read(), { ok: true, profile });
  const confirmed = { ...profile, rating: 1611, win: true };
  rememberServerRating(confirmed);
  const peek = await required(h.helper.peek(h.user));
  assert.equal(peek, first);
  assert.deepEqual(peek.read(), { ok: true, profile: confirmed });
  assert.deepEqual((await h.helper.read()).read(), {
    ok: true,
    profile: confirmed,
  });
  assert.equal(profile.rating, 1500);
  assert.deepEqual(h.counts(), { preparations: 1, reads: 0 });
  h.helper.consume(first);
  const newer = { ...profile, rating: 1590 };
  h.auth.prepareInitialIdentity = async () => ({
    user: h.user,
    bootstrap: { ok: true, profile: newer },
  });
  assert.deepEqual((await h.helper.read()).read(), {
    ok: true,
    profile: newer,
  });
});

test("fallback identity uses confirmations made after the fallback request starts", async (t) => {
  t.after(resetPlayerMetadataCaches);
  const profile = canonicalProfile({ rating: 1580 });
  const h = make({
    bootstrap: null,
    fetch: async () => ({ ok: true, profile }),
  });
  const pending = h.helper.read();
  rememberServerRating({ ...profile, rating: 1540 });
  const fallback = await pending;
  assert.deepEqual(fallback.read(), { ok: true, profile });
  const confirmed = { ...profile, rating: 1640 };
  rememberServerRating(confirmed);
  assert.deepEqual(fallback.read(), { ok: true, profile: confirmed });
  assert.deepEqual(h.counts(), { preparations: 1, reads: 1 });
});

for (const [scenario, keepSaved] of /** @type {const} */ ([
  ["concurrent write", true],
  ["unchanged storage", false],
  ["newer identity game count", false],
  ["newer identity mana", false],
  ["higher stored counters", true],
  ["different profile", false],
  ["different login", false],
])) {
  test(`startup compares the verified profile with stored ratings (${scenario})`, async (t) => {
    t.after(resetPlayerMetadataCaches);
    const profile = canonicalProfile({
      username: "Alice",
      nonce: scenario === "newer identity game count" ? 5 : 4,
      totalManaPoints: scenario === "newer identity mana" ? 9 : 8,
    });
    const latest = {
      id: scenario === "different profile" ? "other" : profile.id,
      rating: 1720,
      nonce: scenario === "higher stored counters" ? 5 : 4,
      totalManaPoints: 8,
      win: true,
      profileRevision: 5,
    };
    let saved =
      scenario === "unchanged storage" || scenario === "higher stored counters"
        ? latest
        : { ...latest, rating: 1450, profileRevision: 3 };
    const h = make({
      bootstrap: { ok: true, profile },
      storage: {
        getLoginId: () => (scenario === "different login" ? "other" : "u"),
        getPlayerRatingSnapshot: () => saved,
      },
    });
    if (!keepSaved)
      rememberServerRating({ ...latest, id: profile.id, profileRevision: 6 });
    const pending = h.helper.read();
    saved = latest;
    assert.deepEqual((await pending).read(), {
      ok: true,
      profile: keepSaved ? { ...profile, ...latest } : profile,
    });
  });
}

for (const [first, higherCounters] of /** @type {const} */ ([
  ["leaderboard", false],
  ["identity", false],
  ["leaderboard", true],
])) {
  test(`startup orders overlapping reads by request time (${first} first, ${higherCounters ? "more games" : "equal counters"})`, async (t) => {
    t.after(resetPlayerMetadataCaches);
    const profile = canonicalProfile({
      username: "Alice",
      nonce: 4,
      rating: 1500,
    });
    const stats = {
      rating: 1710,
      nonce: higherCounters ? 5 : profile.nonce,
      win: true,
      profileRevision: 6,
    };
    const ranked = { ...profile, ...stats, username: "Ranked" };
    const identity = deferred();
    /** @type {PromiseWithResolvers<Response>} */
    const release = Promise.withResolvers();
    const h = make({ bootstrap: null, fetch: () => identity.promise });
    const { profileClient } = createTestConnection({
      sessionAuth: createTestSessionAuth(h.user),
    });
    const fetch = t.mock.method(globalThis, "fetch", () => release.promise);
    if (first === "identity") {
      h.helper.start();
      await new Promise(setImmediate);
      assert.equal(h.counts().reads, 1);
    }
    const leaderboard = profileClient.getLeaderboard();
    await new Promise(setImmediate);
    assert.equal(fetch.mock.callCount(), 1);
    const pending = h.helper.read();
    await new Promise(setImmediate);
    assert.equal(h.counts().reads, 1);
    release.resolve(Response.json({ ok: true, profiles: [ranked] }));
    await leaderboard;
    identity.resolve({ ok: true, profile });
    assert.deepEqual((await pending).read(), {
      ok: true,
      profile:
        first === "identity" || higherCounters
          ? { ...profile, ...stats }
          : profile,
    });
  });
}

test("a newer own lookup refreshes retained identity presentation without replacing verified account fields", async (t) => {
  t.after(resetPlayerMetadataCaches);
  const profile = canonicalProfile({
    username: "Alice",
    emoji: 2,
    eth: "verified",
    rating: 1800,
    nonce: 8,
  });
  const h = make({ bootstrap: { ok: true, profile } });
  const pending = h.helper.read();
  const presentation = /** @type {const} */ ({
    username: "Alicia",
    emoji: 5,
    aura: "rainbow",
    cardBackgroundId: 8,
    cardSubtitleId: 4,
    profileCounter: "mp",
  });
  const lookup = captureRatingRead().publish(
    canonicalProfile({
      ...presentation,
      eth: "different",
      rating: 1600,
      nonce: 7,
    }),
  );
  h.helper.rememberOwnLookup(h.user, lookup);
  const result = await pending;
  const expected = { ok: true, profile: { ...profile, ...presentation } };
  assert.deepEqual(result.read(), expected);
  assert.deepEqual((await required(h.helper.peek(h.user))).read(), expected);
  h.helper.consume(result);
  assert.equal(profile.username, "Alice");
  assert.deepEqual((await h.helper.read()).read(), { ok: true, profile });
});

test("a newer name cannot make an earlier identity rating supersede a pending leaderboard", async (t) => {
  t.after(resetPlayerMetadataCaches);
  const profile = canonicalProfile({
    username: "Alice",
    emoji: 2,
    rating: 1800,
    nonce: 8,
  });
  const h = make({ bootstrap: { ok: true, profile } });
  const pending = h.helper.read();
  /** @type {import("../src/connection/connectionModels.ts").PlayerProfile | undefined} */
  let verified;
  const leaderboard = captureRatingRead(null, () => verified);
  const lookup = captureRatingRead().publish({
    ...profile,
    username: "Alicia",
    emoji: 5,
    rating: 1600,
    nonce: 7,
    profileRevision: 7,
  });
  h.helper.rememberOwnLookup(h.user, lookup);
  const identity = (await pending).read();
  assert.ok(identity.ok && identity.profile);
  verified = identity.profile;
  assert.equal(verified.username, "Alicia");
  assert.equal(verified.emoji, 5);
  assert.equal(verified.rating, 1800);
  assert.equal(leaderboard.predatesPresentation(verified), true);
  const ranked = leaderboard.publish({
    ...profile,
    rating: 1750,
    profileRevision: 9,
  });
  assert.equal(ranked.rating, 1750);
  assert.equal(ranked.profileRevision, 9);
  assert.equal(getServerRating(profile.id)?.profileRevision, 9);
});

test("a cosmetic refresh preserves the rating revision already seen by the identity request", async (t) => {
  t.after(resetPlayerMetadataCaches);
  const profile = canonicalProfile({
    username: "Alice",
    rating: 1800,
    nonce: 8,
  });
  const saved = {
    id: profile.id,
    rating: 1600,
    nonce: 8,
    totalManaPoints: 0,
    win: false,
    profileRevision: 7,
  };
  const h = make({
    bootstrap: { ok: true, profile },
    storage: { getLoginId: () => "u", getPlayerRatingSnapshot: () => saved },
  });
  const pending = h.helper.read();
  const lookup = captureRatingRead().publish({
    ...profile,
    ...saved,
    username: "Alicia",
  });
  h.helper.rememberOwnLookup(h.user, lookup);
  const identity = (await pending).read();
  assert.ok(identity.ok && identity.profile);
  const verified = identity.profile;
  assert.equal(verified.username, "Alicia");
  assert.equal(verified.rating, 1800);
  const repeated = captureRatingRead(saved, () => verified).publish({
    ...profile,
    ...saved,
  });
  assert.equal(repeated.rating, 1800);
});

for (const mismatch of [
  "older request",
  "other profile",
  "other session",
  "no verified profile",
]) {
  test(`startup ignores an ineligible own lookup (${mismatch})`, async (t) => {
    t.after(resetPlayerMetadataCaches);
    const profile =
      mismatch === "no verified profile"
        ? null
        : canonicalProfile({ username: "Verified" });
    const h = make({ bootstrap: { ok: true, profile } });
    const older = captureRatingRead();
    const pending = h.helper.read();
    const read = mismatch === "older request" ? older : captureRatingRead();
    const lookup = read.reconcile(
      canonicalProfile({
        username: "Ignored",
        id: mismatch === "other profile" ? "other" : "profile",
      }),
    ).value;
    h.helper.rememberOwnLookup(
      mismatch === "other session"
        ? { ...h.user, generation: "different" }
        : h.user,
      lookup,
    );
    assert.deepEqual((await pending).read(), { ok: true, profile });
  });
}

test("a leaderboard received during startup takes precedence even without a storage write", async (t) => {
  t.after(resetPlayerMetadataCaches);
  const profile = canonicalProfile({ username: "Alice", rating: 1500 });
  const h = make({ bootstrap: { ok: true, profile } });
  const pending = h.helper.read();
  const ranked = {
    ...profile,
    username: "Ranked",
    rating: 1710,
    profileRevision: 6,
  };
  rememberServerRating(ranked);
  assert.deepEqual((await pending).read(), {
    ok: true,
    profile: { ...profile, rating: 1710, profileRevision: 6 },
  });
});

for (const scenario of [
  "newer server",
  "older server",
  "fewer games",
  "less mana",
  "different server profile",
]) {
  test(`startup reconciles a concurrent stored rating with the leaderboard (${scenario})`, async (t) => {
    t.after(resetPlayerMetadataCaches);
    const profile = canonicalProfile({
      username: "Alice",
      emoji: 7,
      aura: "rainbow",
      nonce: 4,
      totalManaPoints: 8,
    });
    const saved = {
      id: profile.id,
      rating: 1610,
      nonce: 4,
      totalManaPoints: 8,
      win: false,
      profileRevision: 5,
    };
    const ranked = {
      id: scenario === "different server profile" ? "other" : profile.id,
      rating: 1777,
      nonce: scenario === "fewer games" ? 3 : 4,
      totalManaPoints: scenario === "less mana" ? 7 : 8,
      win: true,
      profileRevision: scenario === "older server" ? 4 : 6,
    };
    let current = { ...saved, rating: 1440, profileRevision: 3 };
    const h = make({
      bootstrap: { ok: true, profile },
      storage: {
        getLoginId: () => "u",
        getPlayerRatingSnapshot: () => current,
      },
    });
    const pending = h.helper.read();
    current = saved;
    rememberServerRating({
      ...canonicalProfile({ username: "Ranked" }),
      ...ranked,
    });
    const expected = scenario === "newer server" ? ranked : saved;
    assert.deepEqual((await pending).read(), {
      ok: true,
      profile: { ...profile, ...expected },
    });
  });
}

test("a fallback identity compares the snapshot from the start of its own request", async () => {
  const profile = canonicalProfile({ username: "Alice", rating: 1590 });
  let saved = {
    id: profile.id,
    rating: 1450,
    nonce: profile.nonce,
    totalManaPoints: profile.totalManaPoints,
    win: false,
    profileRevision: 3,
  };
  const h = make({
    bootstrap: null,
    fetch: async () => ({ ok: true, profile }),
    storage: {
      getLoginId: () => "u",
      getPlayerRatingSnapshot: () => saved,
    },
  });
  const pending = h.helper.read();
  saved = { ...saved, rating: 1720, profileRevision: 4 };
  const identity = await pending;
  assert.deepEqual(identity.read(), { ok: true, profile });
  saved = { ...saved, rating: 1600, profileRevision: 5 };
  assert.deepEqual(identity.read(), {
    ok: true,
    profile: { ...profile, ...saved },
  });
});

test("missing and unavailable seeds use read-only identity fallback", async () => {
  for (const bootstrap of /** @type {const} */ ([
    null,
    { ok: false, status: 503 },
  ])) {
    const h = make({ bootstrap });
    assert.deepEqual((await h.helper.read()).read(), {
      ok: true,
      profile: null,
    });
    assert.equal(h.counts().reads, 1);
  }
});

test("409 remains explicit and a failed fallback is evicted for retry", async () => {
  const repair = make({ bootstrap: { ok: false, status: 409 } });
  assert.deepEqual((await repair.helper.read()).read(), {
    ok: false,
    status: 409,
  });
  assert.equal(repair.counts().reads, 0);
  const getRepair = make({
    bootstrap: null,
    fetch: async () => {
      throw new AuthApiError("failed-precondition", "profile-repair-required");
    },
  });
  const repairedIdentity = (await getRepair.helper.read()).read();
  assert.ok(!repairedIdentity.ok);
  assert.equal(repairedIdentity.status, 409);
  let fail = true;
  const h = make({
    bootstrap: null,
    fetch: async () => {
      if (fail) throw new AuthApiError("unavailable", "offline");
      return { ok: true, profile: null };
    },
  });
  await assert.rejects(h.helper.read(), { code: "unavailable" });
  fail = false;
  assert.equal((await h.helper.read()).read().ok, true);
  assert.equal(h.counts().reads, 2);
});

test("mutation invalidation and same-uid replacement fence retained and in-flight results", async () => {
  const pending = deferred();
  const h = make({ bootstrap: null, fetch: () => pending.promise });
  const stale = h.helper.read();
  await new Promise(setImmediate);
  h.helper.invalidate();
  required(pending.resolve)({ ok: true, profile: null });
  await assert.rejects(stale, /authentication-changed/);
  const result = await h.helper.read();
  h.auth.currentUser = { ...h.user, generation: "new-generation" };
  assert.throws(() => result.read(), /authentication-changed/);
  const replacement = await h.helper.read();
  assert.equal(replacement.user, h.auth.currentUser);
  h.auth.currentUser = null;
  assert.throws(() => replacement.read(), /authentication-changed/);
});

test("repair is shared and refreshes authoritative identity even after the original consumer disappears", async () => {
  const h = make({ bootstrap: { ok: false, status: 409 } });
  const source = await h.helper.read();
  /** @type {PromiseWithResolvers<void>} */
  const gate = deferred();
  let repairs = 0;
  const repair = () => {
    repairs++;
    return gate.promise;
  };
  const first = h.helper.repair(source, repair);
  assert.equal(first, h.helper.repair(source, repair));
  h.auth.prepareInitialIdentity = async () => ({
    user: h.user,
    bootstrap: undefined,
  });
  required(gate.resolve)();
  const repaired = await first;
  assert.equal(repairs, 1);
  assert.deepEqual(repaired.read(), { ok: true, profile: null });
  assert.equal(await h.helper.read(), repaired);
  assert.equal(await h.helper.repair(source, repair), repaired);
  assert.equal(repairs, 1);
  assert.throws(() => source.read(), /authentication-changed/);
});

test("failed repairs can retry while logout or mutation fences a late successful repair", async () => {
  const h = make({ bootstrap: { ok: false, status: 409 } });
  const source = await h.helper.read();
  await assert.rejects(
    h.helper.repair(source, async () => {
      throw new Error("offline");
    }),
    /offline/,
  );
  /** @type {PromiseWithResolvers<void>} */
  const gate = deferred();
  const pending = h.helper.repair(source, () => gate.promise);
  h.helper.invalidate();
  required(gate.resolve)();
  await assert.rejects(pending, /authentication-changed/);
});

test("peeking never starts a read and only exposes a matching existing startup owner", async () => {
  const h = make();
  assert.equal(h.helper.peek(h.user), null);
  assert.equal(h.counts().preparations, 0);
  const pending = h.helper.read();
  assert.equal(h.helper.peek(h.user), pending);
  assert.equal(h.helper.peek({ ...h.user }), null);
  const result = await pending;
  h.helper.consume(result);
  assert.equal(h.helper.peek(h.user), null);
});

test("standalone identity GET keeps the four-megabyte profile response bound", async () => {
  const { getIdentityViaApi } = await import("../src/services/authApi.ts");
  const originalFetch = globalThis.fetch;
  let canceled = false;
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "https://api.mons.link/auth/identity");
    assert.equal(required(options).method, "GET");
    assert.equal(
      new Headers(required(options).headers).get("Authorization"),
      "Bearer token",
    );
    return new Response(
      new ReadableStream({
        cancel() {
          canceled = true;
        },
      }),
      { headers: { "Content-Length": String(4 * 1024 * 1024 + 1) } },
    );
  };
  try {
    await assert.rejects(
      getIdentityViaApi(async () => "token"),
      { code: "unavailable" },
    );
    assert.equal(canceled, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("applied-startup eligibility is exact-user scoped and cleared by mutation invalidation", async () => {
  const h = make({
    bootstrap: { ok: true, profile: canonicalProfile({ id: "profile" }) },
  });
  assert.equal(h.helper.wasConsumed(h.user), false);
  h.helper.consume(await h.helper.read());
  assert.equal(h.helper.wasConsumed(h.user), true);
  assert.equal(h.helper.wasConsumed({ ...h.user }), false);
  h.helper.invalidate();
  assert.equal(h.helper.wasConsumed(h.user), false);
});
