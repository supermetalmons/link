import {
  isMatchRatingsWireResponse,
  type RatingUpdateRequest,
  type ReadMatchRatingsResponse,
} from "@mons/shared/ratings";
import type { GameSocket } from "../connection/gameSocket";
import { parseInviteMatchIndex } from "@mons/shared/rematches";
import type { MoveDeliveryRequest } from "../connection/moveDelivery";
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
  MAX_MATCH_SCORE_BATCH,
  MATCH_SNAPSHOT_PATH,
  MATCH_MOVE_PATH,
  isCreateInviteResponse,
  isEndRematchResponse,
  isEnsureMatchResponse,
  isReadHistoricalMatchResponse,
  isReadHistoricalMatchRequest,
  isReadMatchScoresResponse,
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
  type TargetedEndRematchRequest,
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
  isWagerProposalAcceptResponse,
  isWagerProposalRemovalResponse,
  isWagerProposalSendResponse,
  type WagerProposalAcceptRequest,
  type WagerProposalAcceptResponse,
  type WagerProposalRemovalRequest,
  type WagerProposalRemovalResponse,
  type WagerProposalSendRequest,
  type WagerProposalSendResponse,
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
import {
  authenticatedJsonRequest,
  type AuthTokenProvider,
  type JsonDelivery,
} from "./apiTransport";
import {
  GAMEPLAY_API_ROOT,
  GAMEPLAY_API_TIMEOUT_MS,
  GameplayApiError,
  gameplayErrorPolicy,
  readPublicGameplay,
  isRecord,
  readGameplayJson,
} from "./gameplayTransport";
type ReadHistoricalMatchResponse = ApiResponse<"GET /matches/history">;
type ReadHistoricalMatchRequest = ApiQuery<"GET /matches/history">;
type ReadMatchSnapshotResponse = ApiResponse<"GET /matches/snapshot">;
type ReadMatchSnapshotRequest = ApiQuery<"GET /matches/snapshot">;

export { GameplayApiError, GAMEPLAY_API_TIMEOUT_MS } from "./gameplayTransport";
export type {
  ConditionalRead,
  ConditionalReadOptions,
} from "./gameplayTransport";
export { readEventSnapshotViaApi } from "./eventReadApi";
export { readProfileEventPrizesViaApi } from "./profileEventPrizesApi";

const GAMEPLAY_API_MAX_RESPONSE_BYTES = MAX_GAME_SESSION_RESPONSE_BYTES;
const WAGER_WRITE_PATHS = new Set([
  "/wagers/proposals/send",
  "/wagers/proposals/accept",
  "/wagers/proposals/cancel",
  "/wagers/proposals/decline",
]);

type GameplayMutationPath =
  GameplayPath | EventParticipationPath | EventControlPath;
export type MatchCommandOptions = {
  assertCanSend?: () => void;
};
type GameplayMutationOptions = MatchCommandOptions & {
  fetcher?: typeof fetch;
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
  const post = (body: GameplayBody<Path>) => {
    options.assertCanSend?.();
    return {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(WAGER_WRITE_PATHS.has(path)
          ? { [WAGER_STORAGE_VERSION_HEADER]: WAGER_STORAGE_VERSION }
          : {}),
      },
      body: JSON.stringify(body),
    };
  };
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
    ...(options.fetcher && { fetcher: options.fetcher }),
    ...(options.signal ? { signal: options.signal } : {}),
    readJson: async (response, maxBytes) => {
      const value = await readGameplayJson(response, maxBytes);
      return options.decodeResponse ? options.decodeResponse(value) : value;
    },
    assertCurrentUser: () => tokenProvider.assertCurrentUser?.(),
    errors: gameplayErrorPolicy,
  });
}

export function readMatchRatingsViaApi(
  request: RatingUpdateRequest,
  tokenProvider: AuthTokenProvider,
): Promise<ReadMatchRatingsResponse> {
  return gameplayMutation(
    "/ratings/read",
    request,
    tokenProvider,
    (value) => isMatchRatingsWireResponse(value, request),
    GAMEPLAY_API_TIMEOUT_MS,
    { maxResponseBytes: 8 * 1024 },
  );
}

export function readWagerFrozenViaApi(
  request: WagerFrozenReadRequest,
  tokenProvider: AuthTokenProvider,
  options: { signal?: AbortSignal; inventory?: boolean } = {},
): Promise<WagerFrozenReadResponse> {
  if (!isWagerFrozenReadRequest(request)) {
    return Promise.reject(
      new GameplayApiError("invalid-argument", "invalid-player-uid"),
    );
  }
  return gameplayMutation(
    options.inventory
      ? `${WAGER_FROZEN_READ_PATH}?inventory=1`
      : WAGER_FROZEN_READ_PATH,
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
  return readPublicGameplay(
    () => {
      const url = new URL(
        `${GAMEPLAY_API_ROOT}${MATCH_SNAPSHOT_PATH}` satisfies ApiHttpUrl<"GET /matches/snapshot">,
      );
      url.searchParams.set(
        "playerId" satisfies keyof ReadMatchSnapshotRequest,
        request.playerId,
      );
      url.searchParams.set(
        "matchId" satisfies keyof ReadMatchSnapshotRequest,
        request.matchId,
      );
      return url;
    },
    GAMEPLAY_API_MAX_RESPONSE_BYTES,
    (payload): payload is ReadMatchSnapshotResponse =>
      isReadMatchSnapshotResponse(payload) &&
      payload.playerId === request.playerId &&
      payload.matchId === request.matchId,
    {
      signal: options.signal,
      timeoutMs: Math.min(timeoutMs, GAMEPLAY_API_TIMEOUT_MS),
    },
  );
}

export async function readHistoricalMatchPairViaApi(
  request: ReadHistoricalMatchRequest,
): Promise<ReadHistoricalMatchResponse> {
  return readPublicGameplay(
    () => {
      const url = new URL(
        `${GAMEPLAY_API_ROOT}/matches/history` satisfies ApiHttpUrl<"GET /matches/history">,
      );
      url.searchParams.set(
        "inviteId" satisfies keyof ReadHistoricalMatchRequest,
        request.inviteId,
      );
      url.searchParams.set(
        "matchId" satisfies keyof ReadHistoricalMatchRequest,
        request.matchId,
      );
      return url;
    },
    GAMEPLAY_API_MAX_RESPONSE_BYTES,
    (value): value is ReadHistoricalMatchResponse =>
      isReadHistoricalMatchResponse(value) &&
      (!value.pair || value.pair.matchId === request.matchId),
  );
}

export async function readMatchScoresViaApi(
  inviteId: string,
  matchIds: readonly string[],
): Promise<ApiResponse<"GET /matches/scores">> {
  const requested = new Set(matchIds);
  if (
    !requested.size ||
    requested.size > MAX_MATCH_SCORE_BATCH ||
    requested.size !== matchIds.length ||
    matchIds.some(
      (matchId) => !isReadHistoricalMatchRequest({ inviteId, matchId }),
    )
  )
    throw new GameplayApiError("invalid-argument", "invalid-request");
  const query: ApiQuery<"GET /matches/scores"> = {
    inviteId,
    indices: matchIds
      .map((id) => parseInviteMatchIndex(inviteId, id))
      .join(","),
  };
  return readPublicGameplay(
    () => {
      const url = new URL(
        `${GAMEPLAY_API_ROOT}/matches/scores` satisfies ApiHttpUrl<"GET /matches/scores">,
      );
      url.search = new URLSearchParams(query).toString();
      return url;
    },
    GAMEPLAY_API_MAX_RESPONSE_BYTES,
    (value): value is ApiResponse<"GET /matches/scores"> =>
      isReadMatchScoresResponse(value) &&
      value.scores.every(({ matchId }) => requested.has(matchId)),
  );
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
  options: Omit<GameplayMutationOptions, "decodeResponse"> = {},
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
  options: MatchCommandOptions & {
    assertTarget?: (mayHaveCommitted: boolean) => void;
  } = {},
): Promise<ProposeRematchResponse> {
  const proposal = { ...request };
  let mayHaveCommitted = false;
  return retryGameSessionMutation(
    "/rematches/propose",
    proposal,
    tokenProvider,
    isProposeRematchResponse,
    true,
    {
      assertCanSend() {
        options.assertCanSend?.();
        options.assertTarget?.(!!proposal.matchId && mayHaveCommitted);
      },
      async fetcher(input, init) {
        try {
          const response = await fetch(input, init);
          if (response.ok || response.status >= 500) mayHaveCommitted = true;
          return response;
        } catch (error) {
          mayHaveCommitted = true;
          throw error;
        }
      },
    },
  );
}

export function endRematchViaApi(
  request: TargetedEndRematchRequest,
  tokenProvider: AuthTokenProvider,
  options: MatchCommandOptions = {},
): Promise<EndRematchResponse> {
  return gameplayMutation(
    "/rematches/end",
    request,
    tokenProvider,
    isEndRematchResponse,
    GAMEPLAY_API_TIMEOUT_MS,
    options,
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
  options: MatchCommandOptions = {},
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
    GAMEPLAY_API_TIMEOUT_MS,
    options,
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
  options: MatchCommandOptions = {},
): Promise<StartMatchTimerResponse> {
  return gameplayMutation(
    "/matches/timer/start",
    request,
    tokenProvider,
    isStartMatchTimerResponse,
    GAMEPLAY_API_TIMEOUT_MS,
    options,
  );
}

export function claimMatchVictoryByTimerViaApi(
  request: ClaimMatchVictoryByTimerRequest,
  tokenProvider: AuthTokenProvider,
  options: MatchCommandOptions = {},
): Promise<ClaimMatchVictoryByTimerResponse> {
  return gameplayMutation(
    "/matches/timer/claim",
    request,
    tokenProvider,
    isClaimMatchVictoryByTimerResponse,
    GAMEPLAY_API_TIMEOUT_MS,
    options,
  );
}

export function cancelWagerProposalViaApi(
  request: WagerProposalRemovalRequest,
  tokenProvider: AuthTokenProvider,
  options: MatchCommandOptions = {},
): Promise<WagerProposalRemovalResponse> {
  return gameplayMutation(
    "/wagers/proposals/cancel",
    request,
    tokenProvider,
    isWagerProposalRemovalResponse,
    GAMEPLAY_API_TIMEOUT_MS,
    options,
  );
}

export function declineWagerProposalViaApi(
  request: WagerProposalRemovalRequest,
  tokenProvider: AuthTokenProvider,
  options: MatchCommandOptions = {},
): Promise<WagerProposalRemovalResponse> {
  return gameplayMutation(
    "/wagers/proposals/decline",
    request,
    tokenProvider,
    isWagerProposalRemovalResponse,
    GAMEPLAY_API_TIMEOUT_MS,
    options,
  );
}

export function sendWagerProposalViaApi(
  request: WagerProposalSendRequest,
  tokenProvider: AuthTokenProvider,
  options: MatchCommandOptions = {},
): Promise<WagerProposalSendResponse> {
  return gameplayMutation(
    "/wagers/proposals/send",
    request,
    tokenProvider,
    isWagerProposalSendResponse,
    GAMEPLAY_API_TIMEOUT_MS,
    options,
  );
}

export function acceptWagerProposalViaApi(
  request: WagerProposalAcceptRequest,
  tokenProvider: AuthTokenProvider,
  options: MatchCommandOptions = {},
): Promise<WagerProposalAcceptResponse> {
  return gameplayMutation(
    "/wagers/proposals/accept",
    request,
    tokenProvider,
    isWagerProposalAcceptResponse,
    GAMEPLAY_API_TIMEOUT_MS,
    options,
  );
}
