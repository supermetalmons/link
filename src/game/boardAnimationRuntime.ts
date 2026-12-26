import type { BoardRuntimeScheduler } from "./boardRuntimeScheduler";
import {
  createBoardWagerRuntime,
  type BoardWagerRuntimeDependencies,
} from "./boardWagerRuntime";

type BoardAnimationDependencies = Omit<
  BoardWagerRuntimeDependencies,
  | "setTimeout"
  | "cancelTimeout"
  | "requestAnimationFrame"
  | "cancelAnimationFrame"
>;

export function createBoardAnimationRuntime(
  dependencies: BoardAnimationDependencies,
  scheduler: BoardRuntimeScheduler,
) {
  const {
    cancelManagedBoardRaf,
    cancelManagedBoardTimeout,
    setManagedBoardRaf,
    setManagedBoardTimeout,
  } = scheduler;
  const wagers = createBoardWagerRuntime({
    ...dependencies,
    setTimeout: setManagedBoardTimeout,
    cancelTimeout: cancelManagedBoardTimeout,
    requestAnimationFrame: setManagedBoardRaf,
    cancelAnimationFrame: cancelManagedBoardRaf,
  });
  const instructions: {
    element: Pick<HTMLElement, "textContent"> | null;
    talking: boolean;
  } = { element: null, talking: true };
  let disposed = false;
  let timer: number | null = null;
  let pendingText: string | null = null;

  function cancelTyping() {
    cancelManagedBoardTimeout(timer);
    timer = null;
    pendingText = null;
  }

  function fastForwardInstructionsIfNeeded() {
    if (pendingText === null) return false;
    if (instructions.element) instructions.element.textContent = pendingText;
    cancelTyping();
    instructions.talking = false;
    return true;
  }

  function startTextAnimation(text: string) {
    const element = instructions.element;
    if (!element || disposed || scheduler.disposed) return;
    cancelTyping();
    pendingText = text;
    const chars = Array.from(text);
    let index = 0;
    const step = () => {
      element.textContent = chars.slice(0, index).join("");
      if (index === chars.length) {
        timer = null;
        pendingText = null;
        instructions.talking = false;
        return;
      }
      const delay = chars[index++] === " " ? 55 : 23;
      timer = setManagedBoardTimeout(step, delay);
    };
    step();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelTyping();
    instructions.element = null;
    instructions.talking = true;
    wagers.dispose();
  }

  return {
    wagers,
    instructions,
    startTextAnimation,
    fastForwardInstructionsIfNeeded,
    dispose,
  };
}
