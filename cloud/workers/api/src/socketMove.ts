import {
  isSocketMoveCommand,
  MOVE_SOCKET_MAX_BYTES,
  type MoveCommand,
  type SocketMoveCommand,
  type SocketMoveReply,
  type SubmitMoveResponse,
} from "@mons/shared/game-sessions";
import { APPLICATION_DATA_EPOCH } from "@mons/shared/data-contract";
import { ApplicationDataUnavailable } from "./applicationDataControl.ts";
import { runApplicationOperation } from "./applicationExecution.ts";
import { AuthApiFailure } from "./authErrors.ts";
import { parseGuardedInviteRead } from "./automatchReadD1.ts";
import { enforceMatchMoveRateLimit, submitMove } from "./matchMove.ts";
import {
  assertMoveWritesAllowed,
  requireActiveMatchControl,
} from "./matchStateAuthority.ts";
import { canonicalMatchOperations } from "./matchStateClient.ts";
import { parseMatchStateControlResult } from "./matchStateD1.ts";
import type { MatchStateMoveRequest } from "./matchStateTypes.ts";
import { createD1ProfileOwnershipReader } from "./profileOwnershipD1.ts";
import type { GameSocketAttachment } from "./socketAttachmentRecords.ts";
import type { SocketSessions } from "./socketSession.ts";

type MoveSocket = GameSocketAttachment & {
  schemaVersion: 2;
  loginUid: string;
  authenticated: true;
  actorUid: string;
};

function decodeCommand(
  message: string | ArrayBuffer,
): SocketMoveCommand | null {
  if (
    typeof message !== "string" ||
    message.length > MOVE_SOCKET_MAX_BYTES ||
    (message.length * 3 > MOVE_SOCKET_MAX_BYTES &&
      new TextEncoder().encode(message).byteLength > MOVE_SOCKET_MAX_BYTES)
  )
    return null;
  try {
    const value: unknown = JSON.parse(message);
    return isSocketMoveCommand(value) ? value : null;
  } catch {
    return null;
  }
}

function matchesTarget(
  command: MoveCommand,
  attachment: GameSocketAttachment,
): attachment is MoveSocket {
  return (
    attachment.schemaVersion === 2 &&
    attachment.authenticated &&
    !!attachment.loginUid &&
    attachment.role !== "spectator" &&
    command.inviteId === attachment.inviteId &&
    command.matchId === attachment.matchId &&
    command.playerId === attachment.actorUid
  );
}

function failure(error: unknown): SocketMoveReply["result"] {
  return error instanceof AuthApiFailure
    ? { ok: false, error: error.code, message: error.message }
    : {
        ok: false,
        error: "unavailable",
        message: "gameplay-service-unavailable",
      };
}

export async function handleSocketMove(
  socket: WebSocket,
  attachment: GameSocketAttachment,
  message: string | ArrayBuffer,
  env: Env,
  ctx: DurableObjectState,
  sessions: SocketSessions,
  initialize: () => Promise<void>,
  commit: (
    input: MatchStateMoveRequest,
    checkSession: () => void,
  ) => Promise<SubmitMoveResponse>,
): Promise<void> {
  const frame = decodeCommand(message);
  if (!frame) {
    socket.close(1008, "Invalid game command");
    return;
  }
  const { command, id } = frame;
  let replied = false;
  const reply = (result: SocketMoveReply["result"]) => {
    if (replied) return;
    replied = true;
    sessions.send(
      socket,
      JSON.stringify({
        type: "move-result",
        id,
        result,
      } satisfies SocketMoveReply),
    );
  };
  if (
    !matchesTarget(command, attachment) ||
    (ctx.id.name && ctx.id.name !== command.inviteId)
  ) {
    reply({
      ok: false,
      error: "permission-denied",
      message: "permission-denied",
    });
    return;
  }
  const { loginUid, inviteId, authExpiresAtMs } = attachment;
  const checkSession = () => {
    if (authExpiresAtMs <= Date.now())
      throw new AuthApiFailure(
        401,
        "unauthenticated",
        "authentication-required",
      );
  };
  try {
    await enforceMatchMoveRateLimit(env.MOVE_RATE_LIMITER, loginUid);
    await runApplicationOperation(
      env,
      { kind: "socket", move: true, inviteId },
      APPLICATION_DATA_EPOCH,
      async (admitted, _, move) => {
        await initialize();
        try {
          checkSession();
          const control = requireActiveMatchControl(
            parseMatchStateControlResult(move?.result, true),
          );
          assertMoveWritesAllowed(control);
          const rows = move?.inviteResults;
          if (
            !rows ||
            !rows.every(
              (row) =>
                row?.success === true &&
                Array.isArray(row.results) &&
                row.results.length <= 1,
            )
          )
            throw new Error("invite-read-unavailable");
          const { invite } = parseGuardedInviteRead(inviteId, "metadata", rows);
          if (
            invite &&
            (invite.hostId !== attachment.hostId ||
              invite.guestId !== attachment.guestId)
          )
            throw new AuthApiFailure(
              403,
              "permission-denied",
              "permission-denied",
            );
          const operations = await canonicalMatchOperations(
            admitted,
            control.epoch,
            control.moveRevision,
          );
          reply(
            await submitMove(
              { uid: loginUid },
              command,
              {
                readProfileOwnershipSnapshot: (query) =>
                  createD1ProfileOwnershipReader(
                    admitted.PROFILE_DB,
                  ).readProfileOwnershipSnapshot(query),
                readInviteMetadata: async () => invite,
              },
              {
                submitCanonical: (input) =>
                  operations.submitCanonical(input, (move) =>
                    commit({ ...move, epoch: control.epoch }, checkSession),
                  ),
              },
            ),
          );
        } catch (error) {
          reply(failure(error));
        }
      },
      ctx,
    );
  } catch (error) {
    if (error instanceof ApplicationDataUnavailable) throw error;
    reply(failure(error));
  }
}
