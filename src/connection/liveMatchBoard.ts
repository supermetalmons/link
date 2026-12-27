import { withLatestRatings } from "../utils/playerRatings";
import {
  isHistoricalMatchPair,
  normalizeHistoricalMatchRecord,
} from "@mons/shared/game-sessions";
import type { InviteMetadataSnapshot } from "@mons/shared/invite-metadata";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import { matchTimersEqual } from "@mons/shared/timers";
import { createMatchSyncSocketProtocols } from "../services/matchSyncApi";
import type {
  HistoricalMatchPair,
  Match,
  OwnMatchUpdate,
  PlayerProfile,
} from "./connectionModels";
import type { MoveDelivery } from "./moveDelivery";
import type { MatchSyncChannel } from "./matchSyncChannel";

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

function playerMatch(snapshot: MatchSyncSnapshot, uid: string) {
  return uid === snapshot.hostPlayerId
    ? snapshot.hostMatch
    : uid === snapshot.guestPlayerId
      ? snapshot.guestMatch
      : null;
}

export class LiveMatchBoard {
  private readonly deps: BoardDependencies;
  private readonly records = new Map<string, Match>();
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

  get snapshot() {
    return this.subscription?.snapshot ?? null;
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
    return uid === context.actorUid
      ? this.own
      : (this.records.get(uid) ?? null);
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
    this.records.clear();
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
        added.every((uid) => playerMatch(snapshot, uid))
      ) {
        this.apply(snapshot, players, current);
      } else channel.refresh();
    } else {
      const channel = new services.MatchSyncChannel({
        ...transport.options,
        feed: socket.feed("matches"),
        inviteId,
        matchId,
        requiredPlayerIds: () => players,
        ...(initialSnapshot ? { initialSnapshot } : {}),
        getProtocols: transport.protocols(createMatchSyncSocketProtocols),
        readMatches: (signal) =>
          services.readMatchSyncViaApi(
            inviteId,
            matchId,
            transport.tokenProvider(),
            { signal },
          ),
        onSnapshot: (snapshot) => {
          if (!this.subscription || !current()) return;
          this.subscription.snapshot = snapshot;
          this.apply(snapshot, players, current);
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

  private apply(
    snapshot: MatchSyncSnapshot,
    players: ReadonlySet<string>,
    current: () => boolean,
  ) {
    if (!current() || !this.matchesInvite(snapshot)) return;
    const { context, services } = this.deps.transport;
    const matches = new Map<string, Match>();
    for (const uid of players) {
      const value = playerMatch(snapshot, uid);
      if (value) {
        this.records.set(uid, value);
        matches.set(uid, value);
      } else this.records.delete(uid);
    }
    let ownUpdate: OwnMatchUpdate | undefined;
    if (context.canWrite && context.actorUid) {
      this.deps.observeCompletion(snapshot);
      const actor = playerMatch(snapshot, context.actorUid);
      const local = this.own;
      if (actor && local && actor.color === local.color) {
        const movesAdvanced =
          this.deps.delivery?.acceptLiveAdvance(local, actor) ?? false;
        if (movesAdvanced) this.deps.onAdvance(local);
        const status =
          local.status === "surrendered" ? local.status : actor.status;
        const timer =
          local.timer.state === "finished" ? local.timer : actor.timer;
        if (
          movesAdvanced ||
          status !== local.status ||
          !matchTimersEqual(timer, local.timer)
        ) {
          this.own = { ...(movesAdvanced ? actor : local), status, timer };
          ownUpdate = { match: this.own, movesAdvanced };
        }
      }
    }
    if (current())
      services.didReceiveMatchUpdates(
        matches,
        context.matchId,
        current,
        ownUpdate,
      );
  }
}
