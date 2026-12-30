import { canonicalReceiptJson } from "./canonicalJson.ts";
import type {
  ExistingRematchApproval,
  MatchStateClaimTimerRequest,
  MatchStateMoveRequest,
  MatchStatePairRequest,
  MatchStateStartTimerRequest,
  MatchStateSurrenderRequest,
} from "./matchStateTypes.ts";
import type {
  MatchStateCreateWireRequest,
  MatchStateEventEffectsWireRequest,
} from "./matchStateWire.ts";

export type MatchWriterMutation =
  | { kind: "create"; request: MatchStateCreateWireRequest }
  | { kind: "prepare-rematch"; request: ExistingRematchApproval }
  | { kind: "move"; request: MatchStateMoveRequest }
  | { kind: "surrender"; request: MatchStateSurrenderRequest }
  | { kind: "recover-completion"; request: MatchStatePairRequest }
  | { kind: "start-timer"; request: MatchStateStartTimerRequest }
  | { kind: "claim-timer"; request: MatchStateClaimTimerRequest }
  | { kind: "event-effects"; request: MatchStateEventEffectsWireRequest }
  | { kind: "alarm"; request: { objectId: string; matchIds?: string[] } };

function invalid(): never {
  throw new TypeError("invalid-timer-handoff-record");
}

export function matchWriterJson(value: unknown): string {
  return canonicalReceiptJson(value, invalid);
}
