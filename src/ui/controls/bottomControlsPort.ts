import { dispatchGameControls } from "../../game/gameControlsStore";
import type { TimerTiming } from "../../game/timerClock";

export { PrimaryActionType, type PrimaryAction } from "./primaryAction";

export type CloseNavigationAndAppearancePopupOptions = {
  preserveNavigationSelection?: boolean;
};

export type BottomControlsApi = {
  closeNavigationAndAppearancePopupIfAny(
    options?: CloseNavigationAndAppearancePopupOptions,
  ): void;
  hasNavigationPopupVisible(): boolean;
  hasBottomPopupsVisible(): boolean;
  hideTimerButtons(): void;
  showTimerButtonProgressing(
    currentProgress: number,
    target: number,
    enableWhenTargetReached: boolean,
    timing?: TimerTiming,
  ): void;
  toggleReactionPicker(): void;
};

let api: BottomControlsApi | null = null;

export const bindBottomControlsApi = (
  nextApi: BottomControlsApi,
): BottomControlsApi => {
  api = nextApi;
  return nextApi;
};

export const unbindBottomControlsApi = (boundApi: BottomControlsApi): void => {
  if (api === boundApi) {
    api = null;
  }
};

export const closeNavigationAndAppearancePopupIfAny = (
  options?: CloseNavigationAndAppearancePopupOptions,
): void => api?.closeNavigationAndAppearancePopupIfAny(options);

export const hasNavigationPopupVisible = (): boolean =>
  api?.hasNavigationPopupVisible() ?? false;

export const hasBottomPopupsVisible = (): boolean =>
  api?.hasBottomPopupsVisible() ?? false;

export const hideTimerButtons = (): void => api?.hideTimerButtons();

export const showTimerButtonProgressing: BottomControlsApi["showTimerButtonProgressing"] =
  (...args) => api?.showTimerButtonProgressing(...args);

/** @knipExternal Called through the injected port in bottomControls.browser.mjs. */
export const toggleReactionPicker = (): void => api?.toggleReactionPicker();

export const enableTimerVictoryClaim = (): void => {
  if (!api) return;
  dispatchGameControls({ type: "showVictoryClaim" });
};

type WagerPanelApi = {
  isVisible(): boolean;
  handleOutsideTap(event: TouchEvent | MouseEvent): boolean;
};

let wagerPanelApi: WagerPanelApi | null = null;

export const setWagerPanelVisibilityChecker = (
  checker: () => boolean,
): void => {
  wagerPanelApi = {
    isVisible: checker,
    handleOutsideTap: wagerPanelApi?.handleOutsideTap ?? (() => false),
  };
};

export const setWagerPanelOutsideTapHandler = (
  handler: ((event: TouchEvent | MouseEvent) => boolean) | null,
): void => {
  wagerPanelApi = {
    isVisible: wagerPanelApi?.isVisible ?? (() => false),
    handleOutsideTap: handler ?? (() => false),
  };
};

export const isWagerPanelVisible = (): boolean =>
  wagerPanelApi?.isVisible() ?? false;

export const handleWagerPanelOutsideTap = (
  event: TouchEvent | MouseEvent,
): boolean => wagerPanelApi?.handleOutsideTap(event) ?? false;

export const resetWagerPanelApi = (): void => {
  wagerPanelApi = null;
};
