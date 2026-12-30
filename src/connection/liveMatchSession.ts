import { isAutoInviteId } from "@mons/shared/ids";
import type {
  InviteMetadataSnapshot,
  InviteMetadataViewer,
} from "@mons/shared/invite-metadata";
import type { MatchPresentation } from "@mons/shared/match-presentation";
import {
  getLatestApprovedRematchIndex,
  rematchSeriesEnded,
} from "@mons/shared/rematches";
import { createInviteMetadataSocketProtocols } from "../services/inviteMetadataApi";
import { LiveMatchRound } from "./liveMatchRound";
import type { Match, PlayerProfile } from "./connectionModels";
import type { InviteMetadataChannel } from "./inviteMetadataChannel";
import { rematchSeriesEqual } from "./inviteMetadataState";
import { LiveMatchBoard } from "./liveMatchBoard";
import {
  createLiveMatchCommands,
  type LiveMatchCommandDependencies,
} from "./liveMatchCommands";
import { createLiveMatchReactions } from "./liveMatchReactions";
import {
  createLiveMatchTransport,
  type LiveMatchAccess,
} from "./liveMatchTransport";
import type { AdmittedMatch } from "./matchAdmission";
import { isUnconditionalRematchEnd } from "./rematchEndDelivery";
import type { MoveDelivery } from "./moveDelivery";
import type { WagerClient } from "./wagerClient";

export type LiveMatchSeed = Pick<
  AdmittedMatch,
  "metadata" | "viewer" | "myMatch"
>;
type Recovery = {
  user?: LiveMatchRound["user"];
  timer?: ReturnType<typeof setTimeout>;
};

type Dependencies = LiveMatchAccess &
  LiveMatchCommandDependencies & {
    wagers: Pick<
      WagerClient,
      | "cleanupWagerObserver"
      | "observeWagers"
      | "updateWagerStateForCurrentMatch"
      | "hasConfirmedSnapshot"
    >;
    cache: Map<string, MatchPresentation>;
    profile(uid: string, active: () => boolean): Promise<PlayerProfile | null>;
    openDelivery(match: Match | null): MoveDelivery | null;
    withConfirmedSurrender(match: Match): Match;
    reconcile(
      invite: InviteMetadataSnapshot,
      viewer: InviteMetadataViewer,
    ): void;
    target(): { switching: boolean; hasPendingProposal: boolean } | null;
    seriesEnded(): boolean;
    admission(): { reading: boolean } | null;
    cancelAdmission(): void;
    signIn(): Promise<string | undefined>;
    reconnect(replacement?: InviteMetadataSnapshot): void;
    onReadError(error: unknown): void;
  };

export class LiveMatchSession {
  readonly context;
  readonly metadataState;
  readonly board: LiveMatchBoard;
  readonly commands: ReturnType<typeof createLiveMatchCommands>;
  readonly transport;
  private readonly deps: Dependencies;
  private disposed = false;
  private recovery: Recovery | null = null;
  private reconnectReason: "board" | "invite" | null = null;
  manualJoinPending = false;
  pendingRematchProposal = false;
  private readonly admittedUser: LiveMatchRound["user"];
  private owner: LiveMatchRound;
  metadata: InviteMetadataChannel | null = null;
  reactions: ReturnType<typeof createLiveMatchReactions> | null = null;
  invite: InviteMetadataSnapshot;
  viewer: InviteMetadataViewer;

  constructor(
    seed: LiveMatchSeed,
    deps: Dependencies,
    round = new LiveMatchRound(deps.services.sessionAuth.currentUser),
  ) {
    this.deps = deps;
    this.context = deps.context;
    this.metadataState = seed.metadata;
    this.invite = seed.metadata.snapshot;
    this.viewer = seed.viewer;
    this.admittedUser = round.user;
    this.owner = round;
    this.transport = createLiveMatchTransport(deps, this.invite);
    this.board = new LiveMatchBoard(seed.myMatch, {
      transport: this.transport,
      round: () => this.round().boardState,
      invite: () => this.invite,
      profile: deps.profile,
      end: deps.end,
      observeCompletion: (snapshot, phase) =>
        this.commands?.observeCompletion(snapshot, phase),
      openDelivery: deps.openDelivery,
      hasPendingEnd: () => this.hasPendingEnd,
      hasPendingSurrender: () => this.commands?.hasPendingSurrender ?? false,
      withConfirmedSurrender: deps.withConfirmedSurrender,
      recover: () => this.recover(),
      onAdvance: (local) => {
        if (
          local.status !== "surrendered" &&
          this.reconnectReason === "board" &&
          this.viewer.actorUid === this.context.actorUid &&
          !deps.target()?.switching
        ) {
          this.reconnectReason = null;
          deps.cancelAdmission();
        }
      },
    });
    this.commands = createLiveMatchCommands(this, deps);
    this.owner.attach(this);
  }

  round() {
    const user = this.deps.services.sessionAuth.currentUser;
    if (this.owner.user !== user && this.transport.isActive()) {
      this.owner.detach();
      this.owner = this.owner.changeUser(user);
      this.owner.attach(this);
    }
    return this.owner;
  }

  readmit(admitted: AdmittedMatch) {
    const round = this.owner.readmit(
      admitted,
      this.deps.services.sessionAuth.currentUser,
    );
    return {
      round,
      reconnect: round === this.owner && round.user === this.admittedUser,
    };
  }

  opponentId(actorUid: string) {
    return this.invite.hostId === actorUid
      ? (this.invite.guestId ?? "")
      : this.invite.hostId;
  }

  get hasPendingEnd() {
    if (!this.context.canWrite) return false;
    if (this.pendingRematchProposal || this.commands?.hasPendingSurrender)
      return true;
    const pending = this.deps.end.pending;
    return (
      pending?.matchId === this.context.matchId &&
      pending.actorUid === this.context.actorUid
    );
  }

  dispose(verifiedReconnect = false) {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelRecovery();
    this.owner.detach();
    this.transport.dispose();
    this.board.stop(verifiedReconnect);
    this.metadata = null;
    this.reactions = null;
    this.deps.wagers.cleanupWagerObserver(this.context.contextId);
  }

  get recovering() {
    return this.recovery !== null;
  }

  cancelRecovery() {
    const attempt = this.recovery;
    this.recovery = null;
    if (attempt?.timer !== undefined)
      this.deps.services.clearTimer(attempt.timer);
  }

  get staleRecoverySignIn() {
    return (
      this.recovery?.user !== undefined &&
      this.recovery.user !== this.deps.services.sessionAuth.currentUser
    );
  }

  resumeRecovery() {
    if (!this.transport.isActive()) return;
    if (this.manualJoinPending) this.requestInviteRefresh();
    if (!this.reconnectReason) return;
    this.deps.cancelAdmission();
    if (this.reconnectReason === "board") this.recover();
    else this.deps.reconnect();
  }

  recover() {
    const { context, deps, transport } = this;
    if (!transport.isActive()) return;
    if (this.metadata && context.canWrite) this.reconnectReason = "board";
    if (this.staleRecoverySignIn) this.cancelRecovery();
    if (this.recovery || deps.admission() || this.deferAdmission()) return;
    const attempt: Recovery = {};
    this.recovery = attempt;
    const reconnect = async () => {
      if (this.recovery !== attempt) return;
      attempt.user = deps.services.sessionAuth.currentUser;
      const uid = transport.isActive() ? await deps.signIn() : undefined;
      if (this.recovery !== attempt) return;
      this.recovery = null;
      if (
        uid !== context.loginUid ||
        attempt.user !== deps.services.sessionAuth.currentUser ||
        !transport.isActive()
      )
        return;
      this.round().nextRecoveryAt = Date.now() + 3_000;
      deps.reconnect();
    };
    const delay = this.round().nextRecoveryAt - Date.now();
    if (delay > 0) attempt.timer = deps.services.setTimer(reconnect, delay);
    else void reconnect();
  }

  get needsRefresh() {
    return !!(this.reconnectReason || this.deps.target()?.switching);
  }

  deferAdmission() {
    if (!this.metadata?.retryDelayMs || !this.needsRefresh) return false;
    this.metadata.requestRefresh();
    return true;
  }

  requestInviteRefresh() {
    this.reconnectReason ??= "invite";
  }

  get openManualInvite() {
    return (
      this.context.role === "watch" &&
      !isAutoInviteId(this.context.inviteId) &&
      this.invite.guestId === null &&
      this.invite.hostId !== this.context.loginUid
    );
  }

  shouldShowFailure(retrying: boolean) {
    const reason = this.reconnectReason;
    if (!retrying) this.reconnectReason = null;
    if (this.board.observing)
      return (
        !retrying &&
        (reason === "board" ||
          this.viewer.role !== this.context.role ||
          this.viewer.actorUid !== this.context.actorUid ||
          !!this.deps.target()?.switching)
      );
    return (
      !!reason ||
      (this.context.role === "watch" &&
        !!this.metadataState.snapshot.guestId) ||
      this.deps.seriesEnded()
    );
  }

  refreshRematch() {
    if (!this.transport.isActive()) return;
    const target = this.deps.target();
    if (!target) return;
    if (!target.switching) {
      if (
        !target.hasPendingProposal &&
        this.invite.guestId &&
        this.board.waitingForOpponent
      )
        this.board.observe([
          this.context.actorUid === this.invite.hostId
            ? this.invite.guestId
            : this.invite.hostId,
        ]);
      return;
    }
    if (this.deps.seriesEnded()) this.board.stop();
    if (!this.deps.admission()?.reading) this.deps.reconnect();
  }

  applyMetadata(
    snapshot: InviteMetadataSnapshot,
    viewer?: InviteMetadataViewer,
    notifyInitially = false,
  ) {
    if (!this.transport.isActive()) return;
    if (this.metadataState.replacesGuest(snapshot))
      return this.deps.reconnect(snapshot);
    if (!this.metadataState.accept(snapshot)) return;
    const { context, deps, invite: previous } = this;
    const { services } = deps;
    const viewerChanged =
      viewer &&
      (viewer.role !== this.viewer.role ||
        viewer.actorUid !== this.viewer.actorUid);
    if (viewer) this.viewer = viewer;
    const next = this.metadataState.snapshot;
    this.invite = next;
    deps.reconcile(next, this.viewer);
    if (!this.transport.isActive()) return;
    if (
      isAutoInviteId(context.inviteId) &&
      next.automatchStateHint === "canceled" &&
      !next.guestId
    ) {
      void services.transitionToHome({
        forceMatchScopeReset: true,
        replace: true,
      });
      return;
    }
    const guestJoined = !previous.guestId && !!next.guestId;
    const refreshViewer = viewerChanged || (guestJoined && !context.canWrite);
    if (guestJoined && !context.canWrite && !this.board.observing)
      services.setInviteJoinable(false);
    else if (guestJoined && next.guestId && !refreshViewer) {
      this.transport.socket.pair(next.guestId);
      this.reactions?.refresh();
      this.board.observe([next.guestId]);
    }
    if (!this.transport.isActive()) return;
    const rematchesChanged =
      !rematchSeriesEqual(previous.hostRematches, next.hostRematches) ||
      !rematchSeriesEqual(previous.guestRematches, next.guestRematches);
    const ended = rematchSeriesEnded(next);
    const shouldUpdateSeries = ended
      ? context.role === "watch" &&
        getLatestApprovedRematchIndex(next) >
          getLatestApprovedRematchIndex(previous)
      : (rematchesChanged || notifyInitially) &&
        (next.hostRematches.indices.length > 0 ||
          next.guestRematches.indices.length > 0);
    if (!refreshViewer && shouldUpdateSeries)
      services.didUpdateRematchSeriesMetadata();
    if (!this.transport.isActive()) return;
    if (ended && (notifyInitially || !rematchSeriesEnded(previous))) {
      services.didReceiveRematchesSeriesEndIndicator();
      if (!this.transport.isActive()) return;
    }
    if (refreshViewer || this.reconnectReason) {
      if (
        !refreshViewer &&
        (deps.admission()?.reading ||
          (this.recovering && !deps.target()?.switching))
      )
        return;
      if (refreshViewer) this.requestInviteRefresh();
      deps.reconnect();
    } else this.refreshRematch();
  }

  private startMetadata(initialSnapshot?: InviteMetadataSnapshot) {
    const { transport, context, deps } = this;
    if (this.metadata || !transport.isActive()) return;
    const { services } = deps;
    let initialized = initialSnapshot !== undefined;
    const needsHttpRefresh = () =>
      !this.recovering && !deps.admission()?.reading && this.needsRefresh;
    const channel = new services.InviteMetadataChannel({
      ...transport.options,
      feed: transport.socket.feed("metadata"),
      inviteId: context.inviteId,
      needsHttpRefresh,
      ...(initialSnapshot ? { initialSnapshot } : {}),
      getProtocols: transport.protocols(createInviteMetadataSocketProtocols),
      createReadGuard: () => {
        const user = services.sessionAuth.currentUser;
        return () => user === services.sessionAuth.currentUser;
      },
      readMetadata: (signal) =>
        services.readInviteMetadataViaApi(
          context.inviteId,
          transport.tokenProvider(),
          { signal },
        ),
      onSnapshot: (snapshot, viewer) => {
        if (
          !transport.isActive() ||
          snapshot.revision < this.metadataState.revision
        )
          return;
        const notifyInitially = !initialized;
        initialized = true;
        this.applyMetadata(snapshot, viewer, notifyInitially);
      },
      onError: (error) => {
        if (!transport.isActive()) return;
        if (needsHttpRefresh()) deps.onReadError(error);
        services.console.error("Error receiving invite metadata:", error);
      },
    });
    if (transport.track(channel)) this.metadata = channel;
  }

  startReactions() {
    if (this.reactions || !this.transport.isActive()) return;
    const reactions = createLiveMatchReactions({
      transport: this.transport,
      cache: this.deps.cache,
      canConnect: () => !!this.invite.hostId && !!this.invite.guestId,
    });
    if (this.transport.track(reactions)) this.reactions = reactions;
  }

  presentation(actorUid: string): MatchPresentation | null {
    if (!this.reactions) return null;
    const value = this.reactions.get(actorUid);
    if (value) return value;
    const match = this.board.player(actorUid);
    return match
      ? {
          matchId: this.context.matchId,
          actorUid,
          emojiId: match.emojiId,
          aura: match.aura ?? "none",
          revision: 0,
        }
      : null;
  }

  private subscribe(active: () => boolean, initial?: InviteMetadataSnapshot) {
    const { wagers, services } = this.deps;
    if (!active()) return;
    wagers.updateWagerStateForCurrentMatch();
    if (active() && wagers.hasConfirmedSnapshot())
      services.didReceiveInitialWagers();
    if (initial && active()) this.applyMetadata(initial, this.viewer, true);
    if (active()) this.startMetadata(initial);
    if (active()) wagers.observeWagers(this.context);
    if (active()) this.startReactions();
  }

  startRematch() {
    this.round().startPlaying();
    this.board.observe([]);
    this.refreshRematch();
    this.subscribe(this.transport.isActive);
  }

  startWatching() {
    const { hostId, guestId } = this.invite;
    this.subscribe(this.transport.isActive);
    this.board.observe(guestId ? [hostId, guestId] : [hostId]);
  }

  start(
    admitted: AdmittedMatch,
    previousMatchId: string | null,
    admitting: () => boolean,
  ) {
    const active = () => admitting() && this.transport.isActive();
    const { services } = this.deps;
    const { invite, viewer, match, hasPendingProposal, myMatch } = admitted;
    const { hostId, guestId, inviteId } = invite;
    const observe = (...players: string[]) => {
      if (active()) this.board.observe(players, match, active);
    };
    if (!active()) return;
    this.round().resumeRatings(this.deps.ratingProfile);
    if (active() && this.board.awaitingResult)
      services.didDeferMatchResult(match.matchId);
    if (!active()) return;
    if (!myMatch) {
      if (!guestId && hostId !== this.context.loginUid)
        services.setInviteJoinable(true);
      else {
        services.enterWatchOnlyMode(
          admitted.reuseInitialIdentity,
          previousMatchId,
        );
        if (guestId) observe(hostId, guestId);
        else observe(hostId);
      }
    } else {
      const paired = !hasPendingProposal && guestId !== null;
      services.didRecoverMyMatch(
        this.board.own ?? myMatch,
        match.matchId,
        previousMatchId,
        paired,
      );
      if (!active()) return;
      const end = this.deps.end;
      if (end.pending) {
        if (isUnconditionalRematchEnd(end.pending))
          services.didReceiveRematchesSeriesEndIndicator();
        if (!active()) return;
        end.refresh();
        if (!active()) return;
      }
      if (hasPendingProposal) {
        services.didDiscoverExistingRematchProposalWaitingForResponse();
        observe();
      } else if (viewer.role !== "host") observe(hostId);
      else if (guestId) observe(guestId);
      else {
        const automatch = isAutoInviteId(inviteId);
        services.didFindYourOwnInviteThatNobodyJoined(automatch);
        if (automatch) observe();
      }
    }
    if (active()) this.subscribe(active, this.metadataState.snapshot);
  }
}
