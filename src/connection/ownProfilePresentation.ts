import type { ProfileAppearance } from "@mons/shared/appearance";
import type { ProfileCustomizationValue } from "@mons/shared/profiles";
import { createUserBoundAuthTokenProvider } from "../services/authApi";
import {
  getProfileByLoginIdViaApi,
  updateProfileCustomizationViaApi,
} from "../services/profileApi";
import type { SessionUser } from "../session/sessionAuth";
import {
  ensForUids,
  ethAddressesForUids,
  profilesForUids,
  solAddressesForUids,
  usernamesForUids,
} from "../utils/playerMetadataCache";
import {
  captureRatingRead,
  mergeProfilePresentation,
} from "../utils/playerRatings";
import { updateProfileDisplayName } from "../ui/identity/profileUiPort";
import { storage } from "../utils/storage";
import { flushDeferredProfilePresentation } from "./deferredProfilePresentation";
import { openProfileTabs } from "./ownProfileTabs";
import {
  ownProfileStore,
  sameSelection,
  type OwnProfilePresentation,
  type ProfileEdit,
} from "./ownProfileStore";

let tabs: ReturnType<typeof openProfileTabs> | undefined;

export function saveProfileEdit<T extends { ok: boolean }>(
  user: SessionUser,
  id: string,
  edit: ProfileEdit,
  persist: (
    ifCurrent?: ProfileCustomizationValue,
    ifProfileRevision?: number,
  ) => Promise<T>,
) {
  return tabs && ownProfileStore.profileFor(user)?.id === id
    ? tabs.save(edit, persist)
    : persist();
}

function hasProfileCache(user: SessionUser, id: string) {
  try {
    return (
      storage.getLoginId("") === user.uid && storage.getProfileId("") === id
    );
  } catch {
    return false;
  }
}

function cacheOwnProfile(profile: OwnProfilePresentation) {
  flushDeferredProfilePresentation();
  type CacheKey = keyof ProfileAppearance | "username";
  function cache<K extends CacheKey>(
    key: K,
    read: () => OwnProfilePresentation[K] | null,
    write: (value: OwnProfilePresentation[K]) => void,
  ) {
    const value = profile[key];
    try {
      if (!sameSelection(value, read())) write(value);
    } catch {}
  }
  cache(
    "username",
    () => storage.getUsername("") || null,
    (value) => storage.setUsername(value ?? ""),
  );
  cache(
    "emoji",
    () => storage.getPlayerEmojiId(null),
    storage.setPlayerEmojiId,
  );
  cache(
    "aura",
    () => storage.getPlayerEmojiAura("none"),
    storage.setPlayerEmojiAura,
  );
  cache(
    "cardBackgroundId",
    () => storage.getCardBackgroundId(30),
    storage.setCardBackgroundId,
  );
  cache(
    "cardSubtitleId",
    () => storage.getCardSubtitleId(0),
    storage.setCardSubtitleId,
  );
  cache(
    "cardStickers",
    () => storage.getCardStickers({}),
    storage.setCardStickers,
  );
  cache(
    "profileMons",
    () => storage.getProfileMons(null),
    storage.setProfileMons,
  );
  cache(
    "profileCounter",
    () => storage.getProfileCounter("gp"),
    storage.setProfileCounter,
  );
}

export function bindOwnProfilePresentation(
  currentUser: () => SessionUser | null,
  actorUid: () => string | null,
  board: Pick<
    typeof import("../game/board"),
    | "didUpdateIdCardMons"
    | "refreshPlayerRatings"
    | "updateEmojiAndAuraIfNeeded"
  >,
  isWatching: () => boolean,
) {
  ownProfileStore.subscribe((next, previous, source) => {
    if (!next || source === "reset") {
      tabs?.close();
      tabs = undefined;
      return;
    }
    const user = currentUser();
    const profile = ownProfileStore.profileFor(user);
    if (!user || !profile || profile.id !== next.id) return;
    tabs ??= openProfileTabs(user, next.id, {
      marker: storage,
      persist: async (request) => {
        if (!hasProfileCache(user, next.id))
          throw new Error("authentication-changed");
        const token = createUserBoundAuthTokenProvider(user, currentUser);
        const result = await updateProfileCustomizationViaApi(request, token);
        token.assertCurrentUser();
        return result;
      },
      refresh: async () => {
        const read = captureRatingRead();
        const token = createUserBoundAuthTokenProvider(user, currentUser);
        const latest = await getProfileByLoginIdViaApi(user.uid, token);
        token.assertCurrentUser();
        if (
          latest.id !== next.id ||
          ownProfileStore.confirmedFor(user)?.id !== next.id
        )
          throw new Error("authentication-changed");
        ownProfileStore.acceptLookup(user, read.reconcile(latest).value);
        return latest;
      },
    });
    if (
      (source === "lookup" || source === "saved") &&
      hasProfileCache(user, next.id)
    ) {
      const confirmed = ownProfileStore.confirmedFor(user);
      if (confirmed) cacheOwnProfile(confirmed);
    }
    if (previous === next) return;
    if (!previous || !sameSelection(next.profileMons, previous.profileMons))
      void board.didUpdateIdCardMons();
    if (source === "identity") return;
    for (const uid of new Set([user.uid, actorUid()])) {
      if (!uid) continue;
      const cached = profilesForUids[uid];
      if (cached?.id !== next.id) continue;
      const visible = mergeProfilePresentation(cached, profile);
      if (!next.eth) {
        visible.eth = null;
        delete ethAddressesForUids[uid];
        delete ensForUids[uid];
      }
      if (!next.sol) {
        visible.sol = null;
        delete solAddressesForUids[uid];
      }
      profilesForUids[uid] = visible;
      usernamesForUids[uid] = next.username ?? "";
    }
    if (
      previous?.username !== next.username ||
      previous.eth !== next.eth ||
      previous.sol !== next.sol
    ) {
      updateProfileDisplayName(next.username, next.eth, next.sol);
      board.refreshPlayerRatings();
    }
    if (
      !isWatching() &&
      (previous?.emoji !== next.emoji || previous?.aura !== next.aura)
    )
      board.updateEmojiAndAuraIfNeeded(next.emoji, next.aura, false);
  });
}
