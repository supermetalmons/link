import {
  materializeMatch,
  type MatchSyncSnapshot,
} from "@mons/shared/match-sync";
import type { ReadGameBootstrapResponse } from "@mons/shared/game-bootstrap";
import { isAutoInviteId } from "@mons/shared/ids";
import type { InviteMetadataSnapshot } from "@mons/shared/invite-metadata";
import type { MatchPresentation } from "@mons/shared/match-presentation";
import { rematchSeriesEnded } from "@mons/shared/rematches";
import type { SessionUser } from "../session/sessionAuth";
import type { AuthTokenProvider } from "../services/authApi";
import { GameBootstrapApiError } from "../services/gameBootstrapApi";
import { InviteMetadataApiError } from "../services/inviteMetadataApi";
import { MatchSyncApiError } from "../services/matchSyncApi";
import { SessionApiError, SessionNetworkError } from "../services/sessionApi";
import type { AutomatchClient } from "./automatchClient";
import type { ConnectionServices } from "./browserConnectionServices";
import type { Match } from "./connectionModels";
import { InviteMetadataState } from "./inviteMetadataState";
import { requiresMoveSnapshot } from "./moveFailure";
import type { beginMoveRecovery } from "./moveRecovery";

const ADMISSION_RETRY_MS = [1_000, 2_000, 4_000] as const;

type Dependencies = {
  user: SessionUser;
  inviteId: string;
  autojoin: boolean;
  tokenProvider: AuthTokenProvider & { assertCurrentUser(): void };
  presentation: () => Pick<MatchPresentation, "emojiId" | "aura">;
  services: Pick<
    ConnectionServices,
    | "joinInviteViaApi"
    | "ensureMatchViaApi"
    | "takeInitialGameBootstrap"
    | "readGameBootstrapViaApi"
    | "console"
  >;
  automatch: Pick<
    AutomatchClient,
    "getPendingOperationId" | "reconcilePendingRequest"
  >;
  moves: ReturnType<typeof beginMoveRecovery>;
  cachedMetadata: InviteMetadataState | null;
  resolveInvitePlayers(invite: InviteMetadataSnapshot): InviteMetadataSnapshot;
  replacingGuest: boolean;
  waitForRetry(delayMs: number, signal: AbortSignal): Promise<void>;
  isCurrentUser(): boolean;
  hasPendingCreation(): boolean;
  waitForPendingCreation(): Promise<boolean>;
  notifyJoined(guestId: string | null): void;
  isRematchEndPending(): boolean;
  reconcileRematchEnd(invite: InviteMetadataSnapshot): void;
  selectMatch(
    invite: InviteMetadataSnapshot,
    actorUid: string | null,
  ): {
    matchId: string;
    hasPendingProposal: boolean;
  };
};

export type AdmittedMatch = {
  invite: InviteMetadataSnapshot;
  metadata: InviteMetadataState;
  viewer: ReadGameBootstrapResponse["viewer"];
  match: MatchSyncSnapshot;
  hasPendingProposal: boolean;
  reuseInitialIdentity: boolean;
} & ({ actorUid: string; myMatch: Match } | { actorUid: null; myMatch: null });

type Result =
  | { kind: "missing" | "canceled" | "unavailable" }
  | { kind: "retry"; replacement?: InviteMetadataState }
  | { kind: "ready"; value: AdmittedMatch };

export function classifyGameReadFailure(error: unknown) {
  const gameError =
    error instanceof GameBootstrapApiError ||
    error instanceof MatchSyncApiError ||
    error instanceof InviteMetadataApiError
      ? error
      : undefined;
  if (gameError?.status === 404) return { kind: "missing" } as const;
  const readError =
    error instanceof SessionApiError && error.code === "unavailable"
      ? error
      : gameError;
  const rateLimited = readError?.status === 429;
  if (
    rateLimited ||
    (readError?.status ?? 0) >= 500 ||
    gameError?.code === "timeout" ||
    gameError?.code === "metadata-unavailable" ||
    gameError?.code === "metadata-channel-unavailable" ||
    error instanceof SessionNetworkError ||
    error instanceof TypeError ||
    requiresMoveSnapshot(error)
  )
    return {
      kind: "retry",
      rateLimited,
      retryAfterMs: readError?.retryAfterMs,
    } as const;
  return { kind: "unavailable" } as const;
}

export function createMatchAdmission(deps: Dependencies) {
  const { user, inviteId, autojoin, tokenProvider, services, moves } = deps;
  let metadata = deps.cachedMetadata;
  let verifyingGuest = deps.replacingGuest;
  const uid = user.uid;
  const controller = new AbortController();
  const { signal } = controller;
  let retries = 0;
  let firstRead = true;
  let reuseInitialIdentity = false;
  let reading = true;
  const active = () => !signal.aborted && deps.isCurrentUser();

  async function readBootstrap(): Promise<ReadGameBootstrapResponse> {
    if (!active()) throw new GameBootstrapApiError("aborted");
    moves.beforeRead();
    const selection =
      deps.isRematchEndPending() ||
      (metadata && rematchSeriesEnded(metadata.snapshot))
        ? "approved"
        : "current";
    const initial =
      firstRead && !deps.replacingGuest
        ? services.takeInitialGameBootstrap(
            inviteId,
            user,
            selection,
            deps.automatch.getPendingOperationId(uid),
          )
        : null;
    firstRead = false;
    reuseInitialIdentity = false;
    if (!initial) {
      try {
        return await services.readGameBootstrapViaApi(inviteId, tokenProvider, {
          signal,
          selection,
        });
      } catch (error) {
        const delay = ADMISSION_RETRY_MS[retries];
        if (!active() || !verifyingGuest || delay === undefined) throw error;
        const failure = classifyGameReadFailure(error);
        if (failure.kind !== "retry") throw error;
        retries++;
        await deps.waitForRetry(
          Math.max(delay, failure.retryAfterMs ?? 0),
          signal,
        );
        return readBootstrap();
      }
    }

    const abort = () => initial.abort();
    signal.addEventListener("abort", abort, { once: true });
    try {
      const bootstrap = await initial.promise;
      if (moves.needsFreshBootstrap()) return readBootstrap();
      reuseInitialIdentity = initial.reuseInitialIdentity !== false;
      return bootstrap;
    } catch (error) {
      if (
        error instanceof GameBootstrapApiError &&
        error.code === "initial-game-bootstrap-selection-changed"
      )
        return readBootstrap();
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  async function readInvite() {
    try {
      return await readBootstrap();
    } catch (error) {
      if (classifyGameReadFailure(error).kind === "missing") return null;
      throw error;
    }
  }

  async function fetchInviteWithPendingCreation() {
    const initial = await readInvite();
    if (!active()) return null;
    if (initial && !deps.hasPendingCreation()) return initial;
    if (!(await deps.waitForPendingCreation()) || !active()) return null;
    return readInvite();
  }

  async function joinAsGuest() {
    const { guestId } = await services.joinInviteViaApi(
      { operationId: crypto.randomUUID(), inviteId, ...deps.presentation() },
      tokenProvider,
      { signal },
    );
    if (!active()) return;
    tokenProvider.assertCurrentUser();
    deps.notifyJoined(guestId);
  }

  async function resolveInvite() {
    try {
      return await fetchInviteWithPendingCreation();
    } catch (error) {
      if (
        !autojoin ||
        !isAutoInviteId(inviteId) ||
        !(error instanceof GameBootstrapApiError) ||
        error.status !== 403
      )
        throw error;
    }
    if (!active()) return null;
    await joinAsGuest();
    return active() ? fetchInviteWithPendingCreation() : null;
  }

  function reconcile(bootstrap: ReadGameBootstrapResponse) {
    if (!active()) throw new GameBootstrapApiError("aborted");
    const incoming = deps.resolveInvitePlayers(bootstrap.metadata);
    const replacement = metadata?.replacesGuest(incoming);
    if (replacement || incoming !== bootstrap.metadata) verifyingGuest = true;
    if (!metadata || replacement) metadata = new InviteMetadataState(incoming);
    else metadata.accept(incoming);
    const invite = metadata.snapshot;
    const { viewer } = bootstrap;
    const match = materializeMatch(bootstrap.match);
    deps.automatch.reconcilePendingRequest(
      uid,
      inviteId,
      viewer.automatchOperationId,
    );
    if (
      isAutoInviteId(inviteId) &&
      invite.automatchStateHint === "canceled" &&
      !invite.guestId
    )
      return null;
    deps.reconcileRematchEnd(invite);
    if (!active()) throw new GameBootstrapApiError("aborted");
    const selection = deps.selectMatch(invite, viewer.actorUid);
    const matchesSelection =
      match.inviteId === inviteId &&
      match.matchId === selection.matchId &&
      match.hostPlayerId === invite.hostId &&
      match.guestPlayerId === invite.guestId &&
      bootstrap.hasPendingProposal === selection.hasPendingProposal;
    const actorMatch =
      viewer.actorUid === match.hostPlayerId
        ? match.hostMatch
        : match.guestMatch;
    return {
      metadata,
      invite,
      viewer,
      match,
      selection,
      matchesSelection,
      actorMatch,
      staleGuest: verifyingGuest && match.guestPlayerId !== invite.guestId,
    };
  }

  async function rereadSelection(
    current: NonNullable<ReturnType<typeof reconcile>>,
  ) {
    for (let attempt = 0; !current.matchesSelection; attempt++) {
      if (current.staleGuest && attempt > 0) {
        const delay = ADMISSION_RETRY_MS[attempt - 1];
        if (delay === undefined)
          throw new GameBootstrapApiError("bootstrap-metadata-changed");
        await deps.waitForRetry(delay, signal);
      } else if (attempt >= 2)
        throw new GameBootstrapApiError("bootstrap-metadata-changed");
      const next = reconcile(await readBootstrap());
      if (!next) return null;
      current = next;
    }
    return current;
  }

  async function resolve(complete: (result: Result) => void | Promise<void>) {
    const initial = await resolveInvite();
    if (!initial) return complete({ kind: "missing" });
    let current = reconcile(initial);
    if (!current) return complete({ kind: "canceled" });
    if (
      autojoin &&
      current.viewer.role === "watch" &&
      !current.invite.guestId &&
      current.invite.hostId !== uid
    ) {
      try {
        await joinAsGuest();
      } catch {}
      current = reconcile(await readBootstrap());
      if (!current) return complete({ kind: "canceled" });
    }
    if (!current.matchesSelection) {
      current = await rereadSelection(current);
      if (!current) return complete({ kind: "canceled" });
    }
    const { actorUid, role } = current.viewer;
    const { matchId } = current.selection;
    const participant = role !== "watch" && !!actorUid;
    if (participant && !current.actorMatch) {
      try {
        await services.ensureMatchViaApi(
          {
            operationId: crypto.randomUUID(),
            inviteId,
            matchId,
            ...deps.presentation(),
          },
          tokenProvider,
          { signal },
        );
        tokenProvider.assertCurrentUser();
      } catch (error) {
        if (!active()) throw error;
        services.console.error("Failed to ensure participant match", error);
        return complete({ kind: "unavailable" });
      }
      let next = reconcile(await readBootstrap());
      if (next?.staleGuest) next = await rereadSelection(next);
      if (!next) return complete({ kind: "canceled" });
      if (
        !next.matchesSelection ||
        next.selection.matchId !== matchId ||
        next.viewer.actorUid !== actorUid ||
        next.viewer.role !== role ||
        next.invite.hostId !== current.invite.hostId ||
        next.invite.guestId !== current.invite.guestId
      )
        return complete({
          kind: "retry",
          ...(verifyingGuest && { replacement: next.metadata }),
        });
      current = next;
    }
    if (participant && !current.actorMatch) {
      services.console.log("No match data found for writable role", {
        inviteId,
        matchId,
        role,
        actorUid,
      });
      return complete({ kind: "unavailable" });
    }
    const player =
      participant && current.actorMatch
        ? { actorUid, myMatch: current.actorMatch }
        : { actorUid: null, myMatch: null };
    return complete({
      kind: "ready",
      value: {
        metadata: current.metadata,
        invite: current.invite,
        viewer: current.viewer,
        match: current.match,
        hasPendingProposal: current.selection.hasPendingProposal,
        reuseInitialIdentity,
        ...player,
      },
    });
  }

  return {
    uid,
    inviteId,
    get reading() {
      return reading;
    },
    active,
    cancel() {
      controller.abort();
      moves.release();
    },
    async run(
      onResult: (result: Result) => void | Promise<void>,
      onError: (error: unknown) => void,
    ) {
      try {
        await resolve((result) => {
          if (!active()) return;
          reading = false;
          return onResult(result);
        });
      } catch (error) {
        if (active()) onError(error);
      } finally {
        reading = false;
        moves.release();
      }
    },
  };
}
