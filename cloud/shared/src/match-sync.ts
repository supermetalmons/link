import {
  isGameSessionMatch,
  isMoveFen,
  type GameSessionMatch,
} from "./game-sessions.ts";
import { normalizeRecordKey } from "./ids.ts";
import {
  MAX_MATCH_HISTORY_BYTES,
  isMatchHistoryWithinLimits,
} from "./match-protocol.ts";
import { parseInviteMatchIndex } from "./rematches.ts";

export type MatchSyncSnapshot = {
  inviteId: string;
  matchId: string;
  revision: number;
  hostPlayerId: string;
  guestPlayerId: string | null;
  hostMatch: GameSessionMatch | null;
  guestMatch: GameSessionMatch | null;
};

export type ReadMatchSyncResponse = {
  ok: true;
  snapshot: MatchSyncSnapshot;
  unsealed?: true;
};

export type MatchSyncMessage = {
  schemaVersion: 1;
  type: "snapshot";
  snapshot: MatchSyncSnapshot;
};

type MatchAppend = {
  playerId: string;
  from: number;
  append: string;
  fen: string;
};

export type MatchSyncRevision = {
  schemaVersion: 2;
  type: "revision";
  inviteId: string;
  matchId: string;
  revision: number;
};

export type MatchSyncDelta = Omit<MatchSyncRevision, "type"> & {
  type: "delta";
  baseRevision: number;
  host: MatchAppend | null;
  guest: MatchAppend | null;
};

export type MatchSyncUpdate =
  MatchSyncMessage | MatchSyncDelta | MatchSyncRevision;

const MATCH_SYNC_LEGACY_SOCKET_PROTOCOL = "mons-match-sync-v1";
const MATCH_SYNC_SOCKET_PROTOCOL = "mons-match-sync-v2";
const MATCH_SYNC_MAX_MESSAGE_BYTES: number = 1024 * 1024 + 16 * 1024;
const MATCH_SYNC_REFRESH_MS = 1000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const hasExactKeys = (value: object, keys: readonly string[]): boolean =>
  Object.keys(value).length === keys.length &&
  Object.keys(value).every((key) => keys.includes(key));
const isKey = (value: unknown): value is string =>
  typeof value === "string" && normalizeRecordKey(value) === value;
const isUid = (value: unknown): value is string =>
  isKey(value) && value.length <= 128;

function isMatchSyncSnapshot(value: unknown): value is MatchSyncSnapshot {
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
    parseInviteMatchIndex(value.inviteId, value.matchId) !== null &&
    Number.isSafeInteger(value.revision) &&
    (value.revision as number) >= 0 &&
    isUid(value.hostPlayerId) &&
    (value.guestPlayerId === null ||
      (isUid(value.guestPlayerId) &&
        value.guestPlayerId !== value.hostPlayerId)) &&
    (value.hostMatch === null || isGameSessionMatch(value.hostMatch)) &&
    (value.guestMatch === null ||
      (value.guestPlayerId !== null && isGameSessionMatch(value.guestMatch)))
  );
}

function isReadMatchSyncResponse(
  value: unknown,
): value is ReadMatchSyncResponse {
  return (
    isRecord(value) &&
    (hasExactKeys(value, ["ok", "snapshot"]) ||
      (value.unsealed === true &&
        hasExactKeys(value, ["ok", "snapshot", "unsealed"]))) &&
    value.ok === true &&
    isMatchSyncSnapshot(value.snapshot)
  );
}

function isMatchSyncMessage(value: unknown): value is MatchSyncMessage {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["schemaVersion", "type", "snapshot"]) &&
    value.schemaVersion === 1 &&
    value.type === "snapshot" &&
    isMatchSyncSnapshot(value.snapshot)
  );
}

function isAppend(value: unknown): value is MatchAppend | null {
  return (
    value === null ||
    (isRecord(value) &&
      hasExactKeys(value, ["playerId", "from", "append", "fen"]) &&
      isUid(value.playerId) &&
      typeof value.from === "number" &&
      Number.isSafeInteger(value.from) &&
      value.from >= 0 &&
      value.from < MAX_MATCH_HISTORY_BYTES &&
      isMatchHistoryWithinLimits(value.append) &&
      value.append !== "" &&
      !value.append.startsWith("-") &&
      !value.append.endsWith("-") &&
      !value.append.includes("--") &&
      isMoveFen(value.fen))
  );
}

export function isMatchSyncUpdate(value: unknown): value is MatchSyncUpdate {
  if (!isRecord(value)) return false;
  if (value.type === "snapshot") return isMatchSyncMessage(value);
  if (
    value.schemaVersion !== 2 ||
    !isKey(value.inviteId) ||
    !isKey(value.matchId) ||
    parseInviteMatchIndex(value.inviteId, value.matchId) === null ||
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

function applyAppend(
  match: GameSessionMatch | null,
  playerId: string | null,
  change: MatchAppend | null,
): GameSessionMatch | null | undefined {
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
  if (!isMatchHistoryWithinLimits(flatMovesString)) return undefined;
  return { ...match, flatMovesString, fen: change.fen };
}

export function applyMatchSyncDelta(
  previous: MatchSyncSnapshot,
  delta: MatchSyncDelta,
): MatchSyncSnapshot | null {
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

export {
  MATCH_SYNC_LEGACY_SOCKET_PROTOCOL,
  MATCH_SYNC_SOCKET_PROTOCOL,
  MATCH_SYNC_MAX_MESSAGE_BYTES,
  MATCH_SYNC_REFRESH_MS,
  isMatchSyncSnapshot,
  isReadMatchSyncResponse,
  isMatchSyncMessage,
};
