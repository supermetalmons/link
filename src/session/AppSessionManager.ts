import { gameClients } from "../connection/connection";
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

type PendingTransitionRequest = {
  target: RouteState;
  options: SessionTransitionOptions | undefined;
  waiters: Array<() => void>;
};

let initialized = false;
let isTransitioning = false;
let isApplyingNavigation = false;
let currentTarget: RouteState | null = null;
let spectatorRetry: RouteState | undefined;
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

const canInheritAutojoin = (
  previous: RouteState,
  target: RouteState,
  options?: SessionTransitionOptions,
) =>
  !options?.force &&
  !options?.resetProfileScope &&
  isSameBackgroundRoute(previous, target);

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
  if (incoming?.skipAutojoin !== undefined) {
    merged.skipAutojoin = incoming.skipAutojoin;
  } else if (
    existing?.skipAutojoin !== undefined &&
    canInheritAutojoin(pending.target, target, incoming)
  ) {
    merged.skipAutojoin = existing.skipAutojoin;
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

const bootstrapForRoute = async (
  target: RouteState,
  skipAutojoin = false,
  waitingInviteId?: string,
) => {
  await waitForBoardRoot();
  await go(target, skipAutojoin, waitingInviteId, gameClients);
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
  const from = currentTarget ?? getCurrentRouteState();
  const canReuse = currentTarget !== null && !options?.force;
  if (canReuse && routeStatesMatch(from, target)) {
    if (!options?.resetProfileScope) return;
    if (target.mode === "home") {
      teardownProfileScope();
      return;
    }
  }
  const lightweight =
    canReuse &&
    !options?.resetProfileScope &&
    isSameBackgroundRoute(from, target);
  const skipAutojoin =
    options?.skipAutojoin ??
    (!!spectatorRetry && canInheritAutojoin(spectatorRetry, target, options));
  isTransitioning = true;
  try {
    if (!lightweight) {
      currentTarget = null;
      spectatorRetry = undefined;
      incrementSessionEpoch();
    }
    if (!options?.skipNavigation) {
      applyPathForTarget(target, options?.replace === true);
    }
    syncEventModalToRoute(target);
    if (!lightweight) {
      const waitingInviteId = teardownMatchScope(
        skipAutojoin || options?.resetProfileScope ? undefined : target,
      );
      if (options?.resetProfileScope) teardownProfileScope();
      beginMatchSession();
      await bootstrapForRoute(target, skipAutojoin, waitingInviteId);
    }
    currentTarget = target;
    logTransition(from, target);
  } catch (error) {
    if (lightweight) {
      currentTarget = getCurrentRouteState();
      console.error("session-transition-light-failed", {
        from: from.path,
        to: target.path,
        error,
      });
      return;
    }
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
        skipAutojoin && isSameBackgroundRoute(target, recoveryTarget),
      );
      currentTarget = recoveryTarget;
      logTransition(from, recoveryTarget);
    } catch (recoveryError) {
      currentTarget = null;
      if (skipAutojoin) spectatorRetry = target;
      console.error("session-transition-recovery-failed", {
        from: from.path,
        to: target.path,
        recoveryError,
      });
      try {
        teardownMatchScope();
      } catch (cleanupError) {
        console.error("session-transition-cleanup-failed", {
          from: from.path,
          to: target.path,
          cleanupError,
        });
      }
    }
  } finally {
    isTransitioning = false;
    const queued = pendingTransitionRequest;
    pendingTransitionRequest = null;
    if (queued) {
      try {
        await runTransition(queued.target, queued.options);
      } finally {
        queued.waiters.forEach((resolve) => resolve());
      }
    }
  }
};

export const transition = async (
  target: RouteState,
  options?: SessionTransitionOptions,
) => {
  await runTransition(target, options);
};

export const transitionToHome = ({
  forceMatchScopeReset = false,
  ...options
}: TransitionToHomeOptions = {}) =>
  transition(createHomeTarget(), { ...options, force: forceMatchScopeReset });

export const isTransitionInProgress = (): boolean => {
  return isTransitioning;
};

export const getCurrentTarget = () => currentTarget;

export const initializeAppSessionManager = () => {
  if (initialized) {
    return;
  }
  initialized = true;
  initializeNavigation();
  subscribeToNavigationState((routeState, source) => {
    if (source !== "push" && source !== "replace" && source !== "popstate") {
      return;
    }
    if (isApplyingNavigation) {
      return;
    }
    syncEventModalToRoute(routeState);
    void transition(routeState, { skipNavigation: true });
  });
  void transition(getCurrentRouteState(), {
    skipNavigation: true,
    force: true,
  });
};

bindSessionTransitionRuntime({
  transition,
  transitionToHome,
  isTransitionInProgress,
});
