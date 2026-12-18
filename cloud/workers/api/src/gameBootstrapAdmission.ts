import type { InviteDocument } from "@mons/shared/invite-records";
import { readGuardedInvite } from "./automatchReadD1.ts";

export async function readGameBootstrapAdmission(
  db: D1Database,
  inviteId: string,
  signal: AbortSignal,
): Promise<InviteDocument | null> {
  return (await readGuardedInvite(db, inviteId, "metadata", signal)).invite;
}
