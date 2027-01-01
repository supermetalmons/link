import type {
  MatchWagerState,
  WagerAgreement,
  MiningMaterialName,
  PlayerMiningMaterials,
} from "./connectionModels";
import type {
  MatchRuntimeContext,
  WritableMatchRuntimeContext,
} from "./matchRuntimeContext";
import type { AuthTokenProvider } from "../services/authApi";
import type { WagerCommandOptions } from "../services/gameplayApi";
import type { InviteWagersSnapshot } from "@mons/shared/invite-wagers";
import type {
  WagerProposalAcceptResponse,
  WagerProposalRemovalResponse,
  WagerProposalSendResponse,
} from "@mons/shared/wagers";
import { InviteWagersChannel } from "./inviteWagersChannel";
import type { SocketFeed } from "./socketChannel";
import {
  WagerInventory,
  type WagerInventoryDependencies,
  type WagerWrite,
} from "./wagerInventory";
import { createInviteWagersSocketProtocols } from "../services/inviteWagersApi";
import { isWagerClientUpdateRequired, retryWagerApi } from "./wagerApiRetry";

type WagerApiResponse =
  | WagerProposalAcceptResponse
  | WagerProposalRemovalResponse
  | WagerProposalSendResponse;
type Action =
  | { kind: "send"; material: MiningMaterialName; count: number }
  | { kind: "accept"; maxCount: number }
  | { kind: "cancel" | "decline" };

type Send<T> = (
  ids: { inviteId: string; matchId: string },
  token: AuthTokenProvider,
  options: WagerCommandOptions,
) => Promise<T>;

export type WagerOwner = { inviteId: string; loginUid: string };
type WagerChannel = Pick<InviteWagersChannel, "stop" | "requestRefresh">;
export type WagerClientDependencies = WagerInventoryDependencies & {
  auth: {
    getTokenRemainingMs: (token: string) => number;
  };
  getActiveContext: () => MatchRuntimeContext | null;
  getWagerFeed?: () => SocketFeed<InviteWagersSnapshot> | undefined;
  requireWritableContext: (
    expectedMatchId?: string | null,
    reason?: string,
  ) => WritableMatchRuntimeContext | null;
  ensureAuthenticated: () => Promise<void>;
  createMatchContextGuard: (inviteId: string, matchId: string) => () => boolean;
  isContextActive: (contextId: number, epoch: number) => boolean;
  isCurrentAuthUser: (uid: string) => boolean;
  getOpponentId: (actorUid?: string | null) => string;
  wagerStore: Pick<
    typeof import("../game/wagerState"),
    | "getWagerState"
    | "setWagerState"
    | "syncCurrentWagerMatchState"
    | "setCurrentWagerMatch"
  >;
  api: Pick<
    typeof import("../services/gameplayApi"),
    | "sendWagerProposalViaApi"
    | "cancelWagerProposalViaApi"
    | "declineWagerProposalViaApi"
    | "acceptWagerProposalViaApi"
  >;
  onInitialWagers: () => void;
  onReloadRequired: () => void;
  createSocket: (url: string, protocols?: string[]) => WebSocket;
  random: () => number;
  log: (...values: unknown[]) => void;
  debug: boolean;
  createWagerChannel?: (
    dependencies: ConstructorParameters<typeof InviteWagersChannel>[0],
  ) => WagerChannel;
};

const summarizeWagerState = (state: MatchWagerState | null) => {
  const proposalKeys = Object.keys(state?.proposals || {});
  const agreed = state?.agreed
    ? {
        material: state.agreed.material,
        count: state.agreed.count,
        total: state.agreed.total,
        proposerId: state.agreed.proposerId,
        accepterId: state.agreed.accepterId,
      }
    : null;
  const resolved = state?.resolved
    ? {
        material: state.resolved.material,
        count: state.resolved.count,
        total: state.resolved.total,
        winnerId: state.resolved.winnerId,
        loserId: state.resolved.loserId,
      }
    : null;
  return {
    hasState: !!state,
    proposalKeys,
    agreed,
    resolved,
  };
};

function projectWager(
  action: Action,
  current: MatchWagerState | null,
  actor: string,
  opponent: string | null,
  available: PlayerMiningMaterials,
  now: number,
) {
  if (current?.agreed || current?.resolved || current?.blocked) return;
  const proposals = { ...current?.proposals };
  const own = proposals[actor];
  if (action.kind === "cancel" || action.kind === "decline") {
    const owner = action.kind === "cancel" ? actor : opponent;
    if (!owner || !proposals[owner]) return;
    delete proposals[owner];
    const state = { ...current };
    if (Object.keys(proposals).length) state.proposals = proposals;
    else delete state.proposals;
    return {
      state,
      delta:
        action.kind === "cancel" && own
          ? { [own.material]: -own.count }
          : undefined,
    };
  }

  const offer =
    action.kind === "send" ? action : opponent && proposals[opponent];
  if (!offer) return;
  const { material } = offer;
  const replaced =
    action.kind === "accept" && own?.material === material ? own.count : 0;
  const requested =
    action.kind === "accept"
      ? Math.min(offer.count, action.maxCount)
      : Math.round(offer.count);
  const count = Math.min(requested, available[material] + replaced);
  if (!(count > 0)) return;
  const delta: Partial<PlayerMiningMaterials> = { [material]: count };
  if (action.kind === "accept" && own)
    delta[own.material] = (delta[own.material] ?? 0) - own.count;

  function render(amount: number, agreed?: WagerAgreement): MatchWagerState {
    if (action.kind === "send" && !agreed) {
      return {
        ...current,
        proposals: {
          ...proposals,
          [actor]: { material, count: amount, createdAt: now },
        },
        proposedBy: { ...current?.proposedBy, [actor]: true },
      };
    }
    const state = {
      ...current,
      agreed: agreed ?? {
        material,
        count: amount,
        total: amount * 2,
        proposerId: opponent!,
        accepterId: actor,
        acceptedAt: now,
      },
    };
    delete state.proposals;
    return state;
  }
  return {
    state: render(count),
    delta,
    stake: { material, replaced, count, render },
  };
}

export class WagerClient {
  private inviteWagersSnapshot: InviteWagersSnapshot | null = null;
  private wagerSnapshotGeneration = 0;
  private wagerSnapshotRevisionFloor = -1;
  private reconciliation: { writing: boolean } | null = null;
  private inviteWagersSubscription: {
    contextId: number;
    channel: WagerChannel;
    stop: () => void;
  } | null = null;
  private readonly inventorySync: WagerInventory;
  private wagerViewMatchId: string | null = null;

  private owner: MatchRuntimeContext | null = null;
  private localWager: {
    matchId: string;
    state: MatchWagerState | null;
  } | null = null;
  private readonly dependencies: WagerClientDependencies;
  private readonly createWagerChannel: NonNullable<
    WagerClientDependencies["createWagerChannel"]
  >;

  constructor(dependencies: WagerClientDependencies) {
    this.dependencies = dependencies;
    this.inventorySync = new WagerInventory(dependencies);
    this.createWagerChannel =
      dependencies.createWagerChannel ??
      ((options) => new InviteWagersChannel(options));
  }

  private get activeContext() {
    return this.dependencies.getActiveContext();
  }

  private get inviteId() {
    return this.activeContext?.inviteId ?? null;
  }

  private get matchId() {
    return this.activeContext?.matchId ?? null;
  }

  public bindContext(context: MatchRuntimeContext): void {
    if (this.owner === context) return;
    if (
      this.owner &&
      (this.owner.inviteId !== context.inviteId ||
        this.owner.loginUid !== context.loginUid)
    )
      this.resetMatch();
    else if (this.owner) this.dependencies.inventory.discardPreview();
    this.owner = context;
  }

  public hasConfirmedSnapshot(): boolean {
    return this.inviteWagersSnapshot !== null && !this.reconciliation;
  }

  public handleAuthChange(loginUid: string | null): boolean {
    const changed = this.inventorySync.handleAuthChange(loginUid);
    if (this.owner && this.owner.loginUid !== loginUid) this.resetMatch();
    return changed;
  }

  public resetMatch(options: { preserveInvite?: WagerOwner } = {}): void {
    this.cleanupWagerObserver();
    this.dependencies.inventory.discardPreview();
    const preserve =
      options.preserveInvite &&
      this.owner?.inviteId === options.preserveInvite.inviteId &&
      this.owner.loginUid === options.preserveInvite.loginUid;
    this.wagerSnapshotGeneration += 1;
    if (preserve && this.wagerViewMatchId !== null) return;
    if (!preserve) {
      this.inventorySync.detach();
      this.owner = null;
      this.localWager = null;
      this.inviteWagersSnapshot = null;
      this.wagerSnapshotRevisionFloor = -1;
      this.reconciliation = null;
    }
    this.wagerViewMatchId = null;
    this.dependencies.wagerStore.setCurrentWagerMatch(null);
  }

  public resetProfile(): void {
    this.inventorySync.clear();
    this.observeMiningFrozen(null);
  }

  private logWagerDebug(
    event: string,
    payload: Record<string, unknown> = {},
  ): void {
    if (!this.dependencies.debug) {
      return;
    }
    this.dependencies.log("wager-debug", {
      source: "connection",
      event,
      inviteId: this.inviteId,
      activeMatchId: this.matchId,
      wagerViewMatchId: this.wagerViewMatchId,
      ...payload,
    });
  }

  private wagerFor(matchId: string) {
    return this.localWager?.matchId === matchId
      ? this.localWager.state
      : (this.inviteWagersSnapshot?.wagers[matchId] ?? null);
  }

  private get liveWagerState() {
    const matchId = this.matchId;
    if (matchId && this.wagerViewMatchId && this.wagerViewMatchId !== matchId)
      return this.wagerFor(matchId);
    return this.dependencies.wagerStore.getWagerState();
  }

  private setLocalWagerState(state: MatchWagerState | null) {
    const matchId = this.matchId;
    if (!matchId) return;
    this.localWager = { matchId, state };
    this.dependencies.wagerStore.setWagerState(matchId, state);
  }

  private async delay(ms: number): Promise<void> {
    await new Promise<void>((resolve) =>
      this.dependencies.setTimer(resolve, ms),
    );
  }

  private async execute<T extends WagerApiResponse>(
    action: Action,
    context: WritableMatchRuntimeContext,
    token: AuthTokenProvider,
    isCurrent: () => boolean,
    send: Send<T>,
    receipt?: WagerWrite,
  ): Promise<T | { ok: false }> {
    const { inviteId, matchId, actorUid } = context;
    const { inventory, now, getOpponentId, log, logError } = this.dependencies;
    const label = `wager:${action.kind}`;
    const canSend = () =>
      this.activeContext === context &&
      !!this.dependencies.requireWritableContext(matchId, label);
    const current = this.liveWagerState;
    const preview = projectWager(
      action,
      current,
      actorUid,
      getOpponentId(actorUid),
      inventory.read().availableMaterials,
      now(),
    );
    if (preview) this.setLocalWagerState(preview.state);
    const holds = preview?.delta && inventory.previewHolds(preview.delta);
    if (receipt) inventory.requireSync("inventory");
    const replace = (state: MatchWagerState | null) => {
      if (
        preview &&
        this.activeContext === context &&
        this.liveWagerState === preview.state
      )
        this.setLocalWagerState(state);
    };
    const options: WagerCommandOptions = {
      assertCanSend() {
        if (!canSend()) throw new Error("wager-match-no-longer-writable");
      },
      ...(receipt && { inventory: true, beforeSend: receipt.beforeSend }),
    };
    try {
      log(`${label}:start`, { inviteId, matchId, ...action });
      const result = await retryWagerApi(
        () => {
          receipt?.beforeSend();
          return send({ inviteId, matchId }, token, options);
        },
        {
          delay: (ms) => this.delay(ms),
          canSend,
          onRetry: (attempt, error) =>
            log(`${label}:retry`, { attempt, error }),
        },
      );
      if (!isCurrent()) return { ok: false };
      log(`${label}:done`, result);
      if (!result.ok) replace(current);
      else {
        const stake = preview?.stake;
        receipt?.commit(result, stake);
        if (stake && "count" in result) {
          const agreed = "agreed" in result ? result.agreed : undefined;
          if (agreed || result.count !== stake.count)
            replace(stake.render(result.count, agreed));
        }
      }
      return result;
    } catch (error) {
      logError(`${label}:error`, error);
      if (isCurrent()) replace(current);
      throw error;
    } finally {
      holds?.rollback();
    }
  }

  private async runWagerMutation<T extends WagerApiResponse>(
    action: Action,
    send: Send<T>,
  ): Promise<T | { ok: false }> {
    const requiresSnapshot = action.kind === "send" || action.kind === "accept";
    const requestedContext = this.activeContext;
    if (!requestedContext || this.wagerFor(requestedContext.matchId)?.blocked)
      return { ok: false };
    await this.dependencies.ensureAuthenticated();
    if (requestedContext !== this.activeContext) return { ok: false };
    const context = this.dependencies.requireWritableContext(
      undefined,
      "wager-mutation",
    );
    const poller = this.inventorySync.poller;
    if (
      !context ||
      !poller ||
      this.inviteWagersSnapshot?.inviteId !== context.inviteId ||
      this.reconciliation ||
      this.wagerFor(context.matchId)?.blocked
    )
      return { ok: false };
    const boundTokenProvider = this.dependencies.getUserBoundAuthTokenProvider(
      context.loginUid,
    );
    const isCurrent = this.createWagerContextGuard(context);
    const assertCurrentUser = () => {
      boundTokenProvider.assertCurrentUser();
      if (!isCurrent()) throw new Error("wager-session-changed");
    };
    const tokenProvider = Object.assign(
      async (forceRefresh: boolean) => {
        assertCurrentUser();
        return boundTokenProvider(forceRefresh);
      },
      { assertCurrentUser },
    );
    try {
      return await poller.runMutation(
        async () => {
          tokenProvider.assertCurrentUser();
          if (
            this.inviteWagersSnapshot?.inviteId !== context.inviteId ||
            this.reconciliation
          )
            return { ok: false as const };
          const finish = this.beginWagerSnapshotMutation(context);
          try {
            const run = (receipt?: WagerWrite) =>
              this.execute(
                action,
                context,
                tokenProvider,
                isCurrent,
                send,
                receipt,
              );
            return await (action.kind === "decline"
              ? run()
              : this.inventorySync.mutate(context.actorUid, run));
          } finally {
            finish();
          }
        },
        { requiresSnapshot, isCurrent },
      );
    } catch (error) {
      if (!isCurrent()) return { ok: false };
      if (isWagerClientUpdateRequired(error)) {
        this.dependencies.onReloadRequired();
      }
      throw error;
    }
  }

  private beginWagerSnapshotMutation(context: MatchRuntimeContext): () => void {
    const mutation = { writing: true };
    this.reconciliation = mutation;
    this.wagerSnapshotGeneration += 1;
    this.updateWagerStateForCurrentMatch();
    return () => {
      if (this.reconciliation !== mutation) return;
      mutation.writing = false;
      this.wagerSnapshotGeneration += 1;
      if (
        this.activeContext?.inviteId === context.inviteId &&
        this.activeContext.loginUid === context.loginUid &&
        this.dependencies.auth.currentUser?.uid === context.loginUid
      ) {
        this.inviteWagersSubscription?.channel.requestRefresh();
      }
    };
  }

  private createWagerContextGuard(context: MatchRuntimeContext): () => boolean {
    const matchGuard = this.dependencies.createMatchContextGuard(
      context.inviteId,
      context.matchId,
    );
    return () =>
      matchGuard() &&
      this.dependencies.auth.currentUser?.uid === context.loginUid &&
      this.dependencies.getSameProfilePlayerUid() === context.actorUid;
  }

  public sendWagerProposal(material: MiningMaterialName, count: number) {
    return this.runWagerMutation(
      { kind: "send", material, count },
      (ids, token, options) =>
        this.dependencies.api.sendWagerProposalViaApi(
          { ...ids, material, count },
          token,
          options,
        ),
    );
  }

  public cancelWagerProposal() {
    return this.runWagerMutation(
      { kind: "cancel" },
      this.dependencies.api.cancelWagerProposalViaApi,
    );
  }

  public declineWagerProposal() {
    return this.runWagerMutation(
      { kind: "decline" },
      this.dependencies.api.declineWagerProposalViaApi,
    );
  }

  public acceptWagerProposal(maxCount: number) {
    return this.runWagerMutation(
      { kind: "accept", maxCount },
      (ids, token, options) =>
        this.dependencies.api.acceptWagerProposalViaApi(
          { ...ids, maxCount },
          token,
          options,
        ),
    );
  }

  public setWagerViewMatchId(matchId: string | null): void {
    this.wagerViewMatchId = matchId;
    this.logWagerDebug("set-view-match", { nextViewMatchId: matchId });
    this.updateWagerStateForCurrentMatch();
  }

  public updateWagerStateForCurrentMatch() {
    const targetMatchId = this.wagerViewMatchId ?? this.matchId;
    if (!targetMatchId) {
      this.dependencies.wagerStore.syncCurrentWagerMatchState(null, null);
      this.logWagerDebug("publish-state:clear-no-target");
      return;
    }
    const matchWagerState = this.wagerFor(targetMatchId);
    this.logWagerDebug("publish-state", {
      targetMatchId,
      availableMatchIds: Object.keys(this.inviteWagersSnapshot?.wagers ?? {}),
      state: summarizeWagerState(matchWagerState),
    });
    this.dependencies.wagerStore.syncCurrentWagerMatchState(
      targetMatchId,
      matchWagerState,
      this.inviteWagersSnapshot?.inviteId === this.inviteId &&
        !this.reconciliation,
    );
  }

  public trackMatchEnd(
    context: WritableMatchRuntimeContext,
    write?: Promise<unknown>,
  ) {
    return this.inventorySync.end(
      context,
      this.hasConfirmedSnapshot() ? this.inviteWagersSnapshot : null,
      this.wagerSnapshotRevisionFloor,
      write,
    );
  }

  public cancelProvisionalEnd(context: WritableMatchRuntimeContext) {
    this.inventorySync.cancel(context);
  }

  public observeWagers(
    context: MatchRuntimeContext | null = this.activeContext,
  ): void {
    if (!context) return;
    if (this.inviteWagersSubscription?.contextId === context.contextId) return;
    this.cleanupWagerObserver();
    this.inventorySync.resume();
    let stopped = false;
    const isActive = () =>
      !stopped &&
      this.dependencies.isContextActive(
        context.contextId,
        context.sessionEpoch,
      ) &&
      this.dependencies.isCurrentAuthUser(context.loginUid);
    const channel = this.createWagerChannel({
      feed: this.dependencies.getWagerFeed?.(),
      inviteId: context.inviteId,
      createSocket: (url, protocols) =>
        this.dependencies.createSocket(url, protocols),
      getTokenRemainingMs: (token) =>
        this.dependencies.auth.getTokenRemainingMs(token),
      getProtocols: async (forceRefresh) => {
        const tokenProvider = this.dependencies.getUserBoundAuthTokenProvider(
          context.loginUid,
        );
        const token = await tokenProvider(forceRefresh);
        tokenProvider.assertCurrentUser();
        return createInviteWagersSocketProtocols(token);
      },
      httpRetryDelayMs: () =>
        this.inventorySync.wagerRetryDelayMs(context.loginUid),
      readWagers: (signal) =>
        this.inventorySync.readWagers(
          context.loginUid,
          context.inviteId,
          signal,
        ),
      captureGeneration: () => this.wagerSnapshotGeneration,
      needsHttpRefresh: () => !!this.reconciliation,
      isActive,
      isOnline: () => this.dependencies.isOnline(),
      isVisible: this.dependencies.isVisible,
      addWakeListener: this.dependencies.addWakeListener,
      onSnapshot: (snapshot, delivery) => {
        if (!isActive() || snapshot.inviteId !== context.inviteId) return;
        this.wagerSnapshotRevisionFloor = Math.max(
          this.wagerSnapshotRevisionFloor,
          snapshot.revision,
        );
        if (
          !this.owner ||
          this.reconciliation?.writing ||
          delivery.requestGeneration !== this.wagerSnapshotGeneration ||
          snapshot.revision < this.wagerSnapshotRevisionFloor ||
          (this.reconciliation && delivery.source !== "http")
        ) {
          return;
        }
        if (
          !this.reconciliation &&
          snapshot.revision === this.inviteWagersSnapshot?.revision
        ) {
          this.inventorySync.resume();
          return;
        }
        // Compare against the acknowledged local change so its echo doesn't invalidate a paired receipt.
        this.inventorySync.observe(
          context,
          (id) => this.wagerFor(id),
          snapshot,
        );
        this.inviteWagersSnapshot = snapshot;
        this.reconciliation = null;
        this.localWager = null;
        this.logWagerDebug("observe-wagers:update", {
          availableMatchIds: Object.keys(snapshot.wagers),
          revision: snapshot.revision,
        });
        this.updateWagerStateForCurrentMatch();
        this.dependencies.onInitialWagers();
        this.inventorySync.poller?.refresh();
      },
      onError: (error) =>
        this.dependencies.logError("Error receiving invite wagers:", error),
      setTimer: (callback, delayMs) =>
        this.dependencies.setTimer(callback, delayMs),
      clearTimer: (timer) => this.dependencies.clearTimer(timer),
      random: this.dependencies.random,
    });
    const stop = () => {
      if (stopped) return;
      stopped = true;
      const registered = this.inviteWagersSubscription?.channel === channel;
      if (registered) this.inviteWagersSubscription = null;
      try {
        channel.stop();
      } catch (error) {
        this.dependencies.logError("Error stopping wager observer:", error);
      } finally {
        if (registered) this.dependencies.changeObserverCount(-1);
      }
    };
    if (!isActive()) return stop();
    this.inviteWagersSubscription = {
      contextId: context.contextId,
      channel,
      stop,
    };
    this.dependencies.changeObserverCount(1);
  }

  public cleanupWagerObserver(contextId?: number) {
    if (
      contextId === undefined ||
      this.inviteWagersSubscription?.contextId === contextId
    )
      this.inviteWagersSubscription?.stop();
  }

  public observeMiningFrozen(uid: string | null) {
    this.inventorySync.attach(uid);
  }
}
