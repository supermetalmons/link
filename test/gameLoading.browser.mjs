import { createBrowserViteServer, startBrowser } from "./browserViteServer.mjs";
import {
  canonicalAppearance,
  canonicalNavigationGame,
  canonicalProfile,
} from "./fixtures/canonicalData.mjs";
import {
  canonicalScoreMatchPair,
  manaTurn,
} from "./fixtures/completedMatchPair.mjs";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { browserTest as test } from "./support/browserTest.ts";
import { Game } from "mons-rules";
import {
  APPLICATION_DATA_EPOCH,
  PROFILE_REVISION_HEADER,
} from "@mons/shared/data-contract";
import {
  GAME_SESSION_OPERATION_ID_PATTERN,
  isSocketMoveCommand,
} from "@mons/shared/game-sessions";
import { rematchSeriesEnded, selectInviteMatch } from "@mons/shared/rematches";
import {
  resolveProfileSelection,
  isProfileCustomizationUpdateRequest,
} from "@mons/shared/profiles";
import { getNavigationSortBucket } from "@mons/shared/navigation";
import { MATCH_TIMER_DURATION_MS } from "@mons/shared/timers";
import { rematchEndDeliveryStorageKey } from "../src/connection/rematchEndDelivery.ts";
import { BOARD_GRID_SIZE } from "../src/game/boardSquareTypes.ts";
import {
  applicationStorageKey,
  pendingProfileEditPrefix,
} from "../src/session/applicationDataStorage.ts";
import { getOutsideTapDismissThresholdMs } from "../src/ui/controls/controlTiming.ts";
import { getAsciimojiAtIndex } from "../src/utils/asciimoji.ts";

/** @template Value @param {Value} value @returns {NonNullable<Value>} */
function present(value) {
  assert.ok(value !== null && value !== undefined);
  return value;
}
/** @param {unknown} value @returns {Record<string, unknown>} */
function jsonRecord(value) {
  assert.ok(
    value !== null && typeof value === "object" && !Array.isArray(value),
  );
  return /** @type {Record<string, unknown>} */ (value);
}
/** @param {unknown} value @returns {string} */
function stringValue(value) {
  assert.ok(typeof value === "string");
  return value;
}
const defaultInviteId = "FastLoadingGame";
const inviteId = defaultInviteId;
const hostId = "h".repeat(28);
const guestId = "g".repeat(28);
const fen = new Game({ variant: "Classic" }).toFen();
/** @param {"white" | "black"} color @returns {import("@mons/shared/game-sessions").GameSessionMatch} */
const record = (color) => ({
  schemaVersion: 1,
  version: 2,
  color,
  emojiId: 1,
  aura: "none",
  gameVariant: "Classic",
  fen,
  status: "active",
  flatMovesString: "",
  timer: { state: "idle" },
});
/** @type {import("@mons/shared/invite-metadata").InviteMetadataSnapshot} */
const metadata = {
  inviteId,
  revision: 1,
  hostId,
  guestId,
  hostColor: "white",
  hostRematches: { state: "open", indices: [] },
  guestRematches: { state: "open", indices: [] },
  automatchStateHint: null,
  eventId: null,
  eventOwned: false,
};
/** @type {import("@mons/shared/invite-metadata").InviteMetadataViewer} */
const viewer = { role: "host", actorUid: hostId, automatchOperationId: null };
/** @type {import("@mons/shared/match-sync").MatchSyncSnapshot} */
const match = {
  inviteId,
  matchId: inviteId,
  revision: 1,
  hostPlayerId: hostId,
  guestPlayerId: guestId,
  hostMatch: record("white"),
  guestMatch: record("black"),
};
/** @type {import("@mons/shared/game-bootstrap").ReadGameBootstrapResponse} */
const bootstrap = {
  ok: true,
  schemaVersion: 1,
  metadata,
  viewer,
  match,
  hasPendingProposal: false,
};
const benchmark = process.env.MONS_LOADING_BENCHMARK === "1";
const rateLimitedBootstrap = (/** @type {number} */ seconds) => ({
  status: 429,
  headers: {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers": "Retry-After",
    "Retry-After": String(seconds),
  },
  json: { ok: false, error: "resource-exhausted" },
});
/** @param {import("playwright").Page} page */
async function waitForSilentRetry(page) {
  await page.waitForResponse(
    (res) =>
      res.status() === 429 &&
      new URL(res.url()).pathname.endsWith("/bootstrap"),
  );
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.equal(await page.getByText(/Couldn't load this game/).count(), 0);
}
/** @returns {PromiseWithResolvers<void>} */
const deferred = () => Promise.withResolvers();

/** @template Value @param {Promise<Value>} promise @returns {Promise<Value>} */
async function withinDeadline(promise, timeoutMs = 30_000) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  try {
    return await Promise.race([
      promise,
      /** @type {Promise<never>} */ (
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("loading-fixture-timeout")),
            timeoutMs,
          );
        })
      ),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function createLoadingServer() {
  if (!process.env.MONS_LOADING_BUILD) {
    return createBrowserViteServer({ optimizeDeps: { force: true } });
  }
  const root = resolve(process.env.MONS_LOADING_BUILD);
  const server = createHttpServer(async (request, response) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const relative = pathname.startsWith("/assets/")
      ? pathname.slice(1)
      : pathname.startsWith("/event/")
        ? "_social/event.html"
        : "index.html";
    try {
      const content = await readFile(resolve(root, relative));
      const type =
        { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" }[
          extname(relative)
        ] || "application/octet-stream";
      response.writeHead(200, {
        "Content-Type": type,
        "Content-Encoding": "gzip",
      });
      response.end(gzipSync(content));
    } catch {
      response.writeHead(404);
      response.end();
    }
  });
  return server;
}

/**
 * @typedef {import("@mons/shared/invite-metadata").InviteMetadataSnapshot} Metadata
 * @typedef {import("@mons/shared/match-sync").MatchSyncSnapshot} MatchSnapshot
 * @typedef {import("@mons/shared/invite-wagers").InviteWagersSnapshot} WagersSnapshot
 * @typedef {{path: string, query: string, method: string, at: number}} LoadingRequest
 * @typedef {{page: import("playwright").Page, context: import("playwright").BrowserContext, sessions: Set<string>, registerSession(sessionId: string, uid: string): void, nextMatchSocket(spectatorUid?: string): Promise<void>, requests: LoadingRequest[], sockets: string[], coreSocketsReady: Promise<void[]>, metadataSocketReady: Promise<void>, liveRequested: Promise<void>, approvedSocketReady: Promise<void>, legacyClosed: Promise<void[]>, publishMetadata(update: Partial<Metadata>): void, approvePendingRematch(): void, reconnectHost(update?: Partial<MatchSnapshot> & {revision: number}): Promise<void>, publishNextRematch(pair?: {hostMatch?: ReturnType<typeof record>, guestMatch?: MatchSnapshot["guestMatch"], approved?: boolean}): Promise<void>, publishMatch(update: Partial<MatchSnapshot>): void, publishWagers(update: Partial<WagersSnapshot>): Promise<void>, resources: string[], assetsGate: PromiseWithResolvers<void>, bootstrapGate: PromiseWithResolvers<void>, sessionBootstrapGate: PromiseWithResolvers<void>, extrasGate: PromiseWithResolvers<void>, bootstrapRequested: PromiseWithResolvers<void>, selectedAssetsRequested: PromiseWithResolvers<void>, wagersRequested: PromiseWithResolvers<void>, profilesRequested: PromiseWithResolvers<void>}} LoadingFixtureContext
 * @typedef {{beforeNavigate?: (page: import("playwright").Page) => Promise<void>, inviteId?: string, startFromHome?: boolean, inlineAutomatchBootstrap?: boolean, holdMatchSnapshots?: boolean, apiDelayMs?: number, holdAssets?: boolean, holdBootstrap?: boolean, holdExtras?: boolean, spectator?: boolean, paired?: boolean, pendingRematch?: boolean, healthyCoreSockets?: boolean, stallLive?: boolean, sessionMode?: "fresh" | "restored", sessionBootstrapResult?: unknown, holdSessionBootstrap?: boolean, initialSessionUid?: string, initialSessionStatus?: number, initialSessionGame?: unknown, initialMetadata?: Partial<Metadata>, initialMatch?: Partial<MatchSnapshot>, approvedMatch?: MatchSnapshot, conflictingHostMatch?: ReturnType<typeof record>, onMove?: (command: import("@mons/shared/game-sessions").MoveCommand) => void | import("@mons/shared/game-sessions").SocketMoveReply["result"], historicalPairs?: import("@mons/shared/game-sessions").HistoricalMatchPair[], initialWagers?: WagersSnapshot["wagers"] | null}} LoadingOptions
 */
/** @param {(context: LoadingFixtureContext) => Promise<void>} run @param {LoadingOptions} [options] */
async function fixture(
  run,
  {
    beforeNavigate,
    inviteId = defaultInviteId,
    startFromHome = false,
    inlineAutomatchBootstrap = true,
    holdMatchSnapshots = false,
    apiDelayMs = 0,
    holdAssets = false,
    holdBootstrap = false,
    holdExtras = true,
    spectator = false,
    paired = true,
    pendingRematch = false,
    healthyCoreSockets = false,
    stallLive = false,
    sessionMode = "fresh",
    sessionBootstrapResult = "success",
    holdSessionBootstrap = false,
    initialSessionUid = spectator ? "s".repeat(28) : hostId,
    initialSessionStatus = 200,
    initialSessionGame,
    initialMetadata,
    initialMatch,
    approvedMatch,
    conflictingHostMatch,
    onMove,
    historicalPairs = [],
    initialWagers = null,
  } = {},
) {
  /** @type {Metadata} */
  const currentMetadata = {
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
  /** @type {import("@mons/shared/invite-metadata").InviteMetadataViewer} */
  const currentViewer = spectator
    ? { role: "watch", actorUid: null, automatchOperationId: null }
    : { ...viewer };
  /** @type {MatchSnapshot} */
  const currentMatch = {
    ...match,
    inviteId,
    matchId: pendingRematch ? `${inviteId}1` : inviteId,
    guestPlayerId: paired ? guestId : null,
    guestMatch: paired && !pendingRematch ? match.guestMatch : null,
    ...initialMatch,
  };
  /** @type {WagersSnapshot} */
  const currentWagers = { inviteId, revision: 1, wagers: initialWagers ?? {} };
  const historyByMatchId = new Map(
    historicalPairs.map((pair) => [pair.matchId, pair]),
  );
  const assetsGate = deferred();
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
  /** @type {Map<string, () => void>} */
  const publishers = new Map();
  const sessionBootstrapGate = holdSessionBootstrap
    ? deferred()
    : bootstrapGate;
  const extrasGate = deferred();
  const bootstrapRequested = deferred();
  const selectedAssetsRequested = deferred();
  const wagersRequested = deferred();
  const profilesRequested = deferred();
  /** @type {LoadingRequest[]} */
  const requests = [];
  /** @type {string[]} */
  const sockets = [];
  /** @type {string[]} */
  const resources = [];
  /** @type {string[]} */
  const pageErrors = [];
  /** @type {Set<string>} */
  const sessions = new Set();
  /** @type {Map<string, string>} */
  const sessionUids = new Map();
  let closed = false;
  if (!holdAssets) assetsGate.resolve();
  if (!holdBootstrap) bootstrapGate.resolve();
  if (!holdMatchSnapshots) matchSnapshotGate.resolve();
  if (!holdExtras) extrasGate.resolve();
  const { browser, origin, close } = await startBrowser(
    await createLoadingServer(),
  );
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 1000 },
    });
    await context.routeWebSocket(
      /wss:\/\/api\.mons\.link\/.*/,
      async (socket) => {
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
        for (const [
          channel,
          { path, snapshot, ready, retired },
        ] of Object.entries(channels)) {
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
        if (live) {
          const { matchId } = currentMatch;
          if (matchId === approvedMatch?.matchId) approvedSocketReady.resolve();
          const actors =
            pendingRematch && !currentMatch.guestMatch
              ? [hostId]
              : [hostId, guestId];
          const players = Object.fromEntries(
            actors.map((actorUid) => [
              actorUid,
              { matchId, actorUid, emojiId: 1, aura: "none", revision: 0 },
            ]),
          );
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
      },
    );
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      resources.push(url.pathname);
      if (url.origin === origin) {
        if (url.pathname === "/__loading-seed")
          return route.fulfill({
            contentType: "text/html",
            body: "<!doctype html>",
          });
        if (/gameAssetsPixel/.test(url.pathname)) {
          selectedAssetsRequested.resolve();
          await assetsGate.promise;
        }
        if (!closed) await route.continue();
        return;
      }
      if (url.origin !== "https://api.mons.link") return route.abort();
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
      /** @type {Record<string, unknown> | import("@mons/shared/game-bootstrap").ReadGameBootstrapResponse | undefined} */
      let body;
      let status;
      if (
        url.pathname === "/auth/session/anonymous" ||
        url.pathname === "/auth/session/refresh"
      ) {
        const sessionId =
          url.pathname === "/auth/session/anonymous"
            ? stringValue(jsonRecord(request.postDataJSON()).sessionId)
            : stringValue(
                present(request.headers().authorization).split(".")[1],
              );
        if (url.pathname === "/auth/session/anonymous") sessions.add(sessionId);
        assert.ok(sessions.has(sessionId));
        const uid = sessionUids.get(sessionId) ?? initialSessionUid;
        const expiresAt = Math.floor(Date.now() / 1000) + 300;
        /** @type {Record<string, unknown>} */
        const sessionResponse = {
          ok: true,
          sessionId,
          uid,
          accessToken: `header.${Buffer.from(JSON.stringify({ sub: uid, sid: sessionId, iat: expiresAt - 300, exp: expiresAt })).toString("base64url")}.signature`,
          accessExpiresAtMs: expiresAt * 1000,
        };
        if (url.searchParams.has("bootstrapInviteId")) {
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
                  ? (initialSessionGame ?? {
                      ...bootstrap,
                      metadata: currentMetadata,
                      viewer: currentViewer,
                      match: currentMatch,
                      hasPendingProposal: pendingRematch,
                    })
                  : sessionBootstrapResult,
            };
          body = sessionResponse;
          status = initialSessionStatus;
          if (status !== 200)
            body = {
              ok: false,
              error: "unavailable",
              message: "Old session fixture failure",
            };
        } else body = sessionResponse;
      } else if (url.pathname === "/automatch/start") {
        assert.equal(url.searchParams.get("bootstrap"), "1");
        currentViewer.automatchOperationId =
          url.searchParams.get("operationId");
        body = {
          ok: true,
          inviteId,
          mode: paired ? "matched" : "pending",
          matchedImmediately: paired,
          ...(inlineAutomatchBootstrap && paired
            ? {
                bootstrap: {
                  ...bootstrap,
                  metadata: currentMetadata,
                  viewer: currentViewer,
                  match: currentMatch,
                  hasPendingProposal: false,
                },
              }
            : {}),
        };
      } else if (url.pathname === `/invites/${inviteId}/bootstrap`) {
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
        body = {
          ...bootstrap,
          metadata: currentMetadata,
          viewer: currentViewer,
          match: currentMatch,
          hasPendingProposal: pendingRematch,
        };
      } else if (url.pathname === `/invites/${inviteId}/metadata`) {
        body = { ok: true, snapshot: currentMetadata, viewer: currentViewer };
      } else if (url.pathname === `/invites/${inviteId}/wagers`) {
        wagersRequested.resolve();
        await extrasGate.promise;
        body = { ok: true, snapshot: currentWagers };
      } else if (url.pathname === "/rematches/end") {
        const { pendingMatchId } = jsonRecord(request.postDataJSON());
        const proposal = selectInviteMatch(inviteId, currentMetadata, hostId);
        if (
          pendingMatchId &&
          (!proposal.hasPendingProposal || pendingMatchId !== proposal.matchId)
        ) {
          status = 409;
          body = {
            ok: false,
            error: "failed-precondition",
            message: "rematch-no-longer-pending",
          };
        } else {
          currentMetadata.revision++;
          currentMetadata.hostRematches = {
            ...currentMetadata.hostRematches,
            state: "ended",
          };
          body = {
            ok: true,
            inviteId,
            actorUid: hostId,
            rematches: currentMetadata.hostRematches,
          };
        }
      } else if (url.pathname === "/matches/history") {
        await extrasGate.promise;
        body = {
          ok: true,
          pair:
            historyByMatchId.get(url.searchParams.get("matchId") ?? "") ?? null,
        };
      } else if (url.pathname === "/matches/snapshot") {
        body = {
          ok: true,
          playerId: hostId,
          matchId: inviteId,
          match: currentMatch.hostMatch,
        };
      } else if (
        url.pathname ===
        `/invites/${inviteId}/matches/${currentMatch.matchId}/snapshot`
      ) {
        await matchSnapshotGate.promise;
        body = { ok: true, snapshot: currentMatch };
      } else {
        if (url.pathname.includes("/profiles/")) profilesRequested.resolve();
        await extrasGate.promise;
      }
      if (apiDelayMs) await new Promise((done) => setTimeout(done, apiDelayMs));
      if (closed) return;
      await route.fulfill({
        status: status ?? (body ? 200 : 503),
        headers,
        json: body || {
          ok: false,
          error: "unavailable",
          message: "Local loading fixture",
        },
      });
    });
    await context.addInitScript(
      ({ assetKey, gridSize }) => {
        if (!Object.hasOwn(localStorage, assetKey)) {
          localStorage.setItem(assetKey, JSON.stringify("Pixel"));
        }
        /** @type {import("./fixtures/loadingGlobals.ts").LoadingProbe} */
        const timing = { backdropFrame: null, shell: null, populated: null };
        window.loadingProbe = timing;
        const sampleBackdropFrame = () => {
          const picture =
            document.documentElement?.dataset.boardStyle === "Pangchiu";
          const layer = document.getElementById(
            picture ? "board-picture" : "board-grid",
          );
          if (
            layer &&
            (picture
              ? layer.querySelector("rect")
              : layer.childElementCount === gridSize * gridSize)
          ) {
            const { width, height } = layer.getBoundingClientRect();
            if (
              width > 0 &&
              height > 0 &&
              getComputedStyle(layer).visibility === "visible"
            ) {
              timing.backdropFrame = performance.now();
              return;
            }
          }
          if (layer || document.readyState === "loading")
            requestAnimationFrame(sampleBackdropFrame);
        };
        requestAnimationFrame(sampleBackdropFrame);
        new MutationObserver(() => {
          if (timing.shell === null && document.getElementById("monsboard"))
            timing.shell = performance.now();
          if (
            timing.populated === null &&
            document.querySelectorAll("#itemsLayer .item").length >= 20
          ) {
            requestAnimationFrame(() => {
              timing.populated ??= performance.now();
            });
          }
        }).observe(document, { childList: true, subtree: true });
      },
      {
        assetKey: applicationStorageKey("preferredAssetsSet"),
        gridSize: BOARD_GRID_SIZE,
      },
    );
    const page = await context.newPage();
    page.setDefaultTimeout(process.env.MONS_LOADING_BUILD ? 10_000 : 30_000);
    page.on("pageerror", (error) => pageErrors.push(error.message));
    if (sessionMode === "restored") {
      const sessionId = crypto.randomUUID();
      sessions.add(sessionId);
      await page.goto(`${origin}/__loading-seed`);
      await page.evaluate(
        ({ sessionId, uid }) =>
          /** @type {Promise<void>} */ (
            new Promise((resolve, reject) => {
              const open = indexedDB.open("mons-link-sessions-v1", 1);
              open.onupgradeneeded = () =>
                open.result.createObjectStore("state");
              open.onerror = () => reject(open.error);
              open.onsuccess = () => {
                const database = open.result;
                const transaction = database.transaction("state", "readwrite");
                transaction.objectStore("state").put(
                  {
                    generation: crypto.randomUUID(),
                    revision: 1,
                    initialized: true,
                    session: {
                      sessionId,
                      uid,
                      refreshSecret: "a".repeat(42) + "A",
                      revokeSecret: "b".repeat(42) + "A",
                    },
                    revocations: [],
                  },
                  "current",
                );
                transaction.oncomplete = () => {
                  database.close();
                  resolve();
                };
                transaction.onerror = () => reject(transaction.error);
              };
            })
          ),
        { sessionId, uid: initialSessionUid },
      );
      requests.length = 0;
      resources.length = 0;
    }
    if (benchmark) {
      const cdp = await context.newCDPSession(page);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    }
    await beforeNavigate?.(page);
    await page.goto(`${origin}/${startFromHome ? "" : inviteId}`, {
      waitUntil: "commit",
    });
    await run({
      page,
      context,
      sessions,
      nextMatchSocket(spectatorUid) {
        if (spectatorUid) {
          initialSessionUid = spectatorUid;
          currentViewer.role = "watch";
          currentViewer.actorUid = null;
        }
        channels.matches.ready = deferred();
        return channels.matches.ready.promise;
      },
      registerSession(sessionId, uid) {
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
      publishMetadata(update) {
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
      async reconnectHost(update) {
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
      } = {}) {
        const ready = deferred();
        channels.matches.ready = ready;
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
        present(publishers.get("metadata"))();
        await withinDeadline(ready.promise);
      },
      publishMatch(update) {
        Object.assign(currentMatch, update);
        present(publishers.get("matches"))();
        if (currentMatch.guestPlayerId) guestMatchReady.resolve();
      },
      async publishWagers(update) {
        await withinDeadline(channels.wagers.ready.promise);
        Object.assign(currentWagers, update);
        present(publishers.get("wagers"))();
      },
      resources,
      assetsGate,
      bootstrapGate,
      sessionBootstrapGate,
      extrasGate,
      bootstrapRequested,
      selectedAssetsRequested,
      wagersRequested,
      profilesRequested,
    }).catch(async (error) => {
      const state = await page
        .evaluate(() => window.gameStateProbe?.())
        .catch(() => undefined);
      throw new Error(JSON.stringify({ state, sockets, requests }), {
        cause: error,
      });
    });
    assert.deepEqual(pageErrors, []);
  } finally {
    closed = true;
    guestMatchReady.resolve();
    assetsGate.resolve();
    bootstrapGate.resolve();
    matchSnapshotGate.resolve();
    sessionBootstrapGate.resolve();
    extrasGate.resolve();
    await close();
  }
}

/** @param {import("playwright").Page} page */
async function assertBoardAcceptsInput(page) {
  await page.waitForFunction(
    () =>
      window.loadingProbe.populated !== null &&
      performance.getEntriesByName("main-game:interaction-ready").length > 0 &&
      performance.getEntriesByName("main-game:route-prepared").length > 0,
  );
  await page.evaluate(() => {
    document.addEventListener(
      "click",
      (event) => {
        window.loadingProbe.trustedInput = event.isTrusted;
        window.loadingProbe.firstInput = performance.now();
      },
      { once: true },
    );
  });
  await page.locator('.board-rect[x="500"][y="1000"]').click();
  await page.waitForFunction(
    () =>
      (document.querySelector("#highlightsLayer")?.childElementCount ?? 0) > 0,
  );
  assert.equal(
    await page.evaluate(() => window.loadingProbe.trustedInput),
    true,
  );
}

/** @param {import("playwright").Page} page */
async function holdAutomatchStart(page, { fail = false } = {}) {
  const started = deferred();
  const release = deferred();
  await page.route("**/automatch/start**", async (route) => {
    if (route.request().method() === "POST") {
      started.resolve();
      await release.promise;
      if (fail) return route.abort();
    }
    await route.fallback();
  });
  return { started: started.promise, release: release.resolve };
}

/** @param {import("playwright").Page} page */
async function startAutomatchAndWaitForGame(page) {
  const readyCount = await page.evaluate(
    () => performance.getEntriesByName("main-game:interaction-ready").length,
  );
  await page.getByRole("button", { name: "Automatch", exact: true }).click();
  await page.waitForFunction(
    (count) =>
      performance.getEntriesByName("main-game:interaction-ready").length >
      count,
    readyCount,
  );
}

/** @param {LoadingRequest[]} requests @param {"fresh" | "restored"} [sessionMode] */
function assertBundledBootstrap(requests, sessionMode = "fresh") {
  const sessions = requests.filter(({ path }) =>
    /^\/auth\/session\/(anonymous|refresh)$/.test(path),
  );
  assert.equal(sessions.length, 1);
  const first = present(sessions[0]);
  assert.equal(
    first.path,
    `/auth/session/${sessionMode === "fresh" ? "anonymous" : "refresh"}`,
  );
  assert.equal(
    new URLSearchParams(first.query).get("bootstrapInviteId"),
    inviteId,
  );
  assert.equal(
    requests.filter(({ path }) => path.endsWith("/bootstrap")).length,
    0,
  );
}

/** @param {import("playwright").Page} page @param {string} path */
async function navigateWithinApp(page, path) {
  await page.evaluate((path) => {
    for (const name of [
      "main-game:interaction-ready",
      "main-game:route-prepared",
      "main-game:initial-view-ready",
    ])
      performance.clearMarks(name);
    history.pushState({}, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, path);
  await page.waitForFunction(
    () => performance.getEntriesByName("main-game:route-prepared").length > 0,
  );
}

test(
  "the item style picker redraws the pieces when the sprite preference cannot be saved",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(async ({ page }) => {
      const drainer = '#itemsLayer [data-asset-type="drainer"] > div';
      await page.locator(`${drainer}[style*="pixelated"]`).waitFor();
      await page.getByRole("button", { name: "Appearance" }).click();
      const spritePreferenceKey = applicationStorageKey(
        "isExperimentingWithSprites",
      );
      await page.evaluate((spritePreferenceKey) => {
        localStorage.setItem(spritePreferenceKey, "true");
        const write = Storage.prototype.setItem;
        Storage.prototype.setItem = function (
          /** @type {string} */ key,
          /** @type {string} */ value,
        ) {
          if (key === spritePreferenceKey) {
            Storage.prototype.setItem = write;
            throw new DOMException("full", "QuotaExceededError");
          }
          write.call(this, key, value);
        };
      }, spritePreferenceKey);
      await page.getByRole("button", { name: "Original item style" }).click();
      await page.locator(`${drainer}:not([style*="pixelated"])`).waitFor();
      assert.equal(
        await page.evaluate(
          (key) => localStorage.getItem(key),
          applicationStorageKey("preferredAssetsSet"),
        ),
        JSON.stringify("Original"),
      );
      assert.equal(
        await page.evaluate(
          (key) => localStorage.getItem(key),
          spritePreferenceKey,
        ),
        "true",
      );
      await page.getByRole("button", { name: "Original item style" }).click();
      assert.equal(
        await page.evaluate(
          (key) => localStorage.getItem(key),
          spritePreferenceKey,
        ),
        "false",
      );
    });
  },
);

for (const recoverAfterLightPick of [false, true]) {
  test(
    recoverAfterLightPick
      ? "the picker saves both session palette edits when reads recover in dark mode"
      : "the picker saves explicit fallback selections and preserves the other mode after read recovery",
    { skip: benchmark, timeout: 60_000 },
    async () => {
      const keys = {
        style: applicationStorageKey("boardStyleSet"),
        assets: applicationStorageKey("preferredAssetsSet"),
        palettes: applicationStorageKey("boardColorSetsByTheme"),
      };
      const initialPalettes = { light: "default", dark: "default" };
      await fixture(
        async ({ page }) => {
          await page.getByRole("button", { name: "Appearance" }).click();
          assert.equal(
            await page.locator("html").getAttribute("data-board-style"),
            "Grid",
          );
          if (recoverAfterLightPick) {
            await page
              .getByRole("button", { name: "Dark board theme" })
              .click();
            assert.equal(
              await page
                .locator("html")
                .getAttribute("data-board-palette-light"),
              "darkAndYellow",
            );
          }
          await page.evaluate(() =>
            sessionStorage.setItem("paletteReadRecovered", "true"),
          );
          assert.deepEqual(
            await page.evaluate(
              (key) => JSON.parse(localStorage.getItem(key) ?? "null"),
              keys.palettes,
            ),
            initialPalettes,
          );
          if (recoverAfterLightPick) {
            await page.emulateMedia({ colorScheme: "dark" });
          }
          await page.getByRole("button", { name: "Dark board theme" }).click();
          assert.equal(
            await page.evaluate(
              (key) => localStorage.getItem(key),
              keys.assets,
            ),
            '"Original"',
          );
          await page.getByRole("button", { name: "Pixel item style" }).click();
          const expectedDark = recoverAfterLightPick
            ? "darkAndYellow"
            : "default";
          assert.equal(
            await page.locator("html").getAttribute("data-board-palette-dark"),
            expectedDark,
          );
          const stored = await page.evaluate(
            ({ style, assets, palettes }) => ({
              style: localStorage.getItem(style),
              assets: localStorage.getItem(assets),
              palettes: JSON.parse(localStorage.getItem(palettes) ?? "null"),
            }),
            keys,
          );
          assert.deepEqual(stored, {
            style: '"Grid"',
            assets: '"Pixel"',
            palettes: { light: "darkAndYellow", dark: expectedDark },
          });
        },
        {
          beforeNavigate: async (page) => {
            await page.emulateMedia({ colorScheme: "light" });
            await page.addInitScript(
              ({ keys, initialPalettes }) => {
                localStorage.setItem(keys.style, '"Pangchiu"');
                localStorage.setItem(keys.assets, '"Original"');
                localStorage.setItem(
                  keys.palettes,
                  JSON.stringify(initialPalettes),
                );
                const read = Storage.prototype.getItem;
                Storage.prototype.getItem = function (
                  /** @type {string} */ key,
                ) {
                  if (
                    this === localStorage &&
                    Object.values(keys).includes(key) &&
                    !sessionStorage.getItem("paletteReadRecovered")
                  )
                    throw new DOMException("unavailable", "SecurityError");
                  return read.call(this, key);
                };
              },
              { keys, initialPalettes },
            );
          },
        },
      );
    },
  );
}

for (const destination of ["invite", "home", "event"]) {
  test(
    `the saved board paints before the app module on the ${destination} page`,
    { skip: benchmark, timeout: 60_000 },
    async () => {
      const picture = destination === "home";
      const blocked = destination === "event";
      const entryGate = deferred();
      const artGate = deferred();
      let artRequests = 0;
      await fixture(
        async ({ page }) => {
          try {
            const board = page.locator("#board-backdrop");
            const visibleLayer = page.locator(
              picture ? "#board-picture" : "#board-grid",
            );
            await visibleLayer.waitFor({ state: "visible" });
            await page.waitForFunction(
              () => window.loadingProbe.backdropFrame !== null,
            );
            assert.equal(await page.locator("#root > *").count(), 0);
            assert.equal(await page.locator("#monsboard").count(), 0);
            assert.equal(
              await page.locator("#board-picture image[href]").count(),
              0,
            );
            assert.equal(artRequests, 0);
            const earlyNode = await board.elementHandle();
            assert.ok(earlyNode);
            const earlyBounds = await board.boundingBox();
            const tile = page.locator('#board-grid > rect[x="100"][y="100"]');
            const paintColor = () =>
              tile.evaluate((el) => getComputedStyle(el).fill);
            if (picture) {
              assert.equal(
                await page.locator("#board-grid").isVisible(),
                false,
              );
              assert.equal(
                await page
                  .locator("#board-picture rect")
                  .evaluate((el) => getComputedStyle(el).fill),
                "rgb(35, 35, 35)",
              );
            } else {
              assert.equal(
                await paintColor(),
                blocked ? "rgb(190, 190, 190)" : "rgb(24, 24, 24)",
              );
              assert.equal(await page.locator("#board-grid rect").count(), 121);
            }

            entryGate.resolve();
            if (blocked) {
              await page
                .getByRole("heading", {
                  name: "Mons is being updated",
                  exact: true,
                })
                .waitFor();
              assert.equal(await board.isVisible(), false);
              return;
            }
            await page.locator("#monsboard").waitFor({ state: "attached" });
            assert.equal(
              await earlyNode.evaluate(
                (el) => el === document.getElementById("board-backdrop"),
              ),
              true,
            );
            assert.deepEqual(await board.boundingBox(), earlyBounds);
            assert.deepEqual(
              await page.locator("svg:has(> #itemsLayer)").boundingBox(),
              earlyBounds,
            );
            if (picture) {
              await page
                .locator("#board-picture image[href]")
                .waitFor({ state: "attached" });
              const placeholder = page.locator("#board-picture rect");
              assert.equal(await placeholder.isVisible(), true);
              artGate.resolve();
              await page
                .locator("#board-picture image:not([href])")
                .waitFor({ state: "attached" });
              assert.equal(
                await placeholder.evaluate((el) => getComputedStyle(el).fill),
                "rgb(35, 35, 35)",
              );
              assert.equal(artRequests, 1);
              await page.getByRole("button", { name: "Appearance" }).click();
              await page
                .getByRole("button", { name: "Dark board theme" })
                .click();
              await page.locator("#board-grid").waitFor({ state: "visible" });
              assert.equal(await paintColor(), "rgb(24, 24, 24)");
              await page
                .getByRole("button", { name: "Pangchiu board theme" })
                .click();
              await page.locator("#board-picture image[data-loaded]").waitFor();
              assert.equal(artRequests, 2);
            } else {
              await page.emulateMedia({ colorScheme: "dark" });
              assert.equal(await paintColor(), "rgb(190, 190, 190)");
              await assertBoardAcceptsInput(page);
              assert.equal(artRequests, 0);
            }
          } finally {
            entryGate.resolve();
            artGate.resolve();
          }
        },
        {
          startFromHome: picture,
          inviteId: blocked ? "event/test-id" : defaultInviteId,
          beforeNavigate: async (page) => {
            await page.emulateMedia({
              colorScheme: picture ? "dark" : "light",
            });
            if (picture)
              await page.setViewportSize({ width: 390, height: 844 });
            await page.addInitScript(
              ({ styleKey, paletteKey, style, palettes }) => {
                localStorage.setItem(styleKey, style);
                localStorage.setItem(paletteKey, palettes);
              },
              {
                styleKey: applicationStorageKey("boardStyleSet"),
                paletteKey: applicationStorageKey("boardColorSetsByTheme"),
                style: blocked
                  ? "invalid JSON"
                  : JSON.stringify(picture ? "Pangchiu" : "Grid"),
                palettes: blocked
                  ? "{}"
                  : JSON.stringify({ light: "darkAndYellow", dark: "default" }),
              },
            );
            await page.route(
              /\/(?:src\/bootstrap\.ts|assets\/index-[^/]+\.js)$/,
              async (route) => {
                await entryGate.promise;
                await route.continue();
              },
            );
            await page.route(
              "**/boards/backgrounds/pangchiu.jpg",
              async (route) => {
                artRequests++;
                await artGate.promise;
                if (artRequests === 1) await route.abort();
                else
                  await route.fulfill({
                    contentType: "image/svg+xml",
                    body: '<svg xmlns="http://www.w3.org/2000/svg" width="1524" height="1612"><rect width="100%" height="100%" fill="tan"/></svg>',
                  });
              },
            );
            if (blocked) {
              await page.route("https://api.mons.link/release", (route) =>
                route.fulfill({
                  headers: { "Access-Control-Allow-Origin": "*" },
                  json: {
                    state: "maintenance",
                    dataEpoch: APPLICATION_DATA_EPOCH,
                    generation: 1,
                    retryAfterSeconds: 30,
                  },
                }),
              );
            }
          },
        },
      );
    },
  );
}

test(
  "production preloads session and route modules without running them before release",
  { skip: benchmark || !process.env.MONS_LOADING_BUILD, timeout: 60_000 },
  async () => {
    const release = deferred();
    const checking = deferred();
    await fixture(
      async ({ page, requests, resources }) => {
        try {
          await withinDeadline(checking.promise);
          const links = await page
            .locator('link[rel="modulepreload"]')
            .evaluateAll((nodes) =>
              nodes.map((link) => link.getAttribute("href")),
            );
          assert.equal(new Set(links).size, links.length);
          assert.equal(
            await page
              .locator('link[rel="modulepreload"][href^="/assets/react-"]')
              .getAttribute("fetchpriority"),
            "low",
          );
          for (const name of [
            "pendingLogoutWipeBootstrap",
            "logoutOrchestrator",
            "sessionAuth",
            "initialRequests",
            "startup",
          ]) {
            assert.ok(
              links.some((href) => href?.startsWith(`/assets/${name}-`)),
              name,
            );
          }
          await page.waitForFunction(() =>
            Array.from(
              document.querySelectorAll('link[rel="modulepreload"]'),
            ).every(
              (link) =>
                link instanceof HTMLLinkElement &&
                performance.getEntriesByName(link.href).length,
            ),
          );
          assert.deepEqual(requests, []);
          assert.ok(
            !resources.some((path) =>
              /^\/assets\/(src-|board-|connection-|gameController-|gameAssets)/.test(
                path,
              ),
            ),
          );
          assert.equal(
            await page.evaluate(() => localStorage.getItem("username")),
            "retired",
          );
        } finally {
          release.resolve();
        }
        await assertBoardAcceptsInput(page);
        assertBundledBootstrap(requests);
        assert.equal(
          await page.evaluate(() => localStorage.getItem("username")),
          null,
        );
      },
      {
        beforeNavigate: async (page) => {
          await page.addInitScript(() =>
            localStorage.setItem("username", "retired"),
          );
          await page.route("https://api.mons.link/release", async (route) => {
            checking.resolve();
            await release.promise;
            await route.fallback();
          });
        },
      },
    );
  },
);

test(
  "logout synchronization is active while the startup module downloads",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    const startup = deferred();
    const requested = deferred();
    await fixture(
      async ({ page, requests }) => {
        try {
          await withinDeadline(requested.promise);
          await page.waitForFunction(
            () => performance.getEntriesByName("mons-link-logout-sync").length,
          );
          assert.deepEqual(requests, []);
        } finally {
          startup.resolve();
        }
        await assertBoardAcceptsInput(page);
      },
      {
        beforeNavigate: async (page) => {
          await page.addInitScript(() => {
            window.BroadcastChannel = class extends BroadcastChannel {
              constructor(/** @type {string} */ name) {
                super(name);
                queueMicrotask(() => {
                  if (this.onmessage) performance.mark(name);
                });
              }
            };
          });
          await page.route(
            /\/(?:src\/services\/initialRequests\.ts|assets\/startup-[^/]+\.js)$/,
            async (route) => {
              requested.resolve();
              await startup.promise;
              await route.fallback();
            },
          );
        },
      },
    );
  },
);

test(
  "production loads the saved pieces while the main app is still downloading",
  { skip: benchmark || !process.env.MONS_LOADING_BUILD, timeout: 60_000 },
  async () => {
    const app = deferred();
    await fixture(
      async ({ page, resources }) => {
        try {
          await page.waitForFunction(() =>
            performance
              .getEntriesByType("resource")
              .some(({ name }) => name.includes("/gameAssetsOriginal-")),
          );
          assert.equal(await page.locator("#monsboard").count(), 0);
          assert.ok(
            !resources.some((path) =>
              /gameAssetsPixel|gameAssetsPangchiu/.test(path),
            ),
          );
        } finally {
          app.resolve();
        }
        await assertBoardAcceptsInput(page);
        assert.equal(
          resources.filter((path) => path.includes("/gameAssetsOriginal-"))
            .length,
          1,
        );
      },
      {
        beforeNavigate: async (page) => {
          await page.addInitScript(
            (key) => localStorage.setItem(key, '"Original"'),
            applicationStorageKey("preferredAssetsSet"),
          );
          await page.route(/\/assets\/src-[^/]+\.js$/, async (route) => {
            await app.promise;
            await route.fallback();
          });
        },
      },
    );
  },
);

test(
  "game bootstrap starts before board assets and is adopted once",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({
        page,
        requests,
        sockets,
        coreSocketsReady,
        resources,
        assetsGate,
        selectedAssetsRequested,
        bootstrapRequested,
      }) => {
        await withinDeadline(
          Promise.all([
            selectedAssetsRequested.promise,
            bootstrapRequested.promise,
          ]),
        ).catch((error) => {
          throw new Error(
            JSON.stringify({ requests, resources: resources.slice(-20) }),
            { cause: error },
          );
        });
        assert.equal(await page.locator("#monsboard").count(), 0);
        assetsGate.resolve();
        await assertBoardAcceptsInput(page);
        await withinDeadline(coreSocketsReady);
        assertBundledBootstrap(requests);
        assert.deepEqual(sockets, [
          `wss://api.mons.link/invites/${inviteId}/matches/${inviteId}/live`,
        ]);
        assert.equal(
          requests.some(
            ({ path }) =>
              path === "/matches/snapshot" ||
              path.endsWith("/metadata") ||
              path.endsWith("/presentation") ||
              path.endsWith("/wagers") ||
              path.endsWith("/snapshot"),
          ),
          false,
        );
      },
      { holdAssets: true, healthyCoreSockets: true },
    );
  },
);

test(
  "a populated game accepts input while wagers, profiles and sockets remain unresolved",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({
        page,
        bootstrapRequested,
        bootstrapGate,
        requests,
        resources,
        wagersRequested,
        profilesRequested,
        sockets,
      }) => {
        await withinDeadline(bootstrapRequested.promise);
        await page.waitForSelector("#monsboard");
        assert.equal(await page.locator("#itemsLayer .item").count(), 0);
        assert.deepEqual(
          resources.filter((path) =>
            /gameAssetsOriginal|gameAssetsPangchiu|monsSprites|IslandButton|particle-effects|\/boards\/backgrounds\/thumbs\//.test(
              path,
            ),
          ),
          [],
        );
        bootstrapGate.resolve();
        await assertBoardAcceptsInput(page);
        await withinDeadline(
          Promise.all([wagersRequested.promise, profilesRequested.promise]),
        );
        assert.ok(sockets.length > 0);
        assertBundledBootstrap(requests);
      },
      { holdBootstrap: true },
    );
  },
);

test(
  "spectator installs both sides without enabling player input",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, requests }) => {
        await page.waitForFunction(
          () => window.loadingProbe.populated !== null,
        );
        await page
          .locator('.board-rect[x="500"][y="1000"]')
          .dispatchEvent("click");
        assert.equal(await page.locator("#highlightsLayer > *").count(), 0);
        assert.equal(
          await page.evaluate(
            () =>
              performance.getEntriesByName("main-game:interaction-ready")
                .length,
          ),
          0,
        );
        assertBundledBootstrap(requests);
        assert.equal(
          requests.some(({ path }) => path.endsWith("/snapshot")),
          false,
        );
      },
      { spectator: true, healthyCoreSockets: true },
    );
  },
);

test(
  "a spectator sees Finished when opening a completed event game",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page }) => {
        await page.getByText("5", { exact: true }).waitFor();
        const status = page.getByRole("button", {
          name: /^(Watching|Finished)$/,
        });
        await status.waitFor();
        assert.deepEqual(await status.allTextContents(), ["Finished"]);
      },
      {
        spectator: true,
        healthyCoreSockets: true,
        initialMetadata: { eventId: "NN3eRzoZo80", eventOwned: true },
        initialMatch: canonicalScoreMatchPair(),
      },
    );
  },
);

function hasPendingMoveJournal() {
  return Object.keys(sessionStorage).some((key) =>
    key.includes(":pending-moves:"),
  );
}

/** @param {number} [deadlineAtMs] */
function timerMatch(deadlineAtMs) {
  const hostMatch = whiteOpening(
    [3, 4, 5, 6, 7].map((column) => `l10,${column};l9,${column}`),
  );
  if (deadlineAtMs !== undefined)
    hostMatch.timer = { state: "running", turnNumber: 2, deadlineAtMs };
  return { hostMatch };
}

test(
  "a wake unlocks an expired victory claim without a snapshot or a timeout callback",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    const deadline = Date.now() + 60_000;
    await fixture(
      async ({ page, coreSocketsReady }) => {
        await withinDeadline(coreSocketsReady);
        const claim = page.getByRole("button", {
          name: "Claim Victory",
          exact: true,
        });
        await page
          .getByRole("button", { name: "Timer", exact: true })
          .waitFor();
        await page.clock.setFixedTime(deadline + 1);
        assert.equal(await claim.count(), 0);
        await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
        await claim.click({ timeout: 3000 });
        const [request] = await Promise.all([
          page.waitForRequest("**/matches/timer/claim"),
          page.getByText("Claim Victory", { exact: true }).click(),
        ]);
        assert.equal(request.method(), "POST");
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        assert.equal(await claim.isDisabled(), true);
      },
      {
        healthyCoreSockets: true,
        holdMatchSnapshots: true,
        initialMatch: timerMatch(deadline),
      },
    );
  },
);

for (const resync of [false, true]) {
  test(
    resync
      ? "synchronizing a clock after reconnect cannot count the same cooldown time twice"
      : "a same-round reconnect preserves elapsed timer cooldown after the device clock moves backward",
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      await fixture(
        async ({ page, coreSocketsReady, reconnectHost }) => {
          await withinDeadline(coreSocketsReady);
          const timer = page.getByRole("button", {
            name: "Timer",
            exact: true,
          });
          await timer.waitFor();
          await page.clock.fastForward(15_000);
          await page.clock.setSystemTime(
            await page.evaluate(() => Date.now() - 30_000),
          );
          await reconnectHost();
          assert.equal(await timer.isDisabled(), true);
          await page.clock.fastForward(45_000);
          if (resync) {
            await page.clock.setSystemTime(
              await page.evaluate(() => Date.now() + 30_000),
            );
            await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          }
          assert.equal(await timer.isDisabled(), true);
          await page.clock.fastForward(MATCH_TIMER_DURATION_MS - 60_000 + 1);
          assert.equal(await timer.isEnabled(), true);
        },
        {
          healthyCoreSockets: true,
          initialMatch: timerMatch(),
          beforeNavigate: (page) => page.clock.install(),
        },
      );
    },
  );
}

for (const skew of [-300_000, 30_000]) {
  test(
    `synchronizing a ${skew < 0 ? "slow" : "fast"} clock keeps the countdown and claim on the same deadline`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      const start = Date.now();
      const deadline = start + MATCH_TIMER_DURATION_MS + 500;
      await fixture(
        async ({ page, coreSocketsReady }) => {
          await withinDeadline(coreSocketsReady);
          const claim = page.getByRole("button", {
            name: "Claim Victory",
            exact: true,
          });
          await page.getByText(/^\d+s$/).waitFor({ timeout: 4000 });
          await page.clock.setFixedTime(start + 10_000);
          await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          await page.getByText(/^80s$/).waitFor({ timeout: 3000 });
          assert.equal(await claim.count(), 0);
          await page.clock.setFixedTime(deadline);
          await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          await claim.waitFor({ timeout: 3000 });
          assert.equal(await claim.isEnabled(), true);
        },
        {
          beforeNavigate: (page) => page.clock.setFixedTime(start + skew),
          healthyCoreSockets: true,
          initialMatch: timerMatch(deadline),
        },
      );
    },
  );
}

for (const skew of [30_000, MATCH_TIMER_DURATION_MS]) {
  test(
    `correcting a clock ${skew / 1000}s ahead keeps the hourglass in sync with the running timer`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      await fixture(
        async ({ page, coreSocketsReady, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          await page
            .getByRole("button", { name: "Timer", exact: true })
            .waitFor();
          const paused = await page.evaluate(() => Date.now() + 1_000);
          await page.clock.pauseAt(paused);
          const start = paused - skew;
          const deadline = start + MATCH_TIMER_DURATION_MS + 500;
          publishMatch({ revision: 2, ...timerMatch(deadline) });
          await page.clock.runFor(100);
          await page
            .getByText(`${(MATCH_TIMER_DURATION_MS - skew) / 1000}s`, {
              exact: true,
            })
            .waitFor({ timeout: 3000 });

          await page.clock.setSystemTime(start + 10_000);
          await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          await page.clock.fastForward(61_000);
          await page.clock.runFor(100);
          await page
            .getByText("19s", { exact: true })
            .waitFor({ timeout: 3000 });
          const top = Number(
            await page.locator("#top-sand-clip rect").getAttribute("height"),
          );
          const bottom = Number(
            await page.locator("#bottom-sand-clip rect").getAttribute("height"),
          );
          const remainingMs = (MATCH_TIMER_DURATION_MS * top) / (top + bottom);
          assert.equal(Math.floor(remainingMs / 1000), 19);
          const claim = page.getByRole("button", {
            name: "Claim Victory",
            exact: true,
          });
          assert.equal(await claim.count(), 0);
          await page.clock.fastForward(19_500);
          await claim.waitFor({ timeout: 3000 });
          assert.equal(await claim.isEnabled(), true);
        },
        {
          beforeNavigate: (page) => page.clock.install(),
          healthyCoreSockets: true,
          initialMatch: timerMatch(),
        },
      );
    },
  );
}

for (const claim of [false, true]) {
  const label = claim ? "Claim Victory" : "Timer";
  const confirmation = claim ? label : "Start a Timer";
  const endpoint = claim ? "/matches/timer/claim" : "/matches/timer/start";
  test(
    `keyboard confirmation in move history leaves ${label} available on return`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      await fixture(
        async ({ page, coreSocketsReady, requests }) => {
          await withinDeadline(coreSocketsReady);
          const button = page.getByRole("button", { name: label, exact: true });
          await button.waitFor();
          if (!claim) {
            await page.clock.setFixedTime(
              Date.now() + MATCH_TIMER_DURATION_MS + 1000,
            );
            await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          }
          const history = await openHistoryAt(page, 1);
          const confirm = page.getByText(confirmation, { exact: true });
          await button.press("Enter");
          await confirm.press("Enter");
          await confirm.waitFor({ state: "hidden" });
          await history.click();
          assert.equal(
            requests.some(({ path }) => path === endpoint),
            false,
          );
          assert.equal(await button.isEnabled(), true);
          await button.click();
          await confirm.waitFor();
        },
        {
          healthyCoreSockets: true,
          initialMatch: timerMatch(claim ? Date.now() - 5000 : undefined),
        },
      );
    },
  );

  test(
    `${label} can be retried after a failed request without a new match revision`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      const url = `**${endpoint}`;
      const initialMatch = timerMatch(claim ? Date.now() - 5000 : undefined);
      await fixture(
        async ({ page, coreSocketsReady, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          const button = page.getByRole("button", { name: label, exact: true });
          await button.waitFor();
          const retryAt = Date.now() + MATCH_TIMER_DURATION_MS + 1000;
          if (!claim) {
            await page.clock.setFixedTime(retryAt);
            await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          }
          const confirm = page.getByText(confirmation, {
            exact: true,
          });
          await button.click();
          const [response] = await Promise.all([
            page.waitForResponse(url),
            confirm.click(),
          ]);
          assert.equal(response.status(), 503);
          await page.route(url, (route) =>
            route.fulfill({
              json: claim
                ? { ok: true }
                : {
                    ok: true,
                    timer: {
                      state: "running",
                      turnNumber: 2,
                      deadlineAtMs: retryAt + MATCH_TIMER_DURATION_MS,
                    },
                    duration: MATCH_TIMER_DURATION_MS,
                  },
            }),
          );
          await button.click({ timeout: 4000 });
          const [retry] = await Promise.all([
            page.waitForResponse(url),
            confirm.click(),
          ]);
          assert.equal(retry.status(), 200);
          if (claim) {
            publishMatch({
              revision: 2,
              hostMatch: {
                ...initialMatch.hostMatch,
                timer: { state: "finished" },
              },
            });
            await page
              .getByRole("button", { name: "Play Again", exact: true })
              .waitFor();
          } else await page.getByText(/^\d+s$/).waitFor();
        },
        {
          healthyCoreSockets: true,
          holdExtras: false,
          initialMatch,
        },
      );
    },
  );
}

/** @param {import("playwright").Page} page */
async function holdMatchRepair(page, matchId = inviteId) {
  /** @type {PromiseWithResolvers<import("playwright").Route>} */
  const repair = Promise.withResolvers();
  await page.route(
    `**/invites/${inviteId}/matches/${matchId}/snapshot`,
    (route) => repair.resolve(route),
    { times: 1 },
  );
  return {
    requested: repair.promise,
    async respond(/** @type {Partial<MatchSnapshot>} */ update) {
      const route = await repair.promise;
      assert.equal(route.request().method(), "GET");
      await route.fulfill({
        json: { ok: true, snapshot: { ...match, matchId, ...update } },
      });
    },
  };
}

function claimedTurn() {
  const { hostMatch: black, guestMatch: white } = manaTurn(4);
  /** @type {ReturnType<typeof record>} */
  const hostMatch = {
    ...white,
    version: 2,
    timer: { state: "running", turnNumber: 2, deadlineAtMs: Date.now() - 5000 },
  };
  /** @type {ReturnType<typeof record>} */
  const ended = { ...hostMatch, timer: { state: "finished" } };
  return { hostMatch, ended, guestMatch: { ...black, version: 2 } };
}

/** @param {import("playwright").Page} page */
async function acknowledgeTimerClaim(page, matchId = inviteId) {
  await page.route("**/matches/timer/claim", (route) =>
    route.fulfill({ json: { ok: true } }),
  );
  await page
    .getByRole("button", { name: "Claim Victory", exact: true })
    .click();
  const repair = await holdMatchRepair(page, matchId);
  await page.getByText("Claim Victory", { exact: true }).click();
  await withinDeadline(repair.requested, 4000);
  await page
    .getByRole("button", { name: "Resign", exact: true })
    .waitFor({ state: "hidden", timeout: 4000 });
  return repair;
}

/** @param {import("playwright").Page} page */
async function assertResultPending(page) {
  const controls = page.getByRole("button", {
    name: /^(Timer|Claim Victory|Resign|Play Again|Bot|Undo)$/,
  });
  await controls.first().waitFor({ state: "hidden", timeout: 2000 });
  assert.equal(await page.getByText(/^\d+s$/).isVisible(), false);
}

/** @param {import("playwright").Page} page */
async function assertCanProposeRematch(page) {
  await Promise.all([
    page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        request.url().endsWith("/rematches/propose"),
      { timeout: 4000 },
    ),
    page
      .getByRole("button", { name: "Play Again", exact: true })
      .click({ timeout: 4000 }),
  ]);
}

for (const scenario of ["player", "spectator", "reopen"]) {
  const reopen = scenario === "reopen";
  test(
    reopen
      ? "reopening an invite after going home does not inherit a stalled result retry"
      : `a ${scenario} can retry loading a surrender when the first turn is incomplete`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      const { hostMatch: black, guestMatch: white } = manaTurn(4);
      const hostMatch = whiteOpening(
        white.flatMovesString.split("-").slice(0, -1),
      );
      const guestMatch = { ...black, version: 2 };
      guestMatch.status = "surrendered";
      await fixture(
        async ({ page, coreSocketsReady }) => {
          await withinDeadline(coreSocketsReady);
          const retry = page.getByRole("button", {
            name: "Retry Loading Result",
            exact: true,
          });
          await retry.waitFor({ timeout: 7000 });
          await assertResultPending(page);
          if (reopen) await navigateWithinApp(page, "/");
          const repair = await holdMatchRepair(page);
          if (reopen) await navigateWithinApp(page, "/" + inviteId);
          else await retry.click();
          await withinDeadline(repair.requested, reopen ? 4000 : 2500);
          await retry.waitFor({ state: "hidden" });
          await assertResultPending(page);
          await repair.respond({
            revision: 2,
            hostMatch: { ...white, version: 2 },
            guestMatch,
          });
          await page
            .locator('image[href$="/resign_1.webp"]')
            .waitFor({ state: "attached", timeout: 4000 });
          await page
            .locator(
              '#itemsLayer [data-asset-type="drainerB"][x="600"][y="100"]',
            )
            .waitFor({ timeout: 4000 });
          assert.equal(await retry.count(), 0);
          if (reopen) await assertCanProposeRematch(page);
        },
        {
          spectator: scenario === "spectator",
          healthyCoreSockets: true,
          initialMatch: { hostMatch, guestMatch },
        },
      );
    },
  );
}

for (const { name, lost, reconnect, duringRead } of [
  {
    name: "a lost timer claim repairs a partial HTTP result without a socket update",
    lost: true,
  },
  {
    name: "a successful timer claim after a same-round reconnect refreshes the replacement board",
    reconnect: true,
  },
  {
    name: "a lost timer claim after a same-round reconnect repairs the replacement board",
    reconnect: true,
    lost: true,
  },
  {
    name: "a same-round reconnect during claim recovery requests a fresh final pair",
    reconnect: true,
    lost: true,
    duringRead: true,
  },
]) {
  test(
    name,
    {
      skip:
        benchmark || (!!reconnect && Boolean(process.env.MONS_LOADING_BUILD)),
      timeout: 30_000,
    },
    async () => {
      const { hostMatch, guestMatch, ended } = claimedTurn();
      await fixture(
        async ({ page, coreSocketsReady, reconnectHost }) => {
          await withinDeadline(coreSocketsReady);
          /** @type {PromiseWithResolvers<import("playwright").Route>} */
          const submitted = Promise.withResolvers();
          await page.route("**/matches/timer/claim", (route) =>
            submitted.resolve(route),
          );
          await page
            .getByRole("button", { name: "Claim Victory", exact: true })
            .click();
          await page.getByText("Claim Victory", { exact: true }).click();
          const post = await withinDeadline(submitted.promise, 4000);
          if (reconnect && !duringRead) await reconnectHost();
          let repair = await holdMatchRepair(page);
          if (lost) {
            await post.abort();
            await withinDeadline(repair.requested, 4000);
            if (duringRead) await reconnectHost();
            const partial = repair;
            repair = await holdMatchRepair(page);
            await partial.respond({
              revision: 2,
              hostMatch: ended,
              guestMatch: duringRead ? guestMatch : null,
            });
          } else await post.fulfill({ json: { ok: true } });
          await withinDeadline(repair.requested, 4000);
          await assertResultPending(page);
          await repair.respond({
            revision: lost && !duringRead ? 3 : 2,
            hostMatch: ended,
            guestMatch,
          });
          await page
            .getByRole("button", { name: "Play Again", exact: true })
            .waitFor({ timeout: 4000 });
          await page
            .locator(
              '#itemsLayer [data-asset-type="drainerB"][x="600"][y="100"]',
            )
            .waitFor({ timeout: 4000 });
        },
        { healthyCoreSockets: true, initialMatch: { hostMatch } },
      );
    },
  );
}

for (const scenario of ["lost", "successful", "reconnect"]) {
  const reconnect = scenario === "reconnect";
  test(
    reconnect
      ? "a same-round reconnect cannot finish a claim with shorter opponent history"
      : `a timer claim keeps repairing a stale opponent history without a wake after a ${scenario} response`,
    {
      skip: benchmark || (reconnect && Boolean(process.env.MONS_LOADING_BUILD)),
      timeout: 30_000,
    },
    async () => {
      const { hostMatch, guestMatch, ended } = claimedTurn();
      await fixture(
        async ({ page, coreSocketsReady, reconnectHost }) => {
          await withinDeadline(coreSocketsReady);
          const drainer = '#itemsLayer [data-asset-type="drainerB"]';
          const previous = page.locator(`${drainer}[x="600"][y="100"]`);
          await previous.waitFor();
          let stale;
          if (scenario === "lost") {
            stale = await holdMatchRepair(page);
            await page.route("**/matches/timer/claim", (route) =>
              route.abort(),
            );
            await page
              .getByRole("button", { name: "Claim Victory", exact: true })
              .click();
            await page.getByText("Claim Victory", { exact: true }).click();
          } else {
            stale = await acknowledgeTimerClaim(page);
            if (reconnect) {
              stale = await holdMatchRepair(page);
              await reconnectHost();
            }
          }
          await withinDeadline(stale.requested, 4000);
          const fresh = await holdMatchRepair(page);
          await stale.respond({
            revision: 2,
            hostMatch: ended,
            guestMatch: record("black"),
          });
          await withinDeadline(fresh.requested, 4000);
          await assertResultPending(page);
          assert.equal(await previous.isVisible(), true);
          await fresh.respond({
            revision: 3,
            hostMatch: ended,
            guestMatch: { ...manaTurn(3).hostMatch, version: 2 },
          });
          await page
            .getByRole("button", { name: "Play Again", exact: true })
            .waitFor({ timeout: 4000 });
          await page
            .locator(`${drainer}[x="500"][y="200"]`)
            .waitFor({ timeout: 4000 });
        },
        { healthyCoreSockets: true, initialMatch: { hostMatch, guestMatch } },
      );
    },
  );
}

for (const whileArchived of [false, true])
  test(
    `returning from an archive keeps controls hidden when the final timer claim arrives ${whileArchived ? "before" : "after"} returning`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      const matchId = `${inviteId}1`;
      const { hostMatch } = timerMatch(Date.now() - 5000);
      await fixture(
        async ({ page, coreSocketsReady }) => {
          await withinDeadline(coreSocketsReady);
          const repair = await acknowledgeTimerClaim(page, matchId);
          const rounds = page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button");
          const live = page.locator(
            '#itemsLayer [data-asset-type="drainer"][x="500"][y="900"]',
          );
          await live.waitFor();
          await rounds.first().click();
          await live.waitFor({ state: "detached", timeout: 4000 });
          const confirm = async () => {
            const [result] = await Promise.all([
              page.waitForResponse(
                `**/invites/${inviteId}/matches/${matchId}/snapshot`,
              ),
              repair.respond({
                revision: 2,
                hostMatch: { ...hostMatch, timer: { state: "finished" } },
              }),
            ]);
            await result.finished();
          };
          if (whileArchived) {
            await confirm();
            await assertResultPending(page);
          }
          await rounds.nth(1).click();
          await live.waitFor({ timeout: 4000 });
          if (!whileArchived) {
            await assertResultPending(page);
            await confirm();
          }
          await page
            .getByRole("button", { name: "Play Again", exact: true })
            .waitFor({ timeout: 4000 });
        },
        { ...rematchWithArchive, initialMatch: { matchId, hostMatch } },
      );
    },
  );

/** @param {import("playwright").Page} page */
async function holdTimerStart(page) {
  const button = page.getByRole("button", { name: "Timer", exact: true });
  await button.waitFor();
  const now = Date.now() + MATCH_TIMER_DURATION_MS + 1000;
  await page.clock.setFixedTime(now);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const url = "**/matches/timer/start";
  /** @type {PromiseWithResolvers<import("playwright").Route>} */
  const start = Promise.withResolvers();
  await page.route(url, (route) => start.resolve(route));
  await button.click();
  await page.getByText("Start a Timer", { exact: true }).click();
  const post = await withinDeadline(start.promise, 4000);
  return {
    now,
    async respond(/** @type {number} */ deadline) {
      const [response] = await Promise.all([
        page.waitForResponse(url),
        post.fulfill({
          json: {
            ok: true,
            timer: timerMatch(deadline).hostMatch.timer,
            duration: MATCH_TIMER_DURATION_MS,
          },
        }),
      ]);
      await response.finished();
      await page.evaluate(() => new Promise(requestAnimationFrame));
    },
  };
}

for (const before of [false, true]) {
  test(
    `a timer start acknowledged ${before ? "before" : "after"} a same-round reconnect keeps the server deadline`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      await fixture(
        async ({ page, coreSocketsReady, reconnectHost }) => {
          await withinDeadline(coreSocketsReady);
          const start = await holdTimerStart(page);
          const deadline = start.now + MATCH_TIMER_DURATION_MS;
          if (before) await start.respond(deadline);
          await reconnectHost();
          if (!before) await start.respond(deadline);
          await page.getByText(/^\d+s$/).waitFor({ timeout: 4000 });
          const claim = page.getByRole("button", {
            name: "Claim Victory",
            exact: true,
          });
          assert.equal(await claim.count(), 0);
          await page.clock.setFixedTime(deadline + 1);
          await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          await claim.waitFor({ timeout: 3000 });
          assert.equal(await claim.isEnabled(), true);
        },
        { healthyCoreSockets: true, initialMatch: timerMatch() },
      );
    },
  );
}

test(
  "a late timer start cannot restore controls after a successful claim",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        const start = await holdTimerStart(page);
        const deadline = start.now - 1;
        const { hostMatch } = timerMatch(deadline);
        publishMatch({ revision: 2, hostMatch });
        const repair = await acknowledgeTimerClaim(page);
        await start.respond(deadline);
        await assertResultPending(page);
        await repair.respond({
          revision: 3,
          hostMatch: { ...hostMatch, timer: { state: "finished" } },
        });
        await page
          .getByRole("button", { name: "Play Again", exact: true })
          .waitFor({ timeout: 4000 });
      },
      { healthyCoreSockets: true, initialMatch: timerMatch() },
    );
  },
);

for (const { name, partial, success } of [
  {
    name: "a lost timer claim response is confirmed by the match snapshot without a socket update",
  },
  {
    name: "a lost timer claim uses a newer snapshot after a partial socket update",
    partial: true,
  },
  {
    name: "a successful timer claim replays a missed move from the confirming snapshot without a socket update",
    success: true,
  },
  {
    name: "a successful timer claim waits for the missing final move before showing victory",
    partial: true,
    success: true,
  },
]) {
  test(name, { skip: benchmark, timeout: 30_000 }, async () => {
    const { hostMatch, guestMatch, ended } = claimedTurn();
    await fixture(
      async ({ page, coreSocketsReady, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        const claim = page.getByRole("button", {
          name: "Claim Victory",
          exact: true,
        });
        const again = page.getByRole("button", {
          name: "Play Again",
          exact: true,
        });
        const victory = page.locator('image[href$="/victory.webp"]');
        await claim.click();
        const repair = await holdMatchRepair(page);
        const url = "**/matches/timer/claim";
        /** @type {PromiseWithResolvers<import("playwright").Route>} */
        const submitted = Promise.withResolvers();
        let attempts = 0;
        await page.route(url, (route) => {
          attempts++;
          submitted.resolve(route);
        });
        await page.getByText("Claim Victory", { exact: true }).click();
        const post = await withinDeadline(submitted.promise, 4000);
        assert.equal(post.request().method(), "POST");
        if (!success) {
          await post.abort();
          await withinDeadline(repair.requested, 4000);
          assert.equal(await claim.isDisabled(), true);
        }
        if (partial) {
          const partialRead = page.waitForRequest(
            `**/invites/${inviteId}/matches/${inviteId}/snapshot`,
            { timeout: 4000 },
          );
          publishMatch({ revision: 2, hostMatch: ended, guestMatch: null });
          await partialRead;
        }
        if (success) {
          const [response] = await Promise.all([
            page.waitForResponse(url),
            post.fulfill({ json: { ok: true } }),
          ]);
          await response.finished();
          await withinDeadline(repair.requested, 4000);
          await page
            .getByRole("button", { name: "Resign", exact: true })
            .waitFor({ state: "hidden", timeout: 4000 });
        }
        assert.equal(await again.count(), 0);
        assert.equal(await victory.count(), 0);
        await repair.respond({
          revision: partial ? 3 : 2,
          hostMatch: ended,
          guestMatch,
        });
        await again.waitFor({ timeout: 4000 });
        await victory.waitFor({ state: "attached", timeout: 4000 });
        await page
          .locator('#itemsLayer [data-asset-type="drainerB"][x="600"][y="100"]')
          .waitFor({ timeout: 4000 });
        assert.equal(await claim.count(), 0);
        assert.equal(attempts, 1);
        await page
          .getByRole("button", { name: "Move History", exact: true })
          .click();
        await page.getByText("6.", { exact: true }).waitFor({ timeout: 4000 });
      },
      {
        healthyCoreSockets: true,
        holdMatchSnapshots: true,
        initialMatch: { hostMatch },
      },
    );
  });
}

for (const spectator of [true, false]) {
  test(
    `a ${spectator ? "spectator" : "player"} repairs a stale opponent history without a local claim`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      const { hostMatch, guestMatch, ended } = claimedTurn();
      /** @type {ReturnType<typeof record>} */
      const final = spectator ? ended : { ...hostMatch, status: "surrendered" };
      await fixture(
        async ({ page, coreSocketsReady, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          const drainer = '#itemsLayer [data-asset-type="drainerB"]';
          await page.locator(`${drainer}[x="600"][y="100"]`).waitFor();
          const marker = page.locator(
            `image[href$="/${spectator ? "victory" : "resign_1"}.webp"]`,
          );
          const repair = await holdMatchRepair(page);
          publishMatch({
            revision: 2,
            hostMatch: final,
            guestMatch: record("black"),
          });
          await withinDeadline(repair.requested, 4000);
          await assertResultPending(page);
          assert.equal(await marker.count(), 0);
          await repair.respond({
            revision: 3,
            hostMatch: final,
            guestMatch: { ...manaTurn(3).hostMatch, version: 2 },
          });
          await marker.waitFor({ state: "attached", timeout: 4000 });
          await page
            .locator(`${drainer}[x="500"][y="200"]`)
            .waitFor({ timeout: 4000 });
        },
        {
          spectator,
          healthyCoreSockets: true,
          initialMatch: { hostMatch, guestMatch },
        },
      );
    },
  );
}

test(
  "a surrender from another tab includes the player's last move before Play Again",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        await page
          .getByRole("button", { name: "Resign", exact: true })
          .waitFor();
        publishMatch({
          revision: 2,
          hostMatch: { ...whiteOpening(["l10,5;l9,4"]), status: "surrendered" },
        });
        await page
          .locator('image[href$="/resign_1.webp"]')
          .waitFor({ state: "attached", timeout: 4000 });
        await page
          .locator('#itemsLayer [data-asset-type="drainer"][x="400"][y="900"]')
          .waitFor({ timeout: 4000 });
        await assertCanProposeRematch(page);
      },
      { healthyCoreSockets: true },
    );
  },
);

for (const surrender of [false, true]) {
  test(
    `an opponent's ${surrender ? "surrender" : "timer victory"} blocks local moves while the player's history is missing`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      const guestMatch = record("black");
      if (surrender) guestMatch.status = "surrendered";
      else guestMatch.timer = { state: "finished" };
      let submissions = 0;
      await fixture(
        async ({ page, coreSocketsReady, publishMatch, requests }) => {
          await withinDeadline(coreSocketsReady);
          await page
            .getByRole("button", { name: "Resign", exact: true })
            .waitFor();
          const repair = await holdMatchRepair(page);
          publishMatch({ revision: 2, hostMatch: null, guestMatch });
          await withinDeadline(repair.requested, 4000);
          await page.locator('.board-rect[x="500"][y="1000"]').click();
          await page.locator('.board-rect[x="400"][y="900"]').click();
          assert.equal(await page.evaluate(hasPendingMoveJournal), false);
          await assertResultPending(page);
          await repair.respond({
            revision: 3,
            hostMatch: whiteOpening(["l10,5;l9,5"]),
            guestMatch,
          });
          await page
            .getByRole("button", { name: "Play Again", exact: true })
            .waitFor({ timeout: 4000 });
          await page
            .locator(
              '#itemsLayer [data-asset-type="drainer"][x="500"][y="900"]',
            )
            .waitFor({ timeout: 4000 });
          assert.equal(submissions, 0);
          assert.ok(!requests.some(({ path }) => path === "/matches/move"));
        },
        {
          healthyCoreSockets: true,
          onMove() {
            submissions++;
          },
        },
      );
    },
  );

  test(
    `a player waits for the opponent's final move before showing a ${surrender ? "surrender" : "timer victory"}`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      const { hostMatch, guestMatch } = claimedTurn();
      await fixture(
        async ({ page, coreSocketsReady, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          const history = page.getByRole("button", {
            name: "Move History",
            exact: true,
          });
          await page
            .getByRole("button", { name: "Claim Victory", exact: true })
            .waitFor();
          const again = page.getByRole("button", {
            name: "Play Again",
            exact: true,
          });
          const marker = page.locator(
            `image[href$="/${surrender ? "resign_1" : "victory"}.webp"]`,
          );
          const repair = await holdMatchRepair(page);
          /** @type {MatchSnapshot["hostMatch"]} */
          const ended = surrender
            ? { ...hostMatch, status: "surrendered" }
            : { ...hostMatch, timer: { state: "finished" } };
          publishMatch({ revision: 2, hostMatch: ended, guestMatch: null });
          await withinDeadline(repair.requested, 4000);
          await assertResultPending(page);
          assert.equal(await marker.count(), 0);
          await repair.respond({
            revision: 3,
            hostMatch: ended,
            guestMatch,
          });
          await again.waitFor({ timeout: 4000 });
          await marker.waitFor({ state: "attached", timeout: 4000 });
          await history.click();
          await page
            .getByText("6.", { exact: true })
            .waitFor({ timeout: 4000 });
        },
        { healthyCoreSockets: true, initialMatch: { hostMatch } },
      );
    },
  );
}

test(
  "a spectator waits for the missing player's moves before showing a timer victory",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    const { game, hostMatch: black, guestMatch: white } = manaTurn(0);
    const endTurn = "l4,7;l3,8";
    assert.equal(game.playFen(endTurn).kind, "complete");
    await fixture(
      async ({ page, coreSocketsReady, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        const history = page.getByRole("button", {
          name: "Move History",
          exact: true,
        });
        await history.waitFor();
        const victory = page.locator('image[href$="/victory.webp"]');
        const repair = page.waitForRequest(
          `**/invites/${inviteId}/matches/${inviteId}/snapshot`,
        );
        publishMatch({
          revision: 2,
          hostMatch: null,
          guestMatch: {
            ...black,
            version: 2,
            fen: game.toFen(),
            flatMovesString: `${black.flatMovesString}-${endTurn}`,
            timer: { state: "finished" },
          },
        });
        await repair;
        assert.equal(await victory.count(), 0);
        publishMatch({ revision: 3, hostMatch: { ...white, version: 2 } });
        await victory.waitFor({ state: "attached", timeout: 4000 });
        await history.click();
        await page.getByText("11.", { exact: true }).waitFor({ timeout: 4000 });
      },
      { spectator: true, healthyCoreSockets: true, holdMatchSnapshots: true },
    );
  },
);

for (const spectator of [true, false]) {
  test(
    `a ${spectator ? "spectator" : "player with a pending move"} catches up on both sides and returns from history to a timer victory`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      const { game, guestMatch: white, hostMatch: black } = manaTurn(4);
      const sent = deferred();
      await fixture(
        async ({ page, coreSocketsReady, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          await installGameStateProbe(page);
          if (!spectator) {
            await assertBoardAcceptsInput(page);
            await page.locator('.board-rect[x="400"][y="900"]').click();
            await withinDeadline(sent.promise);
            assert.equal(await page.evaluate(hasPendingMoveJournal), true);
          }
          publishMatch({
            revision: 8,
            hostMatch: {
              ...white,
              version: 2,
              timer: {
                state: "running",
                turnNumber: game.turnNumber,
                deadlineAtMs: Date.now() + 60_000,
              },
            },
            guestMatch: { ...black, version: 2 },
          });
          const drainer = '#itemsLayer [data-asset-type="drainerB"]';
          await page.getByText(/^\d+s$/).waitFor();
          await page.locator(`${drainer}[x="600"][y="100"]`).waitFor();
          const live = await page.evaluate(() => window.gameStateProbe());
          assert.equal(await page.evaluate(hasPendingMoveJournal), false);
          assert.equal(live.playerInfo.opponent.timerVisible, true);
          assert.equal(live.playerInfo.player.timerVisible, false);
          assert.equal(live.timer.mode, spectator ? "hidden" : "progressing");

          const history = await openHistoryAt(page, 5);
          publishMatch({
            revision: 10,
            hostMatch: { ...white, version: 2, timer: { state: "finished" } },
            guestMatch: { ...manaTurn(3).hostMatch, version: 2 },
          });
          await page.getByText("7.", { exact: true }).waitFor();
          await page.waitForFunction(
            () => window.gameStateProbe().context.isGameOver,
          );
          assert.equal(
            await page.locator(`${drainer}[y="0"]`).isVisible(),
            true,
          );
          await history.click();
          await page.locator(`${drainer}[x="500"][y="200"]`).waitFor();
          const result = await page.evaluate(() => window.gameStateProbe());
          assert.equal(result.playerInfo.player.endOfGameMarker, "victory");
          assert.equal(result.playerInfo.opponent.timerVisible, false);
          assert.equal(result.context.isWatchOnly, spectator);
        },
        {
          spectator,
          healthyCoreSockets: true,
          onMove() {
            sent.resolve();
          },
        },
      );
    },
  );
}

/** @param {import("playwright").Page} page */
function revokeNextRefresh(page) {
  return page.route(
    "**/auth/session/refresh*",
    (route) =>
      route.fulfill({
        status: 401,
        headers: { "Access-Control-Allow-Origin": "*" },
        json: { ok: false, error: "session-revoked" },
      }),
    { times: 1 },
  );
}

/** @param {import("playwright").Page} page */
async function revokeLoadingSession(page) {
  await revokeNextRefresh(page);
  await page.evaluate(async () => {
    const { sessionAuth } = await import("/src/session/sessionAuth.ts");
    const user = sessionAuth.currentUser;
    if (!user) throw new Error("missing initial login");
    try {
      await user.getIdToken(true);
    } catch (error) {
      if (
        sessionAuth.currentUser !== user &&
        error instanceof Error &&
        "code" in error &&
        error.code === "session-revoked"
      )
        return;
      throw error;
    }
    throw new Error("expected the fixture session to be revoked");
  });
}

for (const { state, optimistic, blackHost, spectator } of [
  { state: "after an optimistic move", optimistic: true },
  { state: "on the opponent's turn", blackHost: true },
  { state: "while watching", spectator: true },
]) {
  test(
    `a replacement spectator receives live moves without input when the session is revoked ${state}`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      const sent = deferred();
      let submissions = 0;
      await fixture(
        async ({
          page,
          coreSocketsReady,
          nextMatchSocket,
          publishMatch,
          requests,
          resources,
        }) => {
          await withinDeadline(coreSocketsReady);
          const drainer = (/** @type {number} */ x, /** @type {number} */ y) =>
            page.locator(
              `#itemsLayer [data-asset-type="drainer"][x="${x}"][y="${y}"]`,
            );
          if (optimistic) {
            await assertBoardAcceptsInput(page);
            await page.locator('.board-rect[x="400"][y="900"]').click();
            await withinDeadline(sent.promise, 3000);
            await drainer(400, 900).waitFor();
          } else {
            await page
              .getByRole("button", {
                name: blackHost ? "Resign" : "Watching",
                exact: true,
              })
              .waitFor();
            await drainer(500, blackHost ? 0 : 1000).waitFor();
          }
          const url = page.url();
          const spectatorUid = "w".repeat(28);
          const ready = nextMatchSocket(spectatorUid);
          await revokeLoadingSession(page);
          await withinDeadline(ready, 3000);
          await page.getByRole("button", { name: "Watching" }).waitFor();
          assert.equal(page.url(), url);
          const recovered = await readReplacementState(page);
          assert.equal(recovered.uid, spectatorUid);
          assert.equal(recovered.loginUid, spectatorUid);
          assert.equal(recovered.context.canWrite, false);
          assert.equal(await drainer(500, 1000).count(), 1);
          assert.equal(await drainer(400, 900).count(), 0);
          for (const name of [
            "Undo",
            "Bot",
            "Resign",
            "Timer",
            "Voice Reaction",
          ])
            assert.equal(
              await page.getByRole("button", { name, exact: true }).count(),
              0,
            );
          const opening = whiteOpening(["l10,5;l9,5"]);
          publishMatch({
            revision: 2,
            ...(blackHost ? { guestMatch: opening } : { hostMatch: opening }),
          });
          await drainer(500, 900).waitFor({ timeout: 3000 });
          assert.equal(submissions, optimistic ? 1 : 0);
          assert.ok(
            !resources.some((path) => path.endsWith("/automoveWorker.ts")),
          );
          assert.ok(
            !requests.some(
              ({ path }) =>
                path === "/invites/join" || path === "/matches/move",
            ),
          );
        },
        {
          healthyCoreSockets: true,
          spectator: !!spectator,
          ...(blackHost
            ? {
                initialMetadata: { hostColor: "black" },
                initialMatch: {
                  hostMatch: record("black"),
                  guestMatch: record("white"),
                },
              }
            : {}),
          onMove() {
            submissions++;
            sent.resolve();
          },
        },
      );
    },
  );
}

test(
  "both tabs recover as spectators when a revoked session clears before its replacement arrives",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({
        page,
        context,
        coreSocketsReady,
        nextMatchSocket,
        requests,
      }) => {
        await withinDeadline(coreSocketsReady);
        const other = await context.newPage();
        const ready = nextMatchSocket();
        await other.goto(page.url(), { waitUntil: "commit" });
        await withinDeadline(ready);
        for (const tab of [page, other])
          await tab
            .getByRole("button", { name: "Resign", exact: true })
            .waitFor();
        const initial = await readReplacementState(page);
        assert.equal(
          (await readReplacementState(other)).sessionId,
          initial.sessionId,
        );

        const requested = deferred();
        const release = deferred();
        await page.route("**/auth/session/anonymous*", async (route) => {
          if (route.request().method() === "POST") {
            requested.resolve();
            await release.promise;
          }
          await route.fallback();
        });
        const spectatorUid = "w".repeat(28);
        const replacementReady = nextMatchSocket(spectatorUid);
        try {
          await revokeLoadingSession(page);
          await withinDeadline(requested.promise, 3000);
          const detached = await other.evaluateHandle(async () => {
            const { sessionAuth } = await import("/src/session/sessionAuth.ts");
            const { connection } =
              await import("/src/connection/connection.ts");
            return () =>
              sessionAuth.currentUser === null &&
              connection.getActiveContextSnapshot() === null;
          });
          await other.waitForFunction((check) => check(), detached);
        } finally {
          release.resolve();
        }

        await withinDeadline(replacementReady, 3000);
        const sessionIds = await Promise.all(
          [page, other].map(async (tab) => {
            await tab
              .getByRole("button", { name: "Watching" })
              .waitFor({ timeout: 3000 });
            const recovered = await readReplacementState(tab);
            assert.equal(recovered.uid, spectatorUid);
            assert.equal(recovered.loginUid, spectatorUid);
            assert.equal(recovered.context.canWrite, false);
            assert.notEqual(recovered.sessionId, initial.sessionId);
            return recovered.sessionId;
          }),
        );
        assert.equal(sessionIds[0], sessionIds[1]);
        assert.equal(
          requests.filter(({ path }) => path === "/auth/session/anonymous")
            .length,
          1,
        );
        assert.ok(!requests.some(({ path }) => path === "/invites/join"));
      },
      { sessionMode: "restored", healthyCoreSockets: true },
    );
  },
);

test(
  "a detached spectator recovers live updates when the sign-in role lookup exhausts retries",
  {
    smoke: true,
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({
        page,
        coreSocketsReady,
        nextMatchSocket,
        publishMatch,
        requests,
      }) => {
        await withinDeadline(coreSocketsReady);
        await page.getByRole("button", { name: "Watching" }).waitFor();
        const initial = await readReplacementState(page);
        const ready = nextMatchSocket();
        await page.evaluate(async () => {
          const { connection } = await import("/src/connection/connection.ts");
          const { handleFreshlySignedInProfileInGameIfNeeded } =
            await import("/src/game/gameController.ts");
          connection.detachFromMatchSession();
          handleFreshlySignedInProfileInGameIfNeeded();
        });
        await withinDeadline(ready);
        assert.equal(
          requests.filter(({ path }) => path === "/invites/role/read").length,
          3,
        );
        const recovered = await readReplacementState(page);
        assert.equal(recovered.sessionId, initial.sessionId);
        assert.equal(recovered.loginUid, initial.loginUid);
        publishMatch({ revision: 2, hostMatch: whiteOpening(["l10,5;l9,5"]) });
        await page
          .locator('#itemsLayer [data-asset-type="drainer"][x="500"][y="900"]')
          .waitFor({ timeout: 3000 });
        assert.equal(
          await page.getByRole("button", { name: "Watching" }).count(),
          1,
        );
        assert.ok(!requests.some(({ path }) => path === "/invites/join"));
      },
      {
        healthyCoreSockets: true,
        spectator: true,
        holdExtras: false,
        inviteId: "auto_role_recovery",
      },
    );
  },
);

test(
  "a failed switch from spectator to guest shows the reload message",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady }) => {
        await withinDeadline(coreSocketsReady);
        const watching = page.getByRole("button", { name: "Watching" });
        await watching.waitFor();
        const headers = { "Access-Control-Allow-Origin": "*" };
        const guest = { ...viewer, role: "guest", actorUid: guestId };
        await page.route(`**/invites/${inviteId}/metadata`, (route) =>
          route.fulfill({
            headers,
            json: { ok: true, snapshot: metadata, viewer: guest },
          }),
        );
        await page.route(`**/invites/${inviteId}/bootstrap*`, (route) =>
          route.fulfill({
            status: 409,
            headers,
            json: {
              ok: false,
              error: "failed-precondition",
              message: "match-invalid",
            },
          }),
        );
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
        await page
          .getByText("Couldn't load this game. Reload to try again.", {
            exact: true,
          })
          .waitFor({ timeout: 3_000 });
        assert.equal(await watching.count(), 0);
      },
      { spectator: true, healthyCoreSockets: true, holdExtras: false },
    );
  },
);

for (const spectator of [true, false]) {
  test(
    `a ${spectator ? "spectator" : "host"} switching to guest waits for the host record before gaining player controls`,
    { skip: benchmark, timeout: 60_000 },
    async () => {
      await fixture(
        async ({ page, coreSocketsReady, nextMatchSocket, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          const previous = page.getByRole("button", {
            name: spectator ? "Watching" : "Timer",
            exact: true,
          });
          const resign = page.getByRole("button", {
            name: "Resign",
            exact: true,
          });
          const voice = page.getByRole("button", { name: "Voice Reaction" });
          await previous.waitFor();
          const headers = { "Access-Control-Allow-Origin": "*" };
          const guest = { ...viewer, role: "guest", actorUid: guestId };
          await page.route(`**/invites/${inviteId}/metadata`, (route) =>
            route.fulfill({
              headers,
              json: { ok: true, snapshot: metadata, viewer: guest },
            }),
          );
          await page.route(`**/invites/${inviteId}/bootstrap*`, (route) =>
            route.fulfill({
              headers,
              json: {
                ...bootstrap,
                viewer: guest,
                match: { ...match, revision: 2, hostMatch: null },
              },
            }),
          );
          const ready = nextMatchSocket();
          await page.evaluate(() => window.dispatchEvent(new Event("online")));
          await withinDeadline(ready);
          await previous.waitFor({ state: "hidden" });
          assert.equal(
            await page.getByRole("button", { name: /^(Bot|Undo)$/ }).count(),
            0,
          );
          assert.equal(await resign.count(), 0);
          assert.equal(await voice.count(), 0);
          if (!process.env.MONS_LOADING_BUILD)
            assert.equal(await canWagerInCurrentGame(page), false);

          publishMatch({
            revision: 3,
            hostMatch: spectator ? record("white") : timerMatch().hostMatch,
          });
          await resign.waitFor();
          await voice.waitFor();
          assert.equal(await resign.isEnabled(), true);
          assert.equal(await voice.isEnabled(), true);
          if (!process.env.MONS_LOADING_BUILD)
            assert.equal(await canWagerInCurrentGame(page), true);
        },
        {
          spectator,
          initialSessionUid: "s".repeat(28),
          initialMatch: spectator ? {} : timerMatch(),
          healthyCoreSockets: true,
          holdMatchSnapshots: true,
          holdExtras: false,
        },
      );
    },
  );
}

test(
  "replacing the same login during manual join restores Join Game without replaying the click",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    const uid = "s".repeat(28);
    await fixture(
      async ({ page, metadataSocketReady, registerSession, requests }) => {
        await withinDeadline(metadataSocketReady);
        const join = page.getByRole("button", {
          name: "Join Game",
          exact: true,
        });
        const started = deferred();
        const release = deferred();
        await page.route(
          `**/invites/${inviteId}/bootstrap*`,
          async (route) => {
            started.resolve();
            await release.promise;
            await route.fallback();
          },
          { times: 1 },
        );
        try {
          await join.click();
          await withinDeadline(started.promise);
          assert.equal(await join.count(), 0);
          const sessionId = crypto.randomUUID();
          registerSession(sessionId, uid);
          await page.evaluate(async (sessionId) => {
            const { sessionAuth } = await import("/src/session/sessionAuth.ts");
            const path = "/test/fixtures/loadingGlobals.ts";
            const { loadingSessionStore } =
              /** @type {typeof import("./fixtures/loadingGlobals.ts")} */ (
                await import(path)
              );
            await loadingSessionStore(sessionAuth).update((state) => {
              if (!state.session) throw new Error("missing fixture session");
              return {
                ...state,
                revision: state.revision + 1,
                generation: crypto.randomUUID(),
                session: { ...state.session, sessionId },
              };
            });
            await sessionAuth.reconcile();
          }, sessionId);
          await join.waitFor({ timeout: 5_000 });
          assert.equal(await join.isEnabled(), true);
          assert.ok(!requests.some(({ path }) => path === "/invites/join"));
        } finally {
          release.resolve();
        }
      },
      {
        initialSessionUid: uid,
        paired: false,
        spectator: true,
        healthyCoreSockets: true,
        holdExtras: false,
      },
    );
  },
);

test(
  "a failed manual join restores Join Game while the guest slot is open",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, requests }) => {
        const join = page.getByRole("button", {
          name: "Join Game",
          exact: true,
        });
        const attempted = page.waitForResponse(
          (res) =>
            new URL(res.url()).pathname === "/invites/join" &&
            res.request().method() === "POST",
        );
        await join.click();
        assert.equal((await attempted).status(), 503);
        await page
          .getByRole("button", { name: /^(Watching|Join Game)$/ })
          .waitFor();
        assert.equal(await join.count(), 1);
        assert.equal(await join.isEnabled(), true);
        assert.equal(
          requests.filter(({ path }) => path.endsWith("/bootstrap")).length,
          2,
        );
        assert.equal(
          await page
            .getByRole("button", { name: "Watching", exact: true })
            .count(),
          0,
        );
      },
      { paired: false, spectator: true, holdExtras: false },
    );
  },
);

test(
  "a filled invitation hides Join Game before and during a rate-limited switch to watching",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({
        page,
        metadataSocketReady,
        publishMetadata,
        liveRequested,
        requests,
      }) => {
        await withinDeadline(metadataSocketReady);
        const join = page.getByRole("button", {
          name: "Join Game",
          exact: true,
        });
        await join.waitFor();
        const bootstrapPath = `**/invites/${inviteId}/bootstrap*`;
        await page.route(bootstrapPath, (route) =>
          route.fulfill({
            headers: { "Access-Control-Allow-Origin": "*" },
            json: {
              ...bootstrap,
              metadata: { ...metadata, revision: 2 },
              viewer: { ...viewer, role: "watch", actorUid: null },
              match: { ...match, revision: 2, guestMatch: null },
            },
          }),
        );
        /** @type {PromiseWithResolvers<import("playwright").Route>} */
        const pending = Promise.withResolvers();
        await page.route(bootstrapPath, (route) => pending.resolve(route), {
          times: 1,
        });
        publishMetadata({ revision: 2, guestId });
        const request = await withinDeadline(pending.promise);
        await page.evaluate(() => new Promise(requestAnimationFrame));
        assert.equal(await join.count(), 0);
        const limited = waitForSilentRetry(page);
        await request.fulfill(rateLimitedBootstrap(10));
        await limited;
        assert.equal(await join.isVisible(), false);
        await page.clock.fastForward(10_000);
        await withinDeadline(liveRequested);
        await page.getByRole("button", { name: "Watching" }).waitFor();
        assert.equal(await join.count(), 0);
        assert.ok(!requests.some(({ path }) => path === "/invites/join"));
      },
      {
        beforeNavigate: (page) => page.clock.install(),
        paired: false,
        spectator: true,
        healthyCoreSockets: true,
        holdMatchSnapshots: true,
      },
    );
  },
);

for (const [outcome, name] of Object.entries({
  open: "a rate-limited join silently restores the open invitation",
  missing: "a rate-limited join stops retrying when the invitation disappears",
  host: "a rate-limited join recovers silently when a linked account becomes the host",
})) {
  test(name, { skip: benchmark, timeout: 60_000 }, async () => {
    await fixture(
      async ({ page, requests }) => {
        const join = page.getByRole("button", {
          name: "Join Game",
          exact: true,
        });
        const bootstrapPath = `**/invites/${inviteId}/bootstrap*`;
        await join.waitFor();
        await page.route(
          bootstrapPath,
          (route) => route.fulfill(rateLimitedBootstrap(10)),
          { times: 1 },
        );
        await Promise.all([waitForSilentRetry(page), join.click()]);
        assert.equal(await join.isVisible(), false);
        const headers = { "Access-Control-Allow-Origin": "*" };
        const snapshot = { ...metadata, guestId: null };
        let metadataReads = 0;
        await page.route(`**/invites/${inviteId}/metadata`, (route) => {
          metadataReads++;
          if (outcome === "open") return route.fallback();
          if (outcome === "missing")
            return route.fulfill({
              status: 404,
              headers,
              json: { ok: false, error: "not-found" },
            });
          return route.fulfill({
            headers,
            json: { ok: true, snapshot, viewer },
          });
        });
        if (outcome === "host")
          await page.route(bootstrapPath, (route) =>
            route.fulfill({
              headers,
              json: {
                ...bootstrap,
                metadata: snapshot,
                match: { ...match, guestPlayerId: null, guestMatch: null },
              },
            }),
          );
        await page.clock.fastForward(10_000);
        if (outcome === "missing") {
          await page.getByText("Game not found.", { exact: true }).waitFor();
          await page.clock.fastForward(10_000);
          assert.equal(
            requests.some(({ path }) => path.endsWith("/bootstrap")),
            false,
          );
          if (!process.env.MONS_LOADING_BUILD)
            assert.equal(
              await page.evaluate(async () => {
                const { connection } =
                  await import("/src/connection/connection.ts");
                return connection.getActiveContextSnapshot();
              }),
              null,
            );
        } else if (outcome === "host") {
          await page
            .getByRole("button", { name: "Copy Link", exact: true })
            .waitFor();
        } else {
          await join.waitFor();
          assert.equal(await join.isEnabled(), true);
        }
        assert.equal(metadataReads, 1);
        assert.equal(
          await page.getByText(/Couldn't load this game/).count(),
          0,
        );
        assert.equal(
          requests.some(({ path }) => path === "/invites/join"),
          false,
        );
      },
      {
        beforeNavigate: (page) => page.clock.install(),
        paired: false,
        spectator: true,
        healthyCoreSockets: true,
      },
    );
  });
}

test(
  "an unjoined host settles the waiting view without enabling game input",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page }) => {
        await page.waitForFunction(
          () =>
            performance.getEntriesByName("main-game:initial-view-ready")
              .length > 0,
        );
        assert.equal(
          await page.evaluate(
            () =>
              performance.getEntriesByName("main-game:interaction-ready")
                .length,
          ),
          0,
        );
      },
      { paired: false },
    );
  },
);

test(
  "an unjoined host keeps sharing during a retry and loses it when the invite is missing",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({ page }) => {
        const copy = page.getByRole("button", {
          name: "Copy Link",
          exact: true,
        });
        const share = page.getByRole("button", { name: "Share", exact: true });
        await copy.waitFor();
        await share.waitFor();
        await page.route(`**/invites/${inviteId}/bootstrap*`, (route) =>
          route.fulfill(rateLimitedBootstrap(10)),
        );
        const limited = waitForSilentRetry(page);
        await page.evaluate(
          async ({ hostId, inviteId }) => {
            const { connection } =
              await import("/src/connection/connection.ts");
            connection.connectToGame(hostId, inviteId, false);
          },
          { hostId, inviteId },
        );
        await limited;
        assert.equal(await copy.isEnabled(), true);
        assert.equal(await share.isEnabled(), true);
        await page.route(`**/invites/${inviteId}/metadata`, (route) =>
          route.fulfill({
            status: 404,
            headers: { "Access-Control-Allow-Origin": "*" },
            json: { ok: false, error: "not-found" },
          }),
        );
        await page.clock.fastForward(10_000);
        await page.getByText("Game not found.", { exact: true }).waitFor();
        assert.equal(await copy.count(), 0);
        assert.equal(await share.count(), 0);
      },
      {
        beforeNavigate: (page) => page.clock.install(),
        paired: false,
        healthyCoreSockets: true,
        holdExtras: false,
      },
    );
  },
);

test(
  "the first local move replaces lobby actions with playable game controls",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page }) => {
        const button = (/** @type {string} */ name) =>
          page.getByRole("button", { name, exact: true });
        await button("Automatch").waitFor();
        await button("New Link Game").waitFor();
        await assertBoardAcceptsInput(page);
        await page.locator('.board-rect[x="400"][y="900"]').click();
        await button("Resign").waitFor();
        assert.equal(await button("Undo").isEnabled(), true);
        assert.equal(await button("Move History").isVisible(), true);
        assert.equal(await button("Automatch").isVisible(), false);
        assert.equal(await button("New Link Game").isVisible(), false);
        assert.equal(await button("Navigation").isVisible(), true);
      },
      { startFromHome: true },
    );
  },
);

test(
  "a winning snapshot offers Play Again on load and after flipping the board",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    const { guestMatch } = canonicalScoreMatchPair();
    await fixture(
      async ({ page }) => {
        const button = (/** @type {string} */ name) =>
          page.getByRole("button", { name, exact: true });
        const assertFinished = async () => {
          await button("Play Again").waitFor({ timeout: 3_000 });
          assert.equal(await button("Play Again").isEnabled(), true);
          assert.equal(await button("Undo").isVisible(), false);
          assert.equal(await button("Bot").isVisible(), false);
        };
        await page.getByText("5", { exact: true }).waitFor();
        await assertFinished();
        await button("Move History").click();
        await button("Flip Board").click();
        await assertFinished();
      },
      { inviteId: `snapshot/${encodeURIComponent(guestMatch.fen)}` },
    );
  },
);

test(
  "the first puzzle move enables Undo and keeps the lesson controls",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page }) => {
        const button = (/** @type {string} */ name) =>
          page.getByRole("button", { name, exact: true });
        await button("Automatch").waitFor();
        await button("Navigation").click();
        await button("Moving & Scoring").click();
        assert.equal(await button("Undo").isEnabled(), false);
        await page.locator('.board-rect[x="500"][y="700"]').click();
        await page.locator('.board-rect[x="400"][y="800"]').click();
        assert.equal(await button("Undo").isEnabled(), true);
        assert.equal(await button("Navigation").isVisible(), true);
        for (const name of ["Resign", "Move History", "Bot"]) {
          assert.equal(await button(name).isVisible(), false, name);
        }
      },
      { startFromHome: true },
    );
  },
);

test(
  "returning to the home board clears puzzle mode and the selected lesson",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({ page }) => {
        const readPuzzle = () =>
          page.evaluate(async () => {
            const { getGameControlsSnapshot } =
              await import("/src/game/gameControlsStore.ts");
            const { puzzleMode, selectedPuzzleId } =
              getGameControlsSnapshot().context;
            return { puzzleMode, selectedPuzzleId };
          });
        const navigation = page.getByRole("button", { name: "Navigation" });
        const automatch = page.getByRole("button", {
          name: "Automatch",
          exact: true,
        });
        await automatch.waitFor();
        await navigation.click();
        await page.getByRole("button", { name: "Moving & Scoring" }).click();
        await page.getByRole("button", { name: "Undo" }).waitFor();
        assert.deepEqual(await readPuzzle(), {
          puzzleMode: true,
          selectedPuzzleId: "drainer",
        });
        await navigation.click();
        await page.getByRole("button", { name: "Home Board" }).click();
        await automatch.waitFor();
        assert.deepEqual(await readPuzzle(), {
          puzzleMode: false,
          selectedPuzzleId: null,
        });
      },
      { startFromHome: true },
    );
  },
);

test(
  "Back restores one playable grid after repeated failed automatch handoffs",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({ page, requests, coreSocketsReady }) => {
        const automatch = page.getByRole("button", {
          name: "Automatch",
          exact: true,
        });
        await automatch.waitFor();
        const cells = page.locator("#itemsLayer .board-rect");
        const cellCount = BOARD_GRID_SIZE ** 2;
        assert.equal(await cells.count(), cellCount);
        const readLayout = await page.evaluateHandle(
          () => () =>
            Array.from(
              document.querySelectorAll("#board-grid > rect"),
              (tile) => tile.getAttribute("fill"),
            ),
        );
        const homeLayout = await readLayout.evaluate((read) => read());
        assert.equal(homeLayout.length, cellCount);
        const start = await holdAutomatchStart(page);
        const failedHandoffs = 2;
        for (let attempt = 0; attempt < failedHandoffs; attempt++) {
          const failed = await page.evaluateHandle(async () => {
            const { storage } = await import("/src/utils/storage.ts");
            const { isTransitionInProgress } =
              await import("/src/session/AppSessionManager.ts");
            const original = storage.getBotAutomoveMode;
            let failures = 0;
            storage.getBotAutomoveMode = (fallback) => {
              if (window.location.pathname !== "/auto_loading")
                return original(fallback);
              if (++failures === 2) storage.getBotAutomoveMode = original;
              throw new Error("fixture-controller-construction-failed");
            };
            return () => failures === 2 && !isTransitionInProgress();
          });
          await automatch.click();
          if (attempt === 0) {
            try {
              await withinDeadline(start.started);
              await page.waitForFunction(
                ({ read, initial }) =>
                  read().some((fill, i) => fill !== initial[i]),
                { read: readLayout, initial: homeLayout },
              );
            } finally {
              start.release();
            }
          }
          await page.waitForFunction((done) => done(), failed);
          assert.equal(await cells.count(), 0);
          assert.deepEqual(
            await readLayout.evaluate((read) => read()),
            homeLayout,
          );
          await page.goBack();
          await page.getByRole("button", { name: "New Link Game" }).waitFor();
          assert.equal(new URL(page.url()).pathname, "/");
          assert.equal(
            await page.getByRole("button", { name: "Automatching" }).count(),
            0,
          );
          assert.equal(
            await page.getByRole("button", { name: "Cancel" }).count(),
            0,
          );
          assert.equal(await automatch.isEnabled(), true);
          assert.equal(await cells.count(), cellCount);
        }
        await assertBoardAcceptsInput(page);
        await automatch.click();
        await withinDeadline(coreSocketsReady);
        assert.equal(new URL(page.url()).pathname, "/auto_loading");
        assert.equal(
          requests.filter(({ path }) => path === "/automatch/start").length,
          failedHandoffs + 1,
        );
        assert.equal(await cells.count(), cellCount);
      },
      {
        inviteId: "auto_loading",
        startFromHome: true,
        paired: false,
        healthyCoreSockets: true,
      },
    );
  },
);

for (const status of [200, 503]) {
  test(
    `automatch failure (HTTP ${status}) restores a playable lobby and permits retry`,
    { skip: benchmark, timeout: 60_000 },
    async () => {
      await fixture(
        async ({ page, requests }) => {
          const automatch = page.getByRole("button", {
            name: "Automatch",
            exact: true,
          });
          let failedOperation = "";
          await page.route("**/automatch/start**", (route) => {
            if (route.request().method() !== "POST") return route.fallback();
            failedOperation =
              new URL(route.request().url()).searchParams.get("operationId") ??
              "";
            return route.fulfill({
              status,
              headers: {
                "Access-Control-Allow-Origin": new URL(page.url()).origin,
              },
              json:
                status === 200
                  ? { ok: false }
                  : { ok: false, error: "unavailable", message: "Try again" },
            });
          });
          await automatch.click();
          await page
            .getByRole("button", { name: "New Link Game" })
            .waitFor({ timeout: 5000 });
          assert.equal(await automatch.isEnabled(), true);
          await assertBoardAcceptsInput(page);
          await page.unroute("**/automatch/start**");
          await startAutomatchAndWaitForGame(page);
          assert.equal(new URL(page.url()).pathname, "/auto_loading");
          const retry = present(
            requests.find(({ path }) => path === "/automatch/start"),
          );
          const retryOperation = new URLSearchParams(retry.query).get(
            "operationId",
          );
          assert.ok(failedOperation && retryOperation);
          assert.equal(retryOperation === failedOperation, status === 503);
        },
        {
          inviteId: "auto_loading",
          startFromHome: true,
          healthyCoreSockets: true,
        },
      );
    },
  );
}

for (const sessionMode of /** @type {const} */ (["fresh", "restored"])) {
  test(
    `Cancel during automatch startup restores a playable lobby without a canceled metadata update (${sessionMode} session)`,
    { skip: benchmark, timeout: 60_000 },
    async () => {
      const releaseIdentity = deferred();
      const username = "RestoredPlayer";
      await fixture(
        async ({ page }) => {
          const start = await holdAutomatchStart(page);
          const canceling = deferred();
          const releaseCancel = deferred();
          const automatch = page.getByRole("button", {
            name: "Automatch",
            exact: true,
          });
          await page.route("**/automatch/cancel**", async (route) => {
            if (route.request().method() !== "POST") return route.fallback();
            canceling.resolve();
            await releaseCancel.promise;
            await route.fulfill({
              headers: {
                "Access-Control-Allow-Origin": new URL(page.url()).origin,
              },
              json: { ok: true },
            });
          });
          try {
            await automatch.click();
            await withinDeadline(start.started);
            await page.evaluate(() => {
              const now = Date.now;
              Date.now = () => now() + 10_001;
              window.dispatchEvent(new Event("focus"));
              Date.now = now;
            });
            await page
              .getByRole("button", { name: "Cancel", exact: true })
              .click();
            await page.getByRole("button", { name: "Canceling" }).waitFor();
            start.release();
            await withinDeadline(canceling.promise);
            assert.equal(new URL(page.url()).pathname, "/");
            if (sessionMode === "restored") {
              releaseIdentity.resolve();
              await page
                .getByRole("button", { name: username, exact: true })
                .waitFor();
            }
            assert.equal(
              await page.getByRole("button", { name: "Canceling" }).isVisible(),
              true,
            );
            releaseCancel.resolve();
            await automatch.waitFor({ timeout: 5000 });
            assert.equal(new URL(page.url()).pathname, "/");
            assert.equal(await automatch.isEnabled(), true);
            await assertBoardAcceptsInput(page);
          } finally {
            start.release();
            releaseIdentity.resolve();
            releaseCancel.resolve();
          }
        },
        {
          sessionMode,
          beforeNavigate: async (page) => {
            if (sessionMode !== "restored") return;
            await page.route("**/auth/identity", async (route) => {
              if (route.request().method() !== "GET") return route.fallback();
              await releaseIdentity.promise;
              await route.fulfill({
                headers: {
                  "Access-Control-Allow-Origin": new URL(page.url()).origin,
                },
                json: { ok: true, profile: canonicalProfile({ username }) },
              });
            });
          },
          inviteId: "auto_loading",
          startFromHome: true,
          paired: false,
          healthyCoreSockets: true,
        },
      );
    },
  );
}

for (const ok of [false, true]) {
  test(
    `Cancel across pending automatch admission ${ok ? "returns home on success" : "allows retry on failure"}`,
    { skip: benchmark, timeout: 60_000 },
    async () => {
      const id = "auto_abcdefghijk";
      const host = canonicalProfile({ id: "host-profile", username: "Alice" });
      await fixture(
        async ({
          page,
          bootstrapRequested,
          bootstrapGate,
          metadataSocketReady,
        }) => {
          const button = (/** @type {string} */ name) =>
            page.getByRole("button", { name, exact: true });
          await button("Alice").waitFor();
          const start = await holdAutomatchStart(page);
          /** @type {PromiseWithResolvers<import("playwright").Route>} */
          const cancellation = Promise.withResolvers();
          await page.route("**/automatch/cancel**", (route) => {
            if (route.request().method() !== "POST") return route.fallback();
            cancellation.resolve(route);
          });
          try {
            await button("Automatch").click();
            await withinDeadline(start.started);
            await page.clock.fastForward(4_000);
            start.release();
            await withinDeadline(bootstrapRequested.promise);
            await page.clock.fastForward(6_001);
            await button("Cancel").click();
            const request = await withinDeadline(cancellation.promise);
            bootstrapGate.resolve();
            await withinDeadline(metadataSocketReady);
            assert.equal(await button("Canceling").isDisabled(), true);
            await request.fulfill({
              headers: { "Access-Control-Allow-Origin": "*" },
              json: { ok },
            });
            const next = button(ok ? "Automatch" : "Cancel");
            await next.waitFor({ timeout: 5000 });
            assert.equal(await next.isEnabled(), true);
            assert.equal(await button("Canceling").count(), 0);
            assert.equal(new URL(page.url()).pathname, ok ? "/" : `/${id}`);
          } finally {
            start.release();
            bootstrapGate.resolve();
          }
        },
        {
          inviteId: id,
          startFromHome: true,
          sessionMode: "restored",
          paired: false,
          healthyCoreSockets: true,
          holdBootstrap: true,
          beforeNavigate: async (page) => {
            await page.clock.install();
            await mockWagerPlayer(page, host, false);
          },
        },
      );
    },
  );
}

test(
  "automatch failure preserves an event reopened with Back and restores the board underneath",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page }) => {
        const event = page.getByRole("button", {
          name: "Copy Link",
          exact: true,
        });
        const automatch = page.getByRole("button", {
          name: "Automatch",
          exact: true,
        });
        const start = await holdAutomatchStart(page, { fail: true });
        await event.waitFor();
        await page.mouse.click(10, 10);
        const dismissedAt = await page.evaluate(() => Date.now());
        await page.waitForURL("**/");
        try {
          await automatch.click();
          await withinDeadline(start.started);
          await page.goBack();
          await event.waitFor();
        } finally {
          start.release();
        }
        await page
          .getByRole("button", { name: "New Link Game" })
          .waitFor({ timeout: 5000 });
        assert.equal(new URL(page.url()).pathname, "/event/tournament");
        assert.equal(await event.isVisible(), true);
        await page.goForward();
        await page.waitForURL("**/");
        await page.waitForFunction(
          (deadline) => Date.now() >= deadline,
          dismissedAt + getOutsideTapDismissThresholdMs(false),
        );
        await assertBoardAcceptsInput(page);
      },
      { inviteId: "event/tournament" },
    );
  },
);

test(
  "Back restores a playable snapshot while an automatch request is pending",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    const inviteId = "auto_loading";
    await fixture(
      async ({ page }) => {
        const snapshot = `/snapshot/${encodeURIComponent(fen)}`;
        const automatch = page.getByRole("button", {
          name: "Automatch",
          exact: true,
        });
        const start = await holdAutomatchStart(page);
        const waiting = () =>
          page.evaluate(async () => {
            const { hasMonsBoardDisplayAnimationRunning } =
              await import("/src/game/board.ts");
            return hasMonsBoardDisplayAnimationRunning();
          });
        await automatch.waitFor();
        await navigateWithinApp(page, snapshot);
        await assertBoardAcceptsInput(page);
        await navigateWithinApp(page, "/");
        await automatch.click();
        await withinDeadline(start.started);
        try {
          assert.equal(await waiting(), true);
          await page.evaluate(() =>
            performance.clearMarks("main-game:route-prepared"),
          );
          await page.goBack();
          await page.waitForFunction(
            () =>
              performance.getEntriesByName("main-game:route-prepared").length >
              0,
          );
          assert.equal(await waiting(), false);
          assert.equal(await page.locator("#highlightsLayer > *").count(), 0);
          await assertBoardAcceptsInput(page);
        } finally {
          start.release();
        }
        await page.waitForFunction(
          async ({ hostId, inviteId }) => {
            const { storage } = await import("/src/utils/storage.ts");
            return (
              storage.getPendingAutomatchOperation(hostId)?.resolvedInviteId ===
              inviteId
            );
          },
          { hostId, inviteId },
        );
        assert.equal(new URL(page.url()).pathname, snapshot);
        assert.equal(await waiting(), false);
      },
      { inviteId, startFromHome: true, paired: false },
    );
  },
);

test(
  "an immediate automatch becomes playable from its response without a bootstrap GET",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, requests }) => {
        await startAutomatchAndWaitForGame(page);
        await assertBoardAcceptsInput(page);
        assert.equal(
          requests.filter(({ path }) => path === "/automatch/start").length,
          1,
        );
        assert.equal(
          requests.some(({ path }) => path.endsWith("/bootstrap")),
          false,
        );
        assert.equal(
          requests.some(({ path }) => path.endsWith("/snapshot")),
          false,
        );
      },
      {
        inviteId: "auto_loading",
        startFromHome: true,
        holdBootstrap: true,
        healthyCoreSockets: true,
      },
    );
  },
);

test(
  "a new automatch client still loads a legacy server response through bootstrap",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, requests }) => {
        await startAutomatchAndWaitForGame(page);
        await assertBoardAcceptsInput(page);
        assert.equal(
          requests.filter(({ path }) => path === "/automatch/start").length,
          1,
        );
        assert.equal(
          requests.filter(
            ({ path }) => path === "/invites/auto_loading/bootstrap",
          ).length,
          1,
        );
      },
      {
        inviteId: "auto_loading",
        startFromHome: true,
        inlineAutomatchBootstrap: false,
        healthyCoreSockets: true,
      },
    );
  },
);

const pendingAutoId = "auto_abcdefghijk";

/** @param {import("playwright").Page} page */
async function mockPendingAutomatchNavigation(page) {
  const host = canonicalProfile({ id: "host-profile", username: "Alice" });
  const pending = canonicalNavigationGame({
    id: pendingAutoId,
    inviteId: pendingAutoId,
    kind: "auto",
    status: "pending",
    sortBucket: getNavigationSortBucket("pending"),
    listSortAtMs: Date.now(),
    hostLoginId: hostId,
    automatchStateHint: "pending",
    isPendingAutomatch: true,
  });
  await page.clock.install();
  const headers = await mockWagerPlayer(page, host, false);
  await page.route("**/navigation/games/read", (route) =>
    route.fulfill({
      headers,
      json: { ok: true, items: [pending], nextCursor: null, hasMore: false },
    }),
  );
}

/** @param {import("playwright").Page} page */
async function selectPendingAutomatch(page) {
  await Promise.all([
    page.waitForResponse("**/navigation/games/read"),
    page.getByRole("button", { name: "Navigation" }).click(),
  ]);
  await page.getByText("NOW", { exact: true }).click();
}

for (const status of [429, 404, 200]) {
  test(
    `selecting a pending automatch while loading only restores Cancel if unavailable (HTTP ${status})`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      /** @type {PromiseWithResolvers<import("playwright").Route>} */
      const pending = Promise.withResolvers();
      let reads = 0;
      await fixture(
        async ({ page, requests }) => {
          const request = await withinDeadline(pending.promise);
          await page.waitForFunction(
            (key) => !!localStorage.getItem(key),
            applicationStorageKey("username"),
          );
          const cancel = page.getByRole("button", {
            name: "Cancel",
            exact: true,
          });
          await selectPendingAutomatch(page);
          assert.equal(await cancel.count(), 0);
          if (status === 200) {
            await request.fallback();
            await page
              .getByRole("button", { name: "Resign", exact: true })
              .waitFor();
          } else {
            await request.fulfill(
              status === 429
                ? rateLimitedBootstrap(60)
                : {
                    status,
                    headers: { "Access-Control-Allow-Origin": "*" },
                    json: { ok: false, error: "not-found" },
                  },
            );
            await page
              .getByText(
                status === 404
                  ? "Game not found."
                  : "Couldn't load this game. Reload to try again.",
                { exact: true },
              )
              .waitFor();
          }
          assert.equal(await cancel.count(), status === 429 ? 1 : 0);
          if (status === 429) assert.equal(await cancel.isEnabled(), true);
          assert.equal(reads, 1);
          assert.ok(!requests.some(({ path }) => path === "/automatch/cancel"));
        },
        {
          inviteId: pendingAutoId,
          sessionMode: "restored",
          sessionBootstrapResult: "missing",
          healthyCoreSockets: true,
          holdExtras: false,
          beforeNavigate: async (page) => {
            await mockPendingAutomatchNavigation(page);
            await page.route(
              `**/invites/${pendingAutoId}/bootstrap*`,
              (route) => {
                if (route.request().method() !== "GET") return route.fallback();
                if (++reads === 1) return pending.resolve(route);
                return route.fallback();
              },
            );
          },
        },
      );
    },
  );
}

for (const status of [429, 404]) {
  test(
    status === 429
      ? "selecting an unavailable pending automatch restores Cancel without retrying bootstrap"
      : "selecting a missing automatch from a stale pending row keeps Cancel hidden",
    { skip: benchmark, timeout: 30_000 },
    async () => {
      await fixture(
        async ({ page, requests }) => {
          const missing = status === 404;
          await page
            .getByText(
              missing
                ? "Game not found."
                : "Couldn't load this game. Reload to try again.",
              { exact: true },
            )
            .waitFor();
          await page.waitForFunction(
            (key) => !!localStorage.getItem(key),
            applicationStorageKey("username"),
          );
          const cancel = page.getByRole("button", {
            name: "Cancel",
            exact: true,
          });
          assert.equal(await cancel.count(), 0);
          await selectPendingAutomatch(page);
          assert.equal(await cancel.count(), missing ? 0 : 1);
          if (!missing) {
            /** @type {PromiseWithResolvers<import("playwright").Route>} */
            const pending = Promise.withResolvers();
            await page.route("**/automatch/cancel", (route) => {
              if (route.request().method() !== "POST") return route.fallback();
              pending.resolve(route);
            });
            await cancel.click({ timeout: 3000 });
            const request = await withinDeadline(pending.promise);
            await selectPendingAutomatch(page);
            assert.equal(
              await page
                .getByRole("button", { name: "Canceling" })
                .isDisabled(),
              true,
            );
            await request.fulfill({
              headers: { "Access-Control-Allow-Origin": "*" },
              json: { ok: true },
            });
            await page
              .getByRole("button", { name: "Automatch", exact: true })
              .waitFor({ timeout: 5000 });
            assert.equal(new URL(page.url()).pathname, "/");
          }
          assert.ok(
            !requests.some(
              ({ path }) =>
                path === "/invites/join" || path.endsWith("/bootstrap"),
            ),
          );
        },
        {
          inviteId: pendingAutoId,
          paired: false,
          sessionMode: "restored",
          sessionBootstrapResult:
            status === 404
              ? { ok: false, status: 404 }
              : { ok: false, status: 429, retryAfterMs: 60_000 },
          holdExtras: false,
          beforeNavigate: mockPendingAutomatchNavigation,
        },
      );
    },
  );
}

for (const paired of [false, true]) {
  test(
    paired
      ? "selecting a stale pending automatch for the current invite cannot offer Cancel during play"
      : "reopening the current pending automatch immediately reveals Cancel",
    { skip: benchmark, timeout: 30_000 },
    async () => {
      await fixture(
        async ({
          page,
          coreSocketsReady,
          metadataSocketReady,
          publishMetadata,
          publishMatch,
          requests,
        }) => {
          await page.waitForFunction(
            (key) => !!localStorage.getItem(key),
            applicationStorageKey("username"),
          );
          if (paired) await withinDeadline(coreSocketsReady);
          else {
            await page
              .getByRole("button", { name: "Automatch", exact: true })
              .click();
            await withinDeadline(metadataSocketReady);
          }
          const cancel = page.getByRole("button", {
            name: "Cancel",
            exact: true,
          });
          const controls = page.getByRole("button", {
            name: /^(Automatching|Cancel|Canceling)$/,
          });
          assert.equal(await cancel.count(), 0);
          await selectPendingAutomatch(page);
          if (paired) assert.equal(await controls.count(), 0);
          else {
            assert.equal(await cancel.count(), 1);
            assert.equal(await cancel.isEnabled(), true);
            publishMetadata({
              revision: 2,
              guestId,
              automatchStateHint: "matched",
            });
          }
          publishMatch({
            revision: 2,
            guestPlayerId: guestId,
            guestMatch: record("black"),
          });
          await page.getByRole("button", { name: "Resign" }).waitFor();
          await page.clock.fastForward(10_001);
          assert.equal(await controls.count(), 0);
          await page.locator('.board-rect[x="500"][y="1000"]').click();
          await page
            .locator("#highlightsLayer > *")
            .first()
            .waitFor({ timeout: 3000 });
          assert.ok(!requests.some(({ path }) => path === "/automatch/cancel"));
        },
        {
          inviteId: pendingAutoId,
          startFromHome: !paired,
          paired,
          initialMatch: { guestMatch: null },
          healthyCoreSockets: true,
          holdMatchSnapshots: true,
          sessionMode: "restored",
          beforeNavigate: mockPendingAutomatchNavigation,
        },
      );
    },
  );
}

for (const [state, name] of Object.entries({
  matched: "a rate-limited bootstrap hides controls for a matched game",
  pending: "a rate-limited bootstrap keeps Cancel for a pending automatch",
  missing:
    "a missing automatch clears the search and its delayed Cancel button",
})) {
  test(name, { skip: benchmark, timeout: 60_000 }, async () => {
    await fixture(
      async ({ page, requests }) => {
        const button = (/** @type {string} */ name) =>
          page.getByRole("button", { name, exact: true });
        const missing = state === "missing";
        await page.route("**/invites/auto_loading/bootstrap*", (route) =>
          route.fulfill(
            missing
              ? {
                  status: 404,
                  headers: { "Access-Control-Allow-Origin": "*" },
                  json: { ok: false, error: "not-found" },
                }
              : rateLimitedBootstrap(60),
          ),
        );
        await button("Automatch").click();
        await page
          .getByText(
            missing
              ? "Game not found."
              : "Couldn't load this game. Reload to try again.",
            {
              exact: true,
            },
          )
          .waitFor();
        assert.equal(new URL(page.url()).pathname, "/auto_loading");
        await page.clock.fastForward(10_001);
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        const pending = state === "pending";
        assert.equal(await button("Automatch").count(), 0);
        assert.equal(await button("Automatching").isVisible(), pending);
        assert.equal(await button("Cancel").isVisible(), pending);
        if (pending) assert.equal(await button("Cancel").isEnabled(), true);
        assert.ok(!requests.some(({ path }) => path === "/automatch/cancel"));
      },
      {
        beforeNavigate: (page) => page.clock.install(),
        inviteId: "auto_loading",
        startFromHome: true,
        inlineAutomatchBootstrap: false,
        paired: state === "matched",
      },
    );
  });
}

for (const { metadataFirst, stallLive } of [
  { metadataFirst: false, stallLive: false },
  { metadataFirst: true, stallLive: false },
  { metadataFirst: true, stallLive: true },
]) {
  test(
    stallLive
      ? "a waiting automatch host receives the guest match while the shared socket stalls"
      : `a waiting automatch host switches to one shared socket when ${metadataFirst ? "metadata" : "the pair"} arrives first`,
    { skip: benchmark, timeout: 60_000 },
    async () => {
      await fixture(
        async ({
          page,
          requests,
          sockets,
          coreSocketsReady,
          liveRequested,
          legacyClosed,
          publishMetadata,
          publishMatch,
        }) => {
          await withinDeadline(coreSocketsReady);
          await page.waitForFunction(
            () =>
              performance.getEntriesByName("main-game:initial-view-ready")
                .length > 0,
          );
          assert.equal(
            await page.evaluate(
              () =>
                performance.getEntriesByName("main-game:interaction-ready")
                  .length,
            ),
            0,
          );
          await page.getByRole("button", { name: "Navigation" }).click();
          const lesson = page.getByRole("button", { name: "Moving & Scoring" });
          await lesson.waitFor();
          const sendMetadata = () =>
            publishMetadata({
              revision: 2,
              guestId,
              automatchStateHint: "matched",
            });
          const sendMatch = () =>
            publishMatch({
              revision: 2,
              guestPlayerId: guestId,
              guestMatch: record(stallLive ? "black" : "white"),
            });
          if (metadataFirst) sendMetadata();
          else sendMatch();
          await page.evaluate(
            () =>
              /** @type {Promise<number>} */ (
                new Promise((resolve) =>
                  requestAnimationFrame(() => requestAnimationFrame(resolve)),
                )
              ),
          );
          assert.equal(
            await page.evaluate(
              () =>
                performance.getEntriesByName("main-game:interaction-ready")
                  .length,
            ),
            0,
          );
          if (metadataFirst) {
            await withinDeadline(liveRequested);
            sendMatch();
          } else {
            sendMetadata();
            await withinDeadline(liveRequested);
          }
          await page.waitForFunction(
            () =>
              performance.getEntriesByName("main-game:interaction-ready")
                .length > 0,
            undefined,
            { timeout: 3_000 },
          );
          await lesson.waitFor({ state: "hidden", timeout: 3_000 });
          if (!stallLive) {
            await withinDeadline(legacyClosed, 3_000);
            const drainer = '#itemsLayer [data-asset-type="drainer"][x="500"]';
            await page.locator(`${drainer}[y="0"]`).waitFor({ timeout: 3_000 });
            const game = new Game({ variant: "Classic" });
            const moves = [3, 4, 5, 6, 7].map(
              (column) => `l10,${column};l9,${column}`,
            );
            for (const move of moves)
              assert.equal(game.playFen(move).kind, "complete");
            assert.equal(game.activeColor, "black");
            publishMatch({
              revision: 3,
              guestMatch: {
                ...record("white"),
                fen: game.toFen(),
                flatMovesString: moves.join("-"),
              },
            });
            await page
              .locator(`${drainer}[y="100"]`)
              .waitFor({ timeout: 3_000 });
          }
          await assertBoardAcceptsInput(page);
          assert.deepEqual(sockets.map((url) => new URL(url).pathname).sort(), [
            "/invites/auto_loading/matches/auto_loading/live",
            "/invites/auto_loading/matches/auto_loading/socket",
            "/invites/auto_loading/metadata/socket",
            "/invites/auto_loading/wagers/socket",
          ]);
          assert.equal(
            requests.some(({ path }) => path.endsWith("/bootstrap")),
            false,
          );
          if (!metadataFirst)
            assert.equal(
              requests.some(({ path }) => path.endsWith("/snapshot")),
              false,
            );
        },
        {
          inviteId: "auto_loading",
          paired: false,
          initialMetadata: { hostColor: stallLive ? "white" : "black" },
          initialMatch: { hostMatch: record(stallLive ? "white" : "black") },
          healthyCoreSockets: true,
          stallLive,
          holdMatchSnapshots: true,
        },
      );
    },
  );
}

/** @param {string[]} moves */
function whiteOpening(moves) {
  const game = new Game({ variant: "Classic" });
  for (const move of moves) {
    assert.equal(game.activeColor, "white");
    assert.equal(game.playFen(move).kind, "complete");
  }
  return {
    ...record("white"),
    fen: game.toFen(),
    flatMovesString: moves.join("-"),
  };
}

/** @param {import("playwright").Page} page */
function mockAutomoveWorker(page) {
  return page.route("**/automoveWorker.ts*", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `self.onmessage = async ({ data: { id } }) => {
        const inputs = await (await fetch("/__suggestion")).json();
        self.postMessage({ type: "result", id, result: { kind: "suggestion", inputs } });
      };`,
    }),
  );
}

for (const scenario of ["incomplete", "illegal", "watch"]) {
  test(
    scenario === "watch"
      ? "watch mode retries an incomplete suggestion in the worker"
      : `a bot game falls back after an ${scenario} worker suggestion`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      const watch = scenario === "watch";
      let attempts = 0;
      let fallbacks = 0;
      await fixture(
        async ({ page }) => {
          if (!watch)
            await page
              .getByRole("button", { name: "Bot Game", exact: true })
              .click();
          await page.waitForFunction(
            () => window.loadingProbe.populated !== null,
          );
          const history = await page.evaluateHandle(async () => {
            const controller = await import("/src/game/gameController.ts");
            return () => controller.getVerboseTrackingEntities().length;
          });
          await page.waitForFunction((count) => count() > 1, history, {
            timeout: 6000,
          });
          assert.equal(fallbacks, watch ? 0 : 1);
          assert.equal(attempts, watch ? 2 : 1);
        },
        {
          startFromHome: !watch,
          inviteId: "watch",
          beforeNavigate: async (page) => {
            page.on("console", (message) => {
              if (
                message.text().includes("falling back to main-thread automove")
              )
                fallbacks++;
            });
            await mockAutomoveWorker(page);
            await page.route("**/__suggestion", (route) => {
              attempts++;
              const inputs = [
                { kind: "position", position: { row: 10, column: 5 } },
              ];
              if (attempts > 1)
                inputs.push({
                  kind: "position",
                  position: { row: 9, column: 4 },
                });
              else if (scenario === "illegal")
                inputs.push({
                  kind: "position",
                  position: { row: 0, column: 0 },
                });
              return route.fulfill({ json: inputs });
            });
          },
        },
      );
    },
  );
}

test(
  "delayed Bot moves survive appearance redraws, respect new input and recover from invalid coordinates",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({ page }) => {
        await assertBoardAcceptsInput(page);
        const first = page.locator('.board-rect[x="400"][y="900"]');
        await first.click();
        const bot = page.getByRole("button", { name: "Bot", exact: true });
        const appearance = page.getByRole("button", { name: "Appearance" });
        const drainer = '#itemsLayer [data-asset-type="drainer"][y="900"]';
        await mockAutomoveWorker(page);
        async function requestBot(column = 4, row = 9) {
          const requested = deferred();
          const release = deferred();
          await page.route(
            "**/__suggestion",
            async (route) => {
              requested.resolve();
              await release.promise;
              await route.fulfill({
                json: [
                  { kind: "position", position: { row: 9, column } },
                  { kind: "position", position: { row, column: column + 1 } },
                ],
              });
            },
            { times: 1 },
          );
          await bot.click();
          await withinDeadline(requested.promise, 3000);
          return async () => {
            release.resolve();
            await bot.and(page.locator(":enabled")).waitFor({ timeout: 3000 });
          };
        }

        const highlights = page.locator("#highlightsLayer > *");
        for (const row of [9, 0]) {
          if (row === 0) await first.click();
          assert.ok((await highlights.count()) > 0);
          const finishCanceled = await requestBot(4, row);
          try {
            await first.click();
          } finally {
            await finishCanceled();
          }
          assert.equal(await page.locator(`${drainer}[x="400"]`).count(), 1);
          assert.equal(await highlights.count(), 0);
        }

        for (const { style, column, selected } of [
          { style: "Original", column: 4, selected: false },
          { style: "Pixel", column: 5, selected: true },
        ]) {
          if (selected) {
            await page.locator('.board-rect[x="500"][y="900"]').click();
            assert.ok((await highlights.count()) > 0);
          }
          const finish = await requestBot(column);
          try {
            await appearance.click();
            await page
              .getByRole("button", { name: `${style} item style` })
              .click();
            const pixels = '[style*="pixelated"]';
            const filter = style === "Pixel" ? pixels : `:not(${pixels})`;
            await page.locator(`${drainer} > div${filter}`).waitFor();
            assert.equal((await highlights.count()) > 0, selected);
            await appearance.click();
          } finally {
            await finish();
          }
          const x = (column + 1) * 100;
          assert.equal(await page.locator(`${drainer}[x="${x}"]`).count(), 1);
        }

        const historyLength = () =>
          page.evaluate(async () => {
            const controller = await import("/src/game/gameController.ts");
            return controller.getVerboseTrackingEntities().length;
          });
        const before = await historyLength();
        const finishInvalid = await requestBot(6, BOARD_GRID_SIZE);
        const fallback = page.waitForEvent("console", (message) =>
          message.text().includes("falling back to main-thread automove"),
        );
        await Promise.all([finishInvalid(), fallback]);
        assert.equal(await historyLength(), before + 1);
      },
      { startFromHome: true },
    );
  },
);

test(
  "inviting a bot during a delayed player automove gives Black a fresh bot turn",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    const requested = deferred();
    const release = deferred();
    await fixture(
      async ({ page }) => {
        await assertBoardAcceptsInput(page);
        for (const [x, y] of [
          [400, 900],
          [500, 800],
          [400, 700],
          [500, 600],
          [500, 500],
        ]) {
          await page.locator(`.board-rect[x="${x}"][y="${y}"]`).click();
        }
        const bot = page.getByRole("button", { name: "Bot", exact: true });
        await bot.click();
        try {
          await withinDeadline(requested.promise, 3000);
          await page
            .getByRole("button", { name: "Invite Bot", exact: true })
            .click();
        } finally {
          release.resolve();
        }
        await page
          .locator('#itemsLayer [data-asset-type="manaB"][x="800"][y="300"]')
          .waitFor({ timeout: 3000 });
        const { game } = manaTurn(5);
        assert.equal(game.playFen("l4,7;l3,8").kind, "complete");
        assert.equal(
          await page.evaluate(async () => {
            const controller = await import("/src/game/gameController.ts");
            return controller.getFenForMoveHistoryIndex(
              controller.getVerboseTrackingEntities().length - 1,
            );
          }),
          game.toFen(),
        );
        assert.equal(await bot.isEnabled(), true);
      },
      {
        startFromHome: true,
        beforeNavigate: async (page) => {
          await page.route("**/automoveWorker.ts*", async (route) => {
            requested.resolve();
            await release.promise;
            await route.fulfill({
              contentType: "text/javascript",
              body: `self.onmessage = ({ data: { id, preference } }) => {
                const positions = preference === "fast" ? [[0, 5], [1, 6]] : [[4, 7], [3, 8]];
                const inputs = positions.map(([row, column]) => ({ kind: "position", position: {row, column} }));
                self.postMessage({type:"result", id, result:{kind:"suggestion", inputs}});
              };`,
            });
          });
        },
      },
    );
  },
);

/** @param {import("playwright").Page} page */
function turnConfirmationButtons(page) {
  return page.locator('div:has(> svg[viewBox="0 0 1100 1100"]) + div > button');
}

/** @param {import("playwright").Page} page */
async function previewBlackManaMove(page) {
  await page.locator('.board-rect[x="300"][y="600"]').click();
  await page.locator('.board-rect[x="200"][y="700"]').click();
}

test(
  "a pending or missing archive leaves live end-turn confirmation usable",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    const { hostMatch, guestMatch } = manaTurn(4);
    const sent = deferred();
    let submissions = 0;
    await fixture(
      async ({ page, coreSocketsReady, extrasGate }) => {
        await withinDeadline(coreSocketsReady);
        await page.getByRole("button", { name: "Bot", exact: true }).waitFor();
        const buttons = turnConfirmationButtons(page);
        const series = page.getByRole("group", { name: "Rematch series" });
        await previewBlackManaMove(page);
        await buttons.first().waitFor();
        await series.getByRole("button").first().click();
        await series.locator("button:disabled").first().waitFor();
        await buttons.first().click();
        await buttons.first().waitFor({ state: "detached" });
        assert.equal(await page.locator("#highlightsLayer > *").count(), 0);
        assert.equal(submissions, 0);

        await previewBlackManaMove(page);
        await buttons.first().waitFor();
        extrasGate.resolve();
        await series.locator("button:enabled").first().waitFor();
        await buttons.nth(1).click();
        await withinDeadline(sent.promise, 3000);
        assert.equal(submissions, 1);
        assert.equal(await page.locator("#highlightsLayer > *").count(), 0);
      },
      {
        healthyCoreSockets: true,
        initialMetadata: {
          hostRematches: { state: "open", indices: [1] },
          guestRematches: { state: "open", indices: [1] },
        },
        initialMatch: { matchId: inviteId + "1", hostMatch, guestMatch },
        onMove() {
          submissions++;
          sent.resolve();
        },
      },
    );
  },
);

for (const source of ["manual", "worker", "fallback"]) {
  test(
    `end-turn confirmation leaves the live board untouched until accepted (${source})`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      const { game, hostMatch, guestMatch } = manaTurn(
        source === "manual" ? 4 : 0,
      );
      /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").MoveCommand>} */
      const sent = Promise.withResolvers();
      let submissions = 0;
      let usedFallback = false;
      let requestedWorker = false;
      await fixture(
        async ({ page, coreSocketsReady }) => {
          await withinDeadline(coreSocketsReady);
          const bot = page.getByRole("button", { name: "Bot", exact: true });
          await bot.waitFor();
          const buttons = turnConfirmationButtons(page);
          const liveFen = () =>
            page.evaluate(async () => {
              const controller = await import("/src/game/gameController.ts");
              return controller.getFenForMoveHistoryIndex(
                controller.getVerboseTrackingEntities().length - 1,
              );
            });
          const original = await liveFen();
          assert.equal(original, hostMatch.fen);
          for (const accept of [false, true]) {
            if (source === "manual") {
              await previewBlackManaMove(page);
            } else {
              await bot.click();
            }
            await buttons.first().waitFor({ timeout: 5_000 });
            assert.equal(await liveFen(), original);
            assert.equal(submissions, 0);
            await buttons.nth(accept ? 1 : 0).click();
            await buttons.first().waitFor({ state: "detached" });
            if (!accept) assert.equal(await liveFen(), original);
          }
          const command = await withinDeadline(sent.promise, 3_000);
          const [moveFen, nextFen] = present(command.actions[0]);
          if (source === "manual") assert.equal(moveFen, "l4,7;l3,8");
          assert.equal(
            command.base,
            hostMatch.flatMovesString.split("-").length,
          );
          assert.equal(command.actions.length, 1);
          assert.equal(game.playFen(moveFen).kind, "complete");
          assert.equal(nextFen, game.toFen());
          assert.equal(await liveFen(), nextFen);
          assert.equal(submissions, 1);
          assert.equal(requestedWorker, source !== "manual");
          assert.equal(usedFallback, source === "fallback");
        },
        {
          healthyCoreSockets: true,
          initialMetadata: { hostColor: "black" },
          initialMatch: { hostMatch, guestMatch },
          beforeNavigate: async (page) => {
            page.on("console", (message) => {
              if (
                message.text().includes("falling back to main-thread automove")
              )
                usedFallback = true;
            });
            await page.route("**/automoveWorker.ts*", (route) => {
              requestedWorker = true;
              return source === "fallback" ? route.abort() : route.fallback();
            });
          },
          onMove(command) {
            submissions++;
            sent.resolve(command);
          },
        },
      );
    },
  );
}

/** @param {import("playwright").Page} page @param {number} index */
async function openHistoryAt(page, index) {
  const popup = page.getByRole("button", { name: "Move History", exact: true });
  await popup.click();
  await page
    .getByText(String(index) + ".", { exact: true })
    .locator("../..")
    .click();
  await page
    .locator('[aria-current="step"]')
    .filter({ hasText: String(index) + "." })
    .waitFor();
  return popup;
}

test(
  "Back closes the old move history while sign-in is loading and preserves the new one",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    const identityRequested = deferred();
    const releaseIdentity = deferred();
    await fixture(
      async ({ page }) => {
        const home = page.getByRole("button", {
          name: "Automatch",
          exact: true,
        });
        const signIn = page.getByRole("button", {
          name: "Sign In",
          exact: true,
        });
        const selected = page.locator('[aria-current="step"]');
        const playAndOpenHistory = async () => {
          await assertBoardAcceptsInput(page);
          await page.locator('.board-rect[x="500"][y="900"]').click();
          await openHistoryAt(page, 0);
        };
        try {
          await withinDeadline(identityRequested.promise);
          await home.waitFor();
          await navigateWithinApp(page, `/snapshot/${encodeURIComponent(fen)}`);
          await playAndOpenHistory();
          await page.goBack();
          await home.waitFor();
          assert.equal(await signIn.count(), 0);
          assert.equal(await selected.count(), 0);
          await playAndOpenHistory();
        } finally {
          releaseIdentity.resolve();
        }
        await signIn.waitFor();
        await page.getByText("1.", { exact: true }).locator("../..").click();
        await selected.getByText("1.", { exact: true }).waitFor();
      },
      {
        startFromHome: true,
        beforeNavigate: async (page) => {
          await page.route("**/auth/identity", async (route) => {
            if (route.request().method() !== "GET") return route.fallback();
            identityRequested.resolve();
            await releaseIdentity.promise;
            await route.fulfill({
              headers: { "Access-Control-Allow-Origin": "*" },
              json: { ok: true, profile: null },
            });
          });
        },
      },
    );
  },
);

for (const { initial, replacement } of [
  { initial: ["l10,5;l9,5", "l9,5;l10,5"], replacement: ["z", "l9,5;l9,4"] },
  {
    initial: ["l10,5;l9,5", "l9,5;l10,5", "l10,5;l9,5"],
    replacement: ["z", "z", "l9,5;l10,5", "l10,5;l9,4"],
  },
]) {
  test(
    "move history follows the final position after replacing move " +
      initial.length +
      " in a batch",
    { skip: benchmark, timeout: 60_000 },
    async () => {
      await fixture(
        async ({ page, coreSocketsReady, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          const popup = await openHistoryAt(page, initial.length - 1);
          publishMatch({
            revision: 2,
            hostMatch: whiteOpening([...initial, ...replacement]),
          });
          const drainer = page.locator(
            '#itemsLayer [data-asset-type="drainer"][y="900"][x="400"]',
          );
          await drainer.waitFor();
          await page
            .locator('[aria-current="step"]')
            .filter({ hasText: String(initial.length) + "." })
            .waitFor();
          await popup.click();
          assert.equal(await drainer.isVisible(), true);
          assert.equal(
            await page
              .getByRole("button", { name: "Undo", exact: true })
              .isEnabled(),
            true,
          );
        },
        {
          healthyCoreSockets: true,
          initialMatch: { hostMatch: whiteOpening(initial) },
        },
      );
    },
  );
}

test(
  "a stale reconnect blocks board moves and undo until a matching snapshot restores play",
  {
    smoke: true,
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    const moves = ["l10,5;l9,5", "l9,5;l10,5"];
    const opening = whiteOpening(moves);
    /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").MoveCommand>} */
    const sent = Promise.withResolvers();
    await fixture(
      async ({ page, coreSocketsReady }) => {
        await withinDeadline(coreSocketsReady);
        const home = page.locator(
          '#itemsLayer [data-asset-type="drainer"][x="500"][y="1000"]',
        );
        const undo = page.getByRole("button", { name: "Undo", exact: true });
        await home.waitFor();
        assert.equal(await undo.isEnabled(), true);
        await page.route(`**/invites/${inviteId}/bootstrap*`, (route) =>
          route.fulfill({ json: bootstrap }),
        );
        await page.evaluate(
          async ({ hostId, inviteId }) => {
            const { connection } =
              await import("/src/connection/connection.ts");
            connection.connectToGame(hostId, inviteId, false);
          },
          { hostId, inviteId },
        );
        const waitForMoves = (/** @type {boolean} */ enabled) =>
          page.waitForFunction(
            async ({ inviteId, enabled }) => {
              const { connection } =
                await import("/src/connection/connection.ts");
              return connection.canSendMove(inviteId) === enabled;
            },
            { inviteId, enabled },
          );
        await waitForMoves(false);
        const assertUnchanged = async () => {
          assert.equal(await home.isVisible(), true);
          assert.deepEqual(
            await page.evaluate(async () => {
              const { getFenForMoveHistoryIndex } =
                await import("/src/game/gameController.ts");
              return [
                getFenForMoveHistoryIndex(2),
                getFenForMoveHistoryIndex(3),
              ];
            }),
            [opening.fen, null],
          );
        };
        const moveDrainer = async () => {
          await page.locator('.board-rect[x="500"][y="1000"]').click();
          await page.locator('.board-rect[x="500"][y="900"]').click();
        };
        await moveDrainer();
        await assertUnchanged();
        if (await undo.isEnabled()) await undo.click();
        await assertUnchanged();

        await page.clock.fastForward(15_000);
        await waitForMoves(true);
        await moveDrainer();
        const command = await withinDeadline(sent.promise);
        const next = "l10,5;l9,5";
        assert.equal(command.base, moves.length);
        assert.deepEqual(command.actions, [
          [next, whiteOpening([...moves, next]).fen],
        ]);
      },
      {
        beforeNavigate: (page) => page.clock.install(),
        healthyCoreSockets: true,
        initialMatch: { revision: 2, hostMatch: opening },
        onMove: sent.resolve,
      },
    );
  },
);

test(
  "a reconnect keeps the previous board until both histories verify the new position and timer",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    const opening = whiteOpening(["l10,5;l9,4"]);
    const { game, hostMatch, guestMatch } = manaTurn(0);
    const endTurn = "l4,7;l3,8";
    assert.equal(game.playFen(endTurn).kind, "complete");
    await fixture(
      async ({ page, coreSocketsReady, reconnectHost, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        await installGameStateProbe(page);
        const probe = await page.evaluateHandle(async () => {
          const load = await import("/src/game/mainGameLoadState.ts");
          const { getFenForMoveHistoryIndex, getVerboseTrackingEntities } =
            await import("/src/game/gameController.ts");
          load.resetMainGameLoadedState();
          return () => {
            const { player, opponent } = window.gameStateProbe().playerInfo;
            return {
              fen: getFenForMoveHistoryIndex(
                getVerboseTrackingEntities().length - 1,
              ),
              ready: load.getMainGameLoadState().contentReady,
              timers: [player.timerVisible, opponent.timerVisible],
            };
          };
        });
        const board = () => probe.evaluate((read) => read());
        await reconnectHost({
          revision: 2,
          hostMatch: {
            ...hostMatch,
            version: 2,
            fen: game.toFen(),
            flatMovesString: `${hostMatch.flatMovesString}-${endTurn}`,
            timer: {
              state: "running",
              turnNumber: game.turnNumber,
              deadlineAtMs: Date.now() + 60_000,
            },
          },
        });
        assert.equal((await readReplacementState(page)).fen, game.toFen());
        assert.deepEqual(await board(), {
          fen: opening.fen,
          ready: false,
          timers: [false, false],
        });
        publishMatch({
          revision: 3,
          guestMatch: { ...guestMatch, version: 2 },
        });
        await page.getByText(/^\d+s$/).waitFor();
        await page
          .locator('#itemsLayer [data-asset-type="drainerB"][x="400"][y="500"]')
          .waitFor();
        assert.deepEqual(await board(), {
          fen: game.toFen(),
          ready: true,
          timers: [false, true],
        });
      },
      {
        healthyCoreSockets: true,
        initialMetadata: { hostColor: "black" },
        initialMatch: { hostMatch: record("black"), guestMatch: opening },
      },
    );
  },
);

test(
  "a reconnect redraws a selected history entry replaced by another tab",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    const initial = ["l10,5;l9,5", "l9,5;l10,5"];
    await fixture(
      async ({ page, coreSocketsReady, reconnectHost }) => {
        await withinDeadline(coreSocketsReady);
        await openHistoryAt(page, 1);
        const drainer = '#itemsLayer [data-asset-type="drainer"][y="900"]';
        await page.locator(`${drainer}[x="500"]`).waitFor();
        await reconnectHost({
          revision: 2,
          hostMatch: whiteOpening([
            ...initial,
            "z",
            "z",
            "l10,5;l9,4",
            "l9,4;l10,5",
          ]),
        });
        await page.locator(`${drainer}[x="400"]`).waitFor();
        assert.equal(
          await page
            .locator('[aria-current="step"]')
            .filter({ hasText: "1." })
            .isVisible(),
          true,
        );
      },
      {
        healthyCoreSockets: true,
        initialMatch: { hostMatch: whiteOpening(initial) },
      },
    );
  },
);

test(
  "a reconnect preserves the viewed move and result while a new rematch follows its own latest move",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    const opening = whiteOpening(["l10,5;l9,5", "l9,5;l10,5"]);
    await fixture(
      async ({ page, coreSocketsReady, reconnectHost, publishNextRematch }) => {
        await withinDeadline(coreSocketsReady);
        await installGameStateProbe(page);
        await page.waitForFunction(
          () => window.gameStateProbe().context.isGameOver,
        );
        await openHistoryAt(page, 1);
        const drainer = '#itemsLayer [data-asset-type="drainer"][x="500"]';
        const prior = page.locator(`${drainer}[y="900"]`);
        await prior.waitFor();
        await reconnectHost();
        assert.equal(await prior.isVisible(), true);
        assert.equal(
          await page.evaluate(() => window.gameStateProbe().context.isGameOver),
          true,
        );
        await publishNextRematch({ guestMatch: opening });
        await page.locator(`${drainer}[y="0"]`).waitFor();
        await page
          .locator('[aria-current="step"]')
          .filter({ hasText: "2." })
          .waitFor();
        assert.equal(
          await page.evaluate(() => window.gameStateProbe().context.isGameOver),
          false,
        );
      },
      {
        healthyCoreSockets: true,
        initialMatch: { hostMatch: { ...opening, status: "surrendered" } },
      },
    );
  },
);

test(
  "a takeback from another tab keeps move history visible and resumes live play on the same socket",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    const moves = ["l10,5;l9,5", "l9,5;l10,5"];
    await fixture(
      async ({ page, coreSocketsReady, publishMatch, requests, sockets }) => {
        await withinDeadline(coreSocketsReady);
        await page.waitForFunction(
          () =>
            performance.getEntriesByName("main-game:interaction-ready").length >
            0,
        );
        const drainer = '#itemsLayer [data-asset-type="drainer"][x="500"]';
        const home = page.locator(`${drainer}[y="1000"]`);
        const undo = page.getByRole("button", { name: "Undo", exact: true });
        await home.waitFor();
        assert.equal(await undo.isEnabled(), true);
        const popup = await openHistoryAt(page, 0);
        moves.push("z");
        const afterTakeback = whiteOpening(moves);
        publishMatch({ revision: 2, hostMatch: afterTakeback });
        await page.waitForFunction(async (fen) => {
          const controller = await import("/src/game/gameController.ts");
          return (
            controller.getFenForMoveHistoryIndex(1) === fen &&
            controller.getFenForMoveHistoryIndex(2) === null
          );
        }, afterTakeback.fen);
        assert.equal(await home.isVisible(), true);
        await popup.click();
        await page.locator(`${drainer}[y="900"]`).waitFor();
        assert.equal(await undo.isEnabled(), true);
        moves.push("l9,5;l10,5");
        publishMatch({ revision: 3, hostMatch: whiteOpening(moves) });
        await home.waitFor();
        await assertBoardAcceptsInput(page);
        await page.locator('.board-rect[x="500"][y="900"]').click();
        await page.locator(`${drainer}[y="900"]`).waitFor();
        moves.push("l10,5;l9,5", "z");
        publishMatch({ revision: 4, hostMatch: whiteOpening(moves) });
        await home.waitFor();
        assert.equal(await page.evaluate(hasPendingMoveJournal), false);
        assert.equal(sockets.length, 1);
        assert.equal(
          requests.some(
            ({ path }) =>
              path.endsWith("/snapshot") ||
              path.endsWith("/bootstrap") ||
              path.endsWith("/move"),
          ),
          false,
        );
      },
      {
        healthyCoreSockets: true,
        initialMatch: { hostMatch: whiteOpening(moves) },
      },
    );
  },
);

test(
  "a live update after a superseded move preserves the next selection across the retry deadline",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    const move = "l10,5;l9,5";
    const remote = whiteOpening([move, "l9,5;l10,5"]);
    /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").MoveCommand>} */
    const next = Promise.withResolvers();
    let moves = 0;
    await fixture(
      async ({ page, coreSocketsReady, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        await page
          .getByRole("button", { name: "Resign", exact: true })
          .waitFor();
        const url = `**/invites/${inviteId}/bootstrap*`;
        let reads = 0;
        await page.route(url, (route) =>
          ++reads === 1 ? route.fulfill({ status: 503 }) : route.fallback(),
        );
        const home = page.locator('.board-rect[x="500"][y="1000"]');
        const destination = page.locator('.board-rect[x="500"][y="900"]');
        const drainer = '#itemsLayer [data-asset-type="drainer"][x="500"]';
        await home.click();
        const [failed] = await Promise.all([
          page.waitForResponse(url),
          destination.click(),
        ]);
        assert.equal(failed.status(), 503);
        await page.locator(`${drainer}[y="900"]`).waitFor();
        publishMatch({ revision: 2, hostMatch: remote });
        await page.locator(`${drainer}[y="1000"]`).waitFor();
        await home.click();
        const highlight = page.locator("#highlightsLayer > *").first();
        await highlight.waitFor();
        await page.clock.fastForward(5_000);
        await page.evaluate(() => new Promise(requestAnimationFrame));
        assert.equal(await highlight.isVisible(), true);
        await destination.click();
        const command = await withinDeadline(next.promise, 3_000);
        assert.equal(command.base, 2);
        assert.equal(command.actions[0]?.[0], move);
        assert.equal(moves, 2);
        assert.equal(reads, 1);
      },
      {
        beforeNavigate: (page) => page.clock.install(),
        healthyCoreSockets: true,
        onMove(command) {
          if (++moves === 1)
            return {
              ok: true,
              inviteId,
              matchId: inviteId,
              actorUid: hostId,
              outcome: "superseded",
              fen: remote.fen,
              flatMovesString: remote.flatMovesString,
            };
          next.resolve(command);
        },
      },
    );
  },
);

test(
  "undo retries a failed reconnect after a move conflict without changing the board",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    const local = whiteOpening(["l10,5;l9,5"]);
    const remote = whiteOpening(["l10,5;l9,4"]);
    await fixture(
      async ({ page, coreSocketsReady }) => {
        await withinDeadline(coreSocketsReady);
        await assertBoardAcceptsInput(page);
        const bootstrapUrl = `**/invites/${inviteId}/bootstrap*`;
        const release = deferred();
        let attempts = 0;
        await page.route(bootstrapUrl, async (route) => {
          if (++attempts === 1) return route.fulfill({ status: 503 });
          await release.promise;
          await route.fallback();
        });
        const [failed] = await Promise.all([
          page.waitForResponse(bootstrapUrl),
          page.locator('.board-rect[x="500"][y="900"]').click(),
        ]);
        assert.equal(failed.status(), 503);
        await page.clock.setFixedTime(Date.now() + 3_000);
        const drainer = '#itemsLayer [data-asset-type="drainer"][y="900"]';
        const history = () =>
          page.evaluate(async () => {
            const { getFenForMoveHistoryIndex } =
              await import("/src/game/gameController.ts");
            return [getFenForMoveHistoryIndex(1), getFenForMoveHistoryIndex(2)];
          });
        try {
          await Promise.all([
            page.waitForRequest(bootstrapUrl),
            page.getByRole("button", { name: "Undo", exact: true }).click(),
          ]);
          assert.equal(
            await page.locator(`${drainer}[x="500"]`).isVisible(),
            true,
          );
          assert.deepEqual(await history(), [local.fen, null]);
        } finally {
          release.resolve();
        }
        await page.locator(`${drainer}[x="400"]`).waitFor();
        assert.deepEqual(await history(), [remote.fen, null]);
        assert.equal(attempts, 2);
      },
      {
        healthyCoreSockets: true,
        conflictingHostMatch: remote,
      },
    );
  },
);

/** @param {import("playwright").Page} page */
async function holdFailedBootstrap(page) {
  const url = `**/invites/${inviteId}/bootstrap*`;
  const requested = deferred();
  const release = deferred();
  await page.route(
    url,
    async (route) => {
      requested.resolve();
      await release.promise;
      await route.fulfill({ status: 503 });
    },
    { times: 1 },
  );
  return {
    requested: requested.promise,
    async failAndWaitForRetry() {
      const failed = page.waitForResponse(url);
      release.resolve();
      assert.equal((await failed).status(), 503);
      await Promise.all([
        page.waitForResponse(`**/invites/${inviteId}/metadata`, {
          timeout: 3_000,
        }),
        page.waitForResponse(url, { timeout: 3_000 }),
        page.clock.fastForward(5_000),
      ]);
    },
  };
}

/** @param {import("playwright").Page} page */
async function confirmRejectedResignation(page) {
  const [rejected, checked] = await Promise.all([
    page.waitForResponse("**/matches/surrender"),
    page.waitForResponse(`**/invites/${inviteId}/matches/${inviteId}/snapshot`),
    page.getByText("Resign", { exact: true }).click(),
  ]);
  assert.equal(rejected.status(), 503);
  const { snapshot } = jsonRecord(await checked.json());
  assert.equal(jsonRecord(jsonRecord(snapshot).hostMatch).status, "active");
}

for (const operation of [
  "an approved rematch switch",
  "a rejected resignation",
]) {
  test(
    `a revoked session resumes watching without joining during ${operation}`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      const rematch = operation === "an approved rematch switch";
      await fixture(
        async ({
          page,
          coreSocketsReady,
          nextMatchSocket,
          publishNextRematch,
          publishMatch,
          requests,
        }) => {
          await withinDeadline(coreSocketsReady);
          const action = page.getByRole("button", {
            name: rematch ? "Play Again" : "Resign",
            exact: true,
          });
          await action.waitFor();
          const url = page.url();
          const spectatorUid = "w".repeat(28);
          const ready = nextMatchSocket(spectatorUid);
          await revokeNextRefresh(page);
          await page.route(
            `**/invites/${inviteId}/bootstrap*`,
            (route) =>
              route.fulfill({
                status: 401,
                headers: { "Access-Control-Allow-Origin": "*" },
                json: { ok: false, error: "unauthenticated" },
              }),
            { times: 1 },
          );
          if (rematch) await publishNextRematch();
          else {
            await action.click();
            await confirmRejectedResignation(page);
            await withinDeadline(ready, 3000);
          }
          await page
            .getByRole("button", { name: "Watching" })
            .waitFor({ timeout: 3000 });
          const { context } = await readReplacementState(page);
          assert.equal(context.loginUid, spectatorUid);
          assert.equal(context.canWrite, false);
          assert.equal(context.matchId, rematch ? inviteId + "1" : inviteId);
          assert.equal(page.url(), url);
          assert.ok(!requests.some(({ path }) => path === "/invites/join"));
          const opening = whiteOpening(["l10,5;l9,5"]);
          publishMatch({
            revision: 2,
            ...(rematch ? { guestMatch: opening } : { hostMatch: opening }),
          });
          await page
            .locator(
              '#itemsLayer [data-asset-type="drainer"][x="500"][y="900"]',
            )
            .waitFor({ timeout: 3000 });
        },
        {
          healthyCoreSockets: true,
          holdExtras: false,
          ...(rematch ? { initialMatch: canonicalScoreMatchPair() } : {}),
        },
      );
    },
  );
}

test(
  "a terminal metadata error stops recovery after a rejected resignation on a live board",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady }) => {
        await withinDeadline(coreSocketsReady);
        const url = `**/invites/${inviteId}`;
        let reads = 0;
        await page.route(url + "/bootstrap*", (route) =>
          route.fulfill(rateLimitedBootstrap(10)),
        );
        await page.route(url + "/metadata", (route) => {
          reads++;
          return route.fulfill({
            status: 409,
            headers: { "Access-Control-Allow-Origin": "*" },
            json: {
              ok: false,
              error: "failed-precondition",
              message: "invite-invalid",
            },
          });
        });
        await page.getByRole("button", { name: "Resign", exact: true }).click();
        await Promise.all([
          waitForSilentRetry(page),
          confirmRejectedResignation(page),
        ]);
        await Promise.all([
          page.waitForResponse(url + "/metadata"),
          page.clock.fastForward(10_000),
        ]);
        await page
          .getByText("Couldn't load this game. Reload to try again.", {
            exact: true,
          })
          .waitFor({ timeout: 3_000 });
        await page.clock.fastForward(30_000);
        assert.equal(
          await page
            .getByRole("button", { name: /^(Play Again|End Match)$/ })
            .count(),
          0,
        );
        assert.equal(reads, 1);
      },
      {
        beforeNavigate: (page) => page.clock.install(),
        healthyCoreSockets: true,
        holdExtras: false,
      },
    );
  },
);

test(
  "a rejected resignation during a failed reconnect automatically restores play",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady }) => {
        await withinDeadline(coreSocketsReady);
        const resign = page.getByRole("button", {
          name: "Resign",
          exact: true,
        });
        await resign.waitFor();
        const reconnect = await holdFailedBootstrap(page);
        await page.evaluate(
          async ({ hostId, inviteId }) => {
            const { connection } =
              await import("/src/connection/connection.ts");
            connection.connectToGame(hostId, inviteId, false);
          },
          { hostId, inviteId },
        );
        await withinDeadline(reconnect.requested);
        await resign.click();
        await confirmRejectedResignation(page);
        const playAgain = page.getByRole("button", { name: "Play Again" });
        await playAgain.waitFor();
        await reconnect.failAndWaitForRetry();
        await resign.waitFor();
        assert.equal(await resign.isEnabled(), true);
        assert.equal(await playAgain.count(), 0);
        await page.locator('.board-rect[x="500"][y="1000"]').click();
        await page.locator("#highlightsLayer > *").first().waitFor();
      },
      {
        beforeNavigate: (page) => page.clock.install(),
        healthyCoreSockets: true,
        holdExtras: false,
      },
    );
  },
);

for (const retry of [false, true]) {
  test(
    `a rejected winning move restores the active game committed in another tab${retry ? " after an automatic retry" : ""}`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      const pair = canonicalScoreMatchPair({
        hostColor: "black",
        completed: false,
      });
      const other = present(Game.fromFen(pair.hostMatch.fen));
      const move = "l1,9;l1,8";
      assert.equal(other.playFen(move).kind, "complete");
      assert.equal(other.winner, undefined);
      await fixture(
        async ({ page, coreSocketsReady }) => {
          await withinDeadline(coreSocketsReady);
          const resign = page.getByRole("button", { name: "Resign" });
          await resign.waitFor();
          const reconnect = retry ? await holdFailedBootstrap(page) : null;
          const completedActions = page.getByRole("button", {
            name: /^(Play Again|End Match)$/,
          });
          await page.route("**/matches/snapshot**", async (route) => {
            await completedActions.nth(1).waitFor();
            await route.fallback();
          });
          await page.locator('.board-rect[x="100"][y="900"]').click();
          await page.locator('.board-rect[x="0"][y="1000"]').click();
          await reconnect?.failAndWaitForRetry();
          await page
            .locator('#itemsLayer [data-asset-type="manaB"][x="200"][y="900"]')
            .waitFor();
          assert.equal(
            await page.evaluate(async () => {
              const { getGameControlsSnapshot } =
                await import("/src/game/gameControlsStore.ts");
              return getGameControlsSnapshot().context.isGameOver;
            }),
            false,
          );
          await resign.waitFor();
          assert.equal(await completedActions.count(), 0);
        },
        {
          beforeNavigate: async (page) => {
            if (retry) await page.clock.install();
          },
          healthyCoreSockets: true,
          initialMetadata: { hostColor: "black" },
          initialMatch: pair,
          conflictingHostMatch: {
            ...pair.hostMatch,
            flatMovesString: `${pair.hostMatch.flatMovesString}-${move}`,
            fen: other.toFen(),
          },
        },
      );
    },
  );
}

/** @type {import("@mons/shared/invite-wagers").PublicMatchWagerState} */
const agreedWager = {
  schemaVersion: 1,
  state: "agreed",
  proposals: {},
  proposedBy: {},
  agreed: {
    material: "dust",
    count: 3,
    total: 6,
    proposerId: hostId,
    accepterId: guestId,
    acceptedAt: 1,
  },
  resolved: null,
  blocked: null,
};

/** @param {import("playwright").Page} page */
function storedRating(page) {
  return page.evaluate(async () => {
    const { storage } = await import("/src/utils/storage.ts");
    return storage.getPlayerRatingSnapshot();
  });
}

/**
 * @param {import("playwright").Page} page
 * @param {Required<import("@mons/shared/ratings").MatchRatingStats>} rating
 */
async function saveRatingInAnotherTab(page, rating) {
  const tab = await page.context().newPage();
  await tab.goto(new URL("/__loading-seed", page.url()).href);
  await tab.evaluate(async (stats) => {
    const { storage } = await import("/src/utils/storage.ts");
    storage.setPlayerRating(stats.rating);
    storage.setPlayerNonce(stats.nonce);
    storage.setPlayerTotalManaPoints(stats.totalManaPoints);
    storage.setPlayerRatingSnapshot(stats);
  }, rating);
  await tab.close();
  assert.deepEqual(await storedRating(page), rating);
}

test(
  "a delayed identity restores the name and keeps a rating another tab saved during startup",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    const host = canonicalProfile({ username: "Alice", nonce: 4 });
    const rating = {
      id: host.id,
      rating: 1720,
      profileRevision: 5,
      nonce: host.nonce,
      totalManaPoints: host.totalManaPoints,
      win: true,
    };
    const requested = deferred();
    const release = deferred();
    await fixture(
      async ({ page, coreSocketsReady }) => {
        try {
          await withinDeadline(coreSocketsReady);
          await withinDeadline(requested.promise, 5_000);
          await saveRatingInAnotherTab(page, rating);
          release.resolve();
          await page.waitForFunction(
            (key) => localStorage.getItem(key) === JSON.stringify("Alice"),
            applicationStorageKey("username"),
            { timeout: 5_000 },
          );
          assert.deepEqual(await storedRating(page), rating);
          await page
            .getByText("Alice • 1720", { exact: true })
            .waitFor({ timeout: 5_000 });
        } finally {
          release.resolve();
        }
      },
      {
        inviteId: "auto_abcdefghijk",
        healthyCoreSockets: true,
        sessionMode: "restored",
        holdExtras: false,
        beforeNavigate: async (page) => {
          await page.evaluate(
            async ({ host, hostId }) => {
              const { storage } = await import("/src/utils/storage.ts");
              storage.setLoginId(hostId);
              storage.setProfileId(host.id);
              storage.setUsername("Cached");
              storage.setPlayerRating(host.rating);
              storage.setPlayerNonce(host.nonce);
              storage.setPlayerTotalManaPoints(host.totalManaPoints);
            },
            { host, hostId },
          );
          const headers = await mockWagerPlayer(page, host, false);
          await page.route("**/profiles/lookup", (route) =>
            route.request().postDataJSON().id === guestId
              ? route.fulfill({
                  headers,
                  json: {
                    ok: true,
                    profile: canonicalProfile({ id: "other" }),
                  },
                })
              : route.fallback(),
          );
          await page.route("**/auth/identity", async (route) => {
            requested.resolve();
            await release.promise;
            return route.fallback();
          });
        },
      },
    );
  },
);

for (const [scenario, title] of /** @type {const} */ ([
  ["card", "updates an open opponent card and preserves the game count"],
  ["rematch", "refreshes ratings on the first snapshot of an accepted rematch"],
  [
    "lost-rematch",
    "refreshes ratings after every reply to the accepted rematch is lost",
  ],
  [
    "identity",
    "refreshes ratings when the restored identity arrives after the game ends",
  ],
  [
    "merged",
    "waits for the restored identity to correct a stale cached profile before refreshing ratings",
  ],
  [
    "opponent",
    "keeps confirmed ratings when a stale opponent profile arrives late",
  ],
  [
    "opponent-merge",
    "updates the player while a merged opponent's board and card wait for the new profile",
  ],
  [
    "opponent-merge-reconnect",
    "keeps an open opponent card in sync across a reconnect during a profile merge",
  ],
])) {
  test(
    `an early automatch surrender ${title}`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      const host = canonicalProfile({
        username: "Alice",
        rating: 1500,
        nonce: 4,
        eth: "0x" + "1".repeat(40),
      });
      const guest = canonicalProfile({
        id: "other",
        username: "Bob",
        rating: 1400,
        nonce: 8,
        eth: "0x" + "2".repeat(40),
      });
      const reconnectDuringMerge = scenario === "opponent-merge-reconnect";
      const mergedGuest =
        scenario === "opponent-merge" || reconnectDuringMerge
          ? canonicalProfile({
              ...guest,
              id: "merged-guest",
              username: "Robert",
              emoji: 5,
              rating: 1272,
              nonce: 12,
              totalManaPoints: 7,
            })
          : null;
      const inviteId = "auto_abcdefghijk";
      const pending = deferred();
      const releasePending = deferred();
      const identityRequested = deferred();
      const releaseIdentity = deferred();
      const guestRequested = deferred();
      const releaseGuest = deferred();
      const mergedGuestRequested = deferred();
      const releaseMergedGuest = deferred();
      let guestLookups = 0;
      const lostRematch = scenario === "lost-rematch";
      const rematch = scenario === "rematch" || lostRematch;
      const delayedIdentity = scenario === "identity" || scenario === "merged";
      const cachedId =
        scenario === "merged"
          ? JSON.stringify("cached-before-canonical-merge")
          : null;
      if (scenario !== "opponent") releaseGuest.resolve();
      if (!delayedIdentity) releaseIdentity.resolve();
      const ratingRequest = {
        inviteId,
        matchId: rematch ? inviteId + "1" : inviteId,
        playerId: hostId,
        opponentId: guestId,
      };
      /** @type {unknown[]} */
      const reads = [];
      await fixture(
        async ({
          page,
          coreSocketsReady,
          publishMatch,
          publishNextRematch,
          reconnectHost,
          requests,
        }) => {
          try {
            await withinDeadline(coreSocketsReady);
            await installGameStateProbe(page);
            const alice = page.getByText("Alice • 1500", { exact: true });
            const bob = page.getByText("Bob • 1400", { exact: true });
            await withinDeadline(identityRequested.promise, 5_000);
            if (!delayedIdentity) await alice.waitFor();
            await withinDeadline(guestRequested.promise);
            if (scenario !== "opponent") await bob.waitFor();
            if (rematch) {
              const connected = deferred();
              const hostMatch = record("black");
              /** @type {Record<string, unknown>[]} */
              const proposals = [];
              await page.route("**/rematches/propose", async (route) => {
                if (route.request().method() !== "POST")
                  return route.fallback();
                proposals.push(jsonRecord(route.request().postDataJSON()));
                if (proposals.length === 1)
                  publishNextRematch({
                    hostMatch,
                    guestMatch: { ...record("white"), status: "surrendered" },
                  }).then(connected.resolve, connected.reject);
                if (lostRematch) return route.abort("connectionreset");
                return route.fulfill({
                  headers: { "Access-Control-Allow-Origin": "*" },
                  json: {
                    ok: true,
                    inviteId,
                    actorUid: hostId,
                    matchId: ratingRequest.matchId,
                    rematches: { state: "open", indices: [1] },
                    match: hostMatch,
                  },
                });
              });
              await page
                .getByRole("button", { name: "Play Again", exact: true })
                .click();
              await withinDeadline(connected.promise, 5_000);
              if (lostRematch) {
                const proposal = present(proposals[0]);
                assert.equal(proposal.matchId, ratingRequest.matchId);
                assert.deepEqual(proposals, [proposal, proposal, proposal]);
                assert.ok(
                  requests.some(
                    ({ path }) => path === `/invites/${inviteId}/bootstrap`,
                  ),
                );
              }
            } else {
              publishMatch({
                revision: 2,
                guestMatch: { ...record("black"), status: "surrendered" },
              });
            }
            await page.waitForFunction(
              (id) =>
                window.gameStateProbe().activeMatchId === id &&
                window.gameStateProbe().context.isGameOver,
              ratingRequest.matchId,
            );
            if (delayedIdentity) {
              await page.clock.fastForward(1_000);
              await page.evaluate(() => new Promise(requestAnimationFrame));
              assert.equal(
                await page.evaluate(
                  (key) => localStorage.getItem(key),
                  applicationStorageKey("profileId"),
                ),
                cachedId,
              );
              assert.deepEqual(reads, []);
              releaseIdentity.resolve();
              await alice.waitFor({ timeout: 5_000 });
            }
            await withinDeadline(pending.promise, 5_000);
            assert.ok(await alice.isVisible());
            const card = page.locator('[data-shiny-card="true"]');
            if (scenario === "card" || mergedGuest) {
              await bob.click({ timeout: 5_000 });
              await card
                .getByText("1400", { exact: true })
                .waitFor({ timeout: 5_000 });
            }
            const originalGuest = mergedGuest
              ? await page.evaluateHandle(async (uid) => {
                  const { getStashedPlayerProfile } =
                    await import("/src/utils/playerMetadata.ts");
                  return getStashedPlayerProfile(uid);
                }, guestId)
              : null;
            const openCard =
              scenario === "card" ? present(await card.elementHandle()) : null;
            releasePending.resolve();
            const confirmed = page.getByText("Alice • 1631", { exact: true });
            await confirmed.waitFor({ timeout: 5_000 });
            if (originalGuest) {
              await withinDeadline(mergedGuestRequested.promise, 5_000);
              assert.ok(await bob.isVisible());
              assert.ok(
                await card.getByText("1400", { exact: true }).isVisible(),
              );
              assert.equal(
                await page.evaluate(
                  (key) => localStorage.getItem(key),
                  applicationStorageKey("playerRating"),
                ),
                "1631",
              );
              if (reconnectDuringMerge) await reconnectHost();
              releaseMergedGuest.resolve();
            }
            releaseGuest.resolve();
            await page
              .getByText(`${mergedGuest?.username ?? guest.username} • 1272`, {
                exact: true,
              })
              .waitFor({ timeout: 5_000 });
            if (openCard || mergedGuest) {
              await card
                .getByText("1272", { exact: true })
                .waitFor({ timeout: 5_000 });
            }
            if (mergedGuest && originalGuest) {
              assert.equal(guestLookups, reconnectDuringMerge ? 3 : 2);
              assert.ok(
                await card.getByText("Robert", { exact: true }).isVisible(),
              );
              assert.ok(
                await card.getByText("gp: 13", { exact: true }).isVisible(),
              );
              const avatar = card.locator('img[src*="/emojipack/regular/"]');
              const displayed = present(await avatar.getAttribute("src"));
              assert.match(displayed, /\/1\.webp$/);
              await page.evaluate(async () => {
                const { hideShinyCard } =
                  await import("/src/ui/shinyCardUiPort.ts");
                hideShinyCard();
              });
              await page
                .getByText("Robert • 1272", { exact: true })
                .click({ timeout: 5_000 });
              assert.equal(await avatar.getAttribute("src"), displayed);
              assert.equal(
                await page.evaluate(async (uid) => {
                  const { getStashedPlayerProfile } =
                    await import("/src/utils/playerMetadata.ts");
                  return getStashedPlayerProfile(uid)?.emoji;
                }, guestId),
                mergedGuest.emoji,
              );
              assert.deepEqual(
                await originalGuest.evaluate((profile) => [
                  profile?.id,
                  profile?.username,
                  profile?.rating,
                  profile?.nonce,
                ]),
                [guest.id, guest.username, guest.rating, guest.nonce],
              );
              await originalGuest.dispose();
            }
            if (openCard) {
              assert.ok(
                await openCard.evaluate(
                  (element) =>
                    element ===
                    document.querySelector('[data-shiny-card="true"]'),
                ),
              );
              assert.ok(
                await card.getByText("gp: 9", { exact: true }).isVisible(),
              );
            }
            assert.ok(await confirmed.isVisible());
            assert.deepEqual(reads, [ratingRequest, ratingRequest]);
            assert.deepEqual(
              await page.evaluate(
                (keys) => keys.map((key) => localStorage.getItem(key)),
                [
                  applicationStorageKey("profileId"),
                  applicationStorageKey("playerRating"),
                  applicationStorageKey("playerNonce"),
                  applicationStorageKey("playerTotalManaPoints"),
                ],
              ),
              [JSON.stringify(host.id), "1631", "4", "0"],
            );
            assert.equal(
              requests.some(({ path }) => path === "/ratings/update"),
              false,
            );
          } finally {
            releaseIdentity.resolve();
            releasePending.resolve();
            releaseGuest.resolve();
            releaseMergedGuest.resolve();
          }
        },
        {
          inviteId,
          healthyCoreSockets: true,
          sessionMode: "restored",
          holdExtras: false,
          ...(rematch && {
            initialMatch: {
              hostMatch: { ...record("white"), status: "surrendered" },
            },
            initialMetadata: {
              guestRematches: { state: "open", indices: [1] },
            },
          }),
          beforeNavigate: async (page) => {
            if (delayedIdentity) await page.clock.install();
            if (cachedId)
              await page.evaluate(
                ({ id, key, login, loginKey }) => {
                  localStorage.setItem(key, id);
                  localStorage.setItem(loginKey, JSON.stringify(login));
                },
                {
                  id: cachedId,
                  key: applicationStorageKey("profileId"),
                  login: hostId,
                  loginKey: applicationStorageKey("loginId"),
                },
              );
            const headers = await mockWagerPlayer(page, host, false);
            await page.route("**/auth/identity", async (route) => {
              identityRequested.resolve();
              await releaseIdentity.promise;
              return route.fallback();
            });
            await page.route("**/profiles/lookup", async (route) => {
              const { id } = route.request().postDataJSON();
              if (id === hostId)
                return route.fulfill({
                  headers,
                  json: { ok: true, profile: { ...host, profileRevision: 1 } },
                });
              if (id !== guestId) return route.fallback();
              if (++guestLookups > 1 && mergedGuest) {
                mergedGuestRequested.resolve();
                await releaseMergedGuest.promise;
                return route.fulfill({
                  headers,
                  json: {
                    ok: true,
                    profile: { ...mergedGuest, profileRevision: 2 },
                  },
                });
              }
              guestRequested.resolve();
              await releaseGuest.promise;
              return route.fulfill({
                headers,
                json: { ok: true, profile: { ...guest, profileRevision: 1 } },
              });
            });
            await page.route("**/ratings/read", async (route) => {
              const request = route.request().postDataJSON();
              reads.push(request);
              if (reads.length === 1) {
                pending.resolve();
                await releasePending.promise;
                return route.fulfill({
                  headers,
                  json: { ...request, ok: true, state: "pending" },
                });
              }
              return route.fulfill({
                headers,
                json: {
                  ...request,
                  ok: true,
                  state: "settled",
                  player: {
                    id: host.id,
                    profileRevision: 2,
                    nonce: host.nonce,
                    rating: 1631,
                    totalManaPoints: 0,
                    win: true,
                  },
                  opponent: {
                    id: mergedGuest?.id ?? guest.id,
                    profileRevision: 2,
                    nonce: mergedGuest?.nonce ?? guest.nonce,
                    rating: 1272,
                    totalManaPoints: mergedGuest?.totalManaPoints ?? 0,
                    win: false,
                  },
                },
              });
            });
          },
        },
      );
    },
  );
}

/**
 * @param {import("playwright").Page} page
 * @param {Required<import("@mons/shared/ratings").MatchRatingStats>} settledHost
 * @param {() => Promise<void>} whilePending
 * @param {string} [uid]
 * @param {number} [profileRevision]
 */
async function verifyDuringRatingRead(
  page,
  settledHost,
  whilePending,
  uid = hostId,
  profileRevision,
) {
  const verifyingStarted = deferred();
  const verify = deferred();
  await page.route("**/auth/methods/apple/verify", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    verifyingStarted.resolve();
    await verify.promise;
    await route.fulfill({
      headers: { "Access-Control-Allow-Origin": "*" },
      json: {
        ...canonicalAppearance(),
        ok: true,
        uid,
        profileId: settledHost.id,
        ...(profileRevision && { profileRevision, win: settledHost.win }),
        username: "Alicia",
        rating: 1500,
        nonce: settledHost.nonce,
        totalManaPoints: settledHost.totalManaPoints,
        linkedMethods: { apple: true, eth: false, sol: false, x: false },
        appleLinked: true,
        opId: "link-apple",
      },
    });
  });
  const linking = page.evaluate(async () => {
    const { connection } = await import("/src/connection/connection.ts");
    const { handleLoginSuccess } =
      await import("/src/connection/loginSuccess.ts");
    const { setAuthStatusGlobally } =
      await import("/src/connection/authentication.ts");
    const result = await connection.verifyAppleToken(
      "intent",
      "token",
      "settings",
    );
    if (!result.ok || !handleLoginSuccess(result))
      throw new Error("verification-rejected");
    setAuthStatusGlobally("authenticated");
  });
  try {
    await withinDeadline(verifyingStarted.promise, 5_000);
    await whilePending();
  } finally {
    verify.resolve();
    await linking;
  }
  await page
    .getByRole("button", { name: "Alicia", exact: true })
    .waitFor({ timeout: 5_000 });
}

for (const spectator of [false, true]) {
  test(
    `a ${spectator ? "spectator" : "linked login"} without a cached profile opens its owner card with the verified rating`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      const login = "l".repeat(28);
      const inviteId = "auto_abcdefghijk";
      const identity = deferred();
      const owner = canonicalProfile({
        username: "Alice",
        rating: 2500,
        nonce: 4,
      });
      const ranked = { ...owner, profileRevision: 2 };
      const host = spectator
        ? { ...ranked, id: "host", username: "Carol" }
        : ranked;
      const guest = {
        ...canonicalProfile({ id: "other", username: "Bob" }),
        profileRevision: 1,
      };
      await fixture(
        async ({ page, coreSocketsReady }) => {
          try {
            await withinDeadline(coreSocketsReady);
            const hostLabel = page.getByText(`${host.username} • 2500`, {
              exact: true,
            });
            await hostLabel.waitFor({ timeout: 5_000 });
            identity.resolve();
            await page
              .getByRole("button", { name: "Alice", exact: true })
              .waitFor();
            if (spectator) {
              await page
                .locator('button:has(img[alt=""][src^="data:"])')
                .hover();
              await page
                .locator('tr[data-current="true"]')
                .getByText("2500")
                .waitFor({ timeout: 5_000 });
              await page.mouse.move(1, 1);
            }
            await verifyDuringRatingRead(
              page,
              ranked,
              async () => {
                assert.ok(await hostLabel.isVisible());
              },
              login,
            );
            if (spectator) {
              assert.ok(await hostLabel.isVisible());
              assert.ok(
                await page.getByText("Bob • 1500", { exact: true }).isVisible(),
              );
            } else {
              await page
                .getByText("Alicia • 1500", { exact: true })
                .waitFor({ timeout: 5_000 });
            }
            await page
              .getByRole("button", { name: "Alicia", exact: true })
              .click();
            const card = page.locator('[data-shiny-card="true"]');
            await card.waitFor({ timeout: 5_000 });
            assert.ok(
              await card.getByText("1500", { exact: true }).isVisible(),
            );
          } finally {
            identity.resolve();
          }
        },
        {
          inviteId,
          spectator,
          healthyCoreSockets: true,
          sessionMode: "restored",
          initialSessionUid: login,
          holdExtras: false,
          beforeNavigate: async (page) => {
            const headers = { "Access-Control-Allow-Origin": "*" };
            await page.route("**/auth/identity", async (route) => {
              await identity.promise;
              await route.fulfill({
                headers,
                json: { ok: true, profile: owner },
              });
            });
            await page.route("**/profiles/lookup", (route) => {
              const profile =
                route.request().postDataJSON().id === hostId ? host : guest;
              return route.fulfill({ headers, json: { ok: true, profile } });
            });
            if (!spectator) return;
            await page.route("**/leaderboards/read", (route) =>
              route.fulfill({
                headers,
                json: { ok: true, profiles: [ranked] },
              }),
            );
            await page.route("**/invites/role/read", (route) =>
              route.fulfill({
                headers,
                json: {
                  ok: true,
                  inviteId,
                  hostId,
                  guestId,
                  actorUid: null,
                  role: "watch",
                },
              }),
            );
          },
        },
      );
    },
  );
}

test(
  "a leaderboard refresh during play updates both board labels and the open and reopened card",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    const alice = canonicalProfile({ username: "Alice", rating: 1500 });
    const bob = {
      ...canonicalProfile({
        id: "other",
        username: "Bob",
        eth: "0x" + "2".repeat(40),
        rating: 2500,
      }),
      profileRevision: 2,
    };
    const requested = deferred();
    const release = deferred();
    await fixture(
      async ({ page, coreSocketsReady, requests }) => {
        try {
          await withinDeadline(coreSocketsReady);
          const name = page.getByText(/^Bob • /);
          const card = page.locator('[data-shiny-card="true"]');
          await page.getByText("Alice • 1500", { exact: true }).waitFor();
          await page.getByText("Bob • 2500", { exact: true }).waitFor();
          await page.locator('button:has(img[alt=""][src^="data:"])').hover();
          await withinDeadline(requested.promise, 5_000);
          await page.mouse.move(1, 1);
          await page.clock.fastForward(getOutsideTapDismissThresholdMs(false));
          await name.click();
          await card.getByText("2500").waitFor({ timeout: 5_000 });
          release.resolve();
          await card.getByText("2440").waitFor({ timeout: 5_000 });
          assert.equal(await name.textContent(), "Bob • 2440");
          assert.equal(
            await page.getByText(/^Alice • /).textContent(),
            "Alice • 1530",
          );
          await name.click();
          await card.waitFor({ state: "hidden", timeout: 5_000 });
          await page.clock.fastForward(getOutsideTapDismissThresholdMs(false));
          await name.click();
          await card.waitFor({ timeout: 5_000 });
          assert.ok(await card.getByText("2440").isVisible());
          assert.equal(await name.textContent(), "Bob • 2440");
          assert.ok(!requests.some(({ path }) => path === "/ratings/read"));
        } finally {
          release.resolve();
        }
      },
      {
        inviteId: "auto_abcdefghijk",
        healthyCoreSockets: true,
        sessionMode: "restored",
        holdExtras: false,
        beforeNavigate: async (page) => {
          await page.clock.install();
          const headers = await mockWagerPlayer(page, alice, false);
          await page.route("**/profiles/lookup", (route) =>
            route.request().postDataJSON().id === guestId
              ? route.fulfill({ headers, json: { ok: true, profile: bob } })
              : route.fallback(),
          );
          await page.route("**/leaderboards/read", async (route) => {
            requested.resolve();
            await release.promise;
            const profiles = [
              { ...bob, rating: 2440, profileRevision: 3 },
              { ...alice, rating: 1530, profileRevision: 2 },
            ];
            await route.fulfill({ headers, json: { ok: true, profiles } });
          });
        },
      },
    );
  },
);

/**
 * @param {import("playwright").Page} page
 * @param {import("@mons/shared/profiles").CompletePlayerProfile} current
 */
async function assertOwnProfilePresentation(page, current) {
  const values = await page.evaluate(async (uid) => {
    const { getStashedPlayerProfile } =
      await import("/src/utils/playerMetadata.ts");
    const { storage } = await import("/src/utils/storage.ts");
    const cached = getStashedPlayerProfile(uid);
    return {
      cached: [
        cached?.username,
        cached?.emoji,
        cached?.cardBackgroundId,
        cached?.cardSubtitleId,
        cached?.profileCounter,
      ],
      stored: [
        storage.getUsername(""),
        storage.getPlayerEmojiId(1),
        storage.getCardBackgroundId(0),
        storage.getCardSubtitleId(0),
        storage.getProfileCounter("gp"),
      ],
    };
  }, hostId);
  const expected = [
    current.username,
    current.emoji,
    current.cardBackgroundId,
    current.cardSubtitleId,
    current.profileCounter,
  ];
  assert.deepEqual(values, { cached: expected, stored: expected });
  assert.equal(
    await page
      .getByRole("button", { name: present(current.username), exact: true })
      .isVisible(),
    true,
  );
}

const editableProfile = canonicalProfile({
  id: "host",
  username: "Alice",
  emoji: 2,
  cardBackgroundId: 7,
  profileMons: { angel: 0, demon: 0, mystic: 0, drainer: 0, spirit: 0 },
});

/**
 * @param {import("playwright").Page} page
 * @param {"lookup" | "custom" | "username"} path
 * @param {() => Promise<void>} action
 */
async function captureProfileRequest(page, path, action) {
  /** @type {PromiseWithResolvers<import("playwright").Route>} */
  const pending = Promise.withResolvers();
  const url = `**/profiles/${path}`;
  const intercept = (/** @type {import("playwright").Route} */ route) => {
    const request = route.request();
    if (
      request.method() !== "POST" ||
      (path === "lookup" && request.postDataJSON().id !== hostId)
    )
      return route.fallback();
    pending.resolve(route);
  };
  await page.route(url, intercept);
  try {
    await action();
    return await withinDeadline(pending.promise, 5000);
  } finally {
    await page.unroute(url, intercept);
  }
}

const profileHeaders = { "Access-Control-Allow-Origin": "*" };
const staleProfileEdit = {
  status: 409,
  headers: profileHeaders,
  json: {
    ok: false,
    error: "aborted",
    message: "profile-customization-stale",
  },
};
const revisionConflict = {
  ...staleProfileEdit,
  json: { ...staleProfileEdit.json, message: "profile-customization-conflict" },
};

/** @param {import("playwright").Route} route */
function guardedEdit(route) {
  const { ifProfileRevision, ifProfileId, ...edit } = route
    .request()
    .postDataJSON();
  assert.equal(ifProfileId, editableProfile.id);
  assert.ok(Number.isSafeInteger(ifProfileRevision) && ifProfileRevision > 0);
  return edit;
}

/**
 * @param {import("playwright").Route} route
 * @param {number} [revision]
 * @param {import("@mons/shared/profiles").ReadablePlayerProfile} [before]
 */
function savedProfileEdit(route, revision, before = editableProfile) {
  const { field, slot, ifCurrent, value, ifProfileRevision } = route
    .request()
    .postDataJSON();
  return {
    headers: profileHeaders,
    json:
      slot || ifCurrent !== undefined
        ? {
            ok: true,
            applied: { field, value },
            profileRevision: revision ?? ifProfileRevision + 1,
            ...(revision &&
              revision > ifProfileRevision + 1 && {
                profile: {
                  ...before,
                  ...(field === "emojiAndAura" ? value : { [field]: value }),
                  profileRevision: revision,
                },
              }),
          }
        : { ok: true },
  };
}

/**
 * @param {import("playwright").Route} route
 * @param {import("@mons/shared/profiles").ReadablePlayerProfile} [profile]
 * @param {number} [revision]
 */
async function replyToProfileRequest(route, profile, revision) {
  await route.fulfill(
    profile
      ? { headers: profileHeaders, json: { ok: true, profile } }
      : savedProfileEdit(route, revision),
  );
  await present(await route.request().response()).finished();
  await route
    .request()
    .frame()
    .page()
    .evaluate(() => new Promise(requestAnimationFrame));
}

/** @param {import("playwright").Page} page */
function waitForProfileSaves(page) {
  return page.waitForFunction(
    (prefix) =>
      !Object.keys(sessionStorage).some((key) => key.startsWith(prefix)),
    pendingProfileEditPrefix,
    { timeout: 5000 },
  );
}

/** @param {import("playwright").Page} page @param {import("@mons/shared/profiles").ReadablePlayerProfile} [initial] */
async function mockEditableProfile(page, initial = editableProfile) {
  const { profileRevision = 1, ...profile } = initial;
  const headers = await mockWagerPlayer(page, initial, false);
  await page.route("**/profiles/lookup", (route) => {
    const { id, includeProfileRevision } = route.request().postDataJSON();
    if (id === hostId && includeProfileRevision)
      return route.fulfill({
        headers,
        json: { ok: true, profile: { ...profile, profileRevision } },
      });
    return id === guestId
      ? route.fulfill({
          headers,
          json: {
            ok: true,
            profile: canonicalProfile({ id: "guest", username: "Bob" }),
          },
        })
      : route.fallback();
  });
}

/**
 * @param {string} title
 * @param {(page: import("playwright").Page, reconnect: () => Promise<import("playwright").Route>) => Promise<void>} run
 */
function testProfileReconnect(title, run) {
  test(
    title,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    () =>
      fixture(
        async ({ page, coreSocketsReady, reconnectHost }) => {
          await withinDeadline(coreSocketsReady);
          await page
            .getByText(`Alice • ${editableProfile.rating}`, { exact: true })
            .waitFor();
          await run(page, () =>
            captureProfileRequest(page, "lookup", reconnectHost),
          );
        },
        {
          sessionMode: "restored",
          healthyCoreSockets: true,
          holdExtras: false,
          beforeNavigate: mockEditableProfile,
        },
      ),
  );
}

/** @param {import("playwright").Page} page */
function cardBackground(page) {
  return page.locator('[data-shiny-card="true"] img[src*="/backgrounds/"]');
}

/** @param {import("playwright").Page} page @param {number} index */
function cardSubtitle(page, index) {
  return page.getByText(getAsciimojiAtIndex(index), { exact: true });
}

/** @param {import("playwright").Page} page */
async function openProfileEditor(page) {
  await page.getByRole("button", { name: "Alice", exact: true }).click();
  const background = cardBackground(page);
  await background.dispatchEvent("click");
  return async (/** @type {number} */ expected) => {
    const save = await captureProfileRequest(page, "custom", () =>
      background.dispatchEvent("click"),
    );
    assert.deepEqual(guardedEdit(save), {
      field: "cardBackgroundId",
      value: expected,
      ifCurrent: expected - 1,
    });
    return save;
  };
}

/** @param {import("playwright").Page} page */
function storedBackground(page) {
  return page.evaluate(
    (key) => localStorage.getItem(key),
    applicationStorageKey("cardBackgroundId"),
  );
}

/** @param {import("playwright").Page} page @param {number} value */
function waitForBackground(page, value) {
  return page
    .locator(`[data-shiny-card="true"] img[src$="/backgrounds/${value}.webp"]`)
    .waitFor({ state: "attached", timeout: 5000 });
}

/** @param {import("playwright").Page} page */
async function openSecondEditor(page) {
  const other = await page.context().newPage();
  await mockEditableProfile(other, { ...editableProfile, profileRevision: 1 });
  await other.goto(page.url());
  await openProfileEditor(other);
  return other;
}

/** @param {import("playwright").Page} page */
async function queueBackgroundEdit(page) {
  const change = await openProfileEditor(page);
  const pending = await change(8);
  await waitForBackground(page, 8);
  await cardBackground(page).dispatchEvent("click");
  await waitForBackground(page, 9);
  return pending;
}

/** @param {import("playwright").Page} page */
async function trackProfileWrites(page) {
  /** @type {unknown[]} */
  const writes = [];
  await page.route("**/profiles/custom", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    writes.push(route.request().postDataJSON());
    return route.fulfill(savedProfileEdit(route));
  });
  return writes;
}

/** @param {import("playwright").Page} page @param {string} field */
async function failNextCacheWrite(page, field) {
  await page.evaluate((key) => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (
      /** @type {string} */ k,
      /** @type {string} */ v,
    ) {
      if (this === localStorage && k === key) {
        Storage.prototype.setItem = write;
        throw new DOMException("full", "QuotaExceededError");
      }
      write.call(this, k, v);
    };
  }, applicationStorageKey(field));
}

const savedBackground = /** @type {const} */ ({
  ...editableProfile,
  cardBackgroundId: 8,
  profileRevision: 2,
});

/** @param {import("playwright").Page} page */
async function selectInventoryBackground(page) {
  const pending = await captureProfileRequest(page, "custom", () =>
    page.evaluate(async () => {
      const { setOwnershipVerifiedSpecialItem } =
        await import("/src/ui/shinyCardUiPort.ts");
      setOwnershipVerifiedSpecialItem(1);
    }),
  );
  assert.deepEqual(guardedEdit(pending), {
    field: "cardBackgroundId",
    value: 100,
    ifCurrent: 7,
  });
  await waitForBackground(page, 100);
  return pending;
}

for (const action of [
  "mining a rock",
  "finishing the tutorial",
  "unlinking X",
]) {
  testProfileReconnect(
    `the first background edit sticks after ${action}`,
    async (page, reconnect) => {
      await replyToProfileRequest(await reconnect(), {
        ...editableProfile,
        profileRevision: 1,
      });
      if (action === "mining a rock") {
        await page.route("**/mining/rock", (route) => {
          const { date, materials } = route.request().postDataJSON();
          return route.fulfill({
            headers: profileHeaders,
            json: { ok: true, mining: { lastRockDate: date, materials } },
          });
        });
        const { delta, materials } = await page.evaluate(async (id) => {
          const { rocksMiningService } =
            await import("/src/services/rocksMiningService.ts");
          const { delta } = rocksMiningService.didBreakRock();
          await rocksMiningService.getPendingMine(id);
          return {
            delta,
            materials: rocksMiningService.getSnapshot().materials,
          };
        }, editableProfile.id);
        assert.deepEqual(materials, delta);
      } else if (action === "finishing the tutorial") {
        await trackProfileWrites(page);
        const progress = ["completedProblems", "tutorialCompleted"].map(
          (field) =>
            page.waitForResponse(
              (res) =>
                res.url().endsWith("/profiles/custom") &&
                res.request().postDataJSON()?.field === field,
            ),
        );
        const ids = await page.evaluate(async () => {
          const { markProblemCompleted, problems } =
            await import("/src/content/problems.ts");
          const { storage } = await import("/src/utils/storage.ts");
          const ids = problems.map(({ id }) => id);
          const last = ids.at(-1);
          if (!last) throw new Error("missing-tutorial-problem");
          storage.setCompletedProblemIds(ids.slice(0, -1));
          markProblemCompleted(last);
          return ids;
        });
        assert.deepEqual(
          (await Promise.all(progress)).map((res) =>
            res.request().postDataJSON(),
          ),
          [
            { field: "completedProblems", value: ids },
            { field: "tutorialCompleted", value: true },
          ],
        );
      } else {
        await page.route("**/auth/methods/unlink", (route) => {
          assert.equal(route.request().postDataJSON().method, "x");
          return route.fulfill({
            headers: profileHeaders,
            json: {
              ok: true,
              profileId: editableProfile.id,
              linkedMethods: { apple: true, eth: false, sol: false, x: false },
              appleLinked: true,
            },
          });
        });
        await page.evaluate(async () => {
          const { connection } = await import("/src/connection/connection.ts");
          (await connection.unlinkAuthMethod("x")).read();
        });
      }
      const change = await openProfileEditor(page);
      const first = await change(8);
      assert.equal(first.request().postDataJSON().ifProfileRevision, 1);
      const revision = action === "finishing the tutorial" ? 4 : 3;
      await replyToProfileRequest(first, undefined, revision);
      await waitForProfileSaves(page);
      await waitForBackground(page, 8);
      await assertOwnProfilePresentation(page, savedBackground);
      const next = await change(9);
      assert.equal(next.request().postDataJSON().ifProfileRevision, revision);
      await replyToProfileRequest(next);
      await waitForProfileSaves(page);
      await waitForBackground(page, 9);
    },
  );
}

testProfileReconnect(
  "a rejected inventory edit affects only the editing tab",
  async (page) => {
    const peer = await openSecondEditor(page);
    const peerReads = await trackProfileLookups(peer, editableProfile);
    await openProfileEditor(page);
    const pending = await selectInventoryBackground(page);
    const pendingKeys = (/** @type {import("playwright").Page} */ tab) =>
      tab.evaluate((prefix) => {
        const matches = (/** @type {string} */ key) => key.startsWith(prefix);
        return {
          local: Object.keys(localStorage).filter(matches).length,
          session: Object.keys(sessionStorage).filter(matches).length,
        };
      }, pendingProfileEditPrefix);
    assert.deepEqual(await pendingKeys(page), { local: 0, session: 1 });
    assert.deepEqual(await pendingKeys(peer), { local: 0, session: 0 });
    await waitForBackground(peer, 7);
    await assertOwnProfilePresentation(peer, editableProfile);
    await pending.fulfill({
      status: 403,
      headers: profileHeaders,
      json: {
        ok: false,
        error: "permission-denied",
        message: "profile-customization-not-owned",
      },
    });
    await waitForProfileSaves(page);
    for (const tab of [page, peer]) {
      await waitForBackground(tab, 7);
      await assertOwnProfilePresentation(tab, editableProfile);
      assert.ok(await tab.locator(".shiny-card-undo-button").isDisabled());
    }
    assert.equal(peerReads(), 0);
    await peer.close();
  },
);

testProfileReconnect(
  "a background save refreshes the other tab's subtitle before its first edit",
  async (page) => {
    const peer = await openSecondEditor(page);
    const change = await openProfileEditor(page);
    const beforeSave = /** @type {const} */ ({
      ...editableProfile,
      cardSubtitleId: 4,
      profileRevision: 2,
    });
    const reads = await trackProfileLookups(page, beforeSave);
    const save = await change(8);
    assert.equal(save.request().postDataJSON().ifProfileRevision, 2);
    assert.equal(reads(), 1);
    const current = /** @type {const} */ ({
      ...beforeSave,
      cardBackgroundId: 8,
      profileRevision: 3,
    });
    const peerReads = await trackProfileLookups(peer, current);
    assert.ok(await cardSubtitle(page, 4).isVisible());
    await waitForBackground(peer, 7);
    assert.equal(await cardSubtitle(peer, 4).isVisible(), false);
    await replyToProfileRequest(save);
    await waitForProfileSaves(page);
    await waitForBackground(peer, 8);
    await assertOwnProfilePresentation(peer, current);
    assert.equal(peerReads(), 1);
    const next = await captureProfileRequest(peer, "custom", () =>
      cardSubtitle(peer, 4).dispatchEvent("click"),
    );
    assert.deepEqual(next.request().postDataJSON(), {
      field: "cardSubtitleId",
      value: 5,
      ifCurrent: 4,
      ifProfileRevision: 3,
      ifProfileId: editableProfile.id,
    });
    assert.equal(peerReads(), 1);
    await trackProfileLookups(page, {
      ...current,
      cardSubtitleId: 5,
      profileRevision: 4,
    });
    await replyToProfileRequest(next);
    await waitForProfileSaves(peer);
    await cardSubtitle(page, 5).waitFor();
    await peer.close();
  },
);

testProfileReconnect(
  "a peer without BroadcastChannel refreshes once when another tab saves a background",
  async (page) => {
    const peer = await page.context().newPage();
    await peer.addInitScript(() => {
      Reflect.deleteProperty(window, "BroadcastChannel");
    });
    await mockEditableProfile(peer);
    await peer.goto(page.url());
    await openProfileEditor(peer);
    await waitForBackground(peer, 7);
    const reads = await trackProfileLookups(peer, savedBackground);
    const change = await openProfileEditor(page);
    const pending = await change(8);
    assert.equal(reads(), 0);
    await replyToProfileRequest(pending);
    await waitForProfileSaves(page);
    await waitForBackground(peer, 8);
    await assertOwnProfilePresentation(peer, savedBackground);
    assert.equal(reads(), 1);
    await peer.close();
  },
);

testProfileReconnect(
  "a lost background reply refreshes both tabs only after the save is confirmed",
  async (page) => {
    const peer = await openSecondEditor(page);
    const change = await openProfileEditor(page);
    const save = await change(8);
    const peerReads = await trackProfileLookups(peer, savedBackground);
    const writes = await trackProfileWrites(page);
    const confirm = await captureProfileRequest(page, "lookup", () =>
      save.abort("connectionreset"),
    );
    await waitForBackground(peer, 7);
    await assertOwnProfilePresentation(peer, editableProfile);
    assert.equal(peerReads(), 0);
    await replyToProfileRequest(confirm, savedBackground);
    await waitForProfileSaves(page);
    for (const tab of [page, peer]) {
      await waitForBackground(tab, 8);
      await assertOwnProfilePresentation(tab, savedBackground);
    }
    assert.equal(peerReads(), 1);
    assert.deepEqual(writes, []);
    await peer.close();
  },
);

testProfileReconnect(
  "an unconfirmed background change clears only background Undo history",
  async (page) => {
    const change = await openProfileEditor(page);
    await replyToProfileRequest(await change(8));
    const subtitle = await captureProfileRequest(page, "custom", () =>
      cardSubtitle(page, 0).dispatchEvent("click"),
    );
    await replyToProfileRequest(subtitle);
    const current = /** @type {const} */ ({
      ...savedBackground,
      cardSubtitleId: 1,
      profileRevision: 3,
    });
    const pending = await change(9);
    await trackProfileLookups(page, current);
    await pending.abort("connectionreset");
    await waitForProfileSaves(page);
    await waitForBackground(page, 8);
    await assertOwnProfilePresentation(page, current);
    const button = page.locator(".shiny-card-undo-button");
    const undo = await captureProfileRequest(page, "custom", () =>
      button.dispatchEvent("click"),
    );
    assert.deepEqual(undo.request().postDataJSON(), {
      field: "cardSubtitleId",
      ifCurrent: 1,
      value: 0,
      ifProfileRevision: 3,
      ifProfileId: editableProfile.id,
    });
    await replyToProfileRequest(undo);
    await waitForProfileSaves(page);
    assert.ok(await button.isDisabled());
    await assertOwnProfilePresentation(page, savedBackground);
  },
);

testProfileReconnect(
  "rapid background clicks display locally and save only the latest queued selection",
  async (page) => {
    const first = await queueBackgroundEdit(page);
    const writes = await trackProfileWrites(page);
    await cardBackground(page).dispatchEvent("click");
    await waitForBackground(page, 10);
    assert.deepEqual(writes, []);
    assert.equal(await storedBackground(page), "7");
    await replyToProfileRequest(first);
    await waitForProfileSaves(page);
    assert.deepEqual(writes, [
      {
        field: "cardBackgroundId",
        value: 10,
        ifCurrent: 8,
        ifProfileRevision: 2,
        ifProfileId: editableProfile.id,
      },
    ]);
    await assertOwnProfilePresentation(page, {
      ...editableProfile,
      cardBackgroundId: 10,
    });
  },
);

testProfileReconnect(
  "concurrent background and subtitle edits in different tabs preserve both choices",
  async (page) => {
    const peer = await openSecondEditor(page);
    const first = await (await openProfileEditor(page))(8);
    await trackProfileLookups(peer, savedBackground);
    const next = await captureProfileRequest(peer, "custom", async () => {
      await cardSubtitle(peer, 0).dispatchEvent("click");
      await cardSubtitle(peer, 1).waitFor();
      await waitForBackground(peer, 7);
      assert.ok(await cardSubtitle(page, 0).isVisible());
      await replyToProfileRequest(first);
    });
    await waitForBackground(peer, 8);
    assert.deepEqual(next.request().postDataJSON(), {
      field: "cardSubtitleId",
      value: 1,
      ifCurrent: 0,
      ifProfileRevision: 1,
      ifProfileId: editableProfile.id,
    });
    const current = /** @type {const} */ ({
      ...savedBackground,
      cardSubtitleId: 1,
      profileRevision: 3,
    });
    await trackProfileLookups(page, current);
    await next.fulfill(savedProfileEdit(next, 3, savedBackground));
    await waitForProfileSaves(peer);
    for (const tab of [page, peer]) {
      await cardSubtitle(tab, 1).waitFor();
      await assertOwnProfilePresentation(tab, current);
    }
    await peer.close();
  },
);

testProfileReconnect(
  "reloading during a background edit's initial revision lookup replays the edit",
  async (page) => {
    await openProfileEditor(page);
    const initial = await captureProfileRequest(page, "lookup", () =>
      cardBackground(page).dispatchEvent("click"),
    );
    await waitForBackground(page, 8);
    const writes = await trackProfileWrites(page);
    await page.reload({ waitUntil: "commit" });
    await initial.abort().catch(() => {});
    await openProfileEditor(page);
    await waitForProfileSaves(page);
    assert.deepEqual(writes, [
      {
        field: "cardBackgroundId",
        value: 8,
        ifCurrent: 7,
        ifProfileRevision: 1,
        ifProfileId: editableProfile.id,
      },
    ]);
    await waitForBackground(page, 8);
  },
);

testProfileReconnect(
  "reopening a sent counter edit cannot undo another device's newer selection",
  async (page) => {
    await openProfileEditor(page);
    const counter = page.locator('[data-shiny-card="true"]').getByText(/^gp: /);
    const first = await captureProfileRequest(page, "custom", () =>
      counter.dispatchEvent("click"),
    );
    const request = first.request().postDataJSON();
    assert.deepEqual(request, {
      field: "profileCounter",
      value: "mp",
      ifCurrent: "gp",
      ifProfileRevision: 1,
      ifProfileId: editableProfile.id,
    });
    const url = page.url();
    await page.goto(new URL("/__loading-seed", url).href);
    await first.fulfill(savedProfileEdit(first, 2)).catch(() => {});

    await mockEditableProfile(page, { ...editableProfile, profileRevision: 3 });
    /** @type {unknown[]} */
    const attempts = [];
    await page.route("**/profiles/custom", (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      attempts.push(route.request().postDataJSON());
      return route.fulfill(revisionConflict);
    });
    await page.goto(url);
    await openProfileEditor(page);
    await waitForProfileSaves(page);
    assert.ok(attempts.length <= 1);
    if (attempts.length) assert.deepEqual(attempts[0], request);
    assert.ok(await counter.isVisible());
  },
);

testProfileReconnect(
  "reloading an in-flight save uses its original guards and never retries on a newer revision",
  async (page) => {
    const change = await openProfileEditor(page);
    const pending = await change(8);
    const replay = await captureProfileRequest(page, "custom", async () => {
      await page.reload({ waitUntil: "commit" });
    });
    assert.deepEqual(
      replay.request().postDataJSON(),
      pending.request().postDataJSON(),
    );
    await pending.fulfill(savedProfileEdit(pending)).catch(() => {});
    const writes = await trackProfileWrites(page);
    const reads = await trackProfileLookups(page, {
      ...editableProfile,
      profileRevision: 3,
    });
    await replay.fulfill(revisionConflict);
    await openProfileEditor(page);
    await waitForProfileSaves(page);
    await waitForBackground(page, 7);
    await assertOwnProfilePresentation(page, editableProfile);
    assert.deepEqual(writes, []);
    assert.equal(reads(), 1);
  },
);

for (const [source, queued] of /** @type {const} */ ([
  ["identity", false],
  ["identity", true],
  ["replay conflict", false],
  ["replay conflict", true],
  ["a second reload during replay", true],
  ["a second reload during confirmation", false],
])) {
  testProfileReconnect(
    `a reload notifies the other tab when the saved background is confirmed by ${source}${queued ? " with another click queued" : ""}`,
    async (page) => {
      const peer = await openSecondEditor(page);
      const reads = await trackProfileLookups(peer, savedBackground);
      const change = await openProfileEditor(page);
      const pending = await change(8);
      if (queued) {
        await cardBackground(page).dispatchEvent("click");
        await waitForBackground(page, 9);
      }
      const reload = async () => {
        await page.reload({ waitUntil: "commit" });
        await pending.abort().catch(() => {});
      };
      if (source === "identity") {
        await mockEditableProfile(page, savedBackground);
        await reload();
      } else {
        const replay = await captureProfileRequest(page, "custom", reload);
        if (source === "replay conflict") {
          await trackProfileLookups(page, savedBackground);
          await replay.fulfill(staleProfileEdit);
        } else {
          const interrupted =
            source === "a second reload during replay"
              ? replay
              : await captureProfileRequest(page, "lookup", () =>
                  replay.fulfill(staleProfileEdit),
                );
          await mockEditableProfile(page, savedBackground);
          await page.reload({ waitUntil: "commit" });
          await interrupted.abort().catch(() => {});
        }
      }
      await openProfileEditor(page);
      await waitForProfileSaves(page);
      await waitForBackground(page, 8);
      await waitForBackground(peer, 8);
      assert.equal(reads(), 1);
      await peer.close();
    },
  );
}

testProfileReconnect(
  "reloading keeps the original revision of an edit queued behind another field",
  async (page) => {
    await openProfileEditor(page);
    const subtitle = await captureProfileRequest(page, "custom", () =>
      cardSubtitle(page, 0).dispatchEvent("click"),
    );
    await cardBackground(page).dispatchEvent("click");
    await waitForBackground(page, 8);
    await mockEditableProfile(page, {
      ...editableProfile,
      cardSubtitleId: 1,
      profileRevision: 4,
    });
    const replay = await captureProfileRequest(page, "custom", async () => {
      await page.reload({ waitUntil: "commit" });
      await subtitle.abort().catch(() => {});
    });
    assert.deepEqual(replay.request().postDataJSON(), {
      field: "cardBackgroundId",
      value: 8,
      ifCurrent: 7,
      ifProfileRevision: 1,
      ifProfileId: editableProfile.id,
    });
    const writes = await trackProfileWrites(page);
    await replay.fulfill(revisionConflict);
    await openProfileEditor(page);
    await waitForProfileSaves(page);
    assert.deepEqual(writes, []);
    await waitForBackground(page, 7);
  },
);

testProfileReconnect(
  "a committed profile fills unrelated fields without a second lookup or write",
  async (page, reconnect) => {
    await replyToProfileRequest(await reconnect(), {
      ...editableProfile,
      profileRevision: 1,
    });
    const save = await (await openProfileEditor(page))(8);
    const reads = await trackProfileLookups(page, savedBackground);
    const writes = await trackProfileWrites(page);
    await save.fulfill(
      savedProfileEdit(save, 5, { ...editableProfile, cardSubtitleId: 3 }),
    );
    await waitForProfileSaves(page);
    await waitForBackground(page, 8);
    assert.ok(await cardSubtitle(page, 3).isVisible());
    assert.equal(reads(), 0);
    assert.deepEqual(writes, []);
  },
);

testProfileReconnect(
  "only an acknowledged edit to the same field advances a queued guard",
  async (page) => {
    const change = await openProfileEditor(page);
    const first = await change(8);
    await cardSubtitle(page, 0).dispatchEvent("click");
    await cardBackground(page).dispatchEvent("click");
    await waitForBackground(page, 9);
    const previous = /** @type {const} */ ({
      ...editableProfile,
      profileCounter: "mp",
    });
    const next = await captureProfileRequest(page, "custom", () =>
      first.fulfill(savedProfileEdit(first, 3, previous)),
    );
    assert.deepEqual(next.request().postDataJSON(), {
      field: "cardSubtitleId",
      value: 1,
      ifCurrent: 0,
      ifProfileRevision: 1,
      ifProfileId: editableProfile.id,
    });
    const saved = /** @type {const} */ ({ ...previous, cardBackgroundId: 8 });
    const last = await captureProfileRequest(page, "custom", () =>
      next.fulfill(savedProfileEdit(next, 4, saved)),
    );
    assert.deepEqual(last.request().postDataJSON(), {
      field: "cardBackgroundId",
      value: 9,
      ifCurrent: 8,
      ifProfileRevision: 3,
      ifProfileId: editableProfile.id,
    });
    await last.fulfill(
      savedProfileEdit(last, 5, { ...saved, cardSubtitleId: 1 }),
    );
    await waitForProfileSaves(page);
    await waitForBackground(page, 9);
    assert.ok(await cardSubtitle(page, 1).isVisible());
    await assertOwnProfilePresentation(page, {
      ...saved,
      cardSubtitleId: 1,
      cardBackgroundId: 9,
    });
  },
);

for (const restored of /** @type {const} */ ([7, 8, 10])) {
  testProfileReconnect(
    `reloading with background ${restored} replays the latest click only on the original background`,
    async (page) => {
      const pending = await queueBackgroundEdit(page);
      const current = {
        ...canonicalProfile({ ...editableProfile, cardBackgroundId: restored }),
        profileRevision: restored === 7 ? 1 : 2,
      };
      await mockEditableProfile(page, current);
      const writes = await trackProfileWrites(page);
      await page.reload({ waitUntil: "commit" });
      await pending.abort().catch(() => {});
      await openProfileEditor(page);
      await waitForProfileSaves(page);
      assert.deepEqual(
        writes,
        restored === 7
          ? [
              {
                field: "cardBackgroundId",
                value: 9,
                ifCurrent: 7,
                ifProfileRevision: 1,
                ifProfileId: editableProfile.id,
              },
            ]
          : [],
      );
      const cardBackgroundId = restored === 7 ? 9 : restored;
      await waitForBackground(page, cardBackgroundId);
      await assertOwnProfilePresentation(page, {
        ...current,
        cardBackgroundId,
      });
    },
  );
}

for (const outcome of ["rejected", "lost"]) {
  testProfileReconnect(
    `a ${outcome} reply cannot authorize a queued change over another device's matching value`,
    async (page) => {
      const save = await queueBackgroundEdit(page);
      const writes = await trackProfileWrites(page);
      const refresh = await captureProfileRequest(page, "lookup", () =>
        outcome === "lost"
          ? save.abort("connectionreset")
          : save.fulfill(staleProfileEdit),
      );
      await replyToProfileRequest(refresh, savedBackground);
      await waitForProfileSaves(page);
      assert.deepEqual(writes, []);
      await waitForBackground(page, 8);
      await assertOwnProfilePresentation(page, savedBackground);
    },
  );
}

testProfileReconnect(
  "another tab cannot replay an unfinished edit after the writer closes",
  async (page) => {
    const writer = await openSecondEditor(page);
    await captureProfileRequest(writer, "custom", () =>
      cardBackground(writer).dispatchEvent("click"),
    );
    await waitForBackground(writer, 8);
    await writer.close();
    const writes = await trackProfileWrites(page);
    await page.reload({ waitUntil: "commit" });
    await openProfileEditor(page);
    await waitForProfileSaves(page);
    assert.deepEqual(writes, []);
    await waitForBackground(page, 7);
    await assertOwnProfilePresentation(page, editableProfile);
  },
);

const newerBackground = /** @type {const} */ ({
  ...editableProfile,
  cardBackgroundId: 10,
  profileRevision: 5,
});

/** @param {import("playwright").Page} page */
async function assertNewerBackground(page) {
  await assertOwnProfilePresentation(page, newerBackground);
  await waitForBackground(page, newerBackground.cardBackgroundId);
  assert.ok(await page.locator(".shiny-card-undo-button").isDisabled());
}

/** @param {import("playwright").Page} page @param {import("@mons/shared/profiles").ReadablePlayerProfile} profile */
async function trackProfileLookups(page, profile) {
  let count = 0;
  await page.route("**/profiles/lookup", (route) => {
    const request = route.request();
    if (request.method() !== "POST" || request.postDataJSON().id !== hostId)
      return route.fallback();
    assert.equal(request.postDataJSON().includeProfileRevision, true);
    count++;
    return route.fulfill({
      headers: profileHeaders,
      json: { ok: true, profile },
    });
  });
  return () => count;
}

testProfileReconnect(
  "a stale edit refreshes the writer without notifying the other tab",
  async (page) => {
    const peer = await openSecondEditor(page);
    const peerLookups = await trackProfileLookups(peer, newerBackground);
    const change = await openProfileEditor(page);
    const save = await change(8);
    const refresh = await captureProfileRequest(page, "lookup", () =>
      save.fulfill(staleProfileEdit),
    );
    await replyToProfileRequest(refresh, newerBackground);
    await waitForProfileSaves(page);
    await assertNewerBackground(page);
    await waitForBackground(peer, 7);
    assert.equal(peerLookups(), 0);
    await peer.close();
  },
);

testProfileReconnect(
  "a tab awaiting identity keeps a background saved in another tab",
  async (page) => {
    const other = await page.context().newPage();
    await mockEditableProfile(other);
    /** @type {PromiseWithResolvers<import("playwright").Route>} */
    const identity = Promise.withResolvers();
    await other.route("**/auth/identity", (route) => identity.resolve(route), {
      times: 1,
    });
    await other.goto(page.url(), { waitUntil: "commit" });
    const delayed = await withinDeadline(identity.promise, 5000);
    const save = await (await openProfileEditor(page))(8);
    await replyToProfileRequest(save, undefined, 2);
    await waitForProfileSaves(page);
    const reads = await trackProfileLookups(other, savedBackground);
    await replyToProfileRequest(delayed, {
      ...editableProfile,
      profileRevision: 1,
    });
    const change = await openProfileEditor(other);
    for (const tab of [other, page]) {
      await waitForBackground(tab, 8);
      await assertOwnProfilePresentation(tab, savedBackground);
    }
    const next = await change(9);
    assert.equal(next.request().postDataJSON().ifProfileRevision, 2);
    await trackProfileLookups(page, {
      ...savedBackground,
      cardBackgroundId: 9,
      profileRevision: 3,
    });
    await replyToProfileRequest(next);
    await waitForProfileSaves(other);
    await waitForBackground(page, 9);
    assert.equal(reads(), 1);
    await other.close();
  },
);

testProfileReconnect(
  "a delayed peer save reaches a tab that opened before the write committed",
  async (page) => {
    const writer = await openSecondEditor(page);
    const save = await captureProfileRequest(writer, "custom", () =>
      cardBackground(writer).dispatchEvent("click"),
    );
    await page.reload({ waitUntil: "commit" });
    await openProfileEditor(page);
    await waitForBackground(page, 7);
    const lookups = await trackProfileLookups(page, savedBackground);
    await replyToProfileRequest(save);
    await waitForBackground(page, 8);
    await assertOwnProfilePresentation(page, savedBackground);
    assert.equal(lookups(), 1);
    await writer.close();
  },
);

for (const first of ["save", "lookup"]) {
  testProfileReconnect(
    `a newer reconnect background survives an older save (${first} first)`,
    async (page, reconnect) => {
      const change = await openProfileEditor(page);
      const save = await change(8);
      const lookup = await reconnect();
      if (first === "save") await replyToProfileRequest(save, undefined, 4);
      await replyToProfileRequest(lookup, newerBackground);
      if (first === "lookup") await replyToProfileRequest(save, undefined, 4);
      await assertNewerBackground(page);
    },
  );
}

for (const field of ["background", "counter"]) {
  testProfileReconnect(
    `a newer verified ${field} survives a delayed save for the same profile`,
    async (page) => {
      const change = await openProfileEditor(page);
      const card = page.locator('[data-shiny-card="true"]');
      const save =
        field === "background"
          ? await change(8)
          : await captureProfileRequest(page, "custom", () =>
              card.getByText(/^gp: /).dispatchEvent("click"),
            );
      if (field === "counter") await card.getByText(/^mp: /).waitFor();
      const newest = {
        ...canonicalProfile({ id: editableProfile.id, username: "Alicia" }),
        profileRevision: 4,
      };
      await verifyDuringRatingRead(
        page,
        newest,
        async () => {},
        hostId,
        newest.profileRevision,
      );
      await replyToProfileRequest(save, undefined, 2);
      await waitForProfileSaves(page);
      await waitForBackground(page, newest.cardBackgroundId);
      await assertOwnProfilePresentation(page, newest);
      await card.getByText(/^gp: /).waitFor({ timeout: 5000 });
    },
  );
}

testProfileReconnect(
  "versioned sign-in keeps the verified rating and loss through a stale reconnect and unranked row",
  async (page, reconnect) => {
    const older = {
      ...editableProfile,
      rating: 1400,
      win: true,
      profileRevision: 5,
    };
    const verified = { ...older, rating: 1500, win: false, profileRevision: 6 };
    await page.route("**/leaderboards/read", (route) =>
      route.fulfill({
        headers: profileHeaders,
        json: {
          ok: true,
          profiles: route.request().postDataJSON().type === "mp" ? [older] : [],
        },
      }),
    );
    /** @type {PromiseWithResolvers<import("playwright").Route>} */
    const lookup = Promise.withResolvers();
    await verifyDuringRatingRead(
      page,
      verified,
      async () => {
        await page.evaluate(async () => {
          const { connection } = await import("/src/connection/connection.ts");
          await connection.getLeaderboard("mp");
        });
        lookup.resolve(await reconnect());
      },
      hostId,
      verified.profileRevision,
    );
    await replyToProfileRequest(await lookup.promise, older);
    assert.equal((await storedRating(page))?.win, false);
    await page
      .getByText("Alicia • 1500", { exact: true })
      .waitFor({ timeout: 5000 });
    await page.locator('button:has(img[alt=""][src^="data:"])').hover();
    await page
      .locator('tr[data-current="true"]')
      .getByText("∅")
      .waitFor({ timeout: 5000 });
    const row = await page.evaluate(async () => {
      const { leaderboardCache } = await import("/src/ui/leaderboardCache.ts");
      return leaderboardCache.get("rating")?.[0];
    });
    assert.equal(row?.rating, 1500);
    assert.equal(row?.win, false);
  },
);

testProfileReconnect(
  "same-profile verification keeps the newer reconnect background over a delayed save",
  async (page, reconnect) => {
    const change = await openProfileEditor(page);
    const save = await change(8);
    const current = {
      ...canonicalProfile({ id: editableProfile.id, username: "Alicia" }),
      profileRevision: 6,
    };
    await replyToProfileRequest(await reconnect(), current);
    await verifyDuringRatingRead(
      page,
      current,
      async () => {},
      hostId,
      current.profileRevision,
    );
    await replyToProfileRequest(save, undefined, 5);
    await assertOwnProfilePresentation(page, current);
    await waitForBackground(page, current.cardBackgroundId);
  },
);

testProfileReconnect(
  "a failed edit that reveals a newer reconnect background cannot undo that remote change",
  async (page, reconnect) => {
    const change = await openProfileEditor(page);
    await replyToProfileRequest(await change(8), undefined, 3);
    const save = await change(9);
    await replyToProfileRequest(await reconnect(), newerBackground);
    const refresh = await captureProfileRequest(page, "lookup", () =>
      save.fulfill(staleProfileEdit),
    );
    await replyToProfileRequest(refresh, newerBackground);
    await assertNewerBackground(page);
  },
);

testProfileReconnect(
  "a single Mon edit preserves a selection loaded in another tab and applies the merged reply",
  async (page) => {
    const other = await page.context().newPage();
    const current = canonicalProfile({
      ...editableProfile,
      profileMons: { ...present(editableProfile.profileMons), angel: 2 },
    });
    await mockEditableProfile(other, current);
    await other.goto(page.url());
    await other.getByRole("button", { name: "Alice", exact: true }).waitFor();
    await page.bringToFront();
    await openProfileEditor(page);
    const save = await captureProfileRequest(page, "custom", () =>
      page
        .locator('[data-shiny-card="true"] img[src^="data:image/"]')
        .first()
        .dispatchEvent("click"),
    );
    const request = save.request().postDataJSON();
    assert.ok(
      isProfileCustomizationUpdateRequest(request) &&
        request.field === "profileMons" &&
        request.slot === "demon",
    );
    assert.equal(request.ifCurrent, 0);
    const applied = present(resolveProfileSelection(current, request));
    const expected = { ...current.profileMons, demon: 1 };
    assert.deepEqual(applied.value, expected);
    assert.equal(applied.field, "profileMons");
    await trackProfileLookups(other, {
      ...current,
      profileMons: applied.value,
      profileRevision: 4,
    });
    await save.fulfill({
      headers: { "Access-Control-Allow-Origin": "*" },
      json: {
        ok: true,
        applied,
        profileRevision: 4,
        profile: { ...current, profileMons: applied.value, profileRevision: 4 },
      },
    });
    await present(await save.request().response()).finished();
    for (const tab of [page, other]) {
      await tab.waitForFunction(
        async (expected) => {
          const { getOwnProfilePresentation } =
            await import("/src/connection/ownProfileStore.ts");
          const mons = getOwnProfilePresentation("host")?.profileMons;
          return (
            mons?.angel === expected.angel && mons?.demon === expected.demon
          );
        },
        expected,
        { timeout: 5000 },
      );
    }
    await other.close();
  },
);

testProfileReconnect(
  "two reconnects preserve a card background while its save is pending",
  async (page, reconnect) => {
    const change = await openProfileEditor(page);
    const save = await change(8);
    const initial = { ...editableProfile, profileRevision: 1 };
    await replyToProfileRequest(await reconnect(), initial);
    await replyToProfileRequest(await reconnect(), initial);
    await waitForBackground(page, 8);
    assert.equal(await storedBackground(page), "7");
    await replyToProfileRequest(save);
    await assertOwnProfilePresentation(page, savedBackground);
  },
);

testProfileReconnect(
  "a delayed reconnect cannot reverse a saved card background Undo",
  async (page, reconnect) => {
    const change = await openProfileEditor(page);
    await replyToProfileRequest(await change(8));
    const lookup = await reconnect();
    const undo = await captureProfileRequest(page, "custom", () =>
      page.locator(".shiny-card-undo-button").dispatchEvent("click"),
    );
    assert.deepEqual(guardedEdit(undo), {
      field: "cardBackgroundId",
      value: editableProfile.cardBackgroundId,
      ifCurrent: 8,
    });
    await replyToProfileRequest(undo, undefined, 3);
    await replyToProfileRequest(lookup, savedBackground);
    await assertOwnProfilePresentation(page, editableProfile);
  },
);

testProfileReconnect(
  "a delayed reconnect respects a later edit saved in another tab and invalidates Undo",
  async (page, reconnect) => {
    const peer = await openSecondEditor(page);
    const change = await openProfileEditor(page);
    await trackProfileLookups(peer, savedBackground);
    await replyToProfileRequest(await change(8));
    await waitForBackground(peer, 8);
    const lookup = await reconnect();
    const save = await captureProfileRequest(peer, "custom", () =>
      cardBackground(peer).dispatchEvent("click"),
    );
    await waitForBackground(peer, 9);
    await waitForBackground(page, 8);
    const undo = page.locator(".shiny-card-undo-button");
    assert.ok(await undo.isEnabled());
    const current = /** @type {const} */ ({
      ...savedBackground,
      cardBackgroundId: 9,
      profileRevision: 3,
    });
    await trackProfileLookups(page, current);
    await replyToProfileRequest(save);
    await waitForBackground(page, 9);
    assert.ok(await undo.isDisabled());
    await replyToProfileRequest(lookup, savedBackground);
    for (const tab of [page, peer]) {
      await waitForBackground(tab, 9);
      await assertOwnProfilePresentation(tab, current);
    }
    await peer.close();
  },
);

/** @param {import("playwright").Page} page @param {string} username */
async function submitProfileName(page, username) {
  await page.evaluate(async () => {
    const { handleEditDisplayName } =
      await import("/src/ui/identity/profileUiPort.ts");
    handleEditDisplayName();
  });
  await page.getByPlaceholder("Enter name").fill(username);
  await page.getByRole("button", { name: "Save", exact: true }).click();
}

testProfileReconnect(
  "a queued rename stops if a newer name arrives before dispatch",
  async (page, reconnect) => {
    const pending = await (await openProfileEditor(page))(8);
    await page.evaluate(async () => {
      const { hideShinyCard } = await import("/src/ui/shinyCardUiPort.ts");
      hideShinyCard();
    });
    const requests = [];
    await page.route("**/profiles/username", (route) => {
      requests.push(route.request().postDataJSON());
      return route.fulfill({ headers: profileHeaders, json: { ok: true } });
    });
    await submitProfileName(page, "NewAlice");
    await page.getByRole("button", { name: "Saving..." }).waitFor();
    await replyToProfileRequest(await reconnect(), {
      ...savedBackground,
      username: "Alicia",
      profileRevision: 3,
    });
    await replyToProfileRequest(pending);
    await page
      .getByText(/Your name changed elsewhere/)
      .waitFor({ timeout: 5000 });
    assert.equal(requests.length, 0);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page
      .getByRole("button", { name: "Alicia", exact: true })
      .waitFor({ timeout: 5000 });
  },
);

testProfileReconnect(
  "saving an unchanged username loads the committed cosmetics without a second read",
  async (page, reconnect) => {
    await replyToProfileRequest(await reconnect(), {
      ...editableProfile,
      profileRevision: 1,
    });
    const reads = await trackProfileLookups(page, savedBackground);
    const save = await captureProfileRequest(page, "username", () =>
      submitProfileName(page, "Alice"),
    );
    await save.fulfill({
      headers: profileHeaders,
      json: { ok: true, profileRevision: 2, profile: savedBackground },
    });
    await page.getByPlaceholder("Enter name").waitFor({ state: "hidden" });
    await openProfileEditor(page);
    await waitForBackground(page, 8);
    const subtitle = await captureProfileRequest(page, "custom", () =>
      cardSubtitle(page, 0).dispatchEvent("click"),
    );
    assert.equal(subtitle.request().postDataJSON().ifProfileRevision, 2);
    await replyToProfileRequest(subtitle);
    await waitForProfileSaves(page);
    await waitForBackground(page, 8);
    assert.equal(reads(), 0);
  },
);

testProfileReconnect(
  "a delayed username save cannot overwrite a newer name in either tab",
  async (page, reconnect) => {
    const save = await captureProfileRequest(page, "username", () =>
      submitProfileName(page, "NewAlice"),
    );
    const current = { ...editableProfile, username: "Alicia" };
    const latest = { ...current, profileRevision: 6 };
    await replyToProfileRequest(await reconnect(), latest);
    await mockEditableProfile(page, latest);
    const peer = await page.context().newPage();
    await mockEditableProfile(peer, latest);
    await peer.goto(page.url());
    await peer
      .getByText(`Alicia • ${current.rating}`, { exact: true })
      .waitFor();
    await save.fulfill({
      headers: profileHeaders,
      json: { ok: true, profileRevision: 5 },
    });
    await page.getByPlaceholder("Enter name").waitFor({ state: "hidden" });
    await assertOwnProfilePresentation(page, current);
    await assertOwnProfilePresentation(peer, current);
    await peer.close();
  },
);

testProfileReconnect(
  "a failed username cache write is retried on reconnect without reverting the account",
  async (page, reconnect) => {
    await failNextCacheWrite(page, "username");
    const current = { ...editableProfile, username: "Alicia", emoji: 5 };
    await replyToProfileRequest(await reconnect(), current);
    await page
      .getByRole("button", { name: current.username, exact: true })
      .waitFor({ timeout: 5000 });
    assert.equal(
      await page.evaluate(
        (key) => localStorage.getItem(key),
        applicationStorageKey("username"),
      ),
      JSON.stringify(editableProfile.username),
    );
    await replyToProfileRequest(await reconnect(), current);
    await assertOwnProfilePresentation(page, current);
  },
);

/** @param {import("playwright").Page} page */
async function openAnimatedProfileEditor(page) {
  await openProfileEditor(page);
  await page.evaluate(async () => {
    const { setAnimatedMonsEnabled } = await import("/src/game/board.ts");
    setAnimatedMonsEnabled(true);
  });
  const waitForAngel = async (/** @type {0 | 2} */ index) => {
    const sprite = await page.evaluate(async (index) => {
      const { getSpriteByKey } = await import("/src/assets/monsSprites.ts");
      const { getMonId } = await import("/src/utils/namedMons.ts");
      return getSpriteByKey(getMonId("angel", index));
    }, index);
    await page.waitForFunction(
      (sprite) => {
        const board = document.querySelector(
          '#itemsLayer [data-asset-type="angel"] div',
        );
        const card = document.querySelectorAll(
          '[data-shiny-card="true"] img[src^="data:image/"]',
        )[1];
        return (
          !!sprite &&
          board?.getAttribute("style")?.includes(sprite) &&
          card?.getAttribute("src")?.endsWith(sprite)
        );
      },
      sprite,
      { timeout: 5000 },
    );
  };
  await waitForAngel(0);
  const editDemon = async (
    profileMons = present(editableProfile.profileMons),
  ) => {
    const save = await captureProfileRequest(page, "custom", () =>
      page
        .locator('[data-shiny-card="true"] img[src^="data:image/"]')
        .first()
        .dispatchEvent("click"),
    );
    assert.deepEqual(guardedEdit(save), {
      field: "profileMons",
      slot: "demon",
      ifCurrent: 0,
      value: { ...profileMons, demon: 1 },
    });
    return save;
  };
  return { waitForAngel, editDemon };
}

for (const first of ["save", "lookup"]) {
  testProfileReconnect(
    `a newer reconnect selection survives an older Mon save (${first} first)`,
    async (page, reconnect) => {
      const { waitForAngel, editDemon } = await openAnimatedProfileEditor(page);
      const save = await editDemon();
      const lookup = await reconnect();
      const current = /** @type {const} */ ({
        ...editableProfile,
        profileRevision: 5,
        profileMons: {
          ...present(editableProfile.profileMons),
          demon: 1,
          angel: 2,
        },
      });
      if (first === "save") await replyToProfileRequest(save, undefined, 4);
      await replyToProfileRequest(lookup, current);
      if (first === "lookup") await replyToProfileRequest(save, undefined, 4);
      const states = await page.evaluate(async (uid) => {
        const { getStashedPlayerProfile } =
          await import("/src/utils/playerMetadata.ts");
        const { storage } = await import("/src/utils/storage.ts");
        return {
          cached: getStashedPlayerProfile(uid)?.profileMons,
          stored: storage.getProfileMons(null),
        };
      }, hostId);
      assert.deepEqual(states, {
        cached: current.profileMons,
        stored: current.profileMons,
      });
      await waitForAngel(2);
    },
  );
}

testProfileReconnect(
  "a failed Mons cache write preserves refreshed pieces on the board and in the next card edit",
  async (page, reconnect) => {
    const { waitForAngel, editDemon } = await openAnimatedProfileEditor(page);
    await failNextCacheWrite(page, "profileMons");
    const profileMons = {
      ...present(editableProfile.profileMons),
      angel: /** @type {const} */ (2),
    };
    await replyToProfileRequest(await reconnect(), {
      ...editableProfile,
      profileMons,
    });
    await waitForAngel(2);
    await replyToProfileRequest(await editDemon(profileMons));
    const undo = await captureProfileRequest(page, "custom", () =>
      page.locator(".shiny-card-undo-button").dispatchEvent("click"),
    );
    assert.deepEqual(guardedEdit(undo), {
      field: "profileMons",
      slot: "demon",
      ifCurrent: 1,
      value: profileMons,
    });
    await replyToProfileRequest(undo, undefined, 3);
    await waitForAngel(2);
  },
);

for (const [scenario, title] of Object.entries({
  identity:
    "a reconnect refreshes the account and board when the initial identity finishes first",
  edit: "a name save that skips a revision refreshes the emoji and survives an older reconnect",
  lookup:
    "a delayed initial identity keeps the newer name and emoji loaded by a reconnect",
  leaderboard:
    "a delayed initial identity keeps newer cosmetics without masking an overlapping leaderboard rating",
})) {
  const overlap = scenario === "leaderboard";
  const identityFirst = scenario === "identity" || scenario === "edit";
  test(
    title,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      const older = canonicalProfile({
        id: "host",
        username: "Alice",
        emoji: 2,
        rating: 1800,
        nonce: 8,
      });
      const current = {
        ...older,
        username: scenario === "edit" ? "LocalName" : "Alicia",
        emoji: 5,
        ...(scenario === "edit" && { profileRevision: 3 }),
        ...(overlap && { rating: 1600, nonce: 7, profileRevision: 7 }),
      };
      /** @type {PromiseWithResolvers<import("playwright").Route>} */
      const identity = Promise.withResolvers();
      /** @type {PromiseWithResolvers<import("playwright").Route>} */
      const leaderboard = Promise.withResolvers();
      await fixture(
        async ({ page, coreSocketsReady, reconnectHost }) => {
          await withinDeadline(coreSocketsReady);
          const delayed = await withinDeadline(identity.promise);
          const ranking = overlap
            ? page.evaluate(async () => {
                const { connection } =
                  await import("/src/connection/connection.ts");
                return connection.getLeaderboard();
              })
            : null;
          const rankingRequest =
            ranking && (await withinDeadline(leaderboard.promise, 5000));
          /** @type {PromiseWithResolvers<import("playwright").Route>} */
          const lookup = Promise.withResolvers();
          if (identityFirst)
            await page.route("**/profiles/lookup", (route) =>
              route.request().postDataJSON().id === hostId
                ? lookup.resolve(route)
                : route.fallback(),
            );
          await reconnectHost();
          const board = page.getByText(
            `${current.username} • ${current.rating}`,
            { exact: true },
          );
          const pendingLookup =
            identityFirst && (await withinDeadline(lookup.promise, 5000));
          if (!pendingLookup) await board.waitFor();
          await delayed.fulfill({
            headers: profileHeaders,
            json: {
              ok: true,
              profile:
                scenario === "edit" ? { ...older, profileRevision: 1 } : older,
            },
          });
          if (pendingLookup) {
            const alice = page.getByRole("button", {
              name: "Alice",
              exact: true,
            });
            await alice.waitFor({ timeout: 5000 });
            await assertOwnProfilePresentation(page, older);
            const avatar = page.locator(
              '[data-shiny-card="true"] img[src*="/emojipack/regular/"]',
            );
            if (scenario === "identity") {
              await alice.click();
              assert.match(
                present(await avatar.getAttribute("src")),
                /\/2\.webp$/,
              );
            }
            if (scenario === "edit") {
              const save = await captureProfileRequest(page, "username", () =>
                submitProfileName(page, current.username),
              );
              assert.equal(
                await save.request().headerValue(PROFILE_REVISION_HEADER),
                "1",
              );
              const refresh = await captureProfileRequest(page, "lookup", () =>
                save.fulfill({
                  headers: profileHeaders,
                  json: { ok: true, profileRevision: 3 },
                }),
              );
              await replyToProfileRequest(refresh, current);
              await page
                .getByRole("button", { name: current.username, exact: true })
                .waitFor({ timeout: 5_000 });
              await assertOwnProfilePresentation(page, current);
              await replyToProfileRequest(pendingLookup, {
                ...current,
                username: "Alicia",
                profileRevision: 2,
              });
            } else {
              await pendingLookup.fallback();
              await present(
                await pendingLookup.request().response(),
              ).finished();
            }
            await board.waitFor({ timeout: 5000 });
            if (scenario === "identity")
              assert.match(
                present(await avatar.getAttribute("src")),
                /\/5\.webp$/,
              );
          } else {
            await page
              .getByRole("button", { name: /^(Alice|Alicia)$/ })
              .waitFor({ timeout: 5_000 });
          }
          await assertOwnProfilePresentation(page, current);
          if (rankingRequest && ranking) {
            const ranked = {
              ...current,
              rating: 1750,
              nonce: 8,
              profileRevision: 9,
            };
            await rankingRequest.fulfill({
              headers: { "Access-Control-Allow-Origin": "*" },
              json: { ok: true, profiles: [ranked] },
            });
            assert.deepEqual(await ranking, [ranked]);
            await assertOwnProfilePresentation(page, current);
          }
        },
        {
          sessionMode: "restored",
          healthyCoreSockets: true,
          holdExtras: false,
          beforeNavigate: async (page) => {
            await mockEditableProfile(page, current);
            if (overlap)
              await page.route(
                "**/leaderboards/read",
                (route) => leaderboard.resolve(route),
                { times: 1 },
              );
            await page.route(
              "**/auth/identity",
              (route) => identity.resolve(route),
              { times: 1 },
            );
          },
        },
      );
    },
  );
}

test(
  "a late partial-profile lookup cannot replace the verified name and emoji after a same-round reconnect",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    const host = canonicalProfile({ id: "host", username: "Alice", emoji: 2 });
    const current = { ...host, username: "Alicia", emoji: 5 };
    await fixture(
      async ({ page, coreSocketsReady, reconnectHost }) => {
        await withinDeadline(coreSocketsReady);
        await page
          .getByRole("button", { name: "Alice", exact: true })
          .waitFor();
        /** @type {PromiseWithResolvers<import("playwright").Route>} */
        const fallback = Promise.withResolvers();
        const headers = { "Access-Control-Allow-Origin": "*" };
        let reads = 0;
        await page.route("**/profiles/lookup", (route) => {
          if (route.request().postDataJSON().id !== hostId)
            return route.fallback();
          if (++reads === 1) return fallback.resolve(route);
          return route.fulfill({
            headers,
            json: { ok: true, profile: current },
          });
        });
        await page.evaluate(
          async ({ profile, uid }) => {
            const { setupLoggedInPlayerProfile } =
              await import("/src/game/board.ts");
            const { rating, nonce, ...partial } = profile;
            setupLoggedInPlayerProfile(partial, uid);
          },
          { profile: host, uid: hostId },
        );
        const pending = await withinDeadline(fallback.promise, 5000);
        await reconnectHost();
        await page
          .getByText(`Alicia • ${current.rating}`, { exact: true })
          .waitFor();
        await page.evaluate(
          async ({ profile, uid }) => {
            const { applyVerifiedProfile } =
              await import("/src/connection/verifiedProfile.ts");
            applyVerifiedProfile(profile, uid);
          },
          { profile: current, uid: hostId },
        );
        const account = page.getByRole("button", {
          name: "Alicia",
          exact: true,
        });
        await account.waitFor();
        await pending.fulfill({ headers, json: { ok: true, profile: host } });
        await present(await pending.request().response()).finished();
        await page.evaluate(() => new Promise(requestAnimationFrame));
        await assertOwnProfilePresentation(page, current);
      },
      {
        healthyCoreSockets: true,
        holdExtras: false,
        sessionMode: "restored",
        beforeNavigate: async (page) => {
          await mockWagerPlayer(page, host, false);
        },
      },
    );
  },
);

for (const [latestSource, tabRevision, reconnect] of /** @type {const} */ ([
  ["during verification"],
  ["during verification", undefined, true],
  ["verification first", undefined, true],
  ["saved before verification", 5],
  ["after verification"],
  ["leaderboard"],
  ["late leaderboard"],
  ["newer tab", 5],
  ["older tab", 3],
  ["newer tab", 5, true],
  ["older tab", 3, true],
  ["API rollback", 5, true],
  ["API rollback with higher counters", 5, true],
  ["match"],
  ["fallback"],
])) {
  const verificationFirst = latestSource === "verification first";
  const verifying = latestSource.includes("verification");
  const delayedLookup = verifying && reconnect ? deferred() : null;
  const title = () => {
    if (verificationFirst)
      return "an earlier reconnect preserves the verified name when a match settles during verification";
    if (delayedLookup)
      return "a reconnect lookup arriving after settlement and verification keeps the verified name and rating";
    if (latestSource === "saved before verification")
      return "a delayed leaderboard cannot make a previously saved rating supersede verification";
    if (verifying)
      return `an earlier match rating arriving ${latestSource} preserves the newly verified rating`;
    if (reconnect)
      return `a delayed own profile lookup on reconnect keeps the latest rating after an early surrender (${latestSource})`;
    return `a leaderboard card and the board keep the latest ratings after early surrenders (${latestSource})`;
  };
  test(
    title(),
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      const fallback = latestSource === "fallback";
      const lateLeaderboard =
        latestSource === "late leaderboard" || tabRevision !== undefined;
      const matchIsNewer = latestSource === "match" || fallback;
      const host = canonicalProfile({
        username: "Alice",
        rating: 2500,
        nonce: 4,
      });
      const guest = canonicalProfile({
        id: "other",
        username: "Bob",
        rating: matchIsNewer ? 2272 : 2400,
        nonce: 8,
        eth: "0x" + "2".repeat(40),
      });
      const first = {
        id: guest.id,
        profileRevision: 2,
        nonce: 8,
        totalManaPoints: 0,
        rating: 2272,
        win: false,
      };
      const second = { ...first, profileRevision: 3, rating: 2175 };
      const leaderboard = { ...guest, ...(matchIsNewer ? first : second) };
      const settledHost = {
        id: host.id,
        profileRevision: 2,
        nonce: host.nonce,
        totalManaPoints: 0,
        rating: matchIsNewer ? 2598 : 2631,
        win: true,
      };
      const rankedHost = {
        ...settledHost,
        profileRevision: tabRevision ? 4 : 3,
        rating: 2698,
      };
      const otherTab = tabRevision && {
        ...settledHost,
        profileRevision: tabRevision,
        rating: 2520,
        win: false,
        ...(latestSource === "API rollback with higher counters" && {
          nonce: host.nonce + 1,
          totalManaPoints: 4,
        }),
      };
      const expectedHost = matchIsNewer
        ? settledHost
        : otherTab?.profileRevision === 5
          ? otherTab
          : rankedHost;
      const profiles = matchIsNewer
        ? [leaderboard]
        : [{ ...host, ...rankedHost }, leaderboard];
      const expectedCardRating = String(
        fallback || otherTab ? expectedHost.rating : second.rating,
      );
      const initialRating = lateLeaderboard
        ? first.rating
        : fallback
          ? host.rating
          : leaderboard.rating;
      const delayedRead = lateLeaderboard
        ? "**/leaderboards/read"
        : "**/ratings/read";
      /** @type {unknown} */
      let leaderboardRequest;
      let ratingReads = 0;
      const requested = deferred();
      const release = deferred();
      await fixture(
        async ({ page, coreSocketsReady, publishMatch, reconnectHost }) => {
          try {
            await withinDeadline(coreSocketsReady);
            await page
              .getByText(`Bob • ${guest.rating}`, { exact: true })
              .waitFor();
            if (delayedLookup) {
              const started = deferred();
              await page.route("**/profiles/lookup", async (route) => {
                if (route.request().postDataJSON().id !== hostId)
                  return route.fallback();
                started.resolve();
                await delayedLookup.promise;
                await route.fulfill({
                  headers: { "Access-Control-Allow-Origin": "*" },
                  json: { ok: true, profile: { ...host, profileRevision: 1 } },
                });
              });
              await reconnectHost();
              await withinDeadline(started.promise, 5_000);
            }
            const bob = page.getByText("Bob • 2272", { exact: true });
            const surrender = async () => {
              publishMatch({
                revision: 2,
                guestMatch: { ...record("black"), status: "surrendered" },
              });
              if (lateLeaderboard) await bob.waitFor({ timeout: 5_000 });
              else await withinDeadline(requested.promise, 5_000);
            };
            if (!verificationFirst) await surrender();
            if (verifying) {
              const ranking = otherTab
                ? page.evaluate(async () => {
                    const { connection } =
                      await import("/src/connection/connection.ts");
                    return connection.getLeaderboard();
                  })
                : null;
              if (otherTab) {
                await withinDeadline(requested.promise, 5_000);
                await saveRatingInAnotherTab(page, otherTab);
              }
              await verifyDuringRatingRead(page, settledHost, async () => {
                if (latestSource === "after verification") return;
                if (verificationFirst) await surrender();
                release.resolve();
                if (ranking) await ranking;
                else await bob.waitFor({ timeout: 5_000 });
                assert.deepEqual(
                  await storedRating(page),
                  otherTab ?? settledHost,
                );
              });
              release.resolve();
              if (!ranking) await bob.waitFor({ timeout: 5_000 });
              await page.getByText(/^Alicia • /).waitFor({ timeout: 5_000 });
              const expected = verificationFirst ? settledHost.rating : 1500;
              const label = page.getByText(/^Alic.* • /);
              assert.equal(await label.textContent(), `Alicia • ${expected}`);
              if (delayedLookup) {
                const lookup = page.waitForResponse(
                  (response) =>
                    response.url().endsWith("/profiles/lookup") &&
                    response.request().postDataJSON().id === hostId,
                );
                delayedLookup.resolve();
                await (await lookup).finished();
                await page.evaluate(() => new Promise(requestAnimationFrame));
                assert.equal(await label.textContent(), `Alicia • ${expected}`);
              }
              assert.deepEqual(
                await storedRating(page),
                verificationFirst ? settledHost : null,
              );
              assert.equal(
                await page.evaluate(
                  (key) => localStorage.getItem(key),
                  applicationStorageKey("playerRating"),
                ),
                String(expected),
              );
              assert.equal(ratingReads, 1);
              return;
            }
            const menu = page.locator('button:has(img[alt=""][src^="data:"])');
            const card = page.locator('[data-shiny-card="true"]');
            const row = page
              .locator("tr")
              .filter({ hasText: fallback || otherTab ? "Alice" : "Bob" });
            const rollback = latestSource.startsWith("API rollback");
            /** @type {unknown[]} */
            const lookups = [];
            if (reconnect) {
              await page.route("**/profiles/lookup", async (route) => {
                const request = route.request().postDataJSON();
                if (request.id !== hostId) return route.fallback();
                lookups.push(request);
                const headers = { "Access-Control-Allow-Origin": "*" };
                if (rollback && request.includeProfileRevision)
                  return route.fulfill({
                    status: 400,
                    headers,
                    json: {
                      ok: false,
                      error: "invalid-argument",
                      message: "invalid-request",
                    },
                  });
                requested.resolve();
                await release.promise;
                const { profileRevision, ...stats } = rankedHost;
                await route.fulfill({
                  headers,
                  json: {
                    ok: true,
                    profile: {
                      ...host,
                      ...stats,
                      ...(!rollback && { profileRevision }),
                      username: "Alicia",
                    },
                  },
                });
              });
              await reconnectHost();
            } else await menu.hover();
            if (lateLeaderboard) await withinDeadline(requested.promise, 5_000);
            if (otherTab) {
              assert.ok(await page.getByText("Alice • 2631").isVisible());
              assert.deepEqual(await storedRating(page), settledHost);
              await saveRatingInAnotherTab(page, otherTab);
              if (reconnect) {
                const request = { kind: "login", id: hostId };
                assert.deepEqual(lookups, [
                  { ...request, includeProfileRevision: true },
                  ...(rollback ? [request] : []),
                ]);
                release.resolve();
                await page
                  .getByText(`Alicia • ${expectedHost.rating}`, { exact: true })
                  .waitFor({ timeout: 5_000 });
                assert.deepEqual(await storedRating(page), expectedHost);
                return;
              }
            } else {
              await (lateLeaderboard ? bob : row).click({ timeout: 5_000 });
              await card
                .getByText(String(initialRating), { exact: true })
                .waitFor({ timeout: 5_000 });
            }
            const response = page.waitForResponse(delayedRead);
            release.resolve();
            await (await response).finished();
            await page.evaluate(() => new Promise(requestAnimationFrame));
            assert.deepEqual(leaderboardRequest, {
              type: "rating",
              includeProfileRevision: true,
            });
            await page
              .getByText(`Alice • ${expectedHost.rating}`, { exact: true })
              .waitFor({ timeout: 5_000 });
            assert.ok(
              await page.getByText("Bob • 2175", { exact: true }).isVisible(),
            );
            assert.deepEqual(await storedRating(page), expectedHost);
            if (otherTab) {
              assert.equal(await row.locator("td").first().textContent(), "1");
            } else {
              assert.ok(
                await card
                  .getByText(expectedCardRating, { exact: true })
                  .isVisible(),
              );
              assert.ok(
                await card
                  .getByText(fallback ? "gp: 5" : "gp: 9", { exact: true })
                  .isVisible(),
              );
              if (lateLeaderboard) await menu.hover();
            }
            await row
              .getByText(expectedCardRating, { exact: true })
              .waitFor({ timeout: 5_000 });
            await page.evaluate(async () => {
              const { hideShinyCard } =
                await import("/src/ui/shinyCardUiPort.ts");
              hideShinyCard();
            });
            await row.click({ timeout: 5_000 });
            await card
              .getByText(expectedCardRating, { exact: true })
              .waitFor({ timeout: 5_000 });
          } finally {
            delayedLookup?.resolve();
            release.resolve();
          }
        },
        {
          inviteId: "auto_abcdefghijk",
          healthyCoreSockets: true,
          sessionMode: "restored",
          holdExtras: false,
          beforeNavigate: async (page) => {
            const headers = await mockWagerPlayer(page, host, false);
            await page.route("**/profiles/lookup", (route) =>
              route.request().postDataJSON().id === guestId
                ? route.fulfill({ headers, json: { ok: true, profile: guest } })
                : route.fallback(),
            );
            await page.route("**/leaderboards/read", (route) => {
              leaderboardRequest = route.request().postDataJSON();
              return route.fulfill({
                headers,
                json: { ok: true, profiles },
              });
            });
            await page.route("**/ratings/read", (route) => {
              ratingReads++;
              const request = route.request().postDataJSON();
              return route.fulfill({
                headers,
                json: {
                  ...request,
                  ok: true,
                  state: "settled",
                  player: settledHost,
                  opponent: matchIsNewer ? second : first,
                },
              });
            });
            await page.route(delayedRead, async (route) => {
              requested.resolve();
              await release.promise;
              return route.fallback();
            });
          },
        },
      );
    },
  );
}

for (const eventId of [null, "NN3eRzoZo80"]) {
  test(
    `a server-settled ${eventId ? "event-owned game" : "regular automatch"} waits for a confirmed payout without browser settlement writes`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      const inviteId = "auto_abcdefghijk";
      await fixture(
        async ({
          page,
          requests,
          coreSocketsReady,
          publishMatch,
          publishWagers,
        }) => {
          await withinDeadline(coreSocketsReady);
          await installGameStateProbe(page);
          await page.waitForFunction(
            () => window.gameStateProbe().wager?.agreed?.count === 3,
          );
          const eventSnapshot =
            eventId &&
            `https://api.mons.link/events/snapshot?eventId=${eventId}`;
          if (
            eventSnapshot &&
            !requests.some(({ path }) => path === "/events/snapshot")
          )
            await page.waitForRequest(eventSnapshot);
          const refresh =
            eventSnapshot &&
            page.waitForRequest(eventSnapshot, { timeout: 3_000 });
          publishMatch({
            revision: 2,
            guestMatch: { ...record("black"), status: "surrendered" },
          });
          if (refresh) assert.equal((await refresh).method(), "GET");
          await page.waitForFunction(
            () => window.gameStateProbe().context.isGameOver,
          );
          assert.equal(
            await page.evaluate(() => window.gameStateProbe().wager?.resolved),
            null,
          );
          await publishWagers({
            revision: 2,
            wagers: { [inviteId]: { ...agreedWager, state: "settling" } },
          });
          await page.waitForFunction(
            () => window.gameStateProbe().wager?.state === "settling",
          );
          assert.equal(
            await page.evaluate(() => window.gameStateProbe().wager?.resolved),
            null,
          );
          await publishWagers({
            revision: 3,
            wagers: {
              [inviteId]: {
                ...agreedWager,
                state: "settled",
                resolved: {
                  winnerId: hostId,
                  loserId: guestId,
                  material: "dust",
                  count: 3,
                  total: 6,
                  resolvedAt: 2,
                },
              },
            },
          });
          await page.waitForFunction(
            () => window.gameStateProbe().wager?.resolved?.resolvedAt === 2,
          );
          const state = await page.evaluate(() => window.gameStateProbe());
          assert.equal(state.context.isGameOver, true);
          assert.equal(state.wager?.resolved?.winnerId, hostId);
          assert.deepEqual(
            requests.filter(({ path }) =>
              [
                "/ratings/update",
                "/wagers/outcomes/resolve",
                "/events/state/sync",
              ].includes(path),
            ),
            [],
          );
        },
        {
          inviteId,
          healthyCoreSockets: true,
          initialMetadata: eventId
            ? { eventId, eventOwned: true, automatchStateHint: null }
            : {},
          initialWagers: { [inviteId]: agreedWager },
        },
      );
    },
  );
}

/** @param {string} actor @returns {typeof agreedWager} */
function offerBy(actor) {
  return {
    ...agreedWager,
    state: "proposed",
    agreed: null,
    proposals: { [actor]: { material: "dust", count: 3, createdAt: 1 } },
    proposedBy: { [actor]: true },
  };
}
const offeredWager = offerBy(hostId);

/**
 * @param {ReturnType<typeof canonicalProfile>} profile
 * @param {number} dust
 * @param {number} revision
 */
function wagerBalanceResponse(profile, dust, revision) {
  return {
    ok: true,
    playerUid: hostId,
    revision,
    frozen: { ...profile.mining.materials, dust },
    inventory: { profileId: profile.id, mining: profile.mining },
  };
}

/**
 * @param {import("playwright").Page} page
 * @param {number} dust
 */
async function readyWagerBalance(page, dust) {
  await installGameStateProbe(page);
  const balance = await page.evaluateHandle(async () => {
    const { readAvailableMaterials } =
      await import("/src/services/availableMaterials.ts");
    return () => {
      const {
        availableMaterials,
        hasConfirmedSnapshot,
        frozenMaterialsStatus,
      } = readAvailableMaterials();
      return {
        active: window.gameStateProbe().activeMatchId,
        dust: availableMaterials.dust,
        hasConfirmedSnapshot,
        frozenMaterialsStatus,
      };
    };
  });
  await page.waitForFunction(
    ({ read, dust }) => {
      const state = read();
      return state.frozenMaterialsStatus === "ready" && state.dust === dust;
    },
    { read: balance, dust },
  );
  return balance;
}

for (const [kind, phase, expectedReads] of /** @type {const} */ ([
  ["loss", "agreed", 2],
  ["loss", "settling", 2],
  ["loss", "settled", 1],
  ["loss", "settled", 0],
  ["win", "reopened", 1],
  ["win", "missed partial acceptance", 2],
  ["win", "accepted in another tab", 1],
  ["offer", "reopened", 1],
  ["offer", "equal unrelated hold", 1],
  ["offer", "proposed", 1],
  ["offer", "settling", 1],
  ["offer", "settled", 1],
  ["offer", "send", 1],
  ["offer", "cancel", 1],
])) {
  const polled = expectedReads === 0;
  const reopened = phase === "reopened";
  const partial = phase === "missed partial acceptance";
  const crossTab = phase === "accepted in another tab";
  const mutation = phase === "send" || phase === "cancel";
  test(
    kind === "loss"
      ? `a loss reaches home inventory with unrelated holds intact (${phase}, ${polled ? "after" : "before"} the final balance read)`
      : kind === "win"
        ? `a win reaches home inventory with unrelated holds intact (${phase})`
        : `home refreshes a proposal balance before the final match read (${phase})`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      const inventoryRead = deferred();
      const release = deferred();
      const headers = { "Access-Control-Allow-Origin": "*" };
      const initial = canonicalProfile();
      initial.mining.materials.dust = 8;
      const final = structuredClone(initial);
      const sending = phase === "send";
      const initialWager = crossTab
        ? offerBy(guestId)
        : kind === "offer" || partial
          ? offeredWager
          : agreedWager;
      const pendingWager = structuredClone(
        kind === "offer" ? offeredWager : agreedWager,
      );
      if (phase === "settling") pendingWager.state = phase;
      const { agreed } = pendingWager;
      if (partial) Object.assign(present(agreed), { count: 1, total: 2 });
      if (crossTab) {
        pendingWager.proposedBy = initialWager.proposedBy;
        Object.assign(present(agreed), {
          proposerId: guestId,
          accepterId: hostId,
        });
      }
      /** @type {typeof initialWager} */
      const settledWager = {
        ...pendingWager,
        state: "settled",
        proposals: {},
        resolved: agreed && {
          winnerId: kind === "win" ? hostId : guestId,
          loserId: kind === "win" ? guestId : hostId,
          material: agreed.material,
          count: agreed.count,
          total: agreed.total,
          resolvedAt: 2,
        },
      };
      if (agreed)
        final.mining.materials.dust +=
          kind === "win" ? agreed.count : -agreed.count;
      const unrelated = phase === "equal unrelated hold" ? 3 : 1;
      const initialHeld = unrelated + (sending ? 0 : 3);
      const finalHeld = unrelated + (sending ? 3 : 0);
      /** @type {Partial<MatchSnapshot>} */
      const terminal =
        kind === "win"
          ? { guestMatch: { ...record("black"), status: "surrendered" } }
          : { hostMatch: { ...record("white"), status: "surrendered" } };
      const storageKey = applicationStorageKey("playerMiningMaterials");
      let changed = false;
      let profileReads = 0;
      /** @type {string[]} */
      const homeReads = [];
      let settled = expectedReads < 2;
      await fixture(
        async ({ page, coreSocketsReady, publishWagers, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          const balance = await readyWagerBalance(page, 8 - initialHeld);
          if (!sending)
            await page.waitForFunction(
              (state) => window.gameStateProbe().wager?.state === state,
              initialWager.state,
            );
          try {
            if (mutation) {
              await page.route(
                `**/wagers/proposals/${phase}`,
                async (route) => {
                  await publishWagers({
                    revision: 2,
                    wagers: sending ? { [inviteId]: offeredWager } : {},
                  });
                  changed = true;
                  await route.fulfill({
                    headers,
                    json: sending ? { ok: true, count: 3 } : { ok: true },
                  });
                },
              );
              const response = await page.evaluate(async (sending) => {
                const { connection } =
                  await import("/src/connection/connection.ts");
                return sending
                  ? connection.sendWagerProposal("dust", 3)
                  : connection.cancelWagerProposal();
              }, sending);
              assert.equal(response.ok, true);
            } else {
              if (!reopened) publishMatch({ revision: 2, ...terminal });
              await page.waitForFunction(
                () => window.gameStateProbe().context.isGameOver,
              );
              changed = true;
              if (phase === "settling" || phase === "settled") {
                await publishWagers({
                  revision: 2,
                  wagers: {
                    [inviteId]:
                      phase === "settled" ? settledWager : pendingWager,
                  },
                });
                await page.waitForFunction(
                  (phase) => window.gameStateProbe().wager?.state === phase,
                  phase,
                );
              }
            }
            if (mutation || phase === "settling" || phase === "settled")
              await withinDeadline(inventoryRead.promise, 5000);
            if (polled)
              await page.waitForFunction(
                (key) =>
                  JSON.parse(localStorage.getItem(key) ?? "{}").dust === 5,
                storageKey,
              );
            await navigateWithinApp(page, "/");
            if (!mutation && !crossTab)
              assert.deepEqual(await balance.evaluate((read) => read()), {
                active: null,
                dust: 8 - initialHeld,
                hasConfirmedSnapshot: false,
                frozenMaterialsStatus: polled ? "idle" : "updating",
              });
          } finally {
            release.resolve();
          }
          const available = final.mining.materials.dust - finalHeld;
          await page.waitForFunction(
            ({ read, dust, total, key }) => {
              const state = read();
              return (
                JSON.parse(localStorage.getItem(key) ?? "{}").dust === total &&
                state.dust === dust &&
                state.frozenMaterialsStatus === "idle"
              );
            },
            {
              read: balance,
              dust: available,
              total: final.mining.materials.dust,
              key: storageKey,
            },
            { timeout: 8_000 },
          );
          assert.deepEqual(await balance.evaluate((read) => read()), {
            active: null,
            dust: available,
            hasConfirmedSnapshot: false,
            frozenMaterialsStatus: "idle",
          });
          assert.equal(profileReads, 0);
          const attempt =
            mutation || phase === "settled"
              ? ["balance"]
              : ["wagers", "balance"];
          assert.deepEqual(
            homeReads,
            Array(expectedReads).fill(attempt).flat(),
          );
        },
        {
          sessionMode: "restored",
          healthyCoreSockets: true,
          holdExtras: false,
          ...(reopened && { initialMatch: terminal }),
          initialWagers: sending ? {} : { [inviteId]: initialWager },
          beforeNavigate: async (page) => {
            await page.route("**/auth/identity", (route) =>
              route.fulfill({ headers, json: { ok: true, profile: initial } }),
            );
            await page.route("**/profiles/lookup", async (route) => {
              if (route.request().postDataJSON().id !== hostId)
                return route.fallback();
              if (changed) {
                profileReads++;
                await release.promise;
              }
              await route.fulfill({
                headers,
                json: { ok: true, profile: changed ? final : initial },
              });
            });
            await page.route(`**/invites/${inviteId}/wagers`, async (route) => {
              if (mutation || new URL(page.url()).pathname !== "/")
                return route.fallback();
              homeReads.push("wagers");
              await release.promise;
              await route.fulfill({
                headers,
                json: {
                  ok: true,
                  snapshot: {
                    inviteId,
                    revision: settled ? 3 : 2,
                    wagers: {
                      [inviteId]: settled ? settledWager : pendingWager,
                    },
                  },
                },
              });
            });
            await page.route(
              "**/wagers/frozen/read?inventory=1",
              async (route) => {
                const home = new URL(page.url()).pathname === "/";
                if (changed && !home) {
                  inventoryRead.resolve();
                  if (!polled) {
                    await release.promise;
                    return route.abort();
                  }
                }
                if (home) {
                  homeReads.push("balance");
                  await release.promise;
                }
                const released = changed && settled;
                if (home) settled = true;
                await route.fulfill({
                  headers,
                  json: wagerBalanceResponse(
                    released ? final : initial,
                    released
                      ? finalHeld
                      : home && partial
                        ? unrelated + 1
                        : initialHeld,
                    released ? 3 : home && partial ? 2 : 1,
                  ),
                });
              },
            );
          },
        },
      );
    },
  );
}

/**
 * @param {import("playwright").Page} page
 * @param {ReturnType<typeof canonicalProfile>} profile
 * @param {boolean} withIsland
 */
async function mockWagerPlayer(page, profile, withIsland) {
  const headers = { "Access-Control-Allow-Origin": "*" };
  const identity = { headers, json: { ok: true, profile } };
  await page.route("**/auth/identity", (route) => route.fulfill(identity));
  await page.route("**/profiles/lookup", (route) =>
    route.request().postDataJSON().id === hostId
      ? route.fulfill(identity)
      : route.fallback(),
  );
  if (withIsland)
    await page.route("**/rocks/island.webp", (route) =>
      route.fulfill({
        headers,
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="210" height="130"/>',
      }),
    );
  return headers;
}

/** @param {string} [proposer] @returns {LoadingOptions} */
function wagerControlsFixture(proposer) {
  const host = canonicalProfile({ id: "host-profile", username: "Alice" });
  const guest = canonicalProfile({ id: "guest-profile", username: "Bob" });
  host.mining.materials.dust = 8;
  return {
    healthyCoreSockets: true,
    holdExtras: false,
    sessionMode: "restored",
    initialWagers: proposer ? { [inviteId]: offerBy(proposer) } : {},
    beforeNavigate: async (page) => {
      const headers = await mockWagerPlayer(page, host, false);
      await page.route("**/profiles/lookup", (route) =>
        route.request().postDataJSON().id === guestId
          ? route.fulfill({ headers, json: { ok: true, profile: guest } })
          : route.fallback(),
      );
      await page.route("**/wagers/frozen/read?inventory=1", (route) =>
        route.fulfill({
          headers,
          json: wagerBalanceResponse(host, proposer === hostId ? 3 : 0, 1),
        }),
      );
    },
  };
}

for (const score of [false, true]) {
  test(
    `a ${score ? "scoring win" : "timer victory"} during a wager request prevents a second submission`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      const { hostMatch, guestMatch, ended } = claimedTurn();
      await fixture(
        async ({ page, coreSocketsReady, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          /** @type {PromiseWithResolvers<import("playwright").Route>} */
          const submitted = Promise.withResolvers();
          let attempts = 0;
          await page.route("**/wagers/proposals/send", (route) => {
            if (++attempts > 1) return route.abort();
            submitted.resolve(route);
          });
          await page
            .getByRole("button", { name: "Voice Reaction", exact: true })
            .click();
          await page.getByText("Propose a Wager", { exact: true }).click();
          await page.getByRole("button", { name: "8", exact: true }).click();
          await page.getByText("Propose", { exact: true }).click();
          const post = await withinDeadline(submitted.promise, 4000);
          const again = page.getByRole("button", {
            name: "Play Again",
            exact: true,
          });
          const repair = score ? null : await holdMatchRepair(page);
          if (repair) {
            publishMatch({ revision: 2, hostMatch: ended, guestMatch: null });
            await withinDeadline(repair.requested, 4000);
            await assertResultPending(page);
          } else {
            publishMatch({
              revision: 2,
              ...canonicalScoreMatchPair({ hostColor: "white" }),
            });
            await again.waitFor();
          }
          const refreshed = page.waitForResponse(
            `**/invites/${inviteId}/wagers`,
            {
              timeout: 4000,
            },
          );
          await post.fulfill({
            status: 503,
            json: { ok: false, error: "unavailable" },
          });
          await refreshed;
          assert.equal(attempts, 1);
          await repair?.respond({ revision: 3, hostMatch: ended, guestMatch });
          await again.waitFor();
        },
        { ...wagerControlsFixture(), initialMatch: { hostMatch } },
      );
    },
  );
}

test(
  "an acknowledged timer claim locks new and incoming wagers until the next round",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    const { hostMatch, guestMatch, ended } = claimedTurn();
    await fixture(
      async ({ page, coreSocketsReady, publishNextRematch }) => {
        await withinDeadline(coreSocketsReady);
        const reaction = page.getByRole("button", {
          name: "Voice Reaction",
          exact: true,
        });
        const propose = page.getByText("Propose a Wager", { exact: true });
        const pile = page.locator('[data-wager-pile="opponent"]').last();
        const actions = page.getByRole("button", {
          name: /^(Accept|Decline)/,
          disabled: false,
        });
        await reaction.click();
        await propose.waitFor();
        await reaction.click();
        await pile.click();
        await actions.filter({ hasText: "Accept" }).waitFor();
        assert.equal(await actions.count(), 2);

        const repair = await acknowledgeTimerClaim(page);
        await reaction.click();
        await page.getByText("yo", { exact: true }).waitFor();
        assert.equal(await propose.count(), 0);
        await reaction.click();
        await pile.click();
        assert.equal(await actions.count(), 0);
        await repair.respond({ revision: 2, hostMatch: ended, guestMatch });
        await page
          .getByRole("button", { name: "Play Again", exact: true })
          .waitFor();
        await reaction.click();
        await page.getByText("yo", { exact: true }).waitFor();
        assert.equal(await propose.count(), 0);
        await reaction.click();

        await publishNextRematch();
        await page
          .getByRole("button", { name: "Resign", exact: true })
          .waitFor();
        await reaction.click();
        await propose.waitFor({ timeout: 4000 });
      },
      { ...wagerControlsFixture(guestId), initialMatch: { hostMatch } },
    );
  },
);

for (const [panel, proposer] of /** @type {const} */ ([
  ["wager picker", undefined],
  ["incoming offer", guestId],
  ["outgoing offer", hostId],
])) {
  test(
    `a result from another tab locks the open ${panel}`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      const { hostMatch, guestMatch, ended } = claimedTurn();
      await fixture(
        async ({ page, coreSocketsReady, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          if (proposer) {
            const side = proposer === hostId ? "player" : "opponent";
            await page.locator(`[data-wager-pile="${side}"]`).last().click();
          } else {
            await page
              .getByRole("button", { name: "Voice Reaction", exact: true })
              .click();
            await page.getByText("Propose a Wager", { exact: true }).click();
            await page.getByRole("button", { name: "8", exact: true }).click();
          }
          const actions = page.getByRole("button", {
            name: /^(Propose|Accept|Decline|Cancel Proposal)/,
            disabled: false,
          });
          await actions.first().waitFor();
          const repair = await holdMatchRepair(page);
          publishMatch({ revision: 2, hostMatch: ended, guestMatch: null });
          await withinDeadline(repair.requested, 4000);
          await assertResultPending(page);
          await actions.first().waitFor({ state: "hidden", timeout: 2000 });
          await repair.respond({ revision: 3, hostMatch: ended, guestMatch });
          await page
            .getByRole("button", { name: "Play Again", exact: true })
            .waitFor();
          assert.equal(await actions.count(), 0);
        },
        { ...wagerControlsFixture(proposer), initialMatch: { hostMatch } },
      );
    },
  );
}

/**
 * @param {LoadingFixtureContext} game
 * @param {Awaited<ReturnType<typeof readyWagerBalance>>} balance
 * @param {typeof agreedWager.state} state
 */
async function recoverRejectedResignation(
  { page, nextMatchSocket },
  balance,
  state,
) {
  const resign = page.getByRole("button", { name: "Resign", exact: true });
  await resign.click();
  const reconnected = nextMatchSocket();
  await confirmRejectedResignation(page);
  await withinDeadline(reconnected, 5000);
  await resign.waitFor();
  await page.waitForFunction(
    ({ read, state }) => {
      const game = window.gameStateProbe();
      return (
        !game.context.isGameOver &&
        game.wager?.state === state &&
        read().frozenMaterialsStatus === "ready"
      );
    },
    { read: balance, state },
  );
}

for (const [action, name, rejectResignation] of /** @type {const} */ ([
  [
    "accepted",
    "home verifies an acceptance from another tab after a delayed surrender",
  ],
  ["timer", "home verifies a win after a delayed timer claim"],
  [
    "timer accepted",
    "home verifies an acceptance from another tab after a delayed timer claim",
  ],
  ["timer", "a rejected resignation preserves an earlier timer claim", true],
  [
    "timer accepted",
    "a rejected resignation preserves an earlier timer claim with a cross-tab acceptance",
    true,
  ],
  [
    "inventory",
    "opening Island refreshes an unrelated hold during a delayed surrender",
  ],
])) {
  test(
    name,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      const timer = action === "timer" || action === "timer accepted";
      const inventory = action === "inventory";
      const endpoint = timer
        ? "**/matches/timer/claim"
        : "**/matches/surrender";
      const button = timer ? "Claim Victory" : "Resign";
      const initial = action === "timer" ? agreedWager : offerBy(guestId);
      const held = inventory || initial.agreed ? 3 : 0;
      const profile = canonicalProfile();
      profile.mining.materials.dust = 8;
      const winnerId = timer ? hostId : guestId;
      const loserId = timer ? guestId : hostId;
      /** @type {typeof agreedWager} */
      const settled = {
        ...initial,
        state: "settled",
        proposals: {},
        agreed: inventory
          ? null
          : (initial.agreed ?? {
              ...present(agreedWager.agreed),
              proposerId: guestId,
              accepterId: hostId,
            }),
        resolved: inventory
          ? null
          : {
              winnerId,
              loserId,
              material: "dust",
              count: 3,
              total: 6,
              resolvedAt: 2,
            },
      };
      const release = deferred();
      const statusRead = deferred();
      /** @type {string[]} */
      const reads = [];
      let committed = false;
      await fixture(
        async (game) => {
          const { page, coreSocketsReady } = game;
          await withinDeadline(coreSocketsReady);
          const balance = await readyWagerBalance(page, 8 - held);
          await page.waitForFunction(
            (state) => window.gameStateProbe().wager?.state === state,
            initial.state,
          );
          try {
            await page
              .getByRole("button", { name: button, exact: true })
              .click();
            await Promise.all([
              page.waitForRequest(endpoint),
              page.getByText(button, { exact: true }).click(),
            ]);
            if (rejectResignation)
              await recoverRejectedResignation(game, balance, initial.state);
            await navigateWithinApp(page, "/");
            if (inventory) {
              await page
                .getByRole("button", { name: "Island", exact: true })
                .click();
              await page.waitForFunction((read) => read().dust === 8, balance, {
                timeout: 4000,
              });
              assert.deepEqual(reads, ["balance"]);
            }
          } finally {
            release.resolve();
          }
          await withinDeadline(statusRead.promise, 5000);
          const dust = inventory ? 8 : timer ? 11 : 5;
          await page.waitForFunction(
            ({ read, dust }) =>
              read().dust === dust && read().frozenMaterialsStatus === "idle",
            { read: balance, dust },
            { timeout: 4000 },
          );
          assert.deepEqual(await balance.evaluate((read) => read()), {
            active: null,
            dust,
            hasConfirmedSnapshot: false,
            frozenMaterialsStatus: "idle",
          });
          assert.deepEqual(
            reads,
            inventory ? ["balance", "wagers"] : ["wagers", "balance"],
          );
        },
        {
          sessionMode: "restored",
          healthyCoreSockets: true,
          holdExtras: false,
          ...(timer && {
            initialMatch: {
              hostMatch: {
                ...whiteOpening(
                  [3, 4, 5, 6, 7].map((column) => `l10,${column};l9,${column}`),
                ),
                timer: {
                  state: "running",
                  turnNumber: 2,
                  deadlineAtMs: Date.now() - 5000,
                },
              },
            },
          }),
          initialWagers: { [inviteId]: initial },
          beforeNavigate: async (page) => {
            const headers = await mockWagerPlayer(page, profile, inventory);
            await page.route(endpoint, async (route) => {
              await release.promise;
              committed = true;
              if (!inventory) profile.mining.materials.dust += timer ? 3 : -3;
              await route.fulfill({
                headers,
                json: timer
                  ? { ok: true }
                  : { ok: true, inviteId, matchId: inviteId, actorUid: hostId },
              });
            });
            await page.route(`**/invites/${inviteId}/wagers`, async (route) => {
              if (new URL(page.url()).pathname !== "/") return route.fallback();
              reads.push("wagers");
              const confirmed = committed;
              await route.fulfill({
                headers,
                json: {
                  ok: true,
                  snapshot: {
                    inviteId,
                    revision: confirmed ? 2 : 1,
                    wagers: { [inviteId]: confirmed ? settled : initial },
                  },
                },
              });
              if (confirmed) statusRead.resolve();
            });
            await page.route("**/wagers/frozen/read?inventory=1", (route) => {
              const home = new URL(page.url()).pathname === "/";
              if (home) reads.push("balance");
              const released = committed || (inventory && home);
              return route.fulfill({
                headers,
                json: wagerBalanceResponse(
                  profile,
                  released ? 0 : held,
                  released ? 2 : 1,
                ),
              });
            });
          },
        },
      );
    },
  );
}

for (const [scenario, wager, wake] of /** @type {const} */ ([
  ["opponent declines after navigation", offeredWager, "online"],
  [
    "opponent declines while a home read spans a tab switch",
    offeredWager,
    "visible again",
  ],
  ["opening the island after a decline", offeredWager, "inventory"],
  ["opponent surrenders after navigation", agreedWager, "pageshow"],
  ["rejected resignation restores play", agreedWager, null],
])) {
  test(
    `leaving an active match keeps home inventory current (${scenario})`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      const profile = canonicalProfile();
      profile.mining.materials.dust = 8;
      const staleRead = deferred();
      const release = deferred();
      let held = 3;
      /** @type {string[]} */
      const reads = [];
      await fixture(
        async (game) => {
          const { page, coreSocketsReady } = game;
          await withinDeadline(coreSocketsReady);
          const balance = await readyWagerBalance(page, 5);
          await page.waitForFunction(
            (state) => window.gameStateProbe().wager?.state === state,
            wager.state,
          );
          if (!wake)
            await recoverRejectedResignation(game, balance, wager.state);
          await navigateWithinApp(page, "/");
          if (wake) {
            if (wake === "visible again") {
              try {
                await page.evaluate(() =>
                  window.dispatchEvent(new Event("pageshow")),
                );
                await withinDeadline(staleRead.promise, 4000);
                held = 0;
                await page.evaluate(() => {
                  Object.defineProperty(document, "visibilityState", {
                    configurable: true,
                    value: "hidden",
                  });
                  document.dispatchEvent(new Event("visibilitychange"));
                  Reflect.deleteProperty(document, "visibilityState");
                  document.dispatchEvent(new Event("visibilitychange"));
                });
              } finally {
                release.resolve();
              }
            } else {
              held = 0;
              if (wager.agreed)
                profile.mining.materials.dust += wager.agreed.count;
              if (wake === "inventory")
                await page
                  .getByRole("button", { name: "Island", exact: true })
                  .click();
              else
                await page.evaluate(
                  (name) => window.dispatchEvent(new Event(name)),
                  wake,
                );
            }
            await page.waitForFunction(
              ({ read, dust }) => read().dust === dust,
              { read: balance, dust: profile.mining.materials.dust },
              { timeout: 4_000 },
            );
          }
          assert.deepEqual(await balance.evaluate((read) => read()), {
            active: null,
            dust: profile.mining.materials.dust - held,
            hasConfirmedSnapshot: false,
            frozenMaterialsStatus: "idle",
          });
          assert.deepEqual(
            reads,
            wake === "visible again"
              ? ["balance", "balance"]
              : wake
                ? ["balance"]
                : [],
          );
        },
        {
          sessionMode: "restored",
          healthyCoreSockets: true,
          holdExtras: false,
          initialWagers: { [inviteId]: wager },
          beforeNavigate: async (page) => {
            const headers = await mockWagerPlayer(
              page,
              profile,
              wake === "inventory",
            );
            await page.route(`**/invites/${inviteId}/wagers`, (route) => {
              if (new URL(page.url()).pathname === "/") reads.push("wagers");
              return route.fallback();
            });
            await page.route(
              "**/wagers/frozen/read?inventory=1",
              async (route) => {
                const json = wagerBalanceResponse(profile, held, held ? 1 : 2);
                if (new URL(page.url()).pathname === "/") {
                  reads.push("balance");
                  if (wake === "visible again" && reads.length === 1) {
                    staleRead.resolve();
                    await release.promise;
                  }
                }
                return route.fulfill({ headers, json });
              },
            );
          },
        },
      );
    },
  );
}

for (const ending of ["surrender", "timer victory"]) {
  for (const split of [false, true]) {
    test(
      `a player's ${ending} in another tab resolves once ${split ? "after" : "with"} their moves and leaves the rematch playable`,
      {
        skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
        timeout: 60_000,
      },
      async () => {
        const won = ending === "timer victory";
        const actor = whiteOpening(
          [3, 4, 5, 6, 7].map((column) => `l10,${column};l9,${column}`),
        );
        assert.equal(Game.fromFen(actor.fen)?.activeColor, "black");
        await fixture(
          async ({
            page,
            coreSocketsReady,
            publishMatch,
            publishNextRematch,
            sockets,
          }) => {
            await withinDeadline(coreSocketsReady);
            await installGameStateProbe(page);
            const probe = await page.evaluateHandle(async () => {
              const { connection } =
                await import("/src/connection/connection.ts");
              const { didClickClaimVictoryByTimerButton } =
                await import("/src/game/gameController.ts");
              const finishMatch = connection.finishMatch.bind(connection);
              let completions = 0;
              connection.finishMatch = () => {
                completions++;
                return finishMatch();
              };
              /** @type {PromiseWithResolvers<{ok: true}>} */
              const reply = Promise.withResolvers();
              connection.claimVictoryByTimer = () => reply.promise;
              return {
                completions: () => completions,
                claim: didClickClaimVictoryByTimerButton,
                reply,
              };
            });
            const drainer = page.locator(
              '#itemsLayer [data-asset-type="drainer"][x="500"][y="900"]',
            );
            if (split) {
              publishMatch({ revision: 2, hostMatch: actor });
              await drainer.waitFor();
              if (won) await probe.evaluate(({ claim }) => claim());
            }
            const history = split ? await openHistoryAt(page, 0) : null;
            publishMatch({
              revision: 3,
              hostMatch: won
                ? { ...actor, timer: { state: "finished" } }
                : { ...actor, status: "surrendered" },
            });
            await page.waitForFunction(
              () => window.gameStateProbe().context.isGameOver,
            );
            if (history) {
              assert.equal(await drainer.isVisible(), false);
              const past = await page.evaluate(
                () => window.gameStateProbe().playerInfo,
              );
              assert.equal(past.player.endOfGameMarker, "none");
              assert.equal(past.opponent.endOfGameMarker, "none");
              assert.equal(
                await probe.evaluate(({ completions }) => completions()),
                1,
              );
              await history.click();
            }
            await drainer.waitFor();
            assert.equal(
              await page.evaluate(
                () => window.gameStateProbe().playerInfo.player.endOfGameMarker,
              ),
              won ? "victory" : "resign",
            );
            if (split && won)
              await probe.evaluate(({ reply }) => reply.resolve({ ok: true }));
            assert.equal(
              await probe.evaluate(({ completions }) => completions()),
              1,
            );
            assert.equal(sockets.length, 1);

            await publishNextRematch();
            const fresh = await page.evaluate(() => window.gameStateProbe());
            assert.equal(fresh.activeMatchId, `${inviteId}1`);
            assert.equal(fresh.context.isGameOver, false);
            assert.equal(fresh.playerInfo.player.endOfGameMarker, "none");
            assert.equal(fresh.playerInfo.opponent.endOfGameMarker, "none");
            publishMatch({ revision: 2, guestMatch: actor });
            await page
              .locator(
                '#itemsLayer [data-asset-type="drainer"][x="500"][y="100"]',
              )
              .waitFor();
            await assertBoardAcceptsInput(page);
          },
          { healthyCoreSockets: true },
        );
      },
    );
  }
}

test(
  "an existing rematch proposal settles while the opponent response remains pending",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page }) => {
        await page
          .getByRole("button", { name: "End Match", exact: true })
          .waitFor({ state: "visible" });
        await page.waitForFunction(
          () =>
            performance.getEntriesByName("main-game:initial-view-ready")
              .length > 0,
        );
        assert.equal(
          await page.evaluate(
            () =>
              performance.getEntriesByName("main-game:interaction-ready")
                .length,
          ),
          0,
        );
        await page
          .locator('.board-rect[x="500"][y="1000"]')
          .dispatchEvent("click");
        assert.equal(await page.locator("#highlightsLayer > *").count(), 0);
      },
      { pendingRematch: true },
    );
  },
);

test(
  "leaving a pending rematch clears online and waiting modes",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({ page }) => {
        const readMode = () =>
          page.evaluate(async () => {
            const { getGameControlsSnapshot } =
              await import("/src/game/gameControlsStore.ts");
            const { isOnlineGame, isWaitingForRematchResponse } =
              getGameControlsSnapshot().context;
            return { isOnlineGame, isWaitingForRematchResponse };
          });
        await page
          .getByRole("button", { name: "End Match", exact: true })
          .waitFor();
        assert.deepEqual(await readMode(), {
          isOnlineGame: true,
          isWaitingForRematchResponse: true,
        });
        await navigateWithinApp(page, "/");
        assert.deepEqual(await readMode(), {
          isOnlineGame: false,
          isWaitingForRematchResponse: false,
        });
      },
      { pendingRematch: true },
    );
  },
);

/** @param {import("playwright").Page} page */
async function installGameStateProbe(page) {
  await page.waitForFunction(() => window.loadingProbe.populated !== null);
  await page.evaluate(async () => {
    const { getGameControlsSnapshot } =
      await import("/src/game/gameControlsStore.ts");
    const { getBoardPlayerInfoOverlayState } =
      await import("/src/game/boardUiPort.ts");
    const { getWagerState } = await import("/src/game/wagerState.ts");
    const { getRematchSeriesNavigatorItems } =
      await import("/src/game/gameController.ts");
    const { connection } = await import("/src/connection/connection.ts");
    const { getLifecycleCounters } =
      await import("/src/lifecycle/lifecycleDiagnostics.ts");
    window.gameStateProbe = () => ({
      context: getGameControlsSnapshot().context,
      timer: getGameControlsSnapshot().presentation.gameControls.timer,
      playerInfo: getBoardPlayerInfoOverlayState(),
      wager: getWagerState(),
      selectedMatchId: getRematchSeriesNavigatorItems().find(
        (item) => item.isSelected,
      )?.matchId,
      activeMatchId: connection.getActiveMatchId(),
      counters: getLifecycleCounters(),
    });
  });
}

/** @param {import("playwright").Page} page */
async function canWagerInCurrentGame(page) {
  return page.evaluate(async () => {
    const { deriveGameControlsView } =
      await import("/src/game/gameControlsModel.ts");
    const { getGameControlsSnapshot } =
      await import("/src/game/gameControlsStore.ts");
    return deriveGameControlsView(getGameControlsSnapshot())
      .canWagerInCurrentGame;
  });
}

/** @type {import("@mons/shared/game-sessions").HistoricalMatchPair} */
const historicalPair = {
  matchId: inviteId,
  hostPlayerId: hostId,
  guestPlayerId: guestId,
  hostMatch: record("white"),
  guestMatch: record("black"),
};

for (const moves of [[], ["l10,5;l9,5"]]) {
  test(
    moves.length
      ? "a pending rematch only offers Move History while viewing an archived game"
      : "a pending rematch can open an archived resignation before the first move in a new tab",
    { skip: benchmark, timeout: 30_000 },
    async () => {
      const opening = whiteOpening(moves);
      await fixture(
        async ({ page, context }) => {
          const rounds = page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button");
          const history = page.getByRole("button", {
            name: "Move History",
            exact: true,
          });
          const selected = page.locator('[aria-current="step"]');
          await page
            .getByRole("button", { name: "End Match", exact: true })
            .waitFor();
          await rounds.first().filter({ hasText: "00" }).waitFor();
          assert.equal(await history.count(), 0);

          await rounds.first().click();
          await history.click();
          await selected.filter({ hasText: `${moves.length}.` }).dblclick();
          const [snapshot] = await Promise.all([
            context.waitForEvent("page", { timeout: 4_000 }),
            page.getByText("Open in new tab", { exact: true }).click(),
          ]);
          assert.equal(
            new URL(snapshot.url()).pathname,
            `/snapshot/${encodeURIComponent(opening.fen)}`,
          );
          await snapshot.close();
          await selected.waitFor();

          await rounds.nth(1).press("Enter");
          await history.waitFor({ state: "hidden" });
          await selected.waitFor({ state: "hidden" });

          await rounds.first().press("Enter");
          await history.waitFor();
          assert.equal(await selected.count(), 0);
        },
        {
          pendingRematch: true,
          healthyCoreSockets: true,
          holdExtras: false,
          initialMatch: { hostMatch: record("black") },
          historicalPairs: [
            {
              ...historicalPair,
              hostMatch: { ...opening, status: "surrendered" },
            },
          ],
        },
      );
    },
  );
}

test(
  "Play Again works after reconnecting during timer claim recovery and again after a scoring win",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    const initialMatch = canonicalScoreMatchPair({
      completed: false,
      hostColor: "white",
    });
    initialMatch.hostMatch.timer = {
      state: "running",
      turnNumber: present(Game.fromFen(initialMatch.guestMatch.fen)).turnNumber,
      deadlineAtMs: Date.now() - 5000,
    };
    const final = { ...canonicalScoreMatchPair(), revision: 2 };
    final.hostMatch.timer = initialMatch.hostMatch.timer;
    await fixture(
      async ({ page, coreSocketsReady, reconnectHost, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        await page.route("**/matches/timer/claim", (route) =>
          route.fulfill({
            status: 409,
            json: {
              ok: false,
              error: "failed-precondition",
              message: "The opponent has already scored.",
            },
          }),
        );
        await page
          .getByRole("button", { name: "Claim Victory", exact: true })
          .click();
        const recovery = await holdMatchRepair(page);
        await page.getByText("Claim Victory", { exact: true }).click();
        await withinDeadline(recovery.requested, 4000);
        await reconnectHost();
        const replacement = await holdMatchRepair(page);
        await recovery.respond(final);
        await withinDeadline(replacement.requested, 4000);
        await replacement.respond(final);
        const again = page.getByRole("button", {
          name: "Play Again",
          exact: true,
        });
        await again.waitFor({ timeout: 4000 });
        publishMatch(final);
        await reconnectHost();
        await assertCanProposeRematch(page);
      },
      { healthyCoreSockets: true, initialMatch },
    );
  },
);

test(
  "a rematch already won by scoring in another tab remains over and ineligible for wagers",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady, publishNextRematch }) => {
        await withinDeadline(coreSocketsReady);
        await installGameStateProbe(page);
        await page
          .getByRole("button", { name: "Play Again", exact: true })
          .waitFor();
        assert.equal(
          await page.evaluate(() => window.gameStateProbe().context.isGameOver),
          true,
        );
        await publishNextRematch(
          canonicalScoreMatchPair({ hostColor: "black" }),
        );
        const state = await page.evaluate(() => window.gameStateProbe());
        assert.equal(state.activeMatchId, inviteId + "1");
        assert.equal(state.playerInfo.player.endOfGameMarker, "victory");
        assert.equal(state.context.isGameOver, true);
        assert.equal(await canWagerInCurrentGame(page), false);
      },
      {
        healthyCoreSockets: true,
        initialMatch: {
          hostMatch: { ...record("white"), status: "surrendered" },
        },
      },
    );
  },
);

/** @type {LoadingOptions} */
const rematchWithArchive = {
  healthyCoreSockets: true,
  holdExtras: false,
  initialMetadata: {
    hostColor: "black",
    hostRematches: { state: "open", indices: [1] },
    guestRematches: { state: "open", indices: [1] },
  },
  initialMatch: { matchId: inviteId + "1" },
  historicalPairs: [
    {
      ...historicalPair,
      hostMatch: record("black"),
      guestMatch: record("white"),
    },
  ],
};

for (const turn of ["opening", "after a move", "expired opponent timer"]) {
  test(
    `live controls match direct loading after reconnect and archive return (${turn})`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      const claim = turn === "expired opponent timer";
      const hostMatch = claim
        ? timerMatch(Date.now() - 5000).hostMatch
        : whiteOpening(turn === "opening" ? [] : ["l10,5;l9,5"]);
      await fixture(
        async ({ page, coreSocketsReady, reconnectHost }) => {
          await withinDeadline(coreSocketsReady);
          const rounds = page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button");
          const readControls = () =>
            page
              .getByRole("button", {
                name: /^(Bot|Undo|Timer|Claim Victory|Resign|Play Again|End Match|Move History|Voice Reaction)$/,
              })
              .filter({ visible: true })
              .evaluateAll((buttons) =>
                Object.fromEntries(
                  buttons.map((button) => [
                    button.getAttribute("aria-label") ??
                      button.textContent?.trim(),
                    !button.matches(":disabled"),
                  ]),
                ),
              );
          const archived = { "Move History": true, "Voice Reaction": true };
          const live = {
            ...archived,
            Resign: true,
            ...(claim
              ? { "Claim Victory": true }
              : { Undo: turn !== "opening", Bot: true }),
          };
          const assertLiveControls = async () => {
            await page
              .getByRole("button", {
                name: claim ? "Claim Victory" : "Undo",
                exact: true,
              })
              .waitFor({ timeout: 4000 });
            assert.deepEqual(await readControls(), live);
          };
          await assertLiveControls();
          await reconnectHost();
          await assertLiveControls();
          await rounds.first().click();
          await page
            .getByRole("button", { name: "Resign" })
            .waitFor({ state: "hidden" });
          assert.deepEqual(await readControls(), archived);
          await reconnectHost();
          assert.deepEqual(await readControls(), archived);
          await rounds.nth(1).click();
          await assertLiveControls();
        },
        {
          ...rematchWithArchive,
          initialMatch: { matchId: inviteId + "1", hostMatch },
        },
      );
    },
  );
}

for (const loseReceipt of [false, true]) {
  test(
    loseReceipt
      ? "Play Again retries a lost receipt after socket confirmation when bootstrap is unavailable"
      : "Play Again can start the approved board when bootstrap is unavailable",
    { skip: benchmark, timeout: 60_000 },
    async () => {
      await fixture(
        async ({
          page,
          coreSocketsReady,
          publishNextRematch,
          approvePendingRematch,
          publishMetadata,
          publishMatch,
        }) => {
          await withinDeadline(coreSocketsReady);
          const connected = deferred();
          const hostMatch = record("white");
          /** @type {Record<string, unknown>[]} */
          const proposals = [];
          let bootstrapReads = 0;
          await page.route(`**/invites/${inviteId}/bootstrap**`, (route) => {
            if (route.request().method() !== "GET") return route.fallback();
            bootstrapReads++;
            return route.fulfill({
              status: 503,
              headers: { "Access-Control-Allow-Origin": "*" },
              json: { ok: false, error: "unavailable" },
            });
          });
          await page.route("**/rematches/propose", async (route) => {
            if (route.request().method() !== "POST") return route.fallback();
            proposals.push(jsonRecord(route.request().postDataJSON()));
            if (proposals.length === 1) {
              publishNextRematch({ hostMatch, guestMatch: null }).then(
                connected.resolve,
                connected.reject,
              );
              if (loseReceipt) {
                await page
                  .getByRole("group", { name: "Rematch series" })
                  .waitFor({ timeout: 5_000 })
                  .catch(connected.reject);
                return route.abort("connectionreset");
              }
            }
            return route.fulfill({
              headers: { "Access-Control-Allow-Origin": "*" },
              json: {
                ok: true,
                inviteId,
                actorUid: hostId,
                matchId: inviteId + "1",
                rematches: { state: "open", indices: [1] },
                match: hostMatch,
              },
            });
          });
          await page
            .getByRole("button", { name: "Play Again", exact: true })
            .click();
          await withinDeadline(connected.promise);
          const first = present(proposals[0]);
          assert.equal(first.matchId, inviteId + "1");
          assert.match(
            stringValue(first.operationId),
            GAME_SESSION_OPERATION_ID_PATTERN,
          );
          assert.deepEqual(proposals, loseReceipt ? [first, first] : [first]);
          approvePendingRematch();
          publishMetadata({});
          publishMatch({});
          await assertBoardAcceptsInput(page);
          assert.equal(bootstrapReads, 0);
        },
        {
          healthyCoreSockets: true,
          holdExtras: false,
          initialMetadata: { hostColor: "black" },
          initialMatch: canonicalScoreMatchPair({ hostColor: "black" }),
        },
      );
    },
  );
}

test(
  "ending a series during Play Again restores the completed board before the proposal returns",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady, publishMetadata, extrasGate }) => {
        await withinDeadline(coreSocketsReady);
        const proposal = page.waitForRequest(
          (request) =>
            request.method() === "POST" &&
            request.url().endsWith("/rematches/propose"),
        );
        await page
          .getByRole("button", { name: "Play Again", exact: true })
          .click();
        await proposal;
        publishMetadata({
          revision: 2,
          guestRematches: { state: "ended", indices: [] },
        });
        await page
          .getByRole("button", { name: "Finished", exact: true })
          .waitFor();
        await page.getByText("5", { exact: true }).waitFor();
        assert.ok((await page.locator("#itemsLayer .item").count()) > 0);
        extrasGate.resolve();
      },
      {
        healthyCoreSockets: true,
        initialMatch: canonicalScoreMatchPair(),
      },
    );
  },
);

/**
 * @param {import("playwright").Locator} end
 * @param {number} expectedStatus
 * @param {Promise<import("playwright").Request>} [bootstrapRead]
 */
async function submitPendingRematchEnd(end, expectedStatus, bootstrapRead) {
  const page = end.page();
  const posted = page.waitForResponse(
    (response) =>
      response.url().endsWith("/rematches/end") &&
      response.request().method() === "POST",
  );
  const [response] = await Promise.all([
    bootstrapRead
      ? Promise.race([posted, bootstrapRead.then(() => null)])
      : posted,
    end.click(),
  ]);
  assert.ok(response, "Bootstrap requested before End Match was confirmed");
  assert.equal(response.status(), expectedStatus);
  const body = jsonRecord(response.request().postDataJSON());
  assert.match(
    stringValue(body.operationId),
    GAME_SESSION_OPERATION_ID_PATTERN,
  );
  assert.deepEqual(body, {
    inviteId,
    operationId: body.operationId,
    pendingMatchId: inviteId + "1",
  });
}

for (const beforeCheck of [true, false]) {
  test(
    `End Match returns from an archive to a playable rematch approved before ${beforeCheck ? "the metadata check" : "the conditional POST"}`,
    { skip: benchmark, timeout: 60_000 },
    async () => {
      await fixture(
        async ({ page, requests, coreSocketsReady, approvePendingRematch }) => {
          await withinDeadline(coreSocketsReady);
          const end = page.getByRole("button", { name: /^End Match$/ });
          await end.waitFor();
          await page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button")
            .first()
            .click();
          await page
            .locator('#itemsLayer [data-asset-type="drainer"]')
            .first()
            .waitFor();
          let bootstrapReads = 0;
          await page.route(`**/invites/${inviteId}/bootstrap**`, (route) => {
            if (route.request().method() !== "GET") return route.fallback();
            bootstrapReads++;
            return route.fulfill({
              status: 503,
              headers: { "Access-Control-Allow-Origin": "*" },
              json: {
                ok: false,
                error: "unavailable",
                message: "Bootstrap unavailable",
              },
            });
          });
          const check = page.waitForResponse(
            (response) =>
              response.url().endsWith(`/invites/${inviteId}/metadata`) &&
              response.request().method() === "GET",
          );
          if (beforeCheck) {
            approvePendingRematch();
            await end.click();
          } else {
            await page.route("**/rematches/end", (route) => {
              if (route.request().method() === "POST") approvePendingRematch();
              return route.fallback();
            });
            await submitPendingRematchEnd(end, 409);
          }
          const { snapshot } = jsonRecord(await (await check).json());
          assert.deepEqual(jsonRecord(snapshot).guestRematches, {
            state: "open",
            indices: beforeCheck ? [1] : [],
          });
          await page.waitForFunction(
            (key) => sessionStorage.getItem(key) === null,
            rematchEndDeliveryStorageKey({ loginUid: hostId, inviteId }),
          );
          assert.equal(
            bootstrapReads,
            0,
            "Unexpected bootstrap during End Match",
          );
          await page
            .getByRole("button", { name: "Resign", exact: true })
            .waitFor();
          await assertBoardAcceptsInput(page);
          assert.equal(
            await page
              .getByRole("button", { name: /^(End Match|Finished)$/ })
              .count(),
            0,
          );
          assert.equal(bootstrapReads, 0);
          assert.equal(
            requests.filter(({ path }) => path === "/rematches/end").length,
            beforeCheck ? 0 : 1,
          );
        },
        {
          ...rematchWithArchive,
          sessionMode: "restored",
          pendingRematch: true,
          initialMetadata: { hostColor: "black" },
        },
      );
    },
  );
}

for (const local of [true, false]) {
  test(
    `ending a pending rematch ${local ? "locally" : "remotely"} restores the approved game without an archive`,
    { skip: benchmark, timeout: 60_000 },
    async () => {
      await fixture(
        async ({
          page,
          coreSocketsReady,
          sessionBootstrapGate,
          bootstrapGate,
          approvedSocketReady,
          publishMatch,
          publishMetadata,
        }) => {
          sessionBootstrapGate.resolve();
          await withinDeadline(coreSocketsReady);
          if (!process.env.MONS_LOADING_BUILD)
            await installGameStateProbe(page);
          const end = page.getByRole("button", {
            name: "End Match",
            exact: true,
          });
          await end.waitFor();
          const bootstrapRead = page.waitForRequest(
            (request) =>
              request.method() === "GET" &&
              new URL(request.url()).pathname ===
                `/invites/${inviteId}/bootstrap`,
          );
          if (local) {
            await submitPendingRematchEnd(end, 200, bootstrapRead);
          } else {
            publishMetadata({
              revision: 2,
              guestRematches: { state: "ended", indices: [] },
            });
          }
          const url = new URL((await bootstrapRead).url());
          assert.equal(url.searchParams.get("selection"), "approved");
          publishMatch({ revision: 2, guestMatch: record("white") });
          const finished = page.getByRole("button", {
            name: "Finished",
            exact: true,
          });
          await finished.waitFor();
          if (!process.env.MONS_LOADING_BUILD)
            assert.equal(await canWagerInCurrentGame(page), false);
          bootstrapGate.resolve();
          await withinDeadline(approvedSocketReady);
          const history = page.getByRole("button", {
            name: "Move History",
            exact: true,
          });
          await history.waitFor();
          await page.getByText("5", { exact: true }).waitFor();
          await finished.waitFor();
          assert.equal(
            await page
              .getByRole("button", {
                name: /^(Resign|Play Again|Undo|End Match)$/,
              })
              .count(),
            0,
          );
          if (!process.env.MONS_LOADING_BUILD) {
            const state = await page.evaluate(() => window.gameStateProbe());
            assert.equal(state.activeMatchId, inviteId);
            assert.equal(state.context.boardViewMode, "activeLive");
            assert.equal(state.context.isGameOver, true);
            assert.equal(state.context.isSeriesEnded, true);
            assert.equal(state.playerInfo.opponent.endOfGameMarker, "victory");
            assert.equal(await canWagerInCurrentGame(page), false);
          }
          await history.click();
          await page
            .locator('[aria-current="step"]')
            .filter({ hasText: /^[1-9]\d*\./ })
            .waitFor();
        },
        {
          pendingRematch: true,
          healthyCoreSockets: true,
          holdSessionBootstrap: true,
          holdBootstrap: true,
          holdExtras: local,
          initialMatch: { hostMatch: record("black") },
          approvedMatch: { ...match, ...canonicalScoreMatchPair() },
        },
      );
    },
  );
}

for (const retry of [false, true]) {
  test(
    `End Match for a pending rematch preserves the archive selected by keyboard with move history open${retry ? " after an automatic retry" : ""}`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      const opening = whiteOpening(["l10,5;l9,5", "l9,5;l10,5"]);
      await fixture(
        async ({ page, coreSocketsReady, publishNextRematch }) => {
          await withinDeadline(coreSocketsReady);
          await installGameStateProbe(page);
          const history = await openHistoryAt(page, 0);
          await page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button")
            .first()
            .press("Enter");
          await page
            .locator('[aria-current="step"]')
            .filter({ hasText: "2." })
            .waitFor();
          const archive = await page.evaluate(() => window.gameStateProbe());
          assert.equal(archive.context.boardViewMode, "historicalView");
          assert.equal(archive.selectedMatchId, inviteId);
          assert.equal(archive.playerInfo.player.endOfGameMarker, "resign");
          await history.click();
          await publishNextRematch({ guestMatch: null });
          assert.equal(
            await page.evaluate(() => window.gameStateProbe().activeMatchId),
            inviteId + "2",
          );
          let approvedReads = 0;
          await page.route(
            `**/invites/${inviteId}/bootstrap?selection=approved`,
            (route) => {
              if (route.request().method() !== "GET") return route.fallback();
              approvedReads++;
              if (!retry || approvedReads > 1) return route.fallback();
              return route.fulfill(rateLimitedBootstrap(10));
            },
          );
          const limited = retry ? waitForSilentRetry(page) : null;
          await page
            .getByRole("button", { name: "End Match", exact: true })
            .click();
          if (limited) {
            await limited;
            await page.clock.fastForward(10_000);
          }
          await page.waitForFunction(
            (approvedId) =>
              window.gameStateProbe().activeMatchId === approvedId,
            inviteId + "1",
          );
          assert.equal(
            await page.getByText(/Couldn't load this game/).count(),
            0,
          );
          await page
            .getByRole("button", { name: "Finished", exact: true })
            .waitFor();
          await history.waitFor();
          const state = await page.evaluate(() => window.gameStateProbe());
          assert.equal(approvedReads, retry ? 2 : 1);
          assert.equal(state.context.isSeriesEnded, true);
          assert.equal(state.context.boardViewMode, "historicalView");
          assert.equal(state.selectedMatchId, inviteId);
          assert.equal(state.playerInfo.player.endOfGameMarker, "resign");
          assert.equal(await canWagerInCurrentGame(page), false);
        },
        {
          ...rematchWithArchive,
          beforeNavigate: async (page) => {
            if (retry) await page.clock.install();
          },
          initialMatch: {
            ...rematchWithArchive.initialMatch,
            hostMatch: { ...opening, status: "surrendered" },
          },
          historicalPairs: [
            {
              ...historicalPair,
              hostMatch: { ...record("black"), status: "surrendered" },
              guestMatch: opening,
            },
          ],
        },
      );
    },
  );
}

for (const pendingIndex of [2, 3]) {
  test(
    `ending pending rematch ${pendingIndex} keeps each player's scores in place`,
    { skip: benchmark, timeout: 60_000 },
    async () => {
      const approved = pendingIndex === 2 ? [1] : [1, 2];
      const scores = ["53", "35", "53"].slice(0, pendingIndex);
      const completed = [0, ...approved].map((index) => ({
        ...historicalPair,
        matchId: index ? inviteId + index : inviteId,
        ...canonicalScoreMatchPair({
          hostColor: index % 2 ? "black" : "white",
        }),
      }));
      await fixture(
        async ({ page, coreSocketsReady }) => {
          await withinDeadline(coreSocketsReady);
          const games = page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button");
          await games
            .filter({ hasText: "5" })
            .nth(pendingIndex - 1)
            .waitFor();
          assert.deepEqual(await games.allTextContents(), [...scores, ""]);
          await page
            .getByRole("button", { name: "End Match", exact: true })
            .click();
          await page
            .getByRole("button", { name: "Finished", exact: true })
            .waitFor();
          await page
            .getByRole("button", { name: "Move History", exact: true })
            .waitFor();
          assert.deepEqual(await games.allTextContents(), scores);
        },
        {
          pendingRematch: true,
          healthyCoreSockets: true,
          holdExtras: false,
          initialMetadata: {
            hostRematches: {
              state: "open",
              indices: [...approved, pendingIndex],
            },
            guestRematches: { state: "open", indices: approved },
          },
          initialMatch: {
            matchId: inviteId + pendingIndex,
            hostMatch: record(pendingIndex % 2 ? "black" : "white"),
          },
          approvedMatch: { ...match, ...present(completed.at(-1)) },
          historicalPairs: completed,
        },
      );
    },
  );
}

test(
  "accepting another rematch while viewing an archive clears completed-game actions on return",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady, publishMatch, publishNextRematch }) => {
        await withinDeadline(coreSocketsReady);
        await installGameStateProbe(page);
        const series = page
          .getByRole("group", { name: "Rematch series" })
          .getByRole("button");
        const completedActions = page.getByRole("button", {
          name: /^(Play Again|End Match)$/,
        });
        publishMatch({
          revision: 2,
          hostMatch: { ...record("white"), status: "surrendered" },
        });
        await completedActions.nth(1).waitFor();
        await series.first().click();
        await page.waitForFunction(
          () =>
            window.gameStateProbe().context.boardViewMode === "historicalView",
        );
        const loading = deferred();
        const release = deferred();
        await page.route(
          `**/invites/${inviteId}/bootstrap**`,
          async (route) => {
            if (route.request().method() === "GET") {
              loading.resolve();
              await release.promise;
            }
            await route.fallback();
          },
        );
        const connected = publishNextRematch();
        try {
          await withinDeadline(loading.promise);
          assert.equal(
            await page.evaluate(() => window.gameStateProbe().activeMatchId),
            inviteId + "1",
          );
          assert.equal(await completedActions.count(), 0);
          assert.deepEqual(
            await page.evaluate(async () => {
              const game = await import("/src/game/gameController.ts");
              return [
                game.didClickEndMatchButton(),
                game.didClickPrimaryActionButton("rematch"),
              ];
            }),
            [false, false],
          );
        } finally {
          release.resolve();
          await connected;
        }
        const archive = await page.evaluate(() => window.gameStateProbe());
        assert.equal(archive.activeMatchId, inviteId + "2");
        assert.equal(archive.selectedMatchId, inviteId);
        assert.equal(await completedActions.count(), 0);
        await series.nth(2).click();
        await page
          .getByRole("button", { name: "Resign", exact: true })
          .waitFor();
        const live = await page.evaluate(() => window.gameStateProbe());
        assert.equal(live.selectedMatchId, inviteId + "2");
        assert.equal(live.context.isGameOver, false);
        assert.equal(await completedActions.count(), 0);
      },
      rematchWithArchive,
    );
  },
);

for (const partial of [false, true]) {
  test(
    `an archive keeps its payout while reconnect repairs a ${partial ? "partial" : "stale"} live round`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      const matchId = inviteId + "1";
      const { guestMatch: white, hostMatch: black } = manaTurn(4);
      const hostMatch = { ...white, version: 2 };
      const guestMatch = { ...black, version: 2 };
      await fixture(
        async ({ page, coreSocketsReady, reconnectHost }) => {
          await withinDeadline(coreSocketsReady);
          await installGameStateProbe(page);
          const rounds = page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button");
          const winner = page.locator('[data-wager-pile="winner"] img');
          await rounds.first().click();
          await winner.first().waitFor({ timeout: 4000 });
          const repair = await holdMatchRepair(page, matchId);
          const revision = partial ? 3 : 1;
          await reconnectHost({
            revision,
            guestMatch: partial ? null : record("black"),
          });
          await withinDeadline(repair.requested, 4000);
          const archive = await page.evaluate(() => window.gameStateProbe());
          assert.equal(archive.selectedMatchId, inviteId);
          assert.equal(archive.wager?.state, "settled");
          assert.equal(await winner.count(), 6);
          await repair.respond({
            revision: revision + 1,
            hostMatch,
            guestMatch,
          });
          await rounds.nth(1).click();
          await page.waitForFunction(
            (id) =>
              window.gameStateProbe().selectedMatchId === id &&
              window.gameStateProbe().wager?.state === "agreed",
            matchId,
          );
          await winner.first().waitFor({ state: "detached", timeout: 4000 });
        },
        {
          ...rematchWithArchive,
          initialMatch: { matchId, hostMatch, guestMatch, revision: 2 },
          initialWagers: {
            [matchId]: agreedWager,
            [inviteId]: {
              ...agreedWager,
              state: "settled",
              resolved: {
                winnerId: hostId,
                loserId: guestId,
                material: "dust",
                count: 3,
                total: 6,
                resolvedAt: 2,
              },
            },
          },
        },
      );
    },
  );
}

test(
  "real game owners preserve historical wagers while live timers update and clean up on navigation",
  {
    smoke: true,
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    const liveMatchId = `${inviteId}1`;
    /** @param {number} count @returns {import("@mons/shared/invite-wagers").PublicMatchWagerState} */
    const proposals = (count) => ({
      schemaVersion: 1,
      state: "proposed",
      proposals: { [hostId]: { material: "dust", count, createdAt: 1 } },
      proposedBy: { [hostId]: true },
      agreed: null,
      resolved: null,
      blocked: null,
    });
    await fixture(
      async ({ page, coreSocketsReady, publishMatch, publishWagers }) => {
        await withinDeadline(coreSocketsReady);
        await installGameStateProbe(page);
        await page.waitForFunction(
          (hostId) =>
            window.gameStateProbe().wager?.proposals?.[hostId]?.count === 3,
          hostId,
        );
        const series = page.getByRole("group", { name: "Rematch series" });
        await series.getByRole("button").nth(0).click();
        await page.waitForFunction(
          (inviteId) =>
            window.gameStateProbe().context.boardViewMode ===
              "historicalView" &&
            window.gameStateProbe().selectedMatchId === inviteId,
          inviteId,
        );
        assert.equal(
          await page.evaluate((hostId) => {
            const proposal = window.gameStateProbe().wager?.proposals?.[hostId];
            if (!proposal) throw new Error("loading-probe-wager-missing");
            return proposal.count;
          }, hostId),
          7,
        );
        /** @type {import("@mons/shared/timers").MatchTimer} */
        const timer = {
          state: "running",
          turnNumber: new Game({ variant: "Classic" }).turnNumber,
          deadlineAtMs: Date.now() + 60_000,
        };
        publishMatch({
          revision: 2,
          guestMatch: { ...record("black"), timer },
        });
        await publishWagers({
          revision: 2,
          wagers: {
            [inviteId]: proposals(9),
            [liveMatchId]: proposals(4),
          },
        });
        await page.waitForFunction(
          (hostId) =>
            window.gameStateProbe().wager?.proposals?.[hostId]?.count === 9,
          hostId,
        );
        const historical = await page.evaluate(() => window.gameStateProbe());
        assert.equal(historical.activeMatchId, liveMatchId);
        assert.equal(historical.context.boardViewMode, "historicalView");
        assert.equal(historical.timer.mode, "hidden");
        assert.equal(historical.playerInfo.player.timerVisible, false);
        assert.equal(historical.playerInfo.opponent.timerVisible, false);

        await series.getByRole("button").nth(1).click();
        await page.waitForFunction(
          ({ liveMatchId, hostId }) => {
            const state = window.gameStateProbe();
            return (
              state.context.boardViewMode === "activeLive" &&
              state.selectedMatchId === liveMatchId &&
              state.wager?.proposals?.[hostId]?.count === 4
            );
          },
          { liveMatchId, hostId },
        );
        const restored = await page.evaluate(() => window.gameStateProbe());
        assert.equal(
          restored.playerInfo.player.timerVisible,
          true,
          JSON.stringify(restored),
        );
        assert.equal(restored.timer.mode, "hidden");
        assert.match(restored.playerInfo.player.timerText, /^\d+s$/);
        assert.ok(parseInt(restored.playerInfo.player.timerText, 10) <= 60);

        await navigateWithinApp(page, "/");
        await page.waitForFunction(() => {
          const state = window.gameStateProbe();
          return (
            state.activeMatchId === null &&
            state.counters.connectionObservers === 0 &&
            state.counters.gameTimeouts === 0
          );
        });
        const disposed = await page.evaluate(() => window.gameStateProbe());
        assert.equal(disposed.wager, null);
        assert.equal(disposed.timer.mode, "hidden");
        assert.equal(disposed.playerInfo.player.timerVisible, false);
        assert.equal(disposed.playerInfo.opponent.timerVisible, false);
      },
      {
        healthyCoreSockets: true,
        holdExtras: false,
        initialMetadata: {
          hostColor: "black",
          hostRematches: { state: "open", indices: [1] },
          guestRematches: { state: "open", indices: [1] },
        },
        initialMatch: {
          matchId: liveMatchId,
          hostMatch: record("white"),
          guestMatch: record("black"),
        },
        historicalPairs: [
          {
            ...historicalPair,
            hostMatch: record("black"),
            guestMatch: record("white"),
          },
        ],
        initialWagers: {
          [inviteId]: proposals(7),
          [liveMatchId]: proposals(3),
        },
      },
    );
  },
);

test(
  "a pending rematch repairs a missing player when the guest is approved",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady, publishMatch, publishMetadata }) => {
        await withinDeadline(coreSocketsReady);
        const end = page.getByRole("button", {
          name: "End Match",
          exact: true,
        });
        await end.waitFor();
        const repair = await holdMatchRepair(page, `${inviteId}1`);
        publishMatch({
          revision: 2,
          hostMatch: null,
          guestMatch: record("black"),
        });
        publishMetadata({
          revision: 2,
          guestRematches: { state: "open", indices: [1] },
        });
        await withinDeadline(repair.requested, 4000);
        await repair.respond({ revision: 3 });
        await assertBoardAcceptsInput(page);
        assert.equal(await end.count(), 0);
      },
      {
        pendingRematch: true,
        healthyCoreSockets: true,
        initialMetadata: { hostColor: "black" },
      },
    );
  },
);

test(
  "switching to an approved rematch waits for both players before exposing play controls",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady, publishNextRematch, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        const replay = page.getByRole("button", {
          name: "Play Again",
          exact: true,
        });
        const actions = page.getByRole("button", {
          name: /^(Undo|Bot|Resign)$/,
        });
        await replay.waitFor();
        await publishNextRematch({ guestMatch: null, approved: true });
        await replay.waitFor({ state: "hidden", timeout: 3000 });
        assert.equal(await actions.count(), 0);
        publishMatch({ revision: 2, guestMatch: record("black") });
        await assertBoardAcceptsInput(page);
        assert.equal(await actions.count(), 3);
      },
      {
        healthyCoreSockets: true,
        holdMatchSnapshots: true,
        initialMetadata: { hostColor: "black" },
        initialMatch: {
          hostMatch: { ...record("black"), status: "surrendered" },
          guestMatch: record("white"),
        },
      },
    );
  },
);

test(
  "rematch approval hides End Match while the guest board is still loading",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({
        page,
        coreSocketsReady,
        publishMetadata,
        publishMatch,
        requests,
      }) => {
        await withinDeadline(coreSocketsReady);
        const games = page
          .getByRole("group", { name: "Rematch series" })
          .getByRole("button");
        const end = page.getByRole("button", { name: /^End Match$/ });
        const assertWaitingForBoard = async () => {
          assert.equal(await end.count(), 0);
          await page
            .locator('.board-rect[x="500"][y="1000"]')
            .dispatchEvent("click");
          assert.equal(await page.locator("#highlightsLayer > *").count(), 0);
        };
        await end.waitFor();
        publishMetadata({
          revision: 2,
          guestRematches: { state: "open", indices: [1] },
        });
        await games.nth(1).filter({ hasText: "00" }).waitFor();
        await assertWaitingForBoard();
        if (!process.env.MONS_LOADING_BUILD) {
          assert.equal(
            await page.evaluate(async () => {
              const { didClickEndMatchButton } =
                await import("/src/game/gameController.ts");
              return didClickEndMatchButton();
            }),
            false,
          );
        }
        const drainer = page
          .locator('#itemsLayer [data-asset-type="drainer"]')
          .first();
        await games.first().click();
        await drainer.waitFor();
        assert.equal(await end.count(), 0);
        await games.nth(1).click();
        await drainer.waitFor({ state: "hidden" });
        await assertWaitingForBoard();
        assert.equal(
          requests.some(({ path }) => path === "/rematches/end"),
          false,
        );
        publishMatch({ revision: 2, guestMatch: record("black") });
        await assertBoardAcceptsInput(page);
      },
      {
        ...rematchWithArchive,
        pendingRematch: true,
        holdMatchSnapshots: true,
        initialMetadata: { hostColor: "black" },
      },
    );
  },
);

test(
  "an incoming rematch acceptance restores the real live view from historical selection",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady, publishMatch, publishMetadata }) => {
        await withinDeadline(coreSocketsReady);
        await installGameStateProbe(page);
        await page.waitForFunction(
          () => window.gameStateProbe().context.boardViewMode === "waitingLive",
        );
        publishMatch({ revision: 2, guestMatch: record("white") });
        await page
          .getByRole("group", { name: "Rematch series" })
          .getByRole("button")
          .nth(0)
          .click();
        await page.waitForFunction(
          () =>
            window.gameStateProbe().context.boardViewMode === "historicalView",
        );
        assert.equal(
          await page.evaluate(
            () => window.gameStateProbe().context.isWaitingForRematchResponse,
          ),
          true,
        );
        assert.equal(
          await page.evaluate(() => window.gameStateProbe().selectedMatchId),
          inviteId,
        );
        publishMetadata({
          revision: 2,
          guestRematches: { state: "open", indices: [1] },
        });
        await page.waitForFunction((liveMatchId) => {
          const state = window.gameStateProbe();
          return (
            state.context.boardViewMode === "activeLive" &&
            state.activeMatchId === liveMatchId &&
            state.selectedMatchId === liveMatchId
          );
        }, `${inviteId}1`);
        assert.equal(
          await page.evaluate(
            () => window.gameStateProbe().context.isWaitingForRematchResponse,
          ),
          false,
        );
        assert.equal(
          (await page.locator("#itemsLayer .item").count()) >= 20,
          true,
        );
      },
      {
        pendingRematch: true,
        healthyCoreSockets: true,
        holdExtras: false,
        initialMatch: { hostMatch: record("black") },
        historicalPairs: [historicalPair],
      },
    );
  },
);

test(
  "a restored session hydrates from its single combined refresh request",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, requests }) => {
        await assertBoardAcceptsInput(page);
        assertBundledBootstrap(requests, "restored");
      },
      { sessionMode: "restored" },
    );
  },
);

for (const sessionBootstrapResult of ["missing", { malformed: true }]) {
  test(
    `a ${sessionBootstrapResult === "missing" ? "legacy" : "malformed"} inline response keeps the session token and performs one GET fallback`,
    { skip: benchmark, timeout: 60_000 },
    async () => {
      await fixture(
        async ({ page, requests }) => {
          await assertBoardAcceptsInput(page);
          assert.equal(
            requests.filter(({ path }) => path.startsWith("/auth/session/"))
              .length,
            1,
          );
          assert.equal(
            requests.filter(({ path }) => path.endsWith("/bootstrap")).length,
            1,
          );
        },
        { sessionBootstrapResult },
      );
    },
  );
}

test(
  "a rate-limited inline automatch bootstrap shows an error without joining or retrying",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, requests }) => {
        await page
          .getByText("Couldn't load this game. Reload to try again.", {
            exact: true,
          })
          .waitFor();
        assert.equal(await page.locator("#itemsLayer .item").count(), 0);
        assert.ok(
          requests.some(
            ({ query }) =>
              new URLSearchParams(query).get("bootstrapInviteId") ===
              "auto_loading",
          ),
        );
        assert.deepEqual(
          requests.filter(
            ({ path }) =>
              path === "/invites/join" || path.endsWith("/bootstrap"),
          ),
          [],
        );
      },
      {
        inviteId: "auto_loading",
        holdExtras: false,
        sessionBootstrapResult: {
          ok: false,
          status: 429,
          retryAfterMs: 60_000,
        },
      },
    );
  },
);

test(
  "a rate-limited fallback GET completed before board startup is not repeated",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    let reads = 0;
    await fixture(
      async ({ page, assetsGate, requests }) => {
        await page.waitForFunction(() =>
          performance
            .getEntriesByType("resource")
            .some((entry) =>
              entry.name.includes("/invites/auto_loading/bootstrap"),
            ),
        );
        assert.equal(await page.locator("#monsboard").count(), 0);
        assetsGate.resolve();
        await page
          .getByText("Couldn't load this game. Reload to try again.", {
            exact: true,
          })
          .waitFor();
        assert.equal(reads, 1);
        assert.equal(
          requests.some(({ path }) => path === "/invites/join"),
          false,
        );
      },
      {
        inviteId: "auto_loading",
        sessionBootstrapResult: "missing",
        holdAssets: true,
        holdExtras: false,
        beforeNavigate: async (page) => {
          await page.route("**/invites/auto_loading/bootstrap*", (route) => {
            reads++;
            return route.fulfill(rateLimitedBootstrap(60));
          });
        },
      },
    );
  },
);

test(
  "an inline missing invite settles the error view without retrying bootstrap",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, requests }) => {
        await page.waitForFunction(
          () =>
            performance.getEntriesByName("main-game:initial-view-ready")
              .length > 0,
        );
        assert.equal(await page.locator("#itemsLayer .item").count(), 0);
        assert.equal(
          await page.evaluate(
            () =>
              performance.getEntriesByName("main-game:interaction-ready")
                .length,
          ),
          0,
        );
        assertBundledBootstrap(requests);
      },
      { sessionBootstrapResult: { ok: false, status: 404 } },
    );
  },
);

test(
  "navigation discards a delayed inline game while preserving the completed session",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, requests, bootstrapRequested, bootstrapGate }) => {
        await withinDeadline(bootstrapRequested.promise);
        await page.waitForSelector("#monsboard");
        await navigateWithinApp(page, "/");
        const completed = page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === "/auth/session/anonymous",
        );
        bootstrapGate.resolve();
        await (await completed).finished();
        await page.waitForFunction(
          () =>
            window.loadingProbe.populated !== null &&
            performance.getEntriesByName("main-game:interaction-ready").length >
              0 &&
            performance.getEntriesByName("main-game:initial-view-ready")
              .length > 0,
        );
        assert.equal(new URL(page.url()).pathname, "/");
        assert.equal(
          requests.some(({ path }) => path.startsWith(`/invites/${inviteId}/`)),
          false,
        );
        await navigateWithinApp(page, `/${inviteId}`);
        await assertBoardAcceptsInput(page);
        assert.equal(
          requests.filter(({ path }) => path.startsWith("/auth/session/"))
            .length,
          1,
        );
        assert.equal(
          requests.filter(({ path }) => path.endsWith("/bootstrap")).length,
          1,
        );
      },
      { holdBootstrap: true },
    );
  },
);

/** @param {import("playwright").Page} page */
async function readReplacementState(page) {
  return page.evaluate(async () => {
    const { sessionAuth } = await import("/src/session/sessionAuth.ts");
    const { connection } = await import("/src/connection/connection.ts");
    const { getMainGameLoadState } =
      await import("/src/game/mainGameLoadState.ts");
    const user = sessionAuth.currentUser;
    if (!user) throw new Error("loading-probe-session-user-missing");
    const token = await user.getIdToken();
    const segment = token.split(".")[1];
    if (!segment) throw new Error("loading-probe-token-segment-missing");
    const claims = /** @type {unknown} */ (
      JSON.parse(atob(segment.replace(/-/g, "+").replace(/_/g, "/")))
    );
    if (!claims || typeof claims !== "object" || !("sid" in claims))
      throw new Error("loading-probe-token-claims-invalid");
    const probePath = "/test/fixtures/loadingGlobals.ts";
    const { loadingConnectionInternals } =
      /** @type {typeof import("./fixtures/loadingGlobals.ts")} */ (
        await import(probePath)
      );
    const context = connection.getActiveContextSnapshot();
    if (!context) throw new Error("loading-probe-context-missing");
    return {
      sessionId: user.sessionId,
      uid: user.uid,
      tokenSessionId: claims.sid,
      context,
      ...loadingConnectionInternals(connection),
      canPlay: getMainGameLoadState().canPlay,
    };
  });
}

for (const {
  name,
  sessionMode,
  initialSessionStatus,
  uiReadyBeforeReplacement = false,
} of /** @type {{name: string, sessionMode: "fresh" | "restored", initialSessionStatus: number, uiReadyBeforeReplacement?: boolean}[]} */ ([
  {
    name: "a session replaced before board assets load fetches its own game",
    sessionMode: "restored",
    initialSessionStatus: 200,
  },
  {
    name: "a fresh anonymous session replacement stays playable after the old create succeeds",
    sessionMode: "fresh",
    initialSessionStatus: 200,
  },
  {
    name: "a fresh anonymous session replacement stays playable after the old create fails",
    sessionMode: "fresh",
    initialSessionStatus: 503,
  },
  {
    name: "an initialized UI keeps an anonymous session replacement playable after the old create succeeds",
    sessionMode: "fresh",
    initialSessionStatus: 200,
    uiReadyBeforeReplacement: true,
  },
  {
    name: "an initialized UI keeps an anonymous session replacement playable after the old create fails",
    sessionMode: "fresh",
    initialSessionStatus: 503,
    uiReadyBeforeReplacement: true,
  },
])) {
  test(
    name,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      await fixture(
        async ({
          page,
          registerSession,
          requests,
          bootstrapRequested,
          bootstrapGate,
          sessionBootstrapGate,
          selectedAssetsRequested,
          assetsGate,
        }) => {
          await withinDeadline(
            Promise.all([
              bootstrapRequested.promise,
              selectedAssetsRequested.promise,
            ]),
          );
          assert.equal(await page.locator("#monsboard").count(), 0);
          if (uiReadyBeforeReplacement) {
            assetsGate.resolve();
            await page.waitForFunction(
              () =>
                performance.getEntriesByName("main-game:route-prepared")
                  .length > 0,
            );
            assert.equal(await page.locator("#monsboard").count(), 1);
            assert.equal(await page.locator("#itemsLayer .item").count(), 0);
            assert.equal(
              requests.filter(({ path }) => path.endsWith("/bootstrap")).length,
              0,
            );
          }
          const replacementId = crypto.randomUUID();
          registerSession(replacementId, hostId);
          const replacementRead = page.waitForRequest(
            (request) =>
              request.method() === "GET" &&
              new URL(request.url()).pathname ===
                `/invites/${inviteId}/bootstrap`,
          );
          await page.evaluate(
            async ({ replacementId, uid, sessionMode }) => {
              const { sessionAuth } =
                await import("/src/session/sessionAuth.ts");
              const previous = sessionAuth.currentUser;
              if (sessionMode === "fresh" && previous !== null)
                throw new Error(
                  "anonymous-user-published-before-create-response",
                );
              const probePath = "/test/fixtures/loadingGlobals.ts";
              const { loadingOriginalSessionRequest, loadingSessionStore } =
                /** @type {typeof import("./fixtures/loadingGlobals.ts")} */ (
                  await import(probePath)
                );
              const originalRequest = loadingOriginalSessionRequest(
                sessionAuth,
                sessionMode,
              );
              if (!originalRequest)
                throw new Error("original-session-request-missing");
              globalThis.oldSessionRequestSettled = false;
              const settled = () => {
                globalThis.oldSessionRequestSettled = true;
              };
              void originalRequest.then(settled, settled);
              await loadingSessionStore(sessionAuth).update((state) => ({
                ...state,
                revision: state.revision + 1,
                generation: crypto.randomUUID(),
                session: {
                  sessionId: replacementId,
                  uid,
                  refreshSecret: "c".repeat(42) + "A",
                  revokeSecret: "d".repeat(42) + "A",
                },
              }));
              await sessionAuth.reconcile();
              if (sessionAuth.currentUser === previous)
                throw new Error("session-object-was-not-replaced");
            },
            { replacementId, uid: hostId, sessionMode },
          );
          assetsGate.resolve();
          const request = await replacementRead;
          const claims = jsonRecord(
            JSON.parse(
              Buffer.from(
                present(present(request.headers().authorization).split(".")[1]),
                "base64url",
              ).toString("utf8"),
            ),
          );
          assert.equal(claims.sid, replacementId);
          assert.equal(claims.sub, hostId);
          bootstrapGate.resolve();
          await assertBoardAcceptsInput(page);
          const before = await readReplacementState(page);
          assert.equal(before.sessionId, replacementId);
          assert.equal(before.tokenSessionId, replacementId);
          assert.equal(before.uid, hostId);
          assert.equal(before.loginUid, hostId);
          assert.equal(before.actorUid, hostId);
          assert.equal(before.context.canWrite, true);
          assert.equal(before.color, "white");
          assert.equal(before.fen, fen);
          assert.equal(before.canPlay, true);
          assert.equal(
            await page.evaluate(() => globalThis.oldSessionRequestSettled),
            false,
          );
          const completed = page.waitForResponse((response) => {
            const url = new URL(response.url());
            return (
              url.pathname ===
                `/auth/session/${sessionMode === "fresh" ? "anonymous" : "refresh"}` &&
              url.searchParams.has("bootstrapInviteId")
            );
          });
          sessionBootstrapGate.resolve();
          const oldResponse = await completed;
          assert.equal(oldResponse.status(), initialSessionStatus);
          await page.waitForFunction(
            () => globalThis.oldSessionRequestSettled === true,
          );
          assert.deepEqual(await readReplacementState(page), before);
          await page.evaluate(async () => {
            const { didClickOutsideBoard } =
              await import("/src/game/gameController.ts");
            didClickOutsideBoard();
          });
          assert.equal(await page.locator("#highlightsLayer > *").count(), 0);
          await assertBoardAcceptsInput(page);
          assert.equal(
            requests.filter(({ path }) => path.endsWith("/bootstrap")).length,
            1,
          );
          assert.equal(
            requests.filter(({ path }) => path.startsWith("/auth/session/"))
              .length,
            2,
          );
        },
        {
          holdBootstrap: true,
          holdSessionBootstrap: true,
          holdAssets: true,
          sessionMode,
          initialSessionUid: sessionMode === "fresh" ? guestId : hostId,
          initialSessionStatus,
          initialSessionGame:
            sessionMode === "fresh"
              ? {
                  ...bootstrap,
                  viewer: {
                    role: "guest",
                    actorUid: guestId,
                    automatchOperationId: null,
                  },
                }
              : undefined,
        },
      );
    },
  );
}

test(
  "production loading benchmark",
  { skip: !benchmark, timeout: 180_000 },
  async (t) => {
    /** @typedef {import("./fixtures/loadingGlobals.ts").LoadingProbe & {interactionReady: number, routePrepared: number, requests: Pick<LoadingRequest, "path" | "query" | "method">[]}} BenchmarkSample */
    /** @type {Record<string, {runs: BenchmarkSample[], medianBackdropFrameMs: number | null, medianShellMs: number, medianPopulatedMs: number, medianInteractionReadyMs: number, medianFirstInputMs: number}>} */
    const scenarios = {};
    for (const sessionMode of /** @type {const} */ (["fresh", "restored"])) {
      /** @type {BenchmarkSample[]} */
      const samples = [];
      for (let index = 0; index < 5; index++) {
        await fixture(
          async ({ page, requests }) => {
            await assertBoardAcceptsInput(page);
            if (await page.locator("#board-backdrop").count()) {
              await page.waitForFunction(
                () => window.loadingProbe.backdropFrame !== null,
              );
            }
            samples.push({
              ...(await page.evaluate(() => {
                const interaction = performance.getEntriesByName(
                  "main-game:interaction-ready",
                )[0];
                const prepared = performance.getEntriesByName(
                  "main-game:route-prepared",
                )[0];
                if (!interaction || !prepared)
                  throw new Error("loading-probe-timing-missing");
                return {
                  ...window.loadingProbe,
                  interactionReady: interaction.startTime,
                  routePrepared: prepared.startTime,
                };
              })),
              requests: requests.map(({ path, query, method }) => ({
                path,
                query,
                method,
              })),
            });
            t.diagnostic(
              JSON.stringify({
                sessionMode,
                sample: index + 1,
                backdropFrame: present(samples.at(-1)).backdropFrame,
                populated: present(samples.at(-1)).populated,
                interactionReady: present(samples.at(-1)).interactionReady,
              }),
            );
          },
          { apiDelayMs: 200, holdExtras: false, sessionMode },
        );
      }
      /** @param {"backdropFrame" | "shell" | "populated" | "interactionReady" | "firstInput"} key */
      const median = (key) =>
        present(
          samples
            .map((sample) => {
              const value = sample[key];
              assert.ok(typeof value === "number");
              return value;
            })
            .sort((a, b) => a - b)[2],
        );
      scenarios[sessionMode] = {
        runs: samples,
        medianBackdropFrameMs: samples.every(
          (sample) => sample.backdropFrame === null,
        )
          ? null
          : median("backdropFrame"),
        medianShellMs: median("shell"),
        medianPopulatedMs: median("populated"),
        medianInteractionReadyMs: median("interactionReady"),
        medianFirstInputMs: median("firstInput"),
      };
    }
    const report = {
      build: process.env.MONS_LOADING_BUILD,
      backdropFrameMetric:
        "Milliseconds from navigation to the first animation-frame callback with the selected HTML board background visible at its rendered size.",
      cpuSlowdown: 4,
      apiDelayMs: 200,
      staticAssets: "gzip",
      networkThrottle: "none",
      scenarios,
    };
    if (process.env.MONS_LOADING_REPORT) {
      const output = resolve(process.env.MONS_LOADING_REPORT);
      await mkdir(resolve(output, ".."), { recursive: true });
      await writeFile(output, JSON.stringify(report, null, 2) + "\n");
    }
    t.diagnostic(JSON.stringify(report));
  },
);
