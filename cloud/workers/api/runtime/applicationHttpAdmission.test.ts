import { env } from "cloudflare:workers";
import type { D1Migration } from "cloudflare:test";
import { beforeAll, beforeEach, expect, it } from "vitest";
import {
  ApplicationDataUnavailable,
  readApplicationDataControl,
} from "../src/applicationDataControl.ts";
import { runApplicationOperation } from "../src/applicationExecution.ts";
import { applyCanonicalTestMigrations } from "./canonicalTestMigrations.ts";

const db = env.PROFILE_GAMES_DB;

beforeAll(async () => {
  const { TEST_D1_MIGRATIONS } = env as Env & {
    TEST_D1_MIGRATIONS: D1Migration[];
  };
  await applyCanonicalTestMigrations(db, TEST_D1_MIGRATIONS);
});

beforeEach(async () => {
  await db
    .prepare(
      "UPDATE application_data_control SET phase = 'active', data_epoch = 1, migration_id = NULL",
    )
    .run();
});

it.each([
  "phase = 'closing', migration_id = 'cutover'",
  "generation = generation + 1",
  "data_epoch = 0",
])(
  "denies a gated HTTP request if control changes before insert (%s)",
  async (change) => {
    const control = await readApplicationDataControl(db);
    await db.prepare(`UPDATE application_data_control SET ${change}`).run();
    await expect(
      runApplicationOperation(env, { kind: "http", control }, 1, async () => {
        throw new Error("stale HTTP request reached handler");
      }),
    ).rejects.toBeInstanceOf(ApplicationDataUnavailable);
    expect(
      await db
        .prepare("SELECT COUNT(*) AS count FROM application_data_admissions")
        .first("count"),
    ).toBe(0);
  },
);
