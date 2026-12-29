const {
  createToolSession,
  refreshToolSession,
  revokeToolSession,
}: typeof import("./cloudflare/sessions.ts") = require("./cloudflare/sessions.ts");
const {
  applicationDataHeaders,
}: typeof import("@mons/shared/data-contract") = require("@mons/shared/data-contract");
const { randomBytes } = require("node:crypto");
const { readFileSync, statSync } = require("node:fs");
const {
  isLinkedAuthMethodsResponse,
}: typeof import("@mons/shared/auth") = require("@mons/shared/auth");
const {
  isReadHistoricalMatchRequest,
  isReadHistoricalMatchResponse,
  isReadMatchScoresResponse,
  isResolveInviteRoleResponse,
}: typeof import("@mons/shared/game-sessions") = require("@mons/shared/game-sessions");
const {
  parseInviteMatchIndex,
}: typeof import("@mons/shared/rematches") = require("@mons/shared/rematches");
const {
  isSafeRecordKey,
}: typeof import("@mons/shared/ids") = require("@mons/shared/ids");
const {
  isExactNftApiResponse,
}: typeof import("@mons/shared/nfts") = require("@mons/shared/nfts");
const {
  isReadNavigationGamesResponse,
}: typeof import("@mons/shared/navigation") = require("@mons/shared/navigation");
const {
  LEADERBOARD_READ_TYPES,
  isLeaderboardReadResponse,
  isProfileLookupWireResponse,
}: typeof import("@mons/shared/profiles") = require("@mons/shared/profiles");
const {
  isMatchRatingsWireResponse,
}: typeof import("@mons/shared/ratings") = require("@mons/shared/ratings");
const {
  EVENT_BOOKMARK_HEADER,
  MAX_EVENT_READ_RESPONSE_BYTES,
  eventBookmarkEpoch,
  isEventSnapshotResponse,
}: typeof import("@mons/shared/events") = require("@mons/shared/events");
const {
  isEventPrizeAssignmentRecord,
  isEventPrizeId,
  isProfileEventPrizesPageResponse,
  profileEventPrizesPageEtag,
}: typeof import("@mons/shared/event-prizes") = require("@mons/shared/event-prizes");
const {
  isSessionTokenResponse,
  parseSessionCapability,
}: typeof import("@mons/shared/session-auth") = require("@mons/shared/session-auth");

const {
  isWagerFrozenReadResponse,
  WAGER_FROZEN_READ_PATH,
  WAGER_STORAGE_VERSION,
  WAGER_STORAGE_VERSION_HEADER,
}: typeof import("@mons/shared/wagers") = require("@mons/shared/wagers");

const MAX_BODY_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;
const TOKEN_REFRESH_MARGIN_MS = 30_000;
const ORIGIN = "https://mons.link";
const PREVIEW_HOST_PATTERN =
  /^[0-9a-f]{8}-mons-link-api\.lil-org\.workers\.dev$/;
const AUTOMATCH_SMOKE_OPERATION_ID = "00000000-0000-4000-8000-000000000001";
const DEFAULT_SMOKE_SOL = "A87Upx1f1whNV5P8xQCK2YUTwE3uMYigjoKJAF3jiNpz";
const DEFAULT_SMOKE_PROFILE = {
  loginId: "BNuvfXQD5GUIuOx9fDW7hvIUhOr2",
  profileId: "kPHDaCwH1DVqQ6oNRYRG",
};

type Options = {
  baseUrl: string;
  readOnlyAuthToken?: string | null;
  readOnlyAuthSession?: RefreshableSession;
  readOnly?: boolean;
  requireAutomatchOperationId?: boolean;
  requireWagerFrozenRead?: boolean;
  requireWagerStorageVersion?: boolean;
  requireHistory: boolean;
  requireEvents?: boolean;
  smokeProfile: ProfileSmokeFixture;
  smokeSol: string;
};
type RefreshableSession = Pick<
  import("./cloudflare/sessions.ts").ToolSession,
  "uid" | "sessionId" | "accessToken" | "accessExpiresAtMs" | "refreshToken"
>;
type ProfileSmokeFixture = {
  loginId: string;
  profileId: string;
  invite?: {
    actorUid: string;
    id: string;
    role: "guest" | "host";
  };
  historicalMatch?: {
    inviteId: string;
    matchId: string;
  };
  events?: {
    assignedPrizeId: string;
    currentId: string;
    endedId: string;
    selectionEventId?: string;
    selectionPrizeId: string;
  };
};
type Dependencies = {
  fetch: typeof fetch;
  randomState: () => string;
  log: (message: string) => void;
  now?: () => number;
  session?: { baseUrl: string; credentials: RefreshableSession };
};

function usage(): string {
  return "Usage: npm run smoke:api -- --base-url <https-url> [--read-only --auth-token-fixture <protected-json-file> [--require-history] [--require-events] [--require-automatch-operation-id] [--require-wager-frozen-read] [--require-wager-storage-version]] [--smoke-sol <wallet>] [--smoke-profile-fixture <protected-json-file>]";
}

function readAuthTokenFixture(path: string): string | RefreshableSession {
  let value: unknown;
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 16_384 || (stat.mode & 0o077) !== 0) {
      throw new Error("invalid-auth-token-fixture");
    }
    value = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    throw new TypeError(usage());
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(usage());
  }
  const fields = value as Record<string, unknown>;
  const accessToken =
    typeof fields.accessToken === "string" ? fields.accessToken : "";
  if (
    accessToken.length > 16_000 ||
    !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(accessToken)
  ) {
    throw new TypeError(usage());
  }
  if (Object.keys(fields).length === 1) return accessToken;
  const { refreshToken, ...response } = fields;
  if (
    Object.keys(fields).length !== 5 ||
    !isSessionTokenResponse({ ok: true, ...response }) ||
    readTokenSubject(accessToken) !== fields.uid ||
    parseSessionCapability(refreshToken, "refresh")?.sessionId !==
      fields.sessionId
  ) {
    throw new TypeError(usage());
  }
  return fields as RefreshableSession;
}

function readTokenSubject(accessToken: string): string {
  try {
    const payload = JSON.parse(
      Buffer.from(accessToken.split(".")[1] || "", "base64url").toString(
        "utf8",
      ),
    ) as unknown;
    const subject =
      payload && typeof payload === "object" && !Array.isArray(payload)
        ? (payload as Record<string, unknown>).sub
        : null;
    return typeof subject === "string" ? subject.trim() : "";
  } catch {
    return "";
  }
}

function readProfileSmokeFixture(path: string): ProfileSmokeFixture {
  let value: unknown;
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 4_096 || (stat.mode & 0o077) !== 0) {
      throw new Error("invalid-profile-smoke-fixture");
    }
    value = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    throw new TypeError(usage());
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(usage());
  }
  const fields = value as Record<string, unknown>;
  const loginId = typeof fields.loginId === "string" ? fields.loginId : "";
  const profileId =
    typeof fields.profileId === "string" ? fields.profileId : "";
  const inviteFields =
    fields.invite &&
    typeof fields.invite === "object" &&
    !Array.isArray(fields.invite)
      ? (fields.invite as Record<string, unknown>)
      : null;
  const invite: {
    actorUid: string;
    id: string;
    role: "guest" | "host" | null;
  } | null = inviteFields
    ? {
        actorUid:
          typeof inviteFields.actorUid === "string"
            ? inviteFields.actorUid
            : "",
        id: typeof inviteFields.id === "string" ? inviteFields.id : "",
        role:
          inviteFields.role === "host" || inviteFields.role === "guest"
            ? inviteFields.role
            : null,
      }
    : null;
  const historicalMatchFields =
    fields.historicalMatch &&
    typeof fields.historicalMatch === "object" &&
    !Array.isArray(fields.historicalMatch)
      ? (fields.historicalMatch as Record<string, unknown>)
      : null;
  const historicalMatch = historicalMatchFields
    ? {
        inviteId:
          typeof historicalMatchFields.inviteId === "string"
            ? historicalMatchFields.inviteId
            : "",
        matchId:
          typeof historicalMatchFields.matchId === "string"
            ? historicalMatchFields.matchId
            : "",
      }
    : null;
  const eventFields =
    fields.events &&
    typeof fields.events === "object" &&
    !Array.isArray(fields.events)
      ? (fields.events as Record<string, unknown>)
      : null;
  const events = eventFields
    ? {
        assignedPrizeId:
          typeof eventFields.assignedPrizeId === "string"
            ? eventFields.assignedPrizeId
            : "",
        currentId:
          typeof eventFields.currentId === "string"
            ? eventFields.currentId
            : "",
        endedId:
          typeof eventFields.endedId === "string" ? eventFields.endedId : "",
        ...(Object.hasOwn(eventFields, "selectionEventId")
          ? {
              selectionEventId:
                typeof eventFields.selectionEventId === "string"
                  ? eventFields.selectionEventId
                  : "",
            }
          : {}),
        selectionPrizeId:
          typeof eventFields.selectionPrizeId === "string"
            ? eventFields.selectionPrizeId
            : "",
      }
    : null;
  const fieldKeys = Object.keys(fields);
  const allowedFieldKeys = new Set([
    "loginId",
    "profileId",
    "invite",
    "historicalMatch",
    "events",
  ]);
  const loginCharacters = Array.from(loginId);
  const invalidControl = [...loginCharacters, ...Array.from(profileId)].some(
    (character) => {
      const code = character.codePointAt(0) || 0;
      return code <= 0x1f || code === 0x7f;
    },
  );
  if (
    fieldKeys.length < 2 ||
    fieldKeys.length > 5 ||
    fieldKeys.some((key) => !allowedFieldKeys.has(key)) ||
    Object.hasOwn(fields, "invite") !== (inviteFields !== null) ||
    Object.hasOwn(fields, "historicalMatch") !==
      (historicalMatchFields !== null) ||
    Object.hasOwn(fields, "events") !== (eventFields !== null) ||
    (inviteFields !== null && Object.keys(inviteFields).length !== 3) ||
    (historicalMatchFields !== null &&
      (Object.keys(historicalMatchFields).length !== 2 ||
        historicalMatch?.inviteId !== historicalMatch?.inviteId.trim() ||
        historicalMatch?.matchId !== historicalMatch?.matchId.trim() ||
        !isReadHistoricalMatchRequest(historicalMatch))) ||
    (eventFields !== null &&
      (Object.keys(eventFields).length !==
        (Object.hasOwn(eventFields, "selectionEventId") ? 5 : 4) ||
        !events ||
        !isSafeRecordKey(events.currentId) ||
        !isSafeRecordKey(events.endedId) ||
        events.currentId === events.endedId ||
        (events.selectionEventId !== undefined &&
          events.selectionEventId !== events.currentId &&
          events.selectionEventId !== events.endedId) ||
        !isEventPrizeId(
          events.selectionEventId ?? events.currentId,
          events.selectionPrizeId,
        ) ||
        !isEventPrizeId(events.endedId, events.assignedPrizeId))) ||
    !loginId ||
    loginId !== loginId.trim() ||
    loginCharacters.length > 128 ||
    !profileId ||
    profileId !== profileId.trim() ||
    new TextEncoder().encode(profileId).byteLength > 1_500 ||
    profileId.includes("/") ||
    profileId === "." ||
    profileId === ".." ||
    invalidControl ||
    (invite !== null &&
      (!isSafeRecordKey(invite.id) ||
        !isSafeRecordKey(invite.actorUid) ||
        !invite.role ||
        invite.actorUid === loginId))
  ) {
    throw new TypeError(usage());
  }
  return {
    loginId,
    profileId,
    ...(invite?.role
      ? {
          invite: {
            actorUid: invite.actorUid,
            id: invite.id,
            role: invite.role,
          },
        }
      : {}),
    ...(historicalMatch
      ? {
          historicalMatch: {
            inviteId: historicalMatch.inviteId,
            matchId: historicalMatch.matchId,
          },
        }
      : {}),
    ...(events ? { events } : {}),
  };
}

function normalizeBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError(usage());
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    (url.hostname !== "api.mons.link" &&
      !PREVIEW_HOST_PATTERN.test(url.hostname))
  ) {
    throw new TypeError(usage());
  }
  return url.origin;
}

function parseArgs(argv: string[]): Options {
  let baseUrl = "";
  let readOnlyAuthToken: string | null = null;
  let readOnlyAuthSession: RefreshableSession | undefined;
  let readOnly = false;
  let requireAutomatchOperationId = false;
  let requireWagerFrozenRead = false;
  let requireWagerStorageVersion = false;
  let requireHistory = false;
  let requireEvents = false;
  let smokeProfile: ProfileSmokeFixture = DEFAULT_SMOKE_PROFILE;
  let smokeProfileOverridden = false;
  let smokeSol = DEFAULT_SMOKE_SOL;
  let smokeSolOverridden = false;
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    if (name === "--read-only") {
      if (readOnly) throw new TypeError(usage());
      readOnly = true;
      continue;
    }
    if (name === "--require-history") {
      if (requireHistory) throw new TypeError(usage());
      requireHistory = true;
      continue;
    }
    if (name === "--require-events") {
      if (requireEvents) throw new TypeError(usage());
      requireEvents = true;
      continue;
    }
    if (name === "--require-automatch-operation-id") {
      if (requireAutomatchOperationId) throw new TypeError(usage());
      requireAutomatchOperationId = true;
      continue;
    }
    if (name === "--require-wager-frozen-read") {
      if (requireWagerFrozenRead) throw new TypeError(usage());
      requireWagerFrozenRead = true;
      continue;
    }
    if (name === "--require-wager-storage-version") {
      if (requireWagerStorageVersion) throw new TypeError(usage());
      requireWagerStorageVersion = true;
      continue;
    }
    const value = argv[index + 1];
    if (
      (name !== "--base-url" &&
        name !== "--auth-token-fixture" &&
        name !== "--smoke-sol" &&
        name !== "--smoke-profile-fixture") ||
      !value ||
      value.startsWith("--")
    ) {
      throw new TypeError(usage());
    }
    index += 1;
    if (name === "--base-url") {
      if (baseUrl) throw new TypeError(usage());
      baseUrl = normalizeBaseUrl(value);
    } else if (name === "--auth-token-fixture") {
      if (readOnlyAuthToken) throw new TypeError(usage());
      const authentication = readAuthTokenFixture(value);
      readOnlyAuthToken =
        typeof authentication === "string"
          ? authentication
          : authentication.accessToken;
      if (typeof authentication !== "string")
        readOnlyAuthSession = authentication;
    } else if (name === "--smoke-sol") {
      if (smokeSolOverridden) throw new TypeError(usage());
      smokeSol = value.trim();
      smokeSolOverridden = true;
    } else {
      if (smokeProfileOverridden) throw new TypeError(usage());
      smokeProfile = readProfileSmokeFixture(value);
      smokeProfileOverridden = true;
    }
  }
  if (
    !baseUrl ||
    !smokeSol ||
    readOnly !== (readOnlyAuthToken !== null) ||
    (readOnly && !smokeProfile.invite) ||
    (requireHistory &&
      (!readOnly || !readOnlyAuthToken || !smokeProfile.historicalMatch)) ||
    (requireEvents &&
      (!readOnly || !readOnlyAuthToken || !smokeProfile.events)) ||
    (requireAutomatchOperationId && (!readOnly || !readOnlyAuthToken)) ||
    ((requireWagerFrozenRead || requireWagerStorageVersion) &&
      (!readOnly ||
        !readOnlyAuthToken ||
        !isSafeRecordKey(smokeProfile.loginId))) ||
    (readOnlyAuthToken !== null &&
      readTokenSubject(readOnlyAuthToken) !== smokeProfile.loginId)
  ) {
    throw new TypeError(usage());
  }
  return {
    baseUrl,
    readOnly,
    readOnlyAuthToken,
    ...(readOnlyAuthSession ? { readOnlyAuthSession } : {}),
    ...(requireAutomatchOperationId
      ? { requireAutomatchOperationId: true }
      : {}),
    ...(requireWagerFrozenRead || requireWagerStorageVersion
      ? { requireWagerFrozenRead: true }
      : {}),
    ...(requireWagerStorageVersion ? { requireWagerStorageVersion: true } : {}),
    requireHistory,
    ...(requireEvents ? { requireEvents: true } : {}),
    smokeProfile,
    smokeSol,
  };
}

async function readBody(response: Response): Promise<string> {
  const declared = Number(response.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("Smoke response was too large.");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: string[] = [];
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        throw new Error("Smoke response was too large.");
      }
      chunks.push(decoder.decode(chunk.value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
}

function assertNoStore(response: Response): void {
  const values = (response.headers.get("Cache-Control") || "")
    .toLowerCase()
    .split(",")
    .map((value) => value.trim());
  if (!values.includes("no-store")) {
    throw new Error("Smoke response was cacheable.");
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("Smoke response was not JSON.");
  }
}

function commaSeparatedHeader(response: Response, name: string): Set<string> {
  return new Set(
    (response.headers.get(name) || "")
      .split(",")
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean),
  );
}

function assertEventReadCors(response: Response): void {
  const exposedHeaders = commaSeparatedHeader(
    response,
    "Access-Control-Expose-Headers",
  );
  if (
    response.headers.get("Access-Control-Allow-Origin") !== ORIGIN ||
    !exposedHeaders.has("etag") ||
    !exposedHeaders.has(EVENT_BOOKMARK_HEADER.toLowerCase())
  ) {
    throw new Error("Event CORS smoke failed.");
  }
}

function eventBookmarkScope(value: string | null): string | null {
  const match = value?.match(
    /^(mons-d1-v1:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}:)([A-Za-z0-9._~+/=-]+)$/i,
  );
  return match &&
    match[2] !== "first-primary" &&
    match[2] !== "first-unconstrained"
    ? match[1]!
    : null;
}

async function smokeEventReadPreflight(
  url: string,
  dependencies: Dependencies,
): Promise<void> {
  const result = await request(
    url,
    {
      method: "OPTIONS",
      headers: {
        Origin: ORIGIN,
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers":
          "Authorization, If-None-Match, X-D1-Bookmark",
      },
    },
    204,
    dependencies,
  );
  assertEventReadCors(result.response);
  const allowedMethods = commaSeparatedHeader(
    result.response,
    "Access-Control-Allow-Methods",
  );
  const allowedHeaders = commaSeparatedHeader(
    result.response,
    "Access-Control-Allow-Headers",
  );
  if (
    !allowedMethods.has("get") ||
    !allowedHeaders.has("authorization") ||
    !allowedHeaders.has("if-none-match") ||
    !allowedHeaders.has(EVENT_BOOKMARK_HEADER.toLowerCase())
  ) {
    throw new Error("Event CORS smoke failed.");
  }
}

async function request(
  url: string,
  init: RequestInit,
  expectedStatus: number | readonly number[],
  dependencies: Dependencies,
): Promise<{ response: Response; body: string }> {
  const headers = applicationDataHeaders(init.headers, new URL(url));
  const session = dependencies.session;
  if (
    session &&
    headers.has("Authorization") &&
    new URL(url).origin === session.baseUrl
  ) {
    if (
      session.credentials.accessExpiresAtMs <=
      (dependencies.now ?? Date.now)() + TOKEN_REFRESH_MARGIN_MS
    ) {
      Object.assign(
        session.credentials,
        await refreshToolSession(
          session.baseUrl,
          session.credentials,
          dependencies.fetch,
        ),
      );
    }
    headers.set("Authorization", `Bearer ${session.credentials.accessToken}`);
  }
  const response = await dependencies.fetch(url, {
    ...init,
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = await readBody(response);
  const expectedStatuses = Array.isArray(expectedStatus)
    ? expectedStatus
    : [expectedStatus];
  if (!expectedStatuses.includes(response.status)) {
    throw new Error(`Smoke request returned ${response.status}.`);
  }
  assertNoStore(response);
  return { response, body };
}

async function smokeFrozenProfileWrite(
  baseUrl: string,
  accessToken: string,
  dependencies: Dependencies,
): Promise<void> {
  const result = await request(
    `${baseUrl}/profiles/username`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Origin: ORIGIN,
        "Content-Type": "application/json",
      },
      body: "{}",
    },
    503,
    dependencies,
  );
  let payload: unknown;
  try {
    payload = parseJson(result.body);
  } catch {
    throw new Error("Profile freeze smoke response was invalid.");
  }
  const fields =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null;
  if (
    result.response.headers.get("Retry-After") !== "60" ||
    !fields ||
    Object.keys(fields).length !== 3 ||
    fields.ok !== false ||
    fields.error !== "unavailable" ||
    fields.message !== "profile-writes-disabled"
  ) {
    throw new Error("Profile freeze smoke response was invalid.");
  }
}

async function readSmokePrizeSnapshot(
  url: string,
  headers: Record<string, string>,
  profileId: string | null,
  dependencies: Dependencies,
  first?: Awaited<ReturnType<typeof request>>,
): Promise<{
  snapshot: import("@mons/shared/event-prizes").ProfileEventPrizesSnapshot;
  etag: string;
  bookmark: string;
}> {
  let cursor: string | null = null;
  let snapshot:
    import("@mons/shared/event-prizes").ProfileEventPrizesSnapshot | null =
    null;
  let etag = "";
  let bookmark = "";
  let epoch: string | null = null;
  const cursors = new Set<string>();
  do {
    const pageUrl = new URL(url);
    if (cursor !== null) pageUrl.searchParams.set("cursor", cursor);
    const result =
      first ??
      (await request(
        pageUrl.href,
        {
          method: "GET",
          headers: {
            ...headers,
            ...(bookmark ? { [EVENT_BOOKMARK_HEADER]: bookmark } : {}),
          },
        },
        200,
        dependencies,
      ));
    first = undefined;
    assertEventReadCors(result.response);
    const page = parseJson(result.body);
    const pageEtag = result.response.headers.get("ETag") || "";
    const pageBookmark =
      result.response.headers.get(EVENT_BOOKMARK_HEADER) || "";
    const pageEpoch = eventBookmarkEpoch(pageBookmark);
    if (
      !isProfileEventPrizesPageResponse(page) ||
      page.profileId !== profileId ||
      !pageEpoch ||
      new TextEncoder().encode(result.body).byteLength >
        MAX_EVENT_READ_RESPONSE_BYTES ||
      pageEtag !==
        profileEventPrizesPageEtag(pageEpoch, profileId, page.revision) ||
      (snapshot !== null &&
        (snapshot.revision !== page.revision ||
          epoch !== pageEpoch ||
          etag !== pageEtag))
    )
      throw new Error("Event prizes smoke response was invalid.");
    snapshot ??= {
      ok: true,
      profileId,
      revision: page.revision,
      prizes: Object.create(null),
    };
    for (const [eventId, assignment] of Object.entries(page.prizes)) {
      if (Object.hasOwn(snapshot.prizes, eventId))
        throw new Error("Event prizes smoke response was invalid.");
      snapshot.prizes[eventId] = assignment;
    }
    etag = pageEtag;
    bookmark = pageBookmark;
    epoch = pageEpoch;
    cursor = page.nextCursor;
    if (cursor !== null) {
      if (cursors.has(cursor))
        throw new Error("Event prizes smoke response was invalid.");
      cursors.add(cursor);
    }
  } while (cursor !== null);
  if (snapshot === null)
    throw new Error("Event prizes smoke response was invalid.");
  return { snapshot, etag, bookmark };
}

async function smokeEventReads(
  baseUrl: string,
  accessToken: string,
  expectedProfileId: string | null,
  eventFixture: ProfileSmokeFixture["events"] | undefined,
  dependencies: Dependencies,
): Promise<void> {
  const eventId = `smoke-${dependencies.randomState()}`;
  const url = new URL(`${baseUrl}/events/snapshot`);
  url.searchParams.set("eventId", eventId);
  const prizesUrl = `${baseUrl}/events/prizes`;
  await smokeEventReadPreflight(url.href, dependencies);
  await smokeEventReadPreflight(prizesUrl, dependencies);
  const headers = { Authorization: `Bearer ${accessToken}`, Origin: ORIGIN };
  const snapshot = await request(
    url.href,
    { method: "GET", headers },
    200,
    dependencies,
  );
  const snapshotPayload = parseJson(snapshot.body);
  const etag = snapshot.response.headers.get("ETag") || "";
  const bookmark = snapshot.response.headers.get(EVENT_BOOKMARK_HEADER) || "";
  assertEventReadCors(snapshot.response);
  if (
    !isEventSnapshotResponse(snapshotPayload) ||
    snapshotPayload.eventId !== eventId ||
    snapshotPayload.event !== null ||
    snapshotPayload.revision !== 0 ||
    !etag ||
    !bookmark
  ) {
    throw new Error("Event snapshot smoke response was invalid.");
  }
  const conditionalSnapshot = await request(
    url.href,
    {
      method: "GET",
      headers: {
        ...headers,
        "If-None-Match": etag,
        [EVENT_BOOKMARK_HEADER]: bookmark,
      },
    },
    304,
    dependencies,
  );
  assertEventReadCors(conditionalSnapshot.response);
  if (
    !conditionalSnapshot.response.headers.get("ETag") ||
    !conditionalSnapshot.response.headers.get(EVENT_BOOKMARK_HEADER)
  ) {
    throw new Error("Event snapshot smoke response was invalid.");
  }
  const prizes = await readSmokePrizeSnapshot(
    prizesUrl,
    headers,
    expectedProfileId,
    dependencies,
  );
  const prizesPayload = prizes.snapshot;
  if (
    (eventFixture && prizesPayload.revision < 1) ||
    (eventFixture &&
      prizesPayload.prizes[eventFixture.endedId]?.prizeId !==
        eventFixture.assignedPrizeId)
  ) {
    throw new Error("Event prizes smoke response was invalid.");
  }
  const prizesEtag = prizes.etag;
  const prizesBookmark = prizes.bookmark;
  const conditionalPrizes = await request(
    prizesUrl,
    {
      method: "GET",
      headers: {
        ...headers,
        "If-None-Match": prizesEtag,
        [EVENT_BOOKMARK_HEADER]: prizesBookmark,
      },
    },
    eventFixture ? 304 : [200, 304],
    dependencies,
  );
  assertEventReadCors(conditionalPrizes.response);
  if (
    !conditionalPrizes.response.headers.get("ETag") ||
    !conditionalPrizes.response.headers.get(EVENT_BOOKMARK_HEADER)
  ) {
    throw new Error("Event prizes smoke response was invalid.");
  }
  if (conditionalPrizes.response.status === 200) {
    await readSmokePrizeSnapshot(
      prizesUrl,
      headers,
      expectedProfileId,
      dependencies,
      conditionalPrizes,
    );
  } else if (
    conditionalPrizes.body !== "" ||
    conditionalPrizes.response.headers.get("ETag") !== prizesEtag ||
    eventBookmarkEpoch(
      conditionalPrizes.response.headers.get(EVENT_BOOKMARK_HEADER),
    ) !== eventBookmarkEpoch(prizesBookmark)
  ) {
    throw new Error("Event prizes smoke response was invalid.");
  }
  for (const [fixtureEventId, expectedStatus] of eventFixture
    ? ([
        [eventFixture.currentId, "current"],
        [eventFixture.endedId, "ended"],
      ] as const)
    : []) {
    const fixtureUrl = new URL(`${baseUrl}/events/snapshot`);
    fixtureUrl.searchParams.set("eventId", fixtureEventId);
    const result = await request(
      fixtureUrl.href,
      { method: "GET", headers },
      200,
      dependencies,
    );
    const payload = parseJson(result.body);
    assertEventReadCors(result.response);
    const profileAssignment = eventFixture
      ? prizesPayload.prizes[eventFixture.endedId]
      : undefined;
    const prizeAssignments =
      payload &&
      typeof payload === "object" &&
      !Array.isArray(payload) &&
      "event" in payload &&
      payload.event &&
      typeof payload.event === "object" &&
      !Array.isArray(payload.event) &&
      "prizeAssignments" in payload.event &&
      payload.event.prizeAssignments &&
      typeof payload.event.prizeAssignments === "object" &&
      !Array.isArray(payload.event.prizeAssignments)
        ? (payload.event.prizeAssignments as Record<string, unknown>)
        : null;
    const eventAssignment = profileAssignment
      ? prizeAssignments?.[String(profileAssignment.place)]
      : null;
    if (
      !isEventSnapshotResponse(payload) ||
      payload.eventId !== fixtureEventId ||
      !payload.event ||
      payload.revision < 1 ||
      (expectedStatus === "ended"
        ? payload.event.status !== "ended"
        : payload.event.status !== "scheduled" &&
          payload.event.status !== "active") ||
      (fixtureEventId ===
        (eventFixture?.selectionEventId ?? eventFixture?.currentId) &&
        payload.prizeSelections[expectedProfileId || ""] !==
          eventFixture?.selectionPrizeId) ||
      (expectedStatus === "ended" &&
        (!profileAssignment ||
          !isEventPrizeAssignmentRecord(eventAssignment) ||
          eventAssignment.eventId !== profileAssignment.eventId ||
          eventAssignment.profileId !== profileAssignment.profileId ||
          eventAssignment.place !== profileAssignment.place ||
          eventAssignment.prizeId !== profileAssignment.prizeId)) ||
      !result.response.headers.get("ETag") ||
      !result.response.headers.get(EVENT_BOOKMARK_HEADER)
    ) {
      throw new Error("Required event snapshot smoke response was invalid.");
    }
    if (expectedStatus === "ended") {
      const fixtureEtag = result.response.headers.get("ETag") || "";
      const fixtureBookmark =
        result.response.headers.get(EVENT_BOOKMARK_HEADER) || "";
      const conditional = await request(
        fixtureUrl.href,
        {
          method: "GET",
          headers: {
            ...headers,
            "If-None-Match": fixtureEtag,
            [EVENT_BOOKMARK_HEADER]: fixtureBookmark,
          },
        },
        304,
        dependencies,
      );
      assertEventReadCors(conditional.response);
      const scope = eventBookmarkScope(fixtureBookmark);
      if (
        conditional.body !== "" ||
        conditional.response.headers.get("ETag") !== fixtureEtag ||
        !scope ||
        eventBookmarkScope(
          conditional.response.headers.get(EVENT_BOOKMARK_HEADER),
        ) !== scope
      ) {
        throw new Error(
          "Required conditional event snapshot smoke response was invalid.",
        );
      }
    }
  }
}

async function smokeRequiredAutomatchOperationId(
  baseUrl: string,
  accessToken: string,
  dependencies: Dependencies,
): Promise<void> {
  await smokeFrozenProfileWrite(baseUrl, accessToken, dependencies);
  const requestInit = {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Origin: ORIGIN,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ emojiId: 1, aura: "none" }),
  };
  const missingIdResult = await request(
    `${baseUrl}/automatch/start`,
    requestInit,
    400,
    dependencies,
  );
  const payload = parseJson(missingIdResult.body);
  const fields =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null;
  if (
    !fields ||
    Object.keys(fields).length !== 3 ||
    fields.ok !== false ||
    fields.error !== "invalid-argument" ||
    fields.message !== "invalid-request"
  ) {
    throw new Error("Automatch operation-ID smoke response was invalid.");
  }
  const validIdUrl = new URL(`${baseUrl}/automatch/start`);
  validIdUrl.searchParams.set("operationId", AUTOMATCH_SMOKE_OPERATION_ID);
  const validIdResult = await request(
    validIdUrl.href,
    requestInit,
    503,
    dependencies,
  );
  const validIdPayload = parseJson(validIdResult.body);
  const validIdFields =
    validIdPayload &&
    typeof validIdPayload === "object" &&
    !Array.isArray(validIdPayload)
      ? (validIdPayload as Record<string, unknown>)
      : null;
  if (
    validIdResult.response.headers.get("Retry-After") !== "60" ||
    !validIdFields ||
    Object.keys(validIdFields).length !== 3 ||
    validIdFields.ok !== false ||
    validIdFields.error !== "unavailable" ||
    validIdFields.message !== "profile-writes-disabled"
  ) {
    throw new Error("Automatch valid operation-ID smoke response was invalid.");
  }
}

async function smokeRequiredWagerFrozenRead(
  baseUrl: string,
  accessToken: string,
  smokeProfile: ProfileSmokeFixture,
  dependencies: Dependencies,
): Promise<void> {
  const actorUid = smokeProfile.invite?.actorUid;
  if (
    !isSafeRecordKey(smokeProfile.loginId) ||
    !actorUid ||
    !isSafeRecordKey(actorUid) ||
    actorUid === smokeProfile.loginId ||
    readTokenSubject(accessToken) !== smokeProfile.loginId
  ) {
    throw new Error(
      "Required wager frozen-read smoke requires an authenticated alternate invite fixture.",
    );
  }
  for (const playerUid of [smokeProfile.loginId, actorUid]) {
    const result = await request(
      `${baseUrl}${WAGER_FROZEN_READ_PATH}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Origin: ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ playerUid }),
      },
      200,
      dependencies,
    );
    const payload = parseJson(result.body);
    if (
      !isWagerFrozenReadResponse(payload) ||
      payload.playerUid !== playerUid
    ) {
      throw new Error("Required wager frozen-read smoke response was invalid.");
    }
  }
}

async function smokeRequiredWagerStorageVersion(
  baseUrl: string,
  accessToken: string,
  dependencies: Dependencies,
): Promise<void> {
  await smokeFrozenProfileWrite(baseUrl, accessToken, dependencies);
  for (const path of [
    "/wagers/proposals/send",
    "/wagers/proposals/accept",
    "/wagers/proposals/cancel",
    "/wagers/proposals/decline",
    "/wagers/outcomes/resolve",
  ]) {
    for (const version of [null, WAGER_STORAGE_VERSION]) {
      const result = await request(
        `${baseUrl}${path}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Origin: ORIGIN,
            "Content-Type": "application/json",
            ...(version === null
              ? {}
              : { [WAGER_STORAGE_VERSION_HEADER]: version }),
          },
          body: "{}",
        },
        version === null ? 409 : 503,
        dependencies,
      );
      const payload = parseJson(result.body);
      const fields =
        payload && typeof payload === "object" && !Array.isArray(payload)
          ? (payload as Record<string, unknown>)
          : null;
      if (
        !fields ||
        Object.keys(fields).length !== 3 ||
        fields.ok !== false ||
        fields.error !==
          (version === null ? "client-update-required" : "unavailable") ||
        fields.message !==
          (version === null
            ? "Reload this page to continue wagering."
            : "profile-writes-disabled") ||
        (version !== null &&
          result.response.headers.get("Retry-After") !== "60")
      ) {
        throw new Error(
          "Required wager storage-version smoke response was invalid.",
        );
      }
    }
  }
}

async function smokeAuthenticatedAuthState(
  baseUrl: string,
  smokeProfile: ProfileSmokeFixture,
  dependencies: Dependencies,
  existingAccessToken?: string,
  eventFixture?: ProfileSmokeFixture["events"],
  requireAutomatchOperationId = false,
): Promise<void> {
  if (existingAccessToken && !smokeProfile.invite) {
    throw new Error("Read-only smoke requires an alternate invite fixture.");
  }
  if (
    existingAccessToken &&
    readTokenSubject(existingAccessToken) !== smokeProfile.loginId
  ) {
    throw new Error("Read-only token subject did not match the smoke login.");
  }
  const session = existingAccessToken
    ? null
    : await createToolSession(baseUrl, dependencies.fetch);
  const accessToken = existingAccessToken || session!.accessToken;
  if (session)
    dependencies = {
      ...dependencies,
      session: { baseUrl, credentials: session },
    };
  try {
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      Origin: ORIGIN,
      "Content-Type": "application/json",
    };
    if (requireAutomatchOperationId) {
      await smokeRequiredAutomatchOperationId(
        baseUrl,
        accessToken,
        dependencies,
      );
    }
    const methods = await request(
      `${baseUrl}/auth/methods`,
      { method: "GET", headers },
      200,
      dependencies,
    );
    const methodsPayload = parseJson(methods.body);
    if (
      !isLinkedAuthMethodsResponse(methodsPayload) ||
      methodsPayload.profileId !==
        (existingAccessToken ? smokeProfile.profileId : null)
    ) {
      throw new Error("Auth ownership smoke response was invalid.");
    }
    await smokeEventReads(
      baseUrl,
      accessToken,
      existingAccessToken ? smokeProfile.profileId : null,
      eventFixture,
      dependencies,
    );
    if (!existingAccessToken) {
      const intent = await request(
        `${baseUrl}/auth/intents`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ method: "x" }),
        },
        200,
        dependencies,
      );
      const intentPayload = parseJson(intent.body) as Record<string, unknown>;
      const intentId =
        typeof intentPayload?.intentId === "string"
          ? intentPayload.intentId
          : "";
      if (
        intentPayload?.ok !== true ||
        !/^[A-Za-z0-9_-]{24}$/.test(intentId) ||
        !Number.isSafeInteger(intentPayload.expiresAtMs)
      ) {
        throw new Error(
          "Authenticated auth-intent smoke response was invalid.",
        );
      }
      const flow = await request(
        `${baseUrl}/auth/x/flows`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            consentSource: "signin",
            intentId,
            returnUrl: "https://mons.link/",
          }),
        },
        200,
        dependencies,
      );
      const flowPayload = parseJson(flow.body) as Record<string, unknown>;
      const flowId =
        typeof flowPayload?.flowId === "string" ? flowPayload.flowId : "";
      let authUrl: URL;
      try {
        authUrl = new URL(String(flowPayload?.authUrl || ""));
      } catch {
        throw new Error("Authenticated X-flow smoke response was invalid.");
      }
      if (
        flowPayload?.ok !== true ||
        !/^[A-Za-z0-9_-]{24}$/.test(flowId) ||
        authUrl.origin !== "https://x.com" ||
        authUrl.searchParams.get("state") !== flowId
      ) {
        throw new Error("Authenticated X-flow smoke response was invalid.");
      }
    }
    let lookupProfileId = "";
    for (const type of LEADERBOARD_READ_TYPES) {
      const leaderboard = await request(
        `${baseUrl}/leaderboards/read`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ type, includeProfileRevision: true }),
        },
        200,
        dependencies,
      );
      const leaderboardPayload = parseJson(leaderboard.body);
      if (
        !isLeaderboardReadResponse(leaderboardPayload) ||
        leaderboardPayload.profiles.some(
          (profile) => profile.profileRevision === undefined,
        )
      ) {
        throw new Error("Profile leaderboard smoke response was invalid.");
      }
      if (type === "rating") {
        lookupProfileId = leaderboardPayload.profiles[0]?.id || "";
      }
    }
    if (!lookupProfileId) {
      throw new Error("Profile leaderboard smoke returned no profiles.");
    }
    const profileLookup = await request(
      `${baseUrl}/profiles/lookup`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          kind: "profile",
          id: lookupProfileId,
          includeProfileRevision: true,
        }),
      },
      200,
      dependencies,
    );
    const profileLookupPayload = parseJson(profileLookup.body);
    if (
      !isProfileLookupWireResponse(profileLookupPayload) ||
      profileLookupPayload.profile?.id !== lookupProfileId ||
      profileLookupPayload.profile.profileRevision === undefined
    ) {
      throw new Error("Profile ID lookup smoke response was invalid.");
    }
    const loginLookup = await request(
      `${baseUrl}/profiles/lookup`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          kind: "login",
          id: smokeProfile.loginId,
          includeProfileRevision: true,
        }),
      },
      200,
      dependencies,
    );
    const loginLookupPayload = parseJson(loginLookup.body);
    if (
      !isProfileLookupWireResponse(loginLookupPayload) ||
      loginLookupPayload.profile?.id !== smokeProfile.profileId ||
      loginLookupPayload.profile.profileRevision === undefined
    ) {
      throw new Error("Profile login lookup smoke response was invalid.");
    }
    const inviteId = `auto_smoke_${dependencies.randomState()}`;
    const round = {
      inviteId,
      matchId: inviteId,
      playerId: session?.uid ?? smokeProfile.loginId,
      opponentId: `smoke-${dependencies.randomState()}`,
    };
    const ratings = await request(
      `${baseUrl}/ratings/read`,
      { method: "POST", headers, body: JSON.stringify(round) },
      200,
      dependencies,
    );
    const ratingPayload = parseJson(ratings.body);
    if (
      !isMatchRatingsWireResponse(ratingPayload, round) ||
      ratingPayload.state !== "pending"
    )
      throw new Error("Match rating smoke response was invalid.");
    const navigation = await request(
      `${baseUrl}/navigation/games/read`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ limit: 1, cursor: null }),
      },
      200,
      dependencies,
    );
    const navigationPayload = parseJson(navigation.body);
    if (!isReadNavigationGamesResponse(navigationPayload)) {
      throw new Error("Navigation read smoke response was invalid.");
    }
    const roleFixture = existingAccessToken ? smokeProfile.invite : null;
    const roleInviteId =
      roleFixture?.id || `smoke-${dependencies.randomState()}`;
    const role = await request(
      `${baseUrl}/invites/role/read`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ inviteId: roleInviteId }),
      },
      roleFixture ? 200 : 404,
      dependencies,
    );
    const rolePayload = parseJson(role.body);
    if (roleFixture) {
      if (
        !isResolveInviteRoleResponse(rolePayload) ||
        rolePayload.inviteId !== roleFixture.id ||
        rolePayload.actorUid !== roleFixture.actorUid ||
        rolePayload.role !== roleFixture.role
      ) {
        throw new Error("Invite role ownership smoke response was invalid.");
      }
      return;
    }
    const roleRecord =
      rolePayload &&
      typeof rolePayload === "object" &&
      !Array.isArray(rolePayload)
        ? (rolePayload as Record<string, unknown>)
        : null;
    if (
      !roleRecord ||
      Object.keys(roleRecord).length !== 3 ||
      roleRecord.ok !== false ||
      roleRecord.error !== "not-found" ||
      roleRecord.message !== "invite-not-found"
    ) {
      throw new Error("Invite role smoke response was invalid.");
    }
  } finally {
    if (session)
      await revokeToolSession(baseUrl, session.revokeToken, dependencies.fetch);
  }
}

async function smokeHistoricalMatch(
  baseUrl: string,
  fixture: { inviteId: string; matchId: string },
  requirePair: boolean,
  dependencies: Dependencies,
): Promise<void> {
  const url = new URL(`${baseUrl}/matches/history`);
  url.searchParams.set("inviteId", fixture.inviteId);
  url.searchParams.set("matchId", fixture.matchId);
  const result = await request(
    url.href,
    { method: "GET", headers: { Origin: ORIGIN } },
    200,
    dependencies,
  );
  let payload: unknown;
  try {
    payload = parseJson(result.body);
  } catch {
    throw new Error(
      requirePair
        ? "Required historical match smoke response was invalid."
        : "Historical match smoke response was invalid.",
    );
  }
  if (
    result.response.headers.get("Access-Control-Allow-Origin") !== "*" ||
    !isReadHistoricalMatchResponse(payload) ||
    (payload.pair !== null && payload.pair.matchId !== fixture.matchId) ||
    (requirePair && payload.pair === null)
  ) {
    throw new Error(
      requirePair
        ? "Required historical match smoke response was invalid."
        : "Historical match smoke response was invalid.",
    );
  }
  const index = parseInviteMatchIndex(fixture.inviteId, fixture.matchId);
  if (index === null) throw new Error("Invalid historical match fixture.");
  const scoreUrl = new URL("/matches/scores", baseUrl);
  scoreUrl.searchParams.set("inviteId", fixture.inviteId);
  scoreUrl.searchParams.set("indices", index === 0 ? "0" : `0,${index}`);
  const batch = await request(
    scoreUrl.href,
    { method: "GET", headers: { Origin: ORIGIN } },
    200,
    dependencies,
  );
  const summary = parseJson(batch.body);
  if (
    batch.response.headers.get("Access-Control-Allow-Origin") !== "*" ||
    !isReadMatchScoresResponse(summary) ||
    summary.scores.some(
      ({ matchId }) =>
        matchId !== fixture.inviteId && matchId !== fixture.matchId,
    )
  )
    throw new Error("Match score smoke response was invalid.");
  if (requirePair && payload.pair) {
    const { getHistoricalMatchScore } =
      await import("../cloud/workers/api/src/historicalMatches.ts");
    const expected = getHistoricalMatchScore(payload.pair);
    const actual = summary.scores.find(
      ({ matchId }) => matchId === fixture.matchId,
    );
    if (
      !expected ||
      !actual ||
      actual.white !== expected.white ||
      actual.black !== expected.black ||
      actual.hostColor !== expected.hostColor
    )
      throw new Error("Required historical score did not match the archive.");
  }
}

async function smokeApi(
  options: Options,
  dependencies: Dependencies = {
    fetch,
    randomState: () => randomBytes(18).toString("base64url"),
    log: console.log,
  },
): Promise<void> {
  if (
    (options.readOnly === true && !options.readOnlyAuthToken) ||
    (options.readOnly !== true && !!options.readOnlyAuthToken) ||
    (options.readOnlyAuthSession &&
      (options.readOnly !== true ||
        options.readOnlyAuthSession.accessToken !== options.readOnlyAuthToken ||
        options.readOnlyAuthSession.uid !== options.smokeProfile.loginId))
  ) {
    throw new Error("Read-only smoke requires an existing auth token fixture.");
  }
  if (
    options.requireHistory &&
    (options.readOnly !== true ||
      !options.readOnlyAuthToken ||
      !options.smokeProfile.historicalMatch)
  ) {
    throw new Error(
      "Required history smoke requires an authenticated historical match fixture.",
    );
  }
  if (
    options.requireEvents === true &&
    (options.readOnly !== true ||
      !options.readOnlyAuthToken ||
      !options.smokeProfile.events)
  ) {
    throw new Error(
      "Required event smoke requires authenticated current and ended event fixtures.",
    );
  }
  if (
    options.requireAutomatchOperationId === true &&
    (options.readOnly !== true || !options.readOnlyAuthToken)
  ) {
    throw new Error(
      "Required automatch operation-ID smoke requires an existing auth token fixture.",
    );
  }
  if (
    (options.requireWagerFrozenRead === true ||
      options.requireWagerStorageVersion === true) &&
    (options.readOnly !== true ||
      !options.readOnlyAuthToken ||
      !isSafeRecordKey(options.smokeProfile.loginId) ||
      !options.smokeProfile.invite ||
      !isSafeRecordKey(options.smokeProfile.invite.actorUid) ||
      options.smokeProfile.invite.actorUid === options.smokeProfile.loginId ||
      readTokenSubject(options.readOnlyAuthToken) !==
        options.smokeProfile.loginId)
  ) {
    throw new Error(
      "Required wager smoke requires an authenticated alternate invite fixture.",
    );
  }
  const nftUrl = `${options.baseUrl}/nfts`;
  if (options.readOnlyAuthSession) {
    dependencies = {
      ...dependencies,
      session: {
        baseUrl: options.baseUrl,
        credentials: { ...options.readOnlyAuthSession },
      },
    };
  }
  const preflight = await request(
    nftUrl,
    {
      method: "OPTIONS",
      headers: {
        Origin: ORIGIN,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "Content-Type",
      },
    },
    204,
    dependencies,
  );
  if (preflight.response.headers.get("Access-Control-Allow-Origin") !== "*") {
    throw new Error("NFT CORS smoke failed.");
  }
  for (const [sol, requireEmpty] of [
    ["", true],
    [options.smokeSol, false],
  ] as const) {
    const result = await request(
      nftUrl,
      {
        method: "POST",
        headers: { Origin: ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ sol, eth: "" }),
      },
      200,
      dependencies,
    );
    const payload = parseJson(result.body);
    if (!isExactNftApiResponse(payload)) {
      throw new Error("NFT smoke response was invalid.");
    }
    if (
      requireEmpty &&
      (payload.specials.length > 0 ||
        payload.swagpack_avatars.length > 0 ||
        payload.swagpack_reactions.length > 0)
    ) {
      throw new Error("Empty-wallet smoke returned NFTs.");
    }
  }

  const authUrl = `${options.baseUrl}/auth/intents`;
  const authPreflight = await request(
    authUrl,
    {
      method: "OPTIONS",
      headers: {
        Origin: ORIGIN,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "Authorization, Content-Type",
      },
    },
    204,
    dependencies,
  );
  if (
    authPreflight.response.headers.get("Access-Control-Allow-Origin") !== ORIGIN
  ) {
    throw new Error("Auth CORS smoke failed.");
  }
  const auth = await request(
    authUrl,
    {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: "{}",
    },
    401,
    dependencies,
  );
  const authPayload = parseJson(auth.body);
  if (
    !authPayload ||
    typeof authPayload !== "object" ||
    Array.isArray(authPayload) ||
    (authPayload as { error?: unknown }).error !== "unauthenticated"
  ) {
    throw new Error("Auth smoke response was invalid.");
  }
  await smokeAuthenticatedAuthState(
    options.baseUrl,
    options.smokeProfile,
    dependencies,
    options.readOnlyAuthToken || undefined,
    options.requireEvents ? options.smokeProfile.events : undefined,
    options.requireAutomatchOperationId === true,
  );

  if (options.requireWagerStorageVersion && options.readOnlyAuthToken) {
    await smokeRequiredWagerStorageVersion(
      options.baseUrl,
      options.readOnlyAuthToken,
      dependencies,
    );
  }
  if (
    (options.requireWagerFrozenRead || options.requireWagerStorageVersion) &&
    options.readOnlyAuthToken
  ) {
    await smokeRequiredWagerFrozenRead(
      options.baseUrl,
      options.readOnlyAuthToken,
      options.smokeProfile,
      dependencies,
    );
  }

  await smokeHistoricalMatch(
    options.baseUrl,
    { inviteId: "smokehistory", matchId: "smokehistory1" },
    false,
    dependencies,
  );
  if (options.requireHistory && options.smokeProfile.historicalMatch) {
    await smokeHistoricalMatch(
      options.baseUrl,
      options.smokeProfile.historicalMatch,
      true,
      dependencies,
    );
  }

  for (const path of [
    "/invites/create",
    "/invites/join",
    "/invites/role/read",
    "/matches/ensure",
    "/navigation/games/read",
    "/rematches/propose",
    "/rematches/end",
    "/events/create",
    "/events/start/postpone",
    "/events/matches/winners/disqualify",
    "/events/prize-selections/toggle",
    "/events/prizes/withdrawals",
    "/events/prizes/withdrawals/status",
    "/events/state/sync",
    "/profiles/custom",
  ]) {
    const eventRoute = await request(
      `${options.baseUrl}${path}`,
      {
        method: "POST",
        headers: { Origin: ORIGIN, "Content-Type": "application/json" },
        body: "{}",
      },
      401,
      dependencies,
    );
    const eventPayload = parseJson(eventRoute.body);
    if (
      !eventPayload ||
      typeof eventPayload !== "object" ||
      Array.isArray(eventPayload) ||
      (eventPayload as { error?: unknown }).error !== "unauthenticated"
    ) {
      throw new Error("Authenticated route smoke response was invalid.");
    }
  }

  const callbackUrl = `${options.baseUrl}/auth/x/callback`;
  await request(callbackUrl, { method: "GET" }, 400, dependencies);
  const state = dependencies.randomState();
  if (!/^[A-Za-z0-9_-]{24}$/.test(state)) {
    throw new Error("Smoke state was invalid.");
  }
  await request(
    `${callbackUrl}?state=${encodeURIComponent(state)}`,
    { method: "GET" },
    400,
    dependencies,
  );

  const internal = await request(
    `${options.baseUrl}/internal/telegram/command`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    },
    401,
    dependencies,
  );
  const internalPayload = parseJson(internal.body);
  if (
    !internalPayload ||
    typeof internalPayload !== "object" ||
    Array.isArray(internalPayload) ||
    (internalPayload as { error?: unknown }).error !== "unauthenticated"
  ) {
    throw new Error("Internal route smoke response was invalid.");
  }
  const retiredDelivery = await request(
    `${options.baseUrl}/internal/telegram/delivery`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    },
    404,
    dependencies,
  );
  const retiredPayload = parseJson(retiredDelivery.body);
  if (
    !retiredPayload ||
    typeof retiredPayload !== "object" ||
    Array.isArray(retiredPayload) ||
    (retiredPayload as { error?: unknown }).error !== "not-found"
  ) {
    throw new Error("Retired Telegram route smoke response was invalid.");
  }
  dependencies.log(`[api-smoke] Passed ${options.baseUrl}`);
}

if (require.main === module) {
  smokeApi(parseArgs(process.argv.slice(2))).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "API smoke failed.");
    process.exitCode = 1;
  });
}

module.exports = {
  DEFAULT_SMOKE_PROFILE,
  DEFAULT_SMOKE_SOL,
  parseArgs,
  readAuthTokenFixture,
  readProfileSmokeFixture,
  smokeApi,
  smokeAuthenticatedAuthState,
  smokeEventReads,
  smokeFrozenProfileWrite,
  smokeRequiredAutomatchOperationId,
  smokeRequiredWagerFrozenRead,
  smokeRequiredWagerStorageVersion,
};
