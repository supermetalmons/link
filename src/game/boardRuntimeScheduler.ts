import {
  decrementLifecycleCounter,
  incrementLifecycleCounter,
} from "../lifecycle/lifecycleDiagnostics";

export type BoardRuntimeScheduler = ReturnType<
  typeof createBoardRuntimeScheduler
>;

export function createBoardRuntimeScheduler() {
  let disposed = false;

  function track<Args extends number[]>(
    counter: "boardTimeouts" | "boardIntervals" | "boardRaf",
    clear: (id: number) => void,
  ) {
    type Callback = (...args: Args) => void;
    const pending = new Map<number, Callback>();

    function release(id: number) {
      if (!pending.delete(id)) return false;
      decrementLifecycleCounter(counter);
      return true;
    }

    function schedule(callback: Callback, register: (run: Callback) => number) {
      if (disposed) return -1;
      const run = (...args: Args) => {
        if (pending.get(id) !== run) return;
        if (counter !== "boardIntervals") release(id);
        callback(...args);
      };
      const id = register(run);
      pending.set(id, run);
      incrementLifecycleCounter(counter);
      return id;
    }

    function cancel(id: number | null) {
      if (id !== null && release(id)) clear(id);
    }

    function cancelAll() {
      for (const id of pending.keys()) cancel(id);
    }

    return { schedule, cancel, cancelAll };
  }

  const timeouts = track<[]>("boardTimeouts", (id) => window.clearTimeout(id));
  const intervals = track<[]>("boardIntervals", (id) =>
    window.clearInterval(id),
  );
  const frames = track<[number]>("boardRaf", (id) =>
    window.cancelAnimationFrame(id),
  );

  return {
    get disposed() {
      return disposed;
    },
    setManagedBoardTimeout: (callback: () => void, delay: number) =>
      timeouts.schedule(callback, (run) => window.setTimeout(run, delay)),
    cancelManagedBoardTimeout: timeouts.cancel,
    setManagedBoardInterval: (callback: () => void, delay: number) =>
      intervals.schedule(callback, (run) => window.setInterval(run, delay)),
    cancelManagedBoardInterval: intervals.cancel,
    setManagedBoardRaf: (callback: FrameRequestCallback) =>
      frames.schedule(callback, (run) => window.requestAnimationFrame(run)),
    cancelManagedBoardRaf: frames.cancel,
    dispose() {
      if (disposed) return;
      disposed = true;
      timeouts.cancelAll();
      intervals.cancelAll();
      frames.cancelAll();
    },
  };
}
