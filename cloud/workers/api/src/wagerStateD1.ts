import { frozenOperationState } from "./wagerFrozenRecords.ts";
import {
  reservationReview,
  type ReservationDeficit,
} from "./wagerReservationOperations.ts";
import {
  canApplyProposal,
  proposalIds,
  planProposal,
  type ProposalCommand,
  type ProposalResult,
} from "./wagerProposalPlan.ts";
import {
  fenceEmptyRound,
  stakeAccount,
  stakeAccountGuard,
  stakeAccountRead,
  stakeAccountWrites,
  type AccountRow,
} from "./wagerStakeD1.ts";
import { isSafeRecordKey } from "./recordKeys.ts";
import { classifyD1Failure } from "./d1Failure.ts";
import type { ClaimWagerSettlementCommand } from "./wagerStateCommands.ts";
import {
  WagerReservationLineageError,
  createEmptyWager,
  parseWagerRecord,
  type WagerRecord,
  type WagerSettlement,
} from "./wagerModel.ts";

const WAGER_STATE_WRITER_EPOCH = 1;
const EMPTY_WAGER_JSON = JSON.stringify(createEmptyWager());

export type WagerStateKey = {
  inviteId: string;
  matchId: string;
};
export type ReservationRepairCandidate = {
  uid: string;
  operationId: string;
  fenceMissing?: boolean;
};

export type WagerStateValue = {
  wager: WagerRecord | null;
  resolutionMarker: boolean | null;
};

export type WagerStateSnapshot = WagerStateKey &
  WagerStateValue & { revision: number };

export type WagerStateMutation = {
  current: WagerStateSnapshot;
  value: WagerStateValue;
};

export type WagerStateD1Options = {
  writeGuards?: () => readonly D1PreparedStatement[];
  now?: () => number;
};

type ActivationRow = {
  activation_epoch: number;
  verified_at_ms: number | null;
  activated_at_ms: number | null;
};

type StateRow = ActivationRow & {
  invite_id: string | null;
  match_id: string | null;
  wager_json: string | null;
  resolution_marker: number | null;
  revision: number | null;
};

export class WagerStateD1Failure extends Error {
  constructor(message = "wager-state-unavailable", options?: ErrorOptions) {
    super(message, options);
  }
}

function requireActivation(row: ActivationRow | null): void {
  if (
    row?.activation_epoch !== WAGER_STATE_WRITER_EPOCH ||
    !Number.isSafeInteger(row.verified_at_ms) ||
    Number(row.verified_at_ms) <= 0 ||
    !Number.isSafeInteger(row.activated_at_ms) ||
    Number(row.activated_at_ms) < Number(row.verified_at_ms)
  ) {
    throw new WagerStateD1Failure("wager-state-not-activated");
  }
}

function requireKey(key: WagerStateKey): void {
  if (!isSafeRecordKey(key.inviteId) || !isSafeRecordKey(key.matchId)) {
    throw new TypeError("invalid-wager-state-key");
  }
}

function decodeState(row: StateRow): WagerStateSnapshot {
  if (
    !row.invite_id ||
    !row.match_id ||
    !Number.isSafeInteger(row.revision) ||
    Number(row.revision) <= 0 ||
    (row.resolution_marker !== null &&
      row.resolution_marker !== 0 &&
      row.resolution_marker !== 1)
  ) {
    throw new WagerStateD1Failure("wager-state-corrupt");
  }
  const key = { inviteId: row.invite_id, matchId: row.match_id };
  requireKey(key);
  try {
    return {
      ...key,
      wager:
        row.wager_json === null
          ? null
          : parseWagerRecord(JSON.parse(row.wager_json)),
      resolutionMarker:
        row.resolution_marker === null ? null : row.resolution_marker === 1,
      revision: Number(row.revision),
    };
  } catch (error) {
    throw new WagerStateD1Failure("wager-state-corrupt", { cause: error });
  }
}

function encodeWager(value: WagerRecord | null): string | null {
  if (value === null) return null;
  parseWagerRecord(value);
  return JSON.stringify(value);
}

function prepareWagerRead(
  db: D1Database | D1DatabaseSession,
  key: WagerStateKey,
  includeTransfer = false,
) {
  const transfer = includeTransfer
    ? `, (SELECT fingerprint FROM wager_settlements_canonical
          WHERE operation_id = json_extract(state.wager_json, '$.settlement.operationId')) AS transfer_fingerprint`
    : "";
  return db
    .prepare(
      `SELECT activation.activation_epoch, activation.verified_at_ms,
             activation.activated_at_ms, state.invite_id, state.match_id,
             state.wager_json, state.resolution_marker, state.revision${transfer}
           FROM wager_state_activation AS activation
           LEFT JOIN invite_wager_states_canonical AS state
             ON state.invite_id = ? AND state.match_id = ?
           WHERE activation.singleton = 1`,
    )
    .bind(key.inviteId, key.matchId);
}

function activationGuard(db: D1Database) {
  return db.prepare(
    `INSERT INTO wager_state_write_guards (singleton)
             SELECT 0 WHERE NOT EXISTS (
               SELECT 1 FROM wager_state_activation WHERE singleton = 1
                 AND activation_epoch = 1 AND verified_at_ms > 0
                 AND activated_at_ms >= verified_at_ms
             )`,
  );
}

export function prepareWagerReservation(
  db: D1Database,
  key: WagerStateKey,
  nowMs: number,
): D1PreparedStatement[] {
  requireKey(key);
  return [
    db
      .prepare(
        `INSERT INTO wager_state_write_guards (singleton)
      SELECT 0 WHERE EXISTS (
        SELECT 1 FROM invite_wager_states_canonical
        WHERE invite_id = ? AND match_id = ?
          AND (resolution_marker = 1 OR json_extract(wager_json, '$.state') != 'proposed')
      )`,
      )
      .bind(key.inviteId, key.matchId),
    db
      .prepare(
        `INSERT INTO invite_wager_states_canonical
      (invite_id, match_id, wager_json, revision, updated_at_ms)
      VALUES (?, ?, ?, 1, ?)
      ON CONFLICT (invite_id, match_id) DO UPDATE SET
        wager_json = excluded.wager_json,
        revision = revision + 1,
        updated_at_ms = MAX(updated_at_ms, excluded.updated_at_ms)
      WHERE wager_json IS NULL`,
      )
      .bind(key.inviteId, key.matchId, EMPTY_WAGER_JSON, nowMs),
  ];
}

export function createWagerStateD1Store(
  db: D1Database,
  { writeGuards, now = Date.now }: WagerStateD1Options = {},
) {
  async function blockUnpaid(
    key: WagerStateKey,
    review: NonNullable<WagerRecord["blocked"]>,
    operationId?: string,
  ) {
    if (!writeGuards) throw new WagerStateD1Failure("wager-state-read-only");
    requireKey(key);
    const results = await db.batch<{ wager_json: string }>([
      ...writeGuards(),
      activationGuard(db),
      db
        .prepare(
          `UPDATE invite_wager_states_canonical SET
           wager_json = json_set(wager_json, '$.state', 'blocked', '$.blocked', json(?1)),
           revision = revision + 1, updated_at_ms = MAX(updated_at_ms, ?2)
         WHERE invite_id = ?3 AND match_id = ?4
           AND json_extract(wager_json, '$.state') IN ('proposed', 'agreed', 'settling')
           AND (?5 IS NULL OR json_extract(wager_json, '$.settlement.operationId') = ?5
                OR json_extract(wager_json, '$.agreementOperation.id') = ?5)
           AND NOT EXISTS (SELECT 1 FROM wager_settlements_canonical
             WHERE operation_id = json_extract(wager_json, '$.settlement.operationId'))
         RETURNING wager_json`,
        )
        .bind(
          JSON.stringify(review),
          now(),
          key.inviteId,
          key.matchId,
          operationId ?? null,
        ),
    ]);
    const row = results.at(-1)?.results[0];
    return row ? parseWagerRecord(JSON.parse(row.wager_json)) : null;
  }

  async function commit(
    mutations: readonly WagerStateMutation[],
    signal?: AbortSignal,
    proposal?: {
      changed: boolean;
      guards: D1PreparedStatement[];
      writes: D1PreparedStatement[];
    },
  ): Promise<boolean> {
    if (!writeGuards) throw new WagerStateD1Failure("wager-state-read-only");
    if (!mutations.length) return true;
    const keys = new Set<string>();
    const revisionGuards: D1PreparedStatement[] = [];
    const writes: D1PreparedStatement[] = [];
    const updatedAtMs = now();
    if (!Number.isSafeInteger(updatedAtMs) || updatedAtMs < 0) {
      throw new TypeError("invalid-wager-state-timestamp");
    }
    for (const { current, value } of mutations) {
      requireKey(current);
      const key = `${current.inviteId}/${current.matchId}`;
      if (keys.has(key)) throw new TypeError("duplicate-wager-state-mutation");
      keys.add(key);
      if (
        !Number.isSafeInteger(current.revision) ||
        current.revision < 0 ||
        !Number.isSafeInteger(current.revision + 1) ||
        (value.resolutionMarker !== null &&
          typeof value.resolutionMarker !== "boolean")
      ) {
        throw new TypeError("invalid-wager-state-mutation");
      }
      revisionGuards.push(
        db
          .prepare(
            `INSERT INTO wager_state_revision_guards (singleton)
             SELECT 0 WHERE ${
               current.revision === 0
                 ? "EXISTS (SELECT 1 FROM invite_wager_states_canonical WHERE invite_id = ? AND match_id = ?)"
                 : "NOT EXISTS (SELECT 1 FROM invite_wager_states_canonical WHERE invite_id = ? AND match_id = ? AND revision = ?)"
             }`,
          )
          .bind(
            current.inviteId,
            current.matchId,
            ...(current.revision === 0 ? [] : [current.revision]),
          ),
      );
      if (proposal && !proposal.changed) continue;
      writes.push(
        db
          .prepare(
            `INSERT INTO invite_wager_states_canonical
               (invite_id, match_id, wager_json, resolution_marker, revision, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (invite_id, match_id) DO UPDATE SET
               wager_json = excluded.wager_json,
               resolution_marker = excluded.resolution_marker,
               revision = excluded.revision,
               updated_at_ms = MAX(invite_wager_states_canonical.updated_at_ms, excluded.updated_at_ms)`,
          )
          .bind(
            current.inviteId,
            current.matchId,
            encodeWager(value.wager),
            value.resolutionMarker === null
              ? null
              : Number(value.resolutionMarker),
            current.revision + 1,
            updatedAtMs,
          ),
      );
    }
    signal?.throwIfAborted();
    try {
      await db.batch([
        ...writeGuards(),
        activationGuard(db),
        ...revisionGuards,
        ...(proposal?.guards ?? []),
        ...(proposal?.writes ?? []),
        ...writes,
      ]);
      return true;
    } catch (error) {
      if (classifyD1Failure(error) === "wager-state-conflict") return false;
      throw error;
    }
  }
  return {
    async blockDeficit(
      key: WagerStateKey,
      operationId: string,
      deficit: ReservationDeficit,
    ) {
      if (!writeGuards) throw new WagerStateD1Failure("wager-state-read-only");
      const review = await reservationReview(operationId, now(), [
        operationId,
        deficit,
      ]);
      return blockUnpaid(key, review, operationId);
    },

    async readAgreementFunding(
      settlementId: string,
      reservations: readonly { uid: string; operationId: string }[],
    ) {
      if (
        !/^[a-f0-9]{64}$/.test(settlementId) ||
        !reservations.length ||
        reservations.length > 4 ||
        reservations.some(
          ({ uid, operationId }) =>
            !isSafeRecordKey(uid) || !/^[a-f0-9]{64}$/.test(operationId),
        )
      )
        throw new TypeError("invalid-wager-reservations");
      // A concurrent settlement can consume either stake after we read the wager.
      const rows = await db
        .withSession("first-primary")
        .prepare(
          `WITH requested(uid, id) AS (VALUES ${reservations.map(() => "(?, ?)").join(", ")})
         SELECT requested.id, held.record_json, paid.fingerprint
         FROM requested
         LEFT JOIN wager_frozen_operations_canonical AS held
           ON held.player_uid = requested.uid AND held.operation_id = requested.id
         LEFT JOIN wager_settlements_canonical AS paid ON paid.operation_id = ?`,
        )
        .bind(
          ...reservations.flatMap(({ uid, operationId }) => [uid, operationId]),
          settlementId,
        )
        .all<{
          id: string;
          record_json: string | null;
          fingerprint: string | null;
        }>();
      if (rows.results.length !== reservations.length)
        throw new WagerStateD1Failure();
      return {
        operations: new Map(
          rows.results.map(
            ({ id, record_json }) =>
              [
                id,
                frozenOperationState(
                  record_json === null ? undefined : JSON.parse(record_json),
                ),
              ] as const,
          ),
        ),
        transferFingerprint: rows.results[0]!.fingerprint,
      };
    },
    async needsReservationRepair(
      candidates: readonly ReservationRepairCandidate[],
      signal?: AbortSignal,
    ): Promise<boolean> {
      signal?.throwIfAborted();
      if (!candidates.length) return false;
      if (
        candidates.length > 4 ||
        candidates.some(
          ({ uid, operationId }) =>
            !isSafeRecordKey(uid) || !/^[a-f0-9]{64}$/.test(operationId),
        )
      )
        throw new TypeError("invalid-wager-reservations");
      const row = await db
        .withSession("first-primary")
        .prepare(
          `WITH candidates(uid, id, fence_missing) AS (VALUES ${candidates.map(() => "(?, ?, ?)").join(", ")})
           SELECT EXISTS (
             SELECT 1 FROM candidates
             LEFT JOIN wager_frozen_operations_canonical AS held
               ON held.player_uid = candidates.uid AND held.operation_id = candidates.id
             WHERE (held.operation_id IS NOT NULL OR fence_missing)
               AND json_extract(held.record_json, '$.status') IS NOT 'consumed'
           ) AS repair`,
        )
        .bind(
          ...candidates.flatMap(({ uid, operationId, fenceMissing }) => [
            uid,
            operationId,
            Number(fenceMissing === true),
          ]),
        )
        .first<{ repair: number }>();
      signal?.throwIfAborted();
      if (row?.repair !== 0 && row?.repair !== 1)
        throw new WagerStateD1Failure();
      return row.repair === 1;
    },

    async read(
      key: WagerStateKey,
      signal?: AbortSignal,
    ): Promise<WagerStateSnapshot> {
      requireKey(key);
      signal?.throwIfAborted();
      const row = await prepareWagerRead(
        db.withSession("first-primary"),
        key,
      ).first<StateRow>();
      signal?.throwIfAborted();
      requireActivation(row);
      return row?.invite_id
        ? decodeState(row)
        : { ...key, wager: null, resolutionMarker: null, revision: 0 };
    },

    async closeProposals(
      key: WagerStateKey,
      settlement: Extract<
        WagerSettlement,
        { kind: "proposals"; state: "pending" }
      >,
      ids: ClaimWagerSettlementCommand["reservationOperationIdsByUid"],
    ) {
      if (!writeGuards) throw new WagerStateD1Failure("wager-state-read-only");
      requireKey(key);
      const [first, second] = settlement.releases;
      const firstIds = first && ids[first.uid];
      const secondIds = second && ids[second.uid];
      if (!firstIds || !secondIds)
        throw new TypeError("invalid-wager-settlement");
      const nowMs = now();
      const guards = [...writeGuards(), activationGuard(db)];
      const results = await db.batch<StateRow>([
        ...guards,
        db
          .prepare(
            `WITH reservations AS (
             SELECT EXISTS (
               SELECT 1 FROM wager_frozen_operations_canonical
               WHERE (player_uid, operation_id) IN (VALUES (?1, ?2), (?1, ?3), (?4, ?5), (?4, ?6))
                 AND json_extract(record_json, '$.status') = 'active'
             ) AS held
           )
           INSERT INTO invite_wager_states_canonical
             (invite_id, match_id, wager_json, resolution_marker, revision, updated_at_ms)
           SELECT ?7, ?8, CASE WHEN held THEN
             json_set(?9, '$.state', 'settling', '$.settlement', json(?10)) END,
             CASE WHEN NOT held THEN 1 END, 1, ?11
           FROM reservations WHERE 1
           ON CONFLICT (invite_id, match_id) DO UPDATE SET
             resolution_marker = CASE WHEN wager_json IS NULL AND resolution_marker IS NOT 1
               THEN excluded.resolution_marker ELSE resolution_marker END,
             wager_json = CASE WHEN wager_json IS NOT NULL THEN
               json_set(wager_json, '$.state', 'settling', '$.settlement', json(?10))
               ELSE excluded.wager_json END,
             revision = revision + 1,
             updated_at_ms = MAX(updated_at_ms, excluded.updated_at_ms)
           WHERE (wager_json IS NULL AND (resolution_marker IS NOT 1 OR excluded.wager_json IS NOT NULL))
             OR (resolution_marker IS NOT 1
               AND json_extract(wager_json, '$.state') = 'proposed'
               AND json_type(wager_json, '$.agreed') = 'null'
               AND json_type(wager_json, '$.agreementOperation') = 'null'
               AND json_type(wager_json, '$.settlement') = 'null'
               AND json_type(wager_json, '$.resolved') = 'null'
               AND NOT EXISTS (
                 SELECT 1 FROM json_each(wager_json, '$.proposals') AS proposal
                 WHERE CASE proposal.key
                   WHEN ?1 THEN json_extract(proposal.value, '$.reservationOperationId') IS NOT ?2
                   WHEN ?4 THEN json_extract(proposal.value, '$.reservationOperationId') IS NOT ?5
                   ELSE 1
                 END
               )
             )`,
          )
          .bind(
            first.uid,
            firstIds.send,
            firstIds.accept,
            second.uid,
            secondIds.send,
            secondIds.accept,
            key.inviteId,
            key.matchId,
            EMPTY_WAGER_JSON,
            JSON.stringify(settlement),
            nowMs,
          ),
        ...fenceEmptyRound(
          db,
          key,
          [first.uid, firstIds.send],
          [second.uid, secondIds.send],
          nowMs,
        ),
        prepareWagerRead(db, key),
      ]);
      const row = results.at(-1)?.results[0];
      requireActivation(row ?? null);
      if (!row) throw new WagerStateD1Failure();
      const { wager, resolutionMarker } = decodeState(row);
      if (wager?.state === "proposed" && !resolutionMarker)
        throw new WagerReservationLineageError();
      return {
        wager,
        resolutionMarker,
        changed: results[guards.length]?.meta.changes === 1,
      };
    },

    async readInvite(
      inviteId: string,
      signal?: AbortSignal,
    ): Promise<WagerStateSnapshot[]> {
      if (!isSafeRecordKey(inviteId))
        throw new TypeError("invalid-wager-state-key");
      signal?.throwIfAborted();
      const result = await db
        .withSession("first-primary")
        .prepare(
          `SELECT activation.activation_epoch, activation.verified_at_ms,
             activation.activated_at_ms, state.invite_id, state.match_id,
             state.wager_json AS wager_json,
             state.resolution_marker, state.revision
           FROM wager_state_activation AS activation
           LEFT JOIN invite_wager_states_canonical AS state ON state.invite_id = ?
           WHERE activation.singleton = 1 ORDER BY state.match_id`,
        )
        .bind(inviteId)
        .all<StateRow>();
      signal?.throwIfAborted();
      requireActivation(result.results[0] || null);
      return result.results
        .filter((row) => row.invite_id !== null)
        .map(decodeState);
    },

    commit: (mutations: readonly WagerStateMutation[], signal?: AbortSignal) =>
      commit(mutations, signal),
    async applyProposal(
      key: WagerStateKey,
      command: ProposalCommand,
      signal: AbortSignal,
    ): Promise<{ result: ProposalResult; changed: boolean }> {
      if (!writeGuards) throw new WagerStateD1Failure("wager-state-read-only");
      requireKey(key);
      signal.throwIfAborted();
      const [playerIds, opponentIds] = await proposalIds(key, command);
      for (let attempt = 0; attempt < 8; attempt++) {
        signal.throwIfAborted();
        const session = db.withSession("first-primary");
        const [state, player, opponent] = await session.batch([
          prepareWagerRead(session, key, true),
          stakeAccountRead(session, command, playerIds),
          stakeAccountRead(session, command, opponentIds),
        ]);
        signal.throwIfAborted();
        const row = state?.results[0] as
          (StateRow & { transfer_fingerprint: string | null }) | undefined;
        requireActivation(row ?? null);
        if (!row) throw new WagerStateD1Failure();
        const current: WagerStateSnapshot = row.invite_id
          ? decodeState(row)
          : { ...key, wager: null, resolutionMarker: null, revision: 0 };
        if (!canApplyProposal(command, current.wager, current.resolutionMarker))
          return { result: current.wager, changed: false };
        const first = player?.results[0] as AccountRow;
        const second = opponent?.results[0] as AccountRow;
        const { result, wager, resolutionMarker, changes } = await planProposal(
          key,
          command,
          current.wager,
          [
            stakeAccount(first, playerIds, command),
            stakeAccount(second, opponentIds, command),
          ],
          current.resolutionMarker,
          row.transfer_fingerprint,
        );
        const changed = wager !== current.wager;
        if (!changed && !changes.length) return { result, changed };
        // A payment can commit without advancing the wager revision.
        const claim = current.wager?.settlement;
        if (
          wager?.state === "blocked" &&
          claim?.state === "pending" &&
          row.transfer_fingerprint === null
        ) {
          signal.throwIfAborted();
          const blocked = await blockUnpaid(
            key,
            wager.blocked,
            claim.operationId,
          );
          if (blocked) return { result: blocked, changed: true };
          continue;
        }
        const applied = await commit(
          [{ current, value: { wager, resolutionMarker } }],
          signal,
          {
            changed,
            // A later hold must not hide a deficit already observed for this round.
            guards:
              wager?.state === "blocked"
                ? []
                : [
                    stakeAccountGuard(db, first, command),
                    stakeAccountGuard(db, second, command),
                  ],
            writes: changes.flatMap((change) =>
              stakeAccountWrites(db, change, now()),
            ),
          },
        );
        if (applied) return { result, changed };
        // A claim can advance the same round while its review is being written.
        if (wager?.state === "blocked") {
          const blocked = await blockUnpaid(key, wager.blocked);
          if (blocked) return { result: blocked, changed: true };
        }
      }
      throw new WagerStateD1Failure("wager-state-conflict");
    },
  };
}
