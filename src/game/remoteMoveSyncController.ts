import {
  unseenRoundInputs,
  type OrderedHistory,
} from "@mons/shared/round-sync";
import { isMoveHistoryPrefix } from "@mons/shared/game-sessions";
import { replayMoves } from "@mons/shared/match-replay";
import type * as MonsRules from "mons-rules";
import type { CompletedMove } from "./moveEffects";
import type { Match } from "../connection/connectionModels";
import {
  movesArrayForHistoryVerification,
  normalizePersistedMoveHistory,
} from "./historicalMatchModels";

interface RemoteMoveSyncDependencies {
  getGame: () => MonsRules.Game;
  getActiveMatchId: () => string | null;
  createSessionGuard: () => () => boolean;
  isGameOver: () => boolean;
  onReplayOutput: (output: CompletedMove) => void;
}

type RemoteMoveHistory = {
  match: Match;
  moves: readonly string[];
};

export const createRemoteMoveSyncController = (
  deps: RemoteMoveSyncDependencies,
) => {
  const histories = new Map<MonsRules.Color, RemoteMoveHistory>();
  let historiesMatchId: string | null = null;
  let counts: Partial<Record<MonsRules.Color, number>> = {};
  let currentGameModelMatchId: string | null = null;
  let verification: Partial<Record<MonsRules.Color, string>> = {};

  const clearHistories = (): void => {
    histories.clear();
    historiesMatchId = null;
  };

  const resetProgress = (): void => {
    counts = {};
    currentGameModelMatchId = null;
    verification = {};
  };

  const getProcessedCount = (color: MonsRules.Color) => counts[color] ?? 0;

  const setProcessedCount = (color: MonsRules.Color, count: number) => {
    counts[color] = count;
  };

  const recordProcessedMove = (color: MonsRules.Color) =>
    setProcessedCount(color, getProcessedCount(color) + 1);

  const setProcessedCounts = (white: number, black: number) => {
    counts = { white, black };
  };

  const hasInitializedBothSides = () =>
    counts.white !== undefined && counts.black !== undefined;

  const bindVerifiedGame = (matchId: string): void => {
    currentGameModelMatchId = matchId;
    verification = {};
  };

  const verifyHistory = (
    game: MonsRules.Game,
    matchId: string,
    flatMovesString: unknown,
    color: string,
  ): boolean => {
    if (currentGameModelMatchId === matchId && game.historyVerified) {
      return false;
    }
    const normalizedMoves = normalizePersistedMoveHistory(flatMovesString);
    if (normalizedMoves === null || (color !== "white" && color !== "black"))
      return false;
    if (currentGameModelMatchId !== matchId) bindVerifiedGame(matchId);
    verification[color] = normalizedMoves;
    const { white, black } = verification;
    if (white === undefined || black === undefined) return false;
    const verified = game.verifyHistory({
      white: movesArrayForHistoryVerification(white),
      black: movesArrayForHistoryVerification(black),
    });
    if (verified) bindVerifiedGame(matchId);
    return verified;
  };

  const remember = (match: Match, matchId: string): boolean => {
    const flatMovesString = normalizePersistedMoveHistory(
      match.flatMovesString,
    );
    if (
      flatMovesString === null ||
      (match.color !== "white" && match.color !== "black")
    ) {
      return false;
    }
    if (historiesMatchId !== matchId) {
      clearHistories();
      historiesMatchId = matchId;
    }
    const previous = histories.get(match.color);
    if (
      previous &&
      !isMoveHistoryPrefix(previous.match.flatMovesString, flatMovesString)
    )
      return false;
    histories.set(match.color, {
      match:
        previous?.match.status === "surrendered"
          ? { ...match, status: "surrendered" }
          : { ...match },
      moves:
        previous?.match.flatMovesString === flatMovesString
          ? previous.moves
          : movesArrayForHistoryVerification(flatMovesString),
    });
    return true;
  };

  const processed = () =>
    getProcessedCount("white") + getProcessedCount("black");
  const hasPendingMoves = (ordered?: OrderedHistory): boolean =>
    ordered
      ? processed() < ordered.count
      : [...histories.entries()].some(
          ([color, history]) => getProcessedCount(color) < history.moves.length,
        );

  const getSurrenderedMatchWhenDrained = (): Match | undefined =>
    !hasPendingMoves()
      ? [...histories.values()].find(
          (history) => history.match.status === "surrendered",
        )?.match
      : undefined;

  const drain = (
    matchId: string,
    shouldRenderLiveBoard: boolean,
    isActive: () => boolean = () => true,
    ordered?: OrderedHistory,
  ): boolean => {
    const sessionGuard = deps.createSessionGuard();
    const activeGame = deps.getGame();
    let didMutate = false;
    const current = () =>
      isActive() &&
      sessionGuard() &&
      deps.getActiveMatchId() === matchId &&
      deps.getGame() === activeGame &&
      !deps.isGameOver();
    function onMove(color: MonsRules.Color, output: CompletedMove) {
      recordProcessedMove(color);
      didMutate = true;
      if (shouldRenderLiveBoard) deps.onReplayOutput(output);
    }
    if (ordered) {
      for (const { input } of unseenRoundInputs(ordered, processed())) {
        if (!current() || activeGame.winner !== undefined) break;
        const color = activeGame.activeColor;
        const output = activeGame.playFen(input);
        if (output.kind !== "complete") break;
        onMove(color, output);
      }
    } else
      replayMoves<CompletedMove>(
        activeGame,
        {
          white: histories.get("white")?.moves ?? [],
          black: histories.get("black")?.moves ?? [],
        },
        {
          start: {
            white: getProcessedCount("white"),
            black: getProcessedCount("black"),
          },
          current,
          onMove,
        },
      );
    return didMutate;
  };

  return {
    clearHistories,
    resetProgress,
    getProcessedCount,
    setProcessedCount,
    recordProcessedMove,
    setProcessedCounts,
    hasInitializedBothSides,
    bindVerifiedGame,
    verifyHistory,
    remember,
    hasPendingMoves,
    getSurrenderedMatchWhenDrained,
    drain,
  };
};
