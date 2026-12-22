export type SnapshotVersion = {
  generation: number;
  invalidationGeneration: number;
};

export class SnapshotSource<T extends SnapshotVersion> {
  private tail = Promise.resolve();
  private queued: Promise<T> | null = null;
  private active: Promise<T> | null = null;
  private result: T | null = null;
  private refresh = 0;
  private invalidation = 0;

  get generation() {
    return this.refresh;
  }

  get invalidationGeneration() {
    return this.invalidation;
  }

  get current() {
    return this.result;
  }

  get pending() {
    return this.queued ?? this.active;
  }

  invalidate() {
    this.invalidation++;
    this.result = null;
  }

  beginRefresh(): SnapshotVersion {
    this.result = null;
    return {
      generation: ++this.refresh,
      invalidationGeneration: this.invalidation,
    };
  }

  isCurrent(version: SnapshotVersion) {
    return (
      version.generation === this.refresh &&
      version.invalidationGeneration === this.invalidation
    );
  }

  publish(result: T) {
    if (!this.isCurrent(result)) throw new Error("snapshot-superseded");
    this.result = result;
    return result;
  }

  serialize<R>(work: () => R | Promise<R>): Promise<R> {
    const pending = this.tail.then(work);
    this.tail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  // A forced read can share a queued refresh, never one that has already started.
  read(work: () => Promise<T>): Promise<T> {
    return (this.queued ??= this.serialize(() => {
      this.queued = null;
      this.active = work();
      return this.active.finally(() => {
        this.active = null;
      });
    }));
  }
}
