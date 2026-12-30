import { isMoveHistoryPrefix } from "@mons/shared/game-sessions";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import type { TrustedMatchPairGame } from "./connectionModels";
import { hasVerifiedMatchPositions } from "../game/historicalMatchModels.ts";
import { inspectMatchResult, type RoundReplay } from "./matchCompletion.ts";
import {
  coversMovePosition,
  type MoveDeliveryState,
  type ResultCheckpoint,
  type RoundCheckpoint,
  type RoundRecovery,
} from "./moveJournal.ts";

type Histories = Pick<RoundCheckpoint, "hostMoves" | "guestMoves">;

type Progress = Histories & {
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

type Journal = {
  readonly resultCheckpoint: ResultCheckpoint | null;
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
      correctedVariant?: string;
    }
  | { kind: "finish"; progress: Progress; game: TrustedMatchPairGame };

type Decision =
  { kind: "stale" } | { kind: "wait"; recovery: RoundRecovery } | AcceptedRound;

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
    (!held ||
      (hostPlayerId === held.hostPlayerId &&
        guestPlayerId === held.guestPlayerId))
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

export function verifiesReplacementPair(
  snapshot: MatchSyncSnapshot,
  prior: RoundCheckpoint,
) {
  return (
    snapshot.revision >= prior.revision &&
    !!snapshot.guestPlayerId &&
    !!snapshot.hostMatch &&
    !!snapshot.guestMatch &&
    hasVerifiedMatchPositions(snapshot)
  );
}

export function reconcileRound(
  snapshot: MatchSyncSnapshot,
  state?: RoundState,
  journal?: Journal | null,
): Decision {
  const { hostMatch, guestMatch, revision } = snapshot;
  const previous = state?.progress;
  let checkpoint: RoundCheckpoint | null | undefined =
    journal?.resultCheckpoint;
  const retained = state?.retained;
  if (
    !checkpoint &&
    !previous &&
    retained?.hostPlayerId === snapshot.hostPlayerId
  ) {
    if (
      retained.guestPlayerId &&
      retained.guestPlayerId !== snapshot.guestPlayerId
    ) {
      if (!verifiesReplacementPair(snapshot, retained))
        return { kind: "stale" };
    } else checkpoint = retained;
  }
  const result =
    state?.replay?.inspect(snapshot) ?? inspectMatchResult(snapshot);
  const floor = Math.max(
    state?.observedRevision ?? -1,
    checkpoint?.revision ?? -1,
  );
  const recovery = journal?.isFinished
    ? "finish"
    : (state?.recovery ?? checkpoint?.recovery);
  const progress = {
    revision,
    hostMoves:
      hostMatch?.flatMovesString ??
      previous?.hostMoves ??
      checkpoint?.hostMoves ??
      "",
    guestMoves:
      guestMatch?.flatMovesString ??
      previous?.guestMoves ??
      checkpoint?.guestMoves ??
      "",
    final: result.phase === "completed" ? snapshot : null,
  };
  const actor =
    journal?.scope.playerId === snapshot.hostPlayerId ? hostMatch : guestMatch;
  const behind =
    revision < floor ||
    (previous && !preservesHistories(previous, progress)) ||
    (checkpoint && !preservesHistories(checkpoint, progress)) ||
    (journal &&
      (recovery || journal.hasPendingMoves || result.phase === "completed") &&
      !isMoveHistoryPrefix(
        journal.confirmedMoves,
        actor?.flatMovesString ?? "",
      )) ||
    (journal &&
      (checkpoint || result.phase === "completed") &&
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
        (checkpoint && checkpoint === retained) ||
        hostMatch?.flatMovesString ||
        guestMatch?.flatMovesString))
  )
    return { kind: "stale" };
  const rejected = journal?.rejectedBaseline;
  if (rejected) {
    if (!actor || result.phase !== "ongoing") return { kind: "stale" };
    const { gameModel } = result.game;
    if (rejected.variant === gameModel.variant) return { kind: "stale" };
    const correctOpening =
      rejected.variant &&
      !rejected.position.flatMovesString &&
      !actor.flatMovesString;
    if (!correctOpening && !coversMovePosition(actor, rejected.position))
      return { kind: "stale" };
    if (
      (rejected.invalid || correctOpening) &&
      !(
        state?.replay?.verifyPositions(snapshot) ??
        hasVerifiedMatchPositions(snapshot)
      )
    )
      return { kind: "stale" };
    if (rejected.variant)
      return {
        kind: "play",
        progress,
        game: result.game,
        correctedVariant: gameModel.variant,
      };
  }
  return {
    kind: "play",
    progress,
    game: result.phase === "ongoing" ? result.game : null,
  };
}
