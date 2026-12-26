export class InviteMutationQueue {
  private pending: Promise<void> | null = null;

  async run<T>(work: () => T | Promise<T>): Promise<T> {
    const prior = this.pending;
    const current = Promise.withResolvers<void>();
    this.pending = current.promise;
    try {
      if (prior) await prior;
      return await work();
    } finally {
      current.resolve();
      if (this.pending === current.promise) this.pending = null;
    }
  }
}
