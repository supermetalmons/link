import { createHash } from "node:crypto";
import {
  countMoveHistory,
  isMoveHistoryPrefix,
  type MoveInput,
} from "@mons/shared/game-sessions";
import {
  isMatchFenWithinLimit,
  isMatchHistoryWithinLimits,
} from "@mons/shared/match-protocol";
import { AuthApiFailure } from "./authErrors.ts";
import {
  readCommittedTimerClaim,
  type RetainedTimerClaim,
} from "./matchClaimCodec.ts";
import {
  canonicalMatchDocumentJson,
  normalizeNewMatchDocument,
  readMoveMatch,
  writeMovedMatch,
  type MatchDocument,
} from "./matchRecordCodec.ts";

export const normalizeCreatedMatchState = normalizeNewMatchDocument;

function digest(value: string): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("base64url");
}

function resolveMove(input: MoveInput, history: string, currentFen: string) {
  if (!("v" in input)) {
    const { previousFlatMovesString: prefix, previousStates } = input;
    const checkpoint =
      previousStates?.[countMoveHistory(history) - countMoveHistory(prefix)];
    return {
      ...input,
      matchesBase: previousStates
        ? isMoveHistoryPrefix(prefix, history) && checkpoint?.fen === currentFen
        : history === prefix,
    };
  }
  const { base, proof, actions, gameVariant } = input;
  const count = countMoveHistory(history);
  const prefix =
    base === count ? history : history.split("-").slice(0, base).join("-");
  const [historyDigest, fenDigest] = proof.split(".");
  if (base > count || digest(prefix) !== historyDigest)
    throw new AuthApiFailure(409, "aborted", "move-chain-conflict");
  const suffix = actions.map(([move]) => move).join("-");
  const flatMovesString = prefix ? prefix + "-" + suffix : suffix;
  if (!isMatchHistoryWithinLimits(flatMovesString))
    throw new AuthApiFailure(400, "invalid-argument", "invalid-request");
  return {
    flatMovesString,
    fen: actions[actions.length - 1]![1],
    matchesBase:
      base === count
        ? digest(currentFen) === fenDigest
        : actions[count - base - 1]?.[1] === currentFen,
    ...(gameVariant && { gameVariant }),
  };
}

export function decideMatchStateMove(
  value: unknown,
  input: MoveInput,
): {
  outcome: "applied" | "already-applied" | "superseded";
  value: MatchDocument;
} {
  const match = readMoveMatch(value);
  if (match.kind === "missing") {
    throw new AuthApiFailure(404, "not-found", "match-not-found");
  }
  if (match.kind === "invalid") {
    throw new AuthApiFailure(409, "failed-precondition", "match-invalid");
  }
  const history = match.flatMovesString;
  const checkpointed = "v" in input || !!input.previousStates;
  if (
    checkpointed &&
    (!isMatchFenWithinLimit(match.fen) || !isMatchHistoryWithinLimits(history))
  ) {
    throw new AuthApiFailure(409, "failed-precondition", "match-invalid");
  }
  const request = resolveMove(input, history, match.fen);
  if (history === request.flatMovesString && match.fen === request.fen) {
    return { outcome: "already-applied", value: match.document };
  }
  if (
    checkpointed &&
    history !== request.flatMovesString &&
    isMoveHistoryPrefix(request.flatMovesString, history)
  ) {
    return { outcome: "superseded", value: match.document };
  }
  if (
    !request.matchesBase ||
    history === request.flatMovesString ||
    !isMoveHistoryPrefix(history, request.flatMovesString)
  ) {
    throw new AuthApiFailure(409, "aborted", "move-chain-conflict");
  }
  return {
    outcome: "applied",
    value: writeMovedMatch(match.document, request),
  };
}

export function isCommittedMatchStateClaim(
  claim: RetainedTimerClaim,
  inviteId: string,
): boolean {
  return readCommittedTimerClaim(claim, inviteId) !== null;
}

export const canonicalMatchStateJson = canonicalMatchDocumentJson;
