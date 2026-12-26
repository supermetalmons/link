import type { RouteState } from "../navigation/routeState";
import { INVALID_SNAPSHOT_ROUTE_ERROR } from "../session/sessionErrors";
import type { GameConnectionPort } from "./gameConnectionPort";
import { GameSessionState, type SessionControls } from "./gameSessionState";
import type {
  GameplayControlsPreset,
  RouteControlsPreset,
} from "./sessionControls";
import type { subscribeToWagerState } from "./wagerState";

interface SessionEffects {
  batch: <T>(work: () => T) => T;
  controls: SessionControls;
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
  disposeResources(): void;
  setIslandButtonDimmed(value: boolean): void;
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
  const { board, connection } = effects;
  const route = session.activeRouteState;
  let unsubscribe: (() => void) | undefined;

  function clearWagerView() {
    effects.setCurrentWagerMatch(null);
    connection.setWagerViewMatchId(null);
  }

  function startRoute(automatch: boolean) {
    const { mode } = route;
    if (mode === "invite") {
      session.transition({ mode: "onlinePlayer" });
      session.isWaitingForInviteToGetAccepted = automatch;
      effects.applyRouteControlsPreset(
        automatch ? "automatchTransition" : "invite",
      );
      if (automatch) board.runMonsBoardAsDisplayWaitingAnimation();
      else if (!board.hasMonsBoardDisplayAnimationRunning())
        effects.updateSquareTypes();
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
        session.transition({ mode: "watch" });
        effects.scheduleWatchAutomove();
      }
    }

    void board.setupGameInfoElements(mode === "invite");
    if (mode === "snapshot" || mode === "watch") effects.updateScoreAndMoves();
    if (mode === "watch") board.showRandomEmojisForLoopMode();
    effects.syncBotControls();
    if (mode !== "invite") effects.markContentReady(mode === "watch");
  }

  function start(skipAutojoin = false, waitingInviteId?: string) {
    if (session.disposed || unsubscribe)
      throw new Error("game-session-already-used");
    effects.batch(() => {
      session.bindControls(effects.controls);
      effects.setIslandButtonDimmed(false);
      session.beginBoardRender(board.setBoardMetadataDisplaySwapped);
      board.resetPlayersMetadataForSession();
      clearWagerView();
      board.setupBoard();
      board.setPreserveDisplayAnimation(false);
      effects.setupBotStrength();
      board.setBotStrengthControlVisible(false);
      effects.installSeed(route);
      effects.reloadHistory();
      const stop = effects.subscribeToWagerState(() => {
        if (!session.disposed) effects.onWagerChange();
      });
      if (session.disposed) {
        stop();
        return;
      }
      unsubscribe = stop;
      if (skipAutojoin && route.mode === "invite" && route.inviteId) {
        connection.signInIfNeededAndConnectToGame(route.inviteId, false);
      } else {
        connection.setupConnection(false, route);
      }
      startRoute(
        !skipAutojoin && route.autojoin && route.inviteId === waitingInviteId,
      );
    });
  }

  function dispose(next?: RouteState) {
    if (session.disposed) return;
    return effects.batch(() => {
      const automatchTarget = session.isAutomatchTarget(next);
      const automatch =
        automatchTarget && session.isWaitingForInviteToGetAccepted;
      const waiting = board.hasMonsBoardDisplayAnimationRunning();
      const { mode } = route;
      const manual =
        waiting &&
        (mode === "home" || mode === "event") &&
        next?.mode === "invite" &&
        !next.autojoin &&
        !!next.inviteId &&
        connection.hasPendingInviteCreationFor(next.inviteId);
      const preserveAnimation = automatchTarget || manual;

      unsubscribe?.();
      unsubscribe = undefined;
      session.dispose();
      effects.disposeResources();
      board.setBoardMetadataDisplaySwapped(false);
      board.resetLocalHumanSeriesOpponentAvatar();
      board.setBoardFlipped(false);
      effects.setIslandButtonDimmed(automatch);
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
      return automatch ? (next?.inviteId ?? undefined) : undefined;
    });
  }

  function prepareCompletedMove() {
    if (!session.isOnlineGame && !session.didStartLocalGame) {
      effects.batch(() => {
        effects.initializeLocalSeries();
        effects.dismissNotificationBanner();
        session.didStartLocalGame = true;
        effects.applyGameplayControlsPreset("firstMove");
      });
    }
    session.currentInputs = [];
  }

  return { start, dispose, prepareCompletedMove };
}

type SessionController = Pick<
  ReturnType<typeof createGameSessionLifecycle>,
  "start" | "dispose"
>;

export function createGameSessionHost<T extends SessionController>(
  createController: (session: GameSessionState) => T,
) {
  let current: T | null = null;

  function disposeGameSession(next?: RouteState) {
    const previous = current;
    current = null;
    return previous?.dispose(next);
  }

  async function go(
    route: RouteState,
    skipAutojoin = false,
    waitingInviteId?: string,
  ) {
    if (current)
      waitingInviteId = disposeGameSession(skipAutojoin ? undefined : route);
    const controller = createController(new GameSessionState(route));
    current = controller;
    try {
      controller.start(skipAutojoin, waitingInviteId);
    } catch (error) {
      if (current === controller) disposeGameSession();
      throw error;
    }
  }

  return {
    get current() {
      return current;
    },
    go,
    disposeGameSession,
  };
}
