import { go } from "../game/gameController";
import { markMainGameRoutePrepared } from "../game/mainGameLoadState";
import {
  beginMatchSession,
  getCurrentSessionEpoch,
  getCurrentSessionId as getMatchSessionId,
  incrementSessionEpoch,
} from "../game/matchSession";
import { getLifecycleCounters } from "../lifecycle/lifecycleDiagnostics";
import {
  teardownMatchScope,
  teardownProfileScope,
} from "../lifecycle/lifecycleManager";
import {
  initializeNavigation,
  pushRoutePath,
  replaceRoutePath,
  subscribeToNavigationState,
} from "../navigation/appNavigation";
import {
  type RouteState,
  getCurrentRouteState,
  getRoutePathForTarget,
  isSameBackgroundRoute,
} from "../navigation/routeState";
import { syncEventModalToRoute } from "../ui/event/modalState";
import { INVALID_SNAPSHOT_ROUTE_ERROR } from "./sessionErrors";
import {
  bindSessionTransitionRuntime,
  type SessionTransitionOptions,
  type TransitionToHomeOptions,
} from "./sessionTransitionPort";

type AppSessionTarget = RouteState;
type PendingTransitionRequest = {
  target: RouteState;
  options: SessionTransitionOptions | undefined;
  waiters: Array<() => void>;
};

let initialized = false;
let isTransitioning = false;
let isApplyingNavigation = false;
let currentTarget: AppSessionTarget = getCurrentRouteState();
let pendingTransitionRequest: PendingTransitionRequest | null = null;

const waitForBoardRoot = async (timeoutMs = 30000) => {
  if (document.getElementById("monsboard")) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const startedAt = performance.now();
    const poll = () => {
      if (document.getElementById("monsboard")) {
        resolve();
      } else if (performance.now() - startedAt >= timeoutMs) {
        reject(new Error("monsboard-root-timeout"));
      } else {
        window.setTimeout(poll, 16);
      }
    };
    poll();
  });
};

const routeStatesMatch = (a: RouteState, b: RouteState) => {
  return (
    a.mode === b.mode &&
    a.path === b.path &&
    a.inviteId === b.inviteId &&
    a.snapshotId === b.snapshotId &&
    a.eventId === b.eventId &&
    a.autojoin === b.autojoin
  );
};

const mergeQueuedTransitionOptions = (
  pending: PendingTransitionRequest,
  target: RouteState,
  incoming?: SessionTransitionOptions,
): SessionTransitionOptions | undefined => {
  const existing = pending.options;
  const merged: SessionTransitionOptions = {};
  if (incoming?.replace !== undefined) {
    merged.replace = incoming.replace;
  }
  if (incoming?.skipNavigation !== undefined) {
    merged.skipNavigation = incoming.skipNavigation;
  }
  if (existing?.force || incoming?.force) {
    merged.force = true;
  }
  if (existing?.resetProfileScope || incoming?.resetProfileScope) {
    merged.resetProfileScope = true;
  }
  if (
    incoming?.skipAutojoin ??
    (existing?.skipAutojoin &&
      !incoming?.force &&
      isSameBackgroundRoute(pending.target, target))
  ) {
    merged.skipAutojoin = true;
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
};

const createHomeTarget = (): RouteState => {
  return {
    mode: "home",
    path: "",
    inviteId: null,
    snapshotId: null,
    eventId: null,
    autojoin: false,
  };
};

const logTransition = (from: RouteState, to: RouteState) => {
  const counters = getLifecycleCounters();
  console.log("session-transition", {
    from: from.path,
    to: to.path,
    sessionId: getMatchSessionId(),
    epoch: getCurrentSessionEpoch(),
    counters,
  });
};

const applyPathForTarget = (target: RouteState, replace = false) => {
  const nextPath = getRoutePathForTarget(
    target,
    isSameBackgroundRoute(getCurrentRouteState(), target)
      ? window.location
      : undefined,
  );
  if (
    `${window.location.pathname}${window.location.search}${window.location.hash}` ===
    nextPath
  ) {
    return;
  }
  isApplyingNavigation = true;
  try {
    if (replace) {
      replaceRoutePath(nextPath);
    } else {
      pushRoutePath(nextPath);
    }
  } finally {
    isApplyingNavigation = false;
  }
};

const bootstrapForRoute = async (target: RouteState, skipAutojoin = false) => {
  await waitForBoardRoot();
  await go(target, skipAutojoin);
  markMainGameRoutePrepared();
};

const runTransition = async (
  target: RouteState,
  options?: SessionTransitionOptions,
) => {
  if (isTransitioning) {
    return new Promise<void>((resolve) => {
      if (pendingTransitionRequest) {
        pendingTransitionRequest.options = mergeQueuedTransitionOptions(
          pendingTransitionRequest,
          target,
          options,
        );
        pendingTransitionRequest.target = target;
        pendingTransitionRequest.waiters.push(resolve);
      } else {
        pendingTransitionRequest = { target, options, waiters: [resolve] };
      }
    });
  }
  const from = currentTarget;
  if (!options?.force && routeStatesMatch(from, target)) {
    return;
  }
  const shouldUseLightweightTransition =
    !options?.force &&
    !options?.resetProfileScope &&
    isSameBackgroundRoute(from, target);
  isTransitioning = true;
  if (shouldUseLightweightTransition) {
    try {
      if (!options?.skipNavigation) {
        applyPathForTarget(target, options?.replace === true);
      }
      syncEventModalToRoute(target);
      currentTarget = target;
      logTransition(from, target);
    } catch (error) {
      currentTarget = getCurrentRouteState();
      console.error("session-transition-light-failed", {
        from: from.path,
        to: target.path,
        error,
      });
    } finally {
      isTransitioning = false;
    }
    const queuedRequest = pendingTransitionRequest;
    pendingTransitionRequest = null;
    if (queuedRequest) {
      if (
        queuedRequest.options?.force ||
        !routeStatesMatch(queuedRequest.target, currentTarget)
      ) {
        await runTransition(queuedRequest.target, queuedRequest.options);
      }
      queuedRequest.waiters.forEach((resolve) => resolve());
    }
    return;
  }
  incrementSessionEpoch();
  try {
    if (!options?.skipNavigation) {
      applyPathForTarget(target, options?.replace === true);
    }
    syncEventModalToRoute(target);
    teardownMatchScope(target);
    if (options?.resetProfileScope) {
      teardownProfileScope();
    }
    beginMatchSession();
    await bootstrapForRoute(target, options?.skipAutojoin);
    currentTarget = target;
    logTransition(from, target);
  } catch (error) {
    console.error("session-transition-failed", {
      from: from.path,
      to: target.path,
      error,
    });
    const shouldRecoverToHome =
      error instanceof Error && error.message === INVALID_SNAPSHOT_ROUTE_ERROR;
    try {
      teardownMatchScope();
      const recoveryTarget = shouldRecoverToHome
        ? createHomeTarget()
        : getCurrentRouteState();
      if (shouldRecoverToHome) {
        applyPathForTarget(recoveryTarget, true);
      }
      syncEventModalToRoute(recoveryTarget);
      beginMatchSession();
      await bootstrapForRoute(
        recoveryTarget,
        options?.skipAutojoin && isSameBackgroundRoute(target, recoveryTarget),
      );
      currentTarget = recoveryTarget;
      logTransition(from, recoveryTarget);
    } catch (recoveryError) {
      currentTarget = getCurrentRouteState();
      console.error("session-transition-recovery-failed", {
        from: from.path,
        to: target.path,
        recoveryError,
      });
    }
  } finally {
    isTransitioning = false;
  }
  const queuedRequest = pendingTransitionRequest;
  pendingTransitionRequest = null;
  if (queuedRequest) {
    if (
      queuedRequest.options?.force ||
      !routeStatesMatch(queuedRequest.target, currentTarget)
    ) {
      await runTransition(queuedRequest.target, queuedRequest.options);
    }
    queuedRequest.waiters.forEach((resolve) => resolve());
  }
};

/** @knipExternal Imported by browser-injected fixtures in test/bottomControls.browser.mjs. */
export const transition = async (
  target: RouteState,
  options?: SessionTransitionOptions,
) => {
  await runTransition(target, options);
};

export const transitionToHome = async (options?: TransitionToHomeOptions) => {
  const homeTarget = createHomeTarget();
  const shouldForceMatchScopeReset = options?.forceMatchScopeReset === true;
  const activeTarget = currentTarget;
  if (
    !routeStatesMatch(activeTarget, homeTarget) ||
    shouldForceMatchScopeReset
  ) {
    await transition(homeTarget, {
      ...(options?.resetProfileScope === undefined
        ? {}
        : { resetProfileScope: options.resetProfileScope }),
      force: shouldForceMatchScopeReset,
      ...(options?.replace === undefined ? {} : { replace: options.replace }),
    });
  } else if (options?.resetProfileScope) {
    teardownProfileScope();
  }
};

export const isTransitionInProgress = (): boolean => {
  return isTransitioning;
};

export const getCurrentTarget = (): RouteState => {
  return currentTarget;
};

export const initializeAppSessionManager = () => {
  if (initialized) {
    return;
  }
  initialized = true;
  initializeNavigation();
  currentTarget = getCurrentRouteState();
  subscribeToNavigationState((routeState, source) => {
    if (source !== "push" && source !== "replace" && source !== "popstate") {
      return;
    }
    if (isApplyingNavigation) {
      return;
    }
    syncEventModalToRoute(routeState);
    if (!isTransitioning && routeStatesMatch(routeState, currentTarget)) {
      return;
    }
    void transition(routeState, { skipNavigation: true });
  });
  void transition(currentTarget, { skipNavigation: true, force: true });
};

bindSessionTransitionRuntime({
  transition,
  transitionToHome,
  isTransitionInProgress,
});
