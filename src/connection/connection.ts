import { createTutorialProgress } from "../content/problems";
import { createPlayerMetadataUpdater } from "../utils/playerMetadata";
import { updateProfileDisplayName } from "../ui/identity/profileUiPort";
import { getWatchOnlySnapshot } from "../game/gameControlsStore";
import { updateEmojiAndAuraIfNeeded } from "../game/board";
import { browserServices } from "./browserConnectionServices";
import { createConnection } from "./connectionClients";
import type { GameClients } from "../game/gameConnectionPort";

const clients = createConnection(browserServices);
export const {
  connection,
  authClient,
  eventClient,
  inviteClient,
  matchClient,
  miningClient,
  navigationClient,
  profileClient,
  wagerClient,
} = clients;
const { sessionAuth, ownProfileStore, inventory } = browserServices;
const tutorial = createTutorialProgress(profileClient);
const updatePlayerMetadataWithProfile = createPlayerMetadataUpdater({
  createSessionGuard: () => connection.createPlayerMetadataGuard(),
  profileClient,
  acceptOwnLookup: (profile) => {
    const user = sessionAuth.currentUser;
    return user && ownProfileStore.get(profile.id)
      ? ownProfileStore.acceptLookup(user, profile)
      : undefined;
  },
  updateEmojiAndAuraIfNeeded,
  isWatchOnly: getWatchOnlySnapshot,
  updateProfileDisplayName,
  syncTutorialProgress: tutorial.syncTutorialProgress,
  syncOwnProfileMiningState: inventory.hydrate,
});
export const gameClients: GameClients = {
  tutorial,
  updatePlayerMetadataWithProfile,
  connection,
  matchClient,
  automatchClient: clients.automatchClient,
  wagerClient,
  profileClient,
  inviteClient,
};

connection.listenForReconnects();
