import { Game, resolveMatch } from "mons-rules";
import {
  resolveMatchOutcome,
  resolveSurrenderOrTimer,
} from "@mons/shared/match-protocol";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import {
  replayOrderedRound,
  type VerifiedPrefix,
} from "../game/orderedReplay.ts";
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
  prefix?: VerifiedPrefix,
): LiveResult {
  const { hostMatch, guestMatch, guestPlayerId } = snapshot;
  if (!guestPlayerId) return { phase: "unknown" };
  let scored = false;
  const onScore = () => {
    scored = true;
  };
  if (snapshot.ordered) {
    const game = replayOrderedRound(snapshot, onScore, prefix);
    const { result } = snapshot.ordered;
    if (!game) {
      if (result && result.reason !== "score") return { phase: "pending" };
      return { phase: result || scored ? "unverified" : "unknown" };
    }
    return result
      ? { phase: "completed", game, scoreOnly: result.reason === "score" }
      : { phase: "ongoing", game };
  }
  const ending = resolveSurrenderOrTimer(hostMatch, guestMatch);
  const game = getTrustedGameFromMatchPair(snapshot, onScore, prefix);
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

export function sameReplayRecord(a: Match | null, b: Match | null) {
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

function sameReplayRecords(a: MatchSyncSnapshot, b: MatchSyncSnapshot) {
  return (
    a.inviteId === b.inviteId &&
    a.matchId === b.matchId &&
    a.hostPlayerId === b.hostPlayerId &&
    a.guestPlayerId === b.guestPlayerId &&
    sameReplayRecord(a.hostMatch, b.hostMatch) &&
    sameReplayRecord(a.guestMatch, b.guestMatch)
  );
}

export function sameReplayPair(a: MatchSyncSnapshot, b: MatchSyncSnapshot) {
  return (
    a.ordered?.actions === b.ordered?.actions &&
    a.ordered?.result?.winner === b.ordered?.result?.winner &&
    a.ordered?.result?.reason === b.ordered?.result?.reason &&
    sameReplayRecords(a, b)
  );
}

export class RoundReplay {
  private last?: {
    snapshot: MatchSyncSnapshot;
    result: LiveResult;
    verifiedPositions?: boolean;
    missingUndoTurn?: number;
  };

  confirmsUnsealed(pair: MatchSyncSnapshot, proof: MatchSyncSnapshot): boolean {
    return (
      pair.revision === proof.revision &&
      !pair.ordered?.result &&
      !proof.ordered?.result &&
      (!pair.ordered ||
        !proof.ordered ||
        pair.ordered.actions === proof.ordered.actions) &&
      sameReplayRecords(pair, proof) &&
      this.inspect(pair.ordered ? pair : proof).phase === "ongoing"
    );
  }

  verifyPositions(snapshot: MatchSyncSnapshot): boolean {
    const last = this.last;
    if (!last || !sameReplayPair(last.snapshot, snapshot))
      return hasVerifiedMatchPositions(snapshot);
    if (snapshot.ordered) return "game" in last.result;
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
    const cached =
      current && sameReplayPair(current.snapshot, snapshot)
        ? current.result
        : undefined;
    if (cached && !("game" in cached)) return null;
    if (!current || !cached?.game.gameModel.historyVerified) {
      const replay = inspectMatchResult(snapshot);
      return "game" in replay ? replay.game : null;
    }
    const { game } = cached;
    // Board input mutates its game. Retain only an independent position.
    const gameModel = Game.fromFen(game.gameModel.toFen());
    if (gameModel) {
      if (game.gameModel.canTakeback(game.gameModel.activeColor))
        current.missingUndoTurn = gameModel.turnNumber;
      current.result = { ...cached, game: { ...game, gameModel } };
    } else delete this.last;
    return game;
  }
}
