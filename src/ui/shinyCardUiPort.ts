import type { Aura, ProfileAppearance } from "@mons/shared/appearance";
import type { MatchRatingStats } from "@mons/shared/ratings";
import type { PlayerProfile } from "../connection/connectionModels";
import { flushDeferredProfilePresentation } from "../connection/deferredProfilePresentation";

export type ActiveInventoryItemSelection = {
  avatarId: number | null;
  specialIds: ReadonlySet<number>;
};

export type ShinyCardUiApi = {
  isVisible(): boolean;
  dispose?(): void;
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

let binding: { api: ShinyCardUiApi; unbind(): void } | null = null;

const getApi = (): ShinyCardUiApi => {
  if (!binding) {
    throw new Error("shiny-card-ui-not-bound");
  }
  return binding.api;
};

export const bindShinyCardUi = (api: ShinyCardUiApi): (() => void) => {
  binding?.unbind();
  const registration = {
    api,
    unbind() {
      if (binding !== registration) return;
      binding = null;
      api.dispose?.();
    },
  };
  binding = registration;
  return registration.unbind;
};

export const isShinyCardVisible = (): boolean =>
  binding?.api.isVisible() ?? false;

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
  binding?.api.updateRatings?.(stats);
};

export function replaceBoardCardProfile(
  previous: PlayerProfile,
  profile: PlayerProfile,
  displayName: string,
) {
  binding?.api.replaceBoardProfile?.(previous, profile, displayName);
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
