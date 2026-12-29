import type { BoardRenderer } from "./board";
import type { RouteState } from "../navigation/routeState";
import { INVALID_SNAPSHOT_ROUTE_ERROR } from "../session/sessionErrors";
import type { GameConnectionPort } from "./gameConnectionPort";
import { GameSessionState, type SessionControls } from "./gameSessionState";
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
    BoardRenderer,
    | "hasMonsBoardDisplayAnimationRunning"
    | "runMonsBoardAsDisplayWaitingAnimation"
    | "dispose"
    | "setupBoard"
    | "setupGameInfoElements"
    | "setBoardMetadataDisplaySwapped"
    | "setBotStrengthControlVisible"
    | "showRandomEmojisForLoopMode"
    | "resetPlayersMetadataForSession"
  >;
  disposeResources(): void;
  dismissNotificationBanner(): void;
  reloadHistory(): void;
  subscribeToWagerState: typeof subscribeToWagerState;
  onWagerChange(): void;
  setCurrentWagerMatch(matchId: null): void;
  setupBotStrength(): void;
  installSeed(route: RouteState): void;
  loadSnapshot(fen: string): { isGameOver: boolean } | null;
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
      const waiting = automatch || board.hasMonsBoardDisplayAnimationRunning();
      if (waiting) session.boardView.showWaiting();
      session.transition({
        mode: "onlinePlayer",
        phase: automatch ? "automatch" : "invite",
      });
      session.isWaitingForInviteToGetAccepted = automatch;
      if (automatch) board.runMonsBoardAsDisplayWaitingAnimation();
      else if (!waiting) effects.updateSquareTypes();
    } else {
      const snapshot =
        mode === "snapshot"
          ? effects.loadSnapshot(route.snapshotId ?? "")
          : null;
      if (mode === "snapshot" && !snapshot) {
        throw new Error(INVALID_SNAPSHOT_ROUTE_ERROR);
      }
      const lobby = mode === "home" || mode === "event";
      if (lobby) effects.initializeLocalSeries();
      effects.renderPieces();
      effects.updateSquareTypes();
      if (!lobby) session.didStartLocalGame = true;
      session.transition({
        phase: lobby ? "lobby" : snapshot ? "snapshot" : "playing",
        isGameOver: snapshot?.isGameOver ?? false,
      });
      if (mode === "watch") {
        session.transition({ mode: "watch" });
        effects.scheduleWatchAutomove();
      }
    }

    board.setupGameInfoElements(mode === "invite");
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
      session.beginBoardRender(board.setBoardMetadataDisplaySwapped);
      board.resetPlayersMetadataForSession();
      clearWagerView();
      board.setupBoard();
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
      session.dispose(automatch);
      effects.disposeResources();
      clearWagerView();
      board.dispose(preserveAnimation ? next?.inviteId : null);
      effects.resetBoardVariant(preserveAnimation, waiting);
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
        session.transition({ phase: "playing" });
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
