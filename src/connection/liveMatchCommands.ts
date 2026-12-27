import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import type {
  ClaimMatchVictoryByTimerResponse,
  StartMatchTimerRequest,
} from "@mons/shared/timers";
import {
  GameplayApiError,
  type MatchCommandOptions,
} from "../services/gameplayApi";
import type { SessionUser } from "../session/sessionAuth";
import type { PlayerProfile } from "./connectionModels";
import type { LiveMatchBoard } from "./liveMatchBoard";
import { hasSurrenderOrTimerResult, matchPairState } from "./matchCompletion";
import {
  refreshMatchProfiles,
  type RatingSession,
} from "./matchProfileRefresh";
import type {
  MatchRuntimeContext,
  WritableMatchRuntimeContext,
} from "./matchRuntimeContext";
import { moveDeliveryStorageKey } from "./moveDelivery";
import {
  flushMoves,
  moveScope,
  type MoveJournals,
  type MoveJournalSession,
} from "./moveJournals";
import type { WagerClient } from "./wagerClient";

export type PendingSurrender = {
  promise: Promise<boolean>;
  cancelEnd?: () => void;
};

type ClaimBoard = Pick<
  LiveMatchBoard,
  | "captureRecovery"
  | "confirmTimerClaim"
  | "resultPendingOrApplied"
  | "snapshot"
>;

type PendingTimerClaim = {
  user: SessionUser;
  promise: Promise<ClaimMatchVictoryByTimerResponse>;
  readonly dispatched: boolean;
  currentBoard(): ClaimBoard | null;
};

function hasPartialResult(snapshot: MatchSyncSnapshot) {
  const { hostMatch, guestMatch } = snapshot;
  if ((hostMatch && guestMatch) || !hasSurrenderOrTimerResult(snapshot))
    return false;
  const record = hostMatch ?? guestMatch;
  return record?.timer.state !== "finished" || record.status !== "surrendered";
}

function captureClaimRecovery(claim: PendingTimerClaim) {
  const original = claim.currentBoard();
  if (!original) return;
  const reconcile = original.captureRecovery();
  if (!reconcile) return;
  const revision = original.snapshot?.revision ?? -1;
  return (snapshot: MatchSyncSnapshot, terminal: boolean) => {
    const board = claim.currentBoard();
    if (board === original) return reconcile(snapshot);
    const latest = board?.snapshot;
    if (
      !terminal ||
      !latest ||
      snapshot.revision < revision ||
      snapshot.revision <= latest.revision ||
      snapshot.inviteId !== latest.inviteId ||
      snapshot.matchId !== latest.matchId ||
      snapshot.hostPlayerId !== latest.hostPlayerId ||
      snapshot.guestPlayerId !== latest.guestPlayerId
    )
      return;
    board.confirmTimerClaim();
  };
}

export type LiveMatchCommandDependencies = {
  journals: Pick<MoveJournals, "find" | "recover" | "confirmSurrender">;
  pendingSurrenders: Map<string, PendingSurrender>;
  wagers: Pick<WagerClient, "trackMatchEnd" | "cancelProvisionalEnd">;
  ensureAuthenticated(): Promise<void>;
  isProfileActor(): boolean;
  ratingProfile(): PlayerProfile | undefined;
  refreshAfterMatch(): void;
  logContextEvent(event: string, payload: Record<string, unknown>): void;
};

type TokenProvider = ReturnType<
  MoveJournalSession["transport"]["tokenProvider"]
>;

type RatingState =
  | "initial"
  | "playing"
  | "done"
  | NonNullable<ReturnType<typeof refreshMatchProfiles>>;

type RatingRecovery = {
  opponentUid: string;
  user: SessionUser | null;
  state: RatingState;
};

class StaleMatchCommand extends GameplayApiError {
  constructor() {
    super("aborted", "request-aborted");
  }
}

function writable(
  context: MatchRuntimeContext,
): context is WritableMatchRuntimeContext {
  return context.canWrite && !!context.actorUid;
}

export function createLiveMatchCommands(
  session: MoveJournalSession &
    RatingSession & {
      board: ClaimBoard;
      opponentId(actorUid: string): string;
    },
  deps: LiveMatchCommandDependencies,
) {
  if (!writable(session.context)) return null;
  const { context, transport, board } = session;
  const { services, isActive, tokenProvider } = transport;
  const { actorUid, inviteId, matchId, contextId, sessionEpoch } = context;
  const { journals, pendingSurrenders, wagers } = deps;
  const scope = moveScope(context);
  const key = moveDeliveryStorageKey(scope);
  let pendingTimerClaim: PendingTimerClaim | undefined;
  let checkedCompletionRevision = -1;
  let ratings: RatingState = "initial";
  let ratingUser: SessionUser | null = null;

  function isRatingSessionActive() {
    return (
      isActive() &&
      (ratingUser === null || ratingUser === services.sessionAuth.currentUser)
    );
  }

  function refreshProfiles() {
    if (
      typeof ratings !== "string" ||
      ratings === "done" ||
      !isRatingSessionActive() ||
      !deps.isProfileActor()
    )
      return;
    ratingUser = services.sessionAuth.currentUser;
    ratings =
      refreshMatchProfiles(
        session,
        session.opponentId(actorUid),
        deps.ratingProfile,
      ) ?? "done";
  }

  function observeCompletion(snapshot: MatchSyncSnapshot) {
    if (
      !deps.isProfileActor() ||
      snapshot.revision <= checkedCompletionRevision
    )
      return;
    const initial = checkedCompletionRevision < 0;
    if (snapshot.hostMatch && snapshot.guestMatch)
      checkedCompletionRevision = snapshot.revision;
    const phase = matchPairState(snapshot);
    if (phase === "completed") {
      wagers.trackMatchEnd(context);
      if (!initial || ratings === "playing") refreshProfiles();
      return;
    }
    if (ratings === "initial") ratings = "playing";
    if (!initial || phase !== "ongoing") return;
    const actor =
      actorUid === snapshot.hostPlayerId
        ? snapshot.hostMatch
        : snapshot.guestMatch;
    const local = board.own;
    if (
      actor &&
      local &&
      local.status === "active" &&
      local.timer.state !== "finished" &&
      actor.fen === local.fen &&
      actor.flatMovesString === local.flatMovesString &&
      !journals.find(scope)?.hasPendingMoves &&
      !pendingSurrenders.has(key)
    )
      wagers.cancelProvisionalEnd(context);
  }

  async function readMatchEndAfterError(
    opponentId: string,
    token: TokenProvider,
  ) {
    token.assertCurrentUser();
    const { snapshot } = await services.readMatchSyncViaApi(
      inviteId,
      matchId,
      token,
    );
    token.assertCurrentUser();
    const players = [snapshot.hostPlayerId, snapshot.guestPlayerId];
    if (
      snapshot.inviteId !== inviteId ||
      snapshot.matchId !== matchId ||
      !opponentId ||
      !players.includes(actorUid) ||
      !players.includes(opponentId)
    )
      return null;
    const actor =
      snapshot.hostPlayerId === actorUid
        ? snapshot.hostMatch
        : snapshot.guestMatch;
    return { actor, snapshot, phase: matchPairState(snapshot) };
  }

  async function afterMoves<T>(
    token: TokenProvider,
    send: (options: MatchCommandOptions) => Promise<T>,
    check?: () => void,
  ) {
    const assertCanSend = () => {
      if (!isActive()) throw new StaleMatchCommand();
      check?.();
    };
    await flushMoves(journals.find(scope));
    assertCanSend();
    token.assertCurrentUser();
    return send({ assertCanSend });
  }

  async function timerCommand<T>(
    errorMessage: string,
    send: (
      request: StartMatchTimerRequest,
      token: TokenProvider,
      options: MatchCommandOptions,
    ) => Promise<T>,
  ): Promise<T | { ok: false }> {
    if (board.resultPendingOrApplied) return { ok: false };
    try {
      const user = services.sessionAuth.currentUser;
      const opponentId = session.opponentId(actorUid);
      await deps.ensureAuthenticated();
      if (
        !isActive() ||
        board.resultPendingOrApplied ||
        (user && user !== services.sessionAuth.currentUser)
      )
        return { ok: false };
      const token = tokenProvider();
      return await afterMoves(
        token,
        (options) =>
          send(
            { playerId: actorUid, opponentId, matchId, inviteId },
            token,
            options,
          ),
        () => {
          if (board.resultPendingOrApplied) throw new StaleMatchCommand();
        },
      );
    } catch (error) {
      if (!(error instanceof StaleMatchCommand))
        services.console.error(errorMessage, error);
      throw error;
    }
  }

  function startTimer() {
    return timerCommand(
      "Error starting a timer:",
      services.startMatchTimerViaApi,
    );
  }

  const currentBoard = () => (isActive() ? board : null);

  function followTimerClaim(claim: PendingTimerClaim) {
    if (!isActive() || claim.user !== services.sessionAuth.currentUser) return;
    pendingTimerClaim = claim;
    claim.currentBoard = currentBoard;
    const finish = (accepted: boolean) => {
      if (pendingTimerClaim !== claim) return;
      pendingTimerClaim = undefined;
      if (
        accepted &&
        isActive() &&
        claim.user === services.sessionAuth.currentUser
      )
        board.confirmTimerClaim();
    };
    void claim.promise.then(
      (result) => finish(result.ok),
      () => finish(false),
    );
  }

  function claimVictoryByTimer(): Promise<
    ClaimMatchVictoryByTimerResponse | { ok: false }
  > {
    return timerCommand(
      "Error claiming victory by timer:",
      (request, token, options) => {
        const user = services.sessionAuth.currentUser;
        if (!user) throw new StaleMatchCommand();
        if (pendingTimerClaim?.user === user) {
          return pendingTimerClaim.promise.catch((error: unknown) => {
            if (!(error instanceof StaleMatchCommand)) throw error;
            options.assertCanSend?.();
            token.assertCurrentUser();
            return claimVictoryByTimer();
          });
        }
        let dispatched = false;
        const claim = services
          .claimMatchVictoryByTimerViaApi(request, token, {
            assertCanSend() {
              options.assertCanSend?.();
              dispatched = true;
            },
          })
          .catch(async (error: unknown) => {
            if (error instanceof StaleMatchCommand) {
              cancelEnd?.();
              throw error;
            }
            const reconcile = captureClaimRecovery(pending);
            if (cancelEnd || reconcile) {
              const result = await readMatchEndAfterError(
                request.opponentId,
                token,
              ).catch(() => null);
              if (result?.phase === "ongoing") cancelEnd?.();
              if (result && reconcile) {
                const { snapshot, phase } = result;
                const terminal =
                  phase === "completed" || hasPartialResult(snapshot);
                if (terminal || phase === "ongoing") {
                  token.assertCurrentUser();
                  reconcile(snapshot, terminal);
                }
              }
            }
            throw error;
          });
        const pending: PendingTimerClaim = {
          user,
          promise: claim,
          get dispatched() {
            return dispatched;
          },
          currentBoard,
        };
        const cancelEnd = wagers.trackMatchEnd(context, claim);
        followTimerClaim(pending);
        return claim;
      },
    );
  }

  function surrender() {
    if (
      !board.own ||
      board.resultPendingOrApplied ||
      board.own.timer.state === "finished" ||
      !isActive()
    )
      return false;
    let token: TokenProvider;
    try {
      token = tokenProvider();
      token.assertCurrentUser();
    } catch {
      return false;
    }
    const requestIsCurrent = () => {
      if (!isActive()) return false;
      try {
        token.assertCurrentUser();
        return true;
      } catch {
        return false;
      }
    };
    const opponentId = session.opponentId(actorUid);
    const log = {
      reason: "surrender",
      inviteId,
      matchId,
      actorUid,
      contextId,
      sessionEpoch,
    };
    board.own.status = "surrendered";

    async function submit(): Promise<boolean> {
      await flushMoves(journals.find(scope));
      token.assertCurrentUser();
      try {
        await services.surrenderMatchViaApi(
          { inviteId, matchId, playerId: actorUid },
          token,
        );
      } catch (error) {
        const result = await readMatchEndAfterError(opponentId, token);
        if (result?.phase === "ongoing") attempt.cancelEnd?.();
        if (result?.phase !== "completed" || !result.actor) throw error;
        if (result.actor.status !== "surrendered") {
          journals.recover(scope);
          return false;
        }
      }
      token.assertCurrentUser();
      journals.confirmSurrender(scope);
      if (!requestIsCurrent()) {
        journals.recover(scope);
        return false;
      }
      deps.logContextEvent("ctx.write.success", log);
      return true;
    }

    const attempt: PendingSurrender = { promise: submit() };
    pendingSurrenders.set(key, attempt);
    void attempt.promise
      .catch((error) => {
        if (!requestIsCurrent()) return;
        deps.logContextEvent("ctx.write.fail", {
          ...log,
          error: error instanceof Error ? error.message : String(error),
        });
        session.recover(requestIsCurrent);
      })
      .finally(() => {
        if (pendingSurrenders.get(key) === attempt)
          pendingSurrenders.delete(key);
      });
    return true;
  }

  async function finishMatch() {
    const pending = pendingSurrenders.get(key);
    const write = pending?.promise ?? flushMoves(journals.find(scope));
    const cancelEnd = wagers.trackMatchEnd(context, write);
    if (pending && cancelEnd) pending.cancelEnd = cancelEnd;
    const token = tokenProvider();
    if ((await write) === false) return;
    token.assertCurrentUser();
    if (isActive()) {
      refreshProfiles();
      deps.refreshAfterMatch();
    }
  }

  return {
    context,
    get pendingTimerClaim() {
      return pendingTimerClaim?.dispatched ? pendingTimerClaim : undefined;
    },
    followTimerClaim,
    get ratingRecovery(): RatingRecovery | undefined {
      if (!isRatingSessionActive()) return undefined;
      return {
        opponentUid: session.opponentId(actorUid),
        user: ratingUser,
        state: ratings,
      };
    },
    resumeRatings(previous: RatingRecovery) {
      const opponentUid = session.opponentId(actorUid);
      if (previous.opponentUid !== opponentUid) {
        if (
          context.role === "host" &&
          !previous.opponentUid &&
          previous.state === "playing"
        )
          ratings = "playing";
        return;
      }
      ratingUser = previous.user;
      ratings = previous.state;
      if (
        typeof ratings !== "string" &&
        !ratings.resume(session, deps.ratingProfile)
      )
        ratings = "done";
    },
    onProfileReady() {
      if (ratings === "awaiting-profile") refreshProfiles();
    },
    startRematch() {
      if (ratings === "initial") ratings = "playing";
    },
    observeCompletion,
    afterMoves,
    startTimer,
    claimVictoryByTimer,
    surrender,
    finishMatch,
  };
}
