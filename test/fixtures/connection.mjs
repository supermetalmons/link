import { registerTypeScriptTestHooks } from "../support/typescriptHooks.mjs";

registerTypeScriptTestHooks();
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
  /** @satisfies {ConnectionAuth & {emit(user: SessionUser | null): void, listenerCount(): number}} */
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
    emit(user) {
      auth.currentUser = user;
      for (const listener of listeners) listener.next(user);
    },
    listenerCount: () => listeners.size,
  };
  return auth;
}

/** @param {TestConnectionServices} [overrides] */
export function createTestConnection(overrides = {}) {
  /** @satisfies {TestConnectionServices} */
  const services = {
    storage: {},
    setTimer: setTimeout,
    clearTimer: clearTimeout,
    ...overrides,
    sessionAuth: overrides.sessionAuth ?? createTestSessionAuth(),
    console: { ...console, ...overrides.console },
  };
  return new Connection(/** @type {ConnectionServices} */ (services));
}
