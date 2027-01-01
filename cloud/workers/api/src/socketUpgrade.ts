import type { RoundSnapshot } from "@mons/shared/round-sync";
import type {
  ApiSocketEndpoint,
  ApiTransportStatus,
} from "@mons/shared/api-contracts";
import type { EventUpdateMessage } from "@mons/shared/events";
import type { GameSocketMessage } from "@mons/shared/game-socket";
import type { InviteMetadataSnapshot } from "@mons/shared/invite-metadata";
import type { InviteWagersSnapshot } from "@mons/shared/invite-wagers";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import type { InviteRoomSnapshot } from "@mons/shared/reactions";
import type { StoredReactionSnapshot } from "./reactionRecords.ts";
import type {
  GameSocketAttachment,
  RoomSocketAttachment,
} from "./socketAttachmentRecords.ts";
import type { SocketSessions } from "./socketSession.ts";

export function snapshotMessage<T>(snapshot: T) {
  return { schemaVersion: 1, type: "snapshot", snapshot } as const;
}

export function roundSnapshotMessage(snapshot: RoundSnapshot) {
  return { schemaVersion: 3, type: "snapshot", snapshot } as const;
}

type SocketSnapshot =
  | ReturnType<typeof roundSnapshotMessage>
  | {
      schemaVersion: 1;
      type: "snapshot";
      snapshot:
        InviteMetadataSnapshot | InviteWagersSnapshot | MatchSyncSnapshot;
    }
  | EventUpdateMessage
  | InviteRoomSnapshot
  | StoredReactionSnapshot;

type Welcome = { protocol: string; tags: string[] } & (
  | { attachment: GameSocketAttachment; messages: string[] }
  | {
      attachment: Exclude<RoomSocketAttachment, GameSocketAttachment>;
      sessions: Pick<SocketSessions, "active">;
      message: SocketSnapshot;
    }
);

export function closeSocket(
  socket: WebSocket,
  code: number,
  reason: string,
): void {
  try {
    socket.close(code, reason);
  } catch {}
}

export function closeUndeliveredSocket(client: WebSocket): void {
  // No upgrade response will take the client, so finish the close handshake locally.
  try {
    client.accept();
  } catch {}
  closeSocket(client, 1011, "Socket delivery failed");
}

export function acceptRoomSocket(
  ctx: DurableObjectState,
  welcome: Welcome,
): Response {
  const { 0: client, 1: server } = new WebSocketPair();
  server.serializeAttachment(welcome.attachment);
  ctx.acceptWebSocket(server, welcome.tags);
  try {
    if ("messages" in welcome) {
      for (const message of welcome.messages) server.send(message);
    } else {
      const payload = JSON.stringify(welcome.message);
      if (!welcome.sessions.active(server))
        throw new Error("socket-admission-inactive");
      server.send(payload);
    }
    if (server.readyState !== WebSocket.OPEN)
      throw new Error("socket-closed-during-welcome");
    return new Response(null, {
      status: 101 satisfies ApiTransportStatus<ApiSocketEndpoint, "websocket">,
      webSocket: client,
      headers: { "Sec-WebSocket-Protocol": welcome.protocol },
    });
  } catch (error) {
    if (server.readyState === WebSocket.OPEN)
      closeSocket(server, 1011, "Socket delivery failed");
    closeUndeliveredSocket(client);
    if (welcome.attachment.channel === "game") throw error;
    return new Response(
      welcome.attachment.channel === "matches"
        ? "Match source unavailable"
        : "Socket unavailable",
      { status: 503 satisfies ApiTransportStatus<ApiSocketEndpoint, "text"> },
    );
  }
}

export function channelPayload(
  channel: GameSocketMessage["channel"],
  serialized: string | null,
) {
  let framed: string | undefined;
  return (attachment: RoomSocketAttachment): string | null => {
    if (serialized === null || attachment.channel === channel)
      return serialized;
    if (attachment.channel !== "game") return null;
    return (framed ??= `{"channel":"${channel}","message":${serialized}}`);
  };
}
