import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import type { BrowserContext, Page } from "playwright";
import {
  createBrowserViteServer,
  createSharedBrowser,
  startBrowser,
} from "../browserViteServer.mjs";
import type { LoadingProbe } from "../fixtures/loadingGlobals.ts";
import { BOARD_GRID_SIZE } from "../../src/game/boardSquareTypes.ts";
import { applicationStorageKey } from "../../src/session/applicationDataStorage.ts";
import { seedSession } from "./browserSession.ts";
import { deferred } from "./gameData.ts";
import { createGameRoom, type GameRoomOptions } from "./gameRoom.ts";

export const benchmark = process.env.MONS_LOADING_BENCHMARK === "1";

export type LoadingOptions = GameRoomOptions & {
  beforeNavigate?: (page: Page) => Promise<void>;
  startFromHome?: boolean;
  sessionMode?: "fresh" | "restored";
  holdAssets?: boolean;
};

export type LoadingFixtureContext = ReturnType<
  ReturnType<typeof createGameRoom>["controls"]
> & {
  page: Page;
  context: BrowserContext;
  resources: string[];
  assetsGate: PromiseWithResolvers<void>;
  selectedAssetsRequested: PromiseWithResolvers<void>;
};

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

const sharedBrowser = createSharedBrowser(async () =>
  startBrowser(await createLoadingServer()),
);

async function openBrowser(scope: AsyncDisposableStack) {
  if (!benchmark) return sharedBrowser();
  const session = await startBrowser(await createLoadingServer());
  scope.defer(session.close);
  return session;
}

async function installLoadingProbe(context: BrowserContext) {
  await context.addInitScript(
    ({ assetKey, gridSize }) => {
      if (location.protocol === "about:") return;
      if (!Object.hasOwn(localStorage, assetKey)) {
        localStorage.setItem(assetKey, JSON.stringify("Pixel"));
      }
      const timing: LoadingProbe = {
        backdropFrame: null,
        shell: null,
        populated: null,
      };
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
}

export async function fixture(
  run: (game: LoadingFixtureContext) => Promise<void>,
  {
    beforeNavigate,
    startFromHome,
    sessionMode,
    holdAssets,
    ...options
  }: LoadingOptions = {},
) {
  await using scope = new AsyncDisposableStack();
  const { browser, origin } = await openBrowser(scope);
  const context = await browser.newContext({
    viewport: { width: 1280, height: 1000 },
  });
  scope.defer(() => context.close());
  const room = createGameRoom(options);
  scope.defer(room.dispose);
  const resources: string[] = [];
  const pageErrors: string[] = [];
  const assetsGate = deferred();
  const selectedAssetsRequested = deferred();
  if (!holdAssets) assetsGate.resolve();
  let closed = false;
  scope.defer(() => {
    closed = true;
    assetsGate.resolve();
  });
  await room.installSockets(context);
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    resources.push(url.pathname);
    if (url.origin === "https://api.mons.link")
      return room.handleApi(route, origin);
    if (url.origin !== origin) return route.abort();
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
  });
  await installLoadingProbe(context);
  context.setDefaultTimeout(process.env.MONS_LOADING_BUILD ? 10_000 : 30_000);
  context.on("page", (tab) => {
    tab.on("pageerror", (error) => pageErrors.push(error.message));
  });
  const page = await context.newPage();
  const controls = room.controls(page);
  if (sessionMode === "restored") {
    const sessionId = crypto.randomUUID();
    controls.sessions.add(sessionId);
    await page.goto(`${origin}/__loading-seed`);
    await seedSession(page, sessionId, room.initialSessionUid);
    controls.requests.length = 0;
    resources.length = 0;
  }
  if (benchmark) {
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  }
  await beforeNavigate?.(page);
  await page.goto(`${origin}/${startFromHome ? "" : room.inviteId}`, {
    waitUntil: "commit",
  });
  try {
    await run({
      page,
      context,
      ...controls,
      resources,
      assetsGate,
      selectedAssetsRequested,
    });
  } catch (cause) {
    const state = await page
      .evaluate(() => window.gameStateProbe?.())
      .catch(() => undefined);
    const { sockets, requests } = controls;
    throw new Error(JSON.stringify({ state, sockets, requests }), { cause });
  }
  assert.deepEqual(pageErrors, []);
}
