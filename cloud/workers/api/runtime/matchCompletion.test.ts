import { env } from "cloudflare:workers";
import { Game } from "mons-rules";
import { expect, it, vi } from "vitest";
import {
  materializeMatch,
  isReadMatchSyncResponse,
} from "@mons/shared/match-sync";
import { readRoundProjection, projectRoundMove } from "../src/roundSync.ts";
import { replaySavedPositions } from "../src/matchRound.ts";
import type { CommittedMatchMove } from "../src/matchStateTypes.ts";
import {
  compactMove,
  normalizeMatchSnapshot,
} from "@mons/shared/game-sessions";
import { formatMatchTimer } from "@mons/shared/timers";
import { canonicalScoreMatchPair } from "../../../../test/fixtures/completedMatchPair.mjs";
import { inviteDocumentFixture } from "../test/inviteDocumentFixture.ts";
import { matchDocumentFixture } from "../test/matchRecordFixture.ts";
import { MatchStateStore } from "../src/matchStateStore.ts";
import { MatchEffectsDispatcher } from "../src/matchEffectsDispatcher.ts";
import type { MatchCompletion } from "../src/matchCompletion.ts";
import type { CompletionReceipt } from "../src/matchCompletionOutbox.ts";
import {
  evictCanonicalMatchRoom,
  matchEventEffectsFixture,
  runInCanonicalMatchWriterFixture as withWriter,
} from "./canonicalMatchTestFixture.ts";

const now = 2_000_000_000_000;
const white = "white-player";
const black = "black-player";

async function setup() {
  const inviteId = "auto_" + crypto.randomUUID().slice(0, 11);
  const room = env.INVITE_REACTIONS.getByName(inviteId);
  const input = { inviteId, matchId: inviteId, epoch: 1 };
  const { hostMatch, guestMatch } = canonicalScoreMatchPair({
    completed: false,
  });
  const records = [
    {
      matchId: inviteId,
      playerId: white,
      marker: "created-white",
      value: matchDocumentFixture(hostMatch),
    },
    {
      matchId: inviteId,
      playerId: black,
      marker: "created-black",
      value: matchDocumentFixture(guestMatch),
    },
  ];
  const end = canonicalScoreMatchPair().guestMatch;
  const command = await compactMove(
    {
      inviteId,
      matchId: inviteId,
      playerId: black,
      previousFlatMovesString: guestMatch.flatMovesString,
      flatMovesString: end.flatMovesString,
      fen: end.fen,
    },
    guestMatch.fen,
  );
  return {
    room,
    input,
    records,
    move: { ...command, epoch: 1, opponentId: white },
  };
}

function receipt(storage: DurableObjectStorage) {
  return storage.sql.exec("SELECT * FROM match_completions_canonical").one();
}

it("recovers a verified timeout with a copied idle-opponent marker after eviction and delivers it once", async () => {
  const { room, input, records } = await setup();
  const target = { ...input, playerId: black, opponentId: white };
  const request = { ...target, eventId: "retained-event" };
  const initial = new Game().toFen();
  for (const row of records) {
    row.value.fen = initial;
    row.value.flatMovesString = "";
  }
  let clock = now;
  const before = await withWriter(room, async (_, { storage }) => {
    const store = new MatchStateStore(storage, { now: () => clock });
    await store.createRecords({ ...input, records });
    const { timer } = await store.startTimer(target);
    storage.sql.exec(
      `INSERT INTO match_state_timer_starts_canonical
         (match_id, player_id, opponent_id, turn_number, deadline_at_ms, updated_at_ms)
       SELECT match_id, opponent_id, player_id, turn_number, deadline_at_ms, updated_at_ms
       FROM match_state_timer_starts_canonical WHERE match_id = ? AND player_id = ?`,
      input.matchId,
      black,
    );
    clock = timer.deadlineAtMs;
    expect(await store.claimTimer(request)).toEqual({ ok: true });
    const pair = store.readPair(target);
    expect(pair).toMatchObject({
      claim: { status: "claimed", timer, claimedAtMs: clock },
      opponentMatch: { timer: { state: "idle" } },
    });
    storage.sql.exec("DELETE FROM match_completions_canonical");
    return pair;
  });
  await evictCanonicalMatchRoom(room);
  await withWriter(room, async (_, { storage }) => {
    const store = new MatchStateStore(storage, { now: () => clock });
    expect(store.readPair(target).outcomeUnderReview).toBeUndefined();
    const delivered: string[] = [];
    const effects = new MatchEffectsDispatcher(store.effects, {
      now: () => clock,
      scheduleAlarm: async (at) => storage.setAlarm(at),
      deliver: async (effect) => {
        if (await store.recoverTimerEffect(effect))
          delivered.push(effect.sourceKey);
      },
    });
    await storage.deleteAlarm();
    await effects.dispatch();
    expect(receipt(storage)).toMatchObject({
      winner_uid: black,
      loser_uid: white,
      revision: before.revision,
      completed_at_ms: clock,
      ratings: 1,
      wagers: 1,
      event: 0,
      review_json: null,
    });
    const dispatch = () =>
      store.completions.dispatch({
        read: async (row) => ({
          ...row,
          hostId: white,
          guestId: black,
          hostMatch: before.opponentMatch!,
          guestMatch: before.playerMatch!,
          invite: inviteDocumentFixture({
            hostId: white,
            guestId: black,
            eventId: request.eventId,
          }),
        }),
        ratings: async () => {
          delivered.push("ratings");
        },
        wagers: async () => {
          delivered.push("wagers");
        },
        event: async () => {
          delivered.push("duplicate-event");
        },
      });
    await storage.deleteAlarm();
    await dispatch();
    expect(await store.claimTimer(request)).toEqual({ ok: true });
    await effects.dispatch();
    await dispatch();
    expect(delivered).toEqual([
      `timer:${input.inviteId}:${input.matchId}`,
      "ratings",
      "wagers",
    ]);
    expect(store.readPair(target)).toEqual(before);
    expect(store.completions.nextAt()).toBeNull();
    expect(store.effects.nextEffectAt()).toBeNull();
  });
});

const endings = [
  "score",
  "white-surrenders",
  "black-surrenders",
  "claim",
  "event",
] as const;

it.each(endings)(
  "preserves one %s result across rollback, eviction and reordered terminal commands",
  async (first) => {
    const { room, input, records, move } = await setup();
    const current = Game.fromFen(records[1]!.value.fen)!;
    records[0]!.value.timer = formatMatchTimer(current.turnNumber, now - 1);
    const pair = { ...input, playerId: white, opponentId: black };
    const event = matchEventEffectsFixture({
      ...input,
      operationId: "event-timer",
      terminalTimers: [{ matchId: input.matchId, playerId: white }],
    });
    const execute = (
      store: MatchStateStore,
      kind: (typeof endings)[number],
    ) => {
      switch (kind) {
        case "score":
          return store.move(move);
        case "white-surrenders":
        case "black-surrenders":
          return store.surrender({
            ...input,
            playerId: kind === "white-surrenders" ? white : black,
          });
        case "claim":
          return store.claimTimer(pair);
        case "event":
          return store.applyEventEffects(event);
      }
    };
    const expected =
      first === "score" || first === "white-surrenders" ? black : white;
    const sealed = await withWriter(room, async (_, { storage }) => {
      const store = new MatchStateStore(storage, { now: () => now });
      await store.createRecords({ ...input, records });
      const before = store.readPair(pair);
      const failing = new MatchStateStore(storage, {
        now: () => now,
        async scheduleAlarm(at, txn) {
          await txn.setAlarm(at);
          throw new Error("interrupted");
        },
      });
      await expect(execute(failing, first)).rejects.toThrow("interrupted");
      expect(store.readPair(pair)).toEqual(before);
      expect(store.completions.has(input.matchId)).toBe(false);
      expect(store.effects.nextEffectAt()).toBeNull();
      expect(await storage.getAlarm()).toBeNull();
      await execute(store, first);
      const completion = receipt(storage);
      expect(completion).toMatchObject({
        winner_uid: expected,
        revision: before.revision + 1,
      });
      return {
        completion,
        pair: store.readPair(pair),
        alarm: await storage.getAlarm(),
      };
    });
    await evictCanonicalMatchRoom(room);
    await withWriter(room, async (_, { storage }) => {
      let clock = now + 1;
      const store = new MatchStateStore(storage, { now: () => clock });
      const timer = (kind: (typeof endings)[number]) =>
        kind === "claim" || kind === "event";
      let seed = endings.indexOf(first) + 1;
      const commands = Array.from({ length: 4 }, () => {
        const order = [...endings];
        for (let i = order.length - 1; i > 0; i--) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          const j = seed % (i + 1);
          [order[i], order[j]] = [order[j]!, order[i]!];
        }
        return order;
      }).flat();
      let evidence = sealed.pair.claim;
      for (const command of commands) {
        clock++;
        const result = execute(store, command);
        if (command === first || (timer(command) && timer(first))) await result;
        else await expect(result).rejects.toMatchObject({ status: 409 });
        await store.recoverCompletion(
          pair,
          clock % 2 ? sealed.pair.revision : sealed.pair.revision - 1,
        );
        const currentPair = store.readPair(pair);
        if (first === "event" && command === "claim" && !evidence) {
          evidence = currentPair.claim;
          expect(evidence).toMatchObject({
            playerId: white,
            opponentId: black,
            claimedAtMs: now,
          });
        }
        expect(currentPair).toEqual({ ...sealed.pair, claim: evidence });
        expect(receipt(storage)).toEqual(sealed.completion);
        expect(await storage.getAlarm()).toBe(sealed.alarm);
        expect(store.effects.listDueEffects()).toHaveLength(
          first === "claim" ? 1 : 0,
        );
      }
      await storage.deleteAlarm();
    });
  },
);

async function seedPreviousResult(
  storage: DurableObjectStorage,
  fixture: Awaited<ReturnType<typeof setup>>,
  result: "score" | "surrender",
) {
  const { input, records } = fixture;
  const store = new MatchStateStore(storage, { now: () => now });
  await store.createRecords({ ...input, records });
  const { fen, flatMovesString } = canonicalScoreMatchPair().guestMatch;
  const value =
    result === "score" ? { fen, flatMovesString } : { status: "surrendered" };
  storage.sql.exec(
    "UPDATE match_state_records_canonical SET value_json = json_patch(value_json, ?) WHERE match_id = ? AND player_id = ?",
    JSON.stringify(value),
    input.matchId,
    result === "score" ? black : white,
  );
  storage.sql.exec(
    "UPDATE match_state_revisions_canonical SET revision = 2 WHERE match_id = ?",
    input.matchId,
  );
  return store;
}

it("rejects a late surrender, move or event timer before it can alter a pre-upgrade scoring win", async () => {
  const fixture = await setup();
  const { room, input } = fixture;
  await withWriter(room, async (_, { storage }) => {
    const store = await seedPreviousResult(storage, fixture, "score");
    const target = { ...input, playerId: black, opponentId: white };
    const before = store.readPair(target);
    const previousFlatMovesString = before.playerMatch!.flatMovesString;
    await expect(
      store.surrender({ ...input, playerId: black }),
    ).rejects.toThrow("match-surrender-blocked");
    await expect(
      store.move({
        ...input,
        playerId: black,
        opponentId: white,
        previousFlatMovesString,
        flatMovesString: previousFlatMovesString + "-extra",
        fen: new Game().toFen(),
      }),
    ).rejects.toThrow("match-move-finished");
    await expect(
      store.applyEventEffects(
        matchEventEffectsFixture({
          ...input,
          operationId: "late-event",
          terminalTimers: [{ matchId: input.matchId, playerId: white }],
        }),
      ),
    ).rejects.toThrow("match-state-completed");
    expect(store.readPair(target)).toEqual(before);
    expect(store.completions.nextAt()).toBeNull();
  });
});

it.each(["score", "surrender"] as const)(
  "repairs a lost pre-upgrade %s acknowledgement atomically and preserves delivery progress",
  async (kind) => {
    const fixture = await setup();
    const { room, input, move } = fixture;
    const replay = (store: MatchStateStore) =>
      kind === "score"
        ? store.move(move)
        : store.surrender({ ...input, playerId: white });
    await withWriter(room, async (_, { storage }) => {
      const store = await seedPreviousResult(storage, fixture, kind);
      const target = { ...input, playerId: black, opponentId: white };
      const before = store.readPair(target);
      const failing = new MatchStateStore(storage, {
        now: () => now,
        async scheduleAlarm(at, txn) {
          await txn.setAlarm(at);
          throw new Error("alarm unavailable");
        },
      });
      await expect(replay(failing)).rejects.toThrow("alarm unavailable");
      expect(store.completions.has(input.matchId)).toBe(false);
      expect(await storage.getAlarm()).toBeNull();
      expect(await replay(store)).toMatchObject(
        kind === "score" ? { outcome: "already-applied" } : { ok: true },
      );
      expect(receipt(storage)).toMatchObject({
        revision: 2,
        winner_uid: black,
        loser_uid: white,
        ratings: 1,
        wagers: 1,
        event: 1,
        next_at_ms: now,
      });
      expect(await storage.getAlarm()).toBe(now);
      storage.sql.exec(
        "UPDATE match_completions_canonical SET ratings = 0, event = 0, attempts = 2, next_at_ms = ?",
        now + 3000,
      );
      await storage.setAlarm(now + 3000);
      const saved = receipt(storage);
      await replay(store);
      expect(receipt(storage)).toEqual(saved);
      expect(await storage.getAlarm()).toBe(now + 3000);
      expect(store.readPair(target)).toEqual(before);
      await storage.deleteAlarm();
    });
  },
);

it("commits a verified score and its alarm once, survives eviction, and retries only unfinished deliveries", async () => {
  const { room, input, records, move } = await setup();
  const ratings = vi.fn(async () => {});
  const wagers = vi
    .fn(async () => {})
    .mockRejectedValueOnce(new Error("profile contention"));
  const event = vi.fn(async () => {});
  let clock = now;
  await withWriter(room, async (_, ctx) => {
    const store = new MatchStateStore(ctx.storage, { now: () => clock });
    await store.createRecords({ ...input, records });
    expect(store.completions.nextAt()).toBeNull();
    expect((await store.move(move)).outcome).toBe("applied");
    expect(await ctx.storage.getAlarm()).toBe(clock);
    expect(receipt(ctx.storage)).toMatchObject({
      winner_uid: black,
      loser_uid: white,
      revision: 2,
      attempts: 0,
      ratings: 1,
      wagers: 1,
      event: 1,
    });
    expect((await store.move(move)).outcome).toBe("already-applied");
    await expect(
      store.surrender({ ...input, playerId: black }),
    ).rejects.toThrow("match-surrender-blocked");
    expect(
      store.readPair({ ...input, playerId: white, opponentId: black }).revision,
    ).toBe(2);
  });
  const deliver = async () => {
    await evictCanonicalMatchRoom(room);
    return withWriter(room, async (_, ctx) => {
      const store = new MatchStateStore(ctx.storage, { now: () => clock });
      await ctx.storage.deleteAlarm();
      const read = async (row: CompletionReceipt): Promise<MatchCompletion> => {
        const pair = store.readPair({
          ...input,
          playerId: white,
          opponentId: black,
        });
        return {
          ...row,
          hostId: white,
          guestId: black,
          hostMatch: pair.playerMatch!,
          guestMatch: pair.opponentMatch!,
          invite: inviteDocumentFixture({
            hostId: white,
            guestId: black,
            eventId: "event-one",
          }),
        };
      };
      await store.completions.dispatch({ read, ratings, wagers, event });
      const result = receipt(ctx.storage);
      expect(await ctx.storage.getAlarm()).toBe(result.next_at_ms);
      return result;
    });
  };
  expect(await deliver()).toMatchObject({
    ratings: 0,
    event: 0,
    wagers: 1,
    attempts: 1,
    next_at_ms: now + 1000,
  });
  clock += 1000;
  expect(await deliver()).toMatchObject({
    ratings: 0,
    event: 0,
    wagers: 0,
    attempts: 2,
    next_at_ms: null,
  });
  expect(ratings).toHaveBeenCalledTimes(1);
  expect(wagers).toHaveBeenCalledTimes(2);
  expect(event).toHaveBeenCalledTimes(1);
});

it.each(["score", "surrender"] as const)(
  "rolls back the %s and its receipt when alarm scheduling fails",
  async (kind) => {
    const { room, input, records, move } = await setup();
    await withWriter(room, async (_, ctx) => {
      const store = new MatchStateStore(ctx.storage, {
        now: () => now,
        async scheduleAlarm(at, tx) {
          await tx.setAlarm(at);
          throw new Error("alarm failed");
        },
      });
      await store.createRecords({ ...input, records });
      const before = store.readPair({
        ...input,
        playerId: white,
        opponentId: black,
      });
      const publish = vi.fn();
      await expect(
        kind === "score"
          ? store.move(move, publish)
          : store.surrender({ ...input, playerId: black }),
      ).rejects.toThrow("alarm failed");
      expect(
        store.readPair({ ...input, playerId: white, opponentId: black }),
      ).toEqual(before);
      expect(store.completions.nextAt()).toBeNull();
      expect(await ctx.storage.getAlarm()).toBeNull();
      expect(publish).not.toHaveBeenCalled();
    });
  },
);

it("does not settle a single malformed position or an unconfirmed scoring history", async () => {
  const { room, input, records, move } = await setup();
  await withWriter(room, async (_, ctx) => {
    const store = new MatchStateStore(ctx.storage, { now: () => now });
    await store.createRecords({ ...input, records });
    const base = {
      ...input,
      playerId: black,
      opponentId: white,
      previousFlatMovesString: records[1]!.value.flatMovesString,
    };
    const flatMovesString = base.previousFlatMovesString + "-bad";
    const before = store.readRecord(base);
    for (const fen of ["malformed", move.actions[0]![1]]) {
      await expect(
        store.move({ ...base, flatMovesString, fen }),
      ).rejects.toThrow("match-move-illegal");
      expect(store.readRecord(base)).toEqual(before);
    }
    expect(store.completions.nextAt()).toBeNull();
    expect(await ctx.storage.getAlarm()).toBeNull();
  });
});

it("rejects a scoring command when the stored pair cannot be replayed", async () => {
  const { room, input, records, move } = await setup();
  records[0]!.value = matchDocumentFixture({
    color: "white",
    fen: new Game().toFen(),
  });
  await withWriter(room, async (_, ctx) => {
    const store = new MatchStateStore(ctx.storage, { now: () => now });
    await store.createRecords({ ...input, records });
    const target = { ...input, playerId: white, opponentId: black };
    const before = store.readPair(target);
    await expect(store.move(move)).rejects.toThrow("match-invalid");
    expect(store.readPair(target)).toEqual(before);
    expect(store.completions.nextAt()).toBeNull();
    expect(await ctx.storage.getAlarm()).toBeNull();
  });
});

it("seals an unpaired surrender only when the second record is created", async () => {
  const { room, input, records } = await setup();
  await withWriter(room, async (_, ctx) => {
    const store = new MatchStateStore(ctx.storage, { now: () => now });
    await store.createRecords({ ...input, records: [records[0]!] });
    await store.surrender({ ...input, playerId: white });
    expect(store.completions.nextAt()).toBeNull();
    await store.createRecords({ ...input, records });
    await store.createRecords({ ...input, records });
    expect(receipt(ctx.storage)).toMatchObject({
      winner_uid: black,
      loser_uid: white,
      revision: 3,
    });
    await ctx.storage.deleteAlarm();
  });
});

it.each(["score", "timer"] as const)(
  "publishes the sealed %s from a cold round without rewriting old histories",
  async (kind) => {
    const { room, input, records, move } = await setup();
    const target = { ...input, playerId: white, opponentId: black };
    let clock = now;
    const guest = records[1]!.value;
    const { fen, flatMovesString } = guest;
    if (kind === "score") {
      const { game } = replaySavedPositions(records[0]!.value, guest);
      expect(game.playFen("z").kind).toBe("complete");
      guest.fen = game.toFen();
      guest.flatMovesString = flatMovesString.slice(
        0,
        flatMovesString.lastIndexOf("-"),
      );
    } else {
      const initial = new Game().toFen();
      for (const row of records) {
        row.value.flatMovesString = "";
        row.value.fen = initial;
      }
    }
    const read = (store: MatchStateStore, storage: DurableObjectStorage) => {
      const pair = store.readPair(target);
      const { inviteId, matchId, epoch } = input;
      const snapshot = {
        inviteId,
        matchId,
        revision: pair.revision,
        hostPlayerId: white,
        guestPlayerId: black,
        hostMatch: normalizeMatchSnapshot(pair.playerMatch),
        guestMatch: normalizeMatchSnapshot(pair.opponentMatch),
      };
      return {
        projection: readRoundProjection(storage.sql, snapshot, {
          revision: pair.revision,
          epoch,
        }),
        snapshot,
      };
    };
    await withWriter(room, async (_, ctx) => {
      const store = new MatchStateStore(ctx.storage, { now: () => clock });
      await store.createRecords({ ...input, records });
      if (kind === "score") {
        expect(read(store, ctx.storage).projection).toBeUndefined();
        await store.move({
          ...input,
          playerId: black,
          opponentId: white,
          previousFlatMovesString: guest.flatMovesString,
          flatMovesString,
          fen,
        });
        const before = read(store, ctx.storage).projection;
        if (!before) throw new Error("missing-imported-round");
        let committed: CommittedMatchMove | undefined;
        await store.move(move, (change) => {
          committed = change;
        });
        if (!committed) throw new Error("missing-scoring-commit");
        const final = read(store, ctx.storage);
        const live = projectRoundMove(before, committed, final.snapshot);
        expect(live?.projection).toEqual(final.projection);
        expect(live?.delta).toBeUndefined();
      } else {
        const claim = { ...input, playerId: black, opponentId: white };
        const { timer } = await store.startTimer(claim);
        clock = timer.deadlineAtMs;
        await store.claimTimer(claim);
      }
      await ctx.storage.deleteAlarm();
    });
    await evictCanonicalMatchRoom(room);
    await withWriter(room, async (_, ctx) => {
      const { projection, snapshot } = read(
        new MatchStateStore(ctx.storage, { now: () => clock }),
        ctx.storage,
      );
      if (!projection) throw new Error("missing-ordered-checkpoint");
      expect(
        isReadMatchSyncResponse({ ok: true, snapshot: projection.snapshot }),
      ).toBe(true);
      expect(projection.snapshot.result).toEqual({
        winner: "black",
        reason: kind,
      });
      const { ordered, ...compatibility } = materializeMatch(
        projection.snapshot,
      );
      expect(compatibility).toEqual(snapshot);
      expect(ordered?.count).toBe(kind === "score" ? projection.count : 0);
      if (kind === "score") expect(projection.snapshot.actions).toContain("|");
      expect(
        readRoundProjection(ctx.storage.sql, snapshot, {
          revision: snapshot.revision - 1,
          epoch: input.epoch,
        }),
      ).toBeUndefined();
      await ctx.storage.deleteAlarm();
    });
  },
);
