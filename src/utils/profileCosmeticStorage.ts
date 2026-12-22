import { applicationStorageKey } from "../session/applicationDataStorage.ts";
import type { PlayerProfile } from "../connection/connectionModels";
import { storage as browserStorage } from "./storage.ts";

type ProfileCosmetics = Pick<
  PlayerProfile,
  | "cardBackgroundId"
  | "cardStickers"
  | "cardSubtitleId"
  | "profileCounter"
  | "profileMons"
>;

type CosmeticStorage = Pick<
  typeof browserStorage,
  | "setCardBackgroundId"
  | "setCardStickers"
  | "setCardSubtitleId"
  | "setProfileCounter"
  | "setProfileMons"
>;

const readCosmetic = (key: keyof ProfileCosmetics) =>
  localStorage.getItem(applicationStorageKey(key));

export function createProfileCosmeticWrites(
  profile: ProfileCosmetics,
  storage: CosmeticStorage = browserStorage,
  read: typeof readCosmetic = readCosmetic,
): Array<{ read(): string | null; write(): void }> {
  return [
    {
      read: () => read("cardBackgroundId"),
      write: () => storage.setCardBackgroundId(profile.cardBackgroundId),
    },
    {
      read: () => read("cardStickers"),
      write: () => storage.setCardStickers(profile.cardStickers),
    },
    {
      read: () => read("cardSubtitleId"),
      write: () => storage.setCardSubtitleId(profile.cardSubtitleId),
    },
    {
      read: () => read("profileCounter"),
      write: () => storage.setProfileCounter(profile.profileCounter),
    },
    {
      read: () => read("profileMons"),
      write: () => storage.setProfileMons(profile.profileMons),
    },
  ];
}
