import {
  inviteRematchState,
  type InviteDocument,
} from "@mons/shared/invite-records";
import { registeredInviteMatchIndex } from "@mons/shared/rematches";

export { registeredInviteMatchIndex };

export function isRegisteredMatch(
  invite: InviteDocument,
  inviteId: string,
  matchId: string,
): boolean {
  return (
    registeredInviteMatchIndex(
      inviteId,
      matchId,
      inviteRematchState(invite),
    ) !== null
  );
}
