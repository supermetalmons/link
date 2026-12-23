import type * as MonsRules from "mons-rules";
import type { GameSessionState } from "./gameSessionState";
import type { HistoricalMatchPair } from "../connection/connectionModels";
import type { TrustedMatchPairGame } from "./historicalMatchModels";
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

type MatchHydrationDependencies = Pick<
  typeof import("../ui/controls/bottomControlsPort"),
  "showMoveHistoryButton"
> & {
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
  getHistoricalWinnerByTimerColor(
    matchId: string,
    pair: HistoricalMatchPair,
  ): MonsRules.Color | undefined;
  installCurrentGameModel(game: MonsRules.Game): void;
  isMoveHistoryPopupOpen(): boolean;
  triggerMoveHistoryPopupReload(): void;
};

export function createMatchHydration(deps: MatchHydrationDependencies) {
  const { remoteMoveSync, session } = deps;
  function bindVerifiedGameToMatch(matchId: string): void {
    remoteMoveSync.bindVerifiedGame(matchId);
    showVerifiedMoveHistory();
  }

  function showVerifiedMoveHistory(): void {
    deps.showMoveHistoryButton(true);
    if (
      deps.isMoveHistoryPopupOpen() &&
      session.boardViewMode !== "historicalView"
    ) {
      deps.triggerMoveHistoryPopupReload();
    }
  }

  function installInitialGameHydration(
    matchId: string,
    hydration: InitialGameHydration,
  ): void {
    if (hydration.kind === "provisional") {
      deps.installCurrentGameModel(hydration.gameModel);
    } else {
      installTrustedGameForMatch(matchId, hydration.trustedGame);
    }
    session.clearInputsAndResult();
    if (deps.game.winner === undefined && hydration.kind === "trusted") {
      session.winnerByTimerColor = deps.getHistoricalWinnerByTimerColor(
        matchId,
        hydration.pair,
      );
      if (session.winnerByTimerColor === undefined)
        session.resignedColor = deps.getHistoricalResignedColor(
          matchId,
          hydration.pair,
        );
    }
    session.transition({
      isGameOver:
        deps.game.winner !== undefined ||
        session.winnerByTimerColor !== undefined ||
        session.resignedColor !== undefined,
    });
    session.wagerOutcomeAnimationAllowed = false;
  }

  function installTrustedGameForMatch(
    matchId: string,
    trustedGame: TrustedMatchPairGame,
  ): void {
    deps.installCurrentGameModel(trustedGame.gameModel);
    bindVerifiedGameToMatch(matchId);
    remoteMoveSync.setProcessedCounts(
      trustedGame.whiteMovesCount,
      trustedGame.blackMovesCount,
    );
  }
  return { installInitialGameHydration, showVerifiedMoveHistory };
}
