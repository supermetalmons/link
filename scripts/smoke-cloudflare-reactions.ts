const {
  APPLICATION_DATA_SOCKET_PROTOCOL,
}: typeof import("@mons/shared/data-contract") = require("@mons/shared/data-contract");
const { WebSocket }: typeof import("ws") = require("ws");
const {
  GAME_SOCKET_PROTOCOL,
  GameSocketHandshake,
  GAME_SOCKET_MAX_MESSAGE_BYTES,
  isGameSocketMessage,
}: typeof import("@mons/shared/game-socket") = require("@mons/shared/game-socket");
const {
  normalizeRecordKey,
}: typeof import("@mons/shared/ids") = require("@mons/shared/ids");
const {
  isInviteReactionForInvite,
  isInviteRoomMessage,
  REACTION_SOCKET_PROTOCOL,
  REACTION_HEARTBEAT_REQUEST,
  REACTION_HEARTBEAT_RESPONSE,
}: typeof import("@mons/shared/reactions") = require("@mons/shared/reactions");
const {
  parseInviteMatchIndex,
}: typeof import("@mons/shared/rematches") = require("@mons/shared/rematches");
const {
  PRESENTATION_MAX_MESSAGE_BYTES,
}: typeof import("@mons/shared/match-presentation") = require("@mons/shared/match-presentation");

const TIMEOUT_MS = 10_000;
const ORIGIN = "https://mons.link";
const PREVIEW_HOST_PATTERN =
  /^[0-9a-f]{8}-mons-link-api\.lil-org\.workers\.dev$/;

type Options = {
  baseUrl: string;
  inviteId: string;
  matchId: string;
  live?: boolean;
};
type Dependencies = {
  connect: (
    url: string,
    options: import("ws").ClientOptions,
    protocol: string[],
  ) => import("ws").WebSocket;
  log: (message: string) => void;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
};

function usage(): string {
  return "Usage: npm run smoke:reactions -- --base-url <https-api-url> --invite-id <existing-paired-invite-id> --match-id <existing-match-id> [--live]";
}

function validateOptions(options: Options): Options {
  let url: URL;
  try {
    url = new URL(options.baseUrl);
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
      !PREVIEW_HOST_PATTERN.test(url.hostname)) ||
    normalizeRecordKey(options.inviteId) !== options.inviteId ||
    normalizeRecordKey(options.matchId) !== options.matchId ||
    parseInviteMatchIndex(options.inviteId, options.matchId) === null ||
    (options.live !== undefined && typeof options.live !== "boolean")
  ) {
    throw new TypeError(usage());
  }
  return {
    baseUrl: url.origin,
    inviteId: options.inviteId,
    matchId: options.matchId,
    ...(options.live ? { live: true } : {}),
  };
}

function parseArgs(argv: string[]): Options {
  const values = new Map<string, string>();
  let live = false;
  for (let index = 0; index < argv.length; index++) {
    const key = argv[index];
    if (key === "--live" && !live) {
      live = true;
      continue;
    }
    const value = argv[++index];
    if (
      (key !== "--base-url" && key !== "--invite-id" && key !== "--match-id") ||
      !value ||
      values.has(key)
    ) {
      throw new TypeError(usage());
    }
    values.set(key, value);
  }
  return validateOptions({
    baseUrl: values.get("--base-url") || "",
    inviteId: values.get("--invite-id") || "",
    matchId: values.get("--match-id") || "",
    live,
  });
}

function snapshotTracker({ inviteId, matchId }: Options, live: boolean) {
  const handshake = live ? new GameSocketHandshake(inviteId, matchId) : null;
  let revision: number | null = null;
  let receivedSnapshot = false;
  return (
    value: unknown,
    bytes: number,
  ): "invalid" | "pending" | "ready" | "revision" => {
    if (handshake) {
      if (
        !isGameSocketMessage(value, bytes) ||
        (value.channel === "matches" && value.message.schemaVersion === 3) ||
        !handshake.accept(value)
      )
        return "invalid";
      if (value.channel === "matches") {
        const update = value.message;
        if (update.type === "revision")
          return revision === update.revision ? "revision" : "invalid";
        if (update.type === "delta" && revision !== update.baseRevision)
          return "invalid";
        revision =
          update.type === "snapshot"
            ? update.snapshot.revision
            : update.revision;
      }
      return handshake.complete ? "ready" : "pending";
    }
    if (
      !isInviteRoomMessage(value) ||
      receivedSnapshot === (value.type === "snapshot")
    )
      return "invalid";
    if (value.type === "reaction")
      return isInviteReactionForInvite(inviteId, value.reaction)
        ? "ready"
        : "invalid";
    if (value.presentation.matchId !== matchId) return "invalid";
    if (value.type === "snapshot") {
      if (
        !Object.values(value.reactions).every((reaction) =>
          isInviteReactionForInvite(inviteId, reaction),
        )
      )
        return "invalid";
      receivedSnapshot = true;
    }
    return "ready";
  };
}

async function smokeConnection(
  options: Options,
  dependencies: Dependencies,
  protocol:
    | typeof REACTION_SOCKET_PROTOCOL
    | typeof GAME_SOCKET_PROTOCOL = REACTION_SOCKET_PROTOCOL,
): Promise<void> {
  const live = protocol === GAME_SOCKET_PROTOCOL;
  const label = live ? "Live game smoke" : "Reaction smoke";
  const path = live
    ? `matches/${encodeURIComponent(options.matchId)}/live`
    : "reactions/socket";
  const url = new URL(
    `/invites/${encodeURIComponent(options.inviteId)}/${path}`,
    options.baseUrl,
  );
  url.protocol = "wss:";
  if (!live) url.searchParams.set("matchId", options.matchId);
  const maxMessageBytes = live
    ? GAME_SOCKET_MAX_MESSAGE_BYTES
    : PRESENTATION_MAX_MESSAGE_BYTES;
  const track = snapshotTracker(options, live);
  await new Promise<void>((resolve, reject) => {
    let socket: import("ws").WebSocket;
    try {
      socket = dependencies.connect(
        url.href,
        {
          origin: ORIGIN,
          followRedirects: false,
          handshakeTimeout: TIMEOUT_MS,
          maxPayload: maxMessageBytes,
          perMessageDeflate: false,
        },
        [protocol, APPLICATION_DATA_SOCKET_PROTOCOL],
      );
    } catch {
      reject(new Error(`${label} could not open its WebSocket.`));
      return;
    }
    let settled = false;
    let heartbeatSent = false;
    let heartbeatReceived = false;
    const finish = (error?: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      dependencies.clearTimeout(timeout);
      socket.removeAllListeners();
      socket.on("error", () => undefined);
      socket.terminate();
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };
    const timeout = dependencies.setTimeout(
      () => finish(new Error(`${label} timed out.`)),
      TIMEOUT_MS,
    );
    socket.on("error", () => finish(new Error(`${label} WebSocket failed.`)));
    socket.on("close", () =>
      finish(new Error(`${label} WebSocket closed before completion.`)),
    );
    socket.on("unexpected-response", (_request, response) => {
      response.destroy();
      finish(new Error(`${label} upgrade returned ${response.statusCode}.`));
    });
    socket.on("message", (data, isBinary) => {
      if (settled) {
        return;
      }
      const bytes = Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.from(data as ArrayBuffer);
      if (
        isBinary ||
        bytes.byteLength > maxMessageBytes ||
        socket.protocol !== protocol
      ) {
        finish(new Error(`${label} received an invalid message.`));
        return;
      }
      const text = bytes.toString("utf8");
      if (text === REACTION_HEARTBEAT_RESPONSE && heartbeatSent) {
        heartbeatReceived = true;
        if (!live) finish();
        return;
      }
      let state: ReturnType<typeof track>;
      try {
        state = track(JSON.parse(text) as unknown, bytes.byteLength);
      } catch {
        state = "invalid";
      }
      if (state === "revision" && heartbeatReceived) {
        finish();
        return;
      }
      if (state === "invalid" || state === "revision") {
        finish(new Error(`${label} received an invalid message.`));
        return;
      }
      if (state === "ready" && !heartbeatSent) {
        heartbeatSent = true;
        socket.send(REACTION_HEARTBEAT_REQUEST, (error) => {
          if (error) {
            finish(new Error(`${label} heartbeat failed.`));
          }
        });
      }
    });
  });
}

async function smokeReactions(
  options: Options,
  dependencies: Dependencies = {
    connect: (url, options, protocol) => new WebSocket(url, protocol, options),
    log: (message) => console.log(message),
    setTimeout,
    clearTimeout,
  },
): Promise<void> {
  const validated = validateOptions(options);
  await smokeConnection(validated, dependencies);
  await smokeConnection(validated, dependencies);
  dependencies.log(
    `[reactions-smoke] Passed read-only snapshot, heartbeat and reconnect with v2 match presentation on ${validated.baseUrl}`,
  );
  if (validated.live) {
    await smokeConnection(validated, dependencies, GAME_SOCKET_PROTOCOL);
    dependencies.log(
      `[reactions-smoke] Passed all four live game snapshots and heartbeat on ${validated.baseUrl}`,
    );
  }
}

if (require.main === module) {
  try {
    smokeReactions(parseArgs(process.argv.slice(2))).catch((error: unknown) => {
      console.error(
        error instanceof Error ? error.message : "Reaction smoke failed.",
      );
      process.exitCode = 1;
    });
  } catch {
    console.error(usage());
    process.exitCode = 1;
  }
}

module.exports = { parseArgs, smokeReactions };
