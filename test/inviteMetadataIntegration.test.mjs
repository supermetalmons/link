import {
  createTestConnection,
  createTestSessionAuth,
} from "./fixtures/connection.mjs";
import { required, canonicalMatch } from "./fixtures/canonicalData.mjs";
import { createTestSession } from "./fixtures/gameSession.mjs";
import { createWagerClientHarness } from "./wagerClientHarness.mjs";
import { createAutomatchObservationClient } from "./automatchClientHarness.mjs";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";
import {
  MoveDelivery,
  moveDeliveryStorageKey,
} from "../src/connection/moveDelivery.ts";
import { rematchEndDeliveryStorageKey } from "../src/connection/rematchEndDelivery.ts";
import { INVITE_METADATA_REFRESH_MS } from "../cloud/runtime/shared/invite-metadata.js";
import { selectInviteMatch } from "../cloud/runtime/shared/rematches.js";

registerTypeScriptTestHooks();

const { batchGameControlsUpdates } =
  await import("../src/game/gameControlsStore.ts");
const { GameBootstrapApiError } =
  await import("../src/services/gameBootstrapApi.ts");
const { SessionApiError, SessionNetworkError } =
  await import("../src/services/sessionApi.ts");
const { InviteMetadataApiError } =
  await import("../src/services/inviteMetadataApi.ts");
const { InviteMetadataChannel: ActualInviteMetadataChannel } =
  await import("../src/connection/inviteMetadataChannel.ts");
const { GameplayApiError, joinInviteViaApi, ensureMatchViaApi } =
  await import("../src/services/gameplayApi.ts");

/** @typedef {typeof import("../src/connection/connection.ts").connection} ConnectionContract */
/**
 * @typedef {object} ConnectionFixtureMembers
 * @property {ConnectionContract["activeContext"]} activeContext
 * @property {ConnectionContract["auth"]} auth
 * @property {ConnectionContract["automatchClient"]} automatchClient
 * @property {ConnectionContract["canSendMove"]} canSendMove
 * @property {ConnectionContract["reconcileRematchEnd"]} reconcileRematchEnd
 * @property {ConnectionContract["confirmedSurrenders"]} confirmedSurrenders
 * @property {ConnectionContract["connectToGame"]} connectToGame
 * @property {ConnectionContract["createMatchContextGuard"]} createMatchContextGuard
 * @property {ConnectionContract["currentUid"]} currentUid
 * @property {ConnectionContract["detachFromMatchSession"]} detachFromMatchSession
 * @property {ConnectionContract["ensureAuthenticated"]} ensureAuthenticated
 * @property {ConnectionContract["ensureMatchSyncSubscription"]} ensureMatchSyncSubscription
 * @property {ConnectionContract["eventClient"]} eventClient
 * @property {ConnectionContract["flushPendingMoves"]} flushPendingMoves
 * @property {ConnectionContract["getCachedHistoricalMatchPair"]} getCachedHistoricalMatchPair
 * @property {ConnectionContract["getLatestMatchIdForActor"]} getLatestMatchIdForActor
 * @property {ConnectionContract["getMoveDelivery"]} getMoveDelivery
 * @property {ConnectionContract["getRematchEndDelivery"]} getRematchEndDelivery
 * @property {ConnectionContract["getUserBoundAuthTokenProvider"]} getUserBoundAuthTokenProvider
 * @property {ConnectionContract["inviteMetadataState"]} inviteMetadataState
 * @property {ConnectionContract["isContextActive"]} isContextActive
 * @property {ConnectionContract["isCurrentAuthUser"]} isCurrentAuthUser
 * @property {ConnectionContract["isRematchEndPending"]} isRematchEndPending
 * @property {ConnectionContract["isSessionEpochActive"]} isSessionEpochActive
 * @property {ConnectionContract["latestInvite"]} latestInvite
 * @property {ConnectionContract["logContextEvent"]} logContextEvent
 * @property {ConnectionContract["maybeRefreshContextAfterRematchMetadata"]} maybeRefreshContextAfterRematchMetadata
 * @property {ConnectionContract["moveDeliveries"]} moveDeliveries
 * @property {ConnectionContract["myMatch"]} myMatch
 * @property {ConnectionContract["notifyNavigationGamesChanged"]} notifyNavigationGamesChanged
 * @property {ConnectionContract["observeInviteReactions"]} observeInviteReactions
 * @property {ConnectionContract["observeMatch"]} observeMatch
 * @property {ConnectionContract["observedMatchSnapshots"]} observedMatchSnapshots
 * @property {ConnectionContract["pendingInviteCreation"]} pendingInviteCreation
 * @property {ConnectionContract["refreshRematchEndDeliveries"]} refreshRematchEndDeliveries
 * @property {ConnectionContract["refreshMoveDeliveries"]} refreshMoveDeliveries
 * @property {ConnectionContract["registerObserverCleanup"]} registerObserverCleanup
 * @property {ConnectionContract["rematchEndDeliveries"]} rematchEndDeliveries
 * @property {ConnectionContract["getRematchSeriesDescriptor"]} getRematchSeriesDescriptor
 * @property {ConnectionContract["sendEndMatchIndicator"]} sendEndMatchIndicator
 * @property {ConnectionContract["isCurrentInviteEventOwned"]} isCurrentInviteEventOwned
 * @property {ConnectionContract["rematchSeriesEndIsIndicated"]} rematchSeriesEndIsIndicated
 * @property {ConnectionContract["requireWritableContext"]} requireWritableContext
 * @property {ConnectionContract["sameProfilePlayerUid"]} sameProfilePlayerUid
 * @property {ConnectionContract["sendMove"]} sendMove
 * @property {ConnectionContract["sendRematchProposal"]} sendRematchProposal
 * @property {ConnectionContract["sessionEpoch"]} sessionEpoch
 * @property {ConnectionContract["setSameProfilePlayerUid"]} setSameProfilePlayerUid
 * @property {ConnectionContract["setWagerViewMatchId"]} setWagerViewMatchId
 * @property {ConnectionContract["signIn"]} signIn
 * @property {ConnectionContract["subscribeToAuthChanges"]} subscribeToAuthChanges
 * @property {ConnectionContract["surrender"]} surrender
 * @property {ConnectionContract["tryNavigateWatchOnlyToLatestApprovedMatch"]} tryNavigateWatchOnlyToLatestApprovedMatch
 * @property {ConnectionContract["unregisterObserverCleanup"]} unregisterObserverCleanup
 * @property {ConnectionContract["wagerClient"]} wagerClient
 */

/**
 * @typedef {import("../src/session/sessionAuth.ts").SessionUser} SessionUser
 * @typedef {import("@mons/shared/invite-metadata").InviteMetadataSnapshot} Metadata
 * @typedef {import("@mons/shared/invite-metadata").InviteMetadataViewer} Viewer
 * @typedef {import("@mons/shared/invite-metadata").ReadInviteMetadataResponse} MetadataResponse
 * @typedef {typeof import("../src/services/gameplayApi.ts")} GameplayApi
 * @typedef {import("@mons/shared/game-sessions").GameSessionMatch} MatchRecord
 * @typedef {import("@mons/shared/invite-wagers").InviteWagersSnapshot} WagerSnapshot
 * @typedef {import("@mons/shared/invite-wagers").ReadInviteWagersResponse} WagerResponse
 * @typedef {import("../src/connection/connectionModels.ts").MatchWagerState} WagerState
 * @typedef {import("../src/connection/wagerClient.ts").WagerClient} WagerClientContract
 * @typedef {ConstructorParameters<typeof import("../src/connection/inviteMetadataChannel.ts").InviteMetadataChannel>[0]} MetadataChannelOptions
 * @typedef {ConstructorParameters<typeof import("../src/connection/inviteWagersChannel.ts").InviteWagersChannel>[0]} WagerChannelOptions
 * @typedef {ReturnType<typeof createTestSessionAuth>} FixtureAuth
 * @typedef {Pick<MoveDelivery, "scope" | "reconcile" | "resume" | "suspend" | "pause" | "flush"> & { confirmationVersion: number, hasPendingMoves: boolean }} FixtureMoveDelivery
 * @typedef {Omit<ConnectionFixtureMembers, "auth" | "getMoveDelivery" | "moveDeliveries" | "eventClient"> & { auth: FixtureAuth, getMoveDelivery(scope: Parameters<ConnectionContract["getMoveDelivery"]>[0], match: Parameters<ConnectionContract["getMoveDelivery"]>[1]): FixtureMoveDelivery, moveDeliveries: Map<string, FixtureMoveDelivery>, eventClient: Pick<ConnectionContract["eventClient"], "reset">, live: { observers: ConnectionContract["live"]["observers"]; reactions: { channel: Pick<NonNullable<ConnectionContract["live"]["reactions"]>["channel"], "refresh">, stop(): void } | null }, miningFrozenPoller: NonNullable<WagerClientContract["miningFrozenPoller"]>, logWagerDebug(...values: unknown[]): void, refreshTokenIfNeeded(): Promise<number> }} FixtureConnection
 * @typedef {{ sessionAuth?: FixtureAuth, submitMove?:GameplayApi["submitMoveViaApi"], initial?: MetadataResponse, loginUid?: string, wagers?: WagerSnapshot["wagers"], read?: (attempt: number, signal: AbortSignal | undefined) => MetadataResponse | Promise<MetadataResponse>, join?: (...args: Parameters<GameplayApi["joinInviteViaApi"]>) => Partial<Awaited<ReturnType<GameplayApi["joinInviteViaApi"]>>> | Promise<Partial<Awaited<ReturnType<GameplayApi["joinInviteViaApi"]>>>>, propose?: (...args: Parameters<GameplayApi["proposeRematchViaApi"]>) => Awaited<ReturnType<GameplayApi["proposeRematchViaApi"]>> | ReturnType<GameplayApi["proposeRematchViaApi"]>, end?: (...args: Parameters<GameplayApi["endRematchViaApi"]>) => Awaited<ReturnType<GameplayApi["endRematchViaApi"]>> | ReturnType<GameplayApi["endRematchViaApi"]>, onMetadata?: (instance: FixtureConnection) => void, onRecover?: (instance: FixtureConnection) => void, readWagers?: (attempt: number, signal: AbortSignal | undefined) => WagerResponse | Promise<WagerResponse>, readMatch?: (attempt: number, input: Parameters<GameplayApi["readMatchSnapshotViaApi"]>[0], options: Parameters<GameplayApi["readMatchSnapshotViaApi"]>[1]) => MatchRecord | null | Promise<MatchRecord | null>, takeBootstrap?: typeof import("../src/services/initialGameBootstrap.ts").takeInitialGameBootstrap, ensureMatch?: (...args: Parameters<GameplayApi["ensureMatchViaApi"]>) => Partial<Awaited<ReturnType<GameplayApi["ensureMatchViaApi"]>>> | Promise<Partial<Awaited<ReturnType<GameplayApi["ensureMatchViaApi"]>>>>, surrender?: (request: Parameters<GameplayApi["surrenderMatchViaApi"]>[0]) => Partial<Awaited<ReturnType<GameplayApi["surrenderMatchViaApi"]>>> | Promise<Partial<Awaited<ReturnType<GameplayApi["surrenderMatchViaApi"]>>>>, records?: Map<string, string> }} FixtureOptions
 */
/** @param {Pick<SessionUser, "uid"> & Partial<Omit<SessionUser, "uid">>} value @returns {SessionUser} */
const sessionUser = (value) => ({
  sessionId: "fixture-session",
  generation: "fixture-generation",
  getIdToken: async () => "token",
  ...value,
});

/**
 * @typedef {{ wagers: WagerClientContract["wagers"], inviteWagersSnapshot: WagerClientContract["inviteWagersSnapshot"], pendingWagerMutations: WagerClientContract["pendingWagerMutations"], miningFrozenPoller: WagerClientContract["miningFrozenPoller"], runWagerMutation: WagerClientContract["runWagerMutation"], beginWagerSnapshotMutation: WagerClientContract["beginWagerSnapshotMutation"], restoreOptimisticWagerResolution: WagerClientContract["restoreOptimisticWagerResolution"], setLocalWagerState: WagerClientContract["setLocalWagerState"] }} WagerProbe
 */
/** @param {WagerClientContract} client @returns {WagerProbe} */
function probeWager(client) {
  return {
    get wagers() {
      return Reflect.get(client, "wagers");
    },
    get inviteWagersSnapshot() {
      return Reflect.get(client, "inviteWagersSnapshot");
    },
    get pendingWagerMutations() {
      return Reflect.get(client, "pendingWagerMutations");
    },
    get miningFrozenPoller() {
      return Reflect.get(client, "miningFrozenPoller");
    },
    set miningFrozenPoller(value) {
      Reflect.set(client, "miningFrozenPoller", value);
    },
    runWagerMutation: Reflect.get(client, "runWagerMutation").bind(client),
    beginWagerSnapshotMutation: Reflect.get(
      client,
      "beginWagerSnapshotMutation",
    ).bind(client),
    restoreOptimisticWagerResolution: Reflect.get(
      client,
      "restoreOptimisticWagerResolution",
    ).bind(client),
    setLocalWagerState: Reflect.get(client, "setLocalWagerState").bind(client),
  };
}
/** @param {Partial<import("@mons/shared/invite-wagers").PublicMatchWagerState>} [patch] @returns {import("@mons/shared/invite-wagers").PublicMatchWagerState} */
const wagerRecord = (patch = {}) => ({
  schemaVersion: 1,
  state: "proposed",
  proposals: {},
  proposedBy: {},
  agreed: null,
  resolved: null,
  blocked: null,
  ...patch,
});

/** @param {unknown[] | string | undefined} entry @returns {Error} */
function loggedError(entry) {
  const error = Array.isArray(entry) ? entry.at(-1) : undefined;
  assert.ok(error instanceof Error);
  return error;
}

const { createOnlineRematchControls } =
  await import("../src/game/onlineRematchControls.ts");
/**
 * @param {ReturnType<typeof harness>} h
 * @param {{reconnecting?: boolean; waiting?: boolean; historical?: boolean}} [options]
 */
function clickEndMatch(
  h,
  { reconnecting = false, waiting = false, historical = false } = {},
) {
  const session = createTestSession();
  session.isGameOver = !waiting;
  session.isReconnect = reconnecting;
  session.didConnect = !reconnecting;
  session.boardViewMode = historical
    ? "historicalView"
    : waiting
      ? "waitingLive"
      : "activeLive";
  const dependencies = {
    batchGameControlsUpdates,
    connection: h.instance,
    session,
    isWatchOnly: false,
    isWaitingForRematchResponse: waiting,
    restoreLiveBoardView: () => {},
    showPrimaryAction: () => h.events.ui.push("hide-primary"),
    setEndMatchConfirmed: () => {
      assert.ok(h.instance.rematchSeriesEndIsIndicated());
      h.events.ui.push("optimistic-ended");
    },
    publishGameControlsContext: () => {},
    setEndMatchVisible: () => {},
    triggerMoveHistoryPopupReload: () => {},
  };
  return createOnlineRematchControls(dependencies).didClickEndMatchButton();
}

/** @param {Partial<Metadata>} [overrides] @returns {Metadata} */
const snapshot = (overrides = {}) => ({
  inviteId: "invite",
  revision: 1,
  hostId: "host",
  guestId: "guest",
  hostColor: "white",
  hostRematches: { state: "open", indices: [] },
  guestRematches: { state: "open", indices: [] },
  automatchStateHint: null,
  eventId: null,
  eventOwned: false,
  ...overrides,
});
/** @param {Metadata} [value] @param {Partial<Viewer>} [viewer] @returns {MetadataResponse} */
const response = (value = snapshot(), viewer = {}) => ({
  ok: true,
  snapshot: value,
  viewer: {
    role: "host",
    actorUid: "host",
    automatchOperationId: null,
    ...viewer,
  },
});
const match = canonicalMatch({
  version: 1,
  color: "white",
  emojiId: 1,
  fen: "fen",
  gameVariant: "Classic",
});
const settle = () => new Promise((resolve) => setImmediate(resolve));
/** @template [T=void] @returns {PromiseWithResolvers<T>} */
const deferred = () => Promise.withResolvers();

/** @param {FixtureOptions & {metadataChannel?: typeof import("../src/connection/inviteMetadataChannel.ts").InviteMetadataChannel}} [options] */
function harness({
  initial = response(),
  metadataChannel,
  loginUid = "login",
  sessionAuth = createTestSessionAuth(sessionUser({ uid: loginUid })),
  wagers = { invite: wagerRecord() },
  submitMove = async () => assert.fail("unexpected move submission"),
  read,
  join,
  propose,
  end,
  onMetadata,
  onRecover,
  readWagers,
  readMatch,
  takeBootstrap = () => null,
  ensureMatch,
  surrender,
  records = new Map(),
} = {}) {
  class InviteMetadataChannel {
    retryDelayMs = 0;
    /** @type {number[]} */
    scheduledRefreshes = [];
    /** @param {MetadataChannelOptions} dependencies */
    constructor(dependencies) {
      this.dependencies = dependencies;
      this.controller = new AbortController();
      this.signal = this.controller.signal;
      this.stops = 0;
      this.refreshes = 0;
      events.channels.push(this);
    }
    stop() {
      this.stops++;
      this.controller.abort();
    }
    requestRefresh() {
      this.refreshes++;
    }
    scheduleRefresh(retryAfterMs = 0) {
      this.retryDelayMs = retryAfterMs;
      this.scheduledRefreshes.push(retryAfterMs);
    }
    /** @param {Metadata} value @param {Viewer} [viewer] */
    emit(value, viewer) {
      this.dependencies.onSnapshot(value, viewer);
    }
  }
  class InviteWagersChannel {
    /** @param {WagerChannelOptions} dependencies */
    constructor(dependencies) {
      this.dependencies = dependencies;
      this.controller = new AbortController();
      this.signal = this.controller.signal;
      this.stops = 0;
      this.refreshes = 0;
      events.wagerChannels.push(this);
      const generation = required(dependencies.captureGeneration)();
      queueMicrotask(() => {
        void dependencies.readWagers(this.signal).then(
          (response) => {
            if (!this.signal.aborted)
              this.emit(response.snapshot, "http", generation);
          },
          (error) => {
            if (!this.signal.aborted) dependencies.onError(error);
          },
        );
      });
    }
    stop() {
      this.stops++;
      this.controller.abort();
    }
    requestRefresh() {
      this.refreshes++;
    }
    /** @param {WagerSnapshot} value @param {import("../src/connection/snapshotChannel.ts").SnapshotDelivery["source"]} [source] @param {number} [generation] */
    emit(
      value,
      source = "socket",
      generation = required(this.dependencies.captureGeneration)(),
    ) {
      this.dependencies.onSnapshot(value, {
        source,
        requestGeneration: generation,
      });
    }
  }
  /** @type {{ reads: { inviteId: string, provider: import("../src/services/authApi.ts").AuthTokenProvider | undefined, signal: AbortSignal | undefined }[], matchReads: (Parameters<GameplayApi["readMatchSnapshotViaApi"]>[0] & NonNullable<Parameters<GameplayApi["readMatchSnapshotViaApi"]>[1]>)[], bootstrapReads: ({ inviteId: string, loginUid: string | undefined } & NonNullable<Parameters<typeof import("../src/services/gameBootstrapApi.ts").readGameBootstrapViaApi>[2]>)[], ensuredMatches: Parameters<GameplayApi["ensureMatchViaApi"]>[0][], recoveredMatches: MatchRecord[], surrenders: Parameters<GameplayApi["surrenderMatchViaApi"]>[0][], home: Parameters<typeof import("../src/session/sessionTransitionPort.ts").transitionToHome>[0][], ui: string[], observed: [string, string][], channels: InviteMetadataChannel[], metadata: [Metadata["hostRematches"], Metadata["guestRematches"]][], errors: (unknown[] | string)[], wagering: WagerClientContract["wagers"][], wagerReads: { inviteId: string, provider: import("../src/services/authApi.ts").AuthTokenProvider | undefined, signal: AbortSignal | undefined }[], wagerChannels: InviteWagersChannel[], wagerStates: { matchId: string | null, state: WagerState | null }[], frozenRefreshes: number }} */
  const events = {
    reads: [],
    matchReads: [],
    bootstrapReads: [],
    ensuredMatches: [],
    recoveredMatches: [],
    surrenders: [],
    home: [],
    ui: [],
    observed: [],
    channels: [],
    metadata: [],
    errors: [],
    wagering: [],
    wagerReads: [],
    wagerChannels: [],
    wagerStates: [],
    frozenRefreshes: 0,
  };
  /** @type {Map<string, number>} */
  const counters = new Map();
  /** @type {WeakMap<import("../src/services/authApi.ts").AuthTokenProvider, string | undefined>} */
  const providerUids = new WeakMap();
  /** @type {Map<string, import("../src/utils/storage.ts").PendingAutomatchOperation>} */
  const operations = new Map();
  /** @type {FixtureConnection} */
  let instance;
  let currentResponse = initial;
  /** @type {WagerState | null} */
  let publishedWagerState = null;
  const noop = () => undefined;
  /** @satisfies {import("./fixtures/connection.mjs").TestConnectionServices} */
  const dependencies = {
    sessionAuth,
    navigator: { onLine: true },
    window: {
      sessionStorage: /** @satisfies {Storage} */ ({
        clear: () => records.clear(),
        getItem: (key) => records.get(key) ?? null,
        setItem: (key, value) => records.set(key, value),
        removeItem: (key) => records.delete(key),
        key: (/** @type {number} */ index) =>
          [...records.keys()][index] ?? null,
        get length() {
          return records.size;
        },
      }),
    },
    submitMoveViaApi: submitMove,
    takeInitialGameBootstrap: takeBootstrap,
    storage: {
      /** @type {typeof import("../src/utils/storage.ts").storage.getPendingAutomatchOperation} */
      getPendingAutomatchOperation: (uid) => operations.get(uid) ?? null,
      /** @type {typeof import("../src/utils/storage.ts").storage.setPendingAutomatchOperation} */
      setPendingAutomatchOperation: (uid, value) => {
        if (value) operations.set(uid, value);
        else operations.delete(uid);
      },
      /** @type {typeof import("../src/utils/storage.ts").storage.getPlayerEmojiAura} */
      getPlayerEmojiAura: () => "none",
    },
    InviteMetadataChannel: metadataChannel ?? InviteMetadataChannel,
    /** @type {typeof import("../src/services/inviteMetadataApi.ts").readInviteMetadataViaApi} */
    readInviteMetadataViaApi: async (inviteId, provider, options) => {
      events.reads.push({ inviteId, provider, signal: options?.signal });
      return read
        ? read(events.reads.length, options?.signal)
        : currentResponse;
    },
    /** @type {typeof import("../src/services/gameBootstrapApi.ts").readGameBootstrapViaApi} */
    readGameBootstrapViaApi: async (inviteId, provider, options) => {
      events.bootstrapReads.push({
        inviteId,
        loginUid: providerUids.get(required(provider)),
        ...options,
      });
      const metadata = await dependencies.readInviteMetadataViaApi(
        inviteId,
        provider,
        options,
      );
      required(required(provider).assertCurrentUser)();
      const selected = selectInviteMatch(
        inviteId,
        metadata.snapshot,
        metadata.viewer.actorUid,
        {
          preferApproved: required(options).selection === "approved",
        },
      );
      /** @type {MatchRecord | null} */
      let actorMatch = match;
      if (metadata.viewer.actorUid) {
        const input = {
          playerId: metadata.viewer.actorUid,
          matchId: selected.matchId,
        };
        events.matchReads.push({ ...input, ...options });
        actorMatch = readMatch
          ? await readMatch(events.matchReads.length, input, options)
          : match;
      }
      return {
        ok: true,
        schemaVersion: 1,
        metadata: metadata.snapshot,
        viewer: metadata.viewer,
        hasPendingProposal: selected.hasPendingProposal,
        match: {
          inviteId,
          matchId: selected.matchId,
          revision: metadata.snapshot.revision,
          hostPlayerId: metadata.snapshot.hostId,
          guestPlayerId: metadata.snapshot.guestId,
          hostMatch:
            metadata.viewer.actorUid === metadata.snapshot.hostId
              ? actorMatch
              : match,
          guestMatch: metadata.snapshot.guestId
            ? metadata.viewer.actorUid === metadata.snapshot.guestId
              ? actorMatch
              : { ...match, color: "black" }
            : null,
        },
      };
    },
    /** @type {GameplayApi["joinInviteViaApi"]} */
    joinInviteViaApi: async (...args) => {
      events.ui.push("join-request");
      return {
        ok: true,
        inviteId: args[0].inviteId,
        guestId: "guest",
        joined: true,
        matchId: args[0].inviteId,
        ...(join ? await join(...args) : {}),
      };
    },
    /** @type {GameplayApi["proposeRematchViaApi"]} */
    proposeRematchViaApi: async (...args) => {
      events.ui.push("proposal-request");
      return propose
        ? propose(...args)
        : {
            ok: true,
            inviteId: "invite",
            actorUid: "host",
            matchId: "invite1",
            rematches: { state: "open", indices: [1] },
            match,
          };
    },
    /** @type {GameplayApi["endRematchViaApi"]} */
    endRematchViaApi: async (...args) =>
      end
        ? end(...args)
        : {
            ok: true,
            inviteId: "invite",
            actorUid: "host",
            rematches: { state: "ended", indices: [] },
          },
    /** @type {GameplayApi["surrenderMatchViaApi"]} */
    surrenderMatchViaApi: async (request, provider) => {
      required(required(provider).assertCurrentUser)();
      events.surrenders.push(request);
      return {
        ok: true,
        inviteId: request.inviteId,
        matchId: request.matchId,
        actorUid: initial.viewer.actorUid ?? "host",
        ...(surrender ? await surrender(request) : {}),
      };
    },
    /** @type {GameplayApi["readMatchSnapshotViaApi"]} */
    readMatchSnapshotViaApi: async (input, options = {}) => {
      events.matchReads.push({ ...input, ...options });
      return {
        ok: true,
        ...input,
        match: readMatch
          ? await readMatch(events.matchReads.length, input, options)
          : match,
      };
    },
    /** @type {typeof import("../src/services/matchSyncApi.ts").readMatchSyncViaApi} */
    readMatchSyncViaApi: async (inviteId, matchId) => ({
      ok: true,
      snapshot: {
        inviteId,
        matchId,
        revision: 1,
        hostPlayerId: "host",
        guestPlayerId: "guest",
        hostMatch: readMatch
          ? await readMatch(1, { playerId: "host", matchId }, {})
          : match,
        guestMatch: { ...match, color: "black" },
      },
    }),
    /** @type {GameplayApi["ensureMatchViaApi"]} */
    ensureMatchViaApi: async (input, provider) => {
      events.ensuredMatches.push(input);
      return {
        ok: true,
        inviteId: input.inviteId,
        matchId: input.matchId,
        actorUid: initial.viewer.actorUid ?? "host",
        created: true,
        match,
        ...(ensureMatch ? await ensureMatch(input, provider) : {}),
      };
    },
    getPlayersEmojiId: () => 1,
    /** @type {typeof import("../src/session/sessionTransitionPort.ts").transitionToHome} */
    transitionToHome: async (options) => {
      events.home.push(options);
      instance.detachFromMatchSession();
    },
    setGameLoadStatus: (status) => {
      if (status !== "ready")
        events.ui.push(status === "unavailable" ? "load-failed" : status);
    },
    didReceiveInitialWagers: () => events.ui.push("wagers-known"),
    didFindInviteThatCanBeJoined: () => events.ui.push("join-button"),
    enterWatchOnlyMode: () => events.ui.push("watch"),
    /** @type {typeof import("../src/game/gameController.ts").didRecoverMyMatch} */
    didRecoverMyMatch: (value) => {
      events.ui.push("recover");
      events.recoveredMatches.push({ ...value });
      onRecover?.(instance);
    },
    didDiscoverExistingRematchProposalWaitingForResponse: () =>
      events.ui.push("pending-rematch"),
    didFindYourOwnInviteThatNobodyJoined: () => events.ui.push("waiting"),
    didUpdateRematchSeriesMetadata: () => {
      events.metadata.push([
        required(instance.latestInvite).hostRematches,
        required(instance.latestInvite).guestRematches,
      ]);
      onMetadata?.(instance);
    },
    didReceiveRematchesSeriesEndIndicator: () => events.ui.push("ended"),
    didJustCreateRematchProposalSuccessfully: () =>
      events.ui.push("proposal-created"),
    failedToCreateRematchProposal: () => events.ui.push("proposal-failed"),
    /** @type {(key: string) => void} */
    incrementLifecycleCounter: (key) => {
      counters.set(key, (counters.get(key) ?? 0) + 1);
    },
    /** @type {(key: string, count?: number) => void} */
    decrementLifecycleCounter: (key, count = 1) => {
      counters.set(key, (counters.get(key) ?? 0) - count);
    },
    console: /** @satisfies {Pick<Console, "log" | "warn" | "error">} */ ({
      log: noop,
      warn: noop,
      error: (...args) => events.errors.push(args),
    }),
  };
  instance = Object.assign(
    /** @type {FixtureConnection} */ (
      /** @type {unknown} */ (createTestConnection(dependencies))
    ),
    /** @satisfies {Partial<FixtureConnection>} */ ({
      currentUid: loginUid,
      sessionEpoch: 1,
      activeContext: null,
      getUserBoundAuthTokenProvider: (expectedUid) => {
        const provider = Object.assign(async () => "header.payload.signature", {
          assertCurrentUser: () =>
            assert.equal(
              instance.auth.currentUser?.uid,
              expectedUid ?? loginUid,
            ),
        });
        providerUids.set(provider, expectedUid);
        return provider;
      },
      notifyNavigationGamesChanged: noop,
      logContextEvent: noop,
      setSameProfilePlayerUid: (uid) => {
        instance.sameProfilePlayerUid = uid;
      },
      ensureAuthenticated: async () => {},
      ensureMatchSyncSubscription: noop,
      miningFrozenPoller: {
        stop: noop,
        refresh: () => {
          events.frozenRefreshes++;
        },
        runMutation: async (action) => action(),
      },
      eventClient: { reset: noop },
      logWagerDebug: noop,
      observeInviteReactions: noop,
      observeMatch: (uid, matchId) => events.observed.push([uid, matchId]),
      refreshTokenIfNeeded: async () => events.ui.push("refresh-claims"),
      getCachedHistoricalMatchPair: () => null,
    }),
  );
  instance.automatchClient = createAutomatchObservationClient(
    dependencies.storage,
  );
  const wagerHarness = createWagerClientHarness({
    auth: instance.auth,
    getActiveContext: () => instance.activeContext,
    getSessionEpoch: () => instance.sessionEpoch,
    getSameProfilePlayerUid: () => instance.sameProfilePlayerUid,
    requireWritableContext: (...args) =>
      instance.requireWritableContext(...args),
    ensureAuthenticated: () => instance.ensureAuthenticated(),
    getUserBoundAuthTokenProvider: (uid) =>
      instance.getUserBoundAuthTokenProvider(uid),
    createMatchContextGuard: (...args) =>
      instance.createMatchContextGuard(...args),
    isContextActive: (...args) => instance.isContextActive(...args),
    isCurrentAuthUser: (uid) => instance.isCurrentAuthUser(uid),
    isSessionEpochActive: (epoch) => instance.isSessionEpochActive(epoch),
    registerObserverCleanup: (...args) =>
      instance.registerObserverCleanup(...args),
    unregisterObserverCleanup: (...args) =>
      instance.unregisterObserverCleanup(...args),
    changeObserverCount: (delta) =>
      delta === 1
        ? dependencies.incrementLifecycleCounter("connectionObservers")
        : dependencies.decrementLifecycleCounter("connectionObservers"),
    wagerStore: {
      setCurrentWagerMatch: () => {
        publishedWagerState = null;
      },
      getWagerState: () => publishedWagerState,
      /** @type {typeof import("../src/game/wagerState.ts").setWagerState} */
      setWagerState: (matchId, state) => {
        publishedWagerState = state;
        events.wagerStates.push({ matchId, state });
      },
      /** @type {typeof import("../src/game/wagerState.ts").syncCurrentWagerMatchState} */
      syncCurrentWagerMatchState: (matchId, state) => {
        publishedWagerState = state;
        events.wagerStates.push({ matchId, state });
        events.wagering.push(probeWager(instance.wagerClient).wagers);
      },
    },
    onInitialWagers: dependencies.didReceiveInitialWagers,
    createWagerChannel: (options) => new InviteWagersChannel(options),
  });
  wagerHarness.dependencies.api.readInviteWagersViaApi = async (
    inviteId,
    provider,
    options,
  ) => {
    events.wagerReads.push({ inviteId, provider, signal: options?.signal });
    return readWagers
      ? readWagers(events.wagerReads.length, options?.signal)
      : { ok: true, snapshot: { inviteId, revision: 1, wagers } };
  };
  instance.wagerClient = wagerHarness.client;
  probeWager(instance.wagerClient).miningFrozenPoller =
    instance.miningFrozenPoller;
  return {
    instance,
    records,
    pauseEnds: () => {
      for (const item of instance.rematchEndDeliveries.values()) item.pause();
    },
    events,
    counters,
    operations,
    setResponse: (/** @type {MetadataResponse} */ value) => {
      currentResponse = value;
    },
    async connect(autojoin = false) {
      instance.connectToGame(loginUid, initial.snapshot.inviteId, autojoin);
      await settle();
      assert.deepEqual(events.errors, []);
    },
    channel: () => events.channels.at(-1),
    wagerChannel: () => events.wagerChannels.at(-1),
    authChange: (
      /** @type {(Pick<SessionUser, "uid"> & Partial<Omit<SessionUser, "uid">>) | null} */ user,
    ) => {
      sessionAuth.emit(user === null ? null : sessionUser(user));
    },
  };
}

/** @param {{ synchronousUser?: (Pick<SessionUser, "uid"> & Partial<Omit<SessionUser, "uid">>) | null }} [options] */
function signInHarness({ synchronousUser = null } = {}) {
  const sessionAuth = createTestSessionAuth();
  const h = harness({ sessionAuth });
  const initialListeners = sessionAuth.listenerCount();
  const creation = deferred();
  let creates = 0;
  let unsubscribes = 0;
  const subscribe = sessionAuth.onAuthStateChanged;
  sessionAuth.onAuthStateChanged = (listener) => {
    const unsubscribe = subscribe(listener);
    if (synchronousUser) sessionAuth.currentUser = sessionUser(synchronousUser);
    listener(sessionAuth.currentUser);
    return () => {
      unsubscribes++;
      unsubscribe();
    };
  };
  sessionAuth.signInAnonymously = () => {
    creates++;
    return creation.promise;
  };
  return {
    ...h,
    creation,
    signInListeners: () => sessionAuth.listenerCount() - initialListeners,
    creates: () => creates,
    unsubscribes: () => unsubscribes,
    publish: h.authChange,
  };
}

test("sign-in waiters return a published replacement while anonymous creation is still pending", async () => {
  for (const lateFailure of [false, true]) {
    const h = signInHarness();
    /** @type {string | undefined} */
    let result = "pending";
    const signingIn = h.instance.signIn().then((uid) => {
      result = uid;
      return uid;
    });
    try {
      await settle();
      assert.equal(h.creates(), 1);
      assert.equal(h.signInListeners(), 1);
      assert.equal(result, "pending");
      h.publish({ uid: "replacement" });
      await settle();
      assert.equal(result, "replacement");
      assert.equal(await signingIn, "replacement");
      assert.equal(h.signInListeners(), 0);
      assert.equal(h.unsubscribes(), 1);
      if (lateFailure)
        required(h.creation.reject)(new Error("old-anonymous-create-failed"));
      else required(h.creation.resolve)();
      await settle();
      assert.equal(result, "replacement");
      assert.deepEqual(h.events.errors, []);
    } finally {
      required(h.creation.resolve)();
      await signingIn;
    }
  }
});

test("a failed anonymous creation without a published user releases the sign-in listener", async () => {
  const h = signInHarness();
  const signingIn = h.instance.signIn();
  await settle();
  assert.equal(h.signInListeners(), 1);
  required(h.creation.reject)(new Error("anonymous-create-unavailable"));
  assert.equal(await signingIn, undefined);
  assert.equal(h.signInListeners(), 0);
  assert.equal(h.unsubscribes(), 1);
  assert.equal(h.events.errors.length, 1);
  assert.match(
    loggedError(h.events.errors[0]).message,
    /anonymous-create-unavailable/,
  );
});

test("a synchronous auth notification also releases the sign-in listener", async () => {
  const h = signInHarness({ synchronousUser: { uid: "replacement" } });
  /** @type {string | undefined} */
  let result = "pending";
  const signingIn = h.instance.signIn().then((uid) => {
    result = uid;
    return uid;
  });
  try {
    await settle();
    assert.equal(result, "replacement");
    assert.equal(h.signInListeners(), 0);
    assert.equal(h.unsubscribes(), 1);
    required(h.creation.resolve)();
    assert.equal(await signingIn, "replacement");
    assert.deepEqual(h.events.errors, []);
  } finally {
    required(h.creation.resolve)();
    await signingIn;
  }
});

test("game bootstrap preserves linked-login actors and recovers before independent wagers", async () => {
  const wagers = {
    invite: wagerRecord({
      state: "agreed",
      agreed: {
        material: "dust",
        count: 3,
        total: 6,
        proposerId: "host",
        accepterId: "guest",
        acceptedAt: 1,
      },
    }),
  };
  const loginUid = "linked-login";
  const h = harness({ wagers, loginUid });
  await h.connect();
  assert.deepEqual(
    h.events.matchReads.map(({ playerId, matchId }) => ({ playerId, matchId })),
    [{ playerId: "host", matchId: "invite" }],
  );
  assert.ok(required(h.events.matchReads[0]).signal instanceof AbortSignal);
  assert.equal(h.events.wagerReads.length, 1);
  assert.equal(required(h.instance.activeContext).loginUid, loginUid);
  assert.equal(required(h.instance.activeContext).actorUid, "host");
  assert.equal(h.events.wagering[0], null);
  assert.deepEqual(probeWager(h.instance.wagerClient).wagers, wagers);
  assert.equal(h.events.bootstrapReads.length, 1);
  assert.equal(required(h.events.bootstrapReads[0]).loginUid, loginUid);
  assert.ok(
    h.events.ui.indexOf("recover") < h.events.ui.indexOf("wagers-known"),
  );
  assert.equal(h.events.ui.includes("refresh-claims"), false);
  required(h.channel()).emit(
    snapshot({ revision: 2, hostRematches: { state: "open", indices: [1] } }),
  );
  assert.deepEqual(probeWager(h.instance.wagerClient).wagers, wagers);
  h.instance.detachFromMatchSession();
});

test("prefetched bootstrap is reused only while no matching move recovery has started", async () => {
  const metadata = response();
  /** @type {import("@mons/shared/game-bootstrap").ReadGameBootstrapResponse} */
  const prefetched = {
    ok: true,
    schemaVersion: 1,
    metadata: metadata.snapshot,
    viewer: metadata.viewer,
    hasPendingProposal: false,
    match: {
      inviteId: "invite",
      matchId: "invite",
      revision: 1,
      hostPlayerId: "host",
      guestPlayerId: "guest",
      hostMatch: match,
      guestMatch: { ...match, color: "black" },
    },
  };
  for (const recoveryTiming of ["none", "before-adoption", "during-adoption"]) {
    /** @type {PromiseWithResolvers<import("@mons/shared/game-bootstrap").ReadGameBootstrapResponse>} */
    const pending = deferred();
    let adoptions = 0;
    const confirmed = {
      ...match,
      fen: "confirmed-fen",
      flatMovesString: "move1",
    };
    const h = harness({
      takeBootstrap: () => {
        adoptions++;
        return { promise: pending.promise, abort: () => {} };
      },
      readMatch: () => confirmed,
    });
    const recoverMove = async () => {
      const scope = {
        loginUid: "login",
        inviteId: "invite",
        matchId: "invite",
        playerId: "host",
      };
      const delivery = new MoveDelivery(scope, match, {
        storage: {
          getItem: () => null,
          setItem: () => {},
          removeItem: () => {},
        },
        isAuthorized: () => true,
        isOnline: () => true,
        submit: async () => ({
          ok: true,
          inviteId: scope.inviteId,
          matchId: scope.matchId,
          actorUid: scope.playerId,
          outcome: "applied",
        }),
        read: async () => confirmed,
        onError: (error) => h.events.errors.push(error.message),
        onRemoteAdvance: () => {},
      });
      delivery.enqueue("move1", "confirmed-fen");
      await delivery.flush();
      assert.equal(delivery.confirmationVersion, 1);
      h.instance.moveDeliveries.set(moveDeliveryStorageKey(scope), delivery);
    };
    if (recoveryTiming === "before-adoption") {
      required(pending.resolve)(prefetched);
      await recoverMove();
    }
    h.instance.connectToGame("login", "invite", false);
    await settle();
    if (recoveryTiming === "during-adoption") await recoverMove();
    required(pending.resolve)(prefetched);
    await settle();
    assert.deepEqual(h.events.errors, [], recoveryTiming);
    assert.equal(h.instance.activeContext?.actorUid, "host", recoveryTiming);
    assert.equal(
      required(h.instance.myMatch).fen,
      recoveryTiming === "none" ? match.fen : confirmed.fen,
    );
    assert.equal(
      h.events.bootstrapReads.length,
      recoveryTiming === "none" ? 0 : 1,
    );
    assert.equal(adoptions, 1);
    h.instance.detachFromMatchSession();
  }
});

test("selection drift after adopting the initial request refetches once with the current choice", async () => {
  for (const original of ["current", "approved"]) {
    /** @type {PromiseWithResolvers<import("@mons/shared/game-bootstrap").ReadGameBootstrapResponse>} */
    const pending = deferred();
    let pendingEnd = original === "approved";
    let adoptions = 0;
    const h = harness({
      initial: response(
        snapshot({ hostRematches: { state: "open", indices: [1] } }),
      ),
      takeBootstrap: () => {
        adoptions++;
        return { promise: pending.promise, abort: () => {} };
      },
    });
    h.instance.isRematchEndPending = () => pendingEnd;
    h.instance.connectToGame("login", "invite", false);
    await settle();
    pendingEnd = !pendingEnd;
    required(pending.reject)(
      new GameBootstrapApiError("initial-game-bootstrap-selection-changed"),
    );
    await settle();
    assert.deepEqual(h.events.errors, []);
    assert.equal(adoptions, 1);
    assert.equal(h.events.bootstrapReads.length, 1);
    assert.equal(
      required(h.events.bootstrapReads[0]).selection,
      pendingEnd ? "approved" : "current",
    );
    assert.equal(
      required(h.instance.activeContext).matchId,
      pendingEnd ? "invite" : "invite1",
    );
    h.instance.detachFromMatchSession();
  }
});

test("explicit adopted game failures do not trigger selection recovery reads", async () => {
  for (const status of [404, 429]) {
    /** @type {PromiseWithResolvers<import("@mons/shared/game-bootstrap").ReadGameBootstrapResponse>} */
    const pending = deferred();
    const h = harness({
      takeBootstrap: () => ({ promise: pending.promise, abort: () => {} }),
    });
    h.instance.connectToGame("login", "invite", false);
    required(pending.reject)(
      new GameBootstrapApiError(`http-${status}`, status),
    );
    await settle();
    assert.equal(h.events.bootstrapReads.length, 0);
    assert.equal(h.instance.activeContext, null);
    assert.ok(
      h.events.ui.includes(status === 404 ? "not-found" : "load-failed"),
    );
  }
});

test("a selection change from a canceled initial attempt cannot read or install a game", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/game-bootstrap").ReadGameBootstrapResponse>} */
  const pending = deferred();
  const h = harness({
    takeBootstrap: () => ({ promise: pending.promise, abort: () => {} }),
  });
  h.instance.connectToGame("login", "invite", false);
  h.instance.detachFromMatchSession();
  required(pending.reject)(
    new GameBootstrapApiError("initial-game-bootstrap-selection-changed"),
  );
  await settle();
  assert.deepEqual(h.events.errors, []);
  assert.equal(h.events.bootstrapReads.length, 0);
  assert.equal(h.events.observed.length, 0);
  assert.equal(h.instance.activeContext, null);
});

test("a loaded game remains available while wagers are unknown and rejects wager writes", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/invite-wagers").ReadInviteWagersResponse>} */
  const pending = deferred();
  const h = harness({ readWagers: () => pending.promise });
  await h.connect();
  assert.equal(required(h.instance.activeContext).actorUid, "host");
  assert.equal(probeWager(h.instance.wagerClient).inviteWagersSnapshot, null);
  assert.ok(h.events.ui.includes("recover"));
  assert.ok(!h.events.ui.includes("wagers-known"));
  const result = await probeWager(h.instance.wagerClient).runWagerMutation(
    async () => assert.fail("wager write ran before its snapshot"),
    true,
  );
  assert.deepEqual(result, { ok: false });
  required(pending.resolve)({ ok: true, snapshot: wagerSnapshot(1) });
  await settle();
  assert.ok(h.events.ui.includes("wagers-known"));
  assert.deepEqual(probeWager(h.instance.wagerClient).wagers, {});
  h.instance.detachFromMatchSession();
});

test("bootstrap reconciliation captures the delivery revision before an in-flight acknowledgment", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").GameSessionMatch | null>} */
  const pending = deferred();
  /** @type {PromiseWithResolvers<Awaited<ReturnType<GameplayApi["submitMoveViaApi"]>>>} */
  const ack = deferred();
  const submissions = [];
  const h = harness({
    readMatch: (attempt) => (attempt === 1 ? match : pending.promise),
    submitMove: async (request) => {
      submissions.push(request);
      return ack.promise;
    },
  });
  await h.connect();
  h.instance.sendMove("move1", "confirmed-newer", "invite");
  const delivery = required([...h.instance.moveDeliveries.values()][0]);
  assert.equal(delivery.hasPendingMoves, true);
  const revision = delivery.confirmationVersion;
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 2);
  ack.resolve({
    ok: true,
    inviteId: "invite",
    matchId: "invite",
    actorUid: "host",
    outcome: "applied",
  });
  await settle();
  assert.equal(delivery.confirmationVersion, revision + 1);
  pending.resolve(match);
  await settle();
  assert.deepEqual(h.events.errors, []);
  assert.equal(submissions.length, 1);
  assert.equal(delivery.hasPendingMoves, false);
  assert.equal(h.events.recoveredMatches.length, 2);
  assert.equal(required(h.instance.myMatch).fen, "confirmed-newer");
  assert.equal(required(h.instance.myMatch).flatMovesString, "move1");
  h.instance.detachFromMatchSession();
});

test("a bootstrap cannot activate after replacing the auth object with the same login UID", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").GameSessionMatch | null>} */
  const pending = deferred();
  const h = harness({ readMatch: () => pending.promise });
  h.instance.connectToGame("login", "invite", false);
  await settle();
  h.instance.auth.currentUser = { ...required(h.instance.auth.currentUser) };
  required(pending.resolve)(match);
  await settle();
  assert.equal(h.instance.activeContext, null);
  assert.deepEqual(h.events.recoveredMatches, []);
  assert.deepEqual(h.events.observed, []);
  assert.deepEqual(h.events.errors, []);
  h.instance.detachFromMatchSession();
});

test("a canceled bootstrap cannot resume a replacement attempt's suspended move delivery", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").GameSessionMatch | null>} */
  const first = deferred();
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").GameSessionMatch | null>} */
  const second = deferred();
  const h = harness({
    readMatch: (/** @type {number} */ attempt) =>
      attempt === 1 ? match : attempt === 2 ? first.promise : second.promise,
  });
  await h.connect();
  const delivery = [...h.instance.moveDeliveries.values()][0];
  let suspended = false;
  let resumes = 0;
  required(delivery).suspend = () => {
    suspended = true;
  };
  required(delivery).resume = () => {
    suspended = false;
    resumes++;
  };
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.equal(suspended, true);
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.equal(resumes, 1);
  required(first.resolve)(match);
  await settle();
  assert.equal(suspended, true);
  assert.equal(resumes, 1);
  required(second.resolve)(match);
  await settle();
  assert.deepEqual(h.events.errors, []);
  assert.equal(suspended, false);
  assert.equal(resumes, 2);
  h.instance.detachFromMatchSession();
});

test("a reconnect triggered during hydration retains the replacement delivery suspension", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").GameSessionMatch | null>} */
  const pending = deferred();
  let reconnectOnHydration = false;
  const h = harness({
    readMatch: (/** @type {number} */ attempt) =>
      attempt < 3 ? match : pending.promise,
    onRecover: (connection) => {
      if (!reconnectOnHydration) return;
      reconnectOnHydration = false;
      connection.connectToGame("login", "invite", false);
    },
  });
  await h.connect();
  const delivery = [...h.instance.moveDeliveries.values()][0];
  let suspended = false;
  let resumes = 0;
  required(delivery).suspend = () => {
    suspended = true;
  };
  required(delivery).resume = () => {
    suspended = false;
    resumes++;
  };
  reconnectOnHydration = true;
  const previousUiCount = h.events.ui.length;
  const previousObserverCount = h.events.observed.length;
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.equal(h.events.matchReads.length, 3);
  assert.equal(suspended, true);
  assert.equal(resumes, 1);
  assert.deepEqual(h.events.ui.slice(previousUiCount), ["recover"]);
  assert.equal(h.events.observed.length, previousObserverCount);
  required(pending.resolve)(match);
  await settle();
  assert.deepEqual(h.events.errors, []);
  assert.equal(suspended, false);
  assert.equal(resumes, 2);
  assert.equal(h.events.observed.length, previousObserverCount + 1);
  h.instance.detachFromMatchSession();
});

test("newer accepted rematch metadata forces a fresh matching bootstrap before hydration", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/invite-metadata").ReadInviteMetadataResponse>} */
  const pending = deferred();
  const next = response(
    snapshot({
      revision: 3,
      hostRematches: { state: "open", indices: [1] },
      guestRematches: { state: "open", indices: [1] },
    }),
  );
  const h = harness({
    read: (/** @type {number} */ attempt) =>
      attempt === 1 ? response() : attempt === 2 ? pending.promise : next,
  });
  await h.connect();
  h.instance.connectToGame("login", "invite", false);
  await settle();
  required(h.instance.inviteMetadataState).confirmRematches("host", {
    state: "open",
    indices: [1],
  });
  required(h.instance.inviteMetadataState).confirmRematches("guest", {
    state: "open",
    indices: [1],
  });
  required(pending.resolve)(response());
  await settle();
  assert.deepEqual(h.events.errors, []);
  assert.equal(h.events.bootstrapReads.length, 3);
  assert.equal(required(h.instance.activeContext).matchId, "invite1");
  assert.equal(h.events.recoveredMatches.length, 2);
  h.instance.detachFromMatchSession();
});

const transientBootstrapFailures = [
  new GameBootstrapApiError("http-503", 503),
  new GameBootstrapApiError("http-429", 429, 60_000),
  new SessionApiError("unavailable", "session refresh unavailable", 503),
  new SessionApiError(
    "unavailable",
    "session refresh rate limited",
    429,
    60_000,
  ),
  new SessionNetworkError(),
  new GameBootstrapApiError("timeout"),
  new TypeError("network unavailable"),
];
for (const failure of transientBootstrapFailures) {
  for (const afterEnsure of [false, true]) {
    const stage = afterEnsure
      ? "after participant creation"
      : "on the initial read";
    test(`rematch retries once for ${failure.message} ${stage} and keeps the pending load`, async () => {
      const approved = snapshot({
        revision: 2,
        hostRematches: { state: "open", indices: [1] },
        guestRematches: { state: "open", indices: [1] },
      });
      const retry = deferred();
      const failedRead = afterEnsure ? 3 : 2;
      const h = harness({
        readMatch: (attempt) => (afterEnsure && attempt === 2 ? null : match),
        read: async (attempt) => {
          if (attempt === 1) return response();
          if (attempt < failedRead) return response(approved);
          if (attempt === failedRead) throw failure;
          await retry.promise;
          return response(approved);
        },
      });
      await h.connect();
      const channel = required(h.channel());
      channel.emit(approved);
      await settle();
      assert.equal(loggedError(h.events.errors[0]), failure);
      assert.equal(h.instance.activeContext?.matchId, "invite");
      assert.equal(channel.stops, 0);
      assert.deepEqual(channel.scheduledRefreshes, [
        "retryAfterMs" in failure ? (failure.retryAfterMs ?? 0) : 0,
      ]);
      assert.equal(h.events.ensuredMatches.length, afterEnsure ? 1 : 0);
      assert.equal(channel.dependencies.needsHttpRefresh?.(), true);

      if (channel.retryDelayMs) {
        channel.emit(approved, response(approved).viewer);
        await settle();
        assert.equal(h.events.bootstrapReads.length, failedRead);
        channel.retryDelayMs = 0;
      }
      channel.emit(approved, response(approved).viewer);
      await settle();
      channel.emit({ ...approved, revision: 3 });
      await settle();
      assert.equal(h.events.bootstrapReads.length, failedRead + 1);
      assert.equal(h.events.metadata.length, 1);
      retry.resolve();
      await settle();
      assert.equal(h.instance.activeContext?.matchId, "invite1");
      assert.equal(channel.stops, 1);
      assert.equal(h.events.ensuredMatches.length, afterEnsure ? 1 : 0);
      assert.equal(h.events.errors.length, 1);
      h.instance.detachFromMatchSession();
    });
  }
}

for (const failure of [
  new SessionNetworkError(),
  new SessionApiError("unavailable", "session refresh failed", 503),
  new SessionApiError("unavailable", "session rate limited", 429, 60_000),
]) {
  test(`both rematch and metadata reads recover after ${failure.message}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const { metadataChannel, emit, wake } = createMetadataFeed();
    const approved = snapshot({
      revision: 2,
      hostRematches: { state: "open", indices: [1] },
      guestRematches: { state: "open", indices: [1] },
    });
    const h = harness({
      metadataChannel,
      read(attempt) {
        if (attempt === 1) return response();
        if (attempt <= 3) throw failure;
        return response(approved);
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    emit(approved);
    await settle();
    for (const count of [2, 3]) {
      if (failure.retryAfterMs) wake();
      t.mock.timers.tick(
        (failure.retryAfterMs ?? INVITE_METADATA_REFRESH_MS) - 1,
      );
      await settle();
      assert.equal(h.events.reads.length, count);
      assert.equal(h.instance.activeContext?.matchId, "invite");
      t.mock.timers.tick(1);
      await settle();
    }
    assert.equal(h.instance.activeContext?.matchId, "invite1");
  });
}

test("ending a rematch during Retry-After updates the host and retires the retry", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { metadataChannel, emit, wake } = createMetadataFeed();
  const ended = snapshot({
    revision: 3,
    hostRematches: { state: "ended", indices: [1] },
  });
  const h = harness({
    metadataChannel,
    read(attempt) {
      if (attempt === 1) return response();
      if (attempt === 2)
        throw new GameBootstrapApiError("http-429", 429, 60_000);
      return response(ended);
    },
  });
  t.after(() => h.instance.detachFromMatchSession());
  await h.connect();
  const original = h.instance.activeContext;
  emit(
    snapshot({ revision: 2, hostRematches: { state: "open", indices: [1] } }),
  );
  await settle();
  wake();
  await settle();
  assert.equal(h.events.reads.length, 2);
  emit(ended);
  await settle();
  assert.ok(h.events.ui.includes("ended"));
  t.mock.timers.tick(60_000);
  await settle();
  wake();
  await settle();
  assert.equal(h.events.bootstrapReads.length, 2);
  assert.equal(h.instance.activeContext, original);
});

function createMetadataFeed() {
  /** @type {{ wake?: () => void; emit?: (value: Metadata) => void }} */
  const controls = {};
  return {
    emit: (/** @type {Metadata} */ value) => required(controls.emit)(value),
    wake: () => required(controls.wake)(),
    metadataChannel: class extends ActualInviteMetadataChannel {
      /** @param {MetadataChannelOptions} options */
      constructor(options) {
        super({
          ...options,
          now: Date.now,
          feed(listener) {
            listener.onAttach();
            controls.emit = (value) => listener.onMessage(value, () => true);
            return () => {};
          },
          addWakeListener(listener) {
            controls.wake = listener;
            return () => {};
          },
        });
      }
    },
  };
}

for (const outcome of ["joining", "watching", "ending a pending rematch"]) {
  test(`${outcome} recovers after Retry-After even when a new snapshot arrives`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const ending = outcome === "ending a pending rematch";
    const initial = ending
      ? response(snapshot({ hostRematches: { state: "open", indices: [1] } }))
      : response(snapshot({ guestId: null }), {
          role: "watch",
          actorUid: null,
        });
    const updated = ending
      ? response(
          snapshot({
            revision: 3,
            hostRematches: { state: "ended", indices: [1] },
          }),
        )
      : response(
          snapshot({ revision: 3 }),
          outcome === "joining"
            ? { role: "guest", actorUid: "guest" }
            : initial.viewer,
        );
    const join = deferred();
    const failedRead = ending ? 2 : 3;
    const failure = new GameBootstrapApiError("http-429", 429, 60_000);
    const { metadataChannel, emit, wake } = createMetadataFeed();
    const h = harness({
      initial,
      metadataChannel,
      read(attempt) {
        if (attempt === failedRead) throw failure;
        return attempt < failedRead ? initial : updated;
      },
      async join() {
        await join.promise;
        return {};
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    if (!ending) {
      h.instance.connectToGame("login", "invite", true);
      await settle();
      assert.ok(h.events.ui.includes("join-request"));
    }
    emit({ ...updated.snapshot, revision: 2 });
    await settle();
    join.resolve();
    await settle();
    assert.equal(loggedError(h.events.errors[0]), failure);
    assert.ok(h.events.ui.includes("retrying"));
    emit(updated.snapshot);
    if (outcome !== "watching") wake();
    t.mock.timers.tick(59_999);
    await settle();
    assert.equal(h.events.reads.length, failedRead);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(h.events.bootstrapReads.length, failedRead + 1);
    assert.equal(
      h.events.bootstrapReads.at(-1)?.selection,
      ending ? "approved" : "current",
    );
    assert.equal(h.instance.activeContext?.matchId, "invite");
    assert.equal(h.instance.activeContext?.role, updated.viewer.role);
    assert.equal(h.events.ui.includes("watch"), outcome === "watching");
    assert.equal(
      h.events.ui.filter((value) => value === "join-request").length,
      ending ? 0 : 1,
    );
    assert.equal(h.events.errors.length, 1);
  });
}

for (const failure of [
  "missing invite",
  "participant creation failed",
  "missing participant",
]) {
  test(`an automatic admission retry reports a terminal failure on ${failure}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const initial = response(snapshot({ guestId: null }), {
      role: "watch",
      actorUid: null,
    });
    const paired = response(snapshot({ revision: 2 }), {
      role: "guest",
      actorUid: "guest",
    });
    const { metadataChannel, emit, wake } = createMetadataFeed();
    const h = harness({
      initial,
      metadataChannel,
      read(attempt) {
        if (attempt === 1) return initial;
        if (attempt === 2)
          throw new GameBootstrapApiError("http-429", 429, 60_000);
        if (attempt === 4 && failure === "missing invite")
          throw new GameBootstrapApiError("http-404", 404);
        return paired;
      },
      readMatch: () => null,
      ensureMatch() {
        if (failure === "participant creation failed")
          throw new Error("unavailable");
        return { match };
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    emit(paired.snapshot);
    await settle();
    assert.equal(h.events.ui.at(-1), "retrying");
    t.mock.timers.tick(60_000);
    await settle();
    const missing = failure === "missing invite";
    assert.equal(h.events.ensuredMatches.length, missing ? 0 : 1);
    assert.equal(h.events.ui.at(-1), missing ? "not-found" : "load-failed");
    const reads = h.events.reads.length;
    wake();
    await settle();
    t.mock.timers.tick(30_000);
    await settle();
    assert.equal(h.events.reads.length, reads);
    assert.equal(h.events.ensuredMatches.length, missing ? 0 : 1);
    assert.equal(h.instance.activeContext, null);
  });
}

for (const stage of ["initial read", "join request", "follow-up read"]) {
  test(`session revocation during the first manual join settles the ${stage}`, async (t) => {
    const initial = response(snapshot({ guestId: null }), {
      role: "watch",
      actorUid: null,
    });
    const revoke = () => {
      h.authChange(null);
      throw new SessionApiError("session-revoked", "session ended", 401);
    };
    const h = harness({
      initial,
      read(attempt) {
        if (attempt === 2 && stage === "initial read") revoke();
        if (attempt === 3 && stage === "follow-up read") revoke();
        return initial;
      },
      join() {
        if (stage === "join request") revoke();
        return { joined: false, guestId: null, matchId: null };
      },
    });
    t.after(h.instance.subscribeToAuthChanges(() => {}));
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    h.instance.connectToGame("login", "invite", true);
    await settle();
    assert.equal(h.events.ui.at(-1), "load-failed");
    assert.equal(h.instance.activeContext, null);
    assert.equal(h.instance.live.observers.size, 0);
    assert.equal(
      h.events.bootstrapReads.length,
      stage === "follow-up read" ? 3 : 2,
    );
    assert.equal(
      h.events.ui.filter((event) => event === "load-failed").length,
      1,
    );
  });
}

const terminalSessionFailures = [
  new SessionApiError("session-revoked", "session ended", 401),
  new SessionApiError("unavailable", "invalid session response"),
  new SessionApiError("unavailable", "session not found", 404),
];
for (const { stage, failure } of [
  ...[
    new InviteMetadataApiError("http-409", 409),
    new InviteMetadataApiError("http-403", 403),
    new InviteMetadataApiError("invalid-response"),
    ...terminalSessionFailures,
  ].map((failure) => ({ stage: "metadata", failure })),
  ...[
    new GameBootstrapApiError("http-403", 403),
    ...terminalSessionFailures,
  ].map((failure) => ({ stage: "bootstrap", failure })),
]) {
  test(`a rate-limited join stops on ${failure.message} during ${stage}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const initial = response(snapshot({ guestId: null }), {
      role: "watch",
      actorUid: null,
    });
    const { metadataChannel, wake } = createMetadataFeed();
    const failedRead = stage === "metadata" ? 3 : 4;
    const h = harness({
      initial,
      metadataChannel,
      read(attempt) {
        if (attempt === 2)
          throw new GameBootstrapApiError("http-429", 429, 60_000);
        if (attempt === failedRead) {
          if (failure.code === "session-revoked") h.authChange(null);
          throw failure;
        }
        return initial;
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    t.after(h.instance.subscribeToAuthChanges(() => {}));
    await h.connect();
    h.instance.connectToGame("login", "invite", true);
    await settle();
    assert.equal(h.events.ui.at(-1), "retrying");
    t.mock.timers.tick(60_000);
    await settle();
    assert.equal(h.events.ui.at(-1), "load-failed");
    assert.equal(h.instance.activeContext, null);
    assert.equal(h.instance.live.observers.size, 0);
    t.mock.timers.tick(30_000);
    await settle();
    wake();
    await settle();
    assert.equal(h.events.reads.length, failedRead);
    assert.equal(h.events.ui.at(-1), "load-failed");
    assert.equal(
      h.events.ui.filter((event) => event === "load-failed").length,
      1,
    );
    assert.ok(!h.events.ui.includes("join-request"));
  });
}

for (const transition of ["logout", "account switch", "navigation"]) {
  test(`${transition} cancels a pending join retry without showing a load error`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const initial = response(snapshot({ guestId: null }), {
      role: "watch",
      actorUid: null,
    });
    const h = harness({
      initial,
      metadataChannel: createMetadataFeed().metadataChannel,
      read(attempt) {
        if (attempt === 1) return initial;
        throw new GameBootstrapApiError("http-429", 429, 60_000);
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    t.after(h.instance.subscribeToAuthChanges(() => {}));
    await h.connect();
    h.instance.connectToGame("login", "invite", true);
    await settle();
    assert.equal(h.events.ui.at(-1), "retrying");
    if (transition === "navigation") h.instance.detachFromMatchSession();
    if (transition === "logout")
      Object.assign(h.instance.auth, { isStoppedForLogout: true });
    h.authChange(transition === "account switch" ? { uid: "other" } : null);
    t.mock.timers.tick(60_000);
    await settle();
    assert.equal(h.events.reads.length, 2);
    assert.ok(!h.events.ui.includes("load-failed"));
  });
}

test("a failed resignation during metadata backoff recovers without a socket update", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { metadataChannel, emit, wake } = createMetadataFeed();
  const h = harness({
    metadataChannel,
    read(attempt) {
      if (attempt === 2) throw new TypeError("offline");
      return response();
    },
    surrender() {
      throw new Error("unavailable");
    },
  });
  t.after(() => h.instance.detachFromMatchSession());
  await h.connect();
  emit(snapshot());
  wake();
  await settle();
  assert.equal(h.instance.surrender(), true);
  await settle();
  assert.equal(h.instance.myMatch?.status, "surrendered");
  t.mock.timers.tick(4_999);
  await settle();
  assert.equal(h.events.reads.length, 2);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 2);
  assert.equal(h.instance.myMatch?.status, "active");
});

test("a confirmed missing invite stops polling and rejects flush until explicit readmission", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const confirmed = { ...match, fen: "a-fen", flatMovesString: "a" };
  /** @type {string[]} */
  const submitted = [];
  const h = harness({
    read(attempt) {
      if (attempt === 3) throw new GameBootstrapApiError("http-404", 404);
      return response();
    },
    readMatch: (attempt) =>
      attempt === 2 ? match : attempt === 3 ? null : confirmed,
    async submitMove(request, _provider, options) {
      submitted.push(request.flatMovesString);
      if (submitted.length === 1) {
        await new Promise((_, reject) =>
          required(options?.signal).addEventListener(
            "abort",
            () => reject(new Error("aborted")),
            { once: true },
          ),
        );
      }
      return {
        ok: true,
        inviteId: "invite",
        matchId: "invite",
        actorUid: "host",
        outcome: "applied",
      };
    },
  });
  await h.connect();
  const delivery = required([...h.instance.moveDeliveries.values()][0]);
  t.after(() => delivery.pause());
  const key = moveDeliveryStorageKey(delivery.scope);
  h.instance.sendMove("b", "b-fen", "invite");
  const stored = required(h.records.get(key));
  let outcome = "pending";
  void delivery.flush().then(
    () => {
      outcome = "delivered";
    },
    (error) => {
      outcome = error.message;
    },
  );
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.equal(outcome, "pending");
  t.mock.timers.tick(15_000);
  await settle();
  assert.equal(h.instance.activeContext, null);
  assert.equal(h.events.ui.at(-1), "not-found");
  assert.equal(outcome, "invite-not-found");
  await assert.rejects(delivery.flush(), /invite-not-found/);
  h.instance.refreshMoveDeliveries();
  await settle();
  t.mock.timers.tick(30_000);
  await settle();
  assert.equal(h.events.matchReads.length, 3);
  assert.deepEqual(submitted, ["a-b"]);
  assert.equal(h.records.get(key), stored);
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.deepEqual(submitted, ["a-b", "a-b"]);
  assert.equal(h.instance.myMatch?.fen, "b-fen");
  assert.equal(h.records.has(key), false);
  h.instance.detachFromMatchSession();
});

test("reconnect ensures a participant match only after a successful missing Worker snapshot", async () => {
  const ensuredMatch = {
    ...match,
    fen: "ensured-fen",
    flatMovesString: "move1",
  };
  const h = harness({
    readMatch: (/** @type {number} */ attempt) =>
      attempt === 1 ? match : attempt === 2 ? null : ensuredMatch,
    ensureMatch: async () => ({ ok: true, match: ensuredMatch }),
  });
  await h.connect();
  const previousContext = h.instance.activeContext;
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.deepEqual(h.events.errors, []);
  assert.equal(h.events.matchReads.length, 3);
  assert.equal(h.events.ensuredMatches.length, 1);
  assert.equal(required(h.events.ensuredMatches[0]).inviteId, "invite");
  assert.equal(required(h.events.ensuredMatches[0]).matchId, "invite");
  assert.notEqual(h.instance.activeContext, previousContext);
  assert.equal(required(h.instance.activeContext).actorUid, "host");
  assert.deepEqual(h.instance.myMatch, ensuredMatch);
  assert.equal(h.events.ui.filter((value) => value === "recover").length, 2);
  h.instance.detachFromMatchSession();
});

for (const conflict of ["snapshot-behind", "baseline-conflict"]) {
  const confirmed = { ...match, fen: "a-fen", flatMovesString: "a" };
  const invalid =
    conflict === "snapshot-behind" ? match : { ...confirmed, fen: "other" };

  test(`a rejected resignation recovers the active board after an overlapping ${conflict}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const { metadataChannel, emit } = createMetadataFeed();
    const reconnect = deferred();
    const h = harness({
      metadataChannel,
      async read(attempt) {
        if (attempt === 2) await reconnect.promise;
        return response();
      },
      readMatch: (attempt) => (attempt === 2 ? invalid : confirmed),
      surrender() {
        throw new Error("unavailable");
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    emit(snapshot());
    h.instance.connectToGame("login", "invite", false);
    await settle();
    assert.equal(h.instance.surrender(), true);
    await settle();
    assert.equal(h.instance.myMatch?.status, "surrendered");
    reconnect.resolve();
    await settle();
    assert.equal(
      loggedError(h.events.errors.at(-1)).message,
      `move-delivery-${conflict}`,
    );
    t.mock.timers.tick(4_999);
    await settle();
    assert.equal(h.events.bootstrapReads.length, 2);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(h.events.bootstrapReads.length, 3);
    assert.deepEqual(h.instance.myMatch, confirmed);
    assert.equal(h.instance.canSendMove("invite"), true);
    assert.equal(h.events.surrenders.length, 1);
  });

  test(`a reconnect with a ${conflict} keeps the board and prevents writes until a matching read`, async (t) => {
    /** @type {string[]} */
    const submitted = [];
    const h = harness({
      readMatch: (attempt) => (attempt === 2 ? invalid : confirmed),
      submitMove: async (request) => {
        submitted.push(request.flatMovesString);
        return {
          ok: true,
          inviteId: "invite",
          matchId: "invite",
          actorUid: "host",
          outcome: "applied",
        };
      },
    });
    await h.connect();
    const delivery = required([...h.instance.moveDeliveries.values()][0]);
    t.after(() => delivery.pause());
    const previous = h.instance.activeContext;
    const channel = required(h.channel());
    h.instance.connectToGame("login", "invite", false);
    await settle();
    const reason = `move-delivery-${conflict}`;
    assert.deepEqual(
      h.events.errors.map((entry) => loggedError(entry).message),
      [reason, reason],
    );
    assert.equal(h.instance.activeContext, previous);
    assert.deepEqual(h.instance.myMatch, confirmed);
    assert.equal(channel.stops, 0);
    assert.deepEqual(channel.scheduledRefreshes, []);
    assert.equal(h.events.recoveredMatches.length, 1);
    h.instance.sendMove("b", "b-fen", "invite");
    await settle();
    assert.deepEqual(submitted, []);
    assert.equal(h.events.bootstrapReads.length, 2);
    assert.equal(h.events.errors.length, 2);
    assert.deepEqual(h.instance.myMatch, confirmed);
    h.instance.connectToGame("login", "invite", false);
    await settle();
    assert.equal(h.events.recoveredMatches.length, 2);
    h.instance.sendMove("b", "b-fen", "invite");
    await settle();
    assert.deepEqual(submitted, ["a-b"]);
    h.instance.detachFromMatchSession();
  });
}

/**
 * @param {import("node:test").TestContext} t
 * @param {Error} failure
 * @param {MetadataResponse | Promise<MetadataResponse>} [next]
 */
async function failedMoveRecovery(t, failure, next = response()) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const { metadataChannel, emit } = createMetadataFeed();
  const h = harness({
    metadataChannel,
    read(attempt) {
      if (attempt === 1) return response();
      if (attempt === 2) throw failure;
      return next;
    },
    readMatch: (attempt, { matchId }) =>
      attempt === 1 || matchId !== "invite"
        ? match
        : { ...match, fen: "other-fen", flatMovesString: "other" },
    async submitMove() {
      throw new GameplayApiError("failed-precondition", "move-chain-conflict");
    },
  });
  t.after(() => h.instance.detachFromMatchSession());
  await h.connect();
  h.instance.sendMove("local", "local-fen", "invite");
  await settle();
  assert.equal(
    loggedError(h.events.errors[0]).message,
    "move-delivery-conflict",
  );
  assert.equal(loggedError(h.events.errors[1]), failure);
  assert.equal(h.instance.canSendMove("invite"), false);
  assert.equal(h.instance.canSendMove("invite"), false);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 2);
  return { ...h, emit };
}

test("a delayed move conflict retry leaves a newer rematch bootstrap in progress", async (t) => {
  /** @type {PromiseWithResolvers<MetadataResponse>} */
  const pending = deferred();
  const h = await failedMoveRecovery(
    t,
    new GameBootstrapApiError("http-503", 503),
    pending.promise,
  );
  const approved = snapshot({
    revision: 2,
    hostRematches: { state: "open", indices: [1] },
    guestRematches: { state: "open", indices: [1] },
  });
  t.mock.timers.tick(2_999);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 2);
  h.emit(approved);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 3);
  const rematch = required(h.events.bootstrapReads[2]?.signal);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(rematch.aborted, false);
  assert.equal(h.events.bootstrapReads.length, 3);
  pending.resolve(response(approved));
  await settle();
  assert.equal(h.instance.activeContext?.matchId, "invite1");
  assert.equal(h.instance.canSendMove("invite1"), true);
});

test("blocked input respects Retry-After for a move conflict bootstrap", async (t) => {
  const h = await failedMoveRecovery(
    t,
    new GameBootstrapApiError("http-429", 429, 60_000),
  );
  t.mock.timers.tick(3_000);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 2);
  assert.equal(h.instance.canSendMove("invite"), false);
  t.mock.timers.tick(56_999);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 2);
  assert.equal(h.instance.myMatch?.fen, "local-fen");
  t.mock.timers.tick(1);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 3);
  assert.equal(h.instance.myMatch?.fen, "other-fen");
  assert.equal(h.instance.canSendMove("invite"), true);
});

test("detaching during invite creation cannot restart an old admission", async () => {
  /** @type {PromiseWithResolvers<boolean>} */
  const creation = deferred();
  const h = harness();
  h.instance.pendingInviteCreation = {
    inviteId: "invite",
    promise: creation.promise,
  };
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 1);
  assert.equal(h.instance.activeContext, null);
  h.instance.detachFromMatchSession();
  creation.resolve(true);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 1);
  assert.equal(h.instance.activeContext, null);
  assert.deepEqual(h.events.ui, []);
  assert.deepEqual(h.events.errors, []);
});

test("acceptance during participant creation opens the approved rematch without showing a pending proposal", async () => {
  const pending = snapshot({ hostRematches: { state: "open", indices: [1] } });
  const approved = snapshot({
    ...pending,
    revision: 2,
    guestRematches: { state: "open", indices: [1] },
  });
  let accepted = false;
  const h = harness({
    read: () => response(accepted ? approved : pending),
    readMatch: () => (accepted ? match : null),
    ensureMatch: async () => {
      accepted = true;
      return { match };
    },
  });
  await h.connect();
  assert.equal(h.events.ensuredMatches.length, 1);
  assert.equal(required(h.events.ensuredMatches[0]).matchId, "invite1");
  assert.equal(h.events.bootstrapReads.length, 2);
  assert.equal(required(h.instance.activeContext).matchId, "invite1");
  assert.equal(h.events.ui.includes("pending-rematch"), false);
  assert.deepEqual(h.events.observed, [["guest", "invite1"]]);
  h.instance.detachFromMatchSession();
});

test("a superseded participant creation cannot read or replace the new live session", async () => {
  /** @type {PromiseWithResolvers<{}>} */
  const ensure = deferred();
  const h = harness({
    readMatch: (attempt) => (attempt === 1 ? null : match),
    ensureMatch: () => ensure.promise,
  });
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.equal(h.events.ensuredMatches.length, 1);
  await h.connect();
  const context = required(h.instance.activeContext);
  const channel = required(h.channel());
  ensure.resolve({});
  await settle();
  assert.equal(h.instance.activeContext, context);
  assert.equal(h.channel(), channel);
  assert.equal(channel.stops, 0);
  assert.equal(h.events.bootstrapReads.length, 2);
  assert.equal(h.events.recoveredMatches.length, 1);
  assert.deepEqual(h.events.errors, []);
  h.instance.detachFromMatchSession();
  assert.equal(channel.stops, 1);
  assert.equal(h.instance.live.observers.size, 0);
});

test("a failed Worker snapshot during reconnect preserves the session without ensuring or reading legacy storage", async () => {
  const h = harness({
    readMatch: (/** @type {number} */ attempt) => {
      if (attempt > 1) throw new Error("snapshot-unavailable");
      return match;
    },
  });
  await h.connect();
  const previousContext = h.instance.activeContext;
  const previousChannel = h.channel();
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.equal(h.events.errors.length, 1);
  assert.equal(required(h.events.errors[0])[0], "Failed to connect to invite:");
  assert.equal(loggedError(h.events.errors[0]).message, "snapshot-unavailable");
  assert.equal(h.events.matchReads.length, 2);
  assert.deepEqual(h.events.ensuredMatches, []);
  assert.equal(h.instance.activeContext, previousContext);
  assert.equal(h.channel(), previousChannel);
  assert.deepEqual(h.instance.myMatch, match);
  assert.equal(h.events.ui.filter((value) => value === "recover").length, 1);
  h.instance.detachFromMatchSession();
});

for (const invalidation of ["account replacement", "navigation"]) {
  test(`a missing reconnect snapshot after ${invalidation} cannot ensure or restore the old match`, async () => {
    /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").GameSessionMatch | null>} */
    const pending = deferred();
    const h = harness({
      readMatch: (/** @type {number} */ attempt) =>
        attempt === 1 ? match : pending.promise,
    });
    await h.connect();
    const unsubscribe = h.instance.subscribeToAuthChanges(() => {});
    h.instance.connectToGame("login", "invite", false);
    await settle();
    assert.equal(h.events.matchReads.length, 2);
    const { signal } = required(h.events.matchReads[1]);
    assert.equal(required(signal).aborted, false);
    if (invalidation === "account replacement") {
      h.authChange({ uid: "replacement" });
    } else {
      h.instance.detachFromMatchSession();
    }
    const contextAfterInvalidation = h.instance.activeContext;
    assert.equal(required(signal).aborted, true);
    required(pending.resolve)(null);
    await settle();
    if (invalidation === "account replacement") {
      assert.equal(h.events.errors.length, 1);
      const pause = required(h.events.errors[0]);
      assert.equal(pause[1], "paused");
      assert.equal(loggedError(pause).message, "move-authentication-changed");
    } else assert.deepEqual(h.events.errors, []);
    assert.deepEqual(h.events.ensuredMatches, []);
    assert.equal(h.instance.activeContext, contextAfterInvalidation);
    assert.equal(h.events.ui.filter((value) => value === "recover").length, 1);
    unsubscribe();
    h.instance.detachFromMatchSession();
  });
}

for (const failure of [
  ...transientBootstrapFailures,
  new GameBootstrapApiError("http-401", 401),
  new GameBootstrapApiError("http-409", 409),
  new GameBootstrapApiError("invalid-response"),
]) {
  test(`automatch does not join or repeat the bootstrap after ${failure.message}`, async () => {
    const h = harness({
      read: () => {
        throw failure;
      },
    });
    h.instance.connectToGame("login", "auto_invite", true);
    await settle();
    assert.deepEqual(h.events.ui, ["load-failed"]);
    assert.equal(h.events.bootstrapReads.length, 1);
    assert.equal(loggedError(h.events.errors[0]), failure);
    assert.equal(h.instance.activeContext, null);
  });
}

test("only a confirmed missing automatch clears the matching pending search", async () => {
  for (const { status, resolvedInviteId, keep } of [
    { status: 404, resolvedInviteId: "auto_invite", keep: false },
    { status: 404, resolvedInviteId: "auto_newer", keep: true },
    { status: 429, resolvedInviteId: "auto_invite", keep: true },
  ]) {
    const h = harness({
      read() {
        throw new GameBootstrapApiError(`http-${status}`, status);
      },
    });
    h.operations.set("login", {
      operationId: "private-operation",
      resolvedInviteId,
      uid: "login",
      createdAtMs: 1,
      request: { emojiId: 1, aura: "none" },
    });
    h.instance.connectToGame("login", "auto_invite", true);
    await settle();
    assert.equal(h.operations.has("login"), keep);
  }
});

test("a forbidden bootstrap cannot join a manual invite or an automatch with autojoin disabled", async () => {
  for (const { inviteId, autojoin } of [
    { inviteId: "invite", autojoin: true },
    { inviteId: "auto_invite", autojoin: false },
  ]) {
    const failure = new GameBootstrapApiError("http-403", 403);
    const h = harness({
      read: () => {
        throw failure;
      },
    });
    h.instance.connectToGame("login", inviteId, autojoin);
    await settle();
    assert.deepEqual(h.events.ui, ["load-failed"]);
    assert.equal(h.events.bootstrapReads.length, 1);
    assert.equal(loggedError(h.events.errors[0]), failure);
  }
});

test("private automatch denial joins before metadata retry and never reads the old invite root", async () => {
  /** @type {string[]} */
  const requests = [];
  const paired = response(snapshot({ inviteId: "auto_invite" }), {
    actorUid: "guest",
    role: "guest",
  });
  const h = harness({
    initial: paired,
    read: (attempt) => {
      requests.push("read");
      if (attempt === 1) throw new GameBootstrapApiError("http-403", 403);
      return paired;
    },
    join: () => {
      requests.push("join");
      return {};
    },
  });
  await h.connect(true);
  assert.deepEqual(requests, ["read", "join", "read"]);
  assert.equal(required(h.instance.activeContext).actorUid, "guest");
  h.instance.detachFromMatchSession();
});

for (const retry of ["selection change", "missing match"]) {
  test(`a canceled automatch on retry after ${retry} exits before activating the game`, async () => {
    const pending = snapshot({
      inviteId: "auto_invite",
      guestId: null,
      automatchStateHint: "pending",
    });
    const canceled = response(
      { ...pending, revision: 2, automatchStateHint: "canceled" },
      { automatchOperationId: "private-operation" },
    );
    const h = harness({
      initial: response(pending),
      read: (attempt) => (attempt === 1 ? response(pending) : canceled),
      readMatch: (attempt) =>
        retry === "missing match" && attempt === 1 ? null : match,
    });
    if (retry === "selection change") {
      const select = h.instance.getLatestMatchIdForActor.bind(h.instance);
      h.instance.getLatestMatchIdForActor = (...args) => {
        h.instance.getLatestMatchIdForActor = select;
        return { ...select(...args), matchId: "auto_invite1" };
      };
    }
    h.operations.set("login", {
      operationId: "private-operation",
      resolvedInviteId: null,
      uid: "login",
      createdAtMs: 1,
      request: { emojiId: 1, aura: "none" },
    });
    await h.connect();
    assert.equal(h.events.bootstrapReads.length, 2);
    assert.deepEqual(h.events.home, [
      { forceMatchScopeReset: true, replace: true },
    ]);
    assert.equal(h.operations.has("login"), false);
    assert.equal(h.instance.activeContext, null);
    assert.deepEqual(h.events.recoveredMatches, []);
    assert.deepEqual(h.events.channels, []);
  });
}

test("pending invite creation waits after missing metadata and reads the created invite", async () => {
  const h = harness({
    read: (/** @type {number} */ attempt) => {
      if (attempt === 1) throw new GameBootstrapApiError("http-404", 404);
      return response();
    },
  });
  h.instance.pendingInviteCreation = {
    inviteId: "invite",
    promise: Promise.resolve(true),
  };

  await h.connect();
  assert.equal(h.events.reads.length, 2);
  assert.ok(h.events.ui.includes("recover"));
  assert.ok(!h.events.ui.includes("load-failed"));
  h.instance.detachFromMatchSession();
});

test("a late bootstrap result after account replacement cannot activate a game", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/invite-metadata").ReadInviteMetadataResponse>} */
  const pending = deferred();
  const h = harness({ read: () => pending.promise });
  h.instance.connectToGame("login", "invite", false);
  h.instance.auth.currentUser = sessionUser({ uid: "replacement" });
  required(pending.resolve)(response());
  await settle();
  assert.equal(h.instance.activeContext, null);
  assert.equal(h.events.matchReads.length, 0);
  assert.equal(h.events.channels.length, 0);
});

for (const action of ["join", "ensure"]) {
  test(`detaching while the ${action} token is pending prevents dispatch`, async (t) => {
    /** @type {PromiseWithResolvers<string>} */
    const token = deferred();
    let tokens = 0;
    let reads = 0;
    const fetch = t.mock.method(
      globalThis,
      "fetch",
      async () => new Response(null, { status: 403 }),
    );
    const sessionAuth = createTestSessionAuth(
      sessionUser({
        uid: "login",
        getIdToken: () => {
          tokens++;
          return token.promise;
        },
      }),
    );
    const joining = action === "join";
    const metadata = snapshot({ guestId: joining ? null : "guest" });
    const connection = createTestConnection({
      sessionAuth,
      storage: {
        getPendingAutomatchOperation: () => null,
        getPlayerEmojiAura: () => "none",
      },
      getPlayersEmojiId: () => 1,
      takeInitialGameBootstrap: () => null,
      readGameBootstrapViaApi: async () => {
        reads++;
        return {
          ok: true,
          schemaVersion: 1,
          metadata,
          viewer: joining
            ? { role: "watch", actorUid: null, automatchOperationId: null }
            : response().viewer,
          hasPendingProposal: false,
          match: {
            inviteId: "invite",
            matchId: "invite",
            revision: 1,
            hostPlayerId: "host",
            guestPlayerId: metadata.guestId,
            hostMatch: joining ? match : null,
            guestMatch: joining ? null : { ...match, color: "black" },
          },
        };
      },
      joinInviteViaApi,
      ensureMatchViaApi,
    });
    connection.connectToGame("login", "invite", joining);
    await settle();
    assert.equal(tokens, 1);
    connection.beginMatchSessionTeardown();
    connection.detachFromMatchSession();
    token.resolve("token");
    await settle();
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(reads, 1);
    assert.equal(connection.getActiveContextSnapshot(), null);
  });
}

for (const failure of [
  "creation fails",
  "the record stays missing",
  "the follow-up read fails",
]) {
  test(`a manual join reports the missing guest match when ${failure}`, async (t) => {
    const h = harness({
      initial: response(snapshot({ guestId: null }), {
        role: "watch",
        actorUid: null,
      }),
      readMatch(attempt) {
        if (attempt === 2 && failure === "the follow-up read fails")
          throw new GameBootstrapApiError("http-503", 503);
        return null;
      },
      ensureMatch() {
        if (failure === "creation fails")
          throw new GameplayApiError(
            "failed-precondition",
            "opponent-match-not-found",
          );
        return { match };
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    h.setResponse(
      response(snapshot({ revision: 2 }), {
        role: "guest",
        actorUid: "guest",
      }),
    );
    h.instance.connectToGame("login", "invite", true);
    await settle();
    assert.equal(h.events.ensuredMatches.length, 1);
    assert.equal(h.events.ui.at(-1), "load-failed");
    assert.equal(h.instance.activeContext, null);
    assert.ok(!h.events.ui.includes("join-request"));
  });
}

test("an unsuccessful join restores Join Game for a still-open slot and allows another attempt", async () => {
  const pending = response(snapshot({ guestId: null }), {
    actorUid: null,
    role: "watch",
  });
  const paired = response(snapshot({ revision: 2 }), {
    actorUid: "guest",
    role: "guest",
  });
  let joins = 0;
  const h = harness({
    initial: pending,
    read: () => (joins === 2 ? paired : pending),
    join: () => {
      if (++joins === 1) throw new Error("request-timeout");
      return {};
    },
  });
  await h.connect();
  await h.connect(true);
  assert.equal(joins, 1);
  assert.equal(
    h.events.ui.filter((event) => event === "join-button").length,
    2,
  );
  assert.ok(!h.events.ui.includes("watch"));
  assert.deepEqual(h.events.observed, []);
  await h.connect(true);
  assert.equal(joins, 2);
  assert.equal(h.instance.activeContext?.role, "guest");
  assert.equal(h.instance.activeContext?.canWrite, true);
  h.instance.detachFromMatchSession();
});

for (const stage of ["before", "after"]) {
  test(`a rate limit ${stage} a manual join defers clicks and recovers without submitting another join`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const initial = response(snapshot({ guestId: null }), {
      role: "watch",
      actorUid: null,
    });
    const paired = response(snapshot({ revision: 2 }), {
      role: "guest",
      actorUid: "guest",
    });
    const failure = new GameBootstrapApiError("http-429", 429, 60_000);
    const failedRead = stage === "before" ? 2 : 3;
    const { metadataChannel, emit } = createMetadataFeed();
    let joins = 0;
    const h = harness({
      initial,
      metadataChannel,
      read(attempt) {
        if (attempt === failedRead) throw failure;
        return joins ? paired : initial;
      },
      join() {
        joins++;
        return {};
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    const click = () => h.instance.connectToGame("login", "invite", true);
    const joinButtons = () =>
      h.events.ui.filter((event) => event === "join-button").length;
    click();
    await settle();
    assert.equal(loggedError(h.events.errors[0]), failure);
    assert.equal(h.events.ui.at(-1), "retrying");
    click();
    if (joins) emit(paired.snapshot);
    t.mock.timers.tick(59_999);
    await settle();
    assert.equal(h.events.reads.length, failedRead);
    assert.equal(joinButtons(), 1);
    assert.equal(joins, stage === "before" ? 0 : 1);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(h.events.bootstrapReads.length, failedRead + 1);
    assert.equal(joinButtons(), stage === "before" ? 2 : 1);
    if (stage === "before") {
      assert.equal(joins, 0);
      click();
      await settle();
    }
    assert.equal(joins, 1);
    assert.equal(h.instance.activeContext?.role, "guest");
    assert.equal(h.events.errors.length, 1);
  });

  test(`a failed read ${stage} joining leaves the original open invitation retryable`, async () => {
    const pending = response(snapshot({ guestId: null }), {
      role: "watch",
      actorUid: null,
    });
    const failure = new GameBootstrapApiError("http-503", 503);
    const h = harness({
      initial: pending,
      read: (attempt) => {
        if (attempt === (stage === "before" ? 2 : 3)) throw failure;
        return pending;
      },
      join: () => {
        throw new Error("request-timeout");
      },
    });
    await h.connect();
    const channel = h.channel();
    h.instance.connectToGame("login", "invite", true);
    await settle();
    assert.equal(loggedError(h.events.errors[0]), failure);
    assert.equal(h.channel(), channel);
    assert.equal(h.events.ui.at(-1), "join-button");
    assert.equal(
      h.events.ui.filter((value) => value === "join-button").length,
      2,
    );
    assert.equal(
      h.events.ui.filter((value) => value === "join-request").length,
      stage === "before" ? 0 : 1,
    );
    h.instance.detachFromMatchSession();
  });
}

for (const role of ["guest", "watch"]) {
  test(`a filled guest slot stays closed while a failed read recovers as ${role}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const initial = response(snapshot({ guestId: null }), {
      role: "watch",
      actorUid: null,
    });
    const joined = role === "guest";
    const paired = response(
      snapshot({ revision: 2 }),
      joined ? { role: "guest", actorUid: "guest" } : initial.viewer,
    );
    const h = harness({
      initial,
      metadataChannel: createMetadataFeed().metadataChannel,
      join: () => ({
        joined,
        guestId: "guest",
        matchId: joined ? "invite" : null,
      }),
      read(attempt) {
        if (attempt === 3) throw new GameBootstrapApiError("http-503", 503);
        return attempt < 3 ? initial : paired;
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    h.events.ui.length = 0;
    h.instance.connectToGame("login", "invite", true);
    await settle();
    assert.equal(h.events.ui.at(-1), "retrying");
    t.mock.timers.tick(INVITE_METADATA_REFRESH_MS);
    await settle();
    assert.equal(h.instance.activeContext?.role, role);
    assert.equal(h.events.bootstrapReads.length, 4);
    assert.ok(!h.events.ui.includes("join-button"));
    assert.equal(
      h.events.ui.filter((event) => event === "join-request").length,
      1,
    );
  });
}

test("a failed join becomes watch-only if someone else took the open slot", async () => {
  const pending = response(snapshot({ guestId: null }), {
    actorUid: null,
    role: "watch",
  });
  const h = harness({
    initial: pending,
    read: (attempt) =>
      attempt === 1
        ? pending
        : response(snapshot({ revision: 2 }), pending.viewer),
    join: () => {
      throw new Error("request-timeout");
    },
  });
  await h.connect(true);
  assert.ok(!h.events.ui.includes("join-button"));
  assert.ok(h.events.ui.includes("watch"));
  h.instance.detachFromMatchSession();
});

test("uncertain manual joining recovers the authoritative viewer and paired metadata", async () => {
  const pending = response(snapshot({ guestId: null }), {
    actorUid: null,
    role: "watch",
  });
  const paired = response(snapshot({ revision: 2 }), {
    actorUid: "guest",
    role: "guest",
  });
  const h = harness({
    initial: pending,
    read: (/** @type {number} */ attempt) => (attempt === 1 ? pending : paired),
    join: () => {
      throw new Error("request-timeout");
    },
  });
  await h.connect(true);
  assert.equal(required(h.instance.activeContext).role, "guest");
  assert.equal(required(h.instance.activeContext).actorUid, "guest");
  assert.equal(required(h.instance.activeContext).loginUid, "login");
  assert.equal(required(h.instance.activeContext).canWrite, true);
  assert.deepEqual(
    h.events.matchReads.map(({ playerId, matchId }) => ({ playerId, matchId })),
    [{ playerId: "guest", matchId: "invite" }],
  );
  h.instance.detachFromMatchSession();
});

test("pending hosts observe a guest arrival and retain their existing wager snapshot", async () => {
  const h = harness({ initial: response(snapshot({ guestId: null })) });
  await h.connect();
  const current = h.instance.activeContext;
  h.instance.live.reactions = {
    channel: { refresh: () => h.events.ui.push("reactions-woke") },
    stop() {},
  };
  required(h.channel()).emit(snapshot({ revision: 2 }));
  assert.strictEqual(h.instance.activeContext, current);
  assert.deepEqual(h.events.observed, [["guest", "invite"]]);
  assert.ok(h.events.ui.includes("reactions-woke"));
  h.instance.detachFromMatchSession();
});

test("pending watchers re-resolve their role when another player takes the guest slot", async () => {
  const h = harness({
    initial: response(snapshot({ guestId: null }), {
      actorUid: null,
      role: "watch",
    }),
  });
  await h.connect();
  /** @type {Parameters<FixtureConnection["connectToGame"]>[]} */
  const reconnects = [];
  h.instance.connectToGame = (...args) => reconnects.push(args);
  required(h.channel()).emit(snapshot({ revision: 2 }));
  assert.deepEqual(reconnects, [["login", "invite", false]]);
  assert.ok(h.events.ui.includes("join-button"));
  h.instance.detachFromMatchSession();
});

test("a same-revision guest viewer supersedes a delayed watch bootstrap only once", async () => {
  const initial = response(snapshot({ guestId: null }), {
    role: "watch",
    actorUid: null,
  });
  const paired = response(snapshot({ revision: 2 }), {
    role: "guest",
    actorUid: "guest",
  });
  const delayed = deferred();
  const h = harness({
    initial,
    async read(attempt) {
      if (attempt === 1) return initial;
      if (attempt === 2) {
        await delayed.promise;
        return response(paired.snapshot, initial.viewer);
      }
      return paired;
    },
  });
  await h.connect();
  const channel = required(h.channel());
  channel.emit(paired.snapshot);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 2);
  channel.emit(paired.snapshot, paired.viewer);
  channel.emit(paired.snapshot, { ...paired.viewer });
  await settle();
  delayed.resolve();
  await settle();
  assert.equal(h.instance.activeContext?.role, "guest");
  assert.equal(h.events.bootstrapReads.length, 3);
  assert.equal(h.events.ui.includes("watch"), false);
  h.instance.detachFromMatchSession();
});

test("HTTP viewer updates reconcile private operation IDs even when metadata revision is unchanged", async () => {
  const h = harness();
  await h.connect();
  h.operations.set("login", {
    operationId: "private-operation",
    resolvedInviteId: null,
    uid: "login",
    createdAtMs: 1,
    request: { emojiId: 1, aura: "none" },
  });
  required(h.channel()).emit(snapshot(), {
    role: "host",
    actorUid: "host",
    automatchOperationId: "private-operation",
  });
  await settle();
  assert.equal(h.operations.has("login"), false);
  assert.equal(
    "automatchOperationId" in required(h.instance.latestInvite),
    false,
  );
  h.instance.detachFromMatchSession();
});

test("a rematch approved during Retry-After preserves a spectator's pending guest access", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const initial = response(snapshot(), { role: "watch", actorUid: null });
  const guest = response(initial.snapshot, {
    role: "guest",
    actorUid: "guest",
  });
  const approved = snapshot({
    revision: 2,
    hostRematches: { state: "open", indices: [1] },
    guestRematches: { state: "open", indices: [1] },
  });
  const failure = new GameBootstrapApiError("http-429", 429, 60_000);
  const { metadataChannel, emit, wake } = createMetadataFeed();
  const h = harness({
    initial,
    metadataChannel,
    read(attempt) {
      if (attempt === 1) return initial;
      if (attempt === 2) return guest;
      if (attempt === 3) throw failure;
      return response(approved, guest.viewer);
    },
    onMetadata: (instance) =>
      instance.tryNavigateWatchOnlyToLatestApprovedMatch(),
  });
  t.after(() => h.instance.detachFromMatchSession());
  await h.connect();
  assert.equal(h.instance.activeContext?.role, "watch");
  wake();
  await settle();
  assert.equal(loggedError(h.events.errors[0]), failure);
  emit(approved);
  await settle();
  t.mock.timers.tick(59_999);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 2);
  assert.equal(h.instance.activeContext?.canWrite, false);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 3);
  assert.equal(h.instance.activeContext?.role, "guest");
  assert.equal(h.instance.activeContext?.actorUid, "guest");
  assert.equal(h.instance.activeContext?.matchId, "invite1");
  assert.equal(h.instance.activeContext?.canWrite, true);
});

test("both rematch sides update atomically and spectator navigation discards the old channel", async () => {
  const h = harness({
    initial: response(snapshot(), { actorUid: null, role: "watch" }),
    onMetadata: (instance) =>
      instance.tryNavigateWatchOnlyToLatestApprovedMatch(),
  });
  await h.connect();
  const old = h.channel();
  let staleRefreshes = 0;
  h.instance.maybeRefreshContextAfterRematchMetadata = () => staleRefreshes++;
  required(old).emit(
    snapshot({
      revision: 2,
      hostRematches: { state: "open", indices: [1] },
      guestRematches: { state: "open", indices: [1] },
    }),
  );
  assert.deepEqual(h.events.metadata, [
    [
      { state: "open", indices: [1] },
      { state: "open", indices: [1] },
    ],
  ]);
  assert.equal(required(h.instance.activeContext).matchId, "invite1");
  assert.equal(required(old).stops, 1);
  assert.equal(staleRefreshes, 0);
  required(old).emit(
    snapshot({
      revision: 3,
      hostRematches: { state: "open", indices: [1, 2] },
      guestRematches: { state: "open", indices: [1, 2] },
    }),
  );
  assert.equal(required(h.instance.activeContext).matchId, "invite1");
  assert.equal(h.events.metadata.length, 1);
  h.instance.detachFromMatchSession();
});

test("an unchanged first snapshot still reconciles rematch UI once for its new context", async () => {
  const value = snapshot({
    hostRematches: { state: "open", indices: [1] },
    guestRematches: { state: "open", indices: [1] },
  });
  const h = harness({ initial: response(value) });
  await h.connect();
  required(h.channel()).emit(value);
  required(h.channel()).emit(value);
  assert.deepEqual(h.events.metadata, [
    [
      { state: "open", indices: [1] },
      { state: "open", indices: [1] },
    ],
  ]);
  h.instance.detachFromMatchSession();
});

for (const role of /** @type {const} */ (["host", "guest"])) {
  test(`the ${role} cannot propose when earlier rematch indices disagree`, async () => {
    const value = snapshot({
      hostRematches: { state: "open", indices: [1, 3] },
      guestRematches: { state: "open", indices: [2, 3] },
    });
    const h = harness({ initial: response(value, { role, actorUid: role }) });
    await h.connect();
    assert.equal(required(h.instance.activeContext).matchId, "invite");
    assert.equal(
      h.instance.sendRematchProposal(() =>
        assert.fail("unexpected waiting UI"),
      ),
      false,
    );
    await settle();
    assert.deepEqual(h.events.errors, []);
    assert.ok(!h.events.ui.includes("proposal-request"));
    assert.equal(required(h.instance.activeContext).matchId, "invite");
    h.instance.detachFromMatchSession();
  });
}

test("a player can accept the opponent's pending proposal", async () => {
  const h = harness({
    initial: response(
      snapshot({ guestRematches: { state: "open", indices: [1] } }),
    ),
  });
  await h.connect();
  assert.equal(h.instance.sendRematchProposal(), true);
  await settle();
  assert.deepEqual(h.events.errors, []);
  assert.ok(h.events.ui.includes("proposal-request"));
  assert.equal(required(h.instance.activeContext).matchId, "invite1");
  h.instance.detachFromMatchSession();
});

test("a player with a pending proposal cannot propose again", async () => {
  const h = harness({
    initial: response(
      snapshot({ hostRematches: { state: "open", indices: [1] } }),
    ),
  });
  await h.connect();
  h.instance.sendRematchProposal();
  await settle();
  assert.deepEqual(h.events.errors, []);
  assert.ok(!h.events.ui.includes("proposal-request"));
  h.instance.detachFromMatchSession();
});

test("Play Again adopts a rematch approved while the previous move is flushing", async () => {
  const h = harness();
  await h.connect();
  const move = deferred();
  h.instance.flushPendingMoves = () => move.promise;
  assert.equal(h.instance.sendRematchProposal(), true);
  const approved = snapshot({
    revision: 2,
    hostRematches: { state: "open", indices: [1] },
    guestRematches: { state: "open", indices: [1] },
  });
  h.setResponse(response(approved));
  required(h.channel()).emit(approved);
  assert.equal(h.instance.activeContext?.matchId, "invite");
  move.resolve();
  await settle();
  assert.ok(!h.events.ui.includes("proposal-request"));
  assert.ok(!h.events.ui.includes("proposal-failed"));
  assert.equal(h.instance.activeContext?.matchId, "invite1");
  assert.deepEqual(h.events.errors, []);
  h.instance.detachFromMatchSession();
});

test("a pending local proposal defers context rotation and preserves a committed response against stale metadata", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").ProposeRematchResponse>} */
  const pending = deferred();
  const h = harness({ propose: () => pending.promise });
  await h.connect();
  const previous = h.instance.activeContext;
  h.instance.sendRematchProposal();
  await settle();
  assert.ok(h.events.ui.includes("proposal-request"));
  required(h.channel()).emit(
    snapshot({
      revision: 2,
      hostRematches: { state: "open", indices: [1] },
      guestRematches: { state: "open", indices: [1] },
    }),
  );
  assert.strictEqual(h.instance.activeContext, previous);
  required(pending.resolve)({
    ok: true,
    inviteId: "invite",
    actorUid: "host",
    matchId: "invite1",
    rematches: { state: "open", indices: [1] },
    match,
  });
  await settle();
  assert.equal(required(h.instance.activeContext).matchId, "invite1");
  required(h.channel()).emit(snapshot({ revision: 2 }));
  assert.deepEqual(required(h.instance.latestInvite).hostRematches, {
    state: "open",
    indices: [1],
  });
  assert.deepEqual(required(h.instance.latestInvite).guestRematches, {
    state: "open",
    indices: [1],
  });
  assert.ok(h.events.ui.includes("proposal-created"));
  h.instance.detachFromMatchSession();
});

test("End Match waits for an ordinary reconnect but can cancel a pending proposal before the opponent connects", async () => {
  const reconnecting = harness();
  await reconnecting.connect();
  assert.equal(
    clickEndMatch(reconnecting, { reconnecting: true, waiting: false }),
    false,
  );
  assert.equal(reconnecting.records.size, 0);
  reconnecting.instance.detachFromMatchSession();

  for (const historical of [false, true]) {
    const h = harness({
      initial: response(
        snapshot({ hostRematches: { state: "open", indices: [1] } }),
      ),
    });
    await h.connect();
    assert.equal(
      clickEndMatch(h, { reconnecting: true, waiting: true, historical }),
      true,
    );
    const delivery = h.instance.getRematchEndDelivery("login", "invite");
    assert.equal(delivery.pending?.matchId, "invite1");
    assert.equal(h.records.size, 1);
    assert.equal(h.events.bootstrapReads.length, 1);
    assert.equal(h.events.ui.includes("optimistic-ended"), false);
    assert.equal(h.instance.rematchSeriesEndIsIndicated(), false);
    await settle();
    assert.equal(delivery.pending, null);
    assert.equal(h.records.size, 0);
    assert.equal(h.instance.latestInvite?.hostRematches.state, "ended");
    assert.equal(h.instance.activeContext?.matchId, "invite");
    assert.equal(h.events.bootstrapReads.length, 2);
    assert.equal(h.events.bootstrapReads.at(-1)?.selection, "approved");
    h.instance.detachFromMatchSession();
  }
});

test("a queued cancellation cannot end a rematch approved before reload", async () => {
  const records = new Map();
  const initial = harness({
    records,
    initial: response(
      snapshot({ hostRematches: { state: "open", indices: [1] } }),
    ),
    end: (request) => {
      assert.equal(request.pendingMatchId, "invite1");
      throw new GameplayApiError("aborted", "invite-busy");
    },
  });
  await initial.connect();
  assert.equal(
    clickEndMatch(initial, { waiting: true, reconnecting: true }),
    true,
  );
  await settle();
  assert.equal(
    initial.instance.getRematchEndDelivery("login", "invite").pending
      ?.cancelPending,
    true,
  );
  assert.equal(loggedError(initial.events.errors[0]).message, "invite-busy");
  initial.pauseEnds();
  initial.instance.detachFromMatchSession();

  let sends = 0;
  const reloaded = harness({
    records,
    initial: response(
      snapshot({
        revision: 2,
        hostRematches: { state: "open", indices: [1] },
        guestRematches: { state: "open", indices: [1] },
      }),
    ),
    end: () => {
      sends++;
      throw new Error("unexpected series end");
    },
  });
  await reloaded.connect();
  await settle();
  assert.equal(sends, 0);
  assert.equal(records.size, 0);
  assert.equal(reloaded.instance.activeContext?.matchId, "invite1");
  assert.equal(reloaded.instance.rematchSeriesEndIsIndicated(), false);
  reloaded.instance.detachFromMatchSession();
});

test("approval retires a delayed cancellation before a later end of the completed game", async () => {
  const hostRematches = { state: /** @type {const} */ ("open"), indices: [1] };
  /** @type {Parameters<GameplayApi["endRematchViaApi"]>[0][]} */
  const sent = [];
  const h = harness({
    initial: response(snapshot({ hostRematches })),
    end: (request) => {
      sent.push(request);
      if (request.pendingMatchId)
        throw new GameplayApiError("aborted", "invite-busy");
      return {
        ok: true,
        inviteId: "invite",
        actorUid: "host",
        rematches: { state: "ended", indices: [1] },
      };
    },
  });
  await h.connect();
  assert.equal(clickEndMatch(h, { waiting: true, reconnecting: true }), true);
  await settle();
  assert.equal(h.records.size, 1);
  const approved = snapshot({
    revision: 2,
    hostRematches,
    guestRematches: hostRematches,
  });
  h.setResponse(response(approved));
  required(h.channel()).emit(approved);
  assert.equal(h.records.size, 0);
  assert.equal(h.events.bootstrapReads.length, 1);
  assert.equal(clickEndMatch(h), true);
  await settle();
  assert.deepEqual(
    sent.map((request) => request.pendingMatchId),
    ["invite1", undefined],
  );
  assert.notEqual(required(sent[0]).operationId, required(sent[1]).operationId);
  assert.equal(h.instance.latestInvite?.hostRematches.state, "ended");
  h.instance.detachFromMatchSession();
});

test("end intent is durable before optimistic Finished and survives busy rejection and reload", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").EndRematchResponse>} */
  const pending = deferred();
  const records = new Map();
  let originalRequest;
  const h = harness({
    records,
    end: (request) => {
      originalRequest = request;
      return pending.promise;
    },
  });
  await h.connect();
  assert.equal(clickEndMatch(h), true);
  assert.ok(h.events.ui.includes("optimistic-ended"));
  assert.deepEqual(required(h.instance.latestInvite).hostRematches, {
    state: "open",
    indices: [],
  });
  assert.equal(h.instance.rematchSeriesEndIsIndicated(), true);
  assert.equal(records.size, 1);
  h.instance.sendRematchProposal();
  await settle();
  assert.ok(!h.events.ui.includes("proposal-request"));
  required(pending.reject)(
    Object.assign(new Error("invite-busy"), { code: "aborted" }),
  );
  await settle();
  assert.equal(records.size, 1);
  assert.equal(h.instance.rematchSeriesEndIsIndicated(), true);
  required(h.channel()).emit(snapshot({ revision: 2 }));
  assert.equal(records.size, 1);
  h.pauseEnds();
  h.instance.detachFromMatchSession();

  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").EndRematchResponse>} */
  const resumed = deferred();
  let resumedRequest;
  const reloaded = harness({
    records,
    end: (request) => {
      resumedRequest = request;
      return resumed.promise;
    },
  });
  await reloaded.connect();
  assert.ok(reloaded.events.ui.includes("ended"));
  assert.equal(reloaded.instance.rematchSeriesEndIsIndicated(), true);
  await settle();
  assert.deepEqual(resumedRequest, originalRequest);
  required(resumed.resolve)({
    ok: true,
    inviteId: "invite",
    actorUid: "host",
    rematches: { state: "ended", indices: [] },
  });
  await settle();
  assert.equal(records.size, 0);
  assert.deepEqual(required(reloaded.instance.latestInvite).hostRematches, {
    state: "ended",
    indices: [],
  });
  reloaded.instance.detachFromMatchSession();
});

test("an end still finishes optimistically and saves when browser storage is full", async () => {
  const records = new Map();
  records.set = () => {
    throw new Error("storage-full");
  };
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").EndRematchResponse>} */
  const pending = deferred();
  /** @type {{ value?: Parameters<GameplayApi["endRematchViaApi"]>[0] }} */
  const request = {};
  const h = harness({
    records,
    end: (value) => {
      request.value = value;
      return pending.promise;
    },
  });
  await h.connect();
  assert.equal(clickEndMatch(h), true);
  assert.ok(h.events.ui.includes("optimistic-ended"));
  assert.equal(h.instance.rematchSeriesEndIsIndicated(), true);
  await settle();
  assert.equal(required(request.value).inviteId, "invite");
  required(pending.resolve)({
    ok: true,
    inviteId: "invite",
    actorUid: "host",
    rematches: { state: "ended", indices: [] },
  });
  await settle();
  assert.deepEqual(required(h.instance.latestInvite).hostRematches, {
    state: "ended",
    indices: [],
  });
  assert.equal(
    h.instance.getRematchEndDelivery("login", "invite").pending,
    null,
  );
  assert.equal(records.size, 0);
  h.instance.detachFromMatchSession();
});

test("a late failure cannot undo authoritative end confirmation or restore its journal", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").EndRematchResponse>} */
  const pending = deferred();
  const h = harness({ end: () => pending.promise });
  await h.connect();
  assert.equal(clickEndMatch(h), true);
  await settle();
  required(h.channel()).emit(
    snapshot({ revision: 2, guestRematches: { state: "ended", indices: [] } }),
  );
  assert.equal(h.records.size, 0);
  required(pending.reject)(new Error("network-error"));
  await settle();
  assert.equal(h.records.size, 0);
  assert.deepEqual(required(h.instance.latestInvite).guestRematches, {
    state: "ended",
    indices: [],
  });
  h.instance.detachFromMatchSession();
});

test("a successful end updates the current context after same-invite reconnect", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").EndRematchResponse>} */
  const pending = deferred();
  const h = harness({ end: () => pending.promise });
  await h.connect();
  clickEndMatch(h);
  await settle();
  const originalChannel = h.channel();
  await h.connect();
  required(pending.resolve)({
    ok: true,
    inviteId: "invite",
    actorUid: "host",
    rematches: { state: "ended", indices: [] },
  });
  await settle();
  assert.deepEqual(required(h.instance.latestInvite).hostRematches, {
    state: "ended",
    indices: [],
  });
  assert.equal(h.records.size, 0);
  assert.equal(required(originalChannel).refreshes, 0);
  assert.ok(required(h.channel()).refreshes >= 1);
  h.instance.detachFromMatchSession();
});

test("accepted end survives navigation without finishing the replacement invite", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").EndRematchResponse>} */
  const pending = deferred();
  const h = harness({ end: () => pending.promise });
  await h.connect();
  clickEndMatch(h);
  await settle();
  h.setResponse(response(snapshot({ inviteId: "other" })));
  h.instance.connectToGame("login", "other", false);
  await settle();
  required(pending.resolve)({
    ok: true,
    inviteId: "invite",
    actorUid: "host",
    rematches: { state: "ended", indices: [] },
  });
  await settle();
  assert.deepEqual(required(h.instance.latestInvite).hostRematches, {
    state: "open",
    indices: [],
  });
  assert.equal(h.records.size, 0);
  assert.equal(required(h.channel()).refreshes, 0);
  h.instance.detachFromMatchSession();
});

test("auth replacement retains the original pending end without changing the new account's invite", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").EndRematchResponse>} */
  const pending = deferred();
  const h = harness({ end: () => pending.promise });
  await h.connect();
  clickEndMatch(h);
  await settle();
  h.instance.auth.currentUser = sessionUser({ uid: "replacement" });
  required(pending.resolve)({
    ok: true,
    inviteId: "invite",
    actorUid: "host",
    rematches: { state: "ended", indices: [] },
  });
  await settle();
  assert.deepEqual(required(h.instance.latestInvite).hostRematches, {
    state: "open",
    indices: [],
  });
  assert.equal(h.instance.rematchSeriesEndIsIndicated(), false);
  assert.equal(h.records.size, 1);
  h.pauseEnds();
  h.instance.detachFromMatchSession();
});

for (const rejected of [false, true]) {
  test(`a late ${rejected ? "failed" : "successful"} rematch proposal cannot reopen an optimistically ended series`, async () => {
    /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").ProposeRematchResponse>} */
    const proposal = deferred();
    /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").EndRematchResponse>} */
    const ending = deferred();
    const h = harness({
      propose: () => proposal.promise,
      end: () => ending.promise,
    });
    await h.connect();
    const context = h.instance.activeContext;
    h.instance.sendRematchProposal();
    await settle();
    assert.ok(h.events.ui.includes("proposal-request"));
    assert.equal(clickEndMatch(h), true);
    await settle();
    if (rejected) required(proposal.reject)(new Error("proposal-unavailable"));
    else
      required(proposal.resolve)({
        ok: true,
        inviteId: "invite",
        actorUid: "host",
        matchId: "invite1",
        rematches: { state: "open", indices: [1] },
        match,
      });
    await settle();
    assert.equal(h.instance.activeContext, context);
    assert.equal(h.events.ui.includes("proposal-created"), false);
    assert.equal(h.events.ui.includes("proposal-failed"), false);
    assert.equal(h.instance.rematchSeriesEndIsIndicated(), true);
    required(ending.resolve)({
      ok: true,
      inviteId: "invite",
      actorUid: "host",
      rematches: rejected
        ? { state: "ended", indices: [] }
        : { state: "ended", indices: [1] },
    });
    await settle();
    assert.equal(h.records.size, 0);
    h.instance.detachFromMatchSession();
  });
}

test("reload keeps the pending rematch until cancellation is confirmed", async () => {
  const record = {
    loginUid: "login",
    inviteId: "invite",
    actorUid: "host",
    matchId: "invite1",
    operationId: "00000000-0000-4000-8000-000000000123",
  };
  const records = new Map([
    [
      rematchEndDeliveryStorageKey(record),
      JSON.stringify({ version: 1, record }),
    ],
  ]);
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").EndRematchResponse>} */
  const ending = deferred();
  const h = harness({
    records,
    initial: response(
      snapshot({ hostRematches: { state: "open", indices: [1] } }),
    ),
    end: () => ending.promise,
  });
  await h.connect();
  assert.equal(required(h.instance.activeContext).matchId, "invite1");
  assert.equal(h.events.ui.includes("ended"), false);
  assert.ok(h.events.ui.includes("pending-rematch"));
  assert.ok(h.events.matchReads.some((value) => value.matchId === "invite1"));
  required(ending.resolve)({
    ok: true,
    inviteId: "invite",
    actorUid: "host",
    rematches: { state: "ended", indices: [1] },
  });
  await settle();
  assert.equal(records.size, 0);
  assert.equal(required(h.instance.activeContext).matchId, "invite");
  assert.ok(h.events.ui.includes("ended"));
  h.instance.detachFromMatchSession();
});

for (const resume of ["retry", "reload"]) {
  test(`a legacy cancellation stays conditional on ${resume} after approval and immediate surrender`, async () => {
    const record = {
      loginUid: "login",
      inviteId: "invite",
      actorUid: "host",
      matchId: "invite1",
      operationId: crypto.randomUUID(),
    };
    const key = rematchEndDeliveryStorageKey(record);
    const records = new Map([[key, JSON.stringify({ version: 1, record })]]);
    /** @type {Parameters<GameplayApi["endRematchViaApi"]>[0][]} */
    const sends = [];
    let approved = false;
    const createClient = () =>
      harness({
        records,
        read: () =>
          response(
            snapshot({
              revision: approved ? 2 : 1,
              hostRematches: { state: "open", indices: [1] },
              guestRematches: { state: "open", indices: approved ? [1] : [] },
            }),
          ),
        readMatch: () =>
          approved ? { ...match, status: "surrendered" } : match,
        end: (request) => {
          sends.push(request);
          throw new GameplayApiError("aborted", "invite-busy");
        },
      });
    const initial = createClient();
    initial.instance.refreshRematchEndDeliveries();
    await settle();
    initial.pauseEnds();
    assert.deepEqual(sends, [
      {
        inviteId: record.inviteId,
        operationId: record.operationId,
        pendingMatchId: record.matchId,
      },
    ]);
    assert.equal(loggedError(initial.events.errors[0]).message, "invite-busy");
    const cancellation = { ...record, cancelPending: true };
    assert.deepEqual(
      initial.instance.getRematchEndDelivery("login", "invite").pending,
      cancellation,
    );
    assert.deepEqual(
      JSON.parse(required(records.get(key))).record,
      cancellation,
    );

    approved = true;
    const resumed = resume === "reload" ? createClient() : initial;
    resumed.instance.refreshRematchEndDeliveries();
    await settle();
    resumed.pauseEnds();
    assert.equal(sends.length, 1);
    assert.equal(records.size, 0);
    assert.equal(
      resumed.instance.getRematchEndDelivery("login", "invite").pending,
      null,
    );
  });
}

for (const outcome of ["playing", "completed", "superseded"]) {
  test(`a legacy end blocks proposals while verifying the previous rematch (${outcome})`, async () => {
    const record = {
      loginUid: "login",
      inviteId: "invite",
      actorUid: "host",
      matchId: "invite1",
      operationId: crypto.randomUUID(),
    };
    const records = new Map([
      [
        rematchEndDeliveryStorageKey(record),
        JSON.stringify({ version: 1, record }),
      ],
    ]);
    /** @type {Parameters<GameplayApi["endRematchViaApi"]>[0][]} */
    const sends = [];
    const verification = deferred();
    let reads = 0;
    const h = harness({
      records,
      initial: response(
        snapshot({
          hostRematches: { state: "open", indices: [1] },
          guestRematches: { state: "open", indices: [1] },
        }),
      ),
      readMatch: async (_, { matchId }) => {
        if (matchId !== record.matchId) return match;
        if (++reads === 2) await verification.promise;
        return outcome === "playing"
          ? match
          : { ...match, status: "surrendered" };
      },
      end: (request) => {
        sends.push(request);
        return {
          ok: true,
          inviteId: record.inviteId,
          actorUid: record.actorUid,
          rematches: { state: "ended", indices: [1] },
        };
      },
    });
    await h.connect();
    assert.equal(reads, 2);
    assert.equal(
      h.instance.sendRematchProposal(() =>
        assert.fail("unexpected waiting UI"),
      ),
      false,
    );
    assert.ok(!h.events.ui.includes("proposal-request"));
    if (outcome === "superseded") {
      const next = snapshot({
        revision: 2,
        hostRematches: { state: "open", indices: [1, 2] },
        guestRematches: { state: "open", indices: [1, 2] },
      });
      h.setResponse(response(next));
      required(h.channel()).emit(next);
      await settle();
      assert.equal(h.instance.activeContext?.matchId, "invite2");
    }
    verification.resolve();
    await settle();
    assert.deepEqual(
      sends,
      outcome === "completed"
        ? [{ inviteId: record.inviteId, operationId: record.operationId }]
        : [],
    );
    assert.equal(records.size, 0);
    assert.equal(
      h.instance.rematchSeriesEndIsIndicated(),
      outcome === "completed",
    );
    assert.deepEqual(h.events.errors, []);
    h.instance.detachFromMatchSession();
  });
}

test("an authenticated wake resumes a stored end even without reopening that invite", async () => {
  const record = {
    loginUid: "login",
    inviteId: "invite",
    actorUid: "host",
    matchId: "invite",
    operationId: "00000000-0000-4000-8000-000000000124",
  };
  const records = new Map([
    [
      rematchEndDeliveryStorageKey(record),
      JSON.stringify({ version: 1, record }),
    ],
  ]);
  /** @type {{ value?: Parameters<GameplayApi["endRematchViaApi"]>[0] }} */
  const request = {};
  const h = harness({
    records,
    end: (value) => {
      request.value = value;
      return {
        ok: true,
        inviteId: "invite",
        actorUid: "host",
        rematches: { state: "ended", indices: [] },
      };
    },
  });
  h.instance.refreshRematchEndDeliveries();
  await settle();
  assert.equal(required(request.value).operationId, record.operationId);
  assert.equal(records.size, 0);
  assert.equal(h.events.ui.includes("ended"), false);
});

test("saved end metadata cannot discard the original move barrier after reload on another route", async () => {
  const record = {
    loginUid: "login",
    inviteId: "invite",
    actorUid: "host",
    matchId: "invite1",
    operationId: "00000000-0000-4000-8000-000000000125",
  };
  const records = new Map([
    [
      rematchEndDeliveryStorageKey(record),
      JSON.stringify({ version: 1, record }),
    ],
  ]);
  const barrier = deferred();
  let endRequests = 0;
  const h = harness({
    records,
    initial: response(
      snapshot({ hostRematches: { state: "ended", indices: [1] } }),
    ),
    end: () => {
      endRequests++;
      return {
        ok: true,
        inviteId: "invite",
        actorUid: "host",
        rematches: { state: "ended", indices: [] },
      };
    },
  });
  /** @type {FixtureMoveDelivery} */
  const moves = {
    scope: {
      loginUid: "login",
      inviteId: "invite",
      matchId: "invite1",
      playerId: "host",
    },
    confirmationVersion: 0,
    reconcile: (state) => state,
    resume() {},
    suspend() {},
    pause() {},
    hasPendingMoves: true,
    flush: () => barrier.promise,
  };
  h.instance.getMoveDelivery = (scope) => {
    assert.equal(scope.matchId, "invite1");
    h.instance.moveDeliveries.set(moveDeliveryStorageKey(scope), moves);
    return moves;
  };
  h.instance.refreshRematchEndDeliveries();
  await settle();
  h.instance.reconcileRematchEnd(
    "login",
    snapshot({ hostRematches: { state: "ended", indices: [1] } }),
  );
  assert.equal(records.size, 1);
  moves.hasPendingMoves = false;
  required(barrier.resolve)();
  await settle();
  assert.equal(records.size, 0);
  assert.equal(endRequests, 0);
});

test("auth initialization and replacement preserve pending automatch operations", () => {
  const h = harness();
  h.instance.auth.currentUser = null;
  h.instance.currentUid = null;
  h.operations.set("login", {
    operationId: "00000000-0000-4000-8000-000000000001",
    resolvedInviteId: "auto_pending",
    uid: "login",
    createdAtMs: 1,
    request: { emojiId: 1, aura: "none" },
  });
  const expected = structuredClone(h.operations);
  const unsubscribe = h.instance.subscribeToAuthChanges(() => {});
  for (const user of [null, { uid: "login" }, { uid: "replacement" }, null]) {
    h.authChange(user);
    assert.deepEqual(h.operations, expected);
  }
  unsubscribe();
});

test("auth replacement tears down host and spectator metadata resources before callbacks", async () => {
  for (const viewer of /** @type {Partial<Viewer>[]} */ ([
    { role: "host", actorUid: "host" },
    { role: "watch", actorUid: null },
  ])) {
    const h = harness({ initial: response(snapshot(), viewer) });
    await h.connect();
    const channel = h.channel();
    const wagerChannel = h.wagerChannel();
    const before = h.instance.latestInvite;
    const unsubscribe = h.instance.subscribeToAuthChanges(() => {
      assert.equal(required(channel).signal.aborted, true);
      assert.equal(required(wagerChannel).signal.aborted, true);
    });
    h.authChange({ uid: "replacement" });
    assert.equal(required(channel).stops, 1);
    assert.equal(required(wagerChannel).stops, 1);
    assert.equal(h.instance.live.observers.size, 0);
    assert.equal(h.counters.get("connectionObservers"), 0);
    required(channel).emit(
      snapshot({ revision: 2, hostRematches: { state: "open", indices: [1] } }),
    );
    assert.strictEqual(h.instance.latestInvite, before);
    unsubscribe();
    h.instance.detachFromMatchSession();
  }
});

const wagerSnapshot = (
  /** @type {number} */ revision,
  wagers = {},
  inviteId = "invite",
) => ({
  inviteId,
  revision,
  wagers,
});
const proposalState = (/** @type {number} */ count) =>
  wagerRecord({
    proposals: { host: { material: "dust", count, createdAt: 1 } },
    proposedBy: { host: true },
  });

test("empty Worker wager bootstrap clears the displayed match without any legacy wager read", async () => {
  const h = harness({ wagers: {} });
  await h.connect();
  assert.deepEqual(probeWager(h.instance.wagerClient).wagers, {});
  assert.deepEqual(h.events.wagerStates.at(-1), {
    matchId: "invite",
    state: null,
  });
  assert.deepEqual(
    h.events.wagerReads.map((read) => read.inviteId),
    ["invite"],
  );
  h.instance.detachFromMatchSession();
  assert.equal(required(h.wagerChannel()).signal.aborted, true);
  assert.equal(h.counters.get("connectionObservers"), 0);
});

test("detaching during wager bootstrap aborts the read and drops its late response", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/invite-wagers").ReadInviteWagersResponse>} */
  const pending = deferred();
  const h = harness({ readWagers: () => pending.promise });
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.equal(h.events.wagerReads.length, 1);
  h.instance.detachFromMatchSession();
  assert.equal(required(required(h.events.wagerReads[0]).signal).aborted, true);
  required(pending.resolve)({ ok: true, snapshot: wagerSnapshot(2) });
  await settle();
  assert.equal(h.instance.activeContext, null);
  assert.equal(h.events.wagerChannels.length, 1);
});

test("account replacement during wager bootstrap never publishes the old account snapshot", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/invite-wagers").ReadInviteWagersResponse>} */
  const pending = deferred();
  const h = harness({ readWagers: () => pending.promise });
  const unsubscribe = h.instance.subscribeToAuthChanges(() => {});
  h.instance.connectToGame("login", "invite", false);
  await settle();
  h.authChange({ uid: "replacement" });
  assert.equal(required(required(h.events.wagerReads[0]).signal).aborted, true);
  required(pending.resolve)({ ok: true, snapshot: wagerSnapshot(2) });
  await settle();
  assert.equal(probeWager(h.instance.wagerClient).inviteWagersSnapshot, null);
  assert.equal(h.instance.isCurrentAuthUser("login"), false);
  assert.equal(h.events.wagerChannels.length, 1);
  assert.ok(h.events.wagerStates.every(({ state }) => state === null));
  unsubscribe();
});

test("invite-wide wager snapshots update historical selection and empty snapshots clear it", async () => {
  const h = harness({
    wagers: { invite: proposalState(1), invite1: proposalState(2) },
  });
  await h.connect();
  h.instance.setWagerViewMatchId("invite1");
  assert.equal(
    required(
      required(required(required(h.events.wagerStates.at(-1)).state).proposals)
        .host,
    ).count,
    2,
  );
  required(h.wagerChannel()).emit(
    wagerSnapshot(2, { invite: proposalState(3), invite1: proposalState(4) }),
  );
  assert.equal(required(h.instance.activeContext).matchId, "invite");
  assert.deepEqual(h.events.wagerStates.at(-1), {
    matchId: "invite1",
    state: proposalState(4),
  });
  assert.equal(h.events.frozenRefreshes, 2);
  required(h.wagerChannel()).emit(wagerSnapshot(3));
  assert.deepEqual(h.events.wagerStates.at(-1), {
    matchId: "invite1",
    state: null,
  });
  assert.deepEqual(probeWager(h.instance.wagerClient).wagers, {});
  h.instance.detachFromMatchSession();
});

test("internal-only revisions refresh frozen balances while duplicate and older snapshots do not", async () => {
  const wagers = { invite: proposalState(1) };
  const h = harness({ wagers });
  await h.connect();
  required(h.wagerChannel()).emit(wagerSnapshot(2, wagers));
  required(h.wagerChannel()).emit(wagerSnapshot(2, wagers));
  required(h.wagerChannel()).emit(wagerSnapshot(1), "http");
  assert.equal(h.events.frozenRefreshes, 2);
  assert.deepEqual(probeWager(h.instance.wagerClient).wagers, wagers);
  assert.equal(
    required(probeWager(h.instance.wagerClient).inviteWagersSnapshot).revision,
    2,
  );
  h.instance.detachFromMatchSession();
});

test("a stale HTTP response cannot replace a newer socket snapshot", async () => {
  const h = harness();
  await h.connect();
  required(h.wagerChannel()).emit(
    wagerSnapshot(4, { invite: proposalState(4) }),
  );
  required(h.wagerChannel()).emit(
    wagerSnapshot(3, { invite: proposalState(3) }),
    "http",
  );
  assert.equal(
    required(probeWager(h.instance.wagerClient).inviteWagersSnapshot).revision,
    4,
  );
  assert.deepEqual(
    required(probeWager(h.instance.wagerClient).wagers).invite,
    proposalState(4),
  );
  h.instance.detachFromMatchSession();
});

test("mutation generations protect optimistic state and reconcile only a fresh authoritative HTTP snapshot", async () => {
  const h = harness({ wagers: { invite: proposalState(1) } });
  await h.connect();
  const channel = h.wagerChannel();
  const beforeMutation = required(
    required(channel).dependencies.captureGeneration,
  )();
  const finish = probeWager(h.instance.wagerClient).beginWagerSnapshotMutation(
    required(h.instance.activeContext),
  );
  probeWager(h.instance.wagerClient).setLocalWagerState(proposalState(9));
  assert.deepEqual(
    required(probeWager(h.instance.wagerClient).inviteWagersSnapshot).wagers
      .invite,
    proposalState(1),
  );
  required(channel).emit(wagerSnapshot(2, { invite: proposalState(2) }));
  assert.deepEqual(
    required(probeWager(h.instance.wagerClient).wagers).invite,
    proposalState(9),
  );
  finish();
  assert.equal(required(channel).refreshes, 1);
  required(channel).emit(
    wagerSnapshot(2, { invite: proposalState(2) }),
    "http",
    beforeMutation,
  );
  required(channel).emit(wagerSnapshot(3, { invite: proposalState(3) }));
  required(channel).emit(
    wagerSnapshot(2, { invite: proposalState(2) }),
    "http",
  );
  assert.deepEqual(
    required(probeWager(h.instance.wagerClient).wagers).invite,
    proposalState(9),
  );
  assert.equal(
    required(required(channel).dependencies.needsHttpRefresh).call(
      required(channel).dependencies,
    ),
    true,
  );
  required(channel).emit(
    wagerSnapshot(3, { invite: proposalState(3) }),
    "http",
  );
  assert.deepEqual(
    required(probeWager(h.instance.wagerClient).wagers).invite,
    proposalState(3),
  );
  assert.equal(
    required(required(channel).dependencies.needsHttpRefresh).call(
      required(channel).dependencies,
    ),
    false,
  );
  h.instance.detachFromMatchSession();
});

test("successful and failed mutations both reconcile optimistic changes at the same canonical revision", async () => {
  for (const fails of [false, true]) {
    const h = harness({ wagers: {} });
    await h.connect();
    /** @type {PromiseWithResolvers<{ ok: boolean; }>} */
    const pending = deferred();
    const channel = h.wagerChannel();
    const mutation = probeWager(h.instance.wagerClient).runWagerMutation(
      async () => {
        probeWager(h.instance.wagerClient).setLocalWagerState(proposalState(9));
        return pending.promise;
      },
      false,
    );
    const completion = fails
      ? assert.rejects(mutation, /mutation-failed/)
      : mutation;
    await settle();
    assert.equal(
      probeWager(h.instance.wagerClient).pendingWagerMutations.size,
      1,
    );
    if (fails) required(pending.reject)(new Error("mutation-failed"));
    else required(pending.resolve)({ ok: true });
    await completion;
    assert.equal(
      probeWager(h.instance.wagerClient).pendingWagerMutations.size,
      0,
    );
    assert.equal(required(channel).refreshes, 1);
    required(channel).emit(wagerSnapshot(1), "http");
    assert.deepEqual(probeWager(h.instance.wagerClient).wagers, {});
    assert.equal(required(h.events.wagerStates.at(-1)).state, null);
    h.instance.detachFromMatchSession();
  }
});

test("overlapping mutations hold snapshots until every mutation finishes", async () => {
  const h = harness({ wagers: {} });
  await h.connect();
  const first = probeWager(h.instance.wagerClient).beginWagerSnapshotMutation(
    required(h.instance.activeContext),
  );
  const second = probeWager(h.instance.wagerClient).beginWagerSnapshotMutation(
    required(h.instance.activeContext),
  );
  probeWager(h.instance.wagerClient).setLocalWagerState(proposalState(9));
  first();
  required(h.wagerChannel()).emit(wagerSnapshot(2), "http");
  assert.deepEqual(
    required(probeWager(h.instance.wagerClient).wagers).invite,
    proposalState(9),
  );
  second();
  required(h.wagerChannel()).emit(wagerSnapshot(2), "http");
  assert.deepEqual(probeWager(h.instance.wagerClient).wagers, {});
  h.instance.detachFromMatchSession();
});

test("rematch contexts retain historical wagers and refresh the new channel when an old settlement finishes", async () => {
  const h = harness({
    wagers: { invite: proposalState(1), invite1: proposalState(2) },
  });
  await h.connect();
  const oldChannel = h.wagerChannel();
  const finish = probeWager(h.instance.wagerClient).beginWagerSnapshotMutation(
    required(h.instance.activeContext),
  );
  h.instance.sendRematchProposal();
  await settle();
  assert.equal(required(oldChannel).stops, 1);
  assert.equal(required(h.instance.activeContext).matchId, "invite1");
  assert.deepEqual(h.events.wagerStates.at(-1), {
    matchId: "invite1",
    state: proposalState(2),
  });
  required(oldChannel).emit(wagerSnapshot(8));
  assert.equal(
    required(probeWager(h.instance.wagerClient).inviteWagersSnapshot).revision,
    1,
  );
  finish();
  assert.equal(required(h.wagerChannel()).refreshes, 1);
  required(h.wagerChannel()).emit(
    wagerSnapshot(2, { invite: proposalState(3), invite1: proposalState(2) }),
    "http",
  );
  h.instance.setWagerViewMatchId("invite");
  assert.deepEqual(
    required(h.events.wagerStates.at(-1)).state,
    proposalState(3),
  );
  h.instance.detachFromMatchSession();
  assert.equal(h.counters.get("connectionObservers"), 0);
});

test("a stale in-flight match snapshot cannot undo a confirmed surrender", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").GameSessionMatch | null>} */
  const pendingRead = deferred();
  const h = harness({
    readMatch: (/** @type {number} */ attempt) =>
      attempt === 1 ? { ...match } : pendingRead.promise,
  });
  await h.connect();
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.equal(h.events.matchReads.length, 2);
  assert.equal(h.instance.surrender(), true);
  await settle();
  assert.equal(h.events.surrenders.length, 1);
  Reflect.apply(pendingRead.resolve, undefined, [{ ...match, status: "" }]);
  await settle();
  assert.deepEqual(h.events.errors, []);
  assert.equal(required(h.instance.myMatch).status, "surrendered");
  assert.equal(
    required(h.events.recoveredMatches.at(-1)).status,
    "surrendered",
  );
  h.instance.detachFromMatchSession();
});

test("confirmed surrender hydration is restricted to its original login and match", async () => {
  for (const overrides of [
    { loginUid: "other" },
    { inviteId: "other" },
    { matchId: "invite1" },
    { playerId: "guest" },
  ]) {
    const h = harness();
    h.instance.confirmedSurrenders.add(
      moveDeliveryStorageKey({
        loginUid: "login",
        inviteId: "invite",
        matchId: "invite",
        playerId: "host",
        ...overrides,
      }),
    );
    await h.connect();
    assert.equal(required(h.instance.myMatch).status, "active");
    assert.equal(required(h.events.recoveredMatches.at(-1)).status, "active");
    h.instance.detachFromMatchSession();
  }
});

test("reconnect keeps the latest wager snapshot received while metadata bootstrap is pending", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/invite-metadata").ReadInviteMetadataResponse>} */
  const pending = deferred();
  const h = harness({
    read: (/** @type {number} */ attempt) =>
      attempt === 1 ? response() : pending.promise,
  });
  await h.connect();
  h.instance.connectToGame("login", "invite", false);
  required(h.wagerChannel()).emit(
    wagerSnapshot(3, { invite: proposalState(3) }),
  );
  required(pending.resolve)(response());
  await settle();
  assert.deepEqual(h.events.errors, []);
  assert.equal(
    required(probeWager(h.instance.wagerClient).inviteWagersSnapshot).revision,
    3,
  );
  assert.deepEqual(
    required(probeWager(h.instance.wagerClient).wagers).invite,
    proposalState(3),
  );
  assert.equal(h.events.wagerReads.length, 2);
  h.instance.detachFromMatchSession();
});

test("same-invite reconnect preserves pending wager mutations and reconciles after completion", async () => {
  for (const fails of [false, true]) {
    const h = harness({ wagers: {} });
    await h.connect();
    /** @type {PromiseWithResolvers<{ ok: boolean; }>} */
    const pending = deferred();
    const mutation = probeWager(h.instance.wagerClient).runWagerMutation(
      async () => {
        probeWager(h.instance.wagerClient).setLocalWagerState(proposalState(9));
        return pending.promise;
      },
      false,
    );
    await settle();
    const oldContext = h.instance.activeContext;
    const oldChannel = h.wagerChannel();
    h.instance.connectToGame("login", "invite", false);
    await settle();
    assert.deepEqual(h.events.errors, []);
    assert.notEqual(
      required(h.instance.activeContext).sessionEpoch,
      required(oldContext).sessionEpoch,
    );
    assert.equal(required(oldChannel).stops, 1);
    assert.equal(
      probeWager(h.instance.wagerClient).pendingWagerMutations.size,
      1,
    );
    const channel = h.wagerChannel();
    const beforeCompletion = required(
      required(channel).dependencies.captureGeneration,
    )();
    required(channel).emit(wagerSnapshot(1), "http");
    assert.deepEqual(
      required(probeWager(h.instance.wagerClient).wagers).invite,
      proposalState(9),
    );
    if (fails) required(pending.reject)(new Error("mutation-failed"));
    else required(pending.resolve)({ ok: true });
    await mutation;
    assert.equal(
      probeWager(h.instance.wagerClient).pendingWagerMutations.size,
      0,
    );
    assert.equal(required(oldChannel).refreshes, 0);
    assert.equal(required(channel).refreshes, 1);
    assert.ok(
      required(required(channel).dependencies.captureGeneration).call(
        required(channel).dependencies,
      ) > beforeCompletion,
    );
    required(channel).emit(wagerSnapshot(1), "http", beforeCompletion);
    assert.deepEqual(
      required(probeWager(h.instance.wagerClient).wagers).invite,
      proposalState(9),
    );
    assert.equal(
      required(required(channel).dependencies.needsHttpRefresh).call(
        required(channel).dependencies,
      ),
      true,
    );
    required(channel).emit(wagerSnapshot(1), "http");
    assert.deepEqual(probeWager(h.instance.wagerClient).wagers, {});
    assert.equal(
      required(required(channel).dependencies.needsHttpRefresh).call(
        required(channel).dependencies,
      ),
      false,
    );
    h.instance.detachFromMatchSession();
    assert.equal(h.counters.get("connectionObservers"), 0);
  }
});

test("an account switch invalidates old wager tickets even if that account reconnects again", async () => {
  const h = harness({ wagers: {} });
  await h.connect();
  h.instance.subscribeToAuthChanges(() => {});
  /** @type {PromiseWithResolvers<{ ok: boolean; }>} */
  const pending = deferred();
  const mutation = probeWager(h.instance.wagerClient).runWagerMutation(
    async () => pending.promise,
    false,
  );
  await settle();
  assert.equal(
    probeWager(h.instance.wagerClient).pendingWagerMutations.size,
    1,
  );
  h.authChange({ uid: "replacement" });
  assert.equal(
    probeWager(h.instance.wagerClient).pendingWagerMutations.size,
    0,
  );
  h.authChange({ uid: "login" });
  h.instance.connectToGame("login", "invite", false);
  await settle();
  const channel = h.wagerChannel();
  required(pending.resolve)({ ok: true });
  await mutation;
  assert.equal(required(channel).refreshes, 0);
  h.instance.detachFromMatchSession();
});

test("stale settlement restoration cannot modify another invite even with a matching match ID", async () => {
  const h = harness();
  await h.connect();
  const optimistic = {
    resolved: {
      winnerId: "host",
      loserId: "guest",
      material: /** @type {const} */ ("dust"),
      count: 3,
      total: 6,
      resolvedAt: 1,
      optimistic: true,
    },
  };
  probeWager(h.instance.wagerClient).setLocalWagerState(optimistic);
  probeWager(h.instance.wagerClient).restoreOptimisticWagerResolution(
    "invite",
    proposalState(1),
    () => false,
    () => false,
  );
  assert.deepEqual(
    required(probeWager(h.instance.wagerClient).wagers).invite,
    optimistic,
  );
  probeWager(h.instance.wagerClient).restoreOptimisticWagerResolution(
    "invite",
    proposalState(1),
    () => false,
    () => true,
  );
  assert.deepEqual(
    required(probeWager(h.instance.wagerClient).wagers).invite,
    proposalState(1),
  );
  h.instance.detachFromMatchSession();
});

test("detaching invalidates pending mutation completion and stale channel callbacks without observer leaks", async () => {
  const h = harness();
  await h.connect();
  const finish = probeWager(h.instance.wagerClient).beginWagerSnapshotMutation(
    required(h.instance.activeContext),
  );
  const channel = h.wagerChannel();
  h.instance.detachFromMatchSession();
  finish();
  required(channel).emit(wagerSnapshot(9));
  assert.equal(h.instance.latestInvite, null);
  assert.equal(required(channel).refreshes, 0);
  assert.equal(required(channel).stops, 1);
  assert.equal(
    probeWager(h.instance.wagerClient).pendingWagerMutations.size,
    0,
  );
  assert.equal(h.counters.get("connectionObservers"), 0);
  assert.equal(h.instance.live.observers.size, 0);
});

test("a replacement account reconnecting to the same invite bootstraps its own canonical wager snapshot", async () => {
  const h = harness({ wagers: {} });
  await h.connect();
  const finish = probeWager(h.instance.wagerClient).beginWagerSnapshotMutation(
    required(h.instance.activeContext),
  );
  probeWager(h.instance.wagerClient).setLocalWagerState(proposalState(9));
  h.instance.auth.currentUser = sessionUser({ uid: "replacement" });
  h.instance.connectToGame("replacement", "invite", false);
  await settle();
  assert.deepEqual(h.events.errors, []);
  assert.equal(required(h.instance.activeContext).loginUid, "replacement");
  assert.equal(h.events.wagerReads.length, 2);
  assert.deepEqual(probeWager(h.instance.wagerClient).wagers, {});
  finish();
  assert.equal(required(h.wagerChannel()).refreshes, 0);
  h.instance.detachFromMatchSession();
});
