import type { Aura } from "@mons/shared/appearance";
import type {
  MiningMaterialName,
  PlayerProfile,
} from "../connection/connectionModels";
import type { LeaderboardReadType } from "@mons/shared/profiles";

export type LeaderboardType = LeaderboardReadType;

export interface LeaderboardEntry {
  isLocalFallback?: boolean;
  eth?: string | null;
  sol?: string | null;
  mp: number;
  rating: number;
  win: boolean;
  id: string;
  emoji: number;
  aura?: Aura;
  ensName?: string | null;
  username?: string | null;
  profile: PlayerProfile;
  materials: Record<MiningMaterialName, number>;
}

export const leaderboardCache = new Map<LeaderboardType, LeaderboardEntry[]>();

export const resetLeaderboardCache = () => {
  leaderboardCache.clear();
};
