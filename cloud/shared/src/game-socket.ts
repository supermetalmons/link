import {
  INVITE_METADATA_MAX_MESSAGE_BYTES,
  isInviteMetadataMessage,
  type InviteMetadataMessage,
  type InviteMetadataSnapshot,
} from "./invite-metadata.ts";
import {
  INVITE_WAGERS_MAX_MESSAGE_BYTES,
  isInviteWagersMessage,
  type InviteWagersMessage,
} from "./invite-wagers.ts";
import { PRESENTATION_MAX_MESSAGE_BYTES } from "./match-presentation.ts";
import {
  MATCH_SYNC_MAX_MESSAGE_BYTES,
  isMatchSyncUpdate,
  type MatchSyncUpdate,
  type MatchWireSnapshot,
} from "./match-sync.ts";
import {
  isInviteReactionForInvite,
  isInviteRoomMessage,
  type InviteRoomMessage,
  type InviteRoomSnapshot,
} from "./reactions.ts";
import { registeredInviteMatchIndex } from "./rematches.ts";

export type GameSocketMessage =
  | { channel: "matches"; message: MatchSyncUpdate }
  | { channel: "metadata"; message: InviteMetadataMessage }
  | { channel: "wagers"; message: InviteWagersMessage }
  | { channel: "reaction"; message: InviteRoomMessage };

export const GAME_SOCKET_LEGACY_PROTOCOL = "mons-game-v1";
export const ORDERED_GAME_SOCKET_PROTOCOL = "mons-game-v3";
export const GAME_SOCKET_PROTOCOL = "mons-game-v2";

export function hasGameSocketAppearances(
  metadata: InviteMetadataSnapshot,
  match: MatchWireSnapshot,
  index: number,
  players: readonly string[],
): boolean {
  const { hostId, guestId } = metadata;
  return (
    guestId !== null &&
    players.length > 0 &&
    players.every((id) => id === hostId || id === guestId) &&
    (players.includes(hostId) ||
      (!match.hostMatch && !metadata.hostRematches.indices.includes(index))) &&
    (players.includes(guestId) ||
      (!match.guestMatch && !metadata.guestRematches.indices.includes(index)))
  );
}

type PlayerPair = { hostId: string; guestId: string };

export class GameSocketHandshake {
  private readonly inviteId: string;
  private readonly matchId: string;
  private readonly received = new Set<GameSocketMessage["channel"]>();
  private pair: PlayerPair | undefined;
  private metadata: { snapshot: InviteMetadataSnapshot; index: number } | null =
    null;
  private match: MatchWireSnapshot | null = null;
  private pendingReaction: InviteRoomSnapshot | null = null;
  private validatedReaction: InviteRoomSnapshot | null = null;

  constructor(inviteId: string, matchId: string, expectedPair?: PlayerPair) {
    this.inviteId = inviteId;
    this.matchId = matchId;
    this.pair = expectedPair;
  }

  needsReplay(channel: GameSocketMessage["channel"]): boolean {
    if (
      channel === "reaction" &&
      (this.pendingReaction || this.validatedReaction)
    )
      return false;
    return this.received.has(channel);
  }

  get complete(): boolean {
    return this.received.size === 4;
  }

  takeReactionSnapshot(): InviteRoomSnapshot | null {
    const snapshot = this.validatedReaction;
    this.validatedReaction = null;
    return snapshot;
  }

  private matchesPair(hostId: string, guestId: string | null): boolean {
    if (!guestId) return false;
    this.pair ??= { hostId, guestId };
    return this.pair.hostId === hostId && this.pair.guestId === guestId;
  }

  private isPlayer(id: string): boolean {
    return id === this.pair?.hostId || id === this.pair?.guestId;
  }

  accept(frame: GameSocketMessage): boolean {
    const first = !this.received.has(frame.channel);
    switch (frame.channel) {
      case "metadata": {
        const { snapshot } = frame.message;
        if (
          snapshot.inviteId !== this.inviteId ||
          !this.matchesPair(snapshot.hostId, snapshot.guestId)
        )
          return false;
        const index = registeredInviteMatchIndex(
          this.inviteId,
          this.matchId,
          snapshot,
        );
        if (index === null) return false;
        if (first) this.metadata = { snapshot, index };
        break;
      }
      case "matches": {
        if (frame.message.type !== "snapshot") {
          return (
            this.complete &&
            frame.message.inviteId === this.inviteId &&
            frame.message.matchId === this.matchId
          );
        }
        const { snapshot } = frame.message;
        if (
          snapshot.inviteId !== this.inviteId ||
          snapshot.matchId !== this.matchId ||
          !this.matchesPair(snapshot.hostPlayerId, snapshot.guestPlayerId)
        )
          return false;
        if (first) this.match = snapshot;
        break;
      }
      case "wagers":
        if (frame.message.snapshot.inviteId !== this.inviteId) return false;
        break;
      case "reaction": {
        const { message } = frame;
        if (first !== (message.type === "snapshot")) return false;
        if (message.type === "reaction")
          return (
            !this.pendingReaction &&
            this.isPlayer(message.senderUid) &&
            isInviteReactionForInvite(this.inviteId, message.reaction)
          );
        if (message.presentation.matchId !== this.matchId) return false;
        if (message.type === "presentation")
          return (
            !this.pendingReaction &&
            this.isPlayer(message.presentation.actorUid)
          );
        if (
          !Object.keys(message.presentation.players).length ||
          !Object.values(message.reactions).every((reaction) =>
            isInviteReactionForInvite(this.inviteId, reaction),
          )
        )
          return false;
        this.pendingReaction = message;
        break;
      }
    }
    if (this.pair && this.pendingReaction) {
      const players = Object.keys(this.pendingReaction.presentation.players);
      if (
        !players.every((id) => this.isPlayer(id)) ||
        !Object.keys(this.pendingReaction.reactions).every((id) =>
          this.isPlayer(id),
        )
      )
        return false;
      if (this.metadata && this.match) {
        if (
          !hasGameSocketAppearances(
            this.metadata.snapshot,
            this.match,
            this.metadata.index,
            players,
          )
        )
          return false;
        this.validatedReaction = this.pendingReaction;
        this.metadata = null;
        this.match = null;
        this.pendingReaction = null;
      }
    }
    this.received.add(frame.channel);
    return true;
  }
}

const channels = {
  matches: {
    limit: MATCH_SYNC_MAX_MESSAGE_BYTES,
    validate: isMatchSyncUpdate,
  },
  metadata: {
    limit: INVITE_METADATA_MAX_MESSAGE_BYTES,
    validate: isInviteMetadataMessage,
  },
  wagers: {
    limit: INVITE_WAGERS_MAX_MESSAGE_BYTES,
    validate: isInviteWagersMessage,
  },
  reaction: {
    limit: PRESENTATION_MAX_MESSAGE_BYTES,
    validate: isInviteRoomMessage,
  },
} satisfies {
  [Frame in GameSocketMessage as Frame["channel"]]: {
    limit: number;
    validate: (value: unknown) => value is Frame["message"];
  };
};

function frameLimit(channel: string, limit: number): number {
  return `{"channel":"${channel}","message":}`.length + limit;
}

export const GAME_SOCKET_MAX_MESSAGE_BYTES = Math.max(
  ...Object.entries(channels).map(([channel, { limit }]) =>
    frameLimit(channel, limit),
  ),
);

export function isGameSocketMessage(
  value: unknown,
  frameBytes?: number,
): value is GameSocketMessage {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== 2 ||
    !Object.hasOwn(value, "channel") ||
    !Object.hasOwn(value, "message")
  )
    return false;
  const { channel, message } = value as Record<string, unknown>;
  if (typeof channel !== "string" || !Object.hasOwn(channels, channel))
    return false;
  const { limit, validate } = channels[channel as GameSocketMessage["channel"]];
  if (
    frameBytes !== undefined &&
    (!Number.isSafeInteger(frameBytes) ||
      frameBytes <= 0 ||
      frameBytes > frameLimit(channel, limit))
  )
    return false;
  return (
    validate(message) &&
    (frameBytes !== undefined ||
      new TextEncoder().encode(JSON.stringify(message)).byteLength <= limit)
  );
}
