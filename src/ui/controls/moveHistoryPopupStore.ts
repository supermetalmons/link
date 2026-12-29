const reloadListeners = new Set<() => void>();

export const triggerMoveHistoryPopupReload = (): void => {
  reloadListeners.forEach((listener) => listener());
};

export const subscribeMoveHistoryPopupReload = (
  listener: () => void,
): (() => void) => {
  reloadListeners.add(listener);
  return () => reloadListeners.delete(listener);
};
