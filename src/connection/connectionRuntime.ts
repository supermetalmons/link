import {
  classifyGameReadFailure,
  createMatchAdmission,
  type AdmittedMatch,
} from "./matchAdmission";
import { beginMoveRecovery } from "./moveRecovery";
import { LiveMatchSession } from "./liveMatchSession";
import type {
  CardBackgroundId,
  CardSubtitleId,
  ProfileCounter,
  SelectedMons,
  StickerMap,
} from "@mons/shared/appearance";
import type { Aura } from "@mons/shared/appearance";
import type { SessionUser } from "../session/sessionAuth";
import { invalidateInitialIdentity } from "../services/initialIdentityBootstrap";
import type {
  Match,
  OwnMatchUpdate,
  Invite,
  InviteReaction,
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
  MoveDelivery,
  moveDeliveryStorageKey,
  type MoveDeliveryScope,
  type MoveDeliveryStorage,
} from "./moveDelivery";
import {
  isUnconditionalRematchEnd,
  RematchEndDelivery,
  rematchEndDeliveryStorageKey,
  REMATCH_END_STORAGE_PREFIX,
  type PendingRematchEnd,
} from "./rematchEndDelivery";
import {
  getWagerState,
  setCurrentWagerMatch,
  setWagerState,
  syncCurrentWagerMatchState,
} from "../game/wagerState";
import {
  applyFrozenMaterialsDelta,
  computeAvailableMaterials,
  getFrozenMaterials,
  getFrozenMaterialsStatus,
  setFrozenMaterials,
  setFrozenMaterialsStatus,
} from "../services/wagerMaterialsService";
import { mineRockViaApi } from "../services/miningApi";
import { withdrawEventPrizeViaApi } from "../services/eventPrizeApi";
import {
  editUsernameViaApi,
  getProfileByIdViaApi,
  getProfileByLoginIdViaApi,
  readLeaderboardViaApi,
  resolveProfileIdsViaApi,
  updateProfileCustomizationViaApi,
} from "../services/profileApi";
import {
  acceptWagerProposalViaApi,
  cancelAutomatchViaApi,
  cancelWagerProposalViaApi,
  createInviteViaApi,
  createEventViaApi,
  declineWagerProposalViaApi,
  disqualifyEventMatchWinnersViaApi,
  joinEventViaApi,
  leaveEventViaApi,
  removeEventParticipantViaApi,
  removeNavigationGameViaApi,
  readEventSnapshotViaApi,
  readProfileEventPrizesViaApi,
  readNavigationGamesViaApi,
  readWagerFrozenViaApi,
  resolveWagerOutcomeViaApi,
  sendWagerProposalViaApi,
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
  isHistoricalMatchPair,
  normalizeHistoricalMatchRecord,
} from "@mons/shared/game-sessions";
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
  matchTimersEqual,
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
import { GameSocket } from "./gameSocket";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import { isCompletedMatchPair } from "./matchCompletion";
import { seedAutomatchGameBootstrap } from "../services/initialGameBootstrap";
import {
  createGameSocketProtocols,
  createMatchSyncSocketProtocols,
} from "../services/matchSyncApi";
import { readInviteWagersViaApi } from "../services/inviteWagersApi";
import { InviteMetadataState, rematchSeriesEqual } from "./inviteMetadataState";
import type {
  InviteMetadataSnapshot,
  InviteMetadataViewer,
} from "@mons/shared/invite-metadata";
import { createInviteMetadataSocketProtocols } from "../services/inviteMetadataApi";
import { MatchPresentationState } from "./matchPresentationState";
import type { MatchPresentation } from "@mons/shared/match-presentation";
import {
  createInviteReactionSocketProtocols,
  sendInviteReactionViaApi,
} from "../services/inviteReactionsApi";
import { startNavigationGamesPolling } from "./navigationGamesPoller";
import { EventClient, type EventSyncResponse } from "./eventClient";
import {
  EventUpdatesChannel,
  createEventUpdatesSocketProtocols,
} from "./eventUpdatesChannel";
import { WagerClient, type WagerOwner } from "./wagerClient";
import { ProfileClient } from "./profileClient";
import { AutomatchClient } from "./automatchClient";
import type { MatchRuntimeContext, InviteRole } from "./matchRuntimeContext";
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

export class Connection {
  private readonly services: ConnectionServices;
  private readonly auth: ConnectionServices["sessionAuth"];
  private readonly eventClient: EventClient;
  private readonly wagerClient: WagerClient;
  private readonly profileClient: ProfileClient;
  private readonly automatchClient: AutomatchClient;

  private inviteMetadataState: InviteMetadataState | null = null;
  private inviteMetadataViewer: InviteMetadataViewer | null = null;
  private admission: Pick<
    ReturnType<typeof createMatchAdmission>,
    "uid" | "reading" | "cancel"
  > | null = null;
  private nextMoveRecoveryAt = 0;
  private readonly live = new LiveMatchSession(
    (reason, contextId) =>
      this.logContextEvent("ctx.dispose", { reason, contextId }),
    (delta) => {
      if (delta === 1)
        this.services.incrementLifecycleCounter("connectionObservers");
      else this.services.decrementLifecycleCounter("connectionObservers");
    },
  );
  private matchPresentations = new Map<string, MatchPresentation>();

  private loginUid: string | null = null;
  private sameProfilePlayerUid: string | null = null;
  private sameProfileHydrationRequest: {
    uid: string;
    sessionEpoch: number;
    refreshRequested: boolean;
  } | null = null;

  private latestInvite: InviteMetadataSnapshot | null = null;
  private myMatch: Match | null = null;
  private observedMatchSnapshots: Map<string, Match> = new Map();
  private inviteId: string | null = null;
  private matchId: string | null = null;
  private activeContext: MatchRuntimeContext | null = null;
  private nextContextId = 1;

  private newInviteId = "";
  private didCreateNewGameInvite = false;
  private currentUid: string | null = "";
  private sessionEpoch = 0;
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
  private readonly moveDeliveries = new Map<string, MoveDelivery>();
  private readonly confirmedSurrenders = new Set<string>();
  private readonly pendingSurrenders = new Map<string, Promise<void>>();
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

  private registerObserverCleanup(
    contextId: number,
    key: string,
    cleanup: () => void,
  ): boolean {
    return this.live.observers.register(contextId, key, cleanup);
  }

  private unregisterObserverCleanup(contextId: number, key: string): void {
    this.live.observers.unregister(contextId, key);
  }

  private buildRuntimeContext(
    inviteId: string,
    matchId: string,
    loginUid: string,
    actorUid: string | null,
    role: InviteRole,
    canWrite: boolean,
    epoch: number,
  ): MatchRuntimeContext {
    return {
      contextId: this.nextContextId++,
      sessionEpoch: epoch,
      inviteId,
      matchId,
      loginUid,
      actorUid,
      role,
      canWrite,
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

  private createGameSocket(context: MatchRuntimeContext): GameSocket | null {
    const invite = this.latestInvite;
    if (invite?.inviteId !== context.inviteId) return null;
    let socketUser: SessionUser | null = null;
    return new GameSocket({
      inviteId: context.inviteId,
      matchId: context.matchId,
      hostId: invite.hostId,
      guestId: invite.guestId,
      canActAs: (playerId) =>
        context.canWrite &&
        context.actorUid === playerId &&
        socketUser !== null &&
        socketUser === this.auth.currentUser,
      createSocket: this.services.createSocket,
      getTokenRemainingMs: (token) => this.auth.getTokenRemainingMs(token),
      getProtocols: async (forceRefresh) => {
        const tokenProvider = this.getUserBoundAuthTokenProvider(
          context.loginUid,
        );
        const token = await tokenProvider(forceRefresh);
        tokenProvider.assertCurrentUser();
        socketUser = this.auth.currentUser;
        return createGameSocketProtocols(token);
      },
      isActive: () =>
        this.isContextActive(context.contextId, context.sessionEpoch) &&
        this.isCurrentAuthUser(context.loginUid),
      isOnline: () =>
        typeof this.services.navigator === "undefined" ||
        this.services.navigator.onLine,
      addWakeListener: this.addSocketWakeListener,
      setTimer: this.services.setTimer,
      clearTimer: this.services.clearTimer,
      random: Math.random,
    });
  }

  private activateContext(
    nextContext: MatchRuntimeContext,
    reason: string,
    reuseInitialIdentity = false,
  ): void {
    const previousContext = this.activeContext;
    if (
      previousContext &&
      previousContext.contextId !== nextContext.contextId
    ) {
      this.live.dispose(previousContext.contextId, `switch:${reason}`);
      this.stopObservingAllMatches();
    }
    this.activeContext = nextContext;
    this.live.socket = this.createGameSocket(nextContext);
    this.inviteId = nextContext.inviteId;
    this.matchId = nextContext.matchId;
    this.wagerClient.bindContext(nextContext);
    const writableActorUid = nextContext.canWrite ? nextContext.actorUid : null;
    this.setSameProfilePlayerUid(writableActorUid, reuseInitialIdentity);
    this.logContextEvent("ctx.activate", {
      reason,
      contextId: nextContext.contextId,
      sessionEpoch: nextContext.sessionEpoch,
      inviteId: nextContext.inviteId,
      matchId: nextContext.matchId,
      role: nextContext.role,
      actorUid: nextContext.actorUid,
      canWrite: nextContext.canWrite,
    });
  }

  private clearActiveContext(reason: string): void {
    const activeContext = this.activeContext;
    if (activeContext) {
      this.live.dispose(activeContext.contextId, reason);
    } else {
      this.logContextEvent("ctx.clear", {
        reason,
        contextId: null,
      });
    }
    this.activeContext = null;
    this.live.socket = null;
    this.inviteId = null;
    this.matchId = null;
    this.setSameProfilePlayerUid(null);
  }

  public getActiveContextSnapshot(): {
    inviteId: string;
    matchId: string;
    canWrite: boolean;
    contextId: number;
  } | null {
    const activeContext = this.activeContext;
    if (!activeContext) {
      return null;
    }
    return {
      inviteId: activeContext.inviteId,
      matchId: activeContext.matchId,
      canWrite: activeContext.canWrite,
      contextId: activeContext.contextId,
    };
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
      const inviteToReconnect = activeContext?.inviteId ?? this.inviteId;
      if (inviteToReconnect) {
        this.reconnectAfterMatchUpdateFailure(
          inviteToReconnect,
          this.createSessionGuard(),
        );
      }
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
    const epoch = this.sessionEpoch;
    const contextId = this.activeContext?.contextId ?? null;
    if (contextId === null && import.meta.env?.DEV) {
      this.services.console.warn(
        "createMatchContextGuard called without an active context",
        {
          inviteId,
          matchId,
          epoch,
        },
      );
    }
    return () => {
      if (!this.isSessionEpochActive(epoch)) {
        return false;
      }
      const activeContext = this.activeContext;
      const isActive =
        !!activeContext &&
        activeContext.inviteId === inviteId &&
        activeContext.matchId === matchId &&
        activeContext.contextId === contextId;
      if (!isActive && import.meta.env?.DEV) {
        this.services.console.log("stale-session-callback", {
          expectedEpoch: epoch,
          currentEpoch: this.sessionEpoch,
          expectedInviteId: inviteId,
          currentInviteId: activeContext?.inviteId ?? null,
          expectedMatchId: matchId,
          currentMatchId: activeContext?.matchId ?? null,
          expectedContextId: contextId,
          currentContextId: activeContext?.contextId ?? null,
        });
      }
      return isActive;
    };
  }

  private createWagerClient(): WagerClient {
    return new WagerClient({
      auth: this.auth,
      getActiveContext: () => this.activeContext,
      getWagerFeed: () => this.live.socket?.feed("wagers"),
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
      registerObserverCleanup: (contextId, key, cleanup) =>
        this.registerObserverCleanup(contextId, key, cleanup),
      unregisterObserverCleanup: (contextId, key) =>
        this.unregisterObserverCleanup(contextId, key),
      changeObserverCount: (delta) => {
        if (delta === 1)
          this.services.incrementLifecycleCounter("connectionObservers");
        else this.services.decrementLifecycleCounter("connectionObservers");
      },
      wagerStore: {
        getWagerState,
        setCurrentWagerMatch,
        setWagerState,
        syncCurrentWagerMatchState,
      },
      materialStore: {
        applyFrozenMaterialsDelta,
        computeAvailableMaterials,
        getFrozenMaterials,
        getFrozenMaterialsStatus,
        setFrozenMaterials,
        setFrozenMaterialsStatus,
      },
      mining: this.services.rocksMiningService,
      api: {
        resolveWagerOutcomeViaApi,
        sendWagerProposalViaApi,
        cancelWagerProposalViaApi,
        declineWagerProposalViaApi,
        acceptWagerProposalViaApi,
        readInviteWagersViaApi,
        readWagerFrozenViaApi,
      },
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

  public listenForReconnects() {
    if (typeof this.services.window !== "undefined") {
      this.services.window.addEventListener("online", () =>
        this.refreshMoveDeliveries(),
      );
      this.services.window.addEventListener("pageshow", () =>
        this.refreshMoveDeliveries(),
      );
      this.services.window.addEventListener("online", () =>
        this.refreshRematchEndDeliveries(),
      );
      this.services.window.addEventListener("pageshow", () =>
        this.refreshRematchEndDeliveries(),
      );
      this.services.document.addEventListener("visibilitychange", () => {
        if (this.services.document.visibilityState === "visible")
          this.refreshRematchEndDeliveries();
      });
    }
  }
  constructor(services: ConnectionServices) {
    this.services = services;
    this.auth = services.sessionAuth;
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
        getProfileByLoginIdViaApi,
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
    const sessionGuard = this.createSessionGuard();
    const inviteId = routeState.inviteId;
    const shouldAutojoin = autojoin || routeState.autojoin;
    this.signIn().then((uid) => {
      if (uid && sessionGuard()) {
        this.connectToGame(uid, inviteId, shouldAutojoin);
      } else {
        this.services.console.log("failed to get game info");
      }
    });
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
    const routeState = this.services.getCurrentRouteState();
    const sessionGuard = this.createSessionGuard();
    if (!this.latestInvite || this.activeContext?.canWrite) {
      return;
    }
    const inviteId = this.inviteId ?? routeState.inviteId;
    if (!inviteId) {
      return;
    }
    let role: InviteRole;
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
      role = resolution.role;
    } catch (error) {
      if (sessionGuard()) {
        this.services.console.error(
          "Failed to resolve signed-in invite role",
          error,
        );
      }
      return;
    }
    if (!sessionGuard()) {
      return;
    }
    if (role !== "watch") {
      await Promise.resolve();
      if (!sessionGuard()) {
        return;
      }
      const latestRoute = this.services.getCurrentRouteState();
      if (latestRoute.mode !== "invite" || latestRoute.inviteId !== inviteId) {
        return;
      }
      await this.services.transition(
        {
          ...latestRoute,
          autojoin: isAutoInviteId(inviteId),
        },
        { force: true },
      );
    }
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
    this.pendingRematchProposal = null;
    this.loginUid = null;
    this.setSameProfilePlayerUid(null);
    this.wagerClient.cleanupWagerObserver();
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
    this.cancelAdmission();
    this.detachMatchSession();
  }

  private detachMatchSession(preserveInvite?: WagerOwner): void {
    this.pendingRematchProposal = null;
    this.bumpSessionEpoch();
    this.clearActiveContext("detach-match-session");
    this.live.observers.clear("detach-match-session");
    this.cleanupInviteMetadataObserver();
    this.wagerClient.cleanupWagerObserver();
    this.cleanupInviteReactionObserver();
    this.stopObservingAllMatches();
    this.matchPresentations.clear();
    this.latestInvite = null;
    this.inviteMetadataState = null;
    this.inviteMetadataViewer = null;
    this.myMatch = null;
    this.inviteId = null;
    this.matchId = null;
    this.didCreateNewGameInvite = false;
    this.newInviteId = "";
    this.eventClient.reset({ preserveSnapshots: true });
    this.wagerClient.resetMatch(
      preserveInvite === undefined ? {} : { preserveInvite },
    );
  }

  public detachFromProfileSession(): void {
    this.pendingMatchCompletions.clear();
    this.loginUid = null;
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

  public subscribeToAuthChanges(
    callback: (uid: string | null) => void,
  ): () => void {
    this.services.incrementLifecycleCounter("connectionAuthSubscribers");
    const unsubscribe = this.auth.onAuthStateChanged(
      (user) => {
        const newUid = user?.uid ?? null;
        this.refreshMoveDeliveries();
        this.refreshRematchEndDeliveries();
        const context = this.activeContext;
        if (
          !user &&
          !this.auth.isStoppedForLogout &&
          context &&
          this.live.metadata &&
          this.isContextActive(context.contextId, context.sessionEpoch)
        ) {
          if (this.needsAdmissionRefresh(context))
            this.showAdmissionFailure(context.inviteId);
          else if (
            this.admission?.reading &&
            this.isOpenManualInvite(context)
          ) {
            this.detachFromMatchSession();
            this.services.setGameLoadStatus("unavailable");
          }
        }
        if (this.admission && newUid !== this.admission.uid) {
          this.cancelAdmission();
        }
        if (this.activeContext && newUid !== this.activeContext.loginUid) {
          this.cleanupInviteMetadataObserver();
          this.wagerClient.cleanupWagerObserver();
          this.cleanupInviteReactionObserver();
          this.stopObservingAllMatches();
        }
        const shouldClearWagerActor = this.wagerClient.handleAuthChange(newUid);
        if (newUid !== this.currentUid) {
          if (shouldClearWagerActor) {
            this.setSameProfilePlayerUid(null);
          }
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
          this.live.metadata?.channel.requestRefresh();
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
    const moves = this.moveDeliveries.get(
      moveDeliveryStorageKey({
        loginUid,
        inviteId,
        matchId: record.matchId,
        playerId: record.actorUid,
      }),
    );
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
    let moves = this.moveDeliveries.get(moveDeliveryStorageKey(scope));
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
      moves = this.getMoveDelivery(scope, snapshot.match as Match);
    }
    try {
      await moves.flush();
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "match-move-finished")
        throw error;
    }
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
      if (context)
        this.applyInviteMetadata(context, metadata.snapshot, metadata.viewer);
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
    if (context && this.inviteMetadataState) {
      this.inviteMetadataState.confirmRematches(
        response.actorUid,
        response.rematches,
      );
      this.applyInviteMetadata(context, this.inviteMetadataState.snapshot);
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
        this.maybeRefreshContextAfterRematchMetadata(writableContext);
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
      const metadata = this.inviteMetadataState;
      metadata?.confirmRematches(actorUid, rematches);
      if (this.rematchSeriesEndIsIndicated()) {
        if (metadata)
          this.applyInviteMetadata(writableContext, metadata.snapshot);
        this.live.metadata?.channel.requestRefresh();
        return;
      }
      this.cancelAdmission();
      this.myMatch = match;
      if (metadata) this.latestInvite = metadata.snapshot;
      const rematchContext = this.buildRuntimeContext(
        inviteId,
        matchId,
        loginUid,
        actorUid,
        role,
        true,
        this.sessionEpoch,
      );
      this.activateContext(rematchContext, "rematch-proposed");
      this.getMoveDelivery(
        { loginUid, inviteId, matchId, playerId: actorUid },
        match,
      );
      this.services.didJustCreateRematchProposalSuccessfully(
        matchId,
        match,
        previousMatchId,
        previousMatchPair,
      );
      this.ensureMatchSyncSubscription(rematchContext, []);
      this.maybeRefreshContextAfterRematchMetadata(rematchContext);
      this.wagerClient.updateWagerStateForCurrentMatch();
      if (this.wagerClient.hasConfirmedSnapshot())
        this.services.didReceiveInitialWagers();
      this.observeInviteReactions(rematchContext);
      this.observeInviteMetadata(rematchContext);
      this.wagerClient.observeWagers(rematchContext);
    })().catch((error) => {
      if (this.pendingRematchProposal === proposal) {
        this.pendingRematchProposal = null;
      }
      if (!sessionGuard()) {
        return;
      }
      this.live.metadata?.channel.requestRefresh();
      if (this.rematchSeriesEndIsIndicated()) return;
      this.maybeRefreshContextAfterRematchMetadata(writableContext);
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

  private oppositeColor(color: string): "white" | "black" | null {
    if (color === "white") {
      return "black";
    }
    if (color === "black") {
      return "white";
    }
    return null;
  }

  private rematchIndexFromMatchId(matchId: string): number | null {
    return parseInviteMatchIndex(this.inviteId, matchId);
  }

  private hostColorForRematchIndex(
    rematchIndex: number,
  ): "white" | "black" | null {
    if (!this.latestInvite) {
      return null;
    }
    const initialHostColor = this.latestInvite.hostColor;
    const oppositeInitialHostColor = this.oppositeColor(initialHostColor);
    if (!oppositeInitialHostColor) {
      return null;
    }
    const hostColor =
      rematchIndex % 2 === 0 ? initialHostColor : oppositeInitialHostColor;
    if (hostColor === "white" || hostColor === "black") {
      return hostColor;
    }
    return null;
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
    if (!this.latestInvite || !this.inviteId) {
      return null;
    }
    const approvedIndices = getApprovedRematchIndices(this.latestInvite);
    const pendingIndex = this.pendingRematchIndexForCurrentPlayer(
      approvedIndices.length,
    );
    const activeMatchId = this.matchId;
    const activeMatchIndex = activeMatchId
      ? this.rematchIndexFromMatchId(activeMatchId)
      : null;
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
      const matchId = index === 0 ? this.inviteId! : `${this.inviteId}${index}`;
      return {
        index,
        matchId,
        isActiveMatch: activeMatchId === matchId,
        isPendingResponse: pendingIndex === index,
      };
    });
    return {
      inviteId: this.inviteId,
      activeMatchId,
      activeMatchIndex,
      hasSeries: matches.length > 1,
      matches,
    };
  }

  public getHostColorForMatch(matchId: string): "white" | "black" | null {
    const rematchIndex = this.rematchIndexFromMatchId(matchId);
    if (rematchIndex === null) {
      return null;
    }
    return this.hostColorForRematchIndex(rematchIndex);
  }

  public matchBelongsToCurrentInvite(matchId: string): boolean {
    return this.rematchIndexFromMatchId(matchId) !== null;
  }

  public getSameProfileColorForMatch(
    matchId: string,
  ): "white" | "black" | null {
    const actorUid = this.getSameProfilePlayerUid();
    if (!this.latestInvite || !actorUid || !matchId) {
      return null;
    }
    const hostColor = this.getHostColorForMatch(matchId);
    if (!hostColor) {
      return null;
    }
    const guestColor = this.oppositeColor(hostColor);
    if (!guestColor) {
      return null;
    }
    if (this.latestInvite.hostId === actorUid) {
      return hostColor;
    }
    if (this.latestInvite.guestId === actorUid) {
      return guestColor;
    }
    return null;
  }

  public getPlayerColorForMatch(
    matchId: string,
    playerUid: string,
  ): "white" | "black" | null {
    if (!this.latestInvite || !playerUid) {
      return null;
    }
    const hostColor = this.getHostColorForMatch(matchId);
    if (!hostColor) {
      return null;
    }
    const guestColor = this.oppositeColor(hostColor);
    if (!guestColor) {
      return null;
    }
    if (playerUid === this.latestInvite.hostId) {
      return hostColor;
    }
    if (playerUid === this.latestInvite.guestId) {
      return guestColor;
    }
    return null;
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
    if (!this.latestInvite || !matchId) {
      return null;
    }
    const hostPlayerId = this.latestInvite.hostId;
    const guestPlayerId = this.latestInvite.guestId ?? null;
    let hostMatch =
      this.observedMatchSnapshots.get(`${matchId}_${hostPlayerId}`) ?? null;
    let guestMatch = guestPlayerId
      ? (this.observedMatchSnapshots.get(`${matchId}_${guestPlayerId}`) ?? null)
      : null;

    const cachedActorUid = this.getSameProfilePlayerUid();
    if (this.myMatch && this.matchId === matchId && cachedActorUid) {
      if (!hostMatch && cachedActorUid === hostPlayerId) {
        hostMatch = this.myMatch;
      }
      if (!guestMatch && guestPlayerId && cachedActorUid === guestPlayerId) {
        guestMatch = this.myMatch;
      }
    }

    if (!hostMatch && !guestMatch) {
      return null;
    }
    const pair = {
      matchId,
      hostPlayerId,
      guestPlayerId,
      hostMatch: normalizeHistoricalMatchRecord(hostMatch),
      guestMatch: normalizeHistoricalMatchRecord(guestMatch),
    };
    return isHistoricalMatchPair(pair) ? pair : null;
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

  public async claimVictoryByTimer(): Promise<
    ClaimMatchVictoryByTimerResponse | { ok: false }
  > {
    try {
      await this.ensureAuthenticated();
      const writableContext = this.requireWritableContext(
        undefined,
        "claimVictoryByTimer",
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
      return this.services.claimMatchVictoryByTimerViaApi(
        {
          playerId: writableContext.actorUid,
          opponentId,
          matchId: writableContext.matchId,
          inviteId: writableContext.inviteId,
        },
        tokenProvider,
      );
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
      const completionKey = moveDeliveryStorageKey(
        this.moveDeliveryScope(writableContext),
      );
      const pendingSurrender = this.pendingSurrenders.get(completionKey);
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
        const snapshot = this.live.matches?.snapshot;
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
    const subscription = this.live.reactions;
    if (subscription?.contextId !== writableContext.contextId) return;
    const nextAura = aura ?? this.services.storage.getPlayerEmojiAura("none");
    subscription.presentation.update(newId, nextAura);
  }

  private rememberMatchPresentation(presentation: MatchPresentation): void {
    const key = `${presentation.matchId}/${presentation.actorUid}`;
    const previous = this.matchPresentations.get(key);
    if (!previous || presentation.revision > previous.revision) {
      this.matchPresentations.set(key, presentation);
    }
  }

  public getMatchPresentation(
    matchId: string,
    actorUid: string,
  ): MatchPresentation | null {
    const subscription = this.live.reactions;
    if (
      this.activeContext?.matchId === matchId &&
      subscription?.contextId === this.activeContext.contextId
    ) {
      const presentation =
        subscription.presentation.get(actorUid) ??
        this.matchPresentations.get(`${matchId}/${actorUid}`);
      if (presentation) return presentation;
      const match =
        this.activeContext.actorUid === actorUid
          ? this.myMatch
          : this.observedMatchSnapshots.get(`${matchId}_${actorUid}`);
      if (match) {
        return {
          matchId,
          actorUid,
          emojiId: match.emojiId,
          aura: match.aura ?? "none",
          revision: 0,
        };
      }
    }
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
      if (canUseInitialIdentity) {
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
    loadProfile()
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
    const subscription = this.live.reactions;
    if (
      !writableContext ||
      subscription?.contextId !== writableContext.contextId
    ) {
      return;
    }
    const inviteReaction: InviteReaction = {
      ...reaction,
      matchId: writableContext.matchId,
    };
    let tokenProvider: AuthTokenProvider;
    try {
      tokenProvider = this.getUserBoundAuthTokenProvider(
        writableContext.loginUid,
      );
    } catch {
      return;
    }
    void sendInviteReactionViaApi(
      writableContext.inviteId,
      inviteReaction,
      tokenProvider,
      { signal: subscription.channel.signal },
    ).catch((error) => {
      if (
        this.isContextActive(
          writableContext.contextId,
          writableContext.sessionEpoch,
        )
      ) {
        this.services.console.error("Error sending reaction:", error);
      }
    });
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
    const scope = this.moveDeliveryScope(writableContext);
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
            tokenProvider.assertCurrentUser();
            const { snapshot } = await this.services.readMatchSyncViaApi(
              inviteId,
              matchId,
              tokenProvider,
            );
            tokenProvider.assertCurrentUser();
            const actorMatch =
              snapshot.hostPlayerId === actorUid
                ? snapshot.hostMatch
                : snapshot.guestPlayerId === actorUid
                  ? snapshot.guestMatch
                  : null;
            if (
              snapshot.inviteId !== inviteId ||
              snapshot.matchId !== matchId ||
              !actorMatch ||
              !isCompletedMatchPair(snapshot)
            )
              throw error;
            return actorMatch.status === "surrendered";
          }),
      )
      .then((surrendered) => {
        tokenProvider.assertCurrentUser();
        if (!surrendered) {
          this.recoverMoveBoard(scope);
          return;
        }
        this.confirmedSurrenders.add(moveDeliveryStorageKey(scope));
        if (this.isCurrentMoveBoard(scope) && this.myMatch) {
          this.myMatch.status = "surrendered";
        }
        if (!requestIsCurrent()) {
          this.recoverMoveBoard(scope);
          return;
        }
        this.logContextEvent("ctx.write.success", {
          reason: "surrender",
          inviteId,
          matchId,
          actorUid,
          contextId,
          sessionEpoch,
        });
      });
    this.pendingSurrenders.set(surrenderKey, pending);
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
        this.reconnectAfterMatchUpdateFailure(inviteId, requestIsCurrent);
      })
      .finally(() => {
        if (this.pendingSurrenders.get(surrenderKey) === pending)
          this.pendingSurrenders.delete(surrenderKey);
      });
    return true;
  }

  private moveDeliveryScope(
    context: MatchRuntimeContext & { actorUid: string },
  ): MoveDeliveryScope {
    return {
      loginUid: context.loginUid,
      inviteId: context.inviteId,
      matchId: context.matchId,
      playerId: context.actorUid,
    };
  }

  private isCurrentMoveBoard(scope: MoveDeliveryScope): boolean {
    const active = this.activeContext;
    return (
      !!active &&
      active.loginUid === scope.loginUid &&
      active.inviteId === scope.inviteId &&
      active.matchId === scope.matchId &&
      active.actorUid === scope.playerId &&
      this.isCurrentAuthUser(scope.loginUid)
    );
  }

  private recoverMoveBoard(scope: MoveDeliveryScope): void {
    this.reconnectAfterMatchUpdateFailure(scope.inviteId, () =>
      this.isCurrentMoveBoard(scope),
    );
  }

  private getMoveDelivery(
    scope: MoveDeliveryScope,
    match: Pick<Match, "fen" | "flatMovesString" | "gameVariant">,
  ): MoveDelivery {
    const key = moveDeliveryStorageKey(scope);
    const existing = this.moveDeliveries.get(key);
    if (existing) return existing;
    let persistence: MoveDeliveryStorage | null = null;
    try {
      if (typeof this.services.window !== "undefined")
        persistence = this.services.window.sessionStorage;
    } catch {}
    const recoverBoard = () => this.recoverMoveBoard(scope);
    const delivery = new MoveDelivery(scope, match, {
      storage: persistence,
      isAuthorized: () => this.isCurrentAuthUser(scope.loginUid),
      isCurrentBoard: () => this.isCurrentMoveBoard(scope),
      isOnline: () =>
        typeof this.services.navigator === "undefined" ||
        this.services.navigator.onLine,
      submit: (request, options) =>
        this.services.submitMoveViaApi(
          request,
          this.getUserBoundAuthTokenProvider(scope.loginUid),
          {
            ...options,
            socket:
              this.activeContext?.loginUid === scope.loginUid &&
              this.live.socket?.canSubmitMove(scope)
                ? this.live.socket
                : null,
          },
        ),
      read: async (options) => {
        const response = await this.services.readMatchSnapshotViaApi(
          { playerId: scope.playerId, matchId: scope.matchId },
          options,
        );
        return response.match;
      },
      readDetachedMatch: async (signal) => {
        const provider = this.getUserBoundAuthTokenProvider(scope.loginUid);
        try {
          const { snapshot } = await this.services.readMatchSyncViaApi(
            scope.inviteId,
            scope.matchId,
            provider,
            { signal },
          );
          provider.assertCurrentUser();
          const match =
            scope.playerId === snapshot.hostPlayerId
              ? snapshot.hostMatch
              : scope.playerId === snapshot.guestPlayerId
                ? snapshot.guestMatch
                : null;
          return { kind: "snapshot", match };
        } catch (error) {
          provider.assertCurrentUser();
          return classifyGameReadFailure(error);
        }
      },
      onError: (error, kind) => {
        this.services.console.error("Move delivery:", kind, error);
        if (kind === "conflict") recoverBoard();
      },
      onRemoteAdvance: recoverBoard,
    });
    this.moveDeliveries.set(key, delivery);
    return delivery;
  }

  private async flushPendingMoves(
    context: MatchRuntimeContext & { actorUid: string },
    { requireCurrentContext = true }: { requireCurrentContext?: boolean } = {},
  ): Promise<void> {
    const delivery = this.moveDeliveries.get(
      moveDeliveryStorageKey(this.moveDeliveryScope(context)),
    );
    try {
      await delivery?.flush();
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "match-move-finished")
        throw error;
    }
    if (
      (requireCurrentContext &&
        !this.isContextActive(context.contextId, context.sessionEpoch)) ||
      !this.isCurrentAuthUser(context.loginUid)
    ) {
      throw new GameplayApiError("aborted", "request-aborted");
    }
  }

  private refreshMoveDeliveries(): void {
    for (const delivery of this.moveDeliveries.values()) {
      if (!this.isCurrentAuthUser(delivery.scope.loginUid)) delivery.pause();
      else if (delivery.hasPendingMoves) void delivery.refresh();
    }
  }

  private writableMoveTarget(expectedMatchId: string) {
    const context = this.requireWritableContext(expectedMatchId, "sendMove");
    const match = this.myMatch;
    if (
      !context ||
      context.sessionEpoch !== this.sessionEpoch ||
      !match ||
      match.status === "surrendered" ||
      !this.isCurrentAuthUser(context.loginUid)
    )
      return null;
    const scope = this.moveDeliveryScope(context);
    const delivery = this.getMoveDelivery(scope, match);
    const latest = delivery.latest;
    if (
      delivery.isConflicted ||
      latest.flatMovesString !== (match.flatMovesString ?? "") ||
      latest.fen !== match.fen
    ) {
      this.recoverMoveBoard(scope);
      return null;
    }
    return delivery.canEnqueue ? { context, match, delivery } : null;
  }

  public canSendMove(expectedMatchId: string): boolean {
    return (
      !!this.activeContext?.canWrite &&
      this.writableMoveTarget(expectedMatchId) !== null
    );
  }

  public sendMove(
    moveFen: string,
    newBoardFen: string,
    expectedMatchId: string,
  ): void {
    const writable = this.writableMoveTarget(expectedMatchId);
    if (!writable) return;
    const { context, match, delivery } = writable;
    try {
      const target = delivery.enqueue(moveFen, newBoardFen);
      match.fen = target.fen;
      match.flatMovesString = target.flatMovesString;
    } catch (error) {
      this.services.console.error("Move enqueue failed:", error);
      this.reconnectAfterMatchUpdateFailure(
        context.inviteId,
        this.createMatchContextGuard(context.inviteId, context.matchId),
      );
    }
  }

  private reconnectAfterMatchUpdateFailure(
    inviteId: string,
    sessionGuard: () => boolean,
  ): void {
    const context = this.activeContext;
    if (!context || context.inviteId !== inviteId || !sessionGuard()) return;
    if (this.live.metadata && context.canWrite)
      this.live.metadata.reconnectReason = "board";
    if (this.admission || this.deferAdmission(context.loginUid, inviteId))
      return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const attempt = {
      uid: context.loginUid,
      reading: false,
      cancel: () => {
        if (timer !== undefined) this.services.clearTimer(timer);
      },
    };
    this.admission = attempt;
    const reconnect = async () => {
      if (this.admission !== attempt) return;
      const uid = sessionGuard() ? await this.signIn() : undefined;
      if (this.admission !== attempt) return;
      this.admission = null;
      if (
        uid === context.loginUid &&
        context === this.activeContext &&
        sessionGuard()
      ) {
        this.nextMoveRecoveryAt = Date.now() + 3_000;
        this.connectToGame(uid, inviteId, false);
      }
    };
    const delay = this.nextMoveRecoveryAt - Date.now();
    if (delay > 0) timer = this.services.setTimer(reconnect, delay);
    else void reconnect();
  }

  public signInIfNeededAndConnectToGame(
    inviteId: string,
    autojoin: boolean,
  ): void {
    const sessionGuard = this.createSessionGuard();
    this.signIn().then((uid) => {
      if (uid && sessionGuard()) {
        this.connectToGame(uid, inviteId, autojoin);
      } else {
        this.services.console.log("failed to get game info");
      }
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

  private maybeRefreshContextAfterRematchMetadata(
    context: MatchRuntimeContext,
  ): void {
    if (!this.isContextActive(context.contextId, context.sessionEpoch)) return;
    const next = this.rematchTarget(context);
    if (!next) return;
    if (!next.switching) {
      if (
        !next.hasPendingProposal &&
        this.latestInvite?.guestId &&
        this.live.matches?.players.size === 0
      ) {
        this.observeMatch(
          this.getOpponentId(context.actorUid),
          context.matchId,
          context,
        );
      }
      return;
    }
    if (this.rematchSeriesEndIsIndicated()) this.stopObservingAllMatches();
    if (this.admission?.reading) return;
    this.logContextEvent("ctx.write.retry", {
      reason: "rematch-context-rotate",
      inviteId: context.inviteId,
      currentMatchId: context.matchId,
      nextMatchId: next.matchId,
      actorUid: context.actorUid,
      contextId: context.contextId,
      sessionEpoch: context.sessionEpoch,
    });
    this.connectToGame(context.loginUid, context.inviteId, false);
  }

  private deferAdmission(uid: string, inviteId: string): boolean {
    const context = this.activeContext;
    const channel = this.live.metadata?.channel;
    if (
      context?.loginUid !== uid ||
      context.inviteId !== inviteId ||
      !channel?.retryDelayMs ||
      !this.needsAdmissionRefresh(context)
    )
      return false;
    channel.requestRefresh();
    return true;
  }

  public connectToGame(uid: string, inviteId: string, autojoin: boolean): void {
    if (this.deferAdmission(uid, inviteId)) return;
    const pendingCreation = this.pendingInviteCreation?.inviteId === inviteId;
    const cachedMetadata =
      this.inviteMetadataState?.snapshot.inviteId === inviteId
        ? this.inviteMetadataState
        : null;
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
      moves: beginMoveRecovery(uid, inviteId, {
        deliveries: this.moveDeliveries,
        confirmedSurrenders: this.confirmedSurrenders,
        getDelivery: (scope, match) => this.getMoveDelivery(scope, match),
      }),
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
          this.live.metadata
        )
          this.live.metadata.reconnectReason ??= "invite";
        this.notifyNavigationGamesChanged();
      },
      isRematchEndPending: () => this.isRematchEndPending(inviteId, uid),
      reconcileRematchEnd: (invite) => this.reconcileRematchEnd(uid, invite),
      selectMatch: (invite, actorUid) =>
        this.getLatestMatchIdForActor(inviteId, invite, actorUid),
    });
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
        if (this.admission === admission) this.admission = null;
      });
  }

  private installMatch(
    admitted: AdmittedMatch,
    loginUid: string,
    active: () => boolean,
  ) {
    const { invite, match, metadata, viewer, actorUid, myMatch } = admitted;
    const { inviteId, matchId } = match;
    const previousMatchId = this.activeContext?.matchId ?? null;
    this.detachMatchSession({ inviteId, loginUid });
    if (!active()) return;
    this.loginUid = loginUid;
    this.latestInvite = invite;
    this.inviteMetadataState = metadata;
    this.inviteMetadataViewer = viewer;
    this.myMatch = myMatch;
    const context = this.buildRuntimeContext(
      inviteId,
      matchId,
      loginUid,
      actorUid,
      viewer.role,
      !!actorUid,
      this.sessionEpoch,
    );
    this.activateContext(
      context,
      "connect-to-game",
      admitted.reuseInitialIdentity,
    );
    this.live.start(admitted, {
      services: this.services,
      loginUid,
      previousMatchId,
      active,
      observe: (id, additional = []) =>
        this.observeMatch(id, matchId, context, match, additional, active),
      observePending: () =>
        this.ensureMatchSyncSubscription(context, [], match, active),
      rematchEnd: () => this.getRematchEndDelivery(loginUid, inviteId),
      updateWagers: () => this.wagerClient.updateWagerStateForCurrentMatch(),
      hasWagers: () => this.wagerClient.hasConfirmedSnapshot(),
      applyMetadata: () =>
        this.applyInviteMetadata(context, metadata.snapshot, viewer, true),
      observeMetadata: () =>
        this.observeInviteMetadata(context, metadata.snapshot),
      observeWagers: () => this.wagerClient.observeWagers(context),
      observeReactions: () => this.observeInviteReactions(context),
    });
  }

  private handleMissingInvite(
    uid: string,
    inviteId: string,
    pendingCreation = false,
  ): void {
    if (!pendingCreation) {
      if (isAutoInviteId(inviteId))
        this.automatchClient.reconcilePendingRequest(uid, inviteId, null);
      for (const delivery of this.moveDeliveries.values()) {
        if (
          delivery.scope.loginUid === uid &&
          delivery.scope.inviteId === inviteId &&
          delivery.hasPendingMoves
        )
          delivery.pause("invite-not-found");
      }
    }
    this.detachFromMatchSession();
    this.loginUid = uid;
    this.services.setGameLoadStatus(
      pendingCreation ? "unavailable" : "not-found",
    );
  }

  private showAdmissionFailure(
    inviteId: string,
    status: "retrying" | "unavailable" = "unavailable",
  ): boolean {
    const context = this.activeContext;
    if (context) {
      if (context.inviteId !== inviteId) return false;
      const { metadata, matches } = this.live;
      const reason = metadata?.reconnectReason;
      if (metadata && status === "unavailable") metadata.reconnectReason = null;
      if (matches) {
        if (status === "retrying") return false;
        const viewer = this.inviteMetadataViewer;
        if (
          reason !== "board" &&
          viewer?.role === context.role &&
          viewer.actorUid === context.actorUid &&
          !this.rematchTarget(context)?.switching
        )
          return false;
      } else {
        const guestSlotFilled =
          context.role === "watch" &&
          !!this.inviteMetadataState?.snapshot.guestId;
        if (!reason && !guestSlotFilled && !this.rematchSeriesEndIsIndicated())
          return false;
      }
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
    const context =
      this.activeContext?.inviteId === inviteId ? this.activeContext : null;
    const metadata = context && this.live.metadata;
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

    if (failure.kind === "retry" && metadata && context) {
      if (failure.rateLimited && this.latestInvite?.guestId === null)
        metadata.reconnectReason ??= "invite";
      if (this.needsAdmissionRefresh(context)) {
        metadata.channel.scheduleRefresh(failure.retryAfterMs);
        this.showAdmissionFailure(inviteId, "retrying");
        return;
      }
    }
    if (this.showAdmissionFailure(inviteId)) return;
    if (
      autojoin &&
      context &&
      this.isOpenManualInvite(context) &&
      this.isCurrentAuthUser(context.loginUid)
    ) {
      this.services.didFindInviteThatCanBeJoined();
    }
  }

  private isOpenManualInvite(context: MatchRuntimeContext): boolean {
    return (
      context.role === "watch" &&
      !isAutoInviteId(context.inviteId) &&
      this.latestInvite?.guestId === null &&
      this.latestInvite.hostId !== context.loginUid
    );
  }

  private needsAdmissionRefresh(context: MatchRuntimeContext): boolean {
    return !!(
      this.live.metadata?.reconnectReason ||
      this.rematchTarget(context)?.switching
    );
  }

  public tryNavigateWatchOnlyToLatestApprovedMatch(): boolean {
    if (!this.inviteId || !this.latestInvite) return false;
    const latestIndex = getLatestApprovedRematchIndex(this.latestInvite);
    const newMatchId = latestIndex
      ? this.inviteId + latestIndex.toString()
      : this.inviteId;
    if (newMatchId === this.matchId) return false;
    const activeContext = this.activeContext;
    if (activeContext?.canWrite || this.inviteMetadataViewer?.actorUid)
      return false;
    const loginUid = activeContext?.loginUid ?? this.loginUid;
    if (!loginUid) {
      this.logContextEvent("ctx.watch.navigate.blocked", {
        reason: "missing-login-uid",
        inviteId: this.inviteId,
        targetMatchId: newMatchId,
      });
      return false;
    }
    const nextWatchContext = this.buildRuntimeContext(
      this.inviteId,
      newMatchId,
      loginUid,
      null,
      "watch",
      false,
      this.sessionEpoch,
    );
    this.activateContext(nextWatchContext, "watch-only-rematch-nav");
    this.observeInviteReactions(nextWatchContext);
    this.observeInviteMetadata(nextWatchContext);
    this.wagerClient.observeWagers(nextWatchContext);
    this.wagerClient.updateWagerStateForCurrentMatch();
    this.stopObservingAllMatches();
    const { hostId, guestId } = this.latestInvite;
    this.observeMatch(
      hostId,
      newMatchId,
      nextWatchContext,
      undefined,
      guestId ? [guestId] : [],
    );
    return true;
  }

  public async createInvite(uid: string, inviteId: string): Promise<boolean> {
    try {
      const tokenProvider = this.getUserBoundAuthTokenProvider(uid);
      const response = await createInviteViaApi(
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

  private applyInviteMetadata(
    context: MatchRuntimeContext,
    snapshot: InviteMetadataSnapshot,
    viewer?: InviteMetadataViewer,
    notifyInitially = false,
  ): void {
    const state = this.inviteMetadataState;
    const previous = this.latestInvite;
    if (
      !state ||
      !previous ||
      !this.isContextActive(context.contextId, context.sessionEpoch) ||
      !this.isCurrentAuthUser(context.loginUid) ||
      !state.accept(snapshot)
    ) {
      return;
    }
    const viewerChanged =
      viewer &&
      (viewer.role !== this.inviteMetadataViewer?.role ||
        viewer.actorUid !== this.inviteMetadataViewer?.actorUid);
    if (viewer) this.inviteMetadataViewer = viewer;
    const next = state.snapshot;
    this.reconcileRematchEnd(context.loginUid, next);
    this.latestInvite = { ...next };
    this.automatchClient.reconcilePendingRequest(
      context.loginUid,
      context.inviteId,
      this.inviteMetadataViewer?.automatchOperationId ?? null,
    );
    if (
      isAutoInviteId(context.inviteId) &&
      next.automatchStateHint === "canceled" &&
      !next.guestId
    ) {
      void this.services.transitionToHome({
        forceMatchScopeReset: true,
        replace: true,
      });
      return;
    }
    const guestJoined = !previous.guestId && !!next.guestId;
    const refreshViewer = viewerChanged || (guestJoined && !context.canWrite);
    if (guestJoined && next.guestId && !refreshViewer) {
      this.live.socket?.pair(next.guestId);
      this.live.reactions?.channel.refresh();
      this.observeMatch(next.guestId, context.matchId, context);
    }
    const rematchesChanged =
      !rematchSeriesEqual(previous.hostRematches, next.hostRematches) ||
      !rematchSeriesEqual(previous.guestRematches, next.guestRematches);
    if (rematchSeriesEnded(next)) {
      if (notifyInitially || !rematchSeriesEnded(previous))
        this.services.didReceiveRematchesSeriesEndIndicator();
    } else if (
      !refreshViewer &&
      (rematchesChanged || notifyInitially) &&
      (next.hostRematches.indices.length || next.guestRematches.indices.length)
    ) {
      this.services.didUpdateRematchSeriesMetadata();
    }
    if (!this.isContextActive(context.contextId, context.sessionEpoch)) return;
    const metadata = this.live.metadata;
    if (refreshViewer || metadata?.reconnectReason) {
      if (!refreshViewer && this.admission?.reading) return;
      if (metadata && refreshViewer) metadata.reconnectReason ??= "invite";
      this.connectToGame(context.loginUid, context.inviteId, false);
    } else {
      this.maybeRefreshContextAfterRematchMetadata(context);
    }
  }

  private observeInviteMetadata(
    context: MatchRuntimeContext | null = this.activeContext,
    initialSnapshot?: InviteMetadataSnapshot,
  ): void {
    if (!context || !this.inviteMetadataState) return;
    if (this.live.metadata?.contextId === context.contextId) return;
    this.cleanupInviteMetadataObserver();
    const key = `invite-metadata:${context.inviteId}`;
    const isActive = () =>
      this.isContextActive(context.contextId, context.sessionEpoch) &&
      this.isCurrentAuthUser(context.loginUid);
    const needsHttpRefresh = () =>
      !this.admission?.reading && this.needsAdmissionRefresh(context);
    let initialized = initialSnapshot !== undefined;
    const channel = new this.services.InviteMetadataChannel({
      feed: this.live.socket?.feed("metadata"),
      inviteId: context.inviteId,
      needsHttpRefresh,
      ...(initialSnapshot === undefined ? {} : { initialSnapshot }),
      createSocket: this.services.createSocket,
      getTokenRemainingMs: (token) => this.auth.getTokenRemainingMs(token),
      getProtocols: async (forceRefresh) => {
        const tokenProvider = this.getUserBoundAuthTokenProvider(
          context.loginUid,
        );
        const token = await tokenProvider(forceRefresh);
        tokenProvider.assertCurrentUser();
        return createInviteMetadataSocketProtocols(token);
      },
      readMetadata: (signal) =>
        this.services.readInviteMetadataViaApi(
          context.inviteId,
          this.getUserBoundAuthTokenProvider(context.loginUid),
          { signal },
        ),
      isActive,
      isOnline: () =>
        typeof this.services.navigator === "undefined" ||
        this.services.navigator.onLine,
      isVisible: () =>
        typeof this.services.document === "undefined" ||
        this.services.document.visibilityState === "visible",
      addWakeListener: this.addSocketWakeListener,
      onSnapshot: (snapshot, viewer) => {
        if (
          !isActive() ||
          snapshot.revision < (this.inviteMetadataState?.snapshot.revision ?? 0)
        )
          return;
        const notifyInitially = !initialized;
        initialized = true;
        this.applyInviteMetadata(context, snapshot, viewer, notifyInitially);
      },
      onError: (error) => {
        if (isActive() && needsHttpRefresh()) {
          const failure = classifyGameReadFailure(error);
          if (failure.kind === "missing")
            return this.handleMissingInvite(context.loginUid, context.inviteId);
          if (failure.kind === "unavailable")
            this.showAdmissionFailure(context.inviteId);
        }
        this.services.console.error("Error receiving invite metadata:", error);
      },
      setTimer: this.services.setTimer,
      clearTimer: this.services.clearTimer,
      random: Math.random,
    });
    const stop = this.live.track(
      context.contextId,
      key,
      () => {
        channel.stop();
      },
      () => {
        if (this.live.metadata?.channel === channel) this.live.metadata = null;
      },
    );
    if (!stop) return;
    this.live.metadata = {
      contextId: context.contextId,
      channel,
      reconnectReason: null,
      stop,
    };
  }

  private observeInviteReactions(
    context: MatchRuntimeContext | null = this.activeContext,
  ) {
    if (!context) {
      return;
    }
    if (this.live.reactions?.contextId === context.contextId) return;
    this.cleanupInviteReactionObserver();
    const key = `invite-reactions:${context.inviteId}`;
    const isActive = () =>
      this.isContextActive(context.contextId, context.sessionEpoch) &&
      this.isCurrentAuthUser(context.loginUid);
    const presentation = new MatchPresentationState({
      matchId: context.matchId,
      actorUid: context.canWrite ? context.actorUid : null,
      isActive,
      load: async (signal) => {
        const response = await this.services.readMatchPresentationViaApi(
          context.inviteId,
          context.matchId,
          context.canWrite
            ? this.getUserBoundAuthTokenProvider(context.loginUid)
            : undefined,
          { signal },
        );
        if (isActive()) {
          for (const value of Object.values(response.presentation.players)) {
            this.rememberMatchPresentation(value);
          }
        }
        return response.presentation;
      },
      save: async (request, signal) => {
        const response = await this.services.updateMatchPresentationViaApi(
          context.inviteId,
          context.matchId,
          request,
          this.getUserBoundAuthTokenProvider(context.loginUid),
          { signal },
        );
        if (isActive()) this.rememberMatchPresentation(response.presentation);
        return response.presentation;
      },
      onChange: (actorUid) => {
        if (isActive())
          this.services.didReceiveMatchPresentationUpdate(
            context.matchId,
            actorUid,
          );
      },
      onError: (error) =>
        this.services.console.error("Error updating match appearance:", error),
    });
    const channel = new this.services.InviteReactionChannel({
      feed: this.live.socket?.feed("reaction"),
      inviteId: context.inviteId,
      matchId: context.matchId,
      createSocket: this.services.createSocket,
      getTokenRemainingMs: (token) => this.auth.getTokenRemainingMs(token),
      ...(context.canWrite
        ? {
            getProtocols: async (forceRefresh: boolean) => {
              const tokenProvider = this.getUserBoundAuthTokenProvider(
                context.loginUid,
              );
              const token = await tokenProvider(forceRefresh);
              tokenProvider.assertCurrentUser();
              return createInviteReactionSocketProtocols(token);
            },
          }
        : {}),
      isActive,
      isOnline: () =>
        typeof this.services.navigator === "undefined" ||
        this.services.navigator.onLine,
      canConnect: () =>
        !!this.latestInvite?.hostId && !!this.latestInvite?.guestId,
      addWakeListener: (listener) => {
        if (typeof this.services.window === "undefined") return () => undefined;
        const wake = () => {
          listener();
          void presentation.refresh();
        };
        const onVisibility = () => {
          if (this.services.document.visibilityState === "visible") wake();
        };
        this.services.window.addEventListener("online", wake);
        this.services.window.addEventListener("pageshow", wake);
        this.services.document.addEventListener(
          "visibilitychange",
          onVisibility,
        );
        return () => {
          this.services.window.removeEventListener("online", wake);
          this.services.window.removeEventListener("pageshow", wake);
          this.services.document.removeEventListener(
            "visibilitychange",
            onVisibility,
          );
        };
      },
      onInitialSnapshot: this.services.didRecoverInviteReactions,
      onReaction: this.services.didReceiveInviteReactionUpdate,
      onPresentationSnapshot: (snapshot) => {
        for (const value of Object.values(snapshot.players)) {
          this.rememberMatchPresentation(value);
        }
        presentation.acceptSnapshot(snapshot);
      },
      onPresentation: (value) => {
        this.rememberMatchPresentation(value);
        presentation.accept(value);
      },
      onError: (error) => {
        this.services.console.error("Error receiving reactions:", error);
        void presentation.refresh();
      },
      setTimer: this.services.setTimer,
      clearTimer: this.services.clearTimer,
      random: Math.random,
    });
    const stop = this.live.track(
      context.contextId,
      key,
      () => {
        presentation.stop();
        channel.stop();
      },
      () => {
        if (this.live.reactions?.channel === channel)
          this.live.reactions = null;
      },
    );
    if (!stop) return;
    this.live.reactions = {
      contextId: context.contextId,
      channel,
      presentation,
      stop,
    };

    if (!channel.usingSharedSocket) void presentation.refresh();
  }

  private cleanupInviteMetadataObserver() {
    this.live.metadata?.stop();
  }

  private cleanupInviteReactionObserver() {
    this.live.reactions?.stop();
  }

  private observeMatch(
    playerId: string,
    matchId: string,
    context: MatchRuntimeContext | null = this.activeContext,
    initialSnapshot?: MatchSyncSnapshot,
    additionalPlayerIds: string[] = [],
    isInitialSnapshotActive?: () => boolean,
  ): void {
    if (
      !context ||
      context.matchId !== matchId ||
      (context.canWrite && context.actorUid === playerId)
    )
      return;
    const isObserverActive = () =>
      this.isContextActive(context.contextId, context.sessionEpoch) &&
      this.isCurrentAuthUser(context.loginUid);
    if (!isObserverActive()) return;
    const subscription = this.live.matches;
    const observedPlayerIds = [
      ...new Set([playerId, ...additionalPlayerIds]),
    ].filter(
      (uid) =>
        subscription?.contextId !== context.contextId ||
        !subscription.players.has(uid),
    );
    if (!observedPlayerIds.length) return;
    this.ensureMatchSyncSubscription(
      context,
      observedPlayerIds,
      initialSnapshot,
      isInitialSnapshotActive,
    );
    if (
      !isObserverActive() ||
      (isInitialSnapshotActive && !isInitialSnapshotActive()) ||
      this.live.matches?.contextId !== context.contextId
    )
      return;
    for (const observedPlayerId of observedPlayerIds) {
      this.getPlayerProfileWithRetry(observedPlayerId, isObserverActive)
        .then((profile) => {
          if (!profile || !isObserverActive()) {
            return;
          }
          this.services.didGetPlayerProfile(profile, observedPlayerId, false);
        })
        .catch((error) => {
          if (!isObserverActive()) {
            return;
          }
          this.services.console.error("Error getting player profile:", error);
        });
    }
  }

  private ensureMatchSyncSubscription(
    context: MatchRuntimeContext,
    playerIds: readonly string[],
    initialSnapshot?: MatchSyncSnapshot,
    isInitialSnapshotActive?: () => boolean,
  ): void {
    const matchId = context.matchId;
    const isObserverActive = () =>
      this.isContextActive(context.contextId, context.sessionEpoch) &&
      this.isCurrentAuthUser(context.loginUid);
    if (!isObserverActive()) return;
    let subscription = this.live.matches;
    if (subscription?.contextId === context.contextId) {
      const addedPlayers = playerIds.filter(
        (playerId) => !subscription!.players.has(playerId),
      );
      if (!addedPlayers.length) return;
      for (const playerId of addedPlayers) subscription.players.add(playerId);
      const snapshot = subscription.snapshot;
      if (
        snapshot &&
        snapshot.hostPlayerId === this.latestInvite?.hostId &&
        snapshot.guestPlayerId === (this.latestInvite?.guestId ?? null) &&
        addedPlayers.every((playerId) =>
          playerId === snapshot.hostPlayerId
            ? snapshot.hostMatch !== null
            : playerId === snapshot.guestPlayerId &&
              snapshot.guestMatch !== null,
        )
      ) {
        this.applyMatchSyncSnapshot(context, snapshot, subscription.players);
      } else {
        subscription.channel.refresh();
      }
    } else {
      this.stopObservingAllMatches();
      const players = new Set(playerIds);
      const key = `match-sync:${matchId}`;
      const channel = new this.services.MatchSyncChannel({
        feed: this.live.socket?.feed("matches"),
        inviteId: context.inviteId,
        matchId,
        requiredPlayerIds: () => players,
        ...(initialSnapshot === undefined ? {} : { initialSnapshot }),
        createSocket: this.services.createSocket,
        getTokenRemainingMs: (token) => this.auth.getTokenRemainingMs(token),
        getProtocols: async (forceRefresh) => {
          const tokenProvider = this.getUserBoundAuthTokenProvider(
            context.loginUid,
          );
          const token = await tokenProvider(forceRefresh);
          tokenProvider.assertCurrentUser();
          return createMatchSyncSocketProtocols(token);
        },
        readMatches: (signal) =>
          this.services.readMatchSyncViaApi(
            context.inviteId,
            matchId,
            this.getUserBoundAuthTokenProvider(context.loginUid),
            { signal },
          ),
        isActive: isObserverActive,
        isOnline: () =>
          typeof this.services.navigator === "undefined" ||
          this.services.navigator.onLine,
        isVisible: () =>
          typeof this.services.document === "undefined" ||
          this.services.document.visibilityState === "visible",
        addWakeListener: this.addSocketWakeListener,
        onSnapshot: (snapshot) => {
          if (subscription?.contextId !== context.contextId) return;
          subscription.snapshot = snapshot;
          this.applyMatchSyncSnapshot(context, snapshot, players);
        },
        onError: (error) =>
          this.services.console.error("Error receiving matches:", error),
        setTimer: this.services.setTimer,
        clearTimer: this.services.clearTimer,
        random: Math.random,
      });
      const stop = this.live.track(
        context.contextId,
        key,
        () => {
          channel.stop();
        },
        () => {
          for (const uid of players)
            this.observedMatchSnapshots.delete(`${matchId}_${uid}`);
          if (this.live.matches?.channel === channel) this.live.matches = null;
        },
      );
      if (!stop) return;
      subscription = {
        contextId: context.contextId,
        channel,
        players,
        snapshot: initialSnapshot ?? null,
        stop,
      };
      this.live.matches = subscription;

      if (initialSnapshot) {
        this.applyMatchSyncSnapshot(
          context,
          initialSnapshot,
          players,
          isInitialSnapshotActive,
        );
        if (isInitialSnapshotActive && !isInitialSnapshotActive()) return;
      }
    }
  }

  private applyMatchSyncSnapshot(
    context: MatchRuntimeContext,
    snapshot: MatchSyncSnapshot,
    players: ReadonlySet<string>,
    isSnapshotActive?: () => boolean,
  ): void {
    const isActive = () =>
      this.isContextActive(context.contextId, context.sessionEpoch) &&
      this.isCurrentAuthUser(context.loginUid) &&
      (!isSnapshotActive || isSnapshotActive());
    if (
      !isActive() ||
      snapshot.inviteId !== context.inviteId ||
      snapshot.matchId !== context.matchId ||
      snapshot.hostPlayerId !== this.latestInvite?.hostId ||
      snapshot.guestPlayerId !== (this.latestInvite?.guestId ?? null)
    )
      return;
    const matchFor = (playerId: string) =>
      playerId === snapshot.hostPlayerId
        ? snapshot.hostMatch
        : playerId === snapshot.guestPlayerId
          ? snapshot.guestMatch
          : null;
    const matches = new Map<string, Match>();
    for (const playerId of players) {
      if (context.canWrite && context.actorUid === playerId) continue;
      const match = matchFor(playerId);
      const key = `${context.matchId}_${playerId}`;
      if (match) {
        this.observedMatchSnapshots.set(key, match);
        matches.set(playerId, match);
      } else {
        this.observedMatchSnapshots.delete(key);
      }
    }
    let ownUpdate: OwnMatchUpdate | undefined;
    if (context.canWrite && context.actorUid) {
      const key = moveDeliveryStorageKey({
        loginUid: context.loginUid,
        inviteId: context.inviteId,
        matchId: context.matchId,
        playerId: context.actorUid,
      });
      this.pendingMatchCompletions.get(key)?.observe(snapshot);
      const actor = matchFor(context.actorUid);
      const local = this.myMatch;
      if (actor && local && actor.color === local.color) {
        const movesAdvanced =
          this.moveDeliveries.get(key)?.acceptLiveAdvance(local, actor) ??
          false;
        if (
          movesAdvanced &&
          local.status !== "surrendered" &&
          this.live.metadata?.reconnectReason === "board" &&
          this.inviteMetadataViewer?.actorUid === context.actorUid &&
          !this.rematchTarget(context)?.switching
        ) {
          this.live.metadata.reconnectReason = null;
          this.cancelAdmission();
        }
        const status =
          local.status === "surrendered" ? local.status : actor.status;
        const timer =
          local.timer.state === "finished" ? local.timer : actor.timer;
        if (
          movesAdvanced ||
          status !== local.status ||
          !matchTimersEqual(timer, local.timer)
        ) {
          this.myMatch = { ...(movesAdvanced ? actor : local), status, timer };
          ownUpdate = { match: this.myMatch, movesAdvanced };
        }
      }
    }
    this.services.didReceiveMatchUpdates(
      matches,
      context.matchId,
      isActive,
      ownUpdate,
    );
  }

  private stopObservingAllMatches(): void {
    this.live.matches?.stop();
    this.observedMatchSnapshots.clear();
  }
}
