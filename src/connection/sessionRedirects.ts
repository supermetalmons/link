import type {
  clearAppleSignInTransientState,
  consumeAppleRedirectResult,
} from "./appleConnection";
import type {
  clearXSignInTransientState,
  consumeXRedirectResult,
} from "./xConnection";

type CompleteRedirect<Result> = (
  result: NonNullable<Result>,
  isCancelled: () => boolean,
) => Promise<void>;

type RedirectDependencies = {
  sessionAuth: {
    authStateReady(): Promise<void>;
    readonly restoredSessionId: string | null;
    readonly currentUser: { sessionId: string } | null;
  };
  clearAppleSignInTransientState: typeof clearAppleSignInTransientState;
  consumeAppleRedirectResult: typeof consumeAppleRedirectResult;
  clearXSignInTransientState: typeof clearXSignInTransientState;
  consumeXRedirectResult: typeof consumeXRedirectResult;
  completeApple: CompleteRedirect<
    ReturnType<typeof consumeAppleRedirectResult>
  >;
  completeX: CompleteRedirect<ReturnType<typeof consumeXRedirectResult>>;
};

export function restoreSessionRedirects({
  sessionAuth,
  clearAppleSignInTransientState,
  consumeAppleRedirectResult,
  clearXSignInTransientState,
  consumeXRedirectResult,
  completeApple,
  completeX,
}: RedirectDependencies) {
  let cancelled = false;
  const restore = async <Result>(
    clear: () => void,
    consume: () => Result | null,
    complete: CompleteRedirect<Result>,
    errorLabel: string,
  ) => {
    let result;
    try {
      await sessionAuth.authStateReady();
      if (cancelled) return;
      if (
        !sessionAuth.restoredSessionId ||
        sessionAuth.currentUser?.sessionId !== sessionAuth.restoredSessionId
      ) {
        clear();
        return;
      }
      result = consume();
    } catch (error) {
      console.error(errorLabel, error);
      return;
    }
    if (result) await complete(result, () => cancelled);
  };
  void restore(
    clearAppleSignInTransientState,
    consumeAppleRedirectResult,
    completeApple,
    "Apple redirect sign in error:",
  );
  void restore(
    clearXSignInTransientState,
    consumeXRedirectResult,
    completeX,
    "X redirect sign in parse error:",
  );
  return () => {
    cancelled = true;
  };
}
