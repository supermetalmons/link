import type { InviteDocument } from "@mons/shared/invite-records";
import {
  getLatestApprovedRematchIndex,
  parseInviteMatchIndex,
} from "@mons/shared/rematches";

export { registeredInviteMatchIndex } from "@mons/shared/rematches";

export function matchRegistration(
  inviteId: string,
  matchId: string,
  invite: InviteDocument,
) {
  const index = parseInviteMatchIndex(inviteId, matchId);
  if (index === null) return null;
  if (index === 0) return "approved";
  const host = invite.hostRematches.indices;
  const guest = invite.guestRematches.indices;
  // Validated indices are positive and strictly increasing, so last === length rules out gaps.
  if (
    (host.at(-1) ?? 0) === host.length &&
    (guest.at(-1) ?? 0) === guest.length
  ) {
    if (index > Math.max(host.length, guest.length)) return null;
    return index <= Math.min(host.length, guest.length)
      ? "approved"
      : "unapproved";
  }
  if (!host.includes(index) && !guest.includes(index)) return null;
  return index <= getLatestApprovedRematchIndex(invite)
    ? "approved"
    : "unapproved";
}

export function isRegisteredMatch(
  invite: InviteDocument,
  inviteId: string,
  matchId: string,
): boolean {
  return matchRegistration(inviteId, matchId, invite) !== null;
}
