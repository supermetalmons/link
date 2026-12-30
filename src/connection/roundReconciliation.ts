import { isMoveHistoryPrefix } from "@mons/shared/game-sessions";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import type { TrustedMatchPairGame } from "./connectionModels";
import { hasVerifiedMatchPositions } from "../game/historicalMatchModels.ts";
import { inspectMatchResult, type RoundReplay } from "./matchCompletion.ts";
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

type Decision =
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
    if (!current) checkpoint = prior;
    else {
      const covered = preservesHistories(prior, current);
      if (!covered && !preservesHistories(current, prior)) return "wait";
      if (
        !covered ||
        prior.revision > current.revision ||
        prior.recovery ||
        awaitingHistory
      )
        checkpoint = {
          ...(covered ? current : prior),
          revision: Math.max(prior.revision, current.revision),
          recovery: strongestRecovery(current.recovery, prior.recovery),
        };
    }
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
  const checkpoint =
    journal?.resultCheckpoint ??
    (verifying || journal?.isFinished ? journal?.lastProgress : null);
  if (verifying && checkpoint && !sameRoundPlayers(snapshot, checkpoint))
    return { kind: "stale" };
  let retained =
    !previous && state?.retained?.hostPlayerId === snapshot.hostPlayerId
      ? state.retained
      : undefined;
  if (
    retained?.guestPlayerId &&
    retained.guestPlayerId !== snapshot.guestPlayerId
  ) {
    if (!verifiesReplacementPair(snapshot, retained)) return { kind: "stale" };
    retained = undefined;
  }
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
      (verifying ||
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
  if (previous?.final) return { kind: "stale" };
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
