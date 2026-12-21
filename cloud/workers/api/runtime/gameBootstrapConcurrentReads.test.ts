import { env } from "cloudflare:workers";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { ApplicationDataUnavailable } from "../src/applicationDataControl.ts";
import { currentApplicationAdmission } from "../src/applicationExecution.ts";
import {
  collectD1Telemetry,
  type D1TelemetrySummary,
} from "../src/d1Telemetry.ts";
import { InviteReactions } from "../src/inviteReactions.ts";
import { activateCanonicalApplicationFixture } from "./applicationRoomFixture.ts";
import {
  admittedLocalMatchRoom,
  runInCanonicalMatchRoom,
} from "./canonicalMatchTestFixture.ts";
import { observeRoomPrefetches } from "./gameBootstrapTestUtils.ts";
import { closeGameSockets, gameSocketFixture } from "./gameSocketFixture.ts";

beforeAll(activateCanonicalApplicationFixture);
afterEach(async () => {
  vi.restoreAllMocks();
  await closeGameSockets();
});

it.each(["cold", "after a denied admission"])(
  "bounds guarded invite reads across eight independent admissions (%s)",
  async (scenario) => {
    const { room, inviteId, matchId } = await gameSocketFixture();
    const metrics: D1TelemetrySummary[] = [];
    await runInCanonicalMatchRoom(room, async (_, state) => {
      await collectD1Telemetry(
        env,
        async (measured) => {
          const instance = new InviteReactions(state, measured);
          if (scenario === "after a denied admission") {
            const parent = currentApplicationAdmission()!;
            await expect(
              instance.readMatches(
                inviteId,
                matchId,
                {},
                {
                  ...parent,
                  generation: parent.generation + 1,
                },
              ),
            ).rejects.toBeInstanceOf(ApplicationDataUnavailable);
          }
          const target = admittedLocalMatchRoom(instance);
          const measureRead = observeRoomPrefetches(env.PROFILE_GAMES_DB);
          const results = await measureRead("burst", 1, () =>
            Promise.all(
              Array.from({ length: 8 }, () =>
                target.readMatches(inviteId, matchId),
              ),
            ),
          );
          expect(results[0]).toMatchObject({
            status: "ok",
            snapshot: { inviteId, matchId },
          });
          for (const result of results) expect(result).toEqual(results[0]);
        },
        { onComplete: (summary) => metrics.push(summary) },
      );
    });
    const burst = metrics[0]!.phases.burst!.d1;
    expect(burst).toMatchObject({
      callsWithoutMetadata: 1,
      failedCalls: 0,
    });
    const batched = { calls: 17, metadataResults: 24 };
    const followerFirst = { calls: 18, metadataResults: 28 };
    expect([batched, followerFirst]).toContainEqual({
      calls: burst.calls,
      metadataResults: burst.metadataResults,
    });
  },
);

it("allows a second caller to finish while the first admission response is delayed", async () => {
  const { room, inviteId, matchId } = await gameSocketFixture();
  await runInCanonicalMatchRoom(room, async (_, state) => {
    const target = admittedLocalMatchRoom(new InviteReactions(state, env));
    const db = env.PROFILE_GAMES_DB;
    const session = db.withSession("first-primary");
    const batch = session.batch.bind(session);
    const admitted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(db, "withSession").mockReturnValueOnce(session);
    vi.spyOn(session, "batch").mockImplementationOnce(async (statements) => {
      const rows = await batch(statements);
      admitted.resolve();
      await release.promise;
      return rows;
    });
    const first = target.readMatches(inviteId, matchId);
    await admitted.promise;
    const second = await target
      .readMatches(inviteId, matchId)
      .finally(release.resolve);
    expect(second).toMatchObject({
      status: "ok",
      snapshot: { inviteId, matchId },
    });
    expect(await first).toEqual(second);
  });
});
