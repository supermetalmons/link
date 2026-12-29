import * as MonsRules from "mons-rules";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";
import type { GameSeed } from "./gameVariants";
import type {
  HistoricalMatchPair,
  Match,
} from "../connection/connectionModels";

type OnlineRematchDependencies = {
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
    "cancelPendingSelection" | "seedProvisional" | "setScore"
  >;
  remoteMoveSync: Pick<
    ReturnType<
      typeof import("./remoteMoveSyncController").createRemoteMoveSyncController
    >,
    "resetProgress"
  >;
  session: GameSessionState;
  game: MonsRules.Game;
  playerSideColor: MonsRules.Color;
  applyGameSeedToCurrentGame(seed: GameSeed): void;
  batchGameControlsUpdates<T>(work: () => T): T;
  buildGameSeedForStoredVariant(variant: unknown): GameSeed;
  enterWaitingLiveView(): void;
  loadCurrentGameFromFen(fen: string): boolean;
  markMainGameWaiting(): void;
  installLiveMatch(matchId: string): void;
  restoreLiveBoardView(): void;
  triggerMoveHistoryPopupReload(): void;
};

export function createOnlineRematch(deps: OnlineRematchDependencies) {
  const { connection, matchTimers, rematchViewing, remoteMoveSync, session } =
    deps;
  function failedToCreateRematchProposal() {
    return deps.batchGameControlsUpdates(() => {
      session.transition({ isWaitingForRematchResponse: false, ending: false });
      deps.restoreLiveBoardView();
    });
  }

  function resetForOnlineRematch() {
    if (session.isGameOver) session.boardView.retainLiveResult(session);
    session.transition({ isGameOver: false });
    session.clearInputsAndResult();
    session.lastReactionTime = 0;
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

      session.isReconnect = true;
      session.didConnect = false;
      session.isWaitingForInviteToGetAccepted = false;
      session.transition({
        phase: "playing",
        isWaitingForRematchResponse: true,
        ending: false,
        loadStatus: "ready",
      });
      resetForOnlineRematch();
      deps.installLiveMatch(matchId);
      deps.playerSideColor =
        nextMatch.color === "black"
          ? MonsRules.Color.Black
          : MonsRules.Color.White;
      if (!deps.loadCurrentGameFromFen(nextMatch.fen)) {
        deps.applyGameSeedToCurrentGame(
          deps.buildGameSeedForStoredVariant(nextMatch.gameVariant),
        );
      }

      if (session.boardView.isLiveRound) deps.enterWaitingLiveView();
      deps.markMainGameWaiting();
      deps.triggerMoveHistoryPopupReload();
    });
  }

  function didDiscoverExistingRematchProposalWaitingForResponse() {
    return deps.batchGameControlsUpdates(() => {
      session.transition({
        phase: "playing",
        isWaitingForRematchResponse: true,
        ending: false,
        loadStatus: "ready",
      });
      if (!session.boardView.archive) {
        deps.enterWaitingLiveView();
        deps.markMainGameWaiting();
      }
      deps.triggerMoveHistoryPopupReload();
    });
  }

  function admitSpectatorRound(changedRound: boolean) {
    session.admitOnlineBoard("spectator", changedRound);
    if (!changedRound) return;
    rematchViewing.cancelPendingSelection();
    resetForOnlineRematch();
  }

  function didUpdateRematchSeriesMetadata() {
    return deps.batchGameControlsUpdates(() => {
      if (
        session.isWatchOnly &&
        connection.tryNavigateWatchOnlyToLatestApprovedMatch()
      )
        admitSpectatorRound(true);
      else session.refreshControls();
      deps.triggerMoveHistoryPopupReload();
    });
  }
  return {
    admitSpectatorRound,
    didDiscoverExistingRematchProposalWaitingForResponse,
    didJustCreateRematchProposalSuccessfully,
    didUpdateRematchSeriesMetadata,
    failedToCreateRematchProposal,
    resetForOnlineRematch,
  };
}
