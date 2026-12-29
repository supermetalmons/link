import * as MonsRules from "mons-rules";
import { getTrustedGameFromMatchPair } from "./historicalMatchModels";
import type { GameSessionState } from "./gameSessionState";
import type {
  HistoricalMatchPair,
  Match,
  TrustedMatchPairGame,
} from "../connection/connectionModels";
export type InitialGameHydration =
  | {
      kind: "provisional";
      gameModel: MonsRules.Game;
    }
  | {
      kind: "trusted";
      trustedGame: TrustedMatchPairGame;
      pair: HistoricalMatchPair;
    };

type MatchHydrationDependencies = {
  remoteMoveSync: Pick<
    ReturnType<
      typeof import("./remoteMoveSyncController").createRemoteMoveSyncController
    >,
    "bindVerifiedGame" | "setProcessedCounts"
  >;
  session: GameSessionState;
  game: MonsRules.Game;
  getHistoricalResignedColor(
    matchId: string,
    pair: HistoricalMatchPair,
  ): MonsRules.Color | undefined;
  installCurrentGameModel(game: MonsRules.Game): void;
  triggerMoveHistoryPopupReload(): void;
};

export const gameModelFromFen = (fen: unknown): MonsRules.Game | null => {
  if (typeof fen !== "string") {
    return null;
  }
  try {
    return MonsRules.Game.fromFen(fen) ?? null;
  } catch {
    return null;
  }
};

export function createMatchHydration(deps: MatchHydrationDependencies) {
  const { remoteMoveSync, session } = deps;
  function showVerifiedMoveHistory(): void {
    session.verifyHistory();
    if (session.boardView.historyOpen && !session.boardView.archive) {
      deps.triggerMoveHistoryPopupReload();
    }
  }

  function prepareInitialGameHydration(
    match: Match,
    pair: HistoricalMatchPair,
    takeGame?: () => TrustedMatchPairGame | null,
  ): InitialGameHydration | null {
    if (session.isReconnect || session.isWatchOnly) {
      const trustedGame = takeGame
        ? takeGame()
        : getTrustedGameFromMatchPair(pair);
      return trustedGame ? { kind: "trusted", trustedGame, pair } : null;
    }

    const provisionalGame = gameModelFromFen(match.fen);
    return provisionalGame
      ? { kind: "provisional", gameModel: provisionalGame }
      : null;
  }

  function installInitialGameHydration(
    matchId: string,
    hydration: InitialGameHydration,
  ): void {
    const previous = deps.game;
    if (hydration.kind === "provisional") {
      deps.installCurrentGameModel(hydration.gameModel);
    } else {
      installTrustedGameForMatch(matchId, hydration.trustedGame);
    }
    const resigned =
      deps.game.winner === undefined && hydration.kind === "trusted"
        ? deps.getHistoricalResignedColor(matchId, hydration.pair)
        : undefined;
    session.restoreRound(matchId, previous, deps.game, resigned);
  }

  function installTrustedGameForMatch(
    matchId: string,
    trustedGame: TrustedMatchPairGame,
  ): void {
    deps.installCurrentGameModel(trustedGame.gameModel);
    remoteMoveSync.bindVerifiedGame(matchId);
    remoteMoveSync.setProcessedCounts(
      trustedGame.whiteMovesCount,
      trustedGame.blackMovesCount,
    );
  }
  return {
    prepareInitialGameHydration,
    installInitialGameHydration,
    showVerifiedMoveHistory,
  };
}
