import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";
import { CANONICAL_PROFILE_TOPOLOGY_AUDIT_SQL } from "../cloud/workers/api/src/profileTopologySql.ts";
import {
  manageProfileCanonical,
  parseArgs,
  type Dependencies,
} from "./manage-profile-canonical.ts";

test("profile canonical control accepts only one explicit operation", () => {
  for (const operation of [
    "status",
    "freeze",
    "resume",
    "init-moves",
    "audit",
  ]) {
    assert.equal(parseArgs([`--${operation}`]), operation);
  }
  assert.throws(() => parseArgs([]));
  assert.throws(() => parseArgs(["--freeze", "--status"]));
  assert.throws(() => parseArgs(["--audit", "--freeze"]));
  assert.throws(() => parseArgs(["--audit", "--audit"]));
  assert.throws(() => parseArgs(["--begin-import"]));
  assert.throws(() => parseArgs(["--unknown"]));
});

function fixture(t: test.TestContext, state = "active") {
  const profile = new DatabaseSync(":memory:");
  const game = new DatabaseSync(":memory:");
  t.after(() => {
    game.close();
    profile.close();
  });
  const migration = (name: string) =>
    readFileSync(
      resolve(import.meta.dirname, "../cloud/workers/api", name),
      "utf8",
    );
  profile.exec(
    "CREATE TABLE profile_canonical_control(singleton INTEGER PRIMARY KEY, state TEXT NOT NULL CHECK(state IN ('active','frozen')))",
  );
  profile
    .prepare("INSERT INTO profile_canonical_control VALUES(1, ?)")
    .run(state);
  profile.exec(migration("profile-migrations/0027_profile_move_revision.sql"));
  game.exec(`
    CREATE TABLE application_data_control(singleton, generation, data_epoch, phase);
    INSERT INTO application_data_control VALUES (1,3,1,'active');
    CREATE TABLE application_write_context(singleton, generation, data_epoch, migration_id);
    INSERT INTO application_write_context VALUES (1,3,1,NULL);
  `);
  game.exec(migration("migrations/0042_move_write_control.sql"));
  const writes: string[] = [];
  const logs: string[] = [];
  const deps: Dependencies = {
    log: (message) => logs.push(message),
    run(sql, database, bindings = []) {
      const target = database === "PROFILE_DB" ? profile : game;
      if (sql.startsWith("UPDATE")) writes.push(database);
      return target.prepare(sql).all(...bindings);
    },
  };
  const manage = (operation: Parameters<typeof manageProfileCanonical>[0]) => {
    manageProfileCanonical(operation, deps);
    return JSON.parse(logs.at(-1)!);
  };
  return { profile, game, deps, writes, manage };
}

test("move initialization preserves the existing profile state and locks out old operators", (t) => {
  for (const state of ["active", "frozen"]) {
    const { manage, profile, game, writes } = fixture(t, state);
    assert.equal(manage("status").moveState, "frozen");
    assert.throws(() => manage("resume"), /initialization/);
    assert.deepEqual(writes, []);
    const revision = state === "active" ? 1 : 0;
    assert.deepEqual(manage("init-moves"), {
      operation: "init-moves",
      state,
      revision,
      moveState: state,
      moveRevision: revision,
    });
    assert.throws(() =>
      profile.exec(
        `UPDATE profile_canonical_control SET state = '${state === "active" ? "frozen" : "active"}'`,
      ),
    );
    assert.throws(() =>
      profile.exec("UPDATE profile_canonical_control SET move_revision = NULL"),
    );
    assert.throws(() => game.exec("DELETE FROM move_write_control"));
    assert.throws(() =>
      game.exec(
        "INSERT OR REPLACE INTO move_write_control VALUES (1, 'active', 1)",
      ),
    );
    assert.throws(() =>
      game.exec("UPDATE move_write_control SET revision = revision + 2"),
    );
    game.exec("DELETE FROM application_write_context");
    assert.throws(() =>
      game.exec(
        "UPDATE move_write_control SET state=CASE state WHEN 'active' THEN 'frozen' ELSE 'active' END,revision=revision+1",
      ),
    );
  }
});

test("moves close first and reopen last, including idempotent requests", (t) => {
  const { manage, writes } = fixture(t);
  manage("init-moves");
  writes.length = 0;
  manage("init-moves");
  manage("resume");
  assert.deepEqual(writes, []);
  assert.equal(manage("freeze").revision, 2);
  assert.equal(manage("freeze").state, "frozen");
  assert.equal(manage("resume").revision, 3);
  assert.equal(manage("resume").moveState, "active");
  assert.deepEqual(writes, [
    "PROFILE_GAMES_DB",
    "PROFILE_DB",
    "PROFILE_DB",
    "PROFILE_GAMES_DB",
  ]);
});

for (const operation of ["freeze", "resume"] as const) {
  test(`interrupted ${operation} keeps moves frozen until the same transition finishes`, (t) => {
    const { manage, deps } = fixture(
      t,
      operation === "freeze" ? "active" : "frozen",
    );
    manage("init-moves");
    const run = deps.run;
    let interrupted = false;
    deps.run = (...args) => {
      const result = run(...args);
      if (!interrupted && args[0].startsWith("UPDATE")) {
        interrupted = true;
        throw new Error("lost confirmation");
      }
      return result;
    };
    assert.throws(() => manage(operation), /lost confirmation/);
    assert.equal(manage("status").moveState, "frozen");
    assert.throws(() => manage("init-moves"), /incomplete/);
    assert.throws(
      () => manage(operation === "freeze" ? "resume" : "freeze"),
      /incomplete/,
    );
    const result = manage(operation);
    assert.equal(result.moveRevision, result.revision);
    assert.equal(
      result.moveState,
      operation === "freeze" ? "frozen" : "active",
    );
  });
}

test("a stale resume cannot reopen moves after a newer freeze", (t) => {
  const { manage, deps } = fixture(t, "frozen");
  manage("init-moves");
  const run = deps.run;
  deps.run = (...args) => {
    if (args[0].startsWith("UPDATE move_write_control")) {
      deps.run = run;
      manage("resume");
      manage("freeze");
    }
    return run(...args);
  };
  assert.throws(() => manage("resume"), /concurrent/);
  assert.equal(manage("status").moveState, "frozen");
});

const cleanAudit = {
  retiring_profile_without_matching_redirect: 0,
  active_profile_with_redirect: 0,
  login_owner_without_active_profile: 0,
  auth_method_without_active_profile: 0,
  recovery_job_without_active_profile: 0,
};

function auditDependencies(readTopologyAudit: () => unknown): {
  logs: string[];
  dependencies: Dependencies;
} {
  const logs: string[] = [];
  return {
    logs,
    dependencies: {
      log: (message) => logs.push(message),
      run: (sql) => {
        assert.equal(sql, CANONICAL_PROFILE_TOPOLOGY_AUDIT_SQL);
        return readTopologyAudit() as Record<string, unknown>[];
      },
    },
  };
}

test("profile topology audit reports all clean counts with one read", () => {
  let reads = 0;
  const { logs, dependencies } = auditDependencies(() => {
    reads++;
    return [cleanAudit];
  });
  manageProfileCanonical("audit", dependencies);
  assert.equal(reads, 1);
  assert.deepEqual(
    logs.map((message) => JSON.parse(message)),
    [{ operation: "audit", ok: true, violations: cleanAudit }],
  );
});

for (const kind of Object.keys(cleanAudit)) {
  test(`profile topology audit reports and rejects ${kind}`, () => {
    const violations = { ...cleanAudit, [kind]: 2 };
    const { logs, dependencies } = auditDependencies(() => [violations]);
    assert.throws(
      () => manageProfileCanonical("audit", dependencies),
      /topology violations detected/,
    );
    assert.deepEqual(
      logs.map((message) => JSON.parse(message)),
      [{ operation: "audit", ok: false, violations }],
    );
  });
}

test("profile topology audit fails closed on malformed or missing counts", () => {
  const malformed = [
    undefined,
    null,
    {},
    [],
    [null],
    [[]],
    [cleanAudit, cleanAudit],
    ...[undefined, null, "0", -1, 0.5, NaN, Infinity, 2 ** 53].map((count) => [
      { ...cleanAudit, login_owner_without_active_profile: count },
    ]),
  ];
  for (const rows of malformed) {
    const { logs, dependencies } = auditDependencies(() => rows);
    assert.throws(
      () => manageProfileCanonical("audit", dependencies),
      /invalid profile canonical topology audit/,
    );
    assert.deepEqual(logs, []);
  }
});

test("profile topology audit propagates read failures without reporting success", () => {
  const { logs, dependencies } = auditDependencies(() => {
    throw new Error("audit read failed");
  });
  assert.throws(
    () => manageProfileCanonical("audit", dependencies),
    /audit read failed/,
  );
  assert.deepEqual(logs, []);
});

function runAuditCli(stdout: unknown, status = 0) {
  const preload = `
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    let calls = 0;
    childProcess.spawnSync = (_command, args, options) => {
      calls++;
      if (JSON.parse(options.input).sql !== ${JSON.stringify(CANONICAL_PROFILE_TOPOLOGY_AUDIT_SQL)}) {
        throw new Error("unexpected audit SQL");
      }
      return ${JSON.stringify({ status, stdout: JSON.stringify(stdout) })};
    };
    syncBuiltinESMExports();
    process.on("exit", () => {
      if (calls !== 1) {
        process.stderr.write("audit must run exactly one query");
        process.exitCode = 99;
      }
    });
  `;
  return spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
      "--import",
      `data:text/javascript,${encodeURIComponent(preload)}`,
      resolve(import.meta.dirname, "manage-profile-canonical.ts"),
      "--audit",
    ],
    { encoding: "utf8" },
  );
}

test("profile topology audit CLI exits successfully for a clean read-only query", () => {
  const child = runAuditCli({ ok: true, rows: [cleanAudit] });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), {
    operation: "audit",
    ok: true,
    violations: cleanAudit,
  });
});

test("profile topology audit CLI exits unsuccessfully after reporting violations", () => {
  const violations = { ...cleanAudit, active_profile_with_redirect: 1 };
  const child = runAuditCli({ ok: true, rows: [violations] });
  assert.equal(child.status, 1, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), {
    operation: "audit",
    ok: false,
    violations,
  });
  assert.match(child.stderr, /topology violations detected/);
});

test("profile topology audit CLI exits unsuccessfully for failed or malformed reads", () => {
  for (const [response, status] of [
    [{ ok: true, rows: [cleanAudit] }, 1],
    [{ ok: false, rows: [cleanAudit] }, 0],
    [{ ok: true, rows: [{}] }, 0],
    [[], 0],
    [{ rows: [cleanAudit] }, 0],
    [[{ rows: [cleanAudit] }], 0],
  ] as const) {
    const child = runAuditCli(response, status);
    assert.equal(child.status, 1, child.stderr);
    assert.equal(child.stdout, "");
    assert.match(child.stderr, /unconfirmed|invalid/);
  }
});
