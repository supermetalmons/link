import { dirname, resolve, sep } from "node:path";
import { normalizePath, type Plugin } from "vite";
import shared from "../../cloud/runtime/shared/package.json" with { type: "json" };

const runtime = resolve(import.meta.dirname, "../../cloud/runtime");
const sourceDirectory = resolve(runtime, "src");
const source = (file: string) =>
  normalizePath(resolve(sourceDirectory, file.replace(/\.js$/, ".ts")));
const sharedSources = new Map(
  Object.entries(shared.exports).map(([subpath, file]) => [
    shared.name + subpath.slice(1),
    source(`shared/${file}`),
  ]),
);

export function runtimeSource(): Plugin {
  return {
    name: "mons-runtime-source",
    enforce: "pre",
    resolveId(id, importer) {
      const sharedSource = sharedSources.get(id);
      if (sharedSource) return sharedSource;
      if (!importer || !id.startsWith("..") || !id.endsWith(".js")) return;
      const file = resolve(dirname(importer), id);
      if (
        file.startsWith(runtime + sep) &&
        !file.startsWith(sourceDirectory + sep)
      )
        return source(file.slice(runtime.length + 1));
    },
  };
}
