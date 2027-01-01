import { Game } from "mons-rules";
import { gameModelFromFen } from "./gameVariants.ts";
import {
  extendsRound,
  roundHeadColor,
  roundInputs,
} from "@mons/shared/round-sync";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import type { TrustedMatchPairGame } from "../connection/connectionModels";

export type VerifiedPrefix = {
  snapshot: MatchSyncSnapshot;
  game: TrustedMatchPairGame;
  needsUndoHistory: (game: Game, input: string) => boolean;
};

function canResume(previous: MatchSyncSnapshot, next: MatchSyncSnapshot) {
  return (
    previous.inviteId === next.inviteId &&
    previous.matchId === next.matchId &&
    previous.hostPlayerId === next.hostPlayerId &&
    previous.guestPlayerId === next.guestPlayerId &&
    previous.hostMatch?.color === next.hostMatch?.color &&
    previous.guestMatch?.color === next.guestMatch?.color &&
    previous.ordered &&
    !previous.ordered.result &&
    next.ordered &&
    extendsRound(next.ordered.actions, previous.ordered.actions)
  );
}

export function replayOrderedRound(
  snapshot: MatchSyncSnapshot,
  onScore?: () => void,
  prefix?: VerifiedPrefix,
): TrustedMatchPairGame | null {
  const { hostMatch: host, guestMatch: guest, ordered } = snapshot;
  if (!host || !guest || !ordered) return null;
  const last = roundHeadColor(ordered);
  const head = host.color === last ? host : guest;
  const prior = head === host ? guest : host;
  const resume =
    prefix && canResume(prefix.snapshot, snapshot) ? prefix : undefined;
  const previous = resume?.snapshot;
  const variant = gameModelFromFen(head.fen)?.variant;
  if (!variant) return null;
  if (resume && resume.game.gameModel.variant !== variant)
    return replayOrderedRound(snapshot, onScore);
  const game = resume?.game.gameModel ?? new Game({ variant });
  const start = resume?.snapshot.ordered?.actions.length ?? 0;
  const counts = {
    white: resume?.game.whiteMovesCount ?? 0,
    black: resume?.game.blackMovesCount ?? 0,
  };
  let priorSeen =
    prior.fen === previous?.hostMatch?.fen ||
    prior.fen === previous?.guestMatch?.fen ||
    prior.fen === game.toFen();
  const checkpointTurn = priorSeen
    ? null
    : gameModelFromFen(prior.fen)?.turnNumber;
  if (checkpointTurn === undefined) return null;
  for (const { input, endsTurn } of roundInputs(ordered.actions, start)) {
    if (game.winner !== undefined) return null;
    const actor = game.activeColor;
    const step = game.playFen(input);
    if (step.kind !== "complete") {
      if (resume?.needsUndoHistory(game, input))
        return replayOrderedRound(snapshot, onScore);
      return null;
    }
    const won = game.winner !== undefined;
    if (won) onScore?.();
    if (
      step.inputFen !== input ||
      endsTurn !== (!won && game.activeColor !== actor)
    )
      return null;
    counts[actor]++;
    if (
      !priorSeen &&
      game.turnNumber === checkpointTurn &&
      game.toFen() === prior.fen
    )
      priorSeen = true;
  }
  if (!priorSeen && resume) return replayOrderedRound(snapshot, onScore);
  if (
    !priorSeen ||
    game.toFen() !== head.fen ||
    counts.white + counts.black !== ordered.count
  )
    return null;
  const result = ordered.result;
  if (
    result?.reason === "score"
      ? game.winner !== result.winner
      : game.winner !== undefined
  )
    return null;
  return {
    gameModel: game,
    whiteMovesCount: counts.white,
    blackMovesCount: counts.black,
  };
}
