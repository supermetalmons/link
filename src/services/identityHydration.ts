import type { PlayerProfile } from "../connection/connectionModels";
import {
  captureRatingRead,
  hasNewerPresentation,
  mergeProfilePresentation,
} from "../utils/playerRatings";
import type { storage } from "../utils/storage";

export type IdentityRatingStorage = Pick<
  typeof storage,
  "getLoginId" | "getPlayerRatingSnapshot"
>;

export function captureIdentityHydration(store?: IdentityRatingStorage) {
  const savedRating = () => {
    if (!store) return null;
    try {
      const stats = store.getPlayerRatingSnapshot();
      return stats && { uid: store.getLoginId(""), stats };
    } catch {
      return null;
    }
  };
  const previous = savedRating();
  const { reconcile, predatesPresentation } = captureRatingRead(
    previous?.stats,
  );
  return <T extends PlayerProfile>(
    uid: string,
    profile: T,
    ownLookup?: PlayerProfile,
  ): T => {
    const saved = savedRating();
    const { value } = reconcile(
      profile,
      saved?.uid === uid ? saved.stats : null,
    );
    return ownLookup?.id === profile.id &&
      predatesPresentation(ownLookup) &&
      hasNewerPresentation(ownLookup, value)
      ? mergeProfilePresentation(value, ownLookup)
      : value;
  };
}
