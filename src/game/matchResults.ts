import type { BoardRenderer } from "./board";
import * as MonsRules from "mons-rules";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";
import { resolveResignation } from "./resignation";

type MatchResultsDependencies = Pick<
  typeof import("../ui/controls/bottomControlsPort"),
  "disableAndHideUndoResignAndTimerControls" | "hideTimerButtons"
> & {
  Board: Pick<
    BoardRenderer,
    | "hideItemSelectionOrConfirmationOverlay"
    | "hideTimerCountdownDigits"
    | "removeHighlights"
    | "updateScore"
  >;
  connection: Pick<
    GameConnectionPort,
    "claimVictoryByTimer" | "getActiveMatchId" | "isAwaitingMatchResult"
  >;
  matchTimers: Pick<
    ReturnType<
      typeof import("./matchTimerController").createMatchTimerController
    >,
    "clearCooldown" | "captureCommandRecovery"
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
  showRematchInterface(): void;
  syncInviteBotIntoLocalGameButton(): void;
  syncWagerOutcome(): void;
  updateBoardMoveStatuses(game: MonsRules.Game, flashback: boolean): void;
  finishOnlineMatch(): void;
};

export function createMatchResults(deps: MatchResultsDependencies) {
  const { Board, connection, matchTimers, remoteMoveSync, session } = deps;

  function didDeferMatchResult(matchId: string) {
    if (
      session.disposed ||
      !session.isOnlineGame ||
      session.isGameOver ||
      connection.getActiveMatchId() !== matchId
    )
      return;
    matchTimers.clearCooldown();
    deps.batchGameControlsUpdates(() => {
      session.refreshControls();
      if (session.boardViewMode !== "activeLive") return;
      deps.hideTimerButtons();
      deps.disableAndHideUndoResignAndTimerControls();
      Board.hideTimerCountdownDigits();
      if (!session.isWatchOnly && !session.flashbackMode)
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
      return;
    }

    matchTimers.clearCooldown();
    session.transition({ isGameOver: true });
    session.wagerOutcomeAnimationAllowed = !onConnect;

    session.winnerByTimerColor = winnerColor;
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
      isWatchOnly: session.isWatchOnly,
    });
    if (!resignation) return;

    matchTimers.clearCooldown();
    session.transition({ isGameOver: true });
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
      if (resignation.shouldFinishMatch) deps.finishOnlineMatch();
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
    shouldRenderLiveBoard?: boolean,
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
