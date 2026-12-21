import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, normalizePath, type Plugin } from "vite";
import checker from "vite-plugin-checker";
import { boardShellHtml } from "./scripts/board-shell-html";
import { eventSocialMetadata } from "./scripts/event-social-metadata";

const defaultAppTitle = "mons.link • Play Mons";

const sharedPackageDirectory = resolve(
  import.meta.dirname,
  "cloud/runtime/shared",
);
const sharedPackageManifest = JSON.parse(
  readFileSync(resolve(sharedPackageDirectory, "package.json"), "utf8"),
) as {
  name: string;
  exports: Record<string, unknown>;
};
const sharedPackageImports = Object.keys(sharedPackageManifest.exports).map(
  (subpath) => `${sharedPackageManifest.name}${subpath.slice(1)}`,
);

const bootstrapModules = new Set(
  [
    "session/pendingLogoutWipeBootstrap.ts",
    "session/logoutOrchestrator.ts",
    "services/initialRequests.ts",
  ].map((file) => normalizePath(resolve(import.meta.dirname, "src", file))),
);

const preloadBootstrap = (): Plugin => ({
  name: "preload-bootstrap",
  apply: "build",
  transformIndexHtml(_html, { bundle, chunk }) {
    if (!bundle || !chunk) return;
    const visited = new Set<string>();
    const visit = (file: string) => {
      const entry = bundle[file];
      if (entry?.type !== "chunk" || visited.has(file)) return;
      visited.add(file);
      entry.imports.forEach(visit);
    };
    visit(chunk.fileName);
    const alreadyLoaded = new Set(visited);
    for (const file of chunk.dynamicImports) {
      const entry = bundle[file];
      if (
        entry?.type === "chunk" &&
        entry.facadeModuleId &&
        bootstrapModules.has(normalizePath(entry.facadeModuleId))
      ) {
        visit(file);
      }
    }
    const reactChunk = Object.values(bundle).find(
      (entry) => entry.type === "chunk" && entry.name === "react",
    );
    if (reactChunk) visit(reactChunk.fileName);
    return [...visited]
      .filter((file) => !alreadyLoaded.has(file))
      .map((file) => ({
        tag: "link",
        attrs: {
          rel: "modulepreload",
          crossorigin: true,
          href: `/${file}`,
          ...(file === reactChunk?.fileName && { fetchpriority: "low" }),
        },
        injectTo: "head",
      }));
  },
});

const restartOnSharedPackageChange = (): Plugin => ({
  name: "restart-on-shared-package-change",
  configureServer(server) {
    server.watcher.add(sharedPackageDirectory);
  },
  async hotUpdate({ file, server }) {
    const sharedRelativePath = relative(sharedPackageDirectory, file);
    if (
      sharedRelativePath === ".." ||
      sharedRelativePath.startsWith(`..${sep}`) ||
      isAbsolute(sharedRelativePath)
    ) {
      return;
    }
    await server.restart(true);
  },
});

export default defineConfig(({ command, mode, isPreview }) => {
  const releaseBuild = process.env.MONS_RELEASE_BUILD === "1";
  const environment = releaseBuild
    ? {}
    : loadEnv(mode, import.meta.dirname, "VITE_");
  const appTitle = environment.VITE_APP_TITLE?.trim() || defaultAppTitle;

  return {
    ...(releaseBuild ? { envDir: false } : {}),
    define: {
      "import.meta.env.VITE_APP_TITLE": JSON.stringify(appTitle),
    },
    plugins: [
      (command === "build" || isPreview) && cloudflare(),
      react(),
      checker({
        typescript: true,
        eslint: {
          lintCommand: 'eslint "src/**/*.{ts,tsx}"',
          watchPath: "src",
        },
        enableBuild: false,
      }),
      restartOnSharedPackageChange(),
      boardShellHtml(),
      preloadBootstrap(),
      eventSocialMetadata(),
    ],
    optimizeDeps: {
      include: sharedPackageImports,
    },
    server: {
      port: 3000,
    },
    preview: {
      port: 3000,
    },
    build: {
      outDir: "build",
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              {
                name: "react",
                test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/,
              },
              {
                name: "applicationData",
                test: /[\\/]session[\\/]applicationData(Lifecycle|Storage)\.ts$|vite\/preload-helper/,
              },
              {
                name: "sessionAuth",
                test: /[\\/]session[\\/]logoutOrchestrator\.ts$/,
              },
              {
                name: "startup",
                test: /[\\/]services[\\/]initialRequests\.ts$/,
              },
              {
                name: "rules",
                test: /[\\/]node_modules[\\/]mons-rules[\\/]/,
              },
              {
                name: "connection",
                test: /[\\/]connection[\\/]connection\.ts$/,
              },
              { name: "board", test: /[\\/]src[\\/]index\.tsx$/ },
            ],
          },
        },
      },
    },
  };
});
