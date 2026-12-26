import {
  decrementLifecycleCounter,
  incrementLifecycleCounter,
} from "../lifecycle/lifecycleDiagnostics";

export function createManagedGameTimeouts() {
  const cancellations = new Map<number, () => void>();
  let disposed = false;

  function schedule(
    callback: () => void,
    delay: number,
    onCancel?: () => void,
  ) {
    if (disposed) {
      onCancel?.();
      return 0;
    }
    function release() {
      if (cancellations.get(id) !== cancel) return false;
      cancellations.delete(id);
      decrementLifecycleCounter("gameTimeouts");
      return true;
    }
    function cancel() {
      if (!release()) return;
      window.clearTimeout(id);
      onCancel?.();
    }
    const id = window.setTimeout(() => {
      if (release()) callback();
    }, delay);
    cancellations.set(id, cancel);
    incrementLifecycleCounter("gameTimeouts");
    return id;
  }

  function setManagedGameTimeout(
    callback: () => void,
    delay: number,
    guard?: () => boolean,
  ) {
    return schedule(() => {
      if (!guard || guard()) callback();
    }, delay);
  }

  function clearManagedGameTimeout(id: number | null) {
    if (id !== null) cancellations.get(id)?.();
  }

  function wait(delay: number) {
    return new Promise<void>((resolve) => schedule(resolve, delay, resolve));
  }

  function dispose() {
    disposed = true;
    for (const cancel of cancellations.values()) cancel();
  }

  return { setManagedGameTimeout, clearManagedGameTimeout, wait, dispose };
}
