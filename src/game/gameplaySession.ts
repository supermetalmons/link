import type * as MonsRules from "mons-rules";
import {
  createGameModelForStoredVariant,
  normalizeStoredGameVariant,
  type GameSeed,
  type StoredGameVariant,
} from "./gameVariants";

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
  function installCurrentGameModel(game: MonsRules.Game) {
    deps.currentGameVariant = normalizeStoredGameVariant(game.variant);
    deps.remoteMoveSync.clearHistories();
    deps.game = game;
  }

  function applyGameSeedToCurrentGame(seed: GameSeed) {
    const game = createGameModelForStoredVariant(seed.gameVariant);
    installCurrentGameModel(game);
    return game;
  }

  return { applyGameSeedToCurrentGame, installCurrentGameModel };
}
