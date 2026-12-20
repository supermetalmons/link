import { APPLICATION_DATA_EPOCH } from "@mons/shared/data-contract";
import { REACTION_HEARTBEAT_RESPONSE } from "@mons/shared/reactions";
import { isSessionId } from "@mons/shared/session-auth";
import {
  ApplicationDataUnavailable,
  readApplicationDataControl,
} from "./applicationDataControl.ts";
import { matchRevisionPayload } from "./matchSyncSnapshotStore.ts";
import { readApplicationObjectControl } from "./applicationObjectStorage.ts";
import type { SessionIdentity } from "./sessionAuth.ts";
import {
  nextSocketAttachmentExpiry,
  readSocketAttachment,
  socketAttachmentRequiresSession,
  socketAttachmentV2,
  isMatchAttachment,
  socketAttachmentSessionCurrent,
  unsupportedReactionAttachment,
  type RoomSocketAttachment,
  type SocketAttachment,
} from "./socketAttachmentRecords.ts";

export type SocketSession =
  | { authenticated: false }
  | { authenticated: true; sid: string; authExpiresAtMs: number };

const SESSION_ID_HEADER = "X-Mons-Session-Id";
const SESSION_EXPIRY_HEADER = "X-Mons-Session-Expires-At";

export function socketSessionHeaders(
  identity: SessionIdentity | null,
): Record<string, string> {
  return identity
    ? {
        [SESSION_ID_HEADER]: identity.sid,
        [SESSION_EXPIRY_HEADER]: String(identity.authExpiresAtMs),
      }
    : {};
}

export function readSocketSession(
  request: Request,
  authenticated: boolean,
): SocketSession | null {
  if (!authenticated) return { authenticated: false };
  const sid = request.headers.get(SESSION_ID_HEADER);
  const expiry = request.headers.get(SESSION_EXPIRY_HEADER);
  const authExpiresAtMs = Number(expiry);
  if (
    !isSessionId(sid) ||
    !expiry ||
    !/^[1-9]\d*$/.test(expiry) ||
    !Number.isSafeInteger(authExpiresAtMs) ||
    authExpiresAtMs <= Date.now()
  )
    return null;
  return { authenticated: true, sid, authExpiresAtMs };
}

export function socketSessionCurrent(session: SocketSession): boolean {
  return !session.authenticated || session.authExpiresAtMs > Date.now();
}

export function closeOnMaintenance(socket: Pick<WebSocket, "close">) {
  return (error: unknown): void => {
    if (!(error instanceof ApplicationDataUnavailable)) throw error;
    socket.close(1012, "Service maintenance");
  };
}

function closeSocket(socket: WebSocket, code: number, reason: string): void {
  try {
    socket.close(code, reason);
  } catch {}
}

type SocketFilter = (attachment: SocketAttachment) => boolean;

function sendMessage(socket: WebSocket, message: string): void {
  try {
    socket.send(message);
  } catch {
    closeSocket(socket, 1011, "Socket delivery failed");
  }
}

export class SocketSessions {
  private readonly ctx: DurableObjectState;
  private checkedExpiry = false;
  private readonly pendingExpiries = new Set<{ atMs: number }>();

  readonly requireV2: boolean;

  constructor(ctx: DurableObjectState, requireV2 = false) {
    this.requireV2 = requireV2;
    this.ctx = ctx;
  }

  trackAdmission(session: SocketSession): () => void {
    if (!session.authenticated) return () => {};
    const deadline = { atMs: session.authExpiresAtMs };
    this.pendingExpiries.add(deadline);
    return () => this.pendingExpiries.delete(deadline);
  }

  activeAttachment(
    socket: WebSocket,
    include?: SocketFilter,
  ): RoomSocketAttachment | null {
    if (socket.readyState !== WebSocket.OPEN) return null;
    const attachment = readSocketAttachment(socket);
    if (include && !include(attachment)) return null;
    if (
      this.requireV2 &&
      isMatchAttachment(attachment) &&
      !socketAttachmentV2(attachment)
    ) {
      closeSocket(socket, 1012, "Game update required");
      return null;
    }
    if (unsupportedReactionAttachment(attachment)) {
      closeSocket(socket, 1008, "Unsupported reaction protocol");
      return null;
    }
    const authenticated = socketAttachmentRequiresSession(attachment, () =>
      this.ctx.getTags(socket),
    );
    if (!authenticated || socketAttachmentSessionCurrent(attachment))
      return attachment;
    closeSocket(socket, 4001, "Session expired");
    return null;
  }

  active(socket: WebSocket): boolean {
    return this.activeAttachment(socket) !== null;
  }

  send(socket: WebSocket, message: string): void {
    if (this.active(socket)) sendMessage(socket, message);
  }

  broadcast(
    sockets: readonly WebSocket[],
    messageFor: (
      socket: WebSocket,
      attachment: RoomSocketAttachment,
    ) => string | null,
    include?: SocketFilter,
  ): void {
    for (const socket of sockets) {
      const attachment = this.activeAttachment(socket, include);
      if (!attachment) continue;
      const message = messageFor(socket, attachment);
      if (message === null || socket.readyState !== WebSocket.OPEN) continue;
      if (!socketSessionCurrent(attachment)) {
        closeSocket(socket, 4001, "Session expired");
        continue;
      }
      sendMessage(socket, message);
    }
  }

  async heartbeat(socket: WebSocket, database: D1Database): Promise<boolean> {
    const control = await readApplicationDataControl(database);
    if (
      control.phase !== "active" ||
      control.dataEpoch !== APPLICATION_DATA_EPOCH
    )
      throw new ApplicationDataUnavailable();
    const local = readApplicationObjectControl(this.ctx.storage);
    if (
      local.phase !== "active" ||
      local.generation !== control.generation ||
      local.dataEpoch !== control.dataEpoch
    )
      throw new ApplicationDataUnavailable();
    if (!this.checkedExpiry) this.nextExpiry(socket);
    const attachment = this.activeAttachment(socket);
    if (!attachment) return false;
    sendMessage(socket, REACTION_HEARTBEAT_RESPONSE);
    if (socketAttachmentV2(attachment)) {
      const payload = matchRevisionPayload(this.ctx.storage, attachment);
      if (payload === null) {
        closeSocket(socket, 1011, "Match revision unavailable");
        return false;
      }
      sendMessage(socket, payload);
    }
    return true;
  }

  nextExpiry(except?: WebSocket): number | null {
    let next: number | null = null;
    const now = Date.now();
    for (const { atMs } of this.pendingExpiries) {
      if (atMs > now) next = Math.min(next ?? Infinity, atMs);
    }
    for (const socket of this.ctx.getWebSockets()) {
      if (socket === except) continue;
      const attachment = this.activeAttachment(socket);
      next = nextSocketAttachmentExpiry(next, attachment);
    }
    this.checkedExpiry = true;
    return next;
  }
}
