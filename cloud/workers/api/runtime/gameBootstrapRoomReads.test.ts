import { INVITE_METADATA_REFRESH_MS } from "@mons/shared/invite-metadata";
import type { InviteDocument } from "@mons/shared/invite-records";
import { MATCH_SYNC_REFRESH_MS } from "@mons/shared/match-sync";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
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
import { classic } from "./roundFixture.ts";

beforeAll(activateCanonicalApplicationFixture);
afterEach(async () => {
  vi.restoreAllMocks();
  await closeGameSockets();
});

it("bounds gameplay D1 calls on cold and cached bootstrap room reads", async () => {
  const { room, inviteId, matchId, invite } = await gameSocketFixture();
  const metrics: D1TelemetrySummary[] = [];
  await runInCanonicalMatchRoom(room, async (_, state) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    await collectD1Telemetry(
      env,
      async (measured) => {
        const target = admittedLocalMatchRoom(
          new InviteReactions(state, measured),
        );
        const read = () => target.readMatches(inviteId, matchId);
        const measureRead = observeRoomPrefetches(env.PROFILE_GAMES_DB);
        const cold = await measureRead("cold", 1, read);
        expect(cold).toMatchObject({
          status: "ok",
          snapshot: {
            inviteId,
            matchId,
            hostPlayerId: invite.hostId,
            guestPlayerId: invite.guestId,
            hostMatch: { fen: classic.initial },
            guestMatch: { fen: classic.initial },
          },
        });
        expect(await measureRead("cached", 0, read)).toEqual(cold);
        clock.mockReturnValue(now + MATCH_SYNC_REFRESH_MS);
        expect(await measureRead("matchExpired", 0, read)).toEqual(cold);
        clock.mockReturnValue(now + INVITE_METADATA_REFRESH_MS - 1);
        expect(await measureRead("beforeInviteExpiry", 0, read)).toEqual(cold);
        clock.mockReturnValue(now + INVITE_METADATA_REFRESH_MS);
        expect(await measureRead("matchStillFresh", 0, read)).toEqual(cold);
        clock.mockReturnValue(
          now + INVITE_METADATA_REFRESH_MS + MATCH_SYNC_REFRESH_MS,
        );
        expect(await measureRead("inviteExpired", 1, read)).toEqual(cold);
        expect(
          await measureRead("forced", 1, () =>
            target.readMatches(inviteId, matchId, { fresh: true }),
          ),
        ).toEqual(cold);
        expect(
          await measureRead("missing", 1, () =>
            target.readMatches(inviteId, `${inviteId}1`, {
              fresh: true,
              metadataOnMissing: true,
            }),
          ),
        ).toMatchObject({
          status: "missing",
          latestMetadata: cold.status === "ok" ? cold.metadata : null,
        });
      },
      { onComplete: (summary) => metrics.push(summary) },
    );
  });
  const refresh = {
    d1: {
      calls: 3,
      failedCalls: 0,
      metadataResults: 3,
      callsWithoutMetadata: 1,
    },
  };
  const cached = { d1: { calls: 2, failedCalls: 0, metadataResults: 3 } };
  expect(metrics[0]?.phases).toMatchObject({
    cold: refresh,
    cached,
    matchExpired: cached,
    beforeInviteExpiry: cached,
    matchStillFresh: cached,
    inviteExpired: refresh,
    forced: refresh,
    missing: refresh,
  });
});

function duringAdmission(
  invite: InviteDocument,
  change: (values: unknown[]) => Promise<void>,
) {
  const db = env.PROFILE_GAMES_DB;
  const session = db.withSession("first-primary");
  const batch = session.batch.bind(session);
  vi.spyOn(db, "withSession").mockReturnValueOnce(session);
  vi.spyOn(session, "batch").mockImplementationOnce(async (statements) => {
    const rows = await batch(statements);
    const values = rows.flatMap((row) => row.results);
    expect(values).toContainEqual(
      expect.objectContaining({
        source_json: JSON.stringify(invite),
        revision: 1,
      }),
    );
    await change(values);
    return rows;
  });
}

it.each(["refresh", "invalidate", "expiry"])(
  "repeats the guarded read after %s even with an unchanged source revision",
  async (change) => {
    const { room, inviteId, matchId, invite } = await gameSocketFixture();
    await runInCanonicalMatchRoom(room, async (_, state) => {
      const target = admittedLocalMatchRoom(new InviteReactions(state, env));
      const db = env.PROFILE_GAMES_DB;
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const nextSession = db.withSession("first-primary");
      const guardedRead = vi.spyOn(nextSession, "batch");
      duringAdmission(invite, async () => {
        if (change === "refresh") await target.readMetadata(inviteId);
        if (change === "invalidate")
          await target.notifyMetadataChanged(inviteId);
        if (change === "expiry")
          clock.mockReturnValue(now + INVITE_METADATA_REFRESH_MS);
        vi.mocked(db.withSession).mockReturnValueOnce(nextSession);
      });
      expect(
        await target.readMatches(inviteId, matchId, { fresh: true }),
      ).toMatchObject({
        status: "ok",
        snapshot: { guestPlayerId: invite.guestId },
        metadata: { snapshot: { guestId: invite.guestId } },
      });
      expect(guardedRead).toHaveBeenCalledTimes(1);
      expect(guardedRead.mock.calls[0]?.[0]).toHaveLength(4);
    });
  },
);

function removeGuest(inviteId: string, invite: InviteDocument) {
  return env.PROFILE_GAMES_DB.prepare(
    "UPDATE invite_sources_canonical SET source_json = ?, revision = revision + 1 WHERE invite_id = ?",
  ).bind(JSON.stringify({ ...invite, guestId: null }), inviteId);
}

it.each(["active rollout", "移行"])(
  "reads the invite only after the deferred admission commits (%s)",
  async (migrationId) => {
    const { room, inviteId, matchId, invite } = await gameSocketFixture();
    await runInCanonicalMatchRoom(room, async (_, state) => {
      const db = env.PROFILE_GAMES_DB;
      await db
        .prepare("UPDATE application_data_control SET migration_id = ?")
        .bind(migrationId)
        .run();
      try {
        const session = db.withSession("first-primary");
        const batch = session.batch.bind(session);
        vi.spyOn(db, "withSession")
          .mockReturnValueOnce(session)
          .mockReturnValueOnce(session);
        const inserts: D1Result[] = [];
        let admissionRead: D1Result | undefined;
        vi.spyOn(session, "batch").mockImplementation(async (statements) => {
          const rows = await batch(statements);
          inserts.push(rows[0]!);
          if (inserts.length === 1) admissionRead = rows[1];
          else await removeGuest(inviteId, invite).run();
          return rows;
        });
        const metrics: D1TelemetrySummary[] = [];
        const result = await collectD1Telemetry(
          env,
          (measured) =>
            admittedLocalMatchRoom(
              new InviteReactions(state, measured),
            ).readMatches(inviteId, matchId),
          { onComplete: (summary) => metrics.push(summary) },
        );
        expect(result).toMatchObject({
          status: "ok",
          snapshot: { guestPlayerId: null, guestMatch: null },
          metadata: { snapshot: { guestId: null } },
        });
        expect(admissionRead?.results).toMatchObject([
          {
            migration_id: migrationId,
            prefetch: null,
            source_json: null,
            revision: null,
          },
        ]);
        expect(inserts).toMatchObject([
          { meta: { changes: 0 }, results: [] },
          { meta: { changes: 1 }, results: [] },
        ]);
        expect(metrics[0]?.d1).toMatchObject({
          calls: 5,
          failedCalls: 0,
          metadataResults: 8,
          callsWithoutMetadata: 1,
        });
      } finally {
        await db
          .prepare("UPDATE application_data_control SET migration_id = NULL")
          .run();
      }
    });
  },
);

it("discards a prefetch that expires while the primary check is returning", async () => {
  const { room, inviteId, matchId, invite } = await gameSocketFixture();
  await runInCanonicalMatchRoom(room, async (_, state) => {
    const target = admittedLocalMatchRoom(new InviteReactions(state, env));
    const db = env.PROFILE_GAMES_DB;
    const now = Date.now();
    const expiresAt = now + INVITE_METADATA_REFRESH_MS;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const session = db.withSession("first-primary");
    const prepare = session.prepare.bind(session);
    vi.spyOn(session, "prepare").mockImplementationOnce((query) => {
      const statement = prepare(query);
      const bind = statement.bind.bind(statement);
      vi.spyOn(statement, "bind").mockImplementationOnce((...args) => {
        const bound = bind(...args);
        const first = bound.first.bind(bound);
        vi.spyOn(bound, "first").mockImplementationOnce(async () => {
          const result = await first();
          expect(result).toEqual({ pending: 0, revision: 1 });
          await removeGuest(inviteId, invite).run();
          clock.mockReturnValue(expiresAt);
          return result;
        });
        return bound;
      });
      return statement;
    });
    duringAdmission(invite, async () => {
      clock.mockReturnValue(expiresAt - 1);
      vi.mocked(db.withSession).mockReturnValueOnce(session);
    });
    const current = await target.readMatches(inviteId, matchId, {
      fresh: true,
    });
    expect(current).toMatchObject({
      status: "ok",
      snapshot: { guestPlayerId: null, guestMatch: null },
      metadata: { snapshot: { guestId: null } },
    });
    clock.mockReturnValue(expiresAt + INVITE_METADATA_REFRESH_MS - 1);
    expect(await target.readMatches(inviteId, matchId)).toEqual(current);
  });
});

it("discards a source revised during admission without a room notification", async () => {
  const { room, inviteId, matchId, invite } = await gameSocketFixture();
  await runInCanonicalMatchRoom(room, async (_, state) => {
    const target = admittedLocalMatchRoom(new InviteReactions(state, env));
    duringAdmission(invite, async () => {
      await removeGuest(inviteId, invite).run();
    });
    expect(
      await target.readMatches(inviteId, matchId, { fresh: true }),
    ).toMatchObject({
      status: "ok",
      snapshot: { guestPlayerId: null, guestMatch: null },
      metadata: { snapshot: { guestId: null } },
    });
  });
});

it("returns fresh metadata on a missing selection only when requested by bootstrap", async () => {
  const { room, inviteId, invite } = await gameSocketFixture();
  const missing = `${inviteId}1`;
  expect(await room.readMatches(inviteId, missing)).toEqual({
    status: "missing",
  });
  await removeGuest(inviteId, invite).run();
  expect(
    await room.readMatches(inviteId, missing, { metadataOnMissing: true }),
  ).toMatchObject({
    status: "missing",
    latestMetadata: { status: "ok", snapshot: { inviteId, guestId: null } },
  });
});

async function startTransition(db: D1Database, inviteId: string) {
  const transitionId = crypto.randomUUID();
  const payload = {
    version: 3,
    inviteId,
    inviteSourceEpoch: 1,
    inviteMutations: [],
    transitionId,
    operationDigest: "a".repeat(64),
    resources: [inviteId],
    mutations: [],
    creations: [],
    createdAtMs: 1,
  };
  await db.batch([
    db
      .prepare(
        "INSERT INTO game_session_transitions_canonical (transition_id, invite_id, payload_json, status, created_at_ms, updated_at_ms) VALUES (?, ?, ?, 'pending', 1, 1)",
      )
      .bind(transitionId, inviteId, JSON.stringify(payload)),
    db
      .prepare(
        "INSERT INTO game_session_transition_resources_canonical (resource_key, transition_id) VALUES (?, ?)",
      )
      .bind(inviteId, transitionId),
  ]);
  return transitionId;
}

it("reads the committed invite when a transition finishes during forced admission", async () => {
  const { room, inviteId, matchId, invite } = await gameSocketFixture();
  await runInCanonicalMatchRoom(room, async (_, state) => {
    const target = admittedLocalMatchRoom(new InviteReactions(state, env));
    const db = env.PROFILE_GAMES_DB;
    const transitionId = await startTransition(db, inviteId);
    const admissions = async () =>
      (
        await db
          .prepare(
            "SELECT operation_id, status FROM application_data_admissions WHERE kind = 'rpc' ORDER BY operation_id",
          )
          .all()
      ).results;
    const before = await admissions();
    duringAdmission(invite, async (values) => {
      expect(values).toContainEqual(expect.objectContaining({ pending: 1 }));
      await db.batch([
        removeGuest(inviteId, invite),
        db
          .prepare(
            "UPDATE game_session_transitions_canonical SET status = 'completed', updated_at_ms = 2 WHERE transition_id = ?",
          )
          .bind(transitionId),
        db
          .prepare(
            "DELETE FROM game_session_transition_resources_canonical WHERE transition_id = ?",
          )
          .bind(transitionId),
      ]);
    });
    expect(
      await target.readMatches(inviteId, matchId, {
        fresh: true,
        metadataOnMissing: true,
      }),
    ).toMatchObject({
      status: "ok",
      snapshot: { guestPlayerId: null, guestMatch: null },
      metadata: { snapshot: { guestId: null } },
    });
    expect(await admissions()).toEqual(before);
  });
});

it.each(["before", "after"])(
  "rejects a still-pending transition started %s the admission batch",
  async (when) => {
    const { room, inviteId, matchId, invite } = await gameSocketFixture();
    await runInCanonicalMatchRoom(room, async (_, state) => {
      const target = admittedLocalMatchRoom(new InviteReactions(state, env));
      if (when === "before")
        await startTransition(env.PROFILE_GAMES_DB, inviteId);
      duringAdmission(invite, async () => {
        if (when === "after")
          await startTransition(env.PROFILE_GAMES_DB, inviteId);
      });
      await expect(
        target.readMatches(inviteId, matchId, { fresh: when === "before" }),
      ).rejects.toThrow("game-session-transition-resource-pending");
      expect(
        state.storage.sql
          .exec("SELECT match_id FROM match_sync_snapshots_canonical")
          .toArray(),
      ).toEqual([]);
    });
  },
);
