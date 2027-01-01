import {
  useCallback,
  useLayoutEffect,
  useEffect,
  useReducer,
  useRef,
} from "react";
import { connection, navigationClient } from "../../connection/connection";
import type { NavigationGameItem } from "../../connection/connectionModels";
import {
  didClickAutomatchButton,
  didClickCancelAutomatchButton,
  dismissPendingAutomatchTransition,
} from "../../game/gameController";
import {
  decrementLifecycleCounter,
  incrementLifecycleCounter,
} from "../../lifecycle/lifecycleDiagnostics";
import { getCurrentRouteState } from "../../navigation/routeState";
import { soundPlayer } from "../../utils/SoundPlayer";
import {
  automatchCancellationReducer,
  deriveAutomatchControls,
  initialAutomatchCancellation,
  type AutomatchMode,
} from "./bottomControlsState";
import {
  NAVIGATION_PENDING_CANCEL_INTENT_TTL_MS,
  getCancelAutomatchRevealDeadlineMs,
  hasControlDeadlineElapsed,
} from "./controlTiming";

type PendingCancelIntent = {
  inviteId: string;
  expiresAt: number;
  deadline: number;
};

export const useAutomatchControls = ({
  mode,
  sessionId,
  profileId,
  createProfileRequestGuard,
  setOptimisticPendingAutomatch,
}: {
  mode: AutomatchMode;
  sessionId: number;
  profileId: string;
  createProfileRequestGuard: () => () => boolean;
  setOptimisticPendingAutomatch: (item: NavigationGameItem | null) => void;
}) => {
  const [cancel, dispatch] = useReducer(
    automatchCancellationReducer,
    initialAutomatchCancellation,
  );
  const previousProfileId = useRef(profileId);
  const cancellationRef = useRef<symbol | null>(null);
  const pendingIntentRef = useRef<PendingCancelIntent | null>(null);
  const loadingSelectionRef = useRef<{
    inviteId: string;
    sessionId: number;
    isCurrent: () => boolean;
  } | null>(null);
  const revealTimeoutRef = useRef<number | null>(null);
  const revealDeadlineRef = useRef<number | null>(null);

  const clearRevealTimer = useCallback(() => {
    if (revealTimeoutRef.current !== null) {
      window.clearTimeout(revealTimeoutRef.current);
      revealTimeoutRef.current = null;
      decrementLifecycleCounter("uiTimeouts");
    }
  }, []);

  const clearMatchScope = useCallback(() => {
    clearRevealTimer();
    revealDeadlineRef.current = null;
  }, [clearRevealTimer]);

  const reset = useCallback(() => {
    clearMatchScope();
    cancellationRef.current = null;
    pendingIntentRef.current = null;
    loadingSelectionRef.current = null;
  }, [clearMatchScope]);

  const tryRevealCancelFromDeadline = useCallback(() => {
    if (!hasControlDeadlineElapsed(revealDeadlineRef.current, Date.now())) {
      return;
    }
    clearMatchScope();
    dispatch("revealCancel");
  }, [clearMatchScope]);

  useEffect(() => {
    const handleDeadlineCheck = () => {
      if (document.visibilityState !== "hidden") {
        tryRevealCancelFromDeadline();
      }
    };
    handleDeadlineCheck();
    document.addEventListener("visibilitychange", handleDeadlineCheck);
    window.addEventListener("focus", handleDeadlineCheck);
    window.addEventListener("pageshow", handleDeadlineCheck);
    return () => {
      document.removeEventListener("visibilitychange", handleDeadlineCheck);
      window.removeEventListener("focus", handleDeadlineCheck);
      window.removeEventListener("pageshow", handleDeadlineCheck);
    };
  }, [tryRevealCancelFromDeadline]);

  useLayoutEffect(() => {
    const selection = loadingSelectionRef.current;
    loadingSelectionRef.current = null;
    if (mode !== "waiting") {
      const restorePending =
        mode === "unavailable" &&
        selection?.sessionId === sessionId &&
        selection.inviteId === getCurrentRouteState().inviteId &&
        selection.isCurrent();
      reset();
      setOptimisticPendingAutomatch(null);
      dispatch(restorePending ? "selectPending" : "reset");
      return;
    }

    const now = Date.now();
    const intent = pendingIntentRef.current;
    if (intent && revealDeadlineRef.current === null) {
      const route = getCurrentRouteState();
      if (
        intent.expiresAt >= now &&
        route.mode === "invite" &&
        route.inviteId === intent.inviteId
      )
        revealDeadlineRef.current = intent.deadline;
      pendingIntentRef.current = null;
    }
    const deadline = revealDeadlineRef.current;
    if (deadline === null || deadline <= now) {
      clearMatchScope();
      dispatch("finishCancellation");
      dispatch("revealCancel");
      return;
    }
    dispatch("reset");
    revealTimeoutRef.current = window.setTimeout(() => {
      clearMatchScope();
      dispatch("revealCancel");
    }, deadline - now);
    incrementLifecycleCounter("uiTimeouts");
    tryRevealCancelFromDeadline();
    return clearRevealTimer;
  }, [
    mode,
    sessionId,
    reset,
    setOptimisticPendingAutomatch,
    clearMatchScope,
    clearRevealTimer,
    tryRevealCancelFromDeadline,
  ]);

  useLayoutEffect(() => {
    if (previousProfileId.current && previousProfileId.current !== profileId) {
      cancellationRef.current = null;
      dispatch(mode === "unavailable" ? "reset" : "finishCancellation");
    }
    previousProfileId.current = profileId;
  }, [mode, profileId]);

  useEffect(
    () => () => {
      reset();
      dismissPendingAutomatchTransition();
    },
    [reset],
  );

  const beginAutomatchFlow = useCallback(
    (options?: { skipSoundInit?: boolean }) => {
      const isAutomatchRequestCurrent = createProfileRequestGuard();
      reset();
      const deadline = getCancelAutomatchRevealDeadlineMs(null, Date.now());
      revealDeadlineRef.current = deadline;
      if (!options?.skipSoundInit) {
        soundPlayer.initializeOnUserInteraction(false);
      }
      void didClickAutomatchButton((inviteId) => {
        pendingIntentRef.current = {
          inviteId,
          expiresAt: Date.now() + NAVIGATION_PENDING_CANCEL_INTENT_TTL_MS,
          deadline,
        };
        if (isAutomatchRequestCurrent()) {
          const item =
            navigationClient.createOptimisticPendingAutomatchItem(inviteId);
          if (item) setOptimisticPendingAutomatch(item);
        }
      });
    },
    [createProfileRequestGuard, reset, setOptimisticPendingAutomatch],
  );

  const cancelAutomatch = useCallback(() => {
    if (cancel.status !== "ready") return;
    const cancellation = Symbol();
    cancellationRef.current = cancellation;
    dispatch("requestCancellation");
    const current = () => cancellationRef.current === cancellation;
    void didClickCancelAutomatchButton(current, () => {
      if (current()) dispatch("finishCancellation");
    });
  }, [cancel.status]);

  const selectNavigationGame = useCallback(
    (inviteId: string, isPending: boolean) => {
      const route = getCurrentRouteState();
      if (route.inviteId === inviteId) {
        loadingSelectionRef.current = null;
        if (!isPending || cancel.status !== "hidden") return;
        if (mode === "waiting") {
          reset();
          dispatch("revealCancel");
        } else if (mode === "unavailable" && route.autojoin) {
          dispatch("selectPending");
        } else if (
          route.autojoin &&
          mode === "hidden" &&
          !connection.getActiveContextSnapshot()
        ) {
          loadingSelectionRef.current = {
            inviteId,
            sessionId,
            isCurrent: createProfileRequestGuard(),
          };
        }
        return;
      }
      reset();
      dispatch(isPending ? "selectPending" : "reset");
    },
    [mode, sessionId, cancel.status, createProfileRequestGuard, reset],
  );

  return {
    state: deriveAutomatchControls(mode, cancel),
    beginAutomatchFlow,
    cancelAutomatch,
    selectNavigationGame,
    clearMatchScope,
  };
};
