import type {
  ApiQuery,
  ApiJsonBody,
  ApiJsonStatus,
  ApiResponse,
} from "@mons/shared/api-contracts";
import {
  isReadHistoricalMatchRequest,
  MAX_MATCH_SCORE_BATCH,
} from "@mons/shared/game-sessions";
import { getHistoricalMatchScore } from "./historicalMatches.ts";
import {
  readHistoricalPairsForScores,
  readHistoricalMatchSnapshot,
} from "./historicalMatchesD1.ts";
type HistoricalEndpoint = "GET /matches/history" | "GET /matches/scores";
type ReadHistoricalMatchResponse = ApiResponse<"GET /matches/history">;

export const HISTORICAL_MATCH_PATH = "/matches/history";
export const MATCH_SCORES_PATH = "/matches/scores";

type HistoricalMatchRouteDependencies = {
  db?: D1Database;
};

function publicHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Headers": "Content-Type, X-Mons-Data-Epoch",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
  };
}

function json<Status extends ApiJsonStatus<HistoricalEndpoint>>(
  body: ApiJsonBody<HistoricalEndpoint, NoInfer<Status>>,
  status: Status,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: publicHeaders(),
  });
}

function errorResponse(
  status: Exclude<ApiJsonStatus<HistoricalEndpoint>, 200>,
  error: string,
  message: string,
): Response {
  return json({ ok: false, error, message }, status);
}

export async function readHistoricalMatch(
  env: Env,
  inviteId: string,
  matchId: string,
  dependencies: HistoricalMatchRouteDependencies = {},
): Promise<ReadHistoricalMatchResponse> {
  const db = dependencies.db || env.PROFILE_GAMES_DB;
  const stored = await readHistoricalMatchSnapshot(db, inviteId, matchId);
  return { ok: true, pair: stored?.pair ?? null };
}

function scoreMatchIds({
  inviteId,
  indices,
}: ApiQuery<"GET /matches/scores">): string[] | null {
  const values = indices.split(",", MAX_MATCH_SCORE_BATCH + 1);
  if (values.length > MAX_MATCH_SCORE_BATCH || inviteId !== inviteId.trim())
    return null;
  const matchIds = new Set<string>();
  for (const index of values) {
    const matchId = index === "0" ? inviteId : inviteId + index;
    if (
      !index ||
      matchIds.has(matchId) ||
      !isReadHistoricalMatchRequest({ inviteId, matchId })
    )
      return null;
    matchIds.add(matchId);
  }
  return [...matchIds];
}

async function readMatchScores(
  db: D1Database,
  inviteId: string,
  matchIds: string[],
): Promise<ApiResponse<"GET /matches/scores">> {
  const pairs = await readHistoricalPairsForScores(db, inviteId, matchIds);
  const scores = pairs.flatMap((pair) => {
    const score = getHistoricalMatchScore(pair);
    return score ? [{ matchId: pair.matchId, ...score }] : [];
  });
  return { ok: true, scores };
}

export async function handleHistoricalMatchRoute(
  request: Request,
  env: Env,
  dependencies: HistoricalMatchRouteDependencies = {},
): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: publicHeaders() });
  }
  if (request.method !== "GET") {
    const response = errorResponse(
      405,
      "method-not-allowed",
      "method-not-allowed",
    );
    response.headers.set("Allow", "GET, OPTIONS");
    return response;
  }
  const url = new URL(request.url);
  const inviteId = url.searchParams.get("inviteId") || "";
  if (url.searchParams.size !== 2) {
    return errorResponse(400, "invalid-argument", "invalid-request");
  }
  try {
    if (url.pathname === MATCH_SCORES_PATH) {
      const matchIds = scoreMatchIds({
        inviteId,
        indices: url.searchParams.get("indices") || "",
      });
      if (!matchIds)
        return errorResponse(400, "invalid-argument", "invalid-request");
      return json(
        await readMatchScores(
          dependencies.db || env.PROFILE_GAMES_DB,
          inviteId,
          matchIds,
        ),
        200,
      );
    }
    const input: ApiQuery<"GET /matches/history"> = {
      inviteId,
      matchId: url.searchParams.get("matchId") || "",
    };
    if (!isReadHistoricalMatchRequest(input))
      return errorResponse(400, "invalid-argument", "invalid-request");
    return json(
      await readHistoricalMatch(
        env,
        input.inviteId,
        input.matchId,
        dependencies,
      ),
      200,
    );
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "historical_match_read_failed",
        code: error instanceof Error ? error.message : "unknown",
      }),
    );
    return errorResponse(503, "unavailable", "historical-match-unavailable");
  }
}
