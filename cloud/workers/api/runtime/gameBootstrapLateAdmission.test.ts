import { env } from "cloudflare:workers";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { ApplicationDataUnavailable } from "../src/applicationDataControl.ts";
import {
  currentApplicationAdmission,
  runApplicationOperation,
} from "../src/applicationExecution.ts";
import { InviteReactions } from "../src/inviteReactions.ts";
import { activateCanonicalApplicationFixture } from "./applicationRoomFixture.ts";
import {
  admittedLocalMatchRoom,
  runInCanonicalMatchRoom,
} from "./canonicalMatchTestFixture.ts";
import { closeGameSockets, gameSocketFixture } from "./gameSocketFixture.ts";

beforeAll(activateCanonicalApplicationFixture);
afterEach(async () => {
  vi.restoreAllMocks();
  await closeGameSockets();
});

const db = env.PROFILE_GAMES_DB;

async function receiptCount(parentId: string) {
  return db
    .prepare(
      "SELECT COUNT(*) AS count FROM application_room_admission_receipts WHERE parent_operation_id = ?",
    )
    .bind(parentId)
    .first<number>("count");
}

async function childrenOf(parentId: string) {
  return (
    await db
      .prepare(
        "SELECT operation_id, status FROM application_data_admissions WHERE parent_operation_id = ?",
      )
      .bind(parentId)
      .all()
  ).results;
}

function delayAdmission(
  attempt: "original" | "retry" | "deferred" = "original",
) {
  const first = db.withSession("first-primary");
  const deferred =
    attempt === "original" ? first : db.withSession("first-primary");
  const batch = deferred.batch.bind(deferred);
  const open = vi.spyOn(db, "withSession").mockReturnValueOnce(first);
  const intercepted = vi.spyOn(deferred, "batch");
  if (attempt !== "original") open.mockReturnValueOnce(deferred);
  if (attempt === "retry") {
    vi.spyOn(first, "batch").mockRejectedValueOnce(new Error("batch lost"));
    intercepted.mockImplementationOnce((statements) => batch(statements));
  }
  let delayed: D1PreparedStatement[] | undefined;
  intercepted.mockImplementationOnce(async (statements) => {
    delayed = statements;
    throw new Error("admission timed out before delivery");
  });
  return {
    open,
    deliver() {
      if (!delayed) throw new Error("admission was not delayed");
      return batch(delayed);
    },
  };
}

it.each([
  ["original", "before"],
  ["original", "after"],
  ["retry", "before"],
  ["deferred", "before"],
] as const)(
  "cannot recreate a completed child when the %s insert arrives %s HTTP cleanup",
  async (attempt, timing) => {
    const { room, inviteId, matchId } = await gameSocketFixture();
    await runInCanonicalMatchRoom(room, async (_, state) => {
      const target = admittedLocalMatchRoom(new InviteReactions(state, env));
      const { parentId, deliver } = await runApplicationOperation(
        env,
        "http",
        1,
        async () => {
          const parentId = currentApplicationAdmission()!.operationId;
          if (attempt === "deferred")
            await db
              .prepare(
                "UPDATE application_data_control SET migration_id = 'active rollout'",
              )
              .run();
          const { deliver } = delayAdmission(attempt);
          expect(await target.readMatches(inviteId, matchId)).toMatchObject({
            status: "ok",
            snapshot: { inviteId, matchId },
          });
          expect(await childrenOf(parentId)).toEqual([]);
          if (timing === "before") {
            const results = await deliver();
            expect(results[0]?.meta.changes).toBe(0);
            expect(await childrenOf(parentId)).toEqual([]);
          }
          if (attempt === "deferred")
            await db
              .prepare(
                "UPDATE application_data_control SET migration_id = NULL",
              )
              .run();
          return { parentId, deliver };
        },
      );
      if (timing === "after") {
        const results = await deliver().catch((error: unknown) => {
          if (!(error instanceof Error)) throw error;
          expect(error.message).toContain("application-admission-closed");
          return null;
        });
        if (results) expect(results[0]?.meta.changes).toBe(0);
      }
      expect(await childrenOf(parentId)).toEqual([]);
    });
  },
);

it("prevents a delayed cached read admission from reopening after cleanup", async () => {
  const { room, inviteId, matchId } = await gameSocketFixture();
  await runInCanonicalMatchRoom(room, async (_, state) => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const target = admittedLocalMatchRoom(new InviteReactions(state, env));
    const parentId = currentApplicationAdmission()!.operationId;
    const cold = await target.readMatches(inviteId, matchId);
    expect(cold.status).toBe("ok");
    expect(await receiptCount(parentId)).toBe(0);
    const { deliver } = delayAdmission();
    expect(await target.readMatches(inviteId, matchId)).toEqual(cold);
    expect(await receiptCount(parentId)).toBe(1);
    expect((await deliver())[1]?.meta.changes).toBe(0);
    expect(await childrenOf(parentId)).toEqual([]);
  });
});

it("prunes receipts only after the parent stops admitting children", async () => {
  const { room, inviteId, matchId } = await gameSocketFixture();
  await runInCanonicalMatchRoom(room, async (_, state) => {
    const target = admittedLocalMatchRoom(new InviteReactions(state, env));
    const recover = async () => {
      const { open, deliver } = delayAdmission();
      try {
        expect(
          await target.readMatches(inviteId, matchId, { fresh: true }),
        ).toMatchObject({ status: "ok" });
        return deliver;
      } finally {
        open.mockRestore();
      }
    };
    const { parentId, late } = await runApplicationOperation(
      env,
      "http",
      1,
      async () => {
        const parentId = currentApplicationAdmission()!.operationId;
        await target.readMatches(inviteId, matchId);
        expect(await receiptCount(parentId)).toBe(0);
        const first = await recover();
        const late = await recover();
        expect(await receiptCount(parentId)).toBe(2);
        expect((await first())[0]?.meta.changes).toBe(0);
        return { parentId, late };
      },
    );
    await recover();
    expect(await receiptCount(parentId)).toBe(0);
    await expect(late()).rejects.toThrow("application-admission-closed");
    expect(await childrenOf(parentId)).toEqual([]);
  });
});

it("fences late inserts when the final recovery check confirms absence", async () => {
  const { room, inviteId, matchId } = await gameSocketFixture();
  await runInCanonicalMatchRoom(room, async (_, state) => {
    const parentId = currentApplicationAdmission()!.operationId;
    const target = admittedLocalMatchRoom(new InviteReactions(state, env));
    const second = db.withSession("first-primary");
    const third = db.withSession("first-primary");
    const { open, deliver } = delayAdmission();
    open.mockReturnValueOnce(second).mockReturnValueOnce(third);
    for (const session of [second, third]) {
      const batch = session.batch.bind(session);
      vi.spyOn(session, "batch")
        .mockImplementationOnce((statements) => batch(statements))
        .mockRejectedValueOnce(new Error("retry timed out"));
    }
    await expect(target.readMatches(inviteId, matchId)).rejects.toThrow(
      "retry timed out",
    );
    expect(await receiptCount(parentId)).toBe(1);
    expect((await deliver())[0]?.meta.changes).toBe(0);
    expect(await childrenOf(parentId)).toEqual([]);
  });
});

it.each(["running", "blocked"])(
  "rechecks the %s child when the original insert lands between readback and retry",
  async (status) => {
    const { room, inviteId, matchId } = await gameSocketFixture();
    await runInCanonicalMatchRoom(room, async (_, state) => {
      const target = admittedLocalMatchRoom(new InviteReactions(state, env));
      const parentId = currentApplicationAdmission()!.operationId;
      const recovery = db.withSession("first-primary");
      const batch = recovery.batch.bind(recovery);
      const { open, deliver } = delayAdmission();
      open.mockReturnValueOnce(recovery);
      let retryChanges: number | undefined;
      vi.spyOn(recovery, "batch")
        .mockImplementationOnce(async (statements) => {
          const readback = await batch(statements);
          expect(readback[1]?.results).toEqual([]);
          await deliver();
          if (status === "blocked")
            await db
              .prepare(
                "UPDATE application_data_admissions SET status = 'blocked', failure_code = 'operation-failed' WHERE parent_operation_id = ?",
              )
              .bind(parentId)
              .run();
          expect(await childrenOf(parentId)).toMatchObject([{ status }]);
          return readback;
        })
        .mockImplementationOnce(async (statements) => {
          const retry = await batch(statements);
          retryChanges = retry[0]?.meta.changes;
          return retry;
        });
      const result = target.readMatches(inviteId, matchId);
      if (status === "running") {
        expect(await result).toMatchObject({
          status: "ok",
          snapshot: { inviteId, matchId },
        });
        expect(await childrenOf(parentId)).toEqual([]);
      } else {
        await expect(result).rejects.toBeInstanceOf(ApplicationDataUnavailable);
        expect(await childrenOf(parentId)).toMatchObject([{ status }]);
      }
      expect(retryChanges).toBe(0);
    });
  },
);
