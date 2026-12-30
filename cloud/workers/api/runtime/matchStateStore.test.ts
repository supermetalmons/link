import { classic } from "./roundFixture.ts";
import {
  canonicalMatchRpc,
  evictCanonicalMatchRoom as evictDurableObject,
  matchEventEffectsFixture,
  runInCanonicalMatchWriterFixture as runInDurableObject,
} from "./canonicalMatchTestFixture.ts";
import { admittedApplicationRoom } from "./applicationRoomFixture.ts";
import { inviteDocumentFixture } from "../test/inviteDocumentFixture.ts";
import { captureMatchEffectTarget } from "../src/matchEffectCodec.ts";
import {
  timerClaimRecordFixture,
  timerClaimFixture,
} from "../test/matchClaimFixture.ts";
import {
  matchDocumentFixture,
  matchRecordFixture,
} from "../test/matchRecordFixture.ts";

import { env } from "cloudflare:workers";
import { Game } from "mons-rules";
import {
  canonicalScoreMatchPair,
  manaTurn,
} from "../../../../test/fixtures/completedMatchPair.mjs";

import { afterEach, describe, expect, it } from "vitest";
import { MATCH_TIMER_TERMINAL, formatMatchTimer } from "@mons/shared/timers";
import type { InviteReactions } from "../src/inviteReactions.ts";
import {
  MatchStateStore,
  type MatchStateStoreOptions,
} from "../src/matchStateStore.ts";
import { seedRetainedMatchState } from "./retainedMatchStateFixture.ts";
import type { MatchStateMoveRequest } from "../src/matchStateTypes.ts";
import type { MatchTimerGameState } from "../src/matchTimer.ts";

type Room = DurableObjectStub<InviteReactions>;
const rooms: Room[] = [];
const future = Date.now() + 1_000_000_000;
const game: MatchTimerGameState = {
  activeColor: "black",
  historyValid: true,
  turnNumber: 7,
  winner: undefined,
};

const match = (
  color: "white" | "black",
  fields: Record<string, unknown> = {},
) =>
  matchDocumentFixture({
    version: 2,
    color,
    emojiId: 1,
    aura: "none" as const,
    gameVariant: "Classic",
    fen: classic.initial,
    flatMovesString: "",
    status: "",
    timer: "",
    ...fields,
  });

function options(
  extra: Partial<MatchStateStoreOptions> = {},
): MatchStateStoreOptions {
  return {
    now: () => future,
    resolveGame: () => game,
    ...extra,
  };
}

function fixture() {
  const inviteId = `state-${crypto.randomUUID()}`;
  const room = env.INVITE_REACTIONS.getByName(inviteId);
  rooms.push(room);
  const input = {
    inviteId,
    matchId: inviteId,
    epoch: 1,
    playerId: "host-login",
    opponentId: "guest-login",
  };
  const records = [
    {
      matchId: inviteId,
      playerId: input.playerId,
      marker: "host-created",
      value: match("white"),
    },
    {
      matchId: inviteId,
      playerId: input.opponentId,
      marker: "guest-created",
      value: match("black"),
    },
  ];
  return { room, input, records };
}

function move(
  input: ReturnType<typeof fixture>["input"],
  values: Partial<MatchStateMoveRequest> = {},
): MatchStateMoveRequest {
  return {
    inviteId: input.inviteId,
    matchId: input.matchId,
    epoch: input.epoch,
    playerId: input.playerId,
    opponentId: input.opponentId,
    previousFlatMovesString: "",
    flatMovesString: classic.first.input,
    fen: classic.first.fen,
    ...values,
  };
}

afterEach(async () => {
  await Promise.all(
    rooms.splice(0).map((room) =>
      runInDurableObject(room, async (_instance, ctx) => {
        await ctx.storage.deleteAlarm();
      }),
    ),
  );
});

describe("canonical match state storage", () => {
  it("rejects incomplete or extended creation records before mutation", async () => {
    const { room, input, records } = fixture();
    await runInDurableObject(room, async (_instance, ctx) => {
      const store = new MatchStateStore(ctx.storage, options());
      for (const value of [
        { ...records[0]!.value, aura: null },
        { ...records[0]!.value, extra: true },
      ]) {
        await expect(
          store.createRecords({
            ...input,
            records: [{ ...records[0]!, value }],
          } as never),
        ).rejects.toThrow("match-state-invalid-creation");
      }
      expect(store.readSource().status).toBe("empty");
    });
  });
  it("creates both records atomically and preserves creation replays after moves", async () => {
    const { room, input, records } = fixture();
    await runInDurableObject(room, async (_instance, ctx) => {
      const store = new MatchStateStore(ctx.storage, options());
      expect(
        ctx.storage.sql
          .exec(
            "SELECT name FROM sqlite_schema WHERE name IN ('match_state_staged_records', 'match_state_staged_claims')",
          )
          .toArray(),
      ).toEqual([]);
      expect(
        (await store.createRecords({ ...input, records })).changedMatchIds,
      ).toEqual([input.matchId]);
      expect(store.readSource()).toMatchObject({ status: "active", epoch: 1 });
      expect((await store.move(move(input))).outcome).toBe("applied");
      const replay = await store.createRecords({ ...input, records });
      expect(replay.changedMatchIds).toEqual([]);
      expect(replay.records[0]!.value).toMatchObject({
        fen: classic.first.fen,
      });
      const revision = store.readPair(input).revision;
      expect((await store.move(move(input))).outcome).toBe("already-applied");
      expect(store.readPair(input).revision).toBe(revision);
      await expect(
        store.createRecords({
          ...input,
          records: [
            {
              ...records[0]!,
              matchId: `${input.matchId}1`,
              marker: "new-rematch",
            },
            { ...records[0]!, marker: "different-owner" },
          ],
        }),
      ).rejects.toThrow("match-creation-conflict");
      expect(
        store.readRecord({ ...input, matchId: `${input.matchId}1` }),
      ).toBeNull();
      expect(
        store.readRecord({ ...input, playerId: input.opponentId }),
      ).toMatchObject({ fen: classic.initial });
    });
  });

  it("keeps retained staged sources unavailable across eviction", async () => {
    const { room, input, records } = fixture();
    const expectedSource = {
      inviteId: input.inviteId,
      epoch: 0,
      status: "staged",
      importId: "unfinished-import",
      stagedEpoch: input.epoch,
      digest: "a".repeat(64),
    };
    await runInDurableObject(room, async (_instance, ctx) => {
      seedRetainedMatchState(ctx.storage, {
        ...input,
        importId: expectedSource.importId,
        records,
      });
      ctx.storage.sql.exec(
        "UPDATE match_state_source_canonical SET active_epoch = NULL WHERE singleton = 1",
      );
    });
    await evictDurableObject(room);
    await runInDurableObject(room, async (_instance, ctx) => {
      const store = new MatchStateStore(ctx.storage, options());
      expect(store.readSource()).toEqual(expectedSource);
      await expect(store.createRecords({ ...input, records })).rejects.toThrow(
        "match-state-authority-unavailable",
      );
      expect(() => store.readRecord(input)).toThrow(
        "match-state-authority-unavailable",
      );
      expect(store.readSource()).toEqual(expectedSource);
    });
  });

  it("handles cumulative moves, superseded retries, and conflicting chains", async () => {
    const { room, input, records } = fixture();
    await runInDurableObject(room, async (_instance, ctx) => {
      const store = new MatchStateStore(ctx.storage, options());
      await store.createRecords({ ...input, records });
      await store.move(move(input));
      const cumulative = move(input, {
        fen: classic.second.fen,
        flatMovesString: classic.both,
        previousStates: [
          { moveCount: 0, fen: classic.initial },
          { moveCount: 1, fen: classic.first.fen },
        ],
      });
      expect((await store.move(cumulative)).outcome).toBe("applied");
      expect(
        await store.move(
          move(input, {
            previousStates: [{ moveCount: 0, fen: classic.initial }],
          }),
        ),
      ).toMatchObject({
        outcome: "superseded",
        fen: classic.second.fen,
        flatMovesString: classic.both,
      });
      await expect(
        store.move(move(input, { flatMovesString: "other" })),
      ).rejects.toThrow("move-chain-conflict");
      expect(store.readPair(input).playerMatch).toMatchObject({
        sessionCreation: "host-created",
        color: "white",
        fen: classic.second.fen,
        flatMovesString: classic.both,
      });
    });
  });

  it("refuses stale epochs and conflicting invite identities", async () => {
    const { room, input, records } = fixture();
    await runInDurableObject(room, async (_instance, ctx) => {
      const store = new MatchStateStore(ctx.storage, options());
      await store.createRecords({ ...input, records });
      await expect(store.move(move(input, { epoch: 2 }))).rejects.toThrow(
        "match-state-authority-unavailable",
      );
      expect(() => store.readPair({ ...input, inviteId: "other" })).toThrow(
        "match-state-invite-conflict",
      );
      expect(() =>
        store.readPair({ ...input, opponentId: input.playerId }),
      ).toThrow("match-state-invalid-opponent");
    });
  });

  it("commits timeout, fence, and an alarm-backed effect once", async () => {
    const { room, input, records } = fixture();
    await runInDurableObject(room, async (_instance, ctx) => {
      const store = new MatchStateStore(ctx.storage, options());
      records[0]!.value.timer = formatMatchTimer(game.turnNumber, future - 1);
      await store.createRecords({ ...input, records });
      expect(
        await store.claimTimer({ ...input, eventId: "event-one" }),
      ).toEqual({ ok: true });
      const pair = store.readPair(input);
      expect(matchRecordFixture(pair.playerMatch)?.timer).toEqual(
        MATCH_TIMER_TERMINAL,
      );
      expect(pair.claim).toMatchObject({
        status: "claimed",
        claimedAtMs: future,
        expiresAtMs: null,
        playerId: input.playerId,
      });
      expect(await ctx.storage.getAlarm()).toBe(future);
      expect(store.effects.listDueEffects()).toMatchObject([
        {
          eventId: "event-one",
          sourceKey: `timer:${input.inviteId}:${input.matchId}`,
        },
      ]);
      await expect(store.move(move(input))).rejects.toThrow(
        "match-move-finished",
      );
      await expect(
        store.surrender({
          inviteId: input.inviteId,
          matchId: input.matchId,
          epoch: input.epoch,
          playerId: input.opponentId,
        }),
      ).rejects.toThrow("match-surrender-blocked");
      expect(
        await store.claimTimer({ ...input, eventId: "event-one" }),
      ).toEqual({ ok: true });
      expect(store.readPair(input).revision).toBe(pair.revision);
      const effect = store.effects.listDueEffects()[0]!;
      await store.effects.retryEffect(
        captureMatchEffectTarget(effect),
        future + 60_000,
      );
      expect(store.effects.listDueEffects()).toEqual([]);
      expect(store.effects.listDueEffects(future + 60_000)[0]!.attempts).toBe(
        1,
      );
      store.effects.completeEffect(captureMatchEffectTarget(effect));
      expect(store.effects.nextEffectAt()).toBeNull();
      expect(
        await store.claimTimer({ ...input, eventId: "event-one" }),
      ).toEqual({ ok: true });
      expect(store.effects.listDueEffects(future + 60_000)).toEqual([]);
    });
  });

  it.each(["white", "black"] as const)(
    "rejects a timer-only replay naming the opponent of the %s timer owner",
    async (owner) => {
      const { room, input, records } = fixture();
      const { inviteId, matchId, epoch } = input;
      const [playerId, opponentId] =
        owner === "white"
          ? [input.playerId, input.opponentId]
          : [input.opponentId, input.playerId];
      const target = { inviteId, matchId, epoch, playerId, opponentId };
      for (const record of records) record.value.fen = new Game().toFen();
      if (owner === "white")
        records[0]!.value = matchDocumentFixture(manaTurn(0).guestMatch);
      let now = future;
      const timer = await runInDurableObject(room, async (_, { storage }) => {
        const store = new MatchStateStore(storage, { now: () => now });
        await store.createRecords({ ...input, records });
        return (await store.startTimer(target)).timer;
      });
      await evictDurableObject(room);
      await runInDurableObject(room, async (_, { storage }) => {
        const store = new MatchStateStore(storage, { now: () => now });
        const before = store.readPair(target);
        const apply = (winner: string) =>
          store.applyEventEffects(
            matchEventEffectsFixture({
              inviteId,
              epoch,
              operationId: "retained-timer",
              terminalTimers: [{ matchId, playerId: winner }],
            }),
          );
        await expect(store.claimTimer(target)).rejects.toThrow(
          "90500 ms remaining",
        );
        await expect(apply(opponentId)).rejects.toThrow(
          "match-state-event-claim-conflict",
        );
        now = timer.deadlineAtMs;
        await expect(apply(opponentId)).rejects.toThrow(
          "match-state-event-claim-conflict",
        );
        expect(store.readPair(target)).toEqual(before);
        expect(await storage.getAlarm()).toBeNull();
        expect(store.completions.has(matchId)).toBe(false);
        expect((await apply(playerId)).changedMatchIds).toEqual([matchId]);
        expect((await apply(playerId)).changedMatchIds).toEqual([]);
        expect(
          storage.sql.exec("SELECT * FROM match_completions_canonical").one(),
        ).toMatchObject({
          winner_uid: playerId,
          revision: before.revision + 1,
        });
      });
    },
  );

  it.each(["marker", "document", "pending claim"] as const)(
    "rejects untimed settlement with only the opponent's retained %s",
    async (evidence) => {
      const { room, input, records } = fixture();
      const { inviteId, matchId, epoch, playerId, opponentId } = input;
      for (const record of records) record.value.fen = new Game().toFen();
      const timer = formatMatchTimer(1, future + 100);
      if (evidence === "document") records[1]!.value.timer = timer;
      await runInDurableObject(room, async (_, { storage }) => {
        const store = new MatchStateStore(storage, { now: () => future });
        await store.createRecords({ ...input, records });
        if (evidence === "marker") {
          await store.startTimer({
            ...input,
            playerId: opponentId,
            opponentId: playerId,
          });
          storage.sql.exec(
            "UPDATE match_state_records_canonical SET value_json = json_set(value_json, '$.timer', json(?)) WHERE match_id = ? AND player_id = ?",
            JSON.stringify({ state: "idle" }),
            matchId,
            opponentId,
          );
        } else if (evidence === "pending claim") {
          const pending = timerClaimFixture({
            inviteId,
            playerId: opponentId,
            opponentId: playerId,
            timer,
            turnNumber: 1,
            status: "pending",
            expiresAtMs: future + 1000,
          });
          storage.sql.exec(
            "INSERT INTO match_state_claims_canonical(match_id, value_json) VALUES (?, ?)",
            matchId,
            JSON.stringify(pending),
          );
        }
        const before = store.readPair(input);
        await expect(
          store.applyEventEffects(
            matchEventEffectsFixture({
              inviteId,
              epoch,
              operationId: "retained",
              terminalTimers: [{ matchId, playerId }],
            }),
          ),
        ).rejects.toThrow("match-state-event-claim-conflict");
        expect(store.readPair(input)).toEqual(before);
        expect(store.completions.has(matchId)).toBe(false);
        expect(await storage.getAlarm()).toBeNull();
      });
    },
  );

  it("accepts an elapsed timer when the other player's marker is from an earlier turn", async () => {
    const { room, input, records } = fixture();
    const { inviteId, matchId, epoch, playerId, opponentId } = input;
    for (const record of records) record.value.fen = new Game().toFen();
    let now = future;
    await runInDurableObject(room, async (_, { storage }) => {
      const store = new MatchStateStore(storage, { now: () => now });
      await store.createRecords({ ...input, records });
      const previous = await store.startTimer({
        ...input,
        playerId: opponentId,
        opponentId: playerId,
      });
      const white = manaTurn(0).guestMatch;
      await store.move(
        move(input, { fen: white.fen, flatMovesString: white.flatMovesString }),
      );
      const current = await store.startTimer(input);
      expect(previous.timer.turnNumber).toBe(1);
      expect(current.timer.turnNumber).toBe(2);
      now = current.timer.deadlineAtMs;
      const apply = (winner: string) =>
        store.applyEventEffects(
          matchEventEffectsFixture({
            inviteId,
            epoch,
            operationId: "retained-timer",
            terminalTimers: [{ matchId, playerId: winner }],
          }),
        );
      await expect(apply(opponentId)).rejects.toThrow(
        "match-state-event-claim-conflict",
      );
      expect((await apply(playerId)).changedMatchIds).toEqual([matchId]);
      expect(
        storage.sql
          .exec("SELECT winner_uid FROM match_completions_canonical")
          .one().winner_uid,
      ).toBe(playerId);
    });
  });

  it.each([
    "recovery",
    "event",
    "player",
    "early",
    "unexpired",
    "committed",
    "unrelated",
  ] as const)(
    "checks the claimant's retained start before superseding a prior-turn claim (%s)",
    async (scenario) => {
      const { room, input, records } = fixture();
      const { inviteId, matchId, playerId, opponentId } = input;
      const reverse = { ...input, playerId: opponentId, opponentId: playerId };
      const white = manaTurn(0).guestMatch;
      for (const record of records) record.value.fen = new Game().toFen();
      let now = future;
      const { timer, pending, revision } = await runInDurableObject(
        room,
        async (_, { storage }) => {
          const store = new MatchStateStore(storage, { now: () => now });
          await store.createRecords({ ...input, records });
          const earlier = await store.startTimer(reverse);
          now = earlier.timer.deadlineAtMs + 1;
          await store.move(
            move(input, {
              fen: white.fen,
              flatMovesString: white.flatMovesString,
            }),
          );
          const { timer } = await store.startTimer(input);
          const pending = timerClaimFixture({
            inviteId,
            playerId: scenario === "unrelated" ? "someone-else" : opponentId,
            opponentId: playerId,
            turnNumber: earlier.timer.turnNumber,
            timer: earlier.timer,
            ...(scenario === "committed"
              ? { claimedAtMs: earlier.timer.deadlineAtMs }
              : {
                  status: "pending",
                  expiresAtMs:
                    scenario === "unexpired" ? timer.deadlineAtMs + 1 : now,
                }),
          });
          storage.sql.exec(
            "INSERT INTO match_state_claims_canonical(match_id, value_json) VALUES (?, ?)",
            matchId,
            JSON.stringify(pending),
          );
          storage.sql.exec(
            "UPDATE match_state_records_canonical SET value_json = json_set(value_json, '$.timer', json(?)) WHERE match_id = ? AND player_id = ?",
            JSON.stringify(MATCH_TIMER_TERMINAL),
            matchId,
            playerId,
          );
          storage.sql.exec(
            "UPDATE match_state_revisions_canonical SET revision = revision + 1 WHERE match_id = ?",
            matchId,
          );
          return { timer, pending, revision: store.readPair(input).revision };
        },
      );
      await evictDurableObject(room);
      now = timer.deadlineAtMs - Number(scenario === "early");
      const valid = ["recovery", "player", "event"].includes(scenario);
      const effect = matchEventEffectsFixture({
        ...input,
        operationId: "attach",
        claims: [
          {
            matchId,
            playerId,
            opponentId,
            claim: timerClaimFixture({
              inviteId,
              playerId,
              opponentId,
              turnNumber: timer.turnNumber,
              timer,
              claimedAtMs: now,
            }),
          },
        ],
      });
      await runInDurableObject(room, async (_, { storage }) => {
        const store = new MatchStateStore(storage, { now: () => now });
        for (const target of [input, reverse]) {
          const before = store.readPair(target);
          expect(before.outcomeUnderReview === true).toBe(!valid);
          expect(before.claim).toEqual(pending);
        }
        if (scenario === "player") await store.claimTimer(input);
        else if (scenario === "event") await store.applyEventEffects(effect);
        else await store.recoverCompletion(reverse, revision);
        expect(store.completions.sealedResult(matchId)?.quarantined).toBe(
          !valid,
        );
        expect(store.completions.nextAt()).toBe(valid ? now : null);
        if (scenario !== "player" && scenario !== "event")
          expect(store.readPair(input).claim).toEqual(pending);
      });
      await evictDurableObject(room);
      await runInDurableObject(room, async (_, { storage }) => {
        const store = new MatchStateStore(storage, { now: () => now + 100 });
        const saved = store.completions.sealedResult(matchId);
        if (valid) {
          await store.claimTimer(input);
          await store.applyEventEffects(effect);
          expect(store.readPair(input).claim).toMatchObject({
            playerId,
            opponentId,
            timer,
            claimedAtMs: now,
            status: "claimed",
          });
        } else {
          await expect(store.claimTimer(input)).rejects.toThrow(
            "match-state-event-claim-conflict",
          );
          await expect(store.applyEventEffects(effect)).rejects.toThrow(
            "match-state-event-claim-conflict",
          );
          expect(store.readPair(input).claim).toEqual(pending);
        }
        expect(store.readPair(input).revision).toBe(revision);
        expect(store.completions.sealedResult(matchId)).toEqual(saved);
      });
    },
  );

  for (const source of ["event", "player"] as const) {
    it.each(["none", "same", "earlier", "different deadline"] as const)(
      `retains the document clock across ${source} finalization and restart (pending: %s)`,
      async (pending) => {
        const { room, input, records } = fixture();
        const { inviteId, matchId, playerId, opponentId } = input;
        const white = manaTurn(0).guestMatch;
        const timer = formatMatchTimer(2, future);
        const previous = formatMatchTimer(1, future - 1000);
        Object.assign(records[0]!.value, {
          fen: white.fen,
          flatMovesString: white.flatMovesString,
          timer,
        });
        Object.assign(records[1]!.value, {
          fen: new Game().toFen(),
          timer: previous,
        });
        const retained =
          pending === "earlier"
            ? previous
            : pending === "different deadline"
              ? formatMatchTimer(2, future + 5000)
              : timer;
        const before = await runInDurableObject(room, (_, { storage }) => {
          seedRetainedMatchState(storage, {
            ...input,
            importId: "document-only",
            records,
            claims:
              pending === "none"
                ? []
                : [
                    {
                      matchId,
                      value: timerClaimFixture({
                        inviteId,
                        playerId: pending === "earlier" ? opponentId : playerId,
                        opponentId:
                          pending === "earlier" ? playerId : opponentId,
                        status: "pending",
                        expiresAtMs: future,
                        turnNumber: retained.turnNumber,
                        timer: retained,
                      }),
                    },
                  ],
          });
          return new MatchStateStore(storage, { now: () => future }).readPair(
            input,
          );
        });
        await evictDurableObject(room);
        const effect = matchEventEffectsFixture({
          ...input,
          operationId: "finish",
          terminalTimers: [{ matchId, playerId }],
        });
        const finish = (store: MatchStateStore) =>
          source === "player"
            ? store.claimTimer(input)
            : store.applyEventEffects(effect);
        const snapshot = (storage: DurableObjectStorage) =>
          storage.sql
            .exec(
              "SELECT winner_uid, revision, ratings, wagers, event, review_json FROM match_completions_canonical",
            )
            .toArray();
        const result = await runInDurableObject(
          room,
          async (_, { storage }) => {
            const store = new MatchStateStore(storage, { now: () => future });
            if (pending === "different deadline") {
              await expect(finish(store)).rejects.toThrow(
                "match-state-event-claim-conflict",
              );
              expect(store.readPair(input)).toEqual(before);
              expect(snapshot(storage)).toEqual([]);
              expect(store.effects.nextEffectAt()).toBeNull();
              expect(await storage.getAlarm()).toBeNull();
              return null;
            }
            await finish(store);
            expect(snapshot(storage)).toEqual([
              {
                winner_uid: playerId,
                revision: 1,
                ratings: 0,
                wagers: 1,
                event: Number(source === "event"),
                review_json: null,
              },
            ]);
            expect(await storage.getAlarm()).toBe(future);
            const pair = store.readPair(input);
            expect(pair.outcomeUnderReview).toBeUndefined();
            expect(pair.playerMatch?.timer).toEqual(MATCH_TIMER_TERMINAL);
            return { pair, receipt: snapshot(storage) };
          },
        );
        if (!result) return;
        await evictDurableObject(room);
        await runInDurableObject(room, async (_, { storage }) => {
          const store = new MatchStateStore(storage, {
            now: () => future + 1000,
          });
          await finish(store);
          expect(store.readPair(input)).toEqual(result.pair);
          const attach = (deadline: number) =>
            store.applyEventEffects(
              matchEventEffectsFixture({
                ...input,
                operationId: "attach",
                claims: [
                  {
                    matchId,
                    playerId,
                    opponentId,
                    claim: timerClaimFixture({
                      inviteId,
                      playerId,
                      opponentId,
                      timer: formatMatchTimer(2, deadline),
                      turnNumber: 2,
                      claimedAtMs: future,
                    }),
                  },
                ],
              }),
            );
          await expect(attach(future - 1)).rejects.toThrow(
            "match-state-event-claim-conflict",
          );
          await attach(future);
          expect(store.readPair(input).claim).toMatchObject({
            timer,
            claimedAtMs: future,
          });
          expect(snapshot(storage)).toEqual(result.receipt);
        });
      },
    );
  }

  it("checks retained event timers against the live turn and deadline after eviction", async () => {
    const { room, input, records } = fixture();
    const {
      inviteId,
      matchId,
      epoch,
      playerId: opponentId,
      opponentId: playerId,
    } = input;
    const target = { inviteId, matchId, epoch, playerId, opponentId };
    const initial = new Game().toFen();
    for (const record of records) record.value.fen = initial;
    let now = future;
    const start = await runInDurableObject(room, async (_, { storage }) => {
      const store = new MatchStateStore(storage, { now: () => now });
      await store.createRecords({ ...input, records });
      const old = await store.startTimer(target);
      const { game, hostMatch, guestMatch } = manaTurn(0);
      expect(game.playFen("l4,7;l3,8").kind).toBe("complete");
      expect(game.turnNumber).toBe(3);
      await store.move({
        inviteId,
        matchId,
        epoch,
        playerId: opponentId,
        opponentId: playerId,
        previousFlatMovesString: "",
        flatMovesString: guestMatch.flatMovesString,
        fen: guestMatch.fen,
      });
      await store.move({
        inviteId,
        matchId,
        epoch,
        playerId,
        opponentId,
        previousFlatMovesString: "",
        flatMovesString: hostMatch.flatMovesString + "-l4,7;l3,8",
        fen: game.toFen(),
      });
      now = old.timer.deadlineAtMs + 1;
      const active = await store.startTimer(target);
      return { old: old.timer, active: active.timer };
    });
    await evictDurableObject(room);
    await runInDurableObject(room, async (_, { storage }) => {
      const store = new MatchStateStore(storage, { now: () => now });
      expect(start.old.turnNumber).toBe(1);
      expect(start.active.turnNumber).toBe(3);
      const before = store.readPair(target);
      const apply = (
        timer: typeof start.active,
        claimedAtMs = timer.deadlineAtMs,
      ) =>
        store.applyEventEffects(
          matchEventEffectsFixture({
            inviteId,
            epoch,
            operationId: "retained",
            terminalTimers: [{ matchId, playerId }],
            claims: [
              {
                matchId,
                playerId,
                opponentId,
                claim: timerClaimFixture({
                  inviteId,
                  playerId,
                  opponentId,
                  turnNumber: timer.turnNumber,
                  timer,
                  claimedAtMs,
                }),
              },
            ],
          }),
        );
      await expect(store.claimTimer(target)).rejects.toThrow(
        "90500 ms remaining",
      );
      await expect(apply(start.old)).rejects.toThrow(
        "match-state-event-claim-conflict",
      );
      await expect(
        store.applyEventEffects(
          matchEventEffectsFixture({
            inviteId,
            epoch,
            operationId: "early-marker",
            terminalTimers: [{ matchId, playerId }],
          }),
        ),
      ).rejects.toThrow("match-state-event-claim-conflict");
      await expect(apply(start.active)).rejects.toThrow(
        "match-state-event-claim-conflict",
      );
      await expect(apply(formatMatchTimer(3, now - 1))).rejects.toThrow(
        "match-state-event-claim-conflict",
      );
      now = start.active.deadlineAtMs;
      await expect(apply(start.active, now - 1)).rejects.toThrow(
        "match-state-event-claim-conflict",
      );
      expect(store.readPair(target)).toEqual(before);
      expect(await storage.getAlarm()).toBeNull();
      expect(store.completions.has(matchId)).toBe(false);
      expect((await apply(start.active)).changedMatchIds).toEqual([matchId]);
      expect((await apply(start.active)).changedMatchIds).toEqual([]);
      await expect(store.claimTimer(target)).resolves.toEqual({ ok: true });
      expect(store.readPair(target)).toMatchObject({
        revision: before.revision + 1,
        claim: { claimedAtMs: now, timer: start.active, playerId, opponentId },
      });
      expect(
        storage.sql.exec("SELECT * FROM match_completions_canonical").one(),
      ).toMatchObject({
        revision: before.revision + 1,
        winner_uid: playerId,
        completed_at_ms: now,
      });
    });
  });

  it("retains local timer authority when adding evidence to an event-only finish", async () => {
    const { room, input, records } = fixture();
    const { inviteId, matchId, playerId, opponentId, epoch } = input;
    let now = future;
    await runInDurableObject(room, async (_, { storage }) => {
      const store = new MatchStateStore(storage, options({ now: () => now }));
      await store.createRecords({ ...input, records });
      const { timer } = await store.startTimer(input);
      now = timer.deadlineAtMs;
      await store.applyEventEffects(
        matchEventEffectsFixture({
          inviteId,
          epoch,
          operationId: "finished",
          terminalTimers: [{ matchId, playerId }],
        }),
      );
      const before = store.readPair(input);
      const attach = (deadline: number) =>
        store.applyEventEffects(
          matchEventEffectsFixture({
            inviteId,
            epoch,
            operationId: "attach",
            claims: [
              {
                matchId,
                playerId,
                opponentId,
                claim: timerClaimFixture({
                  inviteId,
                  playerId,
                  opponentId,
                  timer: formatMatchTimer(timer.turnNumber, deadline),
                  turnNumber: timer.turnNumber,
                  claimedAtMs: now,
                }),
              },
            ],
          }),
        );
      await expect(attach(now - 1)).rejects.toThrow(
        "match-state-event-claim-conflict",
      );
      expect(store.readPair(input)).toEqual(before);
      await attach(now);
      expect(store.readPair(input)).toMatchObject({
        revision: before.revision,
        claim: { timer, claimedAtMs: now },
      });
    });
  });

  it.each([
    ["surrender", "timer claim"],
    ["score", "timer claim"],
    ["score", "winner surrender"],
    ["surrender", "second surrender"],
  ] as const)(
    "keeps conflicting %s and %s readable but ineligible for settlement across cold sync",
    async (ending, conflicting) => {
      const { room, input, records } = fixture();
      const { inviteId, matchId, playerId, opponentId } = input;
      const reverse = { ...input, playerId: opponentId, opponentId: playerId };
      const claim =
        conflicting === "timer claim"
          ? timerClaimFixture({
              inviteId,
              playerId,
              opponentId,
              claimedAtMs: 1000,
            })
          : null;
      if (ending === "score") {
        const { hostMatch, guestMatch } = canonicalScoreMatchPair();
        records[0]!.value = matchDocumentFixture(hostMatch);
        records[1]!.value = matchDocumentFixture(guestMatch);
      } else {
        records[0]!.value.status = "surrendered";
        for (const record of records) record.value.fen = new Game().toFen();
      }
      if (!claim) records[1]!.value.status = "surrendered";
      await runInDurableObject(room, (_, { storage }) => {
        seedRetainedMatchState(storage, {
          ...input,
          importId: "old-result",
          records,
          claims: claim ? [{ matchId, value: claim }] : [],
        });
        storage.sql.exec(
          "INSERT INTO match_state_revisions_canonical(match_id,revision) VALUES (?, 2)",
          matchId,
        );
      });
      const rpc = canonicalMatchRpc(env, inviteId);
      const check = async () => {
        for (const target of [input, reverse])
          expect(await rpc.readCanonicalMatchPair(target)).toMatchObject({
            ok: true,
            value: { revision: 2, claim, outcomeUnderReview: true },
          });
      };
      await check();
      await evictDurableObject(room);
      await runInDurableObject(room, (instance) => {
        const invite = inviteDocumentFixture({
          hostId: playerId,
          guestId: opponentId,
        });
        Object.assign(instance, { inviteReader: async () => invite });
      });
      expect(
        await admittedApplicationRoom(room).readMatches(inviteId, matchId),
      ).toMatchObject({ status: "ok" });
      await evictDurableObject(room);
      await check();
      await runInDurableObject(room, (_, { storage }) => {
        expect(
          storage.sql
            .exec(
              `SELECT winner_uid, loser_uid, ratings, wagers, event, next_at_ms, json_extract(review_json, '$.result') AS reason
           FROM match_completions_canonical`,
            )
            .one(),
        ).toEqual({
          winner_uid: claim ? opponentId : null,
          loser_uid: claim ? playerId : null,
          ratings: 0,
          wagers: 0,
          event: 0,
          next_at_ms: null,
          reason: "state-conflict",
        });
      });
      expect(
        await rpc.readCanonicalMatchPair({ ...input, forRating: true }),
      ).toMatchObject({
        ok: true,
        value: { ratingDisposition: "review" },
      });
    },
  );

  it.each([
    "reconnect",
    "reconnect after the turn changed",
    "timer replay",
    "move replay",
    "timer effect",
  ] as const)(
    "quarantines an old opponent-timer victory on %s and never attaches a new claim",
    async (source) => {
      const { room, input, records } = fixture();
      const { matchId, inviteId, epoch, playerId, opponentId } = input;
      const reversed = { ...input, playerId: opponentId, opponentId: playerId };
      for (const record of records) record.value.fen = new Game().toFen();
      const white = manaTurn(0).guestMatch;
      const retry = source === "move replay";
      const turnChanged = source === "reconnect after the turn changed";
      const winner = retry ? reversed : input;
      const timed = retry ? input : reversed;
      const before = await runInDurableObject(room, async (_, { storage }) => {
        const store = new MatchStateStore(storage, { now: () => future });
        await store.createRecords({ ...input, records });
        const playWhite = () =>
          store.move(
            move(input, {
              fen: white.fen,
              flatMovesString: white.flatMovesString,
            }),
          );
        if (retry) await playWhite();
        const { timer } = await store.startTimer(timed);
        if (turnChanged) {
          expect(timer.turnNumber).toBe(1);
          await playWhite();
          await expect(
            store.applyEventEffects(
              matchEventEffectsFixture({
                inviteId,
                epoch,
                operationId: "live",
                terminalTimers: [{ matchId, playerId: winner.playerId }],
              }),
            ),
          ).rejects.toThrow("match-state-event-claim-conflict");
        }
        storage.sql.exec(
          "UPDATE match_state_records_canonical SET value_json = json_set(value_json, '$.timer', json(?)) WHERE match_id = ? AND player_id = ?",
          JSON.stringify(MATCH_TIMER_TERMINAL),
          matchId,
          winner.playerId,
        );
        storage.sql.exec(
          "UPDATE match_state_revisions_canonical SET revision = revision + 1 WHERE match_id = ?",
          matchId,
        );
        if (source === "timer effect")
          store.effects.insertTimerClaim(
            { ...winner, eventId: "retained" },
            future,
          );
        return store.readPair(input);
      });
      await evictDurableObject(room);
      await runInDurableObject(room, async (_, { storage }) => {
        let now = future;
        const store = new MatchStateStore(storage, { now: () => now });
        for (const target of [input, reversed])
          expect(store.readPair(target).outcomeUnderReview).toBe(true);
        expect(store.completions.has(matchId)).toBe(false);
        if (source === "timer effect") {
          const [effect] = store.effects.listDueEffects();
          expect(await store.recoverTimerEffect(effect!)).toBe(false);
          expect(await store.recoverTimerEffect(effect!)).toBe(false);
        } else if (source === "timer replay") {
          await expect(store.claimTimer(winner)).rejects.toThrow(
            "match-state-event-claim-conflict",
          );
        } else if (retry) {
          expect(
            await store.move(
              move(input, {
                fen: white.fen,
                flatMovesString: white.flatMovesString,
              }),
            ),
          ).toMatchObject({ outcome: "already-applied" });
        } else {
          await store.recoverCompletion(input, before.revision);
        }
        const receipt = () =>
          storage.sql.exec("SELECT * FROM match_completions_canonical").one();
        const retained = receipt();
        expect(retained).toMatchObject({
          revision: before.revision,
          winner_uid: winner.playerId,
          ratings: 0,
          wagers: 0,
          event: 0,
          next_at_ms: null,
        });
        expect(JSON.parse(String(retained.review_json))).toMatchObject({
          result: "state-conflict",
        });
        now += 120_000;
        await store.recoverCompletion(input, before.revision);
        await expect(store.claimTimer(winner)).rejects.toThrow(
          "match-state-event-claim-conflict",
        );
        await expect(
          store.applyEventEffects(
            matchEventEffectsFixture({
              inviteId,
              epoch,
              operationId: "late-evidence",
              claims: [
                {
                  matchId,
                  playerId: winner.playerId,
                  opponentId: winner.opponentId,
                  claim: timerClaimFixture({
                    inviteId,
                    playerId: winner.playerId,
                    opponentId: winner.opponentId,
                    timer: MATCH_TIMER_TERMINAL,
                    claimedAtMs: now,
                    turnNumber: retry || turnChanged ? 2 : 1,
                  }),
                },
              ],
            }),
          ),
        ).rejects.toThrow("match-state-event-claim-conflict");
        expect(store.readPair(input)).toEqual(before);
        expect(receipt()).toEqual(retained);
        expect(store.effects.nextEffectAt()).toBeNull();
        expect(await storage.getAlarm()).toBeNull();
      });
    },
  );

  it.each([
    "untimed",
    "elapsed",
    "early",
    "wrong deadline",
    "wrong turn",
  ] as const)(
    "recovers pre-upgrade %s timer evidence without changing the saved pair",
    async (evidence) => {
      const { room, input, records } = fixture();
      const { matchId, inviteId, playerId, opponentId } = input;
      const target = { ...input, playerId: opponentId, opponentId: playerId };
      for (const record of records) record.value.fen = new Game().toFen();
      await runInDurableObject(room, async (_, { storage }) => {
        let clock = future;
        const store = new MatchStateStore(storage, { now: () => clock });
        await store.createRecords({ ...input, records });
        if (evidence !== "untimed") {
          const { timer } = await store.startTimer(target);
          clock = timer.deadlineAtMs + 1;
          const turnNumber = evidence === "wrong turn" ? 2 : timer.turnNumber;
          storage.sql.exec(
            "INSERT INTO match_state_claims_canonical VALUES (?, ?)",
            matchId,
            JSON.stringify(
              timerClaimFixture({
                inviteId,
                playerId: opponentId,
                opponentId: playerId,
                turnNumber,
                timer: formatMatchTimer(
                  turnNumber,
                  timer.deadlineAtMs - Number(evidence === "wrong deadline"),
                ),
                claimedAtMs: timer.deadlineAtMs - Number(evidence === "early"),
              }),
            ),
          );
        }
        storage.sql.exec(
          "UPDATE match_state_records_canonical SET value_json = json_set(value_json, '$.timer', json(?)) WHERE match_id = ? AND player_id = ?",
          JSON.stringify(MATCH_TIMER_TERMINAL),
          matchId,
          opponentId,
        );
        const pair = store.readPair(target);
        const valid = evidence === "untimed" || evidence === "elapsed";
        expect(pair.outcomeUnderReview).toBe(valid ? undefined : true);
        await store.recoverCompletion(input, pair.revision);
        expect(store.readPair(target)).toEqual(pair);
        expect(store.completions.sealedResult(matchId)?.quarantined).toBe(
          !valid,
        );
        expect(store.completions.nextAt()).toBe(valid ? clock : null);
      });
    },
  );

  it("recovers a pre-upgrade claimed timer even when its event effect already finished", async () => {
    const { room, input, records } = fixture();
    await runInDurableObject(room, async (_, { storage }) => {
      const store = new MatchStateStore(storage, options());
      records[0]!.value.timer = formatMatchTimer(game.turnNumber, future - 1);
      await store.createRecords({ ...input, records });
      const request = { ...input, eventId: "event-one" };
      await store.claimTimer(request);
      const before = store.readPair(input);
      const [effect] = store.effects.listDueEffects();
      store.effects.completeEffect(captureMatchEffectTarget(effect!));
      storage.sql.exec("DELETE FROM match_completions_canonical");
      await storage.deleteAlarm();
      const upgraded = new MatchStateStore(
        storage,
        options({ now: () => future + 1000 }),
      );
      await upgraded.claimTimer(request);
      expect(upgraded.readPair(input)).toEqual(before);
      expect(
        storage.sql.exec("SELECT * FROM match_completions_canonical").one(),
      ).toMatchObject({
        revision: before.revision,
        winner_uid: input.playerId,
        loser_uid: input.opponentId,
        completed_at_ms: future,
        event: 0,
        wagers: 1,
      });
      expect(upgraded.effects.nextEffectAt()).toBeNull();
      expect(await storage.getAlarm()).toBe(future + 1000);
    });
  });

  it("keeps the pending deadline through terminal-only event claims, eviction and replay", async () => {
    const { room, input, records } = fixture();
    const { inviteId, matchId, playerId, opponentId } = input;
    const identity = {
      inviteId,
      playerId,
      opponentId,
      turnNumber: game.turnNumber,
    };
    const timer = formatMatchTimer(game.turnNumber, future);
    const pending = timerClaimFixture({
      ...identity,
      status: "pending",
      expiresAtMs: future - 100,
      timer,
    });
    records[0]!.value.timer = MATCH_TIMER_TERMINAL;
    await runInDurableObject(room, (_, { storage }) => {
      seedRetainedMatchState(storage, {
        ...input,
        importId: "pending-clock",
        records,
        claims: [{ matchId, value: pending }],
      });
      storage.sql.exec(
        "INSERT INTO match_state_revisions_canonical(match_id,revision) VALUES (?, 2)",
        matchId,
      );
    });
    const claim = (claimedAtMs: number, operationId = "repair") =>
      matchEventEffectsFixture({
        ...input,
        operationId,
        claims: [
          {
            matchId,
            playerId,
            opponentId,
            claim: timerClaimFixture({
              ...identity,
              claimedAtMs,
              timer: MATCH_TIMER_TERMINAL,
            }),
          },
        ],
      });
    for (const now of [future - 1, future + 100]) {
      await evictDurableObject(room);
      await runInDurableObject(room, async (_, { storage }) => {
        const store = new MatchStateStore(storage, options({ now: () => now }));
        const before = store.readPair(input);
        expect(before.claim).toEqual(pending);
        const alarm = await storage.getAlarm();
        await expect(
          store.applyEventEffects(claim(future - 1)),
        ).rejects.toThrow("match-state-event-claim-conflict");
        expect(store.readPair(input)).toEqual(before);
        expect(store.completions.has(matchId)).toBe(false);
        expect(await storage.getAlarm()).toBe(alarm);
      });
    }
    await runInDurableObject(room, async (_, { storage }) => {
      const store = new MatchStateStore(
        storage,
        options({ now: () => future + 200 }),
      );
      await store.applyEventEffects(claim(future));
      const saved = store.readPair(input);
      expect(saved.claim).toMatchObject({
        status: "claimed",
        timer,
        claimedAtMs: future,
      });
      expect(saved.outcomeUnderReview).toBeUndefined();
      await store.applyEventEffects(claim(future, "retry"));
      expect(store.readPair(input)).toEqual(saved);
      expect(store.completions.sealedResult(matchId)).toEqual({
        completedAtMs: future,
        quarantined: false,
      });
      await storage.deleteAlarm();
    });
  });

  it.each(["player", "event"] as const)(
    "uses the live clock to repair an expired pending %s claim without changing the sealed result",
    async (source) => {
      const { room, input, records } = fixture();
      const { inviteId, matchId, playerId, opponentId } = input;
      const expiresAtMs = future + 1000;
      const timer = formatMatchTimer(game.turnNumber, future - 100);
      const identity = {
        inviteId,
        playerId,
        opponentId,
        timer,
        turnNumber: game.turnNumber,
      };
      let now = future;
      await runInDurableObject(room, async (_, { storage }) => {
        const store = new MatchStateStore(storage, options({ now: () => now }));
        records[0]!.value.timer = timer;
        const pending = timerClaimFixture({
          ...identity,
          status: "pending",
          expiresAtMs,
        });
        seedRetainedMatchState(storage, {
          ...input,
          importId: "pending-repair",
          records,
          claims: [{ matchId, value: pending }],
        });
        await store.applyEventEffects(
          matchEventEffectsFixture({
            ...input,
            operationId: "finish",
            terminalTimers: [{ matchId, playerId }],
          }),
        );
        const before = store.readPair(input);
        const receipt = () =>
          storage.sql.exec("SELECT * FROM match_completions_canonical").one();
        const completion = receipt();
        const claim = timerClaimFixture({ ...identity, claimedAtMs: future });
        const attach = (evidence = claim) =>
          store.applyEventEffects(
            matchEventEffectsFixture({
              ...input,
              operationId: "attach",
              claims: [{ matchId, playerId, opponentId, claim: evidence }],
            }),
          );
        now = expiresAtMs - 1;
        await expect(store.claimTimer(input)).rejects.toThrow(
          "match-state-event-claim-conflict",
        );
        await expect(attach()).rejects.toThrow(
          "match-state-event-claim-conflict",
        );
        now = expiresAtMs;
        await expect(
          attach(
            timerClaimFixture({
              ...claim,
              timer: MATCH_TIMER_TERMINAL,
              claimedAtMs: timer.deadlineAtMs - 1,
            }),
          ),
        ).rejects.toThrow("match-state-event-claim-conflict");
        for (const [turn, deadline] of [
          [game.turnNumber, timer.deadlineAtMs + 1],
          [game.turnNumber + 1, timer.deadlineAtMs],
        ] as const)
          await expect(
            attach(
              timerClaimFixture({
                ...claim,
                turnNumber: turn,
                timer: formatMatchTimer(turn, deadline),
              }),
            ),
          ).rejects.toThrow("match-state-event-claim-conflict");
        expect(store.readPair(input)).toEqual({ ...before, claim: pending });
        if (source === "player") await store.claimTimer(input);
        else await attach();
        expect(store.readPair(input)).toEqual({ ...before, claim });
        now++;
        await store.claimTimer(input);
        expect((await attach()).changedMatchIds).toEqual([]);
        expect(store.readPair(input)).toEqual({ ...before, claim });
        expect(receipt()).toEqual(completion);
        expect(store.effects.nextEffectAt()).toBeNull();
        expect(await storage.getAlarm()).toBe(future);
      });
    },
  );

  it.each(["player", "event"] as const)(
    "attaches missing %s claim evidence to a sealed timer without a second result",
    async (source) => {
      const { room, input, records } = fixture();
      await runInDurableObject(room, async (_instance, ctx) => {
        let now = future;
        const store = new MatchStateStore(
          ctx.storage,
          options({ now: () => now }),
        );
        await store.createRecords({ ...input, records });
        const { matchId, playerId, opponentId, inviteId } = input;
        await store.applyEventEffects(
          matchEventEffectsFixture({
            ...input,
            operationId: "finish-only",
            terminalTimers: [{ matchId, playerId }],
          }),
        );
        const before = store.readPair(input);
        expect(before.claim).toBeNull();
        const receipt = () =>
          ctx.storage.sql
            .exec(
              "SELECT * FROM match_completions_canonical WHERE match_id = ?",
              matchId,
            )
            .one();
        const completion = receipt();
        const alarm = await ctx.storage.getAlarm();
        now += 1000;
        const claim = timerClaimFixture({
          inviteId,
          playerId,
          opponentId,
          turnNumber: game.turnNumber,
          claimedAtMs: future,
          timer:
            source === "player"
              ? MATCH_TIMER_TERMINAL
              : formatMatchTimer(game.turnNumber, future - 1),
        });
        const attach = (operationId: string, evidence = claim) =>
          store.applyEventEffects(
            matchEventEffectsFixture({
              ...input,
              operationId,
              claims: [{ matchId, playerId, opponentId, claim: evidence }],
            }),
          );
        await expect(
          attach(
            "attach",
            timerClaimFixture({
              ...claim,
              timer: formatMatchTimer(game.turnNumber, future + 1),
              claimedAtMs: now - 1,
            }),
          ),
        ).rejects.toThrow("match-state-event-claim-conflict");
        expect(store.readPair(input)).toEqual(before);
        expect(receipt()).toEqual(completion);
        if (source === "player")
          expect(
            await store.claimTimer({ ...input, eventId: "event-one" }),
          ).toEqual({ ok: true });
        expect((await attach("attach")).changedMatchIds).toEqual([]);
        expect((await attach("attach")).changedMatchIds).toEqual([]);
        expect((await attach("equivalent")).changedMatchIds).toEqual([]);
        expect(
          await store.claimTimer({ ...input, eventId: "event-one" }),
        ).toEqual({ ok: true });
        await expect(
          attach(
            "conflicting",
            timerClaimFixture({ ...claim, claimedAtMs: future + 1 }),
          ),
        ).rejects.toThrow("match-state-event-claim-conflict");
        expect(store.readPair(input)).toEqual({ ...before, claim });
        expect(receipt()).toEqual(completion);
        expect(store.effects.nextEffectAt()).toBeNull();
        expect(await ctx.storage.getAlarm()).toBe(alarm);
      });
    },
  );

  it("rolls back canonical timeout and outbox if alarm persistence fails", async () => {
    const { room, input, records } = fixture();
    await runInDurableObject(room, async (_instance, ctx) => {
      const originalAlarm = future + 10_000;
      await ctx.storage.setAlarm(originalAlarm);
      const store = new MatchStateStore(
        ctx.storage,
        options({
          async scheduleAlarm(atMs, transaction) {
            await transaction.setAlarm(atMs);
            throw new Error("injected-alarm-failure");
          },
        }),
      );
      records[0]!.value.timer = formatMatchTimer(game.turnNumber, future - 1);
      await store.createRecords({ ...input, records });
      const before = store.readPair(input);
      await expect(store.claimTimer(input)).rejects.toThrow(
        "injected-alarm-failure",
      );
      expect(store.readPair(input)).toEqual(before);
      expect(store.effects.nextEffectAt()).toBeNull();
      expect(await ctx.storage.getAlarm()).toBe(originalAlarm);
    });
  });

  it("rolls back an effect retry and alarm together if alarm persistence fails", async () => {
    const { room, input, records } = fixture();
    await runInDurableObject(room, async (_instance, ctx) => {
      let failAlarm = false;
      const store = new MatchStateStore(
        ctx.storage,
        options({
          async scheduleAlarm(atMs, transaction) {
            await transaction.setAlarm(atMs);
            if (failAlarm) throw new Error("injected-alarm-failure");
          },
        }),
      );
      records[0]!.value.timer = formatMatchTimer(game.turnNumber, future - 1);
      await store.createRecords({ ...input, records });
      await store.claimTimer(input);
      const before = store.effects.listDueEffects();
      const originalAlarm = await ctx.storage.getAlarm();
      failAlarm = true;
      await expect(
        store.effects.retryEffect(
          captureMatchEffectTarget(before[0]!),
          future + 60_000,
        ),
      ).rejects.toThrow("injected-alarm-failure");
      expect(store.effects.listDueEffects()).toEqual(before);
      expect(store.effects.nextEffectAt()).toBe(future);
      expect(await ctx.storage.getAlarm()).toBe(originalAlarm);
    });
  });

  it("rejects a conflicting effect replay without changing the claim, outbox or alarm", async () => {
    const { room, input, records } = fixture();
    await runInDurableObject(room, async (_instance, ctx) => {
      const store = new MatchStateStore(ctx.storage, options());
      records[0]!.value.timer = formatMatchTimer(game.turnNumber, future - 1);
      await store.createRecords({ ...input, records });
      await store.claimTimer({ ...input, eventId: "event-one" });
      const pair = store.readPair(input);
      const effects = store.effects.listDueEffects();
      const alarm = await ctx.storage.getAlarm();
      await expect(
        store.claimTimer({ ...input, eventId: "event-two" }),
      ).rejects.toMatchObject({
        status: 409,
        code: "failed-precondition",
        message: "match-state-effect-conflict",
      });
      expect(store.readPair(input)).toEqual(pair);
      expect(store.effects.listDueEffects()).toEqual(effects);
      expect(await ctx.storage.getAlarm()).toBe(alarm);
    });
  });

  for (const [condition, resolvedGame] of [
    ["the caller's own turn", { ...game, activeColor: "white" }],
    ["an engine-declared winner", { ...game, winner: "white" }],
  ] as const) {
    for (const operation of ["startTimer", "claimTimer"] as const) {
      it(`rejects ${operation} with ${condition} without changing canonical state`, async () => {
        const { room, input, records } = fixture();
        await runInDurableObject(room, async (_instance, ctx) => {
          const store = new MatchStateStore(
            ctx.storage,
            options({
              resolveGame: () => resolvedGame,
            }),
          );
          records[0]!.value.timer = formatMatchTimer(
            game.turnNumber,
            future - 1,
          );
          await store.createRecords({ ...input, records });
          const before = store.readPair(input);
          const alarm = future + 60_000;
          await ctx.storage.setAlarm(alarm);

          await expect(store[operation](input)).rejects.toMatchObject({
            status: 409,
            code: "failed-precondition",
            message: resolvedGame.winner
              ? "game is already over."
              : operation === "startTimer"
                ? "can't start a timer on your own turn."
                : "can't claim timer victory on your own turn.",
          });
          expect(store.readPair(input)).toEqual(before);
          expect(store.effects.nextEffectAt()).toBeNull();
          expect(store.effects.listDueEffects()).toEqual([]);
          expect(await ctx.storage.getAlarm()).toBe(alarm);
        });
      });
    }
  }

  it("preserves earlier alarms and rejects early, stale-turn, and invalid-history claims", async () => {
    const { room, input, records } = fixture();
    await runInDurableObject(room, async (_instance, ctx) => {
      await ctx.storage.setAlarm(future - 1000);
      records[0]!.value.timer = formatMatchTimer(game.turnNumber, future + 10);
      const store = new MatchStateStore(ctx.storage, options());
      await store.createRecords({ ...input, records });
      await expect(store.claimTimer(input)).rejects.toThrow(
        "can't claim yet, 10 ms remaining",
      );
      const later = new MatchStateStore(
        ctx.storage,
        options({ now: () => future + 11 }),
      );
      const wrongTurn = new MatchStateStore(
        ctx.storage,
        options({
          resolveGame: () => ({ ...game, turnNumber: game.turnNumber + 1 }),
        }),
      );
      await expect(wrongTurn.claimTimer(input)).rejects.toThrow(
        "can't claim this timer anymore",
      );
      const invalid = new MatchStateStore(
        ctx.storage,
        options({ resolveGame: () => ({ ...game, historyValid: false }) }),
      );
      await expect(invalid.claimTimer(input)).rejects.toThrow(
        "something is wrong with the moves.",
      );
      await later.claimTimer(input);
      expect(await ctx.storage.getAlarm()).toBe(future - 1000);
    });
  });

  it("does not claim after a move advanced the turn or after surrender", async () => {
    const { room, input, records } = fixture();
    await runInDurableObject(room, async (_instance, ctx) => {
      records[0]!.value.timer = formatMatchTimer(game.turnNumber, future - 1);
      const store = new MatchStateStore(
        ctx.storage,
        options({
          resolveGame: (player) => ({
            ...game,
            turnNumber: player.flatMovesString
              ? game.turnNumber + 1
              : game.turnNumber,
          }),
        }),
      );
      await store.createRecords({ ...input, records });
      await store.move(move(input));
      await expect(store.claimTimer(input)).rejects.toThrow(
        "can't claim this timer anymore",
      );
      await store.surrender({
        inviteId: input.inviteId,
        matchId: input.matchId,
        epoch: input.epoch,
        playerId: input.opponentId,
      });
      await expect(store.claimTimer(input)).rejects.toThrow(
        "game is already over.",
      );
      expect(store.effects.nextEffectAt()).toBeNull();
    });
  });

  it("retains exact imported records, deadlines, and source evidence after eviction", async () => {
    const { room, input, records } = fixture();
    const retained = {
      inviteId: input.inviteId,
      epoch: 4,
      importId: "cutover-one",
      records: records.map(({ marker, ...record }) => ({
        ...record,
        value: matchDocumentFixture({
          ...record.value,
          sessionCreation: marker,
        }),
      })),
      claims: [
        {
          matchId: input.matchId,
          value: timerClaimFixture({
            inviteId: input.inviteId,
            playerId: input.playerId,
            opponentId: input.opponentId,
            status: "pending",
            expiresAtMs: future - 1,
          }),
        },
      ],
    };
    Reflect.set(
      retained.records[0]!.value,
      "timer",
      formatMatchTimer(game.turnNumber, future - 60_000),
    );
    await runInDurableObject(room, async (_instance, ctx) => {
      const store = new MatchStateStore(ctx.storage, options());
      seedRetainedMatchState(ctx.storage, retained);
      expect(store.readSource()).toMatchObject({
        status: "active",
        epoch: 4,
        importId: retained.importId,
        digest: "a".repeat(64),
      });
      expect(store.readPair({ ...input, epoch: 4 }).playerMatch).toEqual(
        retained.records[0]!.value,
      );
      await expect(store.createRecords({ ...input, records })).rejects.toThrow(
        "match-state-authority-unavailable",
      );
    });
    await evictDurableObject(room);
    await runInDurableObject(room, async (_instance, ctx) => {
      const store = new MatchStateStore(ctx.storage, options());
      expect(store.readSource()).toMatchObject({
        status: "active",
        epoch: 4,
        digest: "a".repeat(64),
      });
      expect(store.readPair({ ...input, epoch: 4 }).playerMatch).toEqual(
        retained.records[0]!.value,
      );
      expect(store.readPair({ ...input, epoch: 4 }).claim).toEqual(
        retained.claims[0]!.value,
      );
      const evidence = ctx.storage.sql
        .exec<{ value_json: string }>(
          "SELECT value_json FROM match_state_staged_records WHERE player_id = ?",
          input.playerId,
        )
        .one();
      expect(JSON.parse(evidence.value_json)).toEqual(
        retained.records[0]!.value,
      );
      const claimEvidence = ctx.storage.sql
        .exec<{ value_json: string }>(
          "SELECT value_json FROM match_state_staged_claims WHERE match_id = ?",
          input.matchId,
        )
        .one();
      expect(JSON.parse(claimEvidence.value_json)).toEqual(
        retained.claims[0]!.value,
      );
    });
  });

  it("preserves imported pending fences until their exact expiry", async () => {
    const { room, input, records } = fixture();
    await runInDurableObject(room, async (_instance, ctx) => {
      let now = future;
      const store = new MatchStateStore(
        ctx.storage,
        options({ now: () => now }),
      );
      seedRetainedMatchState(ctx.storage, {
        ...input,
        importId: "pending-claim",
        records: records.map(({ matchId, playerId, value }) => ({
          matchId,
          playerId,
          value,
        })),
        claims: [
          {
            matchId: input.matchId,
            value: { status: "pending", expiresAtMs: future + 10 },
          },
        ],
      });
      await expect(store.move(move(input))).rejects.toThrow(
        "match-move-blocked",
      );
      now += 10;
      expect((await store.move(move(input))).outcome).toBe("applied");
    });
  });

  it.each(["imported", "sealed"] as const)(
    "prevents a player retry from attaching wrong-turn evidence to a previously %s untimed result",
    async (origin) => {
      const { room, input, records } = fixture();
      const { inviteId, matchId, playerId, opponentId, epoch } = input;
      const position = new Game();
      for (const record of records) record.value.fen = position.toFen();
      records[0]!.value.timer = MATCH_TIMER_TERMINAL;
      expect(position.activeColor).toBe(records[0]!.value.color);
      const before = await runInDurableObject(room, async (_, { storage }) => {
        const store = new MatchStateStore(storage, { now: () => future });
        if (origin === "imported")
          seedRetainedMatchState(storage, {
            ...input,
            importId: "untimed",
            records,
          });
        else await store.createRecords({ ...input, records });
        const pair = store.readPair(input);
        expect(pair.claim).toBeNull();
        expect(pair.outcomeUnderReview).toBeUndefined();
        expect(pair.revision).toBe(origin === "imported" ? 0 : 1);
        return pair;
      });
      await evictDurableObject(room);
      await runInDurableObject(room, async (_, { storage }) => {
        const store = new MatchStateStore(storage, { now: () => future + 1 });
        const receipt = store.completions.sealedResult(matchId);
        const alarm = await storage.getAlarm();
        await expect(store.claimTimer(input)).rejects.toThrow(
          "match-state-event-claim-conflict",
        );
        await expect(
          store.applyEventEffects(
            matchEventEffectsFixture({
              inviteId,
              epoch,
              operationId: "attach",
              claims: [
                {
                  matchId,
                  playerId,
                  opponentId,
                  claim: timerClaimFixture({
                    inviteId,
                    playerId,
                    opponentId,
                    turnNumber: position.turnNumber,
                    timer: MATCH_TIMER_TERMINAL,
                    claimedAtMs: future,
                  }),
                },
              ],
            }),
          ),
        ).rejects.toThrow("match-state-event-claim-conflict");
        expect(store.readPair(input)).toEqual(before);
        expect(store.completions.sealedResult(matchId)).toEqual(receipt);
        expect(store.effects.nextEffectAt()).toBeNull();
        expect(await storage.getAlarm()).toBe(alarm);
        await storage.deleteAlarm();
      });
    },
  );

  it.each(["player", "event"] as const)(
    "attaches missing %s evidence without turning an archived timer into a new result",
    async (source) => {
      const { room, input, records } = fixture();
      await runInDurableObject(room, async (_, { storage }) => {
        const store = new MatchStateStore(storage, options());
        records[0]!.value.timer = MATCH_TIMER_TERMINAL;
        seedRetainedMatchState(storage, {
          ...input,
          importId: "finished",
          records,
        });
        const { inviteId, matchId, playerId, opponentId } = input;
        if (source === "player") await store.claimTimer(input);
        else
          await store.applyEventEffects(
            matchEventEffectsFixture({
              ...input,
              operationId: "evidence",
              claims: [
                {
                  matchId,
                  playerId,
                  opponentId,
                  claim: timerClaimFixture({
                    inviteId,
                    playerId,
                    opponentId,
                    turnNumber: game.turnNumber,
                    timer: MATCH_TIMER_TERMINAL,
                  }),
                },
              ],
            }),
          );
        expect(store.readPair(input)).toMatchObject({
          revision: 0,
          claim: { status: "claimed", playerId },
        });
        expect(store.completions.has(matchId)).toBe(false);
      });
    },
  );

  it.each([false, true])(
    "repairs only valid imported timer events on explicit retry (under review: %s)",
    async (disputed) => {
      const { room, input, records } = fixture();
      const { inviteId, matchId, playerId, opponentId } = input;
      const position = new Game();
      const fen = position.toFen();
      const claimedAtMs = future - 50;
      records[0]!.value = match(disputed ? "white" : "black", {
        fen,
        timer: MATCH_TIMER_TERMINAL,
      });
      records[1]!.value = match(disputed ? "black" : "white", { fen });
      const claim = timerClaimFixture({
        inviteId,
        playerId,
        opponentId,
        turnNumber: position.turnNumber,
        timer: formatMatchTimer(position.turnNumber, future - 100),
        claimedAtMs,
      });
      await runInDurableObject(room, async (_, { storage }) => {
        seedRetainedMatchState(storage, {
          ...input,
          importId: "event-claim",
          records,
          claims: [{ matchId, value: claim }],
        });
        const store = new MatchStateStore(storage, { now: () => future });
        const before = store.readPair(input);
        expect(before.revision).toBe(0);
        expect(!!before.outcomeUnderReview).toBe(disputed);
        const retry = () =>
          store.claimTimer({ ...input, eventId: "event-one" });
        await retry();
        expect(store.readPair(input)).toEqual(before);
        expect(store.completions.has(matchId)).toBe(false);
        if (disputed) {
          expect(store.effects.nextEffectAt()).toBeNull();
          expect(await storage.getAlarm()).toBeNull();
          store.effects.insertTimerClaim(
            { ...input, eventId: "event-one" },
            claimedAtMs,
          );
          const [pending] = store.effects.listDueEffects();
          expect(await store.recoverTimerEffect(pending!)).toBe(false);
          expect(store.completions.has(matchId)).toBe(false);
          return;
        }
        await retry();
        const effects = store.effects.listDueEffects();
        expect(effects).toMatchObject([
          {
            eventId: "event-one",
            claimedAtMs,
            sourceKey: `timer:${inviteId}:${matchId}`,
          },
        ]);
        expect(await storage.getAlarm()).toBe(future);
        expect(await store.recoverTimerEffect(effects[0]!)).toBe(true);
        store.effects.completeEffect(captureMatchEffectTarget(effects[0]!));
        await storage.deleteAlarm();
        await retry();
        expect(await storage.getAlarm()).toBeNull();
        expect(store.effects.nextEffectAt()).toBeNull();
        expect(store.completions.has(matchId)).toBe(false);
      });
    },
  );

  it("records a committed quarantine even when the timer request returns a conflict", async () => {
    const { room, input, records } = fixture();
    const { inviteId, matchId, playerId, opponentId } = input;
    const game = new Game();
    for (const record of records) record.value.fen = game.toFen();
    records[0]!.value.timer = MATCH_TIMER_TERMINAL;
    const claim = timerClaimFixture({
      inviteId,
      playerId,
      opponentId,
      turnNumber: game.turnNumber,
      timer: formatMatchTimer(game.turnNumber, 100),
      claimedAtMs: 200,
    });
    await runInDurableObject(room, (_, { storage }) => {
      seedRetainedMatchState(storage, {
        ...input,
        importId: "conflict",
        records,
        claims: [{ matchId, value: claim }],
      });
      storage.sql.exec(
        "INSERT INTO match_state_revisions_canonical(match_id,revision) VALUES (?, 2)",
        matchId,
      );
    });
    expect(
      await canonicalMatchRpc(env, inviteId).claimCanonicalMatchTimer(input),
    ).toMatchObject({ ok: false, status: 409 });
    await evictDurableObject(room);
    await runInDurableObject(room, (_, { storage }) => {
      expect(
        storage.sql
          .exec(
            `SELECT status, business_outcome, json_extract(result_json, '$.reason') AS reason
         FROM timer_handoff_writer_outcomes WHERE mutation_id LIKE 'claim-timer:%'`,
          )
          .one(),
      ).toEqual({
        status: "committed",
        business_outcome: "committed",
        reason: "state-conflict",
      });
      expect(
        storage.sql
          .exec(
            "SELECT json_extract(review_json, '$.result') AS reason FROM match_completions_canonical",
          )
          .one(),
      ).toEqual({ reason: "state-conflict" });
    });
  });

  it("preserves committed import claims and read-only idempotent move recognition", async () => {
    const { room, input, records } = fixture();
    await runInDurableObject(room, async (_instance, ctx) => {
      const store = new MatchStateStore(ctx.storage, options());
      seedRetainedMatchState(ctx.storage, {
        ...input,
        importId: "committed-claim",
        records: records.map(({ matchId, playerId, value }) => ({
          matchId,
          playerId,
          value:
            playerId === input.playerId
              ? {
                  ...value,
                  fen: classic.first.fen,
                  flatMovesString: classic.first.input,
                  timer: MATCH_TIMER_TERMINAL,
                }
              : value,
        })),
        claims: [
          {
            matchId: input.matchId,
            value: {
              inviteId: input.inviteId,
              playerId: input.playerId,
              opponentId: input.opponentId,
              status: "claimed",
              timer: formatMatchTimer(game.turnNumber, future - 100),
              turnNumber: game.turnNumber,
              claimedAtMs: future - 50,
              expiresAtMs: null,
            },
          },
        ],
      });
      expect((await store.move(move(input))).outcome).toBe("already-applied");
      expect(store.completions.has(input.matchId)).toBe(false);
      await expect(
        store.move(
          move(input, {
            previousFlatMovesString: classic.first.input,
            flatMovesString: classic.both,
            fen: classic.second.fen,
          }),
        ),
      ).rejects.toThrow("match-move-finished");
      await store.claimTimer(input);
      expect(store.effects.nextEffectAt()).toBeNull();
      expect(
        timerClaimRecordFixture(store.readPair(input).claim)?.claimedAtMs,
      ).toBe(future - 50);
    });
  });

  it("acknowledges an exact event receipt after an older Worker finished the other clock", async () => {
    const { room, input, records } = fixture();
    const { inviteId, matchId, playerId, opponentId } = input;
    const timer = formatMatchTimer(game.turnNumber, future - 100);
    records[0]!.value.timer = timer;
    const claim = timerClaimFixture({
      inviteId,
      playerId,
      opponentId,
      timer,
      turnNumber: game.turnNumber,
      claimedAtMs: future,
    });
    const intent = matchEventEffectsFixture({
      ...input,
      operationId: "first-timer",
      claims: [{ matchId, playerId, opponentId, claim }],
    });
    await runInDurableObject(room, async (_, { storage }) => {
      const store = new MatchStateStore(storage, options());
      await store.createRecords({ ...input, records });
      await store.applyEventEffects(intent);
      storage.sql.exec("DELETE FROM match_completions_canonical");
      storage.sql.exec(
        "UPDATE match_state_records_canonical SET value_json = json_set(value_json, '$.timer', json(?)) WHERE player_id = ?",
        JSON.stringify(MATCH_TIMER_TERMINAL),
        opponentId,
      );
      storage.sql.exec(
        "UPDATE match_state_revisions_canonical SET revision = revision + 1",
      );
      await storage.deleteAlarm();
      const before = store.readPair(input);
      expect(before.outcomeUnderReview).toBe(true);
      expect(await store.applyEventEffects(intent)).toEqual({
        records: [],
        changedMatchIds: [],
      });
      await expect(
        store.applyEventEffects({ ...intent, claims: [] }),
      ).rejects.toThrow("match-state-event-effect-conflict");
      expect(store.readPair(input)).toEqual(before);
      expect(await storage.getAlarm()).toBeNull();
    });
  });

  it("applies event effects atomically and fences replay payloads", async () => {
    const { room, input, records } = fixture();
    await runInDurableObject(room, async (_instance, ctx) => {
      const store = new MatchStateStore(ctx.storage, options());
      await store.createRecords({ ...input, records });
      const effect = matchEventEffectsFixture({
        ...input,
        operationId: "event-transition",
        terminalTimers: [{ matchId: input.matchId, playerId: input.playerId }],
      });
      expect((await store.applyEventEffects(effect)).changedMatchIds).toEqual([
        input.matchId,
      ]);
      const revision = store.readPair(input).revision;
      expect((await store.applyEventEffects(effect)).changedMatchIds).toEqual(
        [],
      );
      expect(store.readPair(input).revision).toBe(revision);
      await expect(
        store.applyEventEffects({
          ...effect,
          terminalTimers: [
            { matchId: input.matchId, playerId: input.opponentId },
          ],
        }),
      ).rejects.toThrow("match-state-event-effect-conflict");
      await expect(
        store.applyEventEffects({
          ...effect,
          operationId: "conflicting-winner",
          terminalTimers: [
            { matchId: input.matchId, playerId: input.opponentId },
          ],
        }),
      ).rejects.toThrow("match-state-completed");
      expect(store.readPair(input).revision).toBe(revision);
      await expect(
        store.applyEventEffects({
          ...effect,
          operationId: "failed-event-transition",
          terminalTimers: [
            { matchId: input.matchId, playerId: input.playerId },
            { matchId: `${input.matchId}1`, playerId: input.playerId },
          ],
        }),
      ).rejects.toThrow("match-state-event-match-missing");
      expect(
        matchRecordFixture(store.readPair(input).opponentMatch)?.timer,
      ).toEqual({ state: "idle" });
    });
  });
});
