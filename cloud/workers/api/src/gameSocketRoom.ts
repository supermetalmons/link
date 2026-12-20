import type { ApiTransportStatus } from "@mons/shared/api-contracts";
import {
  GAME_SOCKET_PROTOCOL,
  GAME_SOCKET_LEGACY_PROTOCOL,
  hasGameSocketAppearances,
  type GameSocketMessage,
} from "@mons/shared/game-socket";
import { ApplicationDataUnavailable } from "./applicationDataRecords.ts";
import { isPendingTransition } from "./gameSessionIntentRecords.ts";
import {
  canReceiveInvite,
  type InviteChannelsRoom,
  type WagerRefreshResult,
} from "./inviteChannelsRoom.ts";
import { registeredInviteMatchIndex } from "./inviteMatchPolicy.ts";
import type { MatchSyncRoom } from "./matchSyncRoom.ts";
import type { ReactionChannel } from "./reactionChannel.ts";
import {
  decodeSocketAttachment,
  type GameSocketAttachment,
} from "./socketAttachmentRecords.ts";
import { readSocketSession, socketSessionCurrent } from "./socketSession.ts";
import { gameSocketTags, type SocketRole } from "./socketTags.ts";
import { acceptRoomSocket } from "./socketUpgrade.ts";

type GameEndpoint = "GET /invites/:inviteId/matches/:matchId/live";
type AdmissionStage =
  | "setup"
  | "invite-read"
  | "appearance-registration"
  | "match-refresh"
  | "finalize"
  | "match-validation"
  | "appearance-coverage"
  | "reaction-snapshot"
  | "upgrade";

function unavailable(
  stage: AdmissionStage,
  reason:
    | "unexpected"
    | "application-unavailable"
    | "wagers-unavailable"
    | "retry-exhausted",
): Response {
  console.error({ event: "game_socket_admission_failed", stage, reason });
  return reject(503);
}

function reject(status: ApiTransportStatus<GameEndpoint, "text">): Response {
  return new Response("Game socket unavailable", {
    status,
    headers: status === 429 ? { "Retry-After": "60" } : {},
  });
}

function readAdmission(
  request: Request,
  requireV2: boolean,
): Response | { attachment: GameSocketAttachment; ip: string } {
  const header = (field: string) => request.headers.get(`X-Mons-Game-${field}`);
  const authenticated = header("Authenticated");
  const ip = header("IP");
  const protocol = request.headers.get("Sec-WebSocket-Protocol");
  const modern = protocol === GAME_SOCKET_PROTOCOL;
  if (
    (!modern && (requireV2 || protocol !== GAME_SOCKET_LEGACY_PROTOCOL)) ||
    (authenticated !== "1" && authenticated !== "0") ||
    !ip ||
    ip.length > 64
  )
    return reject(400);
  const session = readSocketSession(request, authenticated === "1");
  if (!session) return reject(401);
  try {
    const actor = header("Actor");
    const login = header("Login");
    const attachment = decodeSocketAttachment({
      channel: "game",
      schemaVersion: modern ? 2 : 1,
      ...(modern
        ? { loginUid: login === null ? null : decodeURIComponent(login) }
        : {}),
      inviteId: decodeURIComponent(header("Invite") ?? ""),
      matchId: decodeURIComponent(header("Match") ?? ""),
      hostId: decodeURIComponent(header("Host") ?? ""),
      guestId: decodeURIComponent(header("Guest") ?? ""),
      role: header("Role"),
      actorUid: actor === null ? null : decodeURIComponent(actor),
      ...session,
    });
    if (attachment?.channel === "game") return { attachment, ip };
  } catch {}
  return reject(400);
}

function validateInvite(
  attachment: GameSocketAttachment,
  wagers: WagerRefreshResult,
  stage: AdmissionStage,
) {
  if (wagers.status === "unavailable")
    return unavailable(stage, "wagers-unavailable");
  if (wagers.status !== "ok")
    return reject(wagers.status === "missing" ? 404 : 409);
  if (!canReceiveInvite(attachment, wagers.metadata)) return reject(403);
  const metadata = wagers.metadata.snapshot;
  const index = registeredInviteMatchIndex(
    attachment.inviteId,
    attachment.matchId,
    metadata,
  );
  if (index === null) return reject(404);
  if (!socketSessionCurrent(attachment)) return reject(401);
  return { metadata, index, wagers: wagers.snapshot };
}

function snapshotMessage<T>(snapshot: T) {
  return { schemaVersion: 1, type: "snapshot", snapshot } as const;
}

function upgrade(
  ctx: DurableObjectState,
  attachment: GameSocketAttachment,
  ip: string,
  frames: GameSocketMessage[],
): Response {
  const messages = frames.map((frame) => JSON.stringify(frame));
  if (!socketSessionCurrent(attachment)) return reject(401);
  const { 0: client, 1: server } = acceptRoomSocket(
    ctx,
    attachment,
    gameSocketTags(attachment.role, ip),
  );
  try {
    for (const message of messages) server.send(message);
    return new Response(null, {
      status: 101 satisfies ApiTransportStatus<GameEndpoint, "websocket">,
      webSocket: client,
      headers: {
        "Sec-WebSocket-Protocol":
          attachment.schemaVersion === 2
            ? GAME_SOCKET_PROTOCOL
            : GAME_SOCKET_LEGACY_PROTOCOL,
      },
    });
  } catch (error) {
    server.close(1011, "Game admission failed");
    throw error;
  }
}

export async function acceptGameSocket(
  request: Request,
  ctx: DurableObjectState,
  invites: InviteChannelsRoom,
  matches: MatchSyncRoom,
  reactions: ReactionChannel,
  matchRoomFull: (role: SocketRole, ip: string) => boolean,
  requireV2: boolean,
): Promise<Response> {
  const admission = readAdmission(request, requireV2);
  if (admission instanceof Response) return admission;
  const { attachment, ip } = admission;
  const { inviteId, matchId, hostId, guestId, role } = attachment;
  const full = () =>
    matchRoomFull(role, ip) ||
    invites.inviteRoomFull("metadata", role, ip) ||
    invites.inviteRoomFull("wagers", role, ip) ||
    reactions.roomFull(role, ip);
  if (ctx.id.name && ctx.id.name !== inviteId) return reject(400);
  if (full()) return reject(429);
  const matchAdmission = matches.beginGameAdmission(inviteId, matchId);
  let stage: AdmissionStage = "setup";
  const accept = (
    latest: WagerRefreshResult,
    prepared: Awaited<ReturnType<ReactionChannel["prepareSnapshot"]>>,
  ): Response | null => {
    const source = validateInvite(attachment, latest, stage);
    if (source instanceof Response) return source;
    const { metadata, index, wagers } = source;
    stage = "match-validation";
    const match = matchAdmission.current(metadata.revision);
    if (!match) return null;
    if (!canReceiveInvite(attachment, match.metadata)) return reject(403);
    if (full()) return reject(429);
    stage = "appearance-coverage";
    if (
      !hasGameSocketAppearances(
        metadata,
        match.snapshot,
        index,
        prepared.actorUids,
      )
    )
      return null;
    stage = "reaction-snapshot";
    const snapshot = prepared.snapshot();
    stage = "upgrade";
    return upgrade(ctx, attachment, ip, [
      { channel: "metadata", message: snapshotMessage(metadata) },
      { channel: "matches", message: snapshotMessage(match.snapshot) },
      { channel: "wagers", message: snapshotMessage(wagers) },
      { channel: "reaction", message: snapshot },
    ]);
  };

  const connect = async (): Promise<Response> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      stage = "invite-read";
      const [initial, presentation] = await Promise.allSettled([
        invites.readGameWagers(inviteId),
        reactions.prepareSnapshot(inviteId, matchId, [hostId, guestId], true),
      ]);
      if (initial.status === "rejected") throw initial.reason;
      const target = validateInvite(attachment, initial.value, stage);
      if (target instanceof Response) return target;
      stage = "appearance-registration";
      if (presentation.status === "rejected") throw presentation.reason;
      const prepared = presentation.value;
      stage = "match-refresh";
      const refreshed = await matchAdmission.refresh(target.metadata.revision);
      if (refreshed.status !== "ok")
        return reject(refreshed.status === "missing" ? 404 : 409);

      stage = "finalize";
      const response = await invites.finalizeGameAdmission(inviteId, (latest) =>
        accept(latest, prepared),
      );
      if (response) return response;
    }
    return unavailable(stage, "retry-exhausted");
  };
  try {
    return await invites.withGameAdmission(inviteId, attachment, connect);
  } catch (error) {
    if (isPendingTransition(error)) return reject(503);
    return unavailable(
      stage,
      error instanceof ApplicationDataUnavailable
        ? "application-unavailable"
        : "unexpected",
    );
  } finally {
    matchAdmission.release();
  }
}
