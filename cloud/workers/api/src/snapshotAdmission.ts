import { INVITE_METADATA_REFRESH_MS } from "@mons/shared/invite-metadata";
import { INVITE_WAGERS_REFRESH_MS } from "@mons/shared/invite-wagers";
import { MATCH_SYNC_REFRESH_MS } from "@mons/shared/match-sync";
import type { MatchSyncReadResult } from "./matchSync.ts";
import type { RoomInviteRead } from "./applicationAdmissions.ts";

export const MAX_SNAPSHOT_ATTEMPTS = 3;

export class SnapshotRetryExhausted extends Error {
  constructor(source: "invite" | "match-sync") {
    super(`${source}-source-kept-changing`);
  }
}

// Only a superseded snapshot retries. Rejections, exceptions and upgrades are final.
export async function admitSnapshot<T>(
  attempt: (fresh: boolean) => Promise<T | null>,
  exhausted: () => T,
): Promise<T> {
  for (let index = 0; index < MAX_SNAPSHOT_ATTEMPTS; index++) {
    const result = await attempt(index !== 0);
    if (result !== null) return result;
  }
  return exhausted();
}

export function inviteReadIsCurrent(
  planned: RoomInviteRead & { startedAt: number },
  current: RoomInviteRead,
  now: number,
): boolean {
  return (
    planned.inviteId === current.inviteId &&
    planned.refreshGeneration === current.refreshGeneration &&
    planned.invalidationGeneration === current.invalidationGeneration &&
    metadataIsFresh(planned.startedAt, now)
  );
}

export function metadataIsFresh(checkedAt: number, now: number): boolean {
  return now - checkedAt < INVITE_METADATA_REFRESH_MS;
}

export function wagersAreFresh(
  read: {
    startedAt: number;
    metadata: { version: number };
    wagers: { status: "ok" | "missing" | "invalid" | "unavailable" };
  },
  current: { version: number } | null,
  now: number,
): boolean {
  return (
    read.metadata.version === current?.version &&
    (read.wagers.status !== "ok" ||
      now - read.startedAt < INVITE_WAGERS_REFRESH_MS)
  );
}

export type CurrentMatch = Extract<MatchSyncReadResult, { status: "ok" }>;

export function recentMatchSnapshot(
  read: {
    result?: CurrentMatch;
    checkedAt: number;
    inviteGeneration: number;
    pending?: Promise<MatchSyncReadResult>;
  },
  inviteGeneration: number,
  now: number,
  metadataRevision?: number,
): CurrentMatch | null {
  if (
    read.pending ||
    !read.result ||
    read.inviteGeneration !== inviteGeneration ||
    now - read.checkedAt >= MATCH_SYNC_REFRESH_MS ||
    (metadataRevision !== undefined &&
      read.result.metadata.snapshot.revision !== metadataRevision)
  )
    return null;
  return read.result;
}
