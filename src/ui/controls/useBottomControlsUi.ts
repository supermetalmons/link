import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { GameControlsPresentation } from "../../game/gameControlsModel";
import {
  getGameControlsSnapshot,
  dispatchGameControls,
  updateGameControlsPresentation,
} from "../../game/gameControlsStore";
import {
  bottomControlsUiReducer,
  createBottomControlsUiState,
  type BottomControlsUiAction,
} from "./bottomControlsUiState";

export const useBottomControlsUi = () => {
  const isMounted = useRef(false);
  useLayoutEffect(() => {
    isMounted.current = true;
    dispatchGameControls({ type: "setConfirmation", confirmation: "none" });
    return () => {
      isMounted.current = false;
    };
  }, []);
  const [popups, setPopups] = useState(
    () =>
      createBottomControlsUiState(
        getGameControlsSnapshot().presentation.gameControls.timer.config,
      ).popups,
  );
  const currentPopups = useRef(popups);
  const updatePresentation = useCallback(
    (updates: Partial<GameControlsPresentation>) => {
      if (isMounted.current) updateGameControlsPresentation(updates);
    },
    [],
  );
  const dispatch = useCallback((action: BottomControlsUiAction) => {
    if (!isMounted.current) return;
    const previous = {
      gameControls: getGameControlsSnapshot().presentation.gameControls,
      popups: currentPopups.current,
    };
    const next = bottomControlsUiReducer(previous, action);
    currentPopups.current = next.popups;
    if (next.gameControls !== previous.gameControls)
      updateGameControlsPresentation({ gameControls: next.gameControls });
    setPopups(next.popups);
  }, []);
  return { popups, dispatch, updatePresentation };
};
