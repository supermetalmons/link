import type { RouteState } from "../navigation/routeState";
import { INVALID_SNAPSHOT_ROUTE_ERROR } from "../session/sessionErrors";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";
import type {
  GameplayControlsPreset,
  RouteControlsPreset,
} from "./sessionControls";
import type { subscribeToWagerState } from "./wagerState";

interface SessionEffects {
  batch: <T>(work: () => T) => T;
  currentRoute: () => RouteState;
  connection: Pick<
    GameConnectionPort,
    | "setupConnection"
    | "signInIfNeededAndConnectToGame"
    | "setWagerViewMatchId"
    | "hasPendingInviteCreationFor"
  >;
  board: Pick<
    typeof import("./board"),
    | "hasMonsBoardDisplayAnimationRunning"
    | "runMonsBoardAsDisplayWaitingAnimation"
    | "setPreserveDisplayAnimation"
    | "stopMonsBoardAsDisplayAnimations"
    | "setupBoard"
    | "setupGameInfoElements"
    | "setBoardMetadataDisplaySwapped"
    | "setBotStrengthControlVisible"
    | "showRandomEmojisForLoopMode"
    | "hideTimerCountdownDigits"
    | "hideAllMoveStatuses"
    | "setInviteBotButtonVisible"
    | "removeHighlights"
    | "hideItemSelectionOrConfirmationOverlay"
    | "resetLocalHumanSeriesOpponentAvatar"
    | "resetPlayersMetadataForSession"
    | "setBoardFlipped"
  >;
  timers: { cancelVictoryClaim(): void; reset(matchId: null): void };
  moves: { clearHistories(): void; resetProgress(): void };
  clearTimeouts(): void;
  resetRematchViewing(): void;
  updateMode(changes: {
    isOnlineGame?: boolean;
    isGameWithBot?: boolean;
    isWaitingForRematchResponse?: boolean;
    puzzleMode?: boolean;
  }): void;
  setWatchOnly(value: boolean): void;
  publishContext(): void;
  setIslandButtonDimmed(value: boolean): void;
  setAutomatchWaitingState(value: boolean): void;
  applyRouteControlsPreset(preset: RouteControlsPreset): void;
  applyGameplayControlsPreset(preset: GameplayControlsPreset): void;
  dismissNotificationBanner(): void;
  applyDisposedControlsPreset(preserve: boolean): void;
  reloadHistory(): void;
  subscribeToWagerState: typeof subscribeToWagerState;
  onWagerChange(): void;
  setCurrentWagerMatch(matchId: null): void;
  setupBotStrength(): void;
  installSeed(route: RouteState): void;
  loadSnapshot(fen: string): boolean;
  initializeLocalSeries(): void;
  renderPieces(): void;
  updateSquareTypes(): void;
  scheduleWatchAutomove(): void;
  updateScoreAndMoves(): void;
  syncBotControls(): void;
  markContentReady(watch: boolean): void;
  resetBoardVariant(preserve: boolean, wasWaiting: boolean): void;
}

export function createGameSessionLifecycle(
  session: GameSessionState,
  effects: SessionEffects,
) {
  const { board, connection, timers, moves } = effects;
  let unsubscribe: (() => void) | null = null;
  let subscribing = false;

  function subscribe() {
    if (unsubscribe || subscribing) return;
    subscribing = true;
    try {
      unsubscribe = effects.subscribeToWagerState((value) => {
        session.currentWagerState = value;
        effects.onWagerChange();
      });
    } finally {
      subscribing = false;
    }
  }

  function resetBoard(preserveAutomatch: boolean) {
    effects.clearTimeouts();
    timers.cancelVictoryClaim();
    session.botScoreReactionPlayedTurns.clear();
    effects.updateMode({ isGameWithBot: false });
    session.beginBoardRender(board.setBoardMetadataDisplaySwapped);
    session.boardViewMode = "activeLive";
    effects.resetRematchViewing();
    board.resetLocalHumanSeriesOpponentAvatar();
    board.resetPlayersMetadataForSession();
    board.setBoardFlipped(false);
    effects.publishContext();
    effects.setIslandButtonDimmed(preserveAutomatch);
  }

  function resetMatch() {
    session.resetMatch();
    effects.updateMode({
      isOnlineGame: false,
      isGameWithBot: false,
      isWaitingForRematchResponse: false,
      puzzleMode: false,
    });
    effects.publishContext();
  }

  function setOnline() {
    effects.updateMode({ isOnlineGame: true });
    effects.publishContext();
  }

  function clearWagerView() {
    effects.setCurrentWagerMatch(null);
    connection.setWagerViewMatchId(null);
  }

  function startRoute(route: RouteState, automatch: boolean) {
    if (automatch) {
      setOnline();
      session.isWaitingForInviteToGetAccepted = true;
      effects.applyRouteControlsPreset("automatchTransition");
      board.runMonsBoardAsDisplayWaitingAnimation();
    }

    const { mode } = route;
    if (mode === "invite") {
      setOnline();
      effects.applyRouteControlsPreset("invite");
      if (automatch) {
        session.isWaitingForInviteToGetAccepted = true;
        effects.setAutomatchWaitingState(true);
        board.runMonsBoardAsDisplayWaitingAnimation();
      } else if (!board.hasMonsBoardDisplayAnimationRunning()) {
        effects.updateSquareTypes();
      }
    } else {
      if (
        mode === "snapshot" &&
        !effects.loadSnapshot(route.snapshotId ?? "")
      ) {
        throw new Error(INVALID_SNAPSHOT_ROUTE_ERROR);
      }
      const lobby = mode === "home" || mode === "event";
      if (lobby) effects.initializeLocalSeries();
      effects.renderPieces();
      effects.updateSquareTypes();
      if (!lobby) session.didStartLocalGame = true;
      effects.applyRouteControlsPreset(lobby ? "lobby" : mode);
      if (mode === "watch") {
        effects.setWatchOnly(true);
        session.lastBotMoveTimestamp = 0;
        session.consecutiveWatchAutomoveWorkerFailures = 0;
        effects.scheduleWatchAutomove();
      }
    }

    void board.setupGameInfoElements(mode === "invite");
    if (mode === "snapshot" || mode === "watch") effects.updateScoreAndMoves();
    if (mode === "watch") board.showRandomEmojisForLoopMode();
    effects.syncBotControls();
    if (mode !== "invite") effects.markContentReady(mode === "watch");
  }

  async function go(override?: RouteState, skipAutojoin = false) {
    effects.batch(() => {
      session.cancelPreload();
      const route = override ?? effects.currentRoute();
      session.activeRouteState = route;
      resetBoard(false);
      resetMatch();
      session.isWaitingForInviteToGetAccepted = false;
      const automatch = !skipAutojoin && session.isAutomatchTarget(route);
      session.pendingAutomatch = null;
      session.flashbackMode = false;
      session.clearInputsAndResult();
      clearWagerView();
      effects.setWatchOnly(false);
      timers.reset(null);
      session.lastObservedMatchSideFallbackWarningKey = "";

      board.setBotStrengthControlVisible(false);
      effects.reloadHistory();
      subscribe();
      board.setupBoard();
      board.setPreserveDisplayAnimation(false);
      effects.setupBotStrength();
      board.setBotStrengthControlVisible(false);
      effects.installSeed(route);
      if (skipAutojoin && route.mode === "invite" && route.inviteId) {
        connection.signInIfNeededAndConnectToGame(route.inviteId, false);
      } else {
        connection.setupConnection(false, route);
      }
      startRoute(route, automatch);
    });
  }

  function disposeGameSession(next?: RouteState) {
    effects.batch(() => {
      session.cancelPreload();
      moves.clearHistories();
      const automatchTarget = session.isAutomatchTarget(next);
      const automatch =
        automatchTarget && session.isWaitingForInviteToGetAccepted;
      if (!automatch) session.pendingAutomatch = null;
      const waiting = board.hasMonsBoardDisplayAnimationRunning();
      const { mode } = session.activeRouteState;
      const manual =
        waiting &&
        (mode === "home" || mode === "event") &&
        next?.mode === "invite" &&
        !next.autojoin &&
        !!next.inviteId &&
        connection.hasPendingInviteCreationFor(next.inviteId);
      const preserveAnimation = automatchTarget || manual;

      resetBoard(automatch);
      unsubscribe?.();
      unsubscribe = null;
      session.wagerOutcomeAnimTimer = null;
      resetMatch();
      session.selectedProblem = null;
      effects.publishContext();
      session.isWaitingForInviteToGetAccepted = automatch;
      effects.setWatchOnly(false);
      session.currentWagerState = null;
      session.clearWagerOutcome();
      moves.resetProgress();
      session.wagerMatchId = null;
      session.flashbackMode = false;
      session.clearInputsAndResult();
      session.lastObservedMatchSideFallbackWarningKey = "";
      session.clearReactions();
      timers.reset(null);
      clearWagerView();

      effects.applyDisposedControlsPreset(automatch);
      board.setPreserveDisplayAnimation(preserveAnimation);
      board.stopMonsBoardAsDisplayAnimations();
      effects.resetBoardVariant(preserveAnimation, waiting);
      board.hideTimerCountdownDigits();
      board.hideAllMoveStatuses();
      board.setInviteBotButtonVisible(false);
      board.setBotStrengthControlVisible(false);
      board.removeHighlights();
      board.hideItemSelectionOrConfirmationOverlay();
      effects.reloadHistory();
    });
  }

  function prepareCompletedMove(online: boolean) {
    if (!online && !session.didStartLocalGame) {
      effects.batch(() => {
        effects.initializeLocalSeries();
        effects.dismissNotificationBanner();
        session.didStartLocalGame = true;
        effects.applyGameplayControlsPreset("firstMove");
      });
    }
    session.currentInputs = [];
  }

  return { go, disposeGameSession, prepareCompletedMove };
}
