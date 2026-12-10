import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  statSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import {
  createMaintenanceRuntime,
  executeMaintenance,
  maintenanceArgs,
} from "./cloudflare-maintenance.ts";

const ACCOUNT = "a".repeat(32);

test("maintenance accepts resource commands and resolves migration paths before changing directories", () => {
  assert.deepEqual(
    maintenanceArgs(
      ["d1", "migrations", "list", "database", "--dir", "cloud/migrations"],
      "/repo",
    ),
    ["d1", "migrations", "list", "database", "--dir", "/repo/cloud/migrations"],
  );
  assert.deepEqual(
    maintenanceArgs(
      ["d1", "migrations", "apply", "database", "--dir=/private/migrations"],
      "/repo",
    ),
    ["d1", "migrations", "apply", "database", "--dir=/private/migrations"],
  );
  for (const args of [
    ["deploy"],
    ["workers", "versions", "create"],
    ["queues", "list", "--temporary-account"],
    ["queues", "list", "--profile=other"],
    ["d1", "migrations", "list", "database", "--dir"],
    ["d1", "--quiet", "migrations", "create", "fixture"],
    ["d1", "migrations", "--", "create", "fixture", "--dir", "migrations"],
  ])
    assert.throws(() => maintenanceArgs(args, "/repo"));
});

test("actual cf dry-run uses tracked context instead of developer dotenv or ambient overrides", async (t) => {
  const repoRoot = mkdtempSync(resolve(tmpdir(), "mons-maintenance-source-"));
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  for (const filename of [
    ".env",
    ".env.local",
    ".env.production",
    ".env.production.local",
  ])
    writeFileSync(
      resolve(repoRoot, filename),
      `CLOUDFLARE_ACCOUNT_ID=${"b".repeat(32)}\nCLOUDFLARE_API_TOKEN=dotenv-token\n`,
      { mode: 0o600 },
    );
  const runtime = createMaintenanceRuntime();
  runtime.repoRoot = repoRoot;
  runtime.processEnv = {
    ...process.env,
    CLOUDFLARE_ACCOUNT_ID: "c".repeat(32),
    CLOUDFLARE_API_TOKEN: "ambient-token",
    CLOUDFLARE_API_BASE_URL: "https://untrusted.invalid",
  };
  runtime.readIdentity = async () => ({
    accountId: ACCOUNT,
    workerName: "mons-link-api",
  });
  runtime.resolveToken = async () => "fixture-token";
  let directory = "";
  runtime.spawn = (command, args, options) => {
    directory = options.cwd;
    assert.equal(statSync(directory).mode & 0o777, 0o700);
    assert.equal(existsSync(resolve(directory, ".env")), false);
    assert.equal(options.env.CLOUDFLARE_ACCOUNT_ID, ACCOUNT);
    assert.equal(options.env.CLOUDFLARE_API_TOKEN, "fixture-token");
    assert.equal(options.env.CLOUDFLARE_API_BASE_URL, undefined);
    const result = spawnSync(command, args, {
      ...options,
      stdio: "pipe",
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      JSON.parse(result.stdout).url,
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/queues`,
    );
    return { status: result.status };
  };
  await executeMaintenance(["queues", "list", "--dry-run"], runtime);
  assert.ok(directory);
  assert.equal(existsSync(directory), false);
});

test("migration operations reject an omitted directory before reading credentials", async () => {
  const runtime = createMaintenanceRuntime();
  runtime.readIdentity = async () => assert.fail("must reject before setup");
  runtime.resolveToken = async () => assert.fail("must not read credentials");
  for (const operation of ["create", "list", "apply"])
    await assert.rejects(
      executeMaintenance(["d1", "migrations", operation, "fixture"], runtime),
      /require an explicit --dir/,
    );
  await assert.rejects(
    executeMaintenance(
      ["d1", "migrations", "--quiet", "create", "fixture"],
      runtime,
    ),
    /require an explicit --dir/,
  );
});

test("created migrations survive temporary-directory cleanup", async (t) => {
  const repoRoot = mkdtempSync(resolve(tmpdir(), "mons-migration-create-"));
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const runtime = createMaintenanceRuntime();
  runtime.repoRoot = repoRoot;
  runtime.readIdentity = async () => ({
    accountId: ACCOUNT,
    workerName: "mons-link-api",
  });
  runtime.resolveToken = async () => "fixture-token";
  let directory = "";
  runtime.spawn = (command, args, options) => {
    directory = options.cwd;
    const result = spawnSync(command, args, {
      ...options,
      stdio: "pipe",
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(result.status, 0, result.stderr);
    return { status: result.status };
  };
  await executeMaintenance(
    ["d1", "migrations", "create", "review_fixture", "--dir", "migrations"],
    runtime,
  );
  assert.ok(directory);
  assert.equal(existsSync(directory), false);
  assert.equal(
    existsSync(resolve(repoRoot, "migrations/0001_review_fixture.sql")),
    true,
  );
});

test("maintenance cleans its private directory when the CLI fails", async () => {
  const runtime = createMaintenanceRuntime();
  runtime.readIdentity = async () => ({
    accountId: ACCOUNT,
    workerName: "mons-link-api",
  });
  runtime.resolveToken = async () => "fixture-token";
  let directory = "";
  runtime.spawn = (_command, _args, options) => {
    directory = options.cwd;
    return { status: 1 };
  };
  await assert.rejects(
    executeMaintenance(["queues", "list"], runtime),
    /failed with exit code 1/,
  );
  assert.ok(directory);
  assert.equal(existsSync(directory), false);
});
