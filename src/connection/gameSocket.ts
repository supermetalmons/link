import {
  isSocketMoveReply,
  MOVE_SOCKET_MAX_BYTES,
  type MoveCommand,
  type SocketMoveCommand,
  type SocketMoveReply,
} from "@mons/shared/game-sessions";
import {
  GAME_SOCKET_MAX_MESSAGE_BYTES,
  GAME_SOCKET_PROTOCOL,
  GameSocketHandshake,
  isGameSocketMessage,
  type GameSocketMessage,
} from "@mons/shared/game-socket";
import type { InviteMetadataSnapshot } from "@mons/shared/invite-metadata";
import type { InviteWagersSnapshot } from "@mons/shared/invite-wagers";
import type { MatchSyncUpdate } from "@mons/shared/match-sync";
import type { InviteRoomMessage } from "@mons/shared/reactions";
import { getGameSocketUrl } from "../services/matchSyncApi";
import {
  SocketChannel,
  type SocketChannelDependencies,
  type SocketFeedListener,
} from "./socketChannel";

type Frame = GameSocketMessage | SocketMoveReply;
type Reply = SocketMoveReply["result"] | null;

type Listeners = {
  matches: SocketFeedListener<MatchSyncUpdate>;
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
  canActAs: (playerId: string) => boolean;
};

export class GameSocket {
  private readonly dependencies: GameSocketDependencies;
  private guestId: string | null;
  private listeners: Partial<Listeners> = {};
  private handshake: GameSocketHandshake | null = null;
  private socket: SocketChannel<Frame> | null = null;
  private failed = false;
  private stopped = false;
  private sequence = 0;
  private readonly pending = new Map<string, (reply: Reply) => void>();

  constructor(dependencies: GameSocketDependencies) {
    this.dependencies = dependencies;
    this.guestId = dependencies.guestId;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.listeners = {};
    this.socket?.stop();
    this.socket = null;
  }

  pair(guestId: string): void {
    if (this.stopped || this.guestId) return;
    this.guestId = guestId;
    const listeners = Object.values(this.listeners);
    if (!listeners.length) return;
    this.connect();
    for (const listener of listeners) {
      if (this.stopped) return;
      listener.onAttach();
    }
  }

  feed<K extends keyof Listeners>(channel: K) {
    return (listener: Listeners[K]) => {
      if (this.stopped || this.failed || this.listeners[channel]) return null;
      if (this.handshake?.needsReplay(channel)) {
        this.socket?.stop();
        this.socket = null;
        if (this.stopped) return null;
      }
      this.listeners[channel] = listener;
      if (this.guestId) {
        if (!this.socket) this.connect();
        if (this.stopped) return null;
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

  canSubmitMove({
    inviteId,
    matchId,
    playerId,
  }: Pick<MoveCommand, "inviteId" | "matchId" | "playerId">): boolean {
    return (
      !this.stopped &&
      this.dependencies.isActive() &&
      !!this.dependencies.getProtocols &&
      this.handshake?.complete === true &&
      this.pending.size < 2 &&
      this.dependencies.inviteId === inviteId &&
      this.dependencies.matchId === matchId &&
      (playerId === this.dependencies.hostId || playerId === this.guestId) &&
      this.dependencies.canActAs(playerId)
    );
  }

  submitMove(
    command: MoveCommand,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<Reply> {
    const socket = this.socket;
    if (!socket || signal.aborted || !this.canSubmitMove(command))
      return Promise.resolve(null);
    const id = String(++this.sequence);
    const payload = JSON.stringify({
      type: "move",
      id,
      command,
    } satisfies SocketMoveCommand);
    if (new TextEncoder().encode(payload).length > MOVE_SOCKET_MAX_BYTES)
      return Promise.resolve(null);
    return new Promise((resolve) => {
      const finish = (result: Reply) => {
        if (!this.pending.delete(id)) return;
        signal.removeEventListener("abort", cancel);
        this.dependencies.clearTimer(timer);
        resolve(result);
      };
      const cancel = () => finish(null);
      const timer = this.dependencies.setTimer(
        cancel,
        Math.min(1_500, timeoutMs / 2),
      );
      this.pending.set(id, finish);
      signal.addEventListener("abort", cancel, { once: true });
      if (!socket.sendIfReady(payload)) cancel();
    });
  }

  private connect(): void {
    const { inviteId, matchId, hostId } = this.dependencies;
    const guestId = this.guestId;
    if (!guestId) throw new Error("game-socket-not-paired");
    const handshakeComplete = () => this.handshake?.complete === true;
    let completedHandshake = false;
    const socket = new SocketChannel<Frame>({
      ...this.dependencies,
      socketUrl: getGameSocketUrl(inviteId, matchId),
      socketProtocol: GAME_SOCKET_PROTOCOL,
      maxMessageBytes: GAME_SOCKET_MAX_MESSAGE_BYTES,
      channelError: () => new Error("game-socket-unavailable"),
      parseMessage: (frame, _, bytes) => {
        if (this.handshake?.complete && isSocketMoveReply(frame)) return frame;
        if (!isGameSocketMessage(frame, bytes)) return null;
        this.handshake ??= new GameSocketHandshake(inviteId, matchId, {
          hostId,
          guestId,
        });
        return this.handshake.accept(frame) ? frame : null;
      },
      handshakeComplete,
      onDisconnect: () => {
        for (const finish of this.pending.values()) finish(null);
        completedHandshake = handshakeComplete();
        this.handshake = null;
      },
      onMessage: (frame, isCurrent) => {
        if ("type" in frame) {
          this.pending.get(frame.id)?.(frame.result);
          return;
        }
        switch (frame.channel) {
          case "matches":
            this.listeners.matches?.onMessage(frame.message, isCurrent);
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
        for (const listener of Object.values(listeners)) {
          if (this.stopped) return;
          listener.onReconnect("fallback");
        }
      },
      onReconnect: (reason) => {
        for (const listener of Object.values(this.listeners)) {
          if (this.stopped) return;
          listener.onReconnect(reason);
        }
      },
    });
    if (this.stopped) socket.stop();
    else this.socket = socket;
  }
}
