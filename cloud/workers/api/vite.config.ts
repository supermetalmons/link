import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig(({ command }) => ({
  root: import.meta.dirname,
  ...(process.env.MONS_RELEASE_BUILD === "1" ? { envDir: false } : {}),
  plugins: [cloudflare()],
  resolve: {
    alias:
      command === "serve"
        ? {
            "./prizeSdk.cjs": fileURLToPath(
              import.meta.resolve("./dev/prizeSdk.ts"),
            ),
          }
        : {},
  },
  environments: {
    ssr: {
      build: { sourcemap: false },
    },
  },
}));
