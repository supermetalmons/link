import type * as MonsRules from "mons-rules";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";
import type { InitialGameHydration } from "./matchHydration";
import type { Match, OwnMatchUpdate } from "../connection/connectionModels";

import { createRemoteMoveSyncController } from "./remoteMoveSyncController";

export function createMatchReplay(deps: {
  getGame(): MonsRules.Game;
  connection: Pick<GameConnectionPort, "getActiveMatchId">;
  session: GameSessionState;
  getSessionGuard(): () => boolean;
  applyOutput(
    takebacks: readonly string[],
    fen: string,
    output: MonsRules.InputResolution,
    remote: boolean,
    bot: boolean,
  ): void;
}) {
  return createRemoteMoveSyncController({
    getGame: deps.getGame,
    getActiveMatchId: () => deps.connection.getActiveMatchId(),
    createSessionGuard: deps.getSessionGuard,
    isGameOver: () => deps.session.isGameOver,
    onReplayOutput: (output) => deps.applyOutput([], "", output, true, false),
  });
}

type MatchUpdatesDependencies = Pick<
  typeof import("../ui/controls/bottomControlsPort"),
  | "setAutomatchVisible"
  | "setAutomoveActionEnabled"
  | "setAutomoveActionVisible"
  | "setBotGameOptionVisible"
  | "setInviteLinkActionVisible"
  | "setNavigationListButtonVisible"
  | "showMoveHistoryButton"
> & {
  Board: Pick<
    typeof import("./board"),
    | "setupPlayerId"
    | "stopMonsBoardAsDisplayAnimations"
    | "updateEmojiAndAuraIfNeeded"
  >;
  connection: Pick<GameConnectionPort, "getActiveMatchId">;
  matchTimers: Pick<
    ReturnType<
      typeof import("./matchTimerController").createMatchTimerController
    >,
    "setStash" | "update"
  >;
  remoteMoveSync: Pick<
    ReturnType<typeof createRemoteMoveSyncController>,
    | "drain"
    | "getSurrenderedMatchWhenDrained"
    | "remember"
    | "setProcessedCount"
  >;
  session: GameSessionState;
  game: MonsRules.Game;
  isWaitingForRematchResponse: boolean;
  isWatchOnly: boolean;
  playerSideColor: MonsRules.Color;
  applyWagerState(): void;
  batchGameControlsUpdates<T>(work: () => T): T;
  clearBoardViewInputs(): void;
  didConnectTo(
    match: Match,
    playerUid: string,
    matchId: string,
    hydration: InitialGameHydration,
  ): void;
  ensureBoardViewInvariants(source: string): void;
  getSessionGuard(): () => boolean;
  handleResignStatus(
    onConnect: boolean,
    sender: MonsRules.Color | "self",
    shouldRenderLiveBoard?: boolean,
  ): void;
  isObservedMatchOpponentSide(
    match: Match,
    playerUid: string,
    matchId: string,
  ): boolean;
  markMainGameContentReady(canPlay: boolean): void;
  playConnectionSound(): void;
  prepareInitialGameHydration(
    match: Match,
    matchId: string,
  ): InitialGameHydration | null;
  prepareLiveBoardView(mode: "activeLive" | "waitingLive"): void;
  publishGameControlsContext(): void;
  syncOnlineRematchControls(): void;
  syncWagerOutcome(): void;
  triggerMoveHistoryPopupReload(): void;
  updateUndoButtonBasedOnGameState(): void;
};

export function createMatchUpdates(deps: MatchUpdatesDependencies) {
  const { Board, connection, matchTimers, remoteMoveSync, session } = deps;
  function didReceiveMatchUpdates(
    matches: ReadonlyMap<string, Match>,
    matchId: string,
    isActive: () => boolean,
    ownUpdate?: OwnMatchUpdate,
  ): void {
    if (!isActive() || connection.getActiveMatchId() !== matchId) return;
    const sessionGuard = deps.getSessionGuard();
    if (ownUpdate) {
      const { match, movesAdvanced } = ownUpdate;
      matchTimers.setStash(matchId, match.color, match.timer);
      if (
        session.didConnect &&
        !session.isGameOver &&
        (movesAdvanced || match.status === "surrendered")
      ) {
        deps.clearBoardViewInputs();
        remoteMoveSync.remember(match, matchId);
      }
    }
    for (const match of matches.values()) {
      remoteMoveSync.remember(match, matchId);
    }
    for (const [playerId, match] of matches) {
      if (!isActive() || !sessionGuard()) return;
      didReceiveMatchUpdate(match, playerId, matchId);
    }
  }

  function didReceiveMatchUpdate(
    match: Match,
    matchPlayerUid: string,
    matchId: string,
  ) {
    const activeMatchId = connection.getActiveMatchId();
    if (!activeMatchId || activeMatchId !== matchId) {
      return;
    }
    const sessionGuard = deps.getSessionGuard();
    deps.ensureBoardViewInvariants("didReceiveMatchUpdate:start");
    if (!session.didConnect) {
      return deps.batchGameControlsUpdates(() => {
        const hydration = deps.prepareInitialGameHydration(match, matchId);
        if (!hydration) {
          return;
        }
        session.isWaitingForInviteToGetAccepted = false;
        session.resetReconnectRequest();
        if (session.boardViewMode !== "historicalView") {
          Board.stopMonsBoardAsDisplayAnimations();
          deps.setAutomoveActionVisible(false);
          deps.showMoveHistoryButton(false);
          deps.setInviteLinkActionVisible(false);
          deps.setAutomatchVisible(false);
          deps.setBotGameOptionVisible(false);
          deps.setNavigationListButtonVisible(false);
        }
        const wasWaitingForRematchResponse = deps.isWaitingForRematchResponse;
        deps.isWaitingForRematchResponse = false;
        if (
          wasWaitingForRematchResponse &&
          session.boardViewMode === "historicalView"
        ) {
          deps.prepareLiveBoardView("activeLive");
        }
        deps.didConnectTo(match, matchPlayerUid, matchId, hydration);
        if (hydration.kind === "provisional") {
          remoteMoveSync.setProcessedCount(
            match.color,
            movesCountOfMatch(match),
          );
        }
        remoteMoveSync.remember(match, matchId);
        session.didConnect = true;
        deps.markMainGameContentReady(
          !deps.isWatchOnly &&
            !session.isGameOver &&
            deps.game.winner === undefined,
        );
        if (session.isReconnect) {
          deps.updateUndoButtonBasedOnGameState();
          if (
            !deps.isWatchOnly &&
            !session.isGameOver &&
            deps.game.winner === undefined
          ) {
            deps.setAutomoveActionEnabled(true);
          }
        }
        deps.syncOnlineRematchControls();
        if (
          (!session.isReconnect || wasWaitingForRematchResponse) &&
          !session.isGameOver &&
          !deps.isWatchOnly
        ) {
          deps.playConnectionSound();
        }
        return;
      });
    }

    if (!remoteMoveSync.remember(match, matchId)) {
      return;
    }
    const shouldRenderLiveBoard = session.boardViewMode !== "historicalView";
    const isOpponentSide = deps.isObservedMatchOpponentSide(
      match,
      matchPlayerUid,
      matchId,
    );
    if (shouldRenderLiveBoard) {
      Board.setupPlayerId(matchPlayerUid, isOpponentSide);
      Board.updateEmojiAndAuraIfNeeded(
        match.emojiId,
        match.aura,
        isOpponentSide,
      );
      deps.applyWagerState();
      if (session.isGameOver) {
        deps.syncWagerOutcome();
      }
    }

    if (session.isGameOver) {
      return;
    }

    const receivingGame = deps.game;
    const didReplayMoves = remoteMoveSync.drain(matchId, shouldRenderLiveBoard);
    if (
      !sessionGuard() ||
      connection.getActiveMatchId() !== matchId ||
      deps.game !== receivingGame
    ) {
      return;
    }
    if (
      !shouldRenderLiveBoard &&
      didReplayMoves &&
      deps.game.winner !== undefined
    ) {
      session.isGameOver = true;
      deps.publishGameControlsContext();
    }

    const surrenderedMatch = remoteMoveSync.getSurrenderedMatchWhenDrained();
    if (surrenderedMatch) {
      const sender =
        !deps.isWatchOnly && surrenderedMatch.color === deps.playerSideColor
          ? "self"
          : surrenderedMatch.color;
      deps.handleResignStatus(false, sender, shouldRenderLiveBoard);
    }

    if (didReplayMoves || (!shouldRenderLiveBoard && surrenderedMatch)) {
      deps.triggerMoveHistoryPopupReload();
    }
    matchTimers.update(false, match, matchId);
  }

  function movesCountOfMatch(match: Match): number {
    const flatMovesString = match.flatMovesString;
    if (!flatMovesString || flatMovesString === "") {
      return 0;
    }
    let count = 1;
    for (let i = 0; i < flatMovesString.length; i++) {
      if (flatMovesString[i] === "-") {
        count++;
      }
    }
    return count;
  }
  return { didReceiveMatchUpdate, didReceiveMatchUpdates };
}
