import type { Dispatch, SetStateAction } from "react";
import { AuthApiError } from "../services/authApi";
import type {
  consumeInitialIdentity,
  readInitialIdentity,
  repairInitialIdentity,
} from "../services/initialIdentityBootstrap";
import type { storage, AuthIdentity } from "../utils/storage";
import type { AuthState, AuthStatus } from "./authModels";
import type { Connection } from "./connectionRuntime";
import type { AuthClient } from "./authClient";
import type { applyVerifiedProfile } from "./verifiedProfile";

type AuthRestorationDependencies = {
  connection: Pick<Connection, "subscribeToAuthChanges" | "createSessionGuard">;
  authClient: Pick<AuthClient, "isCurrentAuthUser" | "syncProfile">;
  storage: Pick<typeof storage, "getAuthIdentity">;
  setAuthState: Dispatch<SetStateAction<AuthState>>;
  applyVerifiedProfile: typeof applyVerifiedProfile;
  readInitialIdentity: typeof readInitialIdentity;
  consumeInitialIdentity: typeof consumeInitialIdentity;
  repairInitialIdentity: typeof repairInitialIdentity;
  didAttemptAuthentication: () => void;
};

type RetryEvents = {
  addEventListener(name: string, callback: () => void): void;
  removeEventListener(name: string, callback: () => void): void;
};

type AuthRestorationHost = {
  window: RetryEvents & {
    setTimeout(callback: () => void, delay: number): number;
    clearTimeout(id: number | undefined): void;
  };
  document: RetryEvents & { readonly visibilityState: string };
  navigator: Pick<Navigator, "onLine">;
};

export const EMPTY_AUTH_IDENTITY: AuthIdentity = {
  profileId: "",
  ethAddress: "",
  solAddress: "",
};

export function createAuthRestoration({
  connection,
  authClient,
  storage,
  setAuthState,
  applyVerifiedProfile,
  consumeInitialIdentity,
  readInitialIdentity,
  repairInitialIdentity,
  didAttemptAuthentication,
}: AuthRestorationDependencies) {
  let version = 0;
  const setAuthStatus = (nextAuthStatus: AuthStatus) => {
    if (nextAuthStatus !== "unauthenticated") {
      version += 1;
    }
    const nextIdentity =
      nextAuthStatus === "authenticated"
        ? storage.getAuthIdentity()
        : EMPTY_AUTH_IDENTITY;
    setAuthState((current) => {
      if (
        current.authStatus === nextAuthStatus &&
        current.profileId === nextIdentity.profileId &&
        current.ethAddress === nextIdentity.ethAddress &&
        current.solAddress === nextIdentity.solAddress
      ) {
        return current;
      }
      return { authStatus: nextAuthStatus, ...nextIdentity };
    });
  };

  const subscribe = ({ window, document, navigator }: AuthRestorationHost) => {
    let isCancelled = false;
    const authAttemptTimeoutIds = new Set<number>();
    let retryTimeoutId: number | undefined;
    let pendingRetry: (() => void) | null = null;
    let retryDelayMs = 1_000;
    const clearRetry = () => {
      window.clearTimeout(retryTimeoutId);
      retryTimeoutId = undefined;
      pendingRetry = null;
    };
    const retryPending = () => {
      if (!navigator.onLine || document.visibilityState === "hidden") return;
      const retry = pendingRetry;
      clearRetry();
      retry?.();
    };
    const scheduleRetry = (retry: () => void) => {
      clearRetry();
      pendingRetry = retry;
      retryTimeoutId = window.setTimeout(retryPending, retryDelayMs);
      retryDelayMs = Math.min(retryDelayMs * 2, 30_000);
    };
    const scheduleDidAttemptAuthentication = () => {
      if (isCancelled) {
        return;
      }
      const sessionGuard = connection.createSessionGuard();
      const timeoutId = window.setTimeout(() => {
        authAttemptTimeoutIds.delete(timeoutId);
        if (isCancelled || !sessionGuard()) {
          return;
        }
        didAttemptAuthentication();
      }, 23);
      authAttemptTimeoutIds.add(timeoutId);
    };
    const restoreAuth = (uid: string | null) => {
      clearRetry();
      if (isCancelled) {
        return;
      }
      version += 1;
      const authChangeVersion = version;
      const isCurrentAuthChange = () => version === authChangeVersion;
      if (uid === null) {
        setAuthStatus("unauthenticated");
        scheduleDidAttemptAuthentication();
        return;
      }

      const sessionGuard = connection.createSessionGuard();
      const retryCurrentUser = () => {
        if (
          !isCancelled &&
          isCurrentAuthChange() &&
          authClient.isCurrentAuthUser(uid)
        ) {
          restoreAuth(uid);
        }
      };
      void (async () => {
        const isStillValid = () =>
          !isCancelled && sessionGuard() && isCurrentAuthChange();
        try {
          let initialIdentity = await readInitialIdentity();
          if (!isStillValid() || initialIdentity.user.uid !== uid) return;
          let identity = initialIdentity.read();
          if (!identity.ok && identity.status === 409) {
            initialIdentity = await repairInitialIdentity(initialIdentity, () =>
              authClient.syncProfile(),
            );
            if (!isStillValid() || initialIdentity.user.uid !== uid) return;
            identity = initialIdentity.read();
          }
          const refresh = initialIdentity.refreshIfEdited?.();
          if (refresh) {
            await refresh;
            if (!isStillValid()) return;
            identity = initialIdentity.read();
          }
          if (identity.ok) {
            if (identity.profile) {
              applyVerifiedProfile(identity.profile, uid, {
                miningReadRevision: initialIdentity.miningReadRevision,
                deferPresentationCache: true,
              });
              setAuthStatus("authenticated");
            } else {
              setAuthStatus("unauthenticated");
            }
            consumeInitialIdentity(initialIdentity);
            scheduleDidAttemptAuthentication();
            return;
          }
          throw new AuthApiError("unavailable", "Profile is unavailable.");
        } catch (error) {
          if (!isStillValid()) return;
          if (
            error instanceof AuthApiError &&
            error.message === "authentication-changed"
          ) {
            scheduleRetry(retryCurrentUser);
            return;
          }
          setAuthStatus("unauthenticated");
          scheduleDidAttemptAuthentication();
          if (
            !(error instanceof AuthApiError) ||
            ["unavailable", "resource-exhausted", "aborted"].includes(
              error.code,
            )
          ) {
            scheduleRetry(retryCurrentUser);
          }
          return;
        }
      })().finally(() => {
        if (!isCancelled && isCurrentAuthChange() && !sessionGuard()) {
          scheduleRetry(retryCurrentUser);
        }
      });
    };
    const unsubscribe = connection.subscribeToAuthChanges((uid) => {
      retryDelayMs = 1_000;
      restoreAuth(uid);
    });
    window.addEventListener("online", retryPending);
    window.addEventListener("pageshow", retryPending);
    document.addEventListener("visibilitychange", retryPending);
    return () => {
      isCancelled = true;
      clearRetry();
      window.removeEventListener("online", retryPending);
      window.removeEventListener("pageshow", retryPending);
      document.removeEventListener("visibilitychange", retryPending);
      version += 1;
      authAttemptTimeoutIds.forEach((timeoutId) => {
        window.clearTimeout(timeoutId);
      });
      authAttemptTimeoutIds.clear();
      unsubscribe();
    };
  };
  return { setAuthStatus, subscribe };
}
