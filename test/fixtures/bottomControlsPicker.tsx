import type { ComponentProps } from "react";
import type NavigationPicker from "../../src/ui/NavigationPicker";

export default function Picker({
  topGames = [],
  selectedNavigationItemId,
  onSelectGame,
  onSelectProblem,
}: ComponentProps<typeof NavigationPicker>) {
  return (
    <div
      data-testid="navigation-picker"
      style={{ position: "fixed", top: 150, right: 10 }}
      data-selected-navigation-item-id={selectedNavigationItemId}
    >
      <button>Navigation contents</button>
      <button onClick={() => onSelectProblem("test-puzzle")}>
        Open test puzzle
      </button>
      {topGames.map((item) => (
        <button
          key={item.id}
          onClick={() =>
            onSelectGame?.(
              item,
              item.status === "dismissed" ? {} : { status: item.status },
            )
          }
        >
          Open {item.id}
        </button>
      ))}
    </div>
  );
}
