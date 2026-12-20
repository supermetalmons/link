const reloadListeners = new Set<() => void>();
type HistorySelection = number | "latest" | null;
let selection: HistorySelection = null;

export const triggerMoveHistoryPopupReload = (): void => {
  reloadListeners.forEach((listener) => listener());
};

export const subscribeMoveHistoryPopupReload = (
  listener: () => void,
): (() => void) => {
  reloadListeners.add(listener);
  return () => reloadListeners.delete(listener);
};

export const setMoveHistorySelection = (next: HistorySelection): void => {
  selection = next;
};

export const getMoveHistorySelection = (): HistorySelection => selection;

export const isMoveHistoryPopupOpen = (): boolean => selection !== null;
