import * as MonsRules from "mons-rules";
import {
  createGameVariantHelpers,
  type GameSeed as SharedGameSeed,
  type StoredGameVariant as SharedStoredGameVariant,
} from "@mons/shared/game-variants";

export type StoredGameVariant = SharedStoredGameVariant<
  typeof MonsRules.GameVariant
>;
export type GameSeed = SharedGameSeed<StoredGameVariant>;

const gameVariantHelpers = createGameVariantHelpers(MonsRules);

export const {
  buildDeterministicGameSeed,
  buildGameSeedForStoredVariant,
  buildRandomGameSeed,
  createGameModelForStoredVariant,
  getAllGameVariantNames,
  getStoredGameVariantForPersistence,
  legacyDefaultGameVariant,
  normalizeStoredGameVariant,
} = gameVariantHelpers;

export const gameModelFromFen = (fen: unknown): MonsRules.Game | null => {
  if (typeof fen !== "string") {
    return null;
  }
  try {
    return MonsRules.Game.fromFen(fen) ?? null;
  } catch {
    return null;
  }
};
