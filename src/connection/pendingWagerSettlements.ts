import type {
  InviteWagersSnapshot,
  ReadInviteWagersResponse,
} from "@mons/shared/invite-wagers";
import type { MatchWagerState } from "./connectionModels";
import type { WritableMatchRuntimeContext } from "./matchRuntimeContext";

function ownStake(wager: MatchWagerState | undefined, actorUid: string) {
  const agreed = wager?.agreed;
  if (agreed)
    return agreed.proposerId === actorUid || agreed.accepterId === actorUid
      ? agreed
      : undefined;
  return wager?.proposals?.[actorUid];
}

function affectedBySettlement(wager: MatchWagerState, actorUid: string) {
  const { resolved } = wager;
  return resolved
    ? resolved.winnerId === actorUid || resolved.loserId === actorUid
    : !!wager.proposedBy?.[actorUid];
}

type PendingRound = {
  // A confirmed ending drops all attempts. Late rejections can no longer undo it.
  attempts: Map<Promise<unknown>, "writing" | "uncertain"> | null;
  hadStake: boolean;
};
type PendingInvite = {
  actorUid: string;
  revision: number;
  matches: Map<string, PendingRound>;
};

function hasPendingWrite({ attempts }: PendingRound) {
  if (!attempts) return false;
  for (const state of attempts.values()) if (state === "writing") return true;
  return false;
}

function hasReadableRound(invite: PendingInvite) {
  for (const round of invite.matches.values())
    if (!hasPendingWrite(round)) return true;
  return false;
}

export class PendingWagerSettlements {
  private readonly invites = new Map<string, PendingInvite>();
  private readonly onWriteSettled: () => void;

  constructor(onWriteSettled: () => void) {
    this.onWriteSettled = onWriteSettled;
  }

  get hasStake() {
    for (const invite of this.invites.values())
      for (const round of invite.matches.values())
        if (round.hadStake) return true;
    return false;
  }

  get nextCheck(): "retry" | "waiting" | null {
    for (const invite of this.invites.values())
      if (hasReadableRound(invite)) return "retry";
    return this.invites.size ? "waiting" : null;
  }

  end(
    context: WritableMatchRuntimeContext,
    snapshot: InviteWagersSnapshot | null,
    revision: number,
    write?: Promise<unknown>,
  ) {
    const { inviteId, matchId, actorUid } = context;
    const wager = snapshot?.wagers[matchId];
    if (wager?.state === "settled" || wager?.state === "blocked") return;
    const round = this.track(inviteId, matchId, actorUid, revision, {
      hadStake: !!ownStake(wager, actorUid),
      confirmed: !write || wager?.state === "settling",
    });
    if (!write || !round.attempts) return;
    const current = () =>
      this.invites.get(inviteId)?.matches.get(matchId) === round;
    const cancel = () => {
      if (current()) this.cancelProvisional(context, write);
    };
    if (round.attempts.has(write)) return cancel;
    round.attempts.set(write, "writing");
    const finish = (confirmed: boolean) => {
      if (!current() || !round.attempts?.has(write)) return;
      if (confirmed) round.attempts = null;
      else {
        round.attempts.set(write, "uncertain");
        if (hasPendingWrite(round)) return;
      }
      this.onWriteSettled();
    };
    void write.then(
      () => finish(true),
      () => finish(false),
    );
    return cancel;
  }

  cancelProvisional(
    { inviteId, matchId }: WritableMatchRuntimeContext,
    write?: Promise<unknown>,
  ) {
    const pending = this.invites.get(inviteId);
    const round = pending?.matches.get(matchId);
    if (!pending || !round?.attempts) return;
    if (write) {
      const wasWriting = round.attempts.get(write) === "writing";
      if (!round.attempts.delete(write)) return;
      if (round.attempts.size) {
        if (wasWriting && !hasPendingWrite(round)) this.onWriteSettled();
        return;
      }
    } else if (hasPendingWrite(round)) return;
    pending.matches.delete(matchId);
    if (!pending.matches.size) this.invites.delete(inviteId);
    if (!this.invites.size) this.onWriteSettled();
  }

  private track(
    inviteId: string,
    matchId: string,
    actorUid: string,
    revision: number,
    { hadStake, confirmed }: { hadStake: boolean; confirmed: boolean },
  ) {
    let pending = this.invites.get(inviteId);
    if (!pending) {
      pending = {
        actorUid,
        revision,
        matches: new Map(),
      };
      this.invites.set(inviteId, pending);
    }
    pending.revision = Math.max(pending.revision, revision);
    let round = pending.matches.get(matchId);
    if (!round) {
      round = { hadStake, attempts: confirmed ? null : new Map() };
      pending.matches.set(matchId, round);
    } else {
      round.hadStake ||= hadStake;
      if (confirmed) round.attempts = null;
    }
    return round;
  }

  private reconcile(
    { inviteId, revision, wagers }: InviteWagersSnapshot,
    detached: boolean,
  ) {
    const pending = this.invites.get(inviteId);
    if (!pending || revision < pending.revision) return false;
    pending.revision = revision;
    const { actorUid, matches } = pending;
    let needsBalance = false;
    for (const [id, round] of matches) {
      if (detached && hasPendingWrite(round)) continue;
      const wager = wagers[id];
      if (wager?.state === "settled") {
        needsBalance ||=
          round.hadStake || affectedBySettlement(wager, actorUid);
      } else if (wager?.state !== "blocked") {
        if (ownStake(wager, actorUid)) {
          round.hadStake = true;
          if (wager?.state === "settling") round.attempts = null;
          if (detached) needsBalance = true;
          continue;
        }
        if (!detached) continue;
        needsBalance ||= round.hadStake;
      }
      matches.delete(id);
    }
    if (!matches.size) this.invites.delete(inviteId);
    return needsBalance;
  }

  observe(
    actorUid: string,
    previous: (matchId: string) => MatchWagerState | null,
    snapshot: InviteWagersSnapshot,
  ) {
    let settled = this.reconcile(snapshot, false);
    let proposalChanged = false;
    for (const [id, wager] of Object.entries(snapshot.wagers)) {
      if (wager.state === "blocked") continue;
      const prior = previous(id) ?? undefined;
      if (wager.state === "settled") {
        if (prior?.state !== "settled")
          settled ||=
            affectedBySettlement(wager, actorUid) ||
            !!ownStake(prior, actorUid);
        continue;
      }
      const after = ownStake(wager, actorUid);
      if (wager.state === "settling" && after)
        this.track(snapshot.inviteId, id, actorUid, snapshot.revision, {
          hadStake: true,
          confirmed: true,
        });
      if (!proposalChanged) {
        const before = ownStake(prior, actorUid);
        proposalChanged =
          before?.material !== after?.material ||
          before?.count !== after?.count;
      }
    }
    return { settled, proposalChanged };
  }

  async refresh(
    read: (inviteId: string) => Promise<ReadInviteWagersResponse>,
    signal: AbortSignal,
    onError: (error: unknown) => void,
  ) {
    const snapshots = await Promise.all(
      Array.from(this.invites, async ([inviteId, pending]) => {
        if (!hasReadableRound(pending)) return;
        try {
          const { snapshot } = await read(inviteId);
          if (snapshot.inviteId === inviteId) return snapshot;
        } catch (error) {
          if (!signal.aborted) onError(error);
        }
      }),
    );
    signal.throwIfAborted();
    let needsBalance = false;
    for (const snapshot of snapshots) {
      if (snapshot && this.reconcile(snapshot, true)) needsBalance = true;
    }
    return needsBalance;
  }
}
