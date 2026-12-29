import { useCallback, useEffect, useRef, useState } from "react";
import {
  didSelectRematchSeriesMatch,
  getRematchSeriesNavigatorItems,
  preloadRematchSeriesScores,
  type RematchSeriesNavigatorItem,
} from "../../game/gameController";
import { getSessionGuard } from "../../game/matchSession";
import { subscribeRematchSeriesReload } from "./moveHistoryPopupStore";

type RematchSeriesOptions = {
  sessionId: number;
  setMatchScopedTimeout: (callback: () => void, delay: number) => number;
  clearTrackedMatchScopedTimeout: (timeoutId: number | null) => void;
};

const readRematchSeriesItems = (): RematchSeriesNavigatorItem[] => {
  try {
    return getRematchSeriesNavigatorItems();
  } catch {
    return [];
  }
};

export function useRematchSeries({
  sessionId,
  setMatchScopedTimeout,
  clearTrackedMatchScopedTimeout,
}: RematchSeriesOptions) {
  const [, setSeriesVersion] = useState(0);
  const [selectingSession, setSelectingSession] = useState<number | null>(null);
  const selectionLockRef = useRef<number | null>(null);

  useEffect(() => {
    return subscribeRematchSeriesReload(() => {
      setSeriesVersion((value) => value + 1);
    });
  }, []);

  const items = readRematchSeriesItems();
  const scorePreloadKey = items.length
    ? JSON.stringify(
        items.map((item) => [
          item.matchId,
          item.isActiveMatch,
          item.isPendingResponse,
        ]),
      )
    : null;

  useEffect(() => {
    if (!scorePreloadKey) return;

    const isCurrent = getSessionGuard();
    let isDisposed = false;
    let retryTimeoutId: number | null = null;
    let retryCount = 0;

    const runPreload = async () => {
      const delay = await preloadRematchSeriesScores()?.catch(() => 650);
      if (isDisposed || !isCurrent() || delay == null || retryCount >= 8)
        return;
      retryCount++;
      retryTimeoutId = setMatchScopedTimeout(runPreload, delay);
    };

    void runPreload();

    return () => {
      isDisposed = true;
      if (retryTimeoutId !== null) {
        clearTrackedMatchScopedTimeout(retryTimeoutId);
      }
    };
  }, [
    clearTrackedMatchScopedTimeout,
    scorePreloadKey,
    sessionId,
    setMatchScopedTimeout,
  ]);

  const selectMatch = useCallback(
    async (matchId: string) => {
      if (selectionLockRef.current === sessionId) return;

      selectionLockRef.current = sessionId;
      setSelectingSession(sessionId);
      try {
        await didSelectRematchSeriesMatch(matchId);
      } finally {
        if (selectionLockRef.current === sessionId) {
          selectionLockRef.current = null;
          setSelectingSession(null);
        }
      }
    },
    [sessionId],
  );

  return { items, isSelecting: selectingSession === sessionId, selectMatch };
}
