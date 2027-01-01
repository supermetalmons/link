import { nextMiningRevision, type MiningRead } from "./miningRevision.ts";
import type { PlayerProfile } from "../connection/connectionModels";
import type { SessionUser } from "../session/sessionAuth";
import type { InitialIdentityRead } from "../services/initialIdentityBootstrap";

interface SpectatorMiningContext {
  storage: Pick<
    typeof import("../utils/storage").storage,
    "getLoginId" | "getProfileId"
  >;
  sessionAuth: { readonly currentUser: SessionUser | null };
  getSessionGuard(): () => boolean;
  getPendingMine(profileId: string): Promise<unknown> | undefined;
  wasInitialIdentityConsumed(user: SessionUser): boolean;
  peekInitialIdentity(user: SessionUser): Promise<InitialIdentityRead> | null;
  connection: {
    getProfileByLoginId(
      loginId: string,
      beforeSend?: () => void,
    ): Promise<PlayerProfile>;
  };
  syncOwnProfileMiningState(
    profile: PlayerProfile,
    readRevision: MiningRead,
  ): void;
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
              syncOwnProfileMiningState(
                identity.profile,
                result.miningReadRevision,
              );
            return;
          }
        }
      } catch {}
    }
  }
  if (!isCurrent()) return;
  let readRevision = nextMiningRevision();
  const profile = await connection.getProfileByLoginId(storedLoginId, () => {
    readRevision = nextMiningRevision();
  });
  if (isCurrent() && profile.id === storedProfileId)
    syncOwnProfileMiningState(profile, readRevision);
}
