import { createEmptyMaterials } from "@mons/shared/mining";
import { cropAddress } from "@mons/shared/profiles";
import type { PlayerProfile } from "../connection/connectionModels";
import type { LeaderboardEntry } from "./leaderboardCache";

export const LEADERBOARD_ENTRY_LIMIT = 99;

export const getLeaderboardDisplayName = (row: LeaderboardEntry): string => {
  if (row.username) return row.username;
  if (row.ensName) return row.ensName;
  if (row.eth) return cropAddress(row.eth);
  if (row.sol) return cropAddress(row.sol);
  return "";
};

export const createLeaderboardEntry = (
  entry: PlayerProfile,
): LeaderboardEntry => ({
  username: entry.username,
  eth: entry.eth,
  sol: entry.sol,
  mp: entry.totalManaPoints ?? 0,
  rating: Math.round(entry.rating ?? 1500),
  win: entry.win ?? true,
  id: entry.id,
  emoji: entry.emoji,
  aura: entry.aura,
  ensName: null,
  profile: entry,
  materials: entry.mining?.materials
    ? { ...createEmptyMaterials(), ...entry.mining.materials }
    : createEmptyMaterials(),
});

export const profilesToLeaderboardEntries = (
  profiles: PlayerProfile[],
): LeaderboardEntry[] => profiles.map(createLeaderboardEntry);

export const getLeaderboardMaterialTotal = (entry: LeaderboardEntry): number =>
  Object.values(entry.materials).reduce((sum, value) => sum + value, 0);
