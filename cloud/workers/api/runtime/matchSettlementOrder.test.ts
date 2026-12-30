import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { Game } from "mons-rules";
import {
  MatchCompletionOutbox,
  type CompletionReceipt,
} from "../src/matchCompletionOutbox.ts";
import type { MatchCompletion } from "../src/matchCompletion.ts";
import { CompletionReviewRequired } from "../src/matchCompletionReview.ts";
import { selectScoreGame } from "../src/ratingPlan.ts";
import { MatchStateStore } from "../src/matchStateStore.ts";
import { historyPage } from "../src/matchFinalization.ts";
import { matchDocumentFixture } from "../test/matchRecordFixture.ts";
import { timerClaimFixture } from "../test/matchClaimFixture.ts";
import { inviteDocumentFixture } from "../test/inviteDocumentFixture.ts";
import {
  canonicalMatchRpc,
  evictCanonicalMatchRoom,
  runInCanonicalMatchRoom,
  runCanonicalMatchAlarm,
  runInCanonicalMatchWriterFixture as withWriter,
} from "./canonicalMatchTestFixture.ts";
import { admittedApplicationRoom } from "./applicationRoomFixture.ts";

const start = 2_000_000_000_000;
const hostId = "host";
const guestId = "guest";
const fen = new Game().toFen();

function fixture() {
  const inviteId = "auto_" + crypto.randomUUID().slice(0, 11);
  const room = env.INVITE_REACTIONS.getByName(inviteId);
  function receipt(index: number): CompletionReceipt {
    return {
      inviteId,
      matchId: index ? inviteId + index : inviteId,
      epoch: 1,
      revision: 2,
      winnerUid: index % 2 ? hostId : guestId,
      loserUid: index % 2 ? guestId : hostId,
      completedAtMs: start,
    };
  }
  function match(row: CompletionReceipt): MatchCompletion {
    return {
      ...row,
      hostId,
      guestId,
      invite: inviteDocumentFixture({ hostId, guestId, eventId: "event" }),
      hostMatch: matchDocumentFixture({
        color: "white",
        fen,
        status: row.loserUid === hostId ? "surrendered" : "active",
      }),
      guestMatch: matchDocumentFixture({
        color: "black",
        fen,
        status: row.loserUid === guestId ? "surrendered" : "active",
      }),
    };
  }
  return { room, inviteId, receipt, match };
}

async function seedLegacyRounds(
  storage: DurableObjectStorage,
  inviteId: string,
  count: number,
) {
  const ids = Array.from({ length: count }, (_, index) =>
    index ? inviteId + index : inviteId,
  );
  const store = new MatchStateStore(storage, { now: () => start });
  storage.sql.exec(
    "INSERT INTO match_state_source_canonical(singleton, invite_id, active_epoch) VALUES (1, ?, 1)",
    inviteId,
  );
  storage.sql.exec(
    "INSERT INTO match_state_revisions_canonical(match_id,revision) SELECT value, 2 FROM json_each(?)",
    JSON.stringify(ids),
  );
  storage.sql.exec(
    "INSERT INTO match_state_timer_cohorts_canonical SELECT value, 'local', 1 FROM json_each(?)",
    JSON.stringify(ids),
  );
  for (const [playerId, color, status] of [
    [hostId, "white", "surrendered"],
    [guestId, "black", "active"],
  ] as const) {
    storage.sql.exec(
      "INSERT INTO match_state_records_canonical(match_id, player_id, value_json) SELECT value, ?, ? FROM json_each(?)",
      playerId,
      JSON.stringify(matchDocumentFixture({ color, fen, status })),
      JSON.stringify(ids),
    );
  }
  await store.createRecords({
    inviteId,
    epoch: 1,
    records: [
      {
        matchId: inviteId + count,
        playerId: hostId,
        marker: "new-round",
        value: matchDocumentFixture({ color: "white", fen }),
      },
    ],
  });
  expect(
    storage.sql
      .exec("SELECT COUNT(*) AS n FROM match_completions_canonical")
      .one().n,
  ).toBe(0);
  expect(store.completions.nextAt()).toBe(start);
  const rematches = {
    state: "open",
    indices: ids.slice(1).map((_, i) => i + 1),
  };
  const invite = inviteDocumentFixture({
    kind: "automatch",
    hostId,
    guestId,
    hostRematches: rematches,
    guestRematches: rematches,
  });
  return { ids, store, invite };
}

it("restarts a long recovery in bounded pages without losing a rating or holding back payouts", async () => {
  const { room, inviteId, match } = fixture();
  let now = start;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const rated: string[] = [],
    paid: string[] = [];
  try {
    const { ids, invite } = await withWriter(room, async (_, { storage }) => {
      const { ids, invite, store } = await seedLegacyRounds(
        storage,
        inviteId,
        120,
      );
      const cursor = store.completions.dueHistory()!;
      expect(await store.completions.claimHistory(cursor)).toBe(true);
      expect(await store.completions.claimHistory(cursor)).toBe(false);
      expect(store.completions.nextAt()).toBe(start + 1000);
      return { ids, invite };
    });
    now += 1000;
    let passes = 0;
    const install = async () => {
      await evictCanonicalMatchRoom(room);
      await runInCanonicalMatchRoom(room, (instance) => {
        const outbox = (instance as unknown as { matchState: MatchStateStore })
          .matchState.completions;
        Object.assign(instance, {
          inviteReader: async () => invite,
          dispatchCompletions: (
            batch: ReturnType<MatchCompletionOutbox["dueBatch"]>,
          ) =>
            outbox.dispatch(
              {
                read: async (row) => match(row),
                ratings: async (row) => {
                  rated.push(row.matchId);
                },
                wagers: async (row) => {
                  paid.push(row.matchId);
                },
                event: async () => {},
              },
              batch,
            ),
        });
      });
    };
    await install();
    let count = 0;
    while (passes < 32) {
      const previousRatings = rated.length,
        previousPayouts = paid.length;
      expect(await runCanonicalMatchAlarm(room)).toBe(true);
      passes++;
      const due = await runInCanonicalMatchRoom(
        room,
        (instance, { storage }) => {
          const recovered = Number(
            storage.sql
              .exec("SELECT COUNT(*) AS n FROM match_completions_canonical")
              .one().n,
          );
          expect(recovered - count).toBeLessThanOrEqual(8);
          count = recovered;
          return (
            instance as unknown as { matchState: MatchStateStore }
          ).matchState.completions.nextAt();
        },
      );
      expect(rated.length - previousRatings).toBeLessThanOrEqual(8);
      expect(paid.length - previousPayouts).toBeLessThanOrEqual(8);
      if (passes === 1) {
        expect(paid).toHaveLength(8);
        expect(rated).toHaveLength(0);
        await install();
      }
      if (due === null) break;
      now = Math.max(due, now);
    }
    expect(passes).toBeLessThanOrEqual(30);
    expect(rated).toEqual(ids);
    expect(paid).toHaveLength(ids.length);
    expect(new Set(paid)).toEqual(new Set(ids));
    await runInCanonicalMatchRoom(room, (_, { storage }) => {
      const evidence = storage.sql
        .exec(
          `SELECT MAX(json_array_length(evidence_json,'$.revisions')) AS n
        FROM timer_handoff_writer_outcomes WHERE mutation_id LIKE 'alarm:%'`,
        )
        .one();
      expect(evidence.n).toBeLessThanOrEqual(9);
    });
  } finally {
    clock.mockRestore();
    await runInCanonicalMatchRoom(room, (_, { storage }) =>
      storage.deleteAlarm(),
    );
  }
});

it.each(["import", "conflict"] as const)(
  "stops at an older %s without discarding newer verified results",
  async (kind) => {
    const { room, inviteId } = fixture();
    await withWriter(room, async (_, { storage }) => {
      const { invite, store } = await seedLegacyRounds(storage, inviteId, 3);
      if (kind === "import")
        storage.sql.exec(
          "DELETE FROM match_state_revisions_canonical WHERE match_id = ?",
          inviteId,
        );
      else
        storage.sql.exec(
          "INSERT INTO match_state_claims_canonical(match_id, value_json) VALUES (?, ?)",
          inviteId,
          JSON.stringify(
            timerClaimFixture({
              inviteId,
              playerId: hostId,
              opponentId: guestId,
            }),
          ),
        );
      const cursor = store.completions.dueHistory()!;
      expect(await store.completions.claimHistory(cursor)).toBe(true);
      await store.recoverHistory(cursor, historyPage(cursor, invite));
      expect(store.completions.has(inviteId)).toBe(kind === "conflict");
      expect(
        storage.sql
          .exec(
            "SELECT review_match_id, next_at_ms FROM match_completion_recovery_canonical",
          )
          .one(),
      ).toEqual({
        review_match_id: kind === "conflict" ? inviteId : null,
        next_at_ms: null,
      });
      expect(
        storage.sql
          .exec(
            "SELECT round_index,ratings FROM match_completions_canonical ORDER BY round_index",
          )
          .toArray(),
      ).toEqual([
        ...(kind === "conflict" ? [{ round_index: 0, ratings: 0 }] : []),
        { round_index: 1, ratings: 1 },
        { round_index: 2, ratings: 2 },
      ]);
      await storage.deleteAlarm();
    });
  },
);

it.each(["create", "cold sync", "surrender", "ratings", "wagers"] as const)(
  "recovers missing pre-upgrade rounds oldest first on %s",
  async (trigger) => {
    const settlement = trigger === "ratings" || trigger === "wagers";
    const { room, inviteId, receipt, match } = fixture();
    const current = receipt(3);
    const order = [inviteId, inviteId + "1", current.matchId];
    const invite = inviteDocumentFixture({
      hostId,
      guestId,
      kind: "automatch",
      hostRematches: "1;3",
      guestRematches: "1;3",
    });
    const records = (matchId: string) =>
      [hostId, guestId].map((playerId, side) => ({
        playerId,
        matchId,
        marker: playerId,
        value: matchDocumentFixture({ color: side ? "black" : "white", fen }),
      }));
    const request = {
      inviteId,
      epoch: 1,
      matchId: current.matchId,
      playerId: hostId,
      opponentId: guestId,
    };
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      await withWriter(room, async (_, { storage }) => {
        const store = new MatchStateStore(storage, { now: () => start });
        const rounds = trigger === "create" ? order.slice(0, 2) : order;
        await store.createRecords({
          inviteId,
          epoch: 1,
          records: rounds.flatMap(records),
        });
        storage.sql.exec("DELETE FROM match_completion_recovery_canonical");
        await storage.deleteAlarm();
        for (let i = 0; i < (settlement ? 3 : 2); i++) {
          const { matchId, loserUid } = i === 2 ? current : receipt(i);
          storage.sql.exec(
            "UPDATE match_state_records_canonical SET value_json = json_set(value_json, '$.status', 'surrendered') WHERE match_id = ? AND player_id = ?",
            matchId,
            loserUid,
          );
          storage.sql.exec(
            "UPDATE match_state_revisions_canonical SET revision = 2 WHERE match_id = ?",
            matchId,
          );
        }
        expect(store.completions.nextAt()).toBeNull();
      });
      await evictCanonicalMatchRoom(room);
      if (trigger === "cold sync" || settlement) {
        await runInCanonicalMatchRoom(room, (instance) => {
          const inviteReader = async () => invite;
          Object.assign(instance, { inviteReader });
        });
      }
      if (trigger === "cold sync") {
        expect(
          await admittedApplicationRoom(room).readMatches(
            inviteId,
            current.matchId,
          ),
        ).toMatchObject({ status: "ok" });
      }
      if (settlement) {
        const rpc = canonicalMatchRpc(env, inviteId);
        expect(
          await rpc.readCanonicalMatchPair({
            ...request,
            forSettlement: trigger,
          }),
        ).toMatchObject({
          ok: true,
          value: { settlementDisposition: "waiting" },
        });
      }
      await withWriter(room, async (_, { storage }) => {
        const store = new MatchStateStore(storage, { now: () => start });
        if (trigger === "create") {
          const failing = new MatchStateStore(storage, {
            now: () => start,
            scheduleAlarm: async () => {
              throw new Error("alarm-failed");
            },
          });
          const creation = {
            inviteId,
            epoch: 1,
            records: records(current.matchId),
          };
          await expect(failing.createRecords(creation)).rejects.toThrow(
            "alarm-failed",
          );
          expect(store.completions.nextAt()).toBeNull();
          expect(store.readPair(request).revision).toBe(0);
          await store.createRecords(creation);
        }
        if (trigger === "create" || trigger === "cold sync") {
          expect(store.completions.nextAt()).toBe(start);
          expect(store.completions.has(current.matchId)).toBe(false);
        }
        await store.surrender({
          inviteId,
          epoch: 1,
          matchId: current.matchId,
          playerId: current.loserUid,
        });
        expect(store.completions.has(inviteId)).toBe(false);
        expect(store.completions.ratingDisposition(current.matchId)).toBe(
          "waiting",
        );
        const cursor = store.completions.dueHistory();
        expect(cursor?.anchor).toBe(3);
        expect(await store.completions.claimHistory(cursor!)).toBe(true);
        await store.recoverHistory(cursor!, historyPage(cursor!, invite));
        expect(store.completions.has(inviteId)).toBe(true);
        for (const i of [1, 0]) {
          const { matchId, loserUid } = receipt(i);
          await store.surrender({
            inviteId,
            epoch: 1,
            matchId,
            playerId: loserUid,
          });
        }
        expect(
          storage.sql
            .exec(
              "SELECT match_id, ratings, wagers, revision FROM match_completions_canonical ORDER BY round_index",
            )
            .toArray(),
        ).toEqual(
          order.map((match_id, i) => ({
            match_id,
            ratings: i ? 2 : 1,
            wagers: 1,
            revision: 2,
          })),
        );
        expect(await storage.getAlarm()).toBe(start);
        await storage.deleteAlarm();
        const ratings: string[] = [],
          payouts: string[] = [];
        await store.completions.dispatch({
          read: async (row) => match(row),
          ratings: async (row) => {
            ratings.push(row.matchId);
          },
          wagers: async (row) => {
            payouts.push(row.matchId);
          },
          event: async () => {},
        });
        expect(ratings).toEqual(order);
        expect(payouts).toEqual(order);
        expect(store.completions.nextAt()).toBeNull();
      });
    } finally {
      clock.mockRestore();
      await runInCanonicalMatchRoom(room, (_, { storage }) =>
        storage.deleteAlarm(),
      );
    }
  },
);

it("survives eviction with only the oldest rating runnable, including on the legacy RPC", async () => {
  const { room, inviteId, receipt } = fixture();
  const pair = {
    inviteId,
    epoch: 1,
    matchId: inviteId + "1",
    playerId: hostId,
    opponentId: guestId,
  };
  await withWriter(room, async (_, { storage }) => {
    const store = new MatchStateStore(storage, { now: () => start });
    for (let i = 0; i < 2; i++) {
      const { matchId, loserUid } = receipt(i);
      await store.createRecords({
        inviteId,
        epoch: 1,
        records: [
          {
            playerId: hostId,
            matchId,
            marker: "host",
            value: matchDocumentFixture({ color: "white", fen }),
          },
          {
            playerId: guestId,
            matchId,
            marker: "guest",
            value: matchDocumentFixture({ color: "black", fen }),
          },
        ],
      });
      await store.surrender({
        inviteId,
        matchId,
        epoch: 1,
        playerId: loserUid,
      });
    }
    expect(store.completions.ratingDisposition(inviteId)).toBeUndefined();
    expect(await storage.getAlarm()).toBe(start);
  });
  await evictCanonicalMatchRoom(room);
  const rpc = canonicalMatchRpc(env, inviteId);
  for (const matchId of [inviteId, pair.matchId]) {
    const result = await rpc.readCanonicalMatchPair({
      ...pair,
      matchId,
      forRating: true,
    });
    expect(result).toMatchObject({
      ok: true,
      value: { ratingDisposition: "waiting" },
    });
  }
  const read = await rpc.readCanonicalMatchPair(pair);
  expect(read.ok && read.value).not.toHaveProperty("ratingDisposition");
  expect(read.ok && read.value).not.toHaveProperty("settlementDisposition");
  await withWriter(room, (_, { storage }) => storage.deleteAlarm());
});

it("keeps imports outside automatic settlement and reports review per destination", async () => {
  const { room, inviteId, match } = fixture();
  const pair = {
    inviteId,
    matchId: inviteId,
    epoch: 1,
    playerId: hostId,
    opponentId: guestId,
  };
  const rpc = canonicalMatchRpc(env, inviteId);
  const read = (forSettlement: "ratings" | "wagers") =>
    rpc.readCanonicalMatchPair({ ...pair, forSettlement });
  await withWriter(room, async (_, { storage }) => {
    await seedLegacyRounds(storage, inviteId, 1);
    storage.sql.exec("DELETE FROM match_completion_recovery_canonical");
    storage.sql.exec(
      "DELETE FROM match_state_revisions_canonical WHERE match_id = ?",
      inviteId,
    );
    await storage.deleteAlarm();
  });
  for (const destination of ["ratings", "wagers"] as const) {
    const result = await read(destination);
    expect(result).toMatchObject({ ok: true, value: { revision: 0 } });
    expect(result.ok && result.value).not.toHaveProperty("forSettlement");
    expect(result.ok && result.value).not.toHaveProperty(
      "settlementDisposition",
    );
  }
  await withWriter(room, async (_, { storage }) => {
    expect(await storage.getAlarm()).toBeNull();
    storage.sql.exec(
      "INSERT INTO match_state_revisions_canonical(match_id,revision) VALUES (?, 2)",
      inviteId,
    );
  });
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    expect(await read("wagers")).toMatchObject({
      ok: true,
      value: { settlementDisposition: "waiting" },
    });
  } finally {
    clock.mockRestore();
  }
  await withWriter(room, async (_, { storage }) => {
    const store = new MatchStateStore(storage, { now: () => start });
    const saved = store.readPair(pair);
    for (const mismatch of [
      { revision: saved.revision + 1 },
      { epoch: 2 },
      { inviteId: "another" },
      { playerId: "another" },
    ])
      expect(
        store.completions.settlementDisposition(
          { ...saved, ...mismatch },
          "ratings",
        ),
      ).toBe("review");
    await storage.deleteAlarm();
    await store.completions.dispatch({
      read: async (row) => match(row),
      ratings: async () => {},
      wagers: async () => {
        throw new CompletionReviewRequired("wager-blocked");
      },
      event: async () => {},
    });
  });
  await evictCanonicalMatchRoom(room);
  expect(await read("ratings")).toMatchObject({
    ok: true,
    value: { settlementDisposition: "done" },
  });
  expect(await read("wagers")).toMatchObject({
    ok: true,
    value: { settlementDisposition: "review" },
  });
});

it.each(["reading", "delivering", "retrying"] as const)(
  "keeps the oldest outstanding rating runnable when it arrives while %s a rematch",
  async (phase) => {
    const { room, receipt, match } = fixture();
    const first = receipt(0);
    const rematch = receipt(1);
    const rated: string[] = [];
    const paid: string[] = [];
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await withWriter(room, async (_, { storage }) => {
        const store = new MatchStateStore(storage, { now: () => start });
        const queue = store.completions;
        queue.record(rematch);
        await queue.dispatch({
          read: async (row) => {
            if (phase === "reading") queue.record(first);
            return match(row);
          },
          ratings: async (row) => {
            if (phase === "reading") rated.push(row.matchId);
            else throw new Error("retry-rating");
          },
          wagers: async (row) => {
            if (phase === "delivering") queue.record(first);
            paid.push(row.matchId);
          },
          event: async () => {},
        });
        if (phase === "retrying") queue.record(first);
        expect(rated).toEqual([]);
        expect(paid).toEqual([rematch.matchId]);
        expect(queue.ratingDisposition(rematch.matchId)).toBe("waiting");
        expect(queue.nextAt()).toBe(start);
        await storage.setAlarm(start);
      });
      await evictCanonicalMatchRoom(room);
      await withWriter(room, async (_, { storage }) => {
        const queue = new MatchStateStore(storage, { now: () => start })
          .completions;
        await storage.deleteAlarm();
        await queue.dispatch({
          read: async (row) => match(row),
          ratings: async (row) => {
            rated.push(row.matchId);
          },
          wagers: async (row) => {
            paid.push(row.matchId);
          },
          event: async () => {},
        });
        expect(rated).toEqual([first.matchId, rematch.matchId]);
        expect(paid).toEqual([rematch.matchId, first.matchId]);
        expect(queue.nextAt()).toBeNull();
      });
    } finally {
      log.mockRestore();
      await withWriter(room, (_, { storage }) => storage.deleteAlarm());
    }
  },
);

it("parks permanent failures, releases the next rating, and retains other retries across eviction", async () => {
  const { room, receipt, match } = fixture();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const first = receipt(0),
    second = receipt(1);
  let clock = start;
  const ratings = vi.fn(async (value: MatchCompletion) => {
    if (value.matchId === first.matchId)
      selectScoreGame(
        { ...value.hostMatch, fen: "bad" },
        { ...value.guestMatch, fen: "bad" },
      );
  });
  const wagers = vi.fn(async (value: MatchCompletion) => {
    if (value.matchId === first.matchId)
      throw new CompletionReviewRequired("wager-blocked");
  });
  const event = vi
    .fn(async () => {})
    .mockRejectedValueOnce(new Error("offline"));
  const dispatch = () =>
    withWriter(room, async (_, { storage }) => {
      const { completions } = new MatchStateStore(storage, {
        now: () => clock,
      });
      if (clock === start) {
        completions.record(first);
        completions.record(second);
      }
      await storage.deleteAlarm();
      await completions.dispatch({
        read: async (row) => match(row),
        ratings,
        wagers,
        event,
      });
      expect(completions.ratingDisposition(first.matchId)).toBe("review");
      const saved = storage.sql
        .exec<{ review_json: string }>(
          "SELECT review_json FROM match_completions_canonical WHERE match_id = ?",
          first.matchId,
        )
        .one();
      expect(JSON.parse(saved.review_json)).toEqual({
        ratings: "unscorable",
        wagers: "wager-blocked",
      });
      return completions.nextAt();
    });
  try {
    expect(await dispatch()).toBe(start + 1000);
    expect(ratings.mock.calls.map(([value]) => value.matchId)).toEqual([
      first.matchId,
      second.matchId,
    ]);
    await evictCanonicalMatchRoom(room);
    clock += 1000;
    expect(await dispatch()).toBeNull();
    expect(event).toHaveBeenCalledTimes(3);
    expect(ratings).toHaveBeenCalledTimes(2);
    expect(wagers).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "match_completion_review",
        reason: "unscorable",
      }),
    );
  } finally {
    log.mockRestore();
    await withWriter(room, (_, { storage }) => storage.deleteAlarm());
  }
});

it.each([13, 71, 1267])(
  "preserves rating order and independent eventual delivery through generated failures (seed %i)",
  async (seed) => {
    const { room, receipt, match } = fixture();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const random = (max: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed >>> 8) % max;
    };
    try {
      await withWriter(room, async (_, { storage }) => {
        const expected = Array.from({ length: 15 }, (_, i) => receipt(i));
        const order = expected.map((row) => row.matchId);
        const delivered = {
          ratings: new Set<string>(),
          wagers: new Set<string>(),
          event: new Set<string>(),
        };
        const failures = new Map<string, number>();
        for (const { matchId } of expected)
          for (const step of ["read", "ratings", "wagers", "event"])
            failures.set(step + matchId, random(3));
        failures.set("ratings" + order[0], 7);
        failures.set("read" + order[0], 0);
        failures.set("read" + order[1], 0);
        failures.set("wagers" + order[1], 0);
        function attempt(step: string, id: string) {
          const left = failures.get(step + id)!;
          if (!left) return;
          failures.set(step + id, left - 1);
          throw new Error("unavailable");
        }
        const deliver =
          (step: keyof typeof delivered) =>
          async ({ matchId }: MatchCompletion) => {
            attempt(step, matchId);
            delivered[step].add(matchId);
          };
        const work = {
          read: async (row: CompletionReceipt) => {
            attempt("read", row.matchId);
            return match(row);
          },
          ratings: deliver("ratings"),
          wagers: deliver("wagers"),
          event: deliver("event"),
        };
        let now = start;
        const reopen = () =>
          new MatchCompletionOutbox(
            storage,
            () => now,
            async (deadline, tx) => {
              if (((await tx.getAlarm()) ?? Infinity) > deadline)
                await tx.setAlarm(deadline);
            },
          );
        const initial = reopen();
        const arrivals = [...expected];
        while (arrivals.length)
          initial.record(arrivals.splice(random(arrivals.length), 1)[0]!);
        for (let i = 0; i < 100; i++) {
          const outbox = reopen();
          const at = outbox.nextAt();
          if (at === null) break;
          now = Math.max(now, at) + random(5);
          await storage.deleteAlarm();
          await Promise.all([outbox.dispatch(work), outbox.dispatch(work)]);
          expect([...delivered.ratings]).toEqual(
            order.slice(0, delivered.ratings.size),
          );
          if (i === 0) {
            expect(delivered.wagers.has(order[1]!)).toBe(true);
            expect(delivered.ratings.size).toBe(0);
          }
          const rows = storage.sql
            .exec<{ ratings: number; wagers: number; event: number }>(
              "SELECT ratings, wagers, event FROM match_completions_canonical ORDER BY round_index",
            )
            .toArray();
          const queue = rows.map((row) => row.ratings).filter(Boolean);
          expect(queue).toEqual(
            queue.length ? [1, ...Array<number>(queue.length - 1).fill(2)] : [],
          );
          for (const step of ["ratings", "wagers", "event"] as const)
            expect(
              rows.flatMap((row, index) =>
                row[step] === 0 ? [order[index]] : [],
              ),
            ).toEqual(order.filter((id) => delivered[step].has(id)));
        }
        expect(reopen().nextAt()).toBeNull();
        for (const set of Object.values(delivered))
          expect(set.size).toBe(order.length);
        await storage.deleteAlarm();
      });
    } finally {
      log.mockRestore();
    }
  },
);
