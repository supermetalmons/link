import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { cloudflare } from "@cloudflare/vite-plugin";
import {
  createServer,
  loadConfigFromFile,
  normalizePath,
  type ViteDevServer,
} from "vite";

test(
  "the API development server loads and refreshes authored TypeScript runtime modules",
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
    const runtimeSource = normalizePath(resolve(root, "../../runtime/src"));
    const runtimeModule = `${normalizePath(resolve(root, "../../shared/src"))}/data-contract.ts`;
    const workerEntry = normalizePath(resolve(root, "src/index.ts"));
    let releasePath = "/review-before";
    async function startServer() {
      const sources = new Set<string>();
      const loaded = await loadConfigFromFile(
        { command: "serve", mode: "development" },
        resolve(root, "vite.config.ts"),
      );
      assert.ok(loaded);
      const [cloudflarePlugins, ...plugins] = loaded.config.plugins ?? [];
      assert.ok(Array.isArray(cloudflarePlugins));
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
          {
            name: "runtime-reload-fixture",
            enforce: "pre",
            transform(code, id) {
              if (id === runtimeModule || id.startsWith(`${runtimeSource}/`))
                sources.add(id);
              if (id === workerEntry)
                return `${code}
                  import { loadSolanaDependencies } from "@mons/runtime/eventPrizes/solana";
                  loadSolanaDependencies("core");
                  loadSolanaDependencies("compressed");`;
              if (id !== runtimeModule) return;
              return code.replace('"/release"', JSON.stringify(releasePath));
            },
          },
        ],
        server: { host: "127.0.0.1", port: 0 },
      });
      await server.listen();
      assert.ok(sources.has(runtimeModule));
      assert.ok(sources.has(`${runtimeSource}/eventPrizes/solana.ts`));
      return server;
    }
    async function assertRoute(path: string, status: number) {
      assert.ok(server);
      const origin = server.resolvedUrls?.local[0];
      assert.ok(origin);
      const response = await fetch(new URL(path, origin), { signal: t.signal });
      await response.arrayBuffer();
      assert.equal(response.status, status);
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

    releasePath = "/review-after";
    running.watcher.emit("change", runtimeModule);
    await t.waitFor(() => assertRoute("/review-before", 404), {
      timeout: 10000,
    });
    await assertRoute(releasePath, 503);

    await closeServer();
    releasePath = "/review-new-session";
    await startServer();
    await assertRoute("/review-after", 404);
    await assertRoute(releasePath, 503);
  },
);
