import type * as MonsRules from "mons-rules";
import type { GameSessionState } from "./gameSessionState";
import type {
  HistoricalMatchPair,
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

export function createMatchHydration(deps: MatchHydrationDependencies) {
  const { remoteMoveSync, session } = deps;
  function showVerifiedMoveHistory(): void {
    session.transition({ hasHistory: true });
    if (session.boardView.historyOpen && !session.boardView.archive) {
      deps.triggerMoveHistoryPopupReload();
    }
  }

  function installInitialGameHydration(
    matchId: string,
    hydration: InitialGameHydration,
  ): void {
    const previous = deps.game;
    const resigned = session.resignedColor;
    if (hydration.kind === "provisional") {
      deps.installCurrentGameModel(hydration.gameModel);
    } else {
      installTrustedGameForMatch(matchId, hydration.trustedGame);
    }
    session.clearInputsAndResult();
    if (deps.game.winner === undefined && hydration.kind === "trusted")
      session.resignedColor = deps.getHistoricalResignedColor(
        matchId,
        hydration.pair,
      );
    const isGameOver =
      deps.game.winner !== undefined || session.resignedColor !== undefined;
    session.wagerOutcomeAnimationAllowed &&=
      session.didConnect &&
      session.boardView.liveMatchId === matchId &&
      isGameOver &&
      resigned === session.resignedColor &&
      previous.toFen() === deps.game.toFen();
    session.transition({ isGameOver });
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
  return { installInitialGameHydration, showVerifiedMoveHistory };
}
