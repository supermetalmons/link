import { canDispatch, type SessionRecovery } from "./moveRecovery";
import { resolveSurrenderOrTimer } from "@mons/shared/match-protocol";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import type { InviteMetadataSnapshot } from "@mons/shared/invite-metadata";
import type {
  ClaimMatchVictoryByTimerResponse,
  StartMatchTimerRequest,
} from "@mons/shared/timers";
import type { MatchCommandOptions } from "../services/gameplayApi";
import { StaleMatchCommand } from "./liveMatchTransport";
import type { PendingSurrender, SurrenderRequest } from "./surrenderDelivery";
import type { PlayerProfile } from "./connectionModels";
import type { LiveMatchRound } from "./liveMatchRound";
import { inspectMatchResult } from "./matchCompletion";
import type { WritableMatchRuntimeContext } from "./matchRuntimeContext";
import type { MoveDelivery } from "./moveDelivery";
import { flushMoves, type MoveJournalSession } from "./moveJournals";
import type { WagerClient } from "./wagerClient";

function captureClaimRecovery(round: LiveMatchRound) {
  const original = round.currentBoard();
  if (!original) return;
  const reconcile = original.captureRecovery();
  if (!reconcile) return;
  const revision = original.snapshot?.revision ?? -1;
  return (snapshot: MatchSyncSnapshot, terminal: boolean) => {
    const board = round.currentBoard();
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
    board.confirmTimerClaim(snapshot);
  };
}

export type LiveMatchCommandDependencies = {
  moves: SessionRecovery;
  writes: {
    context: WritableMatchRuntimeContext;
    findMoves(): MoveDelivery | undefined;
    hasConfirmedSurrender(): boolean;
    pendingSurrender(
      invite: InviteMetadataSnapshot,
    ): PendingSurrender | undefined;
    surrender(request: SurrenderRequest): void;
  } | null;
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

export function createLiveMatchCommands(
  session: MoveJournalSession & {
    readonly invite: InviteMetadataSnapshot;
    opponentId(actorUid: string): string;
  },
  deps: LiveMatchCommandDependencies,
) {
  if (!deps.writes) return null;
  const { context } = deps.writes;
  const { transport, board } = session;
  const { services, isActive, tokenProvider } = transport;
  const { actorUid, inviteId, matchId, contextId, sessionEpoch } = context;
  const {
    writes,
    wagers,
    moves: { end },
  } = deps;
  let checkedCompletionRevision = -1;

  function pendingSurrender() {
    return writes.pendingSurrender(session.invite);
  }

  function prepareRoundEnd(
    action: "close" | "propose",
  ): { surrender?: PendingSurrender } | null {
    if (!board.prepareEnd(action)) return null;
    if (board.verifiedResult) return {};
    const surrender = pendingSurrender();
    if (surrender) return { surrender };
    return board.own?.status === "surrendered" &&
      !writes.hasConfirmedSurrender()
      ? null
      : {};
  }

  function endSeries(cancelPending: boolean) {
    if (cancelPending) end.attach(session.invite);
    const ready = cancelPending ? {} : prepareRoundEnd("close");
    if (!ready) return false;
    const opponentUid = session.opponentId(actorUid);
    return end.accept(
      {
        loginUid: context.loginUid,
        inviteId,
        matchId,
        actorUid,
        cancelPending,
        ...(opponentUid && {
          opponentUid,
          inviteRevision: session.invite.revision,
        }),
        operationId: crypto.randomUUID(),
      },
      ready.surrender?.outcome,
    );
  }

  function refreshProfiles() {
    if (isActive() && deps.isProfileActor())
      session
        .round()
        .refreshRatings(session.opponentId(actorUid), deps.ratingProfile);
  }

  function refreshAfterMatch() {
    refreshProfiles();
    session.round().refreshAfterMatch(deps.refreshAfterMatch);
  }

  function observeCompletion(
    snapshot: MatchSyncSnapshot,
    phase = inspectMatchResult(snapshot).phase,
  ) {
    if (phase === "completed") pendingSurrender()?.settle("ended");
    if (
      !deps.isProfileActor() ||
      snapshot.revision <= checkedCompletionRevision
    )
      return;
    const round = session.round();
    const initial = checkedCompletionRevision < 0;
    if (snapshot.hostMatch && snapshot.guestMatch)
      checkedCompletionRevision = snapshot.revision;
    if (phase === "completed") {
      wagers.trackMatchEnd(context);
      if (!initial || round.ratingStatus === "playing") refreshAfterMatch();
      return;
    }
    round.startPlaying();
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
      !writes.findMoves()?.hasPendingMoves &&
      !pendingSurrender()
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
    const host = context.role === "host";
    if (
      snapshot.inviteId !== inviteId ||
      snapshot.matchId !== matchId ||
      !opponentId ||
      snapshot.hostPlayerId !== (host ? actorUid : opponentId) ||
      snapshot.guestPlayerId !== (host ? opponentId : actorUid)
    )
      return null;
    return snapshot;
  }

  async function afterMoves<T>(
    token: TokenProvider,
    command: "timer" | { surrender?: PendingSurrender },
    send: (options: MatchCommandOptions) => Promise<T>,
  ) {
    const assertCanSend = () => {
      if (!isActive()) throw new StaleMatchCommand();
      const ready =
        command === "timer"
          ? board.canSend(matchId)
          : canDispatch("propose", writes.findMoves(), board.state, end);
      if (!ready) throw new StaleMatchCommand();
    };
    await flushMoves(writes.findMoves());
    if (
      command !== "timer" &&
      command.surrender &&
      (await command.surrender.outcome) !== "ended"
    )
      throw new StaleMatchCommand();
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
      board.refreshRecovery();
      if (
        !isActive() ||
        board.resultPendingOrApplied ||
        (user && user !== services.sessionAuth.currentUser)
      )
        return { ok: false };
      const token = tokenProvider();
      return await afterMoves(token, "timer", (options) =>
        send(
          { playerId: actorUid, opponentId, matchId, inviteId },
          token,
          options,
        ),
      );
    } catch (error) {
      if (!(error instanceof StaleMatchCommand))
        services.console.error(errorMessage, error);
      throw error;
    }
  }

  async function startTimer() {
    const round = session.round();
    if (!round.user) return { ok: false } as const;
    const result = await timerCommand(
      "Error starting a timer:",
      services.startMatchTimerViaApi,
    );
    return result.ok && round.acceptTimer(result.timer)
      ? result
      : ({ ok: false } as const);
  }

  function claimVictoryByTimer(): Promise<
    ClaimMatchVictoryByTimerResponse | { ok: false }
  > {
    return timerCommand(
      "Error claiming victory by timer:",
      (request, token, options) => {
        const round = session.round();
        if (!round.user) throw new StaleMatchCommand();
        if (round.pendingTimerClaim) {
          return round.pendingTimerClaim.promise.catch((error: unknown) => {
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
            const reconcile =
              round.pendingTimerClaim === pending
                ? captureClaimRecovery(round)
                : undefined;
            if (cancelEnd || reconcile) {
              const snapshot = await readMatchEndAfterError(
                request.opponentId,
                token,
              ).catch(() => null);
              if (snapshot) {
                const { phase } = inspectMatchResult(snapshot);
                if (phase === "ongoing") cancelEnd?.();
                const terminal = phase === "completed" || phase === "pending";
                const disputedScore =
                  phase === "unverified" &&
                  !resolveSurrenderOrTimer(
                    snapshot.hostMatch,
                    snapshot.guestMatch,
                  );
                if (
                  reconcile &&
                  (terminal || phase === "ongoing" || disputedScore)
                ) {
                  token.assertCurrentUser();
                  reconcile(snapshot, terminal);
                }
              }
            }
            throw error;
          });
        const pending = {
          promise: claim,
          get dispatched() {
            return dispatched;
          },
        };
        const cancelEnd = wagers.trackMatchEnd(context, claim);
        round.trackClaim(pending);
        return claim;
      },
    );
  }

  function surrender() {
    if (!board.prepareSurrender(matchId) || !board.own) return false;
    let token: TokenProvider;
    try {
      token = tokenProvider();
      token.assertCurrentUser();
    } catch {
      return false;
    }
    const opponentId = session.opponentId(actorUid);
    const invite = session.invite;
    const round = session.round().boardState;
    const log = {
      reason: "surrender",
      inviteId,
      matchId,
      actorUid,
      contextId,
      sessionEpoch,
    };
    board.own.status = "surrendered";

    writes.surrender({
      invite,
      round,
      transport,
      token,
      readBack: () => readMatchEndAfterError(opponentId, token),
      onSuccess: () => deps.logContextEvent("ctx.write.success", log),
      onFailure: (error) => {
        if (!isActive() || board.verifiedResult) return;
        deps.logContextEvent("ctx.write.fail", {
          ...log,
          error: error instanceof Error ? error.message : String(error),
        });
        session.recover();
      },
    });
    return true;
  }

  async function finishMatch() {
    board.markLocalFinish();
    const pending = pendingSurrender();
    const write = pending?.promise ?? flushMoves(writes.findMoves());
    const cancelEnd = wagers.trackMatchEnd(context, write);
    if (pending && cancelEnd) pending.cancelEnd = cancelEnd;
    const token = tokenProvider();
    if ((await write) === false) return;
    token.assertCurrentUser();
    if (isActive()) refreshAfterMatch();
  }

  return {
    context,
    get hasPendingSurrender() {
      return !!pendingSurrender();
    },
    onAuthChange() {
      const pending = pendingSurrender();
      if (!pending || board.own?.status !== "surrendered") return;
      const user = services.sessionAuth.currentUser;
      void pending.promise.catch(() => {
        if (
          user === services.sessionAuth.currentUser &&
          board.own?.status === "surrendered"
        )
          session.recover();
      });
    },
    onProfileReady() {
      if (session.round().ratingStatus === "awaiting-profile")
        refreshProfiles();
    },
    observeCompletion,
    afterMoves,
    prepareRoundEnd,
    endSeries,
    startTimer,
    claimVictoryByTimer,
    surrender,
    finishMatch,
  };
}
