import type { Game, Input } from "mons-rules";

export type WorkerAutomovePreference = "fast" | "normal" | "pro";

export type WorkerAutomoveResult =
  { kind: "suggestion"; inputs: readonly Input[] } | { kind: "other" };

export function suggestAutomove(
  game: Pick<Game, "suggestMove">,
  preference: WorkerAutomovePreference,
): WorkerAutomoveResult {
  const suggestion = game.suggestMove(preference);
  return suggestion
    ? { kind: "suggestion", inputs: suggestion.inputs }
    : { kind: "other" };
}

export type WorkerAutomoveRequest = {
  id: number;
  fen: string;
  preference: WorkerAutomovePreference;
};

export type WorkerAutomoveResponse =
  | {
      type: "result";
      id: number;
      result: WorkerAutomoveResult;
    }
  | {
      type: "error";
      id: number;
      message: string;
    };
