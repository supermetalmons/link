import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import MainMenu from "../../src/ui/MainMenu.tsx";
import { TopRightControls } from "../../src/ui/TopRightControls.tsx";
import * as menu from "../../src/ui/controls/menuPort.ts";
import * as outside from "../../src/ui/controls/outsideTapState.ts";
import * as session from "../../src/ui/uiSession.ts";
import { bindBottomControlsApi } from "../../src/ui/controls/bottomControlsPort.ts";
import { registerProfileSignInApi } from "../../src/ui/identity/profileUiPort.ts";
import { preventTouchstartIfNeeded } from "../../src/runtime/touchInputGuard.ts";
import { isMobile, defaultEarlyInputEventName } from "../../src/utils/misc.ts";
import {
  environment,
  calls,
  setPlaying,
  snapshot,
  eventClient,
  resolveNfts,
} from "./topRightControlsEnvironment";
import { requireValue } from "./browserAssertions";
import type { AuthState } from "../../src/connection/authModels";
import "../../src/index.css";

bindBottomControlsApi({
  closeNavigationAndAppearancePopupIfAny: () => calls.push(["bottom-close"]),
  hasNavigationPopupVisible: () => false,
  hasBottomPopupsVisible: () => false,
  hideTimerButtons: () => {},
  showTimerButtonProgressing: () => {},
  toggleReactionPicker: () => {},
});
registerProfileSignInApi({
  close: () => calls.push(["profile-close"]),
  hasVisiblePopup: () => false,
  editDisplayName: () => {},
  requestLogout: () => {},
  openSettings: () => {},
  hideNotificationBanner: () => {},
  showNotificationBanner: () => {},
  openSignInPopup: () => {},
});
session.registerBottomControlsTransientUiHandler(
  (options) => calls.push(["bottom-transient", options]),
  () => calls.push(["match-clear"]),
);
session.registerProfileTransientUiHandler(
  () => calls.push(["notification-close"]),
  () => calls.push(["profile-transient"]),
);
session.registerBoardTransientUiHandler((fade) =>
  calls.push(["board-transient", fade]),
);

declare global {
  var fixtureOptions: { mainMenu: boolean };
}
let root: ReturnType<typeof createRoot> | null = null;
let props = {
  authState: environment.owner,
  isMuted: false,
  isVisible: true,
  callbackVersion: 1,
};
let showMainMenu = window.fixtureOptions.mainMenu;
const getState = () => ({
  visible: menu.hasMainMenuPopupsVisible(),
  activeId: document.activeElement?.id || null,
  activeLabel: document.activeElement?.getAttribute("aria-label") || null,
  expanded: [
    ...document.querySelectorAll(
      '.small-top-control-buttons button[aria-expanded="true"]',
    ),
  ].map((node) => node.id),
  activeMusicSubscriptions: environment.musicListeners.size,
  activePrizeSubscriptions: environment.prizeSubscriptions.size,
  outsideDismissed: !outside.didNotDismissAnythingWithOutsideTapJustNow(),
});

const menuClients: React.ComponentProps<typeof MainMenu> = {
  profileClient: { getLeaderboard: async () => [] },
  eventClient: {
    createEvent: async () => {
      throw new Error("Unexpected event creation");
    },
  },
};
const commands = {
  closeAllKindsOfPopups: menu.closeAllKindsOfPopups,
  closeMenuAndInfoIfAny: menu.closeMenuAndInfoIfAny,
  closeTransientUi: session.closeTransientUi,
};
function render(patch: Partial<typeof props> = {}) {
  props = { ...props, ...patch };
  environment.owner = props.authState;
  const version = props.callbackVersion;
  const current = (root ??= createRoot(
    requireValue(document.getElementById("root")),
  ));
  flushSync(() =>
    current.render(
      <React.StrictMode>
        <div className="top-buttons-container">
          <TopRightControls
            eventClient={eventClient}
            {...props}
            onBeforeOpen={() => {
              calls.push([
                "before-open",
                version,
                menu.hasMainMenuPopupsVisible(),
              ]);
              menu.closeAllKindsOfPopups();
              calls.push([
                "after-before-open",
                menu.hasMainMenuPopupsVisible(),
              ]);
            }}
            onToggleMute={() => {
              calls.push(["toggle-mute", version]);
              render({ isMuted: !props.isMuted });
            }}
            onOpenSettings={(id) =>
              calls.push([
                "settings",
                id,
                version,
                menu.hasMainMenuPopupsVisible(),
              ])
            }
            onRequestLogout={(id) =>
              calls.push([
                "logout",
                id,
                version,
                menu.hasMainMenuPopupsVisible(),
              ])
            }
          />
        </div>
        {showMainMenu && <MainMenu {...menuClients} />}
      </React.StrictMode>,
    ),
  );
}
requireValue(document.getElementById("prevented")).addEventListener(
  defaultEarlyInputEventName,
  (event) => event.preventDefault(),
);
if (isMobile)
  document.addEventListener("touchstart", preventTouchstartIfNeeded, {
    passive: false,
  });
const harness = {
  required: requireValue,
  calls,
  initialStatusIconCount: 0,
  environment,
  render,
  getState,
  isMobile,
  clearCalls() {
    calls.length = 0;
  },
  invoke(name: keyof typeof commands) {
    flushSync(commands[name]);
    return getState();
  },
  conditionalClose(id: string) {
    const event = new MouseEvent("mousedown", { bubbles: true });
    Object.defineProperty(event, "target", {
      value: document.getElementById(id),
    });
    flushSync(() => menu.closeMenuAndInfoIfAllowedForEvent(event));
    return getState();
  },
  setPlaying(value: boolean) {
    flushSync(() => setPlaying(value));
  },
  setIdentity(patch: Partial<AuthState>) {
    render({ authState: { ...props.authState, ...patch } });
  },
  setMainMenu(value: boolean) {
    showMainMenu = value;
    render();
  },
  resolveNfts(profileId: string, avatarId: number) {
    resolveNfts(profileId, snapshot(avatarId));
  },
  unmount() {
    flushSync(() => requireValue(root).unmount());
    root = null;
    return getState();
  },
};
declare global {
  var topRightHarness: typeof harness;
}
window.topRightHarness = harness;
render();
harness.initialStatusIconCount = document.querySelectorAll(
  '#top-right-more-popover .emoji-image[src^="data:image/png;base64,"]',
).length;
