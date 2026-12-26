import {
  createEmptyMaterials,
  MATERIAL_KEYS,
  parseMiningMaterials,
} from "@mons/shared/mining";
import { frozenOperationState } from "./wagerFrozenRecords.ts";
import { storedWagerFrozenOperation } from "./wagerFrozenStore.ts";
import type { WagerKey } from "./wagerStateRepository.ts";
import type {
  ProposalCommand,
  ReservationChange,
  ReservationIds,
  StakeAccount,
} from "./wagerProposalPlan.ts";

export type AccountRow = {
  uid: string;
  profile_id: string | null;
  profile_revision: number | null;
  owner_revision: number | null;
  login_profile_id: string | null;
  materials: string | null;
  frozen_json: string | null;
  revision: number | null;
  other_frozen: string;
  send_json: string | null;
  accept_json: string | null;
  adjustment_json: string | null;
};

// All linked logins spend the same profile inventory, even though holds are keyed by player.
export const otherFrozen = `(SELECT json_object(${MATERIAL_KEYS.map(
  (key) =>
    `'${key}',COALESCE(SUM(json_extract(held.frozen_json, '$.${key}')),0)`,
).join(",")})
 FROM profile_login_owners_canonical AS linked
 JOIN wager_frozen_balances_canonical AS held ON held.player_uid = linked.login_uid
 WHERE linked.profile_id = owner.profile_id AND linked.login_uid <> owner.login_uid)`;

const accountTables = `FROM (SELECT ? AS uid) AS requested
 LEFT JOIN wager_frozen_balances_canonical AS balance ON balance.player_uid = requested.uid
 LEFT JOIN profile_login_owners_canonical AS owner ON owner.login_uid = requested.uid
 LEFT JOIN profile_records_canonical AS profile ON profile.profile_id = owner.profile_id AND profile.state = 'active'
 LEFT JOIN profile_login_owners_canonical AS login ON login.login_uid = ?`;

export function stakeAccountRead(
  db: D1DatabaseSession,
  command: ProposalCommand,
  ids: ReservationIds,
) {
  return db
    .prepare(
      `SELECT requested.uid, owner.profile_id, owner.revision AS owner_revision,
       profile.revision AS profile_revision, login.profile_id AS login_profile_id,
       json_extract(profile.payload_json, '$.mining.materials') AS materials,
       balance.frozen_json, balance.revision, ${otherFrozen} AS other_frozen,
       sent.record_json AS send_json, accepted.record_json AS accept_json,
       adjustment.record_json AS adjustment_json
     ${accountTables}
     LEFT JOIN wager_frozen_operations_canonical AS sent ON sent.player_uid = requested.uid AND sent.operation_id = ?
     LEFT JOIN wager_frozen_operations_canonical AS accepted ON accepted.player_uid = requested.uid AND accepted.operation_id = ?
     LEFT JOIN wager_frozen_operations_canonical AS adjustment ON adjustment.player_uid = requested.uid AND adjustment.operation_id = ?`,
    )
    .bind(
      ids.uid,
      "loginUid" in command ? command.loginUid : ids.uid,
      ids.send,
      ids.accept,
      ids.adjustment,
    );
}

export function stakeAccount(
  row: AccountRow | undefined,
  ids: ReservationIds,
  command: ProposalCommand,
): StakeAccount {
  if (!row || row.uid !== ids.uid) throw new Error("wager-account-unavailable");
  const availableTotal = createEmptyMaterials();
  if ("playerProfileId" in command) {
    const expected =
      ids.uid === command.playerUid
        ? command.playerProfileId
        : command.opponentProfileId;
    if (
      !row.profile_revision ||
      row.profile_id !== expected ||
      row.login_profile_id !== command.playerProfileId ||
      command.playerProfileId === command.opponentProfileId
    )
      throw new Error("wager-profile-changed");
    const total =
      row.materials && parseMiningMaterials(JSON.parse(row.materials));
    const other = parseMiningMaterials(JSON.parse(row.other_frozen));
    if (!total || !other) throw new Error("wager-inventory-unavailable");
    for (const material of MATERIAL_KEYS)
      availableTotal[material] = Math.max(0, total[material] - other[material]);
  }
  const frozen =
    row.frozen_json === null
      ? createEmptyMaterials()
      : parseMiningMaterials(JSON.parse(row.frozen_json));
  if (
    !frozen ||
    (!row.revision && (row.send_json || row.accept_json || row.adjustment_json))
  )
    throw new Error("wager-operation-unavailable");
  const decode = (json: string | null) =>
    frozenOperationState(json === null ? undefined : JSON.parse(json));
  return {
    ids,
    frozen,
    availableTotal,
    send: decode(row.send_json),
    accept: decode(row.accept_json),
    adjustment: decode(row.adjustment_json),
  };
}

export function stakeAccountGuard(
  db: D1Database,
  row: AccountRow,
  command: ProposalCommand,
) {
  const publishing = "loginUid" in command;
  return db
    .prepare(
      `INSERT INTO wager_state_revision_guards (singleton)
     SELECT 0 WHERE NOT EXISTS (
       SELECT 1 ${accountTables}
       WHERE balance.revision IS ?
       ${
         publishing
           ? `AND owner.profile_id = ? AND owner.revision = ? AND profile.revision = ?
         AND login.profile_id = ? AND ${otherFrozen} = ?`
           : ""
       }
     )`,
    )
    .bind(
      row.uid,
      publishing ? command.loginUid : row.uid,
      row.revision,
      ...(publishing
        ? [
            row.profile_id,
            row.owner_revision,
            row.profile_revision,
            row.login_profile_id,
            row.other_frozen,
          ]
        : []),
    );
}

export function stakeAccountWrites(
  db: D1Database,
  change: ReservationChange,
  now: number,
) {
  const { uid, frozen, operations } = change;
  const writes = [
    db
      .prepare(
        `INSERT INTO wager_frozen_balances_canonical(player_uid, frozen_json, revision, updated_at_ms)
       VALUES (?, ?, 1, ?)
       ON CONFLICT(player_uid) DO UPDATE SET frozen_json = excluded.frozen_json, revision = revision + 1,
         updated_at_ms = MAX(updated_at_ms, excluded.updated_at_ms)`,
      )
      .bind(uid, JSON.stringify(frozen), now),
  ];
  for (const [id, operation] of operations) {
    const stored = storedWagerFrozenOperation(operation);
    writes.push(
      stored
        ? db
            .prepare(
              `INSERT INTO wager_frozen_operations_canonical(player_uid, operation_id, record_json)
         VALUES (?, ?, ?) ON CONFLICT(player_uid, operation_id) DO UPDATE SET record_json = excluded.record_json`,
            )
            .bind(uid, id, JSON.stringify(stored))
        : db
            .prepare(
              "DELETE FROM wager_frozen_operations_canonical WHERE player_uid = ? AND operation_id = ?",
            )
            .bind(uid, id),
    );
  }
  return writes;
}

const EMPTY_FROZEN_JSON = JSON.stringify(createEmptyMaterials());
const CONSUMED_JSON = JSON.stringify(
  storedWagerFrozenOperation({ status: "consumed" }),
);

// Pre-upgrade senders reserve before checking the wager and ignore resolution markers.
// Advance the balance revision too, so an earlier read cannot overwrite a tombstone.
export function fenceEmptyRound(
  db: D1Database,
  key: WagerKey,
  first: [playerUid: string, operationId: string],
  second: [playerUid: string, operationId: string],
  nowMs: number,
) {
  const missing = `WITH sends(player_uid, operation_id) AS (VALUES (?, ?), (?, ?)),
    missing AS (
      SELECT * FROM sends WHERE EXISTS (
        SELECT 1 FROM invite_wager_states_canonical
        WHERE invite_id = ? AND match_id = ? AND resolution_marker = 1
          AND (wager_json IS NULL OR (json_extract(wager_json, '$.state') = 'proposed'
            AND NOT EXISTS (SELECT 1 FROM json_each(wager_json, '$.proposals'))))
      ) AND NOT EXISTS (
        SELECT 1 FROM wager_frozen_operations_canonical AS held
        WHERE held.player_uid = sends.player_uid AND held.operation_id = sends.operation_id
      )
    )`;
  const bindings = [...first, ...second, key.inviteId, key.matchId];
  return [
    db
      .prepare(
        `${missing}
      INSERT INTO wager_frozen_balances_canonical (player_uid, frozen_json, revision, updated_at_ms)
      SELECT player_uid, ?, 1, ? FROM missing WHERE 1
      ON CONFLICT(player_uid) DO UPDATE SET revision = revision + 1,
        updated_at_ms = MAX(updated_at_ms, excluded.updated_at_ms)`,
      )
      .bind(...bindings, EMPTY_FROZEN_JSON, nowMs),
    db
      .prepare(
        `${missing}
      INSERT INTO wager_frozen_operations_canonical (player_uid, operation_id, record_json)
      SELECT player_uid, operation_id, ? FROM missing`,
      )
      .bind(...bindings, CONSUMED_JSON),
  ];
}
