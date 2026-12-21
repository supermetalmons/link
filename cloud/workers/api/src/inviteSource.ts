import type { InviteDocument } from "@mons/shared/invite-records";
import { INVITE_METADATA_REFRESH_MS } from "@mons/shared/invite-metadata";
import { takeAdmittedRoomInvite } from "./applicationExecution.ts";
import type { RoomInviteRead } from "./applicationAdmissions.ts";
import {
  parseGuardedInviteRead,
  readGuardedInvite,
} from "./automatchReadD1.ts";
import {
  assertGameSessionResourceAvailable,
  assertNoGameSessionResourceTransition,
} from "./gameSessionTransitions.ts";

export function createInviteSourceReader(
  env: Pick<Env, "PROFILE_GAMES_DB">,
): (inviteId: string, read?: RoomInviteRead) => Promise<InviteDocument | null> {
  const db = env.PROFILE_GAMES_DB;
  return async (inviteId, read) => {
    const admitted = takeAdmittedRoomInvite();
    if (
      admitted &&
      read &&
      admitted.inviteId === inviteId &&
      admitted.refreshGeneration === read.refreshGeneration &&
      admitted.invalidationGeneration === read.invalidationGeneration &&
      Date.now() - admitted.startedAt < INVITE_METADATA_REFRESH_MS
    ) {
      const source = parseGuardedInviteRead(inviteId, "room", admitted.results);
      const current = await db
        .withSession("first-primary")
        .prepare(
          `SELECT EXISTS (
             SELECT 1 FROM game_session_transition_resources_canonical WHERE resource_key = ?1
           ) AS pending, COALESCE((
             SELECT revision FROM invite_sources_canonical WHERE invite_id = ?1
           ), 0) AS revision`,
        )
        .bind(inviteId)
        .first<{ pending: number; revision: number }>();
      assertNoGameSessionResourceTransition(current?.pending);
      if (
        current?.pending === 0 &&
        current.revision === source.revision &&
        Date.now() - admitted.startedAt < INVITE_METADATA_REFRESH_MS
      )
        return source.invite;
    }
    const { invite } = await readGuardedInvite(db, inviteId, "room");
    await assertGameSessionResourceAvailable(db, inviteId);
    return invite;
  };
}
