import {
  MATERIAL_KEYS,
  createDropsForMiningEvent,
  createEmptyMaterials,
  formatMiningDateLocal,
  type MiningMaterialName,
} from "@mons/shared/mining";
import { getMiningConnection } from "../island/miningConnectionPort";
import {
  getRockVariantIndex,
  shouldShowMiningRock,
} from "../island/miningState";
import { inventory } from "./availableMaterials";

export type MaterialName = MiningMaterialName;
export const MATERIALS = MATERIAL_KEYS;

export const rocksMiningService = {
  didBreakRock,
  formatMiningDate: formatMiningDateLocal,
  shouldShowRock,
  getRockImageUrl,
};

function didBreakRock() {
  const date = formatMiningDateLocal(new Date());
  const profileId = inventory.getProfileId();
  if (!profileId) {
    const delta = createEmptyMaterials();
    inventory.mine(date, delta);
    return { drops: Promise.resolve([]), delta, date };
  }
  const { drops, delta } = createDropsForMiningEvent(
    profileId,
    date,
    inventory.readMining(),
  );
  const connection = getMiningConnection();
  const confirmed = inventory.mine(
    date,
    { ...delta },
    async (beforeRefresh) => {
      const response = await connection.mineRock(
        date,
        { ...delta },
        beforeRefresh,
      );
      if (response.ok) return response.mining;
      if (response.reason === "date-not-advanced")
        return { alreadyMined: response.refreshed };
    },
  );
  return {
    drops: confirmed.then((earned) => (earned ? drops : [])),
    delta,
    date,
  };
}

function shouldShowRock(dateOverride?: string): boolean {
  return shouldShowMiningRock({
    testingMode: false,
    profileId: inventory.getProfileId(),
    serverSnapshotLoaded: inventory.isLoaded(),
    snapshot: inventory.readMining(),
    today: dateOverride ?? formatMiningDateLocal(new Date()),
  });
}

function getRockImageUrl(dateOverride?: string): string {
  const today = dateOverride ?? formatMiningDateLocal(new Date());
  const index = getRockVariantIndex(inventory.getProfileId(), today);
  return `https://cdn.lil.org/mons/rocks/gan/${index}.webp`;
}
