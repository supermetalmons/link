// Generated from src/shared/game-socket.ts. Run npm run generate:runtime.
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.GAME_SOCKET_MAX_MESSAGE_BYTES =
  exports.GameSocketHandshake =
  exports.GAME_SOCKET_PROTOCOL =
  exports.GAME_SOCKET_LEGACY_PROTOCOL =
    void 0;
exports.hasGameSocketAppearances = hasGameSocketAppearances;
exports.isGameSocketMessage = isGameSocketMessage;
const invite_metadata_js_1 = require("./invite-metadata.js");
const invite_wagers_js_1 = require("./invite-wagers.js");
const match_presentation_js_1 = require("./match-presentation.js");
const match_sync_js_1 = require("./match-sync.js");
const reactions_js_1 = require("./reactions.js");
const rematches_js_1 = require("./rematches.js");
exports.GAME_SOCKET_LEGACY_PROTOCOL = "mons-game-v1";
exports.GAME_SOCKET_PROTOCOL = "mons-game-v2";
function hasGameSocketAppearances(metadata, match, index, players) {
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
class GameSocketHandshake {
  inviteId;
  matchId;
  received = new Set();
  pair;
  metadata = null;
  match = null;
  pendingReaction = null;
  validatedReaction = null;
  constructor(inviteId, matchId, expectedPair) {
    this.inviteId = inviteId;
    this.matchId = matchId;
    this.pair = expectedPair;
  }
  needsReplay(channel) {
    if (
      channel === "reaction" &&
      (this.pendingReaction || this.validatedReaction)
    )
      return false;
    return this.received.has(channel);
  }
  get complete() {
    return this.received.size === 4;
  }
  takeReactionSnapshot() {
    const snapshot = this.validatedReaction;
    this.validatedReaction = null;
    return snapshot;
  }
  matchesPair(hostId, guestId) {
    if (!guestId) return false;
    this.pair ??= { hostId, guestId };
    return this.pair.hostId === hostId && this.pair.guestId === guestId;
  }
  isPlayer(id) {
    return id === this.pair?.hostId || id === this.pair?.guestId;
  }
  accept(frame) {
    const first = !this.received.has(frame.channel);
    switch (frame.channel) {
      case "metadata": {
        const { snapshot } = frame.message;
        if (
          snapshot.inviteId !== this.inviteId ||
          !this.matchesPair(snapshot.hostId, snapshot.guestId)
        )
          return false;
        const index = (0, rematches_js_1.registeredInviteMatchIndex)(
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
            (0, reactions_js_1.isInviteReactionForInvite)(
              this.inviteId,
              message.reaction,
            )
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
            (0, reactions_js_1.isInviteReactionForInvite)(
              this.inviteId,
              reaction,
            ),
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
exports.GameSocketHandshake = GameSocketHandshake;
const channels = {
  matches: {
    limit: match_sync_js_1.MATCH_SYNC_MAX_MESSAGE_BYTES,
    validate: match_sync_js_1.isMatchSyncUpdate,
  },
  metadata: {
    limit: invite_metadata_js_1.INVITE_METADATA_MAX_MESSAGE_BYTES,
    validate: invite_metadata_js_1.isInviteMetadataMessage,
  },
  wagers: {
    limit: invite_wagers_js_1.INVITE_WAGERS_MAX_MESSAGE_BYTES,
    validate: invite_wagers_js_1.isInviteWagersMessage,
  },
  reaction: {
    limit: match_presentation_js_1.PRESENTATION_MAX_MESSAGE_BYTES,
    validate: reactions_js_1.isInviteRoomMessage,
  },
};
function frameLimit(channel, limit) {
  return `{"channel":"${channel}","message":}`.length + limit;
}
exports.GAME_SOCKET_MAX_MESSAGE_BYTES = Math.max(
  ...Object.entries(channels).map(([channel, { limit }]) =>
    frameLimit(channel, limit),
  ),
);
function isGameSocketMessage(value, frameBytes) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== 2 ||
    !Object.hasOwn(value, "channel") ||
    !Object.hasOwn(value, "message")
  )
    return false;
  const { channel, message } = value;
  if (typeof channel !== "string" || !Object.hasOwn(channels, channel))
    return false;
  const { limit, validate } = channels[channel];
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
