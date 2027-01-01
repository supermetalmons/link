import {
  MATERIAL_KEYS,
  applyMaterialDeltas,
  computeAvailableMaterials,
  createEmptyMaterials,
  createEmptyMiningSnapshot,
  parseMiningMaterials,
  parseMiningSnapshot,
  sumMaterials,
  type MiningMaterialName,
  type MiningMaterials,
  type MiningSnapshot,
} from "@mons/shared/mining";
import type { WagerFrozenReadResponse } from "@mons/shared/wagers";
import type { PlayerProfile } from "../connection/connectionModels";
import {
  nextMiningOrder,
  nextMiningRevision,
  type MiningRead,
} from "../island/miningRevision.ts";

export type FrozenMaterialsStatus =
  "idle" | "loading" | "ready" | "updating" | "unavailable";

type InventoryCache = {
  getProfileId(): string;
  load(profileId: string): MiningSnapshot | null;
  save(mining: MiningSnapshot): void;
};

type Balance = Pick<WagerFrozenReadResponse, "playerUid" | "revision"> & {
  anonymous: boolean;
  frozen: MiningMaterials;
  total: MiningMaterials;
  owns: () => boolean;
  active: (() => boolean) | null;
};

type InventorySnapshot = {
  total: MiningMaterials;
  frozen: MiningMaterials;
  availableMaterials: MiningMaterials;
  frozenMaterialsStatus: FrozenMaterialsStatus;
  hasConfirmedSnapshot: boolean;
};

type Sync = "holds" | "inventory";
type Inventory = {
  profileId: string;
  mining: MiningSnapshot;
  loaded: boolean;
  savedAt: number;
  revision: number;
  receiptFloor: number;
  mine: { pendingDate: string | null; done: Promise<boolean> } | null;
  drops: MiningMaterials | null;
  balance: Balance | null;
  reserved: MiningMaterials | null;
  preview: Pick<Balance, "total" | "frozen"> | null;
  status: FrozenMaterialsStatus;
  pending: Sync | null;
};

function hasMaterials(value: MiningMaterials) {
  return MATERIAL_KEYS.some((key) => value[key] > 0);
}

function equalMaterials(a: MiningMaterials, b: MiningMaterials) {
  return MATERIAL_KEYS.every((key) => a[key] === b[key]);
}

function sameMining(a: MiningSnapshot, b: MiningSnapshot) {
  return (
    a.lastRockDate === b.lastRockDate &&
    equalMaterials(a.materials, b.materials)
  );
}

function checkedMining(value: MiningSnapshot): MiningSnapshot {
  const next = parseMiningSnapshot(value);
  if (!next) throw new TypeError("invalid-mining-snapshot");
  return next;
}

function checkedHolds(value: MiningMaterials) {
  const next = parseMiningMaterials(value);
  if (!next) throw new TypeError("invalid-mining-materials");
  return next;
}

function initial(
  profileId: string,
  revision: number,
  mining = createEmptyMiningSnapshot(),
): Inventory {
  return {
    profileId,
    mining,
    revision,
    receiptFloor: revision,
    drops: null,
    reserved: null,
    loaded: !profileId,
    savedAt: 0,
    balance: null,
    preview: null,
    status: "idle",
    pending: null,
    mine: null,
  };
}

export function createInventoryStore(cache: InventoryCache) {
  const listeners = new Set<() => void>();
  const opened = new Set<() => void>();
  let resetRevision = 0;
  let state = load();
  let snapshot: InventorySnapshot | undefined;
  let pendingProfile: {
    profileId: string;
    mining: MiningSnapshot;
    readRevision: MiningRead;
  } | null = null;

  function load(previousProfileId?: string) {
    const id = cache.getProfileId();
    if (previousProfileId !== undefined && previousProfileId !== id)
      return initial(id, resetRevision);
    const stored = cache.load(id);
    return initial(
      id,
      resetRevision,
      stored ? checkedMining(stored) : undefined,
    );
  }

  function current() {
    const id = cache.getProfileId();
    if (state.profileId === id) return state;
    const next = initial(id, resetRevision);
    if (!state.profileId) next.pending = state.pending;
    return next;
  }

  function publish(next: Inventory) {
    state = next;
    for (const notify of listeners) notify();
  }

  function beginRead() {
    return nextMiningRevision(cache.load, cache.getProfileId);
  }

  function withMining(
    previous: Inventory,
    mining: MiningSnapshot,
    read: MiningRead,
    source: "profile" | "balance" | "mine" = "profile",
  ): Inventory {
    const revision = source === "profile" ? read.order : nextMiningOrder();
    const next = previous.profileId
      ? mining
      : { ...mining, materials: createEmptyMaterials() };
    let savedAt = 0;
    try {
      const stored = cache.load(previous.profileId);
      const matchesPrevious = stored && sameMining(previous.mining, stored);
      const baseline = read.baseline;
      if (stored && previous.loaded && sameMining(stored, next)) {
        if (matchesPrevious) savedAt = previous.savedAt;
      } else if (
        !stored ||
        (baseline?.profileId === previous.profileId &&
          baseline.mining &&
          sameMining(baseline.mining, stored)) ||
        (source === "mine" &&
          next.lastRockDate &&
          next.lastRockDate > (stored.lastRockDate ?? "")) ||
        (matchesPrevious && (!baseline || previous.savedAt > read.order))
      ) {
        cache.save(next);
        savedAt = nextMiningOrder();
      }
    } catch (error) {
      if (!(error instanceof DOMException)) throw error;
    }
    const updated = {
      ...previous,
      mining: next,
      revision,
      loaded: true,
      savedAt,
    };
    // Only new facts invalidate an outstanding receipt. Repeating a profile read does not.
    if (source === "profile" && !sameMining(previous.mining, next)) {
      updated.receiptFloor = Math.max(previous.receiptFloor, revision);
      updated.drops = null;
    }
    return updated;
  }

  function ownedBalance(record: Inventory) {
    return record.balance?.owns() ? record.balance : null;
  }

  function publishMining(next: Inventory, drops?: MiningMaterials) {
    const { balance, mining, preview } = next;
    if (preview && drops)
      next.preview = { ...preview, total: sumMaterials(preview.total, drops) };
    if (balance) {
      const held = hasMaterials(next.reserved ?? balance.frozen);
      const total = held
        ? drops
          ? sumMaterials(balance.total, drops)
          : balance.total
        : mining.materials;
      const matched = equalMaterials(total, mining.materials);
      next.balance = {
        ...balance,
        total,
        active: matched ? balance.active : null,
      };
      if (!matched) {
        next.pending = "inventory";
        if (balance.active) next.status = "unavailable";
      }
    }
    publish(next);
  }

  function read() {
    const record = current();
    const balance = ownedBalance(record);
    const preview = balance && record.preview;
    const frozen =
      preview?.frozen ??
      (balance && (record.reserved ?? balance.frozen)) ??
      createEmptyMaterials();
    const total = preview?.total ?? balance?.total ?? record.mining.materials;
    const confirmed = !!balance?.active?.();
    let status = record.status;
    if (record.balance?.active && !confirmed) status = "unavailable";
    else if (status === "ready" && (record.pending || record.preview))
      status = "updating";
    if (
      snapshot &&
      snapshot.frozenMaterialsStatus === status &&
      snapshot.hasConfirmedSnapshot === confirmed &&
      equalMaterials(snapshot.total, total) &&
      equalMaterials(snapshot.frozen, frozen)
    )
      return snapshot;
    snapshot = Object.freeze({
      total: Object.freeze({ ...total }),
      frozen: Object.freeze({ ...frozen }),
      availableMaterials: Object.freeze(
        computeAvailableMaterials(total, frozen),
      ),
      frozenMaterialsStatus: status,
      hasConfirmedSnapshot: confirmed,
    });
    return snapshot;
  }

  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function readMining() {
    const { mining, mine } = current();
    return {
      lastRockDate: mine?.pendingDate ?? mining.lastRockDate,
      materials: { ...mining.materials },
    };
  }

  function beginSettlementRead() {
    const { profileId, revision } = current();
    const readRevision = beginRead();
    return (mining: MiningSnapshot) => {
      const previous = current();
      if (
        previous.profileId !== profileId ||
        previous.mine?.pendingDate ||
        previous.revision !== revision
      )
        return;
      const next = withMining(previous, checkedMining(mining), readRevision);
      publishMining({ ...next, pending: null });
    };
  }

  function flushProfile() {
    const record = current();
    if (!pendingProfile || !record.profileId) return;
    const { profileId, mining, readRevision } = pendingProfile;
    pendingProfile = null;
    if (
      record.profileId === profileId &&
      !record.mine?.pendingDate &&
      readRevision.order > record.revision
    )
      publishMining(withMining(record, mining, readRevision));
  }

  function hydrate(
    { id, mining }: Pick<PlayerProfile, "id" | "mining">,
    readRevision: MiningRead,
  ) {
    const active = cache.getProfileId();
    if (
      !mining ||
      (active && active !== id) ||
      readRevision.order <= resetRevision
    )
      return;
    if (
      pendingProfile?.profileId !== id ||
      readRevision.order > pendingProfile.readRevision.order
    )
      pendingProfile = {
        profileId: id,
        mining: checkedMining(mining),
        readRevision,
      };
    flushProfile();
  }

  function mine(
    date: string,
    drops: MiningMaterials,
    send?: (
      beforeRefresh: () => void,
    ) => Promise<
      MiningSnapshot | { alreadyMined: MiningSnapshot | undefined } | undefined
    >,
  ) {
    const previous = current();
    let read = beginRead();
    if (!send) {
      publishMining(
        withMining(previous, { ...previous.mining, lastRockDate: date }, read),
      );
      return Promise.resolve(false);
    }
    const done = send(() => {
      read = beginRead();
    })
      .then((result) => {
        const latest = current();
        if (!result || latest.mine?.done !== done) return false;
        // A wager receipt may have applied the mine before its own reply confirms the drops.
        if (!latest.mine.pendingDate) return !("alreadyMined" in result);
        if ("alreadyMined" in result) {
          const next = result.alreadyMined
            ? withMining(
                latest,
                checkedMining(result.alreadyMined),
                read,
                "mine",
              )
            : {
                ...latest,
                revision: nextMiningOrder(),
                mining: { ...latest.mining, lastRockDate: date },
              };
          publishMining({
            ...next,
            receiptFloor: next.revision,
            mine: null,
            drops: null,
          });
          return false;
        }
        const next = withMining(latest, checkedMining(result), read, "mine");
        publishMining({ ...next, mine: null, drops }, drops);
        return true;
      })
      .catch(() => false)
      .finally(() => {
        if (state.mine?.done === done) publish({ ...state, mine: null });
      });
    publish({ ...previous, mine: { pendingDate: date, done } });
    return done;
  }

  function commitBalance(
    snapshot: WagerFrozenReadResponse,
    options: {
      profileId: string;
      readRevision: MiningRead;
      owns: () => boolean;
      active: (() => boolean) | null;
      updating: boolean;
      receipt?: boolean;
    },
  ) {
    const previous = current();
    const { profileId, readRevision, owns, active, updating } = options;
    if (
      !owns() ||
      previous.profileId !== profileId ||
      readRevision.order <= resetRevision
    )
      throw new Error("wager-inventory-owner-changed");
    const { playerUid, revision, inventory } = snapshot;
    const prior = ownedBalance(previous);
    if (prior?.playerUid === playerUid && revision < prior.revision)
      throw new Error("invalid-wager-balance-snapshot");
    const frozen = checkedHolds(snapshot.frozen);
    const mining = inventory && checkedMining(inventory.mining);
    const date = mining?.lastRockDate ?? "";
    const predatesMine =
      previous.loaded && mining && date < (previous.mining.lastRockDate ?? "");
    const drops = options.receipt && predatesMine ? previous.drops : null;
    const stale = options.receipt
      ? readRevision.order <= previous.receiptFloor
      : !!previous.mine?.pendingDate || readRevision.order <= previous.revision;
    const missingPair =
      !inventory &&
      (previous.pending === "inventory" || (profileId && inventory === null));
    if (
      (inventory && inventory.profileId !== profileId) ||
      missingPair ||
      (predatesMine && !drops) ||
      (profileId && stale)
    ) {
      requireSync("inventory");
      throw new Error("wager-inventory-unavailable");
    }

    let next = previous;
    let total = previous.mining.materials;
    if (mining) {
      if (drops) {
        total = sumMaterials(mining.materials, drops);
        next = { ...previous, revision: nextMiningOrder() };
      } else {
        total = mining.materials;
        const mine = previous.mine;
        const includesMine = mine?.pendingDate && date >= mine.pendingDate;
        next = withMining(
          previous,
          mining,
          readRevision,
          includesMine ? "mine" : "balance",
        );
        if (includesMine) next.mine = { ...mine, pendingDate: null };
      }
    }
    publishMining({
      ...next,
      receiptFloor: mining ? next.revision : nextMiningOrder(),
      drops: null,
      balance: {
        playerUid,
        revision,
        frozen,
        total,
        anonymous: inventory === null,
        owns,
        active,
      },
      status: active ? "ready" : updating ? "updating" : "idle",
      pending: null,
      reserved: null,
      preview: null,
    });
  }

  function requireSync(reason: Sync) {
    const record = current();
    if (reason === "holds" && record.pending) return;
    publish({ ...record, pending: reason, receiptFloor: nextMiningOrder() });
  }

  function changeActor(status: "loading" | "idle") {
    const record = current();
    const balance = ownedBalance(record);
    publish({
      ...record,
      balance: balance && { ...balance, active: null },
      preview: null,
      status,
    });
  }

  function clearWagers() {
    publish({
      ...current(),
      balance: null,
      reserved: null,
      preview: null,
      status: "idle",
      pending: null,
    });
  }

  function setStatus(status: Exclude<FrozenMaterialsStatus, "ready">) {
    const record = current();
    if (record.status !== status) publish({ ...record, status });
  }

  function discardPreview() {
    if (state.preview) publish({ ...state, preview: null });
  }

  function previewHolds(delta: Partial<MiningMaterials>) {
    const record = current();
    const balance = ownedBalance(record);
    if (!balance) return;
    const held = record.reserved ?? balance.frozen;
    const safe = { ...delta };
    for (const key of MATERIAL_KEYS) {
      const floor = record.pending ? balance.frozen[key] : 0;
      if (held[key] + (safe[key] ?? 0) < floor) delete safe[key];
    }
    const frozen = applyMaterialDeltas(held, safe);
    publish({ ...record, preview: { frozen, total: balance.total } });
    return {
      rollback() {
        if (state.preview?.frozen === frozen) discardPreview();
      },
    };
  }

  function reserveStake(
    read: MiningRead,
    material: MiningMaterialName,
    count: number,
    replaced = 0,
  ) {
    const record = current();
    const balance = ownedBalance(record);
    if (
      !balance ||
      read.order <= record.receiptFloor ||
      record.pending !== "inventory"
    )
      return;
    // A bare receipt can replay a stake already in the aggregate.
    const prior = balance.frozen[material];
    const added =
      prior >= count ? 0 : count - (prior >= replaced ? replaced : 0);
    publish({
      ...record,
      reserved: { ...balance.frozen, [material]: prior + added },
      preview: null,
    });
  }

  function failRefresh() {
    if (read().frozenMaterialsStatus === "ready") return;
    publish({ ...current(), status: "unavailable", preview: null });
  }

  return {
    getProfileId: cache.getProfileId,
    beginRead,
    readMining,
    read,
    subscribe,
    mine,
    getPendingMine: (id: string): Promise<unknown> | undefined =>
      state.profileId === id && state.mine?.pendingDate
        ? state.mine.done
        : undefined,
    isLoaded: () => current().loaded,
    beginSettlementRead,
    hydrate,
    flushProfile,
    resetProfile() {
      resetRevision = nextMiningOrder();
      pendingProfile = null;
      publish(load(state.profileId));
    },
    commitBalance,
    get balance() {
      const balance = ownedBalance(current());
      if (!balance) return null;
      const { playerUid, revision, frozen, anonymous } = balance;
      return { playerUid, revision, frozen: { ...frozen }, anonymous };
    },
    get pending() {
      return current().pending;
    },
    requireSync,
    hasHolds() {
      const record = current();
      const balance = ownedBalance(record);
      return !!balance && hasMaterials(record.reserved ?? balance.frozen);
    },
    changeActor,
    clearWagers,
    setStatus,
    discardPreview,
    previewHolds,
    reserveStake,
    failRefresh,
    onInventoryOpen(listener: () => void) {
      opened.add(listener);
      return () => {
        opened.delete(listener);
      };
    },
    refreshRetainedHolds() {
      for (const refresh of opened) refresh();
    },
  };
}

export type InventoryStore = ReturnType<typeof createInventoryStore>;
