import { createHash } from "node:crypto";
import { Game } from "mons-rules/rules";
import {
  countMoveHistory,
  MAX_MATCH_MOVE_PREVIOUS_STATES,
  isMoveHistoryPrefix,
  type MoveInput,
} from "@mons/shared/game-sessions";
import { MAX_MATCH_HISTORY_BYTES } from "@mons/shared/match-protocol";
import { AuthApiFailure } from "./authErrors.ts";
import {
  readCommittedTimerClaim,
  type RetainedTimerClaim,
} from "./matchClaimCodec.ts";
import {
  canonicalMatchDocumentJson,
  normalizeNewMatchDocument,
  type MatchDocument,
} from "./matchRecordCodec.ts";

export const normalizeCreatedMatchState = normalizeNewMatchDocument;

function digest(value: string): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("base64url");
}

export type ProposedAction = readonly [input: string, fen: string | undefined];

type MovePlan =
  | { outcome: "already-applied" | "superseded"; value: MatchDocument }
  | { outcome: "append"; actions: readonly ProposedAction[] };

function conflict(): never {
  throw new AuthApiFailure(409, "aborted", "move-chain-conflict");
}

function variantConflict(): never {
  throw new AuthApiFailure(
    409,
    "failed-precondition",
    "match-state-game-variant-conflict",
  );
}

function checkOpeningVariant(
  match: MatchDocument,
  input: MoveInput,
  claimedFen: string,
) {
  if (input.gameVariant !== match.gameVariant) return;
  // Legacy records can label a different starting board as Classic.
  const actual = Game.fromFen(match.fen)?.variant;
  if (
    actual &&
    actual !== input.gameVariant &&
    Game.fromFen(claimedFen)?.variant === input.gameVariant
  )
    variantConflict();
}

export function planMatchMove(
  match: MatchDocument | null | undefined,
  input: MoveInput,
  knownCount?: number,
): MovePlan {
  if (!match) throw new AuthApiFailure(404, "not-found", "match-not-found");
  if (
    input.gameVariant !== undefined &&
    input.gameVariant !== match.gameVariant &&
    Game.fromFen(match.fen)?.variant !== input.gameVariant
  )
    variantConflict();

  const history = match.flatMovesString;
  const count = knownCount ?? countMoveHistory(history);
  if ("v" in input) {
    const { base, proof, actions } = input;
    if (base > count) conflict();
    let end = history.length;
    if (base === 0) end = 0;
    else {
      for (let i = count; i > base; i--)
        end = history.lastIndexOf("-", end - 1);
    }
    const prefix = history.slice(0, end);
    const [historyDigest, fenDigest] = proof.split(".");
    if (digest(prefix) !== historyDigest) conflict();
    const overlap = count - base;
    if (overlap === 0) {
      if (digest(match.fen) !== fenDigest) {
        if (!history) checkOpeningVariant(match, input, actions[0]![1]);
        conflict();
      }
    } else {
      const supplied = actions
        .slice(0, overlap)
        .map(([move]) => move)
        .join("-");
      const committed = history.slice(prefix ? prefix.length + 1 : 0);
      if (!isMoveHistoryPrefix(supplied, committed)) conflict();
      if (overlap > actions.length)
        return { outcome: "superseded", value: match };
      if (actions[overlap - 1]![1] !== match.fen) conflict();
      if (overlap === actions.length)
        return { outcome: "already-applied", value: match };
    }
    const suffix = overlap ? actions.slice(overlap) : actions;
    let length = history.length;
    for (const [move] of suffix) length += move.length + (length ? 1 : 0);
    // Both persisted moves and accepted input FENs use the rules engine's ASCII encoding.
    if (length > MAX_MATCH_HISTORY_BYTES)
      throw new AuthApiFailure(400, "invalid-argument", "invalid-request");
    return { outcome: "append", actions: suffix };
  }

  const {
    flatMovesString: target,
    previousFlatMovesString: prefix,
    previousStates,
  } = input;
  if (history === target && match.fen === input.fen)
    return { outcome: "already-applied", value: match };
  if (
    previousStates &&
    history !== target &&
    isMoveHistoryPrefix(target, history)
  )
    return { outcome: "superseded", value: match };
  if (history === target || !isMoveHistoryPrefix(history, target)) conflict();
  const offset = count - countMoveHistory(prefix);
  if (
    previousStates ? !isMoveHistoryPrefix(prefix, history) : history !== prefix
  )
    conflict();
  const checkpoint = previousStates?.[offset]?.fen;
  if (!history && checkpoint !== match.fen)
    checkOpeningVariant(match, input, checkpoint ?? input.fen);
  if (previousStates && checkpoint !== match.fen) conflict();
  const suffix = target.slice(history ? history.length + 1 : 0).split("-");
  if (previousStates && suffix.length > MAX_MATCH_MOVE_PREVIOUS_STATES)
    throw new AuthApiFailure(400, "invalid-argument", "invalid-request");
  return {
    outcome: "append",
    actions: suffix.map((move, i) => [
      move,
      i === suffix.length - 1
        ? input.fen
        : previousStates?.[offset + i + 1]?.fen,
    ]),
  };
}

export function isCommittedMatchStateClaim(
  claim: RetainedTimerClaim,
  inviteId: string,
): boolean {
  return readCommittedTimerClaim(claim, inviteId) !== null;
}

export const canonicalMatchStateJson = canonicalMatchDocumentJson;
