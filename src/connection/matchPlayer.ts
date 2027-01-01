import type { MiningRead } from "../island/miningRevision";
import { withLatestRatings } from "../utils/playerRatings";
import { isReadablePlayerProfile } from "@mons/shared/profiles";
import type { PlayerProfile } from "./connectionModels";
import type { ConnectionServices } from "./browserConnectionServices";
import type { ProfileClient } from "./profileClient";

type PlayerServices = Pick<
  ConnectionServices,
  | "setupPlayerId"
  | "sessionAuth"
  | "inventory"
  | "peekInitialIdentity"
  | "wasInitialIdentityConsumed"
  | "profilesForUids"
  | "rememberOwnLookup"
  | "ownProfileStore"
  | "didGetPlayerProfile"
  | "console"
>;
type PlayerDependencies = {
  getSessionEpoch(): number;
  getLocalProfileId(): string | null;
  profiles: Pick<ProfileClient, "getPlayerProfileWithRetry">;
  observeMiningFrozen(uid: string | null): void;
};

export class MatchPlayer {
  private readonly services: PlayerServices;
  private readonly deps: PlayerDependencies;
  private actorUid: string | null = null;
  private hydration: {
    uid: string;
    sessionEpoch: number;
    refreshRequested: boolean;
    done: Promise<void>;
  } | null = null;

  constructor(services: PlayerServices, deps: PlayerDependencies) {
    this.services = services;
    this.deps = deps;
  }

  get uid() {
    return this.actorUid;
  }

  get pending() {
    return this.hydration?.sessionEpoch === this.deps.getSessionEpoch()
      ? this.hydration.done
      : undefined;
  }

  cancelHydration() {
    this.hydration = null;
  }

  private get currentVerifiedProfile() {
    return this.services.ownProfileStore.profileFor(
      this.services.sessionAuth.currentUser,
    );
  }

  setActor(uid: string | null, reuseInitialIdentity = false) {
    if (this.actorUid !== uid) {
      this.cancelHydration();
      this.actorUid = uid;
      this.deps.observeMiningFrozen(uid);
    }
    if (uid) this.hydrate(uid, reuseInitialIdentity);
  }

  private hydrate(uid: string, reuseInitialIdentity = false): void {
    const expectedEpoch = this.deps.getSessionEpoch();
    this.services.setupPlayerId(uid, false);
    const activeRequest = this.hydration;
    if (
      activeRequest?.uid === uid &&
      activeRequest.sessionEpoch === expectedEpoch
    ) {
      activeRequest.refreshRequested = true;
      return;
    }
    const request = {
      uid,
      sessionEpoch: expectedEpoch,
      refreshRequested: false,
      done: Promise.resolve(),
    };
    this.hydration = request;
    const isHydrationActive = () =>
      this.hydration === request &&
      this.deps.getSessionEpoch() === expectedEpoch &&
      this.actorUid === uid;
    const initialUser = this.services.sessionAuth.currentUser;
    const canUseInitialIdentity =
      reuseInitialIdentity && initialUser?.uid === uid;
    const verifiedIdAtStart = this.currentVerifiedProfile?.id;
    let miningReadRevision: MiningRead | undefined;
    let fromLookup = false;
    let canApplyProfile = () => true;
    const loadProfile = async (): Promise<PlayerProfile | null> => {
      const profileId = this.deps.getLocalProfileId();
      const mine =
        profileId && this.services.inventory.getPendingMine(profileId);
      if (mine) {
        await mine;
        canApplyProfile = () =>
          this.services.sessionAuth.currentUser === initialUser &&
          this.deps.getLocalProfileId() === profileId;
        if (!canApplyProfile()) return null;
      } else if (canUseInitialIdentity) {
        const pendingIdentity = this.services.peekInitialIdentity(initialUser);
        if (pendingIdentity) {
          try {
            const result = await pendingIdentity;
            if (
              !isHydrationActive() ||
              this.services.sessionAuth.currentUser !== initialUser
            )
              return null;
            if (result.user === initialUser) {
              const identity = result.read();
              if (identity.ok && identity.profile) {
                canApplyProfile = () => {
                  result.read();
                  return true;
                };
                miningReadRevision = result.miningReadRevision;
                return identity.profile;
              }
            }
          } catch {}
        } else if (this.services.wasInitialIdentityConsumed(initialUser)) {
          const profile = this.services.profilesForUids[uid];
          if (
            this.services.sessionAuth.currentUser === initialUser &&
            isReadablePlayerProfile(profile) &&
            profile.id === this.deps.getLocalProfileId()
          ) {
            canApplyProfile = () =>
              this.services.wasInitialIdentityConsumed(initialUser) &&
              this.services.profilesForUids[uid] === profile &&
              profile.id === this.deps.getLocalProfileId();
            return profile;
          }
        }
      }
      if (!isHydrationActive()) return null;
      fromLookup = true;
      return this.deps.profiles.getPlayerProfileWithRetry(
        uid,
        isHydrationActive,
        () => {
          miningReadRevision = this.services.inventory.beginRead();
        },
      );
    };
    request.done = loadProfile()
      .then((profile) => {
        const verified = this.currentVerifiedProfile;
        if (
          !profile ||
          !isHydrationActive() ||
          (verified &&
            verified.id !== verifiedIdAtStart &&
            verified.id !== profile.id) ||
          (canUseInitialIdentity &&
            this.services.sessionAuth.currentUser !== initialUser)
        ) {
          return;
        }
        try {
          if (!canApplyProfile()) return;
        } catch {
          return;
        }
        if (fromLookup && initialUser) {
          if (
            this.services.sessionAuth.currentUser !== initialUser ||
            this.services.sessionAuth.isStoppedForLogout
          )
            return;
          this.services.rememberOwnLookup(initialUser, profile);
          profile = this.services.ownProfileStore.acceptLookup(
            initialUser,
            profile,
          );
        }
        if (miningReadRevision !== undefined)
          this.services.inventory.hydrate(profile, miningReadRevision);
        this.services.didGetPlayerProfile(
          withLatestRatings(profile),
          uid,
          true,
        );
      })
      .catch((error) => {
        if (isHydrationActive()) {
          this.services.console.error(
            "Error getting own player profile:",
            error,
          );
        }
      })
      .finally(() => {
        if (this.hydration !== request) {
          return;
        }
        this.hydration = null;
        if (
          request.refreshRequested &&
          this.deps.getSessionEpoch() === expectedEpoch &&
          this.actorUid === uid
        ) {
          this.hydrate(uid);
        }
      });
  }
}
