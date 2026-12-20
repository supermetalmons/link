import {
  REACTION_HEARTBEAT_REQUEST,
  REACTION_HEARTBEAT_RESPONSE,
} from "@mons/shared/reactions";
import { socketSessionRefreshDelay } from "./socketSession";
import { applicationSocketProtocols } from "../services/applicationTransport.ts";
import { applicationDataGate } from "../session/applicationDataLifecycle.ts";

export const SOCKET_RECONNECT_DELAYS_MS = [
  500, 1_000, 2_000, 4_000, 8_000, 15_000,
] as const;
export const SOCKET_HEARTBEAT_INTERVAL_MS = 30_000;
export const SOCKET_HEARTBEAT_TIMEOUT_MS = 10_000;

type Timer = ReturnType<typeof setTimeout>;
type ChannelSocket = Pick<
  WebSocket,
  | "readyState"
  | "onopen"
  | "onmessage"
  | "onclose"
  | "onerror"
  | "send"
  | "close"
> &
  Partial<Pick<WebSocket, "protocol" | "bufferedAmount">>;

type ReconnectReason = "failure" | "renewal";

export type SocketFeedListener<TMessage> = {
  onAttach: () => void;
  onMessage: (message: TMessage, isCurrent: () => boolean) => void;
  onReconnect: (reason: ReconnectReason | "fallback") => void;
};

export type SocketFeed<TMessage> = (
  listener: SocketFeedListener<TMessage>,
) => (() => void) | null;

export type SocketChannelDependencies<TMessage = never> = {
  feed?: SocketFeed<TMessage> | undefined;
  createSocket: (url: string, protocols?: string[]) => ChannelSocket;
  getProtocols?: (forceRefresh: boolean) => Promise<string[]>;
  getTokenRemainingMs?: (token: string) => number;
  isActive: () => boolean;
  isOnline: () => boolean;
  addWakeListener: (listener: () => void) => () => void;
  onError: (error: unknown) => void;
  setTimer: (callback: () => void, delayMs: number) => Timer;
  clearTimer: (timer: Timer) => void;
  random: () => number;
  now?: () => number;
};

type SocketChannelOptions<TMessage> = SocketChannelDependencies<TMessage> & {
  socketUrl: string;
  socketProtocol: string;
  maxMessageBytes: number;
  canConnect?: () => boolean;
  channelError: () => unknown;
  parseMessage: (
    value: unknown,
    first: boolean,
    bytes: number,
  ) => TMessage | null;
  handshakeComplete?: () => boolean;
  onDisconnect?: () => void;
  onMessage: (message: TMessage, isCurrent: () => boolean) => void;
  onReconnect?: (reason: ReconnectReason) => void;
};

export class SocketChannel<TMessage> {
  private readonly options: SocketChannelOptions<TMessage>;
  private readonly controller = new AbortController();
  private readonly removeWakeListener: () => void;
  private readonly removeApplicationListener: () => void;
  private socket: ChannelSocket | null = null;
  private detachFeed: (() => void) | null = null;
  private transport: "individual" | "handoff" | "shared" = "individual";
  private feedCurrent: (() => boolean) | null = null;
  private handshake: { deadline: number } | null = null;
  private reconnectTimer: Timer | null = null;
  private heartbeatTimer: Timer | null = null;
  private responseTimer: Timer | null = null;
  private authTimer: Timer | null = null;
  private authRefreshAt: number | null = null;
  private connectionAttempts = 0;
  private failures = 0;

  constructor(options: SocketChannelOptions<TMessage>) {
    this.options = options;
    let started = false;
    this.removeWakeListener = options.addWakeListener(() => {
      if (started) this.refresh();
    });
    this.removeApplicationListener = applicationDataGate.subscribe(() =>
      this.stop(),
    );
    if (applicationDataGate.blocked) {
      this.stop();
      return;
    }
    this.detachFeed =
      options.feed?.({
        onAttach: () => {
          if (this.connectionAttempts > 0) {
            this.transport = "handoff";
          } else {
            this.transport = "shared";
            this.clearTimer("reconnectTimer");
          }
        },
        onMessage: (message, isCurrent) => {
          if (!this.isActive()) return;
          if (this.transport === "handoff") {
            this.transport = "shared";
            this.suspendSocket();
          }
          this.feedCurrent = isCurrent;
          options.onMessage(message, () => this.isActive() && isCurrent());
        },
        onReconnect: (reason) => {
          if (!this.isActive()) return;
          this.feedCurrent = null;
          if (reason === "fallback") {
            this.detachFeed = null;
            this.transport = "individual";
            this.refreshSocket();
            if (this.healthy) return;
          }
          if (reason !== "renewal") options.onError(options.channelError());
          options.onReconnect?.(reason === "fallback" ? "failure" : reason);
        },
      }) ?? null;
    if (!this.usingSharedSocket) this.scheduleReconnect(0);
    started = true;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get usingSharedSocket(): boolean {
    return this.transport !== "individual";
  }

  protected get healthy(): boolean {
    return (
      this.feedCurrent?.() ?? (this.socket !== null && this.handshake === null)
    );
  }

  sendIfReady(payload: string): boolean {
    const socket = this.socket;
    if (
      !socket ||
      !this.isCurrent(socket) ||
      !this.healthy ||
      !this.canConnect() ||
      socket.readyState !== 1 ||
      (socket.bufferedAmount ?? 0) > 64 * 1024 ||
      (this.authRefreshAt !== null && this.now() >= this.authRefreshAt)
    )
      return false;
    try {
      socket.send(payload);
      return true;
    } catch {
      this.fail(socket);
      return false;
    }
  }

  stop(): void {
    if (this.signal.aborted) return;
    this.controller.abort();
    this.detachFeed?.();
    this.detachFeed = null;
    this.transport = "individual";
    this.feedCurrent = null;
    this.suspendSocket();
    this.removeWakeListener();
    this.removeApplicationListener();
  }

  refresh(): void {
    if (!this.isActive() || this.transport === "shared") return;
    this.refreshSocket();
  }

  private refreshSocket(): void {
    if (!this.canConnect()) {
      this.suspendSocket();
      return;
    }
    if (
      this.socket &&
      (this.socket.readyState >= 2 ||
        (this.transport === "individual" &&
          this.authRefreshAt !== null &&
          this.now() >= this.authRefreshAt))
    )
      this.disconnect();
    if (!this.socket && !this.handshake) this.scheduleReconnect(0);
  }

  protected isActive(): boolean {
    return (
      !this.signal.aborted &&
      !applicationDataGate.blocked &&
      this.options.isActive()
    );
  }

  protected now(): number {
    return this.options.now?.() ?? performance.now();
  }

  protected suspendSocket(): void {
    this.clearTimer("reconnectTimer");
    this.disconnect();
  }

  private canConnect(): boolean {
    return (
      this.transport !== "shared" &&
      this.options.isOnline() &&
      (this.options.canConnect?.() ?? true)
    );
  }

  private isCurrent(socket: ChannelSocket): boolean {
    return this.isActive() && this.socket === socket;
  }

  private clearTimer(
    key: "reconnectTimer" | "heartbeatTimer" | "responseTimer" | "authTimer",
  ): void {
    const timer = this[key];
    if (timer !== null) this.options.clearTimer(timer);
    this[key] = null;
  }

  private disconnect(): void {
    this.handshake = null;
    this.clearTimer("heartbeatTimer");
    this.clearTimer("responseTimer");
    this.clearTimer("authTimer");
    this.authRefreshAt = null;
    const socket = this.socket;
    this.socket = null;
    this.options.onDisconnect?.();
    if (!socket) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    try {
      socket.close();
    } catch {}
  }

  private scheduleReconnect(delayMs: number): void {
    this.clearTimer("reconnectTimer");
    if (!this.isActive() || !this.canConnect()) return;
    this.reconnectTimer = this.options.setTimer(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delayMs);
  }

  private fail(socket: ChannelSocket | null): void {
    if (!this.isActive() || this.socket !== socket) return;
    this.disconnect();
    this.options.onError(this.options.channelError());
    if (!this.isActive()) return;
    const baseDelay =
      SOCKET_RECONNECT_DELAYS_MS[
        Math.min(this.failures++, SOCKET_RECONNECT_DELAYS_MS.length - 1)
      ]!;
    this.scheduleReconnect(
      Math.round(baseDelay * (0.8 + this.options.random() * 0.2)),
    );
    this.options.onReconnect?.("failure");
  }

  private async connect(): Promise<void> {
    if (!this.isActive() || this.socket || this.handshake || !this.canConnect())
      return;
    const handshake = { deadline: this.now() + SOCKET_HEARTBEAT_TIMEOUT_MS };
    this.handshake = handshake;
    const isPreparing = () => this.handshake === handshake && this.isActive();
    this.responseTimer = this.options.setTimer(() => {
      if (isPreparing()) this.fail(this.socket);
    }, SOCKET_HEARTBEAT_TIMEOUT_MS);
    try {
      const forceRefresh = this.connectionAttempts++ > 0;
      const protocols = this.options.getProtocols
        ? await this.options.getProtocols(forceRefresh)
        : [this.options.socketProtocol];
      if (!isPreparing()) return;
      if (this.now() >= handshake.deadline) {
        this.fail(null);
        return;
      }
      if (!this.canConnect()) {
        this.disconnect();
        return;
      }
      const socket = this.options.createSocket(
        this.options.socketUrl,
        applicationSocketProtocols(protocols),
      );
      if (!isPreparing()) {
        socket.close();
        return;
      }
      this.socket = socket;
      this.scheduleRenewal(socket, protocols);
      socket.onmessage = (event) => this.receive(socket, event.data);
      socket.onclose = () => this.fail(socket);
      socket.onerror = () => this.fail(socket);
    } catch {
      if (isPreparing()) this.fail(this.socket);
    }
  }

  private scheduleRenewal(socket: ChannelSocket, protocols: string[]): void {
    const delay = socketSessionRefreshDelay(
      protocols,
      this.options.getTokenRemainingMs,
    );
    if (delay === null) return;
    this.authRefreshAt = this.now() + delay;
    this.authTimer = this.options.setTimer(() => {
      if (!this.isCurrent(socket)) return;
      this.authTimer = null;
      // Keep the authenticated socket during handoff. Fallback checks the original renewal deadline.
      if (this.transport === "handoff") return;
      this.disconnect();
      this.scheduleReconnect(0);
      this.options.onReconnect?.("renewal");
    }, delay);
  }

  private scheduleHeartbeat(socket: ChannelSocket): void {
    this.clearTimer("heartbeatTimer");
    this.heartbeatTimer = this.options.setTimer(() => {
      if (!this.isCurrent(socket)) return;
      this.heartbeatTimer = null;
      this.responseTimer = this.options.setTimer(
        () => this.fail(socket),
        SOCKET_HEARTBEAT_TIMEOUT_MS,
      );
      try {
        socket.send(REACTION_HEARTBEAT_REQUEST);
      } catch {
        this.fail(socket);
      }
    }, SOCKET_HEARTBEAT_INTERVAL_MS);
  }

  private receive(socket: ChannelSocket, data: unknown): void {
    if (!this.isCurrent(socket)) return;
    if (
      this.handshake &&
      (this.now() >= this.handshake.deadline ||
        (socket.protocol !== undefined &&
          socket.protocol !== this.options.socketProtocol))
    ) {
      this.fail(socket);
      return;
    }
    if (data === REACTION_HEARTBEAT_RESPONSE && this.healthy) {
      this.clearTimer("responseTimer");
      this.scheduleHeartbeat(socket);
      return;
    }
    try {
      if (
        typeof data !== "string" ||
        data.length > this.options.maxMessageBytes
      ) {
        this.fail(socket);
        return;
      }
      const bytes = new TextEncoder().encode(data).byteLength;
      if (bytes > this.options.maxMessageBytes) {
        this.fail(socket);
        return;
      }
      const message = this.options.parseMessage(
        JSON.parse(data),
        !!this.handshake,
        bytes,
      );
      if (message === null) {
        this.fail(socket);
        return;
      }
      if (this.handshake && (this.options.handshakeComplete?.() ?? true)) {
        this.handshake = null;
        this.failures = 0;
        this.clearTimer("responseTimer");
        this.scheduleHeartbeat(socket);
      }
      this.options.onMessage(message, () => this.isCurrent(socket));
    } catch {
      this.fail(socket);
    }
  }
}
