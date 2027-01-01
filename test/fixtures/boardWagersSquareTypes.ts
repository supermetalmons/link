import { getBoardPatternSquareColorKey as getColor } from "../../src/game/boardSquareTypes";
import { environment } from "./boardWagersEnvironment";
export * from "../../src/game/boardSquareTypes";

export const getBoardPatternSquareColorKey: typeof getColor = (...args) => {
  environment.boardSquareColorReads++;
  return getColor(...args);
};
