import assert from "node:assert/strict";
import test from "node:test";
import type { Locator, Page, WebSocket as GameSocket } from "playwright";
import {
  ORDERED_GAME_SOCKET_PROTOCOL,
  GAME_SOCKET_PROTOCOL,
  isGameSocketMessage,
} from "@mons/shared/game-socket";
import {
  MATCH_SNAPSHOT_PATH,
  isProposeRematchResponse,
  isSocketMoveReply,
  isSurrenderMatchResponse,
} from "@mons/shared/game-sessions";
import {
  applyMatchSyncDelta,
  isReadMatchSyncResponse,
  materializeMatch,
  type MatchSyncDelta,
  type MatchSyncSnapshot,
} from "@mons/shared/match-sync";
import {
  ROUND_SYNC_HEADER,
  ROUND_SYNC_ACCEPT,
  GAME_PROTOCOL_ACCEPT,
} from "@mons/shared/data-contract";
import { isSessionBootstrap } from "@mons/shared/session-bootstrap";
import { requireUnfilteredTests } from "../test/support/requireUnfilteredTests.ts";
import { withinDeadline } from "../test/support/gameData.ts";
import {
  runMultiplayer,
  type MultiplayerRound,
} from "./benchmark-multiplayer.ts";
import { benchmarkApi } from "./cloudflare/benchmarkSeries.ts";
import { openLocalMultiplayerWorker } from "./localMultiplayerWorker.ts";

const site = "http://127.0.0.1:3000";
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const rounds = (page: Page) =>
  page.getByRole("group", { name: "Rematch series" }).getByRole("button");
const resignation = (page: Page) =>
  page.locator('#playerInfoLayer image[href$="/resign_1.webp"]');

async function submit(action: Locator, path: string): Promise<unknown> {
  const [response] = await Promise.all([
    action
      .page()
      .waitForResponse(
        (r) =>
          r.request().method() === "POST" && new URL(r.url()).pathname === path,
      ),
    action.click(),
  ]);
  assert.equal(response.status(), 200, path);
  return response.json();
}

async function reconnect(page: Page, inviteId: string, ordered: boolean) {
  await page.evaluate(() => window.disconnectGameSocket());
  await page.waitForFunction(
    () => window.gameProtocols.length > 1 && window.gameWelcome !== null,
  );
  const { protocols, welcome, revision } = await page.evaluate(() => ({
    protocols: window.gameProtocols,
    welcome: window.gameWelcome,
    revision: window.delivery.initialRevision + window.delivery.updateCount,
  }));
  const protocol = ordered
    ? ORDERED_GAME_SOCKET_PROTOCOL
    : GAME_SOCKET_PROTOCOL;
  assert.deepEqual(protocols, [protocol, protocol]);
  assert(
    welcome?.some((data) => {
      const frame: unknown = JSON.parse(data);
      return (
        isGameSocketMessage(frame, Buffer.byteLength(data)) &&
        frame.channel === "matches" &&
        frame.message.type === "snapshot" &&
        frame.message.schemaVersion === (ordered ? 3 : 1) &&
        frame.message.snapshot.matchId === inviteId &&
        frame.message.snapshot.revision === revision
      );
    }),
    "Reconnected player did not recover the committed revision",
  );
}

async function holdIncorrectPosition(page: Page, initialFen: string) {
  return page.evaluateHandle((fen) => {
    const send = WebSocket.prototype.send;
    const held = Promise.withResolvers<() => Promise<unknown>>();
    WebSocket.prototype.send = function (data) {
      if (typeof data !== "string" || !data.startsWith("{"))
        return send.call(this, data);
      const frame = JSON.parse(data);
      if (frame.type !== "move") return send.call(this, data);
      WebSocket.prototype.send = send;
      frame.command.actions[0][1] = fen;
      held.resolve(
        () =>
          new Promise((resolve) => {
            const receive = (event: MessageEvent) => {
              if (typeof event.data !== "string" || !event.data.startsWith("{"))
                return;
              const reply = JSON.parse(event.data);
              if (reply.type !== "move-result" || reply.id !== frame.id) return;
              this.removeEventListener("message", receive);
              resolve(reply);
            };
            this.addEventListener("message", receive);
            send.call(this, JSON.stringify(frame));
          }),
      );
    };
    return async () => (await held.promise)();
  }, initialFen);
}

async function readUpdate(socket: GameSocket, ordered: boolean) {
  let update: MatchSyncDelta | MatchSyncSnapshot | undefined;
  await socket.waitForEvent("framereceived", ({ payload }) => {
    if (typeof payload !== "string" || !payload.startsWith("{")) return false;
    const frame: unknown = JSON.parse(payload);
    if (
      !isGameSocketMessage(frame, Buffer.byteLength(payload)) ||
      frame.channel !== "matches" ||
      frame.message.type === "revision"
    )
      return false;
    assert.equal(
      frame.message.schemaVersion,
      ordered ? 3 : frame.message.type === "snapshot" ? 1 : 2,
      "Unexpected rematch update version",
    );
    update =
      frame.message.type === "snapshot"
        ? materializeMatch(frame.message.snapshot)
        : frame.message;
    return true;
  });
  assert(update);
  return update;
}

function applyUpdate(
  previous: MatchSyncSnapshot,
  update: MatchSyncDelta | MatchSyncSnapshot,
) {
  assert.equal(update.revision, previous.revision + 1);
  const snapshot =
    "hostMatch" in update ? update : applyMatchSyncDelta(previous, update);
  assert(
    snapshot?.hostMatch && snapshot.guestMatch,
    "Incomplete rematch update",
  );
  assert.equal(snapshot.matchId, previous.matchId);
  return snapshot;
}

async function playRematch(
  { white, black, spectator, inviteId, whiteUid, blackUid }: MultiplayerRound,
  configurePage: (page: Page) => Promise<void>,
  ordered: boolean,
) {
  const nextUpdate = (socket: GameSocket) => readUpdate(socket, ordered);
  await reconnect(white, inviteId, ordered);
  await button(white, "Resign").click();
  const result = await submit(
    white.getByText("Resign", { exact: true }),
    "/matches/surrender",
  );
  assert(isSurrenderMatchResponse(result));
  assert.equal(result.inviteId, inviteId);
  assert.equal(result.matchId, inviteId);
  assert.equal(result.actorUid, whiteUid);
  const pages = [white, black, spectator];
  await Promise.all(pages.map((page) => resignation(page).waitFor()));
  const propose = async (page: Page, uid: string) => {
    const receipt = await submit(
      button(page, "Play Again"),
      "/rematches/propose",
    );
    assert(isProposeRematchResponse(receipt));
    assert.equal(receipt.inviteId, inviteId);
    assert.equal(receipt.actorUid, uid);
    assert.equal(receipt.matchId, inviteId + "1");
    assert.deepEqual(receipt.rematches, { state: "open", indices: [1] });
    return receipt.match;
  };
  const matchId = inviteId + "1";
  const matchPath = `/invites/${inviteId}/matches/${matchId}`;
  const isRematch = (socket: GameSocket) =>
    new URL(socket.url()).pathname === `${matchPath}/live`;
  const sockets = new Map<Page, GameSocket>();
  for (const page of [white, black])
    page.on("websocket", (socket) => {
      if (isRematch(socket)) sockets.set(page, socket);
    });
  const first = await propose(white, whiteUid);
  const second = await propose(black, blackUid);
  assert.equal(first.fen, second.fen);
  assert.equal(first.gameVariant, second.gameVariant);
  assert.notEqual(first.color, second.color);

  await Promise.all(
    pages.map(async (page) => {
      await rounds(page).nth(1).filter({ hasText: "00" }).waitFor();
      assert.equal(await rounds(page).count(), 2);
      await button(page, page === spectator ? "Watching" : "Resign").waitFor();
      await resignation(page).waitFor({ state: "detached" });
    }),
  );
  assert(await button(spectator, "Watching").isDisabled());
  assert.equal(await button(spectator, "Resign").count(), 0);

  const [nextWhite, nextBlack] =
    first.color === "white" ? [white, black] : [black, white];
  const drainer = '#itemsLayer [data-asset-type="drainer"]';
  const waitForDrainer = (square: string, flippedSquare: string) =>
    Promise.all([
      nextWhite.locator(drainer + square).waitFor(),
      nextBlack.locator(drainer + flippedSquare).waitFor(),
      spectator.locator(drainer + square).waitFor(),
    ]);
  const start = '[x="500"][y="1000"]';
  const destination = '[x="400"][y="900"]';
  const play = async () => {
    await nextWhite.locator(".board-rect" + start).click();
    await nextWhite.locator(".board-rect" + destination).click();
  };
  await waitForDrainer(start, '[x="500"][y="0"]');
  const release = await holdIncorrectPosition(nextWhite, first.fen);
  await play();
  await nextWhite.locator(drainer + destination).waitFor();
  assert.equal(await spectator.locator(drainer + start).count(), 1);
  const reply = await withinDeadline(
    release.evaluate((send) => send()),
    5000,
  );
  await release.dispose();
  assert(isSocketMoveReply(reply) && !reply.result.ok);
  assert.equal(reply.result.message, "match-move-illegal");
  await waitForDrainer(start, '[x="500"][y="0"]');
  const receiver =
    sockets.get(nextBlack) ?? assert.fail("Missing rematch socket");
  const receiverContext = nextBlack.context();
  let snapshotRequests = 0;
  receiverContext.on("request", (request) => {
    const { pathname, searchParams } = new URL(request.url());
    if (
      pathname === `${matchPath}/snapshot` ||
      (pathname === MATCH_SNAPSHOT_PATH &&
        searchParams.get("matchId") === matchId)
    )
      snapshotRequests++;
  });
  const openTab = async () => {
    const tab = await receiverContext.newPage();
    tab.setDefaultTimeout(15_000);
    await configurePage(tab);
    const [welcome, refresh] = await Promise.all([
      tab.waitForEvent("websocket", isRematch).then(async (socket) => ({
        socket,
        snapshot: await nextUpdate(socket),
      })),
      tab.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === "/auth/session/refresh",
      ),
      tab.goto(nextBlack.url(), { waitUntil: "domcontentloaded" }),
    ]);
    const session: unknown = await refresh.json();
    assert(session && typeof session === "object" && "uid" in session);
    assert.equal(session.uid, nextBlack === white ? whiteUid : blackUid);
    assert(
      "gameBootstrap" in session && isSessionBootstrap(session.gameBootstrap),
    );
    const { result } = session.gameBootstrap;
    assert(result.ok, "Missing inline game bootstrap");
    assert.equal("schemaVersion" in result.match, ordered);
    const { socket, snapshot } = welcome;
    assert(
      "hostMatch" in snapshot && snapshot.hostMatch && snapshot.guestMatch,
    );
    assert.deepEqual(materializeMatch(result.match), snapshot);
    assert.equal(snapshot.inviteId, inviteId);
    assert.equal(snapshot.matchId, matchId);
    await button(tab, "Resign").waitFor();
    await tab.locator(drainer + '[x="500"][y="0"]').waitFor();
    return { tab, socket, snapshot };
  };
  let afterUndo: MatchSyncSnapshot | undefined;
  for (const reload of [false, true]) {
    const sibling = await openTab();
    if (afterUndo) assert.deepEqual(sibling.snapshot, afterUndo);
    const [update, other] = await Promise.all([
      nextUpdate(receiver),
      nextUpdate(sibling.socket),
      play(),
    ]);
    assert.deepEqual(other, update);
    const afterMove = applyUpdate(sibling.snapshot, update);
    await waitForDrainer(destination, '[x="600"][y="100"]');
    await sibling.tab.locator(drainer + '[x="600"][y="100"]').waitFor();
    assert.equal(snapshotRequests, 0, "Rematch move triggered HTTP repair");
    await sibling.tab.close();
    if (reload) {
      await nextWhite.reload({ waitUntil: "domcontentloaded" });
      await waitForDrainer(destination, '[x="600"][y="100"]');
    }
    const [undo] = await Promise.all([
      nextUpdate(receiver),
      button(nextWhite, "Undo").click(),
    ]);
    afterUndo = applyUpdate(afterMove, undo);
    await waitForDrainer(start, '[x="500"][y="0"]');
    assert.equal(snapshotRequests, 0, "Rematch Undo triggered HTTP repair");
  }
  await rounds(spectator).first().click();
  await resignation(spectator).waitFor();
}

async function main(ordered: boolean, fault: "ack" | "update") {
  const { createBrowserViteServer, withBrowser } =
    await import("../test/browserViteServer.mjs");
  await using worker = await openLocalMultiplayerWorker();
  const api = worker.origin;
  assert.match(api, /^http:\/\/127\.0\.0\.1:\d+$/);
  const server = await createBrowserViteServer({
    envDir: false,
    plugins: [
      {
        name: "local-multiplayer-api",
        transform(code, id) {
          if (
            id.endsWith("/applicationTransport.ts") ||
            id.endsWith("/applicationDataLifecycle.ts")
          )
            return code.replaceAll(benchmarkApi, api);
        },
      },
    ],
  });
  await withBrowser(
    server,
    async ({ browser, origin }) => {
      const errors: Error[] = [];
      const bootstrapHeaders: string[] = [];
      const repairHeaders: string[] = [];
      const repairs: unknown[] = [];
      const configurePage = async (page: Page) => {
        page.on("pageerror", (error) => errors.push(error));
        await page.routeWebSocket(
          (url) => url.origin !== api.replace(/^http/, "ws"),
          (socket) => socket.close(),
        );
        await page.route("**/*", async (route) => {
          const url = new URL(route.request().url());
          if (url.origin === api) {
            if (!ordered && url.pathname === "/release") {
              const response = await route.fetch({ maxRedirects: 0 });
              const headers = response.headers();
              delete headers[ROUND_SYNC_HEADER.toLowerCase()];
              return route.fulfill({ response, headers });
            }
            if (route.request().method() !== "OPTIONS") {
              const accept = route.request().headers().accept ?? "";
              if (
                url.searchParams.has("bootstrapInviteId") ||
                url.pathname.endsWith("/bootstrap")
              )
                bootstrapHeaders.push(accept);
              if (
                url.pathname.startsWith("/invites/") &&
                url.pathname.endsWith("/snapshot")
              ) {
                repairHeaders.push(accept);
                if (fault === "update") {
                  const response = await route.fetch({ maxRedirects: 0 });
                  repairs.push(await response.json());
                  return route.fulfill({ response });
                }
              }
            }
            return route.continue();
          }
          if (url.origin !== site) return route.abort();
          return route.continue({
            url: origin + url.pathname + url.search,
          });
        });
      };
      await runMultiplayer(
        browser,
        {
          site,
          api,
          protocol: ordered
            ? ORDERED_GAME_SOCKET_PROTOCOL
            : GAME_SOCKET_PROTOCOL,
          expectedUpdate: worker.snapshotsOnly ? "snapshot" : "delta",
          fetcher(input, init) {
            const url = new URL(String(input));
            assert.equal(url.origin, benchmarkApi);
            return fetch(api + url.pathname + url.search, {
              ...init,
              redirect: "error",
            });
          },
          configurePage,
        },
        1,
        fault,
        fault === "ack"
          ? (round) => playRematch(round, configurePage, ordered)
          : undefined,
      );
      const expected = ordered ? ROUND_SYNC_ACCEPT : GAME_PROTOCOL_ACCEPT;
      assert.ok(
        bootstrapHeaders.length >= 3 &&
          bootstrapHeaders.every((value) => value === expected),
        "Unexpected bootstrap negotiation",
      );
      if (fault === "update") {
        assert.deepEqual(repairHeaders, [expected]);
        const [repair] = repairs;
        assert(isReadMatchSyncResponse(repair));
        const round = materializeMatch(repair.snapshot);
        assert.equal(round.ordered?.count, 1);
        assert.equal(round.ordered.result, null);
      }
      assert.deepEqual(errors, []);
    },
    {
      args: [
        "--no-proxy-server",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      ],
    },
  );
}

if (import.meta.main) {
  requireUnfilteredTests("The local multiplayer check");
  let started = false;
  await test("local multiplayer verifies retry, rejection, rematch and takebacks across tabs and reload", () => {
    started = true;
    return main(true, "ack");
  });
  assert(started, "The local multiplayer check did not run.");
  await test("legacy clients recover the same moves and rematch without the release capability", () =>
    main(false, "ack"));
  await test("an ordered spectator repairs a missing update from the heartbeat over HTTP", () =>
    main(true, "update"));
}
