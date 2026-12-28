import {
  isAura,
  isCardBackgroundId,
  isCardSubtitleId,
  isEmojiAppearance,
  isEmojiId,
  isProfileCounter,
  isSelectedMons,
  isMonSelectionIndex,
  isStickerName,
  isStickerMap,
  isStickerSlot,
  MON_SELECTION_CATALOG,
  getDefaultMonsSelection,
  withMonSelection,
  withStickerSelection,
  type MonSelectionKind,
  type StickerSlot,
  type StickerName,
  PROFILE_FALLBACK_EMOJI_COUNT,
  PROFILE_STICKER_CATALOG,
  INVENTORY_EMOJI_START,
  getProfileFallbackEmojiId,
  type ProfileAppearance,
  type CardBackgroundId,
  type CardSubtitleId,
  type ProfileCounter,
  type SelectedMons,
  type StickerMap,
} from "./appearance.js";
import { isProfileRevision } from "./data-contract.js";
import type { MiningMaterialName, MiningSnapshot } from "./mining.js";
import { MATERIAL_KEYS, isMiningSnapshot } from "./mining.js";

export type ProfileLookupKind = "login" | "profile";

export type ProfileLookupRequest = {
  kind: ProfileLookupKind;
  id: string;
  includeProfileRevision?: true;
};

export type ResolveProfileIdRequest = { profileId: string };

export type ResolveProfileIdResponse = { ok: true; profileId: string | null };

export const MAX_PROFILE_ID_BATCH_SIZE = 33;
export const MAX_PROFILE_ID_REQUEST_BYTES = 4096;

export type ResolveProfileIdsRequest = { profileIds: string[] };

export type ResolveProfileIdsResponse = {
  ok: true;
  profileIds: (string | null)[];
};

export type LeaderboardReadType =
  "rating" | "mp" | MiningMaterialName | "total";

export interface PlayerProfile extends ProfileAppearance {
  id: string;
  nonce?: number;
  rating?: number;
  totalManaPoints?: number;
  win?: boolean;
  username: string | null;
  eth: string | null;
  sol: string | null;
  feb2026UniqueOpponentsCount?: number;
  completedProblemIds?: string[];
  isTutorialCompleted?: boolean;
  mining?: MiningSnapshot;
}

export interface CompletePlayerProfile extends PlayerProfile {
  nonce: number;
  rating: number;
  totalManaPoints: number;
  win: boolean;
  mining: MiningSnapshot;
}

export interface ProfileLookupResponse {
  ok: true;
  profile: CompletePlayerProfile | null;
}

export interface LeaderboardReadRequest {
  type: LeaderboardReadType;
  includeProfileRevision?: true;
}

export type ReadablePlayerProfile = CompletePlayerProfile & {
  profileRevision?: number;
};

export type LeaderboardProfile = ReadablePlayerProfile;

export interface ProfileLookupWireResponse {
  ok: true;
  profile: ReadablePlayerProfile | null;
}

export interface LeaderboardReadResponse {
  ok: true;
  profiles: LeaderboardProfile[];
}

export type ProfileCustomizationField =
  | "emojiAndAura"
  | "cardBackgroundId"
  | "cardSubtitleId"
  | "profileCounter"
  | "profileMons"
  | "cardStickers"
  | "completedProblems"
  | "tutorialCompleted";

type ProfileScalarEdit =
  | {
      field: "emojiAndAura";
      value: Pick<ProfileAppearance, "emoji" | "aura">;
    }
  | { field: "cardBackgroundId"; value: CardBackgroundId }
  | { field: "cardSubtitleId"; value: CardSubtitleId }
  | { field: "profileCounter"; value: ProfileCounter };

type ProfileCustomizationEdit =
  | ProfileScalarEdit
  | {
      field: "profileMons";
      value: SelectedMons | null;
      slot?: MonSelectionKind;
    }
  | { field: "cardStickers"; value: StickerMap; slot?: StickerSlot }
  | { field: "completedProblems"; value: string[] }
  | { field: "tutorialCompleted"; value: boolean };

export type ProfileCustomizationValue =
  | number
  | ProfileCounter
  | StickerName
  | null
  | Pick<ProfileAppearance, "emoji" | "aura">;

export type ProfileCustomizationUpdateRequest = ProfileCustomizationEdit & {
  ifCurrent?: ProfileCustomizationValue;
  ifProfileRevision?: number;
  ifProfileId?: string;
};

export function profileCustomizationValue(
  current: ProfileAppearance & { id: string },
  request: ProfileCustomizationEdit,
): ProfileCustomizationValue | undefined {
  switch (request.field) {
    case "emojiAndAura":
      return { emoji: current.emoji, aura: current.aura };
    case "cardBackgroundId":
    case "cardSubtitleId":
    case "profileCounter":
      return current[request.field];
    case "profileMons":
      return request.slot
        ? (current.profileMons ?? getDefaultMonsSelection(current.id))[
            request.slot
          ]
        : undefined;
    case "cardStickers":
      return request.slot
        ? (current.cardStickers[request.slot] ?? null)
        : undefined;
    default:
      return undefined;
  }
}

export type ProfileSelection =
  | { field: "profileMons"; value: SelectedMons }
  | { field: "cardStickers"; value: StickerMap };

export type ProfileCustomizationUpdateResponse = {
  ok: true;
  profileRevision?: number;
  profile?: ReadablePlayerProfile;
  applied?: ProfileScalarEdit | ProfileSelection;
};

export function resolveProfileSelection(
  current: Pick<PlayerProfile, "id" | "profileMons" | "cardStickers">,
  request: ProfileCustomizationUpdateRequest,
): ProfileSelection | undefined {
  if (request.field === "profileMons" && request.slot && request.value) {
    const { slot, value } = request;
    return {
      field: request.field,
      value: withMonSelection(
        current.profileMons ?? getDefaultMonsSelection(current.id),
        slot,
        value[slot],
      ),
    };
  }
  if (request.field === "cardStickers" && request.slot) {
    const { slot, value } = request;
    return {
      field: request.field,
      value: withStickerSelection(current.cardStickers, slot, value[slot]),
    };
  }
  return undefined;
}

const PROFILE_KEYS = Object.freeze([
  "id",
  "nonce",
  "rating",
  "totalManaPoints",
  "win",
  "emoji",
  "aura",
  "cardBackgroundId",
  "cardSubtitleId",
  "profileCounter",
  "profileMons",
  "cardStickers",
  "username",
  "eth",
  "sol",
  "feb2026UniqueOpponentsCount",
  "completedProblemIds",
  "isTutorialCompleted",
  "mining",
]);
const REQUIRED_PROFILE_KEYS = Object.freeze([
  "id",
  "nonce",
  "rating",
  "totalManaPoints",
  "win",
  "emoji",
  "aura",
  "cardBackgroundId",
  "cardSubtitleId",
  "profileCounter",
  "profileMons",
  "cardStickers",
  "username",
  "eth",
  "sol",
  "mining",
]);
const LEADERBOARD_READ_TYPES: readonly LeaderboardReadType[] = Object.freeze([
  "rating",
  "mp",
  ...MATERIAL_KEYS,
  "total",
]);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasExactKeys = (
  value: object,
  expectedKeys: readonly string[],
): boolean => {
  const actualKeys = Object.keys(value);
  return (
    actualKeys.length === expectedKeys.length &&
    actualKeys.every((key) => expectedKeys.includes(key))
  );
};

const hasOnlyKeys = (value: object, allowedKeys: readonly string[]): boolean =>
  Object.keys(value).every((key) => allowedKeys.includes(key));

const isOptionalFiniteNumber = (value: unknown): value is number | undefined =>
  value === undefined || (typeof value === "number" && Number.isFinite(value));

const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

const isPlayerProfile = (value: unknown): value is CompletePlayerProfile =>
  isRecord(value) &&
  hasOnlyKeys(value, PROFILE_KEYS) &&
  REQUIRED_PROFILE_KEYS.every((key) => Object.hasOwn(value, key)) &&
  typeof value.id === "string" &&
  value.id !== "" &&
  typeof value.nonce === "number" &&
  Number.isFinite(value.nonce) &&
  typeof value.rating === "number" &&
  Number.isFinite(value.rating) &&
  typeof value.totalManaPoints === "number" &&
  Number.isFinite(value.totalManaPoints) &&
  typeof value.win === "boolean" &&
  isEmojiId(value.emoji) &&
  isAura(value.aura) &&
  isCardBackgroundId(value.cardBackgroundId) &&
  isCardSubtitleId(value.cardSubtitleId) &&
  isProfileCounter(value.profileCounter) &&
  (value.profileMons === null || isSelectedMons(value.profileMons)) &&
  isStickerMap(value.cardStickers) &&
  isNullableString(value.username) &&
  isNullableString(value.eth) &&
  isNullableString(value.sol) &&
  isOptionalFiniteNumber(value.feb2026UniqueOpponentsCount) &&
  (value.completedProblemIds === undefined ||
    (Array.isArray(value.completedProblemIds) &&
      value.completedProblemIds.every((item) => typeof item === "string"))) &&
  (value.isTutorialCompleted === undefined ||
    typeof value.isTutorialCompleted === "boolean") &&
  isMiningSnapshot(value.mining);

const isProfileLookupRequest = (
  value: unknown,
): value is ProfileLookupRequest =>
  isRecord(value) &&
  (hasExactKeys(value, ["kind", "id"]) ||
    (hasExactKeys(value, ["kind", "id", "includeProfileRevision"]) &&
      value.includeProfileRevision === true)) &&
  (value.kind === "login" || value.kind === "profile") &&
  typeof value.id === "string" &&
  value.id.trim() !== "";

export const isProfileLookupWireResponse = (
  value: unknown,
): value is ProfileLookupWireResponse =>
  isRecord(value) &&
  hasExactKeys(value, ["ok", "profile"]) &&
  value.ok === true &&
  (value.profile === null || isReadablePlayerProfile(value.profile));

const isProfileLookupResponse = (
  value: unknown,
): value is ProfileLookupResponse =>
  isProfileLookupWireResponse(value) &&
  value.profile?.profileRevision === undefined;

const isProfileId = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

const isResolveProfileIdRequest = (
  value: unknown,
): value is ResolveProfileIdRequest =>
  isRecord(value) &&
  hasExactKeys(value, ["profileId"]) &&
  isProfileId(value.profileId);

const isResolveProfileIdResponse = (
  value: unknown,
): value is ResolveProfileIdResponse =>
  isRecord(value) &&
  hasExactKeys(value, ["ok", "profileId"]) &&
  value.ok === true &&
  (value.profileId === null || isProfileId(value.profileId));

const isProfileIdBatch = (value: unknown): value is unknown[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.length <= MAX_PROFILE_ID_BATCH_SIZE;

const isResolveProfileIdsRequest = (
  value: unknown,
): value is ResolveProfileIdsRequest =>
  isRecord(value) &&
  hasExactKeys(value, ["profileIds"]) &&
  isProfileIdBatch(value.profileIds) &&
  value.profileIds.every(isProfileId);

const isResolveProfileIdsResponse = (
  value: unknown,
): value is ResolveProfileIdsResponse =>
  isRecord(value) &&
  hasExactKeys(value, ["ok", "profileIds"]) &&
  value.ok === true &&
  isProfileIdBatch(value.profileIds) &&
  value.profileIds.every((id) => id === null || isProfileId(id));

const isLeaderboardReadType = (value: unknown): value is LeaderboardReadType =>
  typeof value === "string" &&
  (LEADERBOARD_READ_TYPES as readonly unknown[]).includes(value);

const isLeaderboardReadRequest = (
  value: unknown,
): value is LeaderboardReadRequest =>
  isRecord(value) &&
  (hasExactKeys(value, ["type"]) ||
    (hasExactKeys(value, ["type", "includeProfileRevision"]) &&
      value.includeProfileRevision === true)) &&
  isLeaderboardReadType(value.type);

export function isReadablePlayerProfile(
  value: unknown,
): value is ReadablePlayerProfile {
  if (!isRecord(value) || !("profileRevision" in value))
    return isPlayerProfile(value);
  const { profileRevision, ...profile } = value;
  return isProfileRevision(profileRevision) && isPlayerProfile(profile);
}

const isLeaderboardReadResponse = (
  value: unknown,
): value is LeaderboardReadResponse =>
  isRecord(value) &&
  hasExactKeys(value, ["ok", "profiles"]) &&
  value.ok === true &&
  Array.isArray(value.profiles) &&
  value.profiles.every(isReadablePlayerProfile);

const isCustomizationEdit = (
  value: unknown,
): value is ProfileCustomizationEdit => {
  if (!isRecord(value)) return false;
  if (hasExactKeys(value, ["field", "value", "slot"])) {
    if (value.field === "profileMons")
      return (
        typeof value.slot === "string" &&
        Object.hasOwn(MON_SELECTION_CATALOG, value.slot) &&
        isSelectedMons(value.value)
      );
    return (
      value.field === "cardStickers" &&
      isStickerSlot(value.slot) &&
      isStickerMap(value.value)
    );
  }
  if (!hasExactKeys(value, ["field", "value"])) return false;
  switch (value.field) {
    case "emojiAndAura":
      return (
        isEmojiAppearance(value.value) &&
        (value.value.aura === "none" ||
          value.value.emoji >= INVENTORY_EMOJI_START)
      );
    case "cardBackgroundId":
      return isCardBackgroundId(value.value);
    case "cardSubtitleId":
      return isCardSubtitleId(value.value);
    case "profileCounter":
      return isProfileCounter(value.value);
    case "profileMons":
      return value.value === null || isSelectedMons(value.value);
    case "cardStickers":
      return isStickerMap(value.value);
    case "completedProblems":
      return (
        Array.isArray(value.value) &&
        value.value.length <= 256 &&
        value.value.every(
          (item) => typeof item === "string" && item.length <= 128,
        )
      );
    case "tutorialCompleted":
      return typeof value.value === "boolean";
    default:
      return false;
  }
};

const isProfileCustomizationUpdateRequest = (
  value: unknown,
): value is ProfileCustomizationUpdateRequest => {
  if (!isRecord(value) || !("ifCurrent" in value))
    return isCustomizationEdit(value);
  const { ifCurrent, ifProfileRevision, ifProfileId, ...edit } = value;
  if ("ifProfileRevision" in value && !isProfileRevision(ifProfileRevision))
    return false;
  if (
    "ifProfileId" in value &&
    (!isProfileId(ifProfileId) || !ifProfileRevision)
  )
    return false;
  if (!isCustomizationEdit(edit)) return false;
  switch (edit.field) {
    case "profileMons":
      return !!edit.slot && isMonSelectionIndex(edit.slot, ifCurrent);
    case "cardStickers":
      return (
        !!edit.slot &&
        (ifCurrent === null || isStickerName(edit.slot, ifCurrent))
      );
    case "emojiAndAura":
      return isEmojiAppearance(ifCurrent);
    case "cardBackgroundId":
    case "cardSubtitleId":
    case "profileCounter":
      return isCustomizationEdit({ field: edit.field, value: ifCurrent });
    default:
      return false;
  }
};

const isProfileCustomizationUpdateResponse = (
  value: unknown,
): value is ProfileCustomizationUpdateResponse => {
  if (!isRecord(value) || value.ok !== true) return false;
  if (hasExactKeys(value, ["ok"])) return true;
  const { applied, profileRevision, profile } = value;
  return (
    (hasExactKeys(value, ["ok", "profileRevision", "applied"]) ||
      (hasExactKeys(value, ["ok", "profileRevision", "applied", "profile"]) &&
        isReadablePlayerProfile(profile) &&
        profile.profileRevision === profileRevision)) &&
    isProfileRevision(profileRevision) &&
    isCustomizationEdit(applied) &&
    !("slot" in applied) &&
    applied.field !== "completedProblems" &&
    applied.field !== "tutorialCompleted" &&
    applied.value !== null
  );
};

const cropAddress = (address: string): string =>
  `${address.slice(0, 4)}...${address.slice(-4)}`;

export {
  LEADERBOARD_READ_TYPES,
  PROFILE_STICKER_CATALOG,
  PROFILE_FALLBACK_EMOJI_COUNT,
  getProfileFallbackEmojiId,
  isLeaderboardReadRequest,
  isLeaderboardReadResponse,
  isLeaderboardReadType,
  isPlayerProfile,
  isProfileCustomizationUpdateRequest,
  isProfileCustomizationUpdateResponse,
  isProfileLookupRequest,
  isProfileLookupResponse,
  isResolveProfileIdRequest,
  isResolveProfileIdResponse,
  isResolveProfileIdsRequest,
  isResolveProfileIdsResponse,
  cropAddress,
};
