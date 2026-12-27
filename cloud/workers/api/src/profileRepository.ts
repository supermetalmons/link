import type {
  LeaderboardProfile,
  LeaderboardReadType,
  ReadablePlayerProfile,
} from "@mons/shared/profiles";
import {
  CANONICAL_PROFILE_REDIRECT_LIMIT,
  readCanonicalLeaderboard,
  readCanonicalPublicProfileByLogin,
  resolveCanonicalPublicProfile,
} from "./profileCanonicalD1.ts";
import { readCanonicalProfileIdMap } from "./profileCanonical/auth.ts";
import type { PublicProfileRead } from "./profileCanonical/profiles.ts";

function lookupProfile(
  snapshot: PublicProfileRead | null,
): ReadablePlayerProfile | null {
  if (!snapshot) return null;
  const { profile, revision } = snapshot;
  return revision === undefined
    ? profile
    : { ...profile, profileRevision: revision };
}

export type ProfileRepository = {
  resolveProfileIds: (
    profileIds: readonly string[],
  ) => Promise<(string | null)[]>;
  getProfileById: (
    profileId: string,
    includeProfileRevision?: boolean,
  ) => Promise<ReadablePlayerProfile | null>;
  getProfileByLoginId: (
    loginId: string,
    includeProfileRevision?: boolean,
  ) => Promise<ReadablePlayerProfile | null>;
  readLeaderboard: (
    type: LeaderboardReadType,
    includeProfileRevision?: boolean,
  ) => Promise<LeaderboardProfile[]>;
};

export function createProfileRepository(
  env: Env,
  dependencies: {
    canonical?: ProfileRepository;
    profileDb?: D1Database;
  } = {},
): ProfileRepository {
  if (dependencies.canonical) return dependencies.canonical;
  const db = dependencies.profileDb || env.PROFILE_DB;
  return {
    async resolveProfileIds(profileIds) {
      const resolved = await readCanonicalProfileIdMap(db, profileIds);
      return profileIds.map((id) => resolved.get(id) ?? null);
    },
    async getProfileById(profileId, includeProfileRevision) {
      return lookupProfile(
        await resolveCanonicalPublicProfile(
          db,
          profileId,
          CANONICAL_PROFILE_REDIRECT_LIMIT,
          "null",
          includeProfileRevision,
        ),
      );
    },
    async getProfileByLoginId(loginId, includeProfileRevision) {
      return lookupProfile(
        await readCanonicalPublicProfileByLogin(
          db,
          loginId,
          includeProfileRevision,
        ),
      );
    },
    readLeaderboard: (type, includeProfileRevision) =>
      readCanonicalLeaderboard(db, type, undefined, includeProfileRevision),
  };
}
