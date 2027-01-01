import { once } from "node:events";
import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import { after, getTestContext } from "node:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, loadConfigFromFile, mergeConfig } from "vite";

const require = createRequire(import.meta.url);
/** @type {typeof import("playwright")} */
const { chromium, devices } = require(
  process.env.MONS_PLAYWRIGHT_PATH || "playwright",
);
export { devices };

const cacheDir = fileURLToPath(
  new URL(
    `../node_modules/.vite-browser-tests/${process.pid}`,
    import.meta.url,
  ),
);
const suiteCleanup = new AsyncDisposableStack();
/** @type {Set<Promise<unknown>>} */
const pendingLaunches = new Set();
suiteCleanup.defer(async () => {
  await Promise.allSettled(pendingLaunches);
});
after(() => suiteCleanup.disposeAsync());
// Vite can finish writing optimized dependencies after server.close() resolves.
process.once("exit", () => rmSync(cacheDir, { recursive: true, force: true }));

/** @template T @param {Promise<T>} pending */
async function trackLaunch(pending) {
  pendingLaunches.add(pending);
  try {
    return await pending;
  } finally {
    pendingLaunches.delete(pending);
  }
}

/** @param {import("vite").InlineConfig} [overrides] */
export async function createBrowserViteServer(overrides = {}) {
  /** @type {import("vite").InlineConfig} */
  const options = {
    root: fileURLToPath(new URL("../", import.meta.url)),
    cacheDir,
    logLevel: "error",
    server: {
      host: "127.0.0.1",
      port: 0,
      open: false,
      hmr: false,
      watch: null,
    },
    ...overrides,
  };
  if (options.configFile === false) return createServer(options);
  const loaded = await loadConfigFromFile(
    { command: "serve", mode: "development" },
    undefined,
    options.root,
    "error",
  );
  if (!loaded) throw new Error("browser-test-vite-config-missing");
  /** @type {import("vite").InlineConfig} */
  const config = mergeConfig(loaded.config, options);
  if (!config.plugins) throw new Error("browser-test-vite-plugins-missing");
  return createServer({
    ...config,
    configFile: false,
    plugins: config.plugins.filter(
      (plugin) =>
        !(
          plugin &&
          typeof plugin === "object" &&
          "name" in plugin &&
          plugin.name === "vite-plugin-checker"
        ),
    ),
  });
}

/**
 * @typedef {import("vite").ViteDevServer | import("node:http").Server} TestServer
 * @param {TestServer} server
 * @param {import("playwright").LaunchOptions} [options]
 */
export async function startBrowser(server, options = {}) {
  await using setup = new AsyncDisposableStack();
  if ("httpServer" in server) {
    setup.defer(() => server.close());
    await server.listen();
  } else {
    setup.use(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  }
  const address = (
    "httpServer" in server ? server.httpServer : server
  )?.address();
  if (!address || typeof address === "string")
    throw new Error("browser-test-server-address-missing");
  const origin = `http://127.0.0.1:${address.port}`;
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.MONS_BROWSER_EXECUTABLE
      ? { executablePath: process.env.MONS_BROWSER_EXECUTABLE }
      : {}),
    ...options,
  });
  setup.defer(() => browser.close());
  const resources = setup.move();
  return { browser, origin, close: () => resources.disposeAsync() };
}

/** @param {() => Promise<void>} close @returns {Promise<never>} */
async function rejectLateLaunch(close) {
  await close();
  throw new Error("browser-suite-closed");
}

let nextServerId = 0;

/**
 * @param {import("vite").InlineConfig} [config]
 * @param {import("playwright").LaunchOptions} [launchOptions]
 */
export function createSharedViteBrowser(config = {}, launchOptions = {}) {
  return createSharedBrowser(async () => {
    const server = await createBrowserViteServer({
      cacheDir: join(cacheDir, String(++nextServerId)),
      ...config,
    });
    return startBrowser(server, launchOptions);
  });
}

/**
 * @param {import("playwright").Browser} browser
 * @param {import("playwright").BrowserContextOptions} [options]
 */
export async function openTestContext(browser, options) {
  const t = getTestContext();
  if (!t || !("after" in t)) throw new Error("browser-context-outside-test");
  t.signal.throwIfAborted();
  const context = await browser.newContext(options);
  if (t.signal.aborted) {
    await context.close();
    t.signal.throwIfAborted();
  }
  // A test timeout can run teardown while the fixture callback is still pending.
  t.after(() => context.close());
  return context;
}

/**
 * @template {Awaited<ReturnType<typeof startBrowser>>} Session
 * @param {() => Promise<Session>} launch
 */
export function createSharedBrowser(launch) {
  /** @type {Promise<Session> | undefined} */
  let shared;
  let cleanup = Promise.resolve();

  async function open() {
    await cleanup;
    if (suiteCleanup.disposed) throw new Error("browser-suite-closed");
    const session = await launch();
    const { browser, close } = session;
    if (suiteCleanup.disposed) return rejectLateLaunch(close);
    if (!browser.isConnected()) {
      await close();
      throw new Error("browser-disconnected-during-launch");
    }
    /** @type {Promise<void> | undefined} */
    let closing;
    function disconnected() {
      shared = undefined;
      closing = close();
      cleanup = closing.catch(() => {});
    }
    browser.once("disconnected", disconnected);
    suiteCleanup.defer(() => {
      browser.off("disconnected", disconnected);
      return closing ?? close();
    });
    return session;
  }

  // On Node 24, awaiting the cached promise directly restores the first test's context.
  return async () => {
    shared ??= trackLaunch(open()).catch((error) => {
      shared = undefined;
      throw error;
    });
    return shared;
  };
}

/**
 * @param {TestServer} server
 * @param {(fixture: Awaited<ReturnType<typeof startBrowser>>) => Promise<void>} run
 * @param {import("playwright").LaunchOptions} [options]
 */
export async function withBrowser(server, run, options) {
  const fixture = await startBrowser(server, options);
  try {
    await run(fixture);
  } finally {
    await fixture.close();
  }
}
