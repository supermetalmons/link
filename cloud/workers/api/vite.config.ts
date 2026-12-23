import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig, normalizePath, type Plugin } from "vite";
import { runtimeSource } from "../../../scripts/vite/runtime-source.ts";

const solanaModule = normalizePath(
  resolve(import.meta.dirname, "../../runtime/src/eventPrizes/solana.ts"),
);
const devSdk = normalizePath(
  fileURLToPath(import.meta.resolve("./dev/prizeSdk.ts")),
);

const prizeSdkImports: Plugin = {
  name: "prize-sdk-imports",
  apply: "serve",
  transform(code, id) {
    if (id !== solanaModule) return;
    return `import require from ${JSON.stringify(devSdk)};\n${code}`;
  },
};

export default defineConfig({
  root: import.meta.dirname,
  ...(process.env.MONS_RELEASE_BUILD === "1" ? { envDir: false } : {}),
  plugins: [cloudflare(), runtimeSource(), prizeSdkImports],
  environments: {
    ssr: {
      build: { sourcemap: false },
    },
  },
});
