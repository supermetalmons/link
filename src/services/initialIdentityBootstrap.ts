import type { SessionIdentityBootstrap } from "@mons/shared/session-bootstrap";
import type { PlayerProfile } from "../connection/connectionModels";
import { profileEditScope } from "../session/applicationDataStorage";
import {
  captureRatingRead,
  hasNewerPresentation,
  nextProfileOrder,
  presentationOrder,
} from "../utils/playerRatings";
import { getProfileByLoginIdViaApi } from "./profileApi";
import { nextMiningRevision, type MiningRead } from "../island/miningRevision";
import {
  captureIdentityHydration,
  type IdentityRatingStorage,
} from "./identityHydration";
import { storage } from "../utils/storage";
import {
  sessionAuth,
  type InitialIdentitySession,
  type SessionUser,
} from "../session/sessionAuth";
import {
  markAuthIdentityReady,
  markAuthRestoreStart,
} from "../session/authRestoreTiming";
import {
  AuthApiError,
  createUserBoundAuthTokenProvider,
  getIdentityViaApi,
} from "./authApi";

export type InitialIdentityRead = {
  readonly user: SessionUser;
  readonly miningReadRevision: MiningRead;
  readonly read: () => SessionIdentityBootstrap;
  readonly refreshIfEdited?: () => Promise<void> | undefined;
};

type Dependencies = {
  auth: {
    readonly currentUser: SessionUser | null;
    prepareInitialIdentity: () => Promise<InitialIdentitySession>;
  };
  read: typeof getIdentityViaApi;
  storage?: IdentityRatingStorage &
    Partial<Pick<typeof storage, "getLastProfileSave">>;
  lookup?: typeof getProfileByLoginIdViaApi;
};

export function createInitialIdentityBootstrap(dependencies: Dependencies) {
  let revision = 0;
  let pending: Promise<InitialIdentityRead> | null = null;
  let retained: InitialIdentityRead | null = null;
  let pendingUser: SessionUser | null = null;
  let consumedUser: SessionUser | null = null;
  const ownLookups = new WeakMap<SessionUser, Map<string, PlayerProfile>>();
  let lookupStart = 0;
  const rememberLookup = (user: SessionUser, profile: PlayerProfile) => {
    if (presentationOrder(profile) <= lookupStart) return;
    let profiles = ownLookups.get(user);
    if (!profiles) {
      profiles = new Map();
      ownLookups.set(user, profiles);
    }
    const current = profiles.get(profile.id);
    if (
      !current ||
      presentationOrder(current) <= lookupStart ||
      hasNewerPresentation(profile, current)
    )
      profiles.set(profile.id, profile);
  };
  const repairs = new WeakMap<
    InitialIdentityRead,
    Promise<InitialIdentityRead>
  >();
  const invalidate = () => {
    revision += 1;
    pending = null;
    retained = null;
    pendingUser = null;
    consumedUser = null;
  };
  const read = (): Promise<InitialIdentityRead> => {
    if (
      (retained && retained.user !== dependencies.auth.currentUser) ||
      (pendingUser && pendingUser !== dependencies.auth.currentUser)
    )
      invalidate();
    if (pending) return pending;
    consumedUser = null;
    markAuthRestoreStart();
    const expectedRevision = revision;
    let miningRevision = nextMiningRevision();
    lookupStart = nextProfileOrder();
    let hydrate = captureIdentityHydration(dependencies.storage);
    const lastSave = dependencies.storage?.getLastProfileSave;
    let saveAtStart = lastSave?.();
    pendingUser = dependencies.auth.currentUser;
    const assertCurrent = (user: SessionUser) => {
      if (
        expectedRevision !== revision ||
        user !== dependencies.auth.currentUser
      )
        throw new AuthApiError("unauthenticated", "authentication-changed");
    };
    const promise = dependencies.auth
      .prepareInitialIdentity()
      .then(async ({ user, bootstrap }) => {
        assertCurrent(user);
        let value: ReturnType<InitialIdentityRead["read"]>;
        if (bootstrap?.ok || bootstrap?.status === 409) value = bootstrap;
        else {
          miningRevision = nextMiningRevision();
          lookupStart = nextProfileOrder();
          hydrate = captureIdentityHydration(dependencies.storage);
          saveAtStart = lastSave?.();
          try {
            value = await dependencies.read(
              createUserBoundAuthTokenProvider(
                user,
                () => dependencies.auth.currentUser,
              ),
              () => {
                miningRevision = nextMiningRevision();
              },
            );
          } catch (error) {
            if (
              error instanceof AuthApiError &&
              error.code === "failed-precondition" &&
              error.message === "profile-repair-required"
            )
              value = { ok: false, status: 409 };
            else throw error;
          }
        }
        assertCurrent(user);
        if (value.ok) {
          markAuthIdentityReady(value.profile !== null);
        }
        const result: InitialIdentityRead = {
          user,
          miningReadRevision: miningRevision,
          refreshIfEdited() {
            assertCurrent(user);
            if (!value.ok || !value.profile || !dependencies.lookup) return;
            const marker = lastSave?.();
            const id = value.profile.id;
            if (
              !marker ||
              marker === saveAtStart ||
              !marker.startsWith(profileEditScope(user, id))
            )
              return;
            const read = captureRatingRead();
            const token = createUserBoundAuthTokenProvider(
              user,
              () => dependencies.auth.currentUser,
            );
            return dependencies
              .lookup(user.uid, token)
              .catch(() => null)
              .then((latest) => {
                assertCurrent(user);
                // A failed or superseded refresh invalidates the retained identity.
                if (latest?.id !== id || lastSave?.() !== marker) {
                  invalidate();
                  throw new AuthApiError(
                    "unauthenticated",
                    "authentication-changed",
                  );
                }
                rememberLookup(user, read.reconcile(latest).value);
                saveAtStart = marker;
              });
          },
          read: () => {
            assertCurrent(user);
            if (value.ok && value.profile) {
              const profile = hydrate(
                user.uid,
                value.profile,
                ownLookups.get(user)?.get(value.profile.id),
              );
              if (profile !== value.profile) return { ...value, profile };
            }
            return value;
          },
        };
        retained = result;
        return result;
      })
      .catch((error) => {
        if (pending === promise) {
          pending = null;
          retained = null;
        }
        throw error;
      });
    pending = promise;
    return promise;
  };
  return {
    read,
    rememberOwnLookup(user: SessionUser, profile: PlayerProfile) {
      if (pending && user === dependencies.auth.currentUser)
        rememberLookup(user, profile);
    },
    start: () => {
      void read().catch(() => undefined);
    },
    invalidate,
    peek: (user: SessionUser): Promise<InitialIdentityRead> | null =>
      pending && (!pendingUser || pendingUser === user) ? pending : null,
    wasConsumed: (user: SessionUser): boolean =>
      consumedUser === user && user === dependencies.auth.currentUser,
    repair: (
      result: InitialIdentityRead,
      repair: () => Promise<unknown>,
    ): Promise<InitialIdentityRead> => {
      const existing = repairs.get(result);
      if (existing) return existing;
      const value = result.read();
      if (value.ok || value.status !== 409) return Promise.resolve(result);
      const promise = (async () => {
        await repair();
        result.read();
        invalidate();
        return read();
      })().catch((error) => {
        if (repairs.get(result) === promise) repairs.delete(result);
        throw error;
      });
      repairs.set(result, promise);
      return promise;
    },
    consume: (result: InitialIdentityRead) => {
      const value = result.read();
      if (retained === result) {
        consumedUser = value.ok && value.profile ? result.user : null;
        pending = null;
        retained = null;
      }
    },
  };
}

const initialIdentityBootstrap = createInitialIdentityBootstrap({
  auth: sessionAuth,
  read: getIdentityViaApi,
  lookup: getProfileByLoginIdViaApi,
  storage,
});

export const startInitialIdentityBootstrap = initialIdentityBootstrap.start;
export const readInitialIdentity = initialIdentityBootstrap.read;
export const rememberOwnLookup = initialIdentityBootstrap.rememberOwnLookup;
export const invalidateInitialIdentity = initialIdentityBootstrap.invalidate;
export const consumeInitialIdentity = initialIdentityBootstrap.consume;
export const peekInitialIdentity = initialIdentityBootstrap.peek;
export const repairInitialIdentity = initialIdentityBootstrap.repair;
export const wasInitialIdentityConsumed = initialIdentityBootstrap.wasConsumed;
