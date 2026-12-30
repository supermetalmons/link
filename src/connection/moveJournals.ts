import type { ConnectionServices } from "./browserConnectionServices";
import type { Match } from "./connectionModels";
import type { LiveMatchRound } from "./liveMatchRound";
import type { LiveMatchTransport } from "./liveMatchTransport";
import { classifyGameReadFailure } from "./matchAdmission";
import type { MatchRuntimeContext } from "./matchRuntimeContext";
import { includeConfirmed, type ResultCheckpoint } from "./moveJournal";
import type { RoundState } from "./roundReconciliation";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import type { InviteMetadataSnapshot } from "@mons/shared/invite-metadata";
import {
  moveDeliveryStorageKey,
  type MoveDelivery,
  type MoveDeliveryScope,
  type MoveDeliveryStorage,
} from "./moveDelivery";
import type { AdmittedMatch } from "./matchAdmission";
import type { LiveMatchBoard } from "./liveMatchBoard";
import { resolveRound, beginMoveRecovery } from "./moveRecovery";
import type { AuthTokenProvider } from "../services/authApi";

type JournalSeed = Pick<Match, "fen" | "flatMovesString" | "gameVariant">;
const MAX_RECENT_RECEIPTS = 8;

type Players = Pick<InviteMetadataSnapshot, "hostId" | "guestId">;

export function samePlayers(first: Players, second: Players) {
  return first.hostId === second.hostId && first.guestId === second.guestId;
}

function roundPlayers(
  snapshot: Pick<MatchSyncSnapshot, "hostPlayerId" | "guestPlayerId">,
) {
  return { hostId: snapshot.hostPlayerId, guestId: snapshot.guestPlayerId };
}

export type MoveJournalSession = {
  readonly context: MatchRuntimeContext;
  readonly invite: Players;
  readonly transport: LiveMatchTransport;
  readonly board: LiveMatchBoard;
  readonly hasPendingEnd: boolean;
  round(): LiveMatchRound;
  recover(): void;
};

type Dependencies = {
  services: Pick<
    ConnectionServices,
    | "MoveDelivery"
    | "window"
    | "navigator"
    | "console"
    | "sessionAuth"
    | "submitMoveViaApi"
    | "readMatchSyncViaApi"
    | "readMatchSnapshotViaApi"
  >;
  live(): MoveJournalSession | null;
  endCheckpoint(scope: MoveDeliveryScope): ResultCheckpoint | undefined;
  onConfirmed(delivery: MoveDelivery, final?: MatchSyncSnapshot): void;
  onDetachedDrain(): void;
  onRejected(scope: MoveDeliveryScope): void;
  tokenProvider(uid: string): AuthTokenProvider & { assertCurrentUser(): void };
};

export function moveScope(
  context: MatchRuntimeContext & { actorUid: string },
): MoveDeliveryScope {
  const { loginUid, inviteId, matchId, actorUid } = context;
  return { loginUid, inviteId, matchId, playerId: actorUid };
}

export async function flushMoves(
  delivery: MoveDelivery | undefined,
  options?: { waitForReadmission: boolean },
) {
  try {
    await delivery?.flush(options);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "match-move-finished")
      throw error;
  }
}

export class MoveJournals {
  private readonly deps: Dependencies;
  private readonly deliveries = new Map<string, MoveDelivery>();
  private readonly confirmedSurrenders = new Map<string, Players>();
  private readonly recent = new Map<
    string,
    { moves: string; finished: boolean; checkpoint: ResultCheckpoint | null }
  >();
  private recoveredBeforeStartup: Set<string> | null = new Set();

  constructor(deps: Dependencies) {
    this.deps = deps;
  }

  private current(scope: MoveDeliveryScope) {
    const live = this.deps.live();
    return live &&
      live.transport.isActive() &&
      live.context.loginUid === scope.loginUid &&
      live.context.inviteId === scope.inviteId &&
      live.context.matchId === scope.matchId &&
      live.context.actorUid === scope.playerId
      ? live
      : null;
  }

  currentRound(scope: MoveDeliveryScope, players: Players) {
    const live = this.current(scope);
    if (live && samePlayers(players, live.invite)) return live.round();
  }

  applyReadback(scope: MoveDeliveryScope, snapshot: MatchSyncSnapshot) {
    const round = this.currentRound(scope, roundPlayers(snapshot));
    round?.currentBoard()?.captureRecovery()?.(snapshot);
    return round?.boardState;
  }

  private socketFor(scope: MoveDeliveryScope) {
    const live = this.deps.live();
    if (live?.context.loginUid !== scope.loginUid) return null;
    const { socket } = live.transport;
    return socket.canSubmitMove(scope) ? socket : null;
  }

  recover(scope: MoveDeliveryScope, players?: Players) {
    const live = this.current(scope);
    if (live && (!players || samePlayers(players, live.invite))) live.recover();
  }

  matchesSurrender(scope: MoveDeliveryScope, players: Players) {
    const live = this.current(scope);
    if (live?.invite.guestId) return samePlayers(players, live.invite);
    const checkpoint = this.find(scope)?.lastProgress;
    return !checkpoint || samePlayers(players, roundPlayers(checkpoint));
  }

  confirmSurrender(scope: MoveDeliveryScope, players: Players) {
    if (!this.matchesSurrender(scope, players)) return false;
    this.confirmedSurrenders.set(moveDeliveryStorageKey(scope), players);
    const live = this.current(scope);
    if (live?.board.own && samePlayers(players, live.invite))
      live.board.own.status = "surrendered";
    return true;
  }

  withConfirmedSurrender(scope: MoveDeliveryScope, match: Match): Match {
    return this.hasConfirmedSurrender(scope)
      ? { ...match, status: "surrendered" }
      : match;
  }

  hasConfirmedSurrender(scope: MoveDeliveryScope) {
    return this.reconcileSurrender(
      moveDeliveryStorageKey(scope),
      this.current(scope)?.invite,
    );
  }

  private reconcileSurrender(key: string, players?: Players) {
    const confirmed = this.confirmedSurrenders.get(key);
    if (!confirmed) return false;
    if (!players || samePlayers(confirmed, players)) return true;
    if (players.guestId) this.confirmedSurrenders.delete(key);
    return false;
  }

  beginRecovery(loginUid: string, inviteId: string) {
    const prefetchStale = this.recoveredBeforeStartup?.has(inviteId);
    this.recoveredBeforeStartup = null;
    return beginMoveRecovery(loginUid, inviteId, {
      prefetchStale,
      deliveries: this.deliveries,
      getDelivery: (scope, match) => this.open(scope, match),
    });
  }

  recoverAdmission(
    admitted: AdmittedMatch,
    loginUid: string,
    state: RoundState,
    moves: ReturnType<typeof beginMoveRecovery>,
    reconnect: MoveJournalSession | null,
  ) {
    const { match, actorUid } = admitted;
    let own: Match | null = null;
    if (!actorUid || !admitted.myMatch)
      return { admitted, own, verified: false };
    const { inviteId, matchId } = match;
    const scope = { inviteId, matchId, loginUid, playerId: actorUid };
    const delivery = this.open(scope, null);
    const readRevision = delivery ? moves.hold(delivery) : undefined;
    const latest = reconnect?.board.snapshot;
    if (
      delivery &&
      readRevision !== delivery.confirmationVersion &&
      latest &&
      latest.revision > match.revision &&
      latest.revision === state.progress?.revision
    ) {
      const actor =
        latest.hostPlayerId === actorUid ? latest.hostMatch : latest.guestMatch;
      if (actor) admitted = { ...admitted, match: latest, myMatch: actor };
    }
    this.restoreProgress(scope, admitted.match, state);
    const { decision } = resolveRound(
      admitted.match,
      state,
      delivery,
      "admission",
    );
    if (decision?.kind === "play") {
      if (decision.game && delivery?.needsPair)
        delivery.recordProgress(admitted.match, decision.progress);
      own = moves.reconcile(
        matchId,
        actorUid,
        admitted.myMatch,
        decision.progress.correctedVariant,
      );
    } else if (
      decision?.kind === "stale" &&
      !state.progress?.final &&
      delivery &&
      !delivery.rejectedBaseline &&
      (reconnect || delivery.hasPendingMoves)
    ) {
      if (
        !delivery.hasPendingMoves ||
        (reconnect && !reconnect.hasPendingEnd)
      ) {
        try {
          delivery.checkBaseline(admitted.myMatch, readRevision);
        } catch (error) {
          if (delivery.hasPendingMoves)
            reconnect?.board.repairStaleReconnect(admitted.match);
          throw error;
        }
      }
      own = { ...admitted.myMatch, ...delivery.latest };
    }
    return {
      admitted,
      own,
      verified: decision?.kind === "play" && !!decision.game,
    };
  }

  pauseInvite(loginUid: string, inviteId: string) {
    for (const delivery of this.deliveries.values()) {
      if (
        delivery.scope.loginUid === loginUid &&
        delivery.scope.inviteId === inviteId &&
        delivery.hasPendingMoves
      )
        delivery.pause("invite-not-found");
    }
  }

  refresh() {
    const uid = this.deps.services.sessionAuth.currentUser?.uid;
    for (const delivery of this.deliveries.values()) {
      if (delivery.scope.loginUid !== uid) delivery.pause();
      else delivery.wake(this.current(delivery.scope)?.round().boardState);
    }
  }

  private receipt(key: string, delivery: MoveDelivery) {
    const moves = delivery.confirmedMoves;
    const checkpoint = delivery.lastProgress;
    if (!checkpoint) {
      const previous = this.recent.get(key);
      if (previous?.finished && previous.moves === moves) return previous;
    }
    const finished =
      checkpoint?.recovery === "finish" ||
      this.reconcileSurrender(
        key,
        checkpoint ? roundPlayers(checkpoint) : undefined,
      );
    if (moves || finished || checkpoint) return { moves, finished, checkpoint };
  }

  prune(retained: ReadonlySet<string>) {
    for (const [key, delivery] of this.deliveries) {
      if (!retained.has(key) && delivery.retireIfIdle()) {
        this.recoveredBeforeStartup?.add(delivery.scope.inviteId);
        const receipt = this.receipt(key, delivery);
        if (receipt) {
          this.recent.delete(key);
          this.recent.set(key, receipt);
          if (this.recent.size > MAX_RECENT_RECEIPTS)
            this.recent.delete(this.recent.keys().next().value!);
        }
        this.deliveries.delete(key);
      }
    }
    for (const key of this.confirmedSurrenders.keys()) {
      if (!retained.has(key) && !this.deliveries.has(key))
        this.confirmedSurrenders.delete(key);
    }
  }

  restoreProgress(
    scope: MoveDeliveryScope,
    snapshot: MatchSyncSnapshot,
    state: RoundState,
  ) {
    const key = moveDeliveryStorageKey(scope);
    this.reconcileSurrender(key, roundPlayers(snapshot));
    const end = this.deps.endCheckpoint(scope);
    if (end) state.retained = end;
    if (state.progress || state.retained) return;
    const delivery = this.deliveries.get(key);
    if (delivery?.hasPendingMoves) return;
    const receipt =
      (delivery && this.receipt(key, delivery)) ?? this.recent.get(key);
    if (!receipt) return;
    const { moves, finished, checkpoint } = receipt;
    const retained = {
      hostPlayerId: checkpoint?.hostPlayerId ?? snapshot.hostPlayerId,
      guestPlayerId: checkpoint?.guestPlayerId ?? snapshot.guestPlayerId,
      hostMoves: checkpoint?.hostMoves ?? "",
      guestMoves: checkpoint?.guestMoves ?? "",
      revision: checkpoint?.revision ?? 0,
      recovery: finished ? ("finish" as const) : null,
    };
    state.retained = includeConfirmed(retained, scope.playerId, moves);
  }

  find(scope: MoveDeliveryScope) {
    return this.deliveries.get(moveDeliveryStorageKey(scope));
  }

  open(scope: MoveDeliveryScope, match: JournalSeed): MoveDelivery;
  open(
    scope: MoveDeliveryScope,
    match: JournalSeed | null,
  ): MoveDelivery | null;
  open(scope: MoveDeliveryScope, match: JournalSeed | null) {
    const key = moveDeliveryStorageKey(scope);
    const existing = this.deliveries.get(key);
    if (existing) return existing;
    const { services } = this.deps;
    const recoverBoard = () => this.recover(scope);
    const options: ConstructorParameters<typeof MoveDelivery>[2] = {
      get storage(): MoveDeliveryStorage | null {
        try {
          return services.window?.sessionStorage ?? null;
        } catch {
          return null;
        }
      },
      isAuthorized: () =>
        services.sessionAuth.currentUser?.uid === scope.loginUid,
      isCurrentBoard: () => !!this.current(scope),
      isOnline: () =>
        typeof services.navigator === "undefined" || services.navigator.onLine,
      submit: (request, options) =>
        services.submitMoveViaApi(
          request,
          this.deps.tokenProvider(scope.loginUid),
          {
            ...options,
            socket: this.socketFor(scope),
          },
        ),
      read: async (options) => {
        const response = await services.readMatchSnapshotViaApi(
          { playerId: scope.playerId, matchId: scope.matchId },
          options,
        );
        return response.match;
      },
      readDetachedMatch: async (signal) => {
        const provider = this.deps.tokenProvider(scope.loginUid);
        try {
          const { snapshot } = await services.readMatchSyncViaApi(
            scope.inviteId,
            scope.matchId,
            provider,
            { signal },
          );
          provider.assertCurrentUser();
          const retained = this.deps.endCheckpoint(scope);
          return { kind: "snapshot", snapshot, retained };
        } catch (error) {
          provider.assertCurrentUser();
          return classifyGameReadFailure(error);
        }
      },
      onError: (error, kind) => {
        services.console.error("Move delivery:", kind, error);
        if (kind === "conflict") recoverBoard();
      },
      onRejected: () => this.deps.onRejected(scope),
      onRemoteAdvance: recoverBoard,
      onConfirmed: this.deps.onConfirmed,
      onDetachedDrain: this.deps.onDetachedDrain,
    };
    const delivery = match
      ? new services.MoveDelivery(scope, match, options)
      : services.MoveDelivery.restore(scope, options);
    if (delivery) this.deliveries.set(key, delivery);
    return delivery;
  }
}
