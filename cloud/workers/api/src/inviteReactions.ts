import { isPendingRematchApproval } from "./gameSessionTransitions.ts";
import { InviteMutationQueue } from "./inviteMutationQueue.ts";
import { AuthApiFailure } from "./authErrors.ts";
import { isRegisteredMatch } from "./inviteMatchPolicy.ts";
import { summarizeError } from "./errorSummary.ts";
import { selectInviteMatch } from "@mons/shared/rematches";
import {
  publishOpenStake,
  WAGER_CRITICAL_PHASE_TIMEOUT_MS,
  type WagerPublication,
} from "./wagerPublication.ts";
import { createWagerStateRepository } from "./wagerStateRepository.ts";
import { WagerReservationLineageError } from "./wagerModel.ts";
import { wagerReservationAdmissionGuards } from "./wagerReservationControl.ts";
import { requireActiveDurableMatchState } from "./matchStateAuthority.ts";
import { MatchWriterStore } from "./matchWriterStore.ts";
import type { MatchWriterMutation } from "./matchWriterRecords.ts";
import { matchWireValue } from "./matchRecordCodec.ts";
import {
  matchPairWire,
  matchCreateWireResult,
  type MatchStateCreateWireRequest,
  type MatchStateEventEffectsWireRequest,
} from "./matchStateWire.ts";
import type {
  MatchPresentationSnapshot,
  UpdateMatchPresentationRequest,
} from "@mons/shared/match-presentation";
import {
  REACTION_HEARTBEAT_REQUEST,
  type InviteReaction,
} from "@mons/shared/reactions";
import { DurableObject } from "cloudflare:workers";
import { ApplicationDataUnavailable } from "./applicationDataControl.ts";
import type {
  ApplicationAdmission,
  ApplicationOperation,
  RoomInviteRead,
} from "./applicationAdmissions.ts";
import {
  applicationWaitUntil,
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
import { requireMoveProtocolV2 } from "./moveProtocol.ts";
import { acceptGameSocket } from "./gameSocketRoom.ts";
import { InviteChannelsRoom } from "./inviteChannelsRoom.ts";
import type { InviteMetadataReadResult } from "./inviteMetadata.ts";
import { ensureInviteRoomSchema } from "./inviteRoomSchema.ts";
import type { InviteWagersReadResult } from "./inviteWagers.ts";
import {
  MatchPresentationStore,
  type MatchPresentationUpdateResult,
} from "./matchPresentationStore.ts";

import {
  InviteAlarmCoordinator,
  recoverInviteAlarm,
} from "./inviteAlarmCoordinator.ts";
import { createInviteSourceReader } from "./inviteSource.ts";
import {
  createMatchEffectDelivery,
  MatchEffectsDispatcher,
} from "./matchEffectsDispatcher.ts";
import {
  listMatchPresentationRegistrations,
  listDurableMatchPresentationRegistrations,
  type MatchPresentationRegistration,
  type MatchPresentationSeedRegistration,
  type RegisteredMatchPresentationSnapshot,
} from "./matchPresentationRegistry.ts";
import {
  captureMatchStateRpc,
  decodeMatchMoveResponse,
  unwrapMatchStateRpc,
} from "./matchStateRpc.ts";
import { MatchStateStore } from "./matchStateStore.ts";
import { historyPage } from "./matchFinalization.ts";
import type { MatchCompletionOutbox } from "./matchCompletionOutbox.ts";
import {
  hasTerminalResult,
  createCompletionReader,
} from "./matchCompletion.ts";
import {
  settleMatchEvent,
  settleMatchRatings,
} from "./matchRatingSettlement.ts";
import { settleMatchWagers } from "./matchWagerSettlement.ts";
import type {
  CommittedMatchMove,
  MatchSettlementTarget,
  ExistingRematchApproval,
  MatchStateClaimTimerRequest,
  MatchStateMoveRequest,
  MatchStatePairRequest,
  MatchStateRecordRequest,
  MatchStateRecordsRequest,
  MatchStateStartTimerRequest,
  MatchStateSurrenderRequest,
} from "./matchStateTypes.ts";
import { MAX_MATCH_STATE_RECORD_READS } from "./matchStateTypes.ts";
import type { MatchSyncReadOptions, MatchWireReadResult } from "./matchSync.ts";
import { MatchSyncRoom } from "./matchSyncRoom.ts";
import { SnapshotRetryExhausted } from "./snapshotAdmission.ts";
import {
  ReactionChannel,
  type InviteReactionPublishResult,
} from "./reactionChannel.ts";
import { createSocketCapacityCheck } from "./socketCapacity.ts";
import { handleSocketMove } from "./socketMove.ts";
import { closeOnMaintenance, SocketSessions } from "./socketSession.ts";
import {
  createWagerStateD1Store,
  type WagerStateSnapshot,
} from "./wagerStateD1.ts";

export type { InviteReactionPublishResult } from "./reactionChannel.ts";

export type { MatchPresentationUpdateResult } from "./matchPresentationStore.ts";

export {
  MAX_INVITE_REACTION_SOCKETS,
  MAX_INVITE_REACTION_SPECTATORS,
  MAX_INVITE_REACTION_SPECTATORS_PER_IP,
  MAX_INVITE_REACTION_SOCKETS_PER_PARTICIPANT,
} from "./socketCapacity.ts";

// Settle the admission before reporting snapshot contention to the caller.
function captureRetryExhaustion(error: unknown): SnapshotRetryExhausted {
  if (error instanceof SnapshotRetryExhausted) return error;
  throw error;
}

function unwrapSnapshot<T>(result: T | SnapshotRetryExhausted): T {
  if (result instanceof SnapshotRetryExhausted) throw result;
  return result;
}

export class InviteReactions extends DurableObject<Env> {
  private readonly mutations = new InviteMutationQueue();
  private matchWriterStore: MatchWriterStore | null = null;
  private initialization: Promise<void> | null = null;
  private invitePrefetchPending = false;
  private matchSync!: MatchSyncRoom;
  private matchState!: MatchStateStore;
  private readonly socketSessions = new SocketSessions(
    this.ctx,
    requireMoveProtocolV2(this.env),
  );
  private readonly capacityFull = createSocketCapacityCheck(
    this.ctx,
    this.socketSessions,
  );
  private matchEffects!: MatchEffectsDispatcher;
  private dispatchCompletions!: (
    batch: ReturnType<MatchCompletionOutbox["dueBatch"]>,
  ) => Promise<void>;
  private inviteReader!: ReturnType<typeof createInviteSourceReader>;
  private wagerReader!: (inviteId: string) => Promise<WagerStateSnapshot[]>;
  private alarmCoordinator!: InviteAlarmCoordinator;
  private reactions!: ReactionChannel;
  private inviteChannels!: InviteChannelsRoom;
  private presentations!: MatchPresentationStore;

  private get matchWriter(): MatchWriterStore {
    if (!this.matchWriterStore) throw new ApplicationDataUnavailable();
    return this.matchWriterStore;
  }

  private async ensureRuntime(): Promise<void> {
    const getAdmission = () => {
      const admission = currentApplicationAdmission();
      if (!admission) throw new ApplicationDataUnavailable();
      return admission;
    };
    if (!this.initialization) {
      this.initialization = (async () => {
        const pristine =
          this.ctx.storage.sql
            .exec(
              "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' LIMIT 1",
            )
            .toArray().length === 0 &&
          Array.from(this.ctx.storage.kv.list({ limit: 1 })).length === 0 &&
          (await this.ctx.storage.getAlarm()) === null;
        const initialize = async () => {
          await initializeApplicationObjectControl(
            this.ctx.storage,
            getAdmission(),
          );
          assertApplicationObjectAdmission(this.ctx.storage, getAdmission());
          const storage = fenceApplicationObjectStorage(
            this.ctx.storage,
            getAdmission,
          );
          const context = new Proxy(this.ctx, {
            get(target, property) {
              if (property === "storage") return storage;
              if (property === "waitUntil") return applicationWaitUntil;
              const method: unknown = Reflect.get(target, property, target);
              if (typeof method !== "function") return method;
              return (...args: unknown[]): unknown => {
                const result: unknown = Reflect.apply(method, target, args);
                return result;
              };
            },
          });
          this.initializeRuntime(
            context,
            scopedApplicationEnv(this.env),
            pristine,
          );
        };
        if (pristine) await this.ctx.storage.transaction(initialize);
        else await initialize();
      })().catch((error: unknown) => {
        this.initialization = null;
        this.matchWriterStore = null;
        throw error;
      });
    }
    await this.initialization;
    assertApplicationObjectAdmission(this.ctx.storage, getAdmission());
  }

  private withApplicationOperation<T>(
    operation: ApplicationOperation,
    work: () => Promise<T>,
    parent?: ApplicationAdmission,
  ): Promise<T> {
    return runApplicationOperation(
      this.env,
      operation,
      1,
      async () => {
        await this.ensureRuntime();
        return work();
      },
      this.ctx,
      parent,
    );
  }
  private initializeRuntime(
    ctx: DurableObjectState,
    env: Env,
    fresh: boolean,
  ): void {
    ensureInviteRoomSchema(ctx.storage, { fresh });
    this.matchWriterStore = new MatchWriterStore(this.ctx.storage, ctx.storage);
    this.matchWriter.initialize({ fresh });
    if (fresh) this.matchWriter.initializeFreshLocalLayout();
    this.alarmCoordinator = new InviteAlarmCoordinator(ctx.storage, {
      expireSessions: () => this.socketSessions.nextExpiry(),
      prepareInviteChannels: () => this.inviteChannels.prepareAlarm(),
      refreshMatches: () => this.matchSync.alarm(),
      inviteDeadline: () => this.inviteChannels.nextAlarm(),
      matchDeadline: () => this.matchSync.nextAlarm(),
      effectDeadline: () => {
        const timers = this.matchState.effects.nextEffectAt();
        const matches = this.matchState.completions.nextAt();
        if (timers === null || matches === null) return timers ?? matches;
        return Math.min(timers, matches);
      },
    });
    this.inviteReader = createInviteSourceReader(env);
    this.wagerReader = createWagerStateD1Store(env.PROFILE_DB).readInvite;
    this.inviteChannels = new InviteChannelsRoom(ctx, {
      readInvite: (inviteId, read) => this.inviteReader(inviteId, read),
      readWagerStates: (inviteId) => this.wagerReader(inviteId),
      scheduleAlarm: (atMs) => this.alarmCoordinator.schedule(atMs),
      capacityFull: this.capacityFull,
      socketSessions: this.socketSessions,
    });
    this.presentations = new MatchPresentationStore(ctx.storage, {
      pinInvite: (inviteId) =>
        this.inviteChannels.pinInvite(inviteId, { cache: false }),
    });
    this.reactions = new ReactionChannel(ctx, {
      presentations: this.presentations,
      pinnedInviteId: () => this.inviteChannels.pinnedInviteId(),
      readRegistrations: (inviteId, matchId, requireDurable) =>
        (requireDurable
          ? listDurableMatchPresentationRegistrations
          : listMatchPresentationRegistrations)(
          env.PROFILE_GAMES_DB,
          inviteId,
          matchId,
        ),
      scheduleAlarm: (atMs) => this.alarmCoordinator.schedule(atMs),
      capacityFull: this.capacityFull,
      socketSessions: this.socketSessions,
    });
    this.matchState = new MatchStateStore(this.matchWriter.guardStorage(), {
      onResultReview: (matchId) => this.matchSync.invalidateResult(matchId),
      assertTimerWriter: () => this.matchWriter.assertWriter(),
      writeMove: (write) => this.matchWriter.writeMove(write),
      recordTimerWriterOutcome: (result) =>
        this.matchWriter.recordCommittedOutcome(result),
      scheduleAlarm: (atMs, transaction) =>
        this.alarmCoordinator.schedule(atMs, transaction),
    });
    const deliverTimer = createMatchEffectDelivery(env);
    this.matchEffects = new MatchEffectsDispatcher(this.matchState.effects, {
      deliver: async (effect) => {
        if (
          await this.mutations.run(() =>
            this.matchState.recoverTimerEffect(effect),
          )
        )
          await deliverTimer(effect);
      },
      scheduleAlarm: (atMs) => this.alarmCoordinator.schedule(atMs),
    });
    // This room dispatches one rating at a time and may resume a deferred lease.
    let ratingOwner: string | undefined;
    this.dispatchCompletions = (batch) =>
      this.matchState.completions.dispatch(
        {
          read: createCompletionReader(env, this.inviteReader, (request) =>
            this.matchState.readPair(request),
          ),
          ratings: (match) =>
            settleMatchRatings(env, match, {
              createOwnerToken: (uid) =>
                (ratingOwner ??= `${uid}_${crypto.randomUUID()}`),
              commitIfCurrent: (commit) =>
                this.mutations.run(async () => {
                  this.matchWriter.assertWriter();
                  if (
                    this.matchState.completions.ratingDisposition(match.matchId)
                  )
                    return false;
                  await commit();
                  return true;
                }),
            }),
          event: (match) => settleMatchEvent(env, match),
          wagers: (match) =>
            settleMatchWagers(env, match, () =>
              this.refreshWagers(match.inviteId),
            ),
        },
        batch,
      );
    this.matchSync = new MatchSyncRoom(ctx, {
      snapshotsOnly: env.MOVE_PROTOCOL === "v2-snapshots",
      pinInvite: (inviteId) => {
        this.inviteChannels.pinInvite(inviteId);
      },
      readMetadata: (inviteId) =>
        this.inviteChannels.readMetadata(inviteId, true),
      inviteGeneration: () => this.inviteChannels.matchMetadataVersion(),
      sourceEpoch: () => this.matchState.readSource().epoch,
      readSyncState: async (request, metadata) => {
        const pair = this.matchState.readSyncState(request);
        if (
          request.knownRevision === undefined &&
          pair.status === "changed" &&
          pair.revision > 0 &&
          pair.playerMatch &&
          pair.opponentMatch &&
          (hasTerminalResult(pair.playerMatch, pair.opponentMatch) ||
            this.matchState.completions.needsHistory(
              request.inviteId,
              request.matchId,
            )) &&
          !this.matchState.completions.has(request.matchId) &&
          selectInviteMatch(request.inviteId, metadata.snapshot, null)
            .matchId === request.matchId
        )
          await this.recoverCompletion(request, pair.revision);
        return pair;
      },
      scheduleAlarm: (atMs) => this.alarmCoordinator.schedule(atMs),
      capacityFull: this.capacityFull,
      socketSessions: this.socketSessions,
    });
    this.ctx.setWebSocketAutoResponse();
    this.socketSessions.nextExpiry();
  }

  async fetch(request: Request): Promise<Response> {
    return this.withApplicationOperation(
      "rpc",
      async () => {
        this.socketSessions.nextExpiry();
        if (
          request.method !== "GET" ||
          request.headers.get("Upgrade")?.toLowerCase() !== "websocket"
        ) {
          return new Response("WebSocket upgrade required", { status: 426 });
        }
        const pathname = new URL(request.url).pathname;
        if (pathname === "/game/socket")
          return acceptGameSocket(
            request,
            this.ctx,
            this.inviteChannels,
            this.matchSync,
            this.reactions,
            this.capacityFull,
            this.socketSessions.requireV2,
          );
        if (pathname === "/matches/socket")
          return this.matchSync.fetch(request);
        if (pathname === "/metadata/socket")
          return this.inviteChannels.fetch(request, "metadata");
        if (pathname === "/wagers/socket")
          return this.inviteChannels.fetch(request, "wagers");
        return this.reactions.fetch(request);
      },
      readApplicationAdmissionHeader(request),
    );
  }

  async readMetadata(
    inviteId: string,
    parent?: ApplicationAdmission,
  ): Promise<InviteMetadataReadResult> {
    const result = await this.withApplicationOperation(
      "rpc",
      () =>
        this.inviteChannels
          .readMetadata(inviteId)
          .catch(captureRetryExhaustion),
      readApplicationRpcAdmission(parent),
    );
    return unwrapSnapshot(result);
  }

  async readWagers(
    inviteId: string,
    parent?: ApplicationAdmission,
  ): Promise<InviteWagersReadResult> {
    const result = await this.withApplicationOperation(
      "rpc",
      () =>
        this.inviteChannels.readWagers(inviteId).catch(captureRetryExhaustion),
      readApplicationRpcAdmission(parent),
    );
    return unwrapSnapshot(result);
  }

  private planMatchInviteRead(
    inviteId: string,
    matchId: string,
    fresh = false,
  ): RoomInviteRead | undefined {
    if (this.invitePrefetchPending) return;
    if (this.ctx.id.name && this.ctx.id.name !== inviteId) return;
    if (!fresh && this.matchSync?.hasPendingOrRecentRead(matchId)) return;
    return this.inviteChannels
      ? this.inviteChannels.planMetadataRead(inviteId, fresh)
      : { inviteId, refreshGeneration: 0, invalidationGeneration: 0 };
  }

  async readMatches(
    inviteId: string,
    matchId: string,
    options: MatchSyncReadOptions = {},
    parent?: ApplicationAdmission,
  ): Promise<MatchWireReadResult> {
    const admission = readApplicationRpcAdmission(parent);
    const roomInvite = this.planMatchInviteRead(
      inviteId,
      matchId,
      options.fresh,
    );
    if (roomInvite) this.invitePrefetchPending = true;
    try {
      const result = await this.withApplicationOperation(
        { kind: "rpc", roomInvite },
        () =>
          this.readAdmittedMatches(inviteId, matchId, options).catch(
            captureRetryExhaustion,
          ),
        admission,
      );
      return unwrapSnapshot(result);
    } finally {
      if (roomInvite) this.invitePrefetchPending = false;
    }
  }

  private async readAdmittedMatches(
    inviteId: string,
    matchId: string,
    options: MatchSyncReadOptions,
  ): Promise<MatchWireReadResult> {
    const generation = this.inviteChannels.refreshGeneration();
    if (options.fresh) {
      await this.inviteChannels.readMetadata(inviteId);
      await this.matchSync.notify(inviteId, [matchId]);
    }
    let read = await this.matchSync.read(inviteId, matchId, options.fresh);
    if (options.checkResult && read.status === "ok") {
      const { hostMatch, guestMatch } = read.snapshot;
      const version = this.matchSync.currentSourceVersion(read.snapshot);
      if (
        version !== null &&
        hostMatch?.status === "active" &&
        guestMatch?.status === "active" &&
        hostMatch.timer.state !== "finished" &&
        guestMatch.timer.state !== "finished" &&
        selectInviteMatch(inviteId, read.metadata.snapshot, null).matchId ===
          matchId &&
        this.matchState.isUnsealed(matchId, version)
      )
        read = { ...read, unsealed: true };
    }
    if (read.status === "ok" && options.ordered)
      return {
        ...read,
        snapshot: this.matchSync.wireSnapshot(read.snapshot, options.ordered),
      };
    if (read.status === "missing" && options.metadataOnMissing) {
      return {
        ...read,
        latestMetadata: await this.inviteChannels.readMetadata(
          inviteId,
          this.inviteChannels.refreshGeneration() !== generation,
        ),
      };
    }
    return read;
  }

  async readCanonicalMatchRecord(
    input: MatchStateRecordRequest,
    parent?: ApplicationAdmission,
  ) {
    return this.withApplicationOperation(
      "rpc",
      async () => {
        return captureMatchStateRpc(() => {
          this.inviteChannels.pinInvite(input.inviteId);
          return matchWireValue(this.matchState.readRecord(input));
        });
      },
      readApplicationRpcAdmission(parent),
    );
  }

  async readCanonicalMatchRecords(
    input: MatchStateRecordsRequest,
    parent?: ApplicationAdmission,
  ) {
    return this.withApplicationOperation(
      "rpc",
      async () => {
        return captureMatchStateRpc(() => {
          if (
            !Array.isArray(input.requests) ||
            input.requests.length === 0 ||
            input.requests.length > MAX_MATCH_STATE_RECORD_READS
          ) {
            throw new TypeError("match-state-invalid-read-batch");
          }
          this.inviteChannels.pinInvite(input.inviteId);
          return this.matchState.readRecords(input).map(matchWireValue);
        });
      },
      readApplicationRpcAdmission(parent),
    );
  }

  private recoverCompletion(request: MatchStatePairRequest, revision: number) {
    return this.matchWriter.runWriter(
      { kind: "recover-completion", request },
      () =>
        this.mutations.run(() =>
          this.matchState.recoverCompletion(request, revision),
        ),
    );
  }

  async readCanonicalMatchPair(
    input: MatchStatePairRequest & {
      forSettlement?: MatchSettlementTarget;
      forRating?: true;
    },
    parent?: ApplicationAdmission,
  ) {
    return this.withApplicationOperation(
      "rpc",
      async () => {
        return captureMatchStateRpc(async () => {
          this.inviteChannels.pinInvite(input.inviteId);
          const { forRating, forSettlement, ...request } = input;
          const target = forRating ? "ratings" : forSettlement;
          let pair = this.matchState.readPair(request);
          if (target) {
            const { completions } = this.matchState;
            let disposition = completions.settlementDisposition(pair, target);
            if (
              !disposition &&
              pair.revision > 0 &&
              pair.playerMatch &&
              pair.opponentMatch &&
              hasTerminalResult(pair.playerMatch, pair.opponentMatch)
            ) {
              let registered = true;
              if (request.matchId !== request.inviteId) {
                const invite = await this.inviteReader(request.inviteId);
                registered =
                  !!invite &&
                  isRegisteredMatch(invite, request.inviteId, request.matchId);
                if (!invite || (!registered && target !== "wagers"))
                  throw new AuthApiFailure(404, "not-found", "match-not-found");
              }
              if (registered)
                await this.recoverCompletion(request, pair.revision);
              // A timer replay can seal the round while the invite read is pending.
              pair = this.matchState.readPair(request);
              disposition = completions.settlementDisposition(pair, target);
            }
            if (pair.outcomeUnderReview) disposition = "review";
            if (forRating) {
              if (disposition && disposition !== "done")
                pair.ratingDisposition = disposition;
            } else if (disposition) pair.settlementDisposition = disposition;
          }
          return matchPairWire(pair);
        });
      },
      readApplicationRpcAdmission(parent),
    );
  }

  async createCanonicalMatch(
    input: MatchStateCreateWireRequest,
    parent?: ApplicationAdmission,
  ) {
    return this.withApplicationOperation(
      "rpc",
      async () => {
        return this.mutateCanonicalMatch(
          { kind: "create", request: input },
          async () => {
            const result = await this.matchState.createRecords(input);
            // D1 commits after this write. Fence cached and in-flight reads before yielding.
            if (result.changedMatchIds.length) this.inviteChannels.invalidate();
            return matchCreateWireResult(result);
          },
          (result) =>
            this.matchSync.notify(input.inviteId, result.changedMatchIds),
        );
      },
      readApplicationRpcAdmission(parent),
    );
  }

  async prepareExistingRematch(
    input: ExistingRematchApproval,
    parent?: ApplicationAdmission,
  ) {
    return this.withApplicationOperation(
      "rpc",
      () =>
        this.mutateCanonicalMatch(
          { kind: "prepare-rematch", request: input },
          async () => {
            // A delayed recovery must never clear a clock started after approval.
            const db = scopedApplicationEnv(this.env).PROFILE_GAMES_DB;
            if (!(await isPendingRematchApproval(db, input)))
              throw new AuthApiFailure(
                503,
                "unavailable",
                "rematch-transition-changed",
              );
            return this.matchState.prepareExistingRematch(input);
          },
          () => null,
        ),
      readApplicationRpcAdmission(parent),
    );
  }

  async submitCanonicalMove(
    input: MatchStateMoveRequest,
    parent?: ApplicationAdmission,
  ) {
    const result = await this.withApplicationOperation(
      "rpc",
      () => this.commitMove(input),
      readApplicationRpcAdmission(parent),
    );
    return !result.ok && result.status === 400
      ? { ...result, admissionVersion: 1 as const }
      : result;
  }

  private commitMove(input: MatchStateMoveRequest, checkSession?: () => void) {
    let applied: CommittedMatchMove | undefined;
    return this.mutateCanonicalMatch(
      { kind: "move", request: input },
      () => {
        checkSession?.();
        return this.matchState.move(input, (move) => {
          applied = move;
        });
      },
      () => this.matchSync.publishMove(input.inviteId, input.matchId, applied),
    );
  }

  async surrenderCanonicalMatch(
    input: MatchStateSurrenderRequest,
    parent?: ApplicationAdmission,
  ) {
    return this.withApplicationOperation(
      "rpc",
      async () => {
        return this.mutateCanonicalMatch(
          { kind: "surrender", request: input },
          () => this.matchState.surrender(input),
          () => this.matchSync.notify(input.inviteId, [input.matchId]),
        );
      },
      readApplicationRpcAdmission(parent),
    );
  }

  async startCanonicalMatchTimer(
    input: MatchStateStartTimerRequest,
    parent?: ApplicationAdmission,
  ) {
    return this.withApplicationOperation(
      "rpc",
      async () => {
        return this.mutateCanonicalMatch(
          { kind: "start-timer", request: input },
          () => this.matchState.startTimer(input),
          () => this.matchSync.notify(input.inviteId, [input.matchId]),
        );
      },
      readApplicationRpcAdmission(parent),
    );
  }

  async claimCanonicalMatchTimer(
    input: MatchStateClaimTimerRequest,
    parent?: ApplicationAdmission,
  ) {
    return this.withApplicationOperation(
      "rpc",
      async () => {
        return this.mutateCanonicalMatch(
          { kind: "claim-timer", request: input },
          () => this.matchState.claimTimer(input),
          () => this.matchSync.notify(input.inviteId, [input.matchId]),
        );
      },
      readApplicationRpcAdmission(parent),
    );
  }

  async applyCanonicalMatchEventEffects(
    input: MatchStateEventEffectsWireRequest,
    options: { deferNotifications?: boolean } = {},
    parent?: ApplicationAdmission,
  ) {
    return this.withApplicationOperation(
      "rpc",
      async () => {
        return this.mutateCanonicalMatch(
          { kind: "event-effects", request: input },
          async () =>
            matchCreateWireResult(
              await this.matchState.applyEventEffects(input),
            ),
          (result) =>
            options.deferNotifications
              ? null
              : this.matchSync.notify(input.inviteId, result.changedMatchIds),
        );
      },
      readApplicationRpcAdmission(parent),
    );
  }

  private mutateCanonicalMatch<T>(
    mutation: Exclude<MatchWriterMutation, { kind: "alarm" }>,
    mutate: () => T | Promise<T>,
    notify: (result: T) => Promise<void> | null,
  ) {
    return captureMatchStateRpc(async () => {
      const inviteId = mutation.request.inviteId;
      this.inviteChannels.pinInvite(inviteId);
      const result = await this.matchWriter.runWriter(mutation, () =>
        this.mutations.run(mutate),
      );
      const reportFailure = (error: unknown) => {
        console.error({
          event: "canonical_match_notification_failed",
          inviteId,
          kind: error instanceof Error ? error.name : "unknown",
        });
      };
      try {
        const delivery = notify(result);
        if (!delivery) return result;
        if (mutation.kind === "move") {
          applicationWaitUntil(delivery.catch(reportFailure));
        } else {
          await delivery;
        }
      } catch (error) {
        reportFailure(error);
      }
      return result;
    });
  }

  async notifyMatchesChanged(
    inviteId: string,
    matchIds?: string[],
    parent?: ApplicationAdmission,
  ): Promise<void> {
    return this.withApplicationOperation(
      "rpc",
      async () => {
        await this.matchSync.notify(inviteId, matchIds);
      },
      readApplicationRpcAdmission(parent),
    );
  }

  async notifyMetadataChanged(
    inviteId: string,
    parent?: ApplicationAdmission,
  ): Promise<void> {
    return this.withApplicationOperation(
      "rpc",
      async () => {
        this.inviteChannels.invalidate();
        await this.matchSync.notify(inviteId);
        await this.inviteChannels.refreshIfSubscribed(inviteId);
      },
      readApplicationRpcAdmission(parent),
    );
  }

  async notifySessionCommitted(
    inviteId: string,
    parent?: ApplicationAdmission,
  ): Promise<void> {
    const result = await this.withApplicationOperation(
      "rpc",
      async () => {
        this.inviteChannels.pinInvite(inviteId);
        this.inviteChannels.invalidate();
        await this.matchSync.notify(inviteId);
        try {
          await this.inviteChannels.refreshCommittedMetadata(
            inviteId,
            this.matchSync.hasSubscribers(),
          );
          await this.matchSync.refreshSubscribed(inviteId);
        } catch (error) {
          return captureRetryExhaustion(error);
        }
      },
      readApplicationRpcAdmission(parent),
    );
    return unwrapSnapshot(result);
  }

  async publishWagerStake(
    input: WagerPublication,
    parent?: ApplicationAdmission,
  ) {
    return this.withApplicationOperation(
      "rpc",
      async () => {
        const { key, admission, epoch, command } = input;
        const env = scopedApplicationEnv(this.env);
        this.inviteChannels.pinInvite(key.inviteId);
        await requireActiveDurableMatchState(env.PROFILE_GAMES_DB, epoch);
        const remaining =
          command.now + WAGER_CRITICAL_PHASE_TIMEOUT_MS - Date.now();
        if (remaining <= 0) return null;
        let changed = false;
        const writer = createWagerStateRepository(env.PROFILE_DB, {
          notify: async () => {
            changed = true;
          },
          writeGuards: () =>
            wagerReservationAdmissionGuards(
              env.PROFILE_DB,
              admission,
              Date.now(),
            ),
        });
        const controller = new AbortController();
        const timeout = setTimeout(
          () => controller.abort(),
          Math.min(remaining, WAGER_CRITICAL_PHASE_TIMEOUT_MS),
        );
        try {
          return await this.mutations.run(() => {
            if (controller.signal.aborted) return null;
            this.matchWriter.assertOpen();
            const pair = this.matchState.readPair({
              ...key,
              epoch,
              playerId: command.playerUid,
              opponentId: command.opponentUid,
            });
            return publishOpenStake(pair, writer, input, controller.signal);
          });
        } catch (error) {
          if (error instanceof WagerReservationLineageError)
            return "manual-review-required" as const;
          throw error;
        } finally {
          clearTimeout(timeout);
          if (changed)
            await this.refreshWagers(key.inviteId).catch(() =>
              console.error({
                event: "invite_wagers_notify_failed",
                inviteId: key.inviteId,
              }),
            );
        }
      },
      readApplicationRpcAdmission(parent),
    );
  }

  async notifyWagersChanged(
    inviteId: string,
    parent?: ApplicationAdmission,
  ): Promise<void> {
    return this.withApplicationOperation(
      "rpc",
      () => this.refreshWagers(inviteId),
      readApplicationRpcAdmission(parent),
    );
  }

  private async refreshWagers(inviteId: string) {
    this.inviteChannels.invalidateWagers();
    await this.inviteChannels.refreshIfSubscribed(inviteId, "wagers");
  }

  private alarmWrite<T>(
    fence: ReturnType<MatchWriterStore["assertOpen"]>,
    matchIds: string[] | undefined,
    work: () => Promise<T>,
  ) {
    return this.matchWriter.runWriter(
      {
        kind: "alarm",
        request: {
          objectId: this.ctx.id.toString(),
          ...(matchIds && { matchIds }),
        },
      },
      work,
      fence,
    );
  }

  private async recoverHistoryPage(
    fence: ReturnType<MatchWriterStore["assertOpen"]>,
  ) {
    const outbox = this.matchState.completions;
    const cursor = outbox.dueHistory();
    if (!cursor) return;
    const anchor = cursor.inviteId + cursor.anchor;
    if (
      !(await this.alarmWrite(fence, [anchor], () =>
        outbox.claimHistory(cursor),
      ))
    )
      return;
    try {
      const invite = await this.inviteReader(cursor.inviteId);
      if (!invite?.guestId)
        throw new Error("match-recovery-invite-unavailable");
      const page = historyPage(cursor, invite);
      const targets = [anchor, ...page.rounds.map((round) => round.matchId)];
      await this.alarmWrite(fence, targets, () =>
        this.mutations.run(() => this.matchState.recoverHistory(cursor, page)),
      );
    } catch (error) {
      console.error({
        event: "match_completion_retry",
        step: "history",
        inviteId: cursor.inviteId,
        matchId: cursor.inviteId + cursor.anchor,
        attempt: cursor.attempts + 1,
        error: summarizeError(error),
      });
    }
  }

  async alarm(): Promise<void> {
    return this.withApplicationOperation(
      "alarm",
      async () => {
        const fence = this.matchWriter.assertOpen();
        await this.alarmCoordinator.run(async () => {
          const now = Date.now();
          const timerAt = this.matchState.effects.nextEffectAt();
          const matchAt = this.matchState.completions.nextAt();
          const timers = timerAt !== null && timerAt <= now;
          const matches = matchAt !== null && matchAt <= now;
          try {
            if (timers)
              await this.alarmWrite(fence, undefined, () =>
                this.matchEffects.dispatch(),
              );
          } finally {
            if (matches) {
              await this.recoverHistoryPage(fence);
              const batch = this.matchState.completions.dueBatch();
              if (batch.length)
                await this.alarmWrite(
                  fence,
                  batch.map((row) => row.matchId),
                  () => this.dispatchCompletions(batch),
                );
            }
          }
        });
        this.matchWriter.assertOpen(fence);
      },
      undefined,
    ).catch(async (error: unknown) => {
      await recoverInviteAlarm(this.ctx.storage);
      throw error;
    });
  }

  async publish(
    senderUid: string,
    reaction: InviteReaction,
    parent?: ApplicationAdmission,
  ): Promise<InviteReactionPublishResult> {
    return this.withApplicationOperation(
      "rpc",
      async () => {
        return this.reactions.publish(senderUid, reaction);
      },
      readApplicationRpcAdmission(parent),
    );
  }

  async registerPresentationSeeds(
    inviteId: string,
    seeds: MatchPresentationSeedRegistration[],
    parent?: ApplicationAdmission,
  ): Promise<MatchPresentationRegistration[]> {
    return this.withApplicationOperation(
      "rpc",
      async () => {
        return this.presentations.registerPresentationSeeds(inviteId, seeds);
      },
      readApplicationRpcAdmission(parent),
    );
  }

  async getRegisteredPresentationSnapshot(
    matchId: string,
    parent?: ApplicationAdmission,
  ): Promise<RegisteredMatchPresentationSnapshot> {
    return this.withApplicationOperation(
      "rpc",
      async () => {
        return this.presentations.getRegisteredPresentationSnapshot(matchId);
      },
      readApplicationRpcAdmission(parent),
    );
  }

  async getFrozenPresentationSnapshot(
    matchId: string,
    parent?: ApplicationAdmission,
  ): Promise<MatchPresentationSnapshot> {
    return this.withApplicationOperation(
      "rpc",
      async () => {
        return this.presentations.getFrozenPresentationSnapshot(matchId);
      },
      readApplicationRpcAdmission(parent),
    );
  }

  async freezeRegisteredPresentations(
    matchId: string,
    actorUids: string[],
    parent?: ApplicationAdmission,
  ): Promise<MatchPresentationSnapshot> {
    return this.withApplicationOperation(
      "rpc",
      async () => {
        return this.presentations.freezeRegisteredPresentations(
          matchId,
          actorUids,
        );
      },
      readApplicationRpcAdmission(parent),
    );
  }

  async updatePresentation(
    actorUid: string,
    matchId: string,
    request: UpdateMatchPresentationRequest,
    parent?: ApplicationAdmission,
  ): Promise<MatchPresentationUpdateResult> {
    return this.withApplicationOperation(
      "rpc",
      async () => {
        const result = this.presentations.updatePresentation(
          actorUid,
          matchId,
          request,
        );
        if (result.status === "updated") {
          this.reactions.broadcastPresentation(matchId, result.presentation);
        }
        return result;
      },
      readApplicationRpcAdmission(parent),
    );
  }

  async webSocketMessage(
    socket: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    try {
      const heartbeat = message === REACTION_HEARTBEAT_REQUEST;
      if (
        heartbeat &&
        (await this.socketSessions.heartbeat(socket, this.env.PROFILE_GAMES_DB))
      )
        return;
      if (!heartbeat) {
        const attachment = this.socketSessions.activeAttachment(socket);
        if (
          attachment?.channel === "game" &&
          attachment.schemaVersion === 2 &&
          attachment.role !== "spectator"
        ) {
          await handleSocketMove(
            socket,
            attachment,
            message,
            this.env,
            this.ctx,
            this.socketSessions,
            () => this.ensureRuntime(),
            async (input, checkSession) =>
              unwrapMatchStateRpc(
                await this.commitMove(input, checkSession),
                decodeMatchMoveResponse,
              ),
          );
          return;
        }
      }
      await this.withApplicationOperation("socket", async () => {
        if (!heartbeat && this.socketSessions.active(socket))
          socket.close(1008, "Reaction sockets are receive-only");
        this.matchSync.closed(socket);
      });
    } catch (error) {
      closeOnMaintenance(socket)(error);
    }
  }

  webSocketClose(socket: WebSocket): Promise<void> {
    return this.withApplicationOperation("socket", async () => {
      socket.close();
      this.matchSync.closed(socket);
    }).catch(closeOnMaintenance(socket));
  }

  webSocketError(socket: WebSocket): Promise<void> {
    return this.withApplicationOperation("socket", async () => {
      socket.close(1011, "Reaction connection failed");
      this.matchSync.closed(socket);
    }).catch(closeOnMaintenance(socket));
  }
}
