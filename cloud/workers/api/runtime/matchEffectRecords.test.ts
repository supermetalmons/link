import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { runInCanonicalMatchWriterFixture } from "./canonicalMatchTestFixture.ts";
import { InviteAlarmCoordinator } from "../src/inviteAlarmCoordinator.ts";
import { MatchEffectsOutbox } from "../src/matchEffectsOutbox.ts";
import { MatchEffectsDispatcher } from "../src/matchEffectsDispatcher.ts";
import {
  captureMatchEffectTarget,
  createTimerClaimEffectPayload,
  readDueMatchEffect,
} from "../src/matchEffectCodec.ts";

const input = {
  inviteId: "invite",
  matchId: "invite",
  playerId: "host",
  opponentId: "guest",
  epoch: 1,
  eventId: "event",
};
async function fixture(
  work: (storage: DurableObjectStorage) => void | Promise<void>,
) {
  const room = env.INVITE_REACTIONS.getByName(
    `strict-effect-${crypto.randomUUID()}`,
  );
  await runInCanonicalMatchWriterFixture(room, async (_instance, state) => {
    try {
      await work(state.storage);
    } finally {
      await state.storage.deleteAlarm();
    }
  });
}

function roomAlarm(storage: DurableObjectStorage) {
  const coordinator = new InviteAlarmCoordinator(storage, {
    expireSessions: () => null,
    prepareInviteChannels: () => null,
    refreshMatches: async () => {},
    dispatchEffects: async () => {},
    inviteDeadline: () => null,
    matchDeadline: () => null,
    effectDeadline: () => null,
  });
  return coordinator.schedule.bind(coordinator);
}

describe("canonical match effect persistence", () => {
  it("schedules the earliest retry when a malformed row and failed delivery share a page", async () => {
    await fixture(async (storage) => {
      let timestamp = Date.now() + 120_000;
      const now = () => timestamp;
      const scheduleAlarm = roomAlarm(storage);
      const outbox = new MatchEffectsOutbox(storage, { now, scheduleAlarm });
      outbox.insertTimerClaim(input, timestamp);
      storage.sql.exec(
        "UPDATE match_state_effects_canonical SET payload_json = json_remove(payload_json, '$.playerId')",
      );
      for (const matchId of ["a", "b"])
        outbox.insertTimerClaim({ ...input, matchId }, timestamp);
      const retryAt = timestamp + 60_000;
      const dispatcher = new MatchEffectsDispatcher(outbox, {
        now,
        scheduleAlarm,
        async deliver(effect) {
          if (effect.matchId === "a") throw new Error("delivery-unavailable");
          timestamp += 500;
        },
      });
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await dispatcher.dispatch();
      } finally {
        log.mockRestore();
      }
      expect(outbox.nextEffectAt()).toBe(retryAt);
      expect(await storage.getAlarm()).toBe(retryAt);
    });
  });

  it("defers a malformed timer effect without blocking the valid claims on either side", async () => {
    await fixture(async (storage) => {
      const timestamp = Date.now() + 120_000;
      const now = () => timestamp;
      const scheduleAlarm = roomAlarm(storage);
      const outbox = new MatchEffectsOutbox(storage, { now, scheduleAlarm });
      for (const matchId of ["a", "b", "c"])
        outbox.insertTimerClaim({ ...input, matchId }, 900);
      const malformed = JSON.stringify({
        ...createTimerClaimEffectPayload({ ...input, matchId: "b" }, 900),
        unknown: "private-field",
      });
      storage.sql.exec(
        "UPDATE match_state_effects_canonical SET payload_json = ? WHERE effect_id = 'timer:invite:b'",
        malformed,
      );
      const delivered: string[] = [];
      const dispatcher = new MatchEffectsDispatcher(outbox, {
        now,
        scheduleAlarm,
        async deliver(effect) {
          delivered.push(effect.matchId);
        },
      });
      expect(() => outbox.listDueEffects()).toThrow(
        "match-state-invalid-effect",
      );
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await dispatcher.dispatch();
        await dispatcher.dispatch();
        expect(log).toHaveBeenCalledOnce();
        expect(log).toHaveBeenCalledWith(
          JSON.stringify({
            event: "canonical_match_effect_invalid",
            count: 1,
          }),
        );
      } finally {
        log.mockRestore();
      }
      expect(delivered).toEqual(["a", "c"]);
      expect(
        storage.sql
          .exec(
            "SELECT effect_id, payload_json, attempts, next_at_ms FROM match_state_effects_canonical WHERE state = 'pending'",
          )
          .toArray(),
      ).toEqual([
        {
          effect_id: "timer:invite:b",
          payload_json: malformed,
          attempts: 1,
          next_at_ms: timestamp + 60_000,
        },
      ]);
      expect(outbox.nextEffectAt()).toBe(timestamp + 60_000);
      expect(await storage.getAlarm()).toBe(timestamp + 60_000);
    });
  });

  it("makes progress past a full page of malformed storage keys, even at the attempt limit", async () => {
    await fixture(async (storage) => {
      const now = () => 1000;
      const scheduleAlarm = vi.fn(async () => {});
      const outbox = new MatchEffectsOutbox(storage, { now, scheduleAlarm });
      for (let index = 0; index < 20; index++) {
        const effectId = `invalid.${index}`;
        storage.sql.exec(
          "INSERT INTO match_state_effects_canonical(effect_id, payload_json, state, next_at_ms, attempts) VALUES (?, ?, 'pending', 900, ?)",
          effectId,
          JSON.stringify({
            ...createTimerClaimEffectPayload(input, 900),
            effectId,
          }),
          index === 0 ? Number.MAX_SAFE_INTEGER : 0,
        );
      }
      outbox.insertTimerClaim(input, 900);
      const deliver = vi.fn(async () => {});
      const dispatcher = new MatchEffectsDispatcher(outbox, {
        now,
        scheduleAlarm,
        deliver,
      });
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await dispatcher.dispatch();
        expect(log).toHaveBeenCalledOnce();
        expect(log).toHaveBeenCalledWith(
          JSON.stringify({
            event: "canonical_match_effect_invalid",
            count: 20,
          }),
        );
        expect(deliver).not.toHaveBeenCalled();
        expect(scheduleAlarm).toHaveBeenLastCalledWith(1000);
        await dispatcher.dispatch();
        expect(deliver).toHaveBeenCalledOnce();
        expect(outbox.nextEffectAt()).toBe(61000);
        expect(outbox.scanDueEffects(61000, 20).invalid?.count).toBe(20);
      } finally {
        log.mockRestore();
      }
    });
  });

  it("does not postpone an effect repaired while an earlier claim is being delivered", async () => {
    await fixture(async (storage) => {
      const now = () => 1000;
      const scheduleAlarm = vi.fn(async () => {});
      const outbox = new MatchEffectsOutbox(storage, { now, scheduleAlarm });
      outbox.insertTimerClaim({ ...input, matchId: "a" }, 900);
      outbox.insertTimerClaim({ ...input, matchId: "b" }, 900);
      const other = createTimerClaimEffectPayload(
        { ...input, matchId: "a" },
        900,
      );
      const mismatched = `{"effectId":"timer:invite:b",${JSON.stringify(other).slice(1)}`;
      storage.sql.exec(
        "UPDATE match_state_effects_canonical SET payload_json = ? WHERE effect_id = 'timer:invite:b'",
        mismatched,
      );
      const delivered: string[] = [];
      const dispatcher = new MatchEffectsDispatcher(outbox, {
        now,
        scheduleAlarm,
        async deliver(effect) {
          delivered.push(effect.matchId);
          if (effect.matchId === "a") {
            storage.sql.exec(
              "UPDATE match_state_effects_canonical SET payload_json = ? WHERE effect_id = 'timer:invite:b'",
              JSON.stringify(
                createTimerClaimEffectPayload({ ...input, matchId: "b" }, 900),
              ),
            );
          }
        },
      });
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await dispatcher.dispatch();
        expect(delivered).toEqual(["a"]);
        expect(outbox.listDueEffects()).toMatchObject([
          { matchId: "b", attempts: 0 },
        ]);
        await dispatcher.dispatch();
        expect(delivered).toEqual(["a", "b"]);
        expect(outbox.nextEffectAt()).toBeNull();
      } finally {
        log.mockRestore();
      }
    });
  });

  it("rolls back a malformed row's retry if its alarm cannot be persisted", async () => {
    await fixture(async (storage) => {
      const now = Date.now();
      const outbox = new MatchEffectsOutbox(storage, {
        now: () => now,
        async scheduleAlarm(atMs, transaction) {
          await transaction.setAlarm(atMs);
          throw new Error("alarm-unavailable");
        },
      });
      outbox.insertTimerClaim(input, now);
      storage.sql.exec(
        "UPDATE match_state_effects_canonical SET payload_json = json_remove(payload_json, '$.playerId')",
      );
      const before = await storage.getAlarm();
      const deliver = vi.fn(async () => {});
      const dispatcher = new MatchEffectsDispatcher(outbox, {
        now: () => now,
        deliver,
        scheduleAlarm: async () => {},
      });
      await expect(dispatcher.dispatch()).rejects.toThrow("alarm-unavailable");
      expect(deliver).not.toHaveBeenCalled();
      expect(
        storage.sql
          .exec("SELECT attempts FROM match_state_effects_canonical")
          .one().attempts,
      ).toBe(0);
      expect(outbox.nextEffectAt()).toBe(now);
      expect(await storage.getAlarm()).toBe(before);
    });
  });

  it("preserves identity through retry, completion and duplicate claim insertion", async () => {
    await fixture(async (storage) => {
      const now = vi.fn(() => 1000);
      const scheduleAlarm = vi.fn(async () => {});
      const outbox = new MatchEffectsOutbox(storage, { now, scheduleAlarm });
      expect(outbox.insertTimerClaim(input, 900)).toBe(1000);
      const [effect] = outbox.listDueEffects(1000);
      expect(effect).toMatchObject({
        schemaVersion: 1,
        state: "pending",
        kind: "timer-claimed",
        effectId: "timer:invite:invite",
        claimedAtMs: 900,
        attempts: 0,
      });
      const target = captureMatchEffectTarget(effect!);
      await outbox.retryEffect(target, 1200);
      expect(outbox.listDueEffects(1000)).toEqual([]);
      expect(outbox.listDueEffects(1200)[0]).toMatchObject({
        effectId: effect!.effectId,
        claimedAtMs: 900,
        attempts: 1,
        nextAtMs: 1200,
      });
      expect(scheduleAlarm).toHaveBeenCalledOnce();
      outbox.completeEffect(target);
      const before = storage.sql
        .exec("SELECT * FROM match_state_effects_canonical")
        .toArray();
      expect(outbox.insertTimerClaim(input, 9999)).toBeNull();
      expect(
        storage.sql
          .exec("SELECT * FROM match_state_effects_canonical")
          .toArray(),
      ).toEqual(before);
      expect(before[0]).toMatchObject({
        state: "completed",
        next_at_ms: null,
        completed_at_ms: 1000,
      });
      expect(() =>
        outbox.insertTimerClaim({ ...input, epoch: 2 }, 900),
      ).toThrow("match-state-effect-conflict");
    });
  });

  it.each(
    [
      null,
      false,
      0,
      "",
      [],
      {},
      { playerId: "host", opponentId: "guest", epoch: 1 },
    ].map((value) => [value]),
  )("rejects incomplete effect %j", async (payload) => {
    await fixture((storage) => {
      expect(() =>
        storage.sql.exec(
          "INSERT INTO match_state_effects_canonical(effect_id, payload_json, state, next_at_ms, attempts) VALUES ('timer:invite:invite', ?, 'pending', 1000, 0)",
          JSON.stringify(payload),
        ),
      ).toThrow();
      expect(() =>
        readDueMatchEffect({
          payload_json: JSON.stringify(payload),
          next_at_ms: 1000,
          attempts: 0,
        }),
      ).toThrow("match-state-invalid-effect");
    });
  });

  it("rejects unknown effect fields and broken schedule state", async () => {
    await fixture((storage) => {
      const payload = createTimerClaimEffectPayload(input, 900);
      expect(() =>
        readDueMatchEffect({
          payload_json: JSON.stringify({ ...payload, unknown: true }),
          next_at_ms: 1000,
          attempts: 0,
        }),
      ).toThrow("match-state-invalid-effect");
      expect(() =>
        storage.sql.exec(
          "INSERT INTO match_state_effects_canonical(effect_id, payload_json, state, next_at_ms, attempts, completed_at_ms) VALUES (?, ?, 'completed', 1000, 0, 1001)",
          payload.effectId,
          JSON.stringify(payload),
        ),
      ).toThrow();
    });
  });
});
