import { closeTransientUi } from "../ui/uiSession";
import { disposeGameSession } from "../game/gameController";
import { resetBoardRuntime } from "../game/board";
import { connection } from "../connection/connection";
import { resetWagerStore } from "../game/wagerState";
import { resetMainGameLoadedState } from "../game/mainGameLoadState";
import { getLifecycleCounters } from "./lifecycleDiagnostics";
import type { RouteState } from "../navigation/routeState";

const reportMatchScopeCounterDrift = () => {
  if (import.meta.env.PROD) {
    return;
  }
  const counters = getLifecycleCounters();
  const drift = {
    connectionObservers: counters.connectionObservers,
    boardDomListeners: counters.boardDomListeners,
    boardIntervals: counters.boardIntervals,
    boardTimeouts: counters.boardTimeouts,
    boardRaf: counters.boardRaf,
    gameTimeouts: counters.gameTimeouts,
    uiTimeouts: counters.uiTimeouts,
  };
  const hasDrift = Object.values(drift).some((value) => value !== 0);
  if (hasDrift) {
    console.warn("match-scope-counters-not-baseline", drift);
  }
};

export const teardownMatchScope = (nextRouteState?: RouteState) => {
  closeTransientUi();
  const waitingInviteId = disposeGameSession(nextRouteState);
  if (!nextRouteState) resetBoardRuntime();
  connection.beginMatchSessionTeardown();
  connection.detachFromMatchSession();
  resetWagerStore();
  resetMainGameLoadedState();
  reportMatchScopeCounterDrift();
  return waitingInviteId;
};

export const teardownProfileScope = () => {
  connection.detachFromProfileSession();
};
