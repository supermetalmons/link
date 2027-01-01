import {
  required,
  canonicalEvent,
  canonicalParticipant,
} from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import {
  activateTestMatch,
  createTestConnection,
  createTestSessionAuth,
  createTestSessionUser,
} from "./fixtures/connection.mjs";
import test from "node:test";
import { isAutoInviteId } from "@mons/shared/ids";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";

registerTypeScriptTestHooks();
const { createEventProfileLookup, eventProfileQuery } =
  await import("../src/ui/event/eventProfileIds.ts");
const { getEventParticipant } = await import("../src/ui/event/eventState.ts");
const { ProfileApiError } = await import("../src/services/profileApi.ts");
const unresolvableBatch = () =>
  new ProfileApiError("unavailable", "profile-id-batch-unresolvable");

test("separate connections resolve event participants with their own profile clients", async () => {
  const create = (/** @type {string} */ id) => {
    const sessionAuth = createTestSessionAuth(createTestSessionUser(id));
    const { profileClient } = createTestConnection({ sessionAuth });
    profileClient["dependencies"].api.resolveProfileIdsViaApi = async (
      ids,
      token,
    ) => {
      assert.deepEqual(ids, ["retired-profile", "missing-profile"]);
      token.assertCurrentUser?.();
      return [id, null];
    };
    return profileClient;
  };
  const first = create("first");
  const second = create("second");
  const ids = [" retired-profile ", "missing-profile", "retired-profile"];
  assert.deepEqual(
    await Promise.all([
      first.resolveProfileIds(ids),
      second.resolveProfileIds(ids),
    ]),
    [
      ["first", null, "first"],
      ["second", null, "second"],
    ],
  );
});

/** @param {Parameters<typeof canonicalParticipant>[0]} fields */
const activeParticipant = (fields) => ({
  ...canonicalParticipant(fields),
  state: /** @type {const} */ ("active"),
  eliminatedRoundIndex: null,
  eliminatedByProfileId: null,
});

const mergedEvent = () =>
  canonicalEvent({
    eventId: "event-1",
    createdByProfileId: "creator-profile",
    participants: {
      "retired-profile": {
        profileId: "retired-profile",
        loginUid: "original-login",
      },
    },
  });

/** @param {ReturnType<typeof mergedEvent>} event */
function eventProfileIdsHarness(
  event,
  profileId = "canonical-profile",
  loginUid = "alternate-login",
) {
  const modal = {
    eventId: event.eventId,
    isOpen: true,
    lastCloseReason: null,
    isPendingCreate: false,
    pendingCreateError: null,
  };
  const query = (value = event) =>
    eventProfileQuery(value, profileId, loginUid, modal);
  let refreshes = 0;
  /** @type {Map<number, {callback: () => void, at: number}>} */
  const timers = new Map();
  let clock = 0;
  let nextTimerId = 0;
  /** @type {{ids: string[], resolve: (value: (string | null)[]) => void, reject: (reason: unknown) => void}[]} */
  const calls = [];
  const lookup = createEventProfileLookup(query().key, modal, {
    schedule: (callback, delay) => {
      const id = ++nextTimerId;
      timers.set(id, { callback, at: clock + delay });
      return id;
    },
    cancel: (id) => timers.delete(id),
    refresh: () => refreshes++,
    resolveProfileIds: (ids) =>
      new Promise((resolve, reject) => {
        calls.push({ ids, resolve, reject });
      }),
  });
  return {
    calls,
    timers,
    refreshes: () => refreshes,
    update: (value = event) => {
      const { ids, ...result } = lookup.read(query(value));
      lookup.update(ids);
      return result;
    },
    advance: (/** @type {number} */ ms) => {
      clock += ms;
      for (const [id, timer] of timers) {
        if (timer.at <= clock) {
          timers.delete(id);
          timer.callback();
        }
      }
    },
    dispose: lookup.dispose,
    settle: () => new Promise((resolve) => setImmediate(resolve)),
  };
}

function fullRoster() {
  const event = mergedEvent();
  event.participants = Object.fromEntries(
    Array.from({ length: 32 }, (_, index) => {
      const profileId = `player-${index}`;
      return [
        profileId,
        activeParticipant({ profileId, loginUid: `${profileId}-login` }),
      ];
    }),
  );
  const h = eventProfileIdsHarness(event, "spectator", "spectator-login");
  const ids = [
    event.createdByProfileId,
    ...Object.keys(event.participants),
  ].sort();
  return { h, event, ids };
}

test("a full bracket and distinct creator resolve in one request and refresh", async () => {
  const { h, event, ids } = fullRoster();
  assert.equal(h.update().pending, true);
  assert.deepEqual(
    h.calls.map((call) => call.ids),
    [ids],
  );
  required(h.calls[0]).resolve(ids);
  await h.settle();
  const resolved = h.update();
  assert.equal(resolved.pending, false);
  assert.deepEqual(
    resolved.profileIds,
    Object.fromEntries(ids.map((id) => [id, id])),
  );
  assert.equal(h.refreshes(), 1);
  const reordered = {
    ...event,
    participants: Object.fromEntries(
      Object.entries(event.participants).reverse(),
    ),
  };
  assert.equal(h.update(reordered).profileIds, resolved.profileIds);
  assert.equal(h.calls.length, 1);
});

test("corrupt roster splits and isolated retries stay within four active requests", async () => {
  const { h, ids } = fullRoster();
  h.update();
  let completed = 0;
  const isolated = [];
  while (completed < h.calls.length) {
    const active = h.calls.slice(completed);
    assert.ok(active.length <= 4);
    completed += active.length;
    assert.ok(completed <= ids.length * 2 - 1);
    for (const call of active) {
      if (call.ids.length === 1) {
        isolated.push(...call.ids);
        call.reject(new Error("Unresolvable profile"));
      } else call.reject(unresolvableBatch());
    }
    await h.settle();
  }
  assert.deepEqual(isolated.sort(), ids);
  h.advance(2000);
  assert.equal(h.calls.length - completed, 4);
  while (completed < h.calls.length) {
    const active = h.calls.slice(completed);
    assert.ok(active.length <= 4);
    completed += active.length;
    for (const call of active) call.resolve(call.ids);
    await h.settle();
  }
  assert.equal(h.update().pending, false);
  assert.equal(h.timers.size, 0);
});

test("queued lookups skip departed players and stop on dismissal", async () => {
  const { h, event } = fullRoster();
  h.update();
  let completed = 0;
  for (const width of [1, 2, 4]) {
    const active = h.calls.slice(completed);
    assert.equal(active.length, width);
    completed += width;
    for (const call of active) call.reject(unresolvableBatch());
    await h.settle();
  }
  const active = h.calls.slice(completed);
  assert.equal(active.length, 4);
  delete event.participants["player-23"];
  h.update();
  assert.equal(h.calls.length, completed + 4);
  const fast = required(active[1]);
  fast.resolve(fast.ids);
  await h.settle();
  assert.equal(h.calls.length, completed + 5);
  assert.deepEqual(required(h.calls[completed + 4]).ids, [
    "player-24",
    "player-25",
    "player-26",
  ]);
  assert.equal(h.update().profileIds[required(fast.ids[0])], fast.ids[0]);
  h.dispose();
  for (const call of h.calls.slice(completed)) call.reject(unresolvableBatch());
  await h.settle();
  assert.equal(h.calls.length, completed + 5);
  assert.equal(h.timers.size, 0);
});

test("canonical membership survives creator lookup failures and unchanged event polling", async () => {
  const event = mergedEvent();
  const h = eventProfileIdsHarness(event);
  assert.equal(h.update({ ...event, participants: {} }).pending, true);
  assert.equal(h.update().pending, true);
  assert.deepEqual(
    h.calls.map((call) => call.ids),
    [["creator-profile"], ["retired-profile"]],
  );
  required(h.calls[0]).reject(new Error("Temporary lookup failure"));
  required(h.calls[1]).resolve(["canonical-profile"]);
  await h.settle();
  const resolved = h.update({ ...structuredClone(event), updatedAtMs: 2 });
  assert.equal(resolved.pending, true);
  assert.equal(resolved.profileIds["retired-profile"], "canonical-profile");
  assert.equal(h.calls.length, 2);
  assert.equal(
    h.update({ ...structuredClone(event), updatedAtMs: 3 }).pending,
    true,
  );
  assert.equal(h.calls.length, 2);
  h.advance(2000);
  assert.equal(h.update().pending, true);
  assert.deepEqual(
    h.calls.map((call) => call.ids),
    [["creator-profile"], ["retired-profile"], ["creator-profile"]],
  );
  required(h.calls[2]).resolve(["creator-profile"]);
  await h.settle();
  assert.equal(h.update().pending, false);
  assert.equal(h.timers.size, 0);
});

test("canonical membership recovers after a transient lookup failure", async () => {
  const event = mergedEvent();
  const h = eventProfileIdsHarness(event);
  h.update();
  required(h.calls[0]).reject(new Error("Temporary lookup failure"));
  await h.settle();
  const incomplete = h.update();
  assert.equal(incomplete.pending, true);
  assert.equal(Object.hasOwn(incomplete.profileIds, "retired-profile"), false);
  assert.equal(
    getEventParticipant(
      event,
      "canonical-profile",
      "alternate-login",
      incomplete.profileIds,
    ),
    null,
  );
  h.advance(1999);
  assert.equal(h.calls.length, 1);
  h.advance(1);
  assert.equal(h.update().pending, true);
  assert.deepEqual(
    h.calls.map((call) => call.ids),
    [
      ["creator-profile", "retired-profile"],
      ["creator-profile", "retired-profile"],
    ],
  );
  required(h.calls[1]).resolve(["creator-profile", "canonical-profile"]);
  await h.settle();
  const resolved = h.update();
  assert.equal(resolved.pending, false);
  assert.equal(
    getEventParticipant(
      event,
      "canonical-profile",
      "alternate-login",
      resolved.profileIds,
    ),
    event.participants["retired-profile"],
  );
  assert.equal(h.timers.size, 0);
});

test("roster changes preserve the service retry deadline and drop departed players", async () => {
  const event = mergedEvent();
  const h = eventProfileIdsHarness(event);
  for (const id of ["departing", "unrelated"]) {
    event.participants[id] = activeParticipant({ profileId: id, loginUid: id });
  }
  h.update();
  required(h.calls[0]).reject(
    new ProfileApiError("unavailable", "profile-service-unavailable"),
  );
  await h.settle();
  delete event.participants.departing;
  for (let i = 1; i <= 3; i++) {
    h.advance(500);
    const id = "player-" + i;
    event.participants[id] = activeParticipant({ profileId: id, loginUid: id });
    h.update();
    const arrival = required(h.calls[i]);
    assert.deepEqual(arrival.ids, [id]);
    arrival.resolve([id]);
    await h.settle();
  }
  h.advance(500);
  assert.deepEqual(
    h.calls.slice(4).map((call) => call.ids),
    [["creator-profile", "retired-profile", "unrelated"]],
  );
  required(h.calls[4]).resolve(["creator-profile", "canonical-profile", null]);
  await h.settle();
  assert.equal(h.update().pending, false);
  assert.equal(h.timers.size, 0);
});

test("confirmed profile corruption splits immediately after reaching maximum service backoff", async () => {
  const event = mergedEvent();
  event.participants.unrelated = activeParticipant({
    profileId: "unrelated",
    loginUid: "unrelated-login",
  });
  const h = eventProfileIdsHarness(event);
  h.update();
  for (const delay of [2000, 4000, 8000, 16000]) {
    required(h.calls.at(-1)).reject(
      new ProfileApiError("unavailable", "profile-service-unavailable"),
    );
    await h.settle();
    h.advance(delay);
  }
  assert.equal(h.calls.length, 5);
  required(h.calls[4]).reject(unresolvableBatch());
  await h.settle();
  assert.deepEqual(
    h.calls.slice(5).map((call) => call.ids),
    [["creator-profile", "retired-profile"], ["unrelated"]],
  );
  assert.equal(h.timers.size, 0);
  delete event.participants.unrelated;
  assert.equal(h.update().pending, true);
  assert.equal(h.calls.length, 7);
  required(h.calls[5]).resolve(["creator-profile", "canonical-profile"]);
  await h.settle();
  const member = h.update();
  assert.equal(member.pending, false);
  assert.equal(member.profileIds["retired-profile"], "canonical-profile");
  h.dispose();
  required(h.calls[6]).reject(new Error("Late failure"));
  await h.settle();
  assert.equal(h.timers.size, 0);
});

test("service failures across new arrivals share the original retry and backoff", async () => {
  const event = mergedEvent();
  const h = eventProfileIdsHarness(event, "spectator", "spectator-login");
  const failure = new ProfileApiError(
    "unavailable",
    "profile-service-unavailable",
  );
  h.update();
  required(h.calls[0]).reject(failure);
  await h.settle();
  h.advance(1500);
  event.participants.arrival = activeParticipant({
    profileId: "arrival",
    loginUid: "arrival-login",
  });
  h.update();
  assert.deepEqual(required(h.calls[1]).ids, ["arrival"]);
  required(h.calls[1]).reject(failure);
  await h.settle();
  assert.equal(h.timers.size, 1);
  h.advance(500);
  const roster = ["creator-profile", "retired-profile", "arrival"];
  assert.deepEqual(required(h.calls[2]).ids, roster);
  required(h.calls[2]).reject(failure);
  await h.settle();
  h.advance(3999);
  assert.equal(h.calls.length, 3);
  h.advance(1);
  assert.deepEqual(required(h.calls[3]).ids, roster);
  required(h.calls[3]).resolve(roster);
  await h.settle();
  assert.equal(h.update().pending, false);
  assert.equal(h.timers.size, 0);
});

for (const first of ["arrival", "roster"]) {
  test(`a roster at maximum backoff stays there when the ${first} fails first`, async () => {
    const event = mergedEvent();
    const h = eventProfileIdsHarness(event, "spectator", "spectator-login");
    const failure = new ProfileApiError(
      "unavailable",
      "profile-service-unavailable",
    );
    h.update();
    for (const delay of [2000, 4000, 8000, 16000, 30000]) {
      required(h.calls.at(-1)).reject(failure);
      await h.settle();
      h.advance(delay);
    }
    const roster = required(h.calls.at(-1));
    event.participants.arrival = activeParticipant({
      profileId: "arrival",
      loginUid: "arrival-login",
    });
    h.update();
    const arrival = required(h.calls.at(-1));
    assert.deepEqual(arrival.ids, ["arrival"]);
    for (const call of first === "arrival"
      ? [arrival, roster]
      : [roster, arrival]) {
      call.reject(failure);
      await h.settle();
    }
    const combined = [...roster.ids, ...arrival.ids];
    for (const recover of [false, true]) {
      assert.equal(h.timers.size, 1);
      const count = h.calls.length;
      h.advance(29_999);
      assert.equal(h.calls.length, count);
      h.advance(1);
      assert.equal(h.calls.length, count + 1);
      const retry = required(h.calls.at(-1));
      assert.deepEqual(retry.ids, combined);
      if (recover) retry.resolve(combined);
      else retry.reject(failure);
      await h.settle();
    }
    assert.equal(h.update().pending, false);
    assert.equal(h.timers.size, 0);
  });
}

test("unchanged creator lookups survive unrelated joins in flight and after resolution", async () => {
  const event = mergedEvent();
  const h = eventProfileIdsHarness(event, "retired-profile", "original-login");
  assert.equal(h.update().pending, true);
  const joined = {
    ...event,
    participants: {
      ...event.participants,
      "unrelated-profile": activeParticipant({
        profileId: "unrelated-profile",
        loginUid: "unrelated-login",
      }),
    },
  };
  assert.equal(h.update(joined).pending, true);
  assert.deepEqual(
    h.calls.map((call) => call.ids),
    [["creator-profile"]],
  );
  required(h.calls[0]).resolve(["creator-profile"]);
  await h.settle();
  assert.deepEqual(h.update(joined), {
    pending: false,
    profileIds: { "creator-profile": "creator-profile" },
  });
  assert.equal(h.update().pending, false);
  assert.equal(h.calls.length, 1);
});

test("resolved merged membership stays available while a new participant lookup is pending", async () => {
  const event = mergedEvent();
  const h = eventProfileIdsHarness(event);
  h.update();
  required(h.calls[0]).resolve(["creator-profile", "canonical-profile"]);
  await h.settle();
  assert.equal(h.update().pending, false);
  const joined = {
    ...event,
    participants: {
      ...event.participants,
      "unrelated-profile": activeParticipant({
        profileId: "unrelated-profile",
        loginUid: "unrelated-login",
      }),
    },
  };
  const current = h.update(joined);
  assert.equal(current.pending, false);
  assert.equal(current.profileIds["retired-profile"], "canonical-profile");
  assert.deepEqual(
    h.calls.map((call) => call.ids),
    [["creator-profile", "retired-profile"], ["unrelated-profile"]],
  );
});

test("canonical membership resolves independently of slow or failed unrelated lookups", async () => {
  const event = mergedEvent();
  event.participants["slow-profile"] = activeParticipant({
    profileId: "slow-profile",
    loginUid: "slow-login",
  });
  const h = eventProfileIdsHarness(event);
  h.update();
  required(h.calls[0]).reject(unresolvableBatch());
  await h.settle();
  required(h.calls[1]).resolve(["creator-profile", "canonical-profile"]);
  await h.settle();
  assert.equal(h.update().pending, false);
  let currentEvent = event;
  for (const id of ["new-profile-1", "new-profile-2"]) {
    currentEvent = {
      ...currentEvent,
      participants: {
        ...currentEvent.participants,
        [id]: activeParticipant({ profileId: id, loginUid: `${id}-login` }),
      },
    };
    const current = h.update(currentEvent);
    assert.equal(current.pending, false);
    assert.equal(
      getEventParticipant(
        currentEvent,
        "canonical-profile",
        "alternate-login",
        current.profileIds,
      ),
      event.participants["retired-profile"],
    );
  }
  assert.deepEqual(
    h.calls.map((call) => call.ids),
    [
      ["creator-profile", "retired-profile", "slow-profile"],
      ["creator-profile", "retired-profile"],
      ["slow-profile"],
      ["new-profile-1"],
      ["new-profile-2"],
    ],
  );
  required(h.calls[3]).reject(new Error("Temporary unrelated lookup failure"));
  await h.settle();
  assert.equal(h.update(currentEvent).pending, false);
  h.advance(2000);
  assert.equal(h.update(currentEvent).pending, false);
  assert.equal(h.calls.length, 6);
  assert.deepEqual(required(h.calls[5]).ids, ["new-profile-1"]);
  h.dispose();
});

test("a failed second HTTP batch cannot discard an already resolved member", async () => {
  const longIds = Array.from({ length: 6 }, (_, i) => "z".repeat(700) + i);
  const base = mergedEvent();
  const event = canonicalEvent({
    ...base,
    participants: {
      ...base.participants,
      ...Object.fromEntries(
        longIds.map((id, index) => [id, { loginUid: "login-" + index }]),
      ),
    },
  });
  const h = eventProfileIdsHarness(event);
  assert.equal(h.update().pending, true);
  assert.deepEqual(
    h.calls.map((call) => call.ids),
    [
      ["creator-profile", "retired-profile", ...longIds.slice(0, 5)],
      longIds.slice(5),
    ],
  );
  const first = required(h.calls[0]);
  first.resolve(
    first.ids.map((id) =>
      id === "retired-profile" ? "canonical-profile" : id,
    ),
  );
  await h.settle();
  const member = h.update();
  assert.equal(member.pending, false);
  assert.equal(member.profileIds["retired-profile"], "canonical-profile");
  required(h.calls[1]).reject(new Error("Temporary failure"));
  await h.settle();
  h.advance(2000);
  assert.deepEqual(
    h.calls.slice(2).map((call) => call.ids),
    [longIds.slice(5)],
  );
  assert.equal(h.update().profileIds, member.profileIds);
  required(h.calls[2]).resolve([null]);
  await h.settle();
  assert.equal(h.update().profileIds[required(longIds[5])], "");
  assert.equal(h.timers.size, 0);
});

test("failed groups split independently and each retry stops after success or dismissal", async () => {
  const event = mergedEvent();
  for (const id of ["bad-a", "bad-z"]) {
    event.participants[id] = activeParticipant({
      profileId: id,
      loginUid: id + "-login",
    });
  }
  const h = eventProfileIdsHarness(event);
  h.update();
  required(h.calls[0]).reject(unresolvableBatch());
  await h.settle();
  assert.deepEqual(
    h.calls.slice(1).map((call) => call.ids),
    [
      ["bad-a", "bad-z"],
      ["creator-profile", "retired-profile"],
    ],
  );
  for (const call of h.calls.slice(1)) call.reject(unresolvableBatch());
  await h.settle();
  assert.equal(h.timers.size, 0);
  assert.deepEqual(
    h.calls.slice(3).map((call) => call.ids),
    [["bad-a"], ["bad-z"], ["creator-profile"], ["retired-profile"]],
  );
  required(h.calls[3]).reject(new Error("Still unavailable"));
  required(h.calls[4]).reject(new Error("Still unavailable"));
  required(h.calls[5]).resolve(["creator-profile"]);
  required(h.calls[6]).resolve(["canonical-profile"]);
  await h.settle();
  assert.equal(h.update().pending, false);
  h.advance(1999);
  assert.equal(h.calls.length, 7);
  h.advance(1);
  assert.deepEqual(
    h.calls.slice(7).map((call) => call.ids),
    [["bad-a"], ["bad-z"]],
  );
  required(h.calls[7]).reject(new Error("Still unavailable"));
  required(h.calls[8]).reject(new Error("Still unavailable"));
  await h.settle();
  assert.equal(h.timers.size, 2);
  h.dispose();
  assert.equal(h.timers.size, 0);
});

test("nonmembers wait for every canonical participant lookup", async () => {
  const event = mergedEvent();
  const h = eventProfileIdsHarness(
    event,
    "nonparticipant-profile",
    "nonparticipant-login",
  );
  h.update({ ...event, participants: {} });
  h.update();
  required(h.calls[0]).resolve(["creator-profile"]);
  await h.settle();
  assert.equal(h.update().pending, true);
  required(h.calls[1]).resolve([null]);
  await h.settle();
  const current = h.update();
  assert.equal(current.pending, false);
  assert.equal(current.profileIds["retired-profile"], "");
  assert.equal(h.timers.size, 0);
});

test("removed participants cannot reappear through stale lookup replies", async () => {
  const event = mergedEvent();
  const h = eventProfileIdsHarness(event);
  h.update();
  const updated = { ...event, participants: {} };
  h.update(updated);
  required(h.calls[0]).resolve(["creator-profile", "canonical-profile"]);
  await h.settle();
  const current = h.update(updated);
  assert.equal(current.pending, false);
  assert.equal(Object.hasOwn(current.profileIds, "retired-profile"), false);
  assert.equal(h.calls.length, 1);
});

/** @param {string | null} [eventId] @param {string} [inviteId] @returns {import("../src/navigation/routeState.ts").RouteState} */
const inviteRoute = (eventId = "event-first", inviteId = "auto_match") => ({
  mode: "invite",
  path: inviteId,
  inviteId,
  snapshotId: null,
  eventId,
  autojoin: isAutoInviteId(inviteId),
});

function authHarness() {
  let route = inviteRoute();
  const sessionAuth = createTestSessionAuth(createTestSessionUser("login"));
  /** @type {string[]} */
  const roleReads = [];
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").ResolveInviteRoleResponse>} */
  const roleRead = Promise.withResolvers();
  /** @type {Parameters<typeof import("../src/session/sessionTransitionPort.ts").transition>[]} */
  const transitions = [];
  const { connection: instance } = createTestConnection({
    sessionAuth,
    getCurrentRouteState: () => route,
    readInviteRoleViaApi: ({ inviteId }) => {
      roleReads.push(inviteId);
      return roleRead.promise;
    },
    transition: async (...args) => {
      transitions.push(args);
    },
  });
  activateTestMatch(instance, {
    inviteId: required(route.inviteId),
    matchId: required(route.inviteId),
    loginUid: "login",
    actorUid: null,
    role: "watch",
    canWrite: false,
    contextId: 1,
    sessionEpoch: 1,
    createdAtMs: 0,
  });
  return {
    instance,
    sessionAuth,
    roleReads,
    transitions,
    run: () => instance.seeIfFreshlySignedInProfileIsOneOfThePlayers(),
    setRoute: (/** @type {ReturnType<typeof inviteRoute>} */ next) =>
      (route = next),
    resolveRole: (/** @type {"host" | "watch"} */ role = "host") =>
      roleRead.resolve({
        ok: true,
        inviteId: "auto_match",
        hostId: "host",
        guestId: null,
        actorUid: role === "host" ? "host" : null,
        role,
      }),
  };
}

for (const change of [
  "revocation",
  "replacement",
  "logout",
  "navigation",
  "teardown",
]) {
  test(`invite recovery after ${change} respects the current route and login`, async (t) => {
    const state = authHarness();
    t.after(state.instance.subscribeToAuthChanges(() => {}));
    if (change === "logout")
      Object.assign(state.sessionAuth, { isStoppedForLogout: true });
    const user = change === "replacement" ? createTestSessionUser("new") : null;
    state.sessionAuth.emit(
      user,
      change === "replacement" ? undefined : "session-revoked",
    );
    state.sessionAuth.emit(user);
    const route = inviteRoute(
      "latest-overlay",
      change === "navigation" ? "other" : "auto_match",
    );
    state.setRoute(route);
    if (change === "teardown") state.instance.beginMatchSessionTeardown();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(state.instance.getActiveContextSnapshot(), null);
    assert.deepEqual(state.roleReads, []);
    assert.deepEqual(
      state.transitions,
      change === "revocation" || change === "replacement"
        ? [[route, { force: true, skipNavigation: true, skipAutojoin: true }]]
        : [],
    );
  });
}

test("signing in as a player reopens the current invite after spectator teardown", async (t) => {
  const state = authHarness();
  t.after(state.instance.subscribeToAuthChanges(() => {}));
  state.sessionAuth.emit(null);
  state.sessionAuth.emit(createTestSessionUser("replacement"));
  assert.equal(state.instance.getActiveContextSnapshot(), null);

  const pending = state.run();
  const latestRoute = inviteRoute("new-overlay");
  state.setRoute(latestRoute);
  state.resolveRole();
  await pending;
  assert.deepEqual(state.roleReads, [latestRoute.inviteId]);
  assert.deepEqual(state.transitions, [
    [latestRoute, { force: true, skipNavigation: true }],
  ]);
});

test("a new login recovers the latest overlay without using the previous login's player role", async (t) => {
  const state = authHarness();
  t.after(state.instance.subscribeToAuthChanges(() => {}));
  state.sessionAuth.emit(createTestSessionUser("replacement"));
  const pending = state.run();
  state.resolveRole();
  await Promise.resolve();
  state.sessionAuth.emit(createTestSessionUser("other"));
  const route = inviteRoute("latest-overlay");
  state.setRoute(route);
  await pending;
  assert.deepEqual(state.roleReads, ["auto_match"]);
  assert.deepEqual(state.transitions, [
    [route, { force: true, skipNavigation: true, skipAutojoin: true }],
  ]);
});

test("a detached spectator resumes watching without joining as a player", async (t) => {
  const state = authHarness();
  t.after(state.instance.subscribeToAuthChanges(() => {}));
  state.sessionAuth.emit(createTestSessionUser("replacement"));
  const pending = state.run();
  state.resolveRole("watch");
  await pending;
  assert.deepEqual(state.transitions, [
    [inviteRoute(), { force: true, skipNavigation: true, skipAutojoin: true }],
  ]);
});

for (const eventId of [null, "event-second"]) {
  test(`delayed sign-in restores the latest overlay ${eventId ?? "dismissal"}`, async () => {
    const state = authHarness();
    const pending = state.run();
    const latestRoute = inviteRoute(eventId);
    state.setRoute(latestRoute);
    state.resolveRole();
    await pending;
    assert.deepEqual(state.transitions, [
      [latestRoute, { force: true, skipNavigation: true }],
    ]);
  });
}

test("delayed sign-in does not return to an invite after navigation", async () => {
  const state = authHarness();
  const pending = state.run();
  state.setRoute(inviteRoute("event-second", "other-match"));
  state.resolveRole();
  await pending;
  assert.deepEqual(state.transitions, []);
});

test("sign-in reads overlay changes after role resolution and before rebootstrap", async () => {
  const state = authHarness();
  const pending = state.run();
  state.resolveRole();
  await Promise.resolve();
  const latestRoute = inviteRoute("last-event");
  state.setRoute(latestRoute);
  await pending;
  assert.deepEqual(state.transitions, [
    [latestRoute, { force: true, skipNavigation: true }],
  ]);
});

test("a signed-in spectator preserves the current session", async () => {
  const state = authHarness();
  const pending = state.run();
  state.resolveRole("watch");
  await pending;
  assert.deepEqual(state.transitions, []);
});

function clipboardHarness() {
  const viewUrl = "https://mons.link/exact-match?event=event-first";
  /** @type {string[]} */
  const copied = [];
  /** @type {string[]} */
  const legacyCopied = [];
  const navigator = {
    clipboard: {
      writeText: async (/** @type {string} */ link) => {
        copied.push(link);
      },
    },
  };
  let builderCalls = 0;
  const textArea = {
    value: "",
    style: {},
    setAttribute() {},
    focus() {},
    select() {},
  };
  const { inviteClient } = createTestConnection({
    getCurrentViewUrl: () => {
      builderCalls += 1;
      return viewUrl;
    },
    navigator,
    window: { location: { origin: "https://mons.link" } },
    document: {
      body: { appendChild() {}, removeChild() {} },
      createElement: () => textArea,
      execCommand: (/** @type {string} */ action) => {
        assert.equal(action, "copy");
        legacyCopied.push(textArea.value);
        return true;
      },
    },
  });
  return {
    viewUrl,
    copied,
    legacyCopied,
    navigator,
    inviteClient,
    builderCalls: () => builderCalls,
  };
}

test("event clipboard writes preserve the view URL and skip empty event IDs", () => {
  const state = clipboardHarness();
  state.inviteClient.writeEventLinkToClipboard("event-first");
  assert.deepEqual(state.copied, [state.viewUrl]);
  assert.equal(state.builderCalls(), 1);
  state.inviteClient.writeEventLinkToClipboard("");
  assert.equal(state.builderCalls(), 1);
  state.inviteClient.writeEventLinkToClipboard(
    "event-first",
    "https://mons.link/captured?event=event-first",
  );
  assert.equal(
    state.copied.at(-1),
    "https://mons.link/captured?event=event-first",
  );
  assert.equal(state.builderCalls(), 1);
});

test("clipboard rejection preserves the view URL in the legacy fallback", async () => {
  const state = clipboardHarness();
  state.navigator.clipboard.writeText = async () => {
    throw new Error("clipboard-denied");
  };
  state.inviteClient.writeEventLinkToClipboard("event-first");
  await Promise.resolve();
  assert.deepEqual(state.legacyCopied, [state.viewUrl]);
});
