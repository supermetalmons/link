import type { InviteWagersSnapshot } from "@mons/shared/invite-wagers";
import { MATERIAL_KEYS, type MiningMaterials } from "@mons/shared/mining";
import type { WagerFrozenReadResponse } from "@mons/shared/wagers";
import { nextMiningRevision } from "../island/miningRevision";
import type { SessionUser } from "../session/sessionAuth";
import {
  FrozenMaterialsPoller,
  FROZEN_MATERIALS_BACKOFF_MS,
} from "./frozenMaterialsPoller";
import type {
  MatchRuntimeContext,
  WritableMatchRuntimeContext,
} from "./matchRuntimeContext";
import { PendingWagerSettlements } from "./pendingWagerSettlements";
import { InviteWagersApiError } from "../services/inviteWagersApi";
import type { AuthTokenProvider } from "../services/authApi";
import type { PlayerProfile } from "./connectionModels";

type Poller = Pick<FrozenMaterialsPoller, "stop" | "refresh" | "runMutation">;

type BoundAuthTokenProvider = AuthTokenProvider & {
  readonly assertCurrentUser: () => void;
};
export type WagerInventoryDependencies = {
  auth: { readonly currentUser: SessionUser | null };
  api: Pick<typeof import("../services/gameplayApi"), "readWagerFrozenViaApi"> &
    Pick<
      typeof import("../services/inviteWagersApi"),
      "readInviteWagersViaApi"
    >;
  getProfileId: () => string;
  pendingProfileHydration?: () => Promise<void> | undefined;
  readSettlementProfile?: (
    loginUid: string,
    current: () => boolean,
  ) => Promise<PlayerProfile | null>;
  now: () => number;
  setTimer: (
    callback: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
  isOnline: () => boolean;
  isVisible: () => boolean;
  addWakeListener: (listener: () => void) => () => void;
  logError: (...values: unknown[]) => void;
  getSessionEpoch: () => number;
  getSameProfilePlayerUid: () => string | null;
  isSessionEpochActive: (epoch: number) => boolean;
  getUserBoundAuthTokenProvider: (
    expectedUid?: string,
  ) => BoundAuthTokenProvider;
  changeObserverCount: (delta: 1 | -1) => void;
  materialStore: Pick<
    typeof import("../services/wagerMaterialsService"),
    | "applyFrozenMaterialsDelta"
    | "computeAvailableMaterials"
    | "getFrozenMaterials"
    | "getFrozenMaterialsStatus"
    | "setFrozenMaterials"
    | "setFrozenMaterialsStatus"
    | "onInventoryOpen"
  >;
  mining: Pick<
    typeof import("../services/rocksMiningService").rocksMiningService,
    | "getSnapshot"
    | "getInventoryRevision"
    | "hasUnpairedTotal"
    | "getRevision"
    | "getPendingMine"
    | "setFromServer"
  >;
  addVisibilityListener: (listener: () => void) => () => void;
  addOnlineListener: (listener: () => void) => () => void;
  createFrozenPoller?: (
    dependencies: ConstructorParameters<typeof FrozenMaterialsPoller>[0],
  ) => Poller;
};

type Inventory = {
  user: SessionUser;
  profileId: string;
  actor: string | null;
  rounds: PendingWagerSettlements;
  snapshot?: { balance: WagerFrozenReadResponse; inventoryRevision: number };
  pending: "holds" | "inventory" | null;
  retryAt: number;
  write?: Promise<void>;
  preview?: MiningMaterials;
};

function hasHolds(state: Inventory) {
  const held = state.preview ?? state.snapshot?.balance.frozen;
  return !!held && MATERIAL_KEYS.some((key) => held[key] > 0);
}

function mayAffectBalance(state: Inventory) {
  return (
    state.rounds.hasStake ||
    (state.rounds.nextCheck === "retry" && hasHolds(state))
  );
}

// Older Workers return only holds. Even a complete payout can occur between polls.
function missedPayout(
  previous: WagerFrozenReadResponse,
  next: WagerFrozenReadResponse,
) {
  const gap = next.revision - previous.revision;
  return (
    gap > 1 ||
    (gap === 1 &&
      MATERIAL_KEYS.every((key) => previous.frozen[key] === next.frozen[key]))
  );
}

export class WagerInventory {
  private readonly deps: WagerInventoryDependencies;
  private readonly wagerRetryAt = new Map<string, number>();
  private state: Inventory | null = null;
  private active: { poller: Poller; loginUid: string } | null = null;
  private home: { stop(): void; wake(): void; resume(): void } | null = null;

  constructor(deps: WagerInventoryDependencies) {
    this.deps = deps;
  }

  wagerRetryDelayMs(loginUid: string) {
    return Math.max(
      0,
      (this.wagerRetryAt.get(loginUid) ?? 0) - this.deps.now(),
    );
  }

  async readWagers(loginUid: string, inviteId: string, signal: AbortSignal) {
    const deps = this.deps;
    try {
      return await deps.api.readInviteWagersViaApi(
        inviteId,
        deps.getUserBoundAuthTokenProvider(loginUid),
        { signal },
      );
    } catch (error) {
      if (error instanceof InviteWagersApiError && error.retryAfterMs) {
        const now = deps.now();
        for (const [uid, deadline] of this.wagerRetryAt)
          if (deadline <= now) this.wagerRetryAt.delete(uid);
        this.wagerRetryAt.set(
          loginUid,
          Math.max(
            this.wagerRetryAt.get(loginUid) ?? 0,
            now + error.retryAfterMs,
          ),
        );
      }
      throw error;
    }
  }

  private current(state: Inventory) {
    return (
      this.state === state &&
      state.user === this.deps.auth.currentUser &&
      (!state.profileId || state.profileId === this.deps.getProfileId())
    );
  }

  private account(): Inventory {
    const { auth, getProfileId } = this.deps;
    const user = auth.currentUser;
    if (!user) throw new Error("wager-session-changed");
    if (!this.state || !this.current(this.state)) {
      this.home?.stop();
      const rounds = new PendingWagerSettlements(() => {
        if (this.state?.rounds === rounds) this.home?.wake();
      });
      this.state = {
        user,
        profileId: getProfileId(),
        actor: null,
        pending: null,
        retryAt: 0,
        rounds,
      };
    }
    this.state.profileId ||= getProfileId();
    return this.state;
  }

  guard() {
    const state = this.account();
    const profileId = state.profileId;
    return () => this.current(state) && this.deps.getProfileId() === profileId;
  }

  handleAuthChange(loginUid: string | null) {
    if (
      this.state &&
      (loginUid !== this.state.user.uid || !this.current(this.state))
    )
      this.clear();
    return !!this.active && this.active.loginUid !== loginUid;
  }

  clear() {
    this.home?.stop();
    this.state = null;
  }

  get poller() {
    return this.active?.poller;
  }

  get needsInventory() {
    return this.state?.pending === "inventory";
  }

  async mutation<T>(
    actor: string,
    write: Promise<T>,
    isCurrent: () => boolean,
  ) {
    const state = this.account();
    state.actor = actor;
    state.pending ??= "holds";
    const done = Promise.allSettled([state.write, write]).then(() => {
      if (state.write === done) delete state.write;
    });
    state.write = done;
    const result = await write;
    if (isCurrent() && this.current(state) && state.write === done)
      state.preview = this.deps.materialStore.getFrozenMaterials();
    return result;
  }

  end(
    context: WritableMatchRuntimeContext,
    snapshot: InviteWagersSnapshot | null,
    revision: number,
    write?: Promise<unknown>,
  ) {
    const state = this.account();
    state.actor ??= context.actorUid;
    return state.rounds.end(context, snapshot, revision, write);
  }

  cancel(context: WritableMatchRuntimeContext) {
    this.state?.rounds.cancelProvisional(context);
  }

  observe(
    context: MatchRuntimeContext,
    previous: InviteWagersSnapshot | null,
    snapshot: InviteWagersSnapshot,
  ) {
    if (
      !this.deps.readSettlementProfile ||
      !context.canWrite ||
      !context.actorUid ||
      this.deps.auth.currentUser?.uid !== context.loginUid
    )
      return;
    const state = this.account();
    const { settled, proposalChanged } = state.rounds.observe(
      context.actorUid,
      previous,
      snapshot,
    );
    if (settled) this.invalidate();
    else if (proposalChanged && this.active) state.pending ??= "holds";
    else this.resume();
  }

  invalidate() {
    const state = this.account();
    state.pending = "inventory";
    state.retryAt = 0;
    if (this.active)
      this.deps.materialStore.setFrozenMaterialsStatus("updating");
    else {
      this.home?.stop();
      this.detach();
    }
  }

  resume() {
    this.home?.resume();
  }

  restart() {
    if (this.state?.pending || this.state?.rounds.nextCheck) this.home?.wake();
  }

  private async read(
    state: Inventory,
    actor: string,
    signal: AbortSignal,
    resumed: boolean,
    publish?: (frozen: MiningMaterials) => void,
  ) {
    if (state.write) await state.write;
    signal.throwIfAborted();
    const { api, mining, materialStore, readSettlementProfile, getProfileId } =
      this.deps;
    const profileId = state.profileId;
    const current = () =>
      !signal.aborted && this.current(state) && getProfileId() === profileId;
    const readRevision = nextMiningRevision();
    const token = this.deps.getUserBoundAuthTokenProvider(state.user.uid);
    const readBalance = () =>
      api.readWagerFrozenViaApi({ playerUid: actor }, token, {
        inventory: true,
        signal,
      });
    const snapshot = await readBalance();
    if (!current()) throw new Error("wager-inventory-owner-changed");
    const prior = state.snapshot?.balance;
    if (
      snapshot.playerUid !== actor ||
      (prior?.playerUid === actor && snapshot.revision < prior.revision)
    )
      throw new Error("invalid-wager-balance-snapshot");

    let inventory = snapshot.inventory;
    if (inventory === undefined && profileId) {
      const held = materialStore.getFrozenMaterials();
      if (
        resumed ||
        (prior && missedPayout(prior, snapshot)) ||
        MATERIAL_KEYS.some((key) => snapshot.frozen[key] < held[key])
      )
        state.pending = "inventory";
      if (state.pending === "inventory" && !mining.getPendingMine(profileId)) {
        const profile = await readSettlementProfile?.(state.user.uid, current);
        if (profile?.mining && current()) {
          const confirmed = await readBalance();
          if (
            confirmed.playerUid !== actor ||
            confirmed.revision !== snapshot.revision ||
            MATERIAL_KEYS.some(
              (key) => confirmed.frozen[key] !== snapshot.frozen[key],
            )
          )
            throw new Error("wager-balance-changed");
          inventory = { profileId: profile.id, mining: profile.mining };
        }
      }
    }
    return {
      snapshot,
      commit: () => {
        if (!current()) throw new Error("wager-inventory-owner-changed");
        if (
          inventory ||
          state.pending === "inventory" ||
          (inventory === null && profileId)
        ) {
          state.pending = "inventory";
          if (
            !inventory ||
            inventory.profileId !== profileId ||
            !mining.setFromServer(inventory.mining, {
              readRevision,
              paired: true,
              notify: false,
            })
          )
            throw new Error("wager-inventory-unavailable");
        }
        state.snapshot = {
          balance: snapshot,
          inventoryRevision: mining.getInventoryRevision(),
        };
        state.pending = null;
        delete state.preview;
        publish?.(snapshot.frozen);
      },
    };
  }

  attach(actor: string | null) {
    const deps = this.deps;
    const { materialStore } = deps;
    if (this.active) {
      this.active.poller.stop();
      this.active = null;
      deps.changeObserverCount(-1);
    }
    materialStore.setFrozenMaterials(null, actor ? "loading" : "idle");
    const loginUid = deps.auth.currentUser?.uid;
    if (!actor || !loginUid) return;
    this.home?.stop();
    const epoch = deps.getSessionEpoch();
    const active = () =>
      deps.isSessionEpochActive(epoch) &&
      deps.getSameProfilePlayerUid() === actor &&
      deps.auth.currentUser?.uid === loginUid;
    let confirmed: (() => boolean) | undefined;
    const create =
      deps.createFrozenPoller ??
      ((options) => new FrozenMaterialsPoller(options));
    const poller = create({
      playerUid: actor,
      isActive: active,
      addVisibilityListener: deps.addVisibilityListener,
      addOnlineListener: deps.addOnlineListener,
      isVisible: deps.isVisible,
      setTimer: deps.setTimer,
      clearTimer: deps.clearTimer,
      isSnapshotCurrent: () => !!confirmed?.(),
      load: (signal, previous, resumed) => {
        const state = this.account();
        state.actor = actor;
        state.retryAt = 0;
        const needsPair = (!previous || !confirmed?.()) && hasHolds(state);
        return this.read(
          state,
          actor,
          signal,
          resumed || needsPair,
          (frozen) => {
            const owned = this.guard();
            confirmed = () =>
              active() &&
              owned() &&
              !(deps.mining.hasUnpairedTotal() && hasHolds(state));
            materialStore.setFrozenMaterials(frozen, "ready", confirmed, owned);
          },
        );
      },
      onPending: () =>
        materialStore.setFrozenMaterialsStatus(
          materialStore.getFrozenMaterialsStatus() === "loading"
            ? "loading"
            : "updating",
        ),
      onError: (_, last, required, delay) => {
        if (this.state?.pending) this.state.retryAt = deps.now() + delay;
        const ready = last && !required && !this.needsInventory;
        materialStore.setFrozenMaterials(
          last?.frozen,
          ready ? "ready" : "unavailable",
          confirmed,
          last ? this.guard() : undefined,
        );
      },
    });
    this.active = { poller, loginUid };
    deps.changeObserverCount(1);
    const state = this.account();
    state.actor = actor;
  }

  private publishHome(state: Inventory) {
    const materials = state.preview ?? state.snapshot?.balance.frozen;
    if (!materials) return;
    const { mining, materialStore } = this.deps;
    const updating = !!state.pending || mayAffectBalance(state);
    const revision = state.snapshot?.inventoryRevision;
    materialStore.setFrozenMaterialsStatus("idle", {
      materials,
      status: updating ? "updating" : "idle",
      current: () =>
        this.current(state) &&
        (!updating ||
          revision === undefined ||
          mining.getInventoryRevision() === revision),
    });
  }

  private async syncHome(state: Inventory, signal: AbortSignal) {
    const deps = this.deps;
    const current = () => !signal.aborted && this.current(state);
    const profileId = (state.profileId ||= deps.getProfileId());
    const pending = () =>
      deps.pendingProfileHydration?.() ??
      deps.mining.getPendingMine(profileId) ??
      state.write;
    for (let write = pending(); write; write = pending()) {
      await write;
      if (!current()) return;
    }
    const { rounds, actor, user } = state;
    if (rounds.nextCheck === "retry") {
      const affected =
        !this.wagerRetryDelayMs(user.uid) &&
        (await rounds.refresh(
          (inviteId) => this.readWagers(user.uid, inviteId, signal),
          signal,
          (error) => deps.logError("Error refreshing pending wagers:", error),
        ));
      if (!current()) return;
      if (affected || mayAffectBalance(state)) state.pending = "inventory";
    }
    if (!profileId || !state.pending) return;
    if (actor) {
      const result = await this.read(state, actor, signal, true);
      if (current()) result.commit();
      return;
    }
    const revision = {
      ifRevision: deps.mining.getRevision(),
      readRevision: nextMiningRevision(),
    };
    const profile = await deps.readSettlementProfile?.(user.uid, current);
    if (
      current() &&
      profile?.id === profileId &&
      profile.mining &&
      deps.mining.setFromServer(profile.mining, revision)
    )
      state.pending = null;
  }

  detach() {
    const state = this.state;
    const deps = this.deps;
    if (
      this.active ||
      this.home ||
      !state ||
      !this.current(state) ||
      !deps.readSettlementProfile
    )
      return;
    const needed = () => !!state.pending || !!state.rounds.nextCheck;
    if (!state.pending && !hasHolds(state)) {
      if (!state.rounds.nextCheck) return;
      if (
        !deps.getProfileId() &&
        state.snapshot?.balance.inventory === null &&
        !state.rounds.hasStake
      )
        return this.clear();
    }

    let request: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let balanceRetries = 0;
    let resumeAt = 0;
    const available = () => deps.isVisible() && deps.isOnline();
    const valid = () => this.home === home && this.current(state);
    const abort = () => {
      request?.abort();
      request = undefined;
      if (timer !== undefined) deps.clearTimer(timer);
      timer = undefined;
    };
    const stop = () => {
      if (this.home !== home) return;
      this.home = null;
      abort();
      removeWake();
      removeOpen();
    };
    const schedule = (delay: number) => {
      timer = deps.setTimer(() => {
        timer = undefined;
        void refresh();
      }, delay);
    };
    const refresh = async () => {
      if (!valid()) return stop();
      if (
        request ||
        timer !== undefined ||
        !available() ||
        deps.now() < resumeAt
      )
        return;
      const controller = new AbortController();
      request = controller;
      try {
        if (needed()) await this.syncHome(state, controller.signal);
        if (!controller.signal.aborted && valid()) this.publishHome(state);
      } catch (error) {
        if (valid() && !controller.signal.aborted)
          deps.logError("Error refreshing settled materials:", error);
      }
      if (controller.signal.aborted) return;
      request = undefined;
      if (!valid()) return stop();
      if (!needed()) {
        if (!hasHolds(state)) stop();
        return;
      }
      const check = state.rounds.nextCheck;
      if (!state.pending && check === "waiting") return;
      const wait =
        check === "retry" ? this.wagerRetryDelayMs(state.user.uid) : 0;
      if (wait && (state.pending || hasHolds(state))) {
        const balanceDelay = FROZEN_MATERIALS_BACKOFF_MS[balanceRetries++];
        if (balanceDelay !== undefined && balanceDelay < wait) {
          if (available()) schedule(balanceDelay);
          return;
        }
      }
      const delay = FROZEN_MATERIALS_BACKOFF_MS[failures++];
      if (delay === undefined)
        resumeAt = deps.now() + FROZEN_MATERIALS_BACKOFF_MS.at(-1)!;
      else if (available()) schedule(Math.min(wait || delay, 2_147_483_647));
    };
    const wake = () => {
      if (!valid()) return stop();
      abort();
      failures = balanceRetries = resumeAt = 0;
      queueMicrotask(() => void refresh());
    };
    const recheck = () => {
      if (hasHolds(state)) state.pending = "inventory";
      wake();
    };
    const home = { stop, wake, resume: () => void refresh() };
    const removeWake = deps.addWakeListener(recheck);
    const removeOpen = deps.materialStore.onInventoryOpen(recheck);
    this.home = home;
    this.publishHome(state);
    const delay = state.retryAt - deps.now();
    if (delay > 0) schedule(delay);
    else if (state.actor) queueMicrotask(() => void refresh());
    else void refresh();
  }
}
