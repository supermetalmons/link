import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";
import { required } from "./fixtures/canonicalData.mjs";

/**
 * @typedef {import("../src/session/sessionAuth.ts").SessionAuthDependencies} SessionAuthDependencies
 * @typedef {import("../src/session/sessionStore.ts").StoredSession} StoredSession
 * @typedef {StoredSession & { uid: string }} PersistedSession
 */

registerTypeScriptTestHooks();

const { SessionAuth, retireLegacySessionIdentity } =
  await import("../src/session/sessionAuth.ts");
const { SessionApiError } = await import("../src/services/sessionApi.ts");
const {
  createEmptySessionState,
  createIndexedDbSessionStore,
  SessionStorageError,
} = await import("../src/session/sessionStore.ts");
const { createUserBoundAuthTokenProvider } =
  await import("../src/services/authApi.ts");
const { submitMoveViaApi } = await import("../src/services/gameplayApi.ts");
const { isLogoutRecoveryRequired, setLogoutRecoveryRequired } =
  await import("../src/session/logoutRecovery.ts");

const { createLogoutActions } =
  await import("../src/session/logoutOrchestrator.ts");

test.afterEach(() => setLogoutRecoveryRequired(false));

/**
 * @template [T=void]
 * @returns {PromiseWithResolvers<T>}
 */
const deferred = () => {
  return Promise.withResolvers();
};

const flush = () => new Promise((resolve) => setImmediate(resolve));
/** @returns {StoredSession} */
const createSession = () => ({
  sessionId: crypto.randomUUID(),
  refreshSecret: Buffer.from(
    crypto.getRandomValues(new Uint8Array(32)),
  ).toString("base64url"),
  revokeSecret: Buffer.from(
    crypto.getRandomValues(new Uint8Array(32)),
  ).toString("base64url"),
  uid: null,
});

/** @returns {import("../src/session/sessionStore.ts").SessionStore & { read(): import("../src/session/sessionStore.ts").SessionState }} */
function memoryStore(initial = createEmptySessionState()) {
  let state = structuredClone(initial);
  let queue = Promise.resolve();
  return {
    read: () => structuredClone(state),
    update(change) {
      const operation = queue.then(() => {
        state = structuredClone(change(structuredClone(state)));
        return structuredClone(state);
      });
      queue = operation.then(
        () => undefined,
        () => undefined,
      );
      return operation;
    },
  };
}

function harness() {
  let now = 1_000_000;
  let tokenNumber = 0;
  /** @type {Map<string, PersistedSession>} */
  const sessions = new Map();
  /** @type {Set<string>} */
  const revoked = new Set();
  /** @type {StoredSession[]} */
  const creates = [];
  /** @type {string[]} */
  const refreshes = [];
  /** @type {import("../src/session/sessionStore.ts").SessionRevocation[]} */
  const revokes = [];
  const store = memoryStore();
  /** @type {Set<string>} */
  const pendingLogouts = new Set();
  /** @type {NonNullable<SessionAuthDependencies["logoutIntents"]>} */
  const logoutIntents = {
    has: (generation) => pendingLogouts.has(generation),
    add: (generation) => {
      pendingLogouts.add(generation);
      return true;
    },
    remove: (generation) => pendingLogouts.delete(generation),
  };
  /** @param {PersistedSession} session @returns {import("../src/services/sessionApi.ts").SessionTokenResult} */
  const token = (session) => ({
    ok: true,
    uid: session.uid,
    sessionId: session.sessionId,
    accessToken: `token-${++tokenNumber}`,
    accessExpiresAtMs: now + 300_000,
    accessDeadlineMs: now + 300_000,
  });
  /** @type {SessionAuthDependencies["api"]} */
  const api = {
    async create(session) {
      creates.push(structuredClone(session));
      if (revoked.has(session.sessionId))
        throw new SessionApiError("session-revoked", "revoked");
      let persisted = sessions.get(session.sessionId);
      if (!persisted) {
        persisted = {
          ...session,
          uid: `m${String(sessions.size + 1).padStart(27, "0")}`,
        };
        sessions.set(session.sessionId, persisted);
      }
      assert.equal(session.refreshSecret, persisted.refreshSecret);
      assert.equal(session.revokeSecret, persisted.revokeSecret);
      return token(persisted);
    },
    async refresh(session) {
      refreshes.push(session.sessionId);
      if (revoked.has(session.sessionId))
        throw new SessionApiError("session-revoked", "revoked");
      return token(required(sessions.get(session.sessionId)));
    },
    async revoke(session) {
      revokes.push(structuredClone(session));
      revoked.add(session.sessionId);
    },
  };
  /** @param {Partial<SessionAuthDependencies>} [overrides] */
  const make = (overrides = {}) =>
    new SessionAuth({
      store,
      logoutIntents,
      api,
      now: () => now,
      createSession,
      newGeneration: () => crypto.randomUUID(),
      ...overrides,
    });
  return {
    make,
    api,
    store,
    logoutIntents,
    creates,
    refreshes,
    revokes,
    revoked,
    sessions,
    token,
    advance: (/** @type {number} */ ms) => {
      now += ms;
    },
  };
}

/**
 * @typedef {Parameters<typeof createLogoutActions>[0]} LogoutDependencies
 * @param {Pick<LogoutDependencies, "sessionAuth" | "reloadAfterLogout"> & Partial<LogoutDependencies>} dependencies
 */
function logoutActions(dependencies) {
  const unexpected = () => assert.fail("unexpected logout side effect");
  return createLogoutActions({
    createSignalId: unexpected,
    armPendingLogoutWipe: unexpected,
    broadcastLogoutSignal: unexpected,
    clearClientPersistenceForLogout: unexpected,
    ...dependencies,
  });
}

/** @param {InstanceType<typeof SessionAuth>} auth @param {string} key @returns {unknown} */
function privateState(auth, key) {
  return Reflect.get(auth, key);
}

/** @param {InstanceType<typeof SessionAuth>} auth @returns {Record<string, unknown>} */
function accessState(auth) {
  const access = privateState(auth, "access");
  assert.ok(access !== null && typeof access === "object");
  return Object.fromEntries(Object.entries(access));
}

test("two tabs atomically share anonymous credentials and one server identity", async () => {
  const h = harness();
  const first = h.make();
  const second = h.make();
  await Promise.all([first.signInAnonymously(), second.signInAnonymously()]);
  assert.equal(
    required(readCurrentUser(first)).uid,
    required(readCurrentUser(second)).uid,
  );
  assert.equal(
    required(readCurrentUser(first)).sessionId,
    required(readCurrentUser(second)).sessionId,
  );
  assert.equal(h.sessions.size, 1);
  assert.ok(
    h.creates.every(
      (entry) => entry.sessionId === required(h.creates[0]).sessionId,
    ),
  );
  assert.notEqual(
    required(h.creates[0]).refreshSecret,
    required(h.creates[0]).revokeSecret,
  );
});

test("a lost create response replays the exact persisted credentials after reload", async () => {
  const h = harness();
  const create = h.api.create;
  let lost = true;
  h.api.create = async (session) => {
    const response = await create(session);
    if (lost) {
      lost = false;
      throw new SessionApiError("unavailable", "offline");
    }
    return response;
  };
  const first = h.make();
  await assert.rejects(first.signInAnonymously(), /offline/);
  assert.equal(readCurrentUser(first), null);
  const pending = h.store.read().session;
  assert.equal(required(pending).uid, null);
  const restored = h.make();
  await restored.signInAnonymously();
  assert.equal(
    required(readCurrentUser(restored)).sessionId,
    required(pending).sessionId,
  );
  assert.equal(h.sessions.size, 1);
  assert.deepEqual(h.creates[1], h.creates[0]);
});

test("bootstrap waits for storage and never creates a replacement on storage failure", async () => {
  const h = harness();
  /** @type {PromiseWithResolvers<import("../src/session/sessionStore.ts").SessionState>} */
  const pending = deferred();
  const auth = h.make({ store: { update: () => pending.promise } });
  const attempt = auth.signInAnonymously();
  await flush();
  assert.equal(h.creates.length, 0);
  pending.reject(new SessionStorageError());
  await assert.rejects(attempt, /Session storage is unavailable/);
  assert.equal(h.creates.length, 0);
  assert.equal(readCurrentUser(auth), null);
  await assert.rejects(
    createIndexedDbSessionStore(() => {
      throw new Error("blocked");
    }).update((state) => state),
    SessionStorageError,
  );
});

test("persistent sessions refresh after months inactive and preserve user identity", async () => {
  const h = harness();
  const first = h.make();
  await first.signInAnonymously();
  const uid = required(readCurrentUser(first)).uid;
  assert.equal(first.restoredSessionId, null);
  h.advance(400 * 24 * 60 * 60 * 1000);
  const restored = h.make();
  await restored.authStateReady();
  const user = readCurrentUser(restored);
  assert.equal(restored.restoredSessionId, required(user).sessionId);
  assert.equal(required(user).uid, uid);
  const token = await required(user).getIdToken();
  assert.match(token, /^token-/);
  assert.equal(readCurrentUser(restored), user);
  assert.equal(h.sessions.size, 1);
  assert.equal(h.refreshes.length, 1);
});

test("503 and offline refresh preserve durable credentials and current user", async () => {
  const h = harness();
  const auth = h.make();
  await auth.signInAnonymously();
  const user = readCurrentUser(auth);
  const state = h.store.read();
  h.api.refresh = async () => {
    throw new SessionApiError("unavailable", "offline");
  };
  await assert.rejects(required(user).getIdToken(true), /offline/);
  assert.equal(readCurrentUser(auth), user);
  assert.deepEqual(h.store.read().session, state.session);
  await auth.signInAnonymously();
  assert.equal(h.creates.length, 1);
});

test("cached token and socket lifetime age monotonically across wall-clock changes", async () => {
  const h = harness();
  const originalNow = Date.now;
  const auth = h.make();
  try {
    Date.now = () => originalNow() + 600_000;
    await auth.signInAnonymously();
    const user = readCurrentUser(auth);
    const token = await required(user).getIdToken();
    assert.equal(auth.getTokenRemainingMs(token), 300_000);
    Date.now = () => originalNow() - 600_000;
    h.advance(120_000);
    assert.equal(await required(user).getIdToken(), token);
    assert.equal(auth.getTokenRemainingMs(token), 180_000);
    assert.equal(h.refreshes.length, 0);
    h.advance(150_001);
    const fresh = await required(user).getIdToken();
    assert.notEqual(fresh, token);
    assert.equal(h.refreshes.length, 1);
    assert.equal(readCurrentUser(auth), user);
    assert.equal(auth.getTokenRemainingMs(fresh), 300_000);
    assert.equal(auth.getTokenRemainingMs(token), 0);
    await auth.signOut();
    assert.equal(auth.getTokenRemainingMs(fresh), 0);
  } finally {
    Date.now = originalNow;
  }
});

test("refresh is single-flight within a tab and independent across tabs", async () => {
  const h = harness();
  const first = h.make();
  await first.signInAnonymously();
  const second = h.make();
  await second.authStateReady();
  const wait = deferred();
  const refresh = h.api.refresh;
  h.api.refresh = async (session) => {
    await wait.promise;
    return refresh(session);
  };
  const tokens = [
    required(readCurrentUser(first)).getIdToken(true),
    required(readCurrentUser(first)).getIdToken(true),
    required(readCurrentUser(second)).getIdToken(true),
  ];
  await flush();
  wait.resolve();
  const results = await Promise.all(tokens);
  assert.equal(results[0], results[1]);
  assert.equal(h.refreshes.length, 2);
  assert.equal(h.revokes.length, 0);
});

/**
 * @param {AbortController} [controller]
 * @param {Parameters<InstanceType<typeof SessionAuth>["prepareInitialGame"]>[1]["selectionForUid"]} [selectionForUid]
 * @param {Parameters<InstanceType<typeof SessionAuth>["prepareInitialGame"]>[1]["onSessionBound"]} [onSessionBound]
 * @returns {Parameters<InstanceType<typeof SessionAuth>["prepareInitialGame"]>[1]}
 */
const initialGameOptions = (
  controller = new AbortController(),
  selectionForUid = () => "current",
  onSessionBound = undefined,
) => ({
  signal: controller.signal,
  selectionForUid,
  ...(onSessionBound === undefined ? {} : { onSessionBound }),
});
/** @param {import("../src/services/sessionApi.ts").SessionTokenReadResult} response @param {Parameters<SessionAuthDependencies["api"]["create"]>[1]} target @returns {import("../src/services/sessionApi.ts").SessionTokenReadResult} */
const attachInitialGame = (response, target) => {
  if (target) assert.ok("inviteId" in target);
  return {
    ...response,
    ...(target
      ? { gameBootstrap: { ...target, result: { ok: false, status: 404 } } }
      : {}),
  };
};

test("initial game intent joins anonymous creation without retaining game data in auth state", async () => {
  const h = harness();
  const auth = h.make();
  const create = h.api.create;
  /** @type {Array<(import("@mons/shared/session-bootstrap").SessionBootstrapTarget | import("@mons/shared/session-bootstrap").SessionEventBootstrapTarget) | undefined>} */
  const targets = [];
  /** @type {Array<import("../src/session/sessionAuth.ts").InitialGameSessionOwner>} */
  const owners = [];
  h.api.create = async (session, target) => {
    assert.deepEqual(owners, [
      { sessionId: session.sessionId, generation: auth.generation },
    ]);
    targets.push(target);
    return attachInitialGame(await create(session), target);
  };
  const prepared = auth.prepareInitialGame(
    "game-a",
    initialGameOptions(undefined, undefined, (owner) => owners.push(owner)),
  );
  await Promise.all([auth.signInAnonymously(), auth.signInAnonymously()]);
  const result = await prepared;
  assert.equal(result.user, readCurrentUser(auth));
  assert.deepEqual(result.bootstrap, { ok: false, status: 404 });
  assert.deepEqual(targets, [{ inviteId: "game-a", selection: "current" }]);
  assert.equal(h.creates.length, 1);
  assert.equal(h.refreshes.length, 0);
  assert.equal("gameBootstrap" in accessState(auth), false);
  assert.equal(JSON.stringify(h.store.read()).includes("gameBootstrap"), false);
  assert.equal(privateState(auth, "initialGameIntent"), null);
  assert.equal(owners.length, 1);
});

/**
 * @param {AbortController} [controller]
 * @param {Parameters<InstanceType<typeof SessionAuth>["prepareInitialEvent"]>[1]["onSessionBound"]} [onSessionBound]
 * @returns {Parameters<InstanceType<typeof SessionAuth>["prepareInitialEvent"]>[1]}
 */
const initialEventOptions = (
  controller = new AbortController(),
  onSessionBound = undefined,
) => ({
  signal: controller.signal,
  ...(onSessionBound === undefined ? {} : { onSessionBound }),
});
/** @param {import("../src/services/sessionApi.ts").SessionTokenReadResult} response @param {Parameters<SessionAuthDependencies["api"]["create"]>[1]} target @returns {import("../src/services/sessionApi.ts").SessionTokenReadResult} */
const attachInitialEvent = (response, target) => {
  if (target) assert.ok("eventId" in target);
  return {
    ...response,
    ...(target
      ? { eventBootstrap: { ...target, result: { ok: false, status: 503 } } }
      : {}),
  };
};

test("initial event intent enriches one anonymous creation without persisting event data", async () => {
  const h = harness();
  const auth = h.make();
  const create = h.api.create;
  /** @type {Array<(import("@mons/shared/session-bootstrap").SessionBootstrapTarget | import("@mons/shared/session-bootstrap").SessionEventBootstrapTarget) | undefined>} */
  const targets = [];
  /** @type {Array<import("../src/session/sessionAuth.ts").InitialGameSessionOwner>} */
  const owners = [];
  h.api.create = async (session, target) => {
    targets.push(target);
    assert.deepEqual(owners, [
      { sessionId: session.sessionId, generation: auth.generation },
    ]);
    return attachInitialEvent(await create(session), target);
  };
  const prepared = auth.prepareInitialEvent(
    "event-a",
    initialEventOptions(undefined, (owner) => owners.push(owner)),
  );
  await Promise.all([auth.signInAnonymously(), auth.signInAnonymously()]);
  const result = await prepared;
  assert.equal(result.user, readCurrentUser(auth));
  assert.deepEqual(result.bootstrap, { ok: false, status: 503 });
  assert.deepEqual(targets, [{ eventId: "event-a" }]);
  assert.equal(h.creates.length, 1);
  assert.equal(h.refreshes.length, 0);
  assert.equal("eventBootstrap" in accessState(auth), false);
  assert.equal(
    JSON.stringify(h.store.read()).includes("eventBootstrap"),
    false,
  );
  assert.equal(privateState(auth, "initialEventIntent"), null);
});

test("initial event enriches a cold shared refresh even when another auth listener requests the token", async () => {
  const h = harness();
  await h.make().signInAnonymously();
  const auth = h.make();
  const refresh = h.api.refresh;
  /** @type {Array<(import("@mons/shared/session-bootstrap").SessionBootstrapTarget | import("@mons/shared/session-bootstrap").SessionEventBootstrapTarget) | undefined>} */
  const targets = [];
  /** @type {Array<Promise<string>>} */
  const tokens = [];
  h.api.refresh = async (session, target) => {
    targets.push(target);
    return attachInitialEvent(await refresh(session), target);
  };
  auth.onAuthStateChanged((user) => {
    if (user) tokens.push(user.getIdToken(true), user.getIdToken());
  });
  const result = await auth.prepareInitialEvent(
    "event-a",
    initialEventOptions(),
  );
  await Promise.all(tokens);
  assert.deepEqual(targets, [{ eventId: "event-a" }]);
  assert.deepEqual(result.bootstrap, { ok: false, status: 503 });
  assert.equal(h.refreshes.length, 1);
  assert.equal("eventBootstrap" in accessState(auth), false);
});

test("valid memory tokens and already-dispatched refreshes do not force an event refresh", async () => {
  const h = harness();
  const warm = h.make();
  await warm.signInAnonymously();
  assert.equal(
    (await warm.prepareInitialEvent("event-a", initialEventOptions()))
      .bootstrap,
    null,
  );
  assert.equal(h.refreshes.length, 0);
  const cold = h.make();
  await cold.authStateReady();
  const gate = deferred();
  const refresh = h.api.refresh;
  /** @type {Array<(import("@mons/shared/session-bootstrap").SessionBootstrapTarget | import("@mons/shared/session-bootstrap").SessionEventBootstrapTarget) | undefined>} */
  const targets = [];
  h.api.refresh = async (session, target) => {
    targets.push(target);
    await gate.promise;
    return attachInitialEvent(await refresh(session), target);
  };
  const token = required(readCurrentUser(cold)).getIdToken();
  await flush();
  const prepared = cold.prepareInitialEvent("event-a", initialEventOptions());
  await flush();
  gate.resolve();
  await token;
  assert.equal((await prepared).bootstrap, null);
  assert.deepEqual(targets, [undefined]);
  assert.equal(h.refreshes.length, 1);
});

test("canceled event bootstrap drops its result while a shared session request still succeeds", async () => {
  const h = harness();
  await h.make().signInAnonymously();
  const auth = h.make();
  const gate = deferred();
  const refresh = h.api.refresh;
  h.api.refresh = async (session, target) => {
    await gate.promise;
    return attachInitialEvent(await refresh(session), target);
  };
  const controller = new AbortController();
  const prepared = auth.prepareInitialEvent(
    "event-a",
    initialEventOptions(controller),
  );
  const rejected = assert.rejects(prepared, /initial-event-bootstrap-canceled/);
  await flush();
  const token = required(readCurrentUser(auth)).getIdToken();
  controller.abort();
  await rejected;
  gate.resolve();
  assert.equal(await token, accessState(auth).accessToken);
  assert.equal(h.refreshes.length, 1);
  assert.equal("eventBootstrap" in accessState(auth), false);
  assert.equal(privateState(auth, "initialEventIntent"), null);
});

test("same-UID generation replacement rejects pending combined event data", async () => {
  const h = harness();
  await h.make().signInAnonymously();
  const auth = h.make();
  const gate = deferred();
  const refresh = h.api.refresh;
  h.api.refresh = async (session, target) => {
    const result = await refresh(session);
    await gate.promise;
    return attachInitialEvent(result, target);
  };
  const prepared = auth.prepareInitialEvent("event-a", initialEventOptions());
  const rejected = assert.rejects(prepared, /authentication-changed/);
  await flush();
  const previous = readCurrentUser(auth);
  await h.store.update((state) => ({
    ...state,
    generation: crypto.randomUUID(),
    revision: state.revision + 1,
  }));
  await auth.reconcile();
  assert.equal(required(readCurrentUser(auth)).uid, required(previous).uid);
  assert.notEqual(readCurrentUser(auth), previous);
  gate.resolve();
  await rejected;
  assert.equal(privateState(auth, "access"), null);
  assert.equal(privateState(auth, "initialEventIntent"), null);
});

test("a game intent wins over an event intent without mixing the session target", async () => {
  const h = harness();
  const auth = h.make();
  const create = h.api.create;
  /** @type {Array<(import("@mons/shared/session-bootstrap").SessionBootstrapTarget | import("@mons/shared/session-bootstrap").SessionEventBootstrapTarget) | undefined>} */
  const targets = [];
  h.api.create = async (session, target) => {
    targets.push(target);
    return attachInitialGame(await create(session), target);
  };
  const event = auth.prepareInitialEvent("event-a", initialEventOptions());
  const game = auth.prepareInitialGame("game-a", initialGameOptions());
  const [eventResult, gameResult] = await Promise.all([event, game]);
  assert.equal(eventResult.bootstrap, null);
  assert.deepEqual(gameResult.bootstrap, { ok: false, status: 404 });
  assert.deepEqual(targets, [{ inviteId: "game-a", selection: "current" }]);
  assert.equal(h.creates.length, 1);
});

test("canceling a game during session binding leaves the shared request available to the event", async () => {
  const h = harness();
  const auth = h.make();
  const create = h.api.create;
  h.api.create = async (session, target) => {
    assert.deepEqual(target, { eventId: "event-a" });
    return attachInitialEvent(await create(session), target);
  };
  const controller = new AbortController();
  const game = auth.prepareInitialGame(
    "game-a",
    initialGameOptions(controller, undefined, () => controller.abort()),
  );
  const event = auth.prepareInitialEvent("event-a", initialEventOptions());
  await assert.rejects(game, /initial-game-bootstrap-canceled/);
  assert.deepEqual((await event).bootstrap, { ok: false, status: 503 });
  assert.equal(h.creates.length, 1);
  assert.equal(h.refreshes.length, 0);
});

for (const phase of ["before allocation", "after dispatch"]) {
  test(`initial preparation binds an anonymous request joined ${phase}`, async () => {
    const h = harness();
    const allocationStarted = deferred();
    const allocationGate = deferred();
    let holdAllocation = false;
    const auth = h.make({
      store: {
        async update(change) {
          if (holdAllocation) {
            holdAllocation = false;
            allocationStarted.resolve();
            await allocationGate.promise;
          }
          return h.store.update(change);
        },
      },
    });
    await auth.authStateReady();
    /** @type {PromiseWithResolvers<StoredSession>} */
    const requested = deferred();
    const responseGate = deferred();
    const create = h.api.create;
    /** @type {Array<import("../src/session/sessionAuth.ts").InitialGameSessionOwner>} */
    const owners = [];
    /** @type {Array<(import("@mons/shared/session-bootstrap").SessionBootstrapTarget | import("@mons/shared/session-bootstrap").SessionEventBootstrapTarget) | undefined>} */
    const targets = [];
    h.api.create = async (session, target) => {
      targets.push(target);
      requested.resolve(session);
      await responseGate.promise;
      return attachInitialGame(await create(session), target);
    };
    holdAllocation = phase === "before allocation";
    const creation = auth.signInAnonymously();
    try {
      if (holdAllocation) await allocationStarted.promise;
      else await requested.promise;
      const prepared = auth.prepareInitialGame(
        "game-a",
        initialGameOptions(undefined, undefined, (owner) => owners.push(owner)),
      );
      await flush();
      allocationGate.resolve();
      const session = await requested.promise;
      await flush();
      assert.equal(readCurrentUser(auth), null);
      assert.deepEqual(owners, [
        { sessionId: session.sessionId, generation: auth.generation },
      ]);
      assert.deepEqual(targets, [
        phase === "before allocation"
          ? { inviteId: "game-a", selection: "current" }
          : undefined,
      ]);
      responseGate.resolve();
      await creation;
      const result = await prepared;
      assert.equal(result.user, readCurrentUser(auth));
      assert.deepEqual(
        result.bootstrap,
        phase === "before allocation" ? { ok: false, status: 404 } : null,
      );
      assert.equal(owners.length, 1);
      assert.equal(h.creates.length, 1);
      assert.equal(h.refreshes.length, 0);
    } finally {
      allocationGate.resolve();
      responseGate.resolve();
      await creation.catch(() => undefined);
    }
  });
}

test("ownership remains bound without a game target and cannot enrich a replacement token request", async () => {
  const h = harness();
  const auth = h.make();
  /** @type {PromiseWithResolvers<StoredSession>} */
  const requested = deferred();
  const responseGate = deferred();
  const create = h.api.create;
  const refresh = h.api.refresh;
  /** @type {Array<import("../src/session/sessionAuth.ts").InitialGameSessionOwner>} */
  const owners = [];
  /** @type {Array<(import("@mons/shared/session-bootstrap").SessionBootstrapTarget | import("@mons/shared/session-bootstrap").SessionEventBootstrapTarget) | undefined>} */
  const refreshTargets = [];
  h.api.create = async (session, target) => {
    assert.equal(target, undefined);
    requested.resolve(session);
    await responseGate.promise;
    return create(session);
  };
  h.api.refresh = async (session, target) => {
    refreshTargets.push(target);
    return refresh(session);
  };
  const prepared = auth.prepareInitialGame(
    "bad/invite",
    initialGameOptions(undefined, undefined, (owner) => owners.push(owner)),
  );
  const rejected = assert.rejects(prepared, /authentication-changed/);
  try {
    const original = await requested.promise;
    const originalGeneration = auth.generation;
    const replacement = { ...createSession(), uid: "b".repeat(28) };
    h.sessions.set(replacement.sessionId, replacement);
    await h.store.update((state) => ({
      ...state,
      session: replacement,
      generation: crypto.randomUUID(),
      revision: state.revision + 1,
    }));
    await auth.reconcile();
    const replacementUser = readCurrentUser(auth);
    assert.ok(await required(replacementUser).getIdToken());
    assert.deepEqual(refreshTargets, [undefined]);
    assert.deepEqual(owners, [
      { sessionId: original.sessionId, generation: originalGeneration },
    ]);
    responseGate.resolve();
    await rejected;
    assert.equal(readCurrentUser(auth), replacementUser);
    assert.equal(accessState(auth).sessionId, replacement.sessionId);
  } finally {
    responseGate.resolve();
    await rejected;
  }
});

test("a cold session refresh attaches the initial intent even when an auth listener requests a token first", async () => {
  const h = harness();
  await h.make().signInAnonymously();
  const auth = h.make();
  const refresh = h.api.refresh;
  /** @type {Array<(import("@mons/shared/session-bootstrap").SessionBootstrapTarget | import("@mons/shared/session-bootstrap").SessionEventBootstrapTarget) | undefined>} */
  const targets = [];
  /** @type {Array<Promise<string>>} */
  const tokens = [];
  h.api.refresh = async (session, target) => {
    targets.push(target);
    return attachInitialGame(await refresh(session), target);
  };
  auth.onAuthStateChanged((user) => {
    if (user) tokens.push(user.getIdToken(true), user.getIdToken());
  });
  const result = await auth.prepareInitialGame(
    "game-a",
    initialGameOptions(undefined, () => "approved"),
  );
  await Promise.all(tokens);
  assert.equal(result.user, readCurrentUser(auth));
  assert.equal(result.selection, "approved");
  assert.deepEqual(result.bootstrap, { ok: false, status: 404 });
  assert.deepEqual(targets, [{ inviteId: "game-a", selection: "approved" }]);
  assert.equal(h.refreshes.length, 1);
  assert.equal("gameBootstrap" in accessState(auth), false);
});

test("valid memory tokens skip combined refresh and already-dispatched refreshes are reused", async () => {
  const h = harness();
  const first = h.make();
  /** @type {Array<import("../src/session/sessionAuth.ts").InitialGameSessionOwner>} */
  const warmOwners = [];
  await first.signInAnonymously();
  assert.equal(
    (
      await first.prepareInitialGame(
        "game-a",
        initialGameOptions(undefined, undefined, (owner) =>
          warmOwners.push(owner),
        ),
      )
    ).bootstrap,
    null,
  );
  assert.deepEqual(warmOwners, [
    {
      sessionId: required(readCurrentUser(first)).sessionId,
      generation: required(readCurrentUser(first)).generation,
    },
  ]);
  assert.equal(h.refreshes.length, 0);
  const auth = h.make();
  await auth.authStateReady();
  const wait = deferred();
  const refresh = h.api.refresh;
  /** @type {Array<(import("@mons/shared/session-bootstrap").SessionBootstrapTarget | import("@mons/shared/session-bootstrap").SessionEventBootstrapTarget) | undefined>} */
  const targets = [];
  h.api.refresh = async (session, target) => {
    targets.push(target);
    await wait.promise;
    return attachInitialGame(await refresh(session), target);
  };
  const token = required(readCurrentUser(auth)).getIdToken();
  await flush();
  const prepared = auth.prepareInitialGame("game-a", initialGameOptions());
  await flush();
  wait.resolve();
  await token;
  assert.equal((await prepared).bootstrap, null);
  assert.deepEqual(targets, [undefined]);
  assert.equal(h.refreshes.length, 1);
});

test("a concurrent forced refresh with a valid memory token does not claim the initial game", async () => {
  const h = harness();
  const auth = h.make();
  await auth.signInAnonymously();
  const refresh = h.api.refresh;
  /** @type {Array<(import("@mons/shared/session-bootstrap").SessionBootstrapTarget | import("@mons/shared/session-bootstrap").SessionEventBootstrapTarget) | undefined>} */
  const targets = [];
  h.api.refresh = async (session, target) => {
    targets.push(target);
    return attachInitialGame(await refresh(session), target);
  };
  const prepared = auth.prepareInitialGame("game-a", initialGameOptions());
  await required(readCurrentUser(auth)).getIdToken(true);
  assert.equal((await prepared).bootstrap, null);
  assert.deepEqual(targets, [undefined]);
});

test("route cancellation drops its game while a shared refresh still serves token callers", async () => {
  const h = harness();
  await h.make().signInAnonymously();
  const auth = h.make();
  const wait = deferred();
  const refresh = h.api.refresh;
  h.api.refresh = async (session, target) => {
    await wait.promise;
    return attachInitialGame(await refresh(session), target);
  };
  const controller = new AbortController();
  const prepared = auth.prepareInitialGame(
    "game-a",
    initialGameOptions(controller),
  );
  const rejected = assert.rejects(prepared, /initial-game-bootstrap-canceled/);
  await flush();
  const token = required(readCurrentUser(auth)).getIdToken(true);
  controller.abort();
  await rejected;
  wait.resolve();
  assert.equal(await token, accessState(auth).accessToken);
  assert.equal(h.refreshes.length, 1);
  assert.equal("gameBootstrap" in accessState(auth), false);
  assert.equal(privateState(auth, "initialGameIntent"), null);
});

test("canceling before dispatch omits game input without aborting ordinary session creation", async () => {
  const h = harness();
  const auth = h.make();
  const create = h.api.create;
  /** @type {Array<(import("@mons/shared/session-bootstrap").SessionBootstrapTarget | import("@mons/shared/session-bootstrap").SessionEventBootstrapTarget) | undefined>} */
  const targets = [];
  /** @type {Array<import("../src/session/sessionAuth.ts").InitialGameSessionOwner>} */
  const owners = [];
  h.api.create = async (session, target) => {
    targets.push(target);
    return create(session);
  };
  const controller = new AbortController();
  const prepared = auth.prepareInitialGame(
    "game-a",
    initialGameOptions(controller, undefined, (owner) => owners.push(owner)),
  );
  controller.abort();
  await assert.rejects(prepared, /initial-game-bootstrap-canceled/);
  await auth.signInAnonymously();
  assert.deepEqual(targets, [undefined]);
  assert.deepEqual(owners, []);
  assert.ok(readCurrentUser(auth));
});

test("canceling a bound anonymous preparation preserves the shared creation", async () => {
  const h = harness();
  const auth = h.make();
  /** @type {PromiseWithResolvers<StoredSession>} */
  const requested = deferred();
  const responseGate = deferred();
  const create = h.api.create;
  /** @type {Array<import("../src/session/sessionAuth.ts").InitialGameSessionOwner>} */
  const owners = [];
  /** @type {Array<(import("@mons/shared/session-bootstrap").SessionBootstrapTarget | import("@mons/shared/session-bootstrap").SessionEventBootstrapTarget) | undefined>} */
  const targets = [];
  h.api.create = async (session, target) => {
    targets.push(target);
    requested.resolve(session);
    await responseGate.promise;
    return attachInitialGame(await create(session), target);
  };
  const controller = new AbortController();
  const prepared = auth.prepareInitialGame(
    "game-a",
    initialGameOptions(controller, undefined, (owner) => owners.push(owner)),
  );
  const rejected = assert.rejects(prepared, /initial-game-bootstrap-canceled/);
  const creation = auth.signInAnonymously();
  try {
    const session = await requested.promise;
    assert.deepEqual(owners, [
      { sessionId: session.sessionId, generation: auth.generation },
    ]);
    controller.abort();
    await rejected;
    responseGate.resolve();
    await creation;
    assert.equal(required(readCurrentUser(auth)).sessionId, session.sessionId);
    assert.equal(
      await required(readCurrentUser(auth)).getIdToken(),
      accessState(auth).accessToken,
    );
    assert.deepEqual(targets, [{ inviteId: "game-a", selection: "current" }]);
    assert.equal(owners.length, 1);
    assert.equal(h.creates.length, 1);
    assert.equal(h.refreshes.length, 0);
    assert.equal(privateState(auth, "initialGameIntent"), null);
  } finally {
    responseGate.resolve();
    await creation.catch(() => undefined);
  }
});

test("a pending rematch-end appearing during session refresh discards the current-match result", async () => {
  const h = harness();
  await h.make().signInAnonymously();
  const auth = h.make();
  const wait = deferred();
  const refresh = h.api.refresh;
  /** @type {import("@mons/shared/session-bootstrap").SessionBootstrapTarget["selection"]} */
  let selection = "current";
  /** @type {Parameters<SessionAuthDependencies["api"]["refresh"]>[1]} */
  let requested;
  h.api.refresh = async (session, target) => {
    requested = target;
    await wait.promise;
    return attachInitialGame(await refresh(session), target);
  };
  const prepared = auth.prepareInitialGame(
    "game-a",
    initialGameOptions(undefined, () => selection),
  );
  await flush();
  selection = "approved";
  wait.resolve();
  const result = await prepared;
  const selectedTarget = required(requested);
  assert.ok("selection" in selectedTarget);
  assert.equal(selectedTarget.selection, "current");
  assert.equal(result.selection, "approved");
  assert.equal(result.bootstrap, null);
  assert.equal(h.refreshes.length, 1);
});

test("logout and same-UID generation replacement reject in-flight combined game data", async () => {
  for (const replacement of [false, true]) {
    const h = harness();
    await h.make().signInAnonymously();
    const auth = h.make();
    const wait = deferred();
    const refresh = h.api.refresh;
    h.api.refresh = async (session, target) => {
      const result = await refresh(session);
      await wait.promise;
      return attachInitialGame(result, target);
    };
    const prepared = auth.prepareInitialGame("game-a", initialGameOptions());
    const rejected = assert.rejects(prepared, /authentication-changed/);
    await flush();
    const original = readCurrentUser(auth);
    if (replacement) {
      await h.store.update((state) => ({
        ...state,
        generation: crypto.randomUUID(),
        revision: state.revision + 1,
      }));
      await auth.reconcile();
      assert.equal(required(readCurrentUser(auth)).uid, required(original).uid);
      assert.notEqual(readCurrentUser(auth), original);
    } else {
      await auth.signOut();
    }
    wait.resolve();
    await rejected;
    assert.equal(privateState(auth, "access"), null);
    assert.equal(privateState(auth, "initialGameIntent"), null);
  }
});

test("logout revokes an in-flight create before it can publish a user", async () => {
  const h = harness();
  const wait = deferred();
  const create = h.api.create;
  h.api.create = async (session) => {
    await wait.promise;
    return create(session);
  };
  const auth = h.make();
  const attempt = auth.signInAnonymously();
  await flush();
  const pending = h.store.read().session;
  await auth.signOut();
  await auth.flushRevocations();
  assert.equal(readCurrentUser(auth), null);
  assert.equal(h.store.read().session, null);
  assert.equal(h.revoked.has(required(pending).sessionId), true);
  wait.resolve();
  await assert.rejects(attempt, /revoked/);
  assert.equal(readCurrentUser(auth), null);
  assert.equal(h.store.read().session, null);
});

test("a delayed successful create cannot restore credentials after logout", async () => {
  const h = harness();
  const wait = deferred();
  const create = h.api.create;
  h.api.create = async (session) => {
    const response = await create(session);
    await wait.promise;
    return response;
  };
  const auth = h.make();
  const attempt = auth.signInAnonymously();
  await flush();
  await auth.signOut();
  wait.resolve();
  await assert.rejects(attempt, /authentication-changed/);
  assert.equal(h.store.read().session, null);
});

test("logout during refresh invalidates bound token providers and cannot resurrect auth", async () => {
  const h = harness();
  const auth = h.make();
  await auth.signInAnonymously();
  const user = readCurrentUser(auth);
  const provider = createUserBoundAuthTokenProvider(required(user), () =>
    readCurrentUser(auth),
  );
  /** @type {PromiseWithResolvers<import("../src/services/sessionApi.ts").SessionTokenReadResult>} */
  const wait = deferred();
  const response = h.token(required(h.sessions.get(required(user).sessionId)));
  h.api.refresh = () => wait.promise;
  const token = provider(true);
  await flush();
  await auth.signOut();
  wait.resolve(response);
  await assert.rejects(token, /authentication-changed/);
  assert.equal(readCurrentUser(auth), null);
  assert.equal(h.store.read().session, null);
  assert.throws(provider.assertCurrentUser, /authentication-changed/);
});

test("offline logout retains only a revoke capability and retries it after reload", async () => {
  const h = harness();
  const auth = h.make();
  await auth.signInAnonymously();
  const oldSession = h.store.read().session;
  const revoke = h.api.revoke;
  h.api.revoke = async () => {
    throw new Error("offline");
  };
  await auth.signOut();
  await auth.flushRevocations();
  const state = h.store.read();
  assert.equal(state.session, null);
  assert.deepEqual(state.revocations, [
    {
      sessionId: required(oldSession).sessionId,
      revokeSecret: required(oldSession).revokeSecret,
    },
  ]);
  assert.equal(
    JSON.stringify(state).includes(required(oldSession).refreshSecret),
    false,
  );
  h.api.revoke = revoke;
  const restored = h.make();
  await restored.authStateReady();
  await restored.flushRevocations();
  assert.deepEqual(h.store.read().revocations, []);
  assert.equal(h.revoked.has(required(oldSession).sessionId), true);
});

test("a missed logout broadcast is discovered before cached-token reuse", async () => {
  const h = harness();
  const first = h.make();
  await first.signInAnonymously();
  const second = h.make();
  await second.authStateReady();
  const user = readCurrentUser(second);
  await required(user).getIdToken();
  await first.signOut();
  await assert.rejects(required(user).getIdToken(), /authentication-changed/);
  assert.equal(readCurrentUser(second), null);
});

test("a live move checks persistent session changes even without a tab notification", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    assert.fail("unexpected HTTP fallback"),
  );
  for (const change of [
    "logout",
    "cleared",
    "generation",
    "intent",
    "fallback",
  ]) {
    const h = harness();
    const first = h.make();
    await first.signInAnonymously();
    const second = h.make();
    await second.authStateReady();
    const user = required(readCurrentUser(second));
    const provider = createUserBoundAuthTokenProvider(
      user,
      () => second.currentUser,
    );
    await provider(false);
    const refreshes = h.refreshes.length;
    const updates = t.mock.method(h.store, "update");
    let sent = 0;
    const move = () =>
      submitMoveViaApi(
        {
          inviteId: "invite",
          matchId: "invite",
          playerId: user.uid,
          previousFlatMovesString: "",
          flatMovesString: "a",
          fen: "after",
          previousStates: [{ moveCount: 0, fen: "initial" }],
        },
        provider,
        {
          signal: new AbortController().signal,
          socket: {
            async submitMove(command) {
              sent++;
              if (change === "fallback" && sent === 2) {
                await first.signOut();
                return null;
              }
              return {
                ok: true,
                inviteId: command.inviteId,
                matchId: command.matchId,
                actorUid: command.playerId,
                outcome: "applied",
              };
            },
          },
        },
      );
    await move();
    assert.equal(sent, 1);
    assert.equal(updates.mock.callCount(), 1);
    assert.equal(h.refreshes.length, refreshes);
    if (change === "logout") await first.signOut();
    if (change === "cleared")
      await h.store.update(() => createEmptySessionState());
    if (change === "intent") h.logoutIntents.add(user.generation);
    if (change === "generation")
      await h.store.update((state) => ({
        ...state,
        generation: crypto.randomUUID(),
        revision: state.revision + 1,
      }));

    await assert.rejects(move(), /authentication-changed/, change);
    assert.equal(sent, change === "fallback" ? 2 : 1, change);
    assert.notEqual(second.currentUser, user, change);
  }
});

test("cleared storage retires old handles and explicit sign-in initializes a reloadable replacement", async () => {
  const h = harness();
  let initializations = 0;
  const initializeIdentity = () => {
    initializations++;
  };
  const auth = h.make({ initializeIdentity });
  await auth.signInAnonymously();
  const oldUser = readCurrentUser(auth);
  await auth.flushRevocations();
  await h.store.update(() => createEmptySessionState());

  await assert.rejects(
    required(oldUser).getIdToken(),
    /authentication-changed/,
  );
  assert.equal(readCurrentUser(auth), null);
  assert.equal(auth.restoredSessionId, null);
  h.advance(24 * 60 * 60 * 1000);
  await assert.rejects(
    required(oldUser).getIdToken(true),
    /authentication-changed/,
  );
  assert.equal(h.refreshes.length, 0);
  assert.equal(h.creates.length, 1);
  assert.equal(h.store.read().session, null);

  await auth.signInAnonymously();
  const replacement = readCurrentUser(auth);
  assert.notEqual(required(replacement).uid, required(oldUser).uid);
  assert.equal(h.store.read().initialized, true);
  assert.equal(initializations, 2);
  const reloaded = h.make({ initializeIdentity });
  await reloaded.authStateReady();
  assert.equal(
    required(readCurrentUser(reloaded)).uid,
    required(replacement).uid,
  );
  assert.equal(initializations, 2);
});

test("a recreated database from another tab supersedes a higher old revision", async () => {
  const h = harness();
  const first = h.make();
  await first.signInAnonymously();
  await h.store.update((state) => ({ ...state, revision: 100 }));
  await first.reconcile();
  const oldUser = readCurrentUser(first);
  await h.store.update(() => createEmptySessionState());
  const replacement = h.make();
  await replacement.signInAnonymously();
  assert.ok(h.store.read().revision < 100);
  await assert.rejects(
    required(oldUser).getIdToken(),
    /authentication-changed/,
  );
  assert.equal(
    required(readCurrentUser(first)).uid,
    required(readCurrentUser(replacement)).uid,
  );
  await required(readCurrentUser(first)).getIdToken();
  assert.deepEqual(h.refreshes, [
    required(readCurrentUser(replacement)).sessionId,
  ]);
});

test("a tab invalidated by storage clearing can adopt a later replacement notification", async () => {
  const h = harness();
  let initializations = 0;
  const initializeIdentity = () => {
    initializations++;
  };
  const first = h.make({ initializeIdentity });
  await first.signInAnonymously();
  const oldUser = readCurrentUser(first);
  await first.flushRevocations();
  await h.store.update(() => createEmptySessionState());
  await assert.rejects(
    required(oldUser).getIdToken(),
    /authentication-changed/,
  );
  const replacement = h.make({ initializeIdentity });
  await replacement.signInAnonymously();
  await first.reconcile();
  assert.equal(
    required(readCurrentUser(first)).uid,
    required(readCurrentUser(replacement)).uid,
  );
  assert.equal(initializations, 2);
  assert.equal(h.creates.length, 2);
});

test("delayed storage completion cannot overwrite a subsequently observed session or its token cache", async () => {
  const h = harness();
  const held = deferred();
  const release = deferred();
  let hold = true;
  const update = h.store.update.bind(h.store);
  h.store.update = (change) => {
    let created = false;
    const result = update((state) => {
      const next = change(state);
      created = !state.session?.uid && !!next.session?.uid;
      return next;
    });
    return result.then(async (state) => {
      if (created && hold) {
        hold = false;
        held.resolve();
        await release.promise;
      }
      return state;
    });
  };
  const first = h.make();
  const creation = first.signInAnonymously();
  await held.promise;
  await h.store.update((state) => ({
    ...state,
    session: null,
    generation: crypto.randomUUID(),
    revision: state.revision + 1,
  }));
  const replacement = h.make();
  await replacement.signInAnonymously();
  let reconciled = false;
  const reconciliation = first.reconcile().then(() => {
    reconciled = true;
  });
  await flush();
  assert.equal(reconciled, false);
  release.resolve();
  await Promise.all([creation, reconciliation]);
  assert.equal(
    required(readCurrentUser(first)).uid,
    required(readCurrentUser(replacement)).uid,
  );
  assert.notEqual(
    await required(readCurrentUser(first)).getIdToken(),
    "token-1",
  );
  assert.deepEqual(h.refreshes, [
    required(readCurrentUser(replacement)).sessionId,
  ]);
});

for (const source of ["local", "logout-signal", "pending-wipe-marker"]) {
  test(`${source} logout cleans once and ignores a repeated signal`, async () => {
    const auth = harness().make();
    await auth.signInAnonymously();
    const generation = required(auth.generation);
    const signal = {
      id: "logout",
      generation,
      cleanupMode: /** @type {const} */ ("thorough"),
    };
    /** @type {unknown[][]} */
    const events = [];
    const actions = logoutActions({
      sessionAuth: auth,
      createSignalId: () => signal.id,
      armPendingLogoutWipe: (...args) => events.push(["arm", ...args]),
      broadcastLogoutSignal: (...args) => events.push(["broadcast", ...args]),
      clearClientPersistenceForLogout: async (...args) => {
        events.push(["cleanup", ...args]);
        return true;
      },
      reloadAfterLogout: () => events.push(["reload"]),
    });
    if (source === "local") {
      await actions.performLogoutCleanupAndReload({
        cleanupMode: signal.cleanupMode,
      });
    } else {
      actions.handleLogoutSignal(
        signal,
        source === "pending-wipe-marker" ? { source } : undefined,
      );
      await flush();
    }
    actions.handleLogoutSignal(signal);
    await flush();
    assert.deepEqual(events, [
      ...(source !== "pending-wipe-marker"
        ? [["arm", "logout", "thorough", generation]]
        : []),
      ...(source === "local"
        ? [["broadcast", "logout", "thorough", generation]]
        : []),
      ["cleanup", "thorough", generation],
      ["reload"],
    ]);
  });
}

test("a superseded local logout finalizer reloads a stopped tab without clearing the replacement", async () => {
  const h = harness();
  const auth = h.make();
  await auth.signInAnonymously();
  await auth.signOut();
  const replacement = h.make();
  await replacement.signInAnonymously();
  const session = h.store.read().session;
  let reloads = 0;
  let cleanups = 0;
  const { performLogoutCleanupAndReload } = logoutActions({
    sessionAuth: auth,
    clearClientPersistenceForLogout: async () => {
      cleanups++;
    },
    reloadAfterLogout: () => {
      reloads++;
    },
  });
  await performLogoutCleanupAndReload();
  assert.equal(reloads, 1);
  assert.equal(cleanups, 0);
  assert.deepEqual(h.store.read().session, session);
  const reloaded = h.make();
  await reloaded.authStateReady();
  assert.equal(
    required(readCurrentUser(reloaded)).uid,
    required(readCurrentUser(replacement)).uid,
  );
});

for (const name of ["performLogoutCleanupAndReload", "handleLogoutSignal"]) {
  for (const supersededAt of ["relevance", "signOut"]) {
    test(`${name} reloads without cleanup when ${supersededAt} discovers a newer session`, async () => {
      const h = harness();
      const auth = h.make();
      await auth.signInAnonymously();
      const generation = required(auth.generation);
      const other = h.make();
      await other.authStateReady();
      const replacement = h.make();
      const isRelevant = auth.isLogoutRelevant.bind(auth);
      auth.isLogoutRelevant = async (target) => {
        const relevant = await isRelevant(target);
        await other.signOut(target);
        await replacement.signInAnonymously();
        if (supersededAt === "relevance") {
          await auth.reconcile();
          return isRelevant(target);
        }
        return relevant;
      };
      let reloads = 0;
      let cleanups = 0;
      const actions = logoutActions({
        sessionAuth: auth,
        reloadAfterLogout: () => reloads++,
        clearClientPersistenceForLogout: async () => cleanups++,
      });
      if (name === "handleLogoutSignal")
        actions.handleLogoutSignal({ id: "old-logout", generation });
      else await actions.performLogoutCleanupAndReload();
      await flush();
      assert.equal(reloads, 1);
      assert.equal(cleanups, 0);
      assert.equal(auth.canReloadAfterLogout, false);
      assert.equal(
        required(readCurrentUser(auth)).uid,
        required(readCurrentUser(replacement)).uid,
      );
      assert.equal(
        required(h.store.read().session).sessionId,
        required(readCurrentUser(replacement)).sessionId,
      );
      assert.equal(
        h.revoked.has(required(readCurrentUser(replacement)).sessionId),
        false,
      );
    });
  }

  test(
    `${name} reloads after logout when a new session appears before cleanup`,
    { timeout: 1000 },
    async () => {
      const h = harness();
      const auth = h.make();
      await auth.signInAnonymously();
      const generation = required(auth.generation);
      const replacement = h.make();
      const reloaded = deferred();
      let cleaned = false;
      const actions = logoutActions({
        sessionAuth: auth,
        createSignalId: () => "logout-id",
        armPendingLogoutWipe: () => {},
        broadcastLogoutSignal: () => {},
        clearClientPersistenceForLogout: async (_mode, target) => {
          await replacement.signInAnonymously();
          return auth.runLogoutCleanup(target, () => {
            cleaned = true;
          });
        },
        reloadAfterLogout: () => reloaded.resolve(),
      });
      if (name === "handleLogoutSignal")
        actions.handleLogoutSignal({ id: "logout-id", generation });
      else await actions.performLogoutCleanupAndReload();
      await reloaded.promise;
      assert.equal(cleaned, false);
      assert.equal(
        required(h.store.read().session).uid,
        required(readCurrentUser(replacement)).uid,
      );
    },
  );
}

test("a delayed logout or cleanup for an older generation preserves a new sign-in", async () => {
  const h = harness();
  const first = h.make();
  await first.signInAnonymously();
  const generation = required(first.generation);
  await first.signOut();
  const second = h.make();
  await second.signInAnonymously();
  const nextSession = h.store.read().session;
  assert.equal(await first.isLogoutRelevant(generation), false);
  await first.signOut(generation);
  let cleaned = false;
  assert.equal(
    await first.runLogoutCleanup(generation, () => {
      cleaned = true;
    }),
    false,
  );
  assert.equal(cleaned, false);
  assert.deepEqual(h.store.read().session, nextSession);
});

for (const name of ["performLogoutCleanupAndReload", "handleLogoutSignal"]) {
  for (const failureAt of ["open", "commit"]) {
    test(`${name} preserves failed logout intent across reload after a storage ${failureAt} failure`, async () => {
      const h = harness();
      const auth = h.make();
      await auth.signInAnonymously();
      await auth.flushRevocations();
      const user = readCurrentUser(auth);
      const update = h.store.update.bind(h.store);
      h.store.update = (change) => {
        if (failureAt === "commit") change(h.store.read());
        return Promise.reject(new SessionStorageError());
      };
      await assert.rejects(auth.signOut(), SessionStorageError);
      let reloads = 0;
      const actions = logoutActions({
        sessionAuth: auth,
        reloadAfterLogout: () => reloads++,
      });
      if (name === "handleLogoutSignal") {
        actions.handleLogoutSignal({
          id: "failed-logout",
          generation: required(user).generation,
        });
        await flush();
      } else {
        await assert.rejects(async () => {
          await actions.performLogoutCleanupAndReload();
        }, SessionStorageError);
      }
      assert.equal(reloads, 1);
      assert.equal(
        required(h.store.read().session).sessionId,
        required(user).sessionId,
      );
      assert.equal(h.logoutIntents.has(required(user).generation), true);
      h.store.update = update;
      const reloaded = h.make();
      /** @type {Array<import("../src/session/sessionAuth.ts").SessionUser | null>} */
      const observed = [];
      reloaded.onAuthStateChanged((value) => observed.push(value));
      await reloaded.authStateReady();
      assert.deepEqual(observed, [null]);
      assert.equal(reloaded.restoredSessionId, null);
      assert.equal(h.store.read().session, null);
      assert.equal(h.logoutIntents.has(required(user).generation), false);
      await reloaded.flushRevocations();
      assert.equal(h.revoked.has(required(user).sessionId), true);
      await reloaded.signInAnonymously();
      assert.notEqual(
        required(readCurrentUser(reloaded)).uid,
        required(user).uid,
      );
    });
  }

  test(`${name} does not reload when both logout persistence mechanisms fail`, async () => {
    const h = harness();
    h.logoutIntents.add = () => false;
    const auth = h.make();
    await auth.signInAnonymously();
    await auth.flushRevocations();
    const generation = required(auth.generation);
    h.store.update = () => Promise.reject(new SessionStorageError());
    await assert.rejects(auth.signOut(), SessionStorageError);
    let reloads = 0;
    const actions = logoutActions({
      sessionAuth: auth,
      reloadAfterLogout: () => reloads++,
    });
    if (name === "handleLogoutSignal") {
      actions.handleLogoutSignal({ id: "failed-logout", generation });
      await flush();
    } else {
      await assert.rejects(async () => {
        await actions.performLogoutCleanupAndReload();
      }, SessionStorageError);
    }
    assert.equal(reloads, 0);
    assert.equal(isLogoutRecoveryRequired(), true);
  });

  for (const failureAt of ["read", "signOut"]) {
    test(`${name} reloads a stopped tab when the ${failureAt} storage operation fails`, async () => {
      const h = harness();
      const auth = h.make();
      await auth.signInAnonymously();
      const generation = required(auth.generation);
      await auth.signOut();
      await auth.flushRevocations();
      const update = h.store.update.bind(h.store);
      let operations = 0;
      h.store.update = (change) => {
        if (++operations === (failureAt === "read" ? 1 : 2))
          return Promise.reject(new SessionStorageError());
        return update(change);
      };
      let reloads = 0;
      let cleanups = 0;
      const actions = logoutActions({
        sessionAuth: auth,
        clearClientPersistenceForLogout: async () => cleanups++,
        reloadAfterLogout: () => reloads++,
      });
      if (name === "handleLogoutSignal") {
        actions.handleLogoutSignal({ id: "logout-failed-storage", generation });
        await flush();
      } else {
        await assert.rejects(async () => {
          await actions.performLogoutCleanupAndReload();
        }, /Session storage is unavailable/);
      }
      assert.equal(reloads, 1);
      assert.equal(cleanups, 0);
      const reloaded = h.make();
      await reloaded.signInAnonymously();
      assert.ok(readCurrentUser(reloaded));
    });
  }

  test(`${name} does not reload a healthy newer session when a stale signal read fails`, async () => {
    const h = harness();
    const auth = h.make();
    await auth.signInAnonymously();
    const user = readCurrentUser(auth);
    h.store.update = () => Promise.reject(new SessionStorageError());
    let reloads = 0;
    const actions = logoutActions({
      sessionAuth: auth,
      reloadAfterLogout: () => reloads++,
    });
    if (name === "handleLogoutSignal") {
      actions.handleLogoutSignal({
        id: "old-logout",
        generation: crypto.randomUUID(),
      });
      await flush();
    } else {
      await assert.rejects(async () => {
        await actions.performLogoutCleanupAndReload();
      }, /Session storage is unavailable/);
    }
    assert.equal(reloads, 0);
    assert.equal(readCurrentUser(auth), user);
  });
}

test("same-UID replacement invalidates the old user object and bound provider", async () => {
  const h = harness();
  const auth = h.make();
  await auth.signInAnonymously();
  const firstUser = readCurrentUser(auth);
  const bound = createUserBoundAuthTokenProvider(required(firstUser), () =>
    readCurrentUser(auth),
  );
  await h.store.update((state) => ({
    ...state,
    generation: crypto.randomUUID(),
    revision: state.revision + 1,
  }));
  await auth.reconcile();
  assert.equal(required(readCurrentUser(auth)).uid, required(firstUser).uid);
  assert.notEqual(readCurrentUser(auth), firstUser);
  await assert.rejects(bound(false), /authentication-changed/);
});

test("a stale logout intent cannot overwrite a newer generation's pending logout", async () => {
  const h = harness();
  const first = h.make();
  await first.signInAnonymously();
  const oldGeneration = required(first.generation);
  await first.signOut();
  const second = h.make();
  await second.signInAnonymously();
  const user = readCurrentUser(second);
  await second.flushRevocations();
  const update = h.store.update.bind(h.store);
  h.store.update = () => Promise.reject(new SessionStorageError());
  await assert.rejects(second.signOut(), SessionStorageError);
  h.logoutIntents.add(oldGeneration);
  assert.equal(h.logoutIntents.has(required(user).generation), true);
  h.store.update = update;
  const reloaded = h.make();
  await reloaded.authStateReady();
  assert.equal(readCurrentUser(reloaded), null);
  await reloaded.flushRevocations();
  assert.equal(h.revoked.has(required(user).sessionId), true);
});

test("deferred logout retries failed identity cleanup before publishing a replacement", async () => {
  const h = harness();
  const original = h.make();
  await original.signInAnonymously();
  const user = readCurrentUser(original);
  h.logoutIntents.add(required(user).generation);
  let cleanupFails = true;
  let profileId = "old-profile";
  const reloaded = h.make({
    clearLogoutIdentity: () => {
      if (cleanupFails) throw new Error("identity-cleanup-unavailable");
      profileId = "";
    },
  });
  await assert.rejects(
    reloaded.authStateReady(),
    /identity-cleanup-unavailable/,
  );
  assert.equal(readCurrentUser(reloaded), null);
  assert.equal(
    required(h.store.read().session).sessionId,
    required(user).sessionId,
  );
  assert.equal(h.logoutIntents.has(required(user).generation), true);
  cleanupFails = false;
  await reloaded.authStateReady();
  assert.equal(profileId, "");
  assert.equal(readCurrentUser(reloaded), null);
  assert.equal(h.logoutIntents.has(required(user).generation), false);
  await reloaded.signInAnonymously();
  assert.notEqual(required(readCurrentUser(reloaded)).uid, required(user).uid);
});

test("a stale logout intent does not clear a replacement profile", async () => {
  const h = harness();
  const original = h.make();
  await original.signInAnonymously();
  const generation = required(original.generation);
  await original.signOut();
  const replacement = h.make();
  await replacement.signInAnonymously();
  h.logoutIntents.add(generation);
  let profileId = "replacement-profile";
  const reloaded = h.make({
    clearLogoutIdentity: () => {
      profileId = "";
    },
  });
  await reloaded.authStateReady();
  assert.equal(
    required(readCurrentUser(reloaded)).uid,
    required(readCurrentUser(replacement)).uid,
  );
  assert.equal(profileId, "replacement-profile");
});

test("logout can retire IndexedDB credentials when localStorage is unavailable", async () => {
  const h = harness();
  const auth = h.make();
  await auth.signInAnonymously();
  await auth.flushRevocations();
  const sessionId = required(readCurrentUser(auth)).sessionId;
  const has = h.logoutIntents.has;
  h.logoutIntents.add = () => false;
  h.logoutIntents.has = () => {
    throw new Error("localStorage unavailable");
  };
  assert.equal(await auth.signOut(), true);
  assert.equal(auth.canReloadAfterLogout, true);
  assert.equal(h.store.read().session, null);
  assert.equal(required(h.store.read().revocations[0]).sessionId, sessionId);
  h.logoutIntents.has = has;
  const reloaded = h.make();
  await reloaded.authStateReady();
  await reloaded.flushRevocations();
  assert.equal(h.revoked.has(sessionId), true);
});

test("a live tab that adopted a new generation ignores an old logout without detaching", async () => {
  const h = harness();
  const first = h.make();
  await first.signInAnonymously();
  const generation = required(first.generation);
  const live = h.make();
  await live.authStateReady();
  await first.signOut();
  const replacement = h.make();
  await replacement.signInAnonymously();
  await live.reconcile();
  const user = readCurrentUser(live);
  /** @type {Array<import("../src/session/sessionAuth.ts").SessionUser | null>} */
  const observed = [];
  live.onAuthStateChanged((value) => observed.push(value));
  await flush();
  assert.equal(await live.signOut(generation), false);
  assert.equal(readCurrentUser(live), user);
  assert.deepEqual(observed, [user]);
  assert.match(await required(user).getIdToken(), /^token-/);
});

test("a late logout that finds a new durable generation restores the current user", async () => {
  const h = harness();
  const first = h.make();
  await first.signInAnonymously();
  const generation = required(first.generation);
  const live = h.make();
  await live.authStateReady();
  await first.signOut();
  const replacement = h.make();
  await replacement.signInAnonymously();
  assert.equal(await live.signOut(generation), false);
  assert.equal(
    required(readCurrentUser(live)).uid,
    required(readCurrentUser(replacement)).uid,
  );
  assert.match(await required(readCurrentUser(live)).getIdToken(), /^token-/);
});

test("a replacement session refresh does not join an older user's pending refresh", async () => {
  const h = harness();
  const auth = h.make();
  await auth.signInAnonymously();
  const oldUser = readCurrentUser(auth);
  /** @type {PromiseWithResolvers<import("../src/services/sessionApi.ts").SessionTokenReadResult>} */
  const wait = deferred();
  const refresh = h.api.refresh;
  let first = true;
  h.api.refresh = (session) => {
    if (first) {
      first = false;
      return wait.promise;
    }
    return refresh(session);
  };
  const oldToken = required(oldUser).getIdToken(true);
  await flush();
  await h.store.update((state) => ({
    ...state,
    generation: crypto.randomUUID(),
    revision: state.revision + 1,
  }));
  await auth.reconcile();
  const newUser = readCurrentUser(auth);
  assert.match(await required(newUser).getIdToken(true), /^token-/);
  wait.resolve(h.token(required(h.sessions.get(required(oldUser).sessionId))));
  await assert.rejects(oldToken, /authentication-changed/);
  assert.equal(readCurrentUser(auth), newUser);
});

test("confirmed revocation clears the session without anonymous creation", async () => {
  const h = harness();
  const auth = h.make();
  await auth.signInAnonymously();
  const user = readCurrentUser(auth);
  const onChange = test.mock.fn();
  auth.onAuthStateChanged(onChange);
  h.revoked.add(required(user).sessionId);
  await assert.rejects(required(user).getIdToken(true), /revoked/);
  assert.equal(readCurrentUser(auth), null);
  assert.equal(h.store.read().session, null);
  assert.equal(h.creates.length, 1);
  assert.deepEqual(onChange.mock.calls.at(-1)?.arguments, [
    null,
    "session-revoked",
  ]);
});

test("a late refresh failure does not label another tab's logout as a revocation", async () => {
  const h = harness();
  const auth = h.make();
  await auth.signInAnonymously();
  const other = h.make();
  await other.authStateReady();
  const onChange = test.mock.fn();
  auth.onAuthStateChanged(onChange);
  h.api.refresh = async () => {
    await other.signOut();
    throw new SessionApiError("session-revoked", "revoked");
  };
  await assert.rejects(
    required(readCurrentUser(auth)).getIdToken(true),
    /revoked/,
  );
  assert.equal(readCurrentUser(auth), null);
  assert.deepEqual(onChange.mock.calls.at(-1)?.arguments, [null, undefined]);
});

test("revoked pending creation is retired and the next explicit attempt uses a new identity", async () => {
  const h = harness();
  const create = h.api.create;
  /** @type {string | undefined} */
  let blockedId;
  h.api.create = async (session) => {
    if (!blockedId) {
      blockedId = session.sessionId;
      h.revoked.add(blockedId);
    }
    return create(session);
  };
  const auth = h.make();
  await assert.rejects(auth.signInAnonymously(), /revoked/);
  assert.equal(readCurrentUser(auth), null);
  assert.equal(h.store.read().session, null);
  assert.equal(h.creates.length, 1);
  await auth.signInAnonymously();
  assert.notEqual(required(readCurrentUser(auth)).sessionId, blockedId);
  assert.equal(h.creates.length, 2);
});

test("listeners receive a resolved initial state, unsubscribe, and ignore ordinary refresh", async () => {
  const h = harness();
  const auth = h.make();
  /**
   * @type {(import("../src/session/sessionAuth.ts").SessionUser | null)[]}
   */
  const observed = [];
  const unsubscribe = auth.onAuthStateChanged((user) => observed.push(user));
  await auth.signInAnonymously();
  assert.deepEqual(
    observed.map((user) => user?.uid ?? null),
    [null, required(readCurrentUser(auth)).uid],
  );
  await required(readCurrentUser(auth)).getIdToken(true);
  assert.equal(observed.length, 2);
  unsubscribe();
  await auth.signOut();
  assert.equal(observed.length, 2);
});

test("session initialization clears retired identity, actions and preferences", () => {
  const originalLocal = globalThis.localStorage;
  const originalSession = globalThis.sessionStorage;
  /** @param {Record<string, string>} initial @returns {Storage} */
  const browserStorage = (initial) => {
    const values = new Map(Object.entries(initial));
    return {
      get length() {
        return values.size;
      },
      key: (index) => [...values.keys()][index] ?? null,
      getItem: (/** @type {string} */ key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: (key) => values.delete(key),
      clear: () => values.clear(),
    };
  };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: browserStorage({
      loginId: '"legacy"',
      profileId: '"profile"',
      username: '"Old name"',
      isMuted: "true",
      boardStyleSet: '"wood"',
      preferredAssetsSet: '"original"',
      "pendingAutomatchOperation:legacy": "pending",
      "firebase:authUser:old": "credential",
      appleIntentByStateV1: "intent",
    }),
  });
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    writable: true,
    value: browserStorage({
      "mons:pending-moves:v1:old": "move",
      "mons:pending-rematch-ends:v1:old": "end",
      appleIntentByStateV1: "intent",
    }),
  });
  try {
    retireLegacySessionIdentity();
    for (const key of [
      "loginId",
      "profileId",
      "username",
      "pendingAutomatchOperation:legacy",
      "firebase:authUser:old",
      "appleIntentByStateV1",
    ])
      assert.equal(localStorage.getItem(key), null);
    assert.equal(sessionStorage.length, 0);
    assert.equal(localStorage.getItem("isMuted"), null);
    assert.equal(localStorage.getItem("boardStyleSet"), null);
    assert.equal(localStorage.getItem("preferredAssetsSet"), null);
    assert.equal(localStorage.length, 0);
  } finally {
    if (originalLocal === undefined)
      Reflect.deleteProperty(globalThis, "localStorage");
    else
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        writable: true,
        value: originalLocal,
      });
    if (originalSession === undefined)
      Reflect.deleteProperty(globalThis, "sessionStorage");
    else
      Object.defineProperty(globalThis, "sessionStorage", {
        configurable: true,
        writable: true,
        value: originalSession,
      });
  }
});

test("legacy initialization runs once across simultaneous new clients", async () => {
  const h = harness();
  let cleanups = 0;
  const initializeIdentity = () => {
    cleanups++;
  };
  await Promise.all([
    h.make({ initializeIdentity }).signInAnonymously(),
    h.make({ initializeIdentity }).signInAnonymously(),
  ]);
  assert.equal(cleanups, 1);
});

test("identity bootstrap shares anonymous creation with each route and is never persisted", async () => {
  for (const route of ["home", "game", "event"]) {
    const h = harness();
    const auth = h.make();
    const create = h.api.create;
    /** @type {Array<{ target: (import("@mons/shared/session-bootstrap").SessionBootstrapTarget | import("@mons/shared/session-bootstrap").SessionEventBootstrapTarget) | undefined; includeIdentity: boolean | undefined; }>} */
    const calls = [];
    h.api.create = async (session, target, includeIdentity) => {
      calls.push({ target, includeIdentity });
      const base = await create(session);
      return {
        ...(route === "game"
          ? attachInitialGame(base, target)
          : route === "event"
            ? attachInitialEvent(base, target)
            : base),

        identityBootstrap: { ok: true, profile: null },
      };
    };
    const routePreparation =
      route === "game"
        ? auth.prepareInitialGame("game-a", initialGameOptions())
        : route === "event"
          ? auth.prepareInitialEvent("event-a", initialEventOptions())
          : null;
    const identity = auth.prepareInitialIdentity();
    await Promise.all([routePreparation, auth.signInAnonymously()]);
    const result = await identity;
    assert.equal(result.user, readCurrentUser(auth));
    assert.deepEqual(result.bootstrap, { ok: true, profile: null });

    assert.equal(calls.length, 1);
    assert.equal(required(calls[0]).includeIdentity, true);
    assert.equal(h.creates.length, 1);
    assert.equal(h.refreshes.length, 0);
    assert.equal("identityBootstrap" in accessState(auth), false);
    assert.equal(JSON.stringify(h.store.read()).includes("identity"), false);
    assert.equal(privateState(auth, "initialIdentityIntent"), null);
    const second = await auth.prepareInitialIdentity();
    assert.equal(second.bootstrap, undefined);

    assert.equal(h.refreshes.length, 0);
  }
});

test("identity joins the cold token refresh and does not force another request with a warm token", async () => {
  const h = harness();
  await h.make().signInAnonymously();
  const auth = h.make();
  const refresh = h.api.refresh;
  /** @type {Array<boolean | undefined>} */
  const flags = [];
  h.api.refresh = async (session, _target, includeIdentity) => {
    flags.push(includeIdentity);
    return refresh(session);
  };
  const identity = auth.prepareInitialIdentity();
  await auth.authStateReady();
  await Promise.all([required(readCurrentUser(auth)).getIdToken(), identity]);
  assert.deepEqual(flags, [true]);
  assert.equal((await identity).bootstrap, undefined);
  assert.equal((await auth.prepareInitialIdentity()).bootstrap, undefined);
  assert.equal(h.refreshes.length, 1);
});

test("logout fences an identity seed from an already dispatched token response", async () => {
  const h = harness();
  await h.make().signInAnonymously();
  const auth = h.make();
  const gate = deferred();
  const refresh = h.api.refresh;
  h.api.refresh = async (session) => {
    const token = await refresh(session);
    await gate.promise;
    return {
      ...token,

      identityBootstrap: { ok: true, profile: null },
    };
  };
  const identity = auth.prepareInitialIdentity();
  const rejected = assert.rejects(identity, /authentication-changed/);
  await flush();
  await auth.signOut();
  gate.resolve();
  await rejected;
  assert.equal(readCurrentUser(auth), null);
  assert.equal(privateState(auth, "initialIdentityIntent"), null);
});

/** @param {InstanceType<typeof SessionAuth>} auth @returns {import("../src/session/sessionAuth.ts").SessionUser | null} */
function readCurrentUser(auth) {
  return auth.currentUser;
}
