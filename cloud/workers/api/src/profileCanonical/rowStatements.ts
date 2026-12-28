import type { D1Value } from "./types.ts";

export function canonicalRowMutationStatement<
  Row extends Record<string, D1Value>,
>(
  db: D1Database,
  table:
    | "profile_records_canonical"
    | "rating_updates_canonical"
    | "profile_auth_methods_canonical"
    | "profile_auth_operations_canonical"
    | "profile_auth_method_revocations"
    | "profile_auth_method_cooldowns"
    | "profile_auth_recovery_jobs_canonical",
  keyColumn:
    | (keyof Row & string)
    | readonly [keyof Row & string, ...(keyof Row & string)[]],
  row: Row,
  insert: boolean,
  current?: Row,
  customizationTargets: readonly string[] = [],
): D1PreparedStatement {
  const fields = Object.entries(row);
  if (insert) {
    return db
      .prepare(
        `INSERT INTO ${table} (${fields.map(([column]) => column).join(", ")}, revision)
         VALUES (${fields.map(() => "?").join(", ")}, 1)`,
      )
      .bind(...fields.map(([, value]) => value));
  }
  const keyColumns = typeof keyColumn === "string" ? [keyColumn] : keyColumn;
  const keys = new Set<string>(keyColumns);
  const updates = fields.filter(
    ([column, value]) =>
      !keys.has(column) && (!current || current[column] !== value),
  );
  const assignments = updates.map(([column]) => `${column} = ?`);
  if (table === "profile_records_canonical") {
    // A full replacement or a gap left by an older writer ends the known edit history.
    assignments.push(
      current
        ? `customization_revisions_json = json_set(
             CASE WHEN json_extract(customization_revisions_json, '$.seen') = revision
               THEN customization_revisions_json ELSE json_object('floor', revision) END,
             '$.seen', revision + 1${customizationTargets.map(() => ", ?, revision + 1").join("")})`
        : "customization_revisions_json = NULL",
    );
  }
  assignments.push("revision = revision + 1");
  return db
    .prepare(
      `UPDATE ${table} SET
         ${assignments.join(", ")}
       WHERE ${keyColumns.map((column) => `${column} = ?`).join(" AND ")}`,
    )
    .bind(
      ...updates.map(([, value]) => value),
      ...customizationTargets.map((target) => `$.${JSON.stringify(target)}`),
      ...keyColumns.map((column) => row[column]),
    );
}
