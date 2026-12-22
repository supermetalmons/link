import type { ReadGameBootstrapResponse } from "@mons/shared/game-bootstrap";
import { isAutoInviteId } from "@mons/shared/ids";
import type { InviteMetadataSnapshot } from "@mons/shared/invite-metadata";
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
import { requiresMoveSnapshot } from "./moveDelivery";
import type { beginMoveRecovery } from "./moveRecovery";

type Dependencies = {
  user: SessionUser;
  inviteId: string;
  autojoin: boolean;
  tokenProvider: AuthTokenProvider & { assertCurrentUser(): void };
  services: Pick<
    ConnectionServices,
    | "joinInviteViaApi"
    | "ensureMatchViaApi"
    | "takeInitialGameBootstrap"
    | "readGameBootstrapViaApi"
    | "getPlayersEmojiId"
    | "storage"
    | "console"
  >;
  automatch: Pick<
    AutomatchClient,
    "getPendingOperationId" | "reconcilePendingRequest"
  >;
  moves: ReturnType<typeof beginMoveRecovery>;
  cachedMetadata: InviteMetadataState | null;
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
  match: ReadGameBootstrapResponse["match"];
  hasPendingProposal: boolean;
  reuseInitialIdentity: boolean;
} & ({ actorUid: string; myMatch: Match } | { actorUid: null; myMatch: null });

type Result =
  | { kind: "missing" | "canceled" | "retry" | "unavailable" }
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
  const {
    user,
    inviteId,
    autojoin,
    tokenProvider,
    services,
    moves,
    cachedMetadata,
  } = deps;
  const uid = user.uid;
  const controller = new AbortController();
  const { signal } = controller;
  let firstRead = true;
  let reuseInitialIdentity = false;
  let reading = true;
  const active = () => !signal.aborted && deps.isCurrentUser();

  async function readBootstrap(): Promise<ReadGameBootstrapResponse> {
    if (!active()) throw new GameBootstrapApiError("aborted");
    moves.beforeRead();
    const selection =
      deps.isRematchEndPending() ||
      (cachedMetadata && rematchSeriesEnded(cachedMetadata.snapshot))
        ? "approved"
        : "current";
    const initial = firstRead
      ? services.takeInitialGameBootstrap(
          inviteId,
          user,
          selection,
          deps.automatch.getPendingOperationId(uid),
        )
      : null;
    firstRead = false;
    reuseInitialIdentity = false;
    if (!initial)
      return services.readGameBootstrapViaApi(inviteId, tokenProvider, {
        signal,
        selection,
      });

    const abort = () => initial.abort();
    signal.addEventListener("abort", abort, { once: true });
    try {
      const bootstrap = await initial.promise;
      if (moves.hasJournal()) return readBootstrap();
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

  function presentation() {
    return {
      emojiId: services.getPlayersEmojiId(),
      aura: services.storage.getPlayerEmojiAura("none"),
    };
  }

  async function joinAsGuest() {
    const { guestId } = await services.joinInviteViaApi(
      { operationId: crypto.randomUUID(), inviteId, ...presentation() },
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

  function reconcile(
    metadata: InviteMetadataState,
    bootstrap: ReadGameBootstrapResponse,
  ) {
    if (!active()) throw new GameBootstrapApiError("aborted");
    metadata.accept(bootstrap.metadata);
    const invite = metadata.snapshot;
    const { viewer, match } = bootstrap;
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
    return { invite, viewer, match, selection, matchesSelection, actorMatch };
  }

  async function resolve(complete: (result: Result) => void | Promise<void>) {
    const initial = await resolveInvite();
    if (!initial) return complete({ kind: "missing" });
    const metadata =
      cachedMetadata ?? new InviteMetadataState(initial.metadata);
    let current = reconcile(metadata, initial);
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
      current = reconcile(metadata, await readBootstrap());
      if (!current) return complete({ kind: "canceled" });
    }
    for (let attempt = 0; !current.matchesSelection; attempt++) {
      if (attempt >= 2)
        throw new GameBootstrapApiError("bootstrap-metadata-changed");
      current = reconcile(metadata, await readBootstrap());
      if (!current) return complete({ kind: "canceled" });
    }
    const { actorUid, role } = current.viewer;
    const { matchId } = current.selection;
    deps.reconcileRematchEnd(current.invite);
    if (!active()) throw new GameBootstrapApiError("aborted");
    const participant = role !== "watch" && !!actorUid;
    if (participant && !current.actorMatch) {
      try {
        await services.ensureMatchViaApi(
          {
            operationId: crypto.randomUUID(),
            inviteId,
            matchId,
            ...presentation(),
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
      const next = reconcile(metadata, await readBootstrap());
      if (!next) return complete({ kind: "canceled" });
      if (
        !next.matchesSelection ||
        next.selection.matchId !== matchId ||
        next.viewer.actorUid !== actorUid ||
        next.viewer.role !== role ||
        next.invite.hostId !== current.invite.hostId ||
        next.invite.guestId !== current.invite.guestId
      )
        return complete({ kind: "retry" });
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
        ? {
            actorUid,
            myMatch: moves.reconcile(matchId, actorUid, {
              ...current.actorMatch,
            }),
          }
        : { actorUid: null, myMatch: null };
    return complete({
      kind: "ready",
      value: {
        metadata,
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
