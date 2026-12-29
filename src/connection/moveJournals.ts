import type { ConnectionServices } from "./browserConnectionServices";
import type { Match } from "./connectionModels";
import type { LiveMatchTransport } from "./liveMatchTransport";
import { classifyGameReadFailure } from "./matchAdmission";
import type { MatchRuntimeContext } from "./matchRuntimeContext";
import {
  moveDeliveryStorageKey,
  type MoveDelivery,
  type MoveDeliveryScope,
  type MoveDeliveryStorage,
} from "./moveDelivery";
import { beginMoveRecovery } from "./moveRecovery";
import type { AuthTokenProvider } from "../services/authApi";

type JournalSeed = Pick<Match, "fen" | "flatMovesString" | "gameVariant">;

export type MoveJournalSession = {
  readonly context: MatchRuntimeContext;
  readonly transport: LiveMatchTransport;
  readonly board: { own: Match | null };
  recover(): void;
};

type Dependencies = {
  services: Pick<
    ConnectionServices,
    | "MoveDelivery"
    | "window"
    | "navigator"
    | "console"
    | "sessionAuth"
    | "submitMoveViaApi"
    | "readMatchSyncViaApi"
    | "readMatchSnapshotViaApi"
  >;
  live(): MoveJournalSession | null;
  tokenProvider(uid: string): AuthTokenProvider & { assertCurrentUser(): void };
};

export function moveScope(
  context: MatchRuntimeContext & { actorUid: string },
): MoveDeliveryScope {
  const { loginUid, inviteId, matchId, actorUid } = context;
  return { loginUid, inviteId, matchId, playerId: actorUid };
}

export async function flushMoves(
  delivery: MoveDelivery | undefined,
  options?: { waitForReadmission: boolean },
) {
  try {
    await delivery?.flush(options);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "match-move-finished")
      throw error;
  }
}

export class MoveJournals {
  private readonly deps: Dependencies;
  private readonly deliveries = new Map<string, MoveDelivery>();
  private readonly confirmedSurrenders = new Set<string>();

  constructor(deps: Dependencies) {
    this.deps = deps;
  }

  private isCurrent(scope: MoveDeliveryScope) {
    const live = this.deps.live();
    return (
      !!live &&
      live.transport.isActive() &&
      live.context.loginUid === scope.loginUid &&
      live.context.inviteId === scope.inviteId &&
      live.context.matchId === scope.matchId &&
      live.context.actorUid === scope.playerId
    );
  }

  private socketFor(scope: MoveDeliveryScope) {
    const live = this.deps.live();
    if (live?.context.loginUid !== scope.loginUid) return null;
    const { socket } = live.transport;
    return socket.canSubmitMove(scope) ? socket : null;
  }

  recover(scope: MoveDeliveryScope) {
    if (this.isCurrent(scope)) this.deps.live()?.recover();
  }

  confirmSurrender(scope: MoveDeliveryScope) {
    this.confirmedSurrenders.add(moveDeliveryStorageKey(scope));
    const own = this.deps.live()?.board.own;
    if (own && this.isCurrent(scope)) own.status = "surrendered";
  }

  withConfirmedSurrender(scope: MoveDeliveryScope, match: Match): Match {
    return this.confirmedSurrenders.has(moveDeliveryStorageKey(scope))
      ? { ...match, status: "surrendered" }
      : match;
  }

  beginRecovery(loginUid: string, inviteId: string) {
    return beginMoveRecovery(loginUid, inviteId, {
      deliveries: this.deliveries,
      getDelivery: (scope, match) => this.open(scope, match),
    });
  }

  pauseInvite(loginUid: string, inviteId: string) {
    for (const delivery of this.deliveries.values()) {
      if (
        delivery.scope.loginUid === loginUid &&
        delivery.scope.inviteId === inviteId &&
        delivery.hasPendingMoves
      )
        delivery.pause("invite-not-found");
    }
  }

  refresh() {
    const uid = this.deps.services.sessionAuth.currentUser?.uid;
    for (const delivery of this.deliveries.values()) {
      if (delivery.scope.loginUid !== uid) delivery.pause();
      else if (delivery.hasPendingMoves) void delivery.refresh();
    }
  }

  find(scope: MoveDeliveryScope) {
    return this.deliveries.get(moveDeliveryStorageKey(scope));
  }

  open(scope: MoveDeliveryScope, match: JournalSeed): MoveDelivery;
  open(
    scope: MoveDeliveryScope,
    match: JournalSeed | null,
  ): MoveDelivery | null;
  open(scope: MoveDeliveryScope, match: JournalSeed | null) {
    const key = moveDeliveryStorageKey(scope);
    const existing = this.deliveries.get(key);
    if (existing) return existing;
    const { services } = this.deps;
    let persistence: MoveDeliveryStorage | null = null;
    try {
      if (typeof services.window !== "undefined")
        persistence = services.window.sessionStorage;
    } catch {}
    const recoverBoard = () => this.recover(scope);
    const options: ConstructorParameters<typeof MoveDelivery>[2] = {
      storage: persistence,
      isAuthorized: () =>
        services.sessionAuth.currentUser?.uid === scope.loginUid,
      isCurrentBoard: () => this.isCurrent(scope),
      isOnline: () =>
        typeof services.navigator === "undefined" || services.navigator.onLine,
      submit: (request, options) =>
        services.submitMoveViaApi(
          request,
          this.deps.tokenProvider(scope.loginUid),
          {
            ...options,
            socket: this.socketFor(scope),
          },
        ),
      read: async (options) => {
        const response = await services.readMatchSnapshotViaApi(
          { playerId: scope.playerId, matchId: scope.matchId },
          options,
        );
        return response.match;
      },
      readDetachedMatch: async (signal) => {
        const provider = this.deps.tokenProvider(scope.loginUid);
        try {
          const { snapshot } = await services.readMatchSyncViaApi(
            scope.inviteId,
            scope.matchId,
            provider,
            { signal },
          );
          provider.assertCurrentUser();
          return { kind: "snapshot", snapshot };
        } catch (error) {
          provider.assertCurrentUser();
          return classifyGameReadFailure(error);
        }
      },
      onError: (error, kind) => {
        services.console.error("Move delivery:", kind, error);
        if (kind === "conflict") recoverBoard();
      },
      onRemoteAdvance: recoverBoard,
    };
    const delivery = match
      ? new services.MoveDelivery(scope, match, options)
      : services.MoveDelivery.restore(scope, options);
    if (delivery) this.deliveries.set(key, delivery);
    return delivery;
  }
}
