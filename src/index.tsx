import "./index.css";
import ReactDOM from "react-dom/client";
import React, {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";

import { installShinyCard } from "./ui/ShinyCard";
import BoardComponent from "./ui/BoardComponent";
import MainMenu from "./ui/MainMenu";
import { TopRightControls } from "./ui/TopRightControls";
import { closeAllKindsOfPopups } from "./ui/controls/menuPort";
import { useAuthStatus } from "./connection/authentication";
import {
  authClient,
  eventClient,
  profileClient,
  matchClient,
} from "./connection/connection";
import { bindOwnProfilePresentation } from "./connection/ownProfilePresentation";
import { sessionAuth } from "./session/sessionAuth";
import BottomControls from "./ui/BottomControls";
import { isMobile } from "./utils/misc";
import { preventTouchstartIfNeeded } from "./runtime/touchInputGuard";
import { preloadSounds } from "./content/sounds";
import { soundPlayer } from "./utils/SoundPlayer";
import ProfileSignIn from "./ui/identity/ProfileSignInView";
import { handleLogout, showSettings } from "./ui/identity/profileUiPort";
import {
  isLogoutUiLocked,
  subscribeToLogoutUiLock,
} from "./ui/identity/logoutUiLock";
import EventModal from "./ui/event/EventModalView";
import { isMainGameLoaded, onMainGameLoaded } from "./game/mainGameLoadState";
import { Sound } from "./utils/gameModels";
import { initializeAppSessionManager } from "./session/AppSessionManager";
import {
  isLogoutRecoveryRequired,
  subscribeToLogoutRecovery,
} from "./session/logoutRecovery";
import { LogoutRecoveryModal } from "./ui/identity/LogoutRecoveryModal";
import {
  getIsMuted,
  persistMuteState,
  setIsMuted,
  subscribeToMuteState,
} from "./runtime/muteStore";
import {
  didClickAndChangePlayerEmoji,
  didUpdateIdCardMons,
  refreshPlayerRatings,
  setAnimatedMonsEnabled,
  updateEmojiAndAuraIfNeeded,
} from "./game/board";
import {
  getWatchOnlySnapshot,
  getGameControlsSnapshot,
  subscribeGameControls,
} from "./game/gameControlsStore";
import { bindMainMenuRuntime } from "./ui/mainMenuRuntimePort";

bindOwnProfilePresentation(
  () => sessionAuth.currentUser,
  () => matchClient.getSameProfilePlayerUid(),
  { didUpdateIdCardMons, refreshPlayerRatings, updateEmojiAndAuraIfNeeded },
  getWatchOnlySnapshot,
);
bindMainMenuRuntime({ setAnimatedMonsEnabled });
installShinyCard(profileClient, {
  didClickAndChangePlayerEmoji,
  didUpdateIdCardMons,
});

const LazyIslandButton = lazy(() => import("./ui/IslandButton"));

export { getIsMuted };

const getIslandButtonDimmed = () =>
  getGameControlsSnapshot().presentation.homeVisible;

const App = () => {
  const { authState } = useAuthStatus();
  const { authStatus } = authState;
  const isMuted = useSyncExternalStore(
    subscribeToMuteState,
    getIsMuted,
    getIsMuted,
  );
  const isIslandButtonDim = useSyncExternalStore(
    subscribeGameControls,
    getIslandButtonDimmed,
    getIslandButtonDimmed,
  );
  const [shouldLoadIslandButton, setShouldLoadIslandButton] =
    useState(isMainGameLoaded());
  const [isLogoutUiLockedState, setIsLogoutUiLockedState] = useState(() =>
    isLogoutUiLocked(),
  );
  const logoutRecoveryRequired = useSyncExternalStore(
    subscribeToLogoutRecovery,
    isLogoutRecoveryRequired,
    isLogoutRecoveryRequired,
  );
  const shouldHideAuthControls =
    authStatus === "loading" || isLogoutUiLockedState || logoutRecoveryRequired;

  useEffect(() => {
    persistMuteState();
  }, [isMuted]);

  useEffect(() => {
    if (shouldLoadIslandButton) {
      return;
    }
    const unsubscribe = onMainGameLoaded(() => {
      setShouldLoadIslandButton(true);
      preloadSounds([Sound.IslandShowUp]).catch(() => {});
    });
    return unsubscribe;
  }, [shouldLoadIslandButton]);

  useEffect(() => {
    return subscribeToLogoutUiLock((isLocked) => {
      setIsLogoutUiLockedState(isLocked);
    });
  }, []);

  const handleMuteToggle = useCallback(() => {
    const nextIsMuted = !isMuted;
    setIsMuted(nextIsMuted);
    if (!nextIsMuted) {
      void soundPlayer.initializeOnUserInteraction(true);
    }
  }, [isMuted]);

  return (
    <div className="app-container">
      <div className="top-buttons-container">
        {!shouldHideAuthControls && shouldLoadIslandButton && (
          <Suspense fallback={null}>
            <LazyIslandButton dimmed={isIslandButtonDim} />
          </Suspense>
        )}
        <TopRightControls
          eventClient={eventClient}
          authState={authState}
          isVisible={!shouldHideAuthControls}
          isMuted={isMuted}
          onBeforeOpen={closeAllKindsOfPopups}
          onToggleMute={handleMuteToggle}
          onOpenSettings={showSettings}
          onRequestLogout={handleLogout}
        />
        {!shouldHideAuthControls && <ProfileSignIn authState={authState} />}
      </div>
      <BoardComponent />
      <MainMenu profileClient={profileClient} eventClient={eventClient} />
      <BottomControls authState={authState} />
      <EventModal />
      {logoutRecoveryRequired && <LogoutRecoveryModal />}
    </div>
  );
};

const root = ReactDOM.createRoot(
  document.getElementById("root") as HTMLElement,
);

root.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

if (isMobile) {
  document.addEventListener(
    "touchstart",
    (e) => {
      preventTouchstartIfNeeded(e);
    },
    { passive: false },
  );
}

document.addEventListener(
  "contextmenu",
  function (e) {
    e.preventDefault();
  },
  false,
);

authClient.signIn();
initializeAppSessionManager();
