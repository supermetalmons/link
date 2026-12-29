import type { Color, InputResolution, Position } from "mons-rules";
import type { Sound } from "../utils/gameModels";

export type CompletedMove = Extract<InputResolution, { kind: "complete" }>;
export type LocalSource = "manual" | "automove" | "bot";

export type CommittedMove = {
  output: CompletedMove;
} & ({ source: LocalSource; color: Color } | { source: "remote" });

type Animation = {
  kind: "splash" | "electric" | "fire" | "spirit" | "potion" | "explosion";
  at: Position;
};

type MoveContext = {
  isLivePosition: boolean;
  playerColor: Color | null;
  puzzleInProgress: boolean;
};

export function planMoveEffects(
  { output, source }: CommittedMove,
  { isLivePosition, playerColor, puzzleInProgress }: MoveContext,
) {
  const sounds: (keyof typeof Sound)[] = [];
  const animations: Animation[] = [];
  const squares = new Map<string, Position>();
  const traces: { from: Position; to: Position }[] = [];
  let selection: Position | undefined;
  let releaseSelection = source !== "manual";
  let nextTurn = false;
  let winner: Color | undefined;
  let outcome: "move" | "takeback" | "puzzle-failure" = "move";

  function update(at: Position) {
    squares.set(`${at.row},${at.column}`, at);
  }

  function animate(kind: Animation["kind"], at: Position) {
    if (isLivePosition) animations.push({ kind, at });
  }

  for (const event of output.events) {
    if (isLivePosition && "from" in event && event.kind !== "use-potion") {
      update(event.from);
      update(event.to);
      if (
        source !== "manual" &&
        event.kind !== "mon-fainted" &&
        event.kind !== "supermana-back-to-base"
      ) {
        traces.push({ from: event.from, to: event.to });
      }
    } else if (isLivePosition && "at" in event) {
      update(event.at);
    }

    switch (event.kind) {
      case "mon-move":
        sounds.push("Move");
        selection = event.to;
        break;
      case "mana-scored":
        sounds.push(
          event.mana.kind === "supermana" ? "ScoreSupermana" : "ScoreMana",
        );
        animate("splash", event.at);
        releaseSelection = true;
        break;
      case "mystic-action":
        sounds.push("MysticAbility");
        animate("electric", event.to);
        break;
      case "demon-action":
        sounds.push("DemonAbility");
        animate("fire", event.to);
        break;
      case "spirit-target-move":
        sounds.push("SpiritAbility");
        animate("spirit", event.to);
        break;
      case "pickup-bomb":
        sounds.push("PickupBomb");
        releaseSelection = true;
        break;
      case "use-potion":
        animate("potion", event.from);
        break;
      case "pickup-potion":
        sounds.push("PickupPotion");
        releaseSelection = true;
        break;
      case "pickup-mana":
        sounds.push("ManaPickUp");
        break;
      case "bomb-attack":
        sounds.push("Bomb");
        animate("explosion", event.to);
        break;
      case "bomb-explosion":
        sounds.push("Bomb");
        animate("explosion", event.at);
        break;
      case "next-turn":
        if (puzzleInProgress) {
          outcome = "puzzle-failure";
        } else {
          sounds.push("EndTurn");
          nextTurn = true;
        }
        break;
      case "takeback":
        outcome = "takeback";
        break;
      case "game-over":
        winner = event.winner;
        sounds.push(
          playerColor === null || winner === playerColor ? "Victory" : "Defeat",
        );
        break;
    }
    if (outcome !== "move") break;
  }

  return {
    outcome,
    sounds,
    animations,
    squares: [...squares.values()],
    traces,
    selection: isLivePosition && !releaseSelection ? selection : undefined,
    nextTurn,
    winner,
  };
}
