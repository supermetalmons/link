import {
  readStoredMatchJson,
  storedMatchValue,
  type RetainedMatchValue,
} from "./matchRecordCodec.ts";
import { RETIRED_STATE_BACKEND } from "./stateCompatibility.ts";
import { isSafeRecordKey } from "./recordKeys.ts";

export type MatchStateControl = {
  backend: typeof RETIRED_STATE_BACKEND | "durable";
  state: "active" | "draining" | "frozen";
  epoch: number;
  moveRevision?: number;
  freezeGeneration: number;
  candidateVersionId: string | null;
  importId: string | null;
  sourceDigest: string | null;
  sourceRecordCount: number | null;
  sourceClaimCount: number | null;
  sourceBundleCount: number | null;
  fenceDigest: string | null;
  verifiedDigest: string | null;
  verifiedAtMs: number | null;
  activatedAtMs: number | null;
};

export type MatchStateRoute = {
  actorUid: string;
  matchId: string;
  kind: "durable" | "archive";
  inviteId: string | null;
  epoch: number;
};

export function conflictsWithMatchRoom(
  route: MatchStateRoute | null,
  inviteId: string,
) {
  return (
    route !== null && (route.kind !== "durable" || route.inviteId !== inviteId)
  );
}

type ControlRow = {
  backend: string;
  state: string;
  epoch: number;
  move_state?: string | null;
  move_revision?: number | null;
  freeze_generation: number;
  candidate_version_id: string | null;
  import_id: string | null;
  source_digest: string | null;
  source_record_count: number | null;
  source_claim_count: number | null;
  source_bundle_count: number | null;
  fence_digest: string | null;
  verified_digest: string | null;
  verified_at_ms: number | null;
  activated_at_ms: number | null;
};

export class MatchStateD1Failure extends Error {
  readonly status = 503;
  readonly code = "unavailable";

  constructor(reason = "unavailable") {
    super(`match-state-${reason}`);
  }
}

function safeInteger(value: unknown, minimum = 0): value is number {
  return Number.isSafeInteger(value) && Number(value) >= minimum;
}

function safeKey(value: string): void {
  if (!isSafeRecordKey(value) || value !== value.trim())
    throw new MatchStateD1Failure("invalid-key");
}

export function prepareMatchStateControlRead(
  db: Pick<D1Database, "prepare">,
  forMove = false,
): D1PreparedStatement {
  const query = forMove
    ? `SELECT m.*, w.state AS move_state, w.revision AS move_revision
       FROM match_state_control m
       LEFT JOIN move_write_control w ON w.singleton = m.singleton
       WHERE m.singleton = 1`
    : "SELECT * FROM match_state_control WHERE singleton = 1";
  return db.prepare(query);
}

export async function readMatchStateControl(
  db: D1Database,
  forMove = false,
): Promise<MatchStateControl> {
  let result: D1Result;
  try {
    result = await prepareMatchStateControlRead(
      db.withSession("first-primary"),
      forMove,
    ).all();
  } catch {
    throw new MatchStateD1Failure("control-unavailable");
  }
  return parseMatchStateControlResult(result, forMove);
}

export function parseMatchStateControlResult(
  result: D1Result | undefined,
  forMove = false,
): MatchStateControl {
  if (
    result?.success !== true ||
    !Array.isArray(result.results) ||
    result.results.length !== 1
  )
    throw new MatchStateD1Failure("control-unavailable");
  const row = result.results[0] as ControlRow | undefined;
  const control = parseMatchStateControl(row);
  if (
    forMove &&
    row?.move_state === "active" &&
    safeInteger(row.move_revision, 1) &&
    row.move_revision % 2 === 1
  ) {
    control.moveRevision = row.move_revision;
  }
  return control;
}

function parseMatchStateControl(
  row: ControlRow | null | undefined,
): MatchStateControl {
  if (
    !row ||
    (row.backend !== RETIRED_STATE_BACKEND && row.backend !== "durable") ||
    !["active", "draining", "frozen"].includes(row.state) ||
    !safeInteger(row.epoch, 1) ||
    !safeInteger(row.freeze_generation)
  )
    throw new MatchStateD1Failure("control-unavailable");
  return {
    backend: row.backend,
    state: row.state as MatchStateControl["state"],
    epoch: row.epoch,
    freezeGeneration: row.freeze_generation,
    candidateVersionId: row.candidate_version_id,
    importId: row.import_id,
    sourceDigest: row.source_digest,
    sourceRecordCount: row.source_record_count,
    sourceClaimCount: row.source_claim_count,
    sourceBundleCount: row.source_bundle_count,
    fenceDigest: row.fence_digest,
    verifiedDigest: row.verified_digest,
    verifiedAtMs: row.verified_at_ms,
    activatedAtMs: row.activated_at_ms,
  };
}

export function buildMatchStateRouteStatements(
  db: D1Database,
  routes: readonly MatchStateRoute[],
): D1PreparedStatement[] {
  return routes.map((route) => {
    safeKey(route.actorUid);
    safeKey(route.matchId);
    if (route.inviteId !== null) safeKey(route.inviteId);
    if (
      !safeInteger(route.epoch, 1) ||
      !["durable", "archive"].includes(route.kind) ||
      (route.kind === "durable") !== (route.inviteId !== null)
    )
      throw new MatchStateD1Failure("invalid-route");
    return db
      .prepare(
        `INSERT OR IGNORE INTO match_state_routes_canonical
         (actor_uid, match_id, kind, invite_id, epoch) VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(
        route.actorUid,
        route.matchId,
        route.kind,
        route.inviteId,
        route.epoch,
      );
  });
}

export function buildDurableMatchRouteStatements(
  db: D1Database,
  inviteId: string,
  records: readonly { playerId: string; matchId: string }[],
  epoch: number,
): D1PreparedStatement[] {
  if (!safeInteger(epoch, 1))
    throw new MatchStateD1Failure("route-authority-conflict");
  if (!records.length) return [];
  return [
    db
      .prepare(
        `INSERT INTO match_state_guards (singleton)
      SELECT 0 WHERE NOT EXISTS (
        SELECT 1 FROM match_state_control
        WHERE singleton = 1 AND backend = 'durable' AND state = 'active' AND epoch = ?
      )`,
      )
      .bind(epoch),
    ...buildMatchStateRouteStatements(
      db,
      records.map(({ playerId, matchId }) => ({
        actorUid: playerId,
        matchId,
        inviteId,
        kind: "durable",
        epoch,
      })),
    ),
  ];
}

type MatchStateRouteRow = {
  actor_uid: string;
  match_id: string;
  kind: MatchStateRoute["kind"];
  invite_id: string | null;
  epoch: number;
};

// Older workers could publish a route before the session committed its creation.
const PUBLISHED_CREATION = `NOT EXISTS (
    SELECT 1
    FROM game_session_transition_resources_canonical r
    JOIN game_session_transitions_canonical t ON t.transition_id = r.transition_id
    JOIN json_each(t.payload_json, '$.creations') creation
    WHERE r.resource_key = route.invite_id
      AND json_extract(creation.value, '$.path') =
        'players/' || route.actor_uid || '/matches/' || route.match_id
  )`;

function prepareMatchStateRouteRead(
  db: D1DatabaseSession,
  actorUid: string,
  matchId: string,
  scope: "all" | "published" | { rematchInviteId: string },
): D1PreparedStatement {
  safeKey(actorUid);
  safeKey(matchId);
  const query = `SELECT actor_uid, match_id, kind, invite_id, epoch
       FROM match_state_routes_canonical route WHERE actor_uid = ? AND match_id = ?`;
  if (typeof scope === "object")
    return db
      .prepare(
        `${query} AND (route.invite_id IS NOT ? OR ${PUBLISHED_CREATION})`,
      )
      .bind(actorUid, matchId, scope.rematchInviteId);
  return db
    .prepare(
      scope === "published" ? `${query} AND ${PUBLISHED_CREATION}` : query,
    )
    .bind(actorUid, matchId);
}

function parseMatchStateRoute(
  row: MatchStateRouteRow | null | undefined,
): MatchStateRoute | null {
  return row
    ? {
        actorUid: row.actor_uid,
        matchId: row.match_id,
        kind: row.kind,
        inviteId: row.invite_id,
        epoch: row.epoch,
      }
    : null;
}

export async function readMatchStateRoutes(
  db: D1Database,
  inputs: readonly { playerId: string; matchId: string }[],
): Promise<Array<MatchStateRoute | null>> {
  if (inputs.length === 0) return [];
  const session = db.withSession("first-primary");
  const results = await session.batch<MatchStateRouteRow>(
    inputs.map((input) =>
      prepareMatchStateRouteRead(session, input.playerId, input.matchId, "all"),
    ),
  );
  if (results.length !== inputs.length)
    throw new MatchStateD1Failure("routes-unavailable");
  return results.map((result) => parseMatchStateRoute(result.results[0]));
}

export async function readMatchStateRouteSnapshot(
  db: D1Database,
  inputs: readonly { playerId: string; matchId: string }[],
  scope: "published" | { rematchInviteId: string } = "published",
): Promise<{
  control: MatchStateControl;
  routes: Array<MatchStateRoute | null>;
}> {
  const session = db.withSession("first-primary");
  const statements = [
    prepareMatchStateControlRead(session),
    ...inputs.map((input) =>
      prepareMatchStateRouteRead(session, input.playerId, input.matchId, scope),
    ),
  ];
  let results: D1Result<ControlRow | MatchStateRouteRow>[];
  try {
    results = await session.batch<ControlRow | MatchStateRouteRow>(statements);
  } catch {
    throw new MatchStateD1Failure("control-unavailable");
  }
  if (!results[0]?.success)
    throw new MatchStateD1Failure("control-unavailable");
  const control = parseMatchStateControl(
    results[0].results?.[0] as ControlRow | undefined,
  );
  if (
    results.length !== inputs.length + 1 ||
    results
      .slice(1)
      .some((result) => !result.success || !Array.isArray(result.results))
  )
    throw new MatchStateD1Failure("routes-unavailable");
  return {
    control,
    routes: results
      .slice(1)
      .map((result) =>
        parseMatchStateRoute(
          result.results[0] as MatchStateRouteRow | undefined,
        ),
      ),
  };
}

export async function readArchivedMatchStates(
  db: D1Database,
  inputs: readonly { playerId: string; matchId: string }[],
  signal?: AbortSignal,
): Promise<RetainedMatchValue[]> {
  signal?.throwIfAborted();
  if (inputs.length === 0) return [];
  for (const input of inputs) {
    safeKey(input.playerId);
    safeKey(input.matchId);
  }
  const session = db.withSession("first-primary");
  const results = await session.batch<{ record_json: string }>(
    inputs.map((input) =>
      session
        .prepare(
          "SELECT record_json FROM match_state_records_canonical WHERE actor_uid = ? AND match_id = ?",
        )
        .bind(input.playerId, input.matchId),
    ),
  );
  signal?.throwIfAborted();
  if (results.length !== inputs.length)
    throw new MatchStateD1Failure("archive-record-unavailable");
  const missing: { playerId: string; matchId: string }[] = [];
  const values = results.map((result, index): RetainedMatchValue => {
    const row = result.results[0];
    if (row)
      return storedMatchValue(
        readStoredMatchJson({ value_json: row.record_json }, "archive"),
      );
    missing.push(inputs[index]!);
    return null;
  });
  if (missing.length > 0) {
    const routes = await readMatchStateRoutes(db, missing);
    signal?.throwIfAborted();
    if (routes.some((route) => route?.kind === "archive"))
      throw new MatchStateD1Failure("archive-record-unavailable");
  }
  return values;
}
