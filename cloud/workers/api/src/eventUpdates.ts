import { DurableObject } from "cloudflare:workers";
import type {
  ApplicationAdmission,
  ApplicationAdmissionKind,
} from "./applicationAdmissions.ts";
import { ApplicationDataUnavailable } from "./applicationDataControl.ts";
import {
  currentApplicationAdmission,
  runApplicationOperation,
  scopedApplicationEnv,
} from "./applicationExecution.ts";
import {
  assertApplicationObjectAdmission,
  fenceApplicationObjectStorage,
  initializeApplicationObjectControl,
} from "./applicationObjectStorage.ts";
import {
  readApplicationAdmissionHeader,
  readApplicationRpcAdmission,
} from "./applicationRoomRpc.ts";
import { EventUpdatesRoom } from "./eventUpdatesRoom.ts";
import { closeOnMaintenance } from "./socketSession.ts";

export class EventUpdates extends DurableObject<Env> {
  private initialization: Promise<void> | null = null;
  private room!: EventUpdatesRoom;

  private async ensureRuntime(): Promise<void> {
    const admission = () => {
      const current = currentApplicationAdmission();
      if (!current) throw new ApplicationDataUnavailable();
      return current;
    };
    this.initialization ??= this.ctx.storage
      .transaction(async () => {
        await initializeApplicationObjectControl(this.ctx.storage, admission());
        assertApplicationObjectAdmission(this.ctx.storage, admission());
        const env = scopedApplicationEnv(this.env);
        this.room = new EventUpdatesRoom(this.ctx, {
          storage: fenceApplicationObjectStorage(this.ctx.storage, admission),
          epoch: env.EVENT_DB_BOOKMARK_EPOCH,
          readRevision: async (eventId) => {
            const row = await env.EVENT_DB.withSession("first-primary")
              .prepare(
                "SELECT revision FROM event_records_canonical WHERE event_id = ?",
              )
              .bind(eventId)
              .first<{ revision: number }>();
            return row?.revision ?? 0;
          },
        });
        this.ctx.setWebSocketAutoResponse();
      })
      .catch((error: unknown) => {
        this.initialization = null;
        throw error;
      });
    await this.initialization;
    assertApplicationObjectAdmission(this.ctx.storage, admission());
  }

  private withApplicationOperation<T>(
    kind: ApplicationAdmissionKind,
    work: () => Promise<T>,
    parent?: ApplicationAdmission,
  ): Promise<T> {
    return runApplicationOperation(
      this.env,
      kind,
      1,
      async () => {
        await this.ensureRuntime();
        return work();
      },
      this.ctx,
      parent,
    );
  }

  fetch(request: Request): Promise<Response> {
    return this.withApplicationOperation(
      "rpc",
      () => this.room.fetch(request),
      readApplicationAdmissionHeader(request),
    );
  }

  notifyEventChanged(
    eventId: string,
    epoch: string,
    revision: number,
    parent?: ApplicationAdmission,
  ): Promise<void> {
    return this.withApplicationOperation(
      "rpc",
      async () => this.room.notifyEventChanged(eventId, epoch, revision),
      readApplicationRpcAdmission(parent),
    );
  }

  alarm(): Promise<void> {
    return this.withApplicationOperation("alarm", () => this.room.alarm());
  }

  webSocketMessage(
    socket: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    return this.withApplicationOperation("socket", async () => {
      this.room.sessions.handleMessage(
        socket,
        message,
        "Event sockets are receive-only",
      );
    }).catch(closeOnMaintenance(socket));
  }

  webSocketClose(socket: WebSocket): Promise<void> {
    return this.withApplicationOperation("socket", async () =>
      socket.close(),
    ).catch(closeOnMaintenance(socket));
  }

  webSocketError(socket: WebSocket): Promise<void> {
    return this.withApplicationOperation("socket", async () =>
      socket.close(1011, "Socket failure"),
    ).catch(closeOnMaintenance(socket));
  }
}
