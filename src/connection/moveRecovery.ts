import type { Match } from "./connectionModels";
import {
  moveDeliveryStorageKey,
  type MoveDelivery,
  type MoveDeliveryScope,
} from "./moveDelivery.ts";

type Journals = {
  deliveries: ReadonlyMap<string, MoveDelivery>;
  confirmedSurrenders: ReadonlySet<string>;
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
    suspended.set(delivery, delivery.confirmationVersion);
  }

  function beforeRead() {
    for (const delivery of journals.deliveries.values())
      if (belongsToInvite(delivery)) suspend(delivery);
  }

  function reconcile(matchId: string, playerId: string, match: Match): Match {
    const scope = { loginUid, inviteId, matchId, playerId };
    const key = moveDeliveryStorageKey(scope);
    const delivery = journals.getDelivery(scope, match);
    if (!suspended.has(delivery)) suspend(delivery);
    try {
      if (delivery.isConflicted) delivery.resetAfterConflict(match);
      else
        match = {
          ...match,
          ...delivery.reconcile(match, suspended.get(delivery)),
        };
    } catch (error) {
      if (!delivery.isConflicted) throw error;
      delivery.resetAfterConflict(match);
    }
    if (journals.confirmedSurrenders.has(key)) match.status = "surrendered";
    return match;
  }

  function release() {
    for (const delivery of suspended.keys()) {
      suspended.delete(delivery);
      delivery.resume();
    }
  }

  return {
    beforeRead,
    reconcile,
    release,
    hasJournal: () => {
      for (const delivery of journals.deliveries.values())
        if (belongsToInvite(delivery)) return true;
      return false;
    },
  };
}
