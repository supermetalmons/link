import { env } from "cloudflare:workers";
import { runInCanonicalMatchRoom as runInDurableObject } from "./canonicalMatchTestFixture.ts";
import { afterEach, expect, it, vi } from "vitest";
import type { InviteReactions } from "../src/inviteReactions.ts";
import type { InviteAlarmWork } from "../src/inviteAlarmCoordinator.ts";
import type { MatchWriterStore } from "../src/matchWriterStore.ts";
import type { MatchEffectsOutbox } from "../src/matchEffectsOutbox.ts";

type Room = DurableObjectStub<InviteReactions>;
type AlarmComponents = {
  socketSessions: { nextExpiry: () => number | null };
  inviteChannels: {
    prepareAlarm: () => InviteAlarmWork | null;
    nextAlarm: () => number | null;
  };
  matchSync: {
    alarm: () => Promise<void>;
    nextAlarm: () => number | null;
  };
  matchWriterStore: MatchWriterStore;
  matchState: { effects: MatchEffectsOutbox };
  matchEffects: {
    dispatch: () => Promise<void>;
    dependencies: { deliver: () => Promise<void> };
  };
};

const rooms: Room[] = [];

function fixture() {
  const room = env.INVITE_REACTIONS.getByName(`alarm-${crypto.randomUUID()}`);
  rooms.push(room);
  return room;
}

afterEach(async () => {
  await Promise.all(
    rooms
      .splice(0)
      .map((room) =>
        runInDurableObject(room, (_instance, state) =>
          state.storage.deleteAlarm(),
        ),
      ),
  );
});

it.each([0, Number.MAX_SAFE_INTEGER])(
  "clears the unused invite deadline %i once and keeps later checks read-only",
  async (deadline) => {
    await runInDurableObject(fixture(), (instance, state) => {
      const { inviteChannels } = instance as unknown as AlarmComponents;
      state.storage.sql.exec(
        "INSERT INTO invite_refresh_schedule_canonical (singleton, next_at_ms) VALUES (1, ?)",
        deadline,
      );
      expect(inviteChannels.nextAlarm()).toBe(deadline);
      expect(inviteChannels.prepareAlarm()).toBeNull();
      expect(inviteChannels.nextAlarm()).toBeNull();
      const exec = vi.spyOn(state.storage.sql, "exec");
      try {
        expect(inviteChannels.prepareAlarm()).toBeNull();
        expect(exec.mock.calls.map(([sql]) => sql)).toEqual([
          expect.stringMatching(
            /^SELECT .* FROM invite_refresh_schedule_canonical/,
          ),
        ]);
      } finally {
        exec.mockRestore();
      }
    });
  },
);

it("avoids cohort reads and writer bookkeeping when there are no effects", async () => {
  await runInDurableObject(fixture(), async (instance, state) => {
    const exec = vi.spyOn(state.storage.sql, "exec");
    try {
      await instance.alarm();
      const queries = exec.mock.calls.map(([query]) => query);
      expect(
        queries.some((query) =>
          query.includes("match_state_effects_canonical"),
        ),
      ).toBe(true);
      expect(queries.filter((query) => !query.startsWith("SELECT"))).toEqual(
        [],
      );
      expect(queries.join("\n")).not.toMatch(
        /match_state_timer_cohorts|timer_handoff_writer/,
      );
    } finally {
      exec.mockRestore();
    }
  });
});

it.each([
  [
    "UPDATE application_data_control SET phase = 'closing', migration_id = 'test'",
    "timer-handoff-application-not-active",
  ],
  [
    "UPDATE timer_handoff_control SET phase = 'draining'",
    "timer-handoff-in-progress",
  ],
  [
    "UPDATE timer_handoff_control SET incarnation = 'obsolete'",
    "timer-handoff-in-progress",
  ],
])(
  "rejects a fenced alarm before refreshing sockets: %s",
  async (sql, message) => {
    await runInDurableObject(fixture(), async (instance, state) => {
      const target = instance as unknown as AlarmComponents;
      const expire = vi.spyOn(target.socketSessions, "nextExpiry");
      try {
        state.storage.sql.exec(sql);
        await expect(instance.alarm()).rejects.toThrow(message);
        expect(expire).not.toHaveBeenCalled();
      } finally {
        expire.mockRestore();
        state.storage.sql.exec(
          "UPDATE application_data_control SET phase = 'active', migration_id = NULL",
        );
      }
    });
  },
);

it.each(["valid", "malformed"])(
  "opens a writer only when a %s effect is due",
  async (kind) => {
    const deadline = Date.now() + 120_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(deadline);
    await runInDurableObject(fixture(), async (instance, state) => {
      const {
        matchWriterStore: writer,
        matchState,
        matchEffects,
      } = instance as unknown as AlarmComponents;
      const inviteId = state.id.name!;
      const request = {
        inviteId,
        matchId: inviteId,
        playerId: "host",
        opponentId: "guest",
        epoch: 1,
      };
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const deliver = vi.fn(async () => writer.assertWriter());
      matchEffects.dependencies.deliver = deliver;
      const outcomes = () =>
        state.storage.sql
          .exec(
            "SELECT status FROM timer_handoff_writer_outcomes WHERE mutation_id LIKE 'alarm:%'",
          )
          .toArray();
      try {
        await writer.runWriter({ kind: "claim-timer", request }, () => {
          matchState.effects.insertTimerClaim(request, deadline);
          if (kind === "malformed")
            writer
              .guardStorage()
              .sql.exec(
                "UPDATE match_state_effects_canonical SET payload_json = json_remove(payload_json, '$.playerId')",
              );
        });
        clock.mockReturnValue(deadline - 1);
        await instance.alarm();
        expect(outcomes()).toEqual([]);
        expect(deliver).not.toHaveBeenCalled();
        expect(await state.storage.getAlarm()).toBe(deadline);
        await state.storage.deleteAlarm();
        clock.mockReturnValue(deadline);
        await instance.alarm();
        expect(outcomes()).toEqual([{ status: "completed" }]);
        expect(deliver).toHaveBeenCalledTimes(kind === "valid" ? 1 : 0);
        const next = kind === "valid" ? null : deadline + 60_000;
        expect(matchState.effects.nextEffectAt()).toBe(next);
        expect(await state.storage.getAlarm()).toBe(next);
        expect(log).toHaveBeenCalledTimes(kind === "valid" ? 0 : 1);
      } finally {
        clock.mockRestore();
        log.mockRestore();
      }
    });
  },
);

it.each([null, 0])(
  "rejects a changed fence after socket refresh with next effect %s",
  async (next) => {
    await runInDurableObject(fixture(), async (instance, state) => {
      const target = instance as unknown as AlarmComponents;
      const dispatch = vi.fn(async () => {});
      target.matchEffects.dispatch = dispatch;
      target.matchState.effects.nextEffectAt = vi
        .fn((): number | null => null)
        .mockReturnValueOnce(next);
      target.matchSync.alarm = async () => {
        state.storage.sql.exec(
          "UPDATE timer_handoff_control SET revision = revision + 1",
        );
      };
      await expect(instance.alarm()).rejects.toThrow(
        "timer-handoff-writer-fenced",
      );
      expect(dispatch).not.toHaveBeenCalled();
    });
  },
);

it("refreshes sockets and expiry before awaiting effects, then schedules the earliest deadline", async () => {
  await runInDurableObject(fixture(), async (instance, state) => {
    const target = instance as unknown as AlarmComponents;
    const phases: string[] = [];
    const now = Date.now();
    let started!: () => void;
    let release!: () => void;
    const began = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    target.socketSessions.nextExpiry = () => {
      phases.push("expiry");
      return now + 2_000;
    };
    target.inviteChannels.prepareAlarm = () => ({
      schedule: async () => {
        phases.push("schedule");
      },
      metadata: async () => {
        phases.push("metadata");
      },
      wagers: async () => {
        phases.push("wagers");
      },
    });
    target.inviteChannels.nextAlarm = () => now + 5_000;
    target.matchSync.alarm = async () => {
      phases.push("match");
    };
    target.matchSync.nextAlarm = () => now + 4_000;
    target.matchState.effects.nextEffectAt = vi
      .fn(() => now + 60_000)
      .mockReturnValueOnce(0);
    target.matchEffects.dispatch = async () => {
      phases.push("effects");
      started();
      await gate;
    };
    let finished = false;
    const pending = instance.alarm().then(() => {
      finished = true;
    });
    await began;
    try {
      expect(phases).toEqual([
        "expiry",
        "schedule",
        "metadata",
        "wagers",
        "match",
        "expiry",
        "effects",
      ]);
      expect(finished).toBe(false);
    } finally {
      release();
      await pending;
    }
    expect(await state.storage.getAlarm()).toBe(now + 2_000);
  });
});

it("finishes metadata before refreshing matches without awaiting blocked wagers", async () => {
  await runInDurableObject(fixture(), async (instance) => {
    const target = instance as unknown as AlarmComponents;
    const metadataStarted = Promise.withResolvers<void>();
    const releaseMetadata = Promise.withResolvers<void>();
    const releaseWagers = Promise.withResolvers<void>();
    const matchStarted = Promise.withResolvers<void>();
    const phases: string[] = [];
    target.socketSessions.nextExpiry = () => null;
    target.inviteChannels.prepareAlarm = () => ({
      schedule: async () => {},
      metadata: async () => {
        phases.push("metadata-start");
        metadataStarted.resolve();
        await releaseMetadata.promise;
        phases.push("metadata-end");
      },
      wagers: async () => {
        phases.push("wagers-start");
        await releaseWagers.promise;
        phases.push("wagers-end");
      },
    });
    target.inviteChannels.nextAlarm = () => null;
    target.matchSync.alarm = async () => {
      phases.push("match");
      matchStarted.resolve();
    };
    target.matchSync.nextAlarm = () => null;
    target.matchState.effects.nextEffectAt = vi
      .fn((): number | null => null)
      .mockReturnValueOnce(0);
    target.matchEffects.dispatch = async () => {
      phases.push("effects");
    };
    const pending = instance.alarm();
    await metadataStarted.promise;
    try {
      expect(phases).toEqual(["metadata-start"]);
      releaseMetadata.resolve();
      await matchStarted.promise;
      expect(phases).toEqual([
        "metadata-start",
        "metadata-end",
        "wagers-start",
        "match",
      ]);
    } finally {
      releaseMetadata.resolve();
      releaseWagers.resolve();
      await pending;
    }
    expect(phases.slice(-2)).toEqual(["wagers-end", "effects"]);
  });
});

for (const failed of [
  "prepare",
  "schedule",
  "metadata",
  "wagers",
  "match",
  "effects",
] as const) {
  it(`continues after a ${failed} failure, reschedules and surfaces the original error`, async () => {
    await runInDurableObject(fixture(), async (instance, state) => {
      const target = instance as unknown as AlarmComponents;
      const phases: string[] = [];
      const error = new Error(`${failed}-alarm-failed`);
      const deadline = Date.now() + 5_000;
      const run = async (phase: string) => {
        phases.push(phase);
        if (phase === failed) throw error;
        if (phase === "effects") throw new Error("later-effect-failure");
      };
      target.socketSessions.nextExpiry = () => {
        phases.push("expiry");
        return null;
      };
      target.inviteChannels.prepareAlarm = () => {
        phases.push("prepare");
        if (failed === "prepare") throw error;
        return {
          schedule: () => run("schedule"),
          metadata: () => run("metadata"),
          wagers: () => run("wagers"),
        };
      };
      target.inviteChannels.nextAlarm = () => deadline;
      target.matchSync.alarm = () => run("match");
      target.matchSync.nextAlarm = () => deadline + 1_000;
      target.matchState.effects.nextEffectAt = vi
        .fn(() => deadline + 60_000)
        .mockReturnValueOnce(0);
      target.matchEffects.dispatch = () => run("effects");
      await expect(instance.alarm()).rejects.toBe(error);
      expect(phases).toEqual([
        "expiry",
        "prepare",
        ...(failed === "prepare" ? [] : ["schedule", "metadata", "wagers"]),
        "match",
        "expiry",
        "effects",
        "expiry",
      ]);
      expect(await state.storage.getAlarm()).toBe(deadline);
    });
  });
}

it("schedules surviving deadlines when another component cannot read its deadline", async () => {
  await runInDurableObject(fixture(), async (instance, state) => {
    const target = instance as unknown as AlarmComponents;
    const error = new Error("invite-deadline-unavailable");
    const deadline = Date.now() + 2_000;
    target.socketSessions.nextExpiry = () => deadline;
    target.inviteChannels.prepareAlarm = () => null;
    target.inviteChannels.nextAlarm = () => {
      throw error;
    };
    target.matchSync.alarm = async () => {};
    target.matchSync.nextAlarm = () => deadline + 5_000;
    target.matchState.effects.nextEffectAt = () => deadline + 60_000;
    target.matchEffects.dispatch = async () => {};
    await expect(instance.alarm()).rejects.toBe(error);
    expect(await state.storage.getAlarm()).toBe(deadline);
  });
});
