import { isReaction } from "./reactions.js";
import { isMatchTimer, type MatchTimer } from "./timers.js";
import {
  isAura,
  isEmojiAppearance,
  isEmojiId,
  type Aura,
  type EmojiId,
} from "./appearance.js";
import { INVITE_ID_RANDOM_LENGTH, isSafeRecordKey } from "./ids.js";
import {
  parseInviteMatchIndex,
  isRematchSeries,
  type RematchSeries,
} from "./rematches.js";
import {
  CONTROLLER_VERSION,
  MAX_MATCH_HISTORY_BYTES,
  MAX_MATCH_HISTORY_ENTRIES,
  isMatchFenWithinLimit,
  isMatchHistoryWithinLimits,
} from "./match-protocol.js";

export type GameSessionPresentation = {
  emojiId: EmojiId;
  aura: Aura;
};

export type GameSessionOperation = {
  operationId: string;
  inviteId: string;
};

export type GameSessionMatch = {
  schemaVersion: 1;
  version: number;
  color: "white" | "black";
  emojiId: EmojiId;
  aura: Aura;
  gameVariant: string;
  fen: string;
  status: "active" | "surrendered";
  flatMovesString: string;
  timer: MatchTimer;
};

export type HistoricalMatchRecord = GameSessionMatch;

export type ReadMatchSnapshotRequest = {
  playerId: string;
  matchId: string;
};

export type ReadMatchSnapshotResponse = ReadMatchSnapshotRequest & {
  ok: true;
  match: GameSessionMatch | null;
};

export type HistoricalMatchPair = {
  matchId: string;
  hostPlayerId: string;
  guestPlayerId: string | null;
  hostMatch: HistoricalMatchRecord | null;
  guestMatch: HistoricalMatchRecord | null;
};

export type ReadHistoricalMatchRequest = {
  inviteId: string;
  matchId: string;
};

export type ReadHistoricalMatchResponse = {
  ok: true;
  pair: HistoricalMatchPair | null;
};

export const MAX_MATCH_SCORE_BATCH = 16;

export type ReadMatchScoresRequest = {
  inviteId: string;
  indices: string;
};

export type ReadMatchScoresResponse = {
  ok: true;
  scores: {
    matchId: string;
    white: number;
    black: number;
    hostColor?: GameSessionMatch["color"];
  }[];
};

export type CreateInviteRequest = GameSessionOperation &
  GameSessionPresentation;

export type CreateInviteResponse = {
  ok: true;
  inviteId: string;
  hostId: string;
  matchId: string;
};

export type JoinInviteRequest = GameSessionOperation & GameSessionPresentation;

export type JoinInviteResponse = {
  ok: true;
  inviteId: string;
  guestId: string | null;
  joined: boolean;
  matchId: string | null;
};

export type InviteRole = "host" | "guest" | "watch";

export type ResolveInviteRoleRequest = { inviteId: string };

export type ResolveInviteRoleResponse = {
  ok: true;
  inviteId: string;
  hostId: string;
  guestId: string | null;
  actorUid: string | null;
  role: InviteRole;
};

export type ProposeRematchRequest = GameSessionOperation &
  GameSessionPresentation & { matchId?: string };

export type ProposeRematchResponse = {
  ok: true;
  inviteId: string;
  actorUid: string;
  matchId: string;
  rematches: RematchSeries;
  match: GameSessionMatch;
};

export type TargetedEndRematchRequest = GameSessionOperation &
  (
    | { approvedMatchId: string; pendingMatchId?: never }
    | { pendingMatchId: string; approvedMatchId?: never }
  );

export type EndRematchRequest =
  | TargetedEndRematchRequest
  | (GameSessionOperation & {
      approvedMatchId?: never;
      pendingMatchId?: never;
    });

export type EndRematchResponse = {
  ok: true;
  inviteId: string;
  actorUid: string;
  rematches: RematchSeries;
};

export type EnsureMatchRequest = GameSessionOperation &
  GameSessionPresentation & { matchId: string };

export type EnsureMatchResponse = {
  ok: true;
  inviteId: string;
  actorUid: string;
  matchId: string;
  created: boolean;
  match: GameSessionMatch;
};

export type SurrenderMatchRequest = {
  inviteId: string;
  matchId: string;
  playerId: string;
};

export type SurrenderMatchResponse = {
  ok: true;
  inviteId: string;
  matchId: string;
  actorUid: string;
};

export type SubmitMoveRequest = SurrenderMatchRequest & {
  previousFlatMovesString: string;
  flatMovesString: string;
  fen: string;
  gameVariant?: string;
  previousStates?: MovePreviousState[];
};

export type MovePreviousState = {
  moveCount: number;
  fen: string;
};

export type SubmitMoveResponse = SurrenderMatchResponse &
  (
    | { outcome: "applied" | "already-applied" }
    | { outcome: "superseded"; fen: string; flatMovesString: string }
  );

const GAME_SESSION_OPERATION_ID_PATTERN: RegExp =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_GAME_SESSION_RESPONSE_BYTES: number = 640 * 1024;
const MATCH_SNAPSHOT_PATH = "/matches/snapshot";
const MATCH_MOVE_PATH = "/matches/move";
const MAX_MATCH_MOVE_REQUEST_BYTES: 1048576 = (1024 * 1024) as 1048576;
const MAX_MATCH_MOVE_PREVIOUS_STATES = 64;
const MAX_GAME_SESSION_GAME_VARIANT_BYTES = 256;
const MAX_GAME_SESSION_STATUS_BYTES: number = 1024;
const MAX_GAME_SESSION_TIMER_BYTES: number = 1024;
const MANUAL_INVITE_ID_PATTERN: RegExp = new RegExp(
  `^[A-Za-z0-9]{${INVITE_ID_RANDOM_LENGTH}}$`,
);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasExactKeys = (value: object, expected: readonly string[]): boolean => {
  const keys = Object.keys(value);
  return (
    keys.length === expected.length &&
    keys.every((key) => expected.includes(key))
  );
};

const isOperationId = (value: unknown): value is string =>
  typeof value === "string" && GAME_SESSION_OPERATION_ID_PATTERN.test(value);

const isPresentation = (value: Record<string, unknown>): boolean =>
  isEmojiAppearance({ emoji: value.emojiId, aura: value.aura });

const isBaseRequest = (
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> & {
  operationId: string;
  inviteId: string;
} =>
  isRecord(value) &&
  hasExactKeys(value, keys) &&
  isOperationId(value.operationId) &&
  typeof value.inviteId === "string" &&
  isSafeRecordKey(value.inviteId);

const isBoundedString = (value: unknown, maxBytes: number): value is string =>
  typeof value === "string" &&
  value.length <= maxBytes &&
  (value.length * 3 <= maxBytes ||
    new TextEncoder().encode(value).byteLength <= maxBytes);

const isCreateInviteRequest = (value: unknown): value is CreateInviteRequest =>
  isBaseRequest(value, ["operationId", "inviteId", "emojiId", "aura"]) &&
  MANUAL_INVITE_ID_PATTERN.test(value.inviteId) &&
  isPresentation(value);

const isJoinInviteRequest = (value: unknown): value is JoinInviteRequest =>
  isBaseRequest(value, ["operationId", "inviteId", "emojiId", "aura"]) &&
  isPresentation(value);

const isResolveInviteRoleRequest = (
  value: unknown,
): value is ResolveInviteRoleRequest =>
  isRecord(value) &&
  hasExactKeys(value, ["inviteId"]) &&
  typeof value.inviteId === "string" &&
  isSafeRecordKey(value.inviteId);

const isEndRematchRequest = (value: unknown): value is EndRematchRequest =>
  isBaseRequest(value, ["operationId", "inviteId"]) ||
  (isBaseRequest(value, ["operationId", "inviteId", "approvedMatchId"]) &&
    typeof value.approvedMatchId === "string" &&
    isSafeRecordKey(value.approvedMatchId) &&
    parseInviteMatchIndex(value.inviteId, value.approvedMatchId) !== null) ||
  (isBaseRequest(value, ["operationId", "inviteId", "pendingMatchId"]) &&
    typeof value.pendingMatchId === "string" &&
    isSafeRecordKey(value.pendingMatchId) &&
    (parseInviteMatchIndex(value.inviteId, value.pendingMatchId) ?? 0) > 0);

const isEnsureMatchRequest = (value: unknown): value is EnsureMatchRequest =>
  isBaseRequest(value, [
    "operationId",
    "inviteId",
    "matchId",
    "emojiId",
    "aura",
  ]) &&
  typeof value.matchId === "string" &&
  isSafeRecordKey(value.matchId) &&
  isPresentation(value);

const isProposeRematchRequest = (
  value: unknown,
): value is ProposeRematchRequest =>
  isJoinInviteRequest(value) ||
  (isEnsureMatchRequest(value) &&
    (parseInviteMatchIndex(value.inviteId, value.matchId) ?? 0) > 0);

const isSurrenderMatchKey = (value: unknown): value is string =>
  typeof value === "string" && value === value.trim() && isSafeRecordKey(value);

const isSurrenderMatchRequest = (
  value: unknown,
): value is SurrenderMatchRequest =>
  isRecord(value) &&
  hasExactKeys(value, ["inviteId", "matchId", "playerId"]) &&
  isSurrenderMatchKey(value.inviteId) &&
  isSurrenderMatchKey(value.matchId) &&
  isSurrenderMatchKey(value.playerId) &&
  value.playerId.length <= 128 &&
  parseInviteMatchIndex(value.inviteId, value.matchId) !== null;

const isSurrenderMatchResponse = (
  value: unknown,
): value is SurrenderMatchResponse =>
  isRecord(value) &&
  hasExactKeys(value, ["ok", "inviteId", "matchId", "actorUid"]) &&
  value.ok === true &&
  isSurrenderMatchRequest({
    inviteId: value.inviteId,
    matchId: value.matchId,
    playerId: value.actorUid,
  });

function countMoveHistory(history: string): number {
  if (!history) return 0;
  let count = 1;
  for (let i = history.indexOf("-"); i !== -1; i = history.indexOf("-", i + 1))
    count++;
  return count;
}

const isMoveHistoryPrefix = (prefix: string, history: string): boolean =>
  prefix === "" || prefix === history || history.startsWith(`${prefix}-`);

const isMoveFen = (value: unknown): value is string =>
  isMatchFenWithinLimit(value) && value.trim() !== "";

const isSubmitMoveRequest = (value: unknown): value is SubmitMoveRequest => {
  if (!isRecord(value)) return false;
  const keys = [
    "inviteId",
    "matchId",
    "playerId",
    "previousFlatMovesString",
    "flatMovesString",
    "fen",
  ];
  if (Object.hasOwn(value, "gameVariant")) keys.push("gameVariant");
  if (Object.hasOwn(value, "previousStates")) keys.push("previousStates");
  if (
    !hasExactKeys(value, keys) ||
    !isSurrenderMatchRequest({
      inviteId: value.inviteId,
      matchId: value.matchId,
      playerId: value.playerId,
    }) ||
    !isMoveFen(value.fen) ||
    !isMatchHistoryWithinLimits(value.previousFlatMovesString) ||
    !isMatchHistoryWithinLimits(value.flatMovesString) ||
    (Object.hasOwn(value, "gameVariant") &&
      (!isBoundedString(
        value.gameVariant,
        MAX_GAME_SESSION_GAME_VARIANT_BYTES,
      ) ||
        value.gameVariant === ""))
  ) {
    return false;
  }
  const prefix = value.previousFlatMovesString
    ? `${value.previousFlatMovesString}-`
    : "";
  if (
    !value.flatMovesString.startsWith(prefix) ||
    value.flatMovesString.length <= prefix.length
  )
    return false;
  if (!Object.hasOwn(value, "previousStates")) return true;
  const states = value.previousStates;
  const baseCount = countMoveHistory(value.previousFlatMovesString);
  const targetMoves = value.flatMovesString.split("-");
  return (
    Array.isArray(states) &&
    states.length > 0 &&
    states.length <= MAX_MATCH_MOVE_PREVIOUS_STATES &&
    states.length === targetMoves.length - baseCount &&
    targetMoves.every((move) => move !== "") &&
    Array.from(states).every(
      (state, index) =>
        isRecord(state) &&
        hasExactKeys(state, ["moveCount", "fen"]) &&
        Number.isSafeInteger(state.moveCount) &&
        state.moveCount === baseCount + index &&
        isMoveFen(state.fen),
    ) &&
    isBoundedString(JSON.stringify(value), MAX_MATCH_MOVE_REQUEST_BYTES)
  );
};

const isSubmitMoveResponse = (value: unknown): value is SubmitMoveResponse => {
  if (
    !isRecord(value) ||
    value.ok !== true ||
    !isSurrenderMatchRequest({
      inviteId: value.inviteId,
      matchId: value.matchId,
      playerId: value.actorUid,
    })
  )
    return false;
  const keys = ["ok", "inviteId", "matchId", "actorUid", "outcome"];
  if (value.outcome === "superseded") {
    return (
      hasExactKeys(value, [...keys, "fen", "flatMovesString"]) &&
      isMoveFen(value.fen) &&
      isMatchHistoryWithinLimits(value.flatMovesString) &&
      value.flatMovesString !== ""
    );
  }
  return (
    hasExactKeys(value, keys) &&
    (value.outcome === "applied" || value.outcome === "already-applied")
  );
};

export type MoveCommand = SurrenderMatchRequest & {
  v: 2;
  base: number;
  proof: string;
  actions: [moveFen: string, fen: string][];
  gameVariant?: string;
};

export type MoveBatch = Omit<MoveCommand, "v" | "base" | "proof"> & {
  confirmed: Pick<GameSessionMatch, "fen" | "flatMovesString">;
};

function appendActions(history: string, actions: MoveCommand["actions"]) {
  const suffix = actions.map(([move]) => move).join("-");
  return history ? `${history}-${suffix}` : suffix;
}

export function moveBatchHistory({ confirmed, actions }: MoveBatch): string {
  return appendActions(confirmed.flatMovesString, actions);
}

export type MoveInput = SubmitMoveRequest | MoveCommand;
export type SocketMoveCommand = {
  type: "move";
  id: string;
  command: MoveCommand;
};
export type SocketMoveReply = {
  type: "move-result";
  id: string;
  result: SubmitMoveResponse | { ok: false; error: string; message: string };
};
export const MOVE_SOCKET_MAX_BYTES = MAX_MATCH_MOVE_REQUEST_BYTES + 256;

function validMoveFields(
  value: Record<string, unknown>,
  extraKeys: readonly string[],
  base: number,
  history = "",
) {
  const keys = ["inviteId", "matchId", "playerId", "actions", ...extraKeys];
  if (Object.hasOwn(value, "gameVariant")) {
    if (
      !isBoundedString(
        value.gameVariant,
        MAX_GAME_SESSION_GAME_VARIANT_BYTES,
      ) ||
      !value.gameVariant
    )
      return false;
    keys.push("gameVariant");
  }
  if (
    !hasExactKeys(value, keys) ||
    !isSurrenderMatchRequest({
      inviteId: value.inviteId,
      matchId: value.matchId,
      playerId: value.playerId,
    }) ||
    !Array.isArray(value.actions) ||
    value.actions.length < 1 ||
    value.actions.length > MAX_MATCH_MOVE_PREVIOUS_STATES ||
    base + value.actions.length > MAX_MATCH_HISTORY_ENTRIES
  )
    return false;
  let length = history.length;
  for (const action of value.actions) {
    if (
      !Array.isArray(action) ||
      action.length !== 2 ||
      typeof action[0] !== "string" ||
      !action[0] ||
      action[0].includes("-") ||
      !isMoveFen(action[1])
    )
      return false;
    length += action[0].length + (length ? 1 : 0);
    if (length > MAX_MATCH_HISTORY_BYTES) return false;
  }
  return (
    length * 3 <= MAX_MATCH_HISTORY_BYTES ||
    isBoundedString(
      appendActions(history, value.actions),
      MAX_MATCH_HISTORY_BYTES,
    )
  );
}

export function isMoveCommand(value: unknown): value is MoveCommand {
  if (!isRecord(value)) return false;
  const { v, base, proof } = value;
  return (
    v === 2 &&
    typeof base === "number" &&
    Number.isSafeInteger(base) &&
    base >= 0 &&
    typeof proof === "string" &&
    /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/.test(proof) &&
    validMoveFields(value, ["v", "base", "proof"], base) &&
    isBoundedString(JSON.stringify(value), MAX_MATCH_MOVE_REQUEST_BYTES)
  );
}

export function isMoveInput(value: unknown): value is MoveInput {
  return isMoveCommand(value) || isSubmitMoveRequest(value);
}

const isMoveId = (id: unknown): id is string =>
  typeof id === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(id);

export function isSocketMoveCommand(
  value: unknown,
): value is SocketMoveCommand {
  return (
    isRecord(value) &&
    value.type === "move" &&
    hasExactKeys(value, ["type", "id", "command"]) &&
    isMoveId(value.id) &&
    isMoveCommand(value.command)
  );
}

export function isSocketMoveReply(value: unknown): value is SocketMoveReply {
  if (
    !isRecord(value) ||
    value.type !== "move-result" ||
    !hasExactKeys(value, ["type", "id", "result"]) ||
    !isMoveId(value.id)
  )
    return false;
  const result = value.result;
  return (
    isSubmitMoveResponse(result) ||
    (isRecord(result) &&
      hasExactKeys(result, ["ok", "error", "message"]) &&
      result.ok === false &&
      isBoundedString(result.error, 128) &&
      !!result.error &&
      isBoundedString(result.message, 1024) &&
      !!result.message)
  );
}

async function moveDigest(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return btoa(String.fromCharCode(...new Uint8Array(hash)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .slice(0, -1);
}

export function moveBatchFits(batch: MoveBatch, base: number) {
  // One bounded action always fits. The two base64url digests and dot take 87 bytes.
  if (batch.actions.length === 1) return true;
  const { confirmed, ...fields } = batch;
  return isBoundedString(
    JSON.stringify({ v: 2, base, proof: "", ...fields }),
    MAX_MATCH_MOVE_REQUEST_BYTES - 87,
  );
}

export function prepareMoveBatch(batch: MoveBatch) {
  if (!isRecord(batch) || !isRecord(batch.confirmed)) return null;
  const { confirmed, inviteId, matchId, playerId, gameVariant } = batch;
  const { fen, flatMovesString: history } = confirmed;
  if (
    !hasExactKeys(confirmed, ["fen", "flatMovesString"]) ||
    !isMoveFen(fen) ||
    typeof history !== "string" ||
    history.length > MAX_MATCH_HISTORY_BYTES ||
    history.startsWith("-") ||
    history.endsWith("-") ||
    history.includes("--")
  )
    return null;
  const base = countMoveHistory(history);
  if (
    !validMoveFields(batch, ["confirmed"], base, history) ||
    !moveBatchFits(batch, base)
  )
    return null;
  const actions: MoveCommand["actions"] = batch.actions.map(
    ([move, position]) => [move, position],
  );
  return {
    async command(): Promise<MoveCommand> {
      const proof = (
        await Promise.all([moveDigest(history), moveDigest(fen)])
      ).join(".");
      return {
        v: 2,
        inviteId,
        matchId,
        playerId,
        base,
        proof,
        actions,
        ...(gameVariant && { gameVariant }),
      };
    },
    accepts(value: unknown): value is SubmitMoveResponse {
      if (
        !isSubmitMoveResponse(value) ||
        value.inviteId !== inviteId ||
        value.matchId !== matchId ||
        value.actorUid !== playerId
      )
        return false;
      if (value.outcome !== "superseded") return true;
      const target = appendActions(history, actions);
      return (
        value.flatMovesString !== target &&
        isMoveHistoryPrefix(target, value.flatMovesString)
      );
    },
  };
}

export async function compactMove(
  request: SubmitMoveRequest,
  baseFen: string,
): Promise<MoveCommand> {
  const {
    inviteId,
    matchId,
    playerId,
    previousFlatMovesString: history,
    previousStates,
    gameVariant,
  } = request;
  const suffix = request.flatMovesString
    .slice(history ? history.length + 1 : 0)
    .split("-");
  if (
    !isSubmitMoveRequest(request) ||
    !isMoveFen(baseFen) ||
    (!previousStates && suffix.length !== 1) ||
    (previousStates && previousStates[0]?.fen !== baseFen)
  )
    throw new TypeError("invalid-move-input");
  const actions: MoveCommand["actions"] = suffix.map((move, i) => [
    move,
    previousStates?.[i + 1]?.fen ?? request.fen,
  ]);
  const batch = prepareMoveBatch({
    inviteId,
    matchId,
    playerId,
    confirmed: { flatMovesString: history, fen: baseFen },
    actions,
    ...(gameVariant && { gameVariant }),
  });
  if (!batch) throw new TypeError("invalid-move-command");
  return batch.command();
}

const MATCH_RECORD_KEYS = [
  "schemaVersion",
  "version",
  "color",
  "emojiId",
  "aura",
  "gameVariant",
  "fen",
  "status",
  "flatMovesString",
  "timer",
];

const isCanonicalMatchRecord = (value: unknown): value is GameSessionMatch =>
  isRecord(value) &&
  hasExactKeys(value, MATCH_RECORD_KEYS) &&
  value.schemaVersion === 1 &&
  (value.version === 1 || value.version === CONTROLLER_VERSION) &&
  (value.color === "white" || value.color === "black") &&
  isEmojiId(value.emojiId) &&
  isAura(value.aura) &&
  typeof value.gameVariant === "string" &&
  value.gameVariant !== "" &&
  isBoundedString(value.gameVariant, MAX_GAME_SESSION_GAME_VARIANT_BYTES) &&
  typeof value.fen === "string" &&
  isMatchFenWithinLimit(value.fen) &&
  (value.status === "active" || value.status === "surrendered") &&
  isMatchHistoryWithinLimits(value.flatMovesString) &&
  isMatchTimer(value.timer);

const isMatchRecord = (value: unknown): value is GameSessionMatch =>
  isCanonicalMatchRecord(value) && value.fen.trim() !== "";

const normalizeHistoricalMatchRecord = (
  value: unknown,
): HistoricalMatchRecord | null => {
  if (isCanonicalMatchRecord(value)) return structuredClone(value);
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      ...MATCH_RECORD_KEYS,
      "sessionCreation",
      "reaction",
    ]) ||
    !(
      value.sessionCreation === null || isSafeRecordKey(value.sessionCreation)
    ) ||
    !(value.reaction === null || isReaction(value.reaction))
  )
    return null;
  const {
    sessionCreation: _sessionCreation,
    reaction: _reaction,
    ...snapshot
  } = value;
  return isCanonicalMatchRecord(snapshot) ? structuredClone(snapshot) : null;
};

const isMatchSnapshotKey = (value: unknown): value is string => {
  if (!isSurrenderMatchKey(value)) return false;
  try {
    encodeURIComponent(value);
    return true;
  } catch {
    return false;
  }
};

const isReadMatchSnapshotRequest = (
  value: unknown,
): value is ReadMatchSnapshotRequest =>
  isRecord(value) &&
  hasExactKeys(value, ["playerId", "matchId"]) &&
  isMatchSnapshotKey(value.playerId) &&
  value.playerId.length <= 128 &&
  isMatchSnapshotKey(value.matchId);

const normalizeMatchSnapshot = (value: unknown): GameSessionMatch | null => {
  const match = normalizeHistoricalMatchRecord(value);
  return isMatchRecord(match) ? match : null;
};

const isReadMatchSnapshotResponse = (
  value: unknown,
): value is ReadMatchSnapshotResponse =>
  isRecord(value) &&
  hasExactKeys(value, ["ok", "playerId", "matchId", "match"]) &&
  value.ok === true &&
  isReadMatchSnapshotRequest({
    playerId: value.playerId,
    matchId: value.matchId,
  }) &&
  (value.match === null || isMatchRecord(value.match));

const isHistoricalMatchPair = (value: unknown): value is HistoricalMatchPair =>
  isRecord(value) &&
  hasExactKeys(value, [
    "matchId",
    "hostPlayerId",
    "guestPlayerId",
    "hostMatch",
    "guestMatch",
  ]) &&
  typeof value.matchId === "string" &&
  isSafeRecordKey(value.matchId) &&
  typeof value.hostPlayerId === "string" &&
  isSafeRecordKey(value.hostPlayerId) &&
  (value.guestPlayerId === null ||
    (typeof value.guestPlayerId === "string" &&
      isSafeRecordKey(value.guestPlayerId) &&
      value.guestPlayerId !== value.hostPlayerId)) &&
  (value.hostMatch === null || isCanonicalMatchRecord(value.hostMatch)) &&
  (value.guestMatch === null || isCanonicalMatchRecord(value.guestMatch)) &&
  (value.hostMatch !== null || value.guestMatch !== null) &&
  (value.guestPlayerId !== null || value.guestMatch === null);

const isReadHistoricalMatchRequest = (
  value: unknown,
): value is ReadHistoricalMatchRequest =>
  isRecord(value) &&
  hasExactKeys(value, ["inviteId", "matchId"]) &&
  typeof value.inviteId === "string" &&
  isSafeRecordKey(value.inviteId) &&
  typeof value.matchId === "string" &&
  isSafeRecordKey(value.matchId) &&
  parseInviteMatchIndex(value.inviteId, value.matchId) !== null;

const isReadHistoricalMatchResponse = (
  value: unknown,
): value is ReadHistoricalMatchResponse =>
  isRecord(value) &&
  hasExactKeys(value, ["ok", "pair"]) &&
  value.ok === true &&
  (value.pair === null || isHistoricalMatchPair(value.pair));

const isReadMatchScoresResponse = (
  value: unknown,
): value is ReadMatchScoresResponse => {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["ok", "scores"]) ||
    value.ok !== true ||
    !Array.isArray(value.scores) ||
    value.scores.length > MAX_MATCH_SCORE_BATCH
  )
    return false;
  const seen = new Set<string>();
  const scores: unknown[] = value.scores;
  for (const score of scores) {
    if (!isRecord(score)) return false;
    const keys = ["matchId", "white", "black"];
    if (Object.hasOwn(score, "hostColor")) {
      if (score.hostColor !== "white" && score.hostColor !== "black")
        return false;
      keys.push("hostColor");
    }
    if (
      !hasExactKeys(score, keys) ||
      !isSafeRecordKey(score.matchId) ||
      seen.has(score.matchId) ||
      typeof score.white !== "number" ||
      !Number.isSafeInteger(score.white) ||
      score.white < 0 ||
      typeof score.black !== "number" ||
      !Number.isSafeInteger(score.black) ||
      score.black < 0
    )
      return false;
    seen.add(score.matchId);
  }
  return true;
};

const isCreateInviteResponse = (
  value: unknown,
): value is CreateInviteResponse =>
  isRecord(value) &&
  hasExactKeys(value, ["ok", "inviteId", "hostId", "matchId"]) &&
  value.ok === true &&
  typeof value.inviteId === "string" &&
  value.inviteId !== "" &&
  typeof value.hostId === "string" &&
  value.hostId !== "" &&
  value.matchId === value.inviteId;

const isJoinInviteResponse = (value: unknown): value is JoinInviteResponse =>
  isRecord(value) &&
  hasExactKeys(value, ["ok", "inviteId", "guestId", "joined", "matchId"]) &&
  value.ok === true &&
  typeof value.inviteId === "string" &&
  value.inviteId !== "" &&
  (value.guestId === null || typeof value.guestId === "string") &&
  typeof value.joined === "boolean" &&
  (value.matchId === null || typeof value.matchId === "string") &&
  (value.joined
    ? value.guestId !== null && value.matchId === value.inviteId
    : value.matchId === null);

const isResolveInviteRoleResponse = (
  value: unknown,
): value is ResolveInviteRoleResponse =>
  isRecord(value) &&
  hasExactKeys(value, [
    "ok",
    "inviteId",
    "hostId",
    "guestId",
    "actorUid",
    "role",
  ]) &&
  value.ok === true &&
  typeof value.inviteId === "string" &&
  isSafeRecordKey(value.inviteId) &&
  typeof value.hostId === "string" &&
  isSafeRecordKey(value.hostId) &&
  (value.guestId === null ||
    (typeof value.guestId === "string" && isSafeRecordKey(value.guestId))) &&
  value.guestId !== value.hostId &&
  (value.actorUid === null ||
    (typeof value.actorUid === "string" && isSafeRecordKey(value.actorUid))) &&
  (value.role === "host" || value.role === "guest" || value.role === "watch") &&
  ((value.role === "host" && value.actorUid === value.hostId) ||
    (value.role === "guest" &&
      value.guestId !== null &&
      value.actorUid === value.guestId) ||
    (value.role === "watch" && value.actorUid === null));

const isProposeRematchResponse = (
  value: unknown,
): value is ProposeRematchResponse =>
  isRecord(value) &&
  hasExactKeys(value, [
    "ok",
    "inviteId",
    "actorUid",
    "matchId",
    "rematches",
    "match",
  ]) &&
  value.ok === true &&
  typeof value.inviteId === "string" &&
  value.inviteId !== "" &&
  typeof value.actorUid === "string" &&
  value.actorUid !== "" &&
  typeof value.matchId === "string" &&
  value.matchId !== "" &&
  isRematchSeries(value.rematches) &&
  isMatchRecord(value.match);

const isEndRematchResponse = (value: unknown): value is EndRematchResponse =>
  isRecord(value) &&
  hasExactKeys(value, ["ok", "inviteId", "actorUid", "rematches"]) &&
  value.ok === true &&
  typeof value.inviteId === "string" &&
  value.inviteId !== "" &&
  typeof value.actorUid === "string" &&
  value.actorUid !== "" &&
  isRematchSeries(value.rematches) &&
  value.rematches.state === "ended";

const isEnsureMatchResponse = (value: unknown): value is EnsureMatchResponse =>
  isRecord(value) &&
  hasExactKeys(value, [
    "ok",
    "inviteId",
    "actorUid",
    "matchId",
    "created",
    "match",
  ]) &&
  value.ok === true &&
  typeof value.inviteId === "string" &&
  value.inviteId !== "" &&
  typeof value.actorUid === "string" &&
  value.actorUid !== "" &&
  typeof value.matchId === "string" &&
  value.matchId !== "" &&
  typeof value.created === "boolean" &&
  isMatchRecord(value.match);

export {
  GAME_SESSION_OPERATION_ID_PATTERN,
  MANUAL_INVITE_ID_PATTERN,
  MAX_GAME_SESSION_RESPONSE_BYTES,
  MATCH_SNAPSHOT_PATH,
  MATCH_MOVE_PATH,
  MAX_MATCH_MOVE_REQUEST_BYTES,
  MAX_MATCH_MOVE_PREVIOUS_STATES,
  MAX_GAME_SESSION_GAME_VARIANT_BYTES,
  MAX_GAME_SESSION_STATUS_BYTES,
  MAX_GAME_SESSION_TIMER_BYTES,
  isCreateInviteRequest,
  isCreateInviteResponse,
  isEndRematchRequest,
  isEndRematchResponse,
  isEnsureMatchRequest,
  isEnsureMatchResponse,
  isSurrenderMatchRequest,
  isSurrenderMatchResponse,
  isSubmitMoveRequest,
  isSubmitMoveResponse,
  countMoveHistory,
  isMoveFen,
  isMoveHistoryPrefix,
  isMatchRecord as isGameSessionMatch,
  isHistoricalMatchPair,
  isJoinInviteRequest,
  isJoinInviteResponse,
  isResolveInviteRoleRequest,
  isResolveInviteRoleResponse,
  normalizeHistoricalMatchRecord,
  normalizeMatchSnapshot,
  isReadMatchSnapshotRequest,
  isReadMatchSnapshotResponse,
  isReadHistoricalMatchRequest,
  isReadHistoricalMatchResponse,
  isReadMatchScoresResponse,
  isProposeRematchRequest,
  isProposeRematchResponse,
};
