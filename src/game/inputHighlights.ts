import type { Game } from "mons-rules";
import { colors } from "../content/boardStyles";
import { Highlight, HighlightKind, Location } from "../utils/gameModels";
import type { InputPreview } from "./localMoves";

export function inputHighlights(
  game: Game,
  preview: Exclude<InputPreview, { kind: "invalid" }>,
  selected: readonly Location[],
  hasBasePlaceholder: (location: Location) => boolean,
): Highlight[] {
  if (preview.kind === "awaiting-start") {
    return preview.positions.map(
      ({ row, column }) =>
        new Highlight(
          new Location(row, column),
          HighlightKind.StartFromSuggestion,
          colors.startFromSuggestion,
        ),
    );
  }

  const action = preview.options.at(-1)?.action;
  const selectedColor =
    action === "demon-additional-step"
      ? colors.attackTarget
      : action === "spirit-target-move"
        ? colors.spiritTarget
        : colors.selectedItem;
  const highlights = selected.map(
    (at, index) =>
      new Highlight(
        at,
        HighlightKind.Selected,
        index === 0 ? colors.selectedItem : selectedColor,
      ),
  );

  const target = (occupied: boolean) =>
    occupied ? HighlightKind.TargetSuggestion : HighlightKind.EmptySquare;
  for (const { input, action } of preview.options) {
    if (input.kind !== "position") continue;
    const at = new Location(input.position.row, input.position.column);
    switch (action) {
      case "mon-move":
      case "spirit-target-move":
        highlights.push(
          new Highlight(
            at,
            target(!!game.itemAt(input.position) || hasBasePlaceholder(at)),
            action === "mon-move" ? colors.destination : colors.spiritTarget,
          ),
        );
        break;
      case "mana-move":
        highlights.push(
          new Highlight(
            at,
            target(!!game.itemAt(input.position)),
            colors.destination,
          ),
        );
        break;
      case "demon-additional-step":
        highlights.push(
          new Highlight(
            at,
            target(hasBasePlaceholder(at)),
            colors.attackTarget,
          ),
        );
        break;
      case "spirit-target-capture":
        highlights.push(
          new Highlight(
            at,
            HighlightKind.TargetSuggestion,
            colors.spiritTarget,
          ),
        );
        break;
      case "mystic-action":
      case "demon-action":
      case "bomb-attack":
        highlights.push(
          new Highlight(
            at,
            HighlightKind.TargetSuggestion,
            colors.attackTarget,
          ),
        );
        break;
    }
  }
  return highlights;
}
