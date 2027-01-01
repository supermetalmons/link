import assert from "node:assert/strict";
import type {
  BrowserContext,
  Page,
  Request,
  Route,
  WebSocketRoute,
} from "playwright";
import { ROUND_SYNC_HEADER } from "@mons/shared/data-contract";
import type { MatchSyncUpdate } from "@mons/shared/match-sync";
import type { RoundSnapshot } from "@mons/shared/round-sync";
import type { ReadGameBootstrapResponse } from "@mons/shared/game-bootstrap";
import {
  isSocketMoveCommand,
  MAX_MATCH_SCORE_BATCH,
  type GameSessionMatch,
  type HistoricalMatchPair,
  type MoveCommand,
  type ReadMatchScoresResponse,
  type SocketMoveReply,
} from "@mons/shared/game-sessions";
import type { InviteMetadataViewer } from "@mons/shared/invite-metadata";
import type { MatchPresentation } from "@mons/shared/match-presentation";
import { rematchSeriesEnded, selectInviteMatch } from "@mons/shared/rematches";
import { fixtureSessionId, sessionTokenResponse } from "./browserSession.ts";
import {
  bootstrap,
  defaultInviteId,
  deferred,
  guestId,
  hostId,
  jsonRecord,
  match,
  metadata,
  present,
  record,
  viewer,
  withinDeadline,
  type LoadingRequest,
  type MatchSnapshot,
  type Metadata,
  type WagersSnapshot,
} from "./gameData.ts";

export type GameRoomOptions = {
  inviteId?: string;
  inlineAutomatchBootstrap?: boolean;
  holdMatchSnapshots?: boolean;
  apiDelayMs?: number;
  holdBootstrap?: boolean;
  holdExtras?: boolean;
  spectator?: boolean;
  paired?: boolean;
  pendingRematch?: boolean;
  healthyCoreSockets?: boolean;
  stallLive?: boolean;
  sessionBootstrapResult?: unknown;
  holdSessionBootstrap?: boolean;
  initialViewer?: InviteMetadataViewer;
  initialSessionUid?: string;
  initialSessionStatus?: number;
  initialSessionGame?: unknown;
  initialMetadata?: Partial<Metadata>;
  initialMatch?: Partial<MatchSnapshot>;
  orderedRound?: (pair: MatchSnapshot) => RoundSnapshot | undefined;
  presentationFor?: (
    matchId: string,
    actorUid: string,
  ) => Pick<MatchPresentation, "emojiId" | "aura" | "revision"> | null;
  approvedMatch?: MatchSnapshot;
  conflictingHostMatch?: GameSessionMatch;
  onMove?: (command: MoveCommand) => void | SocketMoveReply["result"];
  historicalPairs?: HistoricalMatchPair[];
  readScores?: () =>
    | ReadMatchScoresResponse["scores"]
    | Promise<ReadMatchScoresResponse["scores"]>;
  initialWagers?: WagersSnapshot["wagers"] | null;
};

type Rematch = {
  hostMatch?: GameSessionMatch;
  guestMatch?: MatchSnapshot["guestMatch"];
  approved?: boolean;
  notify?: boolean;
};

type ApiReply = { status?: number; body: Record<string, unknown> };

export function createGameRoom({
  inviteId = defaultInviteId,
  inlineAutomatchBootstrap = true,
  holdMatchSnapshots = false,
  apiDelayMs = 0,
  holdBootstrap = false,
  holdExtras = true,
  spectator = false,
  paired = true,
  pendingRematch = false,
  healthyCoreSockets = false,
  stallLive = false,
  sessionBootstrapResult = "success",
  holdSessionBootstrap = false,
  initialViewer = viewer,
  initialSessionUid = spectator
    ? "s".repeat(28)
    : (initialViewer.actorUid ?? hostId),
  initialSessionStatus = 200,
  initialSessionGame,
  initialMetadata,
  initialMatch,
  orderedRound,
  presentationFor = () => ({ emojiId: 1, aura: "none", revision: 0 }),
  approvedMatch,
  conflictingHostMatch,
  onMove,
  historicalPairs = [],
  readScores = () => [],
  initialWagers = null,
}: GameRoomOptions = {}) {
  const currentMetadata: Metadata = {
    ...metadata,
    inviteId,
    guestId: paired ? guestId : null,
    hostRematches: pendingRematch
      ? { state: "open", indices: [1] }
      : { state: "open", indices: [] },
    automatchStateHint: inviteId.startsWith("auto_")
      ? paired
        ? "matched"
        : "pending"
      : null,
    ...initialMetadata,
  };
  const currentViewer: InviteMetadataViewer = spectator
    ? { role: "watch", actorUid: null, automatchOperationId: null }
    : { ...initialViewer };
  const currentMatch: MatchSnapshot = {
    ...match,
    inviteId,
    matchId: pendingRematch ? `${inviteId}1` : inviteId,
    guestPlayerId: paired ? guestId : null,
    guestMatch: paired && !pendingRematch ? match.guestMatch : null,
    ...initialMatch,
  };
  const wireMatch = () =>
    currentMatch.hostMatch &&
    currentMatch.guestMatch &&
    currentMatch.guestPlayerId
      ? (orderedRound?.(currentMatch) ?? currentMatch)
      : currentMatch;
  const currentWagers: WagersSnapshot = {
    inviteId,
    revision: 1,
    wagers: initialWagers ?? {},
  };
  let wagersAvailable = initialWagers !== null;
  const historyByMatchId = new Map(
    historicalPairs.map((pair) => [pair.matchId, pair]),
  );

  const bootstrapGate = deferred();
  const matchSnapshotGate = deferred();
  const liveRequested = deferred();
  const approvedSocketReady = deferred();
  let nextMatchReady = deferred();
  const waitingForGuest = new Map<WebSocketRoute, () => void>();
  const invitePath = `/invites/${encodeURIComponent(inviteId)}`;
  const matchPath = () =>
    `${invitePath}/matches/${encodeURIComponent(currentMatch.matchId)}`;
  const channels = {
    metadata: {
      path: `${invitePath}/metadata/socket`,
      snapshot: currentMetadata,
      ready: deferred(),
    },
    matches: {
      get path() {
        return `${matchPath()}/socket`;
      },
      get snapshot() {
        return wireMatch();
      },
      ready: deferred(),
    },
    wagers: {
      path: `${invitePath}/wagers/socket`,
      snapshot: currentWagers,
      ready: deferred(),
    },
  };
  type Channel = keyof typeof channels;
  const channelNames = Object.keys(channels) as Channel[];
  const awaitingLegacyClose = new Set(channelNames);
  const legacyClosed = deferred();
  const subscribers = new Map<
    WebSocketRoute,
    { channel: Channel | "live"; matchId: string }
  >();
  const sessionBootstrapGate = holdSessionBootstrap
    ? deferred()
    : bootstrapGate;
  const extrasGate = deferred();
  const bootstrapRequested = deferred();
  const wagersRequested = deferred();
  const profilesRequested = deferred();
  const requests: LoadingRequest[] = [];
  const sockets: string[] = [];
  const moveAttempts: MoveCommand[] = [];
  const sessions = new Set<string>();
  const sessionUids = new Map<string, string>();
  let closed = false;
  if (!holdBootstrap) bootstrapGate.resolve();
  if (!holdMatchSnapshots) matchSnapshotGate.resolve();
  if (!holdExtras) extrasGate.resolve();

  function dispose() {
    closed = true;
    subscribers.clear();
    for (const resume of waitingForGuest.values()) resume();
    waitingForGuest.clear();
    bootstrapGate.resolve();
    matchSnapshotGate.resolve();
    sessionBootstrapGate.resolve();
    extrasGate.resolve();
  }

  function installSockets(context: Pick<BrowserContext, "routeWebSocket">) {
    return context.routeWebSocket(/wss:\/\/api\.mons\.link\/.*/, handleSocket);
  }

  function channelSnapshot(channel: Channel) {
    const snapshot = channels[channel].snapshot;
    return {
      schemaVersion: "schemaVersion" in snapshot ? 3 : 1,
      type: "snapshot",
      snapshot,
    };
  }

  function sendSnapshot(
    socket: WebSocketRoute,
    channel: Channel,
    live: boolean,
    update?: MatchSyncUpdate,
  ) {
    const message = update ?? channelSnapshot(channel);
    socket.send(JSON.stringify(live ? { channel, message } : message));
  }

  function publish(channel: Channel, update?: MatchSyncUpdate) {
    for (const [socket, subscription] of subscribers) {
      const live = subscription.channel === "live";
      if (!live && subscription.channel !== channel) continue;
      if (
        channel === "matches" &&
        subscription.matchId !== currentMatch.matchId
      )
        continue;
      sendSnapshot(socket, channel, live, update);
    }
  }

  async function handleSocket(socket: WebSocketRoute) {
    sockets.push(socket.url());
    if (closed || !healthyCoreSockets) return;
    const pathname = new URL(socket.url()).pathname;
    const { matchId } = currentMatch;
    const { actorUid } = currentViewer;
    const live = pathname === `${matchPath()}/live`;
    const channel = live
      ? "live"
      : channelNames.find((name) => pathname === channels[name].path);
    if (!channel) return;
    let socketClosed = false;
    socket.onClose((code = 1000, reason = "") => {
      if (socketClosed) return;
      socketClosed = true;
      void socket.close({ code, reason });
      waitingForGuest.get(socket)?.();
      waitingForGuest.delete(socket);
      if (!subscribers.delete(socket) || channel === "live") return;
      awaitingLegacyClose.delete(channel);
      if (
        !awaitingLegacyClose.size &&
        [...subscribers.values()].every((peer) => peer.channel === "live")
      )
        legacyClosed.resolve();
    });
    if (live) {
      liveRequested.resolve();
      if (stallLive) return;
      if (!currentMatch.guestPlayerId) {
        await new Promise<void>((resolve) =>
          waitingForGuest.set(socket, resolve),
        );
        if (!waitingForGuest.delete(socket) || matchId !== currentMatch.matchId)
          return;
      }
    }
    subscribers.set(socket, { channel, matchId });
    for (const name of channelNames) {
      if (!live && name !== channel) continue;
      if (live || name !== "wagers" || wagersAvailable)
        sendSnapshot(socket, name, live);
      channels[name].ready.resolve();
      if (name === "matches") {
        nextMatchReady.resolve();
        nextMatchReady = deferred();
      }
    }
    if (live) sendPresentation(socket);
    socket.onMessage((message) => {
      if (!subscribers.has(socket)) return;
      if (message === "ping") return socket.send("pong");
      if (!live) return;
      const frame = jsonRecord(JSON.parse(message.toString()));
      if (!isSocketMoveCommand(frame)) return;
      const { command, id } = frame;
      moveAttempts.push(command);
      const reply = (result: SocketMoveReply["result"]) =>
        socket.send(JSON.stringify({ type: "move-result", id, result }));
      if (
        command.inviteId !== inviteId ||
        command.matchId !== matchId ||
        command.playerId !== actorUid
      )
        return reply({
          ok: false,
          error: "permission-denied",
          message: "permission-denied",
        });
      if (matchId !== currentMatch.matchId) return;
      const result = onMove?.(command);
      if (conflictingHostMatch) {
        currentMatch.hostMatch = conflictingHostMatch;
        currentMatch.revision++;
        conflictingHostMatch = undefined;
        return reply({
          ok: false,
          error: "aborted",
          message: "move-chain-conflict",
        });
      }
      if (result) reply(result);
    });
  }

  function sendPresentation(socket: WebSocketRoute) {
    const { matchId } = currentMatch;
    if (matchId === approvedMatch?.matchId) approvedSocketReady.resolve();
    const actors =
      pendingRematch && !currentMatch.guestMatch ? [hostId] : [hostId, guestId];
    const players: Record<string, MatchPresentation> = {};
    for (const actorUid of actors) {
      const presentation = presentationFor(matchId, actorUid);
      if (presentation)
        players[actorUid] = { matchId, actorUid, ...presentation };
    }
    if (!Object.keys(players).length) return;
    socket.send(
      JSON.stringify({
        channel: "reaction",
        message: {
          schemaVersion: 2,
          type: "snapshot",
          reactions: {},
          presentation: { matchId, players },
        },
      }),
    );
  }

  function currentBootstrap(
    hasPendingProposal = pendingRematch,
  ): ReadGameBootstrapResponse {
    return {
      ...bootstrap,
      metadata: currentMetadata,
      viewer: currentViewer,
      match: wireMatch(),
      hasPendingProposal,
    };
  }

  async function sessionReply(request: Request, url: URL): Promise<ApiReply> {
    const sessionId = fixtureSessionId(request, sessions);
    const uid = sessionUids.get(sessionId) ?? initialSessionUid;
    const sessionResponse: Record<string, unknown> = sessionTokenResponse(
      sessionId,
      uid,
    );
    if (!url.searchParams.has("bootstrapInviteId"))
      return { body: sessionResponse };
    assert.equal(url.searchParams.get("bootstrapInviteId"), inviteId);
    assert.equal(url.searchParams.get("bootstrapSelection"), "current");
    bootstrapRequested.resolve();
    await sessionBootstrapGate.promise;
    if (sessionBootstrapResult !== "missing")
      sessionResponse.gameBootstrap = {
        inviteId,
        selection: "current",
        result:
          sessionBootstrapResult === "success"
            ? (initialSessionGame ?? currentBootstrap())
            : sessionBootstrapResult,
      };

    return {
      status: initialSessionStatus,
      body:
        initialSessionStatus === 200
          ? sessionResponse
          : {
              ok: false,
              error: "unavailable",
              message: "Old session fixture failure",
            },
    };
  }

  function endRematch(request: Request): ApiReply {
    const { pendingMatchId, approvedMatchId } = jsonRecord(
      request.postDataJSON(),
    );
    const target = selectInviteMatch(inviteId, currentMetadata, hostId, {
      preferApproved: !pendingMatchId,
    });
    if (
      pendingMatchId
        ? !target.hasPendingProposal || pendingMatchId !== target.matchId
        : approvedMatchId !== undefined && approvedMatchId !== target.matchId
    ) {
      return {
        status: 409,
        body: {
          ok: false,
          error: "failed-precondition",
          message: pendingMatchId
            ? "rematch-no-longer-pending"
            : "rematch-target-changed",
        },
      };
    }
    currentMetadata.revision++;
    currentMetadata.hostRematches = {
      ...currentMetadata.hostRematches,
      state: "ended",
    };
    return {
      body: {
        ok: true,
        inviteId,
        actorUid: hostId,
        rematches: currentMetadata.hostRematches,
      },
    };
  }

  async function apiReply(
    request: Request,
    url: URL,
  ): Promise<ApiReply | undefined> {
    switch (url.pathname) {
      case "/auth/session/anonymous":
      case "/auth/session/refresh":
        return sessionReply(request, url);
      case "/automatch/start":
        assert.equal(url.searchParams.get("bootstrap"), "1");
        currentViewer.automatchOperationId =
          url.searchParams.get("operationId");
        return {
          body: {
            ok: true,
            inviteId,
            mode: paired ? "matched" : "pending",
            matchedImmediately: paired,
            ...(inlineAutomatchBootstrap && paired
              ? { bootstrap: currentBootstrap(false) }
              : {}),
          },
        };
      case `/invites/${inviteId}/bootstrap`:
        bootstrapRequested.resolve();
        await bootstrapGate.promise;
        if (
          pendingRematch &&
          (url.searchParams.get("selection") === "approved" ||
            rematchSeriesEnded(currentMetadata))
        ) {
          Object.assign(currentMatch, present(approvedMatch));
          pendingRematch = false;
        }
        return { body: currentBootstrap() };
      case `/invites/${inviteId}/metadata`:
        return {
          body: { ok: true, snapshot: currentMetadata, viewer: currentViewer },
        };
      case `/invites/${inviteId}/wagers`:
        wagersRequested.resolve();
        await extrasGate.promise;
        return { body: { ok: true, snapshot: currentWagers } };
      case "/rematches/end":
        return endRematch(request);
      case "/matches/scores": {
        assert.equal(request.method(), "GET");
        assert.equal(url.searchParams.get("inviteId"), inviteId);
        const indices = present(url.searchParams.get("indices")).split(",");
        assert.ok(indices.every((index) => /^(0|[1-9]\d*)$/.test(index)));
        const requested = new Set(
          indices.map((index) => (index === "0" ? inviteId : inviteId + index)),
        );
        assert.equal(requested.size, indices.length);
        assert.ok(requested.size <= MAX_MATCH_SCORE_BATCH);
        await extrasGate.promise;
        const scores = (await readScores()).filter(({ matchId }) =>
          requested.has(matchId),
        );
        return { body: { ok: true, scores } };
      }
      case "/matches/history":
        await extrasGate.promise;
        return {
          body: {
            ok: true,
            pair:
              historyByMatchId.get(url.searchParams.get("matchId") ?? "") ??
              null,
          },
        };
      case "/matches/snapshot":
        return {
          body: {
            ok: true,
            playerId: hostId,
            matchId: inviteId,
            match: currentMatch.hostMatch,
          },
        };
      case `/invites/${inviteId}/matches/${currentMatch.matchId}/snapshot`:
        await matchSnapshotGate.promise;
        return { body: { ok: true, snapshot: wireMatch() } };
      default:
        if (url.pathname.includes("/profiles/")) profilesRequested.resolve();
        await extrasGate.promise;
        return undefined;
    }
  }

  async function handleApi(route: Route, origin: string): Promise<void> {
    const request = route.request();
    const url = new URL(request.url());
    const headers = {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Headers":
        "Authorization, Content-Type, X-Mons-Data-Epoch",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    };
    if (request.method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    if (url.pathname === "/release")
      return route.fulfill({
        status: 200,
        headers: orderedRound
          ? {
              ...headers,
              [ROUND_SYNC_HEADER]: "3",
              "Access-Control-Expose-Headers": ROUND_SYNC_HEADER,
            }
          : headers,
        json: { state: "active", dataEpoch: 1, generation: 1 },
      });
    requests.push({
      path: url.pathname,
      query: url.search,
      method: request.method(),
      at: Date.now(),
    });
    const reply = await apiReply(request, url);
    if (apiDelayMs) await new Promise((done) => setTimeout(done, apiDelayMs));
    if (closed) return;
    await route.fulfill({
      status: reply?.status ?? (reply ? 200 : 503),
      headers,
      json: reply?.body ?? {
        ok: false,
        error: "unavailable",
        message: "Local loading fixture",
      },
    });
  }

  function controls(page: Pick<Page, "evaluate">) {
    return {
      sessions,
      nextMatchSocket(spectatorUid?: string) {
        if (spectatorUid) {
          initialSessionUid = spectatorUid;
          currentViewer.role = "watch";
          currentViewer.actorUid = null;
        }
        return nextMatchReady.promise;
      },
      registerSession(sessionId: string, uid: string) {
        sessions.add(sessionId);
        sessionUids.set(sessionId, uid);
      },
      requests,
      sockets,
      moveAttempts,
      coreSocketsReady: Promise.all(
        Object.values(channels).map(({ ready }) => ready.promise),
      ),
      metadataSocketReady: channels.metadata.ready.promise,
      liveRequested: liveRequested.promise,
      approvedSocketReady: approvedSocketReady.promise,
      legacyClosed: legacyClosed.promise,
      publishMetadata(update: Partial<Metadata>) {
        Object.assign(currentMetadata, update);
        publish("metadata");
      },
      approvePendingRematch() {
        assert.equal(pendingRematch, true);
        pendingRematch = false;
        currentMetadata.revision++;
        currentMetadata.guestRematches = currentMetadata.hostRematches;
        currentMatch.revision++;
        currentMatch.guestMatch = record(
          present(currentMatch.hostMatch).color === "white" ? "black" : "white",
        );
      },
      async reconnectHost(
        update?: Partial<MatchSnapshot> & { revision: number },
      ) {
        if (update) Object.assign(currentMatch, update);
        const ready = nextMatchReady.promise;
        await page.evaluate(
          async ({ hostId, inviteId }) => {
            const { connection } =
              await import("/src/connection/connection.ts");
            connection.connectToGame(hostId, inviteId, false);
          },
          { hostId, inviteId },
        );
        await withinDeadline(ready);
      },
      async publishNextRematch({
        hostMatch = record(present(currentMatch.guestMatch).color),
        guestMatch = record(present(currentMatch.hostMatch).color),
        approved = guestMatch !== null,
        notify = true,
      }: Rematch = {}) {
        const indices = currentMetadata.hostRematches.indices;
        const next = (indices.at(-1) ?? 0) + 1;
        if (!approved) approvedMatch = { ...currentMatch };
        currentMatch.matchId = inviteId + next;
        currentMatch.revision = 1;
        currentMatch.hostMatch = hostMatch;
        currentMatch.guestMatch = guestMatch;
        pendingRematch = !approved;
        currentMetadata.revision++;
        currentMetadata.hostRematches = {
          state: "open",
          indices: [...indices, next],
        };
        if (!pendingRematch)
          currentMetadata.guestRematches = {
            state: "open",
            indices: [...indices, next],
          };
        if (!notify) return;
        const ready = nextMatchReady.promise;
        publish("metadata");
        await withinDeadline(ready);
      },
      publishMatch(update: Partial<MatchSnapshot>, message?: MatchSyncUpdate) {
        Object.assign(currentMatch, update);
        publish("matches", message);
        if (currentMatch.guestPlayerId)
          for (const resume of waitingForGuest.values()) resume();
      },
      async publishWagers(update: Partial<WagersSnapshot>) {
        await withinDeadline(channels.wagers.ready.promise);
        Object.assign(currentWagers, update);
        wagersAvailable = true;
        publish("wagers");
      },
      bootstrapGate,
      matchSnapshotGate,
      sessionBootstrapGate,
      extrasGate,
      bootstrapRequested,
      wagersRequested,
      profilesRequested,
    };
  }

  return {
    inviteId,
    initialSessionUid,
    installSockets,
    handleApi,
    dispose,
    controls,
  };
}
