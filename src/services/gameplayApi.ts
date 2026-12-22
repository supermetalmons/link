import type { GameSocket } from "../connection/gameSocket";
import type { MoveDeliveryRequest } from "../connection/moveDelivery";
import { fetchApplicationData } from "./applicationTransport.ts";
import type {
  ApiQuery,
  ApiHttpUrl,
  ApiResponse,
  ApiPathRequest,
  ApiPathResponse,
  GameplayPath,
  EventControlPath,
  EventParticipationPath,
  EventMutationWireResponse,
} from "@mons/shared/api-contracts";
import {
  GAME_SESSION_OPERATION_ID_PATTERN,
  MAX_GAME_SESSION_RESPONSE_BYTES,
  MATCH_SNAPSHOT_PATH,
  MATCH_MOVE_PATH,
  isCreateInviteResponse,
  isEndRematchResponse,
  isEnsureMatchResponse,
  isReadHistoricalMatchResponse,
  isReadMatchSnapshotRequest,
  isReadMatchSnapshotResponse,
  isJoinInviteResponse,
  isProposeRematchResponse,
  isResolveInviteRoleResponse,
  isSurrenderMatchRequest,
  isSurrenderMatchResponse,
  compactMove,
  isSubmitMoveRequest,
  isSubmitMoveResponse,
  isMoveHistoryPrefix,
  type CreateInviteRequest,
  type CreateInviteResponse,
  type EndRematchRequest,
  type EndRematchResponse,
  type EnsureMatchRequest,
  type EnsureMatchResponse,
  type JoinInviteRequest,
  type JoinInviteResponse,
  type ProposeRematchRequest,
  type ProposeRematchResponse,
  type ResolveInviteRoleRequest,
  type ResolveInviteRoleResponse,
  type SurrenderMatchRequest,
  type SurrenderMatchResponse,
  type SubmitMoveResponse,
} from "@mons/shared/game-sessions";
import {
  AUTOMATCH_API_MAX_RESPONSE_BYTES,
  isCancelAutomatchResponse,
  isReadNavigationGamesResponse,
  isRemoveNavigationGameResponse,
  parseStartAutomatchApiResponse,
  type CancelAutomatchResponse,
  type ReadNavigationGamesRequest,
  type ReadNavigationGamesResponse,
  type RemoveNavigationGameRequest,
  type RemoveNavigationGameResponse,
  type StartAutomatchRequest,
  type StartAutomatchApiResponse,
} from "@mons/shared/navigation";
import {
  WAGER_FROZEN_READ_PATH,
  WAGER_STORAGE_VERSION,
  WAGER_STORAGE_VERSION_HEADER,
  isWagerFrozenReadRequest,
  isWagerFrozenReadResponse,
  isWagerOutcomeResolveResponse,
  isWagerProposalAcceptResponse,
  isWagerProposalRemovalResponse,
  isWagerProposalSendResponse,
  type WagerProposalAcceptRequest,
  type WagerProposalAcceptResponse,
  type WagerProposalRemovalRequest,
  type WagerProposalRemovalResponse,
  type WagerProposalSendRequest,
  type WagerProposalSendResponse,
  type WagerOutcomeResolveRequest,
  type WagerOutcomeResolveResponse,
  type WagerFrozenReadRequest,
  type WagerFrozenReadResponse,
} from "@mons/shared/wagers";
import {
  isClaimMatchVictoryByTimerResponse,
  isStartMatchTimerResponse,
  type ClaimMatchVictoryByTimerRequest,
  type ClaimMatchVictoryByTimerResponse,
  type StartMatchTimerRequest,
  type StartMatchTimerResponse,
} from "@mons/shared/timers";
import {
  isRatingUpdateResponse,
  type RatingUpdateRequest,
  type RatingUpdateResponse,
} from "@mons/shared/ratings";
import {
  isToggleEventPrizeSelectionResponse,
  type ToggleEventPrizeSelectionRequest,
  type ToggleEventPrizeSelectionResponse,
} from "@mons/shared/event-prizes";
import {
  isCreateEventResponse,
  isDisqualifyEventMatchWinnersResponse,
  isEventSnapshotSeed,
  isJoinEventResponse,
  isLeaveEventResponse,
  isPostponeEventStartResponse,
  isRemoveEventParticipantResponse,
  isSyncEventStateResponse,
  type CreateEventRequest,
  type CreateEventResponse,
  type DisqualifyEventMatchWinnersRequest,
  type DisqualifyEventMatchWinnersResponse,
  type JoinEventRequest,
  type JoinEventResponse,
  type LeaveEventRequest,
  type LeaveEventResponse,
  type PostponeEventStartRequest,
  type PostponeEventStartResponse,
  type RemoveEventParticipantRequest,
  type RemoveEventParticipantResponse,
  type SyncEventStateRequest,
  type SyncEventStateResponse,
} from "@mons/shared/events";
import { AuthApiError, type AuthTokenProvider } from "./authApi";
import {
  authenticatedJsonRequest,
  type ApiErrorPolicy,
  type JsonDelivery,
} from "./apiTransport";
import {
  GAMEPLAY_API_ROOT,
  GAMEPLAY_API_TIMEOUT_MS,
  GameplayApiError,
  cancelBody,
  isRecord,
  readBoundedJson,
  responseError,
} from "./gameplayTransport";
type ReadHistoricalMatchResponse = ApiResponse<"GET /matches/history">;
type ReadHistoricalMatchRequest = ApiQuery<"GET /matches/history">;
type ReadMatchSnapshotResponse = ApiResponse<"GET /matches/snapshot">;
type ReadMatchSnapshotRequest = ApiQuery<"GET /matches/snapshot">;

export { GameplayApiError } from "./gameplayTransport";
export type {
  ConditionalRead,
  ConditionalReadOptions,
} from "./gameplayTransport";
export { readEventSnapshotViaApi } from "./eventReadApi";
export { readProfileEventPrizesViaApi } from "./profileEventPrizesApi";

const RATING_API_TIMEOUT_MS = 60_000;
const RATING_BUSY_RETRY_DELAY_MS = 31_000;
const GAMEPLAY_API_MAX_RESPONSE_BYTES = MAX_GAME_SESSION_RESPONSE_BYTES;
const WAGER_WRITE_PATHS = new Set([
  "/wagers/proposals/send",
  "/wagers/proposals/accept",
  "/wagers/proposals/cancel",
  "/wagers/proposals/decline",
  "/wagers/outcomes/resolve",
]);

type RatingRetryOptions = {
  now?: () => number;
  shouldRetry?: () => boolean;
  sleep?: (milliseconds: number) => Promise<void>;
};

const gameplayErrorPolicy: ApiErrorPolicy = {
  createError: (code, message, details) =>
    new GameplayApiError(code, message, details),
  normalizeError: (error) => {
    if (error instanceof GameplayApiError) return error;
    if (error instanceof AuthApiError) {
      return new GameplayApiError(error.code, error.message, error.details);
    }
    return undefined;
  },
  unavailableMessage: "Gameplay service is unavailable.",
  timeoutMessage: "Gameplay request timed out.",
};

type GameplayMutationPath =
  GameplayPath | EventParticipationPath | EventControlPath;
type GameplayMutationOptions = {
  signal?: AbortSignal;
  maxResponseBytes?: number;
  decodeResponse?: (value: unknown) => unknown;
};

type GameplayBody<Path extends GameplayMutationPath> = ApiPathRequest<
  "POST",
  Path
>;
type GameplayResult<Path extends GameplayMutationPath> = ApiPathResponse<
  "POST",
  Path
>;
type PreparedMutation<Path extends GameplayMutationPath> = {
  body: GameplayBody<Path>;
} & Pick<JsonDelivery<GameplayResult<Path>>, "tryLive">;

function gameplayMutation<const Path extends GameplayMutationPath>(
  path: Path | `${Path}?${string}`,
  input:
    | GameplayBody<NoInfer<Path>>
    | (() => Promise<PreparedMutation<NoInfer<Path>>>),
  tokenProvider: AuthTokenProvider,
  validate: (value: unknown) => value is GameplayResult<NoInfer<Path>>,
  timeoutMs = GAMEPLAY_API_TIMEOUT_MS,
  options: GameplayMutationOptions = {},
): Promise<GameplayResult<Path>> {
  const post = (body: GameplayBody<Path>) => ({
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(WAGER_WRITE_PATHS.has(path)
        ? { [WAGER_STORAGE_VERSION_HEADER]: WAGER_STORAGE_VERSION }
        : {}),
    },
    body: JSON.stringify(body),
  });
  const delivery =
    typeof input === "function"
      ? {
          prepare: async () => {
            const { body, ...live } = await input();
            return { ...live, createRequestInit: () => post(body) };
          },
        }
      : { createRequestInit: () => post(input) };
  return authenticatedJsonRequest({
    url: `${GAMEPLAY_API_ROOT}${path}`,
    // Chromium can reuse the move preflight while the API keeps responses no-store.
    cache: path === MATCH_MOVE_PATH ? "default" : "no-store",
    ...delivery,
    tokenProvider,
    validate,
    timeoutMs,
    maxResponseBytes:
      options.maxResponseBytes ?? GAMEPLAY_API_MAX_RESPONSE_BYTES,
    ...(options.signal ? { signal: options.signal } : {}),
    readJson: async (response, maxBytes) => {
      const value = await readBoundedJson(response, maxBytes);
      return options.decodeResponse ? options.decodeResponse(value) : value;
    },
    assertCurrentUser: () => tokenProvider.assertCurrentUser?.(),
    errors: gameplayErrorPolicy,
  });
}

export function readWagerFrozenViaApi(
  request: WagerFrozenReadRequest,
  tokenProvider: AuthTokenProvider,
  options: { signal?: AbortSignal } = {},
): Promise<WagerFrozenReadResponse> {
  if (!isWagerFrozenReadRequest(request)) {
    return Promise.reject(
      new GameplayApiError("invalid-argument", "invalid-player-uid"),
    );
  }
  return gameplayMutation(
    WAGER_FROZEN_READ_PATH,
    request,
    tokenProvider,
    (value): value is WagerFrozenReadResponse =>
      isWagerFrozenReadResponse(value) && value.playerUid === request.playerUid,
    GAMEPLAY_API_TIMEOUT_MS,
    { ...options, maxResponseBytes: 4 * 1024 },
  );
}

export async function readMatchSnapshotViaApi(
  request: ReadMatchSnapshotRequest,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<ReadMatchSnapshotResponse> {
  const timeoutMs = options.timeoutMs ?? GAMEPLAY_API_TIMEOUT_MS;
  if (
    !isReadMatchSnapshotRequest(request) ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0
  ) {
    throw new GameplayApiError("invalid-argument", "invalid-request");
  }
  if (options.signal?.aborted) {
    throw new GameplayApiError("aborted", "request-aborted");
  }
  const controller = new AbortController();
  let cancellationError: GameplayApiError | null = null;
  let rejectCancellation: (error: GameplayApiError) => void = () => {};
  const cancellation = new Promise<never>((_resolve, reject) => {
    rejectCancellation = reject;
  });
  const cancel = (caller: boolean) => {
    if (cancellationError) return;
    cancellationError = caller
      ? new GameplayApiError("aborted", "request-aborted")
      : new GameplayApiError("unavailable", "Gameplay request timed out.");
    controller.abort();
    rejectCancellation(cancellationError);
  };
  const handleCallerAbort = () => cancel(true);
  options.signal?.addEventListener("abort", handleCallerAbort, { once: true });
  const timeoutId = setTimeout(
    () => cancel(false),
    Math.min(timeoutMs, GAMEPLAY_API_TIMEOUT_MS),
  );
  const run = async (): Promise<ReadMatchSnapshotResponse> => {
    try {
      const url = new URL(
        `${GAMEPLAY_API_ROOT}${MATCH_SNAPSHOT_PATH}` satisfies ApiHttpUrl<"GET /matches/snapshot">,
      );
      url.searchParams.set(
        "playerId" satisfies keyof ApiQuery<"GET /matches/snapshot">,
        request.playerId,
      );
      url.searchParams.set(
        "matchId" satisfies keyof ApiQuery<"GET /matches/snapshot">,
        request.matchId,
      );
      const response = await fetchApplicationData(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        cache: "no-store",
        signal: controller.signal,
      });
      if (controller.signal.aborted) {
        cancelBody(response);
        throw cancellationError;
      }
      const payload = await readBoundedJson(
        response,
        GAMEPLAY_API_MAX_RESPONSE_BYTES,
        controller.signal,
      );
      if (cancellationError) throw cancellationError;
      if (!response.ok) throw responseError(payload, response.status);
      if (
        !isReadMatchSnapshotResponse(payload) ||
        payload.playerId !== request.playerId ||
        payload.matchId !== request.matchId
      ) {
        throw new GameplayApiError(
          "unavailable",
          "Gameplay service is unavailable.",
        );
      }
      return payload;
    } catch (error) {
      if (cancellationError) throw cancellationError;
      if (error instanceof GameplayApiError) throw error;
      throw new GameplayApiError(
        "unavailable",
        "Gameplay service is unavailable.",
      );
    }
  };
  try {
    return await Promise.race([run(), cancellation]);
  } finally {
    clearTimeout(timeoutId);
    options.signal?.removeEventListener("abort", handleCallerAbort);
  }
}

export async function readHistoricalMatchPairViaApi(
  request: ReadHistoricalMatchRequest,
): Promise<ReadHistoricalMatchResponse> {
  const controller = new AbortController();
  const timeoutId = setTimeout(
    () => controller.abort(),
    GAMEPLAY_API_TIMEOUT_MS,
  );
  try {
    const url = new URL(
      `${GAMEPLAY_API_ROOT}/matches/history` satisfies ApiHttpUrl<"GET /matches/history">,
    );
    url.searchParams.set(
      "inviteId" satisfies keyof ApiQuery<"GET /matches/history">,
      request.inviteId,
    );
    url.searchParams.set(
      "matchId" satisfies keyof ApiQuery<"GET /matches/history">,
      request.matchId,
    );
    const response = await fetchApplicationData(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: controller.signal,
    });
    const payload = await readBoundedJson(
      response,
      GAMEPLAY_API_MAX_RESPONSE_BYTES,
    );
    if (!response.ok) throw responseError(payload, response.status);
    if (!isReadHistoricalMatchResponse(payload)) {
      throw new GameplayApiError(
        "unavailable",
        "Gameplay service is unavailable.",
      );
    }
    return payload;
  } catch (error) {
    if (error instanceof GameplayApiError) throw error;
    throw new GameplayApiError(
      "unavailable",
      "Gameplay service is unavailable.",
    );
  } finally {
    clearTimeout(timeoutId);
  }
}

function waitForSessionRetry(delayMs: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    }, delayMs);
    function cancel() {
      clearTimeout(timer);
      reject(new GameplayApiError("aborted", "request-aborted"));
    }
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true });
  });
}

async function retryGameSessionMutation<const Path extends GameplayPath>(
  path: Path | `${Path}?${string}`,
  body: ApiPathRequest<"POST", NoInfer<Path>>,
  tokenProvider: AuthTokenProvider,
  validate: (value: unknown) => value is ApiPathResponse<"POST", NoInfer<Path>>,
  retryUnavailable: boolean,
  options: Pick<GameplayMutationOptions, "signal" | "maxResponseBytes"> = {},
): Promise<ApiPathResponse<"POST", Path>> {
  const deadlineAt = Date.now() + GAMEPLAY_API_TIMEOUT_MS;
  for (let attempt = 0; attempt < 3; attempt++) {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      throw new GameplayApiError("unavailable", "Gameplay request timed out.");
    }
    try {
      return await gameplayMutation(
        path,
        body,
        tokenProvider,
        validate,
        remainingMs,
        options,
      );
    } catch (error) {
      const busy =
        error instanceof GameplayApiError &&
        error.code === "aborted" &&
        (error.message === "invite-busy" ||
          error.message === "invite-lease-lost");
      const unavailable =
        retryUnavailable &&
        error instanceof GameplayApiError &&
        error.code === "unavailable";
      if ((!busy && !unavailable) || attempt === 2) {
        throw error;
      }
      const delayMs = 100 * (attempt + 1);
      if (Date.now() + delayMs >= deadlineAt) {
        throw new GameplayApiError(
          "unavailable",
          "Gameplay request timed out.",
        );
      }
      await waitForSessionRetry(delayMs, options.signal);
    }
  }
  throw new GameplayApiError("unavailable", "Gameplay service is unavailable.");
}

export function cancelAutomatchViaApi(
  tokenProvider: AuthTokenProvider,
): Promise<CancelAutomatchResponse> {
  return retryGameSessionMutation(
    "/automatch/cancel",
    {},
    tokenProvider,
    isCancelAutomatchResponse,
    false,
  );
}

export async function startAutomatchViaApi(
  request: StartAutomatchRequest,
  tokenProvider: AuthTokenProvider,
  operationId: string,
): Promise<StartAutomatchApiResponse> {
  if (!GAME_SESSION_OPERATION_ID_PATTERN.test(operationId)) {
    return Promise.reject(
      new GameplayApiError("invalid-argument", "invalid-request"),
    );
  }
  const response = await retryGameSessionMutation(
    `/automatch/start?operationId=${encodeURIComponent(operationId)}&bootstrap=1`,
    request,
    tokenProvider,
    (value): value is StartAutomatchApiResponse =>
      parseStartAutomatchApiResponse(value) !== null,
    false,
    { maxResponseBytes: AUTOMATCH_API_MAX_RESPONSE_BYTES },
  );
  const parsed = parseStartAutomatchApiResponse(response)!;
  if (
    parsed.ok &&
    parsed.mode === "matched" &&
    parsed.bootstrap &&
    parsed.bootstrap.viewer.automatchOperationId !== operationId
  ) {
    const { bootstrap: _bootstrap, ...legacy } = parsed;
    return legacy;
  }
  return parsed;
}

export function createInviteViaApi(
  request: CreateInviteRequest,
  tokenProvider: AuthTokenProvider,
): Promise<CreateInviteResponse> {
  return retryGameSessionMutation(
    "/invites/create",
    request,
    tokenProvider,
    isCreateInviteResponse,
    true,
  );
}

export function joinInviteViaApi(
  request: JoinInviteRequest,
  tokenProvider: AuthTokenProvider,
  options: { signal?: AbortSignal } = {},
): Promise<JoinInviteResponse> {
  return retryGameSessionMutation(
    "/invites/join",
    request,
    tokenProvider,
    isJoinInviteResponse,
    true,
    options,
  );
}

export function readInviteRoleViaApi(
  request: ResolveInviteRoleRequest,
  tokenProvider: AuthTokenProvider,
): Promise<ResolveInviteRoleResponse> {
  return retryGameSessionMutation(
    "/invites/role/read",
    request,
    tokenProvider,
    isResolveInviteRoleResponse,
    true,
  );
}

export function proposeRematchViaApi(
  request: ProposeRematchRequest,
  tokenProvider: AuthTokenProvider,
): Promise<ProposeRematchResponse> {
  return retryGameSessionMutation(
    "/rematches/propose",
    request,
    tokenProvider,
    isProposeRematchResponse,
    true,
  );
}

export function endRematchViaApi(
  request: EndRematchRequest,
  tokenProvider: AuthTokenProvider,
): Promise<EndRematchResponse> {
  return gameplayMutation(
    "/rematches/end",
    request,
    tokenProvider,
    isEndRematchResponse,
  );
}

export function ensureMatchViaApi(
  request: EnsureMatchRequest,
  tokenProvider: AuthTokenProvider,
  options: { signal?: AbortSignal } = {},
): Promise<EnsureMatchResponse> {
  return retryGameSessionMutation(
    "/matches/ensure",
    request,
    tokenProvider,
    isEnsureMatchResponse,
    true,
    options,
  );
}

export async function submitMoveViaApi(
  request: MoveDeliveryRequest,
  tokenProvider: AuthTokenProvider,
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    socket?: Pick<GameSocket, "submitMove"> | null;
  } = {},
): Promise<SubmitMoveResponse> {
  const timeoutMs = options.timeoutMs ?? GAMEPLAY_API_TIMEOUT_MS;
  if (
    !isSubmitMoveRequest(request) ||
    !request.previousStates?.[0] ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0
  ) {
    throw new GameplayApiError("invalid-argument", "invalid-move-request");
  }
  const body = { ...request };
  const validate = (value: unknown): value is SubmitMoveResponse =>
    isSubmitMoveResponse(value) &&
    value.inviteId === body.inviteId &&
    value.matchId === body.matchId &&
    value.actorUid === body.playerId &&
    (value.outcome !== "superseded" ||
      (value.flatMovesString !== body.flatMovesString &&
        isMoveHistoryPrefix(body.flatMovesString, value.flatMovesString)));

  const { fen: baseFen } = request.previousStates[0];
  const { socket } = options;
  return gameplayMutation(
    MATCH_MOVE_PATH,
    async () => {
      const command = await compactMove(body, baseFen);
      if (!socket) return { body: command };
      return {
        body: command,
        tryLive: async (signal, remainingMs) => {
          const reply = await socket.submitMove(command, signal, remainingMs);
          if (reply?.ok) return reply;
          if (
            !reply ||
            reply.error === "unauthenticated" ||
            reply.error === "unavailable"
          )
            return null;
          throw new GameplayApiError(reply.error, reply.message);
        },
      };
    },
    tokenProvider,
    validate,
    timeoutMs,
    options,
  );
}

export function surrenderMatchViaApi(
  request: SurrenderMatchRequest,
  tokenProvider: AuthTokenProvider,
): Promise<SurrenderMatchResponse> {
  if (!isSurrenderMatchRequest(request)) {
    return Promise.reject(
      new GameplayApiError("invalid-argument", "invalid-surrender-request"),
    );
  }
  const { inviteId, matchId, playerId } = request;
  return gameplayMutation(
    "/matches/surrender",
    { inviteId, matchId, playerId },
    tokenProvider,
    (value): value is SurrenderMatchResponse =>
      isSurrenderMatchResponse(value) &&
      value.inviteId === inviteId &&
      value.matchId === matchId &&
      value.actorUid === playerId,
  );
}

export function removeNavigationGameViaApi(
  request: RemoveNavigationGameRequest,
  tokenProvider: AuthTokenProvider,
): Promise<RemoveNavigationGameResponse> {
  return gameplayMutation(
    "/navigation/games/remove",
    request,
    tokenProvider,
    isRemoveNavigationGameResponse,
  );
}

export function readNavigationGamesViaApi(
  request: ReadNavigationGamesRequest,
  tokenProvider: AuthTokenProvider,
): Promise<ReadNavigationGamesResponse> {
  return gameplayMutation(
    "/navigation/games/read",
    request,
    tokenProvider,
    isReadNavigationGamesResponse,
  );
}

export function joinEventViaApi(
  request: JoinEventRequest,
  tokenProvider: AuthTokenProvider,
): Promise<JoinEventResponse> {
  return gameplayMutation(
    "/events/participants/join",
    request,
    tokenProvider,
    isJoinEventResponse,
  );
}

export function leaveEventViaApi(
  request: LeaveEventRequest,
  tokenProvider: AuthTokenProvider,
): Promise<LeaveEventResponse> {
  return gameplayMutation(
    "/events/participants/leave",
    request,
    tokenProvider,
    (value): value is LeaveEventResponse =>
      isLeaveEventResponse(value) && value.eventId === request.eventId,
  );
}

export type EventMutationResponse<T> = EventMutationWireResponse<T>;

async function eventMutation<const Path extends EventControlPath>(
  path: Path,
  request: ApiPathRequest<"POST", NoInfer<Path>>,
  tokenProvider: AuthTokenProvider,
  validate: (value: unknown) => value is ApiPathResponse<"POST", NoInfer<Path>>,
): Promise<ApiPathResponse<"POST", Path>> {
  return gameplayMutation(
    `${path}?eventSnapshot=v1`,
    request,
    tokenProvider,
    (value): value is ApiPathResponse<"POST", Path> => {
      if (!isRecord(value)) return false;
      const { eventSnapshot, ...response } = value;
      return (
        validate(response) &&
        (eventSnapshot === undefined ||
          (isEventSnapshotSeed(eventSnapshot) &&
            eventSnapshot.snapshot.eventId === response.eventId))
      );
    },
    GAMEPLAY_API_TIMEOUT_MS,
    {
      decodeResponse(value) {
        if (!isRecord(value)) return value;
        const { eventSnapshot, ...response } = value;
        return isEventSnapshotSeed(eventSnapshot) &&
          eventSnapshot.snapshot.eventId === response.eventId
          ? { ...response, eventSnapshot }
          : response;
      },
    },
  );
}

export function createEventViaApi(
  request: CreateEventRequest,
  tokenProvider: AuthTokenProvider,
): Promise<EventMutationResponse<CreateEventResponse>> {
  return eventMutation(
    "/events/create",
    request,
    tokenProvider,
    isCreateEventResponse,
  );
}

export function postponeEventStartViaApi(
  request: PostponeEventStartRequest,
  tokenProvider: AuthTokenProvider,
): Promise<EventMutationResponse<PostponeEventStartResponse>> {
  return eventMutation(
    "/events/start/postpone",
    request,
    tokenProvider,
    isPostponeEventStartResponse,
  );
}

export function disqualifyEventMatchWinnersViaApi(
  request: DisqualifyEventMatchWinnersRequest,
  tokenProvider: AuthTokenProvider,
): Promise<EventMutationResponse<DisqualifyEventMatchWinnersResponse>> {
  return eventMutation(
    "/events/matches/winners/disqualify",
    request,
    tokenProvider,
    isDisqualifyEventMatchWinnersResponse,
  );
}

export function syncEventStateViaApi(
  request: SyncEventStateRequest,
  tokenProvider: AuthTokenProvider,
): Promise<EventMutationResponse<SyncEventStateResponse>> {
  return eventMutation(
    "/events/state/sync",
    request,
    tokenProvider,
    isSyncEventStateResponse,
  );
}

export function removeEventParticipantViaApi(
  request: RemoveEventParticipantRequest,
  tokenProvider: AuthTokenProvider,
): Promise<RemoveEventParticipantResponse> {
  return gameplayMutation(
    "/events/participants/remove",
    request,
    tokenProvider,
    isRemoveEventParticipantResponse,
  );
}

export function toggleEventPrizeSelectionViaApi(
  request: ToggleEventPrizeSelectionRequest,
  tokenProvider: AuthTokenProvider,
): Promise<ToggleEventPrizeSelectionResponse> {
  return gameplayMutation(
    "/events/prize-selections/toggle",
    request,
    tokenProvider,
    isToggleEventPrizeSelectionResponse,
  );
}

export function startMatchTimerViaApi(
  request: StartMatchTimerRequest,
  tokenProvider: AuthTokenProvider,
): Promise<StartMatchTimerResponse> {
  return gameplayMutation(
    "/matches/timer/start",
    request,
    tokenProvider,
    isStartMatchTimerResponse,
  );
}

export function claimMatchVictoryByTimerViaApi(
  request: ClaimMatchVictoryByTimerRequest,
  tokenProvider: AuthTokenProvider,
): Promise<ClaimMatchVictoryByTimerResponse> {
  return gameplayMutation(
    "/matches/timer/claim",
    request,
    tokenProvider,
    isClaimMatchVictoryByTimerResponse,
  );
}

export function cancelWagerProposalViaApi(
  request: WagerProposalRemovalRequest,
  tokenProvider: AuthTokenProvider,
): Promise<WagerProposalRemovalResponse> {
  return gameplayMutation(
    "/wagers/proposals/cancel",
    request,
    tokenProvider,
    isWagerProposalRemovalResponse,
  );
}

export function declineWagerProposalViaApi(
  request: WagerProposalRemovalRequest,
  tokenProvider: AuthTokenProvider,
): Promise<WagerProposalRemovalResponse> {
  return gameplayMutation(
    "/wagers/proposals/decline",
    request,
    tokenProvider,
    isWagerProposalRemovalResponse,
  );
}

export function sendWagerProposalViaApi(
  request: WagerProposalSendRequest,
  tokenProvider: AuthTokenProvider,
): Promise<WagerProposalSendResponse> {
  return gameplayMutation(
    "/wagers/proposals/send",
    request,
    tokenProvider,
    isWagerProposalSendResponse,
  );
}

export function acceptWagerProposalViaApi(
  request: WagerProposalAcceptRequest,
  tokenProvider: AuthTokenProvider,
): Promise<WagerProposalAcceptResponse> {
  return gameplayMutation(
    "/wagers/proposals/accept",
    request,
    tokenProvider,
    isWagerProposalAcceptResponse,
  );
}

export function resolveWagerOutcomeViaApi(
  request: WagerOutcomeResolveRequest,
  tokenProvider: AuthTokenProvider,
): Promise<WagerOutcomeResolveResponse> {
  return gameplayMutation(
    "/wagers/outcomes/resolve",
    request,
    tokenProvider,
    isWagerOutcomeResolveResponse,
  );
}

export async function updateRatingsViaApi(
  request: RatingUpdateRequest,
  tokenProvider: AuthTokenProvider,
  options: RatingRetryOptions = {},
): Promise<RatingUpdateResponse> {
  const now = options.now || Date.now;
  const deadlineAt = now() + RATING_API_TIMEOUT_MS;
  let canRetryUnavailable = true;
  const mutate = () => {
    const remainingMs = deadlineAt - now();
    if (remainingMs <= 0) {
      throw new GameplayApiError("unavailable", "Gameplay request timed out.");
    }
    return gameplayMutation(
      "/ratings/update",
      request,
      tokenProvider,
      isRatingUpdateResponse,
      remainingMs,
    );
  };
  const mutateWithUnavailableRetry = async () => {
    try {
      return await mutate();
    } catch (error) {
      if (
        !canRetryUnavailable ||
        !(error instanceof GameplayApiError) ||
        error.code !== "unavailable" ||
        (options.shouldRetry && !options.shouldRetry()) ||
        deadlineAt - now() <= 0
      ) {
        throw error;
      }
      canRetryUnavailable = false;
      return mutate();
    }
  };
  const response = await mutateWithUnavailableRetry();
  if (response.ok && "skipped" in response) {
    const remainingMs = deadlineAt - now();
    if (remainingMs <= 0) {
      return response;
    }
    await (
      options.sleep ||
      ((milliseconds: number) =>
        new Promise<void>((resolve) => setTimeout(resolve, milliseconds)))
    )(Math.min(RATING_BUSY_RETRY_DELAY_MS, remainingMs));
    if (
      (options.shouldRetry && !options.shouldRetry()) ||
      deadlineAt - now() <= 0
    ) {
      return response;
    }
    return mutateWithUnavailableRetry();
  }
  return response;
}

export {
  GAMEPLAY_API_TIMEOUT_MS,
  RATING_API_TIMEOUT_MS,
  RATING_BUSY_RETRY_DELAY_MS,
};
