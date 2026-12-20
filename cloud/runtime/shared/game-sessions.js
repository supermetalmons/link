// Generated from src/shared/game-sessions.ts. Run npm run generate:runtime.
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isProposeRematchResponse =
  exports.isProposeRematchRequest =
  exports.isReadHistoricalMatchResponse =
  exports.isReadHistoricalMatchRequest =
  exports.isReadMatchSnapshotResponse =
  exports.isReadMatchSnapshotRequest =
  exports.normalizeMatchSnapshot =
  exports.normalizeHistoricalMatchRecord =
  exports.isResolveInviteRoleResponse =
  exports.isResolveInviteRoleRequest =
  exports.isJoinInviteResponse =
  exports.isJoinInviteRequest =
  exports.isHistoricalMatchPair =
  exports.isGameSessionMatch =
  exports.isMoveHistoryPrefix =
  exports.isMoveFen =
  exports.countMoveHistory =
  exports.isSubmitMoveResponse =
  exports.isSubmitMoveRequest =
  exports.isSurrenderMatchResponse =
  exports.isSurrenderMatchRequest =
  exports.isEnsureMatchResponse =
  exports.isEnsureMatchRequest =
  exports.isEndRematchResponse =
  exports.isEndRematchRequest =
  exports.isCreateInviteResponse =
  exports.isCreateInviteRequest =
  exports.MAX_GAME_SESSION_TIMER_BYTES =
  exports.MAX_GAME_SESSION_STATUS_BYTES =
  exports.MAX_GAME_SESSION_GAME_VARIANT_BYTES =
  exports.MAX_MATCH_MOVE_PREVIOUS_STATES =
  exports.MAX_MATCH_MOVE_REQUEST_BYTES =
  exports.MATCH_MOVE_PATH =
  exports.MATCH_SNAPSHOT_PATH =
  exports.MAX_GAME_SESSION_RESPONSE_BYTES =
  exports.MANUAL_INVITE_ID_PATTERN =
  exports.GAME_SESSION_OPERATION_ID_PATTERN =
  exports.MOVE_SOCKET_MAX_BYTES =
    void 0;
exports.isMoveCommand = isMoveCommand;
exports.isMoveInput = isMoveInput;
exports.isSocketMoveCommand = isSocketMoveCommand;
exports.isSocketMoveReply = isSocketMoveReply;
exports.compactMove = compactMove;
const reactions_js_1 = require("./reactions.js");
const timers_js_1 = require("./timers.js");
const appearance_js_1 = require("./appearance.js");
const ids_js_1 = require("./ids.js");
const rematches_js_1 = require("./rematches.js");
const match_protocol_js_1 = require("./match-protocol.js");
const GAME_SESSION_OPERATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
exports.GAME_SESSION_OPERATION_ID_PATTERN = GAME_SESSION_OPERATION_ID_PATTERN;
const MAX_GAME_SESSION_RESPONSE_BYTES = 640 * 1024;
exports.MAX_GAME_SESSION_RESPONSE_BYTES = MAX_GAME_SESSION_RESPONSE_BYTES;
const MATCH_SNAPSHOT_PATH = "/matches/snapshot";
exports.MATCH_SNAPSHOT_PATH = MATCH_SNAPSHOT_PATH;
const MATCH_MOVE_PATH = "/matches/move";
exports.MATCH_MOVE_PATH = MATCH_MOVE_PATH;
const MAX_MATCH_MOVE_REQUEST_BYTES = 1024 * 1024;
exports.MAX_MATCH_MOVE_REQUEST_BYTES = MAX_MATCH_MOVE_REQUEST_BYTES;
const MAX_MATCH_MOVE_PREVIOUS_STATES = 64;
exports.MAX_MATCH_MOVE_PREVIOUS_STATES = MAX_MATCH_MOVE_PREVIOUS_STATES;
const MAX_GAME_SESSION_GAME_VARIANT_BYTES = 256;
exports.MAX_GAME_SESSION_GAME_VARIANT_BYTES =
  MAX_GAME_SESSION_GAME_VARIANT_BYTES;
const MAX_GAME_SESSION_STATUS_BYTES = 1024;
exports.MAX_GAME_SESSION_STATUS_BYTES = MAX_GAME_SESSION_STATUS_BYTES;
const MAX_GAME_SESSION_TIMER_BYTES = 1024;
exports.MAX_GAME_SESSION_TIMER_BYTES = MAX_GAME_SESSION_TIMER_BYTES;
const MANUAL_INVITE_ID_PATTERN = new RegExp(
  `^[A-Za-z0-9]{${ids_js_1.INVITE_ID_RANDOM_LENGTH}}$`,
);
exports.MANUAL_INVITE_ID_PATTERN = MANUAL_INVITE_ID_PATTERN;
const isRecord = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const hasExactKeys = (value, expected) => {
  const keys = Object.keys(value);
  return (
    keys.length === expected.length &&
    keys.every((key) => expected.includes(key))
  );
};
const isOperationId = (value) =>
  typeof value === "string" && GAME_SESSION_OPERATION_ID_PATTERN.test(value);
const isPresentation = (value) =>
  (0, appearance_js_1.isEmojiAppearance)({
    emoji: value.emojiId,
    aura: value.aura,
  });
const isBaseRequest = (value, keys) =>
  isRecord(value) &&
  hasExactKeys(value, keys) &&
  isOperationId(value.operationId) &&
  typeof value.inviteId === "string" &&
  (0, ids_js_1.isSafeRecordKey)(value.inviteId);
const isBoundedString = (value, maxBytes) =>
  typeof value === "string" &&
  value.length <= maxBytes &&
  new TextEncoder().encode(value).byteLength <= maxBytes;
const isCreateInviteRequest = (value) =>
  isBaseRequest(value, ["operationId", "inviteId", "emojiId", "aura"]) &&
  MANUAL_INVITE_ID_PATTERN.test(value.inviteId) &&
  isPresentation(value);
exports.isCreateInviteRequest = isCreateInviteRequest;
const isJoinInviteRequest = (value) =>
  isBaseRequest(value, ["operationId", "inviteId", "emojiId", "aura"]) &&
  isPresentation(value);
exports.isJoinInviteRequest = isJoinInviteRequest;
const isResolveInviteRoleRequest = (value) =>
  isRecord(value) &&
  hasExactKeys(value, ["inviteId"]) &&
  typeof value.inviteId === "string" &&
  (0, ids_js_1.isSafeRecordKey)(value.inviteId);
exports.isResolveInviteRoleRequest = isResolveInviteRoleRequest;
const isProposeRematchRequest = isJoinInviteRequest;
exports.isProposeRematchRequest = isProposeRematchRequest;
const isEndRematchRequest = (value) =>
  isBaseRequest(value, ["operationId", "inviteId"]) ||
  (isBaseRequest(value, ["operationId", "inviteId", "pendingMatchId"]) &&
    typeof value.pendingMatchId === "string" &&
    (0, ids_js_1.isSafeRecordKey)(value.pendingMatchId) &&
    ((0, rematches_js_1.parseInviteMatchIndex)(
      value.inviteId,
      value.pendingMatchId,
    ) ?? 0) > 0);
exports.isEndRematchRequest = isEndRematchRequest;
const isEnsureMatchRequest = (value) =>
  isBaseRequest(value, [
    "operationId",
    "inviteId",
    "matchId",
    "emojiId",
    "aura",
  ]) &&
  typeof value.matchId === "string" &&
  (0, ids_js_1.isSafeRecordKey)(value.matchId) &&
  isPresentation(value);
exports.isEnsureMatchRequest = isEnsureMatchRequest;
const isSurrenderMatchKey = (value) =>
  typeof value === "string" &&
  value === value.trim() &&
  (0, ids_js_1.isSafeRecordKey)(value);
const isSurrenderMatchRequest = (value) =>
  isRecord(value) &&
  hasExactKeys(value, ["inviteId", "matchId", "playerId"]) &&
  isSurrenderMatchKey(value.inviteId) &&
  isSurrenderMatchKey(value.matchId) &&
  isSurrenderMatchKey(value.playerId) &&
  value.playerId.length <= 128 &&
  (0, rematches_js_1.parseInviteMatchIndex)(value.inviteId, value.matchId) !==
    null;
exports.isSurrenderMatchRequest = isSurrenderMatchRequest;
const isSurrenderMatchResponse = (value) =>
  isRecord(value) &&
  hasExactKeys(value, ["ok", "inviteId", "matchId", "actorUid"]) &&
  value.ok === true &&
  isSurrenderMatchRequest({
    inviteId: value.inviteId,
    matchId: value.matchId,
    playerId: value.actorUid,
  });
exports.isSurrenderMatchResponse = isSurrenderMatchResponse;
const countMoveHistory = (history) =>
  history === "" ? 0 : history.split("-").length;
exports.countMoveHistory = countMoveHistory;
const isMoveHistoryPrefix = (prefix, history) =>
  prefix === "" || prefix === history || history.startsWith(`${prefix}-`);
exports.isMoveHistoryPrefix = isMoveHistoryPrefix;
const isMoveFen = (value) =>
  (0, match_protocol_js_1.isMatchFenWithinLimit)(value) && value.trim() !== "";
exports.isMoveFen = isMoveFen;
const isSubmitMoveRequest = (value) => {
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
    !(0, match_protocol_js_1.isMatchHistoryWithinLimits)(
      value.previousFlatMovesString,
    ) ||
    !(0, match_protocol_js_1.isMatchHistoryWithinLimits)(
      value.flatMovesString,
    ) ||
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
    new TextEncoder().encode(JSON.stringify(value)).byteLength <=
      MAX_MATCH_MOVE_REQUEST_BYTES
  );
};
exports.isSubmitMoveRequest = isSubmitMoveRequest;
const isSubmitMoveResponse = (value) => {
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
      (0, match_protocol_js_1.isMatchHistoryWithinLimits)(
        value.flatMovesString,
      ) &&
      value.flatMovesString !== ""
    );
  }
  return (
    hasExactKeys(value, keys) &&
    (value.outcome === "applied" || value.outcome === "already-applied")
  );
};
exports.isSubmitMoveResponse = isSubmitMoveResponse;
exports.MOVE_SOCKET_MAX_BYTES = MAX_MATCH_MOVE_REQUEST_BYTES + 256;
function isMoveCommand(value) {
  if (!isRecord(value) || value.v !== 2) return false;
  const keys = [
    "v",
    "inviteId",
    "matchId",
    "playerId",
    "base",
    "proof",
    "actions",
  ];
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
    typeof value.base !== "number" ||
    !Number.isSafeInteger(value.base) ||
    value.base < 0 ||
    typeof value.proof !== "string" ||
    !/^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/.test(value.proof) ||
    !Array.isArray(value.actions) ||
    value.actions.length < 1 ||
    value.actions.length > MAX_MATCH_MOVE_PREVIOUS_STATES ||
    value.base + value.actions.length >
      match_protocol_js_1.MAX_MATCH_HISTORY_ENTRIES
  )
    return false;
  let length = 0;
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
    if (length > match_protocol_js_1.MAX_MATCH_HISTORY_BYTES) return false;
  }
  return (
    (0, match_protocol_js_1.isMatchHistoryWithinLimits)(
      value.actions.map(([move]) => move).join("-"),
    ) && isBoundedString(JSON.stringify(value), MAX_MATCH_MOVE_REQUEST_BYTES)
  );
}
function isMoveInput(value) {
  return isMoveCommand(value) || isSubmitMoveRequest(value);
}
const isMoveId = (id) =>
  typeof id === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(id);
function isSocketMoveCommand(value) {
  return (
    isRecord(value) &&
    value.type === "move" &&
    hasExactKeys(value, ["type", "id", "command"]) &&
    isMoveId(value.id) &&
    isMoveCommand(value.command)
  );
}
function isSocketMoveReply(value) {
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
async function moveDigest(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return btoa(String.fromCharCode(...new Uint8Array(hash)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .slice(0, -1);
}
async function compactMove(request, baseFen) {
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
  const actions = suffix.map((move, i) => [
    move,
    previousStates?.[i + 1]?.fen ?? request.fen,
  ]);
  const proof = (
    await Promise.all([moveDigest(history), moveDigest(baseFen)])
  ).join(".");
  const command = {
    v: 2,
    inviteId,
    matchId,
    playerId,
    base: countMoveHistory(history),
    proof,
    actions,
    ...(gameVariant && { gameVariant }),
  };
  if (!isMoveCommand(command)) throw new TypeError("invalid-move-command");
  return command;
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
const isCanonicalMatchRecord = (value) =>
  isRecord(value) &&
  hasExactKeys(value, MATCH_RECORD_KEYS) &&
  value.schemaVersion === 1 &&
  (value.version === 1 ||
    value.version === match_protocol_js_1.CONTROLLER_VERSION) &&
  (value.color === "white" || value.color === "black") &&
  (0, appearance_js_1.isEmojiId)(value.emojiId) &&
  (0, appearance_js_1.isAura)(value.aura) &&
  typeof value.gameVariant === "string" &&
  value.gameVariant !== "" &&
  isBoundedString(value.gameVariant, MAX_GAME_SESSION_GAME_VARIANT_BYTES) &&
  typeof value.fen === "string" &&
  (0, match_protocol_js_1.isMatchFenWithinLimit)(value.fen) &&
  (value.status === "active" || value.status === "surrendered") &&
  (0, match_protocol_js_1.isMatchHistoryWithinLimits)(value.flatMovesString) &&
  (0, timers_js_1.isMatchTimer)(value.timer);
const isMatchRecord = (value) =>
  isCanonicalMatchRecord(value) && value.fen.trim() !== "";
exports.isGameSessionMatch = isMatchRecord;
const normalizeHistoricalMatchRecord = (value) => {
  if (isCanonicalMatchRecord(value)) return structuredClone(value);
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      ...MATCH_RECORD_KEYS,
      "sessionCreation",
      "reaction",
    ]) ||
    !(
      value.sessionCreation === null ||
      (0, ids_js_1.isSafeRecordKey)(value.sessionCreation)
    ) ||
    !(value.reaction === null || (0, reactions_js_1.isReaction)(value.reaction))
  )
    return null;
  const {
    sessionCreation: _sessionCreation,
    reaction: _reaction,
    ...snapshot
  } = value;
  return isCanonicalMatchRecord(snapshot) ? structuredClone(snapshot) : null;
};
exports.normalizeHistoricalMatchRecord = normalizeHistoricalMatchRecord;
const isMatchSnapshotKey = (value) => {
  if (!isSurrenderMatchKey(value)) return false;
  try {
    encodeURIComponent(value);
    return true;
  } catch {
    return false;
  }
};
const isReadMatchSnapshotRequest = (value) =>
  isRecord(value) &&
  hasExactKeys(value, ["playerId", "matchId"]) &&
  isMatchSnapshotKey(value.playerId) &&
  value.playerId.length <= 128 &&
  isMatchSnapshotKey(value.matchId);
exports.isReadMatchSnapshotRequest = isReadMatchSnapshotRequest;
const normalizeMatchSnapshot = (value) => {
  const match = normalizeHistoricalMatchRecord(value);
  return isMatchRecord(match) ? match : null;
};
exports.normalizeMatchSnapshot = normalizeMatchSnapshot;
const isReadMatchSnapshotResponse = (value) =>
  isRecord(value) &&
  hasExactKeys(value, ["ok", "playerId", "matchId", "match"]) &&
  value.ok === true &&
  isReadMatchSnapshotRequest({
    playerId: value.playerId,
    matchId: value.matchId,
  }) &&
  (value.match === null || isMatchRecord(value.match));
exports.isReadMatchSnapshotResponse = isReadMatchSnapshotResponse;
const isHistoricalMatchPair = (value) =>
  isRecord(value) &&
  hasExactKeys(value, [
    "matchId",
    "hostPlayerId",
    "guestPlayerId",
    "hostMatch",
    "guestMatch",
  ]) &&
  typeof value.matchId === "string" &&
  (0, ids_js_1.isSafeRecordKey)(value.matchId) &&
  typeof value.hostPlayerId === "string" &&
  (0, ids_js_1.isSafeRecordKey)(value.hostPlayerId) &&
  (value.guestPlayerId === null ||
    (typeof value.guestPlayerId === "string" &&
      (0, ids_js_1.isSafeRecordKey)(value.guestPlayerId) &&
      value.guestPlayerId !== value.hostPlayerId)) &&
  (value.hostMatch === null || isCanonicalMatchRecord(value.hostMatch)) &&
  (value.guestMatch === null || isCanonicalMatchRecord(value.guestMatch)) &&
  (value.hostMatch !== null || value.guestMatch !== null) &&
  (value.guestPlayerId !== null || value.guestMatch === null);
exports.isHistoricalMatchPair = isHistoricalMatchPair;
const isReadHistoricalMatchRequest = (value) =>
  isRecord(value) &&
  hasExactKeys(value, ["inviteId", "matchId"]) &&
  typeof value.inviteId === "string" &&
  (0, ids_js_1.isSafeRecordKey)(value.inviteId) &&
  typeof value.matchId === "string" &&
  (0, ids_js_1.isSafeRecordKey)(value.matchId) &&
  (0, rematches_js_1.parseInviteMatchIndex)(value.inviteId, value.matchId) !==
    null;
exports.isReadHistoricalMatchRequest = isReadHistoricalMatchRequest;
const isReadHistoricalMatchResponse = (value) =>
  isRecord(value) &&
  hasExactKeys(value, ["ok", "pair"]) &&
  value.ok === true &&
  (value.pair === null || isHistoricalMatchPair(value.pair));
exports.isReadHistoricalMatchResponse = isReadHistoricalMatchResponse;
const isCreateInviteResponse = (value) =>
  isRecord(value) &&
  hasExactKeys(value, ["ok", "inviteId", "hostId", "matchId"]) &&
  value.ok === true &&
  typeof value.inviteId === "string" &&
  value.inviteId !== "" &&
  typeof value.hostId === "string" &&
  value.hostId !== "" &&
  value.matchId === value.inviteId;
exports.isCreateInviteResponse = isCreateInviteResponse;
const isJoinInviteResponse = (value) =>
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
exports.isJoinInviteResponse = isJoinInviteResponse;
const isResolveInviteRoleResponse = (value) =>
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
  (0, ids_js_1.isSafeRecordKey)(value.inviteId) &&
  typeof value.hostId === "string" &&
  (0, ids_js_1.isSafeRecordKey)(value.hostId) &&
  (value.guestId === null ||
    (typeof value.guestId === "string" &&
      (0, ids_js_1.isSafeRecordKey)(value.guestId))) &&
  value.guestId !== value.hostId &&
  (value.actorUid === null ||
    (typeof value.actorUid === "string" &&
      (0, ids_js_1.isSafeRecordKey)(value.actorUid))) &&
  (value.role === "host" || value.role === "guest" || value.role === "watch") &&
  ((value.role === "host" && value.actorUid === value.hostId) ||
    (value.role === "guest" &&
      value.guestId !== null &&
      value.actorUid === value.guestId) ||
    (value.role === "watch" && value.actorUid === null));
exports.isResolveInviteRoleResponse = isResolveInviteRoleResponse;
const isProposeRematchResponse = (value) =>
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
  (0, rematches_js_1.isRematchSeries)(value.rematches) &&
  isMatchRecord(value.match);
exports.isProposeRematchResponse = isProposeRematchResponse;
const isEndRematchResponse = (value) =>
  isRecord(value) &&
  hasExactKeys(value, ["ok", "inviteId", "actorUid", "rematches"]) &&
  value.ok === true &&
  typeof value.inviteId === "string" &&
  value.inviteId !== "" &&
  typeof value.actorUid === "string" &&
  value.actorUid !== "" &&
  (0, rematches_js_1.isRematchSeries)(value.rematches) &&
  value.rematches.state === "ended";
exports.isEndRematchResponse = isEndRematchResponse;
const isEnsureMatchResponse = (value) =>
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
exports.isEnsureMatchResponse = isEnsureMatchResponse;
