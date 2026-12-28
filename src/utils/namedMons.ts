import {
  MON_SELECTION_CATALOG,
  getDefaultMonsSelection,
  type MonSelectionKind,
  type SelectedMons,
} from "@mons/shared/appearance";
import { PlayerProfile } from "../connection/connectionModels";
import { storage } from "../utils/storage";
import { getOwnProfilePresentation } from "../connection/ownProfileStore";
import { flushDeferredProfilePresentation } from "../connection/deferredProfilePresentation";

export enum MonType {
  DEMON = "demon",
  ANGEL = "angel",
  DRAINER = "drainer",
  SPIRIT = "spirit",
  MYSTIC = "mystic",
}

export const demonTypes = MON_SELECTION_CATALOG.demon;
export const angelTypes = MON_SELECTION_CATALOG.angel;
export const drainerTypes = MON_SELECTION_CATALOG.drainer;
export const spiritTypes = MON_SELECTION_CATALOG.spirit;
export const mysticTypes = MON_SELECTION_CATALOG.mystic;
export const royalAguapwoshiDrainerIndex = 5;
export { getDefaultMonsSelection };

export function getMonId(type: MonSelectionKind, index: number): string {
  const name = MON_SELECTION_CATALOG[type][index];
  if (name === undefined) throw new RangeError("invalid-mon-selection");
  return `${name}_${type}`;
}

export function getMonsSelection(
  isOtherPlayer: boolean,
  profile: PlayerProfile | null,
): SelectedMons {
  const profileId = isOtherPlayer
    ? (profile?.id ?? "")
    : storage.getProfileId("");
  const owner = isOtherPlayer ? profile : getOwnProfilePresentation(profileId);
  if (!owner && !isOtherPlayer) flushDeferredProfilePresentation();
  const selected = owner
    ? owner.profileMons
    : isOtherPlayer
      ? null
      : storage.getProfileMons(null);
  if (selected !== null) return { ...selected };
  return getDefaultMonsSelection(profileId);
}

export function getMonsIndexes(
  isOtherPlayer: boolean,
  profile: PlayerProfile | null,
): [number, number, number, number, number] {
  const selected = getMonsSelection(isOtherPlayer, profile);
  return [
    selected.demon,
    selected.angel,
    selected.drainer,
    selected.spirit,
    selected.mystic,
  ];
}

export function getOwnMonIdByType(type: MonType): string {
  const indexes = getMonsIndexes(false, null);
  const typeToIndexMap: Record<MonType, number> = {
    [MonType.DEMON]: indexes[0],
    [MonType.ANGEL]: indexes[1],
    [MonType.DRAINER]: indexes[2],
    [MonType.SPIRIT]: indexes[3],
    [MonType.MYSTIC]: indexes[4],
  };
  return getMonId(type, typeToIndexMap[type]);
}
