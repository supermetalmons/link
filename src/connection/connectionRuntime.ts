import { isAutoInviteId } from "@mons/shared/ids";
import { selectInviteMatch } from "@mons/shared/rematches";
import type { MatchPresentation } from "@mons/shared/match-presentation";
import type { RouteState } from "../navigation/routeState";
import type { SessionUser } from "../session/sessionAuth";
import type { ConnectionServices } from "./browserConnectionServices";
import type { AuthClient } from "./authClient";
import type { ProfileClient } from "./profileClient";
import type { EventClient } from "./eventClient";
import type { AutomatchClient } from "./automatchClient";
import type { InviteClient } from "./inviteClient";
import type { ConnectionEnvironment } from "./connectionEnvironment";
import type { GameSessionPresentation } from "@mons/shared/game-sessions";
import type { Invite, PlayerProfile } from "./connectionModels";
import { InviteMetadataState } from "./inviteMetadataState";
import { LiveMatchSession, type LiveMatchSeed } from "./liveMatchSession";
import { LiveMatchRound } from "./liveMatchRound";
import {
  classifyGameReadFailure,
  createMatchAdmission,
  type AdmittedMatch,
} from "./matchAdmission";
import { MatchClient } from "./matchClient";
import { MatchCommandDelivery } from "./matchCommandDelivery";
import { MatchPlayer } from "./matchPlayer";
import type { MatchRuntimeContext } from "./matchRuntimeContext";
import type {
  WagerClient,
  WagerClientDependencies,
  WagerOwner,
} from "./wagerClient";

type InviteRecovery = {
  inviteId: string;
  user: SessionUser | null;
};

type ActiveAdmission = Pick<
  ReturnType<typeof createMatchAdmission>,
  "uid" | "inviteId" | "reading" | "active" | "cancel"
> & { onRematchEnd?: (session: LiveMatchSession) => void };

type WagerSession = Pick<
  WagerClientDependencies,
  | "getActiveContext"
  | "getSessionEpoch"
  | "getSameProfilePlayerUid"
  | "requireWritableContext"
  | "createMatchContextGuard"
  | "isContextActive"
  | "isSessionEpochActive"
  | "getOpponentId"
  | "getWagerFeed"
  | "pendingProfileHydration"
>;
type SessionDependencies = Pick<
  ConnectionEnvironment,
  "addWakeListener" | "logContextEvent"
> & {
  authClient: Pick<
    AuthClient,
    | "signIn"
    | "isCurrentAuthUser"
    | "getUserBoundAuthTokenProvider"
    | "ensureAuthenticated"
  >;
  profileClient: Pick<
    ProfileClient,
    "getPlayerProfileWithRetry" | "updateStoredEmoji" | "resetProfile"
  >;
  inviteClient: Pick<
    InviteClient,
    | "hasPendingInviteCreationFor"
    | "waitForPendingInviteCreation"
    | "clearPendingCreation"
    | "resetMatch"
  >;
  automatchClient: Pick<
    AutomatchClient,
    "getPendingOperationId" | "reconcilePendingRequest"
  >;
  eventClient: Pick<EventClient, "refreshAfterMatch" | "reset">;
  notifyNavigationGamesChanged(): void;
  getLocalProfileId(): string | null;
  getPlayerPresentation(): GameSessionPresentation;
  createWagerClient(session: WagerSession): WagerClient;
};

export class Connection {
  private readonly services: ConnectionServices;
  private readonly auth: ConnectionServices["sessionAuth"];
  private readonly delivery: MatchCommandDelivery;

  private live: LiveMatchSession | null = null;

  private get activeContext() {
    return this.live?.context ?? null;
  }

  private admission: ActiveAdmission | null = null;
  private readonly matchPresentations = new Map<string, MatchPresentation>();
  private nextContextId = 1;
  private currentUid: string | null = null;
  private sessionEpoch = 0;
  private inviteRecovery: InviteRecovery | null = null;

  private readonly player: MatchPlayer;
  private readonly deps: SessionDependencies;
  readonly wagerClient: WagerClient;
  readonly matchClient: MatchClient;

  constructor(services: ConnectionServices, deps: SessionDependencies) {
    this.services = services;
    this.auth = services.sessionAuth;
    this.deps = deps;
    this.wagerClient = deps.createWagerClient({
      getSessionEpoch: () => this.sessionEpoch,
      getActiveContext: () => this.activeContext,
      getWagerFeed: () => this.live?.transport.socket.feed("wagers"),
      getSameProfilePlayerUid: () => this.player.uid,
      requireWritableContext: (matchId, reason) =>
        this.live?.board.resultPendingOrApplied
          ? null
          : this.matchClient.requireWritableContext(matchId, reason),
      createMatchContextGuard: (inviteId, matchId) =>
        this.createMatchContextGuard(inviteId, matchId),
      isContextActive: (id, epoch) => this.isContextActive(id, epoch),
      isSessionEpochActive: (epoch) => this.isSessionEpochActive(epoch),
      getOpponentId: (actor) => this.matchClient.getOpponentId(actor),
      pendingProfileHydration: () => this.player.pending,
    });
    const {
      authClient,
      profileClient,
      getLocalProfileId,
      getPlayerPresentation,
      notifyNavigationGamesChanged,
    } = deps;
    this.player = new MatchPlayer(services, {
      getSessionEpoch: () => this.sessionEpoch,
      getLocalProfileId,
      profiles: profileClient,
      observeMiningFrozen: (uid) => this.wagerClient.observeMiningFrozen(uid),
    });
    this.delivery = new MatchCommandDelivery({
      services,
      live: () => this.live,
      liveForInvite: (uid, inviteId) => this.liveForInvite(uid, inviteId),
      isAdmitting: () => !!this.admission,
      applyRematchEnd: (uid, inviteId, apply) =>
        this.applyRematchEnd(uid, inviteId, apply),
      tokenProvider: (uid) => authClient.getUserBoundAuthTokenProvider(uid),
      notifyNavigationGamesChanged,
    });
    this.matchClient = new MatchClient(services, {
      auth: authClient,
      profiles: profileClient,
      presentations: this.matchPresentations,
      getPlayerPresentation,
      notifyNavigationGamesChanged,
      live: () => this.live,
      isRematchEndPending: (inviteId) =>
        this.delivery.isRematchEndPending(inviteId),
      activateRematch: (context, seed, reason) => {
        if (reason === "rematch-proposed") this.cancelAdmission();
        return this.activateContext(
          this.buildRuntimeContext(context),
          seed,
          reason,
        );
      },
      logContextEvent: deps.logContextEvent,
    });
  }

  get lastLoginUid() {
    return this.currentUid;
  }

  private cancelAdmission() {
    this.live?.cancelRecovery();
    const previous = this.admission;
    this.admission = null;
    previous?.cancel();
    if (previous) this.delivery.schedulePruning();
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
      this.deps.logContextEvent("ctx.callback.stale_dropped", {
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
    const { admit, ...delivery } = this.delivery.forSession(context);
    const live = new LiveMatchSession(
      seed,
      {
        context,
        services: this.services,
        wagers: this.wagerClient,
        cache: this.matchPresentations,
        isCurrent: () =>
          this.activeContext === context && this.sessionEpoch === sessionEpoch,
        tokenProvider: () =>
          this.deps.authClient.getUserBoundAuthTokenProvider(loginUid),
        addWakeListener: this.deps.addWakeListener,
        profile: (uid, active) =>
          this.deps.profileClient.getPlayerProfileWithRetry(uid, active),
        ...delivery,
        ensureAuthenticated: () => this.deps.authClient.ensureAuthenticated(),
        isProfileActor: () => actorUid === this.player.uid,
        ratingProfile: () =>
          actorUid === this.player.uid
            ? this.currentVerifiedProfile
            : undefined,
        refreshAfterMatch: () => {
          const eventId = this.matchClient.getCurrentInviteEventId();
          if (eventId) this.deps.eventClient.refreshAfterMatch(eventId);
          this.deps.notifyNavigationGamesChanged();
        },
        logContextEvent: this.deps.logContextEvent,
        reconcile: (invite, viewer) => {
          this.delivery.observeInvite(loginUid, invite);
          this.deps.automatchClient.reconcilePendingRequest(
            loginUid,
            inviteId,
            viewer.automatchOperationId,
          );
        },
        target: () => this.rematchTarget(context),
        seriesEnded: () => !!this.matchClient.rematchSeriesEndIsIndicated(),
        admission: () => (this.admission?.active() ? this.admission : null),
        cancelAdmission: () => this.cancelAdmission(),
        signIn: () => this.deps.authClient.signIn(),
        reconnect: (replacement) => {
          if (!replacement)
            return this.connectToGame(loginUid, inviteId, false);
          this.delivery.replaceGuest(loginUid, replacement, () =>
            this.disposeLiveMatch("guest-changed"),
          );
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
    admit();
    this.wagerClient.bindContext(context);
    this.player.setActor(
      context.canWrite ? actorUid : null,
      reuseInitialIdentity,
    );
    this.deps.logContextEvent("ctx.activate", {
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
    this.player.cancelHydration();
    previous.dispose(verifiedReconnect);
    this.delivery.schedulePruning();
    this.deps.logContextEvent("ctx.dispose", {
      reason,
      contextId: previous.context.contextId,
    });
  }

  public getActiveContextSnapshot() {
    const context = this.activeContext;
    return context ? ({ ...context } as const) : null;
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
    this.sessionEpoch++;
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

  public listenForReconnects() {
    this.delivery.listenForReconnects();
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
      const tokenProvider =
        this.deps.authClient.getUserBoundAuthTokenProvider();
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
    this.deps.inviteClient.clearPendingCreation();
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
    this.sessionEpoch++;
    this.disposeLiveMatch("detach-match-session");
    this.player.setActor(null);
    this.matchPresentations.clear();
    this.deps.inviteClient.resetMatch();
    this.deps.eventClient.reset({ preserveSnapshots: true });
    this.wagerClient.resetMatch(
      preserveInvite === undefined ? {} : { preserveInvite },
    );
  }

  public detachFromProfileSession(): void {
    this.services.ownProfileStore.reset();
    this.player.setActor(null);
    this.wagerClient.resetProfile();
    this.deps.profileClient.resetProfile();
    this.deps.eventClient.reset();
    this.services.inventory.resetProfile();
    this.services.resetProfileCaches();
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
    if (clearActor) this.player.setActor(null);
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
        this.delivery.refresh();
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
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      this.services.decrementLifecycleCounter("connectionAuthSubscribers");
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

  private liveForInvite(loginUid: string, inviteId: string) {
    const live = this.live;
    return live?.context.loginUid === loginUid &&
      live.context.inviteId === inviteId
      ? live
      : null;
  }

  private applyRematchEnd(
    loginUid: string,
    inviteId: string,
    apply: (session: LiveMatchSession, deferred: boolean) => void,
  ) {
    const live = this.liveForInvite(loginUid, inviteId);
    if (live) return apply(live, false);
    const admission = this.admission;
    if (
      admission?.uid === loginUid &&
      admission.inviteId === inviteId &&
      admission.reading &&
      admission.active()
    )
      admission.onRematchEnd = (session) => apply(session, true);
  }

  public signInIfNeededAndConnectToGame(
    inviteId: string,
    autojoin: boolean,
  ): void {
    const sessionGuard = this.createSessionGuard();
    this.deps.authClient.signIn().then((uid) => {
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
      preferApproved: this.delivery.isRematchEndPending(inviteId),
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
      const removeWake = this.deps.addWakeListener(check);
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
    const existing = this.liveForInvite(uid, inviteId);
    if (existing?.deferAdmission()) return;
    const pendingCreation =
      this.deps.inviteClient.hasPendingInviteCreationFor(inviteId);
    const cachedMetadata = replacement ?? existing?.metadataState ?? null;
    const isCurrent = this.createSessionGuard();
    this.cancelAdmission();
    const user = this.auth.currentUser;
    if (!user || user.uid !== uid) return;
    let tokenProvider;
    try {
      tokenProvider = this.deps.authClient.getUserBoundAuthTokenProvider(uid);
    } catch {
      return;
    }
    const { recover, ...delivery } = this.delivery.beginAdmission(
      uid,
      inviteId,
    );
    const admission = createMatchAdmission({
      user,
      inviteId,
      autojoin,
      tokenProvider,
      cachedMetadata,
      ...delivery,
      replacingGuest: !!replacement,
      waitForRetry: this.waitForAdmissionRetry,
      presentation: this.deps.getPlayerPresentation,
      services: this.services,
      automatch: this.deps.automatchClient,
      isCurrentUser: () =>
        this.auth.currentUser === user &&
        this.deps.authClient.isCurrentAuthUser(uid),
      hasPendingCreation: () =>
        this.deps.inviteClient.hasPendingInviteCreationFor(inviteId),
      waitForPendingCreation: () =>
        this.deps.inviteClient.waitForPendingInviteCreation(
          inviteId,
          isCurrent,
        ),
      notifyJoined: (guestId) => {
        if (
          guestId &&
          !isAutoInviteId(inviteId) &&
          this.activeContext?.inviteId === inviteId &&
          this.live?.metadata
        )
          this.live.requestInviteRefresh();
        this.deps.notifyNavigationGamesChanged();
      },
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
                recover,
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
          if (
            this.auth.currentUser !== user &&
            this.deps.authClient.isCurrentAuthUser(uid)
          )
            return this.startAdmission(uid, inviteId, false, replacement);
          this.detachMatchSession();
        }
        this.delivery.schedulePruning();
        if (existing?.manualJoinPending && !existing.needsRefresh)
          existing.manualJoinPending = false;
      });
  }

  private installMatch(
    admitted: AdmittedMatch,
    loginUid: string,
    active: () => boolean,
    recover: ReturnType<MatchCommandDelivery["beginAdmission"]>["recover"],
  ) {
    const { match, viewer, actorUid } = admitted;
    const { inviteId, matchId } = match;
    const previous = this.live;
    const previousMatchId = previous?.context.matchId ?? null;
    const transition = previous?.readmit(admitted);
    const round =
      transition?.round ??
      new LiveMatchRound(this.services.sessionAuth.currentUser);
    const recovery = recover(
      admitted,
      round.boardState,
      transition?.reconnect ? previous : null,
    );
    admitted = recovery.admitted;
    if (transition?.reconnect)
      this.disposeLiveMatch("reconnect", recovery.verified);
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
      { metadata: admitted.metadata, viewer, myMatch: recovery.own },
      "connect-to-game",
      admitted.reuseInitialIdentity,
      round,
    );
    live.start(admitted, previousMatchId, active);
    if (active()) this.admission?.onRematchEnd?.(live);
  }

  private handleMissingInvite(
    uid: string,
    inviteId: string,
    pendingCreation = false,
  ): void {
    if (!pendingCreation) {
      if (isAutoInviteId(inviteId))
        this.deps.automatchClient.reconcilePendingRequest(uid, inviteId, null);
      this.delivery.pauseInvite(uid, inviteId);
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
      this.deps.authClient.isCurrentAuthUser(context.loginUid)
    ) {
      this.services.setInviteJoinable(true);
    }
  }
}
