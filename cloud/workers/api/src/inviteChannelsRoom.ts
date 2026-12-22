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
  sameInviteMetadata,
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
  isInviteChannel,
  untrimmedSocketInviteKey,
  type InviteChannel,
  type InviteSocketAttachment,
  type SocketInviteKey,
} from "./socketAttachmentRecords.ts";
import {
  readSocketAdmission,
  acceptChannelSnapshot,
  channelFull,
  channelRejection,
  snapshotRetryExhaustedResponse,
} from "./socketAdmission.ts";
import { channelPayload } from "./socketUpgrade.ts";
import type { SocketCapacityCheck } from "./socketCapacity.ts";
import type { InviteAlarmWork } from "./inviteAlarmCoordinator.ts";
import { channelSocketTag } from "./socketTags.ts";
import { SnapshotSource, type SnapshotVersion } from "./snapshotSource.ts";
import {
  admitSnapshot,
  MAX_SNAPSHOT_ATTEMPTS,
  metadataIsFresh,
  SnapshotRetryExhausted,
  wagersAreFresh,
} from "./snapshotAdmission.ts";

type MetadataRead = SnapshotVersion & {
  checkedAt: number;
  metadata: InviteMetadataReadResult;
  value: InviteDocument | null;
  version: number;
};

type WagerUnavailable = {
  status: "unavailable";
  phase: "read" | "projection" | "snapshot";
};

export type WagerRefreshResult = InviteWagersReadResult | WagerUnavailable;

type WagerRead = SnapshotVersion & {
  metadata: MetadataRead;
  wagers: WagerRefreshResult;
  startedAt: number;
  failureReported?: boolean;
};

type StoredInviteIdentity = {
  invite_id: string;
};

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
  capacityFull: SocketCapacityCheck;
  socketSessions: SocketSessions;
};

export class InviteChannelsRoom {
  private readonly snapshots: ReturnType<
    typeof createInviteChannelSnapshotStore
  >;
  private inviteId: string | null = null;
  private readonly metadata = new SnapshotSource<MetadataRead>();
  private readonly wagers = new SnapshotSource<WagerRead>();
  private pendingAdmissions = 0;
  private lastPublishedMetadata: InviteMetadataReadResult | null = null;
  private metadataVersion = 0;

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
    return this.metadata.invalidationGeneration;
  }

  refreshGeneration(): number {
    return this.metadata.generation;
  }

  matchMetadataVersion(): number {
    return this.metadataVersion;
  }

  invalidate(): void {
    this.lastPublishedMetadata = null;
    this.metadataVersion++;
    this.metadata.invalidate();
    this.wagers.invalidate();
  }

  invalidateWagers(): void {
    this.wagers.invalidate();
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
    sockets: WebSocket[],
  ): InviteMetadataReadResult {
    this.pinInvite(inviteId);
    const stored = this.snapshots.readMetadata();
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
          socketCanReceiveInvite(attachment, source) &&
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

  private revalidateWagerAccess(
    metadata: InviteMetadataReadResult,
    metadataSockets: WebSocket[],
  ): void {
    const sockets = this.inviteSockets("wagers");
    if (!sockets.length) return;
    const checked = new Set(metadataSockets);
    for (const socket of sockets) {
      if (checked.has(socket)) continue;
      const attachment = this.dependencies.socketSessions.activeAttachment(
        socket,
        isInviteChannel,
      );
      if (!attachment || attachment.channel === "game") continue;
      if (
        metadata.status === "missing" ||
        (metadata.status === "ok" &&
          !socketCanReceiveInvite(attachment, metadata))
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
          socketCanReceiveInvite(attachment, metadata)
            ? payload(attachment)
            : null,
        isInviteChannel,
      );
    }
    return { status: "ok", snapshot, metadata };
  }

  private freshMetadata(): MetadataRead | null {
    const read = this.metadata.current;
    return read && metadataIsFresh(read.checkedAt, Date.now()) ? read : null;
  }

  private metadataRead(inviteId: string): RoomInviteRead {
    return {
      inviteId,
      refreshGeneration: this.refreshGeneration(),
      invalidationGeneration: this.invalidationGeneration(),
    };
  }

  planMetadataRead(
    inviteId: string,
    fresh = false,
  ): RoomInviteRead | undefined {
    if (this.metadata.pending || (!fresh && this.freshMetadata())) return;
    return this.metadataRead(inviteId);
  }

  private async refreshMetadata(inviteId: string): Promise<MetadataRead> {
    for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
      const read = this.metadataRead(inviteId);
      const stamp = this.metadata.beginRefresh();
      const value = await this.dependencies.readInvite(inviteId, read);
      if (!this.metadata.isCurrent(stamp)) continue;
      const sockets = this.inviteSockets("metadata");
      const metadata = this.applyMetadata(
        inviteId,
        normalizeInviteMetadata(inviteId, value),
        sockets,
      );
      this.revalidateWagerAccess(metadata, sockets);
      if (
        this.lastPublishedMetadata &&
        !sameInviteMetadata(this.lastPublishedMetadata, metadata, "room")
      )
        this.metadataVersion++;
      this.lastPublishedMetadata = metadata;
      return this.metadata.publish({
        ...stamp,
        metadata,
        value,
        version: this.metadataVersion,
        checkedAt: Date.now(),
      });
    }
    throw new SnapshotRetryExhausted("invite");
  }

  private readMetadataSnapshot(inviteId: string): Promise<MetadataRead> {
    this.pinInvite(inviteId);
    return this.metadata.read(() => this.refreshMetadata(inviteId));
  }

  private async refreshWagers(
    inviteId: string,
    alarmMetadata: MetadataRead | null = null,
  ): Promise<WagerRead> {
    for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
      const stamp = this.wagers.beginRefresh();
      const startedAt = Date.now();
      let wagerStates: WagerStateSnapshot[] | WagerUnavailable;
      try {
        wagerStates = await this.dependencies.readWagerStates(inviteId);
      } catch {
        wagerStates = { status: "unavailable", phase: "read" };
      }
      const metadata =
        alarmMetadata &&
        !this.metadata.pending &&
        this.freshMetadata() === alarmMetadata
          ? alarmMetadata
          : await this.readMetadataSnapshot(inviteId);
      if (!this.wagers.isCurrent(stamp)) continue;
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
      const result = await this.metadata.serialize(() => {
        const latest = this.metadata.current;
        if (
          !latest ||
          !this.wagers.isCurrent(stamp) ||
          metadata.version !== latest.version
        )
          return null;
        let wagers: WagerRefreshResult;
        try {
          wagers = this.applyWagers(source, latest.metadata);
        } catch {
          wagers = { status: "unavailable", phase: "snapshot" };
        }
        return this.wagers.publish({
          ...stamp,
          metadata: latest,
          wagers,
          startedAt,
        });
      });
      if (result) return result;
    }
    throw new SnapshotRetryExhausted("invite");
  }

  private readWagerSnapshot(inviteId: string): Promise<WagerRead> {
    this.pinInvite(inviteId);
    return this.wagers.read(() => this.refreshWagers(inviteId));
  }

  async readMetadata(
    inviteId: string,
    allowCached = false,
  ): Promise<InviteMetadataReadResult> {
    this.pinInvite(inviteId);
    if (allowCached) {
      const pending = this.metadata.pending;
      if (pending) {
        const result = await pending;
        if (this.metadata.current === result) return result.metadata;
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
            this.wagers
              .serialize(() => this.refreshWagers(inviteId, alarmMetadata))
              .then(legacyWagers),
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
    return this.withAdmission(session, async () => {
      await this.scheduleInviteRefresh(
        Math.min(
          session.authenticated ? session.authExpiresAtMs : Infinity,
          Date.now() +
            Math.min(INVITE_METADATA_REFRESH_MS, INVITE_WAGERS_REFRESH_MS),
        ),
      );
      return work();
    });
  }

  private async withAdmission(
    session: SocketSession,
    work: () => Promise<Response>,
  ): Promise<Response> {
    const releaseSession =
      this.dependencies.socketSessions.trackAdmission(session);
    this.pendingAdmissions++;
    try {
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
      this.metadata.serialize(() =>
        this.wagers.current === read &&
        wagersAreFresh(read, this.metadata.current, Date.now())
          ? accept(read)
          : "stale",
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
    return this.wagers.serialize(() =>
      this.finalizeWagerAdmission(inviteId, this.wagers.current, (read) =>
        accept(read.wagers),
      ),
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
      return channelRejection(400, `Invalid ${channel} invite`);
    }
    const parsed = readSocketAdmission(request, {
      headerPrefix: name,
      protocol,
      actorUid,
    });
    if (parsed.status === "invalid")
      return channelRejection(400, `Invalid ${channel} admission`);
    if (parsed.status === "expired")
      return channelRejection(401, "Session expired");
    const { role, ip, session } = parsed.admission;
    const attachment: InviteSocketAttachment = {
      channel,
      schemaVersion: 1,
      inviteId,
      role,
      actorUid,
      ...session,
    };
    const source = channel === "metadata" ? this.metadata : this.wagers;
    const observedGeneration = source.generation;
    const observedMetadataGeneration = this.metadata.generation;
    const admit = async (): Promise<Response> => {
      if (this.dependencies.capacityFull(channel, role, ip))
        return channelFull(channel);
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
      ) =>
        acceptChannelSnapshot(this.ctx, this.dependencies, {
          attachment,
          admission: parsed.admission,
          protocol,
          source,
        });
      return admitSnapshot<Response>(async () => {
        if (channel === "metadata") {
          const cached = this.freshMetadata();
          const latest =
            cached && cached.generation > observedGeneration
              ? cached
              : await this.refreshMetadata(inviteId);
          return this.metadata.current === latest
            ? accept(latest.metadata)
            : null;
        }
        const cached = this.wagers.current;
        const candidate =
          cached &&
          cached.generation > observedGeneration &&
          cached.metadata.generation > observedMetadataGeneration
            ? cached
            : null;
        return this.finalizeWagerAdmission(inviteId, candidate, (read) =>
          accept(legacyWagers(read)),
        );
      }, snapshotRetryExhaustedResponse);
    };
    try {
      return await this.withAdmission(session, () => source.serialize(admit));
    } catch (error) {
      if (error instanceof SnapshotRetryExhausted)
        return snapshotRetryExhaustedResponse();
      throw error;
    }
  }
}
