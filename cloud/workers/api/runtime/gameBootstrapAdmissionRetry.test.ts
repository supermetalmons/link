import { env } from "cloudflare:workers";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { currentApplicationAdmission } from "../src/applicationExecution.ts";
import { handleGameBootstrapRoute } from "../src/gameBootstrapRoute.ts";
import { InviteReactions } from "../src/inviteReactions.ts";
import { socketTestIdentity } from "../test/socketTestSession.ts";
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

async function childrenOf(parentId: string) {
  return (
    await db
      .prepare(
        "SELECT * FROM application_data_admissions WHERE parent_operation_id = ? ORDER BY operation_id",
      )
      .bind(parentId)
      .all()
  ).results;
}

const failures = [
  "before commit",
  "after commit",
  "lost final response",
  "readback unavailable",
  "persistent failure",
  "blocked admission",
  "mismatched admission",
] as const;

function interruptAdmission(
  parentId: string,
  fault: (typeof failures)[number],
  deferred: boolean,
) {
  const firstWrite = deferred ? 2 : 1;
  const lostResponse = fault === "lost final response" ? 3 : firstWrite;
  const attempted: string[] = [];
  const changes: number[] = [];
  const active = new Set<string>();
  const retained: Awaited<ReturnType<typeof childrenOf>> = [];
  let readbacks = 0;
  const open = db.withSession.bind(db);
  vi.spyOn(db, "withSession").mockImplementation((constraint) => {
    const scope = currentApplicationAdmission()!;
    if (scope.operationId !== parentId) active.add(scope.operationId);
    const session = open(constraint);
    const prepare = session.prepare.bind(session);
    const batch = session.batch.bind(session);
    const inserts = new Map<D1PreparedStatement, string>();
    vi.spyOn(session, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (sql.includes("INSERT INTO application_data_admissions")) {
        const bind = statement.bind.bind(statement);
        vi.spyOn(statement, "bind").mockImplementation((...args) => {
          if (typeof args[0] !== "string")
            throw new Error("missing admission ID");
          const bound = bind(...args);
          inserts.set(bound, args[0]);
          return bound;
        });
      }
      return statement;
    });
    vi.spyOn(session, "batch").mockImplementation(async (statements) => {
      const insert = statements.find((statement) => inserts.has(statement));
      if (!insert) {
        if (attempted.length >= firstWrite && scope.operationId === parentId) {
          expect(constraint).toBe("first-primary");
          readbacks++;
          if (fault === "readback unavailable")
            throw new Error("cannot confirm admission");
        }
        return batch(statements);
      }
      const admissionId = inserts.get(insert)!;
      attempted.push(admissionId);
      if (
        attempted.length >= firstWrite &&
        (fault === "persistent failure" ||
          (fault === "lost final response" && attempted.length < 3) ||
          (fault === "before commit" && attempted.length === firstWrite))
      )
        throw new Error("admission not executed");
      const result = await batch(statements);
      changes.push(result[statements.indexOf(insert)]!.meta.changes);
      if (attempted.length !== lostResponse) return result;
      if (fault === "readback unavailable")
        retained.push(...(await childrenOf(parentId)));
      if (fault === "blocked admission" || fault === "mismatched admission") {
        const change =
          fault === "blocked admission"
            ? "status = 'blocked', failure_code = 'operation-failed'"
            : "started_at_ms = started_at_ms + 1";
        await db
          .prepare(
            `UPDATE application_data_admissions SET ${change} WHERE operation_id = ?`,
          )
          .bind(admissionId)
          .run();
        retained.push(...(await childrenOf(parentId)));
      }
      throw new Error("admission response lost");
    });
    return session;
  });
  return { attempted, changes, active, retained, readbacks: () => readbacks };
}

it.each([
  ...failures.map((fault) => [fault, false] as const),
  ...failures.map((fault) => [fault, true] as const),
] as const)(
  "bounds cold bootstrap recovery and preserves the admission identity (%s, deferred=%s)",
  async (fault, deferred) => {
    const { room, inviteId, matchId, invite } = await gameSocketFixture();
    await runInCanonicalMatchRoom(room, async (_, state) => {
      const target = admittedLocalMatchRoom(new InviteReactions(state, env));
      const parentId = currentApplicationAdmission()!.operationId;
      await db
        .prepare("UPDATE application_data_control SET migration_id = ?")
        .bind(deferred ? "cutover 一" : null)
        .run();
      const { attempted, changes, active, retained, readbacks } =
        interruptAdmission(parentId, fault, deferred);
      const response = await handleGameBootstrapRoute(
        new Request(`https://api.mons.link/invites/${inviteId}/bootstrap`, {
          headers: { Origin: "https://mons.link" },
        }),
        env,
        { waitUntil() {} },
        {
          verifyIdentity: async () => socketTestIdentity(invite.hostId),
          room: target,
          logFailure: () => undefined,
        },
      );
      expect(new Set(attempted).size).toBe(1);
      if (
        fault === "before commit" ||
        fault === "after commit" ||
        fault === "lost final response"
      ) {
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          ok: true,
          match: { inviteId, matchId },
          viewer: { actorUid: invite.hostId, role: "host" },
        });
        expect([...active]).toEqual([attempted[0]]);
        expect(changes).toEqual(deferred ? [0, 1] : [1]);
        const attempts = {
          "after commit": deferred ? 2 : 1,
          "before commit": deferred ? 3 : 2,
          "lost final response": 3,
        };
        expect(attempted).toHaveLength(attempts[fault]);
      } else {
        expect(response.status).toBe(503);
        expect(active.size).toBe(0);
        expect(
          state.storage.sql
            .exec("SELECT match_id FROM match_sync_snapshots_canonical")
            .toArray(),
        ).toEqual([]);
        if (fault === "persistent failure") expect(attempted).toHaveLength(3);
        else {
          expect(attempted).toHaveLength(deferred ? 2 : 1);
          expect(retained).toHaveLength(1);
        }
      }
      expect(readbacks()).toBeGreaterThan(0);
      expect(readbacks()).toBeLessThanOrEqual(deferred ? 2 : 3);
      expect(await childrenOf(parentId)).toEqual(retained);
    });
  },
);

it.each([false, true])(
  "recovers a lost insert response on a cached match read (deferred=%s)",
  async (deferred) => {
    const { room, inviteId, matchId } = await gameSocketFixture();
    await runInCanonicalMatchRoom(room, async (_, state) => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now());
      const target = admittedLocalMatchRoom(new InviteReactions(state, env));
      const parentId = currentApplicationAdmission()!.operationId;
      const cold = await target.readMatches(inviteId, matchId);
      expect(cold.status).toBe("ok");
      await db
        .prepare("UPDATE application_data_control SET migration_id = ?")
        .bind(deferred ? "active rollout" : null)
        .run();
      const { attempted, changes, active, readbacks } = interruptAdmission(
        parentId,
        "after commit",
        deferred,
      );
      expect(await target.readMatches(inviteId, matchId)).toEqual(cold);
      expect(active.size).toBe(0);
      expect(changes).toEqual(deferred ? [0, 1] : [1]);
      expect(new Set(attempted).size).toBe(1);
      expect(readbacks()).toBe(1);
      expect(await childrenOf(parentId)).toEqual([]);
    });
  },
);
