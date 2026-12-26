import { hideShinyCard } from "./shinyCardUiPort";
import { resetIslandOverlayState } from "./islandOverlayState";

type SimpleTransientUiHandler = () => void;
type NavigationTransientUiHandler = (options?: {
  preserveNavigationSelection?: boolean;
}) => void;
type BoardTransientUiHandler = (fadeOutVideos?: boolean) => void;

function createTransientCleanup() {
  let handler: SimpleTransientUiHandler | undefined;
  let pending = false;

  function close() {
    if (handler) handler();
    else pending = true;
  }

  function register(next: SimpleTransientUiHandler) {
    handler = next;
    if (pending) {
      pending = false;
      next();
    }
    return () => {
      if (handler === next) handler = undefined;
    };
  }

  return { close, register };
}

const bottomControls = createTransientCleanup();
const mainMenu = createTransientCleanup();
const profile = createTransientCleanup();
const board = createTransientCleanup();

export const registerBottomControlsTransientUiHandler = (
  handler: NavigationTransientUiHandler,
  clearMatchScopeHandler?: SimpleTransientUiHandler,
) =>
  bottomControls.register(() => {
    handler({ preserveNavigationSelection: true });
    clearMatchScopeHandler?.();
  });

export const registerMainMenuTransientUiHandler = mainMenu.register;

export const registerProfileTransientUiHandler = (
  hideNotificationBanner: SimpleTransientUiHandler,
  closePopup?: SimpleTransientUiHandler,
) =>
  profile.register(() => {
    closePopup?.();
    hideNotificationBanner();
  });

export const registerBoardTransientUiHandler = (
  handler: BoardTransientUiHandler,
) => board.register(() => handler(false));

export const closeTransientUi = () => {
  bottomControls.close();
  mainMenu.close();
  profile.close();
  hideShinyCard();
  resetIslandOverlayState();
  board.close();
};
