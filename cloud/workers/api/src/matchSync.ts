import {
  normalizeMatchSnapshot,
  isMoveHistoryPrefix,
  type GameSessionMatch,
} from "@mons/shared/game-sessions";
import {
  MATCH_SYNC_MAX_MESSAGE_BYTES,
  isMatchSyncSnapshot,
  type MatchSyncSnapshot,
  type MatchWireSnapshot,
  type PlayerDelta,
} from "@mons/shared/match-sync";
import { registeredInviteMatchIndex } from "./inviteMatchPolicy.ts";
import { isSafeRecordKey } from "./recordKeys.ts";
import type { InviteMetadataReadResult } from "./inviteMetadata.ts";

export type MatchSyncMetadata = Extract<
  InviteMetadataReadResult,
  { status: "ok" }
>;

export type MatchSyncReadResult<
  Snapshot extends MatchWireSnapshot = MatchSyncSnapshot,
> =
  | {
      status: "ok";
      snapshot: Snapshot;
      metadata: MatchSyncMetadata;
      unsealed?: true;
    }
  | { status: "missing"; latestMetadata?: InviteMetadataReadResult }
  | { status: "invalid" };

export type MatchWireReadResult = MatchSyncReadResult<MatchWireSnapshot>;
export type MatchSyncReadOptions = {
  ordered?: boolean;
  fresh?: boolean;
  metadataOnMissing?: boolean;
  checkResult?: boolean;
};

export function isRegisteredSyncMatch(
  metadata: MatchSyncMetadata,
  matchId: string,
): boolean {
  if (matchId !== matchId.trim() || !isSafeRecordKey(matchId)) return false;
  return (
    registeredInviteMatchIndex(
      metadata.snapshot.inviteId,
      matchId,
      metadata.snapshot,
    ) !== null
  );
}

function normalizeSourceMatch(value: unknown): GameSessionMatch | null {
  if (value === null) return null;
  const match = normalizeMatchSnapshot(value);
  if (!match) throw new Error("match-sync-source-invalid");
  return match;
}

export function createMatchSyncSnapshot(
  metadata: MatchSyncMetadata,
  matchId: string,
  hostValue: unknown,
  guestValue: unknown,
): MatchSyncSnapshot {
  const snapshot: MatchSyncSnapshot = {
    inviteId: metadata.snapshot.inviteId,
    matchId,
    revision: 0,
    hostPlayerId: metadata.snapshot.hostId,
    guestPlayerId: metadata.snapshot.guestId,
    hostMatch: normalizeSourceMatch(hostValue),
    guestMatch:
      metadata.snapshot.guestId === null
        ? null
        : normalizeSourceMatch(guestValue),
  };
  if (!isMatchSyncSnapshot(snapshot))
    throw new Error("match-sync-snapshot-invalid");
  return snapshot;
}

export function encodeMatchSyncSnapshot(snapshot: MatchSyncSnapshot) {
  const snapshotJson = JSON.stringify(snapshot);
  const message = `{"schemaVersion":1,"type":"snapshot","snapshot":${snapshotJson}}`;
  const bytes = new TextEncoder().encode(message).byteLength;
  if (bytes > MATCH_SYNC_MAX_MESSAGE_BYTES)
    throw new Error("match-sync-snapshot-invalid");
  return { snapshotJson, message, bytes };
}

function matchAppend(
  playerId: string | null,
  previous: GameSessionMatch | null,
  next: GameSessionMatch | null,
): PlayerDelta["host"] | undefined {
  if (!previous || !next) return previous === next ? null : undefined;
  if (
    !playerId ||
    previous.schemaVersion !== next.schemaVersion ||
    previous.version !== next.version ||
    previous.color !== next.color ||
    previous.emojiId !== next.emojiId ||
    previous.aura !== next.aura ||
    previous.gameVariant !== next.gameVariant ||
    previous.status !== next.status ||
    JSON.stringify(previous.timer) !== JSON.stringify(next.timer)
  )
    return undefined;
  const history = previous.flatMovesString;
  if (history === next.flatMovesString)
    return previous.fen === next.fen ? null : undefined;
  if (
    next.status !== "active" ||
    !isMoveHistoryPrefix(history, next.flatMovesString) ||
    next.flatMovesString.startsWith("-") ||
    next.flatMovesString.endsWith("-") ||
    next.flatMovesString.includes("--")
  )
    return undefined;
  const append = next.flatMovesString.slice(history ? history.length + 1 : 0);
  return { playerId, from: history.length, append, fen: next.fen };
}

export function createMatchSyncDelta(
  previous: MatchSyncSnapshot,
  next: MatchSyncSnapshot,
): PlayerDelta | null {
  if (
    previous.inviteId !== next.inviteId ||
    previous.matchId !== next.matchId ||
    previous.hostPlayerId !== next.hostPlayerId ||
    previous.guestPlayerId !== next.guestPlayerId ||
    next.revision !== previous.revision + 1
  )
    return null;
  const host = matchAppend(
    next.hostPlayerId,
    previous.hostMatch,
    next.hostMatch,
  );
  const guest = matchAppend(
    next.guestPlayerId,
    previous.guestMatch,
    next.guestMatch,
  );
  if (host === undefined || guest === undefined || (!host && !guest))
    return null;
  return {
    schemaVersion: 2,
    type: "delta",
    inviteId: next.inviteId,
    matchId: next.matchId,
    baseRevision: previous.revision,
    revision: next.revision,
    host,
    guest,
  };
}
