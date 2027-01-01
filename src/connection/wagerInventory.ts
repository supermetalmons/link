import type { InviteWagersSnapshot } from "@mons/shared/invite-wagers";
import { MATERIAL_KEYS, type MiningMaterialName } from "@mons/shared/mining";
import type { WagerFrozenReadResponse } from "@mons/shared/wagers";
import type { InventoryStore } from "../services/inventoryStore";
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
import type { MatchWagerState, PlayerProfile } from "./connectionModels";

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
  inventory: InventoryStore;
  pendingProfileHydration?: () => Promise<void> | undefined;
  readSettlementProfile?: (
    loginUid: string,
    current: () => boolean,
    onAttempt?: () => void,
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
  addVisibilityListener: (listener: () => void) => () => void;
  addOnlineListener: (listener: () => void) => () => void;
  createFrozenPoller?: (
    dependencies: ConstructorParameters<typeof FrozenMaterialsPoller>[0],
  ) => Poller;
};

export type WagerWrite = {
  beforeSend(): void;
  commit(
    receipt: { balance?: WagerFrozenReadResponse | null; count?: number },
    stake?: { material: MiningMaterialName; replaced: number },
  ): void;
};

type Account = {
  user: SessionUser;
  profileId: string;
  actor: string | null;
  rounds: PendingWagerSettlements;
  retryAt: number;
  write?: Promise<void>;
};

function sameHolds(
  a: Pick<WagerFrozenReadResponse, "playerUid" | "revision" | "frozen">,
  b: WagerFrozenReadResponse,
) {
  return (
    a.playerUid === b.playerUid &&
    a.revision === b.revision &&
    MATERIAL_KEYS.every((key) => a.frozen[key] === b.frozen[key])
  );
}

export class WagerInventory {
  private readonly deps: WagerInventoryDependencies;
  private readonly store: InventoryStore;
  private readonly wagerRetryAt = new Map<string, number>();
  private state: Account | null = null;
  private active: {
    poller: Poller;
    loginUid: string;
    isActive: () => boolean;
  } | null = null;
  private home: { stop(): void; wake(): void; resume(): void } | null = null;

  constructor(deps: WagerInventoryDependencies) {
    this.deps = deps;
    this.store = deps.inventory;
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

  private current(state: Account) {
    return (
      this.state === state &&
      state.user === this.deps.auth.currentUser &&
      (!state.profileId || state.profileId === this.store.getProfileId())
    );
  }

  private account(): Account {
    const { auth } = this.deps;
    const { getProfileId } = this.store;
    const user = auth.currentUser;
    if (!user) throw new Error("wager-session-changed");
    if (!this.state || !this.current(this.state)) {
      if (this.state) this.clear();
      const rounds = new PendingWagerSettlements(() => {
        if (this.state?.rounds === rounds) this.home?.wake();
      });
      this.state = {
        user,
        profileId: getProfileId(),
        actor: null,
        retryAt: 0,
        rounds,
      };
    }
    this.state.profileId ||= getProfileId();
    return this.state;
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
    this.store.clearWagers();
  }

  get poller() {
    return this.active?.poller;
  }

  mutate<T>(actor: string, send: (write: WagerWrite) => Promise<T>) {
    const state = this.account();
    const previousWrite = state.write;
    const watcher = this.active;
    const profileId = state.profileId;
    state.actor = actor;
    let readRevision = this.store.beginRead();
    const owns = () =>
      this.state === state && state.user === this.deps.auth.currentUser;
    const write = send({
      beforeSend: () => {
        readRevision = this.store.beginRead();
      },
      commit: ({ balance: snapshot, count }, stake) => {
        if (
          !watcher ||
          this.active !== watcher ||
          !watcher.isActive() ||
          !owns() ||
          !profileId ||
          this.store.getProfileId() !== profileId
        )
          return;
        if (!snapshot) {
          if (stake && count)
            this.store.reserveStake(
              readRevision,
              stake.material,
              count,
              stake.replaced,
            );
          return;
        }
        // A receipt can predate an overlapping write from another game.
        if (
          previousWrite ||
          snapshot.playerUid !== actor ||
          snapshot.inventory?.profileId !== profileId
        )
          return;
        try {
          this.store.commitBalance(snapshot, {
            profileId,
            readRevision,
            owns,
            active: watcher.isActive,
            updating: false,
            receipt: true,
          });
        } catch (error) {
          this.deps.logError("Could not apply the wager balance:", error);
        }
      },
    });
    const done = Promise.allSettled([previousWrite, write]).then(() => {
      if (state.write === done) delete state.write;
    });
    state.write = done;
    return write;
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
    previous: (matchId: string) => MatchWagerState | null,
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
    else if (proposalChanged && this.active) this.store.requireSync("holds");
    else this.resume();
  }

  private invalidate() {
    const state = this.account();
    this.store.requireSync("inventory");
    state.retryAt = 0;
    if (this.active) this.store.setStatus("updating");
    else {
      this.home?.stop();
      this.detach();
    }
  }

  resume() {
    this.home?.resume();
  }

  private async read(
    state: Account,
    actor: string,
    signal: AbortSignal,
    active: (() => boolean) | null,
  ) {
    if (state.write) await state.write;
    signal.throwIfAborted();
    const { api, readSettlementProfile } = this.deps;
    const profileId = state.profileId;
    const owns = () =>
      this.state === state && state.user === this.deps.auth.currentUser;
    const current = () =>
      !signal.aborted && owns() && this.store.getProfileId() === profileId;
    let readRevision = this.store.beginRead();
    const beforeSend = () => {
      readRevision = this.store.beginRead();
    };
    const token = this.deps.getUserBoundAuthTokenProvider(state.user.uid);
    const readBalance = (onAttempt?: () => void) =>
      api.readWagerFrozenViaApi({ playerUid: actor }, token, {
        inventory: true,
        signal,
        ...(onAttempt && { beforeSend: onAttempt }),
      });
    const snapshot = await readBalance(beforeSend);
    if (!current()) throw new Error("wager-inventory-owner-changed");
    const prior = this.store.balance;
    if (
      snapshot.playerUid !== actor ||
      (prior?.playerUid === actor && snapshot.revision < prior.revision)
    )
      throw new Error("invalid-wager-balance-snapshot");

    let inventory = snapshot.inventory;
    if (inventory === undefined && profileId) {
      if (
        !active ||
        (!this.store.read().hasConfirmedSnapshot && this.store.hasHolds()) ||
        (prior && !sameHolds(prior, snapshot))
      )
        this.store.requireSync("inventory");
      if (
        this.store.pending === "inventory" &&
        !this.store.getPendingMine(profileId)
      ) {
        const profile = await readSettlementProfile?.(
          state.user.uid,
          current,
          beforeSend,
        );
        if (profile?.mining && current()) {
          const confirmed = await readBalance();
          if (!sameHolds(confirmed, snapshot))
            throw new Error("wager-balance-changed");
          inventory = { profileId: profile.id, mining: profile.mining };
        }
      }
    }
    return () => {
      if (!current()) throw new Error("wager-inventory-owner-changed");
      this.store.commitBalance(
        inventory ? { ...snapshot, inventory } : snapshot,
        {
          profileId,
          readRevision,
          owns,
          active,
          updating: this.mayAffectBalance(
            state,
            MATERIAL_KEYS.some((key) => snapshot.frozen[key] > 0),
          ),
        },
      );
    };
  }

  private mayAffectBalance(state: Account, hasHolds = this.store.hasHolds()) {
    return (
      state.rounds.hasStake || (state.rounds.nextCheck === "retry" && hasHolds)
    );
  }

  attach(actor: string | null) {
    const deps = this.deps;
    if (this.active) {
      this.active.poller.stop();
      this.active = null;
      deps.changeObserverCount(-1);
    }
    this.store.changeActor(actor ? "loading" : "idle");
    const loginUid = deps.auth.currentUser?.uid;
    if (!actor || !loginUid) return;
    this.home?.stop();
    const epoch = deps.getSessionEpoch();
    const active = () =>
      deps.isSessionEpochActive(epoch) &&
      deps.getSameProfilePlayerUid() === actor &&
      deps.auth.currentUser?.uid === loginUid;
    const create =
      deps.createFrozenPoller ??
      ((options) => new FrozenMaterialsPoller(options));
    const poller = create({
      isActive: active,
      addVisibilityListener: deps.addVisibilityListener,
      addOnlineListener: deps.addOnlineListener,
      isVisible: deps.isVisible,
      setTimer: deps.setTimer,
      clearTimer: deps.clearTimer,
      isBalanceReady: () => this.store.read().frozenMaterialsStatus === "ready",
      load: (signal) => {
        const state = this.account();
        state.actor = actor;
        state.retryAt = 0;
        return this.read(state, actor, signal, active);
      },
      onPending: (reason) => {
        if (reason === "resume" && this.store.getProfileId())
          this.store.requireSync("inventory");
        else if (this.store.read().frozenMaterialsStatus !== "loading")
          this.store.setStatus("updating");
      },
      onError: (_, delay) => {
        if (this.state && this.store.pending)
          this.state.retryAt = deps.now() + delay;
        this.store.failRefresh();
      },
    });
    this.active = { poller, loginUid, isActive: active };
    deps.changeObserverCount(1);
    const state = this.account();
    state.actor = actor;
  }

  private publishHome(state: Account) {
    if (this.store.balance)
      this.store.setStatus(
        this.store.pending || this.mayAffectBalance(state)
          ? "updating"
          : "idle",
      );
  }

  private async syncHome(state: Account, signal: AbortSignal) {
    const deps = this.deps;
    const current = () => !signal.aborted && this.current(state);
    const profileId = (state.profileId ||= this.store.getProfileId());
    const pending = () =>
      deps.pendingProfileHydration?.() ??
      this.store.getPendingMine(profileId) ??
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
      if (affected || this.mayAffectBalance(state))
        this.store.requireSync("inventory");
    }
    if (!profileId || !this.store.pending) return;
    if (actor) {
      const commit = await this.read(state, actor, signal, null);
      if (current()) commit();
      return;
    }
    let commit = this.store.beginSettlementRead();
    const profile = await deps.readSettlementProfile?.(
      user.uid,
      current,
      () => {
        commit = this.store.beginSettlementRead();
      },
    );
    if (current() && profile?.id === profileId && profile.mining)
      commit(profile.mining);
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
    const needed = () => !!this.store.pending || !!state.rounds.nextCheck;
    if (!this.store.pending && !this.store.hasHolds()) {
      if (!state.rounds.nextCheck) return;
      if (
        !this.store.getProfileId() &&
        this.store.balance?.anonymous &&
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
      removePending();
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
        if (!this.store.hasHolds()) stop();
        return;
      }
      const check = state.rounds.nextCheck;
      if (!this.store.pending && check === "waiting") return;
      const wait =
        check === "retry" ? this.wagerRetryDelayMs(state.user.uid) : 0;
      if (wait && (this.store.pending || this.store.hasHolds())) {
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
    const resume = () => void refresh();
    const wake = () => {
      if (!valid()) return stop();
      abort();
      failures = balanceRetries = resumeAt = 0;
      queueMicrotask(resume);
    };
    const recheck = () => {
      if (this.store.hasHolds()) this.store.requireSync("inventory");
      wake();
    };
    const home = { stop, wake, resume };
    const removeWake = deps.addWakeListener(recheck);
    const removeOpen = this.store.onInventoryOpen(recheck);
    const removePending = this.store.subscribe(() => {
      if (this.store.pending && !request && timer === undefined)
        queueMicrotask(resume);
    });
    this.home = home;
    this.publishHome(state);
    const delay = state.retryAt - deps.now();
    if (delay > 0) schedule(delay);
    else if (state.actor) queueMicrotask(resume);
    else resume();
  }
}
