import { readFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig, normalizePath, type Plugin } from "vite";

const runtimeDirectory = resolve(import.meta.dirname, "../../runtime");
const sharedPackagePath = resolve(runtimeDirectory, "shared/package.json");
const sharedPackage = JSON.parse(readFileSync(sharedPackagePath, "utf8")) as {
  name: string;
  exports: Record<string, string>;
};

function isGeneratedRuntime(file: string): boolean {
  const path = relative(runtimeDirectory, file);
  return (
    path.endsWith(".js") &&
    !isAbsolute(path) &&
    path
      .split(sep)
      .every(
        (part) =>
          !part.startsWith(".") && !["src", "node_modules"].includes(part),
      )
  );
}

function generatedRuntime(): Plugin {
  return {
    name: "generated-runtime-dependencies",
    apply: "serve",
    enforce: "pre",
    resolveId(id, importer, options) {
      if (!importer || !id.startsWith(".")) return;
      const file = resolve(dirname(importer), id);
      if (!isGeneratedRuntime(file) || this.environment.mode !== "dev") return;
      const scanning = "scan" in options && options.scan;
      if (scanning && isGeneratedRuntime(importer)) return;
      const optimizer = this.environment.depsOptimizer;
      if (!optimizer) return;
      const path = normalizePath(file);
      const dependency = optimizer.registerMissingImport(path, path);
      if (scanning) return;
      return optimizer.getOptimizedDepId(dependency);
    },
    configureServer(server) {
      server.watcher.add(runtimeDirectory);
    },
    async hotUpdate({ file, server }) {
      if (isGeneratedRuntime(file) || file === sharedPackagePath)
        await server.restart();
    },
  };
}

export default defineConfig({
  root: import.meta.dirname,
  ...(process.env.MONS_RELEASE_BUILD === "1" ? { envDir: false } : {}),
  plugins: [cloudflare(), generatedRuntime()],
  environments: {
    ssr: {
      build: { sourcemap: false },
      optimizeDeps: {
        force: true,
        include: Object.keys(sharedPackage.exports).map(
          (subpath) => `${sharedPackage.name}${subpath.slice(1)}`,
        ),
      },
    },
  },
});
