import { Game } from "mons-rules/rules";

export function opening(fen = new Game().toFen()) {
  const game = Game.fromFen(fen);
  if (!game) throw new Error("invalid-opening");
  const step = (input: string) => {
    if (game.playFen(input).kind !== "complete")
      throw new Error("invalid-opening-move");
    return { input, fen: game.toFen() };
  };
  const first = step("l10,5;l9,4");
  const second = step("l9,4;l8,5");
  return {
    initial: fen,
    first,
    second,
    both: first.input + "-" + second.input,
  };
}

export const classic = opening();
