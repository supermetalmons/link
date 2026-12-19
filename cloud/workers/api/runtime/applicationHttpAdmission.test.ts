import { env } from "cloudflare:workers";
import {
  APPLICATION_DATA_STATUS_HEADER,
  applicationDataHeaders,
} from "@mons/shared/data-contract";
import { MATCH_MOVE_PATH } from "@mons/shared/game-sessions";
import type { D1Migration } from "cloudflare:test";
import { beforeAll, beforeEach, expect, it } from "vitest";
import {
  ApplicationDataUnavailable,
  readApplicationDataControl,
} from "../src/applicationDataControl.ts";
import {
  beginApplicationAdmission,
  completeApplicationAdmission,
} from "../src/applicationAdmissions.ts";
import {
  currentApplicationAdmission,
  runApplicationOperation,
} from "../src/applicationExecution.ts";
import { collectD1Telemetry } from "../src/d1Telemetry.ts";
import { handleRequest } from "../src/router.ts";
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

const admissionCount = () =>
  db
    .prepare("SELECT COUNT(*) AS count FROM application_data_admissions")
    .first<number>("count");

it("reads move controls with admission and releases the admission on a frozen move gate", async () => {
  const request = new Request(`https://api.mons.link${MATCH_MOVE_PATH}`, {
    method: "POST",
    headers: applicationDataHeaders({ Origin: "https://mons.link" }),
    body: "unread",
  });
  const counts: number[] = [];
  const response = await collectD1Telemetry(
    env,
    (measured) =>
      handleRequest(
        request,
        measured,
        { gameplay: { verifyIdentity: async () => ({ uid: "test" }) } },
        {
          waitUntil: () => {
            throw new Error("unexpected-background-task");
          },
        },
      ),
    { onComplete: ({ d1 }) => counts.push(d1.calls, d1.metadataResults) },
  );
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    message: "profile-writes-disabled",
  });
  expect(request.bodyUsed).toBe(false);
  expect(counts).toEqual([2, 4]);
  expect(await admissionCount()).toBe(0);
});

it("prioritizes maintenance over missing epochs without admitting rejected HTTP or socket requests", async () => {
  for (const active of [true, false]) {
    if (!active)
      await db
        .prepare(
          "UPDATE application_data_control SET phase = 'closing', migration_id = 'maintenance'",
        )
        .run();
    for (const headers of [
      new Headers(),
      new Headers({ Upgrade: "websocket" }),
    ]) {
      const response = await handleRequest(
        new Request("https://api.mons.link/nfts", { headers }),
        env,
      );
      expect(response.status).toBe(active ? 426 : 503);
      expect(response.headers.get(APPLICATION_DATA_STATUS_HEADER)).toBe(
        active ? "update-required" : "maintenance",
      );
    }
    const valid = await handleRequest(
      new Request("https://api.mons.link/nfts", {
        headers: applicationDataHeaders(),
      }),
      env,
    );
    expect(valid.status).toBe(active ? 405 : 503);
    const release = await handleRequest(
      new Request("https://api.mons.link/release"),
      env,
    );
    expect(await release.json()).toMatchObject({
      state: active ? "active" : "maintenance",
    });
    expect(await admissionCount()).toBe(0);
  }
});

it.each([
  "http",
  "rpc",
  "queue",
  "workflow",
  "alarm",
  "socket",
  "scheduled",
] as const)("admits and completes %s work in two D1 calls", async (kind) => {
  await db
    .prepare(
      "UPDATE application_data_control SET migration_id = 'rollout:3.1-enam'",
    )
    .run();
  const { generation } = await readApplicationDataControl(db);
  const calls: number[] = [];
  const row = await collectD1Telemetry(
    env,
    (measured) =>
      runApplicationOperation(measured, kind, 1, async () => {
        const admission = currentApplicationAdmission()!;
        return db
          .prepare(
            "SELECT kind, generation, data_epoch, status FROM application_data_admissions WHERE operation_id = ?",
          )
          .bind(admission.operationId)
          .first();
      }),
    { onComplete: ({ d1 }) => calls.push(d1.calls) },
  );
  expect(row).toEqual({ kind, generation, data_epoch: 1, status: "running" });
  expect(calls).toEqual([2]);
  expect(await admissionCount()).toBe(0);
});

it("allows only a running parent's matching RPC while closing", async () => {
  const { admission: parent } = await beginApplicationAdmission(
    db,
    "http",
    1,
    1,
  );
  await db
    .prepare(
      "UPDATE application_data_control SET phase = 'closing', migration_id = 'cutover'",
    )
    .run();
  for (const attempt of [
    () => beginApplicationAdmission(db, "http", 1, 2),
    () => beginApplicationAdmission(db, "rpc", 1, 2),
    () => beginApplicationAdmission(db, "alarm", 1, 2, parent),
    () =>
      beginApplicationAdmission(db, "rpc", 1, 2, {
        ...parent,
        generation: parent.generation + 1,
      }),
    () =>
      beginApplicationAdmission(db, "rpc", 1, 2, { ...parent, dataEpoch: 0 }),
  ])
    await expect(attempt()).rejects.toBeInstanceOf(ApplicationDataUnavailable);
  const { admission: child } = await beginApplicationAdmission(
    db,
    "rpc",
    1,
    2,
    parent,
  );
  await completeApplicationAdmission(db, parent);
  await expect(
    beginApplicationAdmission(db, "rpc", 1, 3, parent),
  ).rejects.toThrow("application-admission-closed");
  expect(await admissionCount()).toBe(1);
  await completeApplicationAdmission(db, child);
  expect(await admissionCount()).toBe(0);
});

it.each([
  " leading",
  "trailing ",
  "bad\x7fcontrol",
  "bad\u0000control",
  "😀".repeat(129),
])(
  "rejects invalid migration identifiers before persisting work (%#)",
  async (value) => {
    await db
      .prepare("UPDATE application_data_control SET migration_id = ?")
      .bind(value)
      .run();
    await expect(
      beginApplicationAdmission(db, "scheduled", 1, 1),
    ).rejects.toBeInstanceOf(ApplicationDataUnavailable);
    expect(await admissionCount()).toBe(0);
  },
);

it("preserves valid migration identifiers requiring full application validation", async () => {
  await db
    .prepare("UPDATE application_data_control SET migration_id = 'cutover 一'")
    .run();
  const { admission } = await beginApplicationAdmission(db, "scheduled", 1, 1);
  expect(await admissionCount()).toBe(1);
  await completeApplicationAdmission(db, admission);
  expect(await admissionCount()).toBe(0);
});

it("keeps a failed operation blocked", async () => {
  const failure = new Error("failed-application-work");
  await expect(
    runApplicationOperation(env, "scheduled", 1, async () => {
      throw failure;
    }),
  ).rejects.toBe(failure);
  const row = await db
    .prepare("SELECT status, failure_code FROM application_data_admissions")
    .first();
  expect(row).toEqual({ status: "blocked", failure_code: "operation-failed" });
  await db.prepare("DELETE FROM application_data_admissions").run();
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
    expect(await admissionCount()).toBe(0);
  },
);
