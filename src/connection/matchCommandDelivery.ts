import type { InviteMetadataSnapshot } from "@mons/shared/invite-metadata";
import { getLatestApprovedRematchIndex } from "@mons/shared/rematches";
import { GameplayApiError } from "../services/gameplayApi";
import type { ConnectionServices } from "./browserConnectionServices";
import type { Match } from "./connectionModels";
import type { LiveMatchSession } from "./liveMatchSession";
import { StaleMatchCommand } from "./liveMatchTransport";
import type { AdmittedMatch } from "./matchAdmission";
import type {
  MatchRuntimeContext,
  WritableMatchRuntimeContext,
} from "./matchRuntimeContext";
import {
  MoveJournals,
  type MoveJournalSession,
  flushMoves,
  moveScope,
  samePlayers,
} from "./moveJournals";
import { canDispatch } from "./moveRecovery";
import { moveDeliveryStorageKey } from "./moveDelivery";
import { matchStorage } from "./moveJournal";
import { storedEndInvites, type RematchEndRemoval } from "./rematchEndRecord";
import {
  isUnconditionalRematchEnd,
  RematchEndDelivery,
  rematchEndDeliveryStorageKey,
  type PendingRematchEnd,
  type RematchEndResult,
} from "./rematchEndDelivery";
import type { RoundState } from "./roundReconciliation";
import { SurrenderDelivery, type SurrenderRequest } from "./surrenderDelivery";

type JournalDependencies = ConstructorParameters<typeof MoveJournals>[0];

type RematchSession = Pick<
  LiveMatchSession,
  | "context"
  | "invite"
  | "viewer"
  | "metadata"
  | "metadataState"
  | "applyMetadata"
>;

type Dependencies = {
  services: JournalDependencies["services"] &
    Pick<
      ConnectionServices,
      "document" | "endRematchViaApi" | "readInviteMetadataViaApi"
    >;
  tokenProvider: JournalDependencies["tokenProvider"];
  live: JournalDependencies["live"];
  liveForInvite(
    loginUid: string,
    inviteId: string,
  ): Pick<LiveMatchSession, "board" | "metadata"> | null;
  isAdmitting(): boolean;
  applyRematchEnd(
    loginUid: string,
    inviteId: string,
    apply: (session: RematchSession, deferred: boolean) => void,
  ): void;
  notifyNavigationGamesChanged(): void;
};

function writable(
  context: MatchRuntimeContext,
): context is WritableMatchRuntimeContext {
  return context.canWrite && !!context.actorUid;
}

export class MatchCommandDelivery {
  private readonly deps: Dependencies;
  private readonly rematchEndDeliveries = new Map<string, RematchEndDelivery>();
  private readonly rematchEndRemovals = new Map<string, RematchEndRemoval>();
  private readonly journals: MoveJournals;
  private readonly surrenders: SurrenderDelivery;
  private pruningScheduled = false;

  constructor(deps: Dependencies) {
    this.deps = deps;
    this.journals = new MoveJournals({
      services: deps.services,
      live: deps.live,
      endDelivery: ({ loginUid, inviteId }) =>
        this.getRematchEndDelivery(loginUid, inviteId),
      onDetachedDrain: this.schedulePruning,
      onConfirmed: (moves, final) => {
        const { scope } = moves;
        const end = this.rematchEndDeliveries.get(
          rematchEndDeliveryStorageKey(scope),
        );
        if (!final) return end?.confirmMoves(moves);
        this.surrenders
          .find(scope, {
            hostId: final.hostPlayerId,
            guestId: final.guestPlayerId,
          })
          ?.settle("ended");
        if (end?.needsResult) end.observeRound(final, undefined, moves);
      },
      cancelSurrender: (scope) => this.surrenders.cancel(scope),
      tokenProvider: deps.tokenProvider,
    });
    this.surrenders = new SurrenderDelivery(
      this.journals,
      this.schedulePruning,
    );
  }

  private isAuthorized(loginUid: string) {
    return this.deps.services.sessionAuth.currentUser?.uid === loginUid;
  }

  beginAdmission(loginUid: string, inviteId: string) {
    if (!this.deps.live()) this.flushPruning();
    const end = this.rematchEndDeliveries.get(
      rematchEndDeliveryStorageKey({ loginUid, inviteId }),
    );
    if (end?.storageReady) end.recheck();
    const moves = this.journals.beginRecovery(loginUid, inviteId);
    return {
      moves,
      resolveInvitePlayers: (invite: InviteMetadataSnapshot) =>
        this.surrenders.resolveInvitePlayers(loginUid, invite),
      isRematchEndPending: () => this.isRematchEndPending(inviteId, loginUid),
      reconcileRematchEnd: (invite: InviteMetadataSnapshot) =>
        this.observeInvite(loginUid, invite),
      recover: (
        admitted: AdmittedMatch,
        state: RoundState,
        reconnect: MoveJournalSession | null,
      ) =>
        this.journals.recoverAdmission(
          admitted,
          loginUid,
          state,
          moves,
          reconnect,
        ),
    };
  }

  forSession(context: MatchRuntimeContext) {
    const { inviteId, matchId, loginUid, actorUid } = context;
    const scope = actorUid
      ? { inviteId, matchId, loginUid, playerId: actorUid }
      : null;
    const end = this.getRematchEndDelivery(loginUid, inviteId);
    const writes =
      scope && writable(context)
        ? {
            context,
            findMoves: () => this.journals.find(scope),
            hasConfirmedSurrender: () =>
              this.journals.hasConfirmedSurrender(scope),
            pendingSurrender: (invite: InviteMetadataSnapshot) =>
              this.surrenders.find(scope, invite),
            surrender: (request: SurrenderRequest) =>
              this.surrenders.submit(scope, end, request),
          }
        : null;
    return {
      writes,
      moves: this.journals.forSession(scope, end),
      withConfirmedSurrender: (match: Match) =>
        scope ? this.journals.withConfirmedSurrender(scope, match) : match,
      admit: () => writes?.findMoves()?.admit(),
    };
  }

  pauseInvite(loginUid: string, inviteId: string) {
    this.journals.pauseInvite(loginUid, inviteId);
  }

  observeInvite(loginUid: string, invite: InviteMetadataSnapshot) {
    this.surrenders.reconcile(loginUid, invite);
    this.getRematchEndDelivery(loginUid, invite.inviteId).observeInvite(
      invite,
      "update",
    );
  }

  replaceGuest(
    loginUid: string,
    replacement: InviteMetadataSnapshot,
    detach: () => void,
  ) {
    this.surrenders.reconcile(loginUid, replacement);
    detach();
    this.rematchEndDeliveries
      .get(
        rematchEndDeliveryStorageKey({
          loginUid,
          inviteId: replacement.inviteId,
        }),
      )
      ?.reconcilePlayers(replacement);
  }

  schedulePruning = () => {
    if (this.pruningScheduled) return;
    this.pruningScheduled = true;
    queueMicrotask(this.flushPruning);
  };

  private flushPruning = () => {
    if (!this.pruningScheduled) return;
    this.pruningScheduled = false;
    if (this.deps.isAdmitting()) return;
    const active = this.deps.live()?.context;
    const retained = new Set(this.surrenders.retainedKeys());
    if (active?.actorUid)
      retained.add(
        moveDeliveryStorageKey({ ...active, playerId: active.actorUid }),
      );
    for (const [key, delivery] of this.rematchEndDeliveries) {
      const { retained: pending, scope } = delivery;
      const removal = delivery.clearSettledStorage();
      if (pending) retained.add(moveDeliveryStorageKey(moveScope(pending)));
      else if (
        active?.loginUid !== scope.loginUid ||
        active.inviteId !== scope.inviteId
      ) {
        if (removal !== null) this.rematchEndRemovals.set(key, removal);
        this.rematchEndDeliveries.delete(key);
      }
    }
    this.journals.prune(retained);
  };

  readonly refresh = () => {
    this.refreshRematchEndDeliveries();
    this.journals.refresh();
  };

  private readonly refreshVisibleRematchEnds = () => {
    if (this.deps.services.document.visibilityState === "visible")
      this.refreshRematchEndDeliveries();
  };

  listenForReconnects() {
    const { window, document } = this.deps.services;
    if (!window) return;
    window.addEventListener("online", this.refresh);
    window.addEventListener("pageshow", this.refresh);
    document.addEventListener(
      "visibilitychange",
      this.refreshVisibleRematchEnds,
    );
  }

  private getRematchEndDelivery(
    loginUid: string,
    inviteId: string,
  ): RematchEndDelivery {
    const scope = { loginUid, inviteId };
    const key = rematchEndDeliveryStorageKey(scope);
    const existing = this.rematchEndDeliveries.get(key);
    if (existing) return existing;
    const { services } = this.deps;
    let storage: Storage | null = null;
    const delivery: RematchEndDelivery = new RematchEndDelivery(
      scope,
      {
        get storage() {
          return (storage ??= matchStorage(services.window));
        },
        isAuthorized: () => this.isAuthorized(loginUid),
        isOnline: () => services.navigator?.onLine ?? true,
        findMoves: (record) => this.journals.find(moveScope(record)),
        submit: (record) => this.submitRematchEnd(delivery, record),
        onIdle: this.schedulePruning,
        onError: (error) =>
          services.console.error("Error ending rematch series:", error),
        onSettled: () => {
          this.journals.invalidatePrefetch(inviteId);
          this.deps.notifyNavigationGamesChanged();
          if (this.isAuthorized(loginUid))
            this.deps
              .liveForInvite(loginUid, inviteId)
              ?.metadata?.requestRefresh();
        },
      },
      this.rematchEndRemovals.get(key),
    );
    this.rematchEndRemovals.delete(key);
    this.rematchEndDeliveries.set(key, delivery);
    if (!this.deps.isAdmitting() && !delivery.pending) this.schedulePruning();
    return delivery;
  }

  isRematchEndPending(
    inviteId: string,
    loginUid = this.deps.services.sessionAuth.currentUser?.uid,
  ): boolean {
    return (
      !!loginUid &&
      this.isAuthorized(loginUid) &&
      isUnconditionalRematchEnd(
        this.getRematchEndDelivery(loginUid, inviteId).pending,
      )
    );
  }

  private refreshRematchEndDeliveries(): void {
    const loginUid = this.deps.services.sessionAuth.currentUser?.uid;
    if (loginUid) {
      const storage = matchStorage(this.deps.services.window);
      for (const id of storedEndInvites(
        storage,
        loginUid,
        this.rematchEndRemovals,
      ))
        this.getRematchEndDelivery(loginUid, id).invalidateEmpty();
    }
    for (const delivery of this.rematchEndDeliveries.values()) {
      const { loginUid: owner, inviteId } = delivery.scope;
      if (!this.isAuthorized(owner)) {
        delivery.pause();
        continue;
      }
      const live = this.deps.liveForInvite(owner, inviteId);
      if (live) live.board.refreshRecovery();
      else delivery.attach();
      if (delivery.pending) delivery.refresh();
    }
    this.schedulePruning();
  }

  private async submitRematchEnd(
    delivery: RematchEndDelivery,
    record: PendingRematchEnd,
  ): Promise<RematchEndResult> {
    const { loginUid, inviteId, matchId, actorUid, operationId } = record;
    const { services, applyRematchEnd } = this.deps;
    const token = this.deps.tokenProvider(loginUid);
    const current = () => {
      token.assertCurrentUser();
      return delivery.pending?.operationId === operationId;
    };
    let invite: InviteMetadataSnapshot;
    const scope = moveScope(record);
    let withdraw: boolean;
    try {
      let moves = record.cancelPending ? null : this.journals.open(scope, null);
      if (!record.cancelPending) {
        if (moves === undefined && delivery.storageReady) return "deferred";
        if (!moves) {
          const { match } = await services.readMatchSnapshotViaApi({
            playerId: actorUid,
            matchId,
          });
          if (!current()) return;
          if (!match) return { unverified: null };
          moves = this.journals.open(scope, match);
        }
        await flushMoves(moves);
        if (!current()) return;
      }
      const metadata = await services.readInviteMetadataViaApi(
        inviteId,
        token,
        {},
      );
      invite = metadata.snapshot;
      if (!current()) return;
      const step = delivery.observeInvite(invite, "attempt");
      if (step === "settled" || step === "superseded")
        return applyRematchEnd(loginUid, inviteId, (live, deferred) => {
          live.applyMetadata(invite, deferred ? undefined : metadata.viewer);
          if (deferred && live.viewer.actorUid !== metadata.viewer.actorUid)
            live.metadata?.requestRefresh();
        });
      if (step === "wait") return { unverified: null };
      if (!current()) return;
      if (
        moves &&
        (step === "verify" || (step === "send" && moves.needsResultCheck))
      ) {
        const round = this.journals.currentRound(scope, invite);
        const final = round?.currentBoard()?.verifiedResult;
        const snapshot =
          final ??
          (await services.readMatchSyncViaApi(inviteId, matchId, token))
            .snapshot;
        if (!current() || delivery.pending?.cancelPending) return;
        if (
          snapshot.hostPlayerId !== invite.hostId ||
          snapshot.guestPlayerId !== invite.guestId
        )
          return { unverified: null };
        const active = final
          ? round
          : this.journals.applyReadback(scope, snapshot);
        if (!current()) return;
        if (
          delivery.observeRound(snapshot, active?.boardState, moves, true) ===
          "wait"
        )
          return { unverified: null };
        if (!current()) return;
      }
      withdraw = step === "withdraw";
    } catch (unverified) {
      if (this.journals.find(scope)?.needsStorageRead) return "deferred";
      return { unverified };
    }

    const eligible = () => {
      const board = this.journals.currentRound(scope, invite)?.currentBoard();
      return canDispatch(
        withdraw ? "withdraw" : "close",
        this.journals.find(scope),
        board?.state,
        delivery,
      );
    };
    if (!eligible()) return "deferred";
    let response;
    try {
      response = await services.endRematchViaApi(
        {
          operationId,
          inviteId,
          ...(withdraw
            ? { pendingMatchId: matchId }
            : { approvedMatchId: matchId }),
        },
        token,
        {
          assertCanSend() {
            if (!current() || !eligible()) throw new StaleMatchCommand();
          },
        },
      );
    } catch (error) {
      if (!current()) return;
      if (error instanceof StaleMatchCommand) return "deferred";
      if (
        error instanceof GameplayApiError &&
        error.code === "failed-precondition" &&
        error.message ===
          (withdraw ? "rematch-no-longer-pending" : "rematch-target-changed")
      ) {
        applyRematchEnd(loginUid, inviteId, (live, deferred) => {
          if (
            live.viewer.actorUid !== actorUid ||
            !samePlayers(invite, live.invite)
          )
            return;
          live.metadataState.invalidateApprovedRound(
            actorUid,
            getLatestApprovedRematchIndex(invite),
          );
          if (deferred && live.metadataState.needsRematchRefresh)
            live.metadata?.requestRefresh();
        });
        return "superseded";
      }
      throw error;
    }
    if (!current()) return;
    applyRematchEnd(loginUid, inviteId, (session, deferred) => {
      if (!samePlayers(invite, session.invite)) return;
      if (deferred && session.context.matchId !== matchId)
        return session.metadata?.requestRefresh();
      session.metadataState.confirmRematches(
        response.actorUid,
        response.rematches,
      );
      session.applyMetadata(session.metadataState.snapshot);
    });
  }
}
