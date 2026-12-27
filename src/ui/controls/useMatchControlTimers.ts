import {
  elapsedTimerMs,
  readTimerClock,
  type TimerTiming,
} from "../../game/timerClock";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import {
  decrementLifecycleCounter,
  incrementLifecycleCounter,
} from "../../lifecycle/lifecycleDiagnostics";
import type {
  GameControlsAction,
  GameControlsState,
} from "./bottomControlsState";

export const useMatchControlTimers = ({
  recheckClaimDeadline,
  timer,
  dispatchGameControls,
}: {
  recheckClaimDeadline: () => void;
  timer: GameControlsState["timer"];
  dispatchGameControls: (action: GameControlsAction) => void;
}) => {
  const matchScopedTimeoutIdsRef = useRef<Set<number>>(new Set());

  const clearTrackedMatchScopedTimeout = useCallback(
    (timeoutId: number | null) => {
      if (timeoutId === null) {
        return;
      }
      if (matchScopedTimeoutIdsRef.current.has(timeoutId)) {
        matchScopedTimeoutIdsRef.current.delete(timeoutId);
        decrementLifecycleCounter("uiTimeouts");
      }
      clearTimeout(timeoutId);
    },
    [],
  );

  const setMatchScopedTimeout = useCallback(
    (callback: () => void, delay: number, guard?: () => boolean): number => {
      const timeoutId = window.setTimeout(() => {
        if (matchScopedTimeoutIdsRef.current.has(timeoutId)) {
          matchScopedTimeoutIdsRef.current.delete(timeoutId);
          decrementLifecycleCounter("uiTimeouts");
        }
        if (guard && !guard()) {
          return;
        }
        callback();
      }, delay);
      matchScopedTimeoutIdsRef.current.add(timeoutId);
      incrementLifecycleCounter("uiTimeouts");
      return timeoutId;
    },
    [],
  );

  const clearMatchScopedTimeouts = useCallback(() => {
    matchScopedTimeoutIdsRef.current.forEach((timeoutId) => {
      clearTimeout(timeoutId);
      decrementLifecycleCounter("uiTimeouts");
    });
    matchScopedTimeoutIdsRef.current.clear();
  }, []);

  const { enableAfterMs, config } = timer;
  useLayoutEffect(() => {
    if (enableAfterMs === null || !("startedAt" in config)) return;
    let timeoutId: number | null = null;
    const check = () => {
      const now = readTimerClock();
      const remaining = enableAfterMs - elapsedTimerMs(config.startedAt, now);
      if (remaining <= 0) {
        dispatchGameControls({ type: "checkTimerDeadline", now });
        return;
      }
      timeoutId = setMatchScopedTimeout(check, Math.ceil(remaining));
    };
    check();
    return () => clearTrackedMatchScopedTimeout(timeoutId);
  }, [
    enableAfterMs,
    config,
    dispatchGameControls,
    setMatchScopedTimeout,
    clearTrackedMatchScopedTimeout,
  ]);

  useEffect(() => {
    const handleTimerDeadlineCheck = () => {
      if (document.visibilityState === "hidden") {
        return;
      }
      dispatchGameControls({
        type: "checkTimerDeadline",
        now: readTimerClock(),
      });
      recheckClaimDeadline();
    };
    handleTimerDeadlineCheck();
    document.addEventListener("visibilitychange", handleTimerDeadlineCheck);
    window.addEventListener("focus", handleTimerDeadlineCheck);
    window.addEventListener("pageshow", handleTimerDeadlineCheck);
    window.addEventListener("online", handleTimerDeadlineCheck);
    return () => {
      document.removeEventListener(
        "visibilitychange",
        handleTimerDeadlineCheck,
      );
      window.removeEventListener("focus", handleTimerDeadlineCheck);
      window.removeEventListener("pageshow", handleTimerDeadlineCheck);
      window.removeEventListener("online", handleTimerDeadlineCheck);
    };
  }, [dispatchGameControls, recheckClaimDeadline]);

  const hideTimerButtons = useCallback(() => {
    dispatchGameControls({ type: "hideTimers" });
  }, [dispatchGameControls]);

  const showTimerButtonProgressing = useCallback(
    (
      currentProgress: number,
      target: number,
      enableWhenTargetReached: boolean,
      timing: TimerTiming = { startedAt: readTimerClock() },
    ) => {
      dispatchGameControls({
        type: "showTimerProgress",
        enableWhenTargetReached,
        config: {
          duration: target,
          progress: currentProgress,
          ...timing,
        },
      });
    },
    [dispatchGameControls],
  );

  return {
    setMatchScopedTimeout,
    clearTrackedMatchScopedTimeout,
    clearMatchScopedTimeouts,
    hideTimerButtons,
    showTimerButtonProgressing,
  };
};
