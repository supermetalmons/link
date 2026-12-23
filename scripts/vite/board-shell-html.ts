import { fileURLToPath } from "node:url";
import { normalizePath, runnerImport, type Plugin } from "vite";
import { runtimeSource } from "./runtime-source.ts";

const renderer = fileURLToPath(
  new URL("../board-shell-renderer.ts", import.meta.url),
);

async function renderShell() {
  const { module: shell, dependencies } = await runnerImport<
    typeof import("../board-shell-renderer.ts")
  >(renderer, {
    plugins: [runtimeSource()],
    resolve: { noExternal: ["@mons/shared"] },
  });
  return {
    head: shell.renderBoardShellHead(),
    body: shell.renderBoardShell(),
    dependencies: [renderer, shell.stylesheetPath, ...dependencies],
  };
}

export function boardShellHtml(): Plugin {
  let snapshot: ReturnType<typeof renderShell> | undefined;
  const devInputs = new Set<string>();

  return {
    name: "board-shell-html",
    async buildStart() {
      snapshot = undefined;
      if (this.environment.config.command !== "build") return;
      snapshot = renderShell();
      for (const file of (await snapshot).dependencies) this.addWatchFile(file);
    },
    hotUpdate({ file }) {
      if (this.environment.name === "client" && devInputs.has(file)) {
        snapshot = undefined;
        this.environment.hot.send({ type: "full-reload" });
        return [];
      }
    },
    transformIndexHtml: {
      order: "pre",
      async handler(html, { server }) {
        const mount = '<div id="application"></div>';
        if (!html.includes(mount)) return html;
        const pending = (snapshot ??= renderShell());
        try {
          const { head, body, dependencies } = await pending;
          if (server) {
            for (const file of dependencies) devInputs.add(normalizePath(file));
            server.watcher.add(dependencies);
          }
          return html
            .replace("</head>", () => `${head}\n</head>`)
            .replace(mount, () => body);
        } catch (error) {
          if (snapshot === pending) snapshot = undefined;
          throw error;
        }
      },
    },
  };
}
