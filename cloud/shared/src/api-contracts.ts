import * as Auth from "./auth.ts";
import {
  APPLICATION_RELEASE_PATH,
  type ApplicationReleaseStatus,
} from "./data-contract.ts";
import type { ApiErrorDetails } from "./api-errors.ts";
import * as EventPrizes from "./event-prizes.ts";
import * as Events from "./events.ts";
import type * as Bootstrap from "./game-bootstrap.ts";
import * as Sessions from "./game-sessions.ts";
import type { GameSocketMessage } from "./game-socket.ts";
import type * as Metadata from "./invite-metadata.ts";
import type * as WagersRead from "./invite-wagers.ts";
import * as Presentation from "./match-presentation.ts";
import type * as Sync from "./match-sync.ts";
import type * as Mining from "./mining.ts";
import * as Navigation from "./navigation.ts";
import type * as Nfts from "./nfts.ts";
import * as Profiles from "./profiles.ts";
import * as Ratings from "./ratings.ts";
import type * as Reactions from "./reactions.ts";
import * as SessionAuth from "./session-auth.ts";
import type * as SessionBootstrap from "./session-bootstrap.ts";
import * as Timers from "./timers.ts";
import * as Usernames from "./usernames.ts";
import * as Wagers from "./wagers.ts";
import type * as XRedirect from "./x-redirect.ts";
export type ApiShortError = { ok: false; error: string };
export type ApiAuthError = ApiShortError & {
  message: string;
  details?: ApiErrorDetails;
};
export type ApiJson<Body, Status extends number = 200> = {
  kind: "json";
  status: Status;
  body: Body;
};
export type ApiEmpty<Status extends number> = { kind: "empty"; status: Status };
export type ApiText<Status extends number> = {
  kind: "text";
  status: Status;
  body: string;
};
export type ApiUpgrade<Message> = {
  kind: "websocket";
  status: 101;
  message: Message;
};
export type ApiConditional<Body> = ApiJson<Body> | ApiEmpty<304>;
export type ApiSocket<Message> =
  ApiUpgrade<Message> | ApiText<400 | 401 | 403 | 404 | 409 | 429 | 503>;
export type ApiFailure = ApiJson<
  ApiShortError | ApiAuthError,
  | 400
  | 401
  | 403
  | 404
  | 405
  | 409
  | 412
  | 413
  | 426
  | 429
  | 500
  | 502
  | 503
  | 504
>;
export type SessionTokenWireResponse = SessionAuth.SessionTokenResponse & {
  identityBootstrap?: SessionBootstrap.SessionIdentityBootstrap;
  gameBootstrap?: SessionBootstrap.SessionBootstrap;
  eventBootstrap?: SessionBootstrap.SessionEventBootstrap;
};
export type SessionBootstrapQuery = {
  bootstrapInviteId?: string;
  bootstrapSelection?: "current" | "approved";
  bootstrapEventId?: string;
  bootstrapIdentity?: "1";
};
export type EventMutationWireResponse<Body> = Body & {
  eventSnapshot?: Events.EventSnapshotSeed;
};
export type EventPrizeWithdrawalWireRequest = Omit<
  EventPrizes.EventPrizeWithdrawalRequest,
  "eventId"
> & { eventId: string };
export type TelegramRecoveryAction =
  "abandon" | "confirm-send-absent" | "confirm-send-applied";
export type TelegramSendCommand = {
  destination: string;
  generation: string;
  instanceKey: string;
  kind: "send";
  messageKey: string;
  parseMode?: "HTML" | null;
  silent?: boolean;
  sourceRevision: string | number;
  text: string;
};
export type TelegramRecoveryCommand = {
  messageKey: string;
} & (
  | { kind: "recovery-preview"; requestId?: never }
  | { kind: "recovery-request"; requestId: string }
) &
  (
    | { action: "confirm-send-applied"; messageId: number }
    | { action: "confirm-send-absent" | "abandon"; messageId?: never }
  );
export type TelegramRecoveryStatusCommand = {
  kind: "recovery-status";
  messageKey: string;
  requestId: string;
};
export type TelegramReminderRefreshCommand = {
  kind: "event-reminder-refresh";
  eventId: string;
};
export type TelegramCommandRequest =
  | TelegramSendCommand
  | TelegramRecoveryCommand
  | TelegramRecoveryStatusCommand
  | TelegramReminderRefreshCommand;
export type TelegramCommandAcceptedResponse =
  | { ok: true; messageKey: string; revision: string }
  | {
      ok: true;
      messageKey: string;
      requestId: string;
      action: TelegramRecoveryAction;
    }
  | {
      ok: true;
      eventId: string;
      status: "queued";
      messageKey?: string;
      requestId?: string;
      reason?: string;
    };
export type TelegramCommandReadResponse =
  | {
      ok: true;
      dryRun: true;
      messageKey: string;
      action: TelegramRecoveryAction;
      messageId?: number;
      pendingRequestId?: string;
    }
  | {
      ok: true;
      messageKey: string;
      requestId: string;
      status: string;
      action?: string;
      deliveryStatus: string | null;
      code?: string;
    };
export type TelegramCommandResponse =
  TelegramCommandAcceptedResponse | TelegramCommandReadResponse;
type Endpoint<
  Request,
  Response,
  Transport = ApiJson<Response>,
  Query = undefined,
  Failure = ApiFailure,
> = {
  request: Request;
  response: Response;
  transport: Transport | Failure;
  query: Query;
};
type ParameterNames<Path extends string> =
  Path extends `${string}:${infer Name}/${infer Rest}`
    ? Name | ParameterNames<Rest>
    : Path extends `${string}:${infer Name}`
      ? Name
      : never;
type ParametersFor<Key extends string> = [ParameterNames<Key>] extends [never]
  ? undefined
  : Record<ParameterNames<Key>, string>;

type Admission = "read" | "operation" | "move" | "release";
type Validation<Request, Transport> = [Request] extends [undefined]
  ? [Extract<Transport, { kind: "websocket" }>] extends [never]
    ? "none"
    : "socket"
  : "handler" | ((value: unknown) => value is Request);

function endpoint<
  Request,
  Response,
  Transport = ApiJson<Response>,
  Query = undefined,
  Failure = ApiFailure,
>() {
  return function defineEndpoint<
    const Group extends string,
    const Access extends Admission,
    const Validate extends Validation<Request, Transport>,
  >(
    group: Group,
    admission: Access,
    validate: Validate,
  ): {
    readonly group: Group;
    readonly admission: Access;
    readonly validate: Validate;
    readonly contract?: Endpoint<Request, Response, Transport, Query, Failure>;
  } {
    return { group, admission, validate };
  };
}

function isEmptyCommand(
  value: unknown,
): value is Navigation.CancelAutomatchRequest {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === 0
  );
}

function isCanonicalIdRequest(
  value: unknown,
): value is
  Profiles.ResolveProfileIdRequest | Profiles.ResolveProfileIdsRequest {
  return (
    Profiles.isResolveProfileIdRequest(value) ||
    Profiles.isResolveProfileIdsRequest(value)
  );
}

export const apiEndpoints = {
  [`GET ${APPLICATION_RELEASE_PATH}`]: endpoint<
    undefined,
    ApplicationReleaseStatus
  >()("release", "release", "none"),
  [`GET ${Sessions.MATCH_SNAPSHOT_PATH}`]: endpoint<
    undefined,
    Sessions.ReadMatchSnapshotResponse,
    ApiJson<Sessions.ReadMatchSnapshotResponse>,
    Sessions.ReadMatchSnapshotRequest
  >()("snapshot", "operation", "none"),
  "GET /matches/history": endpoint<
    undefined,
    Sessions.ReadHistoricalMatchResponse,
    ApiJson<Sessions.ReadHistoricalMatchResponse>,
    Sessions.ReadHistoricalMatchRequest
  >()("history", "read", "none"),
  "GET /matches/scores": endpoint<
    undefined,
    Sessions.ReadMatchScoresResponse,
    ApiJson<Sessions.ReadMatchScoresResponse>,
    Sessions.ReadMatchScoresRequest
  >()("history", "read", "none"),
  "POST /internal/telegram/command": endpoint<
    TelegramCommandRequest,
    TelegramCommandResponse,
    | ApiJson<TelegramCommandReadResponse, 200>
    | ApiJson<TelegramCommandAcceptedResponse, 202>
  >()("telegram", "operation", "handler"),
  [`POST ${SessionAuth.SESSION_ANONYMOUS_PATH}`]: endpoint<
    SessionAuth.SessionCreateRequest,
    SessionTokenWireResponse,
    ApiJson<SessionTokenWireResponse>,
    SessionBootstrapQuery
  >()("session", "operation", SessionAuth.isSessionCreateRequest),
  [`POST ${SessionAuth.SESSION_REFRESH_PATH}`]: endpoint<
    undefined,
    SessionTokenWireResponse,
    ApiJson<SessionTokenWireResponse>,
    SessionBootstrapQuery
  >()("session", "operation", "none"),
  [`POST ${SessionAuth.SESSION_LOGOUT_PATH}`]: endpoint<
    undefined,
    never,
    ApiEmpty<204>
  >()("session", "operation", "none"),
  "GET /invites/:inviteId/bootstrap": endpoint<
    undefined,
    Bootstrap.ReadGameBootstrapResponse,
    ApiJson<Bootstrap.ReadGameBootstrapResponse>,
    { selection?: "current" | "approved" }
  >()("gameBootstrap", "operation", "none"),
  "GET /invites/:inviteId/matches/:matchId/snapshot": endpoint<
    undefined,
    Sync.ReadMatchSyncResponse<Sync.MatchWireSnapshot>,
    ApiJson<Sync.ReadMatchSyncResponse<Sync.MatchWireSnapshot>>,
    { checkResult?: "1" }
  >()("matchSync", "operation", "none"),
  "GET /invites/:inviteId/matches/:matchId/socket": endpoint<
    undefined,
    never,
    ApiSocket<Sync.MatchSyncUpdate>
  >()("matchSync", "operation", "socket"),
  "GET /invites/:inviteId/matches/:matchId/live": endpoint<
    undefined,
    never,
    ApiSocket<GameSocketMessage | Sessions.SocketMoveReply>
  >()("gameSocket", "operation", "socket"),
  "GET /invites/:inviteId/wagers": endpoint<
    undefined,
    WagersRead.ReadInviteWagersResponse
  >()("wagers", "operation", "none"),
  "GET /invites/:inviteId/wagers/socket": endpoint<
    undefined,
    never,
    ApiSocket<WagersRead.InviteWagersMessage>
  >()("wagers", "operation", "socket"),
  "GET /invites/:inviteId/metadata": endpoint<
    undefined,
    Metadata.ReadInviteMetadataResponse
  >()("metadata", "operation", "none"),
  "GET /invites/:inviteId/metadata/socket": endpoint<
    undefined,
    never,
    ApiSocket<Metadata.InviteMetadataMessage>
  >()("metadata", "operation", "socket"),
  "GET /invites/:inviteId/matches/:matchId/presentation": endpoint<
    undefined,
    Presentation.ReadMatchPresentationResponse
  >()("presentation", "operation", "none"),
  "POST /invites/:inviteId/matches/:matchId/presentation": endpoint<
    Presentation.UpdateMatchPresentationRequest,
    Presentation.UpdateMatchPresentationResponse,
    | ApiJson<Presentation.UpdateMatchPresentationResponse>
    | ApiJson<Presentation.MatchPresentationConflictResponse, 409>
  >()(
    "presentation",
    "operation",
    Presentation.isUpdateMatchPresentationRequest,
  ),
  "POST /invites/:inviteId/reactions": endpoint<
    Reactions.InviteReaction,
    Reactions.SendInviteReactionResponse
  >()("reactions", "operation", "handler"),
  "GET /invites/:inviteId/reactions/socket": endpoint<
    undefined,
    never,
    ApiSocket<Reactions.InviteRoomMessage>,
    { matchId: string }
  >()("reactions", "operation", "socket"),
  "GET /events/snapshot": endpoint<
    undefined,
    Events.EventSnapshotResponse,
    ApiConditional<Events.EventSnapshotResponse>,
    { eventId: string }
  >()("eventRead", "read", "none"),
  "GET /events/:eventId/socket": endpoint<
    undefined,
    never,
    ApiSocket<Events.EventUpdateMessage>
  >()("eventUpdates", "operation", "socket"),
  "GET /events/prizes": endpoint<
    undefined,
    EventPrizes.ProfileEventPrizesPageResponse,
    ApiConditional<EventPrizes.ProfileEventPrizesPageResponse>,
    { cursor?: string }
  >()("eventRead", "read", "none"),
  "GET /auth/x/callback": endpoint<
    undefined,
    never,
    ApiEmpty<302> | ApiText<400 | 405 | 503>,
    { state?: string; code?: string; error?: string },
    never
  >()("xCallback", "operation", "none"),
  "GET /auth/identity": endpoint<
    undefined,
    Profiles.ProfileLookupWireResponse
  >()("auth", "read", "none"),
  "POST /auth/intents": endpoint<
    Auth.AuthIntentRequest,
    Auth.AuthIntentResponse
  >()("auth", "operation", "handler"),
  "POST /auth/methods/apple/verify": endpoint<
    Auth.AppleAuthVerificationRequest,
    Auth.AuthVerificationResponse
  >()("auth", "operation", Auth.isAppleAuthVerificationRequest),
  "POST /auth/methods/eth/verify": endpoint<
    Auth.EthereumAuthVerificationRequest,
    Auth.AuthVerificationResponse
  >()("auth", "operation", Auth.isEthereumAuthVerificationRequest),
  "GET /auth/methods": endpoint<undefined, Auth.LinkedAuthMethodsResponse>()(
    "auth",
    "read",
    "none",
  ),
  "POST /auth/methods/sol/verify": endpoint<
    Auth.SolanaAuthVerificationRequest,
    Auth.AuthVerificationResponse
  >()("auth", "operation", Auth.isSolanaAuthVerificationRequest),
  "POST /auth/methods/unlink": endpoint<
    Auth.AuthMethodUnlinkRequest,
    Auth.LinkedAuthMethodsResponse
  >()("auth", "operation", Auth.isAuthMethodUnlinkRequest),
  "POST /auth/profile/sync": endpoint<
    Record<string, never>,
    Auth.LinkedAuthMethodsResponse
  >()("auth", "operation", "handler"),
  "POST /auth/x/flows": endpoint<
    XRedirect.XRedirectStartRequest,
    XRedirect.XRedirectStartResponse
  >()("auth", "operation", "handler"),
  "POST /auth/x/flows/complete": endpoint<
    Auth.XAuthCompletionRequest,
    Auth.AuthVerificationResponse
  >()("auth", "operation", Auth.isXAuthCompletionRequest),
  "POST /automatch/cancel": endpoint<
    Navigation.CancelAutomatchRequest,
    Navigation.CancelAutomatchResponse
  >()("gameplay", "operation", isEmptyCommand),
  "POST /automatch/start": endpoint<
    Navigation.StartAutomatchRequest,
    Navigation.StartAutomatchApiResponse,
    ApiJson<Navigation.StartAutomatchApiResponse>,
    { operationId: string; bootstrap?: "1" }
  >()("gameplay", "operation", Navigation.isStartAutomatchRequest),
  "POST /invites/create": endpoint<
    Sessions.CreateInviteRequest,
    Sessions.CreateInviteResponse
  >()("gameplay", "operation", Sessions.isCreateInviteRequest),
  "POST /invites/join": endpoint<
    Sessions.JoinInviteRequest,
    Sessions.JoinInviteResponse
  >()("gameplay", "operation", Sessions.isJoinInviteRequest),
  "POST /invites/role/read": endpoint<
    Sessions.ResolveInviteRoleRequest,
    Sessions.ResolveInviteRoleResponse
  >()("gameplay", "read", Sessions.isResolveInviteRoleRequest),
  "POST /matches/ensure": endpoint<
    Sessions.EnsureMatchRequest,
    Sessions.EnsureMatchResponse
  >()("gameplay", "operation", Sessions.isEnsureMatchRequest),
  "POST /rematches/propose": endpoint<
    Sessions.ProposeRematchRequest,
    Sessions.ProposeRematchResponse
  >()("gameplay", "operation", Sessions.isProposeRematchRequest),
  "POST /rematches/end": endpoint<
    Sessions.EndRematchRequest,
    Sessions.EndRematchResponse
  >()("gameplay", "operation", Sessions.isEndRematchRequest),
  [`POST ${Sessions.MATCH_MOVE_PATH}`]: endpoint<
    Sessions.MoveInput,
    Sessions.SubmitMoveResponse
  >()("gameplay", "move", Sessions.isMoveInput),
  "POST /matches/surrender": endpoint<
    Sessions.SurrenderMatchRequest,
    Sessions.SurrenderMatchResponse
  >()("gameplay", "operation", Sessions.isSurrenderMatchRequest),
  "POST /matches/timer/start": endpoint<
    Timers.StartMatchTimerRequest,
    Timers.StartMatchTimerResponse
  >()("gameplay", "operation", Timers.isStartMatchTimerRequest),
  "POST /matches/timer/claim": endpoint<
    Timers.ClaimMatchVictoryByTimerRequest,
    Timers.ClaimMatchVictoryByTimerResponse
  >()("gameplay", "operation", Timers.isClaimMatchVictoryByTimerRequest),
  "POST /navigation/games/read": endpoint<
    Navigation.ReadNavigationGamesRequest,
    Navigation.ReadNavigationGamesResponse
  >()("gameplay", "read", Navigation.isReadNavigationGamesRequest),
  "POST /navigation/games/remove": endpoint<
    Navigation.RemoveNavigationGameRequest,
    Navigation.RemoveNavigationGameResponse
  >()("gameplay", "operation", Navigation.isRemoveNavigationGameRequest),
  "POST /ratings/read": endpoint<
    Ratings.RatingUpdateRequest,
    Ratings.MatchRatingsWireResponse
  >()("gameplay", "read", Ratings.isRatingUpdateRequest),
  "POST /ratings/update": endpoint<
    Ratings.RatingUpdateRequest,
    Ratings.RatingUpdateResponse
  >()("gameplay", "operation", Ratings.isRatingUpdateRequest),
  [`POST ${Wagers.WAGER_FROZEN_READ_PATH}`]: endpoint<
    Wagers.WagerFrozenReadRequest,
    Wagers.WagerFrozenReadResponse
  >()("gameplay", "read", Wagers.isWagerFrozenReadRequest),
  "POST /wagers/proposals/send": endpoint<
    Wagers.WagerProposalSendRequest,
    Wagers.WagerProposalSendResponse
  >()("gameplay", "operation", Wagers.isWagerProposalSendRequest),
  "POST /wagers/proposals/accept": endpoint<
    Wagers.WagerProposalAcceptRequest,
    Wagers.WagerProposalAcceptResponse
  >()("gameplay", "operation", Wagers.isWagerProposalAcceptRequest),
  "POST /wagers/proposals/cancel": endpoint<
    Wagers.WagerProposalRemovalRequest,
    Wagers.WagerProposalRemovalResponse
  >()("gameplay", "operation", Wagers.isWagerProposalRemovalRequest),
  "POST /wagers/proposals/decline": endpoint<
    Wagers.WagerProposalRemovalRequest,
    Wagers.WagerProposalRemovalResponse
  >()("gameplay", "operation", Wagers.isWagerProposalRemovalRequest),
  "POST /wagers/outcomes/resolve": endpoint<
    Wagers.WagerOutcomeResolveRequest,
    Wagers.WagerOutcomeResolveResponse
  >()("gameplay", "operation", Wagers.isWagerOutcomeResolveRequest),
  "POST /leaderboards/read": endpoint<
    Profiles.LeaderboardReadRequest,
    Profiles.LeaderboardReadResponse
  >()("profile", "read", Profiles.isLeaderboardReadRequest),
  "POST /profiles/custom": endpoint<
    Profiles.ProfileCustomizationUpdateRequest,
    Profiles.ProfileCustomizationUpdateResponse
  >()("profile", "operation", Profiles.isProfileCustomizationUpdateRequest),
  "POST /profiles/lookup": endpoint<
    Profiles.ProfileLookupRequest,
    Profiles.ProfileLookupWireResponse
  >()("profile", "read", Profiles.isProfileLookupRequest),
  "POST /profiles/canonical-id": endpoint<
    Profiles.ResolveProfileIdRequest | Profiles.ResolveProfileIdsRequest,
    Profiles.ResolveProfileIdResponse | Profiles.ResolveProfileIdsResponse
  >()("profile", "read", isCanonicalIdRequest),
  "POST /profiles/username": endpoint<
    Usernames.UsernameEditRequest,
    Usernames.UsernameEditResponse
  >()("profile", "operation", Usernames.isUsernameEditRequest),
  "POST /events/create": endpoint<
    Events.CreateEventRequest,
    EventMutationWireResponse<Events.CreateEventResponse>,
    ApiJson<EventMutationWireResponse<Events.CreateEventResponse>>,
    { eventSnapshot?: "v1" }
  >()("eventControl", "operation", Events.isCreateEventRequest),
  "POST /events/matches/winners/disqualify": endpoint<
    Events.DisqualifyEventMatchWinnersRequest,
    EventMutationWireResponse<Events.DisqualifyEventMatchWinnersResponse>,
    ApiJson<
      EventMutationWireResponse<Events.DisqualifyEventMatchWinnersResponse>
    >,
    { eventSnapshot?: "v1" }
  >()("eventControl", "operation", Events.isDisqualifyEventMatchWinnersRequest),
  "POST /events/participants/join": endpoint<
    Events.JoinEventRequest,
    Events.JoinEventResponse
  >()("eventParticipation", "operation", Events.isJoinEventRequest),
  "POST /events/participants/leave": endpoint<
    Events.LeaveEventRequest,
    Events.LeaveEventResponse
  >()("eventParticipation", "operation", Events.isLeaveEventRequest),
  "POST /events/participants/remove": endpoint<
    Events.RemoveEventParticipantRequest,
    Events.RemoveEventParticipantResponse
  >()(
    "eventParticipation",
    "operation",
    Events.isRemoveEventParticipantRequest,
  ),
  "POST /events/prize-selections/toggle": endpoint<
    EventPrizes.ToggleEventPrizeSelectionRequest,
    EventPrizes.ToggleEventPrizeSelectionResponse
  >()(
    "eventParticipation",
    "operation",
    EventPrizes.isToggleEventPrizeSelectionRequest,
  ),
  "POST /events/start/postpone": endpoint<
    Events.PostponeEventStartRequest,
    EventMutationWireResponse<Events.PostponeEventStartResponse>,
    ApiJson<EventMutationWireResponse<Events.PostponeEventStartResponse>>,
    { eventSnapshot?: "v1" }
  >()("eventControl", "operation", Events.isPostponeEventStartRequest),
  "POST /events/state/sync": endpoint<
    Events.SyncEventStateRequest,
    EventMutationWireResponse<Events.SyncEventStateResponse>,
    ApiJson<EventMutationWireResponse<Events.SyncEventStateResponse>>,
    { eventSnapshot?: "v1" }
  >()("eventControl", "operation", Events.isSyncEventStateRequest),
  "POST /events/prizes/withdrawals": endpoint<
    EventPrizeWithdrawalWireRequest,
    EventPrizes.EventPrizeWithdrawalResponse,
    | ApiJson<EventPrizes.EventPrizeWithdrawalCompletedResponse, 200>
    | ApiJson<EventPrizes.EventPrizeWithdrawalProcessingResponse, 202>
  >()("withdrawal", "operation", EventPrizes.isEventPrizeWithdrawalRequest),
  "POST /events/prizes/withdrawals/status": endpoint<
    EventPrizes.EventPrizeWithdrawalStatusRequest,
    EventPrizes.EventPrizeWithdrawalResponse,
    | ApiJson<EventPrizes.EventPrizeWithdrawalCompletedResponse, 200>
    | ApiJson<EventPrizes.EventPrizeWithdrawalProcessingResponse, 202>
  >()(
    "withdrawal",
    "operation",
    EventPrizes.isEventPrizeWithdrawalStatusRequest,
  ),
  "POST /mining/rock": endpoint<
    Mining.MineRockRequest,
    Mining.MineRockResponse
  >()("mining", "operation", "handler"),
  "POST /nfts": endpoint<Nfts.NftApiRequest, Nfts.NftApiResponse>()(
    "nft",
    "operation",
    "handler",
  ),
} as const satisfies Record<`${"GET" | "POST"} /${string}`, unknown>;
type Registry = typeof apiEndpoints;
type Contracts = {
  [Key in keyof Registry]: NonNullable<Registry[Key]["contract"]>;
};
export type ApiEndpoints = {
  [Key in keyof Contracts]: Contracts[Key] & { parameters: ParametersFor<Key> };
};
export type ApiRouteGroup = Registry[keyof Registry]["group"];
export type ApiGroupEndpoint<Group extends ApiRouteGroup> = {
  [Key in keyof Registry]: Registry[Key]["group"] extends Group ? Key : never;
}[keyof Registry];
type GroupPaths<Group extends ApiRouteGroup> =
  ApiGroupEndpoint<Group> extends `POST ${infer Path}` ? Path : never;
export type ApiEndpoint = keyof ApiEndpoints;
export type ApiMethod = ApiEndpoint extends `${infer Method} ${string}`
  ? Method
  : never;
export type ApiPath<Method extends ApiMethod> =
  Extract<ApiEndpoint, `${Method} ${string}`> extends `${Method} ${infer Path}`
    ? Path
    : never;
export type ApiKey<
  Method extends ApiMethod,
  Path extends ApiPath<Method>,
> = Extract<`${Method} ${Path}`, ApiEndpoint>;
export type ApiRequest<Key extends ApiEndpoint> = Contracts[Key]["request"];
export type ApiResponse<Key extends ApiEndpoint> = Contracts[Key]["response"];
export type ApiTransport<Key extends ApiEndpoint> = Contracts[Key]["transport"];
export type ApiParameters<Key extends ApiEndpoint> =
  ApiEndpoints[Key]["parameters"];
export type ApiQuery<Key extends ApiEndpoint> = Contracts[Key]["query"];
type ExpandedPath<Path extends string> =
  Path extends `${infer Before}:${string}/${infer After}`
    ? `${Before}${string}/${ExpandedPath<After>}`
    : Path extends `${infer Before}:${string}`
      ? `${Before}${string}`
      : Path;
export type ApiUrlPath<Key extends ApiEndpoint> =
  Key extends `${string} ${infer Path}`
    ? ExpandedPath<Path> | `${ExpandedPath<Path>}?${string}`
    : never;
export type ApiPathRequest<
  Method extends ApiMethod,
  Path extends ApiPath<Method>,
> = ApiRequest<ApiKey<Method, Path>>;
export type ApiPathResponse<
  Method extends ApiMethod,
  Path extends ApiPath<Method>,
> = ApiResponse<ApiKey<Method, Path>>;
export type GameplayPath = GroupPaths<"gameplay">;
export type EventControlPath = GroupPaths<"eventControl">;
export type EventParticipationPath = GroupPaths<"eventParticipation">;
export type EventPath = EventControlPath | EventParticipationPath;

export type ApiJsonStatus<Key extends ApiEndpoint> = Extract<
  ApiTransport<Key>,
  { kind: "json" }
>["status"];
type JsonBodyAt<Transport, Status extends number> =
  Transport extends ApiJson<infer Body, infer AllowedStatus>
    ? Status extends AllowedStatus
      ? Body
      : never
    : never;
export type ApiJsonBody<
  Key extends ApiEndpoint,
  Status extends ApiJsonStatus<Key>,
> = JsonBodyAt<ApiTransport<Key>, Status>;
export type ApiTransportStatus<
  Key extends ApiEndpoint,
  Kind extends ApiTransport<Key>["kind"],
> = Extract<ApiTransport<Key>, { kind: Kind }>["status"];

export type ApiRequestValidator<Key extends ApiEndpoint> = (
  value: unknown,
) => value is ApiRequest<Key>;

export type ApiHttpUrl<Key extends ApiEndpoint> =
  `http${"" | "s"}://${string}${ApiUrlPath<Key>}`;

export type ApiRoutePath<Key extends ApiEndpoint> =
  Key extends `${string} ${infer Path}` ? ExpandedPath<Path> : never;
export type ApiSocketEndpoint = {
  [Key in ApiEndpoint]: Extract<
    ApiTransport<Key>,
    { kind: "websocket" }
  > extends never
    ? never
    : Key;
}[ApiEndpoint];
export type ApiSocketMessage<Key extends ApiSocketEndpoint> = Extract<
  ApiTransport<Key>,
  { kind: "websocket" }
>["message"];
export type ApiSocketUrl<Key extends ApiSocketEndpoint> =
  `${string}${ApiRoutePath<Key>}`;
