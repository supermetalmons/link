import { createWagerClientHarness } from "../wagerClientHarness.mjs";
import { registerTypeScriptTestHooks } from "../support/typescriptHooks.mjs";

registerTypeScriptTestHooks();
const { InviteMetadataState } =
  await import("../../src/connection/inviteMetadataState.ts");
const { MoveDelivery } = await import("../../src/connection/moveDelivery.ts");
const { OwnProfileStore } =
  await import("../../src/connection/ownProfileStore.ts");
const { Connection } =
  await import("../../src/connection/connectionRuntime.ts");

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
 *   rocksMiningService: Partial<ConnectionServices["rocksMiningService"]> | import("../../src/connection/wagerClient.ts").WagerClientDependencies["mining"],
 *   storage: Partial<ConnectionServices["storage"]>,
 *   console: Partial<ConnectionServices["console"]>,
 *   window: EventSource & {sessionStorage?: Storage, location?: Partial<Location>},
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
  const { wagerStore, materialStore, api } =
    createWagerClientHarness().dependencies;
  return { wagerStore, materialStore, api };
}

/** @param {TestConnectionServices} [overrides] */
export function createTestConnection(overrides = {}) {
  /** @satisfies {TestConnectionServices} */
  const services = {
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
    ownProfileStore: new OwnProfileStore(),
    saveProfileEdit: (_user, _id, _edit, save) => save(),
    setMatchRepairStalled() {},
    profilesForUids: {},
    storage: {},
    wager: overrides.wager ?? testWagerServices(),
    setTimer: setTimeout,
    clearTimer: clearTimeout,
    ...overrides,
    sessionAuth: overrides.sessionAuth ?? createTestSessionAuth(),
    console: { ...console, ...overrides.console },
  };
  return new Connection(/** @type {ConnectionServices} */ (services));
}

/**
 * @param {InstanceType<typeof Connection>} connection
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
  connection["setSameProfilePlayerUid"] = () => {};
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
