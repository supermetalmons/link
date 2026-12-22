import {
  createTestConnection,
  createTestSessionAuth,
  createTestSessionUser,
} from "./fixtures/connection.mjs";
import { required, canonicalMatch } from "./fixtures/canonicalData.mjs";
import { createConnectionWagerClientHarness } from "./wagerClientHarness.mjs";
import { createAutomatchObservationClient } from "./automatchClientHarness.mjs";
import assert from "node:assert/strict";
import test from "node:test";

const UID = "login-uid";
const INVITE_ID = "auto_canceled";
const OPERATION_ID = "00000000-0000-4000-8000-000000000001";
/** @typedef {{hostId: string, guestId: string | null, automatchStateHint: "pending" | "canceled", automatchOperationIds: Record<string, string>}} InviteFixture */
/** @param {string} operationId @returns {import("../src/utils/storage.ts").PendingAutomatchOperation} */
const pendingOperation = (operationId) => ({
  createdAtMs: 1,
  operationId,
  request: { emojiId: 1, aura: "none" },
  resolvedInviteId: null,
  uid: UID,
});
/** @type {InviteFixture} */
const pendingInvite = {
  hostId: UID,
  guestId: null,
  automatchStateHint: "pending",
  automatchOperationIds: { [UID]: OPERATION_ID },
};
/** @type {InviteFixture} */
const canceledInvite = { ...pendingInvite, automatchStateHint: "canceled" };

/**
 * @typedef {typeof import("../src/connection/connection.ts").connection} Connection
 * @typedef {Parameters<typeof createConnectionWagerClientHarness>[0] & {connectToGame: Connection["connectToGame"], wagerClient?: import("../src/connection/wagerClient.ts").WagerClient, automatchClient?: import("../src/connection/automatchClient.ts").AutomatchClient}} FixtureConnection
 * @param {InviteFixture} invite
 * @param {() => void} [onMatchRead]
 */
function harness(invite, onMatchRead = () => {}) {
  /** @type {{home: Parameters<typeof import("../src/session/sessionTransitionPort.ts").transitionToHome>[0][], waiting: boolean[], matches: string[], errors: unknown[][]}} */
  const events = { home: [], waiting: [], matches: [], errors: [] };
  /** @type {Map<string, ConstructorParameters<typeof import("../src/connection/inviteMetadataChannel.ts").InviteMetadataChannel>[0]["onSnapshot"]>} */
  const callbacks = new Map();
  /** @type {Map<string, NonNullable<ReturnType<typeof import("../src/utils/storage.ts").storage.getPendingAutomatchOperation>>>} */
  const operations = new Map([[UID, pendingOperation(OPERATION_ID)]]);
  const storage = {
    getPendingAutomatchOperation: (/** @type {string} */ uid) =>
      operations.get(uid) ?? null,
    /** @type {typeof import("../src/utils/storage.ts").storage.setPendingAutomatchOperation} */
    setPendingAutomatchOperation: (uid, operation) => {
      if (operation) operations.set(uid, operation);
      else operations.delete(uid);
    },
    /** @type {typeof import("../src/utils/storage.ts").storage.getPlayerEmojiAura} */
    getPlayerEmojiAura: () => "none",
  };
  const noop = () => {};
  let currentInvite = invite;
  let revision = 1;
  /** @param {InviteFixture} value @returns {import("@mons/shared/invite-metadata").ReadInviteMetadataResponse} */
  const metadata = (value) => ({
    ok: true,
    snapshot: {
      inviteId: INVITE_ID,
      revision,
      hostId: value.hostId,
      hostColor: "white",
      guestId: value.guestId,
      hostRematches: { state: "open", indices: [] },
      guestRematches: { state: "open", indices: [] },
      automatchStateHint: value.automatchStateHint,
      eventId: null,
      eventOwned: false,
    },
    viewer: {
      actorUid: UID,
      role: "host",
      automatchOperationId: value.automatchOperationIds?.[UID] ?? null,
    },
  });
  /** @type {FixtureConnection} */
  let instance;
  const dependenciesReadMatch = async () => {
    onMatchRead();
    return {
      match: canonicalMatch(),
    };
  };
  /** @satisfies {import("./fixtures/connection.mjs").TestConnectionServices} */
  const services = {
    sessionAuth: createTestSessionAuth(createTestSessionUser(UID)),
    storage,
    InviteMetadataChannel: class {
      /** @param {ConstructorParameters<typeof import("../src/connection/inviteMetadataChannel.ts").InviteMetadataChannel>[0]} dependencies */
      constructor(dependencies) {
        callbacks.set(dependencies.inviteId, dependencies.onSnapshot);
        queueMicrotask(() => {
          const response = metadata(currentInvite);
          dependencies.onSnapshot(response.snapshot, response.viewer);
        });
      }
      stop() {}
    },
    takeInitialGameBootstrap: () => null,
    readGameBootstrapViaApi: async () => {
      const value = metadata(invite);
      const actor = await dependenciesReadMatch();
      return {
        ok: true,
        schemaVersion: 1,
        metadata: value.snapshot,
        viewer: value.viewer,
        hasPendingProposal: false,
        match: {
          inviteId: INVITE_ID,
          matchId: INVITE_ID,
          revision: 1,
          hostPlayerId: UID,
          guestPlayerId: value.snapshot.guestId,
          hostMatch: actor.match,
          guestMatch: value.snapshot.guestId
            ? { ...actor.match, color: "black" }
            : null,
        },
      };
    },
    getPlayersEmojiId: () => 1,
    transitionToHome: async (
      /** @type {Parameters<typeof import("../src/session/sessionTransitionPort.ts").transitionToHome>[0]} */ options,
    ) => {
      events.home.push(options);
      instance.sessionEpoch += 1;
      instance.activeContext = null;
    },
    didFindYourOwnInviteThatNobodyJoined: (
      /** @type {boolean} */ isAutomatch,
    ) => events.waiting.push(isAutomatch),
    didRecoverInviteReactions: noop,
    didRecoverMyMatch: noop,
    didDiscoverExistingRematchProposalWaitingForResponse: noop,
    setGameLoadStatus: noop,
    incrementLifecycleCounter: noop,
    decrementLifecycleCounter: noop,
    console: {
      log: noop,
      error: (/** @type {unknown[]} */ ...args) => events.errors.push(args),
    },
  };
  instance = Object.assign(
    /** @type {FixtureConnection} */ (
      /** @type {unknown} */ (createTestConnection(services))
    ),
    {
      sessionEpoch: 1,
      activeContext: null,
      getMoveDelivery: (
        /** @type {unknown} */ _scope,
        /** @type {import("@mons/shared/game-sessions").GameSessionMatch} */ match,
      ) => ({
        reconcile: () => match,
        resume: noop,
        suspend: noop,
      }),
      flushPendingMoves: async () => assert.fail("unexpected pending moves"),
      getLatestMatchIdForActor: () => ({
        matchId: INVITE_ID,
        hasPendingProposal: false,
      }),
      detachFromMatchSession: () => required(instance.wagerClient).resetMatch(),
      detachMatchSession: (
        /** @type {import("../src/connection/wagerClient.ts").WagerOwner | undefined} */ preserveInvite,
      ) =>
        required(instance.wagerClient).resetMatch(
          preserveInvite ? { preserveInvite } : {},
        ),
      activateContext: (
        /** @type {import("../src/connection/matchRuntimeContext.ts").MatchRuntimeContext} */ context,
      ) => {
        instance.activeContext = context;
        required(instance.wagerClient).bindContext(context);
      },
      observeInviteReactions: noop,
      isRematchEndPending: () => false,
      getRematchEndDelivery: () => ({ confirm: noop, refresh: noop }),
      reconcileRematchEnd: noop,
      refreshRematchEndDeliveries: noop,
      maybeRefreshContextAfterRematchMetadata: noop,
      ensureMatchSyncSubscription: noop,
      observeMatch: (/** @type {string} */ uid) => events.matches.push(uid),
    },
  );

  instance.wagerClient = createConnectionWagerClientHarness(instance).client;
  instance.automatchClient = createAutomatchObservationClient(storage);
  const settle = async () => {
    await new Promise(setImmediate);
    assert.deepEqual(events.errors, []);
  };
  return {
    events,
    operations,
    instance,
    settle,
    setInvite: (/** @type {InviteFixture} */ value) => {
      currentInvite = value;
      revision++;
    },
    connect: async () => {
      instance.connectToGame(UID, INVITE_ID, true);
      await settle();
    },
    emit: async (/** @type {InviteFixture} */ value) => {
      const callback = callbacks.get(INVITE_ID);
      assert.ok(callback, "pending invite observer is registered");
      revision++;
      callback(metadata(value).snapshot);
      await settle();
    },
  };
}

test("a recovered canceled invite returns home and retires its operation", async () => {
  const state = harness(canceledInvite);
  await state.connect();

  assert.deepEqual(state.events.home, [
    { forceMatchScopeReset: true, replace: true },
  ]);
  assert.deepEqual(state.events.waiting, []);
  assert.equal(state.operations.has(UID), false);
  assert.equal(state.instance.activeContext, null);
});

test("a live canceled invite exits waiting", async () => {
  const state = harness(pendingInvite);
  await state.connect();
  assert.deepEqual(state.events.waiting, [true]);

  await state.emit(canceledInvite);

  assert.deepEqual(state.events.home, [
    { forceMatchScopeReset: true, replace: true },
  ]);
  assert.equal(state.instance.activeContext, null);
  assert.equal(state.operations.has(UID), false);
});

test("cancellation between the initial read and subscription exits waiting", async () => {
  const state = harness(pendingInvite, () => state.setInvite(canceledInvite));
  await state.connect();

  assert.equal(state.events.home.length, 1);
  assert.equal(state.instance.activeContext, null);
});

test("a canceled invite preserves an unrelated pending operation", async () => {
  const state = harness(canceledInvite);
  const unrelated = pendingOperation("another-operation");
  state.operations.set(UID, unrelated);
  await state.connect();

  assert.equal(state.events.home.length, 1);
  assert.strictEqual(state.operations.get(UID), unrelated);
});

test("an ordinary pending automatch keeps waiting", async () => {
  const state = harness(pendingInvite);
  await state.connect();
  await state.emit(pendingInvite);

  assert.deepEqual(state.events.home, []);
  assert.deepEqual(state.events.waiting, [true]);
  assert.ok(state.instance.activeContext);
});

test("a joined invite wins over a stale canceled hint", async () => {
  const joined = { ...canceledInvite, guestId: "guest-uid" };
  const initial = harness(joined);
  await initial.connect();
  assert.deepEqual(initial.events.home, []);
  assert.deepEqual(initial.events.matches, ["guest-uid"]);

  const observed = harness(pendingInvite);
  await observed.connect();
  await observed.emit(joined);
  assert.deepEqual(observed.events.home, []);
  assert.deepEqual(observed.events.matches, ["guest-uid"]);
});

test("a stale invite cancellation cannot leave the current game", async () => {
  const state = harness(pendingInvite);
  await state.connect();
  const currentContext = {
    ...required(state.instance.activeContext),
    contextId: 99,
    inviteId: "another-invite",
  };
  state.instance.activeContext = currentContext;

  await state.emit(canceledInvite);

  assert.deepEqual(state.events.home, []);
  assert.strictEqual(state.instance.activeContext, currentContext);
});
