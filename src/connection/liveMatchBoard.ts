import { withLatestRatings } from "../utils/playerRatings";
import {
  isHistoricalMatchPair,
  isMoveHistoryPrefix,
  normalizeHistoricalMatchRecord,
} from "@mons/shared/game-sessions";
import type { InviteMetadataSnapshot } from "@mons/shared/invite-metadata";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import {
  matchTimersEqual,
  type MatchTimer,
  type RunningMatchTimer,
} from "@mons/shared/timers";
import { createMatchSyncSocketProtocols } from "../services/matchSyncApi";
import type { SessionUser } from "../session/sessionAuth";
import type {
  HistoricalMatchPair,
  LiveMatchUpdate,
  Match,
  PlayerProfile,
} from "./connectionModels";
import type { MoveDelivery } from "./moveDelivery";
import type { MatchSyncChannel } from "./matchSyncChannel";
import {
  hasSurrenderOrTimerResult,
  isCompletedMatchPair,
} from "./matchCompletion";

import type { LiveMatchTransport } from "./liveMatchTransport";

type BoardDependencies = {
  transport: LiveMatchTransport;
  invite(): InviteMetadataSnapshot;
  profile(uid: string, active: () => boolean): Promise<PlayerProfile | null>;
  observeCompletion(snapshot: MatchSyncSnapshot): void;
  delivery: MoveDelivery | null;
  recover(): void;
  onAdvance(local: Match): void;
};

type MatchResult =
  | { kind: "playing" }
  | { kind: "pending"; user: SessionUser; stalled: boolean }
  | { kind: "finished" };

type MatchProgress = {
  user: SessionUser;
  revision: number;
  hostMoves: string;
  guestMoves: string;
  final: MatchSyncSnapshot | null;
};

type TimerStart = {
  user: SessionUser;
  timer: RunningMatchTimer | null;
};

function playerMatch(snapshot: MatchSyncSnapshot, uid: string) {
  return uid === snapshot.hostPlayerId
    ? snapshot.hostMatch
    : uid === snapshot.guestPlayerId
      ? snapshot.guestMatch
      : null;
}

function preservesProgress(previous: MatchProgress, next: MatchSyncSnapshot) {
  return (
    next.revision >= previous.revision &&
    (!next.hostMatch ||
      isMoveHistoryPrefix(
        previous.hostMoves,
        next.hostMatch.flatMovesString,
      )) &&
    (!next.guestMatch ||
      isMoveHistoryPrefix(previous.guestMoves, next.guestMatch.flatMovesString))
  );
}

export class LiveMatchBoard {
  private readonly deps: BoardDependencies;
  private applied: MatchSyncSnapshot | null = null;
  private result: MatchResult = { kind: "playing" };
  private confirmed: MatchProgress | null = null;
  private historyBehind = false;
  timerStart: TimerStart | null = null;
  private readonly loadingProfiles = new Set<string>();
  private confirmedOpponent?: {
    uid: string;
    id: string;
    current(): boolean;
    recovery?: Promise<boolean>;
  };
  private subscription: {
    players: Set<string>;
    channel: MatchSyncChannel;
    snapshot: MatchSyncSnapshot | null;
  } | null = null;
  own: Match | null;

  constructor(own: Match | null, deps: BoardDependencies) {
    this.own = own;
    this.deps = deps;
  }

  get observing() {
    return this.subscription !== null;
  }

  get waitingForOpponent() {
    return this.subscription?.players.size === 0;
  }

  get awaitingResult() {
    return this.result.kind === "pending";
  }

  get awaitingResultUser() {
    return this.result.kind === "pending" ? this.result.user : null;
  }

  get progress() {
    return this.confirmed?.user ===
      this.deps.transport.services.sessionAuth.currentUser
      ? this.confirmed
      : null;
  }

  inheritProgress(progress: MatchProgress) {
    this.confirmed = progress;
  }

  get resultPendingOrApplied() {
    return this.result.kind !== "playing";
  }

  private get needsRepair() {
    return this.awaitingResult || this.historyBehind;
  }

  get snapshot() {
    return this.subscription?.snapshot ?? null;
  }

  captureRecovery() {
    const subscription = this.subscription;
    if (!subscription) return;
    const revision = subscription.snapshot?.revision ?? -1;
    return (snapshot: MatchSyncSnapshot) => {
      if (this.subscription === subscription && this.matchesInvite(snapshot))
        subscription.channel.acceptRecovery(snapshot, revision);
    };
  }

  private deferResult() {
    const { transport } = this.deps;
    const user = transport.services.sessionAuth.currentUser;
    if (!user || this.result.kind !== "playing" || !transport.isActive())
      return false;
    this.result = { kind: "pending", user, stalled: false };
    transport.services.didDeferMatchResult(transport.context.matchId);
    return true;
  }

  private setRepairStalled(stalled: boolean) {
    if (this.result.kind !== "pending" || this.result.stalled === stalled)
      return;
    this.result.stalled = stalled;
    this.deps.transport.services.setMatchRepairStalled(stalled);
  }

  retryMatchResult() {
    if (
      this.result.kind === "pending" &&
      this.result.stalled &&
      this.deps.transport.isActive()
    )
      this.subscription?.channel.retryRepair();
  }

  markFinished() {
    this.setRepairStalled(false);
    this.result = { kind: "finished" };
  }

  confirmTimerClaim() {
    if (!this.deferResult() || !this.subscription) return;
    const { snapshot, channel } = this.subscription;
    // Missing records already trigger a repair through the channel.
    if (!snapshot || (snapshot.hostMatch && snapshot.guestMatch))
      channel.requestRefresh();
  }

  canSend(matchId: string) {
    const { transport, delivery } = this.deps;
    const { context } = transport;
    const local = this.own;
    if (
      !context.canWrite ||
      context.matchId !== matchId ||
      !transport.isActive() ||
      !delivery ||
      !local ||
      this.resultPendingOrApplied ||
      this.historyBehind ||
      local.timer.state === "finished" ||
      local.status === "surrendered"
    )
      return false;
    const latest = delivery.latest;
    if (
      delivery.isConflicted ||
      latest.flatMovesString !== local.flatMovesString ||
      latest.fen !== local.fen
    ) {
      this.deps.recover();
      return false;
    }
    return delivery.canEnqueue;
  }

  send(moveFen: string, fen: string, matchId: string) {
    const { delivery, transport } = this.deps;
    const local = this.own;
    if (!local || !delivery || !this.canSend(matchId)) return;
    try {
      const next = delivery.enqueue(moveFen, fen);
      local.fen = next.fen;
      local.flatMovesString = next.flatMovesString;
    } catch (error) {
      transport.services.console.error("Move enqueue failed:", error);
      this.deps.recover();
    }
  }

  player(uid: string) {
    const { context } = this.deps.transport;
    if (uid === context.actorUid) return this.own;
    return this.applied && playerMatch(this.applied, uid);
  }

  pair(): HistoricalMatchPair | null {
    const { hostId, guestId } = this.deps.invite();
    const hostMatch = this.player(hostId);
    const guestMatch = guestId ? this.player(guestId) : null;
    if (!hostMatch && !guestMatch) return null;
    const pair = {
      matchId: this.deps.transport.context.matchId,
      hostPlayerId: hostId,
      guestPlayerId: guestId,
      hostMatch: normalizeHistoricalMatchRecord(hostMatch),
      guestMatch: normalizeHistoricalMatchRecord(guestMatch),
    };
    return isHistoricalMatchPair(pair) ? pair : null;
  }

  stop() {
    const previous = this.subscription;
    this.subscription = null;
    this.setRepairStalled(false);
    this.applied = null;
    this.result = { kind: "playing" };
    this.timerStart = null;
    this.confirmed = null;
    this.historyBehind = false;
    this.loadingProfiles.clear();
    if (previous) this.deps.transport.stop(previous.channel);
  }

  observe(
    playerIds: readonly string[],
    initialSnapshot?: MatchSyncSnapshot,
    stillAdmitting?: () => boolean,
  ) {
    const { transport } = this.deps;
    const { context, services, socket, isActive } = transport;
    if (!isActive()) return;
    const { inviteId, matchId, actorUid } = context;
    const added = [...new Set(playerIds)].filter(
      (uid) => uid !== actorUid && !this.subscription?.players.has(uid),
    );
    if (!added.length && (playerIds.length || this.subscription)) return;
    const players = this.subscription?.players ?? new Set<string>();
    for (const uid of added) players.add(uid);
    const current = () => this.subscription?.players === players && isActive();
    if (this.subscription) {
      const { snapshot, channel } = this.subscription;
      if (
        snapshot &&
        this.matchesInvite(snapshot) &&
        (!actorUid || playerMatch(snapshot, actorUid)) &&
        [...players].every((uid) => playerMatch(snapshot, uid))
      ) {
        this.apply(snapshot, players, current);
        if (current() && this.needsRepair) channel.requestRefresh();
      } else channel.refresh();
    } else {
      const final = this.progress?.final;
      if (
        final &&
        (!initialSnapshot || initialSnapshot.revision <= final.revision)
      )
        initialSnapshot = final;
      const channel = new services.MatchSyncChannel({
        ...transport.options,
        feed: socket.feed("matches"),
        inviteId,
        matchId,
        needsBoardRepair: () => this.needsRepair,
        awaitingResult: () => this.awaitingResult,
        onRepairStalled: (stalled) => {
          if (current()) this.setRepairStalled(stalled);
        },
        requiredPlayerIds: () => {
          const latest = this.snapshot;
          return actorUid &&
            players.size &&
            latest &&
            !playerMatch(latest, actorUid)
            ? [...players, actorUid]
            : players;
        },
        ...(initialSnapshot ? { initialSnapshot } : {}),
        getProtocols: transport.protocols(createMatchSyncSocketProtocols),
        readMatches: (signal) =>
          services.readMatchSyncViaApi(
            inviteId,
            matchId,
            transport.tokenProvider(),
            { signal },
          ),
        onSnapshot: (snapshot, retry) => {
          if (!this.subscription || !current()) return;
          if (snapshot.revision < (this.subscription.snapshot?.revision ?? 0))
            return;
          this.subscription.snapshot = snapshot;
          this.apply(snapshot, players, current, retry);
        },
        onError: (error) =>
          services.console.error("Error receiving matches:", error),
      });
      if (!transport.track(channel)) return;
      this.subscription = {
        players,
        channel,
        snapshot: initialSnapshot ?? null,
      };
      if (initialSnapshot)
        this.apply(
          initialSnapshot,
          players,
          () => current() && (stillAdmitting?.() ?? true),
        );
    }
    for (const uid of added) {
      if (!current() || (stillAdmitting && !stillAdmitting())) return;
      this.loadingProfiles.add(uid);
      void this.loadProfile(uid, current, "initial").then((loaded) => {
        if (!current()) return;
        this.loadingProfiles.delete(uid);
        if (!loaded && this.confirmedOpponent?.uid === uid)
          this.reloadOpponent();
      });
    }
  }

  confirmOpponentProfile(uid: string, id: string, current: () => boolean) {
    const { profilesForUids } = this.deps.transport.services;
    const cached = profilesForUids[uid];
    this.confirmedOpponent = {
      uid,
      id,
      current: () => current() && profilesForUids[uid] === cached,
    };
    if (cached || !this.loadingProfiles.has(uid)) this.reloadOpponent();
  }

  private reloadOpponent() {
    const opponent = this.confirmedOpponent;
    if (!opponent || opponent.recovery || !opponent.current()) return;
    const { profilesForUids } = this.deps.transport.services;
    if (profilesForUids[opponent.uid]?.id === opponent.id) return;
    opponent.recovery = this.loadProfile(
      opponent.uid,
      opponent.current,
      "recovery",
    );
  }

  private async loadProfile(
    uid: string,
    current: () => boolean,
    source: "initial" | "recovery",
  ): Promise<boolean> {
    const { services } = this.deps.transport;
    try {
      const profile = await this.deps.profile(uid, current);
      if (!profile || !current()) return false;
      const opponent = this.confirmedOpponent;
      if (opponent?.uid === uid) {
        if (opponent.id !== profile.id) return false;
        if (source === "initial" && opponent.recovery) {
          const recovered = await opponent.recovery;
          if (recovered || !current() || !opponent.current()) return false;
        }
      }
      services.didGetPlayerProfile(withLatestRatings(profile), uid, false);
      return true;
    } catch (error) {
      if (current())
        services.console.error("Error getting player profile:", error);
      return false;
    }
  }

  private matchesInvite(snapshot: MatchSyncSnapshot) {
    const { inviteId, matchId } = this.deps.transport.context;
    const { hostId, guestId } = this.deps.invite();
    return (
      snapshot.inviteId === inviteId &&
      snapshot.matchId === matchId &&
      snapshot.hostPlayerId === hostId &&
      snapshot.guestPlayerId === guestId
    );
  }

  private ownTimer(timer: MatchTimer) {
    if (this.own?.timer.state === "finished") return this.own.timer;
    const start = this.timerStart;
    if (
      start?.timer &&
      start.user === this.deps.transport.services.sessionAuth.currentUser &&
      (timer.state === "idle" ||
        (timer.state === "running" &&
          timer.turnNumber < start.timer.turnNumber))
    )
      return start.timer;
    return timer;
  }

  private reconcileOwn(
    snapshot: MatchSyncSnapshot,
    uid: string,
  ): LiveMatchUpdate["ownChange"] {
    const actor = playerMatch(snapshot, uid);
    const local = this.own;
    if (!actor || !local || actor.color !== local.color) return null;
    const advanced =
      this.deps.delivery?.acceptLiveAdvance(local, actor) ?? false;
    if (advanced) this.deps.onAdvance(local);
    const status = local.status === "surrendered" ? local.status : actor.status;
    const timer = this.ownTimer(actor.timer);
    if (
      !advanced &&
      status === local.status &&
      matchTimersEqual(timer, local.timer)
    )
      return null;
    this.own = { ...(advanced ? actor : local), status, timer };
    return advanced ? "advanced" : "updated";
  }

  private acceptProgress(source: MatchSyncSnapshot) {
    const user = this.deps.transport.services.sessionAuth.currentUser;
    if (!user) return false;
    const previous = this.progress;
    this.historyBehind =
      !!previous &&
      (!preservesProgress(previous, source) ||
        (!!previous.final && !isCompletedMatchPair(source)));
    if (this.historyBehind) return false;
    const { hostMatch, guestMatch } = source;
    this.confirmed = {
      user,
      revision: source.revision,
      hostMoves: hostMatch?.flatMovesString ?? previous?.hostMoves ?? "",
      guestMoves: guestMatch?.flatMovesString ?? previous?.guestMoves ?? "",
      final: previous?.final ?? null,
    };
    return true;
  }

  private apply(
    source: MatchSyncSnapshot,
    players: ReadonlySet<string>,
    current: () => boolean,
    retry = false,
  ) {
    if (!current() || !this.matchesInvite(source)) return;
    const { context, services } = this.deps.transport;
    const actorUid = context.canWrite ? context.actorUid : null;
    if (!this.acceptProgress(source)) {
      if (
        players.size &&
        (hasSurrenderOrTimerResult(source) || this.progress?.final)
      )
        this.deferResult();
      return;
    }
    if (this.awaitingResult && !isCompletedMatchPair(source)) return;
    if (actorUid) this.deps.observeCompletion(source);
    const ownChange = actorUid ? this.reconcileOwn(source, actorUid) : null;
    if (!current()) return;

    const visible = (uid: string | null, match: Match | null) => {
      if (!uid || !match) return null;
      if (uid === actorUid) return this.own && { ...this.own };
      return players.has(uid) ? match : null;
    };
    const snapshot = {
      ...source,
      hostMatch: visible(source.hostPlayerId, source.hostMatch),
      guestMatch: visible(source.guestPlayerId, source.guestMatch),
    };
    const previous = this.applied;
    this.applied = snapshot;
    const resolvingResult =
      this.awaitingResult ||
      (players.size > 0 && hasSurrenderOrTimerResult(source));
    if (!ownChange) {
      const hasObservedPlayer =
        (snapshot.hostMatch && snapshot.hostPlayerId !== actorUid) ||
        (snapshot.guestMatch && snapshot.guestPlayerId !== actorUid);
      if (!hasObservedPlayer && !resolvingResult) return;
      // Expanding a subscription can reveal another player at the same revision.
      if (
        !retry &&
        previous?.revision === snapshot.revision &&
        !!previous.hostMatch === !!snapshot.hostMatch &&
        !!previous.guestMatch === !!snapshot.guestMatch
      )
        return;
    }
    const finished = services.didReceiveMatchUpdates(
      { snapshot, actorUid, ownChange },
      current,
    );
    if (!current() || this.applied !== snapshot) return;
    if (finished) {
      this.markFinished();
      if (this.confirmed && isCompletedMatchPair(source))
        this.confirmed.final = source;
    } else if (resolvingResult) this.deferResult();
  }
}
