import { createWagerClientHarness } from "../wagerClientHarness.mjs";
import { registerTypeScriptTestHooks } from "../support/typescriptHooks.mjs";

registerTypeScriptTestHooks();
const { InviteMetadataState } =
  await import("../../src/connection/inviteMetadataState.ts");
const { MoveDelivery } = await import("../../src/connection/moveDelivery.ts");
const { moveDeliveryStorageKey } =
  await import("../../src/connection/moveJournal.ts");
const { rematchEndDeliveryStorageKey } =
  await import("../../src/connection/rematchEndRecord.ts");
const { OwnProfileStore } =
  await import("../../src/connection/ownProfileStore.ts");
const { createConnection } =
  await import("../../src/connection/connectionClients.ts");

/**
 * @typedef {import("../../src/connection/browserConnectionServices.ts").ConnectionServices} ConnectionServices
 * @typedef {import("../../src/session/sessionAuth.ts").SessionUser} SessionUser
 * @typedef {Pick<ConnectionServices["sessionAuth"], "currentUser" | "onAuthStateChanged" | "getTokenRemainingMs" | "authStateReady" | "signInAnonymously" | "signOut">} ConnectionAuth
 * @typedef {Parameters<ConnectionAuth["onAuthStateChanged"]>[0]} AuthListener
 * @typedef {{addEventListener?(event: string, callback: () => void): void; removeEventListener?(event: string, callback: () => void): void}} EventSource
 * @typedef {Pick<HTMLTextAreaElement, "value" | "setAttribute" | "focus" | "select"> & {style: Partial<CSSStyleDeclaration>}} TextArea
 * @typedef {"InviteMetadataChannel" | "InviteReactionChannel" | "MatchSyncChannel"} ChannelName
 * @typedef {{[K in ChannelName]: new (...args: ConstructorParameters<ConnectionServices[K]>) => Pick<InstanceType<ConnectionServices[K]>, "stop"> & Partial<InstanceType<ConnectionServices[K]>>}} Channels
 * @typedef {Channels & {
 *   sessionAuth: ConnectionAuth,
 *   storage: Partial<ConnectionServices["storage"]>,
 *   console: Partial<ConnectionServices["console"]>,
 *   window: EventSource & {sessionStorage?: Storage | undefined, location?: Partial<Location>},
 *   navigator: {onLine?: boolean, clipboard?: Pick<Clipboard, "writeText">},
 *   document: EventSource & {visibilityState?: DocumentVisibilityState, createElement?(tag: "textarea"): TextArea, body?: {appendChild(child: TextArea): void; removeChild(child: TextArea): void}, execCommand?: Document["execCommand"]},
 *   createSocket: import("../../src/connection/socketChannel.ts").SocketChannelDependencies["createSocket"]
 * }} ServiceDoubles
 * @typedef {Partial<Omit<ConnectionServices, keyof ServiceDoubles> & ServiceDoubles>} TestConnectionServices
 */

/** @param {string} uid @param {Partial<Omit<SessionUser, "uid">>} [overrides] @returns {SessionUser} */
export function createTestSessionUser(uid, overrides = {}) {
  return {
    uid,
    sessionId: `session-${uid}`,
    generation: `generation-${uid}`,
    getIdToken: async () => "header.payload.signature",
    ...overrides,
  };
}

/** @param {SessionUser | null} [currentUser] */
export function createTestSessionAuth(currentUser = null) {
  /** @type {Set<{next: AuthListener}>} */
  const listeners = new Set();
  /** @satisfies {ConnectionAuth & {emit: AuthListener, listenerCount(): number}} */
  const auth = {
    currentUser,
    authStateReady: async () => {},
    signInAnonymously: async () => {},
    async signOut() {
      auth.emit(null);
      return true;
    },
    getTokenRemainingMs: () => 300_000,
    onAuthStateChanged(next) {
      const listener = { next };
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(user, reason = undefined) {
      auth.currentUser = user;
      for (const listener of listeners) listener.next(user, reason);
    },
    listenerCount: () => listeners.size,
  };
  return auth;
}

function testWagerServices() {
  const { wagerStore, inventory, api } =
    createWagerClientHarness().dependencies;
  return { wager: { wagerStore, api }, inventory };
}

/** @param {TestConnectionServices} [overrides] */
export function createTestConnection(overrides = {}) {
  return createConnection(createTestConnectionServices(overrides));
}

/** @param {TestConnectionServices} [overrides] */
export function createTestConnectionServices(overrides = {}) {
  /** @satisfies {TestConnectionServices} */
  const doubles = {
    MoveDelivery,
    getCurrentRouteState: () => ({
      mode: "home",
      path: "",
      inviteId: null,
      eventId: null,
      snapshotId: null,
      autojoin: false,
    }),
    incrementLifecycleCounter() {},
    decrementLifecycleCounter() {},
    didDeferMatchResult() {},
    rememberOwnLookup() {},
    resetProfileCaches() {},
    ownProfileStore: new OwnProfileStore(),
    saveProfileEdit: (_user, _id, _edit, save) => save(),
    setMatchRepairStalled() {},
    profilesForUids: {},
    storage: {},
    ...testWagerServices(),
    setTimer: setTimeout,
    clearTimer: clearTimeout,
    ...overrides,
    sessionAuth: overrides.sessionAuth ?? createTestSessionAuth(),
    console: { ...console, ...overrides.console },
  };
  return /** @type {ConnectionServices} */ (doubles);
}

/** @param {TestConnectionServices} [overrides] */
export function createTestConnectionHarness(overrides = {}) {
  const services = createTestConnectionServices(overrides);
  const { connection: instance, ...clients } = createConnection(services);
  const live = () => instance["live"];
  return {
    instance,
    ...clients,
    services,
    live,
    board: () => live()?.board,
    writes: writeControls(instance),
    /** @param {() => void} refresh */
    onNavigationRefresh(refresh) {
      return clients.navigationClient.addInvalidationListener(refresh);
    },
    /**
     * @param {import("node:test").TestContext} t
     * @param {import("../../src/connection/wagerClient.ts").WagerClient["trackMatchEnd"]} [handle]
     */
    trackWagerEnd(t, handle) {
      const wagers = clients.wagerClient;
      return handle
        ? t.mock.method(wagers, "trackMatchEnd", handle)
        : t.mock.method(wagers, "trackMatchEnd");
    },
    /** @param {import("node:test").TestContext} t */
    observeResets(t) {
      return {
        resetEvents: t.mock.method(clients.eventClient, "reset"),
        resetWagers: t.mock.method(clients.wagerClient, "resetMatch"),
      };
    },
  };
}

/** @param {ReturnType<typeof createConnection>["connection"]} connection */
function writeControls(connection) {
  const delivery = connection["delivery"];
  const journals = delivery["journals"];
  const ends = delivery["rematchEndDeliveries"];
  const surrenders = delivery["surrenders"]["pending"];
  return {
    journals,
    counts: () => ({
      moves: journals["deliveries"].size,
      recent: journals["recent"].size,
      confirmedSurrenders: journals["confirmedSurrenders"].size,
      surrenders: surrenders.size,
      ends: ends.size,
    }),
    /** @param {string} loginUid @param {string} inviteId */
    end: (loginUid, inviteId) =>
      delivery["getRematchEndDelivery"](loginUid, inviteId),
    /** @param {string} loginUid @param {string} inviteId */
    pendingEnd: (loginUid, inviteId) =>
      ends.get(rematchEndDeliveryStorageKey({ loginUid, inviteId }))?.pending ??
      null,
    /** @param {import("../../src/connection/moveJournal.ts").MoveDeliveryScope} scope */
    surrender: (scope) => surrenders.get(moveDeliveryStorageKey(scope)),
    pauseEnds() {
      for (const end of ends.values()) end.pause();
    },
  };
}

/**
 * @param {ReturnType<typeof createConnection>["connection"]} connection
 * @param {import("../../src/connection/matchRuntimeContext.ts").MatchRuntimeContext} context
 * @param {Partial<import("@mons/shared/invite-metadata").InviteMetadataSnapshot> & {myMatch?: import("../../src/connection/connectionModels.ts").Match | null}} [options]
 */
export function activateTestMatch(
  connection,
  context,
  { myMatch = null, ...options } = {},
) {
  connection["sessionEpoch"] = context.sessionEpoch;
  connection["nextContextId"] = context.contextId + 1;
  connection["player"].setActor = () => {};
  const metadata = new InviteMetadataState({
    inviteId: context.inviteId,
    revision: 1,
    hostId: "host",
    guestId: "guest",
    hostColor: "white",
    hostRematches: { state: "open", indices: [] },
    guestRematches: { state: "open", indices: [] },
    eventOwned: false,
    eventId: null,
    automatchStateHint: null,
    ...options,
  });
  const viewer = {
    role: context.role,
    actorUid: context.actorUid,
    automatchOperationId: null,
  };
  return connection["activateContext"](
    context,
    { metadata, viewer, myMatch },
    "test",
  );
}
