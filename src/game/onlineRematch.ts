import * as MonsRules from "mons-rules";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";
import type { GameSeed } from "./gameVariants";
import type {
  HistoricalMatchPair,
  Match,
} from "../connection/connectionModels";

type OnlineRematchDependencies = Pick<
  typeof import("../ui/controls/bottomControlsPort"),
  "showWaitingStateText"
> & {
  connection: Pick<
    GameConnectionPort,
    "tryNavigateWatchOnlyToLatestApprovedMatch"
  >;
  matchTimers: Pick<
    ReturnType<
      typeof import("./matchTimerController").createMatchTimerController
    >,
    "reset"
  >;
  rematchViewing: Pick<
    ReturnType<typeof import("./rematchViewing").createRematchViewing>,
    "clearSelection" | "seedProvisional" | "setScore"
  >;
  remoteMoveSync: Pick<
    ReturnType<
      typeof import("./remoteMoveSyncController").createRemoteMoveSyncController
    >,
    "resetProgress"
  >;
  session: GameSessionState;
  game: MonsRules.Game;
  isWaitingForRematchResponse: boolean;
  isWatchOnly: boolean;
  playerSideColor: MonsRules.Color;
  applyGameSeedToCurrentGame(seed: GameSeed): void;
  batchGameControlsUpdates<T>(work: () => T): T;
  buildGameSeedForStoredVariant(variant: unknown): GameSeed;
  enterWaitingLiveView(): void;
  loadCurrentGameFromFen(fen: string): boolean;
  markMainGameWaiting(): void;
  publishGameControlsContext(): void;
  resetMatchConnectionFlags(waiting: boolean): void;
  resetWagerStateForMatch(matchId: string): void;
  restoreLiveBoardView(): void;
  syncOnlineRematchControls(): void;
  triggerMoveHistoryPopupReload(): void;
};

export function createOnlineRematch(deps: OnlineRematchDependencies) {
  const { connection, matchTimers, rematchViewing, remoteMoveSync, session } =
    deps;
  function failedToCreateRematchProposal() {
    return deps.batchGameControlsUpdates(() => {
      deps.isWaitingForRematchResponse = false;
      deps.restoreLiveBoardView();
      deps.syncOnlineRematchControls();
    });
  }

  function resetForOnlineRematch() {
    session.isGameOver = false;
    session.clearInputsAndResult();
    session.lastReactionTime = 0;
    deps.publishGameControlsContext();
    deps.syncOnlineRematchControls();
    remoteMoveSync.resetProgress();
    matchTimers.reset(null);
  }

  function didJustCreateRematchProposalSuccessfully(
    matchId: string,
    nextMatch: Match,
    previousMatchId: string | null,
    previousMatchPair: HistoricalMatchPair | null,
  ) {
    return deps.batchGameControlsUpdates(() => {
      if (session.boardViewMode !== "historicalView") {
        rematchViewing.clearSelection();
      }
      const hasCompleteHistoricalPair = !!(
        previousMatchPair?.hostMatch && previousMatchPair?.guestMatch
      );
      if (previousMatchId && previousMatchPair && hasCompleteHistoricalPair) {
        rematchViewing.seedProvisional(previousMatchPair);
      }
      if (previousMatchId) {
        rematchViewing.setScore(previousMatchId, {
          white: deps.game.scores[MonsRules.Color.White],
          black: deps.game.scores[MonsRules.Color.Black],
        });
      }
      session.botScoreReactionPlayedTurns.clear();
      deps.showWaitingStateText("");

      deps.resetMatchConnectionFlags(true);
      resetForOnlineRematch();
      deps.resetWagerStateForMatch(matchId);
      deps.playerSideColor =
        nextMatch.color === "black"
          ? MonsRules.Color.Black
          : MonsRules.Color.White;
      if (!deps.loadCurrentGameFromFen(nextMatch.fen)) {
        deps.applyGameSeedToCurrentGame(
          deps.buildGameSeedForStoredVariant(nextMatch.gameVariant),
        );
      }

      if (session.boardViewMode !== "historicalView") {
        deps.enterWaitingLiveView();
      }
      deps.markMainGameWaiting();
      deps.triggerMoveHistoryPopupReload();
    });
  }

  function didDiscoverExistingRematchProposalWaitingForResponse() {
    return deps.batchGameControlsUpdates(() => {
      deps.isWaitingForRematchResponse = true;
      deps.syncOnlineRematchControls();
      if (session.boardViewMode !== "historicalView") {
        deps.enterWaitingLiveView();
        deps.markMainGameWaiting();
      }
      deps.triggerMoveHistoryPopupReload();
    });
  }

  function didUpdateRematchSeriesMetadata() {
    return deps.batchGameControlsUpdates(() => {
      deps.publishGameControlsContext();
      if (session.isGameOver || deps.isWaitingForRematchResponse)
        deps.syncOnlineRematchControls();
      if (
        deps.isWatchOnly &&
        connection.tryNavigateWatchOnlyToLatestApprovedMatch()
      ) {
        session.didConnect = false;
        resetForOnlineRematch();
        deps.restoreLiveBoardView();
      }
      deps.triggerMoveHistoryPopupReload();
    });
  }
  return {
    didDiscoverExistingRematchProposalWaitingForResponse,
    didJustCreateRematchProposalSuccessfully,
    didUpdateRematchSeriesMetadata,
    failedToCreateRematchProposal,
    resetForOnlineRematch,
  };
}
