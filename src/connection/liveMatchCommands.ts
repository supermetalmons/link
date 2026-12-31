import { canDispatch } from "./moveRecovery";
import { resolveSurrenderOrTimer } from "@mons/shared/match-protocol";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import type { InviteMetadataSnapshot } from "@mons/shared/invite-metadata";
import type {
  ClaimMatchVictoryByTimerResponse,
  StartMatchTimerRequest,
} from "@mons/shared/timers";
import {
  GameplayApiError,
  type MatchCommandOptions,
} from "../services/gameplayApi";
import type { PlayerProfile } from "./connectionModels";
import type {
  RematchEndDelivery,
  SurrenderOutcome,
} from "./rematchEndDelivery";
import type { LiveMatchRound } from "./liveMatchRound";
import { inspectMatchResult } from "./matchCompletion";
import { reconcileRound } from "./roundReconciliation";
import type {
  MatchRuntimeContext,
  WritableMatchRuntimeContext,
} from "./matchRuntimeContext";
import { moveDeliveryStorageKey, type MoveDeliveryScope } from "./moveDelivery";
import {
  flushMoves,
  moveScope,
  samePlayers,
  type MoveJournals,
  type MoveJournalSession,
} from "./moveJournals";
import type { WagerClient } from "./wagerClient";

export type PendingSurrender = {
  promise: Promise<boolean>;
  outcome: Promise<SurrenderOutcome>;
  settle(outcome: SurrenderOutcome): void;
  scope: MoveDeliveryScope;
  invite: InviteMetadataSnapshot;
  cancelEnd?: () => void;
};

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
  end: RematchEndDelivery;
  journals: Pick<
    MoveJournals,
    | "find"
    | "applyReadback"
    | "recover"
    | "matchesSurrender"
    | "confirmSurrender"
    | "hasConfirmedSurrender"
  >;
  pendingSurrenders: Map<string, PendingSurrender>;
  onSurrenderSettled(): void;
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

export class StaleMatchCommand extends GameplayApiError {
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
  session: MoveJournalSession & {
    readonly invite: InviteMetadataSnapshot;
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
  let checkedCompletionRevision = -1;

  function pendingSurrender() {
    const pending = pendingSurrenders.get(key);
    return pending && samePlayers(pending.invite, session.invite)
      ? pending
      : undefined;
  }

  function prepareRoundEnd(
    action: "close" | "propose",
  ): { surrender?: PendingSurrender } | null {
    if (!board.prepareEnd(action)) return null;
    if (board.verifiedResult) return {};
    const surrender = pendingSurrender();
    if (surrender) return { surrender };
    return board.own?.status === "surrendered" &&
      !journals.hasConfirmedSurrender(scope)
      ? null
      : {};
  }

  function endSeries(cancelPending: boolean) {
    if (cancelPending) deps.end.attach(session.invite);
    const ready = cancelPending ? {} : prepareRoundEnd("close");
    if (!ready) return false;
    const opponentUid = session.opponentId(actorUid);
    return deps.end.accept(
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
      !journals.find(scope)?.hasPendingMoves &&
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
          : canDispatch("propose", journals.find(scope), board.state, deps.end);
      if (!ready) throw new StaleMatchCommand();
    };
    await flushMoves(journals.find(scope));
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
    const moves = journals.find(scope);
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
    const players = { hostId: invite.hostId, guestId: invite.guestId };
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
      await flushMoves(journals.find(scope), { waitForReadmission: true });
      if (pendingSurrenders.get(key) !== attempt) return false;
      token.assertCurrentUser();
      if (!journals.matchesSurrender(scope, players)) return false;
      try {
        await services.surrenderMatchViaApi(
          { inviteId, matchId, playerId: actorUid },
          token,
          {
            assertCanSend() {
              if (
                pendingSurrenders.get(key) !== attempt ||
                !journals.matchesSurrender(scope, players)
              )
                throw new StaleMatchCommand();
            },
          },
        );
      } catch (error) {
        if (pendingSurrenders.get(key) !== attempt) return false;
        const snapshot = await readMatchEndAfterError(opponentId, token).catch(
          (failure: unknown) => {
            attempt.settle({ unverified: failure });
            throw failure;
          },
        );
        if (pendingSurrenders.get(key) !== attempt) return false;
        if (!snapshot) {
          attempt.settle({ unverified: null });
          throw error;
        }
        token.assertCurrentUser();
        const live = journals.applyReadback(scope, snapshot);
        if (pendingSurrenders.get(key) !== attempt) return false;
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
          deps.end.recordIncomplete(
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
      if (pendingSurrenders.get(key) !== attempt) return false;
      token.assertCurrentUser();
      if (!journals.confirmSurrender(scope, players)) return false;
      if (!isActive()) {
        attempt.settle("ended");
        journals.recover(scope, players);
        return false;
      }
      deps.logContextEvent("ctx.write.success", log);
      return true;
    }

    let resolveEnd!: (outcome: SurrenderOutcome) => void;
    const outcome = new Promise<SurrenderOutcome>((resolve) => {
      resolveEnd = resolve;
    });
    const attempt: PendingSurrender = {
      scope,
      invite,
      promise: submit(),
      outcome,
      settle(result) {
        if (pendingSurrenders.get(key) !== attempt) return;
        pendingSurrenders.delete(key);
        resolveEnd(result);
        deps.onSurrenderSettled();
      },
    };
    pendingSurrenders.set(key, attempt);
    void attempt.promise.then(
      (ended) => attempt.settle(ended ? "ended" : "cancelled"),
      (error) => {
        try {
          token.assertCurrentUser();
        } catch (unverified) {
          return attempt.settle({ unverified });
        }
        attempt.settle("cancelled");
        if (!isActive() || board.verifiedResult) return;
        deps.logContextEvent("ctx.write.fail", {
          ...log,
          error: error instanceof Error ? error.message : String(error),
        });
        session.recover();
      },
    );
    return true;
  }

  async function finishMatch() {
    board.markLocalFinish();
    const pending = pendingSurrender();
    const write = pending?.promise ?? flushMoves(journals.find(scope));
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
