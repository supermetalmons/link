import type {
  MatchWagerState,
  WagerProposal,
  WagerAgreement,
  MiningMaterialName,
  PlayerMiningMaterials,
} from "./connectionModels";
import type {
  MatchRuntimeContext,
  WritableMatchRuntimeContext,
} from "./matchRuntimeContext";
import type { AuthTokenProvider } from "../services/authApi";
import type { InviteWagersSnapshot } from "@mons/shared/invite-wagers";
import type {
  WagerOutcomeResolveResponse,
  WagerProposalAcceptResponse,
  WagerProposalRemovalResponse,
  WagerProposalSendResponse,
} from "@mons/shared/wagers";
import { InviteWagersChannel } from "./inviteWagersChannel";
import type { SocketFeed } from "./socketChannel";
import {
  WagerInventory,
  type WagerInventoryDependencies,
} from "./wagerInventory";
import { createInviteWagersSocketProtocols } from "../services/inviteWagersApi";
import { isWagerClientUpdateRequired, retryWagerApi } from "./wagerApiRetry";

type WagerApiResponse =
  | WagerOutcomeResolveResponse
  | WagerProposalAcceptResponse
  | WagerProposalRemovalResponse
  | WagerProposalSendResponse;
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
  createSessionGuard: () => () => boolean;
  createMatchContextGuard: (inviteId: string, matchId: string) => () => boolean;
  isContextActive: (contextId: number, epoch: number) => boolean;
  isCurrentAuthUser: (uid: string) => boolean;
  getOpponentId: (actorUid?: string | null) => string;
  flushPendingMoves: (
    context: WritableMatchRuntimeContext,
    options: { requireCurrentContext: false },
  ) => Promise<void>;
  wagerStore: Pick<
    typeof import("../game/wagerState"),
    | "getWagerState"
    | "setWagerState"
    | "syncCurrentWagerMatchState"
    | "setCurrentWagerMatch"
  >;
  serverSettlesMatches?: boolean;
  api: Pick<
    typeof import("../services/gameplayApi"),
    | "resolveWagerOutcomeViaApi"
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

export class WagerClient {
  private inviteWagersSnapshot: InviteWagersSnapshot | null = null;
  private wagerSnapshotGeneration = 0;
  private wagerSnapshotRevisionFloor = -1;
  private wagerSnapshotNeedsReconciliation = false;
  private pendingWagerMutations = new Set<object>();
  private inviteWagersSubscription: {
    contextId: number;
    channel: WagerChannel;
    stop: () => void;
  } | null = null;
  private readonly inventory: WagerInventory;
  private wagerViewMatchId: string | null = null;

  private owner: WagerOwner | null = null;
  private wagers: Record<string, MatchWagerState> | null = null;
  private readonly dependencies: WagerClientDependencies;
  private readonly createWagerChannel: NonNullable<
    WagerClientDependencies["createWagerChannel"]
  >;

  constructor(dependencies: WagerClientDependencies) {
    this.dependencies = dependencies;
    this.inventory = new WagerInventory(dependencies);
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
    if (
      this.owner &&
      (this.owner.inviteId !== context.inviteId ||
        this.owner.loginUid !== context.loginUid)
    )
      this.resetMatch();
    this.owner = { inviteId: context.inviteId, loginUid: context.loginUid };
  }

  public hasConfirmedSnapshot(): boolean {
    return (
      this.inviteWagersSnapshot !== null &&
      !this.wagerSnapshotNeedsReconciliation
    );
  }

  public handleAuthChange(loginUid: string | null): boolean {
    const changed = this.inventory.handleAuthChange(loginUid);
    if (this.owner && this.owner.loginUid !== loginUid) this.resetMatch();
    return changed;
  }

  public resetMatch(options: { preserveInvite?: WagerOwner } = {}): void {
    this.cleanupWagerObserver();
    const preserve =
      options.preserveInvite &&
      this.owner?.inviteId === options.preserveInvite.inviteId &&
      this.owner.loginUid === options.preserveInvite.loginUid;
    this.wagerSnapshotGeneration += 1;
    if (!preserve) {
      this.inventory.detach();
      this.owner = null;
      this.wagers = null;
      this.inviteWagersSnapshot = null;
      this.wagerSnapshotRevisionFloor = -1;
      this.wagerSnapshotNeedsReconciliation = false;
      this.pendingWagerMutations.clear();
    }
    this.wagerViewMatchId = null;
    this.dependencies.wagerStore.setCurrentWagerMatch(null);
  }

  public resetProfile(): void {
    this.inventory.clear();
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

  private cloneWagerState(
    state: MatchWagerState | null,
  ): MatchWagerState | null {
    if (!state) {
      return null;
    }
    const proposals = state.proposals
      ? Object.keys(state.proposals).reduce(
          (acc, key) => {
            const proposal = state.proposals ? state.proposals[key] : null;
            if (proposal) {
              acc[key] = {
                material: proposal.material,
                count: proposal.count,
                ...(proposal.createdAt === undefined
                  ? {}
                  : { createdAt: proposal.createdAt }),
              };
            }
            return acc;
          },
          {} as Record<string, WagerProposal>,
        )
      : undefined;
    const proposedBy = state.proposedBy ? { ...state.proposedBy } : undefined;
    const agreed = state.agreed ? { ...state.agreed } : undefined;
    const resolved = state.resolved ? { ...state.resolved } : undefined;
    return {
      ...state,
      ...(proposals ? { proposals } : {}),
      ...(proposedBy ? { proposedBy } : {}),
      ...(agreed ? { agreed } : {}),
      ...(resolved ? { resolved } : {}),
    };
  }

  private setLocalWagerState(state: MatchWagerState | null): void {
    if (!this.matchId) {
      return;
    }
    this.logWagerDebug("set-local-state", {
      targetMatchId: this.matchId,
      state: summarizeWagerState(state),
    });
    if (this.owner) {
      this.wagers ??= {};
      if (state) this.wagers[this.matchId] = state;
      else delete this.wagers[this.matchId];
    }
    this.dependencies.wagerStore.setWagerState(this.matchId, state);
  }

  private async delay(ms: number): Promise<void> {
    await new Promise<void>((resolve) =>
      this.dependencies.setTimer(resolve, ms),
    );
  }

  private async callWagerApiWithRetry<T extends WagerApiResponse>(
    label: string,
    call: () => Promise<T>,
    maxAttempts = 3,
  ): Promise<T> {
    return retryWagerApi(call, {
      delay: (milliseconds) => this.delay(milliseconds),
      maxAttempts,
      onRetry: (attempt, error) =>
        this.dependencies.log(`${label}:retry`, { attempt, error }),
    });
  }

  private async runWagerMutation<T>(
    action: (tokenProvider: AuthTokenProvider) => Promise<T>,
    kind: "send" | "accept" | "cancel" | "decline",
  ): Promise<T | { ok: false }> {
    const requiresSnapshot = kind === "send" || kind === "accept";
    const requestedContext = this.activeContext;
    if (requestedContext && this.wagers?.[requestedContext.matchId]?.blocked)
      return { ok: false };
    await this.dependencies.ensureAuthenticated();
    if (requestedContext !== this.activeContext) return { ok: false };
    const context = this.dependencies.requireWritableContext(
      undefined,
      "wager-mutation",
    );
    const poller = this.inventory.poller;
    if (
      !context ||
      !poller ||
      this.inviteWagersSnapshot?.inviteId !== context.inviteId ||
      this.wagerSnapshotNeedsReconciliation ||
      this.wagers?.[context.matchId]?.blocked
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
            this.wagerSnapshotNeedsReconciliation ||
            (requiresSnapshot && this.inventory.needsInventory)
          )
            return { ok: false as const };
          const finish = this.beginWagerSnapshotMutation(context);
          try {
            const write = action(tokenProvider);
            if (kind === "decline") return await write;
            return await this.inventory.mutation(
              context.actorUid,
              write,
              isCurrent,
            );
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
    const mutation = {};
    this.pendingWagerMutations.add(mutation);
    this.wagerSnapshotGeneration += 1;
    this.wagerSnapshotNeedsReconciliation = true;
    this.updateWagerStateForCurrentMatch();
    return () => {
      if (!this.pendingWagerMutations.delete(mutation)) return;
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

  private createWagerContextGuard(
    context: MatchRuntimeContext | null,
  ): () => boolean {
    if (!context) return () => false;
    const matchGuard = this.dependencies.createMatchContextGuard(
      context.inviteId,
      context.matchId,
    );
    return () =>
      matchGuard() &&
      this.dependencies.auth.currentUser?.uid === context.loginUid &&
      this.dependencies.getSameProfilePlayerUid() === context.actorUid;
  }

  private previewLegacySettlement(
    { actorUid, matchId }: WritableMatchRuntimeContext,
    opponentId: string,
    isWin?: boolean,
  ) {
    if (
      this.dependencies.serverSettlesMatches ||
      typeof isWin !== "boolean" ||
      (this.wagerViewMatchId && this.wagerViewMatchId !== matchId)
    )
      return;
    const { wagerStore } = this.dependencies;
    const state = wagerStore.getWagerState();
    if (
      !state ||
      state.blocked ||
      state.state === "settling" ||
      state.state === "settled" ||
      state.resolved
    )
      return;
    const { agreed } = state;
    if (!agreed?.material || !agreed.count) return;
    const preview: MatchWagerState = {
      ...state,
      resolved: {
        winnerId: isWin ? actorUid : opponentId,
        loserId: isWin ? opponentId : actorUid,
        material: agreed.material,
        count: agreed.count,
        total: agreed.count * 2,
        resolvedAt: this.dependencies.now(),
        optimistic: true,
      },
    };
    delete preview.proposals;
    wagerStore.setWagerState(matchId, preview);
    return (voided = false) => {
      if (wagerStore.getWagerState() === preview)
        wagerStore.setWagerState(matchId, voided ? null : state);
    };
  }

  public async resolveWagerOutcome(
    isWin?: boolean,
  ): Promise<WagerOutcomeResolveResponse | { ok: false }> {
    const writableContext = this.dependencies.requireWritableContext(
      undefined,
      "wagerOutcomeResolve",
    );
    if (!writableContext) return { ok: false };
    if (this.wagers?.[writableContext.matchId]?.blocked)
      return { ok: false, reason: "manual-review-required" };
    const opponentId = this.dependencies.getOpponentId(
      writableContext.actorUid,
    );
    if (!opponentId) return { ok: false };
    const { inviteId, matchId, loginUid } = writableContext;
    const isCurrentSession = this.dependencies.createSessionGuard();
    const profileIdAtRequest = this.dependencies.getProfileId();
    const sameOwner = this.inventory.guard();
    const isCurrentProfile = () =>
      sameOwner() && this.dependencies.auth.currentUser?.uid === loginUid;
    const isCurrentInvite = () =>
      isCurrentSession() &&
      isCurrentProfile() &&
      this.activeContext?.inviteId === inviteId;
    const matchGuard = this.createWagerContextGuard(writableContext);
    let finishSnapshotMutation = () => {};
    let restorePreview: ((voided?: boolean) => void) | undefined;
    try {
      await this.dependencies.ensureAuthenticated();
      if (!isCurrentProfile()) return { ok: false };
      if (isCurrentInvite()) {
        finishSnapshotMutation =
          this.beginWagerSnapshotMutation(writableContext);
      }
      const tokenProvider =
        this.dependencies.getUserBoundAuthTokenProvider(loginUid);
      await this.dependencies.flushPendingMoves(writableContext, {
        requireCurrentContext: false,
      });
      tokenProvider.assertCurrentUser();
      if (matchGuard())
        restorePreview = this.previewLegacySettlement(
          writableContext,
          opponentId,
          isWin,
        );
      this.dependencies.log("wager:resolve:start", {
        inviteId,
        matchId,
        opponentId,
      });
      const { mining } = this.dependencies;
      const ifRevision = mining.getRevision();
      const responseData = await this.callWagerApiWithRetry(
        "wager:resolve",
        () =>
          this.dependencies.api.resolveWagerOutcomeViaApi(
            {
              inviteId,
              matchId,
            },
            tokenProvider,
          ),
      );
      this.dependencies.log("wager:resolve:done", responseData);
      if (restorePreview && matchGuard()) {
        if (!responseData.ok) restorePreview();
        else if ("reason" in responseData && responseData.reason === "no-wager")
          restorePreview(true);
      }
      if (responseData.ok && isCurrentProfile()) {
        if (this.inventory.poller && this.dependencies.readSettlementProfile)
          this.inventory.invalidate();
        else if (!isCurrentInvite()) this.inventory.restart();
        else if (
          responseData.mining &&
          (mining.getPendingMine(profileIdAtRequest) ||
            !mining.setFromServer(responseData.mining, { ifRevision }))
        )
          this.inventory.invalidate();
      }
      return responseData;
    } catch (error) {
      if (!isCurrentProfile()) return { ok: false };
      if (matchGuard()) restorePreview?.();
      if (isWagerClientUpdateRequired(error)) {
        this.dependencies.onReloadRequired();
      }
      this.dependencies.logError("Error resolving wager outcome:", error);
      throw error;
    } finally {
      finishSnapshotMutation();
      if (isCurrentProfile()) this.inventory.poller?.refresh();
    }
  }

  private applyOptimisticWagerChange(
    current: MatchWagerState | null,
    next: MatchWagerState,
    isPending: (latest: MatchWagerState | null) => boolean,
    reservation?: {
      frozen: PlayerMiningMaterials;
      deltas: Partial<PlayerMiningMaterials>;
    },
  ): () => void {
    const previous = this.cloneWagerState(current);
    this.setLocalWagerState(next);
    if (reservation) {
      this.dependencies.materialStore.applyFrozenMaterialsDelta(
        reservation.deltas,
      );
    }
    return () => {
      const latest = this.dependencies.wagerStore.getWagerState();
      if (latest?.resolved || !isPending(latest)) return;
      this.setLocalWagerState(previous);
      if (reservation) {
        this.dependencies.materialStore.setFrozenMaterials(reservation.frozen);
      }
    };
  }

  public async sendWagerProposal(
    material: MiningMaterialName,
    count: number,
  ): Promise<WagerProposalSendResponse | { ok: false }> {
    return this.runWagerMutation(
      (tokenProvider) =>
        this.performSendWagerProposal(material, count, tokenProvider),
      "send",
    );
  }

  private async performSendWagerProposal(
    material: MiningMaterialName,
    count: number,
    tokenProvider: AuthTokenProvider,
  ): Promise<WagerProposalSendResponse | { ok: false }> {
    let rollback: (() => void) | undefined;
    let sessionGuard: (() => boolean) | null = null;
    try {
      const writableContext = this.dependencies.requireWritableContext(
        undefined,
        "sendWagerProposal",
      );
      if (!writableContext) {
        return { ok: false };
      }
      const inviteId = writableContext.inviteId;
      const matchId = writableContext.matchId;
      const playerUid = writableContext.actorUid;
      if (!playerUid) {
        this.dependencies.log("wager:send:skipped", { inviteId, matchId });
        return { ok: false };
      }
      sessionGuard = this.createWagerContextGuard(writableContext);
      let optimisticCount = 0;
      const pendingProposal = (state: MatchWagerState | null) => {
        const proposal = state?.proposals?.[playerUid];
        return !state?.agreed &&
          !state?.resolved &&
          proposal?.material === material &&
          proposal.count === optimisticCount
          ? proposal
          : undefined;
      };
      const currentState = this.dependencies.wagerStore.getWagerState();
      if (!currentState?.agreed && !currentState?.resolved) {
        const totalMaterials = this.dependencies.mining.getSnapshot().materials;
        const frozenMaterials =
          this.dependencies.materialStore.getFrozenMaterials();
        const available =
          this.dependencies.materialStore.computeAvailableMaterials(
            totalMaterials,
            frozenMaterials,
          );
        const availableCount = available[material] ?? 0;
        optimisticCount = Math.max(
          0,
          Math.min(Math.round(count), availableCount),
        );
        if (optimisticCount > 0) {
          const proposals = { ...(currentState?.proposals ?? {}) };
          proposals[playerUid] = {
            material,
            count: optimisticCount,
            createdAt: this.dependencies.now(),
          };
          const proposedBy = { ...(currentState?.proposedBy ?? {}) };
          proposedBy[playerUid] = true;
          const nextState: MatchWagerState = {
            ...(currentState ?? {}),
            proposals,
            proposedBy,
          };
          rollback = this.applyOptimisticWagerChange(
            currentState,
            nextState,
            (latest) => !!pendingProposal(latest),
            {
              frozen: frozenMaterials,
              deltas: { [material]: optimisticCount },
            },
          );
        }
      }
      this.dependencies.log("wager:send:start", {
        inviteId,
        matchId,
        material,
        count,
      });
      const data = await this.callWagerApiWithRetry("wager:send", () =>
        this.dependencies.api.sendWagerProposalViaApi(
          { inviteId, matchId, material, count },
          tokenProvider,
        ),
      );
      if (!sessionGuard()) {
        return { ok: false };
      }
      this.dependencies.log("wager:send:done", data);
      if (rollback) {
        if (data && data.ok === false) {
          rollback();
        } else if (data && data.agreed) {
          const agreed: WagerAgreement = data.agreed;
          const latestState = this.dependencies.wagerStore.getWagerState();
          if (!latestState?.resolved) {
            const nextState: MatchWagerState = {
              ...(latestState ?? {}),
              agreed,
            };
            delete nextState.proposals;
            this.setLocalWagerState(nextState);
            const delta = agreed.count - optimisticCount;
            if (delta !== 0) {
              this.dependencies.materialStore.applyFrozenMaterialsDelta({
                [material]: delta,
              });
            }
          }
        } else if (data && typeof data.count === "number") {
          const serverCount = Math.max(0, Math.round(data.count));
          if (serverCount !== optimisticCount) {
            const latestState = this.dependencies.wagerStore.getWagerState();
            const proposal = pendingProposal(latestState);
            if (proposal) {
              const proposals = { ...(latestState?.proposals ?? {}) };
              proposals[playerUid] = { ...proposal, count: serverCount };
              const nextState: MatchWagerState = {
                ...(latestState ?? {}),
                proposals,
              };
              this.setLocalWagerState(nextState);
              const delta = serverCount - optimisticCount;
              if (delta !== 0) {
                this.dependencies.materialStore.applyFrozenMaterialsDelta({
                  [material]: delta,
                });
              }
            }
          }
        }
      }
      return data;
    } catch (error) {
      this.dependencies.logError("wager:send:error", error);
      if (sessionGuard && !sessionGuard()) {
        return { ok: false };
      }
      rollback?.();
      throw error;
    }
  }

  public async cancelWagerProposal(): Promise<
    WagerProposalRemovalResponse | { ok: false }
  > {
    return this.runWagerMutation(
      (tokenProvider) =>
        this.performRemoveWagerProposal("cancel", tokenProvider),
      "cancel",
    );
  }

  public async declineWagerProposal(): Promise<
    WagerProposalRemovalResponse | { ok: false }
  > {
    return this.runWagerMutation(
      (tokenProvider) =>
        this.performRemoveWagerProposal("decline", tokenProvider),
      "decline",
    );
  }

  private async performRemoveWagerProposal(
    action: "cancel" | "decline",
    tokenProvider: AuthTokenProvider,
  ): Promise<WagerProposalRemovalResponse | { ok: false }> {
    const label = `wager:${action}`;
    let rollback: (() => void) | undefined;
    let sessionGuard: (() => boolean) | null = null;
    try {
      const writableContext = this.dependencies.requireWritableContext(
        undefined,
        `${action}WagerProposal`,
      );
      if (!writableContext) return { ok: false };
      const { inviteId, matchId, actorUid } = writableContext;
      if (!actorUid) {
        this.dependencies.log(`${label}:skipped`, { inviteId, matchId });
        return { ok: false };
      }
      sessionGuard = this.createWagerContextGuard(writableContext);
      const ownerUid =
        action === "cancel"
          ? actorUid
          : this.dependencies.getOpponentId(actorUid);
      const currentState = this.dependencies.wagerStore.getWagerState();
      const proposal = ownerUid && currentState?.proposals?.[ownerUid];
      if (proposal && !currentState.agreed && !currentState.resolved) {
        const proposals = { ...currentState.proposals };
        delete proposals[ownerUid];
        const nextState: MatchWagerState = { ...currentState, proposals };
        if (Object.keys(proposals).length === 0) delete nextState.proposals;
        rollback = this.applyOptimisticWagerChange(
          currentState,
          nextState,
          (latest) => !latest?.agreed && !latest?.proposals?.[ownerUid],
          action === "cancel"
            ? {
                frozen: this.dependencies.materialStore.getFrozenMaterials(),
                deltas: { [proposal.material]: -proposal.count },
              }
            : undefined,
        );
      }
      this.dependencies.log(`${label}:start`, { inviteId, matchId });
      const data = await this.callWagerApiWithRetry(label, () =>
        action === "cancel"
          ? this.dependencies.api.cancelWagerProposalViaApi(
              { inviteId, matchId },
              tokenProvider,
            )
          : this.dependencies.api.declineWagerProposalViaApi(
              { inviteId, matchId },
              tokenProvider,
            ),
      );
      if (!sessionGuard()) return { ok: false };
      this.dependencies.log(`${label}:done`, data);
      if (data.ok === false) rollback?.();
      return data;
    } catch (error) {
      this.dependencies.logError(`${label}:error`, error);
      if (sessionGuard && !sessionGuard()) return { ok: false };
      rollback?.();
      throw error;
    }
  }

  public async acceptWagerProposal(): Promise<
    WagerProposalAcceptResponse | { ok: false }
  > {
    return this.runWagerMutation(
      (tokenProvider) => this.performAcceptWagerProposal(tokenProvider),
      "accept",
    );
  }

  private async performAcceptWagerProposal(
    tokenProvider: AuthTokenProvider,
  ): Promise<WagerProposalAcceptResponse | { ok: false }> {
    let rollback: (() => void) | undefined;
    let sessionGuard: (() => boolean) | null = null;
    try {
      const writableContext = this.dependencies.requireWritableContext(
        undefined,
        "acceptWagerProposal",
      );
      if (!writableContext) {
        return { ok: false };
      }
      const inviteId = writableContext.inviteId;
      const matchId = writableContext.matchId;
      if (!writableContext.actorUid) {
        this.dependencies.log("wager:accept:skipped", { inviteId, matchId });
        return { ok: false };
      }
      sessionGuard = this.createWagerContextGuard(writableContext);
      const playerUid = writableContext.actorUid;
      const opponentUid = this.dependencies.getOpponentId(playerUid);
      let optimisticAgreement: WagerAgreement | undefined;
      const currentState = this.dependencies.wagerStore.getWagerState();
      const proposals = currentState?.proposals ?? null;
      const opponentProposal =
        opponentUid && proposals ? proposals[opponentUid] : null;
      const ownProposal = playerUid && proposals ? proposals[playerUid] : null;
      if (
        opponentProposal &&
        !currentState?.agreed &&
        !currentState?.resolved
      ) {
        const totalMaterials = this.dependencies.mining.getSnapshot().materials;
        const frozenMaterials =
          this.dependencies.materialStore.getFrozenMaterials();
        const available =
          this.dependencies.materialStore.computeAvailableMaterials(
            totalMaterials,
            frozenMaterials,
          );
        const opponentCount = Math.max(0, Math.round(opponentProposal.count));
        const extraAvailable =
          ownProposal && ownProposal.material === opponentProposal.material
            ? Math.max(0, Math.round(ownProposal.count))
            : 0;
        const acceptedCount = Math.min(
          opponentCount,
          (available[opponentProposal.material] ?? 0) + extraAvailable,
        );
        if (acceptedCount > 0) {
          const agreement: WagerAgreement = {
            material: opponentProposal.material,
            count: acceptedCount,
            total: acceptedCount * 2,
            proposerId: opponentUid,
            accepterId: playerUid,
            acceptedAt: this.dependencies.now(),
          };
          const nextState: MatchWagerState = {
            ...(currentState ?? {}),
            agreed: agreement,
          };
          delete nextState.proposals;
          const deltas: Partial<PlayerMiningMaterials> = {};
          if (ownProposal) {
            const ownCount = Math.max(0, Math.round(ownProposal.count));
            if (ownCount > 0) {
              deltas[ownProposal.material] =
                (deltas[ownProposal.material] ?? 0) - ownCount;
            }
          }
          deltas[opponentProposal.material] =
            (deltas[opponentProposal.material] ?? 0) + acceptedCount;
          rollback = this.applyOptimisticWagerChange(
            currentState,
            nextState,
            (latest) => {
              const agreed = latest?.agreed;
              return (
                agreed?.material === agreement.material &&
                agreed.count === agreement.count &&
                agreed.proposerId === agreement.proposerId &&
                agreed.accepterId === agreement.accepterId
              );
            },
            { frozen: frozenMaterials, deltas },
          );
          optimisticAgreement = agreement;
        }
      }
      this.dependencies.log("wager:accept:start", { inviteId, matchId });
      const data = await this.callWagerApiWithRetry("wager:accept", () =>
        this.dependencies.api.acceptWagerProposalViaApi(
          { inviteId, matchId },
          tokenProvider,
        ),
      );
      if (!sessionGuard()) {
        return { ok: false };
      }
      this.dependencies.log("wager:accept:done", data);
      if (rollback && optimisticAgreement) {
        if (data && data.ok === false) {
          rollback();
        } else if (data && typeof data.count === "number") {
          const serverCount = Math.max(0, Math.round(data.count));
          if (serverCount !== optimisticAgreement.count) {
            const latestState = this.dependencies.wagerStore.getWagerState();
            const agreed = latestState?.agreed;
            if (
              agreed &&
              !latestState?.resolved &&
              agreed.material === optimisticAgreement.material &&
              agreed.proposerId === optimisticAgreement.proposerId &&
              agreed.accepterId === optimisticAgreement.accepterId
            ) {
              const nextAgreed = {
                ...agreed,
                count: serverCount,
                total: serverCount * 2,
              };
              const nextState: MatchWagerState = {
                ...(latestState ?? {}),
                agreed: nextAgreed,
              };
              this.setLocalWagerState(nextState);
              const delta = serverCount - optimisticAgreement.count;
              if (delta !== 0) {
                this.dependencies.materialStore.applyFrozenMaterialsDelta({
                  [optimisticAgreement.material]: delta,
                });
              }
            }
          }
        }
      }
      return data;
    } catch (error) {
      this.dependencies.logError("wager:accept:error", error);
      if (sessionGuard && !sessionGuard()) {
        return { ok: false };
      }
      rollback?.();
      throw error;
    }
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
    const wagers = this.wagers;
    const matchWagerState =
      wagers && wagers[targetMatchId] ? wagers[targetMatchId] : null;
    this.logWagerDebug("publish-state", {
      targetMatchId,
      availableMatchIds: wagers ? Object.keys(wagers) : [],
      state: summarizeWagerState(matchWagerState),
    });
    this.dependencies.wagerStore.syncCurrentWagerMatchState(
      targetMatchId,
      matchWagerState,
      this.inviteWagersSnapshot?.inviteId === this.inviteId &&
        !this.wagerSnapshotNeedsReconciliation,
    );
  }

  public trackMatchEnd(
    context: WritableMatchRuntimeContext,
    write?: Promise<unknown>,
  ) {
    return this.inventory.end(
      context,
      this.hasConfirmedSnapshot() ? this.inviteWagersSnapshot : null,
      this.wagerSnapshotRevisionFloor,
      write,
    );
  }

  public cancelProvisionalEnd(context: WritableMatchRuntimeContext) {
    this.inventory.cancel(context);
  }

  public observeWagers(
    context: MatchRuntimeContext | null = this.activeContext,
  ): void {
    if (!context) return;
    if (this.inviteWagersSubscription?.contextId === context.contextId) return;
    this.cleanupWagerObserver();
    this.inventory.resume();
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
        this.inventory.wagerRetryDelayMs(context.loginUid),
      readWagers: (signal) =>
        this.inventory.readWagers(context.loginUid, context.inviteId, signal),
      captureGeneration: () => this.wagerSnapshotGeneration,
      needsHttpRefresh: () => this.wagerSnapshotNeedsReconciliation,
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
          this.pendingWagerMutations.size > 0 ||
          delivery.requestGeneration !== this.wagerSnapshotGeneration ||
          snapshot.revision < this.wagerSnapshotRevisionFloor ||
          (this.wagerSnapshotNeedsReconciliation && delivery.source !== "http")
        ) {
          return;
        }
        if (
          !this.wagerSnapshotNeedsReconciliation &&
          snapshot.revision === this.inviteWagersSnapshot?.revision
        ) {
          this.inventory.resume();
          return;
        }
        const previous = this.inviteWagersSnapshot;
        this.inviteWagersSnapshot = snapshot;
        this.wagerSnapshotNeedsReconciliation = false;
        this.wagers = { ...snapshot.wagers };
        this.inventory.observe(context, previous, snapshot);
        this.logWagerDebug("observe-wagers:update", {
          availableMatchIds: Object.keys(snapshot.wagers),
          revision: snapshot.revision,
        });
        this.updateWagerStateForCurrentMatch();
        this.dependencies.onInitialWagers();
        this.inventory.poller?.refresh();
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
    this.inventory.attach(uid);
  }
}
