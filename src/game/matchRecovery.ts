import type { BoardRenderer } from "./board";
import type * as MonsRules from "mons-rules";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";
import type { Match } from "../connection/connectionModels";

type MatchRecoveryDependencies = {
  hideTimerButtons(): void;
  Board: Pick<
    BoardRenderer,
    | "hideTimerCountdownDigits"
    | "recalculateDisplayNames"
    | "setBoardFlipped"
    | "stopMonsBoardAsDisplayAnimations"
    | "updateEmojiAndAuraIfNeeded"
  >;
  connection: Pick<GameConnectionPort, "getActiveMatchId">;
  matchTimers: Pick<
    ReturnType<
      typeof import("./matchTimerController").createMatchTimerController
    >,
    "clearCooldown" | "setStash" | "update"
  >;
  rematchViewing: Pick<
    ReturnType<typeof import("./rematchViewing").createRematchViewing>,
    "cancelPendingSelection" | "clearSelection"
  >;
  session: GameSessionState;
  game: MonsRules.Game;
  playerSideColor: MonsRules.Color;
  activeBoardShouldBeFlipped(): boolean;
  applyWagerState(): void;
  batchGameControlsUpdates<T>(work: () => T): T;
  clearBoardViewInputs(): void;
  gameModelFromFen(fen: string): MonsRules.Game | null;
  handleResignStatus(
    onConnect: boolean,
    sender: MonsRules.Color | "self",
  ): void;
  installCurrentGameModel(game: MonsRules.Game): void;
  markKnownWagerInitialStateReceived(): void;
  markMainGameError(): void;
  nextBoardRenderSession(): number;
  preloadRematchScoresAfterGameLoaded(): void;
  resetForOnlineRematch(): void;
  installLiveMatch(matchId: string): void;
  shouldPreserveHistoricalViewForCurrentInvite(matchId: string): boolean;
  verifyMovesIfNeeded(
    matchId: string,
    flatMovesString: unknown,
    color: string,
  ): void;
};

export function createMatchRecovery(deps: MatchRecoveryDependencies) {
  const { Board, connection, matchTimers, rematchViewing, session } = deps;
  function setGameLoadStatus(status: "not-found" | "retrying" | "unavailable") {
    return deps.batchGameControlsUpdates(() => {
      session.isWaitingForInviteToGetAccepted = false;
      session.isReconnect = true;
      session.didConnect = false;
      if (status !== "retrying") {
        rematchViewing.cancelPendingSelection();
        Board.stopMonsBoardAsDisplayAnimations();
        deps.clearBoardViewInputs();
        matchTimers.clearCooldown();
        Board.hideTimerCountdownDigits();
        deps.hideTimerButtons();
      }
      session.transition({ loadStatus: status });
      deps.markMainGameError();
    });
  }

  function didRecoverMyMatch(
    match: Match,
    matchId: string,
    previousMatchId: string | null,
    paired = false,
  ) {
    return deps.batchGameControlsUpdates(() => {
      const activeMatchId = connection.getActiveMatchId();
      if (!activeMatchId || activeMatchId !== matchId) {
        return;
      }
      deps.clearBoardViewInputs();
      const shouldRenderLiveBoard =
        !deps.shouldPreserveHistoricalViewForCurrentInvite(matchId);
      session.isReconnect = true;
      session.didConnect = false;
      const installed = session.boardView.liveMatchId;
      const previous = previousMatchId ?? installed;
      const changedRound = previous !== null && previous !== matchId;
      const changedSeat =
        (installed ?? previousMatchId) === matchId &&
        deps.playerSideColor !== match.color;
      const awaitingReplacement =
        paired && installed !== null && (installed !== matchId || changedSeat);
      const wasWatching = session.isWatchOnly;
      if (!awaitingReplacement) deps.playerSideColor = match.color;
      if (paired)
        session.admitOnlineBoard("onlinePlayer", changedRound, changedSeat);
      else session.transition({ mode: "onlinePlayer", loadStatus: "ready" });
      if (wasWatching || awaitingReplacement || session.boardView.archive)
        Board.recalculateDisplayNames();
      const recoveredGame = paired ? null : deps.gameModelFromFen(match.fen);
      if (!paired && !recoveredGame) return;

      if (changedRound) deps.resetForOnlineRematch();

      if (!recoveredGame) {
        if (match.timer.state !== "finished")
          matchTimers.setStash(matchId, match.color, match.timer);
        if (shouldRenderLiveBoard && !awaitingReplacement)
          Board.updateEmojiAndAuraIfNeeded(match.emojiId, match.aura, false);
        return;
      }

      if (shouldRenderLiveBoard) {
        rematchViewing.clearSelection();
        session.boardView.showLive();
        session.refreshControls();
        deps.nextBoardRenderSession();
      }
      deps.installLiveMatch(matchId);
      session.botScoreReactionPlayedTurns.clear();
      deps.installCurrentGameModel(recoveredGame);
      if (shouldRenderLiveBoard) {
        Board.setBoardFlipped(deps.activeBoardShouldBeFlipped());
      }
      if (deps.game.winner !== undefined) {
        session.transition({ isGameOver: true });
        Board.hideTimerCountdownDigits();
      }
      deps.verifyMovesIfNeeded(matchId, match.flatMovesString, match.color);
      if (shouldRenderLiveBoard) {
        Board.updateEmojiAndAuraIfNeeded(match.emojiId, match.aura, false);
        deps.applyWagerState();
        deps.markKnownWagerInitialStateReceived();
      }

      if (match.status === "surrendered") {
        deps.handleResignStatus(true, match.color);
      }

      matchTimers.update(true, [match], matchId);
      deps.preloadRematchScoresAfterGameLoaded();
    });
  }
  return { setGameLoadStatus, didRecoverMyMatch };
}
