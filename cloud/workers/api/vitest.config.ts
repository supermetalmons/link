import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { join } from "node:path";
import { defineConfig } from "vitest/config";
import { runtimeSource } from "../../../scripts/vite/runtime-source.ts";

export default defineConfig(async () => ({
  root: import.meta.dirname,
  cacheDir: join(import.meta.dirname, ".cache/vite"),
  resolve: { dedupe: ["mons-rules"] },
  plugins: [
    runtimeSource(),
    cloudflareTest({
      config: "./cloudflare.config.ts",
      miniflare: {
        bindings: {
          TEST_AUTH_STATE_D1_MIGRATIONS: await readD1Migrations(
            join(import.meta.dirname, "auth-state-migrations"),
          ),
          TEST_D1_MIGRATIONS: await readD1Migrations(
            join(import.meta.dirname, "migrations"),
          ),
          TEST_EVENT_PRIZE_WITHDRAWAL_D1_MIGRATIONS: await readD1Migrations(
            join(import.meta.dirname, "event-prize-withdrawal-migrations"),
          ),
          TEST_EVENT_D1_MIGRATIONS: await readD1Migrations(
            join(import.meta.dirname, "event-migrations"),
          ),
          TEST_PROFILE_D1_MIGRATIONS: await readD1Migrations(
            join(import.meta.dirname, "profile-migrations"),
          ),
          TEST_TELEGRAM_D1_MIGRATIONS: await readD1Migrations(
            join(import.meta.dirname, "telegram-migrations"),
          ),
        },
      },
    }),
  ],
  test: {
    maxWorkers: 4,
    server: {
      deps: {
        inline: [
          "@metaplex-foundation/umi-bundle-defaults",
          "@metaplex-foundation/umi-eddsa-web3js",
          "@solana/web3.js",
          /@metaplex-foundation\/.*/,
          /@noble\/.*/,
          /@solana\/.*/,
        ],
      },
    },
    deps: {
      optimizer: {
        ssr: {
          enabled: true,
          include: [
            "@metaplex-foundation/mpl-bubblegum",
            "@metaplex-foundation/mpl-core",
            "@metaplex-foundation/umi",
            "@metaplex-foundation/umi-bundle-defaults",
            "@metaplex-foundation/umi-eddsa-web3js",
            "@solana/web3.js",
            "@spruceid/siwe-parser",
          ],
        },
      },
    },
    include: ["runtime/**/*.test.ts"],
  },
}));
