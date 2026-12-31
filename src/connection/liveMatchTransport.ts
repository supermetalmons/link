import { GameplayApiError } from "../services/gameplayApi";
import type { InviteMetadataSnapshot } from "@mons/shared/invite-metadata";
import type { AuthTokenProvider } from "../services/authApi";
import { createGameSocketProtocols } from "../services/matchSyncApi";
import type { SessionUser } from "../session/sessionAuth";
import type { ConnectionServices } from "./browserConnectionServices";
import { GameSocket } from "./gameSocket";
import type { MatchRuntimeContext } from "./matchRuntimeContext";

export class StaleMatchCommand extends GameplayApiError {
  constructor() {
    super("aborted", "request-aborted");
  }
}

export type LiveMatchAccess = {
  services: ConnectionServices;
  context: MatchRuntimeContext;
  isCurrent(): boolean;
  tokenProvider(): AuthTokenProvider & { assertCurrentUser(): void };
  addWakeListener(listener: () => void): () => void;
};

type Observer = { stop(): void };

export type LiveMatchTransport = ReturnType<typeof createLiveMatchTransport>;

export function createLiveMatchTransport(
  access: LiveMatchAccess,
  invite: InviteMetadataSnapshot,
) {
  const { services, context } = access;
  const observers = new Set<Observer>();
  let disposed = false;
  const isActive = () =>
    !disposed &&
    access.isCurrent() &&
    services.sessionAuth.currentUser?.uid === context.loginUid;
  const tokenProvider = () => access.tokenProvider();
  const protocols =
    (encode: (token: string) => string[]) => async (forceRefresh: boolean) => {
      const provider = tokenProvider();
      const token = await provider(forceRefresh);
      provider.assertCurrentUser();
      return encode(token);
    };
  const options = {
    createSocket: services.createSocket,
    getTokenRemainingMs: (token: string) =>
      services.sessionAuth.getTokenRemainingMs(token),
    isActive,
    isOnline: () =>
      typeof services.navigator === "undefined" || services.navigator.onLine,
    isVisible: () =>
      typeof services.document === "undefined" ||
      services.document.visibilityState === "visible",
    addWakeListener: (listener: () => void) => access.addWakeListener(listener),
    setTimer: services.setTimer,
    clearTimer: services.clearTimer,
    random: Math.random,
  };
  let socketUser: SessionUser | null = null;
  const socket = new GameSocket({
    ...options,
    inviteId: context.inviteId,
    matchId: context.matchId,
    hostId: invite.hostId,
    guestId: invite.guestId,
    canActAs: (playerId) =>
      context.canWrite &&
      context.actorUid === playerId &&
      socketUser !== null &&
      socketUser === services.sessionAuth.currentUser,
    getProtocols: protocols((token) => {
      socketUser = services.sessionAuth.currentUser;
      return createGameSocketProtocols(token);
    }),
  });

  function close(observer: Observer) {
    try {
      observer.stop();
    } catch (error) {
      services.console.error("Error stopping match observer:", error);
    }
  }

  function stop(observer: Observer) {
    if (!observers.delete(observer)) return;
    close(observer);
    services.decrementLifecycleCounter("connectionObservers");
  }

  return {
    context,
    services,
    tokenProvider,
    socket,
    protocols,
    options,
    isActive,
    track(observer: Observer) {
      if (!isActive()) {
        if (observers.has(observer)) stop(observer);
        else close(observer);
        return false;
      }
      if (!observers.has(observer)) {
        observers.add(observer);
        services.incrementLifecycleCounter("connectionObservers");
      }
      return observers.has(observer);
    },
    stop,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const observer of observers) stop(observer);
      socket.stop();
    },
  };
}
