import type { PlayerColor } from "@mons/shared/ids";
import { extendsRound } from "@mons/shared/round-sync";
import { isMoveHistoryPrefix } from "@mons/shared/game-sessions";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import type { TrustedMatchPairGame } from "./connectionModels";
import { gameModelFromFen } from "../game/gameVariants.ts";
import { hasVerifiedMatchPositions } from "../game/historicalMatchModels.ts";
import {
  sameReplayPair,
  sameReplayRecord,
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
  log?: { actions: string; hostColor: PlayerColor };
  variant?: string;
  correctedVariant?: string;
  revision: number;
  final: MatchSyncSnapshot | null;
};

export type RoundState = {
  replay?: RoundReplay;
  retained?: RoundCheckpoint;
  history?: "waiting" | { verifyAt: number };
  // A hint holds commands while verified prefixes can still advance the live board.
  catchUpTo?: number;
  observedRevision: number;
  priorProgress?: Progress;
  progress: Progress | null;
  recovery: RoundRecovery | null;
  localClaim?: true;
};

export type RoundWait =
  | { kind: "history"; source: MatchSyncSnapshot | null; revision: number }
  | {
      kind: "result";
      source: MatchSyncSnapshot | undefined;
      recovery: RoundRecovery;
      notify: boolean;
    };

export type Journal = {
  readonly resultCheckpoint: ResultCheckpoint | null;
  readonly lastProgress?: ResultCheckpoint | null;
  readonly scope: { playerId: string; inviteId: string; matchId: string };
  readonly confirmedMoves: string;
  readonly confirmedVariant?: string | undefined;
  readonly latest?: MoveDeliveryState;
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

function preservesProgress(previous: Progress, current: Progress) {
  if (!previous.log || !current.log)
    return preservesHistories(previous, current);
  return (
    (!previous.log.actions ||
      previous.log.hostColor === current.log.hostColor) &&
    extendsRound(current.log.actions, previous.log.actions)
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
  const covers = (position: MoveDeliveryState) => {
    if (matchesBaseline(actor, position, true)) return true;
    if (actor.flatMovesString !== position.flatMovesString) return false;
    const previous = gameModelFromFen(position.fen)?.variant;
    const current = gameModelFromFen(actor.fen)?.variant;
    return !!previous && !!current && previous !== current;
  };
  if (
    !covers(saved.confirmed) ||
    !covers(live.confirmed) ||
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

export function recoveryAfter(
  result: ReturnType<typeof inspectMatchResult>,
  revision: number,
  recovery: RoundRecovery | null | undefined,
  behind = false,
): RoundRecovery | null {
  if (result.phase === "completed" && !behind) return null;
  if (
    recovery === "finish" ||
    result.phase === "pending" ||
    (result.phase === "completed" && !result.scoreOnly)
  )
    return "finish";
  if (result.phase === "unverified" || result.phase === "completed")
    return recovery && revision <= recovery.verifyAfter
      ? recovery
      : { verifyAfter: revision };
  if (
    recovery &&
    (behind || revision <= recovery.verifyAfter || result.phase !== "ongoing")
  )
    return recovery;
  return null;
}

export function needsResultProof(state?: RoundState) {
  return !!(state?.recovery || state?.localClaim);
}

export function needsRoundProof(
  state?: RoundState,
  base?: MatchSyncSnapshot | null,
) {
  return (
    !!state?.history &&
    (state.history !== "waiting" ||
      !!(state.progress || state.priorProgress || base?.ordered))
  );
}

export function reconcileRound(
  snapshot: MatchSyncSnapshot,
  state?: RoundState,
  journal?: Journal | null,
  purpose: "board" | "result" | "live" = "board",
): Decision {
  const { hostMatch, guestMatch, revision } = snapshot;
  const previous = state?.progress ?? state?.priorProgress;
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
  const variant =
    "game" in result ? result.game.gameModel.variant : previous?.variant;
  const priorVariant =
    previous?.variant ?? (variant && journal?.confirmedVariant);
  const actor =
    journal?.scope.playerId === snapshot.hostPlayerId ? hostMatch : guestMatch;
  const correctingPosition =
    (!!variant && !!priorVariant && variant !== priorVariant) ||
    (previous &&
      !previous.variant &&
      hostMatch?.flatMovesString === "" &&
      guestMatch?.flatMovesString === "" &&
      journal?.latest?.flatMovesString === "" &&
      journal.latest.fen !== actor?.fen);
  const rejected = journal?.rejectedBaseline;
  const verifyingBaseline =
    result.phase === "ongoing" && !!(rejected?.invalid || rejected?.variant);
  const recovery = journal?.isFinished
    ? "finish"
    : strongestRecovery(
        state?.recovery,
        strongestRecovery(checkpoint?.recovery, retained?.recovery),
      );
  const canShowPrefix =
    state?.catchUpTo !== undefined &&
    purpose === "live" &&
    result.phase === "ongoing" &&
    !correctingPosition &&
    !recovery &&
    !journal?.hasPendingMoves &&
    !journal?.needsPair &&
    !rejected;
  const floor = Math.max(
    state?.observedRevision ?? -1,
    checkpoint?.revision ?? -1,
    retained?.revision ?? -1,
    canShowPrefix ? -1 : (state?.catchUpTo ?? -1),
  );
  const progress = {
    revision,
    ...(variant && { variant }),
    ...(variant &&
      (correctingPosition || verifyingBaseline) && {
        correctedVariant: variant,
      }),
    ...(snapshot.ordered &&
      hostMatch && {
        log: { actions: snapshot.ordered.actions, hostColor: hostMatch.color },
      }),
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
  const behind =
    revision < floor ||
    (previous && !preservesProgress(previous, progress)) ||
    (retained && !preservesHistories(retained, progress)) ||
    (checkpoint &&
      (!previous ||
        checkpoint.hostMoves !== previous.hostMoves ||
        checkpoint.guestMoves !== previous.guestMoves) &&
      !preservesHistories(checkpoint, progress)) ||
    (journal &&
      (checkHistory ||
        correctingPosition ||
        recovery ||
        journal.hasPendingMoves ||
        result.phase === "completed") &&
      !isMoveHistoryPrefix(
        journal.confirmedMoves,
        actor?.flatMovesString ?? "",
      )) ||
    (journal &&
      (verifying ||
        correctingPosition ||
        checkpoint ||
        retained ||
        result.phase === "completed") &&
      !matchesRoundPlayers(snapshot, journal)) ||
    ((correctingPosition || verifyingBaseline || needsRoundProof(state)) &&
      (!("game" in result) ||
        !(
          state?.replay?.verifyPositions(snapshot) ??
          hasVerifiedMatchPositions(snapshot)
        )));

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
  const hold = recoveryAfter(result, revision, recovery, !!behind);
  if (hold) return { kind: "wait", recovery: hold };
  if (
    state?.localClaim ||
    behind ||
    (result.phase === "unknown" &&
      snapshot.guestPlayerId &&
      ((hostMatch && guestMatch) ||
        journal?.needsPair ||
        retained ||
        hostMatch?.flatMovesString ||
        guestMatch?.flatMovesString))
  )
    return { kind: "stale" };
  if (rejected) {
    if (!actor || result.phase !== "ongoing") return { kind: "stale" };
    if (rejected.variant === variant) return { kind: "stale" };
    if (
      !correctingPosition &&
      !matchesBaseline(
        actor,
        rejected.position,
        !!rejected.variant || (!!rejected.invalid && journal.hasPendingMoves),
      )
    )
      return { kind: "stale" };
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
  adoptCorrection(snapshot: MatchSyncSnapshot, variant: string): void;
};

// An incomplete copy of an accepted final does not establish a newer position.
export function matchingFinal(
  snapshot: MatchSyncSnapshot,
  final?: MatchSyncSnapshot | null,
) {
  if (!final || (snapshot.hostMatch && snapshot.guestMatch)) return;
  return snapshot.inviteId === final.inviteId &&
    snapshot.matchId === final.matchId &&
    sameRoundPlayers(snapshot, final) &&
    (!snapshot.hostMatch ||
      sameReplayRecord(snapshot.hostMatch, final.hostMatch)) &&
    (!snapshot.guestMatch ||
      sameReplayRecord(snapshot.guestMatch, final.guestMatch))
    ? final
    : undefined;
}

export function resolveRound(
  incoming: MatchSyncSnapshot,
  state: RoundState | undefined,
  delivery: RoundDelivery | null | undefined,
  source: "live" | "admission" | "detached" | "final",
  unsealed?: MatchSyncSnapshot,
) {
  const pair = matchingFinal(incoming, state?.progress?.final) ?? incoming;
  const retained = state?.retained;
  const revision = Math.max(
    state?.observedRevision ?? 0,
    delivery?.resultRevision ?? 0,
    retained && sameRoundPlayers(pair, retained) ? retained.revision : 0,
  );
  const requiredRevision = Math.max(revision, state?.catchUpTo ?? 0);
  const conflicted = delivery?.isConflicted;
  const ready =
    delivery !== undefined &&
    delivery?.preparePair(
      pair,
      requiredRevision,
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
    pair.revision >= requiredRevision &&
    state.replay.confirmsUnsealed(pair, unsealed) &&
    delivery.clearLegacyFinish(pair);
  if (restored) delete state.retained;
  const storage = delivery === undefined ? "moves" : delivery?.storageBlock;
  let decision = ready
    ? reconcileRound(
        pair,
        restored ? { ...state, recovery: null } : state,
        delivery,
        source === "live" ? "live" : "board",
      )
    : null;
  if (
    !storage &&
    decision?.kind === "play" &&
    decision.progress.correctedVariant
  )
    delivery?.adoptCorrection(pair, decision.progress.correctedVariant);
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
