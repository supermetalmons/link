const reloadListeners = new Set<() => void>();
const seriesListeners = new Set<() => void>();

export const triggerRematchSeriesReload = (): void => {
  seriesListeners.forEach((listener) => listener());
};

export const subscribeRematchSeriesReload = (
  listener: () => void,
): (() => void) => {
  seriesListeners.add(listener);
  return () => seriesListeners.delete(listener);
};

export const triggerMoveHistoryPopupReload = (): void => {
  reloadListeners.forEach((listener) => listener());
  triggerRematchSeriesReload();
};

export const subscribeMoveHistoryPopupReload = (
  listener: () => void,
): (() => void) => {
  reloadListeners.add(listener);
  return () => reloadListeners.delete(listener);
};
