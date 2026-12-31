export const INVITE_NOT_FOUND = "invite-not-found";
export const MOVE_CONFLICT = "move-delivery-conflict";
export const MOVE_FINISHED = "match-move-finished";
export const MOVE_AUTH_CHANGED = "move-authentication-changed";
export const SNAPSHOT_UNAVAILABLE = "move-snapshot-unavailable";
export const BASELINE_CONFLICT = "move-delivery-baseline-conflict";
export const SNAPSHOT_BEHIND = "move-delivery-snapshot-behind";
export const MOVE_BLOCKED = "match-move-blocked";
export const DELIVERY_UNAVAILABLE = "move-delivery-unavailable";

export type AdmissionFailure =
  typeof INVITE_NOT_FOUND | typeof SNAPSHOT_UNAVAILABLE;
type DeliveryCode =
  | AdmissionFailure
  | typeof MOVE_CONFLICT
  | typeof MOVE_FINISHED
  | typeof MOVE_AUTH_CHANGED
  | typeof BASELINE_CONFLICT
  | typeof SNAPSHOT_BEHIND
  | typeof MOVE_BLOCKED
  | typeof DELIVERY_UNAVAILABLE
  | "invalid-stored-moves"
  | "invalid-stored-move-result"
  | "invalid-move-output"
  | "request-aborted";

export class MoveDeliveryError extends Error {
  readonly code: DeliveryCode;

  constructor(code: DeliveryCode) {
    super(code);
    this.name = "MoveDeliveryError";
    this.code = code;
  }
}

export function requiresMoveSnapshot(
  error: unknown,
): error is MoveDeliveryError & {
  code: typeof SNAPSHOT_BEHIND | typeof BASELINE_CONFLICT;
} {
  return (
    error instanceof MoveDeliveryError &&
    (error.code === SNAPSHOT_BEHIND || error.code === BASELINE_CONFLICT)
  );
}

export function isMoveFinished(error: unknown): boolean {
  return error instanceof MoveDeliveryError
    ? error.code === MOVE_FINISHED
    : error instanceof Error && error.message === MOVE_FINISHED;
}

export type MoveRejection = "move" | "variant" | "invalid";
export type MoveOutcome = MoveRejection | "finished";

export type PairReadFailure =
  | { kind: "retry"; retryAfterMs: number | undefined }
  | { kind: "missing" }
  | { kind: "unavailable" };

export type SubmissionFailure =
  | { kind: "outcome"; outcome: MoveOutcome; error: Error }
  | { kind: "unpaired" }
  | { kind: "authenticationChanged" }
  | { kind: "chainConflict" }
  | { kind: "terminal"; error: Error }
  | { kind: "transient" };

// Both socket replies and HTTP errors carry the specific reason in message.
export function classifySubmissionFailure(cause: unknown): SubmissionFailure {
  const error = cause instanceof Error ? cause : new Error(String(cause));
  const code =
    cause && typeof cause === "object" && "code" in cause
      ? cause.code
      : undefined;
  if (isMoveFinished(error))
    return { kind: "outcome", outcome: "finished", error };
  if (error.message === "authentication-changed")
    return { kind: "authenticationChanged" };
  if (error.message === "move-chain-conflict") return { kind: "chainConflict" };
  if (error.message === MOVE_BLOCKED) return { kind: "transient" };
  if (code === "failed-precondition") {
    switch (error.message) {
      case "match-move-unpaired":
        return { kind: "unpaired" };
      case "match-state-game-variant-conflict":
        return { kind: "outcome", outcome: "variant", error };
      case "match-invalid":
        return { kind: "outcome", outcome: "invalid", error };
      case "match-move-illegal":
      case "match-move-unapproved":
      case "match-state-ambiguous-pair":
      case "match-state-revision-changed":
        return { kind: "outcome", outcome: "move", error };
    }
  }
  if (code === "invalid-argument" && error.message === "invalid-request")
    return { kind: "outcome", outcome: "move", error };
  switch (code) {
    case "invalid-argument":
    case "permission-denied":
    case "not-found":
    case "unauthenticated":
    case "failed-precondition":
      return { kind: "terminal", error };
    default:
      return { kind: "transient" };
  }
}
