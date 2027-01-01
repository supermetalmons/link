import { parseInviteMatchIndex } from "@mons/shared/rematches";
import { isSessionId } from "@mons/shared/session-auth";
import { isCanonicalLoginUid, isSafeRecordKey } from "./recordKeys.ts";
import type { SocketSession } from "./socketSession.ts";
import { isParticipantSocketTag, type SocketRole } from "./socketTags.ts";

export type InviteChannel = "metadata" | "wagers";
type InviteAttachment = {
  inviteId: string;
  role: SocketRole;
  actorUid: string | null;
} & SocketSession;
export type InviteSocketAttachment = InviteAttachment & {
  schemaVersion: 1;
  channel: InviteChannel;
};
export type MatchSocketAttachment = InviteAttachment & {
  roundVersion?: 3;
  schemaVersion: 1 | 2;
  channel: "matches";
  matchId: string;
};
export type GameSocketAttachment = InviteAttachment & {
  roundVersion?: 3;
  channel: "game";
  matchId: string;
  hostId: string;
  guestId: string;
} & ({ schemaVersion: 1 } | { schemaVersion: 2; loginUid: string | null });
type ReactionSocketAttachment = {
  channel: "reaction";
  schemaVersion: 2;
  matchId: string;
} & SocketSession;
type EventSocketAttachment = {
  channel: "events";
  schemaVersion: 1;
  eventId: string;
  uid: string;
} & Extract<SocketSession, { authenticated: true }>;
export type RoomSocketAttachment =
  | InviteSocketAttachment
  | MatchSocketAttachment
  | GameSocketAttachment
  | ReactionSocketAttachment
  | EventSocketAttachment;
export type SocketAttachment = RoomSocketAttachment | null;
export type SocketMatchKey = string | null;
export type SocketInviteKey = string | null;

export function decodeSocketAttachment(value: unknown): SocketAttachment {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return null;
  const row = Object.fromEntries(Object.entries(value));
  const session: SocketSession | null =
    row.authenticated === false
      ? { authenticated: false }
      : row.authenticated === true &&
          isSessionId(row.sid) &&
          typeof row.authExpiresAtMs === "number" &&
          Number.isSafeInteger(row.authExpiresAtMs) &&
          row.authExpiresAtMs > 0
        ? {
            authenticated: true,
            sid: row.sid,
            authExpiresAtMs: row.authExpiresAtMs,
          }
        : null;
  if (!session) return null;
  const sessionKeys = session.authenticated
    ? ["authenticated", "sid", "authExpiresAtMs"]
    : ["authenticated"];
  const ordered =
    row.schemaVersion === 2 &&
    (row.channel === "game" || row.channel === "matches") &&
    row.roundVersion === 3;
  const keys =
    row.channel === "reaction"
      ? ["channel", "schemaVersion", "matchId", ...sessionKeys]
      : row.channel === "events"
        ? ["channel", "schemaVersion", "eventId", "uid", ...sessionKeys]
        : [
            "channel",
            "schemaVersion",
            "inviteId",
            "role",
            "actorUid",
            ...(ordered ? ["roundVersion"] : []),
            ...sessionKeys,
            ...(row.channel === "game"
              ? [
                  "matchId",
                  "hostId",
                  "guestId",
                  ...(row.schemaVersion === 2 ? ["loginUid"] : []),
                ]
              : row.channel === "matches"
                ? ["matchId"]
                : []),
          ];
  if (
    Object.keys(row).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(row, key))
  )
    return null;
  if (row.channel === "reaction")
    return row.schemaVersion === 2 && isSafeRecordKey(row.matchId)
      ? {
          channel: row.channel,
          schemaVersion: 2,
          matchId: row.matchId,
          ...session,
        }
      : null;
  if (row.channel === "events")
    return row.schemaVersion === 1 &&
      session.authenticated &&
      isSafeRecordKey(row.eventId) &&
      row.eventId === row.eventId.trim() &&
      isCanonicalLoginUid(row.uid)
      ? {
          channel: row.channel,
          schemaVersion: 1,
          eventId: row.eventId,
          uid: row.uid,
          ...session,
        }
      : null;
  if (
    (row.channel !== "game" &&
      row.channel !== "matches" &&
      row.channel !== "metadata" &&
      row.channel !== "wagers") ||
    (row.schemaVersion !== 1 &&
      (row.schemaVersion !== 2 ||
        (row.channel !== "game" && row.channel !== "matches"))) ||
    !isSafeRecordKey(row.inviteId) ||
    (row.role !== "host" && row.role !== "guest" && row.role !== "spectator") ||
    (row.role === "spectator"
      ? row.actorUid !== null
      : !session.authenticated || !isCanonicalLoginUid(row.actorUid))
  )
    return null;
  const actorUid = typeof row.actorUid === "string" ? row.actorUid : null;
  if (row.channel === "game") {
    if (
      row.inviteId !== row.inviteId.trim() ||
      !isSafeRecordKey(row.matchId) ||
      row.matchId !== row.matchId.trim() ||
      parseInviteMatchIndex(row.inviteId, row.matchId) === null ||
      !isCanonicalLoginUid(row.hostId) ||
      !isCanonicalLoginUid(row.guestId) ||
      row.hostId === row.guestId ||
      (row.role === "host" && actorUid !== row.hostId) ||
      (row.role === "guest" && actorUid !== row.guestId)
    )
      return null;
    if (
      row.schemaVersion === 2 &&
      (row.role === "spectator"
        ? row.loginUid !== null
        : !isCanonicalLoginUid(row.loginUid))
    )
      return null;
    return {
      channel: row.channel,
      ...(ordered && { roundVersion: 3 as const }),
      ...(row.schemaVersion === 2
        ? {
            schemaVersion: 2 as const,
            loginUid: typeof row.loginUid === "string" ? row.loginUid : null,
          }
        : { schemaVersion: 1 as const }),
      inviteId: row.inviteId,
      matchId: row.matchId,
      hostId: row.hostId,
      guestId: row.guestId,
      role: row.role,
      actorUid,
      ...session,
    };
  }
  if (row.channel === "matches")
    return isSafeRecordKey(row.matchId)
      ? {
          channel: row.channel,
          schemaVersion: row.schemaVersion,
          ...(ordered && { roundVersion: 3 as const }),
          inviteId: row.inviteId,
          matchId: row.matchId,
          role: row.role,
          actorUid,
          ...session,
        }
      : null;
  return {
    channel: row.channel,
    schemaVersion: 1,
    inviteId: row.inviteId,
    role: row.role,
    actorUid,
    ...session,
  };
}
export function readSocketAttachment(
  socket: Pick<WebSocket, "deserializeAttachment">,
): SocketAttachment {
  try {
    return decodeSocketAttachment(socket.deserializeAttachment());
  } catch {
    return null;
  }
}
export function readOptionalSocketAttachment(
  socket: Pick<WebSocket, "deserializeAttachment"> | undefined,
): SocketAttachment {
  return socket ? readSocketAttachment(socket) : null;
}
export function socketAttachmentChannel(
  value: SocketAttachment,
): RoomSocketAttachment["channel"] | null {
  return value?.channel ?? null;
}
export function socketAttachmentV2(value: SocketAttachment): value is (
  GameSocketAttachment | MatchSocketAttachment
) & {
  schemaVersion: 2;
} {
  return (
    (value?.channel === "matches" || value?.channel === "game") &&
    value.schemaVersion === 2
  );
}
export function isMatchAttachment(value: SocketAttachment): boolean {
  return value?.channel === "matches" || value?.channel === "game";
}
export function isInviteChannel(value: SocketAttachment): boolean {
  const channel = socketAttachmentChannel(value);
  return channel === "metadata" || channel === "wagers" || channel === "game";
}
export function isReactionAttachment(value: SocketAttachment): boolean {
  return value?.channel === "reaction" || value?.channel === "game";
}
export function socketAttachmentSchemaVersion(
  value: SocketAttachment,
): 1 | 2 | null {
  return value?.schemaVersion ?? null;
}
export function socketAttachmentMatchKey(
  value: SocketAttachment,
): SocketMatchKey {
  return value && "matchId" in value ? value.matchId : null;
}
export function readSocketMatchGroupKey(
  socket: Pick<WebSocket, "deserializeAttachment">,
): SocketMatchKey {
  return socketAttachmentMatchKey(readSocketAttachment(socket));
}
export function socketAttachmentInviteKey(
  value: SocketAttachment,
): SocketInviteKey {
  return value && "inviteId" in value ? value.inviteId : null;
}
export function socketAttachmentMatches(
  value: SocketAttachment,
  matchId: SocketMatchKey,
): boolean {
  return value !== null && "matchId" in value && value.matchId === matchId;
}
export function unsupportedReactionAttachment(
  value: SocketAttachment,
): boolean {
  return value === null;
}
export function socketAttachmentRequiresSession(
  value: SocketAttachment,
  tags: () => string[],
): boolean {
  return value?.authenticated === true || tags().some(isParticipantSocketTag);
}
export function socketAttachmentSessionCurrent(
  value: SocketAttachment,
): boolean {
  return value?.authenticated === true && value.authExpiresAtMs > Date.now();
}
export function nextSocketAttachmentExpiry(
  next: number | null,
  value: SocketAttachment,
): number | null {
  return value?.authenticated === true
    ? Math.min(next ?? Infinity, value.authExpiresAtMs)
    : next;
}

export type InviteSocketAccess = Pick<
  InviteSocketAttachment,
  "role" | "actorUid" | "authenticated"
>;
export type InviteSocketAccessSource = {
  snapshot: { hostId: string; guestId: string | null };
  passwordProtected: boolean;
};
export function socketCanReceiveInvite(
  attachment: InviteSocketAccess | SocketAttachment,
  source: InviteSocketAccessSource,
): boolean {
  if (attachment === null || !("role" in attachment)) return false;
  if (
    "channel" in attachment &&
    attachment.channel === "game" &&
    (source.snapshot.hostId !== attachment.hostId ||
      source.snapshot.guestId !== attachment.guestId)
  )
    return false;
  if (attachment.role === "host")
    return (
      attachment.authenticated && attachment.actorUid === source.snapshot.hostId
    );
  if (attachment.role === "guest")
    return (
      attachment.authenticated &&
      source.snapshot.guestId !== null &&
      attachment.actorUid === source.snapshot.guestId
    );
  return (
    source.snapshot.guestId !== null ||
    (attachment.authenticated && !source.passwordProtected)
  );
}
export function untrimmedSocketInviteKey(inviteId: SocketInviteKey): boolean {
  return inviteId === null || inviteId !== inviteId.trim();
}
export function untrimmedSocketMatchKey(matchId: SocketMatchKey): boolean {
  return matchId === null || matchId !== matchId.trim();
}
export function socketMatchKeyBinding(matchId: SocketMatchKey): string | null {
  return matchId;
}
