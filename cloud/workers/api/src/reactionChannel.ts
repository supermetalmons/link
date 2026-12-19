import type { ApiTransportStatus } from "@mons/shared/api-contracts";
import type { MatchPresentation } from "@mons/shared/match-presentation";
import {
  REACTION_PROTOCOL_VERSION,
  REACTION_SOCKET_PROTOCOL,
  isInviteReaction,
  type InviteReaction,
  type InviteRoomPresentationEvent,
  type InviteRoomReactionEvent,
} from "@mons/shared/reactions";
import {
  decodeStoredReaction,
  storedReactionUuid,
  type StoredReactionDocument,
  type StoredReactionSnapshot,
} from "./reactionRecords.ts";
import {
  readSocketAttachment,
  socketAttachmentChannel,
  socketAttachmentMatches,
  socketAttachmentSchemaVersion,
  type SocketAttachment,
} from "./socketAttachmentRecords.ts";
import {
  selectRegisteredPresentations,
  type MatchPresentationRegistration,
  type RegisteredMatchPresentationSnapshot,
} from "./matchPresentationRegistry.ts";
import type { MatchPresentationStore } from "./matchPresentationStore.ts";
import { isCanonicalLoginUid, isSafeRecordKey } from "./recordKeys.ts";
import {
  socketCapacityFull,
  type SocketCapacityLimits,
} from "./socketCapacity.ts";
import {
  readSocketSession,
  socketSessionCurrent,
  type SocketSessions,
} from "./socketSession.ts";
import {
  channelPayload,
  acceptRoomSocket,
  sendSocketSnapshot,
} from "./socketUpgrade.ts";
import {
  admissionSocketTags,
  roleSocketTag,
  spectatorIpSocketTag,
  type SocketRole,
} from "./socketTags.ts";
type ReactionChannelDependencies = {
  presentations: Pick<
    MatchPresentationStore,
    "readPresentations" | "registeredPresentationSnapshot"
  >;
  pinnedInviteId: () => string;
  readRegistrations: (
    inviteId: string,
    matchId: string,
    requireDurable: boolean,
  ) => Promise<MatchPresentationRegistration[]>;
  scheduleAlarm: (atMs: number) => Promise<void>;
  capacityFull: (role: SocketRole) => boolean;
  socketSessions: Pick<SocketSessions, "send" | "broadcast" | "trackAdmission">;
  limits: SocketCapacityLimits;
};

type StoredReaction = {
  sender_uid: string;
  reaction_json: string;
};

function isReactionAttachment(attachment: SocketAttachment): boolean {
  return (
    socketAttachmentChannel(attachment) === "reaction" ||
    attachment?.channel === "game"
  );
}

export type InviteReactionPublishResult =
  "published" | "duplicate" | "conflict" | "participant-limit";

export class ReactionChannel {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly dependencies: ReactionChannelDependencies,
  ) {}

  async fetch(request: Request): Promise<Response> {
    const role = request.headers.get("X-Mons-Reaction-Role") || "spectator";
    const ip = request.headers.get("X-Mons-Reaction-IP") || "unknown";
    const protocol = request.headers.get("Sec-WebSocket-Protocol");
    if (protocol !== REACTION_SOCKET_PROTOCOL)
      return new Response("Unsupported reaction protocol", {
        status: 400 satisfies ApiTransportStatus<
          "GET /invites/:inviteId/reactions/socket",
          "text"
        >,
      });
    let matchId: string | null = null;
    try {
      const encodedMatchId = request.headers.get("X-Mons-Presentation-Match");
      if (encodedMatchId !== null) matchId = decodeURIComponent(encodedMatchId);
    } catch {
      return new Response("Invalid presentation match", {
        status: 400 satisfies ApiTransportStatus<
          "GET /invites/:inviteId/reactions/socket",
          "text"
        >,
      });
    }
    if (!matchId || matchId !== matchId.trim() || !isSafeRecordKey(matchId)) {
      return new Response("Invalid presentation match", {
        status: 400 satisfies ApiTransportStatus<
          "GET /invites/:inviteId/reactions/socket",
          "text"
        >,
      });
    }
    if (request.headers.get("X-Mons-Presentation-Canonical") !== "1")
      return new Response("Invalid presentation authority", {
        status: 400 satisfies ApiTransportStatus<
          "GET /invites/:inviteId/reactions/socket",
          "text"
        >,
      });
    let canonicalActors: string[];
    try {
      const value: unknown = JSON.parse(
        decodeURIComponent(
          request.headers.get("X-Mons-Presentation-Actors") || "",
        ),
      );
      if (
        !Array.isArray(value) ||
        !value.length ||
        value.length > 2 ||
        value.some((uid) => !isCanonicalLoginUid(uid))
      ) {
        return new Response("Invalid presentation actors", {
          status: 400 satisfies ApiTransportStatus<
            "GET /invites/:inviteId/reactions/socket",
            "text"
          >,
        });
      }
      canonicalActors = value;
    } catch {
      return new Response("Invalid presentation actors", {
        status: 400 satisfies ApiTransportStatus<
          "GET /invites/:inviteId/reactions/socket",
          "text"
        >,
      });
    }
    if (
      (role !== "host" && role !== "guest" && role !== "spectator") ||
      ip.length > 64
    ) {
      return new Response("Invalid reaction admission", {
        status: 400 satisfies ApiTransportStatus<
          "GET /invites/:inviteId/reactions/socket",
          "text"
        >,
      });
    }
    const session = readSocketSession(request, role !== "spectator");
    if (!session)
      return new Response("Session expired", {
        status: 401 satisfies ApiTransportStatus<
          "GET /invites/:inviteId/reactions/socket",
          "text"
        >,
      });
    const releaseSession =
      this.dependencies.socketSessions.trackAdmission(session);
    try {
      if (session.authenticated)
        await this.dependencies.scheduleAlarm(session.authExpiresAtMs);
      const inviteId = this.dependencies.pinnedInviteId();
      const prepared = await this.prepareSnapshot(
        inviteId,
        matchId,
        canonicalActors,
        false,
      );
      if (!socketSessionCurrent(session))
        return new Response("Session expired", {
          status: 401 satisfies ApiTransportStatus<
            "GET /invites/:inviteId/reactions/socket",
            "text"
          >,
        });
      if (this.roomFull(role, ip)) {
        return new Response("Reaction room is full", {
          status: 429 satisfies ApiTransportStatus<
            "GET /invites/:inviteId/reactions/socket",
            "text"
          >,
          headers: { "Retry-After": "60" },
        });
      }
      const initial = prepared.snapshot();
      const pair = acceptRoomSocket(
        this.ctx,
        {
          channel: "reaction",
          schemaVersion: REACTION_PROTOCOL_VERSION,
          matchId,
          ...session,
        },
        admissionSocketTags("reaction", role, ip),
      );
      return sendSocketSnapshot(
        this.dependencies.socketSessions,
        pair,
        initial,
        REACTION_SOCKET_PROTOCOL,
      );
    } finally {
      releaseSession();
    }
  }

  roomFull(role: SocketRole, ip: string): boolean {
    const allSockets = this.ctx.getWebSockets();
    const reactionSockets = allSockets.filter((socket) =>
      isReactionAttachment(readSocketAttachment(socket)),
    );
    const roleCount = (value: SocketRole) =>
      this.ctx.getWebSockets(roleSocketTag("reaction", value)).length;
    const spectatorCount =
      reactionSockets.length - roleCount("host") - roleCount("guest");
    const ipCount = this.ctx.getWebSockets(
      spectatorIpSocketTag("reaction", ip),
    ).length;
    return (
      this.dependencies.capacityFull(role) ||
      socketCapacityFull(
        role,
        {
          sockets: reactionSockets.length,
          spectators: spectatorCount,
          spectatorsPerIp: ipCount,
          socketsForRole: roleCount(role),
        },
        this.dependencies.limits,
      )
    );
  }

  async prepareSnapshot(
    inviteId: string,
    matchId: string,
    actors: string[],
    requireDurable: boolean,
  ) {
    const before =
      this.dependencies.presentations.readPresentations(matchId).players;
    const read = async () =>
      (
        await this.dependencies.readRegistrations(
          inviteId,
          matchId,
          requireDurable,
        )
      ).filter((row) => actors.includes(row.actorUid));
    let canonicalRegistrations = await read();
    if (!canonicalRegistrations.length)
      throw new Error("match-presentation-unavailable");
    const missing = (actor: string) =>
      !canonicalRegistrations.some((row) => row.actorUid === actor);
    const missedUpdates = (players: Record<string, MatchPresentation>) =>
      actors.filter(
        (actor) =>
          missing(actor) &&
          (players[actor]?.revision ?? 0) > (before[actor]?.revision ?? 0),
      );
    if (!requireDurable || actors.some(missing)) {
      const updated = missedUpdates(
        this.dependencies.presentations.readPresentations(matchId).players,
      );
      if (updated.length) {
        canonicalRegistrations = await read();
        if (updated.some(missing))
          throw new Error("match-presentation-unavailable");
      }
    }
    const snapshot = () => {
      const current =
        this.dependencies.presentations.registeredPresentationSnapshot(matchId);
      if (missedUpdates(current.players).length)
        throw new Error("match-presentation-unavailable");
      return this.snapshot(matchId, canonicalRegistrations, current);
    };
    return {
      actorUids: canonicalRegistrations.map((row) => row.actorUid),
      snapshot,
    };
  }

  private snapshot(
    matchId: string,
    canonicalRegistrations: MatchPresentationRegistration[],
    current: RegisteredMatchPresentationSnapshot,
  ): StoredReactionSnapshot {
    const reactions = Object.fromEntries<StoredReactionDocument>(
      this.ctx.storage.sql
        .exec<StoredReaction>(
          "SELECT sender_uid, reaction_json FROM latest_reactions_canonical ORDER BY sender_uid",
        )
        .toArray()
        .map((row) => [
          row.sender_uid,
          decodeStoredReaction(row.reaction_json),
        ]),
    );
    return {
      schemaVersion: REACTION_PROTOCOL_VERSION,
      type: "snapshot",
      reactions,
      presentation: selectRegisteredPresentations(
        matchId,
        canonicalRegistrations,
        current,
      ),
    };
  }

  publish(
    senderUid: string,
    reaction: InviteReaction,
  ): InviteReactionPublishResult {
    if (!isCanonicalLoginUid(senderUid) || !isInviteReaction(reaction)) {
      throw new TypeError("invalid-reaction");
    }
    const normalized: InviteReaction = {
      uuid: reaction.uuid,
      kind: reaction.kind,
      variation: reaction.variation,
      matchId: reaction.matchId,
    };
    const serialized = JSON.stringify(normalized);
    const [stored] = this.ctx.storage.sql
      .exec<StoredReaction>(
        "SELECT sender_uid, reaction_json FROM latest_reactions_canonical WHERE sender_uid = ?",
        senderUid,
      )
      .toArray();
    if (stored) {
      const previous = decodeStoredReaction(stored.reaction_json);
      if (storedReactionUuid(previous) === normalized.uuid) {
        return stored.reaction_json === serialized ? "duplicate" : "conflict";
      }
    } else if (
      this.ctx.storage.sql
        .exec<{ count: number }>(
          "SELECT COUNT(*) AS count FROM latest_reactions_canonical",
        )
        .one().count >= 2
    ) {
      return "participant-limit";
    }
    this.ctx.storage.sql.exec(
      "INSERT INTO latest_reactions_canonical (sender_uid, reaction_json) VALUES (?, ?) ON CONFLICT(sender_uid) DO UPDATE SET reaction_json = excluded.reaction_json",
      senderUid,
      serialized,
    );
    const event: InviteRoomReactionEvent = {
      schemaVersion: REACTION_PROTOCOL_VERSION,
      type: "reaction",
      senderUid,
      reaction: normalized,
    };
    const message = JSON.stringify(event);
    const payload = channelPayload("reaction", message);
    this.dependencies.socketSessions.broadcast(
      this.ctx.getWebSockets(),
      (_socket, attachment) => payload(attachment),
      isReactionAttachment,
    );
    return "published";
  }

  broadcastPresentation(
    matchId: string,
    presentation: MatchPresentation,
  ): void {
    const message = JSON.stringify({
      schemaVersion: 2,
      type: "presentation",
      presentation,
    } satisfies InviteRoomPresentationEvent);
    const payload = channelPayload("reaction", message);
    this.dependencies.socketSessions.broadcast(
      this.ctx.getWebSockets(),
      (_socket, attachment) => payload(attachment),
      (attachment) =>
        isReactionAttachment(attachment) &&
        (attachment?.channel === "game" ||
          socketAttachmentSchemaVersion(attachment) === 2) &&
        socketAttachmentMatches(attachment, matchId),
    );
  }
}
