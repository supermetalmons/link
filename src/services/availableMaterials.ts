import type { MiningMaterials } from "@mons/shared/mining";
import { readCachedMining } from "../island/miningRevision";
import { loadStoredMiningState } from "../island/miningState";
import { storage } from "../utils/storage";
import {
  createInventoryStore,
  type FrozenMaterialsStatus,
} from "./inventoryStore";

export const inventory = createInventoryStore({
  getProfileId: () => storage.getProfileId(""),
  load: (profileId) => {
    const stored = readCachedMining();
    return stored && loadStoredMiningState({ profileId, ...stored });
  },
  save: ({ lastRockDate, materials }) => {
    storage.setMiningLastRockDate(lastRockDate);
    storage.setMiningMaterials(materials);
  },
});

export type AvailableMaterialsSnapshot = {
  availableMaterials: MiningMaterials;
  frozenMaterialsStatus: FrozenMaterialsStatus;
  hasConfirmedSnapshot: boolean;
};

export function readAvailableMaterials(): AvailableMaterialsSnapshot {
  const { availableMaterials, frozenMaterialsStatus, hasConfirmedSnapshot } =
    inventory.read();
  return {
    availableMaterials: { ...availableMaterials },
    frozenMaterialsStatus,
    hasConfirmedSnapshot,
  };
}

export function subscribeAvailableMaterials(
  listener: (snapshot: AvailableMaterialsSnapshot) => void,
): () => void {
  const notify = () => {
    const { availableMaterials, frozenMaterialsStatus, hasConfirmedSnapshot } =
      inventory.read();
    listener({
      availableMaterials,
      frozenMaterialsStatus,
      hasConfirmedSnapshot,
    });
  };
  const unsubscribe = inventory.subscribe(notify);
  notify();
  return unsubscribe;
}
