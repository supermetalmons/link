import { nextMiningRevision } from "../island/miningRevision";
import type { Aura } from "@mons/shared/appearance";
import type { PlayerProfile } from "../connection/connectionModels";
import type { EmojiId } from "../content/emojis";
import { captureRatingRead, profileRatingSnapshot } from "./playerRatings";
import { storage } from "./storage";
import { createProfileCosmeticWrites } from "./profileCosmeticStorage";
import { decodeEnsProfile } from "./ensResolver";
import {
  ensForUids,
  ethAddressesForUids,
  profilesForUids,
  solAddressesForUids,
  usernamesForUids,
} from "./playerMetadataCache";
import type { MiningRead } from "../island/miningRevision";

type PlayerMetadataRuntime = {
  createSessionGuard(): () => boolean;
  profileClient: {
    getProfileByLoginId(
      loginId: string,
      beforeSend?: () => void,
    ): Promise<PlayerProfile>;
  };
  acceptOwnLookup?(profile: PlayerProfile): PlayerProfile | undefined;
  updateEmojiAndAuraIfNeeded(
    emojiId: number,
    aura: Aura | undefined,
    isOpponentSide: boolean,
  ): void;
  isWatchOnly(): boolean;
  updateProfileDisplayName(
    username: string | null,
    ethAddress: string | null,
    solAddress: string | null,
  ): void;
  syncTutorialProgress(
    completedProblemIds: string[],
    isTutorialCompleted: boolean,
  ): void;
  syncOwnProfileMiningState(
    profile: PlayerProfile,
    readRevision: MiningRead,
  ): void;
};

export { resetPlayerMetadataCaches } from "./playerMetadataCache";

export type PlayerMetadata = {
  uid: string;
  displayName: string | undefined;
  username: string | undefined;
  ethAddress: string | undefined;
  solAddress: string | undefined;
  ens: string | undefined;
  emojiId: EmojiId | null;
  aura: Aura;
  voiceReactionText: string;
  voiceReactionDate: number | undefined;
  rating: number | undefined;
};

export const newEmptyPlayerMetadata = (): PlayerMetadata => ({
  uid: "",
  displayName: undefined,
  username: undefined,
  ethAddress: undefined,
  solAddress: undefined,
  ens: undefined,
  emojiId: null,
  aura: "none",
  voiceReactionText: "",
  voiceReactionDate: undefined,
  rating: undefined,
});

export function getStashedUsername(uid: string) {
  return usernamesForUids[uid];
}

export function getStashedPlayerSolAddress(uid: string) {
  return solAddressesForUids[uid];
}

export function getStashedPlayerProfile(
  uid: string,
): PlayerProfile | undefined {
  if (!uid) return undefined;
  return profilesForUids[uid];
}

export function getStashedPlayerEthAddress(uid: string) {
  return ethAddressesForUids[uid];
}

export type PlayerMetadataUpdater = ReturnType<
  typeof createPlayerMetadataUpdater
>;

export function createPlayerMetadataUpdater(runtime: PlayerMetadataRuntime) {
  return function updatePlayerMetadataWithProfile(
    profile: PlayerProfile,
    loginId: string,
    own: boolean,
    onSuccess: () => void,
  ) {
    const sessionGuard = runtime.createSessionGuard();
    usernamesForUids[loginId] = profile.username ?? "";
    const ethAddress = profile.eth ?? "";
    const solAddress = profile.sol ?? "";
    const previousProfileId = profilesForUids[loginId]?.id;
    if (
      previousProfileId !== profile.id ||
      ethAddressesForUids[loginId] !== ethAddress
    )
      delete ensForUids[loginId];
    if (ethAddress) {
      ethAddressesForUids[loginId] = ethAddress;
    } else {
      delete ethAddressesForUids[loginId];
    }
    if (solAddress) {
      solAddressesForUids[loginId] = solAddress;
    } else {
      delete solAddressesForUids[loginId];
    }

    if (ethAddress && !ensForUids[loginId] && !usernamesForUids[loginId]) {
      fetch(`https://api.ensideas.com/ens/resolve/${ethAddress}`)
        .then((response) => {
          if (response.ok) {
            return response.json();
          }
          return null;
        })
        .then((data: unknown) => {
          if (
            !sessionGuard() ||
            ethAddressesForUids[loginId] !== ethAddress ||
            (profilesForUids[loginId] &&
              profilesForUids[loginId].id !== profile.id)
          ) {
            return;
          }
          const ens = decodeEnsProfile(data);
          if (ens) {
            ensForUids[loginId] = ens;
            onSuccess();
          }
        })
        .catch(() => {});
    }

    if (profile.rating !== undefined && profile.nonce !== undefined) {
      profilesForUids[loginId] = profile;
      onSuccess();
    } else {
      const cosmeticBaselines = own
        ? createProfileCosmeticWrites(profile).map((field) => {
            try {
              return field.read();
            } catch {
              return undefined;
            }
          })
        : [];
      const { reconcile } = captureRatingRead();
      let readRevision = nextMiningRevision();
      runtime.profileClient
        .getProfileByLoginId(loginId, () => {
          readRevision = nextMiningRevision();
        })
        .then((fetched) => {
          const currentProfileId = profilesForUids[loginId]?.id;
          if (
            !sessionGuard() ||
            (currentProfileId !== previousProfileId &&
              currentProfileId !== fetched.id)
          ) {
            return;
          }
          const { value } = reconcile(fetched);
          const accepted = own ? runtime.acceptOwnLookup?.(value) : undefined;
          const profile = accepted ?? value;
          profilesForUids[loginId] = profile;
          if (accepted) usernamesForUids[loginId] = profile.username ?? "";
          if (profile.emoji !== undefined && own) {
            runtime.syncTutorialProgress(
              profile.completedProblemIds ?? [],
              profile.isTutorialCompleted ?? false,
            );
            if (!accepted) {
              storage.setPlayerEmojiId(profile.emoji);
              storage.setPlayerEmojiAura(profile.aura ?? "none");
              storage.setUsername(profile.username ?? "");
            }
            storage.setPlayerRating(profile.rating ?? 1500);
            storage.setPlayerNonce(profile.nonce ?? -1);
            if (profile.totalManaPoints !== undefined) {
              storage.setPlayerTotalManaPoints(profile.totalManaPoints ?? 0);
            }
            const snapshot = profileRatingSnapshot(profile);
            if (snapshot) {
              try {
                storage.setPlayerRatingSnapshot(snapshot);
              } catch {}
            }

            runtime.syncOwnProfileMiningState(profile, readRevision);
            if (accepted) return onSuccess();
            createProfileCosmeticWrites(profile).forEach((field, index) => {
              const baseline = cosmeticBaselines[index];
              if (baseline !== undefined && field.read() === baseline) {
                field.write();
              }
            });

            runtime.updateProfileDisplayName(
              profile.username ?? "",
              storage.getEthAddress(""),
              storage.getSolAddress(""),
            );
            if (!runtime.isWatchOnly()) {
              runtime.updateEmojiAndAuraIfNeeded(
                profile.emoji,
                profile.aura,
                false,
              );
            }
          }
          onSuccess();
        })
        .catch(() => {});
    }
  };
}

export function getEnsNameForUid(uid: string): string | undefined {
  if (!uid) return undefined;
  return ensForUids[uid]?.name;
}
