import type { InviteMetadataSnapshot } from "@mons/shared/invite-metadata";
import type {
  ClaimMatchVictoryByTimerResponse,
  RunningMatchTimer,
} from "@mons/shared/timers";
import type { SessionUser } from "../session/sessionAuth";
import type { PlayerProfile } from "./connectionModels";
import type { LiveMatchBoard } from "./liveMatchBoard";
import { createRoundBoardState, type RoundBoardState } from "./liveRoundSync";
import type { LiveMatchTransport } from "./liveMatchTransport";
import type { AdmittedMatch } from "./matchAdmission";
import { refreshMatchProfiles } from "./matchProfileRefresh";

type Attachment = {
  readonly transport: LiveMatchTransport;
  readonly board: LiveMatchBoard;
  readonly invite: InviteMetadataSnapshot;
};

type TimerClaim = {
  readonly dispatched: boolean;
  promise: Promise<ClaimMatchVictoryByTimerResponse>;
};

type Ratings =
  | "initial"
  | "playing"
  | "done"
  | NonNullable<ReturnType<typeof refreshMatchProfiles>>;

export class LiveMatchRound {
  readonly user: SessionUser | null;
  readonly boardState = createRoundBoardState();
  private refreshed = false;

  refreshAfterMatch(refresh: () => void) {
    if (this.refreshed || !this.currentBoard()) return;
    this.refreshed = true;
    refresh();
  }

  nextRecoveryAt = 0;
  rematchAttempt: string | undefined;
  private claim: TimerClaim | undefined;
  private ratingState: Ratings = "initial";
  private attachment: Attachment | null = null;

  constructor(user: SessionUser | null) {
    this.user = user;
  }

  attach(session: Attachment) {
    this.attachment = session;
  }

  detach() {
    this.attachment = null;
    if (!this.claim?.dispatched) this.claim = undefined;
    if (typeof this.ratingState !== "string") this.ratingState.stop();
  }

  get ratingStatus() {
    return typeof this.ratingState === "string" ? this.ratingState : "watching";
  }

  startPlaying() {
    if (this.ratingState === "initial") this.ratingState = "playing";
  }

  refreshRatings(opponent: string, profile: () => PlayerProfile | undefined) {
    const session = this.attachment;
    if (
      !session ||
      !this.currentBoard() ||
      typeof this.ratingState !== "string" ||
      this.ratingState === "done"
    )
      return;
    this.ratingState =
      refreshMatchProfiles(session, opponent, profile) ?? "done";
  }

  resumeRatings(profile: () => PlayerProfile | undefined) {
    if (
      this.attachment &&
      typeof this.ratingState !== "string" &&
      !this.ratingState.resume(this.attachment, profile)
    )
      this.ratingState = "done";
  }

  currentBoard() {
    const active = this.attachment;
    return active?.transport.isActive() &&
      this.user === active.transport.services.sessionAuth.currentUser
      ? active.board
      : null;
  }

  acceptTimer(timer: RunningMatchTimer) {
    const board = this.currentBoard();
    const previous = this.boardState.timer;
    if (
      !board ||
      board.resultPendingOrApplied ||
      (previous && previous.turnNumber > timer.turnNumber)
    )
      return false;
    this.boardState.timer = timer;
    return true;
  }

  get pendingTimerClaim() {
    return this.claim;
  }

  trackClaim(claim: TimerClaim) {
    this.claim = claim;
    const finish = (accepted: boolean) => {
      if (this.claim !== claim) return;
      this.claim = undefined;
      if (accepted) this.currentBoard()?.confirmTimerClaim();
    };
    void claim.promise.then(
      (result) => finish(result.ok),
      () => finish(false),
    );
  }

  private inheritProgress(prior: RoundBoardState) {
    const state = this.boardState;
    const progress = prior.progress ?? prior.priorProgress;
    if (progress?.final) state.progress = progress;
    else if (progress) state.priorProgress = progress;
    state.observedRevision = prior.observedRevision;
    state.recovery = prior.recovery;
    if (prior.history) state.history = prior.history;
    if (prior.catchUpTo !== undefined) state.catchUpTo = prior.catchUpTo;
    if (prior.retained) state.retained = prior.retained;
  }

  changeUser(user: SessionUser | null) {
    const next = new LiveMatchRound(user);
    if (user && this.user?.uid === user.uid) {
      const prior = this.boardState;
      if (!prior.recovery && !prior.progress?.final)
        next.inheritProgress(prior);
      else if (prior.retained) next.boardState.retained = prior.retained;
    }
    if (this.ratingState === "playing") next.startPlaying();
    return next;
  }

  readmit(
    admitted: Pick<
      AdmittedMatch,
      "match" | "actorUid" | "viewer" | "hasPendingProposal"
    >,
    user: SessionUser | null,
  ) {
    const active = this.attachment;
    const { match, actorUid, viewer } = admitted;
    if (!active?.transport.isActive()) return new LiveMatchRound(user);
    const { context } = active.transport;
    if (
      context.loginUid !== user?.uid ||
      context.inviteId !== match.inviteId ||
      context.actorUid !== actorUid ||
      context.role !== viewer.role ||
      active.invite.hostId !== match.hostPlayerId
    )
      return new LiveMatchRound(user);

    const samePair = active.invite.guestId === match.guestPlayerId;
    if (context.matchId === match.matchId && samePair) {
      const next = user === this.user ? this : this.changeUser(user);
      const displayed = active.board.state;
      if (
        displayed !== next.boardState &&
        (displayed.history || displayed.recovery)
      )
        next.inheritProgress(displayed);
      return next;
    }

    const next = new LiveMatchRound(user);
    const firstGuest =
      context.matchId === match.matchId &&
      context.role === "host" &&
      !active.invite.guestId &&
      match.guestPlayerId &&
      this.ratingState === "playing";
    const acceptedRematch =
      samePair &&
      user === this.user &&
      this.rematchAttempt === match.matchId &&
      !admitted.hasPendingProposal;
    if (firstGuest || acceptedRematch) next.startPlaying();
    return next;
  }
}
