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

import "./ui/ShinyCard";
import BoardComponent from "./ui/BoardComponent";
import MainMenu from "./ui/MainMenu";
import { TopRightControls } from "./ui/TopRightControls";
import { closeAllKindsOfPopups } from "./ui/controls/menuPort";
import { useAuthStatus } from "./connection/authentication";
import { connection } from "./connection/connection";
import { ownProfileStore } from "./connection/ownProfileStore";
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
import { bindGameConnection } from "./game/gameConnectionPort";
import {
  getIsMuted,
  persistMuteState,
  setIsMuted,
  subscribeToMuteState,
} from "./runtime/muteStore";
import { bindMiningConnection } from "./island/miningConnectionPort";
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
import { updateProfileDisplayName } from "./ui/identity/profileUiPort";
import { syncTutorialProgress } from "./content/problems";
import { syncOwnProfileMiningState } from "./services/ownProfileMiningHydration";
import { bindPlayerMetadataRuntime } from "./utils/playerMetadataRuntimePort";
import { bindProfileSurfaceData } from "./ui/profileSurfaceDataPort";
import { bindMainMenuRuntime } from "./ui/mainMenuRuntimePort";
import { bindShinyCardRuntime } from "./ui/shinyCardRuntimePort";
import { bindTutorialPersistence } from "./content/tutorialPersistencePort";

bindGameConnection(connection);
bindOwnProfilePresentation(
  () => sessionAuth.currentUser,
  () => connection.getSameProfilePlayerUid(),
  { didUpdateIdCardMons, refreshPlayerRatings, updateEmojiAndAuraIfNeeded },
  getWatchOnlySnapshot,
);
bindMiningConnection(connection);
bindTutorialPersistence({
  updateCompletedProblems: (problemIds) =>
    connection.updateCompletedProblems(problemIds),
  updateTutorialCompleted: (completed) =>
    connection.updateTutorialCompleted(completed),
});
bindPlayerMetadataRuntime({
  createSessionGuard: () => connection.createPlayerMetadataGuard(),
  getProfileByLoginId: (loginId) => connection.getProfileByLoginId(loginId),
  acceptOwnLookup: (profile) => {
    const user = sessionAuth.currentUser;
    return user && ownProfileStore.get(profile.id)
      ? ownProfileStore.acceptLookup(user, profile)
      : undefined;
  },
  updateEmojiAndAuraIfNeeded,
  isWatchOnly: getWatchOnlySnapshot,
  updateProfileDisplayName,
  syncTutorialProgress,
  syncOwnProfileMiningState,
});
bindProfileSurfaceData({
  createEvent: (schedule, options) => connection.createEvent(schedule, options),
  getLeaderboard: (type) => connection.getLeaderboard(type),
  subscribeToProfileEventPrizes: (profileId, onUpdate, onError) =>
    connection.subscribeToProfileEventPrizes(profileId, onUpdate, onError),
  withdrawEventPrize: (eventId, prizeId, solanaAddress) =>
    connection.withdrawEventPrize(eventId, prizeId, solanaAddress),
});
bindMainMenuRuntime({ setAnimatedMonsEnabled });
bindShinyCardRuntime({
  updateProfileCounter: (counter) => connection.updateProfileCounter(counter),
  updateCardBackgroundId: (id) => connection.updateCardBackgroundId(id),
  updateCardSubtitleId: (id) => connection.updateCardSubtitleId(id),
  updateProfileMons: (mons, slot) => connection.updateProfileMons(mons, slot),
  updateCardStickers: (stickers, slot) =>
    connection.updateCardStickers(stickers, slot),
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
      <MainMenu />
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

connection.signIn();
initializeAppSessionManager();
