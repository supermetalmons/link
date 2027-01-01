export const APPLICATION_DATA_EPOCH = 1;
export const APPLICATION_DATA_HEADER = "X-Mons-Data-Epoch";
export const APPLICATION_DATA_STATUS_HEADER = "X-Mons-Data-Status";
export const APPLICATION_DATA_SOCKET_PROTOCOL = "mons-data-v1";
export const APPLICATION_RELEASE_PATH = "/release";
export const MATCH_SETTLEMENT_HEADER = "X-Mons-Match-Settlement";
export const SERVER_MATCH_SETTLEMENT = "server-v1";
export const PROFILE_REVISION_HEADER = "X-Mons-Profile-Revision";

export function isProfileRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export type ApplicationDataEpoch = typeof APPLICATION_DATA_EPOCH;

export type ApplicationReleaseStatus =
  | {
      state: "active";
      dataEpoch: ApplicationDataEpoch;
      generation: number;
    }
  | {
      state: "maintenance";
      dataEpoch: ApplicationDataEpoch;
      generation: number;
      retryAfterSeconds: number;
    };

export type ApplicationContractFailure = {
  ok: false;
  error: "maintenance" | "update-required";
  dataEpoch: ApplicationDataEpoch;
};

export function isApplicationReleaseStatus(
  value: unknown,
): value is ApplicationReleaseStatus {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  if (
    !("state" in value) ||
    !("dataEpoch" in value) ||
    !("generation" in value) ||
    value.dataEpoch !== APPLICATION_DATA_EPOCH ||
    typeof value.generation !== "number" ||
    !Number.isSafeInteger(value.generation) ||
    value.generation < 1
  )
    return false;
  if (value.state === "active") return Object.keys(value).length === 3;
  return (
    value.state === "maintenance" &&
    Object.keys(value).length === 4 &&
    "retryAfterSeconds" in value &&
    typeof value.retryAfterSeconds === "number" &&
    Number.isSafeInteger(value.retryAfterSeconds) &&
    value.retryAfterSeconds > 0 &&
    value.retryAfterSeconds <= 60
  );
}

export function hasApplicationDataEpoch(headers: Headers): boolean {
  return (
    headers.get(APPLICATION_DATA_HEADER) === String(APPLICATION_DATA_EPOCH)
  );
}

export function hasApplicationSocketEpoch(headers: Headers): boolean {
  return (headers.get("Sec-WebSocket-Protocol") || "")
    .split(",")
    .some((protocol) => protocol.trim() === APPLICATION_DATA_SOCKET_PROTOCOL);
}

export const GAME_PROTOCOL_ACCEPT = "application/json; mons-game=2";
export const ROUND_SYNC_HEADER = "X-Mons-Round-Sync";
export const ROUND_SYNC_ACCEPT = GAME_PROTOCOL_ACCEPT + "; mons-round=3";

function carriesRound(url: URL) {
  return (
    /^\/invites\/[^/]+\/(?:bootstrap|matches\/[^/]+\/snapshot)$/.test(
      url.pathname,
    ) ||
    (url.pathname === "/automatch/start" &&
      url.searchParams.has("bootstrap")) ||
    (url.pathname.startsWith("/auth/session/") &&
      url.searchParams.has("bootstrapInviteId"))
  );
}

export function requestsOrderedRound(request: Request) {
  return (
    request.headers.get("Accept") === ROUND_SYNC_ACCEPT &&
    carriesRound(new URL(request.url))
  );
}

export function usesProfileRevisions(url: URL): boolean {
  const path = url.pathname;
  return (
    path === "/auth/identity" ||
    (path.startsWith("/auth/session/") &&
      url.searchParams.has("bootstrapIdentity")) ||
    (path.startsWith("/auth/methods/") && path.endsWith("/verify")) ||
    path === "/auth/x/flows/complete" ||
    path === "/profiles/username"
  );
}

export function usesGameProtocol(url: URL): boolean {
  const path = url.pathname;
  return (
    path.startsWith("/matches/") ||
    path.startsWith("/rematches/") ||
    path === "/automatch/start" ||
    path === "/invites/create" ||
    path === "/invites/join" ||
    path === "/invites/role/read" ||
    /^\/invites\/[^/]+\/(?:bootstrap|matches\/[^/]+\/snapshot)$/.test(path) ||
    url.searchParams.has("bootstrapInviteId")
  );
}

export function applicationDataHeaders(
  headers?: HeadersInit,
  url?: URL,
  ordered = false,
): Headers {
  const result = new Headers(headers);
  result.set(APPLICATION_DATA_HEADER, String(APPLICATION_DATA_EPOCH));
  if (url && usesProfileRevisions(url))
    result.set(PROFILE_REVISION_HEADER, "1");
  if (url && usesGameProtocol(url))
    result.set(
      "Accept",
      ordered && carriesRound(url) ? ROUND_SYNC_ACCEPT : GAME_PROTOCOL_ACCEPT,
    );
  return result;
}
