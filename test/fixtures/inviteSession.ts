import assert from "node:assert/strict";
import type {
  InviteMetadataSnapshot as Metadata,
  InviteMetadataViewer as Viewer,
  ReadInviteMetadataResponse as MetadataResponse,
} from "@mons/shared/invite-metadata";
import type { GameSessionMatch as MatchRecord } from "@mons/shared/game-sessions";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import type {
  InviteWagersSnapshot as WagerSnapshot,
  PublicMatchWagerState,
} from "@mons/shared/invite-wagers";
import {
  computeAvailableMaterials,
  applyMaterialDeltas,
} from "@mons/shared/mining";
import { selectInviteMatch } from "@mons/shared/rematches";
import type { ConnectionServices } from "../../src/connection/browserConnectionServices.ts";
import type { MatchWagerState } from "../../src/connection/connectionModels.ts";
import type { SessionUser } from "../../src/session/sessionAuth.ts";
import type { PendingAutomatchOperation } from "../../src/utils/storage.ts";
import type { WagerClientDependencies } from "../../src/connection/wagerClient.ts";
import { MoveDelivery } from "../../src/connection/moveDelivery.ts";
import { readPendingRematchEnd } from "../../src/connection/rematchEndDelivery.ts";
import {
  canonicalMatch,
  canonicalProfile,
  required,
} from "./canonicalData.mjs";
import {
  createTestConnectionHarness,
  createTestSessionAuth,
  type TestConnectionServices,
} from "./connection.mjs";

type Connection = ReturnType<typeof createTestConnectionHarness>["instance"];
type WagerApi = WagerClientDependencies["api"];
type WagerChannelOptions = Parameters<
  NonNullable<WagerClientDependencies["createWagerChannel"]>
>[0];
type MetadataChannelOptions = ConstructorParameters<
  ConnectionServices["InviteMetadataChannel"]
>[0];
type MaybeAsync<T> = T | Promise<T>;
type ApiHandler<
  T extends (...args: never[]) => Promise<unknown>,
  Result = Awaited<ReturnType<T>>,
> = (...args: Parameters<T>) => MaybeAsync<Result>;
type Override<T extends (...args: never[]) => Promise<unknown>> = ApiHandler<
  T,
  Partial<Awaited<ReturnType<T>>>
>;
type SnapshotRead = ConnectionServices["readMatchSnapshotViaApi"];
type BootstrapMatch = (original: MatchSyncSnapshot) => MatchSyncSnapshot;
type HarnessOptions = {
  sessionAuth?: ReturnType<typeof createTestSessionAuth>;
  navigation?: Pick<
    ConnectionServices,
    "getCurrentRouteState" | "readInviteRoleViaApi" | "transition"
  >;
  submitMove?: ConnectionServices["submitMoveViaApi"];
  getProfileByLoginIdViaApi?: ConnectionServices["getProfileByLoginIdViaApi"];
  materialStore?: WagerClientDependencies["materialStore"];
  initial?: MetadataResponse;
  loginUid?: string;
  wagers?: WagerSnapshot["wagers"];
  read?: (
    attempt: number,
    signal: AbortSignal | undefined,
    inviteId: string,
  ) => MaybeAsync<MetadataResponse>;
  join?: Override<ConnectionServices["joinInviteViaApi"]>;
  propose?: ApiHandler<ConnectionServices["proposeRematchViaApi"]>;
  end?: ApiHandler<ConnectionServices["endRematchViaApi"]>;
  onMetadata?: (instance: Connection) => void;
  onRecover?: (instance: Connection) => void;
  readWagers?: (
    attempt: number,
    signal: AbortSignal | undefined,
  ) => MaybeAsync<Awaited<ReturnType<WagerApi["readInviteWagersViaApi"]>>>;
  readMatch?: (
    attempt: number,
    ...args: Parameters<SnapshotRead>
  ) => MaybeAsync<MatchRecord | null>;
  takeBootstrap?: ConnectionServices["takeInitialGameBootstrap"];
  ensureMatch?: Override<ConnectionServices["ensureMatchViaApi"]>;
  surrender?: Override<ConnectionServices["surrenderMatchViaApi"]>;
  records?: Map<string, string>;
  metadataChannel?: ConnectionServices["InviteMetadataChannel"];
  createInvite?: Promise<void>;
  bootstrapMatchId?: (attempt: number, matchId: string) => string;
  sendWager?: WagerApi["sendWagerProposalViaApi"];
  createFrozenPoller?: WagerClientDependencies["createFrozenPoller"];
};

export const sessionUser = (
  value: Pick<SessionUser, "uid"> & Partial<Omit<SessionUser, "uid">>,
): SessionUser => ({
  sessionId: "fixture-session",
  generation: "fixture-generation",
  getIdToken: async () => "token",
  ...value,
});

export const wagerRecord = (
  patch: Partial<PublicMatchWagerState> = {},
): PublicMatchWagerState => ({
  schemaVersion: 1,
  state: "proposed",
  proposals: {},
  proposedBy: {},
  agreed: null,
  resolved: null,
  blocked: null,
  ...patch,
});

export const snapshot = (overrides: Partial<Metadata> = {}): Metadata => ({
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
export const response = (
  value = snapshot(),
  viewer: Partial<Viewer> = {},
): MetadataResponse => ({
  ok: true,
  snapshot: value,
  viewer: {
    role: "host",
    actorUid: "host",
    automatchOperationId: null,
    ...viewer,
  },
});
export const match = canonicalMatch({
  version: 1,
  color: "white",
  emojiId: 1,
  gameVariant: "Classic",
});
export const settle = () =>
  new Promise<void>((resolve) => setImmediate(resolve));

const emptyMaterials = { dust: 0, slime: 0, gum: 0, metal: 0, ice: 0 };
const noop = () => {};
const unexpected = async () => assert.fail("Unexpected API call");

class TestChannel {
  readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  stops = 0;
  refreshes = 0;
  stop() {
    this.stops++;
    this.controller.abort();
  }
  requestRefresh() {
    this.refreshes++;
  }
}

export function harness({
  initial = response(),
  metadataChannel,
  loginUid = "login",
  sessionAuth = createTestSessionAuth(sessionUser({ uid: loginUid })),
  navigation,
  wagers = { invite: wagerRecord() },
  submitMove = unexpected,
  getProfileByLoginIdViaApi = async (uid) => canonicalProfile({ id: uid }),
  materialStore,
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
  records = new Map<string, string>(),
  createInvite,
  bootstrapMatchId = (_, id) => id,
  sendWager = unexpected,
  createFrozenPoller,
}: HarnessOptions = {}) {
  class InviteMetadataChannel extends TestChannel {
    readonly dependencies: MetadataChannelOptions;
    retryDelayMs = 0;
    scheduledRefreshes: number[] = [];
    constructor(dependencies: MetadataChannelOptions) {
      super();
      this.dependencies = dependencies;
      events.channels.push(this);
    }
    scheduleRefresh(retryAfterMs = 0) {
      this.retryDelayMs = retryAfterMs;
      this.scheduledRefreshes.push(retryAfterMs);
    }
    emit(value: Metadata, viewer?: Viewer) {
      this.dependencies.onSnapshot(value, viewer);
    }
  }
  class InviteWagersChannel extends TestChannel {
    readonly dependencies: WagerChannelOptions;
    constructor(dependencies: WagerChannelOptions) {
      super();
      this.dependencies = dependencies;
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
    emit(
      value: WagerSnapshot,
      source: "socket" | "http" = "socket",
      generation = required(this.dependencies.captureGeneration)(),
    ) {
      this.dependencies.onSnapshot(value, {
        source,
        requestGeneration: generation,
      });
    }
    needsRefresh() {
      return required(this.dependencies.needsHttpRefresh)();
    }
  }
  class MatchSyncChannel extends TestChannel {
    scheduledRefreshes = 0;
    readonly options: ConstructorParameters<
      ConnectionServices["MatchSyncChannel"]
    >[0];
    constructor(options: MatchSyncChannel["options"]) {
      super();
      this.options = options;
      events.matches.push(this);
      this.recordPlayers();
    }
    recordPlayers() {
      for (const uid of this.options.requiredPlayerIds())
        events.observed.push([uid, this.options.matchId]);
    }
    acceptRecovery(snapshot: MatchSyncSnapshot) {
      this.options.onSnapshot(snapshot);
      if (this.options.needsBoardRepair?.()) this.scheduleRefresh();
    }
    scheduleRefresh() {
      this.scheduledRefreshes++;
    }
    refresh() {
      this.recordPlayers();
    }
  }
  class InviteReactionChannel extends TestChannel {
    readonly options: ConstructorParameters<
      ConnectionServices["InviteReactionChannel"]
    >[0];
    usingSharedSocket = true;
    constructor(options: InviteReactionChannel["options"]) {
      super();
      this.options = options;
      events.reactions.push(this);
    }
    refresh() {
      events.ui.push("reactions-woke");
    }
  }
  class RecordedDelivery extends MoveDelivery {
    suspensions = 0;
    resumes = 0;
    constructor(...args: ConstructorParameters<typeof MoveDelivery>) {
      super(...args);
      events.deliveries.push(this);
    }
    override suspend() {
      this.suspensions++;
      super.suspend();
    }
    override resume() {
      this.resumes++;
      super.resume();
    }
  }
  type Read = { inviteId: string; signal: AbortSignal | undefined };
  type Observations = {
    reads: Read[];
    matchReads: (Parameters<SnapshotRead>[0] &
      NonNullable<Parameters<SnapshotRead>[1]>)[];
    bootstrapReads: ({
      inviteId: string;
      loginUid: string | undefined;
    } & NonNullable<
      Parameters<ConnectionServices["readGameBootstrapViaApi"]>[2]
    >)[];
    ensuredMatches: Parameters<ConnectionServices["ensureMatchViaApi"]>[0][];
    recoveredMatches: MatchRecord[];
    surrenders: Parameters<ConnectionServices["surrenderMatchViaApi"]>[0][];
    home: Parameters<ConnectionServices["transitionToHome"]>[0][];
    ui: string[];
    observed: [string, string][];
    waiting: boolean[];
    channels: InviteMetadataChannel[];
    metadata: ReturnType<Connection["getRematchSeriesDescriptor"]>[];
    errors: (unknown[] | string)[];
    wagerReads: Read[];
    wagerChannels: InviteWagersChannel[];
    wagerStates: { matchId: string | null; state: MatchWagerState | null }[];
    frozenRefreshes: number;
    matches: MatchSyncChannel[];
    reactions: InviteReactionChannel[];
    deliveries: RecordedDelivery[];
    updates: string[];
  };
  const events: Observations = {
    reads: [],
    matchReads: [],
    bootstrapReads: [],
    ensuredMatches: [],
    recoveredMatches: [],
    surrenders: [],
    home: [],
    ui: [],
    observed: [],
    waiting: [],
    channels: [],
    metadata: [],
    errors: [],
    wagerReads: [],
    wagerChannels: [],
    wagerStates: [],
    frozenRefreshes: 0,
    matches: [],
    reactions: [],
    deliveries: [],
    updates: [],
  };
  const counters = new Map<string, number>();
  const operations = new Map<string, PendingAutomatchOperation>();
  let currentResponse = initial;
  let bootstrapMatch: BootstrapMatch = (original) => original;
  let publishedWagerState: MatchWagerState | null = null;
  let frozen = { ...emptyMaterials };
  const windowEvents = new EventTarget();
  const navigator = { onLine: true, clipboard: { writeText: async () => {} } };
  let storageBlock: "blocked" | "missing" | undefined;
  const sessionStorage: Storage = {
    clear: () => records.clear(),
    getItem: (key) => records.get(key) ?? null,
    setItem: (key, value) => records.set(key, value),
    removeItem: (key) => records.delete(key),
    key: (index) => [...records.keys()][index] ?? null,
    get length() {
      return records.size;
    },
  };
  const readMetadata: ConnectionServices["readInviteMetadataViaApi"] = async (
    inviteId,
    _provider,
    options,
  ) => {
    events.reads.push({ inviteId, signal: options?.signal });
    return read
      ? read(events.reads.length, options?.signal, inviteId)
      : currentResponse;
  };
  const readSnapshot: SnapshotRead = async (input, options = {}) => {
    const attempt = events.matchReads.push({ ...input, ...options });
    return {
      ok: true,
      ...input,
      match: readMatch ? await readMatch(attempt, input, options) : match,
    };
  };
  const dependencies: TestConnectionServices = {
    sessionAuth,
    navigator,
    window: {
      location: { origin: "https://fixture.test" },
      get sessionStorage() {
        if (storageBlock === "blocked") throw new Error("storage-unavailable");
        return storageBlock === "missing" ? undefined : sessionStorage;
      },
      addEventListener: (type, callback) =>
        windowEvents.addEventListener(type, callback),
      removeEventListener: (type, callback) =>
        windowEvents.removeEventListener(type, callback),
    },
    document: {
      visibilityState: "visible",
      addEventListener: noop,
      removeEventListener: noop,
    },
    generateNewInviteId: () => initial.snapshot.inviteId,
    transition: async () => {},
    ...navigation,
    createInviteViaApi: async ({ inviteId }) => {
      await createInvite;
      return { ok: true, inviteId, matchId: inviteId, hostId: loginUid };
    },
    getProfileByLoginIdViaApi,
    didGetPlayerProfile: noop,
    didRecoverInviteReactions: () => events.ui.push("reaction-recovery"),
    setupPlayerId: noop,
    peekInitialIdentity: () => null,
    wasInitialIdentityConsumed: () => false,
    MoveDelivery: RecordedDelivery,
    InviteReactionChannel,
    MatchSyncChannel,
    didReceiveMatchUpdates: ({ snapshot, replay }) => {
      events.updates.push(snapshot.matchId);
      return !!(
        snapshot.hostMatch &&
        snapshot.guestMatch &&
        ((replay?.kind === "repair" && replay.game.gameModel.winner) ||
          snapshot.hostMatch.status === "surrendered" ||
          snapshot.guestMatch.status === "surrendered" ||
          snapshot.hostMatch.timer.state === "finished" ||
          snapshot.guestMatch.timer.state === "finished")
      );
    },
    submitMoveViaApi: submitMove,
    takeInitialGameBootstrap: takeBootstrap,
    storage: {
      getPendingAutomatchOperation: (uid) => operations.get(uid) ?? null,
      setPendingAutomatchOperation: (uid, value) => {
        if (value) operations.set(uid, value);
        else operations.delete(uid);
      },
      getPlayerEmojiAura: () => "none",
      getProfileId: () => "profile",
    },
    InviteMetadataChannel: metadataChannel ?? InviteMetadataChannel,
    readInviteMetadataViaApi: readMetadata,
    readGameBootstrapViaApi: async (inviteId, provider, options) => {
      const selectMatch = bootstrapMatch;
      const attempt = events.bootstrapReads.push({
        inviteId,
        loginUid: sessionAuth.currentUser?.uid,
        ...options,
      });
      const metadata = await readMetadata(inviteId, provider, options);
      required(required(provider).assertCurrentUser)();
      const selected = selectInviteMatch(
        inviteId,
        metadata.snapshot,
        metadata.viewer.actorUid,
        {
          preferApproved: required(options).selection === "approved",
        },
      );
      let actorMatch: MatchRecord | null = match;
      if (metadata.viewer.actorUid) {
        const input = {
          playerId: metadata.viewer.actorUid,
          matchId: selected.matchId,
        };
        actorMatch = (await readSnapshot(input, options)).match;
      }
      return {
        ok: true,
        schemaVersion: 1,
        metadata: metadata.snapshot,
        viewer: metadata.viewer,
        hasPendingProposal: selected.hasPendingProposal,
        match: selectMatch({
          inviteId,
          matchId: bootstrapMatchId(attempt, selected.matchId),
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
        }),
      };
    },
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
    endRematchViaApi: async (...args) =>
      end
        ? end(...args)
        : {
            ok: true,
            inviteId: "invite",
            actorUid: "host",
            rematches: { state: "ended", indices: [] },
          },
    surrenderMatchViaApi: async (request, provider) => {
      required(required(provider).assertCurrentUser)();
      events.surrenders.push(request);
      return {
        ok: true,
        inviteId: request.inviteId,
        matchId: request.matchId,
        actorUid: initial.viewer.actorUid ?? "host",
        ...(surrender ? await surrender(request, provider) : {}),
      };
    },
    readMatchSnapshotViaApi: readSnapshot,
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
    transitionToHome: async (options) => {
      events.home.push(options);
      instance.detachFromMatchSession();
    },
    setGameLoadStatus: (status) => {
      events.ui.push(status === "unavailable" ? "load-failed" : status);
    },
    didReceiveInitialWagers: () => events.ui.push("wagers-known"),
    setInviteJoinable: (joinable) =>
      events.ui.push(joinable ? "join-button" : "join-hidden"),
    enterWatchOnlyMode: () => events.ui.push("watch"),
    didRecoverMyMatch: (value) => {
      events.ui.push("recover");
      events.recoveredMatches.push({ ...value });
      onRecover?.(instance);
    },
    didDiscoverExistingRematchProposalWaitingForResponse: () =>
      events.ui.push("pending-rematch"),
    didFindYourOwnInviteThatNobodyJoined: (isAutomatch) => {
      events.waiting.push(isAutomatch);
      events.ui.push("waiting");
    },
    didUpdateRematchSeriesMetadata: () => {
      events.metadata.push(instance.getRematchSeriesDescriptor());
      onMetadata?.(instance);
    },
    didReceiveRematchesSeriesEndIndicator: () => events.ui.push("ended"),
    didJustCreateRematchProposalSuccessfully: () =>
      events.ui.push("proposal-created"),
    failedToCreateRematchProposal: () => events.ui.push("proposal-failed"),
    incrementLifecycleCounter: (key) => {
      counters.set(key, (counters.get(key) ?? 0) + 1);
    },
    decrementLifecycleCounter: (key, count = 1) => {
      counters.set(key, (counters.get(key) ?? 0) - count);
    },
    console: {
      log: noop,
      warn: noop,
      error: (...args) => events.errors.push(args),
    },
    rocksMiningService: {
      getRevision: () => 0,
      getInventoryRevision: () => 0,
      hasUnpairedTotal: () => false,
      getPendingMine: () => undefined,
      getSnapshot: () => ({
        materials: { ...emptyMaterials, dust: 20 },
        lastRockDate: null,
      }),
      setFromServer: () => true,
    },
    wager: {
      wagerStore: {
        setCurrentWagerMatch: () => {
          publishedWagerState = null;
        },
        getWagerState: () => publishedWagerState,
        setWagerState: publishWager,
        syncCurrentWagerMatchState: publishWager,
      },
      materialStore: materialStore ?? {
        onInventoryOpen: () => noop,
        computeAvailableMaterials,
        getFrozenMaterials: () => frozen,
        getFrozenMaterialsStatus: () => "ready",
        setFrozenMaterials: (value) => {
          frozen = { ...emptyMaterials, ...value };
        },
        setFrozenMaterialsStatus: noop,
        applyFrozenMaterialsDelta: (delta) =>
          (frozen = applyMaterialDeltas(frozen, delta)),
      },
      createWagerChannel: (options) => new InviteWagersChannel(options),
      createFrozenPoller:
        createFrozenPoller ??
        (() => ({
          stop: noop,
          refresh: () => {
            events.frozenRefreshes++;
          },
          runMutation: async (action) => action(),
        })),
      api: {
        readInviteWagersViaApi: async (inviteId, _provider, options) => {
          events.wagerReads.push({ inviteId, signal: options?.signal });
          return readWagers
            ? readWagers(events.wagerReads.length, options?.signal)
            : { ok: true, snapshot: { inviteId, revision: 1, wagers } };
        },
        sendWagerProposalViaApi: sendWager,
        readWagerFrozenViaApi: unexpected,
        cancelWagerProposalViaApi: unexpected,
        acceptWagerProposalViaApi: unexpected,
        declineWagerProposalViaApi: unexpected,
      },
    },
  };
  function publishWager(matchId: string | null, state: MatchWagerState | null) {
    publishedWagerState = state;
    events.wagerStates.push({ matchId, state });
  }
  const connection = createTestConnectionHarness(dependencies);
  const { instance } = connection;
  instance.listenForReconnects();
  const wake = () => windowEvents.dispatchEvent(new Event("online"));
  return {
    ...connection,
    storage: sessionStorage,
    setOnline(online: boolean) {
      navigator.onLine = online;
    },
    blockStorage(mode: "blocked" | "missing" = "blocked") {
      const previous = storageBlock;
      storageBlock = mode;
      return () => {
        storageBlock = previous;
      };
    },
    sessionAuth,
    records,
    wake,
    pauseEnds() {
      const current = sessionAuth.currentUser;
      sessionAuth.currentUser = null;
      wake();
      sessionAuth.currentUser = current;
    },
    pendingEnd: () =>
      readPendingRematchEnd(
        { loginUid, inviteId: initial.snapshot.inviteId },
        sessionStorage,
      ),
    events,
    counters,
    operations,
    setResponse: (value: MetadataResponse) => {
      currentResponse = value;
    },
    setBootstrapMatch(value: MatchSyncSnapshot | BootstrapMatch) {
      bootstrapMatch = typeof value === "function" ? value : () => value;
    },
    async connect(autojoin = false) {
      const previous = events.errors.length;
      instance.connectToGame(loginUid, initial.snapshot.inviteId, autojoin);
      await settle();
      assert.deepEqual(events.errors.slice(previous), []);
    },
    async startInvite() {
      const created = await new Promise<boolean>((resolve) =>
        instance.didClickInviteButton(resolve),
      );
      assert.equal(created, true);
      assert.equal(
        instance.hasPendingInviteCreationFor(initial.snapshot.inviteId),
        true,
      );
    },
    channel: () => events.channels.at(-1),
    wagerChannel: () => events.wagerChannels.at(-1),
    wager: () => publishedWagerState,
    context: () => instance.getActiveContextSnapshot(),
    currentMatch() {
      const active = instance.getActiveContextSnapshot();
      if (!active) return null;
      const pair = instance.getCachedHistoricalMatchPair(active.matchId);
      return active.role === "host" ? pair?.hostMatch : pair?.guestMatch;
    },
    authChange: (user: Parameters<typeof sessionUser>[0] | null) => {
      sessionAuth.emit(user === null ? null : sessionUser(user));
    },
  };
}
