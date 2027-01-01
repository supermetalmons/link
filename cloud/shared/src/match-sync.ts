import {
  appendRoundActions,
  isRoundAppend,
  projectRound,
  type OrderedHistory,
  type RoundDelta,
  type RoundSnapshot,
} from "./round-sync.ts";
import {
  isGameSessionMatch,
  isMoveFen,
  type GameSessionMatch,
} from "./game-sessions.ts";
import { normalizeRecordKey } from "./ids.ts";
import {
  MAX_MATCH_HISTORY_BYTES,
  MAX_MATCH_HISTORY_ENTRIES,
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
  ordered?: OrderedHistory;
};

export type MatchWireSnapshot = MatchSyncSnapshot | RoundSnapshot;
export type ReadMatchSyncResponse<
  T extends MatchWireSnapshot = MatchSyncSnapshot,
> = {
  ok: true;
  snapshot: T;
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

export type PlayerDelta = Omit<MatchSyncRevision, "type"> & {
  type: "delta";
  baseRevision: number;
  host: MatchAppend | null;
  guest: MatchAppend | null;
};

export type MatchSyncDelta = PlayerDelta | RoundDelta;
export type MatchSyncUpdate =
  | MatchSyncMessage
  | { schemaVersion: 3; type: "snapshot"; snapshot: RoundSnapshot }
  | MatchSyncDelta
  | MatchSyncRevision;
export const ROUND_SYNC_SOCKET_PROTOCOL = "mons-match-sync-v3";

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

function validSnapshotIdentity(value: Record<string, unknown>) {
  return (
    isKey(value.inviteId) &&
    isKey(value.matchId) &&
    parseInviteMatchIndex(value.inviteId, value.matchId) !== null &&
    Number.isSafeInteger(value.revision) &&
    (value.revision as number) >= 0 &&
    isUid(value.hostPlayerId) &&
    (value.guestPlayerId === null ||
      (isUid(value.guestPlayerId) &&
        value.guestPlayerId !== value.hostPlayerId))
  );
}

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
    validSnapshotIdentity(value) &&
    (value.hostMatch === null || isGameSessionMatch(value.hostMatch)) &&
    (value.guestMatch === null ||
      (value.guestPlayerId !== null && isGameSessionMatch(value.guestMatch)))
  );
}

function isOrderedSnapshot(value: unknown): value is RoundSnapshot {
  if (
    !isRecord(value) ||
    value.schemaVersion !== 3 ||
    !hasExactKeys(value, [
      "schemaVersion",
      "inviteId",
      "matchId",
      "revision",
      "hostPlayerId",
      "guestPlayerId",
      "hostMatch",
      "guestMatch",
      "actions",
      "checkpoint",
      "result",
    ])
  )
    return false;
  return validSnapshotIdentity(value) && projectRound(value) !== null;
}

export function isMatchWireSnapshot(
  value: unknown,
): value is MatchWireSnapshot {
  return isMatchSyncSnapshot(value) || isOrderedSnapshot(value);
}

export function materializeMatch(value: MatchWireSnapshot): MatchSyncSnapshot {
  if (!("schemaVersion" in value)) return value;
  const snapshot = projectRound(value);
  if (!snapshot) throw new TypeError("invalid-ordered-round");
  return snapshot;
}

function isReadMatchSyncResponse(
  value: unknown,
): value is ReadMatchSyncResponse<MatchWireSnapshot> {
  return (
    isRecord(value) &&
    (hasExactKeys(value, ["ok", "snapshot"]) ||
      (value.unsealed === true &&
        hasExactKeys(value, ["ok", "snapshot", "unsealed"]))) &&
    value.ok === true &&
    isMatchWireSnapshot(value.snapshot)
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
  if (value.type === "snapshot")
    return (
      isMatchSyncMessage(value) ||
      (value.schemaVersion === 3 &&
        hasExactKeys(value, ["schemaVersion", "type", "snapshot"]) &&
        isOrderedSnapshot(value.snapshot))
    );
  if (
    (value.schemaVersion !== 2 && value.schemaVersion !== 3) ||
    !isKey(value.inviteId) ||
    !isKey(value.matchId) ||
    parseInviteMatchIndex(value.inviteId, value.matchId) === null ||
    typeof value.revision !== "number" ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 0
  )
    return false;
  const keys = ["schemaVersion", "type", "inviteId", "matchId", "revision"];
  if (value.schemaVersion === 3)
    return (
      value.type === "delta" &&
      hasExactKeys(value, [
        ...keys,
        "baseRevision",
        "playerId",
        "from",
        "append",
        "checkpoint",
      ]) &&
      value.revision > 0 &&
      value.baseRevision === value.revision - 1 &&
      isUid(value.playerId) &&
      typeof value.from === "number" &&
      Number.isSafeInteger(value.from) &&
      value.from >= 0 &&
      value.from < 2 * MAX_MATCH_HISTORY_ENTRIES &&
      isRoundAppend(value.append) &&
      isMoveFen(value.checkpoint)
    );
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

function applyRoundDelta(
  previous: MatchSyncSnapshot,
  delta: RoundDelta,
): MatchSyncSnapshot | null {
  const { hostMatch, guestMatch, ordered } = previous;
  if (
    !hostMatch ||
    !guestMatch ||
    !ordered ||
    ordered.result ||
    delta.from !== ordered.count ||
    !isRoundAppend(delta.append) ||
    !isMoveFen(delta.checkpoint)
  )
    return null;
  const host = hostMatch.color === ordered.next;
  if (
    delta.playerId !== (host ? previous.hostPlayerId : previous.guestPlayerId)
  )
    return null;
  const actor = host ? hostMatch : guestMatch;
  const ends = delta.append.endsWith("|");
  const moves = ends ? delta.append.slice(0, -1) : delta.append;
  const flatMovesString = actor.flatMovesString
    ? actor.flatMovesString + "-" + moves
    : moves;
  if (!isMatchHistoryWithinLimits(flatMovesString)) return null;
  const match = { ...actor, flatMovesString, fen: delta.checkpoint };

  return {
    ...previous,
    revision: delta.revision,
    hostMatch: host ? match : hostMatch,
    guestMatch: host ? guestMatch : match,
    ordered: {
      ...appendRoundActions(
        ordered.actions,
        ordered.next,
        ordered.count,
        delta.append,
      ),
      result: null,
    },
  };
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
  if (delta.schemaVersion === 3) return applyRoundDelta(previous, delta);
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
  const { ordered: _ordered, ...pair } = previous;
  return { ...pair, revision: delta.revision, hostMatch, guestMatch };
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
