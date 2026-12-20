import { applyCanonicalTestMigrations } from "./canonicalTestMigrations.ts";
import {
  GAME_PROTOCOL_ACCEPT,
  APPLICATION_DATA_HEADER,
  APPLICATION_DATA_EPOCH,
} from "@mons/shared/data-contract";
import { activateCanonicalApplicationFixture } from "./applicationRoomFixture.ts";
import { publicMatchFixture } from "../test/matchRecordFixture.ts";
import { matchDocumentFixture } from "../test/matchRecordFixture.ts";
import { canonicalMatchRpc as getMatchStateRpc } from "./canonicalMatchTestFixture.ts";
import { unwrapMatchStateWireFixture } from "../test/matchRecordFixture.ts";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { env as runtimeEnv, exports } from "cloudflare:workers";
import type { D1Migration } from "cloudflare:test";

const env = runtimeEnv;
const testEnv = runtimeEnv as Env & { TEST_D1_MIGRATIONS: D1Migration[] };

const snapshot = publicMatchFixture({ color: "white", fen: "current-fen" });

describe("public match snapshot Worker runtime", () => {
  it("dispatches public preflight and validation through the Worker entrypoint", async () => {
    const preflight = await exports.default.fetch(
      new Request("https://api.mons.link/matches/snapshot", {
        method: "OPTIONS",
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const invalid = await exports.default.fetch(
      new Request("https://api.mons.link/matches/snapshot?playerId=player-1", {
        headers: {
          Accept: GAME_PROTOCOL_ACCEPT,
          [APPLICATION_DATA_HEADER]: String(APPLICATION_DATA_EPOCH),
        },
      }),
    );
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({
      ok: false,
      error: "invalid-argument",
      message: "invalid-request",
    });
  });
});

describe("public canonical match routing", () => {
  beforeAll(async () => {
    const migration = testEnv.TEST_D1_MIGRATIONS.find((entry) =>
      entry.name.includes("0024_match_state"),
    );
    if (!migration) throw new Error("missing-match-state-migration");
    await applyCanonicalTestMigrations(env.PROFILE_GAMES_DB, [migration]);
    await env.PROFILE_GAMES_DB.prepare(
      `UPDATE match_state_control SET backend = 'durable', epoch = 2,
       candidate_version_id = 'candidate', import_id = 'import',
       source_digest = ?, verified_digest = ?, fence_digest = ?,
       source_record_count = 0, source_claim_count = 0, source_bundle_count = 0,
       verified_at_ms = 1, activated_at_ms = 1 WHERE singleton = 1`,
    )
      .bind("a".repeat(64), "a".repeat(64), "b".repeat(64))
      .run();
  });

  afterEach(() => vi.restoreAllMocks());

  const read = (playerId: string, matchId: string) =>
    exports.default.fetch(
      new Request(
        `https://api.mons.link/matches/snapshot?${new URLSearchParams({ playerId, matchId })}`,
        {
          headers: {
            Accept: GAME_PROTOCOL_ACCEPT,
            [APPLICATION_DATA_HEADER]: String(APPLICATION_DATA_EPOCH),
          },
        },
      ),
    );

  it("serves an exact player route from its local canonical room without Firebase", async () => {
    const inviteId = `routed-${crypto.randomUUID()}`;
    const playerId = "routed-player";
    const rpc = getMatchStateRpc(env, inviteId);
    const external = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("unexpected-network"));
    unwrapMatchStateWireFixture(
      await rpc.createCanonicalMatch({
        inviteId,
        epoch: 2,
        records: [
          {
            matchId: inviteId,
            playerId,
            marker: "creation-one",
            value: matchDocumentFixture({
              ...snapshot,
              sessionCreation: "private",
            }),
          },
        ],
      }),
    );
    await env.PROFILE_GAMES_DB.prepare(
      "INSERT INTO match_state_routes_canonical(actor_uid, match_id, kind, invite_id, epoch) VALUES (?, ?, 'durable', ?, 2)",
    )
      .bind(playerId, inviteId, inviteId)
      .run();
    const response = await read(playerId, inviteId);
    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json<{ match: unknown }>();
    expect(body).toMatchObject({
      ok: true,
      playerId,
      matchId: inviteId,
      match: snapshot,
    });
    expect(body.match).not.toHaveProperty("sessionCreation");
    expect(external).not.toHaveBeenCalled();
  });

  it("preserves archived orphan reads and returns null for an absent exact route", async () => {
    const matchId = `orphan-${crypto.randomUUID()}`;
    const playerId = "orphan-player";
    const external = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("unexpected-network"));
    await env.PROFILE_GAMES_DB.batch([
      env.PROFILE_GAMES_DB.prepare(
        "INSERT INTO match_state_routes_canonical(actor_uid, match_id, kind, invite_id, epoch) VALUES (?, ?, 'archive', NULL, 2)",
      ).bind(playerId, matchId),
      env.PROFILE_GAMES_DB.prepare(
        "INSERT INTO match_state_records_canonical(actor_uid, match_id, record_json, source_digest, import_id, disposition) VALUES (?, ?, ?, ?, 'import', 'missing-invite')",
      ).bind(
        playerId,
        matchId,
        JSON.stringify(matchDocumentFixture(snapshot)),
        "a".repeat(64),
      ),
    ]);
    expect(await (await read(playerId, matchId)).json()).toMatchObject({
      ok: true,
      playerId,
      matchId,
      match: snapshot,
    });
    expect(await (await read("other-player", matchId)).json()).toEqual({
      ok: true,
      playerId: "other-player",
      matchId,
      match: null,
    });
    expect(external).not.toHaveBeenCalled();
  });

  it("rejects a missing routed record in an initialized canonical room", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const inviteId = `partial-${crypto.randomUUID()}`;
    const playerId = "missing-player";
    const external = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("unexpected-network"));
    unwrapMatchStateWireFixture(
      await getMatchStateRpc(env, inviteId).createCanonicalMatch({
        inviteId,
        epoch: 2,
        records: [
          {
            matchId: inviteId,
            playerId: "retained-player",
            marker: "creation-one",
            value: matchDocumentFixture(snapshot),
          },
        ],
      }),
    );
    await env.PROFILE_GAMES_DB.prepare(
      "INSERT INTO match_state_routes_canonical(actor_uid, match_id, kind, invite_id, epoch) VALUES (?, ?, 'durable', ?, 2)",
    )
      .bind(playerId, inviteId, inviteId)
      .run();

    const response = await read(playerId, inviteId);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      ok: false,
      error: "unavailable",
      message: "match-snapshot-unavailable",
    });
    expect(await (await read("unrouted-player", inviteId)).json()).toEqual({
      ok: true,
      playerId: "unrouted-player",
      matchId: inviteId,
      match: null,
    });
    expect(external).not.toHaveBeenCalled();
  });

  it("keeps malformed archives and unavailable canonical rooms distinct from absent records", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const matchId = `invalid-${crypto.randomUUID()}`;
    const playerId = "invalid-player";
    const external = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("unexpected-network"));
    await env.PROFILE_GAMES_DB.batch([
      env.PROFILE_GAMES_DB.prepare(
        "INSERT INTO match_state_routes_canonical(actor_uid, match_id, kind, invite_id, epoch) VALUES (?, ?, 'archive', NULL, 2)",
      ).bind(playerId, matchId),

      env.PROFILE_GAMES_DB.prepare(
        "INSERT INTO match_state_routes_canonical(actor_uid, match_id, kind, invite_id, epoch) VALUES (?, ?, 'durable', ?, 2)",
      ).bind("unavailable-player", matchId, matchId),
    ]);
    await expect(
      env.PROFILE_GAMES_DB.prepare(
        "INSERT INTO match_state_records_canonical(actor_uid, match_id, record_json, source_digest, import_id, disposition) VALUES (?, ?, '{}', ?, 'import', 'malformed')",
      )
        .bind(playerId, matchId, "a".repeat(64))
        .run(),
    ).rejects.toThrow();
    for (const actor of [playerId, "unavailable-player"]) {
      const response = await read(actor, matchId);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        ok: false,
        error: "unavailable",
        message: "match-snapshot-unavailable",
      });
    }
    expect(external).not.toHaveBeenCalled();
  });
});

beforeAll(activateCanonicalApplicationFixture);
