import { runGuardedOperatorSqlSync } from "./operator/guardedSql.ts";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import {
  CANONICAL_PROFILE_TOPOLOGY_AUDIT_SQL,
  CANONICAL_PROFILE_TOPOLOGY_VIOLATION_KINDS,
} from "../cloud/workers/api/src/profileTopologySql.ts";

type ControlState = "frozen" | "active";
type Operation = "status" | "freeze" | "resume" | "init-moves" | "audit";
type Dependencies = {
  log(message: string): void;
  run: typeof runGuardedOperatorSqlSync;
};

const profiles = {
  database: "PROFILE_DB",
  table: "profile_canonical_control",
  column: "move_revision",
};
const moves = {
  database: "PROFILE_GAMES_DB",
  table: "move_write_control",
  column: "revision",
};
type Control = {
  store: typeof profiles;
  state: ControlState;
  revision: number | null;
};

function parseArgs(argv: string[]): Operation {
  if (argv.length !== 1) {
    throw new TypeError(
      "choose exactly one profile canonical control operation",
    );
  }
  const value = argv[0]?.replace(/^--/, "") as Operation;
  if (
    value !== "status" &&
    value !== "freeze" &&
    value !== "resume" &&
    value !== "init-moves" &&
    value !== "audit"
  ) {
    throw new TypeError(
      "choose exactly one profile canonical control operation",
    );
  }
  return value;
}

function readControl(
  run: Dependencies["run"],
  store: typeof profiles,
): Control {
  const rows = run(
    `SELECT state, ${store.column} AS revision FROM ${store.table} WHERE singleton = 1`,
    store.database,
  );
  const { state, revision } = rows[0] ?? {};
  if (rows.length !== 1 || (state !== "active" && state !== "frozen"))
    throw new Error(`invalid ${store.table} state`);
  if (store === profiles && revision === null)
    return { store, state, revision };
  if (
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    (revision % 2 === 1) !== (state === "active")
  )
    throw new Error(`invalid ${store.table} revision`);
  return { store, state, revision };
}

function advance(
  run: Dependencies["run"],
  current: Control,
  target: ControlState,
  revision: number,
) {
  const { database, table, column } = current.store;
  const rows = run(
    `UPDATE ${table} SET state = ?, ${column} = ?
     WHERE singleton = 1 AND state = ? AND ${column} IS ?
     RETURNING state, ${column} AS revision`,
    database,
    [target, revision, current.state, current.revision],
  );
  if (
    rows.length !== 1 ||
    rows[0]?.state !== target ||
    rows[0]?.revision !== revision
  )
    throw new Error(
      `concurrent or unconfirmed ${table} transition; inspect --status`,
    );
}

function manageProfileCanonical(
  operation: Operation,
  dependencies: Dependencies,
): void {
  if (operation === "audit") {
    const rows = dependencies.run(
      CANONICAL_PROFILE_TOPOLOGY_AUDIT_SQL,
      profiles.database,
    );
    if (
      !Array.isArray(rows) ||
      rows.length !== 1 ||
      !rows[0] ||
      typeof rows[0] !== "object" ||
      Array.isArray(rows[0])
    ) {
      throw new Error("invalid profile canonical topology audit");
    }
    const row = rows[0] as Record<string, unknown>;
    const violations = Object.fromEntries(
      CANONICAL_PROFILE_TOPOLOGY_VIOLATION_KINDS.map((kind) => {
        const count = row[kind];
        if (
          typeof count !== "number" ||
          !Number.isSafeInteger(count) ||
          count < 0
        ) {
          throw new Error("invalid profile canonical topology audit");
        }
        return [kind, count];
      }),
    );
    const ok = Object.values(violations).every((count) => count === 0);
    dependencies.log(JSON.stringify({ operation, ok, violations }));
    if (!ok) throw new Error("profile canonical topology violations detected");
    return;
  }
  const { run, log } = dependencies;
  let profile = readControl(run, profiles);
  let move = readControl(run, moves);
  if (operation !== "status") {
    if (
      operation === "init-moves" &&
      profile.revision !== null &&
      move.revision !== profile.revision
    )
      throw new Error("incomplete control transition; inspect --status");
    if (profile.revision === null) {
      if (operation !== "init-moves" || move.revision !== 0)
        throw new Error("move control requires initialization");
      const revision = profile.state === "active" ? 1 : 0;
      advance(run, profile, profile.state, revision);
      profile = { ...profile, revision };
    }
    const target =
      operation === "init-moves"
        ? profile.state
        : operation === "freeze"
          ? "frozen"
          : "active";
    // Close moves first and reopen last. A one-step gap can only finish in its original direction.
    const [first, second] =
      target === "frozen" ? [move, profile] : [profile, move];
    if (
      first.revision === null ||
      second.revision === null ||
      (first.revision !== second.revision &&
        !(first.revision === second.revision + 1 && first.state === target))
    )
      throw new Error("incomplete control transition; inspect --status");
    const revision = first.revision + Number(first.state !== target);
    if (first.state !== target) advance(run, first, target, revision);
    if (second.state !== target) advance(run, second, target, revision);
    profile = readControl(run, profiles);
    move = readControl(run, moves);
    if (
      profile.revision !== revision ||
      move.revision !== revision ||
      profile.state !== target ||
      move.state !== target
    )
      throw new Error("profile and move controls are not synchronized");
  }
  log(
    JSON.stringify({
      operation,
      state: profile.state,
      revision: profile.revision,
      moveState: move.state,
      moveRevision: move.revision,
    }),
  );
}

function execute(argv = process.argv.slice(2)): void {
  manageProfileCanonical(parseArgs(argv), {
    log: console.log,
    run: runGuardedOperatorSqlSync,
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    execute();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "management failed");
    process.exitCode = 1;
  }
}

export { execute, manageProfileCanonical, parseArgs, type Dependencies };
