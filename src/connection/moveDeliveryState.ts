import {
  BASELINE_CONFLICT,
  SNAPSHOT_BEHIND,
  MoveDeliveryError,
} from "./moveFailure.ts";
import {
  extendsHistory,
  coversMovePosition,
  type MoveDeliveryState,
} from "./moveJournal.ts";
import { initialMoves, rejectionOf, type MoveState } from "./moveState.ts";
import type { StorageWait } from "./moveStorage.ts";

type Admission =
  | { kind: "open"; incomplete: number }
  | { kind: "required"; error: MoveDeliveryError; exhausted: boolean };
export type Pause =
  | { kind: "snapshot"; error: MoveDeliveryError }
  | { kind: "retry"; error: Error };

export type DeliveryState = Readonly<{
  moves: MoveState;
  confirmationVersion: number;
  suspended: boolean;
  admission: Admission;
  storageWait: StorageWait | null;
  pause: Pause | null;
  windowStartedAt: number | null;
  retryAt: number;
  failures: number;
  lastAttemptCount: number;
}>;

export function initialDelivery(
  position: MoveDeliveryState,
  variant?: string,
): DeliveryState {
  return {
    moves: initialMoves(position, variant),
    confirmationVersion: 0,
    suspended: false,
    admission: { kind: "open", incomplete: 0 },
    storageWait: null,
    pause: null,
    windowStartedAt: null,
    retryAt: 0,
    failures: 0,
    lastAttemptCount: -1,
  };
}

export function waitingForResult({ moves }: DeliveryState) {
  return !!resultCheckpoint(moves)?.recovery;
}

export function needsPair(state: DeliveryState) {
  return (
    waitingForResult(state) ||
    (state.moves.pending.length > 0 && state.moves.requirement?.kind === "pair")
  );
}

export function needsVerification(state: DeliveryState) {
  return needsPair(state) || state.pause?.kind === "snapshot";
}

export function pauseError({ admission, moves, pause }: DeliveryState) {
  if (admission.kind === "required") return admission.error;
  if (moves.requirement?.kind === "conflict") return moves.requirement.error;
  return pause?.error;
}

export function resultCheckpoint(moves: MoveState) {
  return moves.pending.length || rejectionOf(moves) ? moves.checkpoint : null;
}

export function deliveryPhase(state: DeliveryState) {
  if (state.admission.kind === "required") return "readmission";
  const requirement = state.moves.requirement;
  if (requirement?.kind === "finished" || requirement?.kind === "conflict")
    return requirement.kind;
  if (waitingForResult(state)) return "result";
  if (needsPair(state)) return "pair";
  if (state.storageWait) return "storage";
  return state.pause?.kind ?? "ready";
}

export function canEnqueue(state: DeliveryState) {
  const phase = deliveryPhase(state);
  return phase === "ready" || phase === "retry";
}

export function checkMoveBaseline(
  state: DeliveryState,
  remote: MoveDeliveryState,
  readRevision?: number,
) {
  if (extendsHistory(state.moves.confirmed, remote)) {
    if (
      readRevision !== undefined &&
      state.confirmationVersion !== readRevision
    )
      return "stale";
    return new MoveDeliveryError(SNAPSHOT_BEHIND);
  }
  return coversMovePosition(remote, state.moves.confirmed)
    ? "accepted"
    : new MoveDeliveryError(BASELINE_CONFLICT);
}
