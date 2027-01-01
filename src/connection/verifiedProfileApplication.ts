import { nextMiningRevision, type MiningRead } from "../island/miningRevision";
import type { ProfileAppearance } from "@mons/shared/appearance";
import type { PlayerProfile } from "./connectionModels";
import type { connection } from "./connection";
import type { setupLoggedInPlayerProfile } from "../game/board";
import type { syncTutorialProgress } from "../content/problems";
import type { storage } from "../utils/storage";
import { profileRatingSnapshot } from "../utils/playerRatings";
import type { createProfileCosmeticWrites } from "../utils/profileCosmeticStorage";
import type { sessionAuth } from "../session/sessionAuth";
import type { updateProfileDisplayName } from "../ui/identity/profileUiPort";
import type {
  beginVerifiedProfileApplication,
  queueDeferredProfilePresentation,
} from "./deferredProfilePresentation";
import type { InventoryStore } from "../services/inventoryStore";

import { formatProfileDisplayName } from "../ui/identity/profileUiPort";

type VerifiedProfileDependencies = {
  connection: Pick<typeof connection, "getSameProfilePlayerUid">;
  storage: Pick<
    typeof storage,
    | "getLoginId"
    | "getProfileId"
    | "setLoginId"
    | "setProfileId"
    | "setEthAddress"
    | "setSolAddress"
    | "setUsername"
    | "setPlayerEmojiId"
    | "setPlayerEmojiAura"
    | "setPlayerRating"
    | "getPlayerRatingSnapshot"
    | "setPlayerRatingSnapshot"
    | "setPlayerNonce"
    | "setPlayerTotalManaPoints"
  >;
  sessionAuth: Pick<typeof sessionAuth, "currentUser" | "isStoppedForLogout">;
  setupLoggedInPlayerProfile: typeof setupLoggedInPlayerProfile;
  syncTutorialProgress: typeof syncTutorialProgress;
  createProfileCosmeticWrites: typeof createProfileCosmeticWrites;
  updateProfileDisplayName: typeof updateProfileDisplayName;
  beginVerifiedProfileApplication: typeof beginVerifiedProfileApplication;
  queueDeferredProfilePresentation: typeof queueDeferredProfilePresentation;
  flushPendingOwnProfileMiningState: InventoryStore["flushProfile"];
  syncOwnProfileMiningState: InventoryStore["hydrate"];
};

export function applyVerifiedProfileTo(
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
  }: VerifiedProfileDependencies,
  profile: PlayerProfile,
  uid: string,
  options?: {
    deferPresentationCache?: boolean;
    miningReadRevision?: MiningRead;
    cacheAppearance?: ProfileAppearance;
  },
): void {
  const applicationRevision = beginVerifiedProfileApplication();
  const miningReadRevision =
    options?.miningReadRevision ?? nextMiningRevision();
  const user = sessionAuth.currentUser;
  const applyOptional = (apply: () => void): void => {
    try {
      apply();
    } catch (error) {
      if (
        !(error instanceof DOMException) ||
        error.name !== "QuotaExceededError"
      )
        throw error;
    }
  };
  const appearance = options?.cacheAppearance ?? profile;
  const presentationWrites = createProfileCosmeticWrites(appearance);
  storage.setLoginId(uid);
  storage.setProfileId(profile.id);
  storage.setEthAddress(profile.eth ?? "");
  storage.setSolAddress(profile.sol ?? "");
  applyOptional(() => {
    storage.setUsername(profile.username ?? "");
    storage.setPlayerEmojiId(appearance.emoji);
    storage.setPlayerEmojiAura(appearance.aura);
    storage.setPlayerRating(profile.rating ?? null);
    storage.setPlayerNonce(profile.nonce ?? null);
    storage.setPlayerTotalManaPoints(profile.totalManaPoints ?? null);
    const snapshot = profileRatingSnapshot(profile);
    if (snapshot)
      applyOptional(() => storage.setPlayerRatingSnapshot(snapshot));
    else if (profile.win !== undefined) {
      const saved = storage.getPlayerRatingSnapshot();
      if (saved?.id === profile.id && saved.win !== profile.win)
        applyOptional(() => storage.setPlayerRatingSnapshot(null));
    }
    if (!options?.deferPresentationCache)
      presentationWrites.forEach((field) => field.write());
  });

  applyOptional(() =>
    syncTutorialProgress(
      profile.completedProblemIds ?? [],
      profile.isTutorialCompleted === true,
    ),
  );
  applyOptional(() =>
    setupLoggedInPlayerProfile(
      profile,
      connection.getSameProfilePlayerUid() ?? uid,
    ),
  );
  applyOptional(() => syncOwnProfileMiningState(profile, miningReadRevision));
  applyOptional(flushPendingOwnProfileMiningState);
  updateProfileDisplayName(
    profile.username ?? "",
    profile.eth ?? null,
    profile.sol ?? null,
  );
  if (options?.deferPresentationCache)
    queueDeferredProfilePresentation(
      applicationRevision,
      {
        profileId: profile.id,
        displayName: formatProfileDisplayName(
          profile.username ?? "",
          profile.eth ?? null,
          profile.sol ?? null,
        ),
      },
      () =>
        user?.uid === uid &&
        sessionAuth.currentUser === user &&
        !sessionAuth.isStoppedForLogout &&
        storage.getLoginId("") === uid &&
        storage.getProfileId("") === profile.id,
      presentationWrites,
    );
}
