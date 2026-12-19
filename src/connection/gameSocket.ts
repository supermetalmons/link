import {
  GAME_SOCKET_MAX_MESSAGE_BYTES,
  GAME_SOCKET_PROTOCOL,
  GameSocketHandshake,
  isGameSocketMessage,
  type GameSocketMessage,
} from "@mons/shared/game-socket";
import type { InviteMetadataSnapshot } from "@mons/shared/invite-metadata";
import type { InviteWagersSnapshot } from "@mons/shared/invite-wagers";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import type { InviteRoomMessage } from "@mons/shared/reactions";
import { getGameSocketUrl } from "../services/matchSyncApi";
import {
  SocketChannel,
  type SocketChannelDependencies,
  type SocketFeedListener,
} from "./socketChannel";

type Listeners = {
  matches: SocketFeedListener<MatchSyncSnapshot>;
  metadata: SocketFeedListener<InviteMetadataSnapshot>;
  wagers: SocketFeedListener<InviteWagersSnapshot>;
  reaction: SocketFeedListener<InviteRoomMessage>;
};

type GameSocketDependencies = Omit<
  SocketChannelDependencies,
  "feed" | "onError"
> & {
  inviteId: string;
  matchId: string;
  hostId: string;
  guestId: string | null;
};

export class GameSocket {
  private readonly dependencies: GameSocketDependencies;
  private guestId: string | null;
  private listeners: Partial<Listeners> = {};
  private handshake: GameSocketHandshake | null = null;
  private socket: SocketChannel<GameSocketMessage> | null = null;
  private failed = false;

  constructor(dependencies: GameSocketDependencies) {
    this.dependencies = dependencies;
    this.guestId = dependencies.guestId;
  }

  pair(guestId: string): void {
    if (this.guestId) return;
    this.guestId = guestId;
    const listeners = Object.values(this.listeners);
    if (!listeners.length) return;
    this.socket = this.connect();
    for (const listener of listeners) listener.onAttach();
  }

  feed<K extends keyof Listeners>(channel: K) {
    return (listener: Listeners[K]) => {
      if (this.failed || this.listeners[channel]) return null;
      if (this.handshake?.needsReplay(channel)) {
        this.socket?.stop();
        this.socket = null;
      }
      this.listeners[channel] = listener;
      if (this.guestId) {
        this.socket ??= this.connect();
        listener.onAttach();
      }
      return () => {
        if (this.listeners[channel] !== listener) return;
        delete this.listeners[channel];
        if (!Object.keys(this.listeners).length) {
          this.socket?.stop();
          this.socket = null;
        }
      };
    };
  }

  private connect(): SocketChannel<GameSocketMessage> {
    const { inviteId, matchId, hostId } = this.dependencies;
    const guestId = this.guestId;
    if (!guestId) throw new Error("game-socket-not-paired");
    const handshakeComplete = () => this.handshake?.complete === true;
    let completedHandshake = false;
    return new SocketChannel<GameSocketMessage>({
      ...this.dependencies,
      socketUrl: getGameSocketUrl(inviteId, matchId),
      socketProtocol: GAME_SOCKET_PROTOCOL,
      maxMessageBytes: GAME_SOCKET_MAX_MESSAGE_BYTES,
      channelError: () => new Error("game-socket-unavailable"),
      parseMessage: (frame, _, bytes) => {
        if (!isGameSocketMessage(frame, bytes)) return null;
        this.handshake ??= new GameSocketHandshake(inviteId, matchId, {
          hostId,
          guestId,
        });
        return this.handshake.accept(frame) ? frame : null;
      },
      handshakeComplete,
      onDisconnect: () => {
        completedHandshake = handshakeComplete();
        this.handshake = null;
      },
      onMessage: (frame, isCurrent) => {
        switch (frame.channel) {
          case "matches":
            this.listeners.matches?.onMessage(
              frame.message.snapshot,
              isCurrent,
            );
            break;
          case "metadata":
            this.listeners.metadata?.onMessage(
              frame.message.snapshot,
              isCurrent,
            );
            break;
          case "wagers":
            this.listeners.wagers?.onMessage(frame.message.snapshot, isCurrent);
            break;
          case "reaction":
            if (frame.message.type !== "snapshot")
              this.listeners.reaction?.onMessage(frame.message, isCurrent);
            break;
        }
        const welcome = this.handshake?.takeReactionSnapshot();
        if (welcome && isCurrent())
          this.listeners.reaction?.onMessage(welcome, isCurrent);
      },
      onError: () => {
        if (completedHandshake) return;
        this.failed = true;
        this.socket?.stop();
        this.socket = null;
        const listeners = this.listeners;
        this.listeners = {};
        for (const listener of Object.values(listeners))
          listener.onReconnect("fallback");
      },
      onReconnect: (reason) => {
        for (const listener of Object.values(this.listeners))
          listener.onReconnect(reason);
      },
    });
  }
}
