import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { execute, parseArgs } from "./deploy-cloudflare.ts";
import {
  executeApiRelease,
  parseApiReleaseArgs,
} from "./deploy-cloudflare-api.ts";
import {
  createReleaseRuntime,
  readUploadedVersionId,
  validateReleaseArtifacts,
  type ReleaseRuntimeDependencies,
} from "./cloudflare/release.ts";
import {
  createBuildEnvironment,
  DeployError,
  type ProcessEnvironment,
} from "./cloudflare/runtime.ts";

const VERSION = "11111111-1111-4111-8111-111111111111";
const PREVIOUS_VERSION = "22222222-2222-4222-8222-222222222222";
const ACCOUNT = "a".repeat(32);
type Command = {
  command: string;
  args: string[];
  cwd: string;
  env: ProcessEnvironment;
};

function fixture(t: test.TestContext, target: "frontend" | "api" = "frontend") {
  const root = mkdtempSync(resolve(tmpdir(), "mons-release-test-"));
  const projectRoot =
    target === "api" ? resolve(root, "cloud/workers/api") : root;
  const workerName = target === "api" ? "mons-link-api" : "mons-link";
  const output = resolve(projectRoot, ".cloudflare/output/v1");
  mkdirSync(resolve(output, "workers/default/assets"), { recursive: true });
  writeFileSync(
    resolve(output, "config.json"),
    JSON.stringify({
      settings: { accountId: ACCOUNT },
      buildContext: { isPreview: false, mode: "production" },
    }),
  );
  writeFileSync(
    resolve(output, "workers/default/worker.config.json"),
    JSON.stringify({ name: workerName, compatibilityDate: "2026-08-05" }),
  );
  writeFileSync(
    resolve(output, "workers/default/assets/index.html"),
    "validated artifact",
  );
  for (const file of [
    ".env",
    ".env.local",
    ".env.production",
    ".env.production.local",
    ".dev.vars",
  ])
    writeFileSync(
      resolve(projectRoot, file),
      "CLOUDFLARE_API_TOKEN=developer-token\nVITE_APP_TITLE=developer-title\n",
    );
  const commands: Command[] = [],
    logs: string[] = [],
    stages: string[] = [];
  let tokenReads = 0;
  const runtime = createReleaseRuntime(target);
  const dependencies: ReleaseRuntimeDependencies = {
    ...runtime,
    repoRoot: root,
    projectRoot,
    nodeVersion: "26.14.0",
    now: () => 1_750_000_123_456,
    processEnv: {
      PATH: "/bin",
      CLOUDFLARE_API_TOKEN: "private-token",
      CLOUDFLARE_CI_OVERRIDE_WORKER_NAME: "unrelated",
      WRANGLER_OUTPUT_FILE_PATH: "/untrusted/output",
    },
    exists: () => true,
    readIdentity: async () => ({ accountId: ACCOUNT, workerName }),
    resolveToken: async () => {
      tokenReads++;
      return "private-token";
    },
    createStage() {
      const stage = runtime.createStage();
      stages.push(stage);
      return stage;
    },
    spawn(command, args, options) {
      commands.push({
        command,
        args: [...args],
        cwd: options.cwd,
        env: { ...options.env },
      });
      if (command === runtime.cfExecutable) {
        for (const file of [
          ".env",
          ".env.local",
          ".env.production",
          ".env.production.local",
          ".dev.vars",
          "cloudflare.config.ts",
        ])
          assert.equal(existsSync(resolve(options.cwd, file)), false, file);
        assert.equal(statSync(options.cwd).mode & 0o777, 0o700);
        const metadata = options.env.WRANGLER_OUTPUT_FILE_PATH;
        if (metadata) {
          assert.equal(statSync(metadata).mode & 0o777, 0o600);
          writeFileSync(
            metadata,
            JSON.stringify({
              type: "version-upload",
              version: 1,
              worker_name: workerName,
              version_id: VERSION,
            }),
          );
        }
      }
      return { status: 0 };
    },
    log: (message) => logs.push(message),
  };
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    for (const stage of stages) rmSync(stage, { recursive: true, force: true });
  });
  return {
    dependencies,
    root,
    output,
    commands,
    logs,
    stages,
    tokenReads: () => tokenReads,
    workerName,
  };
}

function exitCode(error: unknown): number | undefined {
  return error instanceof DeployError ? error.exitCode : undefined;
}

async function qualify(f: ReturnType<typeof fixture>): Promise<void> {
  await execute(["dry-run"], f.dependencies);
  f.commands.length = 0;
  f.logs.length = 0;
}

test("frontend options retain all modes, accept prebuilt reuse, and reject ambiguous promotion", () => {
  assert.deepEqual(parseArgs(["dry-run"]), { mode: "dry-run" });
  assert.deepEqual(
    parseArgs(["preview", "--prebuilt", "--token-file", "/secure/token"]),
    { mode: "preview", prebuilt: true, tokenFile: "/secure/token" },
  );
  assert.deepEqual(parseArgs(["production", "--version-id", VERSION]), {
    mode: "production",
    versionId: VERSION,
  });
  for (const args of [
    [],
    ["bad"],
    ["production", "--version-id", "latest"],
    ["production", "--version-id", VERSION, "--prebuilt"],
    ["preview", "--version-id", VERSION],
    ["preview", "--prebuilt", "--prebuilt"],
    ["preview", "--token-file"],
  ])
    assert.throws(
      () => parseArgs(args),
      (error: unknown) => exitCode(error) === 2,
    );
});

test("API promotion requires an explicit version and preparation accepts reuse", () => {
  assert.deepEqual(parseApiReleaseArgs(["upload", "--prebuilt"]), {
    operation: "upload",
    prebuilt: true,
  });
  assert.deepEqual(parseApiReleaseArgs(["promote", "--version-id", VERSION]), {
    operation: "promote",
    versionId: VERSION,
  });
  for (const args of [
    [],
    ["promote"],
    ["promote", "--prebuilt", "--version-id", VERSION],
    ["upload", "--version-id", VERSION],
    ["promote", "--version-id", "latest"],
    ["triggers", "--prebuilt", "--prebuilt"],
  ])
    assert.throws(
      () => parseApiReleaseArgs(args),
      (error: unknown) => exitCode(error) === 2,
    );
});

test("direct frontend help and invalid arguments preserve output and exit conventions", () => {
  for (const [argument, status] of [
    ["--help", 0],
    ["invalid-mode", 2],
  ] as const) {
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
        resolve(import.meta.dirname, "deploy-cloudflare.ts"),
        argument,
      ],
      { encoding: "utf8", shell: false },
    );
    assert.equal(result.status, status, result.stderr);
    if (status === 0) {
      assert.equal(result.stderr, "");
      assert.match(result.stdout, /npm run deploy -- dry-run/);
    } else {
      assert.equal(result.stdout, "");
      assert.match(
        result.stderr,
        /^\n\[deploy\] Expected one deployment mode:/,
      );
    }
  }
});

test("production build environment excludes credentials and disables local environment loading", () => {
  assert.deepEqual(
    createBuildEnvironment(
      {
        PATH: "/bin",
        VITE_AMBIENT: "secret",
        vite_lowercase: "secret",
        CLOUDFLARE_API_TOKEN: "secret",
        CF_API_KEY: "secret",
        WRANGLER_LOG: "debug",
        NODE_OPTIONS: "--import untrusted",
        NODE_PATH: "untrusted",
        DOTENV_KEY: "secret",
        DEBUG: "*",
        NODE_ENV: "development",
        MONS_RELEASE_BUILD: "0",
      },
      () => 1_750_000_123_456,
    ),
    {
      PATH: "/bin",
      NODE_ENV: "production",
      MONS_RELEASE_BUILD: "1",
      CF_SEND_TELEMETRY: "false",
      VITE_APPLE_CLIENT_ID: "",
      VITE_APP_TITLE: "",
      VITE_BUILD_DATETIME: "1750000123",
    },
  );
});

test("dry-run builds once then validates private staged artifacts without resolving credentials", async (t) => {
  const f = fixture(t);
  await execute(["dry-run"], f.dependencies);
  assert.equal(f.tokenReads(), 0);
  assert.deepEqual(
    f.commands.map(({ args }) => args),
    [
      ["run", "build"],
      [
        "workers",
        "versions",
        "create",
        "--prebuilt",
        "--worker",
        "mons-link",
        "--dry-run",
      ],
    ],
  );
  assert.equal(f.commands[0]!.cwd, f.root);
  assert.notEqual(f.commands[1]!.cwd, f.root);
  for (const command of f.commands)
    assert.equal(command.env.CLOUDFLARE_API_TOKEN, undefined);
  assert.equal(f.commands[0]!.env.MONS_RELEASE_BUILD, "1");
  assert.equal(f.commands[1]!.env.CLOUDFLARE_ACCOUNT_ID, ACCOUNT);
  assert.equal(
    f.commands[1]!.env.CLOUDFLARE_CI_OVERRIDE_WORKER_NAME,
    undefined,
  );
  assert.equal(f.commands[1]!.env.WRANGLER_OUTPUT_FILE_PATH, undefined);
  assert.ok(f.stages.every((stage) => !existsSync(stage)));
  assert.equal(f.logs.join("\n").includes("private-token"), false);
});

test("prebuilt upload reuses validated output and captures its exact version without promotion", async (t) => {
  const f = fixture(t);
  await qualify(f);
  await execute(["preview", "--prebuilt"], f.dependencies);
  assert.equal(f.commands.length, 1);
  assert.deepEqual(f.commands[0]!.args, [
    "workers",
    "versions",
    "create",
    "--prebuilt",
    "--worker",
    "mons-link",
  ]);
  assert.equal(f.commands[0]!.env.CLOUDFLARE_API_TOKEN, "private-token");
  assert.ok(f.logs.includes(`[deploy] Version: ${VERSION} (new)`));
  assert.ok(f.stages.every((stage) => !existsSync(stage)));
});

test("explicit token files only reach release commands and retain local read errors", async (t) => {
  const f = fixture(t);
  const path = resolve(f.root, "token");
  writeFileSync(path, " file-token \n");
  await execute(["preview", "--token-file", path], f.dependencies);
  assert.equal(f.tokenReads(), 0);
  assert.equal(f.commands[0]!.env.CLOUDFLARE_API_TOKEN, undefined);
  assert.equal(f.commands[1]!.env.CLOUDFLARE_API_TOKEN, undefined);
  assert.equal(f.commands[2]!.env.CLOUDFLARE_API_TOKEN, "file-token");
  await assert.rejects(
    execute(["preview", "--prebuilt", "--token-file", path], {
      ...f.dependencies,
      readFile: () => {
        throw new Error("permission denied");
      },
    }),
    /Unable to read --token-file: permission denied/,
  );
  assert.ok(f.stages.every((stage) => !existsSync(stage)));
});

test("production can promote an existing exact version without building or copying artifacts", async (t) => {
  const f = fixture(t);
  await execute(["production", "--version-id", PREVIOUS_VERSION], {
    ...f.dependencies,
    copyArtifacts: () => assert.fail("promotion must not read artifacts"),
  });
  assert.equal(f.commands.length, 1);
  assert.deepEqual(f.commands[0]!.args, [
    "workers",
    "deployments",
    "create",
    "--worker",
    "mons-link",
    "--strategy",
    "percentage",
    "--versions",
    JSON.stringify([{ version_id: PREVIOUS_VERSION, percentage: 100 }]),
  ]);
});

test("production uploads once and promotes only the confirmed uploaded version", async (t) => {
  const f = fixture(t);
  await execute(["production"], f.dependencies);
  assert.equal(f.commands.length, 4);
  assert.deepEqual(f.commands[0]!.args, ["run", "build"]);
  assert.equal(f.commands[1]!.args.at(-1), "--dry-run");
  assert.equal(f.commands[2]!.args[1], "versions");
  assert.equal(f.commands[3]!.args[1], "deployments");
  assert.equal(
    f.commands[3]!.args.at(-1),
    JSON.stringify([{ version_id: VERSION, percentage: 100 }]),
  );
  assert.equal(f.commands[3]!.env.WRANGLER_OUTPUT_FILE_PATH, undefined);
  assert.equal(f.commands[2]!.cwd, f.commands[3]!.cwd);
});

test("the API dry-run invokes the build counted by compiler coverage exactly once", async (t) => {
  const f = fixture(t, "api");
  await executeApiRelease(["dry-run"], f.dependencies);
  assert.equal(f.commands.length, 2);
  assert.equal(f.commands[0]!.cwd, f.root);
  assert.deepEqual(f.commands[0]!.args, ["run", "build:api"]);
  assert.equal(f.commands[1]!.args.at(-1), "--dry-run");
});

test("API builds in its workspace artifact scope and keeps triggers separate", async (t) => {
  const f = fixture(t, "api");
  await executeApiRelease(["upload"], f.dependencies);
  assert.deepEqual(
    f.commands.map(({ args }) => args),
    [
      ["run", "build:api"],
      [
        "workers",
        "versions",
        "create",
        "--prebuilt",
        "--worker",
        "mons-link-api",
        "--dry-run",
      ],
      [
        "workers",
        "versions",
        "create",
        "--prebuilt",
        "--worker",
        "mons-link-api",
      ],
    ],
  );
  f.commands.length = 0;
  await executeApiRelease(["triggers", "--prebuilt"], f.dependencies);
  assert.deepEqual(
    f.commands.map(({ args }) => args),
    [
      [
        "workers",
        "triggers",
        "deploy",
        "--prebuilt",
        "--worker",
        "mons-link-api",
      ],
    ],
  );
});

test("staged artifacts reject account, Worker, and preview mismatches before authentication", async (t) => {
  for (const mismatch of ["account", "worker", "preview"] as const) {
    const f = fixture(t);
    if (mismatch === "worker")
      writeFileSync(
        resolve(f.output, "workers/default/worker.config.json"),
        JSON.stringify({ name: "unrelated", compatibilityDate: "2026-08-05" }),
      );
    else
      writeFileSync(
        resolve(f.output, "config.json"),
        JSON.stringify({
          settings: {
            accountId: mismatch === "account" ? "b".repeat(32) : ACCOUNT,
          },
          buildContext: {
            isPreview: mismatch === "preview",
            mode: "production",
          },
        }),
      );
    await assert.rejects(
      execute(["preview", "--prebuilt"], f.dependencies),
      /does not match/,
    );
    assert.equal(f.tokenReads(), 0);
    assert.equal(f.commands.length, 0);
    assert.ok(f.stages.every((stage) => !existsSync(stage)));
  }
});

test("metadata must identify the expected Worker, supported record version, and valid UUID", () => {
  const valid = {
    type: "version-upload",
    version: 1,
    worker_name: "mons-link",
    version_id: VERSION,
  };
  const lines = [
    "not json",
    JSON.stringify({ ...valid, version_id: PREVIOUS_VERSION }),
    JSON.stringify(valid),
    JSON.stringify({ type: "message" }),
  ].join("\n");
  assert.equal(
    readUploadedVersionId("ignored", "mons-link", () => lines),
    VERSION,
  );
  for (const record of [
    { ...valid, worker_name: "other" },
    { ...valid, version_id: "latest" },
    { ...valid, version: 2 },
    { ...valid, worker_name_overridden: true },
    { type: "version-upload" },
  ])
    assert.throws(
      () =>
        readUploadedVersionId(
          "ignored",
          "mons-link",
          () => `${JSON.stringify(valid)}\n${JSON.stringify(record)}`,
        ),
      /did not report a valid uploaded version/,
    );
  assert.throws(
    () =>
      readUploadedVersionId("ignored", "mons-link", () => {
        throw new Error("unreadable");
      }),
    /Unable to read the uploaded version metadata: unreadable/,
  );
});

test("invalid upload metadata and failed commands never promote and always remove staging", async (t) => {
  const f = fixture(t);
  await qualify(f);
  await assert.rejects(
    execute(["production", "--prebuilt"], {
      ...f.dependencies,
      readFile: () => "{}",
    }),
    /did not report a valid uploaded version/,
  );
  assert.equal(f.commands.length, 1);
  for (const result of [
    { status: 17 },
    { status: null, error: new Error("spawn detail") },
  ]) {
    await assert.rejects(
      execute(["preview", "--prebuilt"], {
        ...f.dependencies,
        spawn: () => result,
      }),
      (error: unknown) =>
        result.status === 17
          ? exitCode(error) === 17
          : /could not start: spawn detail/.test(String(error)),
    );
  }
  await assert.rejects(
    execute(["preview", "--prebuilt"], {
      ...f.dependencies,
      resolveToken: async () => {
        throw new Error("login unavailable");
      },
    }),
    /login unavailable/,
  );
  assert.ok(f.stages.every((stage) => !existsSync(stage)));
});

test("supported Node versions and pinned binary are checked before preparation", async (t) => {
  const f = fixture(t);
  for (const nodeVersion of [
    "22.23.0",
    "24.21.0",
    "25.0.0",
    "26.11.0",
    "27.0.0",
    "invalid",
  ])
    await assert.rejects(
      execute(["dry-run"], { ...f.dependencies, nodeVersion }),
      /Node \^24\.22\.0 \|\| \^26\.12\.0 is required/,
    );
  await assert.rejects(
    execute(["dry-run"], { ...f.dependencies, exists: () => false }),
    /Pinned Cloudflare CLI binary not found/,
  );
  assert.equal(f.commands.length, 0);
});

test("Build Output is portable after copying outside its source directory", async (t) => {
  const f = fixture(t);
  const stage = f.dependencies.createStage();
  f.dependencies.copyArtifacts(f.root, stage);
  rmSync(f.output, { recursive: true });
  await validateReleaseArtifacts(stage, {
    accountId: ACCOUNT,
    workerName: "mons-link",
  });
  assert.equal(
    readFileSync(
      resolve(stage, ".cloudflare/output/v1/workers/default/assets/index.html"),
      "utf8",
    ),
    "validated artifact",
  );
});

test("prebuilt upload requires a receipt from an isolated successful preparation", async (t) => {
  const f = fixture(t);
  await assert.rejects(
    execute(["preview", "--prebuilt"], f.dependencies),
    /no matching isolated release preparation/,
  );
  assert.equal(f.tokenReads(), 0);
  assert.equal(f.commands.length, 0);
  await qualify(f);
  const receiptPath = resolve(f.root, ".cloudflare/release.json");
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  assert.equal(statSync(receiptPath).mode & 0o777, 0o600);
  assert.equal(receipt.accountId, ACCOUNT);
  assert.equal(receipt.workerName, "mons-link");
  assert.match(receipt.artifactSha256, /^[a-f0-9]{64}$/);
  await execute(["preview", "--prebuilt"], f.dependencies);
  assert.equal(f.commands.length, 1);
  assert.equal(f.commands[0]!.args.includes("--dry-run"), false);
});

test("preparation receipts reject changed artifact contents, names, and target identity", async (t) => {
  for (const change of ["contents", "new-file", "receipt"] as const) {
    const f = fixture(t);
    await qualify(f);
    if (change === "contents")
      writeFileSync(
        resolve(f.output, "workers/default/assets/index.html"),
        "developer environment output",
      );
    else if (change === "new-file")
      writeFileSync(
        resolve(f.output, "workers/default/assets/local.txt"),
        "unexpected output",
      );
    else {
      const path = resolve(f.root, ".cloudflare/release.json");
      const receipt = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(path, JSON.stringify({ ...receipt, workerName: "other" }));
    }
    await assert.rejects(
      execute(["preview", "--prebuilt"], f.dependencies),
      /no matching isolated release preparation/,
    );
    assert.equal(f.tokenReads(), 0);
    assert.equal(f.commands.length, 0);
    assert.ok(f.stages.every((stage) => !existsSync(stage)));
  }
});

test("failed candidate validation does not qualify artifacts or resolve authentication", async (t) => {
  const f = fixture(t);
  const spawn = f.dependencies.spawn;
  await assert.rejects(
    execute(["preview"], {
      ...f.dependencies,
      spawn(command, args, options) {
        if (command === f.dependencies.cfExecutable) return { status: 17 };
        return spawn(command, args, options);
      },
    }),
    (error: unknown) => exitCode(error) === 17,
  );
  assert.equal(existsSync(resolve(f.root, ".cloudflare/release.json")), false);
  assert.equal(f.tokenReads(), 0);
  assert.ok(f.stages.every((stage) => !existsSync(stage)));
});
