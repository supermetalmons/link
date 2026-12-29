/// <reference types="@cloudflare/vitest-plugin/types" />
import { applicationWriteBatch } from "../src/applicationDataControl.ts";

export type { D1Migration } from "cloudflare:test";
export type MigrationRunner =
  typeof import("cloudflare:test").applyD1Migrations;

export const applyWorkerMigrations: MigrationRunner = async (
  db,
  migrations,
) => {
  const { applyD1Migrations } = await import("cloudflare:test");
  await applyD1Migrations(db, migrations);
};

export async function setMoveWriteControl(
  db: D1Database,
  state: "active" | "frozen",
) {
  await db.batch(
    applicationWriteBatch(
      db,
      {
        kind: "business",
        generation: 3,
        dataEpoch: 1,
        operationId: crypto.randomUUID(),
      },
      [
        db
          .prepare(
            "UPDATE move_write_control SET state = ?1, revision = revision + 1 WHERE singleton = 1 AND state != ?1",
          )
          .bind(state),
      ],
    ),
  );
}
