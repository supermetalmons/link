import type { InviteMetadataSnapshot } from "@mons/shared/invite-metadata";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import {
  needsResultProof,
  resolveRound,
  retainEvidence,
  sameRoundPlayers,
  strongestRecovery,
  type AcceptedRound,
  type RoundState,
  type RoundWait,
} from "./roundReconciliation.ts";
import type { MoveDelivery } from "./moveDelivery.ts";
import type { RematchEndDelivery } from "./rematchEndDelivery.ts";
import type { Match } from "./connectionModels";
import type { MoveDeliveryScope, MoveDeliveryState } from "./moveJournal.ts";

type Journals = {
  deliveries: ReadonlyMap<string, MoveDelivery>;
  prefetchStale?: boolean | undefined;
  getDelivery(scope: MoveDeliveryScope, match: Match): MoveDelivery;
};

export function beginMoveRecovery(
  loginUid: string,
  inviteId: string,
  journals: Journals,
) {
  const suspended = new Map<MoveDelivery, number>();
  const belongsToInvite = ({ scope }: MoveDelivery) =>
    scope.loginUid === loginUid && scope.inviteId === inviteId;

  function suspend(delivery: MoveDelivery) {
    delivery.suspend();
    const revision = delivery.confirmationVersion;
    suspended.set(delivery, revision);
    return revision;
  }

  function beforeRead() {
    for (const delivery of journals.deliveries.values())
      if (belongsToInvite(delivery)) suspend(delivery);
  }

  function hold(delivery: MoveDelivery) {
    return suspended.get(delivery) ?? suspend(delivery);
  }

  function reconcile(
    matchId: string,
    playerId: string,
    match: Match,
    correctedVariant?: string,
  ): Match {
    const scope = { loginUid, inviteId, matchId, playerId };
    const delivery = journals.getDelivery(scope, match);
    const readRevision = hold(delivery);
    let position: MoveDeliveryState | undefined;
    try {
      if (delivery.isConflicted)
        delivery.resetAfterConflict(match, correctedVariant);
      else position = delivery.reconcile(match, readRevision);
    } catch (error) {
      if (!delivery.isConflicted) throw error;
      delivery.resetAfterConflict(match);
    }
    return { ...match, ...position };
  }

  function release() {
    for (const delivery of suspended.keys()) {
      suspended.delete(delivery);
      delivery.resume();
    }
  }

  return {
    beforeRead,
    hold,
    reconcile,
    release,
    needsFreshBootstrap: () => {
      if (journals.prefetchStale) return true;
      for (const delivery of journals.deliveries.values())
        if (belongsToInvite(delivery)) return true;
      return false;
    },
  };
}

type OpenMoves = (match: Match | null) => MoveDelivery | null | undefined;

function canUseRound(state: RoundState | undefined) {
  if (!state) return true;
  const final = state.progress?.final;
  return (
    !needsResultProof(state) &&
    state.catchUpTo === undefined &&
    (final ? final.revision >= state.observedRevision : !state.retained)
  );
}

export function canDispatch(
  action: "close" | "propose" | "withdraw",
  moves: MoveDelivery | undefined | null,
  state: RoundState | undefined,
  end: RematchEndDelivery,
) {
  if (action === "withdraw") return end.pending?.cancelPending === true;
  if (
    moves?.needsStorageRead ||
    moves?.hasPendingMoves ||
    moves?.isConflicted ||
    moves?.needsResultCheck
  )
    return false;
  if (!canUseRound(state)) return false;
  return action === "close" ? !end.needsResult : !end.pending;
}

export class SessionRecovery {
  readonly end: RematchEndDelivery;
  readonly scope: MoveDeliveryScope | null;
  private readonly open: OpenMoves;
  delivery: MoveDelivery | null | undefined;

  constructor(
    scope: MoveDeliveryScope | null,
    end: RematchEndDelivery,
    open: OpenMoves,
  ) {
    this.scope = scope;
    this.end = end;
    this.open = open;
  }

  start(own: Match | null) {
    this.delivery = this.open(own);
    this.delivery?.attach();
  }

  ensure(actor: Match) {
    return (this.delivery ??= this.open(actor));
  }

  get close() {
    return (
      this.scope && this.end.closeFor(this.scope.matchId, this.scope.playerId)
    );
  }

  get waitingForStorage() {
    return (
      !!this.delivery?.storageBlock ||
      (this.delivery === undefined && !!this.close)
    );
  }

  restore(state: RoundState, invite: InviteMetadataSnapshot) {
    const restored = !this.end.storageReady && this.end.attach(invite);
    if (
      !this.delivery &&
      this.scope &&
      (state.history || state.recovery) &&
      this.end.storageReady
    )
      this.delivery = this.open(null);
    if (!restored) return false;
    retainEvidence(state, this.close?.checkpoint);
    this.inheritWait(state, invite);
    return true;
  }

  inheritWait(state: RoundState, invite: InviteMetadataSnapshot) {
    if ((!state.history && !state.recovery) || state.progress?.final) return;
    const closing = !!this.close;
    if (!this.delivery?.hasPendingMoves && !closing) return;
    const revision = Math.max(state.catchUpTo ?? -1, state.observedRevision);
    if (revision < 0) return;
    this.recordWait(
      { kind: "history", source: null, revision },
      state,
      invite,
      closing,
    );
  }

  accept(
    snapshot: MatchSyncSnapshot,
    state: RoundState,
    decision: AcceptedRound,
    resumed: boolean,
  ) {
    if (this.delivery && this.end.needsResult)
      this.end.observeRound(snapshot, state, this.delivery, false, decision);
    if ((resumed || decision.kind === "finish") && this.close)
      this.end.resumeDeferred(resumed && decision.kind === "finish");
  }

  resolve(
    snapshot: MatchSyncSnapshot,
    state: RoundState,
    unsealed?: MatchSyncSnapshot,
  ) {
    const closing = this.close;
    if (closing && !this.delivery) this.delivery = this.open(null);
    return resolveRound(
      snapshot,
      state,
      closing ? this.delivery : (this.delivery ?? null),
      "live",
      unsealed,
    );
  }

  recordWait(
    wait: RoundWait,
    state: RoundState,
    invite: InviteMetadataSnapshot,
    pendingEnd: boolean,
  ) {
    const { delivery, scope } = this;
    if (!scope) return;
    if (wait.kind === "result") {
      if (!wait.source) return;
      if (this.close?.afterSurrender)
        this.end.recordIncomplete(
          wait.source,
          scope.playerId,
          delivery,
          state,
          wait.recovery,
        );
      delivery?.waitForResult(
        { ...wait.source, revision: state.observedRevision },
        wait.recovery,
      );
      return;
    }
    const { source, revision } = wait;
    if (
      revision > state.observedRevision &&
      !pendingEnd &&
      !delivery?.hasPendingMoves &&
      !delivery?.isConflicted
    )
      return;
    const snapshot =
      source?.revision === revision
        ? source
        : {
            inviteId: invite.inviteId,
            matchId: scope.matchId,
            hostPlayerId: invite.hostId,
            guestPlayerId: invite.guestId,
            hostMatch: null,
            guestMatch: null,
            revision,
          };
    const point = delivery?.lastProgress;
    if (
      !source &&
      point &&
      point.revision >= revision &&
      strongestRecovery(point.recovery, state.recovery) === point.recovery
    ) {
      // The in-memory checkpoint can be newer than the one saved with the queue.
      if (delivery?.hasPendingMoves && sameRoundPlayers(point, snapshot))
        delivery.waitForHistory();
    } else if (state.recovery && delivery?.hasPendingMoves)
      delivery.waitForResult(snapshot, state.recovery);
    else delivery?.waitForHistory(snapshot);
    if (this.close?.afterSurrender)
      this.end.recordIncomplete(
        snapshot,
        scope.playerId,
        delivery,
        state,
        state.recovery,
      );
    if (pendingEnd) delivery?.requirePairForEnd();
  }

  prepareEnd(
    action: "close" | "propose",
    state: RoundState,
    snapshot: MatchSyncSnapshot | null,
    behind: boolean,
  ) {
    const delivery = this.delivery;
    if (!delivery) return canUseRound(state) && !this.waitingForStorage;
    const final = state.progress?.final;
    if (final) {
      if (!canUseRound(state)) return false;
      if (delivery.prepareFinal(final, state)) return true;
      if (delivery.storageBlock)
        return delivery.storageBlock === "end" && action === "close";
      return "recover";
    }
    if (
      !delivery.prepareAction() ||
      delivery.isConflicted ||
      delivery.isFinished
    )
      return false;
    this.holdIncompletePair(snapshot, behind);
    return true;
  }

  holdIncompletePair(snapshot: MatchSyncSnapshot | null, behind: boolean) {
    const moves = this.delivery;
    if (!moves?.hasPendingMoves) return;
    if (
      behind ||
      moves.needsPair ||
      (snapshot?.guestPlayerId && (!snapshot.hostMatch || !snapshot.guestMatch))
    )
      moves.requirePairForEnd();
  }
}
