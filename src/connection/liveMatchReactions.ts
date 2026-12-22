import type { Aura } from "@mons/shared/appearance";
import type {
  MatchPresentation,
  MatchPresentationSnapshot,
} from "@mons/shared/match-presentation";
import type { Reaction } from "@mons/shared/reactions";
import type { AuthTokenProvider } from "../services/authApi";
import {
  createInviteReactionSocketProtocols,
  sendInviteReactionViaApi,
} from "../services/inviteReactionsApi";
import type { LiveMatchTransport } from "./liveMatchTransport";
import { MatchPresentationState } from "./matchPresentationState";

type Dependencies = {
  transport: LiveMatchTransport;
  canConnect(): boolean;
  cache: Map<string, MatchPresentation>;
};

export function createLiveMatchReactions(deps: Dependencies) {
  const { transport, cache } = deps;
  const { services, context, socket, tokenProvider } = transport;
  const { inviteId, matchId, canWrite } = context;
  let stopped = false;
  const isActive = () => !stopped && transport.isActive();
  const remember = (value: MatchPresentation) => {
    const key = `${value.matchId}/${value.actorUid}`;
    const previous = cache.get(key);
    if (!previous || value.revision > previous.revision) cache.set(key, value);
  };
  const rememberSnapshot = (snapshot: MatchPresentationSnapshot) => {
    for (const value of Object.values(snapshot.players)) remember(value);
  };
  const presentation = new MatchPresentationState({
    matchId,
    actorUid: canWrite ? context.actorUid : null,
    isActive,
    async load(signal) {
      const response = await services.readMatchPresentationViaApi(
        inviteId,
        matchId,
        canWrite ? tokenProvider() : undefined,
        { signal },
      );
      if (isActive()) rememberSnapshot(response.presentation);
      return response.presentation;
    },
    async save(request, signal) {
      const response = await services.updateMatchPresentationViaApi(
        inviteId,
        matchId,
        request,
        tokenProvider(),
        { signal },
      );
      if (isActive()) remember(response.presentation);
      return response.presentation;
    },
    onChange(actorUid) {
      if (isActive())
        services.didReceiveMatchPresentationUpdate(matchId, actorUid);
    },
    onError: (error) =>
      services.console.error("Error updating match appearance:", error),
  });
  const channel = new services.InviteReactionChannel({
    ...transport.options,
    feed: socket.feed("reaction"),
    inviteId,
    matchId,
    ...(canWrite
      ? {
          getProtocols: transport.protocols(
            createInviteReactionSocketProtocols,
          ),
        }
      : {}),
    isActive,
    canConnect: () => deps.canConnect(),
    addWakeListener(listener) {
      if (typeof services.window === "undefined") return () => undefined;
      const wake = () => {
        if (!isActive()) return;
        listener();
        void presentation.refresh();
      };
      const onVisibility = () => {
        if (services.document.visibilityState === "visible") wake();
      };
      services.window.addEventListener("online", wake);
      services.window.addEventListener("pageshow", wake);
      services.document.addEventListener("visibilitychange", onVisibility);
      return () => {
        services.window.removeEventListener("online", wake);
        services.window.removeEventListener("pageshow", wake);
        services.document.removeEventListener("visibilitychange", onVisibility);
      };
    },
    onInitialSnapshot(reactions) {
      if (isActive()) services.didRecoverInviteReactions(reactions);
    },
    onReaction(reaction, senderUid) {
      if (isActive())
        services.didReceiveInviteReactionUpdate(reaction, senderUid);
    },
    onPresentationSnapshot(snapshot) {
      if (!isActive()) return;
      rememberSnapshot(snapshot);
      presentation.acceptSnapshot(snapshot);
    },
    onPresentation(value) {
      if (!isActive()) return;
      remember(value);
      presentation.accept(value);
    },
    onError(error) {
      if (!isActive()) return;
      services.console.error("Error receiving reactions:", error);
      void presentation.refresh();
    },
  });
  if (!channel.usingSharedSocket) void presentation.refresh();

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      presentation.stop();
      channel.stop();
    },
    refresh() {
      if (isActive()) channel.refresh();
    },
    updateEmoji(id: number, aura: Aura) {
      presentation.update(id, aura);
    },
    send(reaction: Reaction) {
      if (!canWrite || !isActive()) return;
      let provider: AuthTokenProvider;
      try {
        provider = tokenProvider();
      } catch {
        return;
      }
      void sendInviteReactionViaApi(
        inviteId,
        { ...reaction, matchId },
        provider,
        { signal: channel.signal },
      ).catch((error) => {
        if (isActive())
          services.console.error("Error sending reaction:", error);
      });
    },
    get(actorUid: string): MatchPresentation | null {
      if (!isActive()) return null;
      return (
        presentation.get(actorUid) ??
        cache.get(`${matchId}/${actorUid}`) ??
        null
      );
    },
  };
}
