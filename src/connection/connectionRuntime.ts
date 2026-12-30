import { withLatestRatings } from "../utils/playerRatings";
import {
  classifyGameReadFailure,
  createMatchAdmission,
  type AdmittedMatch,
} from "./matchAdmission";
import { MoveJournals, flushMoves, samePlayers } from "./moveJournals";
import type { PendingSurrender } from "./liveMatchCommands";
import { LiveMatchSession, type LiveMatchSeed } from "./liveMatchSession";
import { LiveMatchRound } from "./liveMatchRound";
import { InviteMetadataState } from "./inviteMetadataState";
import type {
  CardBackgroundId,
  MonSelectionKind,
  StickerSlot,
  CardSubtitleId,
  ProfileCounter,
  SelectedMons,
  StickerMap,
} from "@mons/shared/appearance";
import type { Aura } from "@mons/shared/appearance";
import type { SessionUser } from "../session/sessionAuth";
import { invalidateInitialIdentity } from "../services/initialIdentityBootstrap";
import type {
  Invite,
  Reaction,
  PlayerProfile,
  PlayerMiningMaterials,
  MiningMaterialName,
  RematchSeriesDescriptor,
  HistoricalMatchPair,
  NavigationGameItem,
  NavigationItem,
  EventRecord,
  EventPrizeId,
  EventPrizeSelections,
  EventPrizeWithdrawalResponse,
  ProfileEventPrizes,
  RemoveWaitingNavigationGameResult,
} from "./connectionModels";
import { withAutomatchOperationLock } from "./automatchOperationLock";
import {
  moveDeliveryStorageKey,
  type MoveDeliveryStorage,
} from "./moveDelivery";
import {
  isUnconditionalRematchEnd,
  RematchEndDelivery,
  rematchEndDeliveryStorageKey,
  REMATCH_END_STORAGE_PREFIX,
  type PendingRematchEnd,
} from "./rematchEndDelivery";
import { setFrozenMaterials } from "../services/wagerMaterialsService";
import { mineRockViaApi } from "../services/miningApi";
import { withdrawEventPrizeViaApi } from "../services/eventPrizeApi";
import {
  editUsernameViaApi,
  getProfileByIdViaApi,
  readLeaderboardViaApi,
  resolveProfileIdsViaApi,
  updateProfileCustomizationViaApi,
} from "../services/profileApi";
import {
  cancelAutomatchViaApi,
  createEventViaApi,
  disqualifyEventMatchWinnersViaApi,
  joinEventViaApi,
  leaveEventViaApi,
  removeEventParticipantViaApi,
  removeNavigationGameViaApi,
  readEventSnapshotViaApi,
  readProfileEventPrizesViaApi,
  readNavigationGamesViaApi,
  startAutomatchViaApi,
  GameplayApiError,
  syncEventStateViaApi,
  toggleEventPrizeSelectionViaApi,
  postponeEventStartViaApi,
  readHistoricalMatchPairViaApi,
  readMatchScoresViaApi,
} from "../services/gameplayApi";
import { takeInitialEventBootstrap } from "../services/initialEventBootstrap";
import { resetNftCache } from "../services/nftCache";
import { resetPlayerMetadataCaches } from "../utils/playerMetadataCache";
import { resetLeaderboardCache } from "../ui/leaderboardCache";
import type { RouteState } from "../navigation/routeState";
import type { MineRockResponse } from "@mons/shared/mining";
import {
  getApprovedRematchIndices,
  getLatestApprovedRematchIndex,
  getNextRematchProposalIndex,
  isPendingRematchForActor,
  parseInviteMatchIndex,
  rematchSeriesEnded,
  selectInviteMatch,
} from "@mons/shared/rematches";
import {
  getNavigationSortBucket,
  type NavigationGamesCursor,
  type StartAutomatchResponse,
  type CancelAutomatchResponse,
} from "@mons/shared/navigation";
import { isAutoInviteId } from "@mons/shared/ids";
import {
  type EventCreateOptions,
  type EventCreateDateTimePayload,
  type LeaveEventResponse,
  type EventScheduleTimezone as SharedEventScheduleTimezone,
} from "@mons/shared/events";
import { createAuthPresentation, type AuthMethodKey } from "@mons/shared/auth";
import type {
  XConsentSource,
  XRedirectStartResponse,
} from "@mons/shared/x-redirect";
import type {
  AuthVerificationResponse,
  AuthIntentResponse,
  LinkedAuthMethodsResponse,
} from "@mons/shared/auth";
import {
  type ClaimMatchVictoryByTimerResponse,
  type StartMatchTimerResponse,
} from "@mons/shared/timers";
import {
  isReadablePlayerProfile,
  type LeaderboardReadType,
} from "@mons/shared/profiles";
import type { UsernameEditResponse } from "@mons/shared/usernames";
import type {
  WagerProposalAcceptResponse,
  WagerProposalRemovalResponse,
  WagerProposalSendResponse,
} from "@mons/shared/wagers";
import {
  beginAuthIntentViaApi,
  beginXRedirectAuthViaApi,
  bindAuthSessionResult,
  completeXRedirectAuthViaApi,
  createUserBoundAuthTokenProvider,
  getLinkedAuthMethodsViaApi,
  syncProfileViaApi,
  unlinkAuthMethodViaApi,
  verifyAppleTokenViaApi,
  verifyEthereumAddressViaApi,
  verifySolanaAddressViaApi,
  type AuthSessionBoundResult,
  type AuthTokenProvider,
} from "../services/authApi";
import { isCompletedMatchPair } from "./matchCompletion";
import { reconcileRound } from "./roundReconciliation";
import { seedAutomatchGameBootstrap } from "../services/initialGameBootstrap";
import type { InviteMetadataSnapshot } from "@mons/shared/invite-metadata";
import type { MatchPresentation } from "@mons/shared/match-presentation";
import { startNavigationGamesPolling } from "./navigationGamesPoller";
import { EventClient, type EventSyncResponse } from "./eventClient";
import {
  EventUpdatesChannel,
  createEventUpdatesSocketProtocols,
} from "./eventUpdatesChannel";
import { WagerClient, type WagerOwner } from "./wagerClient";
import { ProfileClient } from "./profileClient";
import { AutomatchClient } from "./automatchClient";
import type {
  MatchRuntimeContext,
  WritableMatchRuntimeContext,
} from "./matchRuntimeContext";
import { showNotificationBanner } from "../ui/identity/profileUiPort";
import { createPollingAuthTokenProvider } from "./pollingAuthTokenProvider";
import type { ConnectionServices } from "./browserConnectionServices";

const NAVIGATION_GAMES_POLL_INTERVAL_MS = 5_000;
const NAVIGATION_GAMES_MAX_CONSECUTIVE_FAILURES = 3;

export type EventScheduleTimezone = SharedEventScheduleTimezone;
export type { EventCreateDateTimePayload } from "@mons/shared/events";

export type NavigationGamesPageCursor = NavigationGamesCursor | null;

interface NavigationGamesPageResult {
  items: NavigationItem[];
  nextCursor: NavigationGamesPageCursor;
  hasMore: boolean;
}

type InviteRecovery = {
  inviteId: string;
  user: SessionUser | null;
};

export class Connection {
  private readonly services: ConnectionServices;
  private readonly auth: ConnectionServices["sessionAuth"];
  private readonly eventClient: EventClient;
  private readonly wagerClient: WagerClient;
  private readonly profileClient: ProfileClient;
  private readonly automatchClient: AutomatchClient;

  private live: LiveMatchSession | null = null;

  private get activeContext() {
    return this.live?.context ?? null;
  }

  private get latestInvite() {
    return this.live?.invite ?? null;
  }

  private get myMatch() {
    return this.live?.board.own ?? null;
  }

  private get inviteId() {
    return this.activeContext?.inviteId ?? null;
  }

  private admission: Pick<
    ReturnType<typeof createMatchAdmission>,
    "uid" | "inviteId" | "reading" | "active" | "cancel"
  > | null = null;
  private matchPresentations = new Map<string, MatchPresentation>();

  private sameProfilePlayerUid: string | null = null;
  private sameProfileHydrationRequest: {
    uid: string;
    sessionEpoch: number;
    refreshRequested: boolean;
    done: Promise<void>;
  } | null = null;

  private nextContextId = 1;

  private newInviteId = "";
  private didCreateNewGameInvite = false;
  private currentUid: string | null = "";
  private sessionEpoch = 0;
  private inviteRecovery: InviteRecovery | null = null;
  private authUnsubscribers = new Set<() => void>();
  private navigationGamesRefreshListeners = new Set<() => void>();
  private pendingInviteCreation: {
    inviteId: string;
    promise: Promise<boolean>;
  } | null = null;
  private readonly rematchEndDeliveries = new Map<string, RematchEndDelivery>();
  private readonly journals: MoveJournals;
  private readonly pendingSurrenders = new Map<string, PendingSurrender>();
  private pruningScheduled = false;

  private schedulePruning = () => {
    if (this.pruningScheduled) return;
    this.pruningScheduled = true;
    queueMicrotask(this.flushPruning);
  };

  private flushPruning = () => {
    if (!this.pruningScheduled) return;
    this.pruningScheduled = false;
    if (this.admission) return;
    const active = this.activeContext;
    const retained = new Set(this.pendingSurrenders.keys());
    if (active?.actorUid)
      retained.add(
        moveDeliveryStorageKey({ ...active, playerId: active.actorUid }),
      );
    for (const [key, delivery] of this.rematchEndDeliveries) {
      const { retained: pending, scope } = delivery;
      const storageSettled = delivery.clearSettledStorage();
      if (pending)
        retained.add(
          moveDeliveryStorageKey({ ...pending, playerId: pending.actorUid }),
        );
      else if (
        storageSettled &&
        (active?.loginUid !== scope.loginUid ||
          active.inviteId !== scope.inviteId)
      )
        this.rematchEndDeliveries.delete(key);
    }
    this.journals.prune(retained);
  };

  private logContextEvent(
    event: string,
    payload: Record<string, unknown> = {},
  ): void {
    if (import.meta.env?.PROD) {
      return;
    }
    this.services.console.log(event, payload);
  }

  private cancelAdmission() {
    this.live?.cancelRecovery();
    const previous = this.admission;
    this.admission = null;
    previous?.cancel();
    if (previous) this.schedulePruning();
  }

  private isContextActive(contextId: number, epoch: number): boolean {
    if (!this.isSessionEpochActive(epoch)) {
      return false;
    }
    const activeContext = this.activeContext;
    const isActive =
      !!activeContext &&
      activeContext.contextId === contextId &&
      activeContext.sessionEpoch === epoch;
    if (!isActive && import.meta.env?.DEV) {
      this.logContextEvent("ctx.callback.stale_dropped", {
        reason: "context-mismatch",
        expectedContextId: contextId,
        currentContextId: activeContext?.contextId ?? null,
        expectedEpoch: epoch,
        currentEpoch: this.sessionEpoch,
      });
    }
    return isActive;
  }

  private buildRuntimeContext({
    inviteId,
    matchId,
    loginUid,
    actorUid,
    role,
  }: Pick<
    MatchRuntimeContext,
    "inviteId" | "matchId" | "loginUid" | "actorUid" | "role"
  >): MatchRuntimeContext {
    return {
      contextId: this.nextContextId++,
      sessionEpoch: this.sessionEpoch,
      inviteId,
      matchId,
      loginUid,
      actorUid,
      role,
      canWrite: actorUid !== null && role !== "watch",
      createdAtMs: Date.now(),
    };
  }

  private addSocketWakeListener = (listener: () => void): (() => void) => {
    if (typeof this.services.window === "undefined") return () => {};
    this.services.window.addEventListener("online", listener);
    this.services.window.addEventListener("offline", listener);
    this.services.window.addEventListener("pageshow", listener);
    this.services.document.addEventListener("visibilitychange", listener);
    return () => {
      this.services.window.removeEventListener("online", listener);
      this.services.window.removeEventListener("offline", listener);
      this.services.window.removeEventListener("pageshow", listener);
      this.services.document.removeEventListener("visibilitychange", listener);
    };
  };

  private activateContext(
    context: MatchRuntimeContext,
    seed: LiveMatchSeed,
    reason: string,
    reuseInitialIdentity = false,
    round?: LiveMatchRound,
  ): LiveMatchSession {
    const { inviteId, matchId, loginUid, actorUid, contextId, sessionEpoch } =
      context;
    this.disposeLiveMatch(`switch:${reason}`);
    const scope = actorUid
      ? { inviteId, matchId, loginUid, playerId: actorUid }
      : null;
    const live = new LiveMatchSession(
      seed,
      {
        context,
        services: this.services,
        wagers: this.wagerClient,
        cache: this.matchPresentations,
        isCurrent: () =>
          this.activeContext === context && this.sessionEpoch === sessionEpoch,
        tokenProvider: () => this.getUserBoundAuthTokenProvider(loginUid),
        addWakeListener: this.addSocketWakeListener,
        profile: (uid, active) => this.getPlayerProfileWithRetry(uid, active),
        journals: this.journals,
        pendingSurrenders: this.pendingSurrenders,
        onSurrenderSettled: this.schedulePruning,
        ensureAuthenticated: () => this.ensureAuthenticated(),
        isProfileActor: () => actorUid === this.sameProfilePlayerUid,
        ratingProfile: () =>
          actorUid === this.sameProfilePlayerUid
            ? this.currentVerifiedProfile
            : undefined,
        refreshAfterMatch: () => {
          const eventId = this.getCurrentInviteEventId();
          if (eventId) this.eventClient.refreshAfterMatch(eventId);
          this.notifyNavigationGamesChanged();
        },
        logContextEvent: (event, payload) =>
          this.logContextEvent(event, payload),
        openDelivery: (match) => scope && this.journals.open(scope, match),
        withConfirmedSurrender: (match) =>
          scope ? this.journals.withConfirmedSurrender(scope, match) : match,
        rematchEnd: () => this.getRematchEndDelivery(loginUid, inviteId),
        reconcile: (invite, viewer) => {
          this.reconcileRematchEnd(loginUid, invite);
          this.automatchClient.reconcilePendingRequest(
            loginUid,
            inviteId,
            viewer.automatchOperationId,
          );
        },
        target: () => this.rematchTarget(context),
        seriesEnded: () => !!this.rematchSeriesEndIsIndicated(),
        admission: () => (this.admission?.active() ? this.admission : null),
        cancelAdmission: () => this.cancelAdmission(),
        signIn: () => this.signIn(),
        reconnect: (replacement) => {
          if (!replacement)
            return this.connectToGame(loginUid, inviteId, false);
          this.reconcileSurrenders(loginUid, replacement);
          this.disposeLiveMatch("guest-changed");
          this.rematchEndDeliveries
            .get(rematchEndDeliveryStorageKey({ loginUid, inviteId }))
            ?.reconcilePlayers(replacement);
          this.wagerClient.resetMatch();
          this.startAdmission(
            loginUid,
            inviteId,
            false,
            new InviteMetadataState(replacement),
          );
        },
        onReadError: (error) => {
          const failure = classifyGameReadFailure(error);
          if (failure.kind === "missing")
            this.handleMissingInvite(loginUid, inviteId);
          if (failure.kind === "unavailable")
            this.showAdmissionFailure(inviteId);
        },
      },
      round,
    );
    this.live = live;
    this.wagerClient.bindContext(context);
    this.setSameProfilePlayerUid(
      context.canWrite ? actorUid : null,
      reuseInitialIdentity,
    );
    this.logContextEvent("ctx.activate", {
      reason,
      contextId,
      sessionEpoch,
      inviteId,
      matchId,
      role: context.role,
      actorUid,
      canWrite: context.canWrite,
    });
    return live;
  }

  private disposeLiveMatch(reason: string, verifiedReconnect = false) {
    const previous = this.live;
    if (!previous) return;
    this.live = null;
    this.sameProfileHydrationRequest = null;
    previous.dispose(verifiedReconnect);
    this.schedulePruning();
    this.logContextEvent("ctx.dispose", {
      reason,
      contextId: previous.context.contextId,
    });
  }

  public getActiveContextSnapshot() {
    const context = this.activeContext;
    return context ? ({ ...context } as const) : null;
  }

  private requireWritableContext(
    expectedMatchId?: string | null,
    reason = "write",
  ): WritableMatchRuntimeContext | null {
    return this.requireMatchCommands(reason, expectedMatchId)?.context ?? null;
  }

  private requireMatchCommands(
    reason: string,
    expectedMatchId?: string | null,
  ) {
    const activeContext = this.activeContext;
    const commands = this.live?.commands;
    if (!commands || !activeContext) {
      this.logContextEvent("ctx.write.blocked", {
        reason,
        blockReason: "no-writable-context",
        contextId: activeContext?.contextId ?? null,
        inviteId: activeContext?.inviteId ?? null,
        matchId: activeContext?.matchId ?? null,
      });
      this.live?.recover();
      return null;
    }
    if (expectedMatchId && expectedMatchId !== activeContext.matchId) {
      this.logContextEvent("ctx.write.blocked", {
        reason,
        blockReason: "expected-match-mismatch",
        contextId: activeContext.contextId,
        inviteId: activeContext.inviteId,
        expectedMatchId,
        activeMatchId: activeContext.matchId,
        action: "drop-stale-write",
      });
      return null;
    }
    return commands;
  }

  private bumpSessionEpoch() {
    this.sessionEpoch += 1;
    return this.sessionEpoch;
  }

  private isSessionEpochActive(epoch: number) {
    const isActive = this.sessionEpoch === epoch;
    if (!isActive && import.meta.env?.DEV) {
      this.services.console.log("stale-session-callback", {
        expectedEpoch: epoch,
        currentEpoch: this.sessionEpoch,
      });
    }
    return isActive;
  }

  public beginMatchSessionTeardown() {
    this.inviteRecovery = null;
    this.bumpSessionEpoch();
    this.cancelAdmission();
  }

  public createSessionGuard(): () => boolean {
    const epoch = this.sessionEpoch;
    return () => this.isSessionEpochActive(epoch);
  }

  public createPlayerMetadataGuard(): () => boolean {
    const context = this.activeContext;
    const user = this.auth.currentUser;
    const active = context
      ? () => this.isContextActive(context.contextId, context.sessionEpoch)
      : this.createSessionGuard();
    return () => user === this.auth.currentUser && active();
  }

  private createMatchContextGuard(
    inviteId: string,
    matchId: string,
  ): () => boolean {
    const context = this.activeContext;
    if (
      !context ||
      context.inviteId !== inviteId ||
      context.matchId !== matchId
    )
      return () => false;
    return () =>
      this.activeContext === context &&
      this.isSessionEpochActive(context.sessionEpoch);
  }

  private createWagerClient(): WagerClient {
    return new WagerClient({
      auth: this.auth,
      getActiveContext: () => this.activeContext,
      getWagerFeed: () => this.live?.transport.socket.feed("wagers"),
      getSessionEpoch: () => this.sessionEpoch,
      getSameProfilePlayerUid: () => this.sameProfilePlayerUid,
      getProfileId: () => this.services.storage.getProfileId(""),
      requireWritableContext: (expectedMatchId, reason) =>
        this.live?.board.resultPendingOrApplied
          ? null
          : this.requireWritableContext(expectedMatchId, reason),
      ensureAuthenticated: () => this.ensureAuthenticated(),
      getUserBoundAuthTokenProvider: (uid) =>
        this.getUserBoundAuthTokenProvider(uid),
      createMatchContextGuard: (inviteId, matchId) =>
        this.createMatchContextGuard(inviteId, matchId),
      isContextActive: (contextId, epoch) =>
        this.isContextActive(contextId, epoch),
      isCurrentAuthUser: (uid) => this.isCurrentAuthUser(uid),
      isSessionEpochActive: (epoch) => this.isSessionEpochActive(epoch),
      getOpponentId: (actorUid) => this.getOpponentId(actorUid),
      changeObserverCount: (delta) => {
        if (delta === 1)
          this.services.incrementLifecycleCounter("connectionObservers");
        else this.services.decrementLifecycleCounter("connectionObservers");
      },
      ...this.services.wager,
      mining: this.services.rocksMiningService,
      pendingProfileHydration: () => {
        const pending = this.sameProfileHydrationRequest;
        return pending &&
          pending.uid === this.sameProfilePlayerUid &&
          pending.sessionEpoch === this.sessionEpoch
          ? pending.done
          : undefined;
      },
      readSettlementProfile: (uid, current) =>
        this.getPlayerProfileWithRetry(uid, current),
      onInitialWagers: this.services.didReceiveInitialWagers,
      onReloadRequired: () =>
        showNotificationBanner(
          "Reload to continue wagering",
          "Tap here to reload this page.",
          this.services.storage.getPlayerEmojiId(1),
          () => this.services.window.location.reload(),
        ),
      now: () => Date.now(),
      setTimer: this.services.setTimer,
      clearTimer: this.services.clearTimer,
      createSocket: this.services.createSocket,
      isOnline: () =>
        typeof this.services.navigator === "undefined" ||
        this.services.navigator.onLine,
      isVisible: () =>
        typeof this.services.document === "undefined" ||
        this.services.document.visibilityState !== "hidden",
      addWakeListener: this.addSocketWakeListener,
      addVisibilityListener: (listener) => {
        if (typeof this.services.document === "undefined") return () => {};
        this.services.document.addEventListener("visibilitychange", listener);
        return () =>
          this.services.document.removeEventListener(
            "visibilitychange",
            listener,
          );
      },
      addOnlineListener: (listener) => {
        if (typeof this.services.window === "undefined") return () => {};
        this.services.window.addEventListener("online", listener);
        return () =>
          this.services.window.removeEventListener("online", listener);
      },
      random: Math.random,
      log: (...values) => this.services.console.log(...values),
      logError: (...values) => this.services.console.error(...values),
      debug: import.meta.env?.DEV ?? false,
    });
  }

  public sendWagerProposal(
    material: MiningMaterialName,
    count: number,
  ): Promise<WagerProposalSendResponse | { ok: false }> {
    return this.wagerClient.sendWagerProposal(material, count);
  }

  public cancelWagerProposal(): Promise<
    WagerProposalRemovalResponse | { ok: false }
  > {
    return this.wagerClient.cancelWagerProposal();
  }

  public declineWagerProposal(): Promise<
    WagerProposalRemovalResponse | { ok: false }
  > {
    return this.wagerClient.declineWagerProposal();
  }

  public acceptWagerProposal(): Promise<
    WagerProposalAcceptResponse | { ok: false }
  > {
    return this.wagerClient.acceptWagerProposal();
  }

  public setWagerViewMatchId(matchId: string | null): void {
    this.wagerClient.setWagerViewMatchId(matchId);
  }

  private readonly refreshDeliveries = () => {
    this.journals.refresh();
    this.refreshRematchEndDeliveries();
  };

  private readonly refreshVisibleRematchEnds = () => {
    if (this.services.document.visibilityState === "visible")
      this.refreshRematchEndDeliveries();
  };

  public listenForReconnects() {
    const { window, document } = this.services;
    if (!window) return;
    window.addEventListener("online", this.refreshDeliveries);
    window.addEventListener("pageshow", this.refreshDeliveries);
    document.addEventListener(
      "visibilitychange",
      this.refreshVisibleRematchEnds,
    );
  }

  constructor(services: ConnectionServices) {
    this.services = services;
    this.auth = services.sessionAuth;
    this.journals = new MoveJournals({
      services,
      live: () => this.live,
      onDetachedDrain: this.schedulePruning,
      onRejected: (scope) => {
        const delivery = this.getRematchEndDelivery(
          scope.loginUid,
          scope.inviteId,
        );
        const record = delivery.pending;
        if (
          record?.matchId === scope.matchId &&
          record.actorUid === scope.playerId &&
          isUnconditionalRematchEnd(record)
        )
          delivery.confirm();
      },
      tokenProvider: (uid) => this.getUserBoundAuthTokenProvider(uid),
    });
    this.automatchClient = new AutomatchClient({
      ensureAuthenticated: () => this.ensureAuthenticated(),
      getCurrentUser: () => this.auth.currentUser,
      getUserBoundAuthTokenProvider: (uid) =>
        this.getUserBoundAuthTokenProvider(uid),
      storage: this.services.storage,
      getPlayerPresentation: () => this.getPlayerPresentation(),
      withOperationLock: withAutomatchOperationLock,
      api: { startAutomatchViaApi, cancelAutomatchViaApi },
      seedGameBootstrap: seedAutomatchGameBootstrap,
      notifyNavigationGamesChanged: () => this.notifyNavigationGamesChanged(),
      now: () => Date.now(),
      createOperationId: () => crypto.randomUUID(),
    });
    this.profileClient = new ProfileClient({
      ensureAuthenticated: () => this.ensureAuthenticated(),
      getCurrentUser: () => this.auth.currentUser,
      getVerifiedProfile: () =>
        services.ownProfileStore.confirmedFor(this.auth.currentUser),
      saveProfileEdit: services.saveProfileEdit,
      getAuthApiToken: this.getAuthApiToken,
      getUserBoundAuthTokenProvider: () => this.getUserBoundAuthTokenProvider(),
      getLocalProfileId: () => this.getLocalProfileId(),
      getPlayerRatingSnapshot: (profileId) => {
        const verified = this.currentVerifiedProfile;
        if (!verified || (profileId !== undefined && profileId !== verified.id))
          return null;
        try {
          const saved = this.services.storage.getPlayerRatingSnapshot();
          return saved?.id === verified.id ? saved : null;
        } catch {
          return null;
        }
      },
      getStoredEmojiAura: () =>
        this.currentVerifiedProfile?.aura ??
        this.services.storage.getPlayerEmojiAura("none"),
      invalidateInitialIdentity,
      api: {
        editUsernameViaApi,
        getProfileByIdViaApi,
        getProfileByLoginIdViaApi: services.getProfileByLoginIdViaApi,
        readLeaderboardViaApi,
        resolveProfileIdsViaApi,
        updateProfileCustomizationViaApi,
      },
      wait: async (milliseconds) => {
        await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
      },
    });
    this.wagerClient = this.createWagerClient();
    this.eventClient = new EventClient({
      getCurrentUser: () => this.auth.currentUser,
      onAuthStateChanged: (listener) => this.auth.onAuthStateChanged(listener),
      ensureAuthenticated: () => this.ensureAuthenticated(),
      getUserBoundAuthTokenProvider: () => this.getUserBoundAuthTokenProvider(),
      createPollingAuthTokenProvider: (signal) =>
        this.createPollingAuthTokenProvider(signal),
      getLocalProfileId: () => this.getLocalProfileId(),
      getFallbackLoginUid: () => this.currentUid,
      takeInitialEventBootstrap,
      api: {
        createEventViaApi,
        joinEventViaApi,
        leaveEventViaApi,
        postponeEventStartViaApi,
        removeEventParticipantViaApi,
        disqualifyEventMatchWinnersViaApi,
        syncEventStateViaApi,
        toggleEventPrizeSelectionViaApi,
        readEventSnapshotViaApi,
        readProfileEventPrizesViaApi,
        withdrawEventPrizeViaApi,
      },
      now: () => Date.now(),
      addVisibilityListener: (listener) => {
        if (typeof this.services.document === "undefined")
          return () => undefined;
        this.services.document.addEventListener("visibilitychange", listener);
        return () =>
          this.services.document.removeEventListener(
            "visibilitychange",
            listener,
          );
      },
      clearTimer: this.services.clearTimer,
      isVisible: () =>
        typeof this.services.document === "undefined" ||
        this.services.document.visibilityState !== "hidden",
      setTimer: this.services.setTimer,
      notifyNavigationGamesChanged: () => this.notifyNavigationGamesChanged(),
      subscribeToEventUpdates: (eventId, onUpdate) => {
        const user = this.auth.currentUser;
        if (!user) return () => {};
        const channel = new EventUpdatesChannel({
          eventId,
          createSocket: this.services.createSocket,
          getTokenRemainingMs: (token) => this.auth.getTokenRemainingMs(token),
          getProtocols: async (forceRefresh) => {
            const tokenProvider = this.getUserBoundAuthTokenProvider(user.uid);
            const token = await tokenProvider(forceRefresh);
            tokenProvider.assertCurrentUser();
            return createEventUpdatesSocketProtocols(token);
          },
          isActive: () => this.auth.currentUser === user,
          isOnline: () =>
            typeof this.services.navigator === "undefined" ||
            this.services.navigator.onLine,
          isVisible: () =>
            typeof this.services.document === "undefined" ||
            this.services.document.visibilityState === "visible",
          addWakeListener: this.addSocketWakeListener,
          onUpdate,
          onError: (error) =>
            this.logContextEvent("event.updates.unavailable", {
              eventId,
              error: error instanceof Error ? error.message : String(error),
            }),
          setTimer: this.services.setTimer,
          clearTimer: this.services.clearTimer,
          random: Math.random,
        });
        return () => channel.stop();
      },
    });
  }

  public setupConnection(
    autojoin: boolean,
    routeStateOverride?: RouteState,
  ): void {
    const routeState =
      routeStateOverride ?? this.services.getCurrentRouteState();
    if (routeState.mode !== "invite" || !routeState.inviteId) {
      return;
    }
    this.signInIfNeededAndConnectToGame(
      routeState.inviteId,
      autojoin || routeState.autojoin,
    );
  }

  private buildInviteRouteTarget(
    inviteId: string,
    autojoin: boolean,
  ): RouteState {
    return {
      mode: "invite",
      path: inviteId,
      inviteId,
      snapshotId: null,
      eventId: null,
      autojoin,
    };
  }

  private openInvite(inviteId: string, autojoin: boolean): void {
    this.newInviteId = inviteId;
    void this.transitionToInvite(inviteId, autojoin);
  }

  public connectToInvite(inviteId: string): void {
    this.openInvite(inviteId, isAutoInviteId(inviteId));
  }

  public connectToAutomatch(inviteId: string): void {
    this.openInvite(inviteId, true);
  }

  public didClickInviteButton(completion: (success: boolean) => void): void {
    const routeState = this.services.getCurrentRouteState();
    if (this.didCreateNewGameInvite) {
      this.writeInviteLinkToClipboard();
      completion(true);
    } else {
      if (routeState.mode === "home" || routeState.mode === "event") {
        this.newInviteId = this.services.generateNewInviteId();
        this.writeInviteLinkToClipboard();
        this.createNewMatchInvite(completion);
      } else {
        const routeInviteId = routeState.inviteId ?? routeState.path;
        if (!routeInviteId) {
          completion(false);
          return;
        }
        this.newInviteId = routeInviteId;
        this.writeInviteLinkToClipboard();
        completion(true);
      }
    }
  }

  private writeInviteLinkToClipboard(): void {
    if (typeof this.services.window === "undefined") {
      return;
    }
    const link = this.services.window.location.origin + "/" + this.newInviteId;
    this.writeLinkToClipboard(link, "failed-to-copy-invite-link");
  }

  public writeEventLinkToClipboard(eventId: string, link?: string): void {
    if (typeof this.services.window === "undefined" || !eventId) {
      return;
    }
    this.writeLinkToClipboard(
      link ?? this.services.getCurrentViewUrl(),
      "failed-to-copy-event-link",
    );
  }

  private writeLinkToClipboard(link: string, warningLabel: string): void {
    const clipboard = this.services.navigator.clipboard;
    if (clipboard && typeof clipboard.writeText === "function") {
      void clipboard.writeText(link).catch((error) => {
        const didCopy = this.writeInviteLinkWithLegacyClipboardApi(link);
        if (!didCopy && import.meta.env?.DEV) {
          this.services.console.warn(warningLabel, error);
        }
      });
      return;
    }
    this.writeInviteLinkWithLegacyClipboardApi(link);
  }

  private writeInviteLinkWithLegacyClipboardApi(link: string): boolean {
    if (
      typeof this.services.document === "undefined" ||
      !this.services.document.body
    ) {
      return false;
    }
    const textArea = this.services.document.createElement("textarea");
    textArea.value = link;
    textArea.setAttribute("readonly", "true");
    textArea.style.position = "fixed";
    textArea.style.top = "0";
    textArea.style.left = "-9999px";
    textArea.style.opacity = "0";
    this.services.document.body.appendChild(textArea);
    textArea.focus();
    textArea.select();
    let didCopy: boolean;
    try {
      didCopy = this.services.document.execCommand("copy");
    } catch {
      didCopy = false;
    }
    this.services.document.body.removeChild(textArea);
    return didCopy;
  }

  private async transitionToInvite(
    inviteId: string,
    autojoin = isAutoInviteId(inviteId),
  ): Promise<void> {
    const target = this.buildInviteRouteTarget(inviteId, autojoin);
    await Promise.resolve();
    await this.services.transition(target);
  }

  private trackPendingInviteCreation(
    inviteId: string,
    promise: Promise<boolean>,
  ): void {
    this.pendingInviteCreation = { inviteId, promise };
  }

  public hasPendingInviteCreationFor(inviteId: string): boolean {
    return this.pendingInviteCreation?.inviteId === inviteId;
  }

  private async waitForPendingInviteCreation(
    inviteId: string,
    epoch: number,
  ): Promise<boolean> {
    const pendingInviteCreation = this.pendingInviteCreation;
    if (!pendingInviteCreation || pendingInviteCreation.inviteId !== inviteId) {
      return false;
    }
    const didCreateInvite = await pendingInviteCreation.promise;
    if (!this.isSessionEpochActive(epoch)) {
      return false;
    }
    if (
      this.pendingInviteCreation &&
      this.pendingInviteCreation.inviteId === inviteId &&
      this.pendingInviteCreation.promise === pendingInviteCreation.promise
    ) {
      this.pendingInviteCreation = null;
    }
    return didCreateInvite;
  }

  private createNewMatchInvite(completion: (success: boolean) => void): void {
    const sessionGuard = this.createSessionGuard();
    void this.signIn().then((uid) => {
      if (!uid || !sessionGuard()) {
        this.services.console.log("failed to sign in");
        completion(false);
        return;
      }
      const inviteId = this.newInviteId;
      const createInvitePromise = this.createInvite(uid, inviteId);
      this.trackPendingInviteCreation(inviteId, createInvitePromise);
      this.didCreateNewGameInvite = true;
      completion(true);
      void this.transitionToInvite(inviteId);
    });
  }

  public async seeIfFreshlySignedInProfileIsOneOfThePlayers(): Promise<void> {
    const { mode, inviteId } = this.services.getCurrentRouteState();
    const context = this.activeContext;
    const user = this.auth.currentUser;
    if (
      mode !== "invite" ||
      !inviteId ||
      !user ||
      context?.canWrite ||
      (context && context.inviteId !== inviteId)
    ) {
      return;
    }
    const recovery = { inviteId, user };
    this.inviteRecovery = recovery;
    let participant = false;
    try {
      const tokenProvider = this.getUserBoundAuthTokenProvider();
      const resolution = await this.services.readInviteRoleViaApi(
        { inviteId },
        tokenProvider,
      );
      tokenProvider.assertCurrentUser();
      if (resolution.inviteId !== inviteId) {
        throw new Error("invite-role-response-mismatch");
      }
      participant = resolution.role !== "watch";
    } catch (error) {
      if (this.inviteRecovery !== recovery || this.auth.currentUser !== user)
        return;
      this.services.console.error(
        "Failed to resolve signed-in invite role",
        error,
      );
    }
    return this.restoreInviteAfterAuthChange(
      recovery,
      participant ? "participant" : "recover",
    );
  }

  private waitForInviteLogin(inviteId: string) {
    this.inviteRecovery = { inviteId, user: null };
    this.services.setGameLoadStatus("unavailable");
  }

  private async restoreInviteAfterAuthChange(
    recovery: InviteRecovery,
    action: "participant" | "recover" | "unavailable",
  ): Promise<void> {
    await Promise.resolve();
    if (this.inviteRecovery !== recovery) return;
    this.inviteRecovery = null;
    const { inviteId, user } = recovery;
    if (this.auth.currentUser !== user || this.auth.isStoppedForLogout) return;
    const current = this.activeContext;
    if (current && (current.inviteId !== inviteId || current.canWrite)) return;
    if (action !== "participant" && (this.live || this.admission)) return;
    const latestRoute = this.services.getCurrentRouteState();
    if (latestRoute.mode !== "invite" || latestRoute.inviteId !== inviteId) {
      return;
    }
    if (action === "unavailable") {
      return this.waitForInviteLogin(inviteId);
    }
    await this.services.transition(latestRoute, {
      force: true,
      skipNavigation: true,
      ...(action === "recover" && { skipAutojoin: true }),
    });
  }

  public async signIn(): Promise<string | undefined> {
    try {
      if (this.auth.currentUser && this.auth.currentUser.uid) {
        return this.auth.currentUser.uid;
      }
      await this.waitForInitialAuthState();
      if (this.auth.currentUser && this.auth.currentUser.uid) {
        return this.auth.currentUser.uid;
      }
      let unsubscribe = () => {};
      const userAvailable = new Promise<void>((resolve) => {
        unsubscribe = this.auth.onAuthStateChanged((user) => {
          if (user?.uid) resolve();
        });
      });
      try {
        await Promise.race([this.auth.signInAnonymously(), userAvailable]);
      } finally {
        unsubscribe();
      }
      const uid = this.auth.currentUser?.uid;
      return uid;
    } catch (error) {
      this.services.console.error("Failed to sign in anonymously:", error);
      return undefined;
    }
  }

  public async signOut(): Promise<boolean> {
    let authSignOutError: unknown = null;
    try {
      if (!(await this.auth.signOut())) return false;
    } catch (error) {
      authSignOutError = error;
      this.services.console.error("Failed to sign out:", error);
    }
    this.detachFromMatchSession();
    this.detachFromProfileSession();
    this.pendingInviteCreation = null;
    this.services.rocksMiningService.resetProfileMiningState();
    const ensResolver = await import("../utils/ensResolver");
    resetNftCache();
    resetPlayerMetadataCaches();
    ensResolver.resetEnsCache();
    resetLeaderboardCache();
    setFrozenMaterials(null, "idle");
    if (authSignOutError) {
      throw authSignOutError;
    }
    return true;
  }

  public detachFromMatchSession(): void {
    this.inviteRecovery = null;
    this.cancelAdmission();
    this.detachMatchSession();
  }

  private detachMatchSession(preserveInvite?: WagerOwner): void {
    this.bumpSessionEpoch();
    this.disposeLiveMatch("detach-match-session");
    this.setSameProfilePlayerUid(null);
    this.matchPresentations.clear();
    this.didCreateNewGameInvite = false;
    this.newInviteId = "";
    this.eventClient.reset({ preserveSnapshots: true });
    this.wagerClient.resetMatch(
      preserveInvite === undefined ? {} : { preserveInvite },
    );
  }

  public detachFromProfileSession(): void {
    this.services.ownProfileStore.reset();
    this.setSameProfilePlayerUid(null);
    this.wagerClient.resetProfile();
    this.profileClient.resetProfile();
    this.eventClient.reset();
  }

  public getProfileByLoginId(loginId: string): Promise<PlayerProfile> {
    return this.profileClient.getProfileByLoginId(loginId);
  }

  public getProfileById(profileId: string): Promise<PlayerProfile | null> {
    return this.profileClient.getProfileById(profileId);
  }

  public resolveProfileIds(
    profileIds: readonly string[],
  ): Promise<readonly (string | null)[]> {
    return this.profileClient.resolveProfileIds(profileIds);
  }

  private getPlayerProfileWithRetry(
    loginId: string,
    isCurrent: () => boolean,
  ): Promise<PlayerProfile | null> {
    return this.profileClient.getPlayerProfileWithRetry(loginId, isCurrent);
  }

  public getLeaderboard(
    type: LeaderboardReadType = "rating",
  ): Promise<PlayerProfile[]> {
    return this.profileClient.getLeaderboard(type);
  }

  public editUsername(username: string): Promise<UsernameEditResponse> {
    return this.profileClient.editUsername(username);
  }

  private getAuthApiToken = async (forceRefresh: boolean): Promise<string> => {
    const user = this.auth.currentUser;
    if (!user) {
      throw new Error("Failed to authenticate user");
    }
    return user.getIdToken(forceRefresh);
  };

  private getUserBoundAuthTokenProvider(
    expectedUid?: string,
  ): AuthTokenProvider & {
    readonly assertCurrentUser: () => void;
  } {
    const user = this.auth.currentUser;
    if (!user || (expectedUid !== undefined && user.uid !== expectedUid)) {
      throw new Error("Failed to authenticate user");
    }
    return createUserBoundAuthTokenProvider(user, () => this.auth.currentUser);
  }

  private createPollingAuthTokenProvider(
    signal?: AbortSignal,
  ): AuthTokenProvider & {
    readonly assertCurrentUser: () => void;
  } {
    const sessionGuard = this.createSessionGuard();
    return createPollingAuthTokenProvider({
      ensureAuthenticated: () => this.ensureAuthenticated(),
      getUserBoundProvider: () => this.getUserBoundAuthTokenProvider(),
      isSessionCurrent: sessionGuard,
      ...(signal ? { signal } : {}),
    });
  }

  public isCurrentAuthUser(uid: string): boolean {
    return this.auth.currentUser?.uid === uid;
  }

  public async beginAuthIntent(
    method: AuthMethodKey,
  ): Promise<AuthIntentResponse> {
    try {
      await this.ensureAuthenticated();
      return beginAuthIntentViaApi(method, this.getAuthApiToken);
    } catch (error) {
      this.services.console.error("Error beginning auth intent:", error);
      throw error;
    }
  }

  public async getLinkedAuthMethods(): Promise<LinkedAuthMethodsResponse> {
    try {
      await this.ensureAuthenticated();
      return getLinkedAuthMethodsViaApi(this.getAuthApiToken);
    } catch (error) {
      this.services.console.error("Error getting linked auth methods:", error);
      throw error;
    }
  }

  public async syncProfile(): Promise<LinkedAuthMethodsResponse> {
    try {
      await this.ensureAuthenticated();
      return syncProfileViaApi(this.getAuthApiToken);
    } catch (error) {
      this.services.console.error("Error syncing profile:", error);
      throw error;
    }
  }

  public async unlinkAuthMethod(
    method: AuthMethodKey,
  ): Promise<AuthSessionBoundResult<LinkedAuthMethodsResponse>> {
    try {
      const tokenProvider = this.getUserBoundAuthTokenProvider();
      const result = await unlinkAuthMethodViaApi(method, tokenProvider);
      tokenProvider.assertCurrentUser();
      const user = this.auth.currentUser;
      if (
        user &&
        result.profileId &&
        (method === "eth" || method === "sol") &&
        !result.linkedMethods[method]
      )
        this.services.ownProfileStore.unlinkWallet(
          user,
          result.profileId,
          method,
        );
      invalidateInitialIdentity();
      return bindAuthSessionResult(result, tokenProvider.assertCurrentUser);
    } catch (error) {
      this.services.console.error("Error unlinking auth method:", error);
      throw error;
    }
  }

  private getAuthPresentation() {
    const owner = this.services.ownProfileStore.confirmedFor(
      this.auth.currentUser,
    );
    return createAuthPresentation(
      owner?.emoji ?? this.services.storage.getPlayerEmojiId(1),
      owner?.aura ?? this.services.storage.getPlayerEmojiAura("none"),
    );
  }

  private getPlayerPresentation() {
    const owner = this.services.ownProfileStore.confirmedFor(
      this.auth.currentUser,
    );
    return {
      emojiId: owner?.emoji ?? this.services.getPlayersEmojiId(),
      aura: owner?.aura ?? this.services.storage.getPlayerEmojiAura("none"),
    };
  }

  public async verifyAppleToken(
    intentId: string,
    idToken: string,
    consentSource = "signin",
  ): Promise<AuthVerificationResponse> {
    try {
      await this.ensureAuthenticated();
      const presentation = this.getAuthPresentation();
      const tokenProvider = this.getUserBoundAuthTokenProvider();
      return verifyAppleTokenViaApi(
        {
          intentId,
          idToken,
          ...presentation,
          consentSource: consentSource === "settings" ? "settings" : "signin",
        },
        tokenProvider,
      );
    } catch (error) {
      this.services.console.error("Error verifying Apple token:", error);
      throw error;
    }
  }

  public async beginXRedirectAuth(params: {
    intentId: string;
    consentSource?: XConsentSource;
    returnUrl?: string;
  }): Promise<XRedirectStartResponse> {
    try {
      await this.ensureAuthenticated();
      return beginXRedirectAuthViaApi(
        {
          intentId: params.intentId,
          consentSource: params.consentSource || "signin",
          returnUrl: params.returnUrl || "",
        },
        this.getAuthApiToken,
      );
    } catch (error) {
      this.services.console.error("Error beginning X redirect auth:", error);
      throw error;
    }
  }

  public async completeXRedirectAuth(params: {
    flowId: string;
  }): Promise<AuthVerificationResponse> {
    try {
      await this.ensureAuthenticated();
      const presentation = this.getAuthPresentation();
      const tokenProvider = this.getUserBoundAuthTokenProvider();
      return completeXRedirectAuthViaApi(
        { flowId: params.flowId, ...presentation },
        tokenProvider,
      );
    } catch (error) {
      this.services.console.error("Error completing X redirect auth:", error);
      throw error;
    }
  }

  public async verifySolanaAddress(
    address: string,
    signature: string,
    intentId: string,
  ): Promise<AuthVerificationResponse> {
    try {
      await this.ensureAuthenticated();
      const presentation = this.getAuthPresentation();
      const tokenProvider = this.getUserBoundAuthTokenProvider();
      return verifySolanaAddressViaApi(
        { address, signature, intentId, ...presentation },
        tokenProvider,
      );
    } catch (error) {
      this.services.console.error("Error verifying Solana address:", error);
      throw error;
    }
  }

  public async mineRock(
    date: string,
    materials: PlayerMiningMaterials,
  ): Promise<MineRockResponse> {
    try {
      await this.ensureAuthenticated();
      return mineRockViaApi({ date, materials }, this.getAuthApiToken);
    } catch (error) {
      this.services.console.error("Error mining rock:", error);
      throw error;
    }
  }

  public async verifyEthAddress(
    message: string,
    signature: string,
    intentId: string,
  ): Promise<AuthVerificationResponse> {
    try {
      await this.ensureAuthenticated();
      const presentation = this.getAuthPresentation();
      const tokenProvider = this.getUserBoundAuthTokenProvider();
      return verifyEthereumAddressViaApi(
        { message, signature, intentId, ...presentation },
        tokenProvider,
      );
    } catch (error) {
      this.services.console.error("Error verifying Ethereum address:", error);
      throw error;
    }
  }

  private handleMatchAuthChange(user: SessionUser | null, revoked: boolean) {
    if (!this.services.ownProfileStore.profileFor(user))
      this.services.ownProfileStore.reset();
    const uid = user?.uid ?? null;
    const live = this.live;
    if (
      !uid &&
      !this.auth.isStoppedForLogout &&
      live?.manualJoinPending &&
      this.isSessionEpochActive(live.context.sessionEpoch)
    ) {
      this.detachFromMatchSession();
      return this.waitForInviteLogin(live.context.inviteId);
    }
    const canceled =
      this.admission && uid !== this.admission.uid ? this.admission : null;
    if (canceled) this.cancelAdmission();
    const detached =
      this.live && uid !== this.live.context.loginUid
        ? this.live.context
        : null;
    const clearActor = this.wagerClient.handleAuthChange(uid);
    if (detached) {
      this.disposeLiveMatch("auth-changed");
      this.matchPresentations.clear();
    }
    if (clearActor) this.setSameProfilePlayerUid(null);
    if (this.auth.isStoppedForLogout) {
      this.inviteRecovery = null;
      return;
    }
    this.live?.commands?.onAuthChange();
    if (
      this.live?.staleRecoverySignIn ||
      (this.admission &&
        !this.admission.active() &&
        this.admission.inviteId === this.live?.context.inviteId)
    )
      this.live.resumeRecovery();
    if (detached && detached.sessionEpoch !== this.sessionEpoch) return;
    const pending = this.inviteRecovery;
    const interrupted =
      pending && pending.user !== user ? pending.inviteId : null;
    const inviteId = detached?.inviteId ?? canceled?.inviteId ?? interrupted;
    if (!inviteId) return;
    const recovery = { inviteId, user };
    this.inviteRecovery = recovery;
    const canRecover =
      user !== null || (revoked && !!(detached || interrupted));
    void this.restoreInviteAfterAuthChange(
      recovery,
      canRecover ? "recover" : "unavailable",
    );
  }

  public subscribeToAuthChanges(
    callback: (uid: string | null) => void,
  ): () => void {
    this.services.incrementLifecycleCounter("connectionAuthSubscribers");
    let observedUser: SessionUser | null | undefined;
    const unsubscribe = this.auth.onAuthStateChanged(
      (user, reason) => {
        this.refreshDeliveries();
        this.handleMatchAuthChange(user, reason === "session-revoked");
        if (user !== observedUser) {
          observedUser = user;
          this.currentUid = user?.uid ?? null;
          callback(this.currentUid);
        }
      },
      (error) => {
        this.services.console.error("Session restoration failed:", error);
        callback(null);
      },
    );
    this.authUnsubscribers.add(unsubscribe);
    return () => {
      if (this.authUnsubscribers.has(unsubscribe)) {
        this.authUnsubscribers.delete(unsubscribe);
        this.services.decrementLifecycleCounter("connectionAuthSubscribers");
      }
      unsubscribe();
    };
  }

  private get currentVerifiedProfile() {
    return this.services.ownProfileStore.profileFor(this.auth.currentUser);
  }

  public onVerifiedProfileApplied(
    loginUid: string,
    profile: PlayerProfile,
  ): void {
    const user = this.auth.currentUser;
    if (!user || user.uid !== loginUid) return;
    const previousId = this.currentVerifiedProfile?.id;
    this.services.ownProfileStore.verify(user, profile);
    profile = this.currentVerifiedProfile ?? profile;
    const live = this.live;
    if (live && live.context.loginUid !== loginUid) return;
    const alias = this.services.profilesForUids[loginUid];
    if (
      live?.context.actorUid !== loginUid &&
      (!alias || alias.id === profile.id || alias.id === previousId) &&
      profile.rating !== undefined &&
      profile.nonce !== undefined
    )
      this.services.profilesForUids[loginUid] = profile;
    live?.commands?.onProfileReady();
  }

  public getSameProfilePlayerUid(): string | null {
    const activeContext = this.activeContext;
    if (activeContext && activeContext.canWrite) {
      return activeContext.actorUid;
    }
    return null;
  }

  private async waitForInitialAuthState(): Promise<void> {
    await this.auth.authStateReady();
  }

  private async ensureAuthenticated(): Promise<void> {
    if (this.auth.currentUser) {
      return;
    }
    await this.waitForInitialAuthState();
    if (!this.auth.currentUser) {
      const uid = await this.signIn();
      if (!uid) {
        throw new Error("Failed to authenticate user");
      }
    }
  }

  public getCurrentInviteEventId(): string | null {
    return typeof this.latestInvite?.eventId === "string" &&
      this.latestInvite.eventId !== ""
      ? this.latestInvite.eventId
      : null;
  }

  public isCurrentInviteEventOwned(): boolean {
    return this.latestInvite?.eventOwned === true;
  }

  private getRematchEndDelivery(
    loginUid: string,
    inviteId: string,
  ): RematchEndDelivery {
    const scope = { loginUid, inviteId };
    const key = rematchEndDeliveryStorageKey(scope);
    const existing = this.rematchEndDeliveries.get(key);
    if (existing) return existing;
    let persistence: MoveDeliveryStorage | null = null;
    try {
      if (typeof this.services.window !== "undefined")
        persistence = this.services.window.sessionStorage;
    } catch {}
    const delivery = new RematchEndDelivery(scope, {
      storage: persistence,
      isAuthorized: () => this.isCurrentAuthUser(loginUid),
      isOnline: () =>
        typeof this.services.navigator === "undefined" ||
        this.services.navigator.onLine,
      submit: (record) => this.submitRematchEnd(record),
      onIdle: this.schedulePruning,
      onError: (error) =>
        this.services.console.error("Error ending rematch series:", error),
      onSettled: () => {
        this.notifyNavigationGamesChanged();
        if (
          this.activeContext?.inviteId === inviteId &&
          this.activeContext.loginUid === loginUid &&
          this.isCurrentAuthUser(loginUid)
        ) {
          this.live?.metadata?.requestRefresh();
        }
      },
    });
    this.rematchEndDeliveries.set(key, delivery);
    if (!this.admission && !delivery.pending) this.schedulePruning();
    return delivery;
  }

  private isRematchEndPending(
    inviteId: string,
    loginUid = this.auth.currentUser?.uid,
  ): boolean {
    return (
      !!loginUid &&
      this.isCurrentAuthUser(loginUid) &&
      isUnconditionalRematchEnd(
        this.getRematchEndDelivery(loginUid, inviteId).pending,
      )
    );
  }

  private refreshRematchEndDeliveries(): void {
    const loginUid = this.auth.currentUser?.uid;
    if (loginUid) {
      try {
        const persistence = this.services.window.sessionStorage;
        for (let index = 0; index < persistence.length; index++) {
          const key = persistence.key(index);
          if (!key?.startsWith(REMATCH_END_STORAGE_PREFIX)) continue;
          const scope: unknown = JSON.parse(
            key.slice(REMATCH_END_STORAGE_PREFIX.length),
          );
          if (
            Array.isArray(scope) &&
            scope.length === 2 &&
            scope[0] === loginUid &&
            typeof scope[1] === "string"
          )
            this.getRematchEndDelivery(loginUid, scope[1]);
        }
      } catch {}
    }
    for (const delivery of this.rematchEndDeliveries.values()) {
      if (delivery.pending && this.isCurrentAuthUser(delivery.pending.loginUid))
        delivery.refresh();
      else delivery.pause();
    }
    this.schedulePruning();
  }

  private reconcileSurrenders(
    loginUid: string,
    invite: InviteMetadataSnapshot,
  ) {
    if (!invite.guestId || !this.pendingSurrenders.size) return;
    for (const [key, pending] of this.pendingSurrenders) {
      if (
        pending.scope.loginUid !== loginUid ||
        pending.scope.inviteId !== invite.inviteId ||
        !pending.invite.guestId ||
        invite.revision <= pending.invite.revision
      )
        continue;
      if (samePlayers(pending.invite, invite)) {
        pending.invite = invite;
        continue;
      }
      this.pendingSurrenders.delete(key);
      pending.cancelEnd?.();
      this.schedulePruning();
    }
  }

  private reconcileRematchEnd(
    loginUid: string,
    invite: InviteMetadataSnapshot,
  ): void {
    const { inviteId } = invite;
    this.reconcileSurrenders(loginUid, invite);
    const delivery = this.getRematchEndDelivery(loginUid, inviteId);
    const record = delivery.pending;
    if (!record || !delivery.reconcilePlayers(invite)) return;
    if (!rematchSeriesEnded(invite)) {
      if (isUnconditionalRematchEnd(record)) return;
      if (
        isPendingRematchForActor(
          invite,
          record.actorUid,
          inviteId,
          record.matchId,
        )
      ) {
        delivery.rememberCancellation(record.operationId);
        return;
      }
      const target = parseInviteMatchIndex(inviteId, record.matchId);
      const approved = getLatestApprovedRematchIndex(invite);
      if (target === null || approved < target) return;
      if (record.cancelPending) return delivery.confirm();
      if (approved === target) return;
    }
    const moves = this.journals.find({
      loginUid,
      inviteId,
      matchId: record.matchId,
      playerId: record.actorUid,
    });
    if (moves && !moves.hasPendingMoves) delivery.confirm();
    else delivery.refresh();
  }

  private async submitRematchEnd(
    record: PendingRematchEnd,
  ): Promise<void | "unpaired"> {
    const tokenProvider = this.getUserBoundAuthTokenProvider(record.loginUid);
    const currentContext = () => {
      const context = this.activeContext;
      return context?.inviteId === record.inviteId &&
        context.loginUid === record.loginUid &&
        this.isCurrentAuthUser(record.loginUid)
        ? context
        : null;
    };
    const scope = {
      loginUid: record.loginUid,
      inviteId: record.inviteId,
      matchId: record.matchId,
      playerId: record.actorUid,
    };
    let moves = this.journals.open(scope, null);
    if (!moves) {
      const snapshot = await this.services.readMatchSnapshotViaApi({
        playerId: record.actorUid,
        matchId: record.matchId,
      });
      tokenProvider.assertCurrentUser();
      if (!snapshot.match)
        throw new GameplayApiError(
          "unavailable",
          "end-match-moves-unavailable",
        );
      moves = this.journals.open(scope, snapshot.match);
    }
    if (moves.needsPair) moves.requirePairForEnd();
    await flushMoves(moves);
    tokenProvider.assertCurrentUser();
    const metadata = await this.services.readInviteMetadataViaApi(
      record.inviteId,
      tokenProvider,
      {},
    );
    tokenProvider.assertCurrentUser();
    const { inviteId, matchId, actorUid, operationId } = record;
    const delivery = this.getRematchEndDelivery(record.loginUid, inviteId);
    if (delivery.pending?.operationId !== operationId) return;
    if (!delivery.reconcilePlayers(metadata.snapshot)) return "unpaired";
    const pending =
      record.cancelPending !== false &&
      isPendingRematchForActor(metadata.snapshot, actorUid, inviteId, matchId);
    if (
      rematchSeriesEnded(metadata.snapshot) ||
      (record.cancelPending && !pending)
    ) {
      const context = currentContext();
      if (context) this.live?.applyMetadata(metadata.snapshot, metadata.viewer);
      return;
    }
    // Older journals did not distinguish cancellation from ending a completed rematch.
    if (record.cancelPending === undefined && matchId !== inviteId) {
      if (pending) {
        delivery.rememberCancellation(operationId);
      } else {
        const latest = selectInviteMatch(inviteId, metadata.snapshot, actorUid);
        if (latest.matchId !== matchId) return;
        const { snapshot } = await this.services.readMatchSyncViaApi(
          inviteId,
          matchId,
          tokenProvider,
        );
        tokenProvider.assertCurrentUser();
        const current = delivery.pending;
        if (
          current?.operationId !== operationId ||
          current.cancelPending ||
          !isCompletedMatchPair(snapshot)
        )
          return;
      }
    }
    if (delivery.pending?.operationId !== operationId) return;
    let response;
    try {
      response = await this.services.endRematchViaApi(
        {
          operationId,
          inviteId,
          ...(pending && { pendingMatchId: matchId }),
        },
        tokenProvider,
        {
          assertCanSend() {
            if (delivery.pending?.operationId !== operationId)
              throw new GameplayApiError("aborted", "rematch-end-canceled");
          },
        },
      );
    } catch (error) {
      tokenProvider.assertCurrentUser();
      if (
        pending &&
        error instanceof GameplayApiError &&
        error.code === "failed-precondition" &&
        error.message === "rematch-no-longer-pending"
      )
        return;
      throw error;
    }
    tokenProvider.assertCurrentUser();
    const context = currentContext();
    if (
      context &&
      this.live &&
      delivery.pending?.operationId === operationId &&
      (!record.opponentUid || samePlayers(metadata.snapshot, this.live.invite))
    ) {
      this.live.metadataState.confirmRematches(
        response.actorUid,
        response.rematches,
      );
      this.live.applyMetadata(this.live.metadataState.snapshot);
    }
  }

  public sendEndMatchIndicator(cancelPending = false): boolean {
    const context = this.requireWritableContext(
      undefined,
      "sendEndMatchIndicator",
    );
    if (
      !context ||
      !this.latestInvite ||
      !this.isCurrentAuthUser(context.loginUid)
    )
      return false;
    if (this.rematchSeriesEndIsIndicated()) return true;
    if (!cancelPending && !this.live?.board.prepareEnd()) return false;
    const opponentUid = this.live?.opponentId(context.actorUid);
    return this.getRematchEndDelivery(
      context.loginUid,
      context.inviteId,
    ).accept({
      loginUid: context.loginUid,
      inviteId: context.inviteId,
      matchId: context.matchId,
      actorUid: context.actorUid,
      ...(opponentUid && {
        opponentUid,
        inviteRevision: this.latestInvite.revision,
      }),
      cancelPending,
      operationId: crypto.randomUUID(),
    });
  }

  public sendRematchProposal(onAccepted?: () => void): boolean {
    const previous = this.live;
    const commands = this.requireMatchCommands("sendRematchProposal");
    if (!previous || !commands || previous.pendingRematchProposal) return false;
    const writableContext = commands.context;
    const {
      inviteId,
      loginUid,
      role,
      matchId: previousMatchId,
    } = writableContext;
    if (role === "watch") return false;
    const user = this.auth.currentUser;
    const { isActive } = previous.transport;
    let tokenProvider: AuthTokenProvider & {
      readonly assertCurrentUser: () => void;
    };
    try {
      tokenProvider = this.getUserBoundAuthTokenProvider(
        writableContext.loginUid,
      );
    } catch {
      return false;
    }
    const end = this.getRematchEndDelivery(loginUid, inviteId);
    const nextProposalIndex = () =>
      !end.pending ? getNextRematchProposalIndex(previous.invite, role) : null;
    const targetIndex = nextProposalIndex();
    if (targetIndex === null) return false;
    if (parseInviteMatchIndex(inviteId, previousMatchId) !== targetIndex - 1) {
      previous.refreshRematch();
      return false;
    }
    const targetMatchId = `${inviteId}${targetIndex}`;

    const operationId = crypto.randomUUID();
    previous.pendingRematchProposal = true;
    try {
      onAccepted?.();
    } catch (error) {
      previous.pendingRematchProposal = false;
      throw error;
    }

    void commands
      .afterMoves(tokenProvider, async (options) => {
        const isSelectedTarget = (invite: InviteMetadataSnapshot) =>
          selectInviteMatch(inviteId, invite, writableContext.actorUid)
            .matchId === targetMatchId;
        const assertTarget = (mayHaveCommitted = false) => {
          if (nextProposalIndex() === targetIndex) return;
          if (
            mayHaveCommitted &&
            !end.pending &&
            !rematchSeriesEnded(previous.invite) &&
            isSelectedTarget(previous.invite)
          )
            return;
          throw new GameplayApiError("aborted", "rematch-target-changed");
        };
        assertTarget();
        const previousMatchPair = previous.board.pair();
        if (user && isAutoInviteId(inviteId))
          previous.round().rematchAttempt = targetMatchId;
        const response = await this.services.proposeRematchViaApi(
          {
            operationId,
            inviteId,
            matchId: targetMatchId,
            ...this.getPlayerPresentation(),
          },
          tokenProvider,
          { ...options, assertTarget },
        );
        tokenProvider.assertCurrentUser();
        if (
          response.inviteId !== inviteId ||
          response.matchId !== targetMatchId
        )
          throw new GameplayApiError("unavailable", "rematch-receipt-mismatch");
        this.notifyNavigationGamesChanged();
        tokenProvider.assertCurrentUser();
        previous.pendingRematchProposal = false;
        if (!isActive()) return;
        const { match, matchId, actorUid, rematches } = response;
        const metadata = previous.metadataState;
        metadata.confirmRematches(actorUid, rematches);
        const latest = metadata.snapshot;
        const ended = this.rematchSeriesEndIsIndicated();
        if (ended || !isSelectedTarget(latest)) {
          previous.applyMetadata(latest);
          if (ended) previous.metadata?.requestRefresh();
          return;
        }
        this.cancelAdmission();
        const rematchContext = this.buildRuntimeContext({
          inviteId,
          matchId,
          loginUid,
          actorUid,
          role,
        });
        const live = this.activateContext(
          rematchContext,
          { metadata, viewer: previous.viewer, myMatch: match },
          "rematch-proposed",
        );
        this.services.didJustCreateRematchProposalSuccessfully(
          matchId,
          match,
          previousMatchId,
          previousMatchPair,
        );
        live.startRematch();
      })
      .catch((error) => {
        previous.pendingRematchProposal = false;
        if (!isActive()) return;
        if (
          error instanceof GameplayApiError &&
          error.message === "rematch-target-changed"
        ) {
          if (nextProposalIndex() !== targetIndex) previous.refreshRematch();
          else previous.recover();
          return;
        }
        previous.metadata?.requestRefresh();
        if (this.rematchSeriesEndIsIndicated()) return;
        previous.refreshRematch();
        if (!isActive()) return;
        if (this.auth.currentUser === user)
          this.services.console.error(
            "Error updating match and rematches:",
            error,
          );
        this.services.failedToCreateRematchProposal();
      });
    return true;
  }

  public rematchSeriesEndIsIndicated(): boolean | null {
    if (!this.latestInvite) return null;
    return (
      rematchSeriesEnded(this.latestInvite) ||
      (!!this.inviteId && this.isRematchEndPending(this.inviteId))
    );
  }

  public getRematchSeriesDescriptor(): RematchSeriesDescriptor | null {
    if (!this.live) return null;
    const { inviteId, matchId: activeMatchId } = this.live.context;
    const { invite } = this.live;
    const approvedIndices = getApprovedRematchIndices(invite);
    const latestApproved = approvedIndices.at(-1);
    const activeMatchIndex = parseInviteMatchIndex(inviteId, activeMatchId);
    const isEnded = !!this.rematchSeriesEndIsIndicated();
    let pendingIndex: number | null = null;
    if (
      !isEnded &&
      invite.hostRematches.indices.length !==
        invite.guestRematches.indices.length
    ) {
      const selected = selectInviteMatch(
        inviteId,
        invite,
        this.getSameProfilePlayerUid(),
      );
      if (selected.hasPendingProposal)
        pendingIndex = parseInviteMatchIndex(inviteId, selected.matchId);
    }
    const allIndices = [0, ...approvedIndices];
    if (pendingIndex !== null && pendingIndex > 0) {
      allIndices.push(pendingIndex);
    }
    if (activeMatchIndex !== null && activeMatchIndex > 0 && !isEnded) {
      allIndices.push(activeMatchIndex);
    }
    const uniqueIndices = Array.from(new Set(allIndices)).sort((a, b) => a - b);
    const matches = uniqueIndices.map((index) => {
      const matchId = index === 0 ? inviteId : `${inviteId}${index}`;
      return {
        index,
        matchId,
        isActiveMatch: activeMatchId === matchId,
        isPendingResponse: pendingIndex === index,
      };
    });
    return {
      inviteId,
      activeMatchId,
      activeMatchIndex,
      activeWhitePlayerId:
        this.getHostColorForMatch(activeMatchId) === "white"
          ? this.live.invite.hostId
          : this.live.invite.guestId,
      latestApprovedMatchId: latestApproved
        ? inviteId + latestApproved
        : inviteId,
      hasSeries: matches.length > 1,
      matches,
    };
  }

  public getHostColorForMatch(matchId: string): "white" | "black" | null {
    const invite = this.latestInvite;
    if (!invite) return null;
    const index = parseInviteMatchIndex(invite.inviteId, matchId);
    if (index === null) return null;
    const color = invite.hostColor;
    return index % 2 === 0 ? color : color === "white" ? "black" : "white";
  }

  public matchBelongsToCurrentInvite(matchId: string): boolean {
    return parseInviteMatchIndex(this.inviteId, matchId) !== null;
  }

  public getPlayerColorForMatch(
    matchId: string,
    playerUid: string,
  ): "white" | "black" | null {
    const invite = this.latestInvite;
    if (!invite || !playerUid) return null;
    const hostColor = this.getHostColorForMatch(matchId);
    if (!hostColor) return null;
    if (invite.hostId === playerUid) return hostColor;
    if (invite.guestId !== playerUid) return null;
    return hostColor === "white" ? "black" : "white";
  }

  public async loadHistoricalMatchPair(
    matchId: string,
  ): Promise<HistoricalMatchPair | null> {
    if (!this.latestInvite || !this.inviteId || !matchId) {
      return null;
    }
    return (
      await readHistoricalMatchPairViaApi({
        inviteId: this.inviteId,
        matchId,
      })
    ).pair;
  }

  public async loadHistoricalMatchScores(matchIds: readonly string[]) {
    const inviteId = this.inviteId;
    if (!inviteId || !matchIds.length) return [];
    const { scores } = await readMatchScoresViaApi(inviteId, matchIds);
    return this.inviteId === inviteId ? scores : [];
  }

  public getCachedHistoricalMatchPair(
    matchId: string,
  ): HistoricalMatchPair | null {
    return this.live?.context.matchId === matchId
      ? this.live.board.pair()
      : null;
  }

  public getOpponentId(actorUidOverride?: string | null): string {
    const actorUid = actorUidOverride ?? this.getSameProfilePlayerUid();
    return actorUid ? (this.live?.opponentId(actorUid) ?? "") : "";
  }

  public async startTimer(): Promise<StartMatchTimerResponse | { ok: false }> {
    return (
      this.requireMatchCommands("startTimer")?.startTimer() ?? { ok: false }
    );
  }

  public async claimVictoryByTimer(): Promise<
    ClaimMatchVictoryByTimerResponse | { ok: false }
  > {
    return (
      this.requireMatchCommands(
        "claimVictoryByTimer",
      )?.claimVictoryByTimer() ?? { ok: false }
    );
  }

  public automatch(): Promise<StartAutomatchResponse> {
    return this.automatchClient.automatch();
  }

  public cancelAutomatch(): Promise<CancelAutomatchResponse> {
    return this.automatchClient.cancelAutomatch();
  }

  public async removeWaitingNavigationGame(
    inviteId: string,
  ): Promise<RemoveWaitingNavigationGameResult> {
    const normalizedInviteId =
      typeof inviteId === "string" ? inviteId.trim() : "";
    if (!normalizedInviteId) {
      return {
        ok: false,
        skipped: true,
        reason: "invalid-invite-id",
      };
    }
    try {
      await this.ensureAuthenticated();
      const response = await removeNavigationGameViaApi(
        { inviteId: normalizedInviteId },
        this.getAuthApiToken,
      );
      this.notifyNavigationGamesChanged();
      return response;
    } catch (error) {
      this.services.console.error(
        "Error removing waiting navigation game:",
        error,
      );
      throw error;
    }
  }

  public createEvent(
    schedule: number | EventCreateDateTimePayload,
    options: EventCreateOptions = {},
  ): Promise<{ ok: boolean; eventId?: string; event?: EventRecord | null }> {
    return this.eventClient.createEvent(schedule, options);
  }

  public joinEvent(
    eventId: string,
  ): Promise<{ ok: boolean; eventId?: string }> {
    return this.eventClient.joinEvent(eventId);
  }

  public leaveEvent(eventId: string): Promise<LeaveEventResponse> {
    return this.eventClient.leaveEvent(eventId);
  }

  public postponeEventStart(
    eventId: string,
    postponeByMinutes: number,
  ): Promise<{
    ok: boolean;
    eventId?: string;
    event?: EventRecord | null;
    postponeByMinutes?: number;
    startAtMs?: number;
  }> {
    return this.eventClient.postponeEventStart(eventId, postponeByMinutes);
  }

  public removeEventParticipant(
    eventId: string,
    participantProfileId: string,
  ): Promise<{
    ok: boolean;
    eventId?: string;
    removedProfileId?: string;
  }> {
    return this.eventClient.removeEventParticipant(
      eventId,
      participantProfileId,
    );
  }

  public disqualifyEventMatchWinners(
    eventId: string,
    matchKey: string,
  ): Promise<{
    ok: boolean;
    eventId?: string;
    event?: EventRecord | null;
    didDisqualify?: boolean;
    matchKey?: string;
  }> {
    return this.eventClient.disqualifyEventMatchWinners(eventId, matchKey);
  }

  public syncEventState(eventId: string): Promise<EventSyncResponse> {
    return this.eventClient.syncEventState(eventId);
  }

  public subscribeToEventFreshness(
    eventId: string,
    onFreshness: (fresh: boolean) => void,
  ): () => void {
    return this.eventClient.subscribeToEventFreshness(eventId, onFreshness);
  }

  public subscribeToEventPrizeSelections(
    eventId: string,
    onUpdate: (selections: EventPrizeSelections) => void,
    onError?: (error: unknown) => void,
  ): () => void {
    return this.eventClient.subscribeToEventPrizeSelections(
      eventId,
      onUpdate,
      onError,
    );
  }

  public subscribeToProfileEventPrizes(
    profileId: string,
    onUpdate: (prizes: ProfileEventPrizes) => void,
    onError?: (error: unknown) => void,
  ): () => void {
    return this.eventClient.subscribeToProfileEventPrizes(
      profileId,
      onUpdate,
      onError,
    );
  }

  public toggleEventPrizeSelection(
    eventId: string,
    prizeId: string,
  ): Promise<EventPrizeId | null> {
    return this.eventClient.toggleEventPrizeSelection(eventId, prizeId);
  }

  public withdrawEventPrize(
    eventId: string,
    prizeId: EventPrizeId,
    solanaAddress: string,
  ): Promise<EventPrizeWithdrawalResponse> {
    return this.eventClient.withdrawEventPrize(eventId, prizeId, solanaAddress);
  }

  public subscribeToEvent(
    eventId: string,
    onUpdate: (event: EventRecord | null) => void,
    onError?: (error: unknown) => void,
  ): () => void {
    return this.eventClient.subscribeToEvent(eventId, onUpdate, onError);
  }

  private notifyNavigationGamesChanged(): void {
    this.navigationGamesRefreshListeners.forEach((refresh) => refresh());
  }

  public createOptimisticPendingAutomatchItem(
    inviteId: string,
  ): NavigationGameItem | null {
    if (!inviteId || inviteId === "") {
      return null;
    }
    return {
      id: inviteId,
      entityType: "game",
      inviteId,
      kind: "auto",
      status: "pending",
      sortBucket: getNavigationSortBucket("pending"),
      listSortAtMs: Date.now(),
      hostLoginId: this.auth.currentUser?.uid ?? null,
      guestLoginId: null,
      opponentProfileId: null,
      opponentName: null,
      opponentEmoji: null,
      automatchStateHint: "pending",
      isPendingAutomatch: true,
      isOptimistic: true,
    };
  }

  public async getProfileGamesPage(
    maxItems: number,
    cursor: NavigationGamesPageCursor = null,
  ): Promise<NavigationGamesPageResult> {
    await this.ensureAuthenticated();
    const boundedLimit =
      Number.isFinite(maxItems) && maxItems > 0
        ? Math.min(100, Math.floor(maxItems))
        : 40;
    return readNavigationGamesViaApi(
      { limit: boundedLimit, cursor },
      this.getAuthApiToken,
    );
  }

  public subscribeProfileGames(
    maxItems: number,
    onUpdate: (items: NavigationItem[]) => void,
    onError?: (error: unknown) => void,
    onPageMeta?: (result: NavigationGamesPageResult) => void,
  ): () => void {
    const sessionGuard = this.createSessionGuard();
    const boundedLimit =
      Number.isFinite(maxItems) && maxItems > 0
        ? Math.min(100, Math.floor(maxItems))
        : 40;
    return startNavigationGamesPolling({
      addInvalidationListener: (listener) => {
        this.navigationGamesRefreshListeners.add(listener);
        return () => this.navigationGamesRefreshListeners.delete(listener);
      },
      addVisibilityListener: (listener) => {
        if (typeof this.services.document === "undefined") return () => {};
        this.services.document.addEventListener("visibilitychange", listener);
        return () =>
          this.services.document.removeEventListener(
            "visibilitychange",
            listener,
          );
      },
      clearTimer: this.services.clearTimer,
      intervalMs: NAVIGATION_GAMES_POLL_INTERVAL_MS,
      isActive: sessionGuard,
      isVisible: () =>
        typeof this.services.document === "undefined" ||
        this.services.document.visibilityState === "visible",
      load: () => this.getProfileGamesPage(boundedLimit),
      maxConsecutiveFailures: NAVIGATION_GAMES_MAX_CONSECUTIVE_FAILURES,
      onError: (error) => onError?.(error),
      onUpdate: (page) => {
        onUpdate(page.items);
        onPageMeta?.(page);
      },
      setTimer: this.services.setTimer,
    });
  }

  public async finishMatch(): Promise<void> {
    const commands = this.requireMatchCommands("finishMatch");
    if (!commands) return;
    this.live?.board.markLocalFinish();
    return commands.finishMatch();
  }

  public updateEmoji(
    newId: number,
    matchOnly: boolean,
    aura: Aura | undefined,
  ): void {
    if (!matchOnly && this.currentVerifiedProfile) {
      const round = this.live?.round();
      const user = this.auth.currentUser;
      this.profileClient.updateStoredEmoji(newId, aura, () => {
        if (!round?.currentBoard() || round.user !== user) return;
        const owner = this.services.ownProfileStore.confirmedFor(user);
        if (owner?.emoji === newId) this.updateEmoji(newId, true, owner.aura);
      });
      return;
    }
    if (!matchOnly) {
      this.updateStoredEmoji(newId, aura);
    }
    const writableContext = this.requireWritableContext(
      undefined,
      "updateEmoji",
    );
    if (!writableContext || !this.myMatch) {
      return;
    }
    this.live?.reactions?.updateEmoji(
      newId,
      aura ?? this.services.storage.getPlayerEmojiAura("none"),
    );
  }

  public getMatchPresentation(
    matchId: string,
    actorUid: string,
  ): MatchPresentation | null {
    if (this.live?.context.matchId === matchId && this.live.reactions)
      return this.live.presentation(actorUid);
    return this.matchPresentations.get(`${matchId}/${actorUid}`) ?? null;
  }

  private getLocalProfileId(): string | null {
    const id = this.services.storage.getProfileId("");
    return id === "" ? null : id;
  }

  private hydrateSameProfilePlayer(
    uid: string,
    reuseInitialIdentity = false,
  ): void {
    const expectedEpoch = this.sessionEpoch;
    this.services.setupPlayerId(uid, false);
    const activeRequest = this.sameProfileHydrationRequest;
    if (
      activeRequest?.uid === uid &&
      activeRequest.sessionEpoch === expectedEpoch
    ) {
      activeRequest.refreshRequested = true;
      return;
    }
    const request = {
      uid,
      sessionEpoch: expectedEpoch,
      refreshRequested: false,
      done: Promise.resolve(),
    };
    this.sameProfileHydrationRequest = request;
    const isHydrationActive = () =>
      this.sameProfileHydrationRequest === request &&
      this.isSessionEpochActive(expectedEpoch) &&
      this.sameProfilePlayerUid === uid;
    const initialUser = this.auth.currentUser;
    const canUseInitialIdentity =
      reuseInitialIdentity && initialUser?.uid === uid;
    const verifiedIdAtStart = this.currentVerifiedProfile?.id;
    let fromLookup = false;
    let canApplyProfile = () => true;
    const loadProfile = async (): Promise<PlayerProfile | null> => {
      const profileId = this.getLocalProfileId();
      const mine =
        profileId && this.services.rocksMiningService.getPendingMine(profileId);
      if (mine) {
        await mine;
        canApplyProfile = () =>
          this.auth.currentUser === initialUser &&
          this.getLocalProfileId() === profileId;
        if (!canApplyProfile()) return null;
      } else if (canUseInitialIdentity) {
        const pendingIdentity = this.services.peekInitialIdentity(initialUser);
        if (pendingIdentity) {
          try {
            const result = await pendingIdentity;
            if (!isHydrationActive() || this.auth.currentUser !== initialUser)
              return null;
            if (result.user === initialUser) {
              const identity = result.read();
              if (identity.ok && identity.profile) {
                canApplyProfile = () => {
                  result.read();
                  return true;
                };
                return identity.profile;
              }
            }
          } catch {}
        } else if (this.services.wasInitialIdentityConsumed(initialUser)) {
          const profile = this.services.profilesForUids[uid];
          if (
            this.auth.currentUser === initialUser &&
            isReadablePlayerProfile(profile) &&
            profile.id === this.getLocalProfileId()
          ) {
            canApplyProfile = () =>
              this.services.wasInitialIdentityConsumed(initialUser) &&
              this.services.profilesForUids[uid] === profile &&
              profile.id === this.getLocalProfileId();
            return profile;
          }
        }
      }
      if (!isHydrationActive()) return null;
      fromLookup = true;
      return this.getPlayerProfileWithRetry(uid, isHydrationActive);
    };
    request.done = loadProfile()
      .then((profile) => {
        const verified = this.currentVerifiedProfile;
        if (
          !profile ||
          !isHydrationActive() ||
          (verified &&
            verified.id !== verifiedIdAtStart &&
            verified.id !== profile.id) ||
          (canUseInitialIdentity && this.auth.currentUser !== initialUser)
        ) {
          return;
        }
        try {
          if (!canApplyProfile()) return;
        } catch {
          return;
        }
        if (fromLookup && initialUser) {
          if (
            this.auth.currentUser !== initialUser ||
            this.auth.isStoppedForLogout
          )
            return;
          this.services.rememberOwnLookup(initialUser, profile);
          profile = this.services.ownProfileStore.acceptLookup(
            initialUser,
            profile,
          );
        }
        this.services.didGetPlayerProfile(
          withLatestRatings(profile),
          uid,
          true,
        );
      })
      .catch((error) => {
        if (isHydrationActive()) {
          this.services.console.error(
            "Error getting own player profile:",
            error,
          );
        }
      })
      .finally(() => {
        if (this.sameProfileHydrationRequest !== request) {
          return;
        }
        this.sameProfileHydrationRequest = null;
        if (
          request.refreshRequested &&
          this.isSessionEpochActive(expectedEpoch) &&
          this.sameProfilePlayerUid === uid
        ) {
          this.hydrateSameProfilePlayer(uid);
        }
      });
  }

  private setSameProfilePlayerUid(
    uid: string | null,
    reuseInitialIdentity = false,
  ): void {
    if (this.sameProfilePlayerUid === uid) {
      if (uid) {
        this.hydrateSameProfilePlayer(uid, reuseInitialIdentity);
      }
      return;
    }
    this.sameProfileHydrationRequest = null;
    this.sameProfilePlayerUid = uid;
    this.wagerClient.observeMiningFrozen(uid);
    if (uid) {
      this.hydrateSameProfilePlayer(uid, reuseInitialIdentity);
    }
  }

  public getActiveMatchId(): string | null {
    return this.activeContext?.matchId ?? null;
  }

  public isAwaitingMatchResult(): boolean {
    return this.live?.board.awaitingResult ?? false;
  }

  public retryMatchResult(): void {
    this.live?.board.retryMatchResult();
  }

  public updateStoredEmoji(newId: number, aura: Aura | undefined): void {
    this.profileClient.updateStoredEmoji(newId, aura);
  }

  public updateCardBackgroundId(newId: CardBackgroundId): void {
    this.profileClient.updateCardBackgroundId(newId);
  }

  public updateCardSubtitleId(newId: CardSubtitleId): void {
    this.profileClient.updateCardSubtitleId(newId);
  }

  public updateProfileCounter(counter: ProfileCounter): void {
    this.profileClient.updateProfileCounter(counter);
  }

  public updateProfileMons(
    mons: SelectedMons | null,
    slot?: MonSelectionKind,
  ): void {
    this.profileClient.updateProfileMons(mons, slot);
  }

  public updateCardStickers(stickers: StickerMap, slot?: StickerSlot): void {
    this.profileClient.updateCardStickers(stickers, slot);
  }

  public updateCompletedProblems(ids: string[]): void {
    this.profileClient.updateCompletedProblems(ids);
  }

  public updateTutorialCompleted(completed: boolean): void {
    this.profileClient.updateTutorialCompleted(completed);
  }

  public sendVoiceReaction(reaction: Reaction): void {
    const writableContext = this.requireWritableContext(
      undefined,
      "sendVoiceReaction",
    );
    if (writableContext) this.live?.reactions?.send(reaction);
  }

  public surrender(): boolean {
    return (
      !!this.myMatch &&
      (this.requireMatchCommands("surrender")?.surrender() ?? false)
    );
  }

  public canSendMove(expectedMatchId: string): boolean {
    return this.live?.board.canSend(expectedMatchId) ?? false;
  }

  public sendMove(
    moveFen: string,
    newBoardFen: string,
    expectedMatchId: string,
  ): void {
    this.live?.board.send(moveFen, newBoardFen, expectedMatchId);
  }

  public signInIfNeededAndConnectToGame(
    inviteId: string,
    autojoin: boolean,
  ): void {
    const sessionGuard = this.createSessionGuard();
    this.signIn().then((uid) => {
      if (!sessionGuard() || this.auth.isStoppedForLogout) return;
      if (uid) this.connectToGame(uid, inviteId, autojoin);
      else if (!this.live && !this.admission)
        this.showAdmissionFailure(inviteId);
    });
  }

  private getLatestMatchIdForActor(
    inviteId: string,
    invite: Invite,
    actorUid: string | null,
  ): { matchId: string; hasPendingProposal: boolean } {
    return selectInviteMatch(inviteId, invite, actorUid, {
      preferApproved: this.isRematchEndPending(inviteId),
    });
  }

  private rematchTarget(context: MatchRuntimeContext) {
    if (
      this.live?.context !== context ||
      !context.canWrite ||
      !context.actorUid ||
      this.live.pendingRematchProposal
    )
      return null;
    const target = this.getLatestMatchIdForActor(
      context.inviteId,
      this.live.invite,
      context.actorUid,
    );
    return { ...target, switching: target.matchId !== context.matchId };
  }

  public connectToGame(uid: string, inviteId: string, autojoin: boolean): void {
    this.startAdmission(uid, inviteId, autojoin);
  }

  private waitForAdmissionRetry = (delayMs: number, signal: AbortSignal) => {
    const { services } = this;
    services.setGameLoadStatus("retrying");
    return new Promise<void>((resolve) => {
      const due = Date.now() + delayMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const check = () => {
        if (timer !== undefined) services.clearTimer(timer);
        timer = undefined;
        if (!signal.aborted) {
          if (
            services.navigator?.onLine === false ||
            services.document?.visibilityState === "hidden"
          )
            return;
          const remaining = due - Date.now();
          if (remaining > 0) {
            timer = services.setTimer(
              check,
              Math.min(remaining, 2_147_483_647),
            );
            return;
          }
        }
        removeWake();
        signal.removeEventListener("abort", check);
        resolve();
      };
      const removeWake = this.addSocketWakeListener(check);
      signal.addEventListener("abort", check, { once: true });
      check();
    });
  };

  private startAdmission(
    uid: string,
    inviteId: string,
    autojoin: boolean,
    replacement?: InviteMetadataState,
  ): void {
    const existing =
      this.live?.context.loginUid === uid &&
      this.live.context.inviteId === inviteId
        ? this.live
        : null;
    if (existing?.deferAdmission()) return;
    const pendingCreation = this.pendingInviteCreation?.inviteId === inviteId;
    const cachedMetadata = replacement ?? existing?.metadataState ?? null;
    const epoch = this.sessionEpoch;
    this.cancelAdmission();
    const user = this.auth.currentUser;
    if (!user || user.uid !== uid) return;
    let tokenProvider;
    try {
      tokenProvider = this.getUserBoundAuthTokenProvider(uid);
    } catch {
      return;
    }
    if (!this.live) this.flushPruning();
    const moves = this.journals.beginRecovery(uid, inviteId);
    const admission = createMatchAdmission({
      user,
      inviteId,
      autojoin,
      tokenProvider,
      cachedMetadata,
      resolveInvitePlayers: (incoming) => {
        let known = incoming;
        for (const pending of this.pendingSurrenders.values()) {
          const { invite, scope } = pending;
          if (
            scope.loginUid === uid &&
            scope.inviteId === incoming.inviteId &&
            incoming.guestId &&
            invite.guestId &&
            !samePlayers(incoming, invite) &&
            invite.revision >= known.revision
          )
            known = invite;
        }
        return known;
      },
      replacingGuest: !!replacement,
      waitForRetry: this.waitForAdmissionRetry,
      presentation: () => this.getPlayerPresentation(),
      services: this.services,
      automatch: this.automatchClient,
      moves,
      isCurrentUser: () =>
        this.auth.currentUser === user && this.isCurrentAuthUser(uid),
      hasPendingCreation: () => this.hasPendingInviteCreationFor(inviteId),
      waitForPendingCreation: () =>
        this.waitForPendingInviteCreation(inviteId, epoch),
      notifyJoined: (guestId) => {
        if (
          guestId &&
          !isAutoInviteId(inviteId) &&
          this.activeContext?.inviteId === inviteId &&
          this.live?.metadata
        )
          this.live.requestInviteRefresh();
        this.notifyNavigationGamesChanged();
      },
      isRematchEndPending: () => this.isRematchEndPending(inviteId, uid),
      reconcileRematchEnd: (invite) => this.reconcileRematchEnd(uid, invite),
      selectMatch: (invite, actorUid) =>
        this.getLatestMatchIdForActor(inviteId, invite, actorUid),
    });
    if (autojoin && existing?.openManualInvite)
      existing.manualJoinPending = true;
    this.admission = admission;
    void admission
      .run(
        (result) => {
          switch (result.kind) {
            case "missing":
              return this.handleMissingInvite(uid, inviteId, pendingCreation);
            case "canceled":
              return this.services.transitionToHome({
                forceMatchScopeReset: true,
                replace: true,
              });
            case "retry":
              if (result.replacement)
                return this.startAdmission(
                  uid,
                  inviteId,
                  false,
                  result.replacement,
                );
              return this.connectToGame(uid, inviteId, false);
            case "unavailable":
              this.showAdmissionFailure(inviteId);
              return;
            case "ready":
              return this.installMatch(
                result.value,
                uid,
                admission.active,
                moves,
              );
          }
        },
        (error) =>
          this.handleAdmissionFailure(
            inviteId,
            pendingCreation,
            autojoin,
            error,
          ),
      )
      .finally(() => {
        if (this.admission !== admission) return;
        this.admission = null;
        if (replacement && !this.live) {
          if (this.auth.currentUser !== user && this.isCurrentAuthUser(uid))
            return this.startAdmission(uid, inviteId, false, replacement);
          this.detachMatchSession();
        }
        this.schedulePruning();
        if (existing?.manualJoinPending && !existing.needsRefresh)
          existing.manualJoinPending = false;
      });
  }

  private installMatch(
    admitted: AdmittedMatch,
    loginUid: string,
    active: () => boolean,
    moves: ReturnType<MoveJournals["beginRecovery"]>,
  ) {
    const { match, viewer, actorUid } = admitted;
    const { inviteId, matchId } = match;
    const previous = this.live;
    const previousMatchId = previous?.context.matchId ?? null;
    const transition = previous?.readmit(admitted);
    const round =
      transition?.round ??
      new LiveMatchRound(this.services.sessionAuth.currentUser);
    let verifiedReconnect = false;
    let own: LiveMatchSeed["myMatch"] = null;
    if (actorUid && admitted.myMatch) {
      const scope = { inviteId, matchId, loginUid, playerId: actorUid };
      const delivery = this.journals.open(scope, null);
      const state = round.boardState;
      const ready =
        delivery?.preparePair(match, state.observedRevision) !== false;
      const readRevision = delivery ? moves.hold(delivery) : undefined;
      this.journals.restoreProgress(scope, match, state);
      const latest = transition?.reconnect && previous?.board.snapshot;
      if (
        delivery &&
        readRevision !== delivery.confirmationVersion &&
        latest &&
        latest.revision > match.revision &&
        latest.revision === state.progress?.revision
      ) {
        const actor =
          latest.hostPlayerId === actorUid
            ? latest.hostMatch
            : latest.guestMatch;
        if (actor) admitted = { ...admitted, match: latest, myMatch: actor };
      }
      const decision = ready
        ? reconcileRound(admitted.match, state, delivery)
        : null;
      if (decision?.kind === "play") {
        verifiedReconnect = !!decision.game;
        if (decision.game && delivery?.needsPair)
          delivery.recordProgress(admitted.match, decision.progress);
        own = moves.reconcile(
          matchId,
          actorUid,
          admitted.myMatch,
          decision.correctedVariant,
        );
      } else if (
        decision?.kind === "stale" &&
        !state.progress?.final &&
        delivery &&
        !delivery.rejectedBaseline &&
        (transition?.reconnect || delivery.hasPendingMoves)
      ) {
        if (
          !delivery.hasPendingMoves ||
          (transition?.reconnect && !previous?.hasPendingEnd)
        ) {
          try {
            delivery.checkBaseline(admitted.myMatch, readRevision);
          } catch (error) {
            if (delivery.hasPendingMoves)
              previous?.board.repairStaleReconnect(admitted.match);
            throw error;
          }
        }
        own = { ...admitted.myMatch, ...delivery.latest };
      }
    }
    if (transition?.reconnect)
      this.disposeLiveMatch("reconnect", verifiedReconnect);
    else if (previous?.metadataState.replacesGuest(admitted.invite))
      this.detachMatchSession();
    else this.detachMatchSession({ inviteId, loginUid });
    if (!active()) return;
    const context = this.buildRuntimeContext({
      inviteId,
      matchId,
      loginUid,
      actorUid,
      role: viewer.role,
    });
    const live = this.activateContext(
      context,
      { metadata: admitted.metadata, viewer, myMatch: own },
      "connect-to-game",
      admitted.reuseInitialIdentity,
      round,
    );
    live.start(admitted, previousMatchId, active);
  }

  private handleMissingInvite(
    uid: string,
    inviteId: string,
    pendingCreation = false,
  ): void {
    if (!pendingCreation) {
      if (isAutoInviteId(inviteId))
        this.automatchClient.reconcilePendingRequest(uid, inviteId, null);
      this.journals.pauseInvite(uid, inviteId);
    }
    this.detachFromMatchSession();
    this.services.setGameLoadStatus(
      pendingCreation ? "unavailable" : "not-found",
    );
  }

  private showAdmissionFailure(
    inviteId: string,
    status: "retrying" | "unavailable" = "unavailable",
  ): boolean {
    const live = this.live;
    if (live) {
      if (
        live.context.inviteId !== inviteId ||
        !live.shouldShowFailure(status === "retrying")
      )
        return false;
      if (status === "unavailable") this.detachFromMatchSession();
    }
    this.services.setGameLoadStatus(status);
    return true;
  }

  private handleAdmissionFailure(
    inviteId: string,
    isPendingLocalInviteCreation: boolean,
    autojoin: boolean,
    error: unknown,
  ) {
    const live = this.live?.context.inviteId === inviteId ? this.live : null;
    const context = live?.context;
    const failure = classifyGameReadFailure(error);
    if (context && failure.kind === "missing")
      return this.handleMissingInvite(
        context.loginUid,
        inviteId,
        isPendingLocalInviteCreation,
      );
    this.services.console.error("Failed to connect to invite:", error);
    if (isPendingLocalInviteCreation)
      return this.services.setGameLoadStatus("unavailable");

    if (failure.kind === "retry" && live?.metadata) {
      if (failure.rateLimited && !live.invite.guestId)
        live.requestInviteRefresh();
      if (live.needsRefresh) {
        live.metadata.scheduleRefresh(failure.retryAfterMs);
        this.showAdmissionFailure(inviteId, "retrying");
        return;
      }
    }
    if (this.showAdmissionFailure(inviteId)) return;
    if (
      autojoin &&
      context &&
      live?.openManualInvite &&
      this.isCurrentAuthUser(context.loginUid)
    ) {
      this.services.setInviteJoinable(true);
    }
  }

  public tryNavigateWatchOnlyToLatestApprovedMatch(): boolean {
    const live = this.live;
    if (
      !live ||
      live.context.canWrite ||
      live.viewer.actorUid ||
      !live.transport.isActive()
    )
      return false;
    const { inviteId, loginUid, matchId } = live.context;
    const latestIndex = getLatestApprovedRematchIndex(live.invite);
    const next = latestIndex ? inviteId + latestIndex.toString() : inviteId;
    if (next === matchId) return false;
    const context = this.buildRuntimeContext({
      inviteId,
      matchId: next,
      loginUid,
      actorUid: null,
      role: "watch",
    });
    this.activateContext(
      context,
      { metadata: live.metadataState, viewer: live.viewer, myMatch: null },
      "watch-only-rematch-nav",
    ).startWatching();
    return true;
  }

  public async createInvite(uid: string, inviteId: string): Promise<boolean> {
    try {
      const tokenProvider = this.getUserBoundAuthTokenProvider(uid);
      const response = await this.services.createInviteViaApi(
        {
          operationId: crypto.randomUUID(),
          inviteId,
          ...this.getPlayerPresentation(),
        },
        tokenProvider,
      );
      tokenProvider.assertCurrentUser();
      if (response.hostId !== uid || response.inviteId !== inviteId) {
        throw new Error("invite-create-response-mismatch");
      }
      this.notifyNavigationGamesChanged();
    } catch (error) {
      this.services.console.error("Error creating match and invite:", error);
      return false;
    }
    this.services.console.log("Match and invite created successfully");
    return true;
  }
}
