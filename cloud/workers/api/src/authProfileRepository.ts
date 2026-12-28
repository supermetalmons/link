import {
  getLinkedAuthMethodsFromProfile,
  type LinkedAuthMethodsResponse,
} from "@mons/shared/auth";
import { PROFILE_REVISION_HEADER } from "@mons/shared/data-contract";
import type { ProfileLookupWireResponse } from "@mons/shared/profiles";
import { AuthApiFailure } from "./authErrors.ts";
import { hasValidUsername } from "./authIdentityCanonical/policy.ts";
import { readCanonicalAuthReadSnapshotByLogin } from "./profileCanonical/authProfile.ts";

export type AuthProfileRepository = {
  getLinkedAuthMethods: (uid: string) => Promise<LinkedAuthMethodsResponse>;
};

export type AuthIdentityReader = (
  uid: string,
  includeProfileRevision: boolean,
) => Promise<ProfileLookupWireResponse>;

export class AuthProfileRepositoryFailure extends Error {
  constructor() {
    super("profile-repository-unavailable");
  }
}

export function readRequestedAuthIdentity(
  request: Request,
  db: D1Database,
  uid: string,
  readIdentity?: AuthIdentityReader,
): Promise<ProfileLookupWireResponse> {
  const includeProfileRevision =
    request.headers.get(PROFILE_REVISION_HEADER) === "1";
  return readIdentity
    ? readIdentity(uid, includeProfileRevision)
    : readAuthIdentityProfile(db, uid, includeProfileRevision);
}

export async function readAuthIdentityProfile(
  db: D1Database,
  uid: string,
  includeProfileRevision = false,
): Promise<ProfileLookupWireResponse> {
  const snapshot = await readCanonicalAuthReadSnapshotByLogin(db, uid);
  if (!snapshot) return { ok: true, profile: null };
  const methods = new Set(snapshot.authMethods.map((method) => method.method));
  if (
    (methods.has("apple") || methods.has("x")) &&
    !hasValidUsername(snapshot.profile.profile.username) &&
    !methods.has("eth") &&
    !methods.has("sol")
  ) {
    throw new AuthApiFailure(
      409,
      "failed-precondition",
      "profile-repair-required",
    );
  }
  const { profile, revision } = snapshot.profile;
  return {
    ok: true,
    profile: includeProfileRevision
      ? { ...profile, profileRevision: revision }
      : profile,
  };
}

function createCanonicalAuthProfileRepository(
  db: D1Database,
): AuthProfileRepository {
  const linkedMethodsResponse = async (
    uid: string,
  ): Promise<LinkedAuthMethodsResponse> => {
    const resolved = await readCanonicalAuthReadSnapshotByLogin(db, uid);
    if (!resolved) {
      const linkedMethods = {
        apple: false,
        eth: false,
        sol: false,
        x: false,
      };
      return {
        ok: true,
        profileId: null,
        linkedMethods,
        appleLinked: false,
      };
    }
    const methodValues = Object.fromEntries(
      resolved.authMethods.map((method) => [method.method, method.rawValue]),
    );
    const linkedMethods = getLinkedAuthMethodsFromProfile({
      appleSub: methodValues.apple,
      eth: methodValues.eth,
      sol: methodValues.sol,
      xUserId: methodValues.x,
    });
    return {
      ok: true,
      profileId: resolved.profile.profileId,
      linkedMethods,
      appleLinked: linkedMethods.apple,
    };
  };
  return {
    getLinkedAuthMethods: (uid) => linkedMethodsResponse(uid),
  };
}

export function createAuthProfileRepository(
  env: Env,
  dependencies: { d1?: D1Database } = {},
): AuthProfileRepository {
  return createCanonicalAuthProfileRepository(
    dependencies.d1 || env.PROFILE_DB,
  );
}
