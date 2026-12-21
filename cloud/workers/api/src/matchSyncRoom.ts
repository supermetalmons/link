import { isDeepStrictEqual } from "node:util";
import type { ApiTransportStatus } from "@mons/shared/api-contracts";
import {
  MATCH_SYNC_REFRESH_MS,
  MATCH_SYNC_SOCKET_PROTOCOL,
  MATCH_SYNC_LEGACY_SOCKET_PROTOCOL,
  type MatchSyncSnapshot,
} from "@mons/shared/match-sync";
import { isSafeRecordKey } from "./recordKeys.ts";
import type { InviteMetadataReadResult } from "./inviteMetadata.ts";
import {
  createMatchSyncDelta,
  createMatchSyncSnapshot,
  encodeMatchSyncSnapshot,
  isRegisteredSyncMatch,
  type MatchSyncMetadata,
  type MatchSyncReadResult,
} from "./matchSync.ts";
import { createMatchSyncSnapshotStore } from "./matchSyncSnapshotStore.ts";
import type { SocketSessions } from "./socketSession.ts";
import {
  readSocketAttachment,
  isMatchAttachment,
  socketAttachmentInviteKey,
  socketAttachmentMatchKey,
  socketAttachmentMatches,
  socketAttachmentV2,
  untrimmedSocketMatchKey,
  type InviteSocketAccessPolicy,
  type MatchSocketAttachment,
  type SocketInviteKey,
  type SocketMatchKey,
} from "./socketAttachmentRecords.ts";
import {
  readSocketAdmission,
  validateCurrentSocketAdmission,
} from "./socketAdmission.ts";
import {
  channelPayload,
  acceptRoomSocket,
  sendSocketSnapshot,
} from "./socketUpgrade.ts";
import {
  admissionSocketTags,
  channelSocketTag,
  type SocketRole,
} from "./socketTags.ts";
import { isPendingTransition } from "./gameSessionIntentRecords.ts";
import type {
  CommittedMatchMove,
  MatchStateSyncReadRequest,
  MatchStateSyncReadResult,
} from "./matchStateTypes.ts";
export const MATCH_SYNC_REPAIR_MS = 5_000;
export const MAX_CACHED_MATCH_SYNC_STATES = 64;
const MAX_REFRESH_VERSIONS = 3;
const MAX_SOURCE_ATTEMPTS = 3;

type RefreshPurpose = "move" | "admission" | "read";
type MatchReadState = {
  generation: number;
  pending?: Promise<MatchSyncReadResult>;
  purpose: RefreshPurpose;
  checkedAt: number;
  inviteGeneration: number;
  sourceEpoch: number;
  projection?: {
    sourceEpoch: number;
    matchRevision: number;
    metadataRevision: number;
    snapshot: MatchSyncSnapshot;
  };
  result?: Extract<MatchSyncReadResult, { status: "ok" }>;
};

type MatchRoomDependencies = {
  snapshotsOnly: boolean;
  pinInvite: (inviteId: SocketInviteKey) => asserts inviteId is string;
  readMetadata: (inviteId: string) => Promise<InviteMetadataReadResult>;
  inviteGeneration: () => number;
  sourceEpoch: () => number;
  readSyncState: (
    input: MatchStateSyncReadRequest,
  ) => MatchStateSyncReadResult | Promise<MatchStateSyncReadResult>;
  scheduleAlarm: (atMs: number) => Promise<void>;
  capacityFull: (role: SocketRole, ip: string) => boolean;
  canReceive: InviteSocketAccessPolicy<MatchSyncMetadata>;
  socketSessions: SocketSessions;
};

function projectMove(
  projection: NonNullable<MatchReadState["projection"]>,
  move: CommittedMatchMove,
) {
  const { snapshot } = projection;
  if (
    move.inviteId !== snapshot.inviteId ||
    move.matchId !== snapshot.matchId ||
    move.epoch !== projection.sourceEpoch ||
    move.revision !== projection.matchRevision + 1
  )
    return;
  const host = move.playerId === snapshot.hostPlayerId && snapshot.hostMatch;
  const guest = move.playerId === snapshot.guestPlayerId && snapshot.guestMatch;
  if (!host && !guest) return;
  return {
    status: "changed" as const,
    epoch: move.epoch,
    revision: move.revision,
    playerMatch: host ? move.value : snapshot.hostMatch,
    opponentMatch: guest ? move.value : snapshot.guestMatch,
  };
}

export class MatchSyncRoom {
  private readonly states = new Map<string, MatchReadState>();
  private readonly admissions = new Map<SocketMatchKey, number>();
  private readonly snapshots: ReturnType<typeof createMatchSyncSnapshotStore>;
  private readSyncState: MatchRoomDependencies["readSyncState"];

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly dependencies: MatchRoomDependencies,
  ) {
    this.snapshots = createMatchSyncSnapshotStore(ctx.storage.sql);
    this.readSyncState = dependencies.readSyncState;
  }

  private visitSubscribers(
    visit: (socket: WebSocket, matchId: SocketMatchKey) => void,
  ): void {
    for (const socket of this.ctx.getWebSockets(channelSocketTag("matches"))) {
      const attachment =
        this.dependencies.socketSessions.activeAttachment(socket);
      if (isMatchAttachment(attachment)) {
        visit(socket, socketAttachmentMatchKey(attachment));
      }
    }
  }

  private subscribedMatches(): Set<SocketMatchKey> {
    const ids = new Set<SocketMatchKey>();
    this.visitSubscribers((_socket, matchId) => ids.add(matchId));
    return ids;
  }

  private socketGroups(): Map<SocketMatchKey, WebSocket[]> {
    const groups = new Map<SocketMatchKey, WebSocket[]>();
    this.visitSubscribers((socket, matchId) => {
      const group = groups.get(matchId);
      if (group) group.push(socket);
      else groups.set(matchId, [socket]);
    });
    return groups;
  }

  private state(matchId: string): MatchReadState {
    let state = this.states.get(matchId);
    if (!state) {
      state = {
        generation: 0,
        purpose: "read",
        checkedAt: 0,
        inviteGeneration: -1,
        sourceEpoch: -1,
      };
    }
    this.states.delete(matchId);
    this.states.set(matchId, state);
    return state;
  }

  private pruneStates(): void {
    if (this.states.size <= MAX_CACHED_MATCH_SYNC_STATES) return;
    const subscribed = this.subscribedMatches();
    for (const [matchId, state] of this.states) {
      if (this.states.size <= MAX_CACHED_MATCH_SYNC_STATES) break;
      if (
        state.pending ||
        this.admissions.has(matchId) ||
        subscribed.has(matchId)
      )
        continue;
      this.states.delete(matchId);
    }
  }

  hasSubscribers(matchId?: SocketMatchKey): boolean {
    let subscribed = false;
    this.visitSubscribers((_socket, key) => {
      if (matchId === undefined || key === matchId) subscribed = true;
    });
    return subscribed;
  }

  private close(matchId: string, code: number, reason: string): void {
    this.visitSubscribers((socket, key) => {
      if (key === matchId) socket.close(code, reason);
    });
    this.snapshots.clearDeadline(matchId);
  }

  private apply(
    snapshot: MatchSyncSnapshot,
    metadata: MatchSyncMetadata,
    previous = this.snapshots.read(snapshot.matchId)?.snapshot,
  ): MatchSyncSnapshot {
    const previousRevision = previous?.revision ?? 0;
    const next = { ...snapshot, revision: previousRevision + 1 };
    const delta =
      !this.dependencies.snapshotsOnly &&
      previous &&
      createMatchSyncDelta(previous, next);
    if (previous && !delta) {
      const current = { ...snapshot, revision: previousRevision };
      if (
        JSON.stringify(current) === JSON.stringify(previous) ||
        isDeepStrictEqual(current, previous)
      ) {
        this.updateSubscribers(snapshot.matchId, metadata, null);
        return previous;
      }
    }
    if (previousRevision >= Number.MAX_SAFE_INTEGER)
      throw new Error("match-sync-revision-exhausted");
    const encoded = encodeMatchSyncSnapshot(next);
    const patch = delta ? JSON.stringify(delta) : null;
    this.snapshots.write(next.matchId, encoded.snapshotJson, next.revision);
    this.updateSubscribers(
      next.matchId,
      metadata,
      encoded.message,
      patch && new TextEncoder().encode(patch).byteLength < encoded.bytes
        ? patch
        : null,
    );
    return next;
  }

  private updateSubscribers(
    matchId: string,
    metadata: MatchSyncMetadata,
    message: string | null,
    patch: string | null = null,
  ): void {
    const payload = channelPayload("matches", message);
    const delta = patch === null ? null : channelPayload("matches", patch);
    this.dependencies.socketSessions.broadcast(
      this.ctx.getWebSockets(channelSocketTag("matches")),
      (socket, attachment) => {
        if (
          !isMatchAttachment(attachment) ||
          !socketAttachmentMatches(attachment, matchId)
        )
          return null;
        if (this.dependencies.canReceive(attachment, metadata))
          return delta && socketAttachmentV2(attachment)
            ? delta(attachment)
            : payload(attachment);
        socket.close(1008, "Invite access changed");
        return null;
      },
    );
  }

  private async scheduleMatch(
    matchId: string,
    atMs: number,
    preserveEarlier = false,
    admitting = false,
  ): Promise<void> {
    if (
      !admitting &&
      !this.admissions.get(matchId) &&
      !this.hasSubscribers(matchId)
    ) {
      this.snapshots.clearDeadline(matchId);
      return;
    }
    this.snapshots.setDeadline(matchId, atMs, preserveEarlier);
    await this.dependencies.scheduleAlarm(atMs);
  }

  private needsRepairSchedule(
    matchId: string,
    purpose: RefreshPurpose,
  ): boolean {
    // Only a normal refresh consumes a deadline. Overlapping admissions can restore a missing one.
    return (
      purpose === "read" ||
      (this.admissions.has(matchId) && !this.snapshots.hasDeadline(matchId))
    );
  }

  private async readSource(
    inviteId: string,
    matchId: string,
    state: MatchReadState,
    sourceEpoch: number,
    current: () => boolean,
    move?: CommittedMatchMove,
  ) {
    const metadata = await this.dependencies.readMetadata(inviteId);
    if (!current()) return;
    if (metadata.status !== "ok")
      return { status: metadata.status, reason: "Invite unavailable" };
    if (!isRegisteredSyncMatch(metadata, matchId))
      return { status: "missing" as const, reason: "Match unavailable" };
    const projection = state.projection;
    const reusable =
      projection &&
      projection.sourceEpoch === sourceEpoch &&
      projection.metadataRevision === metadata.snapshot.revision &&
      projection.snapshot.inviteId === inviteId &&
      projection.snapshot.matchId === matchId &&
      projection.snapshot.hostPlayerId === metadata.snapshot.hostId &&
      projection.snapshot.guestPlayerId === metadata.snapshot.guestId
        ? projection
        : undefined;
    const projected =
      move &&
      reusable &&
      state.inviteGeneration === this.dependencies.inviteGeneration()
        ? projectMove(reusable, move)
        : undefined;
    const pair = await this.readSyncState({
      inviteId,
      epoch: sourceEpoch,
      matchId,
      playerId: metadata.snapshot.hostId,
      opponentId: metadata.snapshot.guestId,
      ...(reusable
        ? { knownRevision: projected?.revision ?? reusable.matchRevision }
        : {}),
    });
    if (
      projected &&
      pair.status === "unchanged" &&
      pair.revision === projected.revision &&
      pair.epoch === projected.epoch
    )
      return { status: "ok" as const, metadata, pair: projected, reusable };
    return { status: "ok" as const, metadata, pair, reusable };
  }

  private async refresh(
    inviteId: string,
    matchId: string,
    state: MatchReadState,
    move?: CommittedMatchMove,
  ): Promise<MatchSyncReadResult> {
    try {
      for (let pass = 0; pass < MAX_REFRESH_VERSIONS; pass++) {
        delete state.result;
        const generation = state.generation;
        const inviteGeneration = this.dependencies.inviteGeneration();
        const sourceEpoch = this.dependencies.sourceEpoch();
        const current = () =>
          generation === state.generation &&
          inviteGeneration === this.dependencies.inviteGeneration() &&
          sourceEpoch === this.dependencies.sourceEpoch();
        let source;
        for (let attempt = 1; attempt <= MAX_SOURCE_ATTEMPTS; attempt++) {
          try {
            source = await this.readSource(
              inviteId,
              matchId,
              state,
              sourceEpoch,
              current,
              pass === 0 && attempt === 1 ? move : undefined,
            );
            break;
          } catch (error) {
            if (!current()) break;
            delete state.projection;
            if (state.purpose === "move") throw error;
            if (attempt < MAX_SOURCE_ATTEMPTS) continue;
            if (!isPendingTransition(error)) {
              this.close(matchId, 1011, "Match source unavailable");
              throw error;
            }
            if (!this.needsRepairSchedule(matchId, state.purpose)) throw error;
            let failure = error;
            try {
              await this.scheduleMatch(
                matchId,
                Date.now() + MATCH_SYNC_REPAIR_MS,
              );
            } catch (scheduleError) {
              failure = scheduleError;
            }
            if (current()) throw failure;
          }
        }
        if (!source || !current()) continue;
        try {
          if (source.status !== "ok") {
            delete state.projection;
            this.close(matchId, 1008, source.reason);
            return { status: source.status };
          }
          const { metadata, pair, reusable } = source;
          if (
            pair.epoch !== sourceEpoch ||
            !Number.isSafeInteger(pair.revision) ||
            pair.revision < 0
          ) {
            throw new Error("match-sync-source-invalid");
          }
          let snapshot: MatchSyncSnapshot;
          if (pair.status === "unchanged") {
            if (!reusable || reusable.matchRevision !== pair.revision)
              throw new Error("match-sync-source-invalid");
            snapshot = reusable.snapshot;
            this.updateSubscribers(matchId, metadata, null);
          } else {
            snapshot = this.apply(
              createMatchSyncSnapshot(
                metadata,
                matchId,
                pair.playerMatch,
                pair.opponentMatch,
              ),
              metadata,
              reusable?.snapshot,
            );
            state.projection = {
              sourceEpoch: pair.epoch,
              matchRevision: pair.revision,
              metadataRevision: metadata.snapshot.revision,
              snapshot,
            };
          }
          const result = { status: "ok" as const, snapshot, metadata };
          state.result = result;
          state.checkedAt = Date.now();
          state.inviteGeneration = inviteGeneration;
          state.sourceEpoch = sourceEpoch;
          if (this.needsRepairSchedule(matchId, state.purpose))
            await this.scheduleMatch(
              matchId,
              state.checkedAt + MATCH_SYNC_REPAIR_MS,
            );
          if (!current()) continue;
          return result;
        } catch (error) {
          if (!current()) continue;
          delete state.result;
          delete state.projection;
          if (state.purpose === "move") throw error;
          this.close(matchId, 1011, "Match source unavailable");
          throw error;
        }
      }
      delete state.result;
      delete state.projection;
      throw new Error("match-sync-source-kept-changing");
    } finally {
      delete state.pending;
      this.pruneStates();
    }
  }

  private recentResult(state: MatchReadState | undefined) {
    return state?.result &&
      Date.now() - state.checkedAt < MATCH_SYNC_REFRESH_MS &&
      state.inviteGeneration === this.dependencies.inviteGeneration()
      ? state.result
      : null;
  }

  hasPendingOrRecentRead(matchId: string): boolean {
    const state = this.states.get(matchId);
    return !!(state?.pending || this.recentResult(state));
  }

  private freshResult(
    state: MatchReadState | undefined,
    metadataRevision?: number,
  ) {
    if (!state || state.pending) return null;
    const recent = this.recentResult(state);
    if (
      !recent ||
      (metadataRevision !== undefined &&
        recent.metadata.snapshot.revision !== metadataRevision) ||
      state.sourceEpoch !== this.dependencies.sourceEpoch()
    )
      return null;
    return recent;
  }

  read(
    inviteId: SocketInviteKey,
    matchId: SocketMatchKey,
    force = false,
    purpose: "read" | "admission" = "read",
  ): Promise<MatchSyncReadResult> {
    this.dependencies.pinInvite(inviteId);
    if (untrimmedSocketMatchKey(matchId) || !isSafeRecordKey(matchId))
      throw new TypeError("invalid-match-sync-target");
    const state = this.state(matchId);
    if (state.pending) {
      if (state.purpose === "move" || purpose === "read")
        state.purpose = purpose;
      return state.pending;
    }
    const cached = force ? null : this.freshResult(state);
    if (cached) return Promise.resolve(cached);
    return this.startRefresh(inviteId, matchId, state, purpose);
  }

  private startRefresh(
    inviteId: string,
    matchId: string,
    state: MatchReadState,
    purpose: RefreshPurpose,
    move?: CommittedMatchMove,
  ): Promise<MatchSyncReadResult> {
    state.purpose = purpose;
    const pending = Promise.resolve().then(() =>
      this.refresh(inviteId, matchId, state, move),
    );
    state.pending = pending;
    this.pruneStates();
    return pending;
  }

  invalidateSource(): void {
    for (const state of this.states.values()) {
      state.generation++;
      delete state.result;
      delete state.projection;
    }
  }

  private invalidateMatch(matchId: SocketMatchKey): asserts matchId is string {
    if (untrimmedSocketMatchKey(matchId) || !isSafeRecordKey(matchId))
      throw new TypeError("invalid-match-sync-target");
    const state = this.states.get(matchId);
    if (state) {
      state.generation++;
      delete state.result;
    }
  }

  async publishMove(
    inviteId: string,
    matchId: string,
    move?: CommittedMatchMove,
  ): Promise<void> {
    this.dependencies.pinInvite(inviteId);
    this.invalidateMatch(matchId);
    if (!this.hasSubscribers(matchId)) return;
    const state = this.state(matchId);
    try {
      await (state.pending ??
        this.startRefresh(inviteId, matchId, state, "move", move));
    } catch (error) {
      if (!isPendingTransition(error))
        await this.scheduleMatch(matchId, Date.now(), true);
      throw error;
    }
  }

  async notify(inviteId: string, matchIds?: string[]): Promise<void> {
    this.dependencies.pinInvite(inviteId);
    if (matchIds?.length === 0) return;
    const subscriptions = this.subscribedMatches();
    const targets = new Set(
      matchIds ?? [...this.states.keys(), ...subscriptions],
    );
    let subscribed = false;
    const now = Date.now();
    for (const matchId of targets) {
      this.invalidateMatch(matchId);
      if (!subscriptions.has(matchId)) continue;
      this.snapshots.setDeadline(matchId, now);
      subscribed = true;
    }
    if (subscribed) await this.dependencies.scheduleAlarm(now);
  }

  async refreshSubscribed(inviteId: string): Promise<void> {
    const matchIds = [...this.subscribedMatches()];
    let cursor = 0;
    const refresh = async () => {
      while (cursor < matchIds.length) {
        await this.read(inviteId, matchIds[cursor++]!, true);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(4, matchIds.length) }, refresh),
    );
  }

  beginGameAdmission(inviteId: string, matchId: string) {
    const release = this.beginAdmission(matchId);
    const beforeAdmission = this.states.get(matchId)?.result;
    const current = (metadataRevision: number) =>
      this.freshResult(this.states.get(matchId), metadataRevision);
    const refresh = (
      metadataRevision: number,
    ): Promise<MatchSyncReadResult> => {
      if (this.states.get(matchId)?.result !== beforeAdmission) {
        const latest = current(metadataRevision);
        if (latest) return Promise.resolve(latest);
      }
      return this.read(inviteId, matchId, true, "admission");
    };
    return { refresh, current, release };
  }

  private beginAdmission(matchId: string): () => void {
    this.admissions.set(matchId, (this.admissions.get(matchId) ?? 0) + 1);
    return () => {
      const pending = (this.admissions.get(matchId) ?? 1) - 1;
      if (pending > 0) this.admissions.set(matchId, pending);
      else {
        this.admissions.delete(matchId);
        if (!this.hasSubscribers(matchId)) {
          this.snapshots.clearDeadline(matchId);
        }
      }
      this.pruneStates();
    };
  }

  async fetch(request: Request): Promise<Response> {
    const header = (name: string) =>
      request.headers.get(`X-Mons-Match-${name}`);
    let inviteId: string;
    let matchId: string;
    let actorUid: string | null;
    try {
      inviteId = decodeURIComponent(header("Invite") || "");
      matchId = decodeURIComponent(header("Match") || "");
      actorUid = header("Actor") ? decodeURIComponent(header("Actor")!) : null;
      this.dependencies.pinInvite(inviteId);
      if (matchId !== matchId.trim() || !isSafeRecordKey(matchId))
        throw new TypeError();
    } catch {
      return new Response("Invalid match target", {
        status: 400 satisfies ApiTransportStatus<
          "GET /invites/:inviteId/matches/:matchId/socket",
          "text"
        >,
      });
    }
    const protocol =
      !this.dependencies.socketSessions.requireV2 &&
      request.headers.get("Sec-WebSocket-Protocol") ===
        MATCH_SYNC_LEGACY_SOCKET_PROTOCOL
        ? MATCH_SYNC_LEGACY_SOCKET_PROTOCOL
        : MATCH_SYNC_SOCKET_PROTOCOL;
    const parsed = readSocketAdmission(request, {
      headerPrefix: "Match",
      protocol,
      actorUid,
    });
    if (parsed.status === "invalid")
      return new Response("Invalid match admission", {
        status: 400 satisfies ApiTransportStatus<
          "GET /invites/:inviteId/matches/:matchId/socket",
          "text"
        >,
      });
    if (parsed.status === "expired")
      return new Response("Session expired", {
        status: 401 satisfies ApiTransportStatus<
          "GET /invites/:inviteId/matches/:matchId/socket",
          "text"
        >,
      });
    const { role, ip, session } = parsed.admission;
    if (this.dependencies.capacityFull(role, ip))
      return new Response("Match room is full", {
        status: 429 satisfies ApiTransportStatus<
          "GET /invites/:inviteId/matches/:matchId/socket",
          "text"
        >,
        headers: { "Retry-After": "60" },
      });
    let acceptedSocket: WebSocket | null = null;
    const release = this.beginAdmission(matchId);
    const releaseSession =
      this.dependencies.socketSessions.trackAdmission(session);
    try {
      const initial = await this.read(inviteId, matchId, false, "admission");
      if (initial.status !== "ok")
        return new Response("Match unavailable", {
          status: (initial.status === "missing"
            ? 404
            : 409) satisfies ApiTransportStatus<
            "GET /invites/:inviteId/matches/:matchId/socket",
            "text"
          >,
        });
      await this.scheduleMatch(
        matchId,
        Date.now() + MATCH_SYNC_REPAIR_MS,
        true,
        true,
      );
      if (session.authenticated)
        await this.dependencies.scheduleAlarm(session.authExpiresAtMs);
      const latest = await this.read(inviteId, matchId, false, "admission");
      if (latest.status !== "ok")
        return new Response("Match unavailable", {
          status: (latest.status === "missing"
            ? 404
            : 409) satisfies ApiTransportStatus<
            "GET /invites/:inviteId/matches/:matchId/socket",
            "text"
          >,
        });
      const attachment: MatchSocketAttachment = {
        channel: "matches",
        schemaVersion: protocol === MATCH_SYNC_SOCKET_PROTOCOL ? 2 : 1,
        inviteId,
        matchId,
        role,
        actorUid,
        ...session,
      };
      const rejected = validateCurrentSocketAdmission({
        channel: "matches",
        admission: parsed.admission,
        current: {
          revision: latest.snapshot.revision,
          passwordProtected: latest.metadata.passwordProtected,
        },
        canReceive: () =>
          this.dependencies.canReceive(attachment, latest.metadata),
        capacityFull: () => this.dependencies.capacityFull(role, ip),
      });
      if (rejected) return rejected;
      const pair = acceptRoomSocket(
        this.ctx,
        attachment,
        admissionSocketTags("matches", role, ip),
      );
      acceptedSocket = pair[1];
      return sendSocketSnapshot(
        this.dependencies.socketSessions,
        pair,
        {
          schemaVersion: 1,
          type: "snapshot",
          snapshot: latest.snapshot,
        },
        protocol,
      );
    } catch {
      if (acceptedSocket) {
        acceptedSocket.close(1011, "Match admission failed");
        this.closed(acceptedSocket);
      }
      return new Response("Match source unavailable", {
        status: 503 satisfies ApiTransportStatus<
          "GET /invites/:inviteId/matches/:matchId/socket",
          "text"
        >,
      });
    } finally {
      releaseSession();
      release();
    }
  }

  async alarm(): Promise<void> {
    const due = this.snapshots.listDue(Date.now());
    let groups: Map<SocketMatchKey, WebSocket[]> | undefined;
    let cursor = 0;
    const run = async () => {
      while (cursor < due.length) {
        const { match_id: matchId } = due[cursor++]!;
        const candidates = (groups ??= this.socketGroups()).get(matchId);
        let inviteId: SocketInviteKey = null;
        for (const socket of candidates ?? []) {
          const attachment =
            this.dependencies.socketSessions.activeAttachment(socket);
          if (
            isMatchAttachment(attachment) &&
            socketAttachmentMatches(attachment, matchId)
          ) {
            inviteId = socketAttachmentInviteKey(attachment);
            break;
          }
        }
        if (!inviteId) {
          if (this.admissions.get(matchId)) {
            this.snapshots.setDeadline(
              matchId,
              Date.now() + MATCH_SYNC_REPAIR_MS,
            );
            continue;
          }
          this.snapshots.clearDeadline(matchId);
          continue;
        }
        try {
          await this.read(inviteId, matchId, true);
        } catch (error) {
          const code =
            error instanceof Error &&
            /^(?:match|invite|event|profile|game-session)[a-zA-Z0-9:_-]{0,120}$/.test(
              error.message,
            )
              ? error.message
              : undefined;
          console.error({
            event: "match_sync_refresh_failed",
            inviteId,
            matchId,
            kind: error instanceof Error ? error.name : "unknown",
            ...(code ? { code } : {}),
          });
        } finally {
          groups = undefined;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, due.length) }, run));
  }

  nextAlarm(): number | null {
    return this.snapshots.nextDeadline();
  }

  closed(socket: WebSocket): void {
    const attachment = readSocketAttachment(socket);
    if (
      isMatchAttachment(attachment) &&
      !this.admissions.get(socketAttachmentMatchKey(attachment)) &&
      !this.hasSubscribers(socketAttachmentMatchKey(attachment))
    ) {
      this.snapshots.clearDeadline(socketAttachmentMatchKey(attachment));
      this.pruneStates();
    }
  }
}
