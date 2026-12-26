import {
  MATERIAL_KEYS,
  createDropsForMiningEvent,
  createEmptyMiningSnapshot,
  formatMiningDateLocal,
  parseMiningSnapshot,
  sumMaterials,
} from "@mons/shared/mining";
import type {
  MiningMaterialName,
  PlayerMiningData,
  PlayerMiningMaterials,
} from "../connection/connectionModels";
import { storage } from "../utils/storage";
import { getMiningConnection } from "../island/miningConnectionPort";
import { nextMiningRevision } from "../island/miningRevision";
import {
  cloneMiningMaterials,
  createEmptyMiningMaterials,
  getRockVariantIndex,
  isAnonymousProfile,
  loadStoredMiningState,
  shouldShowMiningRock,
} from "../island/miningState";

const getActiveProfileId = (): string => {
  return storage.getProfileId("");
};

type MiningListener = (snapshot: PlayerMiningData) => void;

type DidBreakRockResult = {
  drops: MiningMaterialName[];
  delta: PlayerMiningMaterials;
  date: string;
};

export type MaterialName = MiningMaterialName;

export const MATERIALS = MATERIAL_KEYS;

const createEmptyMaterials = (): PlayerMiningMaterials =>
  createEmptyMiningMaterials();

const cloneMaterials = (source: PlayerMiningMaterials): PlayerMiningMaterials =>
  cloneMiningMaterials(source);

const readSnapshot = (source?: PlayerMiningData | null): PlayerMiningData => {
  if (source === null || source === undefined)
    return createEmptyMiningSnapshot();
  const snapshot = parseMiningSnapshot(source);
  if (!snapshot) throw new TypeError("invalid-mining-snapshot");
  return snapshot;
};

const formatMiningDate = formatMiningDateLocal;

const loadInitialSnapshot = (profileId: string): PlayerMiningData => {
  const materials = isAnonymousProfile(profileId)
    ? undefined
    : storage.getMiningMaterials(createEmptyMaterials());
  return loadStoredMiningState({
    profileId,
    lastRockDate: storage.getMiningLastRockDate(null),
    materials,
  });
};

let snapshotProfileId = getActiveProfileId();
let snapshot = loadInitialSnapshot(snapshotProfileId);
let snapshotCached = true;
let revision = 0;
let inventoryRevision = 0;
let retainedTotal: PlayerMiningMaterials | undefined;
let resetRevision = 0;
let pendingMine: { profileId: string; done: Promise<void> } | undefined;

let serverSnapshotLoaded = isAnonymousProfile(snapshotProfileId);

const listeners = new Set<MiningListener>();

const notify = () => {
  const current = getSnapshot();
  listeners.forEach((listener) => listener(current));
};

const setSnapshot = (
  next: PlayerMiningData,
  persist: boolean,
  notifyListeners: boolean = true,
  nextRevision = nextMiningRevision(),
) => {
  const profileId = getActiveProfileId();
  const isAnon = isAnonymousProfile(profileId);
  const materials = isAnon
    ? createEmptyMaterials()
    : cloneMaterials(next.materials);
  if (snapshotProfileId !== profileId) retainedTotal = undefined;
  snapshotProfileId = profileId;
  snapshot = {
    lastRockDate: next.lastRockDate,
    materials,
  };
  revision = nextRevision;
  if (isAnon) {
    serverSnapshotLoaded = true;
  }
  snapshotCached = false;
  if (persist) {
    try {
      storage.setMiningLastRockDate(snapshot.lastRockDate);
      storage.setMiningMaterials(materials);
      snapshotCached = true;
    } catch (error) {
      if (!(error instanceof DOMException)) throw error;
    }
  }
  if (notifyListeners) {
    notify();
  }
};

const createDrops = (
  profileId: string,
  date: string,
  currentSnapshot: PlayerMiningData,
): { drops: MiningMaterialName[]; delta: PlayerMiningMaterials } =>
  createDropsForMiningEvent(profileId, date, currentSnapshot);

type MiningSubscription = () => void;

export const rocksMiningService = {
  MATERIALS,
  getSnapshot,
  getRevision: () => revision,
  getInventoryRevision: () => inventoryRevision,
  hasUnpairedTotal() {
    const total = retainedTotal;
    return (
      !!total &&
      MATERIAL_KEYS.some((key) => total[key] !== snapshot.materials[key])
    );
  },
  getPendingMine: (profileId: string) =>
    pendingMine?.profileId === profileId ? pendingMine.done : undefined,
  subscribe,
  setFromServer,
  didBreakRock,
  formatMiningDate,
  shouldShowRock,
  getRockImageUrl,
  resetProfileMiningState,
};

function getSnapshot({ retainedHolds = false } = {}): PlayerMiningData {
  const profileId = getActiveProfileId();
  if (profileId !== snapshotProfileId) return createEmptyMiningSnapshot();
  const isAnon = isAnonymousProfile(profileId);
  return {
    lastRockDate: snapshot.lastRockDate,
    materials: isAnon
      ? createEmptyMaterials()
      : cloneMaterials(
          retainedHolds && retainedTotal ? retainedTotal : snapshot.materials,
        ),
  };
}

function subscribe(listener: MiningListener): MiningSubscription {
  listeners.add(listener);
  listener(getSnapshot());
  return () => {
    listeners.delete(listener);
  };
}

function setFromServer(
  data?: PlayerMiningData | null,
  options: {
    persist?: boolean;
    notify?: boolean;
    ifRevision?: number;
    readRevision?: number;
    paired?: boolean;
    retainHolds?: boolean;
  } = {},
): boolean {
  if (options.ifRevision !== undefined && options.ifRevision !== revision)
    return false;
  if (options.readRevision !== undefined) {
    const profileId = getActiveProfileId();
    const previous = snapshotProfileId === profileId ? revision : resetRevision;
    if (
      options.readRevision <= previous ||
      pendingMine?.profileId === profileId
    )
      return false;
  }
  const next = readSnapshot(data);
  // A paired balance supersedes profile reads still in flight when it commits.
  const nextRevision =
    options.paired || options.readRevision === undefined
      ? nextMiningRevision()
      : options.readRevision;
  if (options.retainHolds) retainedTotal ??= snapshot.materials;
  else {
    inventoryRevision = nextRevision;
    retainedTotal = undefined;
  }
  if (
    options.readRevision !== undefined &&
    options.notify === false &&
    snapshotCached &&
    snapshotProfileId === getActiveProfileId() &&
    serverSnapshotLoaded &&
    next.lastRockDate === snapshot.lastRockDate &&
    MATERIAL_KEYS.every(
      (key) => next.materials[key] === snapshot.materials[key],
    )
  ) {
    revision = nextRevision;
    return true;
  }
  serverSnapshotLoaded = true;
  setSnapshot(
    next,
    options.persist !== false,
    options.notify !== false,
    nextRevision,
  );
  return true;
}

function didBreakRock(): DidBreakRockResult {
  const date = formatMiningDate(new Date());
  const profileId = getActiveProfileId();
  const current = getSnapshot();
  const isAnon = isAnonymousProfile(profileId);
  const dropsData = isAnon
    ? {
        drops: [] as MiningMaterialName[],
        delta: createEmptyMaterials(),
      }
    : createDrops(profileId, date, current);
  const { drops, delta } = dropsData;
  const nextSnapshot: PlayerMiningData = {
    lastRockDate: date,
    materials: current.materials,
  };
  setSnapshot(nextSnapshot, true, true);
  const payload = {
    date,
    materials: cloneMaterials(delta),
  };
  if (!isAnon) {
    const profileIdAtRequest = profileId;
    const ifRevision = revision;
    const connection = getMiningConnection();
    const sessionGuard = connection.createSessionGuard();
    const done = connection
      .mineRock(payload.date, payload.materials)
      .then((response) => {
        if (
          !response?.ok ||
          !response.mining ||
          !sessionGuard() ||
          getActiveProfileId() !== profileIdAtRequest ||
          revision !== ifRevision
        )
          return;
        // A mine can include a payout without its hold release. Only the drops belong with the old holds.
        setSnapshot(readSnapshot(response.mining), true, false);
        retainedTotal = sumMaterials(
          retainedTotal ?? current.materials,
          payload.materials,
        );
      })
      .catch(() => {})
      .finally(() => {
        if (pendingMine?.done === done) pendingMine = undefined;
      });
    pendingMine = { profileId, done };
  }
  return { drops, delta, date };
}

function shouldShowRock(dateOverride?: string): boolean {
  const profileId = getActiveProfileId();
  const today = dateOverride ?? formatMiningDate(new Date());
  return shouldShowMiningRock({
    testingMode: false,
    profileId,
    serverSnapshotLoaded:
      serverSnapshotLoaded && profileId === snapshotProfileId,
    snapshot:
      profileId === snapshotProfileId ? snapshot : createEmptyMiningSnapshot(),
    today,
  });
}

function getRockImageUrl(dateOverride?: string): string {
  const today = dateOverride ?? formatMiningDate(new Date());
  const profileId = getActiveProfileId();
  const index = getRockVariantIndex(profileId, today);
  return `https://cdn.lil.org/mons/rocks/gan/${index}.webp`;
}

export function resetProfileMiningState() {
  snapshotProfileId = getActiveProfileId();
  snapshot = loadInitialSnapshot(snapshotProfileId);
  snapshotCached = true;
  revision = nextMiningRevision();
  inventoryRevision = revision;
  retainedTotal = undefined;
  resetRevision = revision;
  pendingMine = undefined;
  serverSnapshotLoaded = isAnonymousProfile(snapshotProfileId);
  notify();
}
