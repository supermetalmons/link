import assert from "node:assert/strict";
import test from "node:test";
import type { Locator, Page } from "playwright";
import {
  GAME_SOCKET_PROTOCOL,
  isGameSocketMessage,
} from "@mons/shared/game-socket";
import {
  isProposeRematchResponse,
  isSocketMoveReply,
  isSurrenderMatchResponse,
} from "@mons/shared/game-sessions";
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

async function reconnect(page: Page, inviteId: string) {
  await page.evaluate(() => window.disconnectGameSocket());
  await page.waitForFunction(
    () => window.gameProtocols.length > 1 && window.gameWelcome !== null,
  );
  const { protocols, welcome, revision } = await page.evaluate(() => ({
    protocols: window.gameProtocols,
    welcome: window.gameWelcome,
    revision: window.delivery.initialRevision + window.delivery.updateCount,
  }));
  assert.deepEqual(protocols, [GAME_SOCKET_PROTOCOL, GAME_SOCKET_PROTOCOL]);
  assert(
    welcome?.some((data) => {
      const frame: unknown = JSON.parse(data);
      return (
        isGameSocketMessage(frame, Buffer.byteLength(data)) &&
        frame.channel === "matches" &&
        frame.message.type === "snapshot" &&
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

async function playRematch({
  white,
  black,
  spectator,
  inviteId,
  whiteUid,
  blackUid,
}: MultiplayerRound) {
  await reconnect(white, inviteId);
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
  for (const reload of [false, true]) {
    await play();
    await waitForDrainer(destination, '[x="600"][y="100"]');
    if (reload) {
      await nextWhite.reload({ waitUntil: "domcontentloaded" });
      await waitForDrainer(destination, '[x="600"][y="100"]');
    }
    await button(nextWhite, "Undo").click();
    await waitForDrainer(start, '[x="500"][y="0"]');
  }
  await rounds(spectator).first().click();
  await resignation(spectator).waitFor();
}

async function main() {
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
      await runMultiplayer(
        browser,
        {
          site,
          api,
          expectedUpdate: worker.snapshotsOnly ? "snapshot" : "delta",
          fetcher(input, init) {
            const url = new URL(String(input));
            assert.equal(url.origin, benchmarkApi);
            return fetch(api + url.pathname + url.search, {
              ...init,
              redirect: "error",
            });
          },
          async configurePage(page) {
            page.on("pageerror", (error) => errors.push(error));
            await page.routeWebSocket(
              (url) => url.origin !== api.replace(/^http/, "ws"),
              (socket) => socket.close(),
            );
            await page.route("**/*", (route) => {
              const url = new URL(route.request().url());
              if (url.origin === api) return route.continue();
              if (url.origin !== site) return route.abort();
              return route.continue({
                url: origin + url.pathname + url.search,
              });
            });
          },
        },
        1,
        "ack",
        playRematch,
      );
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
  await test("local multiplayer verifies retry, rejection, rematch and takebacks across reload", () => {
    started = true;
    return main();
  });
  assert(started, "The local multiplayer check did not run.");
}
