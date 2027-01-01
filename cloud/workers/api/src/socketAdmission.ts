import type { ApiTransportStatus } from "@mons/shared/api-contracts";
import { isCanonicalLoginUid } from "./recordKeys.ts";
import {
  readSocketSession,
  socketSessionCurrent,
  type SocketSession,
  type SocketSessions,
} from "./socketSession.ts";
import { admissionSocketTags, type SocketRole } from "./socketTags.ts";
import {
  acceptRoomSocket,
  snapshotMessage,
  roundSnapshotMessage,
} from "./socketUpgrade.ts";
import {
  socketCanReceiveInvite,
  type InviteSocketAttachment,
  type MatchSocketAttachment,
} from "./socketAttachmentRecords.ts";
import type { SocketCapacityCheck } from "./socketCapacity.ts";
import type { InviteMetadataReadResult } from "./inviteMetadata.ts";
import type { InviteWagersReadResult } from "./inviteWagers.ts";
import type { MatchWireReadResult } from "./matchSync.ts";

type Channel = "matches" | "metadata" | "wagers";
type ChannelStatus = ApiTransportStatus<
  | "GET /invites/:inviteId/matches/:matchId/socket"
  | "GET /invites/:inviteId/metadata/socket"
  | "GET /invites/:inviteId/wagers/socket",
  "text"
>;

const RETRY_EXHAUSTED_HEADER = "X-Mons-Internal-Snapshot-Retry-Exhausted";

export function snapshotRetryExhaustedResponse(): Response {
  return new Response(null, {
    status: 503 satisfies ChannelStatus,
    headers: { [RETRY_EXHAUSTED_HEADER]: "1" },
  });
}

export function isSnapshotRetryExhaustedResponse(response: Response): boolean {
  return (
    response.status === 503 && response.headers.has(RETRY_EXHAUSTED_HEADER)
  );
}

export function channelRejection(status: ChannelStatus, message: string) {
  return new Response(message, {
    status,
    headers: status === 429 ? { "Retry-After": "60" } : {},
  });
}

export function channelFull(channel: Channel) {
  const name =
    channel === "matches"
      ? "Match"
      : channel === "metadata"
        ? "Metadata"
        : "Wagers";
  return channelRejection(429, `${name} room is full`);
}

type SocketAdmission = {
  role: SocketRole;
  ip: string;
  revision: number;
  passwordProtected: boolean;
  session: SocketSession;
};

export function validateCurrentSocketAdmission({
  channel,
  admission,
  current,
  canReceive,
  capacityFull,
}: {
  channel: Channel;
  admission: Pick<
    SocketAdmission,
    "revision" | "passwordProtected" | "session"
  >;
  current: { revision: number; passwordProtected: boolean };
  canReceive: () => boolean;
  capacityFull: () => boolean;
}): Response | null {
  if (
    current.revision !== admission.revision ||
    current.passwordProtected !== admission.passwordProtected
  ) {
    return channelRejection(
      409,
      channel === "matches"
        ? "Match admission changed"
        : `Invite ${channel} changed`,
    );
  }
  if (channel === "matches" && !socketSessionCurrent(admission.session))
    return channelRejection(401, "Session expired");
  if (!canReceive()) return channelRejection(403, "Invite access denied");
  if (channel !== "matches" && !socketSessionCurrent(admission.session))
    return channelRejection(401, "Session expired");
  return capacityFull() ? channelFull(channel) : null;
}

type ChannelWelcome = {
  admission: SocketAdmission;
  protocol: string;
} & (
  | {
      attachment: InviteSocketAttachment;
      source: InviteMetadataReadResult | InviteWagersReadResult;
    }
  | {
      attachment: MatchSocketAttachment;
      source: Extract<MatchWireReadResult, { status: "ok" }>;
    }
);

export function acceptChannelSnapshot(
  ctx: DurableObjectState,
  {
    socketSessions,
    capacityFull,
  }: {
    socketSessions: SocketSessions;
    capacityFull: SocketCapacityCheck;
  },
  { attachment, admission, source, protocol }: ChannelWelcome,
): Response {
  const { channel, role } = attachment;
  if (source.status !== "ok")
    return channelRejection(
      source.status === "missing" ? 404 : 409,
      `Invite ${channel} unavailable`,
    );
  const metadata = "metadata" in source ? source.metadata : source;
  const rejected = validateCurrentSocketAdmission({
    channel,
    admission,
    current: {
      revision: source.snapshot.revision,
      passwordProtected: metadata.passwordProtected,
    },
    canReceive: () => socketCanReceiveInvite(attachment, metadata),
    capacityFull: () => capacityFull(channel, role, admission.ip),
  });
  if (rejected) return rejected;
  return acceptRoomSocket(ctx, {
    attachment,
    protocol,
    tags: admissionSocketTags(channel, role, admission.ip),
    sessions: socketSessions,
    message:
      "schemaVersion" in source.snapshot
        ? roundSnapshotMessage(source.snapshot)
        : snapshotMessage(source.snapshot),
  });
}

export function readSocketAdmission(
  request: Request,
  options: {
    headerPrefix: "Match" | "Metadata" | "Wagers";
    protocol: string;
    actorUid: string | null;
  },
):
  | { status: "ok"; admission: SocketAdmission }
  | { status: "invalid" }
  | { status: "expired" } {
  const header = (field: string) =>
    request.headers.get(`X-Mons-${options.headerPrefix}-${field}`);
  const role = header("Role");
  const ip = header("IP") || "unknown";
  const revision = header("Revision");
  const protectedHeader = header("Protected");
  const authenticated = header("Authenticated");
  if (
    request.headers.get("Sec-WebSocket-Protocol") !== options.protocol ||
    (role !== "host" && role !== "guest" && role !== "spectator") ||
    ip.length > 64 ||
    !revision ||
    !/^[1-9]\d*$/.test(revision) ||
    !Number.isSafeInteger(Number(revision)) ||
    (protectedHeader !== "0" && protectedHeader !== "1") ||
    (authenticated !== "0" && authenticated !== "1") ||
    (role === "spectator"
      ? options.actorUid !== null
      : !isCanonicalLoginUid(options.actorUid))
  )
    return { status: "invalid" };
  const session = readSocketSession(request, authenticated === "1");
  if (!session) return { status: "expired" };
  return {
    status: "ok",
    admission: {
      role,
      ip,
      revision: Number(revision),
      passwordProtected: protectedHeader === "1",
      session,
    },
  };
}
