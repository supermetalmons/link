import assert from "node:assert/strict";
import test from "node:test";
import { getDefaultMonsSelection } from "@mons/shared/appearance";
import { profileCustomizationValue } from "@mons/shared/profiles";
import { canonicalProfile, required } from "./fixtures/canonicalData.mjs";
import { preserveGlobals } from "./support/browserGlobals.mjs";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";

registerTypeScriptTestHooks();
const { ownProfileStore: store, subscribeOwnProfilePresentation } =
  await import("../src/connection/ownProfileStore.ts");
const { openProfileTabs } = await import("../src/connection/ownProfileTabs.ts");
const { captureRatingRead } = await import("../src/utils/playerRatings.ts");

const user = {
  uid: "owner",
  sessionId: "session",
  generation: "generation",
  getIdToken: async () => "fixture",
};
const profile = canonicalProfile({ username: "Alice", cardBackgroundId: 7 });
const snapshot = () => required(store.get(profile.id));
const settle = () => new Promise(setImmediate);
const background = /** @type {const} */ ({
  field: "cardBackgroundId",
  value: 8,
});
const subtitle = /** @type {const} */ ({ field: "cardSubtitleId", value: 2 });
const first = { ...profile, profileRevision: 1 };
const { presentationRevision } = await import("../src/utils/playerRatings.ts");
const { applicationStorageKey, profileEditScope } =
  await import("../src/session/applicationDataStorage.ts");
const scope = profileEditScope(user, profile.id);

const original = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");

test.beforeEach(() => {
  /** @type {Record<string,string>} */
  const data = {};
  Object.defineProperties(data, {
    getItem: { value: (/** @type {string} */ key) => data[key] ?? null },
    setItem: {
      value: (/** @type {string} */ key, /** @type {string} */ value) => {
        data[key] = value;
      },
      configurable: true,
      writable: true,
    },
    removeItem: {
      value: (/** @type {string} */ key) => {
        delete data[key];
      },
    },
  });
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: data,
  });
  store.verify(user, captureRatingRead().reconcile({ ...profile }).value);
});
test.afterEach(() => {
  if (original) Object.defineProperty(globalThis, "sessionStorage", original);
  else Reflect.deleteProperty(globalThis, "sessionStorage");
  store.reset();
});

/** @param {import("node:test").TestContext} t
 * @param {Partial<Parameters<typeof openProfileTabs>[2]>} [options] */
function editor(t, options = {}) {
  const notify = t.mock.fn();
  const refresh = t.mock.fn(async () => {
    store.acceptLookup(user, captureRatingRead().reconcile({ ...first }).value);
    return first;
  });
  const tabs = openProfileTabs(user, profile.id, {
    refresh,
    persist: async () => assert.fail("unexpected recovery"),
    marker: { setLastProfileSave: notify },
    ...options,
  });
  t.after(tabs.close);
  return { ...tabs, notify, refresh };
}

test("equivalent lookups retain a stable owner snapshot even as rating data changes", (t) => {
  const notified = t.mock.fn();
  t.after(subscribeOwnProfilePresentation(notified));
  const first = snapshot();
  const lookup = captureRatingRead().reconcile({
    ...profile,
    cardStickers: {},
    rating: 1900,
  }).value;
  const board = store.acceptLookup(user, lookup);
  assert.equal(board.rating, 1900);
  assert.equal(snapshot(), first);
  assert.equal(notified.mock.callCount(), 0);
  store.apply({ edit: background, token: "edit", status: "pending" });
  store.apply({ edit: background, token: "edit", status: "saved" });
  assert.equal(notified.mock.callCount(), 1);
  assert.equal(first.cardBackgroundId, 7);
  assert.equal(snapshot().cardBackgroundId, 8);
});

test("an earlier identity can refresh account data without reversing accepted cosmetics or pending selections", () => {
  const auth = captureRatingRead();
  const read = captureRatingRead().reconcile({
    ...profile,
    emoji: 0,
    username: "Alicia",
  }).value;
  store.acceptLookup(user, read);
  const identity = auth.reconcile({
    ...profile,
    eth: "linked",
    rating: 1700,
  }).value;
  store.apply({ edit: background, token: "edit", status: "pending" });
  const { visible } = store.previewIdentity(user, identity);
  assert.deepEqual(
    [visible.username, visible.emoji, visible.cardBackgroundId],
    ["Alicia", 0, 8],
  );
  store.verify(user, identity);
  assert.equal(store.profileFor(user)?.eth, "linked");
  assert.equal(store.profileFor(user)?.rating, 1700);
  assert.equal(snapshot().cardBackgroundId, 8);
  store.apply({ edit: background, token: "edit", status: "failed" });
  assert.equal(snapshot().cardBackgroundId, 7);
  assert.equal(snapshot().emoji, 0);
});

test("verification caches only committed selections while the editor keeps its preview", () => {
  store.apply({ edit: background, token: "a", status: "pending" });
  const { cached, visible } = store.previewIdentity(user, first);
  assert.equal(cached.cardBackgroundId, 7);
  assert.equal(visible.cardBackgroundId, 8);
});

test("versioned identity and edits order by revision even after a value changes back", () => {
  store.verify(user, first);
  const rename = /** @type {const} */ ({ field: "username", value: "Alicia" });
  store.apply({
    edit: rename,
    token: "name",
    status: "saved",
    profileRevision: 3,
  });
  store.verify(user, { ...profile, profileRevision: 2 });
  assert.equal(snapshot().username, "Alicia");
  store.verify(user, { ...profile, profileRevision: 4 });
  store.apply({
    edit: rename,
    token: "name",
    status: "saved",
    profileRevision: 3,
  });
  assert.equal(snapshot().username, "Alice");
  assert.equal(presentationRevision(required(store.confirmedFor(user))), 4);
});

test("a full lookup repairs a skipped revision after a rename refresh failed", async (t) => {
  store.verify(user, first);
  const refresh = t.mock.fn(async () => {
    throw new Error("offline");
  });
  const { save } = editor(t, { refresh });
  await save({ field: "username", value: "Ava" }, async () => ({
    ok: true,
    profileRevision: 3,
  }));
  assert.equal(refresh.mock.callCount(), 1);
  assert.equal(snapshot().username, "Ava");
  store.acceptLookup(user, {
    ...profile,
    username: "Ava",
    cardBackgroundId: 8,
    profileRevision: 3,
  });
  assert.equal(snapshot().cardBackgroundId, 8);
});

test("a rating overlay cannot give an older sticker map the rating's newer revision", () => {
  const edit = /** @type {const} */ ({
    field: "cardStickers",
    slot: "mana",
    value: { mana: "blue-mana" },
  });
  const lookup = captureRatingRead().reconcile(
    { ...profile, profileRevision: 3 },
    {
      id: profile.id,
      nonce: 8,
      rating: 1800,
      totalManaPoints: 0,
      win: true,
      profileRevision: 12,
    },
  ).value;
  assert.equal(lookup.profileRevision, 12);
  store.acceptLookup(user, lookup);
  store.apply({
    edit,
    token: "mana",
    status: "saved",
    applied: { field: edit.field, value: edit.value },
    profileRevision: 4,
  });
  assert.deepEqual(snapshot().cardStickers, edit.value);
  const stale = captureRatingRead().reconcile({
    ...profile,
    profileRevision: 3,
  }).value;
  assert.deepEqual(store.acceptLookup(user, stale).cardStickers, edit.value);
});

test("a verified rating cannot erase the revision protecting newer sticker selections", () => {
  const owner = captureRatingRead().reconcile({ ...profile, nonce: 8 }).value;
  store.verify(user, owner);
  const edit = /** @type {const} */ ({
    field: "cardStickers",
    slot: "mana",
    value: { mana: "blue-mana" },
  });
  const newer = {
    ...edit.value,
    "bottom-left": /** @type {const} */ ("heart"),
  };
  const lookup = captureRatingRead(null, () => owner).reconcile({
    ...profile,
    cardStickers: newer,
    profileRevision: 5,
  }).value;
  assert.equal(lookup.profileRevision, undefined);
  store.acceptLookup(user, lookup);
  store.apply({
    edit,
    token: "mana",
    status: "saved",
    applied: { field: edit.field, value: edit.value },
    profileRevision: 4,
  });
  assert.deepEqual(snapshot().cardStickers, newer);
});

test("rapid edits coalesce and only the acknowledged field advances its queued guard", async (t) => {
  store.verify(user, first);
  const { save, refresh, notify } = editor(t);
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const updated = {
    ...first,
    username: "Alicia",
    cardBackgroundId: background.value,
    profileRevision: 3,
  };
  const firstSave = save(background, async (base, revision) => {
    started.resolve([base, revision]);
    await gate.promise;
    return {
      ok: true,
      applied: background,
      profileRevision: 3,
      profile: updated,
    };
  });
  assert.deepEqual(await started.promise, [7, 1]);
  const middle = save({ ...background, value: 9 }, async () =>
    assert.fail("sent superseded edit"),
  );
  const later = /** @type {const} */ ({ ...background, value: 10 });
  const submit = t.mock.fn(async () => {
    assert.equal(snapshot().username, "Alicia");
    assert.equal(snapshot().cardBackgroundId, 10);
    assert.equal(snapshot().cardSubtitleId, 2);
    return { ok: true, applied: later, profileRevision: 4 };
  });
  const latest = save(later, submit);
  const another = t.mock.fn(async () => ({
    ok: true,
    applied: subtitle,
    profileRevision: 5,
    profile: {
      ...updated,
      cardBackgroundId: later.value,
      cardSubtitleId: subtitle.value,
      profileRevision: 5,
    },
  }));
  const sub = save(subtitle, another);
  await assert.rejects(middle, /superseded/);
  assert.equal(snapshot().cardBackgroundId, 10);
  assert.equal(snapshot().cardSubtitleId, 2);
  assert.equal(store.confirmedFor(user)?.cardBackgroundId, 7);
  assert.equal(another.mock.callCount(), 0);
  gate.resolve(undefined);
  await Promise.all([firstSave, latest, sub]);
  assert.deepEqual(submit.mock.calls[0]?.arguments, [8, 3]);
  assert.deepEqual(another.mock.calls[0]?.arguments, [0, 1]);
  assert.equal(presentationRevision(required(store.confirmedFor(user))), 5);
  assert.equal(notify.mock.callCount(), 3);
  assert.equal(refresh.mock.callCount(), 0);
  assert.deepEqual(Object.keys(sessionStorage), []);
});

test("a missing identity revision gets one lookup and a failed edit rolls back independently", async (t) => {
  const { save, refresh, notify } = editor(t);
  const rejected = save(background, async () => {
    throw new Error("service rejected");
  });
  const counter = /** @type {const} */ ({
    field: "profileCounter",
    value: "mp",
  });
  const second = save(counter, async (base, revision) => {
    assert.equal(base, "gp");
    assert.equal(revision, 1);
    return { ok: true, applied: counter, profileRevision: 2 };
  });
  await Promise.all([assert.rejects(rejected, /rejected/), second]);
  assert.equal(refresh.mock.callCount(), 1);
  assert.equal(notify.mock.callCount(), 1);
  assert.equal(snapshot().cardBackgroundId, 7);
  assert.equal(snapshot().profileCounter, "mp");
});

for (const [message, code, reads] of /** @type {const} */ ([
  ["profile-customization-service-unavailable", "unavailable", 0],
  ["profile-customization-not-owned", "permission-denied", 0],
  ["timeout", "unavailable", 1],
  ["profile-customization-stale", "aborted", 1],
])) {
  test(`a rejected or uncertain save never overwrites a remote choice (${message})`, async (t) => {
    store.verify(user, first);
    const remote = {
      ...profile,
      cardBackgroundId: /** @type {const} */ (10),
      profileRevision: 2,
    };
    const refresh = t.mock.fn(async () => {
      store.acceptLookup(user, remote);
      return remote;
    });
    const { save, notify } = editor(t, { refresh });
    const write = t.mock.fn(async () => {
      throw Object.assign(new Error(message), { code });
    });
    await assert.rejects(save(background, write));
    assert.equal(write.mock.callCount(), 1);
    assert.equal(refresh.mock.callCount(), reads);
    assert.equal(notify.mock.callCount(), 0);
    assert.equal(snapshot().cardBackgroundId, reads ? 10 : 7);
    assert.deepEqual(Object.keys(sessionStorage), []);
  });
}

const defaults = getDefaultMonsSelection(profile.id);
const demon = /** @type {const} */ ({
  field: "profileMons",
  slot: "demon",
  value: { ...defaults, demon: defaults.demon ? 0 : 1 },
});
for (const [edit, base, profileRevision] of /** @type {const} */ ([
  [background, 7, 2],
  [background, 7, 4],
  [demon, defaults.demon, 4],
])) {
  test(`a conflict refreshes once without retrying a matching ${edit.field} at revision ${profileRevision}`, async (t) => {
    store.verify(user, first);
    const restored = {
      ...first,
      username: "Alicia",
      profileRevision,
      profileMons: defaults,
    };
    const refresh = t.mock.fn(async () => {
      store.acceptLookup(user, restored);
      return restored;
    });
    const { save, notify } = editor(t, { refresh });
    const write = t.mock.fn(async () => {
      throw new Error("profile-customization-conflict");
    });
    await assert.rejects(save(edit, write), /conflict/);
    assert.deepEqual(
      write.mock.calls.map((call) => call.arguments),
      [[base, 1]],
    );
    assert.equal(refresh.mock.callCount(), 1);
    assert.equal(notify.mock.callCount(), 0);
    assert.equal(snapshot().username, "Alicia");
    assert.equal(profileCustomizationValue(snapshot(), edit), base);
  });
}

test("a background queued behind a subtitle conflict cannot overwrite a remote Undo", async (t) => {
  store.verify(user, first);
  const restored = /** @type {const} */ ({
    ...first,
    cardSubtitleId: 3,
    profileRevision: 4,
  });
  const refresh = t.mock.fn(async () => {
    store.acceptLookup(user, restored);
    return restored;
  });
  const { save } = editor(t, { refresh });
  const pending = save(subtitle, async () => {
    throw new Error("profile-customization-stale");
  });
  const write = t.mock.fn(async () => {
    throw new Error("profile-customization-conflict");
  });
  const queued = save(background, write);
  await Promise.all([
    assert.rejects(pending, /stale/),
    assert.rejects(queued, /conflict/),
  ]);
  assert.deepEqual(
    write.mock.calls.map((call) => call.arguments),
    [[7, 1]],
  );
  assert.equal(refresh.mock.callCount(), 2);
  assert.equal(snapshot().cardSubtitleId, 3);
  assert.equal(snapshot().cardBackgroundId, 7);
  assert.deepEqual(Object.keys(sessionStorage), []);
});

for (const [outcome, revision, restoredId, guards] of /** @type {const} */ ([
  ["acknowledgement", 3, 7, []],
  ["conflict", 3, 7, [[7, 1]]],
  ["acknowledgement", 4, 8, [[8, 2]]],
])) {
  test(`a delayed ${outcome} cannot overwrite an Undo to background ${restoredId} with a queued edit`, async (t) => {
    store.verify(user, first);
    const restored = {
      ...first,
      profileRevision: revision,
      cardBackgroundId: restoredId,
    };
    const refresh = t.mock.fn(async () => {
      store.acceptLookup(user, restored);
      return restored;
    });
    const { save } = editor(t, { refresh });
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const pending = save(background, async (base, revision) => {
      started.resolve([base, revision]);
      await release.promise;
      if (outcome === "conflict")
        throw new Error("profile-customization-conflict");
      return { ok: true, applied: background, profileRevision: 2 };
    });
    assert.deepEqual(await started.promise, [7, 1]);
    const write = t.mock.fn(async () => {
      throw new Error("profile-customization-conflict");
    });
    const queued = save({ ...background, value: 9 }, write);
    store.acceptLookup(user, restored);
    release.resolve(undefined);
    await Promise.all([
      outcome === "conflict" ? assert.rejects(pending, /conflict/) : pending,
      assert.rejects(queued, guards.length ? /conflict/ : /superseded/),
    ]);
    assert.deepEqual(
      write.mock.calls.map((call) => call.arguments),
      guards,
    );
    assert.equal(
      refresh.mock.callCount(),
      guards.length + Number(outcome === "conflict"),
    );
    assert.equal(snapshot().cardBackgroundId, restoredId);
    assert.deepEqual(Object.keys(sessionStorage), []);
  });
}

test("Undo cannot overwrite a remote background hidden behind a pending preview", async (t) => {
  store.verify(user, first);
  const remote = /** @type {const} */ ({
    ...first,
    cardBackgroundId: 10,
    profileRevision: 2,
  });
  const refresh = t.mock.fn(async () => {
    store.acceptLookup(user, remote);
    return remote;
  });
  const { save } = editor(t, { refresh });
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const pending = save(background, async (base, revision) => {
    started.resolve([base, revision]);
    await release.promise;
    throw new Error("profile-customization-stale");
  });
  assert.deepEqual(await started.promise, [7, 1]);
  store.acceptLookup(user, remote);
  assert.equal(store.confirmedFor(user)?.cardBackgroundId, 10);
  assert.equal(snapshot().cardBackgroundId, 8);
  const write = t.mock.fn(async () => ({ ok: true }));
  const undo = save({ ...background, value: 7 }, write);
  release.resolve(undefined);
  await Promise.all([
    assert.rejects(pending, /stale/),
    assert.rejects(undo, /superseded/),
  ]);
  assert.equal(refresh.mock.callCount(), 1);
  assert.equal(write.mock.callCount(), 0);
  assert.equal(snapshot().cardBackgroundId, 10);
  assert.deepEqual(Object.keys(sessionStorage), []);
});

test("a delayed peer save refreshes the profile after a local acknowledgement replaces its marker", async (t) => {
  store.verify(user, first);
  const events = new EventTarget();
  preserveGlobals(t, ["addEventListener"]);
  Object.assign(globalThis, {
    addEventListener: events.addEventListener.bind(events),
  });
  const token = crypto.randomUUID();
  const peer = scope + token;
  let latest = "";
  const { save, refresh } = editor(t, {
    marker: {
      setLastProfileSave: (value) => {
        latest = value;
      },
    },
  });
  await save(background, async () => {
    latest = peer;
    return { ok: true, applied: background, profileRevision: 2 };
  });
  assert.notEqual(latest, peer);
  const key = applicationStorageKey("lastProfileSave");
  const deliver = (/** @type {string} */ newValue) =>
    events.dispatchEvent(
      Object.assign(new Event("storage"), { key, newValue }),
    );
  deliver("not-json");
  deliver(JSON.stringify(profileEditScope(user, "other") + token));
  assert.equal(refresh.mock.callCount(), 0);
  deliver(JSON.stringify(peer));
  assert.equal(refresh.mock.callCount(), 1);
});

test("a lookup confirming a sent edit before recovery starts still notifies peers", async (t) => {
  store.verify(user, first);
  sessionStorage.setItem(
    scope + background.field,
    JSON.stringify({
      edit: { ...background, value: 9 },
      base: 7,
      sent: { revision: 1, target: 8 },
    }),
  );
  const persist = t.mock.fn(async () => ({ ok: /** @type {const} */ (true) }));
  const { notify } = editor(t, { persist });
  store.acceptLookup(user, {
    ...first,
    cardBackgroundId: 8,
    profileRevision: 2,
  });
  await settle();
  assert.equal(persist.mock.callCount(), 0);
  assert.equal(notify.mock.callCount(), 1);
  assert.equal(snapshot().cardBackgroundId, 8);
  assert.deepEqual(Object.keys(sessionStorage), []);
});

test("an inferred save cannot authorize a queued change to the same field", async (t) => {
  store.verify(user, first);
  const confirmed = {
    ...first,
    cardBackgroundId: background.value,
    profileRevision: 2,
  };
  const refresh = t.mock.fn(async () => {
    store.acceptLookup(user, confirmed);
    return confirmed;
  });
  const { save, notify } = editor(t, { refresh });
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const pending = save(background, async () => {
    started.resolve(undefined);
    await reply.promise;
    throw Object.assign(new Error("timeout"), { code: "unavailable" });
  });
  await started.promise;
  const write = t.mock.fn(async () =>
    assert.fail("sent unconfirmed follow-up"),
  );
  const queued = save({ ...background, value: 9 }, write);
  reply.resolve(undefined);
  await Promise.all([pending, assert.rejects(queued, /superseded/)]);
  assert.equal(write.mock.callCount(), 0);
  assert.equal(refresh.mock.callCount(), 1);
  assert.equal(notify.mock.callCount(), 1);
  assert.equal(snapshot().cardBackgroundId, 8);
  assert.deepEqual(Object.keys(sessionStorage), []);
});

test("a lost slot acknowledgement uses the full confirmed selection without writing again", async (t) => {
  store.verify(user, { ...first, cardStickers: { mana: "blue-mana" } });
  const latest = /** @type {const} */ ({
    ...profile,
    cardStickers: { "bottom-left": "rock" },
    profileRevision: 2,
  });
  const { save, notify } = editor(t, {
    refresh: async () => {
      store.acceptLookup(user, latest);
      return latest;
    },
  });
  const write = t.mock.fn(async () => {
    throw Object.assign(new Error("timeout"), { code: "unavailable" });
  });
  await save({ field: "cardStickers", slot: "mana", value: {} }, write);
  assert.deepEqual(snapshot().cardStickers, latest.cardStickers);
  assert.equal(write.mock.callCount(), 1);
  assert.equal(notify.mock.callCount(), 1);
});

test("closing fences late results and resumes only the matching session with the original guard", async (t) => {
  store.verify(user, first);
  const tabs = editor(t);
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const saved = /** @type {const} */ ({
    ok: true,
    applied: background,
    profileRevision: 2,
  });
  const saving = tabs.save(background, async () => {
    started.resolve(undefined);
    await gate.promise;
    return saved;
  });
  await started.promise;
  tabs.close();
  gate.resolve(undefined);
  await assert.rejects(saving, /authentication-changed/);
  assert.equal(tabs.notify.mock.callCount(), 0);
  assert.deepEqual(Object.keys(sessionStorage), [scope + background.field]);
  const other = { ...user, generation: "next" };
  store.verify(other, first);
  const persist = t.mock.fn(async () => saved);
  const otherTab = openProfileTabs(other, profile.id, {
    persist,
    refresh: async () => first,
    marker: { setLastProfileSave: () => {} },
  });
  await settle();
  assert.equal(persist.mock.callCount(), 0);
  otherTab.close();
  store.verify(user, first);
  editor(t, { persist });
  await settle();
  assert.deepEqual(
    persist.mock.calls.map((c) => c.arguments),
    [
      [
        {
          ...background,
          ifCurrent: 7,
          ifProfileRevision: 1,
          ifProfileId: profile.id,
        },
      ],
    ],
  );
  assert.deepEqual(Object.keys(sessionStorage), []);
});

for (const outcome of ["applied", "conflict", "external"]) {
  test(`an independent replay retains its original guard after a background change (${outcome})`, async (t) => {
    store.verify(user, first);
    for (const edit of [background, subtitle])
      sessionStorage.setItem(
        scope + edit.field,
        JSON.stringify({ edit, base: first[edit.field], revision: 1 }),
      );
    const latest = /** @type {const} */ ({
      ...first,
      cardBackgroundId: outcome === "conflict" ? 7 : 8,
      profileRevision: outcome === "conflict" ? 3 : 2,
    });
    const refresh = t.mock.fn(async () => {
      store.acceptLookup(user, latest);
      return latest;
    });
    const updated = {
      ...latest,
      cardSubtitleId: subtitle.value,
      profileRevision: latest.profileRevision + 1,
    };
    const persist = t.mock.fn(
      async (
        /** @type {import("@mons/shared/profiles").ProfileCustomizationUpdateRequest} */ edit,
      ) => {
        if (edit.field === background.field) {
          if (outcome === "conflict")
            throw new Error("profile-customization-conflict");
          return {
            ok: /** @type {const} */ (true),
            applied: background,
            profileRevision: 2,
          };
        }
        return {
          ok: /** @type {const} */ (true),
          applied: subtitle,
          profileRevision: updated.profileRevision,
          profile: updated,
        };
      },
    );
    editor(t, { persist, refresh });
    if (outcome === "external") store.acceptLookup(user, latest);
    await settle();
    const guard = { ifProfileId: profile.id, ifProfileRevision: 1 };
    assert.deepEqual(
      persist.mock.calls.map((call) => call.arguments),
      [
        [{ ...background, ifCurrent: 7, ...guard }],
        [{ ...subtitle, ifCurrent: 0, ...guard }],
      ].slice(outcome === "external" ? 1 : 0),
    );
    assert.equal(refresh.mock.callCount(), outcome === "conflict" ? 1 : 0);
    assert.equal(snapshot().cardBackgroundId, latest.cardBackgroundId);
    assert.equal(snapshot().cardSubtitleId, subtitle.value);
    assert.deepEqual(Object.keys(sessionStorage), []);
  });
}

test("recovery ignores malformed records and never writes over a changed field", async (t) => {
  store.verify(user, { ...first, cardBackgroundId: 10 });
  sessionStorage.setItem(scope + "bad", "not-json");
  sessionStorage.setItem(
    scope + subtitle.field,
    JSON.stringify({
      edit: subtitle,
      base: 0,
      sent: { revision: 1, target: "invalid" },
    }),
  );
  sessionStorage.setItem(
    scope + background.field,
    JSON.stringify({ edit: background, base: 7 }),
  );
  const persist = t.mock.fn(async () => ({ ok: /** @type {const} */ (true) }));
  editor(t, { persist });
  await settle();
  assert.equal(persist.mock.callCount(), 0);
  assert.deepEqual(Object.keys(sessionStorage), []);
});
test("quota failure cannot prevent a live save", async (t) => {
  store.verify(user, first);
  t.mock.method(sessionStorage, "setItem", () => {
    throw new DOMException("Full", "QuotaExceededError");
  });
  const { save } = editor(t);
  await save(background, async () => ({
    ok: true,
    applied: background,
    profileRevision: 2,
  }));
  assert.equal(snapshot().cardBackgroundId, 8);
  assert.deepEqual(Object.keys(sessionStorage), []);
});
