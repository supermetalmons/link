import type {
  PlayerMiningData,
  PlayerProfile,
} from "../connection/connectionModels";
import type { SessionUser } from "../session/sessionAuth";
import type { InitialIdentityRead } from "../services/initialIdentityBootstrap";

export type ProfileMiningHydrationDecision =
  | { action: "apply"; mining: PlayerMiningData }
  | { action: "cache"; profileId: string; mining: PlayerMiningData }
  | { action: "ignore" };

export type PendingMiningHydrationDecision =
  | { action: "apply"; mining: PlayerMiningData }
  | { action: "clear" }
  | { action: "wait" };

const cloneMiningState = (mining: PlayerMiningData): PlayerMiningData => ({
  lastRockDate: mining.lastRockDate ?? null,
  materials: { ...mining.materials },
});

export const decideProfileMiningHydration = (
  activeProfileId: string,
  profile: PlayerProfile,
): ProfileMiningHydrationDecision => {
  if (!profile.mining) {
    return { action: "ignore" };
  }
  if (activeProfileId === profile.id) {
    return { action: "apply", mining: profile.mining };
  }
  if (!activeProfileId) {
    return {
      action: "cache",
      profileId: profile.id,
      mining: cloneMiningState(profile.mining),
    };
  }
  return { action: "ignore" };
};

export const decidePendingMiningHydration = (
  activeProfileId: string,
  pending: { profileId: string; mining: PlayerMiningData } | null,
): PendingMiningHydrationDecision => {
  if (!pending || !activeProfileId) {
    return { action: "wait" };
  }
  if (pending.profileId !== activeProfileId) {
    return { action: "clear" };
  }
  return { action: "apply", mining: pending.mining };
};

interface SpectatorMiningContext {
  storage: Pick<
    typeof import("../utils/storage").storage,
    "getLoginId" | "getProfileId"
  >;
  sessionAuth: { readonly currentUser: SessionUser | null };
  getSessionGuard(): () => boolean;
  getPendingMine(profileId: string): Promise<void> | undefined;
  wasInitialIdentityConsumed(user: SessionUser): boolean;
  peekInitialIdentity(user: SessionUser): Promise<InitialIdentityRead> | null;
  connection: { getProfileByLoginId(loginId: string): Promise<PlayerProfile> };
  syncOwnProfileMiningState(profile: PlayerProfile): void;
}

export async function refreshSpectatorMining(
  {
    storage,
    sessionAuth,
    getSessionGuard,
    getPendingMine,
    wasInitialIdentityConsumed,
    peekInitialIdentity,
    connection,
    syncOwnProfileMiningState,
  }: SpectatorMiningContext,
  reuseInitialIdentity = false,
) {
  const storedLoginId = storage.getLoginId("");
  const storedProfileId = storage.getProfileId("");
  if (storedLoginId === "" || storedProfileId === "") {
    return;
  }
  const sessionGuard = getSessionGuard();
  const user = sessionAuth.currentUser;
  const isCurrent = () =>
    sessionGuard() &&
    sessionAuth.currentUser === user &&
    storage.getLoginId("") === storedLoginId &&
    storage.getProfileId("") === storedProfileId;
  const mine = getPendingMine(storedProfileId);
  if (mine) await mine;
  else if (reuseInitialIdentity && user?.uid === storedLoginId) {
    if (wasInitialIdentityConsumed(user)) return;
    const pendingIdentity = peekInitialIdentity(user);
    if (pendingIdentity) {
      try {
        const result = await pendingIdentity;
        if (!isCurrent()) return;
        if (result.user === user) {
          const identity = result.read();
          if (identity.ok) {
            if (identity.profile?.id === storedProfileId)
              syncOwnProfileMiningState(identity.profile);
            return;
          }
        }
      } catch {}
    }
  }
  if (!isCurrent()) return;
  const profile = await connection.getProfileByLoginId(storedLoginId);
  if (isCurrent() && profile.id === storedProfileId)
    syncOwnProfileMiningState(profile);
}
