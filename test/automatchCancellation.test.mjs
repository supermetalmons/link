import assert from "node:assert/strict";
import test from "node:test";
import { required } from "./fixtures/canonicalData.mjs";
import {
  harness,
  match,
  response,
  settle,
  snapshot,
} from "./fixtures/inviteSession.ts";

const { InviteMetadataChannel } =
  await import("../src/connection/inviteMetadataChannel.ts");

const UID = "login-uid";
const INVITE_ID = "auto_canceled";
const OPERATION_ID = "00000000-0000-4000-8000-000000000001";
const pendingInvite = snapshot({
  inviteId: INVITE_ID,
  hostId: UID,
  guestId: null,
  automatchStateHint: "pending",
});
const canceledInvite = snapshot({
  ...pendingInvite,
  revision: 2,
  automatchStateHint: "canceled",
});

/** @param {string} operationId @returns {import("../src/utils/storage.ts").PendingAutomatchOperation} */
const pendingOperation = (operationId) => ({
  createdAtMs: 1,
  operationId,
  request: { emojiId: 1, aura: "none" },
  resolvedInviteId: null,
  uid: UID,
});

/** @param {typeof pendingInvite} invite @param {Parameters<typeof harness>[0]} [options] */
function automatch(invite, options = {}) {
  const state = harness({
    loginUid: UID,
    initial: response(invite, {
      actorUid: UID,
      automatchOperationId: OPERATION_ID,
    }),
    wagers: {},
    ...options,
  });
  state.operations.set(UID, pendingOperation(OPERATION_ID));
  return state;
}

test("a recovered canceled invite returns home and retires its operation", async () => {
  const state = automatch(canceledInvite);
  await state.connect(true);

  assert.deepEqual(state.events.home, [
    { forceMatchScopeReset: true, replace: true },
  ]);
  assert.deepEqual(state.events.waiting, []);
  assert.equal(state.operations.has(UID), false);
  assert.equal(state.context(), null);
});

test("a live canceled invite exits waiting", async () => {
  const state = automatch(pendingInvite);
  await state.connect(true);
  assert.deepEqual(state.events.waiting, [true]);

  required(state.channel()).emit(canceledInvite);
  await settle();

  assert.deepEqual(state.events.home, [
    { forceMatchScopeReset: true, replace: true },
  ]);
  assert.equal(state.context(), null);
  assert.equal(state.operations.has(UID), false);
  assert.equal(state.counters.get("connectionObservers"), 0);
});

test("cancellation between the initial read and subscription exits waiting", async () => {
  let latest = pendingInvite;
  const state = automatch(pendingInvite, {
    readMatch: () => {
      latest = canceledInvite;
      return match;
    },
    metadataChannel: class extends InviteMetadataChannel {
      /** @param {ConstructorParameters<typeof InviteMetadataChannel>[0]} options */
      constructor(options) {
        super({ ...options, isOnline: () => false });
        queueMicrotask(() => options.onSnapshot(latest));
      }
    },
  });
  await state.connect(true);

  assert.equal(state.events.home.length, 1);
  assert.equal(state.context(), null);
  assert.equal(state.counters.get("connectionObservers"), 0);
});

test("a canceled invite preserves an unrelated pending operation", async () => {
  const state = automatch(canceledInvite);
  const unrelated = pendingOperation("another-operation");
  state.operations.set(UID, unrelated);
  await state.connect(true);

  assert.equal(state.events.home.length, 1);
  assert.strictEqual(state.operations.get(UID), unrelated);
});

test("an ordinary pending automatch keeps waiting", async () => {
  const state = automatch(pendingInvite);
  await state.connect(true);
  required(state.channel()).emit({ ...pendingInvite, revision: 2 });
  await settle();

  assert.deepEqual(state.events.home, []);
  assert.deepEqual(state.events.waiting, [true]);
  assert.equal(state.context()?.inviteId, INVITE_ID);
});

test("a joined invite wins over a stale canceled hint", async () => {
  const joined = { ...canceledInvite, guestId: "guest-uid" };
  const initial = automatch(joined);
  await initial.connect(true);
  assert.deepEqual(initial.events.home, []);
  assert.deepEqual(initial.events.observed, [["guest-uid", INVITE_ID]]);

  const observed = automatch(pendingInvite);
  await observed.connect(true);
  required(observed.channel()).emit(joined);
  await settle();
  assert.deepEqual(observed.events.home, []);
  assert.deepEqual(observed.events.observed, [["guest-uid", INVITE_ID]]);
});

test("a stale invite cancellation cannot leave the current game", async () => {
  const state = automatch(pendingInvite);
  await state.connect(true);
  const previous = required(state.channel());
  const next = snapshot({ inviteId: "another-invite", hostId: UID });
  state.setResponse(response(next, { actorUid: UID }));
  state.instance.connectToGame(UID, next.inviteId, false);
  await settle();
  const current = required(state.context());
  assert.equal(current.inviteId, next.inviteId);
  assert.equal(previous.stops, 1);

  previous.emit(canceledInvite);
  await settle();

  assert.deepEqual(state.events.errors, []);
  assert.deepEqual(state.events.home, []);
  assert.deepEqual(state.context(), current);
});
