import * as MonsRules from "mons-rules";
import { PrimaryActionType } from "../ui/controls/primaryAction";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";
import type { Match } from "../connection/connectionModels";

type MatchRecoveryDependencies = Pick<
  typeof import("../ui/controls/bottomControlsPort"),
  | "disableAndHideUndoResignAndTimerControls"
  | "hideTimerButtons"
  | "setAutomatchVisible"
  | "setAutomatchWaitingState"
  | "setEndMatchVisible"
  | "setHomeVisible"
  | "setInviteLinkActionVisible"
  | "setWatchOnlyVisible"
  | "showPrimaryAction"
  | "showVoiceReactionButton"
  | "showWaitingStateText"
> & {
  Board: Pick<
    typeof import("./board"),
    | "hideTimerCountdownDigits"
    | "setBoardFlipped"
    | "stopMonsBoardAsDisplayAnimations"
    | "updateEmojiAndAuraIfNeeded"
  >;
  connection: Pick<GameConnectionPort, "getActiveMatchId">;
  matchTimers: Pick<
    ReturnType<
      typeof import("./matchTimerController").createMatchTimerController
    >,
    "clearCooldown" | "update"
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
  ensureBoardViewInvariants(source: string): void;
  gameModelFromFen(fen: string): MonsRules.Game | null;
  handleResignStatus(
    onConnect: boolean,
    sender: MonsRules.Color | "self",
    shouldRenderLiveBoard?: boolean,
  ): void;
  installCurrentGameModel(game: MonsRules.Game): void;
  markKnownWagerInitialStateReceived(): void;
  markMainGameError(): void;
  nextBoardRenderSession(): number;
  preloadRematchScoresAfterGameLoaded(): void;
  publishGameControlsContext(): void;
  resetForOnlineRematch(): void;
  resetWagerStateForMatch(matchId: string): void;
  setWatchOnlyState(watch: boolean): void;
  shouldPreserveHistoricalViewForCurrentInvite(): boolean;
  verifyMovesIfNeeded(
    matchId: string,
    flatMovesString: unknown,
    color: string,
  ): void;
};

export function createMatchRecovery(deps: MatchRecoveryDependencies) {
  const { Board, connection, matchTimers, rematchViewing, session } = deps;
  function setGameLoadStatus(
    status: "ready" | "not-found" | "retrying" | "unavailable",
  ) {
    if (status === "ready") return deps.showWaitingStateText("");
    return deps.batchGameControlsUpdates(() => {
      session.isWaitingForInviteToGetAccepted = false;
      session.isReconnect = true;
      session.didConnect = false;
      if (status !== "retrying") {
        rematchViewing.cancelPendingSelection();
        Board.stopMonsBoardAsDisplayAnimations();
        if (status === "not-found") {
          deps.setInviteLinkActionVisible(false);
          deps.setAutomatchWaitingState(false);
          deps.setAutomatchVisible(false);
        }
        deps.clearBoardViewInputs();
        matchTimers.clearCooldown();
        Board.hideTimerCountdownDigits();
        deps.hideTimerButtons();
        deps.disableAndHideUndoResignAndTimerControls();
        deps.setWatchOnlyVisible(false);
        deps.showVoiceReactionButton(false);
        deps.setEndMatchVisible(false);
      }
      deps.showPrimaryAction(PrimaryActionType.None);
      deps.setHomeVisible(true);
      const messages = {
        "not-found": "Game not found.",
        retrying: "",
        unavailable: "Couldn't load this game. Reload to try again.",
      };
      deps.showWaitingStateText(messages[status]);
      deps.markMainGameError();
    });
  }

  function didRecoverMyMatch(
    match: Match,
    matchId: string,
    previousMatchId: string | null,
  ) {
    return deps.batchGameControlsUpdates(() => {
      const activeMatchId = connection.getActiveMatchId();
      if (!activeMatchId || activeMatchId !== matchId) {
        return;
      }
      deps.clearBoardViewInputs();
      deps.ensureBoardViewInvariants("didRecoverMyMatch:before");
      const shouldRenderLiveBoard =
        !deps.shouldPreserveHistoricalViewForCurrentInvite();
      deps.setWatchOnlyState(false);
      deps.setWatchOnlyVisible(false);
      session.isReconnect = true;
      session.didConnect = false;
      deps.playerSideColor =
        match.color === "white" ? MonsRules.Color.White : MonsRules.Color.Black;
      const recoveredGame = deps.gameModelFromFen(match.fen);
      if (!recoveredGame) {
        return;
      }

      if (previousMatchId !== null && previousMatchId !== matchId) {
        deps.resetForOnlineRematch();
        if (shouldRenderLiveBoard) session.flashbackMode = false;
      }

      if (shouldRenderLiveBoard) {
        rematchViewing.clearSelection();
        session.boardViewMode = "activeLive";
        deps.publishGameControlsContext();
        deps.nextBoardRenderSession();
      }
      deps.resetWagerStateForMatch(matchId);
      session.botScoreReactionPlayedTurns.clear();
      deps.installCurrentGameModel(recoveredGame);
      if (shouldRenderLiveBoard) {
        Board.setBoardFlipped(deps.activeBoardShouldBeFlipped());
      }
      if (deps.game.winner !== undefined) {
        deps.disableAndHideUndoResignAndTimerControls();
        Board.hideTimerCountdownDigits();
      }
      deps.verifyMovesIfNeeded(matchId, match.flatMovesString, match.color);
      if (shouldRenderLiveBoard) {
        Board.updateEmojiAndAuraIfNeeded(match.emojiId, match.aura, false);
        deps.applyWagerState();
        deps.markKnownWagerInitialStateReceived();
      }

      if (match.status === "surrendered") {
        deps.handleResignStatus(true, match.color, shouldRenderLiveBoard);
      }

      matchTimers.update(true, match, matchId);
      deps.ensureBoardViewInvariants("didRecoverMyMatch:after");
      deps.preloadRematchScoresAfterGameLoaded();
    });
  }
  return { setGameLoadStatus, didRecoverMyMatch };
}
