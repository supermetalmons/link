import type * as MonsRules from "mons-rules";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";
import type { GameControlsContext } from "./gameControlsModel";
import {
  createGameModelForStoredVariant,
  normalizeStoredGameVariant,
  type GameSeed,
  type StoredGameVariant,
} from "./gameVariants";

interface GameSessionContextDependencies {
  connection: Pick<GameConnectionPort, "rematchSeriesEndIsIndicated">;
  session: GameSessionState;
  watchOnlyListeners: ReadonlySet<(value: boolean) => void>;
  isGameWithBot: boolean;
  isOnlineGame: boolean;
  isWaitingForRematchResponse: boolean;
  isWatchOnly: boolean;
  puzzleMode: boolean;
  getCurrentSessionId(): number;
  isGameConnectionBound(): boolean;
  updateGameControlsContext(context: GameControlsContext): void;
}

export function createGameSessionContext(deps: GameSessionContextDependencies) {
  const { connection, session, watchOnlyListeners } = deps;
  function publishGameControlsContext() {
    deps.updateGameControlsContext({
      sessionId: deps.getCurrentSessionId(),
      isOnlineGame: deps.isOnlineGame,
      isWatchOnly: deps.isWatchOnly,
      isGameWithBot: deps.isGameWithBot,
      puzzleMode: deps.puzzleMode,
      isGameOver: session.isGameOver,
      boardViewMode: session.boardViewMode,
      isSeriesEnded:
        deps.isGameConnectionBound() &&
        !!connection.rematchSeriesEndIsIndicated(),
      selectedPuzzleId: deps.puzzleMode
        ? (session.selectedProblem?.id ?? null)
        : null,
    });
  }

  const setWatchOnlyState = (value: boolean) => {
    if (deps.isWatchOnly === value) {
      return;
    }
    deps.isWatchOnly = value;
    publishGameControlsContext();
    watchOnlyListeners.forEach((listener) => listener(value));
  };

  function resetMatchConnectionFlags(waitingForRematch: boolean) {
    session.isReconnect = waitingForRematch;
    session.didConnect = false;
    session.isWaitingForInviteToGetAccepted = false;
    deps.isWaitingForRematchResponse = waitingForRematch;
  }
  return {
    publishGameControlsContext,
    resetMatchConnectionFlags,
    setWatchOnlyState,
  };
}

interface GameModelControllerDependencies {
  remoteMoveSync: Pick<
    ReturnType<
      typeof import("./remoteMoveSyncController").createRemoteMoveSyncController
    >,
    "clearHistories"
  >;
  currentGameVariant: StoredGameVariant;
  game: MonsRules.Game;
}

export function createGameModelController(
  deps: GameModelControllerDependencies,
) {
  const { remoteMoveSync } = deps;
  const setCurrentVariant = (gameVariant: unknown): StoredGameVariant => {
    const normalizedVariant = normalizeStoredGameVariant(gameVariant);
    deps.currentGameVariant = normalizedVariant;
    return normalizedVariant;
  };

  const applyGameSeedToCurrentGame = (seed: GameSeed): MonsRules.Game => {
    setCurrentVariant(seed.gameVariant);
    remoteMoveSync.clearHistories();
    deps.game = createGameModelForStoredVariant(seed.gameVariant);
    return deps.game;
  };

  const installCurrentGameModel = (gameModel: MonsRules.Game): void => {
    setCurrentVariant(gameModel.variant);
    remoteMoveSync.clearHistories();
    deps.game = gameModel;
  };
  return { applyGameSeedToCurrentGame, installCurrentGameModel };
}
