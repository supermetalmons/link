import type { PlayerProfile } from "../connection/connectionModels";
import { captureRatingRead } from "../utils/playerRatings";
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
  const { reconcile } = captureRatingRead(previous?.stats);
  return <T extends PlayerProfile>(uid: string, profile: T): T => {
    const saved = savedRating();
    return reconcile(profile, saved?.uid === uid ? saved.stats : null).value;
  };
}
