import type { Color } from "mons-rules";

type ResignationContext = {
  sender: Color | "self";
  playerSideColor: Color;
  isGameOver: boolean;
  hasWinner: boolean;
  onConnect: boolean;
  isWatchOnly: boolean;
};

export function resolveResignation({
  sender,
  playerSideColor,
  isGameOver,
  hasWinner,
  onConnect,
  isWatchOnly,
}: ResignationContext) {
  if (isGameOver) return null;
  if (hasWinner) return { kind: "existing-winner" } as const;

  const self = sender === "self";
  return {
    kind: "resigned",
    color: self ? playerSideColor : sender,
    animateWager: !onConnect,
    result: self ? "defeat" : onConnect ? null : "victory",
    shouldFinishMatch: self || (!onConnect && !isWatchOnly),
  } as const;
}
