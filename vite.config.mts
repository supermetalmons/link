import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin } from "vite";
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
    },
  };
});
