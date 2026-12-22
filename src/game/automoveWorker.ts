import * as MonsRules from "mons-rules";
import {
  suggestAutomove,
  type WorkerAutomoveRequest,
  type WorkerAutomoveResponse,
} from "./automoveWorkerProtocol";

type AutomoveWorkerScope = {
  postMessage(response: WorkerAutomoveResponse): void;
  onmessage: ((event: MessageEvent<WorkerAutomoveRequest>) => void) | null;
};

declare const self: AutomoveWorkerScope;

self.onmessage = ({ data: { id, fen, preference } }) => {
  try {
    const game = MonsRules.Game.fromFen(fen);
    if (!game) throw new Error("failed to deserialize automove fen in worker");
    self.postMessage({
      type: "result",
      id,
      result: suggestAutomove(game, preference),
    });
  } catch (error) {
    self.postMessage({
      type: "error",
      id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
