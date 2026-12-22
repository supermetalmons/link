import { isAutoInviteId } from "@mons/shared/ids";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import type { ConnectionServices } from "./browserConnectionServices";
import type { GameSocket } from "./gameSocket";
import type { InviteMetadataChannel } from "./inviteMetadataChannel";
import type { InviteReactionChannel } from "./inviteReactionChannel";
import type { AdmittedMatch } from "./matchAdmission";
import type { MatchPresentationState } from "./matchPresentationState";
import type { MatchSyncChannel } from "./matchSyncChannel";
import { ObserverRegistry } from "./observerRegistry";
import {
  isUnconditionalRematchEnd,
  type RematchEndDelivery,
} from "./rematchEndDelivery";

type Subscription<T> = {
  contextId: number;
  channel: T;
  stop(): void;
};

type Startup = {
  services: Pick<
    ConnectionServices,
    | "setGameLoadStatus"
    | "didRecoverMyMatch"
    | "didFindInviteThatCanBeJoined"
    | "enterWatchOnlyMode"
    | "didReceiveRematchesSeriesEndIndicator"
    | "didDiscoverExistingRematchProposalWaitingForResponse"
    | "didFindYourOwnInviteThatNobodyJoined"
    | "didReceiveInitialWagers"
  >;
  active(): boolean;
  previousMatchId: string | null;
  loginUid: string;
  observe(playerId: string, additional?: string[]): void;
  observePending(): void;
  rematchEnd(): Pick<RematchEndDelivery, "pending" | "refresh">;
  updateWagers(): void;
  hasWagers(): boolean;
  applyMetadata(): void;
  observeMetadata(): void;
  observeWagers(): void;
  observeReactions(): void;
};

export class LiveMatchSession {
  readonly observers: ObserverRegistry;
  socket: GameSocket | null = null;
  metadata:
    | (Subscription<InviteMetadataChannel> & {
        reconnectReason: "board" | "invite" | null;
      })
    | null = null;
  reactions:
    | (Subscription<InviteReactionChannel> & {
        presentation: MatchPresentationState;
      })
    | null = null;
  matches:
    | (Subscription<MatchSyncChannel> & {
        players: Set<string>;
        snapshot: MatchSyncSnapshot | null;
      })
    | null = null;

  private readonly changeCount: (delta: 1 | -1) => void;

  constructor(
    onDispose: (reason: string, contextId: number) => void,
    changeCount: (delta: 1 | -1) => void,
  ) {
    this.changeCount = changeCount;
    this.observers = new ObserverRegistry(onDispose);
  }

  track(contextId: number, key: string, close: () => void, forget: () => void) {
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      close();
      this.observers.unregister(contextId, key);
      forget();
      this.changeCount(-1);
    };
    if (!this.observers.register(contextId, key, stop)) {
      close();
      return null;
    }
    this.changeCount(1);
    return stop;
  }

  dispose(contextId: number, reason: string) {
    this.observers.cleanupContext(contextId, reason);
    this.socket = null;
  }

  start(admitted: AdmittedMatch, startup: Startup) {
    const { active, services, loginUid, previousMatchId } = startup;
    const { invite, viewer, match, hasPendingProposal, myMatch } = admitted;
    const { hostId, guestId, inviteId } = invite;
    if (!active()) return;
    services.setGameLoadStatus("ready");
    if (!active()) return;
    if (!myMatch) {
      if (!guestId && hostId !== loginUid)
        services.didFindInviteThatCanBeJoined();
      else {
        services.enterWatchOnlyMode(admitted.reuseInitialIdentity);
        if (active()) startup.observe(hostId, guestId ? [guestId] : []);
      }
    } else {
      services.didRecoverMyMatch(myMatch, match.matchId, previousMatchId);
      if (!active()) return;
      const end = startup.rematchEnd();
      if (end.pending) {
        if (isUnconditionalRematchEnd(end.pending))
          services.didReceiveRematchesSeriesEndIndicator();
        if (!active()) return;
        end.refresh();
        if (!active()) return;
      }
      if (hasPendingProposal) {
        services.didDiscoverExistingRematchProposalWaitingForResponse();
        if (active()) startup.observePending();
      } else if (viewer.role !== "host") startup.observe(hostId);
      else if (guestId) startup.observe(guestId);
      else {
        const automatch = isAutoInviteId(inviteId);
        services.didFindYourOwnInviteThatNobodyJoined(automatch);
        if (automatch && active()) startup.observePending();
      }
    }
    for (const start of [
      startup.updateWagers,
      () => {
        if (startup.hasWagers()) services.didReceiveInitialWagers();
      },
      startup.applyMetadata,
      startup.observeMetadata,
      startup.observeWagers,
      startup.observeReactions,
    ]) {
      if (!active()) return;
      start();
    }
  }
}
