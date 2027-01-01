import {
  getNavigationSortBucket,
  type NavigationGamesCursor,
} from "@mons/shared/navigation";
import type {
  NavigationGameItem,
  NavigationItem,
  RemoveWaitingNavigationGameResult,
} from "./connectionModels";
import type { AuthClient } from "./authClient";
import type { ConnectionEnvironment } from "./connectionEnvironment";
import {
  readNavigationGamesViaApi,
  removeNavigationGameViaApi,
} from "../services/gameplayApi";
import { startNavigationGamesPolling } from "./navigationGamesPoller";

const NAVIGATION_GAMES_POLL_INTERVAL_MS = 5_000;
const NAVIGATION_GAMES_MAX_CONSECUTIVE_FAILURES = 3;
export type NavigationGamesPageCursor = NavigationGamesCursor | null;

interface NavigationGamesPageResult {
  items: NavigationItem[];
  nextCursor: NavigationGamesPageCursor;
  hasMore: boolean;
}

type NavigationDependencies = Pick<
  ConnectionEnvironment,
  "setTimer" | "clearTimer" | "isForeground" | "addVisibilityListener" | "now"
> & {
  auth: Pick<AuthClient, "getAuthApiToken" | "ensureAuthenticated">;
  getLoginUid(): string | null;
  createSessionGuard(): () => boolean;
  logError(...values: unknown[]): void;
};

export function createNavigationClient(deps: NavigationDependencies) {
  const listeners = new Set<() => void>();
  const { auth, createSessionGuard } = deps;
  function notifyNavigationGamesChanged() {
    listeners.forEach((refresh) => refresh());
  }

  function addInvalidationListener(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  async function removeWaitingNavigationGame(
    inviteId: string,
  ): Promise<RemoveWaitingNavigationGameResult> {
    const normalizedInviteId =
      typeof inviteId === "string" ? inviteId.trim() : "";
    if (!normalizedInviteId) {
      return {
        ok: false,
        skipped: true,
        reason: "invalid-invite-id",
      };
    }
    try {
      await auth.ensureAuthenticated();
      const response = await removeNavigationGameViaApi(
        { inviteId: normalizedInviteId },
        auth.getAuthApiToken,
      );
      notifyNavigationGamesChanged();
      return response;
    } catch (error) {
      deps.logError("Error removing waiting navigation game:", error);
      throw error;
    }
  }

  function createOptimisticPendingAutomatchItem(
    inviteId: string,
  ): NavigationGameItem | null {
    if (!inviteId || inviteId === "") {
      return null;
    }
    return {
      id: inviteId,
      entityType: "game",
      inviteId,
      kind: "auto",
      status: "pending",
      sortBucket: getNavigationSortBucket("pending"),
      listSortAtMs: deps.now(),
      hostLoginId: deps.getLoginUid(),
      guestLoginId: null,
      opponentProfileId: null,
      opponentName: null,
      opponentEmoji: null,
      automatchStateHint: "pending",
      isPendingAutomatch: true,
      isOptimistic: true,
    };
  }

  async function getProfileGamesPage(
    maxItems: number,
    cursor: NavigationGamesPageCursor = null,
  ): Promise<NavigationGamesPageResult> {
    await auth.ensureAuthenticated();
    const boundedLimit =
      Number.isFinite(maxItems) && maxItems >= 1
        ? Math.min(100, Math.floor(maxItems))
        : 40;
    return readNavigationGamesViaApi(
      { limit: boundedLimit, cursor },
      auth.getAuthApiToken,
    );
  }

  function subscribeProfileGames(
    maxItems: number,
    onUpdate: (items: NavigationItem[]) => void,
    onError?: (error: unknown) => void,
    onPageMeta?: (result: NavigationGamesPageResult) => void,
  ): () => void {
    const sessionGuard = createSessionGuard();

    return startNavigationGamesPolling({
      addInvalidationListener,
      addVisibilityListener: deps.addVisibilityListener,
      clearTimer: deps.clearTimer,
      intervalMs: NAVIGATION_GAMES_POLL_INTERVAL_MS,
      isActive: sessionGuard,
      isVisible: deps.isForeground,
      load: () => getProfileGamesPage(maxItems),
      maxConsecutiveFailures: NAVIGATION_GAMES_MAX_CONSECUTIVE_FAILURES,
      onError: (error) => onError?.(error),
      onUpdate: (page) => {
        onUpdate(page.items);
        onPageMeta?.(page);
      },
      setTimer: deps.setTimer,
    });
  }

  return {
    notifyNavigationGamesChanged,
    addInvalidationListener,
    createSessionGuard,
    createOptimisticPendingAutomatchItem,
    subscribeProfileGames,
    getProfileGamesPage,
    removeWaitingNavigationGame,
  };
}
