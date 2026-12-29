import { applyCanonicalTestMigrations } from "./canonicalTestMigrations.ts";
import { publicMatchFixture } from "../test/matchRecordFixture.ts";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import type { D1Migration } from "cloudflare:test";
import { Game } from "mons-rules";
import { MAX_MATCH_SCORE_BATCH } from "@mons/shared/game-sessions";
import {
  collectD1Telemetry,
  type D1TelemetrySummary,
} from "../src/d1Telemetry.ts";
import { handleHistoricalMatchRoute } from "../src/historicalMatchRoute.ts";
import { writeHistoricalMatchSnapshot } from "../src/historicalMatchesD1.ts";

const testEnv = env as Env & { TEST_D1_MIGRATIONS: D1Migration[] };

function match(color: "black" | "white") {
  return publicMatchFixture({
    version: 2,
    color,
    emojiId: color === "white" ? 1 : 2,
    aura: "none" as const,
    gameVariant: "Classic",
    fen: "fen",
    status: "surrendered",
    flatMovesString: "move",
    timer: "",
  });
}

function pair(matchId = "invite-1") {
  return {
    matchId,
    hostPlayerId: "host",
    guestPlayerId: "guest",
    hostMatch: match("white"),
    guestMatch: match("black"),
  };
}

function request(query = "inviteId=invite-1&matchId=invite-1", method = "GET") {
  return new Request(`https://api.mons.link/matches/history?${query}`, {
    method,
  });
}

function scoresRequest(query: string) {
  return new Request(`https://api.mons.link/matches/scores?${query}`);
}

function scoredPair(matchId: string, white: number, black: number) {
  const game = new Game();
  const state = {
    gameVariant: game.variant,
    fen: game.toFen().replace(/^0 0 /, `${white} ${black} `),
    flatMovesString: "",
    status: "active" as const,
  };
  return {
    ...pair(matchId),
    hostMatch: { ...match("black"), ...state },
    guestMatch: { ...match("white"), ...state },
  };
}

describe("historical match public route", () => {
  beforeAll(async () => {
    await applyCanonicalTestMigrations(
      testEnv.PROFILE_GAMES_DB,
      testEnv.TEST_D1_MIGRATIONS,
    );
  });

  beforeEach(async () => {
    await env.PROFILE_GAMES_DB.prepare(
      "DELETE FROM historical_match_pairs_canonical",
    ).run();
  });

  it("serves D1 without authentication", async () => {
    await writeHistoricalMatchSnapshot(env.PROFILE_GAMES_DB, {
      archivedAtMs: 1_000,
      finalizedAtMs: 1_000,
      inviteId: "invite-1",
      pair: pair(),
      source: "rating",
    });
    const response = await handleHistoricalMatchRoute(request(), env);
    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await response.json()).toEqual({ ok: true, pair: pair() });
  });

  it("returns null on a D1 miss", async () => {
    const response = await handleHistoricalMatchRoute(request(), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, pair: null });
  });

  it("returns only the requested invite's available scores in one D1 read", async () => {
    for (const [inviteId, archived] of [
      ["invite-1", scoredPair("invite-1", 0, 0)],
      ["invite-1", scoredPair("invite-13", 2, 3)],
      ["invite-1", scoredPair("invite-14", 1, 1)],
      ["invite-1", pair("invite-12")],
      ["invite-11", scoredPair("invite-11", 3, 1)],
    ] as const)
      await writeHistoricalMatchSnapshot(env.PROFILE_GAMES_DB, {
        archivedAtMs: 1_000,
        finalizedAtMs: 1_000,
        inviteId,
        pair: archived,
        source: "rating",
      });
    const metrics: D1TelemetrySummary[] = [];
    const response = await collectD1Telemetry(
      env,
      (measured) =>
        handleHistoricalMatchRoute(
          scoresRequest("inviteId=invite-1&indices=3,1,2,0,5"),
          measured,
        ),
      { onComplete: (summary) => metrics.push(summary) },
    );
    expect(metrics[0]?.d1).toMatchObject({ calls: 1, rowsWritten: 0 });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      scores: [
        { matchId: "invite-13", white: 2, black: 3 },
        { matchId: "invite-1", white: 0, black: 0, hostColor: "black" },
      ],
    });
  });

  it("uses a unique legal replay to recover seats and omits unverified colors", async () => {
    const inviteId = "invite-1";
    const empty = { ...match("white"), fen: "", flatMovesString: "" };
    const opening = {
      ...empty,
      status: "active" as const,
      flatMovesString: "l10,5;l9,4",
    };
    const game = new Game();
    const black = { ...empty, color: "black" as const, fen: game.toFen() };
    expect(game.playFen(opening.flatMovesString).kind).toBe("complete");
    for (const archived of [
      { ...pair(), hostMatch: opening, guestMatch: empty },
      { ...pair("invite-11"), hostMatch: empty, guestMatch: opening },
      {
        ...pair("invite-12"),
        hostMatch: empty,
        guestMatch: { ...empty, status: "active" as const },
      },
      scoredPair("invite-13", 3, 5),
      {
        ...pair("invite-14"),
        hostMatch: opening,
        guestMatch: { ...black, fen: "" },
      },
      {
        ...pair("invite-15"),
        hostMatch: black,
        guestMatch: { ...opening, fen: game.toFen() },
      },
    ])
      await writeHistoricalMatchSnapshot(env.PROFILE_GAMES_DB, {
        archivedAtMs: 1_000,
        finalizedAtMs: 1_000,
        inviteId,
        pair: archived,
        source: "backfill",
      });
    const response = await handleHistoricalMatchRoute(
      scoresRequest("inviteId=invite-1&indices=0,1,2,3,4,5"),
      env,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      scores: [
        { matchId: inviteId, white: 0, black: 0, hostColor: "white" },
        { matchId: "invite-11", white: 0, black: 0, hostColor: "black" },
        { matchId: "invite-12", white: 0, black: 0 },
        { matchId: "invite-13", white: 3, black: 5 },
        { matchId: "invite-14", white: 0, black: 0, hostColor: "white" },
        { matchId: "invite-15", white: 0, black: 0, hostColor: "black" },
      ],
    });
  });

  it("isolates corrupt archives in score batches but rejects their full history", async () => {
    const db = env.PROFILE_GAMES_DB;
    const inviteId = "invite-1";
    const matchId = "invite-11";
    for (const id of [inviteId, matchId, "invite-12"])
      await writeHistoricalMatchSnapshot(db, {
        archivedAtMs: 1_000,
        finalizedAtMs: 1_000,
        inviteId,
        pair: scoredPair(id, 3, 5),
        source: "backfill",
      });
    await db
      .prepare(
        `UPDATE historical_match_pairs_canonical
         SET snapshot_json = json_set(snapshot_json, '$.hostMatch.version', 3)
         WHERE invite_id = ? AND match_id = ?`,
      )
      .bind(inviteId, matchId)
      .run();

    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const batch = await handleHistoricalMatchRoute(
        scoresRequest("inviteId=invite-1&indices=2,1,0"),
        env,
      );
      expect(batch.status).toBe(200);
      expect(await batch.json()).toEqual({
        ok: true,
        scores: [
          { matchId: "invite-12", white: 3, black: 5 },
          { matchId: inviteId, white: 3, black: 5 },
        ],
      });
      expect(errorLog).toHaveBeenCalledExactlyOnceWith(
        JSON.stringify({
          event: "historical_match_score_skipped",
          inviteId,
          matchId,
          code: "historical-match-corrupt",
        }),
      );
      const history = await handleHistoricalMatchRoute(
        request("inviteId=invite-1&matchId=invite-11"),
        env,
      );
      expect(history.status).toBe(503);
      expect(await history.json()).toEqual({
        ok: false,
        error: "unavailable",
        message: "historical-match-unavailable",
      });
    } finally {
      errorLog.mockRestore();
    }
  });

  it("accepts a full batch and rejects malformed score queries", async () => {
    const full = Array.from(
      { length: MAX_MATCH_SCORE_BATCH },
      (_, i) => i,
    ).join(",");
    const response = await handleHistoricalMatchRoute(
      scoresRequest(`inviteId=invite-1&indices=${full}`),
      env,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, scores: [] });
    for (const query of [
      "inviteId=invite-1",
      "inviteId=invite-1&matchId=invite-1",
      "inviteId=bad%2Fkey&indices=1",
      "inviteId=&indices=0",
      "inviteId=invite-1&indices=1&indices=2",
      "inviteId=invite-1&indices=0&extra=1",
      ...[
        "",
        ",1",
        "1,",
        "1,,2",
        "00",
        "01",
        "-1",
        "1.5",
        "1e2",
        " 2",
        "1,1",
        "0,0",
        "9007199254740992",
        `${full},16`,
      ].map((indices) => `inviteId=invite-1&indices=${indices}`),
    ]) {
      const invalid = await handleHistoricalMatchRoute(
        scoresRequest(query),
        env,
      );
      expect(invalid.status, query).toBe(400);
    }
  });

  it.each([request(), scoresRequest("inviteId=invite-1&indices=0")])(
    "returns 503 when D1 is unavailable for %s",
    async (input) => {
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const response = await handleHistoricalMatchRoute(input, env, {
          db: {
            prepare() {
              throw new Error("d1-unavailable");
            },
          } as unknown as D1Database,
        });
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({
          ok: false,
          error: "unavailable",
          message: "historical-match-unavailable",
        });
        expect(errorLog).toHaveBeenCalledWith(
          JSON.stringify({
            event: "historical_match_read_failed",
            code: "d1-unavailable",
          }),
        );
      } finally {
        errorLog.mockRestore();
      }
    },
  );

  it("rejects malformed requests and unsupported methods", async () => {
    expect(
      (await handleHistoricalMatchRoute(request("inviteId=a&matchId=b"), env))
        .status,
    ).toBe(400);
    expect(
      (await handleHistoricalMatchRoute(request("", "POST"), env)).status,
    ).toBe(405);
  });
});
