import {
  REACTION_SOCKET_PROTOCOL,
  isInviteReactionForInvite,
  isInviteRoomMessage,
  type InviteReaction,
  type InviteRoomMessage,
} from "@mons/shared/reactions";
import {
  PRESENTATION_MAX_MESSAGE_BYTES,
  type MatchPresentation,
  type MatchPresentationSnapshot,
} from "@mons/shared/match-presentation";
import { getInviteReactionSocketUrl } from "../services/inviteReactionsApi";
import { SocketChannel, type SocketChannelDependencies } from "./socketChannel";

export {
  SOCKET_RECONNECT_DELAYS_MS as REACTION_RECONNECT_DELAYS_MS,
  SOCKET_HEARTBEAT_INTERVAL_MS as REACTION_HEARTBEAT_INTERVAL_MS,
  SOCKET_HEARTBEAT_TIMEOUT_MS as REACTION_HEARTBEAT_TIMEOUT_MS,
} from "./socketChannel";

type InviteReactionChannelDependencies =
  SocketChannelDependencies<InviteRoomMessage> & {
    inviteId: string;
    matchId: string;
    canConnect: () => boolean;
    onInitialSnapshot: (reactions: Record<string, InviteReaction>) => void;
    onReaction: (reaction: InviteReaction, senderUid: string) => void;
    onPresentationSnapshot?: (snapshot: MatchPresentationSnapshot) => void;
    onPresentation?: (presentation: MatchPresentation) => void;
  };

export class InviteReactionChannel extends SocketChannel<InviteRoomMessage> {
  constructor(dependencies: InviteReactionChannelDependencies) {
    const { inviteId, matchId } = dependencies;
    const url = new URL(getInviteReactionSocketUrl(inviteId));
    url.searchParams.set("matchId", matchId);
    let initialized = false;
    super({
      ...dependencies,
      socketUrl: url.toString(),
      socketProtocol: REACTION_SOCKET_PROTOCOL,
      maxMessageBytes: PRESENTATION_MAX_MESSAGE_BYTES,
      channelError: () => new Error("reaction-channel-unavailable"),
      parseMessage: (message, first) => {
        if (!isInviteRoomMessage(message)) return null;
        if (first !== (message.type === "snapshot")) return null;
        if (message.type === "reaction")
          return isInviteReactionForInvite(inviteId, message.reaction)
            ? message
            : null;
        if (message.presentation.matchId !== matchId) return null;
        if (
          message.type === "snapshot" &&
          !Object.values(message.reactions).every((reaction) =>
            isInviteReactionForInvite(inviteId, reaction),
          )
        )
          return null;
        return message;
      },
      onMessage: (message, isCurrent) => {
        if (message.type === "presentation") {
          dependencies.onPresentation?.(message.presentation);
          return;
        }
        if (message.type === "reaction") {
          dependencies.onReaction(message.reaction, message.senderUid);
          return;
        }
        dependencies.onPresentationSnapshot?.(message.presentation);
        if (!isCurrent()) return;
        if (!initialized) {
          initialized = true;
          dependencies.onInitialSnapshot(message.reactions);
          return;
        }
        for (const [senderUid, reaction] of Object.entries(message.reactions)) {
          if (!isCurrent()) return;
          dependencies.onReaction(reaction, senderUid);
        }
      },
    });
  }
}
