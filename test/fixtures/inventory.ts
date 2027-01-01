import type { MiningMaterials, MiningSnapshot } from "@mons/shared/mining";
import type { InventoryStore } from "../../src/services/inventoryStore.ts";

export function confirmBalance(
  store: InventoryStore,
  frozen: MiningMaterials,
  mining?: MiningSnapshot,
  readRevision = store.beginRead(),
  active = true,
) {
  const profileId = store.getProfileId();
  store.commitBalance(
    {
      ok: true,
      playerUid: "actor",
      revision: (store.balance?.revision ?? 0) + 1,
      frozen,
      ...(mining && { inventory: { profileId, mining } }),
    },
    {
      profileId,
      readRevision,
      owns: () => true,
      active: active ? () => true : null,
      updating: false,
    },
  );
}
