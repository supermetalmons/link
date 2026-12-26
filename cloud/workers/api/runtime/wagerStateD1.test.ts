import { createEmptyWager, type WagerRecord } from "../src/wagerModel.ts";
import { createEmptyMaterials } from "@mons/shared/mining";
import { createWagerFrozenD1Store } from "../src/wagerFrozenD1.ts";
import { reserveFrozenMaterialsOnce } from "../src/wagerReservationOperations.ts";
import { buildWagerClaim } from "../src/wagerOutcome.ts";
import { inviteDocumentFixture } from "../test/inviteDocumentFixture.ts";
import type { D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { classifyD1Failure } from "../src/d1Failure.ts";
import { notifyInviteRooms } from "../src/inviteRoomNotifications.ts";
import { composeInviteWagerSource } from "../src/inviteWagerSource.ts";
import {
  acquireWagerReservationAdmission,
  releaseWagerReservationAdmission,
  wagerReservationAdmissionGuards,
} from "../src/wagerReservationControl.ts";
import {
  readStoredSettlement,
  type SendWagerProposalCommand,
} from "../src/wagerStateCommands.ts";
import {
  createWagerStateD1Store,
  type WagerStateValue,
} from "../src/wagerStateD1.ts";
import {
  createWagerStateReader,
  createWagerStateRepository,
  type WagerKey,
} from "../src/wagerStateRepository.ts";
import { observeD1FailureDatabase } from "./d1FailureTestUtils.ts";
import { applyRetiredProfileMigrations } from "./profileTestMigrations.ts";
import { preCleanupTestMigrations } from "./canonicalTestMigrations.ts";
const migrations = (env as Env & { TEST_PROFILE_D1_MIGRATIONS: D1Migration[] })
  .TEST_PROFILE_D1_MIGRATIONS;
const db = env.PROFILE_DB;
const now = () => 2_000_000;
const record = (label: string): WagerRecord => ({
  ...createEmptyWager(),
  proposedBy: { [label]: true },
});
const key = (inviteId: string): WagerKey => ({ inviteId, matchId: inviteId });
function proposal(
  playerUid = "host",
  material: SendWagerProposalCommand["material"] = "dust",
): SendWagerProposalCommand {
  return {
    playerUid,
    opponentUid: playerUid === "host" ? "guest" : "host",
    material,
    now: now(),
    operationId: playerUid === "host" ? "a".repeat(64) : "b".repeat(64),
    reservationOperationId: "c".repeat(64),
    selfAdjustmentOperationId: "d".repeat(64),
    opponentAdjustmentOperationId: "e".repeat(64),
    opponentProposal: null,
    reservedCount: 2,
  };
}
const claim = {
  resolution: {
    winnerUid: "host",
    loserUid: "guest",
    winnerProfileId: "profile-host",
    loserProfileId: "profile-guest",
  },
  operationId: "f".repeat(64),
  now: now(),
  reservationOperationIdsByUid: {
    host: { accept: "a".repeat(64), send: "c".repeat(64) },
    guest: { accept: "b".repeat(64), send: "d".repeat(64) },
  },
};
async function withWriter<T>(
  work: (writeGuards: () => readonly D1PreparedStatement[]) => Promise<T>,
): Promise<T> {
  const admission = await acquireWagerReservationAdmission(
    db,
    "state-test",
    now(),
  );
  try {
    return await work(() =>
      wagerReservationAdmissionGuards(db, admission, now()),
    );
  } finally {
    await releaseWagerReservationAdmission(db, admission);
  }
}
function responseLost(
  database: D1Database,
  failure = new Error("response-lost-after-commit"),
): D1Database {
  return new Proxy(database, {
    get(target, property) {
      if (property === "batch")
        return async (statements: D1PreparedStatement[]) => {
          await target.batch(statements);
          throw failure;
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
function observeWagerReads(afterRead?: () => Promise<void>) {
  const queries: string[] = [];
  const sessions: D1SessionBookmark[] = [];
  const statement = (
    value: D1PreparedStatement,
    query: string,
  ): D1PreparedStatement =>
    new Proxy(value, {
      get(target, property) {
        if (property === "bind")
          return (...values: unknown[]) =>
            statement(target.bind(...values), query);
        if (property === "first")
          return async (...args: unknown[]) => {
            queries.push(query);
            const result = await Reflect.apply(target.first, target, args);
            await afterRead?.();
            return result;
          };
        const member = Reflect.get(target, property, target);
        return typeof member === "function" ? member.bind(target) : member;
      },
    });
  const database = new Proxy(db, {
    get(target, property) {
      if (property === "withSession")
        return (constraint: D1SessionBookmark) => {
          sessions.push(constraint);
          return new Proxy(target.withSession(constraint), {
            get(session, property) {
              if (property === "prepare")
                return (query: string) =>
                  statement(session.prepare(query), query);
              const member = Reflect.get(session, property, session);
              return typeof member === "function"
                ? member.bind(session)
                : member;
            },
          });
        };
      const member = Reflect.get(target, property, target);
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
  return { database, queries, sessions };
}
describe("canonical wager state", () => {
  beforeAll(async () => {
    await applyRetiredProfileMigrations(db, migrations, "a".repeat(64));
  });
  it("reads a wager and its marker from one revision with one primary query", async () => {
    await withWriter(async (writeGuards) => {
      const store = createWagerStateD1Store(db, { writeGuards, now });
      const id = key("snapshot-revision");
      await store.commit([
        {
          current: await store.read(id),
          value: { wager: record("before"), resolutionMarker: false },
        },
      ]);
      const before = await store.read(id);
      let changed = false;
      const observed = observeWagerReads(async () => {
        if (changed) return;
        changed = true;
        expect(
          await store.commit([
            {
              current: before,
              value: { wager: record("after"), resolutionMarker: true },
            },
          ]),
        ).toBe(true);
      });
      const snapshot = await createWagerStateReader(
        observed.database,
      ).readWagerSnapshot(id);
      expect(snapshot.wager).toEqual(record("before"));
      expect(snapshot.resolutionMarker).toBe(false);
      expect(observed.queries).toHaveLength(1);
      expect(observed.sessions).toEqual(["first-primary"]);
      const latest = await createWagerStateReader(db).readWagerSnapshot(id);
      expect(latest.wager).toEqual(record("after"));
      expect(latest.resolutionMarker).toBe(true);
    });
  });
  it("reads absent wager state with one primary query", async () => {
    const observed = observeWagerReads();
    expect(
      await createWagerStateReader(observed.database).readWagerSnapshot(
        key("snapshot-missing"),
      ),
    ).toEqual({ wager: null, resolutionMarker: null });
    expect(observed.queries).toHaveLength(1);
    expect(observed.sessions).toEqual(["first-primary"]);
  });
  it("rejects invalid JSON with the wager error before writing any mutation", async () => {
    await withWriter(async (writeGuards) => {
      const store = createWagerStateD1Store(db, { writeGuards, now });
      const valid = await store.read(key("json-valid-before-invalid"));
      const invalid = await store.read(key("json-invalid"));
      const commit = store.commit([
        {
          current: valid,
          value: { wager: record("retained"), resolutionMarker: null },
        },
        {
          current: invalid,
          value: {
            wager: { nested: Infinity } as unknown as WagerRecord,
            resolutionMarker: null,
          },
        },
      ]);
      await expect(commit).rejects.toBeInstanceOf(TypeError);
      await expect(commit).rejects.toHaveProperty(
        "message",
        "invalid-canonical-wager",
      );
      expect(await store.read(valid)).toEqual(valid);
      expect(await store.read(invalid)).toEqual(invalid);
    });
  });
  it("preserves canonical JSON payload bytes and explicit SQL null", async () => {
    await withWriter(async (writeGuards) => {
      const store = createWagerStateD1Store(db, { writeGuards, now });
      const id = key("json-encoding");
      const wager = record("encoded");
      Object.setPrototypeOf(wager, null);
      expect(
        await store.commit([
          {
            current: await store.read(id),
            value: { wager, resolutionMarker: false },
          },
        ]),
      ).toBe(true);
      const readPayload = () =>
        db
          .prepare(
            "SELECT wager_json FROM invite_wager_states_canonical WHERE invite_id = ? AND match_id = ?",
          )
          .bind(id.inviteId, id.matchId)
          .first<{ wager_json: string | null }>();
      expect(await readPayload()).toEqual({
        wager_json: JSON.stringify(wager),
      });
      expect(
        await store.commit([
          {
            current: await store.read(id),
            value: { wager: null, resolutionMarker: false },
          },
        ]),
      ).toBe(true);
      expect(await readPayload()).toEqual({ wager_json: null });
    });
  });
  it("commits completion and its marker atomically and retains deletion revisions", async () => {
    await withWriter(async (writeGuards) => {
      const notices: boolean[] = [];
      const writer = createWagerStateRepository(db, {
        writeGuards,
        now,
        notify: async (_id, committed) => {
          notices.push(committed);
        },
      });
      const store = createWagerStateD1Store(db, { writeGuards, now });
      const id = key("atomic");
      await store.commit([
        {
          current: await store.read(id),
          value: { wager: record("retained"), resolutionMarker: null },
        },
      ]);
      const claimed = await writer.claimSettlement(id, claim);
      expect(claimed.committed).toBe(true);
      const settlement = readStoredSettlement(claimed.value)!;
      const completed = await writer.completeSettlement(id, {
        settlement,
        completedAtMs: now() + 1,
        insufficientMaterials: false,
      });
      expect(completed.committed).toBe(true);
      expect((await writer.readWagerSnapshot(id)).resolutionMarker).toBe(true);
      expect(await writer.readWager(id)).toMatchObject({
        state: "settled",
        proposedBy: { retained: true },
        settlement: { state: "completed", completedAtMs: now() + 1 },
      });
      expect((await store.read(id)).revision).toBe(3);
      expect(
        await writer.completeSettlement(id, {
          settlement,
          completedAtMs: now() + 2,
          insufficientMaterials: false,
        }),
      ).toMatchObject({ committed: false, decision: "completed" });
      const beforeDelete = await store.read(id);
      expect(
        await store.commit([
          {
            current: beforeDelete,
            value: { wager: null, resolutionMarker: null },
          },
        ]),
      ).toBe(true);
      expect(await writer.readWager(id)).toBeNull();
      expect((await store.read(id)).revision).toBe(4);
      expect(
        await store.commit([
          {
            current: beforeDelete,
            value: { wager: record("stale"), resolutionMarker: true },
          },
        ]),
      ).toBe(false);
      expect(notices).toEqual([true, true]);
    });
  });
  it("composes canonical invite metadata with separate canonical wager state", async () => {
    await withWriter(async (writeGuards) => {
      const writer = createWagerStateRepository(db, { writeGuards, now });
      await writer.sendProposal(key("composed"), proposal());
      const store = createWagerStateD1Store(db);
      const states = await store.readInvite("composed");
      const invite = inviteDocumentFixture({
        hostId: "host",
        guestId: "guest",
      });
      const composed = composeInviteWagerSource(invite, states);
      expect(composed).toEqual({
        invite,
        wagers: { composed: await writer.readWager(key("composed")) },
        resolutionMarkers: {},
      });
      expect(composeInviteWagerSource(null, states)).toBeNull();
      expect(await store.readInvite("missing")).toEqual([]);
      expect(await writer.readWager(key("missing"))).toBeNull();
    });
  });
  it("reads full invite payloads with false, null, and completed markers and retained tombstones", async () => {
    await withWriter(async (writeGuards) => {
      const history: WagerRecord = {
        ...createEmptyWager(),
        proposalRemovalOperations: Object.fromEntries(
          Array.from({ length: 1000 }, (_, index) => [
            index.toString(16).padStart(64, "0"),
            {
              proposalOperationId: "a".repeat(64),
              reservationOperationId: "b".repeat(64),
            },
          ]),
        ),
      };
      const store = createWagerStateD1Store(db, { writeGuards, now });
      for (const [matchId, value] of Object.entries({
        first: { wager: history, resolutionMarker: false },
        second: { wager: history, resolutionMarker: null },
        deleted: { wager: null, resolutionMarker: null },
        marker: { wager: null, resolutionMarker: true },
      })) {
        const current = await store.read({
          inviteId: "full-history",
          matchId,
        });
        await store.commit([{ current, value: value as WagerStateValue }]);
      }
      expect(
        (await store.readInvite("full-history")).map(
          ({ matchId, wager, resolutionMarker, revision }) => ({
            matchId,
            wager,
            resolutionMarker,
            revision,
          }),
        ),
      ).toEqual([
        {
          matchId: "deleted",
          wager: null,
          resolutionMarker: null,
          revision: 1,
        },
        {
          matchId: "first",
          wager: history,
          resolutionMarker: false,
          revision: 1,
        },
        { matchId: "marker", wager: null, resolutionMarker: true, revision: 1 },
        {
          matchId: "second",
          wager: history,
          resolutionMarker: null,
          revision: 1,
        },
      ]);
      expect(
        await createWagerStateReader(db).readWager({
          inviteId: "full-history",
          matchId: "first",
        }),
      ).toEqual(history);
    });
  });
  it("retries concurrent proposals and rolls back every row for a stale CAS snapshot", async () => {
    await withWriter(async (writeGuards) => {
      const writer = createWagerStateRepository(db, { writeGuards, now });
      const id = key("concurrent");
      const results = await Promise.all([
        writer.sendProposal(id, proposal("host", "dust")),
        writer.sendProposal(id, proposal("guest", "slime")),
      ]);
      expect(results.every((result) => result.committed)).toBe(true);
      expect(
        Object.keys((await writer.readWager(id))!.proposals).sort(),
      ).toEqual(["guest", "host"]);
      const observed = observeD1FailureDatabase(db);
      const store = createWagerStateD1Store(observed.database, {
        writeGuards,
        now,
      });
      const stale = await store.read(id);
      const missing = await store.read(key("other"));
      await writer.removeProposal(id, {
        proposalUid: "host",
        operationId: "9".repeat(64),
        expectedReservationOperationId: proposal().reservationOperationId,
      });
      expect(
        await store.commit([
          {
            current: missing,
            value: { wager: record("created"), resolutionMarker: true },
          },
          {
            current: stale,
            value: { wager: record("overwritten"), resolutionMarker: true },
          },
        ]),
      ).toBe(false);
      expect(observed.errors).toHaveLength(1);
      expect(classifyD1Failure(observed.errors[0])).toBe(
        "wager-state-conflict",
      );
      expect((await store.read(key("other"))).revision).toBe(0);
      expect(
        (await writer.readWager(id))?.proposedBy.overwritten,
      ).toBeUndefined();
    });
  });
  it.each(["host", "guest"])(
    "recomputes a conflicted proposal after a %s write and only notifies a confirmed change",
    async (competingPlayer) => {
      await withWriter(async (writeGuards) => {
        const id = key(`retry-${competingPlayer}`);
        const live = createWagerStateRepository(db, { writeGuards, now });
        const observed = observeD1FailureDatabase(db, {
          beforeBatch: async (attempt) => {
            if (attempt === 1)
              await live.sendProposal(
                id,
                proposal(
                  competingPlayer,
                  competingPlayer === "guest" ? "slime" : "dust",
                ),
              );
          },
        });
        const notices: boolean[] = [];
        const writer = createWagerStateRepository(observed.database, {
          writeGuards,
          now,
          notify: async (_id, committed) => {
            notices.push(committed);
          },
        });
        const result = await writer.sendProposal(id, proposal());
        const changed = competingPlayer === "guest";
        expect(result.committed).toBe(changed);
        expect(result.value).toEqual(await live.readWager(id));
        expect(observed.sessions).toHaveLength(2);
        expect(observed.batches).toHaveLength(changed ? 2 : 1);
        expect(observed.errors.map(classifyD1Failure)).toEqual([
          "wager-state-conflict",
        ]);
        expect(notices).toEqual(changed ? [true] : []);
      });
    },
  );
  it.each([false, true])(
    "stops a legacy first send between reservation read and write (existing balance=%s)",
    async (existing) => {
      await withWriter(async (writeGuards) => {
        const id = key("legacy-racing-send-" + existing);
        const sender = "host-" + existing;
        const command = await buildWagerClaim(
          id,
          { winnerUid: sender, loserUid: "guest-" + existing },
          now(),
        );
        const live = createWagerStateRepository(db, { writeGuards, now });
        const observed = observeD1FailureDatabase(db, {
          beforeBatch: async (attempt) => {
            if (attempt === 1) await live.prepareSettlement(id, command);
          },
        });
        const frozen = createWagerFrozenD1Store(observed.database, {
          writeGuards,
          now,
        });
        const reserve = (store: typeof frozen, operationId: string) =>
          reserveFrozenMaterialsOnce(
            { wagerFrozen: store },
            sender,
            operationId,
            "dust",
            2,
            { ...createEmptyMaterials(), dust: 10 },
            now,
            new AbortController().signal,
          );
        if (existing) {
          const other = createWagerFrozenD1Store(db, { writeGuards, now });
          expect(await reserve(other, "9".repeat(64))).toBe(2);
        }
        const sendId = command.reservationOperationIdsByUid[sender]!.send;
        expect(await reserve(frozen, sendId)).toBe(0);
        expect(observed.errors.map(classifyD1Failure)).toEqual([
          "wager-frozen-conflict",
        ]);
        expect(await frozen.read(sender, sendId)).toMatchObject({
          operation: { status: "consumed" },
          frozen: { dust: existing ? 2 : 0 },
        });
        const closed = await frozen.readBalance(sender);
        expect(closed.revision).toBe(existing ? 2 : 1);
        await live.prepareSettlement(id, command);
        expect(await frozen.readBalance(sender)).toEqual(closed);
        expect(await live.readWagerSnapshot(id)).toEqual({
          wager: null,
          resolutionMarker: true,
        });
      });
    },
  );
  it("rolls the marker and both balance revisions back if the legacy send fence fails", async () => {
    await withWriter(async (writeGuards) => {
      const id = key("empty-rollback");
      const live = createWagerStateRepository(db, { writeGuards, now });
      const frozen = createWagerFrozenD1Store(db, { writeGuards, now });
      const command = await buildWagerClaim(
        id,
        {
          winnerUid: "rollback-host",
          loserUid: "rollback-guest",
        },
        now(),
      );
      await db
        .prepare(
          `CREATE TRIGGER interrupt_empty_close BEFORE INSERT ON wager_frozen_operations_canonical
         WHEN NEW.player_uid = 'rollback-guest' BEGIN SELECT RAISE(ABORT, 'interrupted'); END`,
        )
        .run();
      try {
        await expect(live.prepareSettlement(id, command)).rejects.toThrow(
          "interrupted",
        );
      } finally {
        await db.prepare("DROP TRIGGER interrupt_empty_close").run();
      }
      expect(await live.readWagerSnapshot(id)).toEqual({
        wager: null,
        resolutionMarker: null,
      });
      for (const [uid, ids] of Object.entries(
        command.reservationOperationIdsByUid,
      )) {
        expect((await frozen.readBalance(uid)).revision).toBe(0);
        expect((await frozen.read(uid, ids.send)).operation.status).toBe(
          "absent",
        );
      }
      expect(await live.prepareSettlement(id, command)).toEqual({
        wager: null,
        resolutionMarker: true,
      });
      for (const [uid, ids] of Object.entries(
        command.reservationOperationIdsByUid,
      ))
        expect((await frozen.read(uid, ids.send)).operation.status).toBe(
          "consumed",
        );
    });
  });
  it("prevents a racing first proposal from reopening an empty completed match", async () => {
    await withWriter(async (writeGuards) => {
      const id = key("close-racing-send");
      const live = createWagerStateRepository(db, { writeGuards, now });
      const observed = observeD1FailureDatabase(db, {
        beforeBatch: async (attempt) => {
          if (attempt === 1) await live.prepareSettlement(id, claim);
        },
      });
      const writer = createWagerStateRepository(observed.database, {
        writeGuards,
        now,
      });
      expect(await writer.sendProposal(id, proposal())).toEqual({
        committed: false,
        decision: "unavailable",
        value: null,
      });
      expect(await live.readWagerSnapshot(id)).toEqual({
        wager: null,
        resolutionMarker: true,
      });
      expect(observed.batches).toHaveLength(1);
    });
  });
  it("closes a first proposal committed just before the settlement batch", async () => {
    await withWriter(async (writeGuards) => {
      const id = key("send-racing-close");
      const live = createWagerStateRepository(db, { writeGuards, now });
      const observed = observeD1FailureDatabase(db, {
        beforeBatch: async (attempt) => {
          if (attempt === 1) await live.sendProposal(id, proposal());
        },
      });
      const writer = createWagerStateRepository(observed.database, {
        writeGuards,
        now,
      });
      expect(await writer.prepareSettlement(id, claim)).toMatchObject({
        resolutionMarker: null,
        wager: {
          state: "settling",
          settlement: { kind: "proposals", state: "pending" },
          proposals: { host: { material: "dust" } },
        },
      });
      expect(observed.sessions).toHaveLength(0);
      expect(observed.batches).toHaveLength(1);
    });
  });
  it.each(["send", "accept"] as const)(
    "cannot publish an in-flight %s after the settlement batch closes its proposal",
    async (action) => {
      await withWriter(async (writeGuards) => {
        const id = key(`closing-${action}`);
        const live = createWagerStateRepository(db, { writeGuards, now });
        const host = proposal();
        await live.sendProposal(id, host);
        const observed = observeD1FailureDatabase(db, {
          beforeBatch: async (attempt) => {
            if (attempt !== 1) throw new Error("unexpected-write-retry");
            expect(
              (await live.prepareSettlement(id, claim)).wager,
            ).toMatchObject({
              state: "settling",
              agreed: null,
              settlement: { kind: "proposals" },
            });
          },
        });
        const writer = createWagerStateRepository(observed.database, {
          writeGuards,
          now,
        });
        const guest = {
          ...proposal("guest"),
          selfAdjustmentOperationId: "9".repeat(64),
          reservationOperationId: claim.reservationOperationIdsByUid.guest.send,
        };
        const result =
          action === "send"
            ? await writer.sendProposal(id, {
                ...guest,
                opponentProposal: { ...host, count: host.reservedCount },
              })
            : await writer.acceptProposal(id, {
                ...guest,
                proposedCount: host.reservedCount,
                acceptedCount: host.reservedCount,
                opponentProposalOperationId: host.operationId,
                opponentReservationOperationId: host.reservationOperationId,
                ownProposalOperationId: "",
                ownReservationOperationId: "",
                ownCount: 0,
                hasOwnProposal: false,
                ownMaterial: "",
                proposerAdjustmentOperationId:
                  guest.opponentAdjustmentOperationId,
              });
        expect(result.committed).toBe(false);
        expect(result.value).toMatchObject({
          state: "settling",
          agreed: null,
          settlement: { kind: "proposals" },
        });
        expect(observed.errors.map(classifyD1Failure)).toEqual([
          "wager-state-conflict",
        ]);
        const store = createWagerStateD1Store(db);
        const before = await store.read(id);
        expect(before.revision).toBe(2);
        expect(
          (await live.prepareSettlement(id, { ...claim, now: claim.now + 5 }))
            .wager,
        ).toEqual(before.wager);
        expect(await store.read(id)).toEqual(before);
      });
    },
  );
  it("does not rewrite a proposal carrying an unrelated reservation", async () => {
    await withWriter(async (writeGuards) => {
      const id = key("bad-proposal");
      const live = createWagerStateRepository(db, { writeGuards, now });
      await live.sendProposal(id, {
        ...proposal(),
        reservationOperationId: "0".repeat(64),
      });
      const store = createWagerStateD1Store(db);
      const before = await store.read(id);
      await expect(live.prepareSettlement(id, claim)).rejects.toThrow(
        "wager-reservation-lineage-invalid",
      );
      expect(await store.read(id)).toEqual(before);
    });
  });
  it("retains the original proposal claim after losing the cutoff acknowledgement", async () => {
    await withWriter(async (writeGuards) => {
      const id = key("lost-proposal-closure");
      const live = createWagerStateRepository(db, { writeGuards, now });
      const store = createWagerStateD1Store(db);
      await live.sendProposal(id, proposal());
      const writer = createWagerStateRepository(responseLost(db), {
        writeGuards,
        now,
      });
      await expect(writer.prepareSettlement(id, claim)).rejects.toThrow(
        "response-lost-after-commit",
      );
      const pending = await store.read(id);
      expect(pending.wager?.settlement).toMatchObject({
        kind: "proposals",
        state: "pending",
        claimedAtMs: claim.now,
        operationId: claim.operationId,
      });
      await live.prepareSettlement(id, { ...claim, now: claim.now + 100 });
      expect(await store.read(id)).toEqual(pending);
    });
  });
  it("stops after 25 wager-state conflicts without notifying or changing state", async () => {
    await withWriter(async (writeGuards) => {
      const observed = observeD1FailureDatabase(db);
      const notices: boolean[] = [];
      const writer = createWagerStateRepository(observed.database, {
        writeGuards: () => [
          ...writeGuards(),
          db.prepare(
            "INSERT INTO wager_state_revision_guards (singleton) VALUES (0)",
          ),
        ],
        now,
        notify: async (_id, committed) => {
          notices.push(committed);
        },
      });
      const id = key("retry-exhaustion");
      await expect(writer.sendProposal(id, proposal())).rejects.toThrow(
        "wager-state-conflict",
      );
      expect(observed.sessions).toHaveLength(25);
      expect(observed.batches).toHaveLength(25);
      expect(observed.errors.map(classifyD1Failure)).toEqual(
        Array(25).fill("wager-state-conflict"),
      );
      expect(notices).toEqual([]);
      expect((await createWagerStateD1Store(db).read(id)).revision).toBe(0);
    });
  });
  it("stops cancelled conflict retries before another read or notification", async () => {
    await withWriter(async (writeGuards) => {
      const id = key("retry-cancelled");
      const controller = new AbortController();
      const reason = new Error("cancelled-after-conflict");
      const live = createWagerStateRepository(db, { writeGuards, now });
      const observed = observeD1FailureDatabase(db, {
        beforeBatch: async () => {
          await live.sendProposal(id, proposal("guest"));
          controller.abort(reason);
        },
      });
      const notices: boolean[] = [];
      const writer = createWagerStateRepository(observed.database, {
        writeGuards,
        now,
        notify: async (_id, committed) => {
          notices.push(committed);
        },
      });
      await expect(
        writer.sendProposal(id, proposal(), controller.signal),
      ).rejects.toBe(reason);
      expect(observed.sessions).toHaveLength(1);
      expect(observed.batches).toHaveLength(1);
      expect(notices).toEqual([]);
      expect(Object.keys((await live.readWager(id))!.proposals)).toEqual([
        "guest",
      ]);
    });
  });
  it("keeps admission guards in completion and invalidates uncertain commits", async () => {
    await withWriter(async (writeGuards) => {
      const writer = createWagerStateRepository(db, { writeGuards, now });
      const id = key("rejected");
      await writer.sendProposal(id, proposal());
      const claimed = await writer.claimSettlement(id, claim);
      const settlement = readStoredSettlement(claimed.value)!;
      const observed = observeD1FailureDatabase(db);
      const rejected = createWagerStateRepository(observed.database, {
        writeGuards: () => [
          ...writeGuards(),
          db.prepare(
            "INSERT INTO wager_state_write_guards (singleton) VALUES (0)",
          ),
        ],
        now,
      });
      await expect(
        rejected.completeSettlement(id, {
          settlement,
          completedAtMs: now(),
          insufficientMaterials: false,
        }),
      ).rejects.toThrow();
      expect(observed.batches).toHaveLength(1);
      expect(observed.errors).toHaveLength(1);
      expect(classifyD1Failure(observed.errors[0])).toBe("guard");
      expect((await writer.readWagerSnapshot(id)).resolutionMarker).toBeNull();
      expect((await writer.readWager(id))!.settlement).toMatchObject({
        state: "pending",
      });
      const notices: boolean[] = [];
      const uncertain = createWagerStateRepository(responseLost(db), {
        writeGuards,
        now,
        notify: async (_id, committed) => {
          notices.push(committed);
        },
      });
      await expect(
        uncertain.completeSettlement(id, {
          settlement,
          completedAtMs: now() + 1,
          insufficientMaterials: false,
        }),
      ).rejects.toThrow("response-lost-after-commit");
      expect((await writer.readWagerSnapshot(id)).resolutionMarker).toBe(true);
      expect((await writer.readWager(id))!.settlement).toMatchObject({
        state: "completed",
      });
      expect(notices).toEqual([false]);
      expect(
        await writer.completeSettlement(id, {
          settlement,
          completedAtMs: now() + 2,
          insufficientMaterials: false,
        }),
      ).toMatchObject({ committed: false });
    });
  });
  it("does not treat a frozen-balance conflict as a wager-state conflict", async () => {
    await withWriter(async (writeGuards) => {
      const observed = observeD1FailureDatabase(db);
      const notices: boolean[] = [];
      const writer = createWagerStateRepository(observed.database, {
        writeGuards: () => [
          ...writeGuards(),
          db.prepare(
            `INSERT INTO wager_frozen_balances_canonical
             (player_uid, frozen_json, revision, updated_at_ms)
             VALUES ('foreign-conflict', '{"dust":0,"slime":0,"gum":0,"metal":0,"ice":0}', 0, 0)`,
          ),
        ],
        now,
        notify: async (_id, committed) => {
          notices.push(committed);
        },
      });
      await expect(
        writer.sendProposal(key("foreign-conflict"), proposal()),
      ).rejects.toThrow("wager_frozen_revision_guard");
      expect(observed.batches).toHaveLength(1);
      expect(observed.errors).toHaveLength(1);
      expect(classifyD1Failure(observed.errors[0])).toBe(
        "wager-frozen-conflict",
      );
      expect(notices).toEqual([false]);
      expect(
        (await createWagerStateD1Store(db).read(key("foreign-conflict")))
          .revision,
      ).toBe(0);
    });
  });
  it("fences settlement completion by operation and fingerprint without changing either record", async () => {
    await withWriter(async (writeGuards) => {
      const writer = createWagerStateRepository(db, { writeGuards, now });
      const id = key("fenced");
      await writer.sendProposal(id, proposal());
      const claimed = await writer.claimSettlement(id, claim);
      const settlement = readStoredSettlement(claimed.value)!;
      for (const wrong of [
        { ...settlement, operationId: "wrong" },
        { ...settlement, fingerprint: "wrong" },
      ])
        await expect(
          writer.completeSettlement(id, {
            settlement: wrong,
            completedAtMs: now(),
            insufficientMaterials: false,
          }),
        ).rejects.toThrow("wager-settlement-unavailable");
      expect(await writer.readWager(id)).toEqual(claimed.value);
      expect((await writer.readWagerSnapshot(id)).resolutionMarker).toBeNull();
    });
  });
  it("notifies rooms on confirmed and ambiguous writes while reads and no-ops remain quiet", async () => {
    await withWriter(async (writeGuards) => {
      const notices: string[] = [];
      const notifyingEnv = {
        ...env,
        INVITE_REACTIONS: {
          getByName: (inviteId: string) => ({
            notifyWagersChanged: async () => {
              notices.push(inviteId);
            },
          }),
        },
      } as unknown as Env;
      const notify = (inviteId: string) =>
        notifyInviteRooms(
          notifyingEnv,
          [inviteId],
          "notifyWagersChanged",
          "invite_wagers_notify_failed",
        );
      const id = key("notified");
      const writer = createWagerStateRepository(db, {
        writeGuards,
        now,
        notify,
      });
      await writer.sendProposal(id, proposal());
      expect(notices.splice(0)).toEqual([id.inviteId]);
      await writer.readWager(id);
      await writer.sendProposal(id, proposal());
      expect(notices).toEqual([]);
      const uncertain = createWagerStateRepository(responseLost(db), {
        writeGuards,
        now,
        notify,
      });
      await expect(
        uncertain.removeProposal(id, {
          proposalUid: "host",
          operationId: "9".repeat(64),
          expectedReservationOperationId: proposal().reservationOperationId,
        }),
      ).rejects.toThrow("response-lost-after-commit");
      expect(notices.splice(0)).toEqual([id.inviteId]);
      expect(
        (await writer.readWager(id))!.proposalRemovalOperations,
      ).toHaveProperty("9".repeat(64));
      const unreadableDb = new Proxy(db, {
        get(target, property) {
          if (property === "withSession")
            return () => {
              throw new Error("read-unavailable");
            };
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      await expect(
        createWagerStateRepository(unreadableDb, {
          writeGuards,
          now,
          notify,
        }).sendProposal(key("unreadable"), proposal()),
      ).rejects.toThrow("read-unavailable");
      expect(notices).toEqual([]);
    });
  });
  it("preserves confirmed writes and original errors when cancellation or notification failure follows a commit", async () => {
    await withWriter(async (writeGuards) => {
      const controller = new AbortController();
      const notices: boolean[] = [];
      const notify = async (_id: string, committed: boolean) => {
        notices.push(committed);
        throw new Error("notification-unavailable");
      };
      const connection = new Proxy(db, {
        get(target, property) {
          if (property === "batch")
            return async (statements: D1PreparedStatement[]) => {
              const result = await target.batch(statements);
              controller.abort(new Error("cancelled-after-commit"));
              return result;
            };
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const id = key("notification-failure");
      const writer = createWagerStateRepository(connection, {
        writeGuards,
        now,
        notify,
      });
      await expect(
        writer.sendProposal(id, proposal(), controller.signal),
      ).resolves.toMatchObject({ committed: true });
      const failure = new Error("response-lost-after-commit");
      const uncertain = createWagerStateRepository(responseLost(db, failure), {
        writeGuards,
        now,
        notify,
      });
      await expect(
        uncertain.removeProposal(id, {
          proposalUid: "host",
          operationId: "9".repeat(64),
          expectedReservationOperationId: proposal().reservationOperationId,
        }),
      ).rejects.toBe(failure);
      expect(notices).toEqual([true, false]);
      expect(
        (await writer.readWager(id))!.proposalRemovalOperations,
      ).toHaveProperty("9".repeat(64));
    });
  });
});
it("requires verified activation and permanently fences legacy default-epoch writers", async () => {
  const activationDb = env.PROFILE_GAMES_DB;
  await applyRetiredProfileMigrations(
    activationDb,
    preCleanupTestMigrations(migrations),
    "b".repeat(64),
    { activateWagerState: false },
  );
  await expect(
    createWagerStateD1Store(activationDb).readInvite("activation-test"),
  ).rejects.toThrow("wager-state-not-activated");
  await activationDb.batch([
    activationDb.prepare(
      "UPDATE profile_canonical_control SET state = 'frozen' WHERE singleton = 1",
    ),
    activationDb.prepare(
      "UPDATE wager_reservation_runtime_control SET storage_mode = 'frozen', freeze_generation = freeze_generation + 1 WHERE singleton = 1",
    ),
  ]);
  await expect(
    activationDb
      .prepare(
        "UPDATE wager_state_activation SET activation_epoch = 1 WHERE singleton = 1",
      )
      .run(),
  ).rejects.toThrow("wager state import is not verified");
  await activationDb
    .prepare(
      `UPDATE wager_state_activation SET activation_epoch = 1,
       source_digest = ?, import_digest = ?, baseline_digest = ?, verified_baseline_digest = ?,
       source_wager_count = 0, source_marker_count = 0, source_row_count = 0, imported_row_count = 0,
       verified_freeze_generation = (SELECT freeze_generation FROM wager_reservation_runtime_control WHERE singleton = 1),
       verified_at_ms = 1, activated_at_ms = 2, candidate_version_id = 'final-candidate'
     WHERE singleton = 1`,
    )
    .bind(...Array<string>(4).fill("b".repeat(64)))
    .run();
  await expect(
    createWagerStateD1Store(activationDb).readInvite("activation-test"),
  ).resolves.toEqual([]);
  await expect(
    activationDb
      .prepare(
        "UPDATE wager_state_activation SET activation_epoch = 0 WHERE singleton = 1",
      )
      .run(),
  ).rejects.toThrow("wager state activation is immutable");
  await activationDb.batch([
    activationDb.prepare(
      "UPDATE wager_reservation_runtime_control SET storage_mode = 'd1' WHERE singleton = 1",
    ),
    activationDb.prepare(
      "UPDATE profile_canonical_control SET state = 'active' WHERE singleton = 1",
    ),
  ]);
  await expect(
    activationDb
      .prepare(
        `INSERT INTO wager_reservation_write_admissions
       (admission_id, freeze_generation, kind, created_at_ms, expires_at_ms)
     SELECT 'legacy', freeze_generation, 'legacy-binary', 1, 100
     FROM wager_reservation_runtime_control WHERE singleton = 1`,
      )
      .run(),
  ).rejects.toThrow("wager state writer epoch is unsupported");
  const admission = await acquireWagerReservationAdmission(
    activationDb,
    "new-binary",
    now(),
  );
  expect(
    await activationDb
      .prepare(
        "SELECT writer_epoch FROM wager_reservation_write_admissions WHERE admission_id = ?",
      )
      .bind(admission.admissionId)
      .first("writer_epoch"),
  ).toBe(1);
  await releaseWagerReservationAdmission(activationDb, admission);
});
