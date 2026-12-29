import { Color } from "mons-rules";

export type RoundOutcome = {
  readonly reason: "score" | "timer" | "resignation";
  readonly winner: Color;
};

type Ending = {
  readonly outcome: RoundOutcome;
  readonly animateWager: boolean;
};

export type RoundResult =
  | { readonly kind: "playing" }
  | {
      readonly kind: "verifying";
      readonly previous: Ending | null;
      readonly stalled: boolean;
    }
  | { readonly kind: "timerDeferred"; readonly confirmed: boolean }
  | ({ readonly kind: "provisional" | "finished" } & Ending);

type ResultEvent =
  | { type: "verify" }
  | { type: "stalled"; value: boolean }
  | { type: "confirm" }
  | { type: "deferTimer" }
  | { type: "consumeAnimation" }
  | {
      type: "finish";
      local: boolean;
      outcome: RoundOutcome;
      animateWager: boolean;
    }
  | {
      type: "restore";
      outcome: RoundOutcome | null;
      samePosition: boolean;
      awaitingResult: boolean;
    };

export function resignationOutcome(loser: Color): RoundOutcome {
  return {
    reason: "resignation",
    winner: loser === Color.White ? Color.Black : Color.White,
  };
}

export function previousEnding(result: RoundResult): Ending | null {
  switch (result.kind) {
    case "playing":
    case "timerDeferred":
      return null;
    case "verifying":
      return result.previous;
    default:
      return result;
  }
}

export function reduceRoundResult(
  result: RoundResult,
  event: ResultEvent,
): RoundResult {
  switch (event.type) {
    case "verify":
      return result.kind === "verifying"
        ? result
        : {
            kind: "verifying",
            previous: previousEnding(result),
            stalled: false,
          };
    case "stalled":
      return result.kind === "verifying"
        ? { ...result, stalled: event.value }
        : result;
    case "finish": {
      const { outcome, animateWager } = event;
      const confirmed =
        event.local ||
        (result.kind === "timerDeferred" &&
          result.confirmed &&
          outcome.reason === "timer");
      return {
        kind: confirmed ? "finished" : "provisional",
        outcome,
        animateWager,
      };
    }
    case "deferTimer":
      if (result.kind === "timerDeferred") return result;
      if ("outcome" in result && result.outcome.reason !== "resignation")
        return result;
      return { kind: "timerDeferred", confirmed: false };
    case "confirm":
      if (result.kind === "timerDeferred")
        return { ...result, confirmed: true };
      if (result.kind === "provisional") return { ...result, kind: "finished" };
      return result;
    case "consumeAnimation":
      if (result.kind === "verifying" && result.previous?.animateWager)
        return {
          ...result,
          previous: { ...result.previous, animateWager: false },
        };
      return "animateWager" in result && result.animateWager
        ? { ...result, animateWager: false }
        : result;
    case "restore": {
      const { outcome, samePosition } = event;
      if (!outcome)
        return event.awaitingResult
          ? {
              kind: "verifying",
              previous: null,
              stalled: result.kind === "verifying" && result.stalled,
            }
          : { kind: "playing" };
      const previous = previousEnding(result);
      return {
        kind: "provisional",
        outcome,
        animateWager:
          samePosition &&
          !!previous?.animateWager &&
          previous.outcome.reason === outcome.reason &&
          previous.outcome.winner === outcome.winner,
      };
    }
  }
}
