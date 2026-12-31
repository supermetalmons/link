import { isMoveHistoryPrefix } from "@mons/shared/game-sessions";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import type { TrustedMatchPairGame } from "./connectionModels";
import { hasVerifiedMatchPositions } from "../game/historicalMatchModels.ts";
import {
  sameReplayPair,
  inspectMatchResult,
  type RoundReplay,
} from "./matchCompletion.ts";
import {
  coversMovePosition,
  positionOf,
  mergeMoveQueues,
  type StoredMoves,
  type MoveDeliveryState,
  type ResultCheckpoint,
  type RoundCheckpoint,
  type RoundRecovery,
} from "./moveJournal.ts";

type Histories = Pick<RoundCheckpoint, "hostMoves" | "guestMoves">;

type Progress = Histories & {
  correctedVariant?: string;
  revision: number;
  final: MatchSyncSnapshot | null;
};

export type RoundState = {
  replay?: RoundReplay;
  retained?: RoundCheckpoint;
  observedRevision: number;
  progress: Progress | null;
  recovery: RoundRecovery | null;
};

export type Journal = {
  readonly resultCheckpoint: ResultCheckpoint | null;
  readonly lastProgress?: ResultCheckpoint | null;
  readonly scope: { playerId: string; inviteId: string; matchId: string };
  readonly confirmedMoves: string;
  readonly hasPendingMoves: boolean;
  readonly needsPair: boolean;
  readonly isFinished?: boolean;
  readonly rejectedBaseline?:
    | {
        position: MoveDeliveryState;
        variant: string | undefined;
        invalid?: boolean;
      }
    | undefined;
};

export type AcceptedRound =
  | {
      kind: "play";
      progress: Progress;
      game: TrustedMatchPairGame | null;
    }
  | { kind: "finish"; progress: Progress; game: TrustedMatchPairGame };

export type Decision =
  { kind: "stale" } | { kind: "wait"; recovery: RoundRecovery } | AcceptedRound;

type Players = Pick<RoundCheckpoint, "hostPlayerId" | "guestPlayerId">;

export function sameRoundPlayers(a: Players, b: Players) {
  return (
    a.hostPlayerId === b.hostPlayerId && a.guestPlayerId === b.guestPlayerId
  );
}

export function matchesRoundPlayers(
  snapshot: MatchSyncSnapshot,
  {
    scope,
    resultCheckpoint: held,
  }: Pick<Journal, "scope" | "resultCheckpoint">,
): boolean {
  const { hostPlayerId, guestPlayerId, revision } = snapshot;
  return (
    snapshot.inviteId === scope.inviteId &&
    snapshot.matchId === scope.matchId &&
    guestPlayerId !== null &&
    hostPlayerId !== guestPlayerId &&
    (hostPlayerId === scope.playerId || guestPlayerId === scope.playerId) &&
    Number.isSafeInteger(revision) &&
    revision >= 0 &&
    (!held || sameRoundPlayers(snapshot, held))
  );
}

export function matchesResultScope(
  snapshot: MatchSyncSnapshot,
  journal: Journal,
) {
  return (
    matchesRoundPlayers(snapshot, journal) &&
    snapshot.revision >= (journal.resultCheckpoint?.revision ?? 0)
  );
}

export function preservesHistories(history: Histories, next: Histories) {
  return (
    isMoveHistoryPrefix(history.hostMoves, next.hostMoves) &&
    isMoveHistoryPrefix(history.guestMoves, next.guestMoves)
  );
}

type Checkpoint = Histories & { revision: number };

export function coversCheckpoint(next: Checkpoint, prior: Checkpoint) {
  return next.revision >= prior.revision && preservesHistories(prior, next);
}

// These are constraints on a real snapshot, never a position to display or replay.
export function mergeCheckpoint<T extends RoundCheckpoint>(
  prior: RoundCheckpoint | null | undefined,
  next: T,
): T {
  if (!prior || !sameRoundPlayers(prior, next)) return next;
  const longer = (a: string, b: string) => (isMoveHistoryPrefix(a, b) ? b : a);
  const hostMoves = longer(prior.hostMoves, next.hostMoves);
  const guestMoves = longer(prior.guestMoves, next.guestMoves);
  const revision = Math.max(prior.revision, next.revision);
  const recovery = strongestRecovery(prior.recovery, next.recovery);
  if (
    revision === next.revision &&
    recovery === next.recovery &&
    hostMoves === next.hostMoves &&
    guestMoves === next.guestMoves
  )
    return next;
  return { ...next, revision, recovery, hostMoves, guestMoves };
}

export function retainEvidence(
  state: RoundState,
  point: RoundCheckpoint | undefined,
) {
  if (!point) return;
  const previous = state.retained;
  if (
    previous &&
    !sameRoundPlayers(previous, point) &&
    previous.revision >= point.revision
  )
    return;
  state.retained = mergeCheckpoint(previous, point);
}

export function strongestRecovery(
  first: RoundRecovery | null | undefined,
  second: RoundRecovery | null | undefined,
): RoundRecovery | null {
  if (first === "finish" || second === "finish") return "finish";
  if (!first) return second ?? null;
  if (!second) return first;
  return first.verifyAfter >= second.verifyAfter ? first : second;
}

export function verifiesReplacementPair(
  snapshot: MatchSyncSnapshot,
  prior: RoundCheckpoint,
  scope?: Journal["scope"],
) {
  return (
    snapshot.revision >= prior.revision &&
    !!snapshot.guestPlayerId &&
    !!snapshot.hostMatch &&
    !!snapshot.guestMatch &&
    (!scope ||
      matchesRoundPlayers(snapshot, { scope, resultCheckpoint: null })) &&
    hasVerifiedMatchPositions(snapshot)
  );
}

export type InMemoryJournal = Pick<StoredMoves, "confirmed" | "pending"> & {
  checkpoint: ResultCheckpoint | null;
  rejected: StoredMoves["rejected"];
  finished: boolean;
};

export function matchesBaseline(
  actor: MoveDeliveryState,
  position: MoveDeliveryState,
  allowOpeningChange: boolean,
) {
  // Correcting the variant changes the opening FEN before either history advances.
  return (
    coversMovePosition(actor, position) ||
    (allowOpeningChange && !position.flatMovesString && !actor.flatMovesString)
  );
}

function resolveDivergence(
  snapshot: MatchSyncSnapshot,
  live: InMemoryJournal,
  saved: StoredMoves,
  checkpoint: ResultCheckpoint | null,
) {
  const { hostMatch, guestMatch, revision } = snapshot;
  if (
    !hostMatch ||
    !guestMatch ||
    !matchesRoundPlayers(snapshot, {
      scope: saved.scope,
      resultCheckpoint: checkpoint,
    })
  )
    return null;
  if (
    checkpoint &&
    (revision < checkpoint.revision ||
      checkpoint.recovery === "finish" ||
      (checkpoint.recovery && revision <= checkpoint.recovery.verifyAfter) ||
      !preservesHistories(checkpoint, {
        hostMoves: hostMatch.flatMovesString,
        guestMoves: guestMatch.flatMovesString,
      }))
  )
    return null;

  const actor =
    snapshot.hostPlayerId === saved.scope.playerId ? hostMatch : guestMatch;
  if (
    !matchesBaseline(actor, saved.confirmed, true) ||
    !matchesBaseline(actor, live.confirmed, true) ||
    !hasVerifiedMatchPositions(snapshot)
  )
    return null;
  const server = { confirmed: positionOf(actor), pending: [] };
  const current = mergeMoveQueues(server, live);
  const stored = mergeMoveQueues(server, saved);
  // Keep a pending tail only when the server position rules out the other branch.
  if (current && !stored) return current;
  if (stored && !current) return stored;
  return server;
}

export function reconcileJournal(
  live: InMemoryJournal | null,
  saved: StoredMoves,
  point: StoredMoves["checkpoint"],
  snapshot?: MatchSyncSnapshot,
): InMemoryJournal | "wait" | "superseded" {
  const current = live?.checkpoint;
  let checkpoint = current ?? null;
  if (point) {
    if (snapshot && !sameRoundPlayers(snapshot, point)) {
      return snapshot.revision >= (current?.revision ?? 0) &&
        verifiesReplacementPair(snapshot, point, saved.scope)
        ? "superseded"
        : "wait";
    }
    if (current && !sameRoundPlayers(current, point)) return "wait";
    const { awaitingHistory, ...prior } = point;
    if (
      current &&
      !preservesHistories(prior, current) &&
      !preservesHistories(current, prior)
    )
      return "wait";
    checkpoint =
      current && !awaitingHistory && !prior.recovery
        ? mergeCheckpoint(prior, current)
        : mergeCheckpoint(current, prior);
  }
  let queue = live ? mergeMoveQueues(live, saved) : saved;
  const finished = !!(saved.finished || live?.finished);
  // A partial result can stop conflicting moves, but cannot confirm the ending.
  if (finished || (!queue && checkpoint?.recovery === "finish")) {
    const legacy = saved.finished && !point && !live?.finished;
    return {
      confirmed: queue?.confirmed ?? saved.confirmed,
      pending: [],
      checkpoint: legacy ? null : checkpoint,
      finished,
      rejected: finished ? undefined : "invalid",
    };
  }
  if (!queue && snapshot && live)
    queue = resolveDivergence(snapshot, live, saved, checkpoint);
  if (!queue) return "wait";
  const changed =
    live &&
    (queue.confirmed !== live.confirmed ||
      queue.pending !== live.pending ||
      checkpoint !== current);
  // A variant conflict also requires a full position check in reconcileRound.
  const checks = [live?.rejected, saved.rejected];
  const rejected = checks.includes("variant")
    ? "variant"
    : checks.includes("invalid") || changed || point?.awaitingHistory
      ? "invalid"
      : checks.includes("move")
        ? "move"
        : undefined;
  return {
    confirmed: queue.confirmed,
    pending: queue.pending,
    checkpoint,
    finished: false,
    rejected,
  };
}

export function reconcileRound(
  snapshot: MatchSyncSnapshot,
  state?: RoundState,
  journal?: Journal | null,
  purpose: "board" | "result" = "board",
): Decision {
  const { hostMatch, guestMatch, revision } = snapshot;
  const previous = state?.progress;
  const verifying = purpose === "result";
  let retained =
    state?.retained?.hostPlayerId === snapshot.hostPlayerId
      ? state.retained
      : undefined;
  if (
    retained?.guestPlayerId &&
    retained.guestPlayerId !== snapshot.guestPlayerId
  ) {
    if (!verifiesReplacementPair(snapshot, retained)) return { kind: "stale" };
    retained = undefined;
  }
  const checkHistory = verifying || (!!retained && !previous);
  const checkpoint =
    journal?.resultCheckpoint ??
    (checkHistory || journal?.isFinished ? journal?.lastProgress : null);
  if (verifying && checkpoint && !sameRoundPlayers(snapshot, checkpoint))
    return { kind: "stale" };
  const result =
    state?.replay?.inspect(snapshot) ?? inspectMatchResult(snapshot);
  const floor = Math.max(
    state?.observedRevision ?? -1,
    checkpoint?.revision ?? -1,
    retained?.revision ?? -1,
  );
  const recovery = journal?.isFinished
    ? "finish"
    : strongestRecovery(
        state?.recovery,
        strongestRecovery(checkpoint?.recovery, retained?.recovery),
      );
  const progress = {
    revision,
    hostMoves:
      hostMatch?.flatMovesString ??
      previous?.hostMoves ??
      checkpoint?.hostMoves ??
      retained?.hostMoves ??
      "",
    guestMoves:
      guestMatch?.flatMovesString ??
      previous?.guestMoves ??
      checkpoint?.guestMoves ??
      retained?.guestMoves ??
      "",
    final: result.phase === "completed" ? snapshot : null,
  };
  const actor =
    journal?.scope.playerId === snapshot.hostPlayerId ? hostMatch : guestMatch;
  const behind =
    revision < floor ||
    (previous && !preservesHistories(previous, progress)) ||
    (retained && !preservesHistories(retained, progress)) ||
    (checkpoint &&
      (!previous ||
        checkpoint.hostMoves !== previous.hostMoves ||
        checkpoint.guestMoves !== previous.guestMoves) &&
      !preservesHistories(checkpoint, progress)) ||
    (journal &&
      (checkHistory ||
        recovery ||
        journal.hasPendingMoves ||
        result.phase === "completed") &&
      !isMoveHistoryPrefix(
        journal.confirmedMoves,
        actor?.flatMovesString ?? "",
      )) ||
    (journal &&
      (verifying || checkpoint || retained || result.phase === "completed") &&
      !matchesRoundPlayers(snapshot, journal));

  if (result.phase === "completed" && !behind)
    return { kind: "finish", progress, game: result.game };
  if (previous?.final) {
    if (
      (checkpoint && !coversCheckpoint(previous, checkpoint)) ||
      (retained && !coversCheckpoint(previous, retained))
    )
      return { kind: "wait", recovery: "finish" };
    return { kind: "stale" };
  }
  if (
    recovery === "finish" ||
    result.phase === "pending" ||
    (result.phase === "completed" && !result.scoreOnly)
  )
    return { kind: "wait", recovery: "finish" };
  if (result.phase === "unverified" || result.phase === "completed") {
    const pending =
      recovery && revision <= recovery.verifyAfter
        ? recovery
        : { verifyAfter: revision };
    return { kind: "wait", recovery: pending };
  }
  if (
    recovery &&
    (behind || revision <= recovery.verifyAfter || result.phase !== "ongoing")
  )
    return { kind: "wait", recovery };
  if (
    behind ||
    (result.phase === "unknown" &&
      snapshot.guestPlayerId &&
      (journal?.needsPair ||
        retained ||
        hostMatch?.flatMovesString ||
        guestMatch?.flatMovesString))
  )
    return { kind: "stale" };
  const rejected = journal?.rejectedBaseline;
  if (rejected) {
    if (!actor || result.phase !== "ongoing") return { kind: "stale" };
    const { gameModel } = result.game;
    if (rejected.variant === gameModel.variant) return { kind: "stale" };
    if (
      !matchesBaseline(
        actor,
        rejected.position,
        !!rejected.variant || (!!rejected.invalid && journal.hasPendingMoves),
      )
    )
      return { kind: "stale" };
    if (rejected.invalid || rejected.variant) {
      if (!(
        state?.replay?.verifyPositions(snapshot) ??
        hasVerifiedMatchPositions(snapshot)
      ))
        return { kind: "stale" };
      return {
        kind: "play",
        progress: { ...progress, correctedVariant: gameModel.variant },
        game: result.game,
      };
    }
  }
  return {
    kind: "play",
    progress,
    game: result.phase === "ongoing" ? result.game : null,
  };
}

type RoundDelivery = Journal & {
  readonly storageBlock: "moves" | "end" | "finish" | null;
  readonly resultRevision: number | null;
  readonly isConflicted: boolean;
  readonly needsResultCheck: boolean;
  preparePair(
    snapshot: MatchSyncSnapshot,
    revision: number,
    recovering: boolean,
  ): boolean;
  clearLegacyFinish(snapshot: MatchSyncSnapshot): boolean;
};

// An incomplete copy of an accepted final does not establish a newer position.
function observedPair(
  snapshot: MatchSyncSnapshot,
  final?: MatchSyncSnapshot | null,
) {
  if (!final || (snapshot.hostMatch && snapshot.guestMatch)) return snapshot;
  return sameReplayPair(snapshot, {
    ...final,
    hostMatch: snapshot.hostMatch && final.hostMatch,
    guestMatch: snapshot.guestMatch && final.guestMatch,
  })
    ? final
    : snapshot;
}

export function resolveRound(
  incoming: MatchSyncSnapshot,
  state: RoundState | undefined,
  delivery: RoundDelivery | null | undefined,
  source: "live" | "admission" | "detached" | "final",
  unsealed?: MatchSyncSnapshot,
) {
  const pair = observedPair(incoming, state?.progress?.final);
  const retained = state?.retained;
  const revision = Math.max(
    state?.observedRevision ?? 0,
    delivery?.resultRevision ?? 0,
    retained && sameRoundPlayers(pair, retained) ? retained.revision : 0,
  );
  const conflicted = delivery?.isConflicted;
  const ready =
    delivery !== undefined &&
    delivery?.preparePair(
      pair,
      revision,
      source === "admission" || source === "detached",
    ) !== false;
  const observedRevision = Math.max(revision, pair.revision);
  if (source === "live" && state) state.observedRevision = observedRevision;
  const restored =
    ready &&
    unsealed &&
    state?.replay &&
    !state.progress?.final &&
    delivery?.needsResultCheck &&
    pair.revision >= revision &&
    pair.revision === unsealed.revision &&
    sameReplayPair(pair, unsealed) &&
    state.replay.inspect(pair).phase === "ongoing" &&
    delivery.clearLegacyFinish(pair);
  if (restored) delete state.retained;
  const storage = delivery === undefined ? "moves" : delivery?.storageBlock;
  let decision = ready
    ? reconcileRound(
        pair,
        restored ? { ...state, recovery: null } : state,
        delivery,
      )
    : null;
  // Reads can prevent applying this snapshot, never observing its revision or result.
  if (storage && source === "live" && state) {
    const result = reconcileRound(pair, state);
    if (result.kind === "wait") decision = result;
    if (result.kind === "finish") {
      const final = state.progress?.final;
      if (storage === "end" && final && sameReplayPair(pair, final))
        state.progress = result.progress;
      else decision = { kind: "wait", recovery: "finish" };
    }
    if ((result.kind === "play" || result.kind === "finish") && result.game)
      retainEvidence(state, {
        hostPlayerId: pair.hostPlayerId,
        guestPlayerId: pair.guestPlayerId,
        revision: pair.revision,
        hostMoves: result.progress.hostMoves,
        guestMoves: result.progress.guestMoves,
        recovery: decision?.kind === "wait" ? decision.recovery : null,
      });
  }
  return {
    storage,
    pair,
    observedRevision,
    restoredConflict: !conflicted && !!delivery?.isConflicted,
    decision,
  };
}
