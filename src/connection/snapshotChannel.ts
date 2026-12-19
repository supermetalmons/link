import {
  SOCKET_HEARTBEAT_TIMEOUT_MS,
  SocketChannel,
  type SocketChannelDependencies,
} from "./socketChannel";

export type SnapshotDelivery = {
  source: "http" | "socket";
  requestGeneration: number;
};

const HTTP_ERROR_DELAYS_MS = [5_000, 10_000, 20_000, 30_000] as const;

export type SnapshotChannelContext<TSnapshot = never> =
  SocketChannelDependencies<TSnapshot> & {
    isVisible: () => boolean;
  };

export type SnapshotChannelDependencies<
  TSnapshot,
  TResponse extends { snapshot: TSnapshot },
> = SnapshotChannelContext<TSnapshot> & {
  socketUrl: string;
  socketProtocol: string;
  maxMessageBytes: number;
  refreshMs: number;
  readSnapshot?: (signal: AbortSignal) => Promise<TResponse>;
  parseMessage: (value: unknown) => TSnapshot | null;
  captureGeneration?: () => number;
  needsHttpRefresh?: () => boolean;
  initialSnapshotAccepted?: boolean;
  retryAfterMs: (error: unknown) => number;
  readError: (error: unknown) => unknown;
  channelError: () => unknown;
  onSnapshot: (
    snapshot: TSnapshot,
    response: TResponse | undefined,
    delivery: SnapshotDelivery,
  ) => void;
};

export class SnapshotChannel<
  TSnapshot,
  TResponse extends { snapshot: TSnapshot },
> extends SocketChannel<TSnapshot> {
  private readonly dependencies: SnapshotChannelDependencies<
    TSnapshot,
    TResponse
  >;
  private httpTimer: ReturnType<typeof setTimeout> | null = null;
  private httpFailures = 0;
  private nextHttpAt = 0;
  private reading = false;
  private refreshAgain = false;

  constructor(dependencies: SnapshotChannelDependencies<TSnapshot, TResponse>) {
    super({
      ...dependencies,
      onMessage: (snapshot) => {
        this.clearHttpTimer();
        dependencies.onSnapshot(snapshot, undefined, {
          source: "socket",
          requestGeneration: dependencies.captureGeneration?.() ?? 0,
        });
        if (dependencies.needsHttpRefresh?.()) this.requestRefresh();
      },
      onReconnect: (reason) => {
        if (reason === "renewal" || dependencies.isVisible())
          this.requestRefresh();
      },
    });
    this.dependencies = dependencies;
    if (this.signal.aborted) return;
    this.signal.addEventListener("abort", () => this.clearHttpTimer(), {
      once: true,
    });
    if (
      (dependencies.initialSnapshotAccepted ?? this.usingSharedSocket) &&
      !dependencies.needsHttpRefresh?.()
    ) {
      this.scheduleHttp(
        Math.min(dependencies.refreshMs, SOCKET_HEARTBEAT_TIMEOUT_MS),
      );
    } else {
      this.requestRefresh();
    }
  }

  override refresh(): void {
    if (!this.isActive()) return;
    if (!this.dependencies.isOnline()) {
      this.clearHttpTimer();
      this.suspendSocket();
      return;
    }
    if (!this.dependencies.isVisible()) {
      this.clearHttpTimer();
      return;
    }
    super.refresh();
    this.requestRefresh();
  }

  requestRefresh(): void {
    if (
      !this.dependencies.readSnapshot ||
      !this.isActive() ||
      !this.dependencies.isOnline()
    )
      return;
    if (this.reading) {
      this.refreshAgain = true;
      return;
    }
    this.clearHttpTimer();
    const delay = this.nextHttpAt - this.now();
    if (delay > 0) {
      this.scheduleHttp(delay);
      return;
    }
    this.reading = true;
    this.refreshAgain = false;
    void Promise.resolve().then(() => {
      if (this.isActive()) return this.read();
    });
  }

  private clearHttpTimer(): void {
    if (this.httpTimer !== null) this.dependencies.clearTimer(this.httpTimer);
    this.httpTimer = null;
  }

  private scheduleHttp(delayMs: number): void {
    this.clearHttpTimer();
    if (
      !this.dependencies.readSnapshot ||
      !this.isActive() ||
      !this.dependencies.isOnline() ||
      !this.dependencies.isVisible()
    )
      return;
    this.httpTimer = this.dependencies.setTimer(
      () => {
        this.httpTimer = null;
        this.requestRefresh();
      },
      Math.min(delayMs, 2_147_483_647),
    );
  }

  private async read(): Promise<void> {
    const readSnapshot = this.dependencies.readSnapshot;
    if (!readSnapshot) return;
    try {
      const requestGeneration = this.dependencies.captureGeneration?.() ?? 0;
      const response = await readSnapshot(this.signal);
      if (!this.isActive()) return;
      this.httpFailures = 0;
      this.nextHttpAt = 0;
      this.dependencies.onSnapshot(response.snapshot, response, {
        source: "http",
        requestGeneration,
      });
    } catch (error) {
      if (!this.isActive()) return;
      const retryDelay =
        HTTP_ERROR_DELAYS_MS[
          Math.min(this.httpFailures++, HTTP_ERROR_DELAYS_MS.length - 1)
        ]!;
      const retryAfter = this.dependencies.retryAfterMs(error);
      this.nextHttpAt = this.now() + Math.max(retryDelay, retryAfter);
      this.dependencies.onError(this.dependencies.readError(error));
    } finally {
      this.reading = false;
      if (this.isActive()) {
        if (this.refreshAgain) {
          this.refreshAgain = false;
          this.requestRefresh();
        } else if (!this.healthy || this.dependencies.needsHttpRefresh?.()) {
          this.scheduleHttp(
            Math.max(this.dependencies.refreshMs, this.nextHttpAt - this.now()),
          );
        }
      }
    }
  }
}
