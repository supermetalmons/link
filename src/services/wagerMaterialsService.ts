import {
  applyMaterialDeltas,
  computeAvailableMaterials as computeSharedAvailableMaterials,
  createEmptyMaterials as createSharedEmptyMaterials,
  MATERIAL_KEYS,
  parseMiningMaterials,
} from "@mons/shared/mining";
import type { MaterialName } from "./rocksMiningService";

type FrozenMaterials = Record<MaterialName, number>;

export type FrozenMaterialsStatus =
  "idle" | "loading" | "ready" | "updating" | "unavailable";

type FrozenListener = (
  materials: FrozenMaterials,
  status: FrozenMaterialsStatus,
  hasConfirmedSnapshot: boolean,
) => void;

const createEmptyMaterials = (): FrozenMaterials =>
  createSharedEmptyMaterials();

let frozenMaterials = createEmptyMaterials();
let status: FrozenMaterialsStatus = "idle";
let confirmation: (() => boolean) | null = null;
type RetainedHolds = {
  materials: FrozenMaterials;
  current: () => boolean;
  status: "idle" | "updating";
};
let retainedHolds: RetainedHolds | null = null;

const listeners = new Set<FrozenListener>();

const inventoryListeners = new Set<() => void>();

export function onInventoryOpen(refresh: () => void): () => void {
  inventoryListeners.add(refresh);
  return () => {
    inventoryListeners.delete(refresh);
  };
}

export function refreshRetainedHolds() {
  for (const refresh of inventoryListeners) refresh();
}

export function readFrozenMaterials() {
  if (confirmation && !confirmation()) {
    frozenMaterials = createEmptyMaterials();
    status = "unavailable";
    confirmation = null;
  }
  if (retainedHolds && !retainedHolds.current()) retainedHolds = null;
  const retained = !confirmation && retainedHolds;
  const materials = retained ? retained.materials : frozenMaterials;
  return {
    materials: { ...materials },
    status: retained && status === "idle" ? retained.status : status,
    hasConfirmedSnapshot: !!confirmation,
    hasRetainedHolds:
      !!retainedHolds && MATERIAL_KEYS.some((key) => materials[key] > 0),
  };
}

const notify = () => {
  const snapshot = readFrozenMaterials();
  listeners.forEach((listener) =>
    listener(
      snapshot.materials,
      snapshot.status,
      snapshot.hasConfirmedSnapshot,
    ),
  );
};

export const getFrozenMaterials = (): FrozenMaterials =>
  readFrozenMaterials().materials;

export const getFrozenMaterialsStatus = (): FrozenMaterialsStatus =>
  readFrozenMaterials().status;

export const hasConfirmedFrozenMaterials = (): boolean =>
  readFrozenMaterials().hasConfirmedSnapshot;

export const setFrozenMaterials = (
  source?: FrozenMaterials | null,
  nextStatus = status,
  isCurrent?: () => boolean,
  retainOnDetach?: () => boolean,
): void => {
  const next =
    source === null || source === undefined
      ? createEmptyMaterials()
      : parseMiningMaterials(source);
  if (!next) throw new TypeError("invalid-mining-materials");
  frozenMaterials = next;
  status = nextStatus;
  if (status === "ready") {
    confirmation = isCurrent ?? (() => true);
    retainedHolds = retainOnDetach
      ? { materials: next, status: "idle", current: retainOnDetach }
      : null;
  } else if (source == null || status === "loading" || status === "idle") {
    confirmation = null;
  }
  notify();
};

export const setFrozenMaterialsStatus = (
  nextStatus: FrozenMaterialsStatus,
  retain?: RetainedHolds,
): void => {
  if (retain) retainedHolds = retain;
  status = nextStatus;
  notify();
};

export const subscribeToFrozenMaterials = (listener: FrozenListener) => {
  listeners.add(listener);
  const snapshot = readFrozenMaterials();
  listener(snapshot.materials, snapshot.status, snapshot.hasConfirmedSnapshot);
  return () => {
    listeners.delete(listener);
  };
};

export const applyFrozenMaterialsDelta = (
  deltas?: Partial<Record<MaterialName, number>> | null,
): FrozenMaterials => {
  const next = applyMaterialDeltas(getFrozenMaterials(), deltas);
  setFrozenMaterials(next);
  return getFrozenMaterials();
};

export const computeAvailableMaterials = (
  total: FrozenMaterials,
  frozen: FrozenMaterials,
): FrozenMaterials => computeSharedAvailableMaterials(total, frozen);

export const resetWagerMaterialsState = () => {
  frozenMaterials = createEmptyMaterials();
  status = "idle";
  confirmation = null;
  notify();
};
