import type { InventoryEventClient } from "../../src/ui/InventoryModal";
import type { NftFetchSnapshot } from "../../src/services/nftService";
import { createInventoryEnvironment, identity } from "./inventoryEnvironment";
export { getNftIdentityKey } from "./inventoryEnvironment";

export const snapshot = (avatarId = 9): NftFetchSnapshot => ({
  data: {
    ok: true,
    swagpack_avatars: [{ id: avatarId, count: 3 }],
    specials: [{ id: 1, count: 1 }],
    swagpack_reactions: [],
  },
  expiresAtMs: Date.now() + 600000,
});
const inventory = createInventoryEnvironment(identity("profile-a"), snapshot, {
  playing: false,
  musicListeners: new Set<() => void>(),
  subscriptionStarts: 0,
  subscriptionStops: 0,
  prizeSubscriptions: new Set<{ profileId: string }>(),
});
export const {
  environment,
  fetchNftsForIdentity,
  resolveNfts,
  getOwnProfilePresentation,
  subscribeOwnProfilePresentation,
  getActiveInventoryItemSelection,
  setOwnershipVerifiedIdCardEmoji,
  setOwnershipVerifiedSpecialItem,
} = inventory;
export const calls = environment.writes;
export const storage = {
  ...inventory.storage,
  getIsExperimentingWithSprites: <T,>(fallback: T) => fallback,
  getLeaderboardType: <T,>(fallback: T) => fallback,
  setLeaderboardType: (value: string) => calls.push(["leaderboard", value]),
  getUsername: () => "",
};
export const isShinyCardVisible = () => false;
export const hideShinyCard = () => calls.push(["shiny-close"]);
export const eventClient: InventoryEventClient = {
  subscribeToProfileEventPrizes(profileId, update) {
    const subscription = { profileId };
    environment.prizeSubscriptions.add(subscription);
    update({});
    return () => {
      environment.prizeSubscriptions.delete(subscription);
    };
  },
  async withdrawEventPrize() {
    throw new Error("No prizes in the controls fixture");
  },
};
export const setPlaying = (playing: boolean) => {
  environment.playing = playing;
  environment.musicListeners.forEach((listener) => listener());
};
export const getIsMusicPlaying = () => environment.playing;
export const subscribeToMusicPlayback = (listener: () => void) => {
  environment.subscriptionStarts++;
  environment.musicListeners.add(listener);
  return () => {
    environment.subscriptionStops++;
    environment.musicListeners.delete(listener);
  };
};
export const setMusicMuted = (muted: boolean) => calls.push(["muted", muted]);
export const startPlayingMusic = () => {
  calls.push(["play"]);
  setPlaying(true);
};
export const stopPlayingMusic = () => {
  calls.push(["stop"]);
  setPlaying(false);
};
export const playNextTrack = () => calls.push(["next"]);
export const playPreviousTrack = () => calls.push(["previous"]);
export const useGameAssets = () => ({ assets: null });
export const useMaterialImages = () => ({});
export const LEADERBOARD_TYPE_ICON_URLS = {};
export const Leaderboard = ({ show }: { show: boolean }) => (
  <div id="leaderboard" data-open={String(show)}>
    Leaderboard fixture
  </div>
);
export const EventCreateForm = () => null;
export const useEventCreateForm = () => ({ resetForOpen() {} });
