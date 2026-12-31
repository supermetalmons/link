import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig, normalizePath, type Plugin } from "vite";

let solanaModule: string;
const devSdk = normalizePath(
  fileURLToPath(import.meta.resolve("./dev/prizeSdk.ts")),
);

const prizeSdkImports: Plugin = {
  name: "prize-sdk-imports",
  apply: "serve",
  async buildStart() {
    const module = await this.resolve("@mons/runtime/eventPrizes/solana");
    if (!module) this.error("Missing the Solana runtime export.");
    solanaModule = module.id;
  },
  transform(code, id) {
    if (id !== solanaModule) return;
    return `import require from ${JSON.stringify(devSdk)};\n${code}`;
  },
};

export default defineConfig({
  root: import.meta.dirname,
  ...(process.env.MONS_RELEASE_BUILD === "1" ? { envDir: false } : {}),
  plugins: [cloudflare(), prizeSdkImports],
  environments: {
    ssr: {
      build: { sourcemap: false },
    },
  },
});
