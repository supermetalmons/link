import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readBuildOutput } from "@cloudflare/build-output-utils";
import { readD1Migrations, type D1Migration } from "@cloudflare/vitest-plugin";
import { Miniflare, Response, type MiniflareWorkerConfig } from "miniflare";
import { applyCanonicalTestMigrations } from "../cloud/workers/api/runtime/canonicalTestMigrations.ts";
import { activateDurableMatchPresentationTestState } from "../cloud/workers/api/runtime/matchPresentationTestFixture.ts";
import { setMoveWriteControl } from "../cloud/workers/api/runtime/fixtureMigrations.ts";
import { applyRetiredProfileMigrations } from "../cloud/workers/api/runtime/profileTestMigrations.ts";

declare global {
  type D1Database = Awaited<ReturnType<Miniflare["getD1Database"]>>;
  type D1PreparedStatement = ReturnType<D1Database["prepare"]>;
  type D1Result = Awaited<ReturnType<D1PreparedStatement["all"]>>;
}

const root = join(import.meta.dirname, "../cloud/workers/api");
const databases = {
  PROFILE_GAMES_DB: "migrations",
  PROFILE_DB: "profile-migrations",
  AUTH_STATE_DB: "auth-state-migrations",
};

async function applyFreshMigrations(db: D1Database, migrations: D1Migration[]) {
  for (const { name, queries } of migrations) {
    await db.batch([
      ...queries.map((sql) => db.prepare(sql)),
      db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(name),
    ]);
  }
}

async function initialize(runtime: Miniflare, binding: keyof typeof databases) {
  const db = await runtime.getD1Database(binding);
  const migrations = await readD1Migrations(join(root, databases[binding]));
  await db.prepare("CREATE TABLE d1_migrations (name TEXT PRIMARY KEY)").run();
  if (binding === "PROFILE_DB") {
    await applyRetiredProfileMigrations(
      db,
      migrations,
      "a".repeat(64),
      {},
      applyFreshMigrations,
    );
  } else {
    await applyCanonicalTestMigrations(db, migrations, applyFreshMigrations);
  }
  if (binding === "PROFILE_GAMES_DB") {
    await activateDurableMatchPresentationTestState(db);
    await setMoveWriteControl(db, "active");
    await db.batch([
      db.prepare(
        "UPDATE automatch_runtime_control SET backend = 'd1', state = 'active' WHERE singleton = 1",
      ),
      db.prepare(
        "UPDATE invite_source_control SET backend = 'd1', state = 'active', epoch = 1, verified_at_ms = 1, activated_at_ms = 1 WHERE singleton = 1",
      ),
      db.prepare(
        "UPDATE login_match_discovery_control SET capture_enforced = 1, capture_version_id = '11111111-1111-4111-8111-111111111111', capture_started_at_ms = 1 WHERE singleton = 1",
      ),
    ]);
  }
}

async function localConfig(): Promise<MiniflareWorkerConfig> {
  const { workers } = await readBuildOutput(root);
  const { bundleDir, config } = workers.default;
  const { name, compatibilityDate, compatibilityFlags, manifest } = config;
  if (!bundleDir || !manifest)
    throw new Error("Missing API bundle. Run npm run build:api.");
  const queue = config.env?.PROFILE_GAME_PROJECTION_QUEUE;
  if (queue?.type !== "queue" || !queue.name)
    throw new Error("Missing profile projection queue.");
  const env: NonNullable<MiniflareWorkerConfig["env"]> = {
    SESSION_JWT_KEYS: {
      type: "text",
      value: JSON.stringify({
        activeKid: "test",
        keys: { test: randomBytes(32).toString("base64url") },
      }),
    },
    INVITE_REACTIONS: {
      type: "durable-object",
      worker: name,
      exportName: "InviteReactions",
    },
    PROFILE_GAME_PROJECTION_QUEUE: { type: "queue", name: queue.name },
    EVENT_DB: { type: "d1", id: "EVENT_DB" },
  };
  for (const id of Object.keys(databases)) env[id] = { type: "d1", id };
  for (const [key, binding] of Object.entries(config.env ?? {})) {
    if (
      binding.type === "rate-limit" ||
      (binding.type === "text" &&
        ["AUTH_MUTATIONS_DISABLED", "MOVE_PROTOCOL"].includes(key))
    )
      env[key] = binding;
  }
  return {
    name,
    compatibilityDate,
    compatibilityFlags,
    manifest: {
      mainModule: manifest.mainModule,
      modulesRoot: bundleDir,
      modules: Object.fromEntries(
        Object.entries(manifest.modules).map(([file, details]) => [
          file,
          {
            type: details.type,
            contents: readFileSync(join(bundleDir, file)),
          },
        ]),
      ),
    },
    env,
    triggers: [{ type: "queue", name: queue.name, maxBatchSize: 1 }],
    exports: { InviteReactions: { type: "durable-object", storage: "sqlite" } },
  };
}

export async function openLocalMultiplayerWorker() {
  const config = await localConfig();
  const protocol = config.env?.MOVE_PROTOCOL;
  if (
    protocol?.type !== "text" ||
    !["transition", "v2", "v2-snapshots"].includes(protocol.value)
  )
    throw new Error("Missing or unsupported move protocol.");
  const runtime = new Miniflare({
    host: "127.0.0.1",
    port: 0,
    cf: false,
    telemetry: { enabled: false },
    enableDevRegistry: false,
    logRequests: false,
    workers: [
      {
        config,
        dev: {
          outboundService: {
            type: "fetcher",
            handler: () =>
              new Response("External requests disabled", { status: 503 }),
          },
        },
      },
    ],
  });
  try {
    const { origin } = await runtime.ready;
    await Promise.all([
      initialize(runtime, "PROFILE_GAMES_DB"),
      initialize(runtime, "PROFILE_DB"),
      initialize(runtime, "AUTH_STATE_DB"),
    ]);
    return {
      origin,
      snapshotsOnly: protocol.value === "v2-snapshots",
      [Symbol.asyncDispose]: () => runtime.dispose(),
    };
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}
