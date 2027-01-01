import type { Aura } from "@mons/shared/appearance";
import type { PlayerProfile } from "../connection/connectionModels";
import type { MiningRead } from "../island/miningRevision";

export type PlayerMetadataRuntime = {
  createSessionGuard(): () => boolean;
  getProfileByLoginId(
    loginId: string,
    beforeSend?: () => void,
  ): Promise<PlayerProfile>;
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

let runtime: PlayerMetadataRuntime | null = null;

const getRuntime = (): PlayerMetadataRuntime => {
  if (!runtime) {
    throw new Error("player-metadata-runtime-not-bound");
  }
  return runtime;
};

export const bindPlayerMetadataRuntime = (
  nextRuntime: PlayerMetadataRuntime,
): void => {
  runtime = nextRuntime;
};

export const createPlayerMetadataSessionGuard = (): (() => boolean) =>
  getRuntime().createSessionGuard();

export const getPlayerProfileByLoginId: PlayerMetadataRuntime["getProfileByLoginId"] =
  (...args) => getRuntime().getProfileByLoginId(...args);

export const acceptOwnLookup = (profile: PlayerProfile) =>
  getRuntime().acceptOwnLookup?.(profile);

export const updatePlayerEmojiAndAura = (
  emojiId: number,
  aura: Aura | undefined,
  isOpponentSide: boolean,
): void =>
  getRuntime().updateEmojiAndAuraIfNeeded(emojiId, aura, isOpponentSide);

export const isPlayerMetadataWatchOnly = (): boolean =>
  getRuntime().isWatchOnly();

export const updatePlayerProfileDisplayName = (
  username: string | null,
  ethAddress: string | null,
  solAddress: string | null,
): void =>
  getRuntime().updateProfileDisplayName(username, ethAddress, solAddress);

export const syncPlayerTutorialProgress = (
  completedProblemIds: string[],
  isTutorialCompleted: boolean,
): void =>
  getRuntime().syncTutorialProgress(completedProblemIds, isTutorialCompleted);

export const syncPlayerMiningState = (
  profile: PlayerProfile,
  readRevision: MiningRead,
): void => getRuntime().syncOwnProfileMiningState(profile, readRevision);
