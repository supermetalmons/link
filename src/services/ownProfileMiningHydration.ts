import type { PlayerProfile } from "../connection/connectionModels";
import { miningReadRevision } from "../island/miningRevision";
import {
  decidePendingMiningHydration,
  decideProfileMiningHydration,
} from "../island/miningHydration";
import { rocksMiningService } from "./rocksMiningService";
import { readFrozenMaterials } from "./wagerMaterialsService";
import { storage } from "../utils/storage";
import {
  getPendingOwnProfileMiningState,
  resetPendingOwnProfileMiningState,
  setPendingOwnProfileMiningState,
} from "../utils/playerMetadataCache";

export function flushPendingOwnProfileMiningState(): void {
  const pendingOwnProfileMiningState = getPendingOwnProfileMiningState();
  if (!pendingOwnProfileMiningState) {
    return;
  }
  const activeProfileId = storage.getProfileId("");
  const decision = decidePendingMiningHydration(
    activeProfileId,
    pendingOwnProfileMiningState,
  );
  if (decision.action === "wait") {
    return;
  }
  if (decision.action === "clear") {
    resetPendingOwnProfileMiningState();
    return;
  }
  rocksMiningService.setFromServer(decision.mining, {
    readRevision: pendingOwnProfileMiningState.readRevision,
    retainHolds: readFrozenMaterials().hasRetainedHolds,
  });
  resetPendingOwnProfileMiningState();
}

export function syncOwnProfileMiningState(profile: PlayerProfile): void {
  if (!profile.mining) {
    return;
  }
  const decision = decideProfileMiningHydration(
    storage.getProfileId(""),
    profile,
  );
  if (decision.action === "ignore") {
    return;
  }
  const readRevision = miningReadRevision(profile.mining);
  const pending = getPendingOwnProfileMiningState();
  if (
    pending &&
    pending.profileId === profile.id &&
    pending.readRevision > readRevision
  ) {
    flushPendingOwnProfileMiningState();
    return;
  }
  if (decision.action === "cache") {
    setPendingOwnProfileMiningState({
      profileId: decision.profileId,
      mining: decision.mining,
      readRevision,
    });
    return;
  }
  resetPendingOwnProfileMiningState();
  rocksMiningService.setFromServer(decision.mining, {
    readRevision,
    retainHolds: readFrozenMaterials().hasRetainedHolds,
  });
}
