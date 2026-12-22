import {
  isInviteChannel,
  isReactionAttachment,
  readSocketAttachment,
  type InviteChannel,
} from "./socketAttachmentRecords.ts";
import type { SocketSessions } from "./socketSession.ts";
import {
  PARTICIPANT_SOCKET_TAGS,
  channelSocketTag,
  roleSocketTag,
  spectatorIpSocketTag,
  type SocketChannel,
  type SocketRole,
} from "./socketTags.ts";

export const MAX_INVITE_REACTION_SOCKETS = 256;
export const MAX_INVITE_REACTION_SPECTATORS = 248;
export const MAX_INVITE_REACTION_SPECTATORS_PER_IP = 8;
export const MAX_INVITE_REACTION_SOCKETS_PER_PARTICIPANT = 4;
const MAX_INVITE_ROOM_SOCKETS = 512;
const MAX_INVITE_ROOM_SPECTATOR_SOCKETS =
  MAX_INVITE_ROOM_SOCKETS -
  PARTICIPANT_SOCKET_TAGS.length * MAX_INVITE_REACTION_SOCKETS_PER_PARTICIPANT;

const GAME_CHANNELS = ["matches", "metadata", "wagers", "reaction"] as const;

export type SocketCapacityCheck = (
  channel: SocketChannel | "game",
  role: SocketRole,
  ip: string,
) => boolean;

export function createSocketCapacityCheck(
  ctx: Pick<DurableObjectState, "getWebSockets">,
  sessions: Pick<SocketSessions, "activeAttachment">,
): SocketCapacityCheck {
  return (target, role, ip) => {
    const inspected =
      target === "game"
        ? new Map<WebSocket, { active: boolean; reaction: boolean }>()
        : null;
    const activeInvite = (socket: WebSocket) => {
      if (!inspected)
        return !!sessions.activeAttachment(socket, isInviteChannel);
      const cached = inspected.get(socket);
      if (cached) return cached.active;
      const attachment = readSocketAttachment(socket);
      const active = !!sessions.activeAttachment(
        socket,
        isInviteChannel,
        attachment,
      );
      inspected.set(socket, {
        active,
        reaction: isReactionAttachment(attachment),
      });
      return active;
    };
    const inviteCount = (channel: InviteChannel) =>
      ctx.getWebSockets(channelSocketTag(channel)).filter(activeInvite).length;

    const directCount =
      target === "metadata" || target === "wagers" ? inviteCount(target) : null;
    const all = ctx.getWebSockets();
    if (!all.length) return false;
    if (all.length >= MAX_INVITE_ROOM_SOCKETS) return true;

    let participantCounts: Map<string, number> | undefined;
    if (
      role === "spectator" &&
      all.length >= MAX_INVITE_ROOM_SPECTATOR_SOCKETS
    ) {
      participantCounts = new Map();
      const participants = new Set<WebSocket>();
      for (const tag of PARTICIPANT_SOCKET_TAGS) {
        const sockets = ctx.getWebSockets(tag);
        participantCounts.set(tag, sockets.length);
        for (const socket of sockets) participants.add(socket);
      }
      if (all.length - participants.size >= MAX_INVITE_ROOM_SPECTATOR_SOCKETS)
        return true;
    }

    const count = (tag: string) =>
      participantCounts?.get(tag) ?? ctx.getWebSockets(tag).length;
    const channelCount = (channel: SocketChannel) => {
      if (channel === "matches") return count(channelSocketTag(channel));
      if (channel === "reaction")
        return all.filter(
          (socket) =>
            inspected?.get(socket)?.reaction ??
            isReactionAttachment(readSocketAttachment(socket)),
        ).length;
      return directCount ?? inviteCount(channel);
    };
    const full = (channel: SocketChannel) => {
      const sockets = channelCount(channel);
      if (sockets >= MAX_INVITE_REACTION_SOCKETS) return true;
      if (role !== "spectator")
        return (
          count(roleSocketTag(channel, role)) >=
          MAX_INVITE_REACTION_SOCKETS_PER_PARTICIPANT
        );
      const spectators =
        channel === "reaction"
          ? sockets -
            count(roleSocketTag(channel, "host")) -
            count(roleSocketTag(channel, "guest"))
          : count(roleSocketTag(channel, role));
      return (
        spectators >= MAX_INVITE_REACTION_SPECTATORS ||
        count(spectatorIpSocketTag(channel, ip)) >=
          MAX_INVITE_REACTION_SPECTATORS_PER_IP
      );
    };
    return target === "game" ? GAME_CHANNELS.some(full) : full(target);
  };
}
