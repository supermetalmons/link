import type { InviteDocument } from "@mons/shared/invite-records";
import { readGuardedInvite } from "./automatchReadD1.ts";
import { assertGameSessionResourceAvailable } from "./gameSessionTransitions.ts";

export function createInviteSourceReader(
  env: Pick<Env, "PROFILE_GAMES_DB">,
): (inviteId: string) => Promise<InviteDocument | null> {
  const db = env.PROFILE_GAMES_DB;
  return async (inviteId) => {
    const { invite } = await readGuardedInvite(db, inviteId, "room");
    await assertGameSessionResourceAvailable(db, inviteId);
    return invite;
  };
}
