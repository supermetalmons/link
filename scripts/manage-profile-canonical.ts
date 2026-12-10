import { runGuardedOperatorSqlSync } from "./operator/guardedSql.ts";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import {
  CANONICAL_PROFILE_TOPOLOGY_AUDIT_SQL,
  CANONICAL_PROFILE_TOPOLOGY_VIOLATION_KINDS,
} from "../cloud/workers/api/src/profileTopologySql.ts";

type ControlState = "frozen" | "active";
type Operation = "status" | "freeze" | "resume" | "audit";
type Control = { state: ControlState };
type Dependencies = {
  log(message: string): void;
  readControl(): Control;
  readTopologyAudit(): unknown;
  updateState(expected: ControlState, next: ControlState): void;
};

const DATABASE = "mons-link-profiles";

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
    value !== "audit"
  ) {
    throw new TypeError(
      "choose exactly one profile canonical control operation",
    );
  }
  return value;
}

function transition(operation: Exclude<Operation, "status" | "audit">): {
  expected: readonly ControlState[];
  next: ControlState;
} {
  if (operation === "freeze") return { expected: ["active"], next: "frozen" };
  return { expected: ["frozen"], next: "active" };
}

function manageProfileCanonical(
  operation: Operation,
  dependencies: Dependencies,
): void {
  if (operation === "audit") {
    const rows = dependencies.readTopologyAudit();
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
  let control = dependencies.readControl();
  if (operation !== "status") {
    const change = transition(operation);
    if (control.state !== change.next) {
      if (!change.expected.includes(control.state)) {
        throw new Error("profile canonical control transition rejected");
      }
      dependencies.updateState(control.state, change.next);
      control = dependencies.readControl();
      if (control.state !== change.next) {
        throw new Error("profile canonical control transition failed");
      }
    }
  }
  dependencies.log(
    JSON.stringify({
      operation,
      state: control.state,
    }),
  );
}

function runCloudflareQuery(command: string): Array<Record<string, unknown>> {
  return runGuardedOperatorSqlSync(command, DATABASE);
}

function readRemoteControl(): Control {
  const row = runCloudflareQuery(
    "SELECT state FROM profile_canonical_control WHERE singleton = 1",
  )[0];
  const state = row?.state;
  if (state !== "active" && state !== "frozen") {
    throw new Error("invalid profile canonical control");
  }
  return { state };
}

function updateRemoteState(expected: ControlState, next: ControlState): void {
  runGuardedOperatorSqlSync(
    `UPDATE profile_canonical_control SET state = '${next}' WHERE singleton = 1 AND state = '${expected}'`,
    DATABASE,
  );
}

function execute(argv = process.argv.slice(2)): void {
  manageProfileCanonical(parseArgs(argv), {
    log: console.log,
    readControl: readRemoteControl,
    readTopologyAudit: () =>
      runCloudflareQuery(CANONICAL_PROFILE_TOPOLOGY_AUDIT_SQL),
    updateState: updateRemoteState,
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

export {
  execute,
  manageProfileCanonical,
  parseArgs,
  transition,
  type Control,
  type ControlState,
  type Dependencies,
  type Operation,
};
