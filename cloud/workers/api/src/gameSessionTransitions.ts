import { rematchApproval } from "./gameSessionIntentRecords.ts";
import { matchCreationWireValue } from "./matchRecordCodec.ts";
import { normalizeHistoricalMatchRecord } from "@mons/shared/game-sessions";
import { requireActiveDurableMatchState } from "./matchStateAuthority.ts";
import {
  buildDurableMatchRouteStatements,
  conflictsWithMatchRoom,
  readMatchStateRoutes,
} from "./matchStateD1.ts";
import { measureAutomatchPhase } from "./automatchTelemetry.ts";
import {
  createAutomatchD1Store,
  isAutomatchRevisionConflict,
  type AutomatchRecordMutation,
} from "./automatchD1.ts";
import type { ExistingRematchApproval } from "./matchStateTypes.ts";
import type { MatchStatePort } from "./repositoryContracts.ts";
import {
  digest,
  readField,
  type SessionTransitionPlan,
  decodeSessionMatchCreation,
  encodeSessionMatchCreations,
  GameSessionTransitionFailure,
  readGameSessionIntent,
  serializeGameSessionIntent,
  gameSessionIntentResources,
  type GameSessionIntentWrite,
} from "./gameSessionCodec.ts";
import { isSafeRecordKey } from "./recordKeys.ts";
import {
  observeTransition,
  pendingTransitionSource,
  transitionQuarantineStatement,
  type TransitionFields,
  type TransitionObservation,
} from "./recoveryQuarantine.ts";
import { logRecoveryEvent } from "./recoveryReporting.ts";
import { buildLoginMatchDiscoveryStatements } from "./loginMatchDiscoveryD1.ts";
import {
  buildMatchPresentationRegistrationStatements,
  type PrepareMatchPresentations,
} from "./matchPresentationRegistry.ts";
import {
  acquireInviteSourceAdmission,
  createInviteSourceD1Store,
  inviteSourceAdmissionGuardStatements,
  inviteSourceControlGuardStatements,
  isEventOwnedInviteSource,
  isInviteSourceRevisionConflict,
  readInviteSourceControl,
  releaseInviteSourceAdmission,
} from "./inviteSourceD1.ts";
export { gameSessionOperationResource } from "./gameSessionCodec.ts";

export const GAME_SESSION_TRANSITION_SWEEP_LIMIT = 10;
export const GAME_SESSION_TRANSITION_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_PREPARATION_ATTEMPTS = 3;

export const EXPIRED_TRANSITION_IDS_SQL = `SELECT t.transition_id FROM game_session_transitions_canonical t
WHERE t.status = 'completed' AND t.updated_at_ms < ?
  AND NOT EXISTS (
    SELECT 1 FROM game_session_transition_resources_canonical r
    WHERE r.transition_id = t.transition_id
  )`;

export function assertTransitionSweepLimit(limit: number): void {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > GAME_SESSION_TRANSITION_SWEEP_LIMIT
  )
    fail("invalid-sweep-limit");
}

export type GameSessionLeaseProof = {
  lockId: string;
  operationId: string;
  ownerId: string;
};

type JsonRecord = Record<string, unknown>;
type TransitionRow = TransitionFields & {
  invite_id: string;
  status: "pending" | "completed" | "cancelled" | "blocked";
};
const transitionColumns = `CAST(t.transition_id AS BLOB) AS transition_key,
  CAST(t.invite_id AS BLOB) AS owner_key, t.invite_id, t.payload_json, t.status`;

function parseTransitionRow({
  transitionId,
  ownerId,
  payload,
}: TransitionObservation) {
  if (!transitionId || !ownerId || typeof payload !== "string")
    fail("invalid-intent");
  return readGameSessionIntent({
    transition_id: transitionId,
    invite_id: ownerId,
    payload_json: payload,
  });
}

type TransitionStore = Pick<
  ReturnType<typeof createAutomatchD1Store>,
  "prepareChanges" | "buildCommitStatements" | "buildRevisionGuardStatements"
>;
type InviteTransitionStore = Pick<
  ReturnType<typeof createInviteSourceD1Store>,
  "prepareChanges" | "buildCommitStatements" | "buildRevisionGuardStatements"
>;
type InviteAdmission = Awaited<ReturnType<typeof acquireInviteSourceAdmission>>;
type InviteControl = Awaited<ReturnType<typeof readInviteSourceControl>>;
type InviteOperation = { admission: InviteAdmission; control: InviteControl };
type ApplyMode =
  { kind: "commit" | "recovery" } | { kind: "sweep"; itemIndex: number };

export type GameSessionTransitionsOptions = {
  db: D1Database;
  state: Pick<
    MatchStatePort,
    "createMatchRecords" | "prepareExistingRematch" | "readMatchPair"
  >;
  store?: TransitionStore;
  inviteStore?: InviteTransitionStore;
  inviteAdmission?: InviteAdmission;
  now?: () => number;
  createId?: () => string;
  onCommitted?: (inviteId: string) => Promise<void>;
  prepareMatchPresentations?: PrepareMatchPresentations;
  writeGuards?: () => D1PreparedStatement[] | Promise<D1PreparedStatement[]>;
};

function fail(code: string): never {
  throw new GameSessionTransitionFailure(code);
}
function record(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateLease(proof: GameSessionLeaseProof): void {
  if (
    !isSafeRecordKey(proof.lockId) ||
    typeof proof.operationId !== "string" ||
    !proof.operationId ||
    typeof proof.ownerId !== "string" ||
    !proof.ownerId
  )
    fail("invalid-lease");
}

export function gameSessionResourceGuardStatements(
  db: D1Database,
  resourceKeys: readonly string[],
): D1PreparedStatement[] {
  return [...new Set(resourceKeys)].map((key) =>
    db
      .prepare(
        `INSERT INTO game_session_transition_guards (singleton)
      SELECT 0 WHERE EXISTS (
        SELECT 1 FROM game_session_transition_resources_canonical WHERE resource_key = ?
      )`,
      )
      .bind(key),
  );
}

function gameSessionIntentResourceGuards(
  db: Pick<D1Database, "prepare">,
  intent: GameSessionIntentWrite,
): D1PreparedStatement[] {
  return gameSessionIntentResources(intent).map((key) =>
    db
      .prepare(
        `INSERT INTO game_session_transition_guards (singleton)
          SELECT 0 WHERE NOT EXISTS (
            SELECT 1 FROM game_session_transition_resources_canonical WHERE resource_key = ? AND transition_id = ?
          )`,
      )
      .bind(key, intent.transitionId),
  );
}

function loginResources(mutations: AutomatchRecordMutation[]): string[] {
  const uids = new Set<string>();
  for (const mutation of mutations) {
    for (const value of [mutation.current.value, mutation.value]) {
      const evidence: unknown = value;
      if (!record(evidence)) continue;
      for (const key of ["uid", "requesterUid"]) {
        const uid = evidence[key];
        if (typeof uid === "string" && isSafeRecordKey(uid)) uids.add(uid);
      }
    }
  }
  return [...uids].map((uid) => `automatch-login:${uid}`);
}

export function prepareGameSessionResourceTransitionRead(
  db: Pick<D1Database, "prepare">,
  resourceKey: string,
): D1PreparedStatement {
  return db
    .prepare(
      `SELECT ${transitionColumns}
        FROM game_session_transition_resources_canonical r
        JOIN game_session_transitions_canonical t ON t.transition_id = r.transition_id
        WHERE r.resource_key = ?`,
    )
    .bind(resourceKey);
}

function readGameSessionResourceTransition(
  db: D1Database,
  resourceKey: string,
): Promise<TransitionRow | null> {
  return prepareGameSessionResourceTransitionRead(
    db.withSession("first-primary"),
    resourceKey,
  ).first<TransitionRow>();
}

function existingRematchApproval(
  payload: GameSessionIntentWrite,
  epoch: number,
): ExistingRematchApproval | null {
  const approval = rematchApproval(payload.inviteMutations[0]!);
  return approval && { ...approval, epoch, transitionId: payload.transitionId };
}

export async function isPendingRematchApproval(
  db: D1Database,
  request: ExistingRematchApproval,
): Promise<boolean> {
  const active = await readGameSessionResourceTransition(db, request.inviteId);
  if (active?.status !== "pending") return false;
  const observed = await observeTransition(db, "game-session", active);
  if (
    observed.status !== "pending" ||
    observed.transitionId !== request.transitionId
  )
    return false;
  const approval = existingRematchApproval(
    parseTransitionRow(observed),
    request.epoch,
  );
  return (
    approval !== null &&
    approval.inviteId === request.inviteId &&
    approval.matchId === request.matchId &&
    approval.hostId === request.hostId &&
    approval.guestId === request.guestId
  );
}

export function assertNoGameSessionResourceTransition(row: unknown): void {
  if (row) fail("resource-pending");
}

export async function assertGameSessionResourceAvailable(
  db: D1Database,
  resourceKey: string,
): Promise<void> {
  assertNoGameSessionResourceTransition(
    await readGameSessionResourceTransition(db, resourceKey),
  );
}

export function createGameSessionTransitions({
  db,
  state,
  store = createAutomatchD1Store(db),
  inviteStore = createInviteSourceD1Store(db),
  inviteAdmission,
  now = Date.now,
  createId = () => crypto.randomUUID(),
  onCommitted,
  prepareMatchPresentations,
  writeGuards = () => [],
}: GameSessionTransitionsOptions) {
  const inviteGuards = ({ admission, control }: InviteOperation) => [
    ...inviteSourceControlGuardStatements(db, control),
    ...inviteSourceAdmissionGuardStatements(db, admission),
  ];

  async function assertInviteOperation(
    operation: InviteOperation,
  ): Promise<void> {
    const current = await readInviteSourceControl(db);
    if (current.backend !== "d1" || operation.control.backend !== "d1")
      fail("invite-source-backend-retired");
    if (
      current.backend !== operation.control.backend ||
      current.epoch !== operation.control.epoch ||
      current.freezeGeneration !== operation.control.freezeGeneration ||
      current.state !== "active"
    )
      fail("invite-source-control-changed");
    await db.batch(inviteGuards(operation));
  }

  async function withInviteOperation<T>(
    kind: string,
    work: (operation: InviteOperation) => Promise<T>,
  ): Promise<T> {
    const admission =
      inviteAdmission ||
      (await acquireInviteSourceAdmission(db, kind, { now }));
    try {
      const operation = {
        admission,
        control: await readInviteSourceControl(db),
      };
      await assertInviteOperation(operation);
      return await work(operation);
    } finally {
      if (!inviteAdmission) await releaseInviteSourceAdmission(db, admission);
    }
  }

  const read = (transitionId: string): Promise<TransitionRow | null> =>
    db
      .withSession("first-primary")
      .prepare(
        `SELECT ${transitionColumns} FROM game_session_transitions_canonical AS t WHERE transition_id = ?`,
      )
      .bind(transitionId)
      .first<TransitionRow>();

  const pendingResource = (
    resourceKey: string,
  ): Promise<TransitionRow | null> =>
    readGameSessionResourceTransition(db, resourceKey);

  const assertResourceAvailable = (resourceKey: string): Promise<void> =>
    assertGameSessionResourceAvailable(db, resourceKey);

  async function reconcileExistingApprovalReceipt(
    payload: GameSessionIntentWrite,
    { inviteId, matchId, hostId, guestId, epoch }: ExistingRematchApproval,
    signal?: AbortSignal,
  ) {
    for (const { value } of payload.mutations) {
      if (!value || !("kind" in value) || value.kind !== "rematch-propose")
        continue;
      const { actorUid, match } = value.response;
      if (
        value.inviteId !== inviteId ||
        value.response.matchId !== matchId ||
        (actorUid !== hostId && actorUid !== guestId)
      )
        continue;
      const pair = await state.readMatchPair(
        {
          inviteId,
          matchId,
          playerId: actorUid,
          opponentId: actorUid === hostId ? guestId : hostId,
        },
        signal,
      );
      if (pair.epoch !== epoch || !pair.playerMatch)
        fail("rematch-clock-unavailable");
      match.timer = pair.playerMatch.timer;
      match.status = pair.playerMatch.status;
    }
  }

  async function cancelConflictingApproval(
    row: TransitionRow,
    payload: GameSessionIntentWrite,
    operation: InviteOperation,
    { inviteId, matchId, hostId, guestId, epoch }: ExistingRematchApproval,
    signal?: AbortSignal,
  ) {
    const routes = await readMatchStateRoutes(db, [
      { playerId: hostId, matchId },
      { playerId: guestId, matchId },
    ]);
    signal?.throwIfAborted();
    if (routes.some((route) => route && route.epoch !== epoch))
      fail("rematch-route-epoch-conflict");
    const conflict = routes.find((route) =>
      conflictsWithMatchRoom(route, inviteId),
    );
    if (!conflict) return false;

    const retiredAtMs = now();
    const retirement = {
      state: "retired",
      retiredAtMs,
      sourceDigest: await digest(payload),
    };
    await db.batch([
      ...(await writeGuards()),
      ...inviteGuards(operation),
      ...gameSessionIntentResourceGuards(db, payload),
      ...inviteStore.buildRevisionGuardStatements(payload.inviteMutations),
      ...store.buildRevisionGuardStatements(payload.mutations),
      db
        .prepare(
          `INSERT INTO game_session_transition_guards (singleton)
        SELECT 0 WHERE NOT EXISTS (
          SELECT 1 FROM game_session_transitions_canonical t, match_state_control m,
            match_state_routes_canonical r
          WHERE t.transition_id = ? AND t.status = 'pending' AND t.payload_json = ?
            AND m.singleton = 1 AND m.backend = 'durable' AND m.state = 'active' AND m.epoch = ?
            AND r.epoch = m.epoch AND r.actor_uid = ? AND r.match_id = ? AND r.invite_id IS ?
        )`,
        )
        .bind(
          payload.transitionId,
          row.payload_json,
          epoch,
          conflict.actorUid,
          matchId,
          conflict.inviteId,
        ),
      db
        .prepare(
          `UPDATE game_session_transitions_canonical
        SET status = 'cancelled', updated_at_ms = ?, retirement_json = ?, last_error = 'rematch-route-conflict'
        WHERE transition_id = ?`,
        )
        .bind(retiredAtMs, JSON.stringify(retirement), payload.transitionId),
      db
        .prepare(
          "DELETE FROM game_session_transition_resources_canonical WHERE transition_id = ?",
        )
        .bind(payload.transitionId),
    ]);
    return true;
  }

  async function materialize(
    payload: GameSessionIntentWrite,
    approval: ExistingRematchApproval | null,
    sessionCommitEpoch: number,
    signal?: AbortSignal,
  ) {
    const records = payload.creations.map(decodeSessionMatchCreation);
    if (records.length) {
      await measureAutomatchPhase("creation", () =>
        state.createMatchRecords(
          {
            inviteId: payload.inviteId,
            transitionId: payload.transitionId,
            records,
            sessionCommitEpoch,
            ...(approval && { approval }),
          },
          signal,
        ),
      );
    } else if (approval) {
      await state.prepareExistingRematch(approval);
    }
    signal?.throwIfAborted();
    if (approval && !records.length)
      await reconcileExistingApprovalReceipt(payload, approval, signal);
    const presentations = prepareMatchPresentations
      ? await prepareMatchPresentations(
          records.map((creation) => {
            const { playerId: actorUid, matchId } = creation;
            const match = normalizeHistoricalMatchRecord(
              matchCreationWireValue(creation.value),
            );
            if (!match) fail("invalid-match-presentation-creation");
            return {
              inviteId: payload.inviteId,
              matchId,
              actorUid,
              emojiId: match.emojiId,
              aura: match.aura,
              sourceId: creation.marker,
            };
          }),
        )
      : [];
    return { records, presentations };
  }

  async function applyState(
    row: TransitionRow,
    operation: InviteOperation,
    mode: ApplyMode,
    signal?: AbortSignal,
  ): Promise<void | "cancelled"> {
    if (row.status === "completed") return;
    if (row.status !== "pending") fail("manual-review-required");
    const { epoch } = await requireActiveDurableMatchState(db);
    const observed = await observeTransition(db, "game-session", row);
    if (observed.status === "completed") return;
    if (observed.status === "cancelled") {
      if (mode.kind === "commit") fail("manual-review-required");
      return "cancelled";
    }
    let payload: GameSessionIntentWrite;
    try {
      payload = parseTransitionRow(observed);
    } catch (error) {
      if (mode.kind === "sweep") {
        const { transitionId } = observed;
        logRecoveryEvent(console, "error", {
          event: "game_session_transition_recovery_invalid_intent",
          ...(isSafeRecordKey(transitionId) &&
          transitionId === transitionId.trim()
            ? { transitionId }
            : { itemIndex: mode.itemIndex }),
        });
        await db.batch([
          ...(await writeGuards()),
          ...inviteGuards(operation),
          transitionQuarantineStatement(db, "game-session", observed, now()),
        ]);
      }
      throw error;
    }
    try {
      await assertInviteOperation(operation);
      if (payload.inviteSourceEpoch !== operation.control.epoch)
        fail("invite-source-backend-conflict");
      const approval = existingRematchApproval(payload, epoch);
      // Older approvals could reserve an archived seat. A creation may already have written to the room.
      if (
        mode.kind !== "commit" &&
        approval &&
        !payload.creations.length &&
        (await cancelConflictingApproval(
          row,
          payload,
          operation,
          approval,
          signal,
        ))
      )
        return "cancelled";
      const { records, presentations } = await materialize(
        payload,
        approval,
        epoch,
        signal,
      );
      signal?.throwIfAborted();
      const active = await read(payload.transitionId);
      if (!active || active.status === "completed") return;
      const statements = [
        ...(await writeGuards()),
        ...inviteGuards(operation),
        ...buildDurableMatchRouteStatements(
          db,
          payload.inviteId,
          records,
          epoch,
        ),
        ...buildMatchPresentationRegistrationStatements(
          db,
          presentations,
          now(),
        ),
        db
          .prepare(
            `INSERT INTO game_session_transition_guards (singleton)
          SELECT 0 WHERE NOT EXISTS (
            SELECT 1 FROM game_session_transitions_canonical WHERE transition_id = ? AND status = 'pending'
          )`,
          )
          .bind(payload.transitionId),
        ...gameSessionIntentResourceGuards(db, payload),
        ...buildLoginMatchDiscoveryStatements(
          db,
          records.map(({ playerId: loginUid, matchId }) => ({
            loginUid,
            matchId,
            inviteId: payload.inviteId,
            resolution: "resolved",
            provenance: "capture",
          })),
          now(),
        ),
        ...store.buildCommitStatements(payload.mutations, now()),
        ...inviteStore.buildCommitStatements(payload.inviteMutations, now()),
        db
          .prepare(
            "UPDATE game_session_transitions_canonical SET status = 'completed', updated_at_ms = ?, last_error = NULL WHERE transition_id = ? AND status = 'pending'",
          )
          .bind(now(), payload.transitionId),
        db
          .prepare(
            "DELETE FROM game_session_transition_resources_canonical WHERE transition_id = ?",
          )
          .bind(payload.transitionId),
      ];
      try {
        await measureAutomatchPhase("finalize", () => db.batch(statements));
      } catch (error) {
        const latest = await read(payload.transitionId);
        if (latest?.status === "completed") return;
        throw error;
      }
    } catch (error) {
      const latest = await read(payload.transitionId);
      if (latest?.status === "completed") return;
      if (mode.kind !== "commit" && latest?.status === "cancelled")
        return "cancelled";
      try {
        await db
          .prepare(
            "UPDATE game_session_transitions_canonical SET updated_at_ms = ?, attempt_count = attempt_count + 1, last_error = ? WHERE transition_id = ? AND status = 'pending'",
          )
          .bind(
            now(),
            error instanceof GameSessionTransitionFailure
              ? error.message
              : "game-session-transition-unavailable",
            payload.transitionId,
          )
          .run();
      } catch {}
      throw error;
    }
  }

  async function apply(
    row: TransitionRow,
    operation: InviteOperation,
    mode: ApplyMode,
    signal?: AbortSignal,
  ): Promise<void> {
    if ((await applyState(row, operation, mode, signal)) === "cancelled")
      return;
    try {
      await onCommitted?.(row.invite_id);
    } catch {}
  }

  async function recoverResource(
    resourceKey: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    return withInviteOperation(
      "session-transition-recovery",
      async (operation) => {
        const row = await pendingResource(resourceKey);
        if (!row) return false;
        await apply(row, operation, { kind: "recovery" }, signal);
        return true;
      },
    );
  }

  async function prepareAndCommit(
    plan: SessionTransitionPlan,
    leases: readonly GameSessionLeaseProof[],
    operation: InviteOperation,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    leases.forEach(validateLease);
    const { inviteId, inviteUpdates, matchUpdates } = plan;
    if (!leases.some((proof) => proof.lockId === inviteId))
      fail("invite-lease-required");
    if (new Set(leases.map((proof) => proof.lockId)).size !== leases.length)
      fail("duplicate-lease");
    const staticResources = [
      ...leases.map((proof) => proof.lockId),
      ...plan.resources,
    ];
    const createdAtMs = now();
    const transitionId = createId();
    if (
      !Number.isSafeInteger(createdAtMs) ||
      createdAtMs < 0 ||
      !isSafeRecordKey(transitionId)
    )
      fail("invalid-intent-id");
    for (let attempt = 0; attempt < MAX_PREPARATION_ATTEMPTS; attempt++) {
      signal?.throwIfAborted();
      const prepared = await inviteStore.prepareChanges(
        plan.inviteChanges,
        createdAtMs,
        signal,
      );
      if (prepared.length !== 1 || prepared[0]!.current.inviteId !== inviteId)
        fail("invalid-invite-source-mutation");
      const mutation = prepared[0]!;
      // Version 1 recovery publishes the staged receipt without rereading an existing seat.
      const inviteMutations: GameSessionIntentWrite["inviteMutations"] =
        rematchApproval(mutation)
          ? [
              {
                ...mutation,
                rematchClockVersion: matchUpdates.length ? 1 : 2,
              },
            ]
          : prepared;
      const currentInvite = mutation.current.value;
      if (
        isEventOwnedInviteSource(currentInvite) ||
        isEventOwnedInviteSource(inviteUpdates) ||
        inviteMutations.some(({ value }) => isEventOwnedInviteSource(value))
      )
        fail("event-owned-invite");
      if (!currentInvite && !inviteUpdates.hostId) fail("invite-missing");
      const mutations = await store.prepareChanges(
        plan.records,
        createdAtMs,
        signal,
      );
      const resources = [
        ...new Set([...staticResources, ...loginResources(mutations)]),
      ].sort();
      const expectedFields = Object.fromEntries(
        plan.expectedFields.map((field) => [
          field,
          readField(currentInvite, field),
        ]),
      );
      const contentDigest = await digest({
        transitionId,
        inviteId,
        mutations,
        inviteUpdates,
        expectedFields,
        expectedMarker: null,
        matchUpdates,
        resources,
        createdAtMs,
        inviteSourceEpoch: operation.control.epoch,
        inviteMutations,
      });
      const creations = await encodeSessionMatchCreations(
        matchUpdates,
        transitionId,
        contentDigest,
        createdAtMs,
      );
      const payload: GameSessionIntentWrite = {
        inviteId,
        transitionId,
        operationDigest: contentDigest,
        resources,
        mutations,
        creations,
        version: 3,
        inviteSourceEpoch: operation.control.epoch,
        inviteMutations,
        createdAtMs,
      };
      signal?.throwIfAborted();
      const leaseCheckMs = now();
      const serialized = serializeGameSessionIntent(payload);
      const statements = [
        ...(await writeGuards()),
        ...inviteGuards(operation),
        db.prepare(`INSERT INTO game_session_transition_guards (singleton)
          SELECT 0 WHERE NOT EXISTS (
            SELECT 1 FROM automatch_runtime_control WHERE singleton = 1 AND backend = 'd1'
          )`),
        ...leases.map((proof) =>
          db
            .prepare(
              `INSERT INTO game_session_transition_guards (singleton)
          SELECT 0 WHERE NOT EXISTS (
            SELECT 1 FROM game_session_mutation_locks
            WHERE lock_id = ? AND operation_id = ? AND owner_id = ? AND expires_at_ms > ? AND writer_generation = 2
          )`,
            )
            .bind(proof.lockId, proof.operationId, proof.ownerId, leaseCheckMs),
        ),
        ...store.buildRevisionGuardStatements(mutations),
        ...inviteStore.buildRevisionGuardStatements(inviteMutations),
        db
          .prepare(
            "INSERT INTO game_session_transitions_canonical (transition_id, invite_id, payload_json, status, created_at_ms, updated_at_ms) VALUES (?, ?, ?, 'pending', ?, ?)",
          )
          .bind(transitionId, inviteId, serialized, createdAtMs, createdAtMs),
        ...resources.map((key) =>
          db
            .prepare(
              "INSERT INTO game_session_transition_resources_canonical (resource_key, transition_id) VALUES (?, ?)",
            )
            .bind(key, transitionId),
        ),
      ];
      try {
        await measureAutomatchPhase("prepare", () => db.batch(statements));
      } catch (error) {
        const existing = await read(transitionId);
        if (!existing) {
          if (
            (isAutomatchRevisionConflict(error) ||
              isInviteSourceRevisionConflict(error)) &&
            attempt + 1 < MAX_PREPARATION_ATTEMPTS
          ) {
            continue;
          }
          throw error;
        }
        if (existing.payload_json !== serialized) throw error;
      }
      const row = await read(transitionId);
      if (!row) fail("intent-missing");
      await apply(row, operation, { kind: "commit" }, signal);
      return;
    }
  }

  async function sweepPrepared(
    limit: number,
    operation: InviteOperation,
  ): Promise<{ recovered: number; failed: number }> {
    assertTransitionSweepLimit(limit);
    const rows = await db
      .withSession("first-primary")
      .prepare(
        `SELECT ${transitionColumns}
         ${pendingTransitionSource("game-session")}
         ORDER BY updated_at_ms, transition_id LIMIT ?`,
      )
      .bind(limit)
      .all<TransitionRow>();
    let recovered = 0;
    let failed = 0;
    for (const [itemIndex, row] of rows.results.entries()) {
      try {
        await apply(row, operation, { kind: "sweep", itemIndex });
        recovered++;
      } catch {
        failed++;
      }
    }
    await db.batch([
      ...(await writeGuards()),
      ...inviteGuards(operation),
      db
        .prepare(
          `DELETE FROM game_session_transitions_canonical WHERE transition_id IN (
        ${EXPIRED_TRANSITION_IDS_SQL}
        ORDER BY t.updated_at_ms, t.transition_id LIMIT ?
      )`,
        )
        .bind(now() - GAME_SESSION_TRANSITION_RETENTION_MS, limit),
    ]);
    return { recovered, failed };
  }

  const commit = (
    plan: SessionTransitionPlan,
    leases: readonly GameSessionLeaseProof[],
    signal?: AbortSignal,
  ) =>
    withInviteOperation("session-transition-commit", (operation) =>
      prepareAndCommit(plan, leases, operation, signal),
    );

  const sweep = (limit = GAME_SESSION_TRANSITION_SWEEP_LIMIT) =>
    withInviteOperation("session-transition-sweep", (operation) =>
      sweepPrepared(limit, operation),
    );

  return { commit, recoverResource, assertResourceAvailable, sweep };
}
