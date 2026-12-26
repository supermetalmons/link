import {
  classifyGameReadFailure,
  createMatchAdmission,
  type AdmittedMatch,
} from "./matchAdmission";
import { MoveJournals, moveScope, flushMoves } from "./moveJournals";
import { LiveMatchSession, type LiveMatchSeed } from "./liveMatchSession";
import type {
  CardBackgroundId,
  CardSubtitleId,
  ProfileCounter,
  SelectedMons,
  StickerMap,
} from "@mons/shared/appearance";
import type { Aura } from "@mons/shared/appearance";
import type { SessionUser } from "../session/sessionAuth";
import { serverSettlesMatches } from "../session/applicationDataLifecycle";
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
  isPlayerProfile,
  type LeaderboardReadType,
} from "@mons/shared/profiles";
import type { UsernameEditResponse } from "@mons/shared/usernames";
import type {
  WagerOutcomeResolveResponse,
  WagerProposalAcceptResponse,
  WagerProposalRemovalResponse,
  WagerProposalSendResponse,
} from "@mons/shared/wagers";
import type { RatingUpdateResponse } from "@mons/shared/ratings";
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
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import { isCompletedMatchPair, matchPairState } from "./matchCompletion";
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

const getStoredAuthPresentation = (
  storage: ConnectionServices["storage"],
): {
  emoji: number;
  aura: Aura;
} => {
  return createAuthPresentation(
    storage.getPlayerEmojiId(1),
    storage.getPlayerEmojiAura("none"),
  );
};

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

type PendingSurrender = {
  promise: Promise<boolean>;
  cancelEnd?: () => void;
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
    "uid" | "inviteId" | "reading" | "cancel"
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
  private pendingRematchProposal: {
    contextId: number;
    operationId: string;
  } | null = null;
  private readonly rematchEndDeliveries = new Map<string, RematchEndDelivery>();
  private readonly journals: MoveJournals;
  private readonly pendingSurrenders = new Map<string, PendingSurrender>();
  private readonly pendingMatchCompletions = new Map<
    string,
    {
      assertCurrentUser: () => void;
      isInFlight: () => boolean;
      observe: (snapshot: MatchSyncSnapshot) => void;
    }
  >();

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
    nextRecoveryAt = 0,
  ): LiveMatchSession {
    const { inviteId, matchId, loginUid, actorUid, contextId, sessionEpoch } =
      context;
    this.disposeLiveMatch(`switch:${reason}`);
    const scope = actorUid
      ? { inviteId, matchId, loginUid, playerId: actorUid }
      : null;
    const key = scope && moveDeliveryStorageKey(scope);
    const delivery =
      scope && seed.myMatch ? this.journals.open(scope, seed.myMatch) : null;
    let checkedCompletionRevision = -1;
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
        observeCompletion: (snapshot) => {
          if (!key) return;
          this.pendingMatchCompletions.get(key)?.observe(snapshot);
          if (
            actorUid !== this.sameProfilePlayerUid ||
            snapshot.revision <= checkedCompletionRevision
          )
            return;
          const initial = checkedCompletionRevision < 0;
          checkedCompletionRevision = snapshot.revision;
          const phase = matchPairState(snapshot);
          if (phase === "unknown" || (!initial && phase === "ongoing")) return;
          const writable = this.requireWritableContext(
            matchId,
            "observeCompletion",
          );
          if (!writable) return;
          if (phase === "completed") {
            this.wagerClient.trackMatchEnd(writable);
            return;
          }
          const actor =
            actorUid === snapshot.hostPlayerId
              ? snapshot.hostMatch
              : snapshot.guestMatch;
          const local = this.myMatch;
          if (
            actor &&
            local &&
            local.status === "active" &&
            local.timer.state !== "finished" &&
            actor.fen === local.fen &&
            actor.flatMovesString === local.flatMovesString &&
            !delivery?.hasPendingMoves &&
            !this.pendingSurrenders.has(key)
          )
            this.wagerClient.cancelProvisionalEnd(writable);
        },
        delivery,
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
        admission: () => this.admission,
        cancelAdmission: () => this.cancelAdmission(),
        signIn: () => this.signIn(),
        reconnect: () => this.connectToGame(loginUid, inviteId, false),
        onReadError: (error) => {
          const failure = classifyGameReadFailure(error);
          if (failure.kind === "missing")
            this.handleMissingInvite(loginUid, inviteId);
          if (failure.kind === "unavailable")
            this.showAdmissionFailure(inviteId);
        },
      },
      nextRecoveryAt,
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

  private disposeLiveMatch(reason: string) {
    const previous = this.live;
    if (!previous) return;
    this.live = null;
    previous.dispose();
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
  ): (MatchRuntimeContext & { actorUid: string; canWrite: true }) | null {
    const activeContext = this.activeContext;
    if (!activeContext || !activeContext.canWrite || !activeContext.actorUid) {
      this.logContextEvent("ctx.write.blocked", {
        reason,
        blockReason: "no-writable-context",
        contextId: activeContext?.contextId ?? null,
        inviteId: activeContext?.inviteId ?? null,
        matchId: activeContext?.matchId ?? null,
      });
      this.live?.recover(this.createSessionGuard());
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
    return activeContext as MatchRuntimeContext & {
      actorUid: string;
      canWrite: true;
    };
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
        this.requireWritableContext(expectedMatchId, reason),
      ensureAuthenticated: () => this.ensureAuthenticated(),
      getUserBoundAuthTokenProvider: (uid) =>
        this.getUserBoundAuthTokenProvider(uid),
      createSessionGuard: () => this.createSessionGuard(),
      createMatchContextGuard: (inviteId, matchId) =>
        this.createMatchContextGuard(inviteId, matchId),
      isContextActive: (contextId, epoch) =>
        this.isContextActive(contextId, epoch),
      isCurrentAuthUser: (uid) => this.isCurrentAuthUser(uid),
      isSessionEpochActive: (epoch) => this.isSessionEpochActive(epoch),
      getOpponentId: (actorUid) => this.getOpponentId(actorUid),
      flushPendingMoves: (context, options) =>
        this.flushPendingMoves(context, options),
      changeObserverCount: (delta) => {
        if (delta === 1)
          this.services.incrementLifecycleCounter("connectionObservers");
        else this.services.decrementLifecycleCounter("connectionObservers");
      },
      ...this.services.wager,
      mining: this.services.rocksMiningService,
      serverSettlesMatches,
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

  public resolveWagerOutcome(
    isWin?: boolean,
  ): Promise<WagerOutcomeResolveResponse | { ok: false }> {
    return this.wagerClient.resolveWagerOutcome(isWin);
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
      tokenProvider: (uid) => this.getUserBoundAuthTokenProvider(uid),
    });
    this.automatchClient = new AutomatchClient({
      ensureAuthenticated: () => this.ensureAuthenticated(),
      getCurrentUser: () => this.auth.currentUser,
      getUserBoundAuthTokenProvider: (uid) =>
        this.getUserBoundAuthTokenProvider(uid),
      storage: this.services.storage,
      getPlayerPresentation: () => ({
        emojiId: this.services.getPlayersEmojiId(),
        aura: this.services.storage.getPlayerEmojiAura("none"),
      }),
      withOperationLock: withAutomatchOperationLock,
      api: { startAutomatchViaApi, cancelAutomatchViaApi },
      seedGameBootstrap: seedAutomatchGameBootstrap,
      notifyNavigationGamesChanged: () => this.notifyNavigationGamesChanged(),
      now: () => Date.now(),
      createOperationId: () => crypto.randomUUID(),
    });
    this.profileClient = new ProfileClient({
      ensureAuthenticated: () => this.ensureAuthenticated(),
      getAuthApiToken: this.getAuthApiToken,
      getUserBoundAuthTokenProvider: () => this.getUserBoundAuthTokenProvider(),
      getLocalProfileId: () => this.getLocalProfileId(),
      getStoredEmojiAura: () =>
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
    let didCopy = false;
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
    this.pendingRematchProposal = null;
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
    this.pendingMatchCompletions.clear();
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
      invalidateInitialIdentity();
      return bindAuthSessionResult(result, tokenProvider.assertCurrentUser);
    } catch (error) {
      this.services.console.error("Error unlinking auth method:", error);
      throw error;
    }
  }

  public async verifyAppleToken(
    intentId: string,
    idToken: string,
    consentSource = "signin",
  ): Promise<AuthVerificationResponse> {
    try {
      await this.ensureAuthenticated();
      const presentation = getStoredAuthPresentation(this.services.storage);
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
      const presentation = getStoredAuthPresentation(this.services.storage);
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
      const presentation = getStoredAuthPresentation(this.services.storage);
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
      const presentation = getStoredAuthPresentation(this.services.storage);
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
      this.pendingRematchProposal = null;
    }
    if (clearActor) this.setSameProfilePlayerUid(null);
    if (this.auth.isStoppedForLogout) {
      this.inviteRecovery = null;
      return;
    }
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
    const unsubscribe = this.auth.onAuthStateChanged(
      (user, reason) => {
        const newUid = user?.uid ?? null;
        this.refreshDeliveries();
        this.handleMatchAuthChange(user, reason === "session-revoked");
        if (newUid !== this.currentUid) {
          this.currentUid = newUid;
          callback(newUid);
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

  public isAutomatch(): boolean {
    if (this.inviteId) {
      return isAutoInviteId(this.inviteId);
    } else {
      return false;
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
  }

  private reconcileRematchEnd(
    loginUid: string,
    invite: InviteMetadataSnapshot,
  ): void {
    const { inviteId } = invite;
    const delivery = this.getRematchEndDelivery(loginUid, inviteId);
    const record = delivery.pending;
    if (!record) return;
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

  private async submitRematchEnd(record: PendingRematchEnd): Promise<void> {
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
    let moves = this.journals.find(scope);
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
    await flushMoves(moves);
    tokenProvider.assertCurrentUser();
    const metadata = await this.services.readInviteMetadataViaApi(
      record.inviteId,
      tokenProvider,
      {},
    );
    tokenProvider.assertCurrentUser();
    const { inviteId, matchId, actorUid, operationId } = record;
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
      const delivery = this.getRematchEndDelivery(record.loginUid, inviteId);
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
    let response;
    try {
      response = await this.services.endRematchViaApi(
        {
          operationId,
          inviteId,
          ...(pending && { pendingMatchId: matchId }),
        },
        tokenProvider,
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
    if (context && this.live) {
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
    return this.getRematchEndDelivery(
      context.loginUid,
      context.inviteId,
    ).accept({
      loginUid: context.loginUid,
      inviteId: context.inviteId,
      matchId: context.matchId,
      actorUid: context.actorUid,
      cancelPending,
      operationId: crypto.randomUUID(),
    });
  }

  public sendRematchProposal(onAccepted?: () => void): boolean {
    const writableContext = this.requireWritableContext(
      undefined,
      "sendRematchProposal",
    );
    if (
      !writableContext ||
      writableContext.role === "watch" ||
      this.pendingRematchProposal
    ) {
      return false;
    }
    const {
      inviteId,
      loginUid,
      role,
      matchId: previousMatchId,
    } = writableContext;
    const sessionGuard = this.createMatchContextGuard(
      inviteId,
      previousMatchId,
    );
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
      this.latestInvite && !end.pending
        ? getNextRematchProposalIndex(this.latestInvite, role)
        : null;
    const targetIndex = nextProposalIndex();
    if (targetIndex === null) return false;

    onAccepted?.();
    const previousMatchPair =
      this.getCachedHistoricalMatchPair(previousMatchId);
    const proposal = {
      contextId: writableContext.contextId,
      operationId: crypto.randomUUID(),
    };
    this.pendingRematchProposal = proposal;

    void (async () => {
      await this.flushPendingMoves(writableContext);
      tokenProvider.assertCurrentUser();
      if (this.pendingRematchProposal !== proposal) return;
      if (nextProposalIndex() !== targetIndex) {
        this.pendingRematchProposal = null;
        this.live?.refreshRematch();
        return;
      }
      const { match, matchId, actorUid, rematches } =
        await this.services.proposeRematchViaApi(
          {
            operationId: proposal.operationId,
            inviteId,
            emojiId: this.services.getPlayersEmojiId(),
            aura: this.services.storage.getPlayerEmojiAura("none"),
          },
          tokenProvider,
        );
      this.notifyNavigationGamesChanged();
      if (this.pendingRematchProposal === proposal) {
        this.pendingRematchProposal = null;
      }
      tokenProvider.assertCurrentUser();
      if (!sessionGuard()) return;
      const previous = this.live;
      if (!previous) return;
      const metadata = previous.metadataState;
      metadata.confirmRematches(actorUid, rematches);
      if (this.rematchSeriesEndIsIndicated()) {
        previous.applyMetadata(metadata.snapshot);
        previous.metadata?.requestRefresh();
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
    })().catch((error) => {
      if (this.pendingRematchProposal === proposal) {
        this.pendingRematchProposal = null;
      }
      if (!sessionGuard()) {
        return;
      }
      this.live?.metadata?.requestRefresh();
      if (this.rematchSeriesEndIsIndicated()) return;
      this.live?.refreshRematch();
      if (!sessionGuard()) {
        return;
      }
      this.services.console.error("Error updating match and rematches:", error);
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

  private pendingRematchIndexForCurrentPlayer(
    approvedLength: number,
  ): number | null {
    const actorUid = this.getSameProfilePlayerUid();
    if (!this.latestInvite || !actorUid || this.rematchSeriesEndIsIndicated()) {
      return null;
    }
    if (this.latestInvite.hostId === actorUid) {
      return this.latestInvite.hostRematches.indices[approvedLength] ?? null;
    }
    if (this.latestInvite.guestId === actorUid) {
      return this.latestInvite.guestRematches.indices[approvedLength] ?? null;
    }
    return null;
  }

  public getRematchSeriesDescriptor(): RematchSeriesDescriptor | null {
    if (!this.live) return null;
    const { inviteId, matchId: activeMatchId } = this.live.context;
    const approvedIndices = getApprovedRematchIndices(this.live.invite);
    const pendingIndex = this.pendingRematchIndexForCurrentPlayer(
      approvedIndices.length,
    );
    const activeMatchIndex = parseInviteMatchIndex(inviteId, activeMatchId);
    const isEnded = !!this.rematchSeriesEndIsIndicated();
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

  public getSameProfileColorForMatch(matchId: string) {
    const uid = this.getSameProfilePlayerUid();
    return uid ? this.getPlayerColorForMatch(matchId, uid) : null;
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

  public getCachedHistoricalMatchPair(
    matchId: string,
  ): HistoricalMatchPair | null {
    return this.live?.context.matchId === matchId
      ? this.live.board.pair()
      : null;
  }

  public getOpponentId(actorUidOverride?: string | null): string {
    const actorUid = actorUidOverride ?? this.getSameProfilePlayerUid();
    if (!this.latestInvite || !actorUid) {
      return "";
    }

    if (this.latestInvite.hostId === actorUid) {
      return this.latestInvite.guestId ?? "";
    } else {
      return this.latestInvite.hostId ?? "";
    }
  }

  public async startTimer(): Promise<StartMatchTimerResponse | { ok: false }> {
    try {
      await this.ensureAuthenticated();
      const writableContext = this.requireWritableContext(
        undefined,
        "startTimer",
      );
      if (!writableContext) {
        return { ok: false };
      }
      const opponentId = this.getOpponentId(writableContext.actorUid);
      const tokenProvider = this.getUserBoundAuthTokenProvider(
        writableContext.loginUid,
      );
      await this.flushPendingMoves(writableContext);
      tokenProvider.assertCurrentUser();
      return this.services.startMatchTimerViaApi(
        {
          playerId: writableContext.actorUid,
          opponentId,
          matchId: writableContext.matchId,
          inviteId: writableContext.inviteId,
        },
        tokenProvider,
      );
    } catch (error) {
      this.services.console.error("Error starting a timer:", error);
      throw error;
    }
  }

  private async readMatchEndAfterError(
    { inviteId, matchId, actorUid }: WritableMatchRuntimeContext,
    opponentId: string,
    tokenProvider: ReturnType<typeof createUserBoundAuthTokenProvider>,
  ) {
    tokenProvider.assertCurrentUser();
    const { snapshot } = await this.services.readMatchSyncViaApi(
      inviteId,
      matchId,
      tokenProvider,
    );
    tokenProvider.assertCurrentUser();
    const players = [snapshot.hostPlayerId, snapshot.guestPlayerId];
    if (
      snapshot.inviteId !== inviteId ||
      snapshot.matchId !== matchId ||
      !opponentId ||
      !players.includes(actorUid) ||
      !players.includes(opponentId)
    )
      return null;
    const actor =
      snapshot.hostPlayerId === actorUid
        ? snapshot.hostMatch
        : snapshot.guestMatch;
    return actor && { actor, phase: matchPairState(snapshot) };
  }

  public async claimVictoryByTimer(): Promise<
    ClaimMatchVictoryByTimerResponse | { ok: false }
  > {
    const context = this.requireWritableContext(
      undefined,
      "claimVictoryByTimer",
    );
    if (!context) return { ok: false };
    try {
      await this.ensureAuthenticated();
      if (this.activeContext !== context) return { ok: false };
      const opponentId = this.getOpponentId(context.actorUid);
      const tokenProvider = this.getUserBoundAuthTokenProvider(
        context.loginUid,
      );
      await this.flushPendingMoves(context);
      tokenProvider.assertCurrentUser();
      let cancelEnd: (() => void) | undefined;
      const claim = this.services
        .claimMatchVictoryByTimerViaApi(
          {
            playerId: context.actorUid,
            opponentId,
            matchId: context.matchId,
            inviteId: context.inviteId,
          },
          tokenProvider,
        )
        .catch(async (error: unknown) => {
          if (cancelEnd) {
            const result = await this.readMatchEndAfterError(
              context,
              opponentId,
              tokenProvider,
            ).catch(() => null);
            if (result?.phase === "ongoing") cancelEnd();
          }
          throw error;
        });
      cancelEnd = this.wagerClient.trackMatchEnd(context, claim);
      return claim;
    } catch (error) {
      this.services.console.error("Error claiming victory by timer:", error);
      throw error;
    }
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

  public async finishMatch(won: boolean): Promise<void> {
    const context = this.requireWritableContext(undefined, "finishMatch");
    if (!context) return;
    const surrender = this.pendingSurrenders.get(
      moveDeliveryStorageKey(moveScope(context)),
    );
    const legacy = serverSettlesMatches ? null : this.resolveWagerOutcome(won);
    const write =
      surrender?.promise ??
      legacy ??
      this.flushPendingMoves(context, { requireCurrentContext: false });
    const cancelEnd = this.wagerClient.trackMatchEnd(context, write);
    if (surrender && cancelEnd) surrender.cancelEnd = cancelEnd;
    if (legacy) {
      await Promise.allSettled([
        legacy,
        ...(this.isAutomatch() ? [this.updateRatings()] : []),
      ]);
      return;
    }
    const token = this.getUserBoundAuthTokenProvider(context.loginUid);
    if ((await write) === false) return;
    token.assertCurrentUser();
    if (
      context !== this.activeContext ||
      !this.isSessionEpochActive(context.sessionEpoch)
    )
      return;
    const eventId = this.getCurrentInviteEventId();
    if (eventId) this.eventClient.refreshAfterMatch(eventId);
    this.notifyNavigationGamesChanged();
  }

  public async updateRatings(): Promise<RatingUpdateResponse> {
    let retainRecovery = false;
    let recovering = false;
    let releaseRecovery = () => {};
    try {
      const currentContext = this.requireWritableContext(
        undefined,
        "updateRatings",
      );
      if (!currentContext) {
        return { ok: false };
      }
      const writableContext = { ...currentContext };
      const opponentId = this.getOpponentId(writableContext.actorUid);
      const eventId = this.getCurrentInviteEventId();
      const completionKey = moveDeliveryStorageKey(moveScope(writableContext));
      const pendingSurrender =
        this.pendingSurrenders.get(completionKey)?.promise;
      const tokenProvider = this.getUserBoundAuthTokenProvider(
        writableContext.loginUid,
      );
      const existingCompletion =
        this.pendingMatchCompletions.get(completionKey);
      if (existingCompletion) {
        try {
          existingCompletion.assertCurrentUser();
          if (pendingSurrender || existingCompletion.isInFlight())
            return { ok: true, skipped: true };
        } catch {}
        this.pendingMatchCompletions.delete(completionKey);
      }
      const submit = async () => {
        tokenProvider.assertCurrentUser();
        if (eventId) {
          void this.eventClient
            .syncEventStateAfterMatch(eventId, writableContext.matchId)
            .catch((error) => {
              this.services.console.error(
                "Error progressing event after match:",
                error,
              );
            });
        }
        const response = await this.services.updateRatingsViaApi(
          {
            playerId: writableContext.actorUid,
            inviteId: writableContext.inviteId,
            matchId: writableContext.matchId,
            opponentId,
          },
          tokenProvider,
          {
            shouldRetry: () =>
              this.auth.currentUser?.uid === writableContext.loginUid,
          },
        );
        if (response.ok && !("skipped" in response)) releaseRecovery();
        this.notifyNavigationGamesChanged();
        return response;
      };
      let terminalConfirmed = false;
      const observe = (snapshot: MatchSyncSnapshot) => {
        try {
          tokenProvider.assertCurrentUser();
        } catch {
          releaseRecovery();
          return;
        }
        const participants = [snapshot.hostPlayerId, snapshot.guestPlayerId];
        if (
          snapshot.inviteId !== writableContext.inviteId ||
          snapshot.matchId !== writableContext.matchId ||
          !participants.includes(writableContext.actorUid) ||
          !participants.includes(opponentId) ||
          !isCompletedMatchPair(snapshot)
        )
          return;
        terminalConfirmed = true;
        if (!retainRecovery || recovering) return;
        recovering = true;
        void submit()
          .catch((error) => {
            this.services.console.error(
              "Error recovering match completion:",
              error,
            );
          })
          .finally(() => {
            recovering = false;
          });
      };
      releaseRecovery = () => {
        if (
          this.pendingMatchCompletions.get(completionKey)?.observe === observe
        )
          this.pendingMatchCompletions.delete(completionKey);
      };
      if (pendingSurrender) {
        this.pendingMatchCompletions.set(completionKey, {
          assertCurrentUser: tokenProvider.assertCurrentUser,
          isInFlight: () => !retainRecovery || recovering,
          observe,
        });
        const snapshot = this.live?.board.snapshot;
        if (snapshot) observe(snapshot);
      }
      await this.ensureAuthenticated();
      await this.flushPendingMoves(writableContext, {
        requireCurrentContext: false,
      });
      try {
        await pendingSurrender;
      } catch (error) {
        tokenProvider.assertCurrentUser();
        retainRecovery = true;
        if (!terminalConfirmed) throw error;
        recovering = true;
      }
      return await submit();
    } catch (error) {
      this.services.console.error("Error updating ratings:", error);
      throw error;
    } finally {
      recovering = false;
      if (!retainRecovery) releaseRecovery();
    }
  }

  public updateEmoji(
    newId: number,
    matchOnly: boolean,
    aura: Aura | undefined,
  ): void {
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
            isPlayerProfile(profile) &&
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
      return this.getPlayerProfileWithRetry(uid, isHydrationActive);
    };
    request.done = loadProfile()
      .then((profile) => {
        if (
          !profile ||
          !isHydrationActive() ||
          (canUseInitialIdentity && this.auth.currentUser !== initialUser)
        ) {
          return;
        }
        try {
          if (!canApplyProfile()) return;
        } catch {
          return;
        }
        this.services.didGetPlayerProfile(profile, uid, true);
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

  public updateProfileMons(mons: SelectedMons | null): void {
    this.profileClient.updateProfileMons(mons);
  }

  public updateCardStickers(stickers: StickerMap): void {
    this.profileClient.updateCardStickers(stickers);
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
    if (!this.myMatch) {
      return false;
    }
    const writableContext = this.requireWritableContext(
      this.activeContext?.matchId ?? null,
      "surrender",
    );
    if (!writableContext) {
      return false;
    }
    const { inviteId, matchId, actorUid, loginUid, contextId, sessionEpoch } =
      writableContext;
    const scope = moveScope(writableContext);
    const matchGuard = this.createMatchContextGuard(inviteId, matchId);
    let tokenProvider: AuthTokenProvider & {
      readonly assertCurrentUser: () => void;
    };
    try {
      tokenProvider = this.getUserBoundAuthTokenProvider(loginUid);
      tokenProvider.assertCurrentUser();
    } catch {
      return false;
    }
    const requestIsCurrent = (): boolean => {
      if (!matchGuard()) return false;
      try {
        tokenProvider.assertCurrentUser();
        return true;
      } catch {
        return false;
      }
    };
    const opponentId = this.getOpponentId(actorUid);
    this.myMatch.status = "surrendered";
    const surrenderKey = moveDeliveryStorageKey(scope);
    const pending = this.flushPendingMoves(writableContext, {
      requireCurrentContext: false,
    })
      .then(() =>
        this.services
          .surrenderMatchViaApi(
            { inviteId, matchId, playerId: actorUid },
            tokenProvider,
          )
          .then(() => true)
          .catch(async (error) => {
            const result = await this.readMatchEndAfterError(
              writableContext,
              opponentId,
              tokenProvider,
            );
            if (result?.phase === "ongoing") attempt.cancelEnd?.();
            if (result?.phase !== "completed") throw error;
            return result.actor.status === "surrendered";
          }),
      )
      .then((surrendered) => {
        tokenProvider.assertCurrentUser();
        if (!surrendered) {
          this.journals.recover(scope);
          return false;
        }
        this.journals.confirmSurrender(scope);
        if (!requestIsCurrent()) {
          this.journals.recover(scope);
          return false;
        }
        this.logContextEvent("ctx.write.success", {
          reason: "surrender",
          inviteId,
          matchId,
          actorUid,
          contextId,
          sessionEpoch,
        });
        return true;
      });
    const attempt: PendingSurrender = { promise: pending };
    this.pendingSurrenders.set(surrenderKey, attempt);
    void pending
      .catch((error) => {
        if (!requestIsCurrent()) return;
        this.logContextEvent("ctx.write.fail", {
          reason: "surrender",
          inviteId,
          matchId,
          actorUid,
          contextId,
          sessionEpoch,
          error: error instanceof Error ? error.message : String(error),
        });
        this.live?.recover(requestIsCurrent);
      })
      .finally(() => {
        if (this.pendingSurrenders.get(surrenderKey) === attempt)
          this.pendingSurrenders.delete(surrenderKey);
      });
    return true;
  }

  private async flushPendingMoves(
    context: MatchRuntimeContext & { actorUid: string },
    { requireCurrentContext = true }: { requireCurrentContext?: boolean } = {},
  ): Promise<void> {
    await flushMoves(this.journals.find(moveScope(context)));
    if (
      (requireCurrentContext &&
        !this.isContextActive(context.contextId, context.sessionEpoch)) ||
      !this.isCurrentAuthUser(context.loginUid)
    ) {
      throw new GameplayApiError("aborted", "request-aborted");
    }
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
      !this.latestInvite ||
      !context.canWrite ||
      !context.actorUid ||
      this.pendingRematchProposal?.contextId === context.contextId
    )
      return null;
    const target = this.getLatestMatchIdForActor(
      context.inviteId,
      this.latestInvite,
      context.actorUid,
    );
    return { ...target, switching: target.matchId !== context.matchId };
  }

  public connectToGame(uid: string, inviteId: string, autojoin: boolean): void {
    const existing =
      this.live?.context.loginUid === uid &&
      this.live.context.inviteId === inviteId
        ? this.live
        : null;
    if (existing?.deferAdmission()) return;
    const pendingCreation = this.pendingInviteCreation?.inviteId === inviteId;
    const cachedMetadata = existing?.metadataState ?? null;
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
    const admission = createMatchAdmission({
      user,
      inviteId,
      autojoin,
      tokenProvider,
      cachedMetadata,
      services: this.services,
      automatch: this.automatchClient,
      moves: this.journals.beginRecovery(uid, inviteId),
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
              return this.connectToGame(uid, inviteId, false);
            case "unavailable":
              this.showAdmissionFailure(inviteId);
              return;
            case "ready":
              return this.installMatch(result.value, uid, admission.active);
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
        if (existing?.manualJoinPending && !existing.needsRefresh)
          existing.manualJoinPending = false;
      });
  }

  private installMatch(
    admitted: AdmittedMatch,
    loginUid: string,
    active: () => boolean,
  ) {
    const { match, viewer, actorUid } = admitted;
    const { inviteId, matchId } = match;
    const previous = this.live;
    const previousMatchId = previous?.context.matchId ?? null;
    const nextRecoveryAt =
      previous &&
      previous.context.inviteId === inviteId &&
      previousMatchId === matchId &&
      previous.context.actorUid === actorUid &&
      previous.context.loginUid === loginUid
        ? previous.nextRecoveryAt
        : 0;
    this.detachMatchSession({ inviteId, loginUid });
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
      admitted,
      "connect-to-game",
      admitted.reuseInitialIdentity,
      nextRecoveryAt,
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
      this.services.didFindInviteThatCanBeJoined();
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
          emojiId: this.services.getPlayersEmojiId(),
          aura: this.services.storage.getPlayerEmojiAura("none"),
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
