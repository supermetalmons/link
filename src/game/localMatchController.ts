import * as MonsRules from "mons-rules";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";
import type { GameSeed } from "./gameVariants";
import type { StoredGameVariant } from "./gameVariants";
import type { Problem } from "../content/problems";
import { legacyDefaultGameVariant } from "./gameVariants";

type LocalMatchDependencies = Pick<
  typeof import("../ui/controls/bottomControlsPort"),
  | "setEndMatchConfirmed"
  | "setEndMatchVisible"
  | "showVoiceReactionButton"
  | "showWaitingStateText"
> & {
  Board: Pick<
    typeof import("./board"),
    "resetForNewGame" | "setBoardFlipped" | "showOpponentAsBotPlayer"
  >;
  matchTimers: Pick<
    ReturnType<
      typeof import("./matchTimerController").createMatchTimerController
    >,
    "reset"
  >;
  rematchViewing: Pick<
    ReturnType<typeof import("./rematchViewing").createRematchViewing>,
    "advanceLocalSeries" | "getLocalSeriesDescriptor"
  >;
  remoteMoveSync: Pick<
    ReturnType<
      typeof import("./remoteMoveSyncController").createRemoteMoveSyncController
    >,
    "resetProgress"
  >;
  session: GameSessionState;
  botPlayerColor: MonsRules.Color;
  currentGameVariant: StoredGameVariant;
  game: MonsRules.Game;
  isGameWithBot: boolean;
  playerSideColor: MonsRules.Color;
  activeBoardShouldBeFlipped(): boolean;
  applyGameSeedToCurrentGame(seed: GameSeed): void;
  applyGameplayControlsPreset(preset: "puzzle" | "localMatch"): void;
  automove(): void;
  baseBoardShouldBeFlipped(): boolean;
  batchGameControlsUpdates<T>(work: () => T): T;
  buildGameSeedForStoredVariant(variant: unknown): GameSeed;
  buildRandomGameSeed(): GameSeed;
  canTrackLocalRematchSeries(): boolean;
  dismissNotificationBannerIfNeeded(): void;
  ensureLocalRematchSeriesInitialized(): void;
  prepareForNewLocalLiveMatch(): void;
  publishGameControlsContext(): void;
  resetMatchConnectionFlags(waiting: boolean): void;
  setNewBoard(flashback: boolean): void;
  syncInviteBotIntoLocalGameButton(): void;
  triggerMoveHistoryPopupReload(): void;
  updateUndoButtonBasedOnGameState(): void;
};

export function createLocalMatch(deps: LocalMatchDependencies) {
  const { Board, matchTimers, rematchViewing, remoteMoveSync, session } = deps;
  function localColorFromMonsColor(
    color: MonsRules.Color | undefined,
  ): "white" | "black" | null {
    if (color === MonsRules.Color.White) {
      return "white";
    }
    if (color === MonsRules.Color.Black) {
      return "black";
    }
    return null;
  }

  function advanceLocalRematchSeriesToNextMatch() {
    if (!deps.canTrackLocalRematchSeries()) {
      return;
    }
    rematchViewing.advanceLocalSeries({
      gameVariant: deps.currentGameVariant,
      gameModel: deps.game,
      boardFlipped: deps.baseBoardShouldBeFlipped(),
      resignedColor: localColorFromMonsColor(session.resignedColor),
    });
  }

  function initializeLocalMatch(mode: "local" | "bot") {
    deps.prepareForNewLocalLiveMatch();
    session.botScoreReactionPlayedTurns.clear();
    session.isGameOver = false;
    deps.resetMatchConnectionFlags(false);
    session.flashbackMode = false;
    session.clearInputsAndResult();
    session.isInviteBotIntoLocalGameUnavailable = mode === "bot";
    session.didMakeFirstLocalPlayerMoveOnLocalBoard = false;
    session.didStartLocalGame = true;
    deps.isGameWithBot = mode === "bot";
    remoteMoveSync.resetProgress();
    matchTimers.reset(null);
    deps.publishGameControlsContext();
    deps.applyGameplayControlsPreset("localMatch");
  }

  function startFreshLocalMatch() {
    return deps.batchGameControlsUpdates(() => {
      deps.ensureLocalRematchSeriesInitialized();
      const activeLocalMatchIndex =
        rematchViewing
          .getLocalSeriesDescriptor()
          ?.matches.find((match) => match.isActiveMatch)?.index ?? -1;
      const playerStartsAsBlackInThisMatch =
        activeLocalMatchIndex >= 0 && activeLocalMatchIndex % 2 === 1;
      deps.playerSideColor = playerStartsAsBlackInThisMatch
        ? MonsRules.Color.Black
        : MonsRules.Color.White;
      initializeLocalMatch("local");
      deps.showVoiceReactionButton(false);
      deps.setEndMatchVisible(false);
      deps.setEndMatchConfirmed(false);
      deps.showWaitingStateText("");
      Board.setBoardFlipped(deps.activeBoardShouldBeFlipped());
      Board.resetForNewGame();
      deps.applyGameSeedToCurrentGame(
        deps.buildGameSeedForStoredVariant(legacyDefaultGameVariant),
      );
      deps.setNewBoard(false);
      deps.updateUndoButtonBasedOnGameState();
      deps.syncInviteBotIntoLocalGameButton();
      deps.triggerMoveHistoryPopupReload();
    });
  }

  function startBotMatch(botColor: MonsRules.Color) {
    return deps.batchGameControlsUpdates(() => {
      const nextSeed = deps.buildRandomGameSeed();
      deps.ensureLocalRematchSeriesInitialized();
      initializeLocalMatch("bot");
      Board.setBoardFlipped(botColor === MonsRules.Color.White);
      Board.showOpponentAsBotPlayer();
      Board.resetForNewGame();
      deps.applyGameSeedToCurrentGame(nextSeed);
      deps.setNewBoard(false);
      deps.botPlayerColor = botColor;
      deps.playerSideColor =
        botColor === MonsRules.Color.White
          ? MonsRules.Color.Black
          : MonsRules.Color.White;
      deps.showVoiceReactionButton(true);
      session.lastBotMoveTimestamp = 0;
      deps.updateUndoButtonBasedOnGameState();
      deps.syncInviteBotIntoLocalGameButton();
      if (deps.game.activeColor === deps.botPlayerColor) {
        deps.automove();
      }
    });
  }

  function didClickStartBotGameButton() {
    deps.dismissNotificationBannerIfNeeded();
    startBotMatch(MonsRules.Color.White);
  }
  return {
    advanceLocalRematchSeriesToNextMatch,
    didClickStartBotGameButton,
    startBotMatch,
    startFreshLocalMatch,
  };
}

type RematchActionDependencies = Pick<
  typeof import("../ui/controls/bottomControlsPort"),
  "setEndMatchVisible"
> & {
  connection: Pick<GameConnectionPort, "sendRematchProposal">;
  session: GameSessionState;
  botPlayerColor: MonsRules.Color;
  isGameWithBot: boolean;
  isOnlineGame: boolean;
  isWaitingForRematchResponse: boolean;
  puzzleMode: boolean;
  advanceLocalRematchSeriesToNextMatch(): void;
  batchGameControlsUpdates<T>(work: () => T): T;
  canEndOnlineMatch(): boolean;
  canTrackLocalRematchSeries(): boolean;
  enterWaitingLiveView(): void;
  getNextProblem(id: string): Problem | undefined | null;
  showNextProblem(problem: Problem): void;
  startBotMatch(color: MonsRules.Color): void;
  startFreshLocalMatch(): void;
  transitionToHome(options: { forceMatchScopeReset: true }): void;
};

export function createRematchAction(deps: RematchActionDependencies) {
  const { connection, session } = deps;
  function didConfirmRematchProposal(): boolean {
    return deps.batchGameControlsUpdates(() => {
      if (session.isReconnect && !session.didConnect) {
        return false;
      }
      if (deps.puzzleMode) {
        const nextProblem = deps.getNextProblem(session.selectedProblem!.id);
        if (nextProblem) {
          deps.showNextProblem(nextProblem);
          return true;
        }
      }

      if (deps.isGameWithBot) {
        deps.advanceLocalRematchSeriesToNextMatch();
        const nextBotColor =
          deps.botPlayerColor === MonsRules.Color.White
            ? MonsRules.Color.Black
            : MonsRules.Color.White;
        deps.startBotMatch(nextBotColor);
        return true;
      }

      if (!deps.isOnlineGame) {
        if (deps.canTrackLocalRematchSeries()) {
          deps.advanceLocalRematchSeriesToNextMatch();
          deps.startFreshLocalMatch();
          return true;
        }
        void deps.transitionToHome({ forceMatchScopeReset: true });
        return true;
      }

      if (deps.isWaitingForRematchResponse || !deps.canEndOnlineMatch())
        return false;
      return connection.sendRematchProposal(() => {
        deps.isWaitingForRematchResponse = true;
        deps.enterWaitingLiveView();
        deps.setEndMatchVisible(false);
      });
    });
  }
  return { didConfirmRematchProposal };
}
