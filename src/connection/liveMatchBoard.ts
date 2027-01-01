import type { SessionRecovery } from "./moveRecovery.ts";
import { withLatestRatings } from "../utils/playerRatings";
import { getTrustedGameFromMatchPair } from "../game/historicalMatchModels";
import {
  isHistoricalMatchPair,
  normalizeHistoricalMatchRecord,
} from "@mons/shared/game-sessions";
import type { InviteMetadataSnapshot } from "@mons/shared/invite-metadata";
import { resolveSurrenderOrTimer } from "@mons/shared/match-protocol";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import { matchTimersEqual, type MatchTimer } from "@mons/shared/timers";
import { createMatchSyncSocketProtocols } from "../services/matchSyncApi";
import type {
  HistoricalMatchPair,
  LiveMatchUpdate,
  Match,
  PlayerProfile,
} from "./connectionModels";
import { coversMovePosition, sameState } from "./moveJournal";
import { isUnconditionalRematchEnd } from "./rematchEndDelivery";
import type { MoveDelivery } from "./moveDelivery";
import { LiveRoundSync, type RoundBoardState } from "./liveRoundSync";
import type { MatchSyncChannel } from "./matchSyncChannel";
import { sameReplayPair } from "./matchCompletion";
import { type AcceptedRound } from "./roundReconciliation";
import type { LiveMatchTransport } from "./liveMatchTransport";

type BoardDependencies = {
  transport: LiveMatchTransport;
  round(): RoundBoardState;
  invite(): InviteMetadataSnapshot;
  profile(uid: string, active: () => boolean): Promise<PlayerProfile | null>;
  observeCompletion(
    snapshot: MatchSyncSnapshot,
    phase: "ongoing" | "unknown" | "completed",
  ): void;
  moves: SessionRecovery;
  hasPendingEnd(): boolean;
  hasPendingSurrender(): boolean;
  withConfirmedSurrender(match: Match): Match;
  recover(): void;
  onAdvance(local: Match): void;
};

function playerMatch(snapshot: MatchSyncSnapshot, uid: string) {
  return uid === snapshot.hostPlayerId
    ? snapshot.hostMatch
    : uid === snapshot.guestPlayerId
      ? snapshot.guestMatch
      : null;
}

function matchesDisplayedPlayer(
  local: Match | null,
  remote: Match | null,
  liveEnding: boolean,
  opponent: boolean,
) {
  if (!local || !remote || local.color !== remote.color) return false;
  if (liveEnding)
    return (
      local.status === "active" &&
      local.timer.state !== "finished" &&
      (opponent ? coversMovePosition(remote, local) : sameState(local, remote))
    );
  return (
    sameState(local, remote) &&
    local.status === remote.status &&
    (local.timer.state === "finished") === (remote.timer.state === "finished")
  );
}

export class LiveMatchBoard {
  private readonly deps: BoardDependencies;
  private get delivery() {
    return this.deps.moves.delivery;
  }
  get state() {
    return this.sync.round;
  }
  private applied: MatchSyncSnapshot | null = null;
  private stalled = false;
  private readonly sync: LiveRoundSync;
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
  } | null = null;
  own: Match | null;

  constructor(own: Match | null, deps: BoardDependencies) {
    this.own = own && deps.withConfirmedSurrender(own);
    this.deps = deps;
    this.sync = new LiveRoundSync({
      round: deps.round,
      matchesPlayers: (snapshot) => this.matchesInvite(snapshot),
      canCheckUnsealed: () => this.delivery?.needsResultCheck === true,
      onWait: (wait) => {
        const { transport, moves } = deps;
        if (!transport.isActive()) return;
        moves.recordWait(wait, this.state, deps.invite(), deps.hasPendingEnd());
        if (wait.kind === "result" && wait.notify)
          transport.services.didDeferMatchResult(transport.context.matchId);
      },
    });
    deps.moves.start(own);
    deps.moves.inheritWait(this.state, deps.invite());
    const checkpoint = this.delivery?.resultCheckpoint;
    const { hostId, guestId } = deps.invite();
    this.sync.restore(
      checkpoint &&
        checkpoint.hostPlayerId === hostId &&
        checkpoint.guestPlayerId === guestId
        ? checkpoint.recovery
        : null,
    );
  }

  get observing() {
    return this.subscription !== null;
  }

  get waitingForOpponent() {
    return this.subscription?.players.size === 0;
  }

  get awaitingResult() {
    return this.sync.awaitingResult;
  }

  get progress() {
    return this.deps.round().progress;
  }

  get verifiedResult() {
    return this.sync.verifiedResult;
  }

  get resultPendingOrApplied() {
    return this.sync.resultPendingOrApplied;
  }

  private get needsRepair() {
    return this.sync.blocked;
  }

  private get needsServerRepair() {
    return !this.deps.moves.waitingForStorage && this.needsRepair;
  }

  attachPendingMoves(delivery: MoveDelivery) {
    const { moves } = this.deps;
    if (!moves.delivery) {
      moves.delivery = delivery;
      if (this.needsRepair) delivery.requirePairForEnd();
    }
    moves.inheritWait(this.state, this.deps.invite());
  }

  get snapshot() {
    return this.sync.snapshot;
  }

  captureRecovery() {
    const subscription = this.subscription;
    if (!subscription) return;
    const revision = this.snapshot?.revision ?? -1;
    return (snapshot: MatchSyncSnapshot) => {
      if (this.subscription === subscription && this.matchesInvite(snapshot))
        subscription.channel.acceptRecovery(snapshot, revision);
    };
  }

  private setRepairStalled(stalled: boolean) {
    if (this.stalled === stalled || (stalled && !this.awaitingResult)) return;
    this.stalled = stalled;
    this.deps.transport.services.setMatchRepairStalled(stalled);
  }

  waitForStorage(block: NonNullable<MoveDelivery["storageBlock"]>) {
    if (block === "end" && this.verifiedResult) return;
    if (this.sync.waitForStorage()) {
      const { services, context } = this.deps.transport;
      services.didDeferMatchResult(context.matchId);
    }
    this.setRepairStalled(true);
  }

  retryMatchResult() {
    if (this.deps.moves.waitingForStorage) return this.refreshRecovery();
    if (this.awaitingResult && this.stalled && this.deps.transport.isActive())
      this.subscription?.channel.retryRepair();
  }

  markLocalFinish() {
    if (this.deps.transport.isActive()) this.sync.markLocalFinish();
  }

  resumeEnd(active: () => boolean) {
    const {
      moves: { end },
      transport,
    } = this.deps;
    const pending = end.pending;
    if (!pending || !active()) return;
    if (transport.context.canWrite && isUnconditionalRematchEnd(pending))
      transport.services.didReceiveRematchesSeriesEndIndicator();
    if (active()) end.refresh();
  }

  refreshRecovery(matchId = this.deps.transport.context.matchId) {
    const { moves, transport } = this.deps;
    if (matchId !== transport.context.matchId || !transport.isActive()) return;
    const restored = moves.restore(this.state, this.deps.invite());
    if (!restored && !moves.waitingForStorage) {
      if (moves.delivery?.needsPair && !this.sync.behind) {
        this.sync.waitForHistory();
        this.subscription?.channel.scheduleRefresh();
      }
      return;
    }
    if (!moves.end.storageReady) return;
    const subscription = this.subscription;
    const snapshot = this.snapshot;
    if (!subscription || !snapshot) return;
    const { players, channel } = subscription;
    const current = () =>
      this.subscription === subscription && this.deps.transport.isActive();
    this.apply(snapshot, players, current);
    if (current() && this.needsServerRepair) channel.scheduleRefresh();
    if (restored) this.resumeEnd(current);
  }

  repairStaleReconnect(snapshot: MatchSyncSnapshot) {
    this.sync.waitForHistory(undefined, snapshot.revision);
    this.delivery?.recordProgress(snapshot);
    this.subscription?.channel.requestRefresh();
  }

  prepareEnd(action: "close" | "propose" = "close") {
    this.refreshRecovery();
    const result = this.deps.moves.prepareEnd(
      action,
      this.state,
      this.snapshot,
      this.sync.behind,
    );
    if (result === "recover") this.deps.recover();
    return result === true;
  }

  confirmTimerClaim(evidence?: MatchSyncSnapshot) {
    if (this.verifiedResult) return;
    if (
      !this.deps.transport.isActive() ||
      !this.sync.waitForResult(evidence) ||
      !this.subscription
    )
      return;
    const { channel } = this.subscription;
    const snapshot = this.snapshot;
    // Missing records already trigger a repair through the channel.
    if (!snapshot || (snapshot.hostMatch && snapshot.guestMatch))
      channel.requestRefresh();
  }

  private actionReady(matchId: string, action: "check" | "move" | "surrender") {
    if (action !== "check") this.refreshRecovery(matchId);
    const { transport } = this.deps;
    const { delivery } = this;
    const { context } = transport;
    const local = this.own;
    if (
      !context.canWrite ||
      context.matchId !== matchId ||
      !transport.isActive() ||
      !delivery ||
      !local ||
      this.resultPendingOrApplied ||
      this.sync.behind ||
      (this.sync.incomplete &&
        (action !== "surrender" || !delivery.hasPendingMoves)) ||
      local.timer.state === "finished" ||
      local.status === "surrendered" ||
      this.deps.hasPendingSurrender()
    )
      return false;
    if (action !== "check" && !delivery.prepareAction()) return false;
    if (action === "surrender") return delivery.canEnqueue;
    if (delivery.isConflicted || !sameState(delivery.latest, local)) {
      if (action === "move") this.deps.recover();
      return false;
    }
    return delivery.canEnqueue;
  }

  canSend(matchId: string) {
    return this.actionReady(matchId, "check");
  }

  prepareSurrender(matchId: string) {
    if (!this.actionReady(matchId, "surrender")) return false;
    this.deps.moves.holdIncompletePair(this.snapshot, this.sync.behind);
    return true;
  }

  prepareMove(matchId: string) {
    return this.actionReady(matchId, "move");
  }

  send(moveFen: string, fen: string, matchId: string) {
    if (!this.canSend(matchId) && !this.prepareMove(matchId)) return;
    const { transport } = this.deps;
    const { delivery } = this;
    const local = this.own;
    if (!local || !delivery) return;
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

  stop(verifiedReconnect = false) {
    const previous = this.subscription;
    if (previous && !verifiedReconnect && this.deps.hasPendingEnd())
      this.delivery?.requirePairForEnd();
    this.subscription = null;
    this.setRepairStalled(false);
    this.applied = null;
    this.sync.reset();
    this.loadingProfiles.clear();
    if (previous) this.deps.transport.stop(previous.channel);
    const delivery = this.delivery;
    if (delivery?.needsPair)
      queueMicrotask(() => delivery.resumeDetachedRecovery());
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
    const canStart = () => current() && (stillAdmitting?.() ?? true);
    if (this.subscription) {
      const { channel } = this.subscription;
      const snapshot = this.snapshot;
      if (
        snapshot &&
        this.matchesInvite(snapshot) &&
        (!actorUid || playerMatch(snapshot, actorUid)) &&
        [...players].every((uid) => playerMatch(snapshot, uid))
      ) {
        this.apply(snapshot, players, current);
        if (current() && this.needsServerRepair) channel.requestRefresh();
      } else channel.refresh();
    } else {
      const final = this.verifiedResult;
      if (
        final &&
        (!initialSnapshot || initialSnapshot.revision <= final.revision)
      )
        initialSnapshot = final;
      const initial =
        initialSnapshot && this.sync.seed(initialSnapshot)
          ? initialSnapshot
          : this.sync.verifiedResult;
      if (!isActive()) return;
      const channel = new services.MatchSyncChannel({
        ...transport.options,
        feed: socket.feed("matches"),
        inviteId,
        matchId,
        sync: this.sync,
        needsBoardRepair: () => this.needsServerRepair,
        needsLocalRetry: () => this.deps.moves.waitingForStorage,
        awaitingCorrection: () =>
          this.awaitingResult ||
          (this.sync.behind &&
            !!(this.verifiedResult || this.delivery?.awaitingCorrection)),
        onRepairStalled: (stalled) => {
          if (current())
            this.setRepairStalled(stalled || this.deps.moves.waitingForStorage);
        },
        requiredPlayerIds: (candidate) => {
          const latest = candidate ?? this.snapshot;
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
            {
              signal,
              ...(this.delivery?.needsResultCheck && { checkResult: true }),
            },
          ),
        onSnapshot: (snapshot, retry, unsealed) => {
          if (!this.subscription || !current()) return;
          if (snapshot.revision < (this.snapshot?.revision ?? 0)) return;
          const restored = this.deps.moves.restore(
            this.state,
            this.deps.invite(),
          );
          this.apply(snapshot, players, current, retry, unsealed);
          if (restored) this.resumeEnd(current);
        },
        onError: (error) =>
          services.console.error("Error receiving matches:", error),
      });
      if (!transport.track(channel)) return;
      this.subscription = { players, channel };
      if (initial) this.apply(initial, players, canStart);
    }
    if (actorUid && players.size === 0 && canStart()) {
      const { hostId, guestId } = this.deps.invite();
      const opponent = actorUid === hostId ? guestId : hostId;
      if (opponent && !services.profilesForUids[opponent])
        void this.loadProfile(
          opponent,
          () => current() && players.size === 0,
          "initial",
        );
    }
    for (const uid of added) {
      if (!canStart()) return;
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
    const start = this.deps.round().timer;
    if (
      start &&
      (timer.state === "idle" ||
        (timer.state === "running" && timer.turnNumber < start.turnNumber))
    )
      return start;
    return timer;
  }

  private reconcileOwn(actor: Match): LiveMatchUpdate["ownChange"] {
    if (!this.own) {
      this.deps.moves.ensure(actor);
      this.own = this.deps.withConfirmedSurrender({
        ...actor,
        ...this.delivery?.latest,
      });
    }
    const local = this.own;
    if (actor.color !== local.color) return null;
    const advanced = this.delivery?.acceptLiveAdvance(local, actor) ?? false;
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

  private boardTransition(decision: AcceptedRound, actor: Match | null) {
    if (decision.progress.correctedVariant)
      return decision.kind === "finish" ? "replace" : "resume";
    if (decision.kind === "play")
      return decision.game && (this.needsRepair || this.delivery?.needsPair)
        ? "resume"
        : "update";

    const previous = this.state.progress?.final;
    if (
      previous &&
      decision.progress.final &&
      !sameReplayPair(previous, decision.progress.final)
    )
      return "replace";
    if (
      (this.resultPendingOrApplied && !this.verifiedResult) ||
      this.delivery?.hasPendingMoves ||
      this.delivery?.isConflicted
    ) {
      const pair = decision.progress.final;
      if (!this.applied || !pair?.guestPlayerId) return "replace";
      const liveEnding = !this.resultPendingOrApplied || this.awaitingResult;
      if (
        liveEnding &&
        (actor?.status !== "active" ||
          decision.game.gameModel.winner !== undefined ||
          resolveSurrenderOrTimer(
            this.applied.hostMatch,
            this.applied.guestMatch,
          ))
      )
        return "replace";
      const matches = (uid: string, match: Match | null) =>
        matchesDisplayedPlayer(
          this.player(uid),
          match,
          liveEnding,
          uid !== this.deps.transport.context.actorUid,
        );
      return matches(pair.hostPlayerId, pair.hostMatch) &&
        matches(pair.guestPlayerId, pair.guestMatch)
        ? "confirm"
        : "replace";
    }
    if (
      actor &&
      (actor.color !== this.own?.color || !coversMovePosition(actor, this.own))
    )
      return "replace";
    return "update";
  }

  private apply(
    source: MatchSyncSnapshot,
    players: ReadonlySet<string>,
    current: () => boolean,
    retry = false,
    unsealed?: MatchSyncSnapshot,
  ) {
    if (!current()) return;
    const { context, services } = this.deps.transport;
    const actorUid = context.canWrite ? context.actorUid : null;
    const round = this.state;
    const waiting = this.awaitingResult;
    const restoring = this.sync.restoring;
    const outcome = this.sync.resolve(source, this.deps.moves, unsealed);
    if (!outcome) {
      if (round.retained) {
        this.sync.waitForHistory();
        this.deps.moves.holdIncompletePair(source, true);
      }
      return;
    }
    const { pair, decision: incoming, restoredConflict, storage } = outcome;
    if (storage) return this.waitForStorage(storage);
    if (restoring && !(incoming && "game" in incoming && incoming.game))
      this.setRepairStalled(!!this.subscription?.channel.repairStalled);
    if (incoming?.kind === "wait") return;
    const partialEcho = pair !== source;
    source = pair;
    if (!incoming || (partialEcho && this.applied)) {
      this.sync.waitForHistory();
      if (
        incoming?.kind === "finish" &&
        this.delivery?.confirmFinal(pair, incoming) &&
        current()
      )
        this.deps.moves.accept(pair, round, incoming, false);
      return;
    }
    if (restoredConflict) this.sync.waitForHistory();
    let decision = incoming;
    if (decision.kind === "stale") {
      this.sync.waitForHistory(source);
      if (this.applied || !round.progress?.final) return;
      source = round.progress.final;
      const final = round.replay.inspect(source);
      if (final.phase !== "completed") return;
      decision = { kind: "finish", progress: round.progress, game: final.game };
    }
    const actor = actorUid ? playerMatch(source, actorUid) : null;
    if (decision.game) delete round.retained;
    const terminal = decision.kind === "finish";
    const transition = this.boardTransition(decision, actor);

    const adoptResult = transition === "replace" || transition === "confirm";
    const restorePlay =
      transition === "resume" &&
      (waiting || !!decision.progress.correctedVariant);
    if (incoming.kind !== "stale")
      this.sync.applied(decision, partialEcho, restorePlay);
    if (restorePlay) this.setRepairStalled(false);
    if (decision.kind === "play") {
      if (!decision.game) {
        this.delivery?.recordProgress(source);
        if (this.deps.hasPendingEnd())
          this.deps.moves.holdIncompletePair(source, this.sync.behind);
      } else if (actor) {
        this.deps.moves.ensure(actor);
        this.delivery?.recordProgress(source, decision.progress);
        if (transition === "resume" && this.delivery?.rejectedBaseline) {
          this.delivery.resetAfterConflict(
            actor,
            decision.progress.correctedVariant,
          );
        } else if (transition === "resume" && this.delivery?.hasPendingMoves) {
          try {
            this.delivery.resumeVerifiedMoves(actor);
          } catch {
            this.deps.recover();
            return;
          }
        }
      }
    }
    let ownChange = actor && !adoptResult ? this.reconcileOwn(actor) : null;
    let restoredMoves = false;
    if (transition === "resume" && this.own && this.delivery && actor) {
      const queued = this.delivery.latest;
      if (!sameState(queued, this.own) && coversMovePosition(queued, actor)) {
        this.own = { ...this.own, ...queued, gameVariant: actor.gameVariant };
        ownChange = "advanced";
        restoredMoves = true;
      }
    }
    if (!current()) return;
    const visible = (uid: string | null, match: Match | null) => {
      if (!uid || !match) return null;
      if (uid === actorUid)
        return adoptResult ? { ...match } : this.own && { ...this.own };
      return players.has(uid) ? match : null;
    };
    const snapshot = {
      ...source,
      hostMatch: visible(source.hostPlayerId, source.hostMatch),
      guestMatch: visible(source.guestPlayerId, source.guestMatch),
    };
    if (source.ordered && !sameReplayPair(snapshot, source))
      delete snapshot.ordered;
    const last = this.applied;
    if (terminal && (!snapshot.hostMatch || !snapshot.guestMatch)) return;
    if (actorUid && !terminal) {
      if (!this.sync.behind)
        this.deps.moves.accept(
          source,
          round,
          decision,
          transition === "resume",
        );
      this.deps.observeCompletion(
        source,
        decision.game ? "ongoing" : "unknown",
      );
    }
    if (!current()) return;
    if (
      !ownChange &&
      !retry &&
      !restoring &&
      last?.revision === snapshot.revision &&
      !!last.hostMatch === !!snapshot.hostMatch &&
      !!last.guestMatch === !!snapshot.guestMatch
    ) {
      if (terminal && round.progress?.final)
        this.delivery?.confirmFinal(source, decision);
      return;
    }

    this.applied = snapshot;
    if (
      !ownChange &&
      !(snapshot.hostMatch && snapshot.hostPlayerId !== actorUid) &&
      !(snapshot.guestMatch && snapshot.guestPlayerId !== actorUid)
    )
      return;
    let replay: LiveMatchUpdate["replay"];
    if (transition === "replace" || restorePlay || restoredMoves) {
      const game =
        (restorePlay || restoredMoves) && this.delivery?.hasPendingMoves
          ? getTrustedGameFromMatchPair(snapshot)
          : round.replay.take(source);
      if (game) replay = { kind: "repair", game };
    } else if (
      decision.game &&
      (!last?.hostMatch || !last.guestMatch) &&
      sameReplayPair(snapshot, source)
    ) {
      replay = { kind: "initial", takeGame: () => round.replay.take(snapshot) };
    }
    const finished = services.didReceiveMatchUpdates(
      {
        snapshot,
        actorUid,
        ownChange,
        ...(replay && { replay }),
        ...(terminal && { confirmedResult: true }),
      },
      current,
    );
    if (!current() || this.applied !== snapshot) return;
    if (decision.kind !== "finish") {
      if (finished) this.markLocalFinish();
      return;
    }
    if (!finished) {
      this.sync.waitForResult(source);
      return;
    }
    if (actor && adoptResult) {
      this.deps.moves.ensure(actor);
      this.delivery?.acceptResult(actor);
      this.own = { ...actor };
    }
    if (actor) this.delivery?.recordProgress(source, decision.progress);
    const previous = round.progress?.final;
    this.sync.finish(decision);
    this.setRepairStalled(false);
    if (actorUid && current()) {
      if (!previous) this.deps.observeCompletion(source, "completed");
      this.deps.moves.accept(
        source,
        round,
        decision,
        !previous || !sameReplayPair(previous, source),
      );
    }
  }
}
