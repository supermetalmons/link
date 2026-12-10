import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { cloudflare } from "@cloudflare/vite-plugin";
import { createServer, loadConfigFromFile, type ViteDevServer } from "vite";

test(
  "the API development server loads and refreshes generated CommonJS runtime modules",
  { timeout: 120_000 },
  async (t) => {
    const root = resolve(import.meta.dirname, "../cloud/workers/api");
    const cacheDir = await mkdtemp(join(tmpdir(), "mons-api-development-"));
    let server: ViteDevServer | undefined;
    async function closeServer() {
      if (server?.httpServer && "closeAllConnections" in server.httpServer)
        server.httpServer.closeAllConnections();
      await server?.close();
      server = undefined;
    }
    t.after(async () => {
      await closeServer();
      await rm(cacheDir, { recursive: true, force: true });
    });
    const runtimeModule = resolve(
      root,
      "../../runtime/shared/data-contract.js",
    );
    let releasePath = "/review-before";
    async function startServer() {
      const loaded = await loadConfigFromFile(
        { command: "serve", mode: "development" },
        resolve(root, "vite.config.ts"),
      );
      assert.ok(loaded);
      const [cloudflarePlugins, ...plugins] = loaded.config.plugins ?? [];
      assert.ok(Array.isArray(cloudflarePlugins));
      const ssr = loaded.config.environments?.ssr;
      server = await createServer({
        ...loaded.config,
        configFile: false,
        envDir: false,
        cacheDir,
        logLevel: "silent",
        plugins: [
          cloudflare({
            persistState: false,
            remoteBindings: false,
            inspectorPort: false,
          }),
          ...plugins,
        ],
        environments: {
          ...loaded.config.environments,
          ssr: {
            ...ssr,
            optimizeDeps: {
              ...ssr?.optimizeDeps,
              rolldownOptions: {
                plugins: [
                  {
                    name: "runtime-reload-fixture",
                    async load(id) {
                      if (id !== runtimeModule) return;
                      return `${await readFile(runtimeModule, "utf8")}\nexports.APPLICATION_RELEASE_PATH = ${JSON.stringify(releasePath)};`;
                    },
                  },
                ],
              },
            },
          },
        },
        server: { host: "127.0.0.1", port: 0 },
      });
      await server.listen();
      return server;
    }
    async function assertRoute(path: string, status: number) {
      assert.ok(server);
      const origin = server.resolvedUrls?.local[0];
      assert.ok(origin);
      const response = await fetch(new URL(path, origin), { signal: t.signal });
      assert.equal(response.status, status);
      await response.arrayBuffer();
    }
    const running = await startServer();
    const origin = running.resolvedUrls?.local[0];
    assert.ok(origin);
    const preflight = await fetch(new URL("/nfts", origin), {
      method: "OPTIONS",
      signal: t.signal,
    });
    assert.equal(preflight.status, 204);
    const missing = await fetch(new URL("/not-found", origin), {
      signal: t.signal,
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get("Access-Control-Allow-Origin"), "*");
    assert.deepEqual(await missing.json(), { ok: false, error: "not-found" });
    await assertRoute(releasePath, 503);

    const restarted = Promise.withResolvers<void>();
    const restart = running.restart.bind(running);
    t.mock.method(running, "restart", async (forceOptimize?: boolean) => {
      await restart(forceOptimize);
      restarted.resolve();
    });
    releasePath = "/review-after";
    running.watcher.emit("change", runtimeModule);
    await restarted.promise;
    await assertRoute("/review-before", 404);
    await assertRoute(releasePath, 503);

    await closeServer();
    releasePath = "/review-new-session";
    await startServer();
    await assertRoute("/review-after", 404);
    await assertRoute(releasePath, 503);
  },
);
