import type { InviteMetadataSnapshot } from "@mons/shared/invite-metadata";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import type { RoundBoardState } from "./liveMatchBoard";
import {
  StaleMatchCommand,
  type LiveMatchTransport,
} from "./liveMatchTransport";
import { moveDeliveryStorageKey, type MoveDeliveryScope } from "./moveDelivery";
import { MOVE_FINISHED } from "./moveJournal";
import { samePlayers, type MoveJournals } from "./moveJournals";
import type {
  RematchEndDelivery,
  SurrenderOutcome,
} from "./rematchEndDelivery";
import { reconcileRound } from "./roundReconciliation";

export type PendingSurrender = {
  promise: Promise<boolean>;
  outcome: Promise<SurrenderOutcome>;
  settle(outcome: SurrenderOutcome): void;
  cancelEnd?: () => void;
};

type Attempt = PendingSurrender & {
  scope: MoveDeliveryScope;
  invite: InviteMetadataSnapshot;
};

export type SurrenderRequest = {
  invite: InviteMetadataSnapshot;
  round: RoundBoardState;
  transport: Pick<LiveMatchTransport, "isActive" | "services">;
  token: ReturnType<LiveMatchTransport["tokenProvider"]>;
  readBack(): Promise<MatchSyncSnapshot | null>;
  onSuccess(): void;
  onFailure(error: unknown): void;
};

export class SurrenderDelivery {
  private readonly pending = new Map<string, Attempt>();
  private readonly journals: MoveJournals;
  private readonly onSettled: () => void;

  constructor(journals: MoveJournals, onSettled: () => void) {
    this.journals = journals;
    this.onSettled = onSettled;
  }

  retainedKeys() {
    return this.pending.keys();
  }

  find(
    scope: MoveDeliveryScope,
    players: Pick<InviteMetadataSnapshot, "hostId" | "guestId">,
  ) {
    const attempt = this.pending.get(moveDeliveryStorageKey(scope));
    return attempt && samePlayers(attempt.invite, players)
      ? attempt
      : undefined;
  }

  cancel(scope: MoveDeliveryScope) {
    const attempt = this.pending.get(moveDeliveryStorageKey(scope));
    if (!attempt) return;
    attempt.settle("cancelled");
    attempt.cancelEnd?.();
  }

  resolveInvitePlayers(loginUid: string, incoming: InviteMetadataSnapshot) {
    if (!incoming.guestId) return incoming;
    let known = incoming;
    for (const pending of this.pending.values()) {
      const { invite, scope } = pending;
      if (
        scope.loginUid === loginUid &&
        scope.inviteId === incoming.inviteId &&
        invite.guestId &&
        !samePlayers(incoming, invite) &&
        invite.revision >= known.revision
      )
        known = invite;
    }
    return known;
  }

  reconcile(loginUid: string, invite: InviteMetadataSnapshot) {
    if (!invite.guestId || !this.pending.size) return;
    for (const pending of this.pending.values()) {
      if (
        pending.scope.loginUid !== loginUid ||
        pending.scope.inviteId !== invite.inviteId ||
        !pending.invite.guestId ||
        invite.revision <= pending.invite.revision
      )
        continue;
      if (samePlayers(pending.invite, invite)) {
        pending.invite = invite;
        continue;
      }
      this.cancel(pending.scope);
    }
  }

  submit(
    scope: MoveDeliveryScope,
    end: RematchEndDelivery,
    {
      invite,
      round,
      transport,
      token,
      readBack,
      onSuccess,
      onFailure,
    }: SurrenderRequest,
  ) {
    const { pending, journals, onSettled } = this;
    const { services, isActive } = transport;
    const { inviteId, matchId, playerId: actorUid } = scope;
    const key = moveDeliveryStorageKey(scope);
    const current = () => pending.get(key) === attempt;
    const players = { hostId: invite.hostId, guestId: invite.guestId };
    const moves = journals.find(scope);
    const canSend = () => {
      if (!current()) return false;
      token.assertCurrentUser();
      if (!journals.matchesSurrender(scope, players)) return false;
      if (
        end.allowsSurrender(matchId, actorUid, attempt.invite) &&
        (!moves || moves.readyForSurrender())
      )
        return true;
      this.cancel(scope);
      journals.recover(scope, players);
      return false;
    };

    async function send(): Promise<boolean> {
      let submitted = false;
      try {
        await moves?.flushPrepared({ waitForReadmission: true });
        if (!canSend()) return false;
        submitted = true;
        await services.surrenderMatchViaApi(
          { inviteId, matchId, playerId: actorUid },
          token,
          {
            assertCanSend() {
              if (!canSend()) throw new StaleMatchCommand();
            },
          },
        );
      } catch (error) {
        if (
          !submitted &&
          !(error instanceof Error && error.message === MOVE_FINISHED)
        )
          throw error;
        if (!current()) return false;
        const snapshot = await readBack().catch((failure: unknown) => {
          attempt.settle({ unverified: failure });
          throw failure;
        });
        if (!current()) return false;
        if (!snapshot) {
          attempt.settle({ unverified: null });
          throw error;
        }
        token.assertCurrentUser();
        const live = journals.applyReadback(scope, snapshot);
        if (!current()) return false;
        const state = live?.boardState ?? round;
        const actor =
          snapshot.hostPlayerId === actorUid
            ? snapshot.hostMatch
            : snapshot.guestMatch;
        const latest = live?.currentBoard()?.snapshot;
        const evidence =
          latest && latest.revision > snapshot.revision ? latest : snapshot;
        const decision = reconcileRound(evidence, state, moves, "result");
        const verified = evidence === snapshot && decision.kind === "finish";
        if (decision.kind === "play" && decision.game) attempt.cancelEnd?.();
        else if (!verified) {
          end.recordIncomplete(
            evidence,
            actorUid,
            moves,
            state,
            decision.kind === "wait" ? decision.recovery : null,
          );
          attempt.settle({ unverified: null });
        }
        if (
          actor &&
          actor.status !== "surrendered" &&
          state.replay.inspect(snapshot).phase === "completed"
        ) {
          if (verified) attempt.settle("ended");
          journals.recover(scope, players);
          return false;
        }
        if (!verified) throw error;
      }
      if (!current()) return false;
      token.assertCurrentUser();
      if (!journals.confirmSurrender(scope, players)) return false;
      if (!isActive()) {
        attempt.settle("ended");
        journals.recover(scope, players);
        return false;
      }
      onSuccess();
      return true;
    }

    let resolveEnd!: (outcome: SurrenderOutcome) => void;
    const outcome = new Promise<SurrenderOutcome>((resolve) => {
      resolveEnd = resolve;
    });
    const attempt: Attempt = {
      scope,
      invite,
      promise: send(),
      outcome,
      settle(result) {
        if (!current()) return;
        pending.delete(key);
        resolveEnd(result);
        onSettled();
      },
    };
    pending.set(key, attempt);
    void attempt.promise.then(
      (ended) => attempt.settle(ended ? "ended" : "cancelled"),
      (error) => {
        try {
          token.assertCurrentUser();
        } catch (unverified) {
          return attempt.settle({ unverified });
        }
        attempt.settle("cancelled");
        onFailure(error);
      },
    );
  }
}
