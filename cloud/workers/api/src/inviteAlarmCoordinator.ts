type AlarmTransaction = Pick<DurableObjectTransaction, "getAlarm" | "setAlarm">;

async function scheduleEarlier(storage: AlarmTransaction, atMs: number) {
  const current = await storage.getAlarm();
  if (current === null || current > atMs) await storage.setAlarm(atMs);
}

export async function recoverInviteAlarm(storage: DurableObjectStorage) {
  await storage.transaction(async (transaction) => {
    const tables = storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('match_completions_canonical','match_completion_recovery_canonical','match_state_effects_canonical')",
      )
      .toArray();
    let deadline = Infinity;
    for (const { name } of tables) {
      const { due } = storage.sql
        .exec<{ due: number | null }>(
          `SELECT MIN(next_at_ms) AS due FROM ${name} WHERE next_at_ms IS NOT NULL`,
        )
        .one();
      if (due !== null) deadline = Math.min(deadline, due);
    }
    if (Number.isFinite(deadline))
      await scheduleEarlier(
        transaction,
        Math.max(deadline, Date.now() + 30_000),
      );
  });
}

export type InviteAlarmWork = {
  schedule: () => Promise<void>;
  metadata: () => Promise<void>;
  wagers: () => Promise<void>;
};

export type InviteAlarmCallbacks = {
  expireSessions: () => number | null;
  prepareInviteChannels: () => InviteAlarmWork | null;
  refreshMatches: () => Promise<void>;
  inviteDeadline: () => number | null;
  matchDeadline: () => number | null;
  effectDeadline: () => number | null;
};

export class InviteAlarmCoordinator {
  private sequence: Promise<void> = Promise.resolve();
  private readonly storage: Pick<DurableObjectStorage, "transaction">;
  private readonly callbacks: InviteAlarmCallbacks;

  constructor(
    storage: Pick<DurableObjectStorage, "transaction">,
    callbacks: InviteAlarmCallbacks,
  ) {
    this.storage = storage;
    this.callbacks = callbacks;
  }

  schedule(atMs: number, transaction?: AlarmTransaction): Promise<void> {
    if (transaction) return scheduleEarlier(transaction, atMs);
    const pending = this.sequence.then(() =>
      this.storage.transaction((tx) => scheduleEarlier(tx, atMs)),
    );
    this.sequence = pending.catch(() => undefined);
    return pending;
  }

  async run(dispatchEffects: () => Promise<void>): Promise<void> {
    const failures: unknown[] = [];
    const run = async (work: () => unknown) => {
      try {
        await work();
      } catch (error) {
        failures.push(error);
      }
    };
    try {
      await run(() => this.callbacks.expireSessions());
      let inviteWork: InviteAlarmWork | null = null;
      try {
        inviteWork = this.callbacks.prepareInviteChannels();
      } catch (error) {
        failures.push(error);
      }
      if (inviteWork) {
        const work = inviteWork;
        await run(() => work.schedule());
        await run(() => work.metadata());
      }
      const refreshes = await Promise.allSettled([
        Promise.resolve().then(() => inviteWork?.wagers()),
        Promise.resolve().then(() => this.callbacks.refreshMatches()),
      ]);
      for (const result of refreshes)
        if (result.status === "rejected") failures.push(result.reason);
      await run(() => this.callbacks.expireSessions());
      await run(dispatchEffects);
    } finally {
      const due: number[] = [];
      for (const readDeadline of [
        () => this.callbacks.inviteDeadline(),
        () => this.callbacks.matchDeadline(),
        () => this.callbacks.effectDeadline(),
        () => this.callbacks.expireSessions(),
      ]) {
        try {
          const deadline = readDeadline();
          if (deadline !== null) due.push(deadline);
        } catch (error) {
          failures.push(error);
        }
      }
      try {
        if (due.length) await this.schedule(Math.min(...due));
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw failures[0];
  }
}
