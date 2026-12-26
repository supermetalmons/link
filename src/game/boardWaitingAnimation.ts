import { Location } from "../utils/gameModels";
import type { BoardRuntimeScheduler } from "./boardRuntimeScheduler";

export type WaitingFrame = {
  radius: number;
  nextAt: number;
  hasShownCenter: boolean;
};

export function createWaitingAnimation(
  scheduler: BoardRuntimeScheduler,
  callbacks: {
    clear(): void;
    draw(location: Location): void;
    nextVariant(): void;
    restoreVariant(): void;
  },
) {
  let frame: WaitingFrame | null = null;
  let timer: number | null = null;

  function render({ radius }: WaitingFrame) {
    callbacks.clear();
    const inner = (radius - 0.5) ** 2;
    const outer = (radius + 0.5) ** 2;
    for (let x = 0; x <= 10; x++) {
      for (let y = 0; y <= 10; y++) {
        const distance = (x - 5) ** 2 + (y - 5) ** 2;
        if (distance >= inner && distance <= outer)
          callbacks.draw(new Location(x, y));
      }
    }
  }

  function resume(current: WaitingFrame) {
    if (frame || scheduler.disposed) return;
    frame = current;
    render(current);
    timer = scheduler.setManagedBoardTimeout(
      advance,
      Math.max(0, current.nextAt - performance.now()),
    );
  }

  function advance() {
    if (!frame) return;
    const radius = frame.radius >= 5 ? 0 : frame.radius + 0.5;
    if (radius === 0.5 && frame.hasShownCenter) callbacks.nextVariant();
    frame = {
      radius,
      nextAt: performance.now() + 200,
      hasShownCenter: frame.hasShownCenter || radius === 0.5,
    };
    render(frame);
    timer = scheduler.setManagedBoardTimeout(advance, 200);
  }

  function stop() {
    if (!frame || scheduler.disposed) return;
    scheduler.cancelManagedBoardTimeout(timer);
    timer = null;
    frame = null;
    callbacks.clear();
    callbacks.restoreVariant();
  }

  return {
    start: () =>
      resume({
        radius: 0,
        nextAt: performance.now() + 200,
        hasShownCenter: false,
      }),
    resume,
    stop,
    isRunning: () => frame !== null && !scheduler.disposed,
    snapshot: () => frame,
  };
}
