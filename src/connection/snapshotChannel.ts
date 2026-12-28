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
    createReadGuard?: () => () => boolean;
  };

export type SnapshotChannelDependencies<
  TSnapshot,
  TResponse extends { snapshot: TSnapshot },
  TMessage = TSnapshot,
> = SnapshotChannelContext<TMessage> & {
  socketUrl: string;
  socketProtocol: string;
  maxMessageBytes: number;
  refreshMs: number;
  readSnapshot?: (signal: AbortSignal) => Promise<TResponse>;
  parseMessage: (value: unknown, first: boolean) => TMessage | null;
  captureGeneration?: () => number;
  needsHttpRefresh?: (reading?: boolean) => boolean;
  initialSnapshotAccepted?: boolean;
  httpRetryDelayMs?: () => number;
  retryAfterMs: (error: unknown) => number;
  readError: (error: unknown) => unknown;
  channelError: () => unknown;
  onSnapshot: (
    snapshot: TSnapshot | TMessage,
    response: TResponse | undefined,
    delivery: SnapshotDelivery,
  ) => void;
};

export class SnapshotChannel<
  TSnapshot,
  TResponse extends { snapshot: TSnapshot },
  TMessage = TSnapshot,
> extends SocketChannel<TMessage> {
  private readonly dependencies: SnapshotChannelDependencies<
    TSnapshot,
    TResponse,
    TMessage
  >;
  private httpTimer: ReturnType<typeof setTimeout> | null = null;
  private httpFailures = 0;
  private nextHttpAt = 0;
  private reading = false;
  private refreshAgain = false;

  constructor(
    dependencies: SnapshotChannelDependencies<TSnapshot, TResponse, TMessage>,
  ) {
    super({
      ...dependencies,
      onMessage: (snapshot) => {
        const retryPending =
          this.httpTimer !== null && dependencies.needsHttpRefresh?.();
        dependencies.onSnapshot(snapshot, undefined, {
          source: "socket",
          requestGeneration: dependencies.captureGeneration?.() ?? 0,
        });
        if (!dependencies.needsHttpRefresh?.(this.reading))
          this.clearHttpTimer();
        else if (!retryPending) this.requestRefresh();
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

  get retryDelayMs(): number {
    return Math.max(
      0,
      this.nextHttpAt - this.now(),
      this.dependencies.httpRetryDelayMs?.() ?? 0,
    );
  }

  protected get readingSnapshot(): boolean {
    return this.reading;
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
    const delay = this.retryDelayMs;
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

  scheduleRefresh(retryAfterMs = 0): void {
    if (retryAfterMs > 0)
      this.nextHttpAt = Math.max(this.nextHttpAt, this.now() + retryAfterMs);
    this.scheduleHttp(Math.max(this.dependencies.refreshMs, this.retryDelayMs));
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
    const isCurrent = this.dependencies.createReadGuard?.() ?? (() => true);
    try {
      const requestGeneration = this.dependencies.captureGeneration?.() ?? 0;
      const response = await readSnapshot(this.signal);
      if (!this.isActive() || !isCurrent()) return;
      this.httpFailures = 0;
      this.dependencies.onSnapshot(response.snapshot, response, {
        source: "http",
        requestGeneration,
      });
    } catch (error) {
      if (!this.isActive() || !isCurrent()) return;
      const retryDelay =
        HTTP_ERROR_DELAYS_MS[
          Math.min(this.httpFailures++, HTTP_ERROR_DELAYS_MS.length - 1)
        ]!;
      const retryAfter = this.dependencies.retryAfterMs(error);
      this.nextHttpAt = Math.max(
        this.nextHttpAt,
        this.now() + Math.max(retryDelay, retryAfter),
      );
      this.dependencies.onError(this.dependencies.readError(error));
    } finally {
      this.reading = false;
      if (this.isActive()) {
        if (this.refreshAgain) {
          this.refreshAgain = false;
          this.requestRefresh();
        } else if (
          (this.httpTimer === null || isCurrent()) &&
          (!this.healthy || this.dependencies.needsHttpRefresh?.())
        ) {
          this.scheduleRefresh();
        }
      }
    }
  }
}
