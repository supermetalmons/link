import { recoveryBytes } from "./recoveryObservation.ts";

const QUARANTINE_TARGETS = {
  auth: {
    table: "profile_auth_recovery_quarantine_canonical",
    identityColumns: ["profile_id"],
  },
  "profile-link": {
    table: "profile_link_catchup_quarantine_canonical",
    identityColumns: ["login_uid"],
  },
  rating: {
    table: "rating_projection_recovery_quarantine_canonical",
    identityColumns: ["operation_id", "projection_kind"],
  },
  "game-session": {
    table: "game_session_transition_quarantine_canonical",
    identityColumns: ["transition_id"],
    source: "game_session_transitions_canonical",
    payload: "payload_json",
    owner: "invite_id",
    decoderRevision: "2",
  },
  event: {
    table: "event_transition_quarantine_canonical",
    identityColumns: ["transition_id"],
    source: "event_transition_intents_canonical",
    payload: "intent_json",
    owner: "event_id",
    decoderRevision: "2",
  },
} as const;

type QuarantineSqlFragment = {
  sql: string;
  bindings: readonly (string | number | Uint8Array | null)[];
};

export function buildRecoveryQuarantineWrite({
  target,
  select,
  beforeInsert,
}: {
  target: keyof typeof QUARANTINE_TARGETS;
  select: QuarantineSqlFragment;
  beforeInsert?: QuarantineSqlFragment;
}) {
  const { table, identityColumns } = QUARANTINE_TARGETS[target];
  const identities = identityColumns.join(", ");
  return {
    sql: `${beforeInsert ? `${beforeInsert.sql}\n` : ""}INSERT INTO ${table} (
      ${identities}, revision_token, reason, quarantined_at_ms
    )
    ${select.sql}
    ON CONFLICT (${identities}) DO UPDATE SET
      revision_token = excluded.revision_token,
      reason = excluded.reason,
      quarantined_at_ms = excluded.quarantined_at_ms
    WHERE ${table}.revision_token != excluded.revision_token`,
    bindings: [...(beforeInsert?.bindings ?? []), ...select.bindings],
  };
}

type TransitionTarget = "game-session" | "event";

export class MissingEventTransition extends Error {}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decodeTransitionText(value: Uint8Array): string | null {
  try {
    return utf8.decode(value);
  } catch {
    return null;
  }
}

export type TransitionObservation = {
  key: Uint8Array;
  transitionId: string | null;
  ownerId: string | null;
  payload: string | Uint8Array;
  status: "pending" | "completed" | "cancelled";
};

export type TransitionFields<Payload = string> = {
  transition_key: unknown;
  owner_key: unknown;
  payload_json: Payload;
};

export async function observeTransition(
  db: Pick<D1Database, "prepare"> & Partial<Pick<D1Database, "withSession">>,
  target: TransitionTarget,
  row: TransitionFields<unknown>,
): Promise<TransitionObservation> {
  const key = recoveryBytes(row.transition_key);
  const ownerKey = recoveryBytes(row.owner_key);
  const identity = {
    key,
    transitionId: decodeTransitionText(key),
    ownerId: decodeTransitionText(ownerKey),
  };
  const text = row.payload_json;
  if (typeof text !== "string") {
    const raw = recoveryBytes(text);
    return {
      ...identity,
      payload: decodeTransitionText(raw) ?? raw,
      status: "pending",
    };
  }
  // D1 can substitute U+FFFD for invalid UTF-8. Keep ordinary JSON out of BLOB arrays.
  if (!text.includes("\uFFFD"))
    return { ...identity, payload: text, status: "pending" };
  const { source, payload, owner } = QUARANTINE_TARGETS[target];
  const current = await (db.withSession?.("first-primary") ?? db)
    .prepare(
      `SELECT status, CAST(${payload} AS BLOB) AS raw,
              ${owner} = CAST(?2 AS TEXT) AS owner_matches
       FROM ${source} WHERE transition_id = CAST(?1 AS TEXT)`,
    )
    .bind(key, ownerKey)
    .first<{ status: string; raw: unknown; owner_matches: number }>();
  if (current === null && target === "event")
    throw new MissingEventTransition("transition-observation-changed");
  if (current?.owner_matches !== 1)
    throw new Error("transition-observation-changed");
  const { status } = current;
  const raw = recoveryBytes(current.raw);
  const decoded = decodeTransitionText(raw);
  if (status !== "pending") {
    if (
      target !== "game-session" ||
      (status !== "completed" && status !== "cancelled") ||
      !identity.transitionId ||
      !identity.ownerId ||
      decoded !== text
    )
      throw new Error("transition-observation-changed");
    return { ...identity, payload: decoded, status };
  }
  if (
    (decoded ?? new TextDecoder("utf-8", { ignoreBOM: true }).decode(raw)) !==
    text
  )
    throw new Error("transition-observation-changed");
  return { ...identity, payload: decoded ?? raw, status };
}

// Triggers invalidate markers on payload changes. A decoder fix can retry unchanged rows.
export function pendingTransitionSource(target: TransitionTarget) {
  const { source, table, decoderRevision } = QUARANTINE_TARGETS[target];
  return `FROM ${source} AS t
    WHERE t.status = 'pending' AND NOT EXISTS (
      SELECT 1 FROM ${table} AS q
      WHERE q.transition_id = t.transition_id AND q.revision_token = '${decoderRevision}'
    )`;
}

export function transitionQuarantineStatement(
  db: Pick<D1Database, "prepare">,
  target: TransitionTarget,
  observed: TransitionObservation,
  nowMs: number,
) {
  const { source, payload, decoderRevision } = QUARANTINE_TARGETS[target];
  const statement = buildRecoveryQuarantineWrite({
    target,
    select: {
      sql: `SELECT transition_id, ?, 'invalid-intent', ? FROM ${source}
            WHERE transition_id = CAST(? AS TEXT) AND status = 'pending'
              AND ${payload} = CAST(? AS TEXT)`,
      bindings: [decoderRevision, nowMs, observed.key, observed.payload],
    },
  });
  return db.prepare(statement.sql).bind(...statement.bindings);
}
