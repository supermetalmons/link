import type { ApiTransportStatus } from "@mons/shared/api-contracts";
import type { InviteDocument } from "@mons/shared/invite-records";
import type { RoomInviteRead } from "./applicationAdmissions.ts";
import {
  INVITE_METADATA_REFRESH_MS,
  INVITE_METADATA_SOCKET_PROTOCOL,
  type InviteMetadataMessage,
  type InviteMetadataSnapshot,
} from "@mons/shared/invite-metadata";
import {
  INVITE_WAGERS_REFRESH_MS,
  INVITE_WAGERS_SOCKET_PROTOCOL,
  type InviteWagersMessage,
  type InviteWagersSnapshot,
} from "@mons/shared/invite-wagers";
import { isRegisteredSyncMatch } from "./matchSync.ts";
import { isSafeRecordKey } from "./recordKeys.ts";
import {
  normalizeInviteMetadata,
  type InviteMetadataReadResult,
} from "./inviteMetadata.ts";
import {
  normalizeInviteWagers,
  type InviteWagersReadResult,
  type InviteWagersSourceResult,
} from "./inviteWagers.ts";
import { composeInviteWagerSource } from "./inviteWagerSource.ts";
import { createInviteChannelSnapshotStore } from "./inviteChannelSnapshotStore.ts";
import type { WagerStateSnapshot } from "./wagerStateD1.ts";
import type { SocketSession, SocketSessions } from "./socketSession.ts";
import {
  socketCanReceiveInvite,
  socketAttachmentChannel,
  untrimmedSocketInviteKey,
  type InviteChannel,
  type InviteSocketAccess,
  type InviteSocketAttachment,
  type SocketAttachment,
  type SocketInviteKey,
} from "./socketAttachmentRecords.ts";
import {
  readSocketAdmission,
  validateCurrentSocketAdmission,
} from "./socketAdmission.ts";
import {
  acceptRoomSocket,
  channelPayload,
  sendSocketSnapshot,
  type InviteChannelSnapshotMessage,
} from "./socketUpgrade.ts";
import {
  socketCapacityFull,
  type SocketCapacityLimits,
} from "./socketCapacity.ts";
import type { InviteAlarmWork } from "./inviteAlarmCoordinator.ts";
import {
  admissionSocketTags,
  channelSocketTag,
  roleSocketTag,
  spectatorIpSocketTag,
  type SocketRole,
} from "./socketTags.ts";
type MetadataRead = {
  metadata: InviteMetadataReadResult;
  value: InviteDocument | null;
  generation: number;
  version: number;
  invalidationGeneration: number;
};

type WagerUnavailable = {
  status: "unavailable";
  phase: "read" | "projection" | "snapshot";
};

export type WagerRefreshResult = InviteWagersReadResult | WagerUnavailable;

type WagerRead = {
  metadata: MetadataRead;
  wagers: WagerRefreshResult;
  startedAt: number;
  failureReported?: boolean;
  generation: number;
  invalidationGeneration: number;
};

type StoredInviteIdentity = {
  invite_id: string;
};

export function canReceiveInvite(
  attachment: InviteSocketAccess | SocketAttachment,
  source: Extract<InviteMetadataReadResult, { status: "ok" }>,
): boolean {
  return socketCanReceiveInvite(attachment, source);
}

function isInviteChannel(attachment: SocketAttachment): boolean {
  const channel = socketAttachmentChannel(attachment);
  return channel === "metadata" || channel === "wagers" || channel === "game";
}

function legacyWagers(read: WagerRead): InviteWagersReadResult {
  const { wagers } = read;
  if (wagers.status !== "unavailable") return wagers;
  if (!read.failureReported) {
    read.failureReported = true;
    console.error({
      event: "invite_wagers_refresh_failed",
      phase: wagers.phase,
    });
  }
  return { status: "invalid" };
}

type InviteChannelsDependencies = {
  readInvite: (
    inviteId: string,
    read: RoomInviteRead,
  ) => Promise<InviteDocument | null>;
  readWagerStates: (inviteId: string) => Promise<WagerStateSnapshot[]>;
  scheduleAlarm: (atMs: number) => Promise<void>;
  capacityFull: (role: SocketRole) => boolean;
  socketSessions: SocketSessions;
  limits: SocketCapacityLimits;
};

export class InviteChannelsRoom {
  private readonly snapshots: ReturnType<
    typeof createInviteChannelSnapshotStore
  >;
  private inviteId: string | null = null;
  private metadataSequence: Promise<void> = Promise.resolve();
  private wagerSequence: Promise<void> = Promise.resolve();
  private pendingAdmissions = 0;
  private queuedMetadataRead: Promise<MetadataRead> | null = null;
  private activeMetadataRead: Promise<MetadataRead> | null = null;
  private queuedWagerRead: Promise<WagerRead> | null = null;
  private metadataRefreshGeneration = 0;
  private metadataVersion = 0;
  private wagerRefreshGeneration = 0;
  private inviteInvalidationGeneration = 0;
  private wagerInvalidationGeneration = 0;
  private metadataResult: MetadataRead | null = null;
  private wagerResult: WagerRead | null = null;
  private metadataCheckedAt = 0;

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly dependencies: InviteChannelsDependencies,
  ) {
    this.snapshots = createInviteChannelSnapshotStore(ctx.storage.sql);
  }

  pinInvite(inviteId: string, options?: { cache?: boolean }): void;
  pinInvite(
    inviteId: SocketInviteKey,
    options?: { cache?: boolean },
  ): asserts inviteId is string;
  pinInvite(
    inviteId: SocketInviteKey,
    options: { cache?: boolean } = {},
  ): asserts inviteId is string {
    if (
      untrimmedSocketInviteKey(inviteId) ||
      !isSafeRecordKey(inviteId) ||
      (this.ctx.id.name && this.ctx.id.name !== inviteId)
    ) {
      throw new TypeError("invalid-metadata-invite");
    }
    if (this.inviteId !== null) {
      if (this.inviteId !== inviteId)
        throw new TypeError("metadata-invite-conflict");
      return;
    }
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO invite_metadata_canonical (singleton, invite_id, snapshot_json, revision) VALUES (1, ?, NULL, 0)",
      inviteId,
    );
    const stored = this.ctx.storage.sql
      .exec<StoredInviteIdentity>(
        "SELECT invite_id FROM invite_metadata_canonical WHERE singleton = 1",
      )
      .one();
    if (stored.invite_id !== inviteId) {
      throw new TypeError("metadata-invite-conflict");
    }
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO invite_wagers_canonical (singleton, invite_id, snapshot_json, revision, source_fingerprint) VALUES (1, ?, NULL, 0, NULL)",
      inviteId,
    );
    if (options.cache !== false) this.inviteId = inviteId;
  }

  pinnedInviteId(): string {
    return this.ctx.storage.sql
      .exec<StoredInviteIdentity>(
        "SELECT invite_id FROM invite_metadata_canonical WHERE singleton = 1",
      )
      .one().invite_id;
  }

  invalidationGeneration(): number {
    return this.inviteInvalidationGeneration;
  }

  refreshGeneration(): number {
    return this.metadataRefreshGeneration;
  }

  invalidate(): void {
    this.inviteInvalidationGeneration++;
    this.wagerInvalidationGeneration++;
  }

  invalidateWagers(): void {
    this.wagerInvalidationGeneration++;
  }

  private inviteSockets(channel?: InviteChannel): WebSocket[] {
    return this.ctx.getWebSockets(
      channel ? channelSocketTag(channel) : undefined,
    );
  }

  private inviteSocketCount(channel?: InviteChannel): number {
    let count = 0;
    for (const socket of this.inviteSockets(channel)) {
      if (
        this.dependencies.socketSessions.activeAttachment(
          socket,
          isInviteChannel,
        )
      )
        count++;
    }
    return count;
  }

  private serializeMetadata<T>(work: () => T | Promise<T>): Promise<T> {
    const pending = this.metadataSequence.then(work);
    this.metadataSequence = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  private serializeWagers<T>(work: () => Promise<T>): Promise<T> {
    const pending = this.wagerSequence.then(work);
    this.wagerSequence = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  private async scheduleInviteRefresh(atMs: number): Promise<void> {
    this.ctx.storage.sql.exec(
      "INSERT INTO invite_refresh_schedule_canonical (singleton, next_at_ms) VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET next_at_ms = MIN(next_at_ms, excluded.next_at_ms)",
      atMs,
    );
    await this.dependencies.scheduleAlarm(atMs);
  }

  private applyMetadata(
    inviteId: string,
    result: InviteMetadataReadResult,
  ): InviteMetadataReadResult {
    this.pinInvite(inviteId);
    const stored = this.snapshots.readMetadata();
    const sockets = this.inviteSockets("metadata");
    if (result.status !== "ok") {
      for (const socket of sockets) {
        if (
          this.dependencies.socketSessions.activeAttachment(
            socket,
            isInviteChannel,
          )
        )
          socket.close(1008, "Invite metadata unavailable");
      }
      return result;
    }
    const comparison = { ...result.snapshot, revision: stored.revision };
    const changed = JSON.stringify(comparison) !== stored.snapshot_json;
    if (changed && stored.revision >= Number.MAX_SAFE_INTEGER) {
      throw new Error("metadata-revision-exhausted");
    }
    const snapshot: InviteMetadataSnapshot = {
      ...comparison,
      revision: changed ? stored.revision + 1 : stored.revision,
    };
    if (changed) {
      this.snapshots.writeMetadata(JSON.stringify(snapshot), snapshot.revision);
    }
    const source = { ...result, snapshot };
    const message: InviteMetadataMessage = {
      schemaVersion: 1,
      type: "snapshot",
      snapshot,
    };
    const payload = channelPayload(
      "metadata",
      changed ? JSON.stringify(message) : null,
    );
    const registered = new Map<string, boolean>();
    const hasMatch = (matchId: string) => {
      let found = registered.get(matchId);
      if (found === undefined) {
        found = isRegisteredSyncMatch(source, matchId);
        registered.set(matchId, found);
      }
      return found;
    };
    this.dependencies.socketSessions.broadcast(
      sockets,
      (socket, attachment) => {
        if (
          canReceiveInvite(attachment, source) &&
          (attachment.channel !== "game" || hasMatch(attachment.matchId))
        )
          return payload(attachment);
        socket.close(1008, "Invite access changed");
        return null;
      },
      isInviteChannel,
    );
    return source;
  }

  private revalidateWagerAccess(metadata: InviteMetadataReadResult): void {
    for (const socket of this.inviteSockets("wagers")) {
      const attachment = this.dependencies.socketSessions.activeAttachment(
        socket,
        isInviteChannel,
      );
      if (!attachment || attachment.channel === "game") continue;
      if (
        metadata.status === "missing" ||
        (metadata.status === "ok" && !canReceiveInvite(attachment, metadata))
      ) {
        socket.close(1008, "Invite access changed");
      }
    }
  }

  private applyWagers(
    result: InviteWagersSourceResult | WagerUnavailable,
    metadata: InviteMetadataReadResult,
  ): WagerRefreshResult {
    if (metadata.status !== "ok") return { status: metadata.status };
    if (result.status !== "ok") return result;
    const stored = this.snapshots.readWagers();
    const changed = result.fingerprint !== stored.source_fingerprint;
    if (changed && stored.revision >= Number.MAX_SAFE_INTEGER) {
      throw new Error("wagers-revision-exhausted");
    }
    const snapshot: InviteWagersSnapshot = {
      ...result.snapshot,
      revision: changed ? stored.revision + 1 : stored.revision,
    };
    if (changed) {
      this.snapshots.writeWagers(
        JSON.stringify(snapshot),
        snapshot.revision,
        result.fingerprint,
      );
      const message: InviteWagersMessage = {
        schemaVersion: 1,
        type: "snapshot",
        snapshot,
      };
      const payload = channelPayload("wagers", JSON.stringify(message));
      this.dependencies.socketSessions.broadcast(
        this.inviteSockets("wagers"),
        (_socket, attachment) =>
          canReceiveInvite(attachment, metadata) ? payload(attachment) : null,
        isInviteChannel,
      );
    }
    return { status: "ok", snapshot, metadata };
  }

  private metadataCurrent(result: MetadataRead): boolean {
    return (
      this.metadataResult === result &&
      result.generation === this.metadataRefreshGeneration &&
      result.invalidationGeneration === this.inviteInvalidationGeneration
    );
  }

  private freshMetadata(): MetadataRead | null {
    return this.metadataResult &&
      this.metadataCurrent(this.metadataResult) &&
      Date.now() - this.metadataCheckedAt < INVITE_METADATA_REFRESH_MS
      ? this.metadataResult
      : null;
  }

  private metadataRead(inviteId: string): RoomInviteRead {
    return {
      inviteId,
      refreshGeneration: this.metadataRefreshGeneration,
      invalidationGeneration: this.inviteInvalidationGeneration,
    };
  }

  planMetadataRead(
    inviteId: string,
    fresh = false,
  ): RoomInviteRead | undefined {
    if (
      this.queuedMetadataRead ||
      this.activeMetadataRead ||
      (!fresh && this.freshMetadata())
    )
      return;
    return this.metadataRead(inviteId);
  }

  private wagersCurrent(result: WagerRead): boolean {
    return (
      this.wagerResult === result &&
      (result.wagers.status !== "ok" ||
        Date.now() - result.startedAt < INVITE_WAGERS_REFRESH_MS) &&
      result.generation === this.wagerRefreshGeneration &&
      result.invalidationGeneration === this.wagerInvalidationGeneration &&
      this.metadataResult !== null &&
      this.metadataCurrent(this.metadataResult) &&
      result.metadata.version === this.metadataResult.version &&
      result.metadata.invalidationGeneration ===
        this.inviteInvalidationGeneration
    );
  }

  private async refreshMetadata(inviteId: string): Promise<MetadataRead> {
    const previous = this.metadataResult;
    this.metadataResult = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const read = this.metadataRead(inviteId);
      const generation = ++this.metadataRefreshGeneration;
      const { invalidationGeneration } = read;
      const value = await this.dependencies.readInvite(inviteId, read);
      const source = normalizeInviteMetadata(inviteId, value);
      if (invalidationGeneration !== this.inviteInvalidationGeneration)
        continue;
      const metadata = this.applyMetadata(inviteId, source);
      this.revalidateWagerAccess(metadata);
      const version =
        previous &&
        JSON.stringify(previous.metadata) === JSON.stringify(metadata)
          ? previous.version
          : ++this.metadataVersion;
      const result = {
        metadata,
        value,
        generation,
        version,
        invalidationGeneration,
      };
      this.metadataResult = result;
      this.metadataCheckedAt = Date.now();
      return result;
    }
    throw new Error("invite-source-kept-changing");
  }

  private readMetadataSnapshot(inviteId: string): Promise<MetadataRead> {
    this.pinInvite(inviteId);
    if (!this.queuedMetadataRead) {
      this.queuedMetadataRead = this.serializeMetadata(() => {
        this.queuedMetadataRead = null;
        const pending = this.refreshMetadata(inviteId);
        this.activeMetadataRead = pending;
        return pending.finally(() => {
          if (this.activeMetadataRead === pending)
            this.activeMetadataRead = null;
        });
      });
    }
    return this.queuedMetadataRead;
  }

  private async refreshWagers(
    inviteId: string,
    alarmMetadata: MetadataRead | null = null,
  ): Promise<WagerRead> {
    this.wagerResult = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const generation = ++this.wagerRefreshGeneration;
      const metadataInvalidationGeneration = this.inviteInvalidationGeneration;
      const invalidationGeneration = this.wagerInvalidationGeneration;
      const startedAt = Date.now();
      let wagerStates: WagerStateSnapshot[] | WagerUnavailable;
      try {
        wagerStates = await this.dependencies.readWagerStates(inviteId);
      } catch {
        wagerStates = { status: "unavailable", phase: "read" };
      }
      const metadata =
        alarmMetadata &&
        this.metadataCurrent(alarmMetadata) &&
        !this.queuedMetadataRead &&
        !this.activeMetadataRead &&
        Date.now() - this.metadataCheckedAt < INVITE_METADATA_REFRESH_MS
          ? alarmMetadata
          : await this.readMetadataSnapshot(inviteId);
      if (
        metadataInvalidationGeneration !== this.inviteInvalidationGeneration ||
        invalidationGeneration !== this.wagerInvalidationGeneration
      )
        continue;
      let source: InviteWagersSourceResult | WagerUnavailable;
      try {
        source = Array.isArray(wagerStates)
          ? await normalizeInviteWagers(
              inviteId,
              composeInviteWagerSource(metadata.value, wagerStates),
              metadata.metadata,
            )
          : wagerStates;
      } catch {
        source = { status: "unavailable", phase: "projection" };
      }
      const result = await this.serializeMetadata(async () => {
        const latest = this.metadataResult;
        if (
          !latest ||
          !this.metadataCurrent(latest) ||
          latest.version !== metadata.version ||
          metadataInvalidationGeneration !==
            this.inviteInvalidationGeneration ||
          invalidationGeneration !== this.wagerInvalidationGeneration
        )
          return null;
        let wagers: WagerRefreshResult;
        try {
          wagers = this.applyWagers(source, latest.metadata);
        } catch {
          wagers = { status: "unavailable", phase: "snapshot" };
        }
        const result = {
          metadata: latest,
          wagers,
          startedAt,
          generation,
          invalidationGeneration,
        };
        this.wagerResult = result;
        return result;
      });
      if (result) return result;
    }
    throw new Error("invite-source-kept-changing");
  }

  private readWagerSnapshot(inviteId: string): Promise<WagerRead> {
    this.pinInvite(inviteId);
    if (!this.queuedWagerRead) {
      this.queuedWagerRead = this.serializeWagers(() => {
        this.queuedWagerRead = null;
        return this.refreshWagers(inviteId);
      });
    }
    return this.queuedWagerRead;
  }

  async readMetadata(
    inviteId: string,
    allowCached = false,
  ): Promise<InviteMetadataReadResult> {
    this.pinInvite(inviteId);
    if (allowCached) {
      const pending = this.queuedMetadataRead || this.activeMetadataRead;
      if (pending) {
        const result = await pending;
        if (this.metadataCurrent(result)) return result.metadata;
      }
      const cached = this.freshMetadata();
      if (cached) return cached.metadata;
    }
    return (await this.readMetadataSnapshot(inviteId)).metadata;
  }

  async refreshCommittedMetadata(
    inviteId: string,
    matchesSubscribed: boolean,
  ): Promise<void> {
    this.pinInvite(inviteId);
    const wagersSubscribed = this.inviteSocketCount("wagers") > 0;
    const channelsSubscribed =
      wagersSubscribed || this.inviteSocketCount("metadata") > 0;
    if (channelsSubscribed) {
      await this.scheduleInviteRefresh(
        Date.now() + (wagersSubscribed ? 0 : INVITE_METADATA_REFRESH_MS),
      );
    }
    if (!channelsSubscribed && !matchesSubscribed) return;
    await this.readMetadataSnapshot(inviteId);
  }

  async readWagers(inviteId: string): Promise<InviteWagersReadResult> {
    return legacyWagers(await this.readWagerSnapshot(inviteId));
  }

  async readGameWagers(inviteId: string): Promise<WagerRefreshResult> {
    return (await this.readWagerSnapshot(inviteId)).wagers;
  }

  async refreshIfSubscribed(
    inviteId: string,
    channel?: InviteChannel,
  ): Promise<void> {
    if (this.inviteSocketCount(channel) === 0) return;
    this.pinInvite(inviteId);
    await this.scheduleInviteRefresh(Date.now());
  }

  prepareAlarm(): InviteAlarmWork | null {
    const idle = this.inviteSocketCount() === 0 && this.pendingAdmissions === 0;
    const scheduled = this.nextAlarm();
    if (idle) {
      if (scheduled !== null)
        this.ctx.storage.sql.exec(
          "DELETE FROM invite_refresh_schedule_canonical",
        );
      return null;
    }
    if (scheduled !== null && scheduled > Date.now()) return null;
    const nextAtMs =
      Date.now() +
      Math.min(INVITE_METADATA_REFRESH_MS, INVITE_WAGERS_REFRESH_MS);
    this.ctx.storage.sql.exec(
      "INSERT INTO invite_refresh_schedule_canonical (singleton, next_at_ms) VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET next_at_ms = excluded.next_at_ms",
      nextAtMs,
    );
    const inviteId = this.pinnedInviteId();
    let alarmMetadata: MetadataRead | null = null;
    const refresh = async (work: () => Promise<unknown>) => {
      try {
        await work();
      } catch (error) {
        console.error(
          JSON.stringify({
            event: "invite_source_refresh_failed",
            inviteId,
            kind: error instanceof Error ? error.name : "unknown",
          }),
        );
      }
    };
    return {
      schedule: () => this.dependencies.scheduleAlarm(nextAtMs),
      metadata: async () => {
        if (this.inviteSocketCount() > 0)
          await refresh(async () => {
            alarmMetadata = await this.readMetadataSnapshot(inviteId);
          });
      },
      wagers: async () => {
        if (this.inviteSocketCount("wagers") > 0)
          await refresh(() =>
            this.serializeWagers(() =>
              this.refreshWagers(inviteId, alarmMetadata),
            ).then(legacyWagers),
          );
      },
    };
  }

  nextAlarm(): number | null {
    const [scheduled] = this.ctx.storage.sql
      .exec<{ next_at_ms: number }>(
        "SELECT next_at_ms FROM invite_refresh_schedule_canonical WHERE singleton = 1",
      )
      .toArray();
    return scheduled?.next_at_ms ?? null;
  }

  async withGameAdmission(
    inviteId: string,
    session: SocketSession,
    work: () => Promise<Response>,
  ): Promise<Response> {
    this.pinInvite(inviteId);
    const releaseSession =
      this.dependencies.socketSessions.trackAdmission(session);
    this.pendingAdmissions++;
    try {
      await this.scheduleInviteRefresh(
        Math.min(
          session.authenticated ? session.authExpiresAtMs : Infinity,
          Date.now() +
            Math.min(INVITE_METADATA_REFRESH_MS, INVITE_WAGERS_REFRESH_MS),
        ),
      );
      return await work();
    } finally {
      releaseSession();
      this.pendingAdmissions--;
    }
  }

  private async finalizeWagerAdmission(
    inviteId: string,
    candidate: WagerRead | null,
    accept: (read: WagerRead) => Response | null,
  ): Promise<Response | null> {
    const tryAccept = (read: WagerRead) =>
      this.serializeMetadata(() =>
        this.wagersCurrent(read) ? accept(read) : "stale",
      );
    if (candidate) {
      const result = await tryAccept(candidate);
      if (result !== "stale") return result;
    }
    const refreshed = await this.refreshWagers(inviteId);
    const result = await tryAccept(refreshed);
    return result === "stale" ? null : result;
  }

  finalizeGameAdmission(
    inviteId: string,
    accept: (wagers: WagerRefreshResult) => Response | null,
  ): Promise<Response | null> {
    return this.serializeWagers(() =>
      this.finalizeWagerAdmission(inviteId, this.wagerResult, (read) =>
        accept(read.wagers),
      ),
    );
  }

  inviteRoomFull(
    channel: InviteChannel,
    role: SocketRole,
    ip: string,
  ): boolean {
    const sockets = this.inviteSocketCount(channel);
    const roleCount = (value: SocketRole) =>
      this.ctx.getWebSockets(roleSocketTag(channel, value)).length;
    return (
      this.dependencies.capacityFull(role) ||
      socketCapacityFull(
        role,
        {
          sockets,
          spectators: roleCount("spectator"),
          spectatorsPerIp: this.ctx.getWebSockets(
            spectatorIpSocketTag(channel, ip),
          ).length,
          socketsForRole: roleCount(role),
        },
        this.dependencies.limits,
      )
    );
  }

  async fetch(request: Request, channel: InviteChannel): Promise<Response> {
    const name = channel === "metadata" ? "Metadata" : "Wagers";
    const protocol =
      channel === "metadata"
        ? INVITE_METADATA_SOCKET_PROTOCOL
        : INVITE_WAGERS_SOCKET_PROTOCOL;
    const header = (field: string) =>
      request.headers.get(`X-Mons-${name}-${field}`);
    let inviteId: string;
    let actorUid: string | null;
    try {
      inviteId = decodeURIComponent(header("Invite") || "");
      const actor = header("Actor");
      actorUid = actor ? decodeURIComponent(actor) : null;
      this.pinInvite(inviteId);
    } catch {
      return new Response(`Invalid ${channel} invite`, {
        status: 400 satisfies ApiTransportStatus<
          | "GET /invites/:inviteId/metadata/socket"
          | "GET /invites/:inviteId/wagers/socket",
          "text"
        >,
      });
    }
    const parsed = readSocketAdmission(request, {
      headerPrefix: name,
      protocol,
      actorUid,
    });
    if (parsed.status === "invalid") {
      return new Response(`Invalid ${channel} admission`, {
        status: 400 satisfies ApiTransportStatus<
          | "GET /invites/:inviteId/metadata/socket"
          | "GET /invites/:inviteId/wagers/socket",
          "text"
        >,
      });
    }
    if (parsed.status === "expired")
      return new Response("Session expired", {
        status: 401 satisfies ApiTransportStatus<
          | "GET /invites/:inviteId/metadata/socket"
          | "GET /invites/:inviteId/wagers/socket",
          "text"
        >,
      });
    const { role, ip, session } = parsed.admission;
    const attachment: InviteSocketAttachment = {
      channel,
      schemaVersion: 1,
      inviteId,
      role,
      actorUid,
      ...session,
    };
    const observedMetadataGeneration = this.metadataRefreshGeneration;
    const observedGeneration =
      channel === "metadata"
        ? observedMetadataGeneration
        : this.wagerRefreshGeneration;
    const admit = async (): Promise<Response> => {
      if (this.inviteRoomFull(channel, role, ip)) {
        return new Response(`${name} room is full`, {
          status: 429 satisfies ApiTransportStatus<
            | "GET /invites/:inviteId/metadata/socket"
            | "GET /invites/:inviteId/wagers/socket",
            "text"
          >,
          headers: { "Retry-After": "60" },
        });
      }
      if (session.authenticated)
        await this.dependencies.scheduleAlarm(session.authExpiresAtMs);
      await this.scheduleInviteRefresh(
        Date.now() +
          (channel === "metadata"
            ? INVITE_METADATA_REFRESH_MS
            : INVITE_WAGERS_REFRESH_MS),
      );
      const accept = (
        source: InviteMetadataReadResult | InviteWagersReadResult,
        metadata: InviteMetadataReadResult,
      ): Response => {
        if (source.status !== "ok" || metadata.status !== "ok") {
          return new Response(`Invite ${channel} unavailable`, {
            status: (source.status === "missing"
              ? 404
              : 409) satisfies ApiTransportStatus<
              | "GET /invites/:inviteId/metadata/socket"
              | "GET /invites/:inviteId/wagers/socket",
              "text"
            >,
          });
        }
        const rejected = validateCurrentSocketAdmission({
          channel,
          admission: parsed.admission,
          current: {
            revision: source.snapshot.revision,
            passwordProtected: metadata.passwordProtected,
          },
          canReceive: () => canReceiveInvite(attachment, metadata),
          capacityFull: () => this.inviteRoomFull(channel, role, ip),
        });
        if (rejected) return rejected;
        const pair = acceptRoomSocket(
          this.ctx,
          attachment,
          admissionSocketTags(channel, role, ip),
        );
        const message: InviteChannelSnapshotMessage = {
          schemaVersion: 1,
          type: "snapshot",
          snapshot: source.snapshot,
        };
        return sendSocketSnapshot(
          this.dependencies.socketSessions,
          pair,
          message,
          protocol,
        );
      };
      for (let attempt = 0; attempt < 3; attempt++) {
        if (channel === "metadata") {
          const latest =
            this.metadataResult &&
            this.metadataResult.generation > observedGeneration &&
            this.metadataCurrent(this.metadataResult)
              ? this.metadataResult
              : await this.refreshMetadata(inviteId);
          if (!this.metadataCurrent(latest)) continue;
          return accept(latest.metadata, latest.metadata);
        }
        const candidate =
          this.wagerResult &&
          this.wagerResult.generation > observedGeneration &&
          this.wagerResult.metadata.generation > observedMetadataGeneration
            ? this.wagerResult
            : null;
        const response = await this.finalizeWagerAdmission(
          inviteId,
          candidate,
          (read) => accept(legacyWagers(read), read.metadata.metadata),
        );
        if (response) return response;
      }
      throw new Error("invite-source-kept-changing");
    };
    const releaseSession =
      this.dependencies.socketSessions.trackAdmission(session);
    this.pendingAdmissions++;
    return (
      channel === "metadata"
        ? this.serializeMetadata(admit)
        : this.serializeWagers(admit)
    ).finally(() => {
      releaseSession();
      this.pendingAdmissions--;
    });
  }
}
