import { AuthApiFailure } from "./authErrors.ts";

export type ReviewReason =
  | "unscorable"
  | "rating-blocked"
  | "rating-identity-conflict"
  | "invalid-rating-match"
  | "unregistered-match"
  | "wager-blocked"
  | "wager-reservation-lineage-invalid"
  | "wager-settlement-conflict"
  | "wager-settlement-uncertain"
  | "state-conflict";

export class CompletionReviewRequired extends AuthApiFailure {
  readonly reason: ReviewReason;

  constructor(reason: ReviewReason, message: string = reason) {
    super(409, "failed-precondition", message);
    this.reason = reason;
  }
}
