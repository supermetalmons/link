import * as MonsRules from "mons-rules";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";
import { resolveResignation } from "./resignation";

type MatchResultsDependencies = Pick<
  typeof import("../ui/controls/bottomControlsPort"),
  "disableAndHideUndoResignAndTimerControls"
> & {
  Board: Pick<
    typeof import("./board"),
    | "hideItemSelectionOrConfirmationOverlay"
    | "hideTimerCountdownDigits"
    | "removeHighlights"
    | "updateScore"
  >;
  connection: Pick<
    GameConnectionPort,
    "claimVictoryByTimer" | "getActiveMatchId"
  >;
  matchTimers: Pick<
    ReturnType<
      typeof import("./matchTimerController").createMatchTimerController
    >,
    "clearCooldown"
  >;
  remoteMoveSync: Pick<
    ReturnType<
      typeof import("./remoteMoveSyncController").createRemoteMoveSyncController
    >,
    "hasInitializedBothSides"
  >;
  session: GameSessionState;
  game: MonsRules.Game;
  isOnlineGame: boolean;
  isWatchOnly: boolean;
  playerSideColor: MonsRules.Color;
  canHandleLiveBoardInput(): boolean;
  getSessionGuard(): () => boolean;
  playResultSound(won: boolean): void;
  publishGameControlsContext(): void;
  showRematchInterface(): void;
  syncInviteBotIntoLocalGameButton(): void;
  syncWagerOutcome(): void;
  updateBoardMoveStatuses(game: MonsRules.Game, flashback: boolean): void;
  updateRatings(won: boolean): void;
};

export function createMatchResults(deps: MatchResultsDependencies) {
  const { Board, connection, matchTimers, remoteMoveSync, session } = deps;
  function didClickClaimVictoryByTimerButton() {
    if (
      !deps.canHandleLiveBoardInput() ||
      !deps.isOnlineGame ||
      deps.isWatchOnly
    )
      return;
    const matchId = connection.getActiveMatchId();
    if (!matchId) return;
    const sessionGuard = deps.getSessionGuard();
    const claimant = deps.playerSideColor;
    connection
      .claimVictoryByTimer()
      .then((res) => {
        if (
          res.ok &&
          sessionGuard() &&
          connection.getActiveMatchId() === matchId &&
          !deps.isWatchOnly &&
          deps.playerSideColor === claimant
        )
          handleVictoryByTimer(false, claimant);
      })
      .catch(() => {});
  }

  function handleVictoryByTimer(
    onConnect: boolean,
    winnerColor: MonsRules.Color,
  ) {
    if (session.isGameOver) {
      return;
    }

    matchTimers.clearCooldown();
    session.isGameOver = true;
    deps.publishGameControlsContext();
    session.wagerOutcomeAnimationAllowed = !onConnect;

    session.winnerByTimerColor = winnerColor;
    renderMatchResult(true);

    if (!onConnect && !deps.isWatchOnly) {
      const won = winnerColor === deps.playerSideColor;
      deps.playResultSound(won);
      deps.updateRatings(won);
    }
  }

  function handleResignStatus(
    onConnect: boolean,
    sender: MonsRules.Color | "self",
    shouldRenderLiveBoard = true,
  ) {
    const resignation = resolveResignation({
      sender,
      playerSideColor: deps.playerSideColor,
      isGameOver: session.isGameOver,
      hasWinner:
        deps.game.winner !== undefined ||
        session.winnerByTimerColor !== undefined,
      onConnect,
      isWatchOnly: deps.isWatchOnly,
    });
    if (!resignation) return;

    matchTimers.clearCooldown();
    session.isGameOver = true;
    deps.publishGameControlsContext();
    deps.syncInviteBotIntoLocalGameButton();
    if (resignation.kind === "existing-winner") {
      session.resignedColor = undefined;
      return;
    }

    session.wagerOutcomeAnimationAllowed = resignation.animateWager;
    session.resignedColor = resignation.color;
    if (resignation.result !== null) {
      const won = resignation.result === "victory";
      deps.playResultSound(won);
      if (resignation.updateRatings) deps.updateRatings(won);
    }
    if (shouldRenderLiveBoard)
      renderMatchResult(!onConnect || remoteMoveSync.hasInitializedBothSides());
  }

  function renderMatchResult(showScore: boolean) {
    Board.hideTimerCountdownDigits();
    deps.disableAndHideUndoResignAndTimerControls();
    Board.removeHighlights();
    Board.hideItemSelectionOrConfirmationOverlay();
    if (!session.flashbackMode) {
      if (showScore) {
        Board.updateScore(
          deps.game.scores[MonsRules.Color.White],
          deps.game.scores[MonsRules.Color.Black],
          deps.game.winner,
          session.resignedColor,
          session.winnerByTimerColor,
        );
      }
      deps.updateBoardMoveStatuses(deps.game, false);
    }
    deps.showRematchInterface();
    if (!session.flashbackMode) deps.syncWagerOutcome();
  }
  return {
    didClickClaimVictoryByTimerButton,
    handleResignStatus,
    handleVictoryByTimer,
  };
}

interface ResignActionDependencies {
  connection: Pick<GameConnectionPort, "surrender">;
  game: MonsRules.Game;
  isGameWithBot: boolean;
  isOnlineGame: boolean;
  canHandleLiveBoardInput(): boolean;
  handleResignStatus(
    onConnect: boolean,
    sender: MonsRules.Color | "self",
    shouldRenderLiveBoard?: boolean,
  ): void;
}

export function createResignAction(deps: ResignActionDependencies) {
  const { connection } = deps;
  function didClickConfirmResignButton() {
    if (!deps.canHandleLiveBoardInput()) {
      return;
    }
    if (deps.isOnlineGame && !connection.surrender()) {
      return;
    }
    deps.handleResignStatus(
      false,
      deps.isOnlineGame || deps.isGameWithBot ? "self" : deps.game.activeColor,
    );
  }
  return { didClickConfirmResignButton };
}
