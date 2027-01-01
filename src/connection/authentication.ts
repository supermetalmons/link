import { useState, useEffect } from "react";
import type { AuthVerificationResponse } from "@mons/shared/auth";
import { connection, authClient } from "./connection";
import { handleLoginSuccess } from "./loginSuccess";
import { applyVerifiedProfile } from "./verifiedProfile";
import { createAuthRestoration, EMPTY_AUTH_IDENTITY } from "./authRestoration";
import { restoreSessionRedirects } from "./sessionRedirects";
import {
  consumeInitialIdentity,
  readInitialIdentity,
  repairInitialIdentity,
} from "../services/initialIdentityBootstrap";
import {
  clearConsumedAppleRedirectResult,
  clearAppleSignInTransientState,
  consumeAppleRedirectResult,
} from "./appleConnection";
import {
  clearConsumedXRedirectResult,
  clearXSignInTransientState,
  consumeXRedirectResult,
} from "./xConnection";
import { formatAuthCooldownErrorMessage } from "./authCooldownErrors";
import { formatXAuthErrorMessage } from "./xAuthErrors";
import { publishXAuthUiFeedback } from "./xAuthUiFeedback";
import { storage } from "../utils/storage";
import { didAttemptAuthentication } from "../game/gameController";
import { setSignInInlineAuthError } from "../ui/identity/profileUiPort";
import type { AuthState, AuthStatus } from "./authModels";
import { sessionAuth } from "../session/sessionAuth";

export type { AuthState, AuthStatus } from "./authModels";

let globalSetAuthStatus: ((status: AuthStatus) => void) | null = null;

type AppleRedirectResult = NonNullable<
  ReturnType<typeof consumeAppleRedirectResult>
>;
type XRedirectResult = NonNullable<ReturnType<typeof consumeXRedirectResult>>;

let inFlightAppleRedirectVerification: {
  key: string;
  promise: Promise<AuthVerificationResponse>;
} | null = null;
let inFlightXRedirectCompletion: {
  key: string;
  promise: Promise<AuthVerificationResponse>;
} | null = null;

const getAppleRedirectVerificationKey = (
  redirectResult: AppleRedirectResult,
): string => {
  return `${redirectResult.intentId}::${redirectResult.idToken}::${redirectResult.consentSource}`;
};

const verifyAppleRedirectResultOnce = (
  redirectResult: AppleRedirectResult,
): Promise<AuthVerificationResponse> => {
  const key = getAppleRedirectVerificationKey(redirectResult);
  if (
    inFlightAppleRedirectVerification &&
    inFlightAppleRedirectVerification.key === key
  ) {
    return inFlightAppleRedirectVerification.promise;
  }
  const promise = authClient
    .verifyAppleToken(
      redirectResult.intentId,
      redirectResult.idToken,
      redirectResult.consentSource,
    )
    .finally(() => {
      if (inFlightAppleRedirectVerification?.key === key) {
        inFlightAppleRedirectVerification = null;
      }
    });
  inFlightAppleRedirectVerification = { key, promise };
  return promise;
};

const getXRedirectCompletionKey = (redirectResult: XRedirectResult): string => {
  return `${redirectResult.flowId}::${redirectResult.status}::${redirectResult.errorCode}::${redirectResult.consentSource}`;
};

const completeXRedirectResultOnce = (
  redirectResult: XRedirectResult,
): Promise<AuthVerificationResponse> => {
  const key = getXRedirectCompletionKey(redirectResult);
  if (inFlightXRedirectCompletion && inFlightXRedirectCompletion.key === key) {
    return inFlightXRedirectCompletion.promise;
  }
  const promise = authClient
    .completeXRedirectAuth({ flowId: redirectResult.flowId })
    .finally(() => {
      if (inFlightXRedirectCompletion?.key === key) {
        inFlightXRedirectCompletion = null;
      }
    });
  inFlightXRedirectCompletion = { key, promise };
  return promise;
};

const getXAuthAction = (
  consentSource: "signin" | "settings",
): "signin" | "link" => {
  return consentSource === "settings" ? "link" : "signin";
};

const publishXAuthErrorFeedback = (
  consentSource: "signin" | "settings",
  message: string,
): void => {
  publishXAuthUiFeedback({
    target: consentSource,
    kind: "error",
    message,
  });
};

export function setAuthStatusGlobally(status: AuthStatus) {
  if (globalSetAuthStatus) {
    globalSetAuthStatus(status);
  }
}

export function useAuthStatus() {
  const [authState, setAuthState] = useState<AuthState>(() => ({
    authStatus: "loading",
    ...EMPTY_AUTH_IDENTITY,
  }));
  const [{ setAuthStatus, subscribe }] = useState(() =>
    createAuthRestoration({
      connection,
      authClient,
      storage,
      setAuthState,
      applyVerifiedProfile,
      consumeInitialIdentity,
      readInitialIdentity,
      repairInitialIdentity,
      didAttemptAuthentication,
    }),
  );

  useEffect(() => {
    globalSetAuthStatus = setAuthStatus;
    return () => {
      globalSetAuthStatus = null;
    };
  }, [setAuthStatus]);

  useEffect(() => {
    let cancelled = false;
    void sessionAuth.authStateReady().catch((error) => {
      if (!cancelled)
        setSignInInlineAuthError(
          error instanceof Error
            ? error.message
            : "Session storage is unavailable. Try again.",
        );
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(
    () =>
      restoreSessionRedirects({
        sessionAuth,
        clearAppleSignInTransientState,
        consumeAppleRedirectResult,
        clearXSignInTransientState,
        consumeXRedirectResult,
        completeApple: async (redirectResult, isCancelled) => {
          const shouldForceUnauthenticatedOnFailure =
            redirectResult.consentSource === "signin";
          try {
            const res = await verifyAppleRedirectResultOnce(redirectResult);
            if (isCancelled()) {
              return;
            }
            clearConsumedAppleRedirectResult();
            if (res && res.ok === true) {
              setSignInInlineAuthError(null);
              if (handleLoginSuccess(res)) {
                setAuthStatus("authenticated");
              }
            } else if (shouldForceUnauthenticatedOnFailure) {
              setAuthStatus("unauthenticated");
            }
          } catch (error) {
            if (!isCancelled()) {
              console.error("Apple redirect verify error:", error);
              const cooldownMessage = formatAuthCooldownErrorMessage(error);
              if (cooldownMessage) {
                setSignInInlineAuthError(cooldownMessage);
              }
              clearConsumedAppleRedirectResult();
              if (shouldForceUnauthenticatedOnFailure) {
                setAuthStatus("unauthenticated");
              }
            }
          }
        },
        completeX: async (redirectResult, isCancelled) => {
          const shouldForceUnauthenticatedOnFailure =
            redirectResult.consentSource === "signin";
          if (redirectResult.status === "failed") {
            console.error(
              "X redirect sign in callback failed:",
              redirectResult.errorCode || "unknown",
            );
            publishXAuthErrorFeedback(
              redirectResult.consentSource,
              formatXAuthErrorMessage(
                redirectResult.errorCode,
                getXAuthAction(redirectResult.consentSource),
              ),
            );
            clearConsumedXRedirectResult();
            if (shouldForceUnauthenticatedOnFailure) {
              setAuthStatus("unauthenticated");
            }
            return;
          }
          try {
            const res = await completeXRedirectResultOnce(redirectResult);
            if (isCancelled()) {
              return;
            }
            clearConsumedXRedirectResult();
            if (res && res.ok === true) {
              setSignInInlineAuthError(null);
              if (handleLoginSuccess(res)) {
                setAuthStatus("authenticated");
                if (redirectResult.consentSource === "settings") {
                  publishXAuthUiFeedback({
                    target: "settings",
                    kind: "success",
                    message: "X linked successfully.",
                  });
                }
              }
            } else if (shouldForceUnauthenticatedOnFailure) {
              setAuthStatus("unauthenticated");
            }
          } catch (error) {
            if (isCancelled()) {
              return;
            }
            console.error("X redirect verify error:", error);
            const cooldownMessage = formatAuthCooldownErrorMessage(error);
            if (cooldownMessage) {
              publishXAuthErrorFeedback(
                redirectResult.consentSource,
                cooldownMessage,
              );
            } else {
              publishXAuthErrorFeedback(
                redirectResult.consentSource,
                formatXAuthErrorMessage(
                  error,
                  getXAuthAction(redirectResult.consentSource),
                ),
              );
            }
            clearConsumedXRedirectResult();
            if (shouldForceUnauthenticatedOnFailure) {
              setAuthStatus("unauthenticated");
            }
          }
        },
      }),
    [setAuthStatus],
  );

  useEffect(() => subscribe({ window, document, navigator }), [subscribe]);

  return { authState, setAuthStatus };
}
