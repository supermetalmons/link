import type { Aura, ProfileAppearance } from "@mons/shared/appearance";
import type { MatchRatingStats } from "@mons/shared/ratings";
import type { PlayerProfile } from "../connection/connectionModels";
import { flushDeferredProfilePresentation } from "../connection/deferredProfilePresentation";

export type ActiveInventoryItemSelection = {
  avatarId: number | null;
  specialIds: ReadonlySet<number>;
};

export type ShinyCardUiApi = {
  show: (
    profile: PlayerProfile | null,
    displayName: string,
    isOtherPlayer: boolean,
  ) => Promise<void>;
  hide: () => void;
  updateDisplayName: (displayName: string) => void;
  updateRatings?: (stats: MatchRatingStats) => void;
  replaceBoardProfile?: (
    previous: PlayerProfile,
    profile: PlayerProfile,
    displayName: string,
  ) => void;
  getActiveInventoryItemSelection: (
    profile?: ProfileAppearance,
  ) => ActiveInventoryItemSelection;
  setOwnershipVerifiedSpecialItem: (id: number) => void;
  setOwnershipVerifiedIdCardEmoji: (id: number, aura: Aura) => void;
};

let api: ShinyCardUiApi | null = null;

export let showsShinyCardSomewhere = false;

const getApi = (): ShinyCardUiApi => {
  if (!api) {
    throw new Error("shiny-card-ui-not-bound");
  }
  return api;
};

export const bindShinyCardUi = (nextApi: ShinyCardUiApi): (() => void) => {
  api = nextApi;
  return () => {
    if (api === nextApi) {
      api = null;
      showsShinyCardSomewhere = false;
    }
  };
};

export const setShinyCardVisible = (visible: boolean): void => {
  showsShinyCardSomewhere = visible;
};

export const showShinyCard = (
  profile: PlayerProfile | null,
  displayName: string,
  isOtherPlayer: boolean,
): Promise<void> => {
  if (!isOtherPlayer) flushDeferredProfilePresentation();
  return getApi().show(profile, displayName, isOtherPlayer);
};

export const hideShinyCard = (): void => {
  getApi().hide();
};

export const updateShinyCardDisplayName = (displayName: string): void => {
  getApi().updateDisplayName(displayName);
};

export const updateShinyCardRatings = (stats: MatchRatingStats): void => {
  api?.updateRatings?.(stats);
};

export function replaceBoardCardProfile(
  previous: PlayerProfile,
  profile: PlayerProfile,
  displayName: string,
) {
  api?.replaceBoardProfile?.(previous, profile, displayName);
}

export const getActiveInventoryItemSelection = (
  profile?: ProfileAppearance,
): ActiveInventoryItemSelection => {
  flushDeferredProfilePresentation();
  return getApi().getActiveInventoryItemSelection(profile);
};

export const setOwnershipVerifiedSpecialItem = (id: number): void => {
  getApi().setOwnershipVerifiedSpecialItem(id);
};

export const setOwnershipVerifiedIdCardEmoji = (
  id: number,
  aura: Aura,
): void => {
  getApi().setOwnershipVerifiedIdCardEmoji(id, aura);
};
