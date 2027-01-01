import { MOVE_CONFLICT, MoveDeliveryError } from "./moveFailure.ts";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import {
  appendHistory,
  coversMovePosition,
  includeConfirmed,
  pendingCountAt,
  positionAfter,
  positionOf,
  sameState,
  validState,
  type MoveDeliveryState,
  type PendingMove,
  type ResultCheckpoint,
  type RoundRecovery,
  type StoredMoves,
} from "./moveJournal.ts";
import {
  preservesHistories,
  strongestRecovery,
  type InMemoryJournal,
} from "./roundReconciliation.ts";

type Position = Readonly<MoveDeliveryState>;
type Rejection = NonNullable<StoredMoves["rejected"]>;
type Requirement =
  | { kind: "pair"; held?: { stored: StoredMoves; reason: Rejection } }
  | { kind: "conflict"; error: Error; reason: Rejection | undefined }
  | { kind: "finished"; legacy: boolean };

export type MoveState = Readonly<{
  confirmed: Position;
  latest: Position;
  pending: PendingMove[];
  variant: string | undefined;
  checkpoint: ResultCheckpoint | null;
  requirement: Requirement | null;
}>;

export function rejectionOf({ requirement }: MoveState) {
  return requirement?.kind === "conflict" ? requirement.reason : undefined;
}

export function keepJournal(moves: MoveState) {
  return (
    !!moves.pending.length ||
    moves.requirement?.kind === "finished" ||
    !!rejectionOf(moves)
  );
}

export function initialMoves(
  position: Position,
  variant?: string,
  checkpoint: ResultCheckpoint | null = null,
  requirement: Requirement | null = null,
): MoveState {
  const confirmed = positionOf(position);
  return {
    confirmed,
    latest: confirmed,
    pending: [],
    variant,
    checkpoint,
    requirement,
  };
}

export type VerifiedProgress = Pick<
  ResultCheckpoint,
  "hostMoves" | "guestMoves"
> & { final?: MatchSyncSnapshot | null; correctedVariant?: string };
export type MoveEvent =
  | { type: "queue"; move: PendingMove }
  | { type: "ack"; position: Position }
  | {
      type: "replace";
      position: Position;
      variant: string | undefined;
      resetPair?: boolean;
    }
  | { type: "finish"; position?: Position; undelivered: boolean }
  | { type: "reject"; error: Error; reason?: Rejection }
  | { type: "verify"; stored?: StoredMoves }
  | { type: "deferAck"; playerId: string; moves: string }
  | {
      type: "progress";
      snapshot: MatchSyncSnapshot;
      progress?: VerifiedProgress | "stale";
      recovery?: never;
    }
  | {
      type: "waitForResult";
      snapshot: MatchSyncSnapshot;
      progress?: never;
      recovery: RoundRecovery;
    }
  | {
      type: "restore";
      plan: InMemoryJournal;
      stored: StoredMoves;
      initial: boolean;
    };

export type InternalMoveEvent = Exclude<MoveEvent, { type: "queue" | "ack" }>;

export function reduceMoves(
  state: MoveState,
  event: InternalMoveEvent,
): MoveState;
export function reduceMoves(
  state: MoveState,
  event: MoveEvent,
): MoveState | MoveDeliveryError;
export function reduceMoves(
  state: MoveState,
  event: MoveEvent,
): MoveState | MoveDeliveryError {
  const { confirmed, pending, requirement, checkpoint } = state;
  switch (event.type) {
    case "queue": {
      const { moveFen, fen } = event.move;
      const latest = {
        fen,
        flatMovesString: appendHistory(state.latest.flatMovesString, moveFen),
      };
      if (!moveFen || moveFen.includes("-") || !validState(latest))
        return new MoveDeliveryError("invalid-move-output");
      return { ...state, latest, pending: [...pending, event.move] };
    }
    case "ack": {
      if (coversMovePosition(confirmed, event.position)) return state;
      if (sameState(state.latest, event.position))
        return initialMoves(state.latest, state.variant, checkpoint);
      const count = pendingCountAt(state, event.position);
      if (!count) return new MoveDeliveryError(MOVE_CONFLICT);
      return {
        ...state,
        confirmed: positionOf(event.position),
        pending: pending.slice(count),
      };
    }
    case "replace":
      return initialMoves(
        event.position,
        event.variant ?? state.variant,
        event.resetPair ? null : checkpoint,
      );
    case "finish":
      return initialMoves(
        event.position ?? confirmed,
        state.variant,
        checkpoint && { ...checkpoint, recovery: "finish" },
        event.undelivered || requirement?.kind === "finished"
          ? { kind: "finished", legacy: false }
          : null,
      );
    case "reject": {
      const { reason, error } = event;
      const conflict = { kind: "conflict" as const, error, reason };
      return reason
        ? initialMoves(confirmed, state.variant, checkpoint, conflict)
        : { ...state, requirement: conflict };
    }
    case "deferAck":
      if (!checkpoint || !pending.length) return state;
      return {
        ...state,
        checkpoint: includeConfirmed(checkpoint, event.playerId, event.moves),
        requirement: requirement ?? { kind: "pair" },
      };
    case "verify": {
      if (
        !pending.length ||
        (requirement && (requirement.kind !== "pair" || requirement.held))
      )
        return state;
      const held = event.stored && {
        stored: event.stored,
        reason: "invalid" as const,
      };
      return { ...state, requirement: { kind: "pair", ...(held && { held }) } };
    }
    case "waitForResult":
    case "progress": {
      const { hostPlayerId, guestPlayerId } = event.snapshot;
      if (!guestPlayerId) return state;
      const { progress } = event;
      const stale = progress === "stale";
      let verified = progress && !stale ? progress : undefined;
      if (
        verified &&
        checkpoint &&
        (pending.length || requirement) &&
        !preservesHistories(checkpoint, verified)
      )
        verified = undefined;
      const revision =
        stale || event.recovery
          ? Math.max(event.snapshot.revision, checkpoint?.revision ?? 0)
          : event.snapshot.revision;
      let recovery = checkpoint?.recovery ?? null;
      if (verified) recovery = verified.final ? "finish" : null;
      else if (event.recovery)
        recovery = strongestRecovery(recovery, event.recovery);
      const waiting = stale && pending.length && !requirement;
      if (
        !verified &&
        !waiting &&
        checkpoint?.revision === revision &&
        checkpoint.recovery === recovery
      )
        return state;
      return {
        ...state,
        variant: verified?.correctedVariant ?? state.variant,
        requirement: waiting
          ? { kind: "pair" }
          : verified && requirement?.kind === "pair"
            ? null
            : requirement,
        checkpoint: {
          hostPlayerId,
          guestPlayerId,
          revision,
          recovery,
          hostMoves: verified?.hostMoves ?? checkpoint?.hostMoves ?? "",
          guestMoves: verified?.guestMoves ?? checkpoint?.guestMoves ?? "",
        },
      };
    }
    case "restore": {
      const { plan, stored, initial } = event;
      const { confirmed, pending, checkpoint, rejected, finished } = plan;
      const variant =
        initial || stored.rejected === "variant"
          ? (stored.gameVariant ?? state.variant)
          : state.variant;
      let next: Requirement | null = null;
      if (finished) next = { kind: "finished", legacy: !checkpoint };
      else if (rejected)
        next = pending.length
          ? { kind: "pair", held: { stored, reason: rejected } }
          : {
              kind: "conflict",
              reason: rejected,
              error: new MoveDeliveryError(MOVE_CONFLICT),
            };
      return {
        confirmed,
        pending,
        latest: positionAfter(confirmed, pending),
        variant,
        checkpoint,
        requirement: next,
      };
    }
  }
}
