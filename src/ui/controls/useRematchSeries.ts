import { useCallback, useEffect, useRef, useState } from "react";
import {
  didSelectRematchSeriesMatch,
  getRematchSeriesNavigatorItems,
  preloadRematchSeriesScores,
  type RematchSeriesNavigatorItem,
} from "../../game/gameController";
import { getSessionGuard } from "../../game/matchSession";
import { subscribeMoveHistoryPopupReload } from "./moveHistoryPopupStore";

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

const hasMissingHistoricalScores = (items: RematchSeriesNavigatorItem[]) =>
  items.some(
    (item) =>
      !item.isActiveMatch &&
      !item.isPendingResponse &&
      (item.whiteScore === null || item.blackScore === null),
  );

export function useRematchSeries({
  sessionId,
  setMatchScopedTimeout,
  clearTrackedMatchScopedTimeout,
}: RematchSeriesOptions) {
  const [, setHistoryUiVersion] = useState(0);
  const [selectingSession, setSelectingSession] = useState<number | null>(null);
  const selectionLockRef = useRef<number | null>(null);

  useEffect(() => {
    return subscribeMoveHistoryPopupReload(() => {
      setHistoryUiVersion((value) => value + 1);
    });
  }, []);

  const items = readRematchSeriesItems();
  const matchesKey = items.map((item) => item.matchId).join("|");

  useEffect(() => {
    if (matchesKey === "") return;

    const isCurrent = getSessionGuard();
    let isDisposed = false;
    let retryTimeoutId: number | null = null;
    let retryCount = 0;

    const runPreload = async () => {
      let didChange = false;
      try {
        didChange = await preloadRematchSeriesScores();
      } catch {
        didChange = false;
      }
      if (isDisposed || !isCurrent()) return;
      if (didChange) setHistoryUiVersion((value) => value + 1);
      if (!hasMissingHistoricalScores(readRematchSeriesItems())) return;
      if (retryCount >= 8) return;

      retryCount += 1;
      retryTimeoutId = setMatchScopedTimeout(() => {
        void runPreload();
      }, 650);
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
    matchesKey,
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
