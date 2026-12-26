import type * as MonsRules from "mons-rules";
import {
  createGameModelForStoredVariant,
  getAllGameVariantNames,
  type StoredGameVariant,
} from "./gameVariants";
import {
  BOARD_GRID_SIZE,
  BoardSquareType,
  BoardSquareTypeGrid,
  createLegacyBoardSquareTypeGrid,
  getDisplayedBoardSquareType,
} from "./boardSquareTypes";

const displayedBoardSquareTypeListeners = new Set<
  (squareTypes: BoardSquareTypeGrid | null) => void
>();
let displayedBoardSquareTypes: BoardSquareTypeGrid | null = null;
const waitingAnimationBoardSquareTypes = new Map<
  StoredGameVariant,
  BoardSquareTypeGrid
>();
const boardSquareTypeGridsEqual = (
  a: BoardSquareTypeGrid | null,
  b: BoardSquareTypeGrid | null,
): boolean => {
  if (a === b) {
    return true;
  }
  if (!a || !b || a.length !== b.length) {
    return false;
  }
  for (let row = 0; row < a.length; row += 1) {
    const aRow = a[row]!;
    const bRow = b[row]!;
    if (aRow.length !== bRow.length) {
      return false;
    }
    for (let col = 0; col < aRow.length; col += 1) {
      if (aRow[col] !== bRow[col]) {
        return false;
      }
    }
  }
  return true;
};

const normalizeBoardSquareType = (
  square: MonsRules.Square,
): BoardSquareType => {
  switch (square.kind) {
    case "mana-base":
      return "manaBase";
    case "supermana-base":
      return "supermanaBase";
    case "mana-pool":
      return "manaPool";
    case "consumable-base":
      return "consumableBase";
    case "mon-base":
      return "monBase";
    case "regular":
    default:
      return "regular";
  }
};

const buildBoardSquareTypeGrid = (
  gameModel: MonsRules.Game,
): BoardSquareTypeGrid => {
  const squareTypes: BoardSquareTypeGrid = [];
  for (let row = 0; row < BOARD_GRID_SIZE; row += 1) {
    const squareTypeRow: BoardSquareType[] = [];
    for (let col = 0; col < BOARD_GRID_SIZE; col += 1) {
      const square = gameModel.squareAt({ row, column: col });
      squareTypeRow.push(
        getDisplayedBoardSquareType(normalizeBoardSquareType(square), true),
      );
    }
    squareTypes.push(squareTypeRow);
  }
  return squareTypes;
};

const setDisplayedBoardSquareTypes = (
  squareTypes: BoardSquareTypeGrid | null,
) => {
  if (boardSquareTypeGridsEqual(displayedBoardSquareTypes, squareTypes)) {
    return;
  }
  displayedBoardSquareTypes = squareTypes;
  displayedBoardSquareTypeListeners.forEach((listener) =>
    listener(squareTypes),
  );
};

export const updateDisplayedBoardSquareTypes = (
  gameModel: MonsRules.Game | null | undefined,
) => {
  setDisplayedBoardSquareTypes(
    gameModel ? buildBoardSquareTypeGrid(gameModel) : null,
  );
};

const getWaitingAnimationBoardSquareTypes = (
  gameVariant: StoredGameVariant,
): BoardSquareTypeGrid => {
  const cachedSquareTypes = waitingAnimationBoardSquareTypes.get(gameVariant);
  if (cachedSquareTypes) {
    return cachedSquareTypes;
  }

  const gameModel = createGameModelForStoredVariant(gameVariant);
  const squareTypes = buildBoardSquareTypeGrid(gameModel);
  waitingAnimationBoardSquareTypes.set(gameVariant, squareTypes);
  return squareTypes;
};

const getManaBaseLayoutKey = (
  squareTypes: BoardSquareTypeGrid | null,
): string | null => {
  if (!squareTypes) {
    return null;
  }
  const locations: string[] = [];
  squareTypes.forEach((row, rowIndex) => {
    row.forEach((squareType, colIndex) => {
      if (squareType === "manaBase") {
        locations.push(`${rowIndex}:${colIndex}`);
      }
    });
  });
  return locations.length > 0 ? locations.join(",") : null;
};

export function showNextWaitingAnimationBoardVariant() {
  const currentLayout = getManaBaseLayoutKey(displayedBoardSquareTypes);
  const variantsToTry = [...getAllGameVariantNames()];
  while (variantsToTry.length > 0) {
    const variantIndex = Math.floor(Math.random() * variantsToTry.length);
    const [gameVariant] = variantsToTry.splice(variantIndex, 1);
    if (!gameVariant) {
      continue;
    }
    const squareTypes = getWaitingAnimationBoardSquareTypes(gameVariant);
    const candidateLayout = getManaBaseLayoutKey(squareTypes);
    if (!candidateLayout || candidateLayout === currentLayout) {
      continue;
    }
    setDisplayedBoardSquareTypes(squareTypes);
    return;
  }

  if (!currentLayout) {
    setDisplayedBoardSquareTypes(createLegacyBoardSquareTypeGrid());
  }
}

export const subscribeToDisplayedBoardSquareTypes = (
  listener: (squareTypes: BoardSquareTypeGrid | null) => void,
) => {
  displayedBoardSquareTypeListeners.add(listener);
  listener(displayedBoardSquareTypes);
  return () => {
    displayedBoardSquareTypeListeners.delete(listener);
  };
};

export function resetDisplayedBoardSquareTypes(
  preserve: boolean,
  waiting: boolean,
) {
  if (!preserve)
    setDisplayedBoardSquareTypes(
      waiting ? createLegacyBoardSquareTypeGrid() : null,
    );
}
