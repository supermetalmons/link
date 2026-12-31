import assert from "node:assert/strict";
import type {
  BrowserContext,
  Page,
  Request,
  Route,
  WebSocketRoute,
} from "playwright";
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
  const currentWagers: WagersSnapshot = {
    inviteId,
    revision: 1,
    wagers: initialWagers ?? {},
  };
  const historyByMatchId = new Map(
    historicalPairs.map((pair) => [pair.matchId, pair]),
  );

  const bootstrapGate = deferred();
  const matchSnapshotGate = deferred();
  const liveRequested = deferred();
  const approvedSocketReady = deferred();
  const guestMatchReady = deferred();
  if (currentMatch.guestPlayerId) guestMatchReady.resolve();
  const channels = {
    metadata: {
      path: "/metadata/socket",
      snapshot: currentMetadata,
      ready: deferred(),
      retired: deferred(),
    },
    matches: {
      get path() {
        return `/matches/${currentMatch.matchId}/socket`;
      },
      snapshot: currentMatch,
      ready: deferred(),
      retired: deferred(),
    },
    wagers: {
      path: "/wagers/socket",
      snapshot: currentWagers,
      ready: deferred(),
      retired: deferred(),
    },
  };
  const publishers = new Map<string, () => void>();
  const sessionBootstrapGate = holdSessionBootstrap
    ? deferred()
    : bootstrapGate;
  const extrasGate = deferred();
  const bootstrapRequested = deferred();
  const wagersRequested = deferred();
  const profilesRequested = deferred();
  const requests: LoadingRequest[] = [];
  const sockets: string[] = [];
  const sessions = new Set<string>();
  const sessionUids = new Map<string, string>();
  let closed = false;
  if (!holdBootstrap) bootstrapGate.resolve();
  if (!holdMatchSnapshots) matchSnapshotGate.resolve();
  if (!holdExtras) extrasGate.resolve();

  function dispose() {
    closed = true;
    guestMatchReady.resolve();
    bootstrapGate.resolve();
    matchSnapshotGate.resolve();
    sessionBootstrapGate.resolve();
    extrasGate.resolve();
  }

  function installSockets(context: BrowserContext) {
    return context.routeWebSocket(/wss:\/\/api\.mons\.link\/.*/, handleSocket);
  }

  async function handleSocket(socket: WebSocketRoute) {
    sockets.push(socket.url());
    if (!healthyCoreSockets) return;
    const pathname = new URL(socket.url()).pathname;
    const live = pathname.endsWith(`/matches/${currentMatch.matchId}/live`);
    if (live) {
      liveRequested.resolve();
      if (stallLive) return;
      await guestMatchReady.promise;
      if (closed) return;
    }
    for (const [channel, { path, snapshot, ready, retired }] of Object.entries(
      channels,
    )) {
      if (!live && !pathname.endsWith(path)) continue;
      if (!live) socket.onClose(() => retired.resolve());
      const publish = () => {
        const message = { schemaVersion: 1, type: "snapshot", snapshot };
        socket.send(JSON.stringify(live ? { channel, message } : message));
      };
      publishers.set(channel, publish);
      if (live || channel !== "wagers" || initialWagers !== null) publish();
      ready.resolve();
    }
    if (live) sendPresentation(socket);
    socket.onMessage((message) => {
      if (message === "ping") return socket.send("pong");
      if (!live || (!conflictingHostMatch && !onMove)) return;
      const frame = jsonRecord(JSON.parse(message.toString()));
      if (!isSocketMoveCommand(frame)) return;
      let result = onMove?.(frame.command);
      if (conflictingHostMatch) {
        currentMatch.hostMatch = conflictingHostMatch;
        currentMatch.revision++;
        conflictingHostMatch = undefined;
        result = {
          ok: false,
          error: "aborted",
          message: "move-chain-conflict",
        };
      }
      if (result)
        socket.send(
          JSON.stringify({ type: "move-result", id: frame.id, result }),
        );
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
      match: currentMatch,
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
        return { body: { ok: true, snapshot: currentMatch } };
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
        headers,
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

  function controls(page: Page) {
    return {
      sessions,
      nextMatchSocket(spectatorUid?: string) {
        if (spectatorUid) {
          initialSessionUid = spectatorUid;
          currentViewer.role = "watch";
          currentViewer.actorUid = null;
        }
        channels.matches.ready = deferred();
        return channels.matches.ready.promise;
      },
      registerSession(sessionId: string, uid: string) {
        sessions.add(sessionId);
        sessionUids.set(sessionId, uid);
      },
      requests,
      sockets,
      coreSocketsReady: Promise.all(
        Object.values(channels).map(({ ready }) => ready.promise),
      ),
      metadataSocketReady: channels.metadata.ready.promise,
      liveRequested: liveRequested.promise,
      approvedSocketReady: approvedSocketReady.promise,
      legacyClosed: Promise.all(
        Object.values(channels).map(({ retired }) => retired.promise),
      ),
      publishMetadata(update: Partial<Metadata>) {
        Object.assign(currentMetadata, update);
        present(publishers.get("metadata"))();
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
        const ready = deferred();
        channels.matches.ready = ready;
        await page.evaluate(
          async ({ hostId, inviteId }) => {
            const { connection } =
              await import("/src/connection/connection.ts");
            connection.connectToGame(hostId, inviteId, false);
          },
          { hostId, inviteId },
        );
        await withinDeadline(ready.promise);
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
        const ready = deferred();
        channels.matches.ready = ready;
        present(publishers.get("metadata"))();
        await withinDeadline(ready.promise);
      },
      publishMatch(update: Partial<MatchSnapshot>) {
        Object.assign(currentMatch, update);
        present(publishers.get("matches"))();
        if (currentMatch.guestPlayerId) guestMatchReady.resolve();
      },
      async publishWagers(update: Partial<WagersSnapshot>) {
        await withinDeadline(channels.wagers.ready.promise);
        Object.assign(currentWagers, update);
        present(publishers.get("wagers"))();
      },
      bootstrapGate,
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
