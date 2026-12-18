export function prepareCompletedSessionTransition(
  db: D1Database,
  transitionId: string,
  updatedAtMs: number,
): D1PreparedStatement {
  const payload = {
    version: 3,
    inviteId: "invite",
    inviteSourceEpoch: 1,
    inviteMutations: [],
    transitionId,
    operationDigest: "a".repeat(64),
    resources: ["invite"],
    mutations: [],
    creations: [],
    createdAtMs: 1,
  };
  return db
    .prepare(
      `INSERT INTO game_session_transitions_canonical
         (transition_id, invite_id, payload_json, status, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, 'completed', 1, ?)`,
    )
    .bind(transitionId, payload.inviteId, JSON.stringify(payload), updatedAtMs);
}
