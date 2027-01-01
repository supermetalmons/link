import type { PlayerProfile } from "./connectionModels";
import type { MiningRead } from "../island/miningRevision";
import { connection, gameClients, matchClient } from "./connection";
import { setupLoggedInPlayerProfile } from "../game/board";
import { storage } from "../utils/storage";
import { createProfileCosmeticWrites } from "../utils/profileCosmeticStorage";
import { sessionAuth } from "../session/sessionAuth";
import { updateProfileDisplayName } from "../ui/identity/profileUiPort";
import {
  beginVerifiedProfileApplication,
  queueDeferredProfilePresentation,
} from "./deferredProfilePresentation";
import { inventory } from "../services/availableMaterials";

import { ownProfileStore } from "./ownProfileStore";
import { applyVerifiedProfileTo } from "./verifiedProfileApplication";

export function applyVerifiedProfile(
  profile: PlayerProfile,
  uid: string,
  options?: {
    deferPresentationCache?: boolean;
    miningReadRevision?: MiningRead;
  },
): void {
  const user = sessionAuth.currentUser;
  const { visible, cached } = ownProfileStore.previewIdentity(
    user?.uid === uid ? user : null,
    profile,
  );
  applyVerifiedProfileTo(
    {
      connection: matchClient,
      setupLoggedInPlayerProfile: (profile, loginId) =>
        setupLoggedInPlayerProfile(
          profile,
          loginId,
          gameClients.updatePlayerMetadataWithProfile,
        ),
      syncTutorialProgress: gameClients.tutorial.syncTutorialProgress,
      storage,
      createProfileCosmeticWrites,
      sessionAuth,
      updateProfileDisplayName,
      beginVerifiedProfileApplication,
      queueDeferredProfilePresentation,
      flushPendingOwnProfileMiningState: inventory.flushProfile,
      syncOwnProfileMiningState: inventory.hydrate,
    },
    visible,
    uid,
    { ...options, cacheAppearance: cached },
  );
  connection.onVerifiedProfileApplied(uid, profile);
}
