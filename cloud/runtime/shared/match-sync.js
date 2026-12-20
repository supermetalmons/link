// Generated from src/shared/match-sync.ts. Run npm run generate:runtime.
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MATCH_SYNC_REFRESH_MS =
  exports.MATCH_SYNC_MAX_MESSAGE_BYTES =
  exports.MATCH_SYNC_SOCKET_PROTOCOL =
  exports.MATCH_SYNC_LEGACY_SOCKET_PROTOCOL =
    void 0;
exports.isMatchSyncUpdate = isMatchSyncUpdate;
exports.applyMatchSyncDelta = applyMatchSyncDelta;
exports.isMatchSyncSnapshot = isMatchSyncSnapshot;
exports.isReadMatchSyncResponse = isReadMatchSyncResponse;
exports.isMatchSyncMessage = isMatchSyncMessage;
const game_sessions_js_1 = require("./game-sessions.js");
const ids_js_1 = require("./ids.js");
const match_protocol_js_1 = require("./match-protocol.js");
const rematches_js_1 = require("./rematches.js");
const MATCH_SYNC_LEGACY_SOCKET_PROTOCOL = "mons-match-sync-v1";
exports.MATCH_SYNC_LEGACY_SOCKET_PROTOCOL = MATCH_SYNC_LEGACY_SOCKET_PROTOCOL;
const MATCH_SYNC_SOCKET_PROTOCOL = "mons-match-sync-v2";
exports.MATCH_SYNC_SOCKET_PROTOCOL = MATCH_SYNC_SOCKET_PROTOCOL;
const MATCH_SYNC_MAX_MESSAGE_BYTES = 1024 * 1024 + 16 * 1024;
exports.MATCH_SYNC_MAX_MESSAGE_BYTES = MATCH_SYNC_MAX_MESSAGE_BYTES;
const MATCH_SYNC_REFRESH_MS = 1000;
exports.MATCH_SYNC_REFRESH_MS = MATCH_SYNC_REFRESH_MS;
const isRecord = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const hasExactKeys = (value, keys) =>
  Object.keys(value).length === keys.length &&
  Object.keys(value).every((key) => keys.includes(key));
const isKey = (value) =>
  typeof value === "string" &&
  (0, ids_js_1.normalizeRecordKey)(value) === value;
const isUid = (value) => isKey(value) && value.length <= 128;
function isMatchSyncSnapshot(value) {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      "inviteId",
      "matchId",
      "revision",
      "hostPlayerId",
      "guestPlayerId",
      "hostMatch",
      "guestMatch",
    ]) &&
    isKey(value.inviteId) &&
    isKey(value.matchId) &&
    (0, rematches_js_1.parseInviteMatchIndex)(value.inviteId, value.matchId) !==
      null &&
    Number.isSafeInteger(value.revision) &&
    value.revision >= 0 &&
    isUid(value.hostPlayerId) &&
    (value.guestPlayerId === null ||
      (isUid(value.guestPlayerId) &&
        value.guestPlayerId !== value.hostPlayerId)) &&
    (value.hostMatch === null ||
      (0, game_sessions_js_1.isGameSessionMatch)(value.hostMatch)) &&
    (value.guestMatch === null ||
      (value.guestPlayerId !== null &&
        (0, game_sessions_js_1.isGameSessionMatch)(value.guestMatch)))
  );
}
function isReadMatchSyncResponse(value) {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["ok", "snapshot"]) &&
    value.ok === true &&
    isMatchSyncSnapshot(value.snapshot)
  );
}
function isMatchSyncMessage(value) {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["schemaVersion", "type", "snapshot"]) &&
    value.schemaVersion === 1 &&
    value.type === "snapshot" &&
    isMatchSyncSnapshot(value.snapshot)
  );
}
function isAppend(value) {
  return (
    value === null ||
    (isRecord(value) &&
      hasExactKeys(value, ["playerId", "from", "append", "fen"]) &&
      isUid(value.playerId) &&
      typeof value.from === "number" &&
      Number.isSafeInteger(value.from) &&
      value.from >= 0 &&
      value.from < match_protocol_js_1.MAX_MATCH_HISTORY_BYTES &&
      (0, match_protocol_js_1.isMatchHistoryWithinLimits)(value.append) &&
      value.append !== "" &&
      !value.append.startsWith("-") &&
      !value.append.endsWith("-") &&
      !value.append.includes("--") &&
      (0, game_sessions_js_1.isMoveFen)(value.fen))
  );
}
function isMatchSyncUpdate(value) {
  if (!isRecord(value)) return false;
  if (value.type === "snapshot") return isMatchSyncMessage(value);
  if (
    value.schemaVersion !== 2 ||
    !isKey(value.inviteId) ||
    !isKey(value.matchId) ||
    (0, rematches_js_1.parseInviteMatchIndex)(value.inviteId, value.matchId) ===
      null ||
    typeof value.revision !== "number" ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 0
  )
    return false;
  const keys = ["schemaVersion", "type", "inviteId", "matchId", "revision"];
  if (value.type === "revision") return hasExactKeys(value, keys);
  return (
    value.type === "delta" &&
    hasExactKeys(value, [...keys, "baseRevision", "host", "guest"]) &&
    value.revision > 0 &&
    value.baseRevision === value.revision - 1 &&
    isAppend(value.host) &&
    isAppend(value.guest) &&
    (value.host !== null || value.guest !== null) &&
    value.host?.playerId !== value.guest?.playerId
  );
}
function applyAppend(match, playerId, change) {
  if (!change) return match;
  if (
    !match ||
    match.status !== "active" ||
    change.playerId !== playerId ||
    match.flatMovesString.length !== change.from
  )
    return undefined;
  const flatMovesString = change.from
    ? `${match.flatMovesString}-${change.append}`
    : change.append;
  if (!(0, match_protocol_js_1.isMatchHistoryWithinLimits)(flatMovesString))
    return undefined;
  return { ...match, flatMovesString, fen: change.fen };
}
function applyMatchSyncDelta(previous, delta) {
  if (
    delta.inviteId !== previous.inviteId ||
    delta.matchId !== previous.matchId ||
    delta.baseRevision !== previous.revision ||
    delta.revision !== previous.revision + 1
  )
    return null;
  const hostMatch = applyAppend(
    previous.hostMatch,
    previous.hostPlayerId,
    delta.host,
  );
  const guestMatch = applyAppend(
    previous.guestMatch,
    previous.guestPlayerId,
    delta.guest,
  );
  if (hostMatch === undefined || guestMatch === undefined) return null;
  return { ...previous, revision: delta.revision, hostMatch, guestMatch };
}
