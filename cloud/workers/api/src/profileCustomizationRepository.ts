import { isDeepStrictEqual } from "node:util";
import { getDefaultMonsSelection } from "@mons/shared/appearance";
import {
  profileCustomizationValue,
  resolveProfileSelection,
  type ProfileSelection,
  type ProfileCustomizationUpdateRequest,
  type ProfileCustomizationUpdateResponse,
  type ReadablePlayerProfile,
} from "@mons/shared/profiles";
import { runConflictRetry } from "./conflictRetry.ts";
import { CanonicalProfileConflict } from "./profileCanonicalD1.ts";
import {
  parseCanonicalOwnedProfileRow,
  prepareCanonicalOwnedProfileRead,
} from "./profileCanonical/ownedProfile.ts";
import {
  parseNullableObjectJson,
  safeInteger,
} from "./profileCanonical/validation.ts";
import {
  buildMutableProfileMutation,
  commitMutableProfileUpdate,
  type CanonicalMutableProfileSnapshot,
} from "./profileMutableD1.ts";

export type ProfileCustomizationProfile = {
  documentName: string;
  eth: string;
  sol: string;
};

export type ProfileCustomizationUpdateOutcome =
  | "updated"
  | "profile-not-found"
  | "login-profile-conflict"
  | "edit-conflict"
  | "stale-edit"
  | (NonNullable<ProfileCustomizationUpdateResponse["applied"]> & {
      revision: number;
      profile?: ReadablePlayerProfile;
    });

export type ProfileCustomizationRepository = {
  updateCustomization: (
    uid: string,
    request: ProfileCustomizationUpdateRequest,
    authorize: (
      profile: ProfileCustomizationProfile,
      selection?: ProfileSelection,
    ) => Promise<void>,
  ) => Promise<ProfileCustomizationUpdateOutcome>;
};

function customizedProfile(
  profile: CanonicalMutableProfileSnapshot,
  request: ProfileCustomizationUpdateRequest,
) {
  if (request.field === "emojiAndAura") {
    return {
      ...profile.profile,
      emoji: request.value.emoji,
      aura: request.value.aura,
    };
  }
  if (request.field === "completedProblems") {
    return { ...profile.profile, completedProblemIds: request.value };
  }
  if (request.field === "tutorialCompleted") {
    return { ...profile.profile, isTutorialCompleted: request.value };
  }
  return { ...profile.profile, [request.field]: request.value };
}

function effectiveProfile({ profile }: CanonicalMutableProfileSnapshot) {
  return {
    ...profile,
    profileMons: profile.profileMons ?? getDefaultMonsSelection(profile.id),
  };
}

function mergeSlots<T extends object>(initial: T, update: T, current: T): T {
  // Legacy requests replace the whole selection unless the two edits are clearly disjoint.
  if (isDeepStrictEqual(initial, update)) return update;
  const result = { ...current };
  for (const slot in { ...initial, ...update }) {
    if (initial[slot] === update[slot]) continue;
    if (initial[slot] !== current[slot]) return update;
    if (update[slot] === undefined) delete result[slot];
    else result[slot] = update[slot];
  }
  return result;
}

function rebaseLegacySelection(
  initial: CanonicalMutableProfileSnapshot,
  current: CanonicalMutableProfileSnapshot,
  request: ProfileCustomizationUpdateRequest,
): ProfileSelection | undefined {
  if (request.field === "cardStickers")
    return {
      field: request.field,
      value: mergeSlots(
        initial.profile.cardStickers,
        request.value,
        current.profile.cardStickers,
      ),
    };
  if (request.field === "profileMons" && request.value)
    return {
      field: request.field,
      value: mergeSlots(
        effectiveProfile(initial).profileMons,
        request.value,
        effectiveProfile(current).profileMons,
      ),
    };
  return undefined;
}

function customizationTarget(request: ProfileCustomizationUpdateRequest) {
  return "slot" in request && request.slot
    ? `${request.field}.${request.slot}`
    : request.field;
}

function editConflict(
  request: ProfileCustomizationUpdateRequest,
  current: CanonicalMutableProfileSnapshot,
  revisionsJson: unknown,
  initial?: CanonicalMutableProfileSnapshot,
): "stale-edit" | "edit-conflict" | undefined {
  if (
    request.ifProfileId !== undefined &&
    request.ifProfileId !== current.profileId
  )
    return "edit-conflict";
  const value = profileCustomizationValue(current.profile, request);
  if (
    request.ifCurrent !== undefined &&
    !isDeepStrictEqual(request.ifCurrent, value)
  )
    return "stale-edit";
  if (request.ifCurrent === undefined && !("slot" in request && request.slot)) {
    if (
      initial?.profileId === current.profileId &&
      request.field === "profileMons" &&
      request.value === null &&
      !isDeepStrictEqual(
        initial.profile.profileMons,
        current.profile.profileMons,
      )
    )
      return "edit-conflict";
    return;
  }

  if (initial && initial.profileId !== current.profileId)
    return "edit-conflict";
  const base =
    request.ifProfileRevision ?? initial?.revision ?? current.revision;
  if (base === current.revision) return;
  const revisions = parseNullableObjectJson(revisionsJson);
  if (
    base > current.revision ||
    revisions?.seen !== current.revision ||
    base < safeInteger(revisions.floor, 1) ||
    base < safeInteger(revisions[request.field] ?? 0) ||
    base < safeInteger(revisions[customizationTarget(request)] ?? 0)
  )
    return "edit-conflict";
}

export function createProfileCustomizationRepository(
  env: Env,
  {
    d1 = env.PROFILE_DB,
    now = Date.now,
  }: { d1?: D1Database; now?: () => number; signal?: AbortSignal } = {},
): ProfileCustomizationRepository {
  return {
    async updateCustomization(uid, request, authorize) {
      let initial: CanonicalMutableProfileSnapshot | undefined;
      return runConflictRetry<ProfileCustomizationUpdateOutcome>({
        maxAttempts: 5,
        async attempt() {
          try {
            const row = await prepareCanonicalOwnedProfileRead(d1, uid).first<
              Record<string, unknown>
            >();
            const resolved = parseCanonicalOwnedProfileRow(row, uid);
            if (!resolved) return { value: "profile-not-found" };
            const owner = resolved.owner;
            const profile = resolved.profile;
            const conflict = editConflict(
              request,
              profile,
              row?.customization_revisions_json,
              initial,
            );
            if (conflict) return { value: conflict };
            if (initial?.profileId !== profile.profileId) initial = profile;
            const slot = resolveProfileSelection(profile.profile, request);
            const selection =
              slot ??
              (initial.revision !== profile.revision
                ? rebaseLegacySelection(initial, profile, request)
                : undefined);
            await authorize(
              {
                documentName: profile.profileId,
                eth: profile.profile.eth || "",
                sol: profile.profile.sol || "",
              },
              selection,
            );
            const mutation = buildMutableProfileMutation(
              profile,
              customizedProfile(profile, selection ?? request),
              now(),
              request.field === "emojiAndAura"
                ? { emojiPresent: true, gameplayEmoji: request.value.emoji }
                : {},
            );
            if (
              request.field !== "completedProblems" &&
              request.field !== "tutorialCompleted"
            )
              mutation.customizationTarget = customizationTarget(request);
            await commitMutableProfileUpdate(d1, mutation, { owner });
            const revision = profile.revision + 1;
            const { ifCurrent, ifProfileId, ifProfileRevision, ...edit } =
              request;
            const acknowledgement = {
              revision,
              ...(ifProfileId !== undefined &&
                ifProfileRevision !== undefined &&
                ifProfileRevision < profile.revision && {
                  profile: {
                    ...mutation.value.profile,
                    profileRevision: revision,
                  },
                }),
            };
            if (slot) return { value: { ...slot, ...acknowledgement } };
            if (
              ifCurrent !== undefined &&
              (edit.field === "cardBackgroundId" ||
                edit.field === "cardSubtitleId" ||
                edit.field === "profileCounter" ||
                edit.field === "emojiAndAura")
            )
              return { value: { ...edit, ...acknowledgement } };
            return { value: "updated" };
          } catch (error) {
            if (error instanceof CanonicalProfileConflict) {
              return { conflict: error };
            }
            throw error;
          }
        },
        exhausted: (lastConflict) =>
          lastConflict ?? new CanonicalProfileConflict(),
      });
    },
  };
}
