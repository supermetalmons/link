import type { BoardRenderer } from "./board";
import type * as MonsRules from "mons-rules";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";
import { resignationOutcome } from "./roundResult.ts";
import { resolveResignation } from "./resignation";

type MatchResultsDependencies = {
  hideTimerButtons(): void;
  Board: Pick<
    BoardRenderer,
    | "hideItemSelectionOrConfirmationOverlay"
    | "hideTimerCountdownDigits"
    | "removeHighlights"
  >;
  connection: Pick<
    GameConnectionPort,
    "claimVictoryByTimer" | "getActiveMatchId" | "isAwaitingMatchResult"
  >;
  matchTimers: Pick<
    ReturnType<
      typeof import("./matchTimerController").createMatchTimerController
    >,
    "cancelVictoryClaim" | "clearCooldown" | "captureCommandRecovery"
  >;
  remoteMoveSync: Pick<
    ReturnType<
      typeof import("./remoteMoveSyncController").createRemoteMoveSyncController
    >,
    "hasInitializedBothSides"
  >;
  session: GameSessionState;
  game: MonsRules.Game;
  playerSideColor: MonsRules.Color;
  batchGameControlsUpdates<T>(work: () => T): T;
  canHandleLiveBoardInput(): boolean;
  clearBoardViewInputs(): void;
  getSessionGuard(): () => boolean;
  playResultSound(won: boolean): void;
  syncInviteBotIntoLocalGameButton(): void;
  syncWagerOutcome(): void;
  updateBoardScore(): void;
  updateBoardMoveStatuses(): void;
  finishOnlineMatch(): void;
};

export function createMatchResults(deps: MatchResultsDependencies) {
  const { Board, connection, matchTimers, remoteMoveSync, session } = deps;

  function didDeferMatchResult(matchId: string) {
    if (
      session.disposed ||
      !session.isOnlineGame ||
      connection.getActiveMatchId() !== matchId ||
      !connection.isAwaitingMatchResult() ||
      (session.isGameOver && session.boardView.liveMatchId !== matchId)
    )
      return;
    matchTimers.cancelVictoryClaim();
    deps.batchGameControlsUpdates(() => {
      const provisional = session.isGameOver;
      session.deferResult();
      if (!session.boardView.isLiveRound) return;
      deps.hideTimerButtons();
      Board.hideTimerCountdownDigits();
      if (provisional && session.boardView.isLivePosition) {
        deps.updateBoardScore();
        deps.syncWagerOutcome();
      }
      if (!session.isWatchOnly && session.boardView.isLivePosition)
        deps.clearBoardViewInputs();
    });
  }

  function didClickClaimVictoryByTimerButton(): boolean {
    if (
      !deps.canHandleLiveBoardInput() ||
      session.mode !== "onlinePlayer" ||
      connection.isAwaitingMatchResult()
    )
      return false;
    const matchId = connection.getActiveMatchId();
    if (!matchId) return false;
    const current = deps.getSessionGuard();
    const game = deps.game;
    const recover = matchTimers.captureCommandRecovery(matchId);
    const onFailure = () => {
      if (
        current() &&
        connection.getActiveMatchId() === matchId &&
        deps.game === game &&
        !connection.isAwaitingMatchResult()
      )
        recover();
    };
    void connection.claimVictoryByTimer().then((res) => {
      if (!res.ok) onFailure();
    }, onFailure);
    return true;
  }

  function handleVictoryByTimer(
    onConnect: boolean,
    winnerColor: MonsRules.Color,
  ) {
    if (session.isGameOver) {
      if (
        session.resignedColor !== undefined &&
        session.resignedColor !== winnerColor &&
        deps.game.winner === undefined
      ) {
        session.finishRound(
          { reason: "timer", winner: winnerColor },
          session.wagerOutcomeAnimationAllowed,
        );
        if (session.boardView.isLivePosition) deps.updateBoardScore();
      }
      return;
    }

    matchTimers.clearCooldown();
    session.finishRound({ reason: "timer", winner: winnerColor }, !onConnect);
    renderMatchResult(true);

    if (!onConnect && !session.isWatchOnly) {
      const won = winnerColor === deps.playerSideColor;
      deps.playResultSound(won);
      deps.finishOnlineMatch();
    }
  }

  function handleResignStatus(
    onConnect: boolean,
    sender: MonsRules.Color | "self",
  ) {
    const resignation = resolveResignation({
      sender,
      playerSideColor: deps.playerSideColor,
      isGameOver: session.isGameOver,
      hasWinner:
        deps.game.winner !== undefined ||
        session.winnerByTimerColor !== undefined,
      onConnect,
      isWatchOnly: session.isWatchOnly,
    });
    if (!resignation) return;

    matchTimers.clearCooldown();
    if (resignation.kind === "existing-winner") {
      if (deps.game.winner !== undefined)
        session.finishRound({ reason: "score", winner: deps.game.winner });
      else if (session.winnerByTimerColor !== undefined)
        session.finishRound({
          reason: "timer",
          winner: session.winnerByTimerColor,
        });
      deps.syncInviteBotIntoLocalGameButton();
      return;
    }

    session.finishRound(
      resignationOutcome(resignation.color),
      resignation.animateWager,
    );
    deps.syncInviteBotIntoLocalGameButton();
    if (resignation.result !== null) {
      const won = resignation.result === "victory";
      deps.playResultSound(won);
      if (resignation.shouldFinishMatch) deps.finishOnlineMatch();
    }
    if (session.boardView.isLiveRound)
      renderMatchResult(!onConnect || remoteMoveSync.hasInitializedBothSides());
  }

  function renderMatchResult(showScore: boolean) {
    Board.hideTimerCountdownDigits();
    Board.removeHighlights();
    Board.hideItemSelectionOrConfirmationOverlay();
    if (!session.boardView.isLivePosition) return;
    if (showScore) deps.updateBoardScore();
    deps.updateBoardMoveStatuses();
    deps.syncWagerOutcome();
  }
  return {
    didDeferMatchResult,
    didClickClaimVictoryByTimerButton,
    handleResignStatus,
    handleVictoryByTimer,
  };
}

interface ResignActionDependencies {
  session: GameSessionState;
  connection: Pick<GameConnectionPort, "surrender">;
  game: MonsRules.Game;
  canHandleLiveBoardInput(): boolean;
  handleResignStatus(
    onConnect: boolean,
    sender: MonsRules.Color | "self",
  ): void;
}

export function createResignAction(deps: ResignActionDependencies) {
  const { connection, session } = deps;
  function didClickConfirmResignButton() {
    if (!deps.canHandleLiveBoardInput()) {
      return;
    }
    if (session.isOnlineGame && !connection.surrender()) {
      return;
    }
    deps.handleResignStatus(
      false,
      session.isOnlineGame || session.isGameWithBot
        ? "self"
        : deps.game.activeColor,
    );
  }
  return { didClickConfirmResignButton };
}
