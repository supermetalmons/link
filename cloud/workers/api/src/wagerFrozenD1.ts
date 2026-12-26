import {
  createEmptyMaterials,
  isMiningMaterials,
  parseMiningSnapshot,
  MATERIAL_KEYS,
  type MiningMaterials,
} from "@mons/shared/mining";
import type { WagerFrozenReadResponse } from "@mons/shared/wagers";
import { frozenOperationState } from "./wagerFrozenRecords.ts";
import { WagerReservationLineageError } from "./wagerModel.ts";
import {
  ReservationDeficit,
  applyExactFrozenDeltas,
  invertFrozenDeltas,
  type WagerTransferRelease,
} from "./wagerReservationOperations.ts";
import type { ReservationChange } from "./wagerProposalPlan.ts";
import type { WagerTransferInput } from "./gameplayRepository.ts";
import { otherFrozen } from "./wagerStakeD1.ts";
import { prepareWagerReservation, type WagerStateKey } from "./wagerStateD1.ts";
import {
  assertWagerFrozenKey,
  storedWagerFrozenOperation,
  type WagerFrozenBalance,
  type WagerFrozenSnapshot,
  type WagerFrozenStore,
} from "./wagerFrozenStore.ts";
import { classifyD1Failure } from "./d1Failure.ts";
import { runOptimisticTransaction } from "./optimisticTransaction.ts";
import {
  parseWagerReservationControlRow,
  wagerReservationUnavailable,
} from "./wagerReservationControl.ts";

const MAX_TRANSACTION_ATTEMPTS = 25;
const EMPTY_FROZEN_JSON = JSON.stringify(createEmptyMaterials());

type BalanceRow = { frozen_json: string; revision: number };
type BalanceSnapshotRow = {
  storage_mode: unknown;
  freeze_generation: unknown;
  balance_player_uid: unknown;
  frozen_json: unknown;
  other_frozen: string;
  profile_id: string | null;
  mining_json: string | null;
  revision: unknown;
};
type ReservationRow = {
  frozen_json: string | null;
  revision: number | null;
  record_json: string | null;
};

export type WagerFrozenD1Options = {
  writeGuards: () => readonly D1PreparedStatement[];
  now?: () => number;
};

function assertMaterials(value: unknown): asserts value is MiningMaterials {
  if (
    !isMiningMaterials(value) ||
    MATERIAL_KEYS.some((key) => !Number.isSafeInteger(value[key]))
  ) {
    throw new Error("wager-operation-unavailable");
  }
}

function decodeBalance(row: BalanceRow | null): WagerFrozenBalance {
  if (!row) return { frozen: createEmptyMaterials(), revision: 0 };
  const frozen: unknown = JSON.parse(row.frozen_json);
  assertMaterials(frozen);
  if (!Number.isSafeInteger(row.revision) || row.revision <= 0) {
    throw new Error("wager-operation-unavailable");
  }
  return { frozen, revision: row.revision };
}

export async function readTransferReleases(
  db: D1Database,
  { inviteId, matchId }: WagerStateKey,
  { material, count, operationId, fingerprint }: WagerTransferInput,
  releases: readonly WagerTransferRelease[],
) {
  const requested = releases.flatMap(({ uid, operations }) =>
    operations.map(({ id }) => [uid, id]),
  );
  if (
    releases.length !== 2 ||
    releases[0]!.uid === releases[1]!.uid ||
    !requested.length ||
    requested.length > 6
  )
    throw new WagerReservationLineageError();
  const { results } = await db
    .withSession("first-primary")
    .prepare(
      `WITH requested(uid, id) AS (VALUES ${requested.map(() => "(?, ?)").join(", ")})
     SELECT requested.uid, requested.id, b.frozen_json, b.revision, o.record_json, w.revision AS wager_revision,
       owner.profile_id AS owner_profile_id, owner.revision AS owner_revision
     FROM requested
     JOIN invite_wager_states_canonical w ON w.invite_id = ? AND w.match_id = ?
       AND json_extract(w.wager_json, '$.state') = 'settling'
       AND json_extract(w.wager_json, '$.settlement.operationId') = ?
       AND json_extract(w.wager_json, '$.settlement.fingerprint') = ?
     JOIN wager_frozen_balances_canonical b ON b.player_uid = requested.uid
     JOIN profile_login_owners_canonical owner ON owner.login_uid = requested.uid
     LEFT JOIN wager_frozen_operations_canonical o
       ON o.player_uid = requested.uid AND o.operation_id = requested.id`,
    )
    .bind(...requested.flat(), inviteId, matchId, operationId, fingerprint)
    .all<
      BalanceRow & {
        uid: string;
        id: string;
        wager_revision: number;
        record_json: string | null;
        owner_profile_id: string;
        owner_revision: number;
      }
    >();
  if (results.length !== requested.length)
    throw new WagerReservationLineageError();
  const changes = releases.map(({ uid, operations }) => {
    const rows = results.filter((row) => row.uid === uid);
    if (!rows.length) throw new WagerReservationLineageError();
    const { frozen, revision } = decodeBalance(rows[0]!);
    const change: ReservationChange = { uid, frozen, operations: new Map() };
    let funded = 0;
    for (const { id, listed } of operations) {
      const row = rows.find((entry) => entry.id === id);
      if (!row || change.operations.has(id))
        throw new WagerReservationLineageError();
      if (row.record_json !== null) {
        const hold = frozenOperationState(JSON.parse(row.record_json));
        // A concurrent replay can finish cleanup outside the agreement.
        if (!listed && hold.status === "consumed") continue;
        if (hold.status !== "active") throw new WagerReservationLineageError();
        // Undoing an abandoned acceptance can restore the stake before it is released.
        if (listed) funded += hold.operation.deltas[material] ?? 0;
        try {
          change.frozen = applyExactFrozenDeltas(
            change.frozen,
            invertFrozenDeltas(hold.operation),
          );
        } catch (error) {
          if (error instanceof ReservationDeficit) throw error;
          throw new WagerReservationLineageError();
        }
      }
      change.operations.set(id, { status: "consumed" });
    }
    if (funded !== count) throw new WagerReservationLineageError();
    return {
      revision,
      change,
      owner: {
        kind: "login-owner-revision" as const,
        loginUid: uid,
        profileId: rows[0]!.owner_profile_id,
        revision: rows[0]!.owner_revision,
      },
    };
  });
  return { wagerRevision: results[0]!.wager_revision, releases: changes };
}

export async function readWagerReservationBalance(
  db: D1Database,
  playerUid: string,
  inventoryLoginUid?: string,
): Promise<Pick<WagerFrozenReadResponse, "revision" | "frozen" | "inventory">> {
  assertWagerFrozenKey(playerUid);
  let row: BalanceSnapshotRow | null;
  try {
    row = await db
      .withSession("first-primary")
      .prepare(
        `SELECT control.storage_mode, control.freeze_generation,
           balance.player_uid AS balance_player_uid,
           balance.frozen_json, balance.revision, ${otherFrozen} AS other_frozen,
           owner.profile_id, json_extract(profile.payload_json, '$.mining') AS mining_json
         FROM wager_reservation_runtime_control AS control
         LEFT JOIN wager_frozen_balances_canonical AS balance ON balance.player_uid = ?1
         LEFT JOIN profile_login_owners_canonical AS owner ON owner.login_uid = ?1
         LEFT JOIN profile_records_canonical AS profile
           ON profile.profile_id = CASE WHEN ?2 IS NOT NULL THEN owner.profile_id END
           AND profile.state = 'active'
         WHERE control.singleton = 1
           AND (?2 IS NULL OR ?1 = ?2 OR owner.profile_id = (
             SELECT profile_id FROM profile_login_owners_canonical WHERE login_uid = ?2
           ))`,
      )
      .bind(playerUid, inventoryLoginUid ?? null)
      .first<BalanceSnapshotRow>();
  } catch {
    throw wagerReservationUnavailable();
  }
  if (!row) throw wagerReservationUnavailable();
  parseWagerReservationControlRow(row);
  const balance = profileHolds(row, playerUid);
  if (inventoryLoginUid === undefined) return balance;
  if (row.profile_id === null) return { ...balance, inventory: null };
  const mining =
    row.mining_json && parseMiningSnapshot(JSON.parse(row.mining_json));
  if (!row.profile_id || !mining) throw wagerReservationUnavailable();
  assertMaterials(mining.materials);
  return { ...balance, inventory: { profileId: row.profile_id, mining } };
}

function profileHolds(
  row: BalanceSnapshotRow,
  playerUid: string,
): WagerFrozenBalance {
  const linked: unknown = JSON.parse(row.other_frozen);
  assertMaterials(linked);
  if (
    row.balance_player_uid === null &&
    row.frozen_json === null &&
    row.revision === null
  )
    return { revision: 0, frozen: linked };
  if (
    row.balance_player_uid !== playerUid ||
    typeof row.frozen_json !== "string" ||
    typeof row.revision !== "number"
  )
    throw new Error("wager-operation-unavailable");
  const balance = decodeBalance({
    frozen_json: row.frozen_json,
    revision: row.revision,
  });
  for (const key of MATERIAL_KEYS) balance.frozen[key] += linked[key];
  assertMaterials(balance.frozen);
  return balance;
}

export function createWagerFrozenD1Store(
  db: D1Database,
  { writeGuards, now = Date.now }: WagerFrozenD1Options,
): WagerFrozenStore {
  if (typeof writeGuards !== "function") {
    throw new TypeError("wager-frozen-write-guards-required");
  }
  const read = async (playerUid: string, operationId: string) => {
    assertWagerFrozenKey(playerUid);
    assertWagerFrozenKey(operationId);
    const row = await db
      .withSession("first-primary")
      .prepare(
        `SELECT balance.frozen_json, balance.revision, operation.record_json
         FROM (SELECT ? AS player_uid) AS requested
         LEFT JOIN wager_frozen_balances_canonical AS balance
           ON balance.player_uid = requested.player_uid
         LEFT JOIN wager_frozen_operations_canonical AS operation
           ON operation.player_uid = requested.player_uid
          AND operation.operation_id = ?`,
      )
      .bind(playerUid, operationId)
      .first<ReservationRow>();
    if (!row || (row.revision === null && row.record_json !== null)) {
      throw new Error("wager-operation-unavailable");
    }
    const balance = decodeBalance(
      row.revision === null
        ? null
        : {
            frozen_json: row.frozen_json as string,
            revision: row.revision,
          },
    );
    let raw: unknown = null;
    if (row.record_json !== null) {
      try {
        raw = JSON.parse(row.record_json);
      } catch {
        throw new Error("wager-operation-unavailable");
      }
    }
    const value: WagerFrozenSnapshot = {
      frozen: balance.frozen,
      operation: frozenOperationState(
        row.record_json === null ? undefined : raw,
      ),
    };
    return { value, revision: balance.revision };
  };
  return {
    async readBalance(playerUid) {
      assertWagerFrozenKey(playerUid);
      return decodeBalance(
        await db
          .withSession("first-primary")
          .prepare(
            `SELECT frozen_json, revision FROM wager_frozen_balances_canonical
           WHERE player_uid = ?`,
          )
          .bind(playerUid)
          .first<BalanceRow>(),
      );
    },
    async read(playerUid, operationId) {
      return (await read(playerUid, operationId)).value;
    },
    async transact(playerUid, operationId, update, signal, proposal) {
      return runOptimisticTransaction({
        maxAttempts: MAX_TRANSACTION_ATTEMPTS,
        ...(signal === undefined ? {} : { signal }),
        read: () => read(playerUid, operationId),
        getValue: (current) => current.value,
        decide: update,
        async write(current, next) {
          assertMaterials(next.frozen);
          const operation = storedWagerFrozenOperation(next.operation);
          const revision = current.revision + 1;
          const updatedAtMs = now();
          if (
            !Number.isSafeInteger(revision) ||
            !Number.isSafeInteger(updatedAtMs) ||
            updatedAtMs < 0
          ) {
            throw new Error("wager-operation-unavailable");
          }
          const guard = db
            .prepare(
              `INSERT INTO wager_frozen_balances_canonical
             (player_uid, frozen_json, revision, updated_at_ms)
           SELECT ?, ?, 0, 0
           WHERE ${
             current.revision === 0
               ? "EXISTS (SELECT 1 FROM wager_frozen_balances_canonical WHERE player_uid = ?)"
               : "NOT EXISTS (SELECT 1 FROM wager_frozen_balances_canonical WHERE player_uid = ? AND revision = ?)"
           }`,
            )
            .bind(
              playerUid,
              EMPTY_FROZEN_JSON,
              playerUid,
              ...(current.revision === 0 ? [] : [current.revision]),
            );
          const balanceWrite =
            current.revision === 0
              ? db
                  .prepare(
                    `INSERT INTO wager_frozen_balances_canonical
               (player_uid, frozen_json, revision, updated_at_ms)
             VALUES (?, ?, ?, ?)`,
                  )
                  .bind(
                    playerUid,
                    JSON.stringify(next.frozen),
                    revision,
                    updatedAtMs,
                  )
              : db
                  .prepare(
                    `UPDATE wager_frozen_balances_canonical
             SET frozen_json = ?, revision = ?, updated_at_ms = MAX(updated_at_ms, ?)
             WHERE player_uid = ?`,
                  )
                  .bind(
                    JSON.stringify(next.frozen),
                    revision,
                    updatedAtMs,
                    playerUid,
                  );
          const operationWrite =
            operation === null
              ? db
                  .prepare(
                    "DELETE FROM wager_frozen_operations_canonical WHERE player_uid = ? AND operation_id = ?",
                  )
                  .bind(playerUid, operationId)
              : db
                  .prepare(
                    `INSERT INTO wager_frozen_operations_canonical (player_uid, operation_id, record_json)
             VALUES (?, ?, ?)
             ON CONFLICT (player_uid, operation_id) DO UPDATE SET record_json = excluded.record_json`,
                  )
                  .bind(playerUid, operationId, JSON.stringify(operation));
          signal?.throwIfAborted();
          try {
            await db.batch([
              ...writeGuards(),
              guard,
              ...(proposal
                ? prepareWagerReservation(db, proposal, updatedAtMs)
                : []),
              balanceWrite,
              operationWrite,
            ]);
            return { applied: true, value: next };
          } catch (error) {
            if (classifyD1Failure(error) !== "wager-frozen-conflict")
              throw error;
            return { applied: false, value: next };
          }
        },
        conflictError: () => new Error("wager-operation-unavailable"),
      });
    },
  };
}
