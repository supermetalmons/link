import type { MineRockResponse, MiningSnapshot } from "@mons/shared/mining";
import type { SessionAuth } from "../session/sessionAuth";
import type { PlayerMiningMaterials } from "./connectionModels";
import { createUserBoundAuthTokenProvider } from "../services/authApi";
import type { mineRockViaApi } from "../services/miningApi";
import type { getProfileByLoginIdViaApi } from "../services/profileApi";

type MiningResult = MineRockResponse & { refreshed?: MiningSnapshot };

export type MiningClient = ReturnType<typeof createMiningClient>;

type MiningServices = {
  sessionAuth: Pick<SessionAuth, "currentUser" | "isStoppedForLogout">;
  getProfileByLoginIdViaApi: typeof getProfileByLoginIdViaApi;
  mineRockViaApi: typeof mineRockViaApi;
  console: Pick<Console, "error">;
  getLocalProfileId(): string | null;
};

export function createMiningClient(services: MiningServices) {
  const { sessionAuth: auth, getLocalProfileId } = services;
  async function mineRock(
    date: string,
    materials: PlayerMiningMaterials,
    beforeRefresh: () => void,
  ): Promise<MiningResult> {
    try {
      const user = auth.currentUser;
      const profileId = getLocalProfileId();
      if (!user || !profileId) throw new Error("mining-profile-unavailable");
      const token = createUserBoundAuthTokenProvider(user, () =>
        !auth.isStoppedForLogout && getLocalProfileId() === profileId
          ? auth.currentUser
          : null,
      );
      const result = await services.mineRockViaApi({ date, materials }, token);
      token.assertCurrentUser();
      if (result.ok || result.reason !== "date-not-advanced") return result;
      beforeRefresh();
      const profile = await services
        .getProfileByLoginIdViaApi(user.uid, token, beforeRefresh)
        .catch(() => null);
      token.assertCurrentUser();
      if (
        profile?.id === profileId &&
        profile.mining?.lastRockDate &&
        profile.mining.lastRockDate >= date
      )
        return { ...result, refreshed: profile.mining };
      return result;
    } catch (error) {
      services.console.error("Error mining rock:", error);
      throw error;
    }
  }

  return { mineRock };
}
