import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  convertToWranglerConfig,
  loadAndParseConfig,
} from "@cloudflare/config";

const D1_BINDINGS = {
  "mons-link-profile-games": "PROFILE_GAMES_DB",
  "mons-link-auth-state": "AUTH_STATE_DB",
  "mons-link-telegram": "TELEGRAM_DB",
  "mons-link-event-prize-withdrawals": "EVENT_PRIZE_WITHDRAWALS_DB",
  "mons-link-profiles": "PROFILE_DB",
  "mons-link-events": "EVENT_DB",
} as const;

export type D1Binding = (typeof D1_BINDINGS)[keyof typeof D1_BINDINGS];

const D1_MIGRATIONS: Record<D1Binding, string> = {
  PROFILE_GAMES_DB: "migrations",
  AUTH_STATE_DB: "auth-state-migrations",
  TELEGRAM_DB: "telegram-migrations",
  EVENT_PRIZE_WITHDRAWALS_DB: "event-prize-withdrawal-migrations",
  PROFILE_DB: "profile-migrations",
  EVENT_DB: "event-migrations",
};

export const DEFAULT_API_CONFIG = resolve(
  import.meta.dirname,
  "../../cloud/workers/api/cloudflare.config.ts",
);

function resolveD1Binding(target: string): D1Binding {
  if (Object.values(D1_BINDINGS).includes(target as D1Binding))
    return target as D1Binding;
  if (Object.hasOwn(D1_BINDINGS, target))
    return D1_BINDINGS[target as keyof typeof D1_BINDINGS];
  throw new Error("unknown canonical D1 binding");
}

export async function loadOperatorConfiguration(path = DEFAULT_API_CONFIG) {
  try {
    const { config, dependencies } = await loadAndParseConfig(path, {
      isPreview: false,
      mode: "production",
    });
    const files = [...new Set([resolve(path), ...dependencies])]
      .sort()
      .map((file) => ({
        path: file,
        sha256: createHash("sha256").update(readFileSync(file)).digest("hex"),
      }));
    const configuration = convertToWranglerConfig(config) as Record<
      string,
      unknown
    >;
    if (Array.isArray(configuration.d1_databases)) {
      configuration.d1_databases = configuration.d1_databases.map((entry) => ({
        ...entry,
        ...(Object.hasOwn(D1_MIGRATIONS, entry.binding)
          ? { migrations_dir: D1_MIGRATIONS[entry.binding as D1Binding] }
          : {}),
      }));
    }
    return {
      config,
      dependencies: files,
      configuration,
    };
  } catch {
    throw new Error("invalid operator configuration");
  }
}

export async function readOperatorConfiguration(path = DEFAULT_API_CONFIG) {
  return (await loadOperatorConfiguration(path)).configuration;
}

export function d1CoordinatesFromConfiguration(
  target: string,
  configuration: Record<string, unknown>,
  path = DEFAULT_API_CONFIG,
) {
  const binding = resolveD1Binding(target);
  const databases = configuration.d1_databases;
  const entries = Array.isArray(databases)
    ? databases.filter((entry) => entry?.binding === binding)
    : [];
  const entry = entries[0];
  const accountId = configuration.account_id;
  if (
    entries.length !== 1 ||
    typeof accountId !== "string" ||
    !/^[a-f0-9]{32}$/i.test(accountId) ||
    typeof entry.database_id !== "string" ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(entry.database_id) ||
    typeof entry.database_name !== "string" ||
    !entry.database_name
  )
    throw new Error("invalid or ambiguous canonical D1 coordinates");
  return {
    accountId,
    binding,
    databaseId: entry.database_id as string,
    databaseName: entry.database_name as string,
    configPath: path,
  };
}

export async function resolveD1Coordinates(
  target: string,
  path = DEFAULT_API_CONFIG,
) {
  resolveD1Binding(target);
  return d1CoordinatesFromConfiguration(
    target,
    await readOperatorConfiguration(path),
    path,
  );
}
