import { Game, resolveMatch } from "mons-rules";
import {
  resolveMatchOutcome,
  resolveSurrenderOrTimer,
} from "@mons/shared/match-protocol";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import type { LiveReplayPrefix } from "@mons/shared/match-replay";
import { matchTimersEqual } from "@mons/shared/timers";
import {
  getTrustedGameFromMatchPair,
  hasVerifiedMatchPositions,
} from "../game/historicalMatchModels.ts";
import type { Match, TrustedMatchPairGame } from "./connectionModels";

type MatchPair = Pick<MatchSyncSnapshot, "hostMatch" | "guestMatch">;

export function isCompletedMatchPair({
  hostMatch,
  guestMatch,
}: MatchPair): boolean {
  try {
    return !!resolveMatchOutcome(hostMatch, guestMatch, { Game, resolveMatch })
      .winner;
  } catch {
    return false;
  }
}

type LiveResult =
  | { phase: "completed"; game: TrustedMatchPairGame; scoreOnly: boolean }
  | { phase: "ongoing"; game: TrustedMatchPairGame }
  | { phase: "pending" | "unverified" | "unknown" };

export function inspectMatchResult(
  snapshot: MatchSyncSnapshot,
  prefix?: LiveReplayPrefix<Game>,
): LiveResult {
  const { hostMatch, guestMatch, guestPlayerId } = snapshot;
  if (!guestPlayerId) return { phase: "unknown" };
  const ending = resolveSurrenderOrTimer(hostMatch, guestMatch);
  let scored = false;
  const game = getTrustedGameFromMatchPair(
    snapshot,
    () => {
      scored = true;
    },
    prefix,
  );
  if (!hostMatch || !guestMatch) {
    if (ending?.winner) return { phase: "pending" };
    return { phase: ending || scored ? "unverified" : "unknown" };
  }
  if (!ending && !scored)
    return game ? { phase: "ongoing", game } : { phase: "unknown" };
  if (
    game &&
    (ending?.winner ||
      (game.gameModel.winner && isCompletedMatchPair(snapshot)))
  )
    return { phase: "completed", game, scoreOnly: !ending };
  return { phase: ending ? "pending" : "unverified" };
}

function sameRecord(a: Match | null, b: Match | null) {
  return (
    a === b ||
    (!!a &&
      !!b &&
      a.flatMovesString === b.flatMovesString &&
      a.fen === b.fen &&
      a.color === b.color &&
      a.gameVariant === b.gameVariant &&
      a.status === b.status &&
      matchTimersEqual(a.timer, b.timer))
  );
}

export function sameReplayPair(a: MatchSyncSnapshot, b: MatchSyncSnapshot) {
  return (
    a.inviteId === b.inviteId &&
    a.matchId === b.matchId &&
    a.hostPlayerId === b.hostPlayerId &&
    a.guestPlayerId === b.guestPlayerId &&
    sameRecord(a.hostMatch, b.hostMatch) &&
    sameRecord(a.guestMatch, b.guestMatch)
  );
}

export class RoundReplay {
  private last?: {
    snapshot: MatchSyncSnapshot;
    result: LiveResult;
    verifiedPositions?: boolean;
    missingUndoTurn?: number;
  };

  verifyPositions(snapshot: MatchSyncSnapshot): boolean {
    const last = this.last;
    if (!last || !sameReplayPair(last.snapshot, snapshot))
      return hasVerifiedMatchPositions(snapshot);
    return (last.verifiedPositions ??= hasVerifiedMatchPositions(snapshot));
  }

  inspect(snapshot: MatchSyncSnapshot): LiveResult {
    const { hostMatch, guestMatch } = snapshot;
    if (!hostMatch || !guestMatch) return inspectMatchResult(snapshot);
    const previous = this.last;
    if (previous && sameReplayPair(previous.snapshot, snapshot))
      return previous.result;
    const prefix =
      previous?.result.phase === "ongoing" &&
      previous.snapshot.inviteId === snapshot.inviteId
        ? {
            snapshot: previous.snapshot,
            game: previous.result.game,
            needsUndoHistory: (game: Game, input: string) =>
              previous.missingUndoTurn === game.turnNumber &&
              game.preview([{ kind: "takeback" }]).inputFen === input,
          }
        : undefined;
    delete this.last;
    const result = inspectMatchResult(snapshot, prefix);
    this.last = {
      snapshot: {
        ...snapshot,
        hostMatch: { ...hostMatch, timer: { ...hostMatch.timer } },
        guestMatch: { ...guestMatch, timer: { ...guestMatch.timer } },
      },
      result,
    };
    if (
      "game" in result &&
      previous?.missingUndoTurn === result.game.gameModel.turnNumber &&
      prefix?.game.gameModel === result.game.gameModel
    )
      this.last.missingUndoTurn = previous.missingUndoTurn;
    return result;
  }

  take(snapshot: MatchSyncSnapshot) {
    const current = this.last;
    if (!current || !sameReplayPair(current.snapshot, snapshot))
      return getTrustedGameFromMatchPair(snapshot);
    if (!("game" in current.result)) return null;
    const { game } = current.result;
    if (!game.gameModel.historyVerified)
      return getTrustedGameFromMatchPair(snapshot);
    // Board input mutates its game. Retain only an independent position.
    const gameModel = Game.fromFen(game.gameModel.toFen());
    if (gameModel) {
      if (game.gameModel.canTakeback(game.gameModel.activeColor))
        current.missingUndoTurn = gameModel.turnNumber;
      current.result = { ...current.result, game: { ...game, gameModel } };
    } else delete this.last;
    return game;
  }
}
