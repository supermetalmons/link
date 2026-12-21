import { env } from "cloudflare:workers";
import {
  APPLICATION_DATA_STATUS_HEADER,
  applicationDataHeaders,
} from "@mons/shared/data-contract";
import { MATCH_MOVE_PATH } from "@mons/shared/game-sessions";
import type { D1Migration } from "cloudflare:test";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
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
  await completeApplicationAdmission(db, { admission: parent });
  await expect(
    beginApplicationAdmission(db, "rpc", 1, 3, parent),
  ).rejects.toThrow("application-admission-closed");
  expect(await admissionCount()).toBe(1);
  await completeApplicationAdmission(db, { admission: child });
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
  await completeApplicationAdmission(db, { admission });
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

const roomRead = {
  kind: "rpc",
  roomInvite: {
    inviteId: "room-one",
    refreshGeneration: 0,
    invalidationGeneration: 0,
  },
} as const;

it("bounds receipt reads and wraps past the last key without pruning active parents", async () => {
  const parent = await beginApplicationAdmission(db, "http", 1, 1);
  const parentId = parent.admission.operationId;
  const session = db.withSession("first-primary");
  const open = vi.spyOn(db, "withSession").mockReturnValueOnce(session);
  vi.spyOn(session, "batch").mockRejectedValueOnce(new Error("batch lost"));
  try {
    const child = await beginApplicationAdmission(
      db,
      roomRead,
      1,
      2,
      parent.admission,
    );
    await db.batch([
      db
        .prepare(
          `WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i < 4096)
         INSERT INTO application_room_admission_receipts (operation_id, parent_operation_id)
         SELECT '!live-' || i, ? FROM ids`,
        )
        .bind(parentId),
      db.prepare(
        `INSERT INTO application_room_admission_receipts (operation_id, parent_operation_id)
         VALUES ('!first', 'expired'), ('!outside', 'expired'), ('~last', 'expired')`,
      ),
    ]);
    const reads: Array<number | null> = [];
    await collectD1Telemetry(
      env,
      (measured) =>
        completeApplicationAdmission(measured.PROFILE_GAMES_DB, child),
      { onComplete: ({ d1 }) => reads.push(d1.rowsRead) },
    );
    expect(reads[0]).toBeGreaterThan(0);
    expect(reads[0]).toBeLessThan(128);
    const expired = await db
      .prepare(
        "SELECT operation_id FROM application_room_admission_receipts WHERE parent_operation_id = 'expired'",
      )
      .all();
    expect(expired.results).toEqual([{ operation_id: "!outside" }]);
    expect(
      await db
        .prepare(
          "SELECT COUNT(*) AS n FROM application_room_admission_receipts WHERE parent_operation_id = ?",
        )
        .bind(parentId)
        .first("n"),
    ).toBe(4097);
  } finally {
    open.mockRestore();
    await completeApplicationAdmission(db, parent);
    await db
      .prepare(
        "DELETE FROM application_room_admission_receipts WHERE parent_operation_id IN (?, 'expired')",
      )
      .bind(parentId)
      .run();
  }
});

it.each([
  ["phase = 'closing', migration_id = 'active rollout'", true],
  ["phase = 'closed', migration_id = 'cutover'", false],
  ["generation = generation + 1", false],
  ["data_epoch = 0", false],
] as const)(
  "rechecks control before recovering a room admission (%s)",
  async (change, allowed) => {
    const { admission: parent } = await beginApplicationAdmission(
      db,
      "http",
      1,
      1,
    );
    const session = db.withSession("first-primary");
    const open = vi.spyOn(db, "withSession").mockReturnValueOnce(session);
    vi.spyOn(session, "batch").mockImplementationOnce(async () => {
      await db.prepare(`UPDATE application_data_control SET ${change}`).run();
      throw new Error("interrupted before commit");
    });
    try {
      const pending = beginApplicationAdmission(db, roomRead, 1, 2, parent);
      if (allowed) {
        const result = await pending;
        expect(result.roomInvite).toBeUndefined();
        await completeApplicationAdmission(db, result);
      } else {
        await expect(pending).rejects.toBeInstanceOf(
          ApplicationDataUnavailable,
        );
      }
      expect(await admissionCount()).toBe(1);
    } finally {
      open.mockRestore();
      await completeApplicationAdmission(db, { admission: parent });
    }
  },
);

it.each([
  [null, " invalid", "closing", false],
  ["first", "second rollout 一", "active", true],
  ["first", null, "active", true],
] as const)(
  "revalidates a migration change from %s to %s between readback and retry",
  async (previous, next, phase, allowed) => {
    await db
      .prepare("UPDATE application_data_control SET migration_id = ?")
      .bind(previous)
      .run();
    const parent = await beginApplicationAdmission(db, "http", 1, 1);
    const failed = db.withSession("first-primary");
    const recovery = db.withSession("first-primary");
    const batch = recovery.batch.bind(recovery);
    const open = vi
      .spyOn(db, "withSession")
      .mockReturnValueOnce(failed)
      .mockReturnValueOnce(recovery);
    vi.spyOn(failed, "batch").mockRejectedValueOnce(new Error("batch lost"));
    let retryChanges: number | undefined;
    vi.spyOn(recovery, "batch")
      .mockImplementationOnce(async (statements) => {
        const readback = await batch(statements);
        await db
          .prepare(
            "UPDATE application_data_control SET phase = ?, migration_id = ?",
          )
          .bind(phase, next)
          .run();
        return readback;
      })
      .mockImplementationOnce(async (statements) => {
        const retry = await batch(statements);
        retryChanges = retry[0]?.meta.changes;
        return retry;
      });
    try {
      const child = await beginApplicationAdmission(
        db,
        roomRead,
        1,
        2,
        parent.admission,
      ).catch((error: unknown) => {
        expect(error).toBeInstanceOf(ApplicationDataUnavailable);
        return null;
      });
      if (child) await completeApplicationAdmission(db, child);
      expect(retryChanges).toBe(0);
      expect(child !== null).toBe(allowed);
      expect(open.mock.calls).toEqual([
        ["first-primary"],
        ["first-primary"],
        ["first-primary"],
      ]);
      expect(await admissionCount()).toBe(1);
    } finally {
      open.mockRestore();
      await completeApplicationAdmission(db, parent);
    }
  },
);

it.each([false, true])(
  "a finished parent permits only a previously committed child (committed=%s)",
  async (committed) => {
    const { admission: parent } = await beginApplicationAdmission(
      db,
      "http",
      1,
      1,
    );
    const session = db.withSession("first-primary");
    const batch = session.batch.bind(session);
    const open = vi.spyOn(db, "withSession").mockReturnValueOnce(session);
    vi.spyOn(session, "batch").mockImplementationOnce(async (statements) => {
      if (committed) await batch(statements);
      await completeApplicationAdmission(db, { admission: parent });
      throw new Error("admission response unavailable");
    });
    try {
      const pending = beginApplicationAdmission(db, roomRead, 1, 2, parent);
      if (committed) {
        const result = await pending;
        expect(result.roomInvite).toBeUndefined();
        await completeApplicationAdmission(db, result);
      } else {
        await expect(pending).rejects.toThrow("application-admission-closed");
      }
      expect(await admissionCount()).toBe(0);
    } finally {
      open.mockRestore();
    }
  },
);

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
