import { shouldPreserveStorageKeyOnLogout, storage } from "../utils/storage";
import { sessionAuth } from "./sessionAuth";
import { setLogoutRecoveryRequired } from "./logoutRecovery";
import {
  SESSION_DATABASE_NAME,
  SESSION_LOGOUT_INTENT_PREFIX,
} from "./sessionStore";

const LOGOUT_SYNC_CHANNEL = "mons-link-logout-sync";
const LOGOUT_SYNC_STORAGE_KEY = "__mons_link_logout_sync__";
const LOGOUT_PENDING_WIPE_STORAGE_KEY = "__mons_link_logout_pending_wipe__";
const LOGOUT_PENDING_WIPE_TAB_ACK_SESSION_KEY =
  "__mons_link_logout_pending_wipe_ack__";
const LOGOUT_PENDING_WIPE_UNAUTH_RETENTION_MS = 60 * 1000;
const LOGOUT_PENDING_WIPE_MAX_AGE_MS = 10 * 60 * 1000;
const SIGN_IN_SYNC_CHANNEL = "mons-link-signin-sync";
const SIGN_IN_SYNC_STORAGE_KEY = "__mons_link_signin_sync__";
const FAST_PRE_RELOAD_CLEANUP_MS = 150;
const THOROUGH_PRE_RELOAD_CLEANUP_MS = 2500;
const SAFARI_RELOAD_FALLBACK_DELAY_MS = 180;

type LogoutSignal = {
  id: string;
  generation: string;
  cleanupMode?: LogoutCleanupMode;
};

type PendingLogoutWipeMarker = {
  id: string;
  generation: string;
  createdAtMs: number;
  cleanupMode: LogoutCleanupMode;
};

type SignInSignal = {
  id: string;
  tabId: string;
  profileId: string;
  loginId: string;
  generation: string;
};

type IndexedDbFactoryWithDatabases = IDBFactory & {
  databases?: () => Promise<Array<{ name?: string }>>;
};

type LogoutCleanupMode = "fast" | "thorough";

let logoutBroadcastChannel: BroadcastChannel | null = null;
let signInBroadcastChannel: BroadcastChannel | null = null;
let didInstallListeners = false;
let lastHandledSignInSignalId = "";

const createSignalId = (): string => {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
};

const tabId = createSignalId();

const serializeLogoutSignal = (signal: LogoutSignal): string => {
  return JSON.stringify(signal);
};

const serializeSignInSignal = (signal: SignInSignal): string => {
  return JSON.stringify(signal);
};

export const parseLogoutSignal = (value: unknown): LogoutSignal | null => {
  if (typeof value !== "string" || value === "") {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object") return null;
    const fields = parsed as {
      id?: unknown;
      generation?: unknown;
      cleanupMode?: unknown;
    };
    if (
      typeof fields.id !== "string" ||
      fields.id === "" ||
      typeof fields.generation !== "string" ||
      !fields.generation
    ) {
      return null;
    }
    const cleanupMode =
      fields.cleanupMode === "thorough"
        ? "thorough"
        : fields.cleanupMode === "fast"
          ? "fast"
          : undefined;
    return {
      id: fields.id,
      generation: fields.generation,
      ...(cleanupMode ? { cleanupMode } : {}),
    };
  } catch {
    return null;
  }
};

export const parseSignInSignal = (value: unknown): SignInSignal | null => {
  if (typeof value !== "string" || value === "") {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object") return null;
    const fields = parsed as {
      id?: unknown;
      tabId?: unknown;
      profileId?: unknown;
      loginId?: unknown;
      generation?: unknown;
    };
    if (
      typeof fields.id !== "string" ||
      fields.id === "" ||
      typeof fields.tabId !== "string" ||
      fields.tabId === "" ||
      typeof fields.profileId !== "string" ||
      fields.profileId === "" ||
      typeof fields.loginId !== "string" ||
      fields.loginId === "" ||
      typeof fields.generation !== "string" ||
      !fields.generation
    ) {
      return null;
    }
    return {
      id: fields.id,
      tabId: fields.tabId,
      profileId: fields.profileId,
      loginId: fields.loginId,
      generation: fields.generation,
    };
  } catch {
    return null;
  }
};

export const parsePendingLogoutWipeMarker = (
  value: unknown,
): PendingLogoutWipeMarker | null => {
  if (typeof value !== "string" || value === "") {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object") return null;
    const fields = parsed as {
      id?: unknown;
      generation?: unknown;
      createdAtMs?: unknown;
      cleanupMode?: unknown;
    };
    if (
      typeof fields.id !== "string" ||
      fields.id === "" ||
      typeof fields.generation !== "string" ||
      !fields.generation
    ) {
      return null;
    }
    const createdAtMs =
      typeof fields.createdAtMs === "number"
        ? fields.createdAtMs
        : Number(fields.createdAtMs);
    if (!Number.isFinite(createdAtMs)) {
      return null;
    }
    const cleanupMode: LogoutCleanupMode =
      fields.cleanupMode === "thorough" ? "thorough" : "fast";
    return {
      id: fields.id,
      generation: fields.generation,
      createdAtMs: Math.floor(createdAtMs),
      cleanupMode,
    };
  } catch {
    return null;
  }
};

const getPendingLogoutWipeMarker = (): PendingLogoutWipeMarker | null => {
  try {
    const raw = localStorage.getItem(LOGOUT_PENDING_WIPE_STORAGE_KEY);
    return parsePendingLogoutWipeMarker(raw);
  } catch {
    return null;
  }
};

const doesPendingLogoutWipeMarkerMatch = (
  left: PendingLogoutWipeMarker,
  right: PendingLogoutWipeMarker,
): boolean => {
  return (
    left.id === right.id &&
    left.generation === right.generation &&
    left.createdAtMs === right.createdAtMs &&
    left.cleanupMode === right.cleanupMode
  );
};

const isPendingLogoutWipeMarkerExpired = (
  marker: PendingLogoutWipeMarker,
): boolean => {
  const ageMs = Date.now() - marker.createdAtMs;
  if (!Number.isFinite(ageMs)) {
    return true;
  }
  return ageMs > LOGOUT_PENDING_WIPE_MAX_AGE_MS;
};

const getHandledPendingLogoutWipeIdForTab = (): string => {
  try {
    return (
      sessionStorage.getItem(LOGOUT_PENDING_WIPE_TAB_ACK_SESSION_KEY) ?? ""
    );
  } catch {
    return "";
  }
};

const hasTabHandledPendingLogoutWipe = (markerId: string): boolean => {
  return markerId !== "" && getHandledPendingLogoutWipeIdForTab() === markerId;
};

const hasPersistedAuthenticatedIdentity = (): boolean => {
  const profileId = storage.getProfileId("");
  const loginId = storage.getLoginId("");
  return profileId !== "" || loginId !== "";
};

const markPendingLogoutWipeHandledForTab = (markerId: string) => {
  if (!markerId) {
    return;
  }
  try {
    sessionStorage.setItem(LOGOUT_PENDING_WIPE_TAB_ACK_SESSION_KEY, markerId);
  } catch {}
};

const clearPendingLogoutWipeHandledForTab = () => {
  try {
    sessionStorage.removeItem(LOGOUT_PENDING_WIPE_TAB_ACK_SESSION_KEY);
  } catch {}
};

const armPendingLogoutWipe = (
  signalId: string,
  cleanupMode: LogoutCleanupMode,
  generation: string,
) => {
  if (!signalId) {
    return;
  }
  const existingMarker = getPendingLogoutWipeMarker();
  if (
    existingMarker &&
    existingMarker.id === signalId &&
    existingMarker.cleanupMode === cleanupMode
  ) {
    return;
  }
  const payload = JSON.stringify({
    id: signalId,
    generation,
    createdAtMs: Date.now(),
    cleanupMode,
  });
  try {
    localStorage.setItem(LOGOUT_PENDING_WIPE_STORAGE_KEY, payload);
  } catch {}
};

const clearPendingLogoutWipe = () => {
  try {
    localStorage.removeItem(LOGOUT_PENDING_WIPE_STORAGE_KEY);
  } catch {}
  clearPendingLogoutWipeHandledForTab();
};

const getLocalStorageKeys = (): string[] => {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key) {
        keys.push(key);
      }
    }
    return keys;
  } catch {
    return [];
  }
};

const clearLocalStorageForLogout = (options?: {
  preservePendingLogoutWipe?: boolean;
}) => {
  const preservePendingLogoutWipe =
    options?.preservePendingLogoutWipe !== false;
  getLocalStorageKeys().forEach((key) => {
    if (
      key === LOGOUT_SYNC_STORAGE_KEY ||
      key.startsWith(SESSION_LOGOUT_INTENT_PREFIX) ||
      shouldPreserveStorageKeyOnLogout(key)
    ) {
      return;
    }
    if (preservePendingLogoutWipe && key === LOGOUT_PENDING_WIPE_STORAGE_KEY) {
      return;
    }
    try {
      localStorage.removeItem(key);
    } catch {}
  });
};

const clearSessionStorageForLogout = () => {
  try {
    sessionStorage.clear();
  } catch {}
};

const clearCriticalClientPersistenceForLogout = (options?: {
  preservePendingLogoutWipe?: boolean;
}) => {
  const preservePendingLogoutWipe =
    options?.preservePendingLogoutWipe !== false;
  try {
    storage.signOut();
  } catch {}
  try {
    clearLocalStorageForLogout({ preservePendingLogoutWipe });
  } catch {}
  try {
    clearSessionStorageForLogout();
  } catch {}
  try {
    localStorage.removeItem(LOGOUT_SYNC_STORAGE_KEY);
  } catch {}
  if (!preservePendingLogoutWipe) {
    clearPendingLogoutWipe();
  }
};

const deleteIndexedDbDatabase = (name: string): Promise<void> => {
  return new Promise((resolve) => {
    try {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
};

const clearIndexedDbForLogout = async () => {
  if (typeof indexedDB === "undefined") {
    return;
  }
  const factory = indexedDB as IndexedDbFactoryWithDatabases;
  if (typeof factory.databases !== "function") {
    return;
  }
  try {
    const databases = await factory.databases();
    const names = databases
      .map((database) => database.name)
      .filter(
        (name): name is string =>
          typeof name === "string" &&
          name.length > 0 &&
          name !== SESSION_DATABASE_NAME,
      );
    await Promise.all(names.map((name) => deleteIndexedDbDatabase(name)));
  } catch {}
};

const clearCacheStorageForLogout = async () => {
  if (typeof caches === "undefined") {
    return;
  }
  try {
    const names = await caches.keys();
    await Promise.all(names.map((name) => caches.delete(name)));
  } catch {}
};

const waitFor = (ms: number): Promise<void> => {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
};

const clearClientPersistenceForLogout = async (
  cleanupMode: LogoutCleanupMode = "fast",
  generation: string,
) => {
  const cleaned = await sessionAuth.runLogoutCleanup(generation, () =>
    clearCriticalClientPersistenceForLogout({
      preservePendingLogoutWipe: true,
    }),
  );
  if (!cleaned) return false;
  const heavyCleanupPromise = Promise.all([
    clearIndexedDbForLogout().catch(() => {}),
    clearCacheStorageForLogout().catch(() => {}),
  ]);
  const preReloadBudgetMs =
    cleanupMode === "thorough"
      ? THOROUGH_PRE_RELOAD_CLEANUP_MS
      : FAST_PRE_RELOAD_CLEANUP_MS;
  await Promise.race([heavyCleanupPromise, waitFor(preReloadBudgetMs)]);
  return true;
};

export const enforcePendingLogoutWipeIfNeeded = () => {
  const marker = getPendingLogoutWipeMarker();
  if (!marker) {
    return;
  }
  if (!sessionAuth.generation) return;
  if (
    sessionAuth.currentUser &&
    marker.generation !== sessionAuth.currentUser.generation
  ) {
    clearPendingLogoutWipe();
    return;
  }
  if (isPendingLogoutWipeMarkerExpired(marker)) {
    clearPendingLogoutWipe();
    return;
  }
  if (!hasPersistedAuthenticatedIdentity()) {
    const ageMs = Date.now() - marker.createdAtMs;
    if (
      !Number.isFinite(ageMs) ||
      ageMs >= LOGOUT_PENDING_WIPE_UNAUTH_RETENTION_MS
    ) {
      clearPendingLogoutWipe();
    }
    return;
  }
  if (hasTabHandledPendingLogoutWipe(marker.id)) {
    return;
  }
  clearCriticalClientPersistenceForLogout({ preservePendingLogoutWipe: true });
  markPendingLogoutWipeHandledForTab(marker.id);
};

export const clearPendingLogoutWipeAfterSignIn = () => {
  clearPendingLogoutWipe();
};

export const reloadAfterLogout = () => {
  window.location.reload();
  window.setTimeout(() => {
    try {
      window.location.replace(window.location.href);
    } catch {}
  }, SAFARI_RELOAD_FALLBACK_DELAY_MS);
};

const handleSignInSignal = (signal: SignInSignal) => {
  if (
    !signal.id ||
    signal.tabId === tabId ||
    signal.id === lastHandledSignInSignalId
  ) {
    return;
  }
  lastHandledSignInSignalId = signal.id;
  void sessionAuth
    .reconcile()
    .then(() => {
      if (sessionAuth.currentUser?.generation === signal.generation)
        reloadAfterLogout();
    })
    .catch(() => undefined);
};

const getLogoutBroadcastChannel = (): BroadcastChannel | null => {
  if (logoutBroadcastChannel) {
    return logoutBroadcastChannel;
  }
  if (typeof BroadcastChannel === "undefined") {
    return null;
  }
  logoutBroadcastChannel = new BroadcastChannel(LOGOUT_SYNC_CHANNEL);
  return logoutBroadcastChannel;
};

const getSignInBroadcastChannel = (): BroadcastChannel | null => {
  if (signInBroadcastChannel) {
    return signInBroadcastChannel;
  }
  if (typeof BroadcastChannel === "undefined") {
    return null;
  }
  signInBroadcastChannel = new BroadcastChannel(SIGN_IN_SYNC_CHANNEL);
  return signInBroadcastChannel;
};

const broadcastLogoutSignal = (
  signalId: string,
  cleanupMode: LogoutCleanupMode,
  generation: string,
) => {
  const payload = serializeLogoutSignal({
    id: signalId,
    cleanupMode,
    generation,
  });
  try {
    localStorage.setItem(LOGOUT_SYNC_STORAGE_KEY, payload);
  } catch {}
  const channel = getLogoutBroadcastChannel();
  if (channel) {
    try {
      channel.postMessage(payload);
    } catch {}
  }
};

const broadcastSignInSignal = (signal: SignInSignal) => {
  const payload = serializeSignInSignal(signal);
  try {
    localStorage.setItem(SIGN_IN_SYNC_STORAGE_KEY, payload);
  } catch {}
  const channel = getSignInBroadcastChannel();
  if (channel) {
    try {
      channel.postMessage(payload);
    } catch {}
  }
};

export const installLogoutSync = () => {
  if (didInstallListeners) {
    return;
  }
  didInstallListeners = true;

  window.addEventListener("storage", (event) => {
    if (!event.newValue) {
      return;
    }
    if (event.key === LOGOUT_PENDING_WIPE_STORAGE_KEY) {
      const marker = parsePendingLogoutWipeMarker(event.newValue);
      if (!marker) {
        return;
      }
      const currentMarker = getPendingLogoutWipeMarker();
      if (
        !currentMarker ||
        !doesPendingLogoutWipeMarkerMatch(marker, currentMarker)
      ) {
        return;
      }
      if (isPendingLogoutWipeMarkerExpired(marker)) {
        clearPendingLogoutWipe();
        return;
      }
      handleLogoutSignal(
        {
          id: marker.id,
          cleanupMode: marker.cleanupMode,
          generation: marker.generation,
        },
        { source: "pending-wipe-marker" },
      );
      return;
    }
    if (event.key === LOGOUT_SYNC_STORAGE_KEY) {
      const signal = parseLogoutSignal(event.newValue);
      if (!signal) {
        return;
      }
      handleLogoutSignal(signal);
      return;
    }
    if (event.key === SIGN_IN_SYNC_STORAGE_KEY) {
      const signal = parseSignInSignal(event.newValue);
      if (!signal) {
        return;
      }
      handleSignInSignal(signal);
    }
  });

  const logoutChannel = getLogoutBroadcastChannel();
  if (logoutChannel) {
    logoutChannel.onmessage = (event: MessageEvent) => {
      const signal = parseLogoutSignal(event.data);
      if (!signal) {
        return;
      }
      handleLogoutSignal(signal);
    };
  }
  const signInChannel = getSignInBroadcastChannel();
  if (signInChannel) {
    signInChannel.onmessage = (event: MessageEvent) => {
      const signal = parseSignInSignal(event.data);
      if (!signal) {
        return;
      }
      handleSignInSignal(signal);
    };
  }
};

type LogoutActionsDependencies = {
  sessionAuth: Pick<
    typeof sessionAuth,
    | "generation"
    | "logoutGeneration"
    | "isLogoutRelevant"
    | "signOut"
    | "isStoppedForLogout"
    | "canReloadAfterLogout"
  >;
  createSignalId: typeof createSignalId;
  armPendingLogoutWipe: typeof armPendingLogoutWipe;
  broadcastLogoutSignal: typeof broadcastLogoutSignal;
  clearClientPersistenceForLogout: (
    mode: LogoutCleanupMode,
    generation: string,
  ) => Promise<unknown>;
  reloadAfterLogout: typeof reloadAfterLogout;
};

export function createLogoutActions({
  sessionAuth,
  createSignalId,
  armPendingLogoutWipe,
  broadcastLogoutSignal,
  clearClientPersistenceForLogout,
  reloadAfterLogout,
}: LogoutActionsDependencies) {
  let lastHandledSignalId = "";
  let isHandlingSignal = false;

  const finishLogout = async (
    generation: string,
    cleanupMode: LogoutCleanupMode,
    prepareCleanup: () => void,
  ) => {
    let superseded = false;
    try {
      superseded =
        !(await sessionAuth.isLogoutRelevant(generation)) ||
        !(await sessionAuth.signOut(generation));
      if (superseded) return;
      prepareCleanup();
      await clearClientPersistenceForLogout(cleanupMode, generation);
    } catch (error) {
      if (sessionAuth.isStoppedForLogout && !sessionAuth.canReloadAfterLogout)
        setLogoutRecoveryRequired(true);
      throw error;
    } finally {
      if (superseded || sessionAuth.canReloadAfterLogout) reloadAfterLogout();
    }
  };

  const handleLogoutSignal = (
    signal: LogoutSignal,
    options?: { source?: "logout-signal" | "pending-wipe-marker" },
  ) => {
    if (!signal.id || signal.id === lastHandledSignalId || isHandlingSignal)
      return;
    isHandlingSignal = true;
    lastHandledSignalId = signal.id;
    const cleanupMode = signal.cleanupMode ?? "fast";
    void finishLogout(signal.generation, cleanupMode, () => {
      if (options?.source !== "pending-wipe-marker")
        armPendingLogoutWipe(signal.id, cleanupMode, signal.generation);
    })
      .catch(() => undefined)
      .finally(() => {
        isHandlingSignal = false;
      });
  };

  const performLogoutCleanupAndReload = async (options?: {
    cleanupMode?: LogoutCleanupMode;
  }) => {
    const cleanupMode = options?.cleanupMode ?? "fast";
    const generation = sessionAuth.logoutGeneration ?? sessionAuth.generation;
    if (!generation) return;
    await finishLogout(generation, cleanupMode, () => {
      const signalId = createSignalId();
      lastHandledSignalId = signalId;
      armPendingLogoutWipe(signalId, cleanupMode, generation);
      broadcastLogoutSignal(signalId, cleanupMode, generation);
    });
  };

  return { handleLogoutSignal, performLogoutCleanupAndReload };
}

const { handleLogoutSignal, performLogoutCleanupAndReload } =
  createLogoutActions({
    sessionAuth,
    createSignalId,
    armPendingLogoutWipe,
    broadcastLogoutSignal,
    clearClientPersistenceForLogout,
    reloadAfterLogout,
  });
export { performLogoutCleanupAndReload };

export const notifyOtherTabsAboutSignIn = (
  profileId: string,
  loginId: string,
) => {
  if (!profileId || !loginId) {
    return;
  }
  const generation = sessionAuth.currentUser?.generation;
  if (!generation) return;
  const signal: SignInSignal = {
    id: createSignalId(),
    tabId,
    profileId,
    loginId,
    generation,
  };
  lastHandledSignInSignalId = signal.id;
  broadcastSignInSignal(signal);
};
