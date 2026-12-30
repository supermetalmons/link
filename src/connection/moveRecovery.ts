import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import { sameReplayPair } from "./matchCompletion.ts";
import {
  reconcileRound,
  sameRoundPlayers,
  type Journal,
  type RoundState,
} from "./roundReconciliation.ts";
import type { Match } from "./connectionModels";
import type { MoveDeliveryScope, MoveDeliveryState } from "./moveJournal.ts";

type AdmissionDelivery = {
  readonly scope: MoveDeliveryScope;
  readonly confirmationVersion: number;
  readonly isConflicted: boolean;
  suspend(): void;
  resume(): void;
  reconcile(match: Match, revision: number): MoveDeliveryState;
  resetAfterConflict(match: Match, correctedVariant?: string): void;
};

type RoundDelivery = Journal & {
  readonly resultRevision: number | null;
  readonly isConflicted: boolean;
  readonly needsResultCheck: boolean;
  preparePair(
    snapshot: MatchSyncSnapshot,
    revision: number,
    recovering: boolean,
  ): boolean;
  clearLegacyFinish(snapshot: MatchSyncSnapshot): boolean;
};

type Journals = {
  deliveries: ReadonlyMap<string, AdmissionDelivery>;
  prefetchStale?: boolean | undefined;
  getDelivery(scope: MoveDeliveryScope, match: Match): AdmissionDelivery;
};

export function beginMoveRecovery(
  loginUid: string,
  inviteId: string,
  journals: Journals,
) {
  const suspended = new Map<AdmissionDelivery, number>();
  const belongsToInvite = ({ scope }: AdmissionDelivery) =>
    scope.loginUid === loginUid && scope.inviteId === inviteId;

  function suspend(delivery: AdmissionDelivery) {
    delivery.suspend();
    const revision = delivery.confirmationVersion;
    suspended.set(delivery, revision);
    return revision;
  }

  function beforeRead() {
    for (const delivery of journals.deliveries.values())
      if (belongsToInvite(delivery)) suspend(delivery);
  }

  function hold(delivery: AdmissionDelivery) {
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

// An incomplete copy of an accepted final does not establish a newer position.
function observedPair(
  snapshot: MatchSyncSnapshot,
  final?: MatchSyncSnapshot | null,
) {
  if (!final || (snapshot.hostMatch && snapshot.guestMatch)) return snapshot;
  return sameReplayPair(snapshot, {
    ...final,
    hostMatch: snapshot.hostMatch && final.hostMatch,
    guestMatch: snapshot.guestMatch && final.guestMatch,
  })
    ? final
    : snapshot;
}

export function resolveRound(
  incoming: MatchSyncSnapshot,
  state: RoundState | undefined,
  delivery: RoundDelivery | null,
  source: "live" | "admission" | "detached" | "final",
  unsealed?: MatchSyncSnapshot,
) {
  const pair = observedPair(incoming, state?.progress?.final);
  const retained = state?.retained;
  const revision = Math.max(
    state?.observedRevision ?? 0,
    delivery?.resultRevision ?? 0,
    retained && sameRoundPlayers(pair, retained) ? retained.revision : 0,
  );
  const conflicted = delivery?.isConflicted;
  const ready =
    delivery?.preparePair(
      pair,
      revision,
      source === "admission" || source === "detached",
    ) !== false;
  const observedRevision = Math.max(revision, pair.revision);
  if (source === "live" && state) state.observedRevision = observedRevision;
  const restored =
    ready &&
    unsealed &&
    state?.replay &&
    !state.progress?.final &&
    delivery?.needsResultCheck &&
    pair.revision >= revision &&
    pair.revision === unsealed.revision &&
    sameReplayPair(pair, unsealed) &&
    state.replay.inspect(pair).phase === "ongoing" &&
    delivery.clearLegacyFinish(pair);
  if (restored) delete state.retained;
  return {
    pair,
    observedRevision,
    restoredConflict: !conflicted && !!delivery?.isConflicted,
    decision: ready
      ? reconcileRound(
          pair,
          restored ? { ...state, recovery: null } : state,
          delivery,
        )
      : null,
  };
}
