import type { PlayerProfile } from "./connectionModels";
import { connection } from "./connection";
import { setupLoggedInPlayerProfile } from "../game/board";
import { syncTutorialProgress } from "../content/problems";
import { storage } from "../utils/storage";
import { createProfileCosmeticWrites } from "../utils/profileCosmeticStorage";
import { sessionAuth } from "../session/sessionAuth";
import { updateProfileDisplayName } from "../ui/identity/profileUiPort";
import {
  beginVerifiedProfileApplication,
  queueDeferredProfilePresentation,
} from "./deferredProfilePresentation";
import {
  flushPendingOwnProfileMiningState,
  syncOwnProfileMiningState,
} from "../services/ownProfileMiningHydration";

import { applyVerifiedProfileTo } from "./verifiedProfileApplication";

export function applyVerifiedProfile(
  profile: PlayerProfile,
  uid: string,
  options?: { deferPresentationCache?: boolean },
): void {
  applyVerifiedProfileTo(
    {
      connection,
      setupLoggedInPlayerProfile,
      syncTutorialProgress,
      storage,
      createProfileCosmeticWrites,
      sessionAuth,
      updateProfileDisplayName,
      beginVerifiedProfileApplication,
      queueDeferredProfilePresentation,
      flushPendingOwnProfileMiningState,
      syncOwnProfileMiningState,
    },
    profile,
    uid,
    options,
  );
  connection.onVerifiedProfileApplied(uid, profile);
}
