import {
  applyMatchSyncDelta,
  type MatchSyncDelta,
  type MatchSyncRevision,
  type MatchSyncSnapshot,
} from "@mons/shared/match-sync";
import { RoundReplay, sameReplayRecord } from "./matchCompletion.ts";
import {
  matchingFinal,
  needsResultProof,
  needsRoundProof,
  recoveryAfter,
  sameRoundPlayers,
  strongestRecovery,
  type AcceptedRound,
  type RoundState,
  type RoundWait,
} from "./roundReconciliation.ts";
import type { SessionRecovery } from "./moveRecovery.ts";
import type { RoundRecovery } from "./moveJournal.ts";
import type { RunningMatchTimer } from "@mons/shared/timers";

const MAX_BUFFERED_DELTAS = 64;
export type MatchRead = "refresh" | "recovery";
export type RoundBoardState = RoundState & {
  replay: RoundReplay;
  timer: RunningMatchTimer | null;
};
export function createRoundBoardState(
  replay = new RoundReplay(),
): RoundBoardState {
  return {
    observedRevision: -1,
    recovery: null,
    progress: null,
    replay,
    timer: null,
  };
}

type Source = MatchSyncSnapshot | MatchSyncDelta | MatchSyncRevision;
type Options = {
  round?: () => RoundBoardState;
  replay?: RoundReplay;
  onWait?: (wait: RoundWait) => void;
  matchesPlayers?: (snapshot: MatchSyncSnapshot) => boolean;
  canCheckUnsealed?: () => boolean;
};

export class LiveRoundSync {
  private readonly current: () => RoundBoardState;
  private readonly options: Options;
  private readonly pending = new Map<number, MatchSyncDelta>();
  private repairCheckpoint: number | undefined;
  private resultRound?: RoundBoardState;
  private storageBlocked = false;
  // Buffered moves can advance the replay base before the board and journal accept it.
  private base: MatchSyncSnapshot | null = null;
  private delivered: MatchSyncSnapshot | null = null;

  constructor(options: Options = {}) {
    this.options = options;
    if (options.round) this.current = options.round;
    else {
      const local = createRoundBoardState(options.replay);
      this.current = () => local;
    }
  }

  get latest() {
    return this.base;
  }
  get snapshot() {
    return this.delivered;
  }
  get restoring() {
    return this.storageBlocked;
  }
  get incomplete() {
    const pair = this.delivered;
    return !!pair?.guestPlayerId && (!pair.hostMatch || !pair.guestMatch);
  }
  private get provisional() {
    return (
      this.base === this.delivered &&
      (this.incomplete ||
        (this.restoring &&
          this.base?.revision !== this.round.progress?.revision))
    );
  }
  private get verification() {
    const { history } = this.round;
    return typeof history === "object" ? history.verifyAt : undefined;
  }
  get round() {
    return this.resultRound ?? this.current();
  }
  get awaitingResult() {
    return this.restoring || needsResultProof(this.resultRound);
  }
  get resultPendingOrApplied() {
    return this.restoring || !!this.resultRound;
  }
  get verifiedResult() {
    return this.awaitingResult ? null : this.round.progress?.final;
  }
  get target() {
    return Math.max(
      this.base?.revision ?? -1,
      this.verification ?? -1,
      this.round.catchUpTo ?? -1,
    );
  }
  private get gap() {
    return this.target > (this.base?.revision ?? -1);
  }
  get awaitingProof() {
    return this.verification === this.target;
  }
  get needsRepair() {
    return this.gap || this.verification !== undefined;
  }
  get behind() {
    return !!this.round.history || this.gap;
  }
  get blocked() {
    return this.behind || this.awaitingResult;
  }

  reset() {
    this.pending.clear();
    this.base = null;
    this.delivered = null;
    this.repairCheckpoint = undefined;
    if (!this.awaitingResult) delete this.resultRound;
  }

  restore(recovery?: RoundRecovery | null) {
    const round = this.current();
    round.recovery = strongestRecovery(round.recovery, recovery);
    if (needsResultProof(round) || round.progress?.final)
      this.resultRound = round;
  }

  markLocalFinish() {
    if (!this.resultPendingOrApplied) this.resultRound = this.current();
  }

  waitForStorage() {
    const notify = !this.awaitingResult;
    this.storageBlocked = true;
    return notify;
  }

  private announce(revision: number) {
    if (revision <= this.target) return;
    const round = this.round;
    round.catchUpTo = revision;
    round.history ??= "waiting";
    const source = this.base;
    if (
      !this.verifiedResult &&
      (!source || this.options.matchesPlayers?.(source) !== false)
    )
      this.options.onWait?.({ kind: "history", source, revision });
  }

  waitForHistory(source?: MatchSyncSnapshot, revision = source?.revision) {
    const round = this.round;
    round.history ??= "waiting";
    if (revision !== undefined)
      round.observedRevision = Math.max(round.observedRevision, revision);
    if (source)
      this.options.onWait?.({
        kind: "history",
        source,
        revision: revision ?? source.revision,
      });
  }

  waitForResult(
    source?: MatchSyncSnapshot,
    recovery: RoundRecovery = "finish",
  ) {
    const notify = !this.awaitingResult;
    const round = this.round;
    if (source) {
      round.observedRevision = Math.max(
        round.observedRevision,
        source.revision,
      );
      round.recovery = strongestRecovery(round.recovery, recovery);
    } else round.localClaim = true;
    this.resultRound = round;
    this.options.onWait?.({
      kind: "result",
      source,
      recovery: round.recovery ?? recovery,
      notify,
    });
    return notify;
  }

  resolve(
    source: MatchSyncSnapshot,
    moves: SessionRecovery,
    unsealed?: MatchSyncSnapshot,
  ) {
    if (this.options.matchesPlayers?.(source) === false) {
      this.delivered = source;
      return null;
    }
    const outcome = moves.resolve(source, this.round, unsealed);
    const { pair, decision, storage } = outcome;
    const rejected =
      !decision || decision.kind === "stale" || decision.kind === "wait";
    // A replayable branch may still contradict the confirmed prefix or a saved move.
    if (
      rejected &&
      !storage &&
      source === this.base &&
      source.revision >= this.target
    ) {
      this.base =
        this.delivered && this.delivered.revision < source.revision
          ? this.delivered
          : null;
      this.requireProof(source.revision);
    } else if (
      !rejected ||
      storage ||
      !this.delivered ||
      source.revision >= this.target
    ) {
      this.delivered = source;
    }
    if (decision?.kind === "wait") this.waitForResult(pair, decision.recovery);
    if (
      decision &&
      "game" in decision &&
      decision.game &&
      source.revision >= this.target &&
      pair === source
    ) {
      this.base = source;
      delete this.round.catchUpTo;
      this.repairCheckpoint = undefined;
    }
    return outcome;
  }

  applied(decision: AcceptedRound, partial: boolean, resume: boolean) {
    if (decision.game) {
      if (partial || this.gap) this.round.history = "waiting";
      else delete this.round.history;
    }
    if (decision.kind === "play") {
      this.round.progress = decision.progress;
      delete this.round.priorProgress;
      if (resume) this.settled(false);
    }
  }

  finish(decision: Extract<AcceptedRound, { kind: "finish" }>) {
    this.round.progress = decision.progress;
    delete this.round.priorProgress;
    this.settled(true);
  }

  private settled(finished: boolean) {
    const round = this.round;
    round.recovery = null;
    delete round.localClaim;
    this.storageBlocked = false;
    if (finished) this.resultRound = round;
    else {
      delete this.resultRound;
      const current = this.current();
      if (round !== current) {
        current.progress = round.progress;
        current.observedRevision = round.observedRevision;
        delete current.priorProgress;
        delete current.history;
        delete current.catchUpTo;
      }
    }
  }

  private requireProof(revision: number) {
    this.round.history = {
      verifyAt: Math.max(this.verification ?? -1, revision),
    };
  }

  private hold(
    source: MatchSyncSnapshot,
    revision: number,
    recovery?: RoundRecovery | null,
  ) {
    this.requireProof(revision);
    if (this.options.matchesPlayers?.(source) === false) return false;
    if (recovery && !this.verifiedResult) this.waitForResult(source, recovery);
    else this.waitForHistory(source, revision);
    return false;
  }

  private admit(snapshot: MatchSyncSnapshot, unsealed?: MatchSyncSnapshot) {
    const { revision } = snapshot;
    const round = this.round;
    if (matchingFinal(snapshot, round.progress?.final)) {
      if (revision >= this.target) delete round.catchUpTo;
      this.base = snapshot;
      return true;
    }
    const verifyAt = this.verification;
    const trailing = revision < this.target;
    const checkingHistory =
      this.provisional || needsRoundProof(round, this.base);
    if (
      snapshot.ordered ||
      checkingHistory ||
      needsResultProof(round) ||
      trailing
    ) {
      const result = round.replay.inspect(snapshot);
      const missingProof =
        "game" in result
          ? checkingHistory && !round.replay.verifyPositions(snapshot)
          : checkingHistory || !!snapshot.ordered;
      const pending = recoveryAfter(
        result,
        revision,
        round.recovery,
        missingProof || trailing,
      );
      if (
        pending ||
        missingProof ||
        (round.localClaim && result.phase !== "completed")
      ) {
        if (
          this.base?.revision === revision &&
          this.base.hostMatch &&
          this.base.guestMatch &&
          !this.provisional
        )
          return false;
        const reopen =
          unsealed &&
          this.options.canCheckUnsealed?.() &&
          round.replay.confirmsUnsealed(snapshot, unsealed);
        if (!reopen || missingProof)
          return this.hold(snapshot, revision, pending);
      }
    }
    if (verifyAt !== undefined && revision >= verifyAt)
      round.history = "waiting";
    this.base = snapshot;
    return true;
  }

  seed(snapshot: MatchSyncSnapshot) {
    if (this.base) return this.base === snapshot;
    return this.admit(snapshot);
  }

  accept(
    update: Source,
    read?: MatchRead,
    retryLocal?: () => boolean,
    unsealed?: MatchSyncSnapshot,
  ): MatchSyncSnapshot | null {
    // Pin a reachable revision so continuous traffic cannot starve catch-up.
    if (read && this.needsRepair) this.repairCheckpoint ??= this.target;
    const { revision } = update;
    const previous = this.base;
    if (previous && revision < previous.revision) return null;
    if (previous && revision === previous.revision) {
      if ("type" in update || !sameRoundPlayers(previous, update)) return null;
      const fillsGap =
        (!previous.hostMatch && update.hostMatch) ||
        (!previous.guestMatch && update.guestMatch);
      const trailing = revision < this.target;
      if (trailing && !fillsGap) return null;
      if (this.provisional && update.hostMatch && update.guestMatch) {
        if (!this.admit(update, trailing ? undefined : unsealed)) return null;
        return trailing ? this.drain() : update;
      }
      const upgrading = update.ordered && !previous.ordered;
      if (
        upgrading &&
        ((previous.hostMatch &&
          !sameReplayRecord(previous.hostMatch, update.hostMatch)) ||
          (previous.guestMatch &&
            !sameReplayRecord(previous.guestMatch, update.guestMatch)))
      )
        return null;
      if (fillsGap || upgrading) {
        const merged = {
          ...previous,
          ...(upgrading && { ordered: update.ordered }),
          hostMatch: previous.hostMatch ?? update.hostMatch,
          guestMatch: previous.guestMatch ?? update.guestMatch,
        };
        if (!this.admit(merged, trailing ? undefined : unsealed)) return null;
        if (trailing) return this.drain();
        this.repairCheckpoint = undefined;
      }

      if (read !== "refresh" && !fillsGap && !retryLocal?.()) return null;
      return this.base;
    }
    if ("type" in update) {
      if (
        update.type === "revision" ||
        !previous ||
        update.baseRevision > previous.revision
      ) {
        if (update.type === "delta" && !this.pending.has(revision)) {
          this.pending.set(revision, update);
          if (this.pending.size > MAX_BUFFERED_DELTAS)
            this.pending.delete(Math.min(...this.pending.keys()));
        }
        this.announce(revision);
        return null;
      }
      if (!this.append(previous, update)) return null;
    } else {
      if (!this.admit(update, revision >= this.target ? unsealed : undefined))
        return null;
      for (const key of this.pending.keys())
        if (key <= revision) this.pending.delete(key);
    }
    return this.drain();
  }

  private drain() {
    while (this.base && this.base.revision < this.target) {
      const next = this.pending.get(this.base.revision + 1);
      if (!next) break;
      this.pending.delete(next.revision);
      if (!this.append(this.base, next)) break;
    }
    if (
      !this.base ||
      this.verification !== undefined ||
      this.base.revision < (this.repairCheckpoint ?? this.target)
    )
      return null;
    this.repairCheckpoint = this.gap ? this.target : undefined;
    return this.base;
  }

  private append(previous: MatchSyncSnapshot, delta: MatchSyncDelta) {
    const next = applyMatchSyncDelta(previous, delta);
    return next ? this.admit(next) : this.hold(previous, delta.revision);
  }
}
