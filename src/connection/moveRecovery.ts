import type { Match } from "./connectionModels";
import type {
  MoveDelivery,
  MoveDeliveryScope,
  MoveDeliveryState,
} from "./moveDelivery.ts";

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
