import {
  createEmptyMaterials,
  parseMiningSnapshot,
  type MiningSnapshot,
} from "@mons/shared/mining";
import { storage } from "../utils/storage.ts";

export type MiningRead = {
  readonly order: number;
  readonly baseline: {
    profileId: string;
    mining: MiningSnapshot | null;
  } | null;
};

let revision = 0;

export const nextMiningOrder = () => ++revision;

export function readCachedMining(): MiningSnapshot | null {
  const missing = createEmptyMaterials();
  const materials = storage.getMiningMaterials(missing);
  const lastRockDate = storage.getMiningLastRockDate(null);
  return materials === missing && lastRockDate === null
    ? null
    : { lastRockDate, materials };
}

export function nextMiningRevision(
  load: (profileId: string) => MiningSnapshot | null = readCachedMining,
  getProfileId = () => storage.getProfileId(""),
): MiningRead {
  const order = nextMiningOrder();
  try {
    const profileId = getProfileId();
    const mining = parseMiningSnapshot(load(profileId));
    return { order, baseline: { profileId, mining } };
  } catch {
    return { order, baseline: null };
  }
}
