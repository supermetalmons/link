import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import type { PairReadFailure } from "./moveFailure.ts";
import type { MoveDeliveryState, ResultCheckpoint } from "./moveJournal.ts";
import {
  needsPair,
  needsVerification,
  resultCheckpoint,
  type DeliveryState,
} from "./moveDeliveryState.ts";
import type { DeliveryEvent, ReadReason } from "./moveMachine.ts";

export type MoveTimer = ReturnType<typeof setTimeout> | number;
export type DetachedPair = {
  kind: "snapshot";
  snapshot: MatchSyncSnapshot;
  retained?: ResultCheckpoint | undefined;
};

export type MoveReadDependencies = {
  isAuthorized(): boolean;
  isOnline(): boolean;
  isCurrentBoard?: () => boolean;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => MoveTimer;
  clearTimer?: (timer: MoveTimer) => void;
  attemptTimeoutMs?: number;
  verificationWindowMs?: number;
  read(options: {
    signal: AbortSignal;
    timeoutMs: number;
  }): Promise<MoveDeliveryState | null>;
  readDetachedMatch?: (
    signal: AbortSignal,
  ) => Promise<DetachedPair | PairReadFailure>;
  onRemoteAdvance(): void;
};

type Owner = {
  state(): DeliveryState;
  transition(event: DeliveryEvent): void;
  waitForHistory(): void;
  scheduleRefresh(): void;
  conflict(): void;
  reconcile(position: MoveDeliveryState, revision: number): void;
  acceptPair(result: DetachedPair): MoveDeliveryState | null;
};

type ReadJob = {
  controller: AbortController;
  task: Promise<void>;
  verifiedPair: boolean;
};

type ReadPlan =
  | { kind: "verify"; deadline: number }
  | { kind: "position"; timeoutMs: number }
  | { kind: "pair" };

function waitForProbe(
  io: MoveReadDependencies,
  delay: number,
  signal: AbortSignal,
) {
  return new Promise<void>((resolve) => {
    const timer = (io.setTimer ?? setTimeout)(done, delay);
    function done() {
      signal.removeEventListener("abort", cancel);
      resolve();
    }
    function cancel() {
      (io.clearTimer ?? clearTimeout)(timer);
      done();
    }
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
  });
}

export function createMoveReader(io: MoveReadDependencies, owner: Owner) {
  let active: ReadJob | null = null;
  const now = io.now ?? Date.now;
  const currentBoard = () => io.isCurrentBoard?.() ?? true;

  function canRead() {
    const state = owner.state();
    if (state.suspended || state.admission.kind === "required") return false;
    const pending = state.moves.pending.length > 0;
    return needsPair(state)
      ? pending && !currentBoard() && io.isOnline() && io.isAuthorized()
      : pending || currentBoard();
  }

  function requirePair() {
    const state = owner.state();
    if (!resultCheckpoint(state.moves) || needsPair(state) || currentBoard())
      return false;
    owner.waitForHistory();
    return true;
  }

  function cancel() {
    const previous = active;
    active = null;
    previous?.controller.abort();
  }

  async function read(reason: ReadReason): Promise<void> {
    if (!canRead()) return;
    if (active) return active.task;
    requirePair();
    const state = owner.state();
    if (!currentBoard() && needsVerification(state) && state.retryAt > now())
      return owner.scheduleRefresh();
    const plan: ReadPlan = needsPair(state)
      ? { kind: "pair" }
      : reason === "verify"
        ? {
            kind: "verify",
            deadline: now() + (io.verificationWindowMs ?? 3500),
          }
        : {
            kind: "position",
            timeoutMs:
              reason === "conflict" ? 1200 : (io.attemptTimeoutMs ?? 20000),
          };
    const controller = new AbortController();
    let start!: (task: Promise<void>) => void;
    const task = new Promise<void>((resolve) => {
      start = resolve;
    });
    const job: ReadJob = { controller, task, verifiedPair: false };
    active = job;
    start(
      run(plan, reason, job).finally(() => {
        if (active !== job) return;
        active = null;
        owner.transition({
          type: "readSettled",
          reason,
          verifiedPair: job.verifiedPair,
          authorized: io.isAuthorized(),
        });
      }),
    );
    return task;
  }

  async function run(
    plan: ReadPlan,
    reason: ReadReason,
    job: ReadJob,
  ): Promise<void> {
    const { signal } = job.controller;
    const current = () => !signal.aborted && io.isAuthorized();
    do {
      const revision = owner.state().confirmationVersion;
      try {
        let remote =
          plan.kind === "pair" || needsPair(owner.state())
            ? null
            : await io.read({
                signal,
                timeoutMs:
                  plan.kind === "verify"
                    ? Math.min(1200, plan.deadline - now())
                    : plan.timeoutMs,
              });
        if (!current()) return;
        if (requirePair())
          return read(plan.kind === "verify" ? "retry" : "refresh");
        if (!remote && plan.kind !== "verify") {
          if (!needsVerification(owner.state())) return owner.conflict();
          if (currentBoard()) return io.onRemoteAdvance();
          if (!owner.state().moves.pending.length) return;
          const pair = await io.readDetachedMatch?.(signal);
          if (
            !current() ||
            currentBoard() ||
            !owner.state().moves.pending.length
          )
            return;
          if (pair?.kind !== "snapshot")
            return owner.transition({
              type: "pairUnavailable",
              failure: pair,
              readRevision: revision,
              now: now(),
            });
          if (revision !== owner.state().confirmationVersion) return;
          remote = owner.acceptPair(pair);
          if (!remote) return;
          job.verifiedPair = true;
        }
        if (remote) owner.reconcile(remote, revision);
      } catch (error) {
        if (!current() || owner.state().moves.requirement?.kind === "conflict")
          return;
        owner.transition({
          type: "readFailed",
          reason,
          error: error instanceof Error ? error : new Error(String(error)),
          currentBoard: currentBoard(),
          now: now(),
        });
        if (needsPair(owner.state())) return;
      }
      if (
        plan.kind !== "verify" ||
        !current() ||
        !owner.state().moves.pending.length ||
        revision !== owner.state().confirmationVersion
      )
        return;
      const delay = Math.min(350, plan.deadline - now());
      if (delay > 0) await waitForProbe(io, delay, signal);
      if (!current()) return;
      if (requirePair()) return read("retry");
      if (revision !== owner.state().confirmationVersion) return;
      if (!owner.state().moves.pending.length) return;
    } while (now() < plan.deadline);
    owner.transition({ type: "verificationExpired" });
  }

  return {
    read,
    cancel,
    canRead,
    get busy() {
      return !!active;
    },
  };
}
