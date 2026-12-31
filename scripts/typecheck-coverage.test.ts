import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import manifest from "../package.json" with { type: "json" };
import {
  checkedProjects,
  inspectTypecheckCoverage,
  validationCommands,
} from "./typecheck-coverage.ts";

function temporaryRoot(t: test.TestContext) {
  const root = mkdtempSync(resolve(tmpdir(), "strict-coverage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function fixture(t: test.TestContext) {
  const root = temporaryRoot(t);
  mkdirSync(resolve(root, "test"));
  mkdirSync(resolve(root, "cloud/tests"), { recursive: true });
  const config = {
    compilerOptions: {
      target: "ES2024",
      module: "ESNext",
      moduleResolution: "Bundler",
      noEmit: true,
      noCheck: false,
      types: [],
      strict: true,
      allowJs: true,
      checkJs: true,
      noUncheckedIndexedAccess: true,
      exactOptionalPropertyTypes: true,
    },
    include: [
      "test/**/*",
      "cloud/tests/**/*.js",
      "vite.config.mts",
      "eslint.config.mjs",
    ],
  };
  const writeConfig = () =>
    writeFileSync(resolve(root, "tsconfig.json"), JSON.stringify(config));
  writeFileSync(
    resolve(root, "package.json"),
    JSON.stringify({
      scripts: {
        "check:all": "npm run check",
        check: "npm run types",
        types: "tsc --noEmit",
      },
    }),
  );
  for (const file of [
    "test/example.test.mjs",
    "cloud/tests/example.test.js",
    "vite.config.mts",
    "eslint.config.mjs",
  ])
    writeFileSync(resolve(root, file), "export const value = 1;\n");
  writeConfig();
  return { root, config, writeConfig };
}

test("full gate reaches strict compiler programs covering tests and configuration", (t) => {
  const f = fixture(t);
  assert.deepEqual(checkedProjects(f.root), [resolve(f.root, "tsconfig.json")]);
  const result = inspectTypecheckCoverage(f.root);
  assert.equal(result.requiredFiles.length, 4);
  assert.deepEqual(result.missingFiles, []);
  assert.deepEqual(result.unsafe, []);
});

test("coverage rejects disabled npm hooks from flags and environment", (t) => {
  const root = temporaryRoot(t);
  const entry = "scripts/typecheck-coverage.ts";
  const runner =
    "node --experimental-strip-types --disable-warning=MODULE_TYPELESS_PACKAGE_JSON";
  assert.equal(
    manifest.scripts["typecheck:coverage:core"],
    `${runner} ${entry}`,
  );
  const coverage = resolve(import.meta.dirname, "..", entry);
  writeFileSync(
    resolve(root, "package.json"),
    JSON.stringify({ scripts: { "typecheck:coverage": runner } }),
  );
  const environment = { ...process.env };
  delete environment.npm_config_ignore_scripts;
  delete environment.NPM_CONFIG_IGNORE_SCRIPTS;
  delete environment["npm_config_ignore-scripts"];
  delete environment["NPM_CONFIG_IGNORE-SCRIPTS"];
  const cases: { args: string[]; env: NodeJS.ProcessEnv }[] = [
    { args: ["--ignore-scripts"], env: {} },
    ...["true", "1", "TRUE", "False"].map((value) => ({
      args: [],
      env: { npm_config_ignore_scripts: value },
    })),
    { args: [], env: { NPM_CONFIG_IGNORE_SCRIPTS: "true" } },
    { args: [], env: { "npm_config_ignore-scripts": "true" } },
  ];
  for (const { args, env } of cases) {
    const result = spawnSync(
      "npm",
      [...args, "run", "typecheck:coverage", "--", coverage],
      {
        cwd: root,
        env: { ...environment, ...env },
        encoding: "utf8",
      },
    );
    assert.ifError(result.error);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /requires npm lifecycle hooks/);
    assert.doesNotMatch(result.stdout, /Strict semantic coverage:/);
  }
});

test("only a fresh API dry-run contributes its isolated build to compiler coverage", (t) => {
  const root = temporaryRoot(t);
  const scripts = {
    "check:all": "npm run dry-run:api",
    "dry-run:api": manifest.scripts["dry-run:api"],
    "build:api": manifest.scripts["build:api"],
    "check:runtime": "tsc --noEmit -p cloud/tests/tsconfig.json",
    build: "tsc --noEmit -p frontend.json",
  };
  const projects = () => {
    writeFileSync(resolve(root, "package.json"), JSON.stringify({ scripts }));
    return checkedProjects(root);
  };
  assert.deepEqual(projects(), [resolve(root, "cloud/tests/tsconfig.json")]);
  scripts["dry-run:api"] += " --prebuilt";
  assert.deepEqual(projects(), []);
  scripts["dry-run:api"] = "node other.ts";
  assert.deepEqual(projects(), []);
});

test("full validation reaches both Knip passes and checks each compiler project once", () => {
  const commands = validationCommands();
  const compilers = commands.filter((command) => command.startsWith("tsc "));
  assert.equal(compilers.length, checkedProjects().length);
  assert.ok(compilers.includes("tsc --noEmit -p cloud/tests/tsconfig.json"));
  assert.ok(commands.includes(manifest.scripts["typecheck:coverage:core"]));
  assert.deepEqual(
    commands.filter((command) => command.startsWith("knip ")),
    validationCommands(undefined, "check:unused:core"),
  );
});

test("aggregate and standalone checks generate the runtime once before consuming it", () => {
  const generation = manifest.scripts["generate:runtime"];
  for (const entry of [
    "check:all",
    "build",
    "build:api",
    "check",
    "check:api",
    "check:runtime",
    "check:tooling",
    "check:unused",
    "typecheck:api",
    "typecheck:client-tests",
    "typecheck:runtime-tests",
    "typecheck:coverage",
    "typecheck:tooling",
    "test:api",
    "test:client",
    "test:nft-client",
    "test:runtime",
    "test:tooling",
  ]) {
    const commands = validationCommands(undefined, entry);
    const generated = commands.indexOf(generation);
    assert.notEqual(generated, -1, entry);
    assert.equal(generated, commands.lastIndexOf(generation), entry);
    const firstConsumer = commands.findIndex(
      (command) =>
        command.startsWith("tsc ") ||
        command.startsWith("knip ") ||
        command.includes(" --test ") ||
        command === "npm test --workspace @mons/runtime",
    );
    assert.ok(generated < firstConsumer, entry);
  }
});

test("aggregate and standalone checks prepare bindings once before dependent compilers", () => {
  for (const entry of [
    "check:all",
    "check",
    "build",
    "check:api",
    "typecheck:api",
    "typecheck:client-tests",
    "typecheck:runtime-tests",
    "typecheck:coverage",
  ]) {
    const commands = validationCommands(undefined, entry);
    const bindings = commands.indexOf("cf workers types");
    assert.notEqual(bindings, -1, entry);
    assert.equal(bindings, commands.lastIndexOf("cf workers types"), entry);
    assert.ok(
      bindings < commands.findIndex((command) => command.startsWith("tsc ")),
      entry,
    );
  }
  assert.ok(
    validationCommands(undefined, "typecheck:coverage").includes(
      manifest.scripts["typecheck:coverage:core"],
    ),
  );
});

test("npm lifecycle hooks contribute compiler coverage through nested commands", (t) => {
  const f = fixture(t);
  const scripts = {
    "check:all": "npm run dry-run",
    "predry-run": "npm run check:runtime",
    "dry-run": "node upload.mjs",
    "check:runtime": "tsc --noEmit",
    "postdry-run": "tsc --noEmit -p post.json",
    "prepredry-run": "tsc --noEmit -p unreachable-pre.json",
    "postpredry-run": "tsc --noEmit -p unreachable-post.json",
    preunused: "tsc --noEmit -p unused.json",
    unused: "node unused.mjs",
  };
  const writeScripts = () =>
    writeFileSync(resolve(f.root, "package.json"), JSON.stringify({ scripts }));
  writeFileSync(resolve(f.root, "post.json"), JSON.stringify(f.config));
  writeScripts();
  assert.deepEqual(checkedProjects(f.root), [
    resolve(f.root, "post.json"),
    resolve(f.root, "tsconfig.json"),
  ]);
  assert.deepEqual(inspectTypecheckCoverage(f.root).missingFiles, []);

  scripts["predry-run"] = "node prepare.mjs";
  scripts["postdry-run"] = "node finish.mjs";
  writeScripts();
  assert.deepEqual(checkedProjects(f.root), []);
  assert.equal(inspectTypecheckCoverage(f.root).missingFiles.length, 4);
});

test("an explicitly requested hook runs its own lifecycle even after an automatic invocation", (t) => {
  const f = fixture(t);
  writeFileSync(
    resolve(f.root, "package.json"),
    JSON.stringify({
      scripts: {
        "check:all": "npm run build && npm run prebuild",
        prebuild: "node prepare.mjs",
        build: "node build.mjs",
        preprebuild: "tsc --noEmit",
      },
    }),
  );
  assert.deepEqual(checkedProjects(f.root), [resolve(f.root, "tsconfig.json")]);
});

test("unlisted files and JavaScript without semantic checks remain uncovered", (t) => {
  const f = fixture(t);
  f.config.include = ["test/**/*", "vite.config.mts"];
  f.writeConfig();
  assert.deepEqual(inspectTypecheckCoverage(f.root).missingFiles, [
    "cloud/tests/example.test.js",
    "eslint.config.mjs",
  ]);
  f.config.include = [
    "test/**/*",
    "cloud/tests/**/*.js",
    "vite.config.mts",
    "eslint.config.mjs",
  ];
  f.config.compilerOptions.checkJs = false;
  f.writeConfig();
  assert.deepEqual(inspectTypecheckCoverage(f.root).missingFiles, [
    "cloud/tests/example.test.js",
    "eslint.config.mjs",
    "test/example.test.mjs",
  ]);
});

test("weakening strict or indexed/optional checks cannot satisfy coverage", (t) => {
  const f = fixture(t);
  f.config.compilerOptions.noUncheckedIndexedAccess = false;
  f.writeConfig();
  assert.equal(inspectTypecheckCoverage(f.root).missingFiles.length, 4);
  f.config.compilerOptions.noUncheckedIndexedAccess = true;
  f.config.compilerOptions.exactOptionalPropertyTypes = false;
  f.writeConfig();
  assert.equal(inspectTypecheckCoverage(f.root).missingFiles.length, 4);
  f.config.compilerOptions.exactOptionalPropertyTypes = true;
  f.config.compilerOptions.noCheck = true;
  f.writeConfig();
  assert.equal(inspectTypecheckCoverage(f.root).missingFiles.length, 4);
});

test("actual suppression directives and explicit any are rejected, quoted compiler fixtures are allowed", (t) => {
  const f = fixture(t),
    path = resolve(f.root, "test/example.test.mjs");
  writeFileSync(
    path,
    "// @ts-nocheck\n/** @type {any} */\nexport const value = 1;\n",
  );
  assert.deepEqual(inspectTypecheckCoverage(f.root).unsafe, [
    {
      file: "test/example.test.mjs",
      issues: ["typecheck-suppression", "explicit-any"],
    },
  ]);
  writeFileSync(
    path,
    'export const quoted = "// @ts-ignore\\ninvalid fixture";\nexport const templated = `// @ts-expect-error\\n${1}`;\n',
  );
  assert.deepEqual(inspectTypecheckCoverage(f.root).unsafe, []);
});

test("authored declarations receive semantic diagnostics even when dependency checking is skipped", (t) => {
  const f = fixture(t);
  mkdirSync(resolve(f.root, "types"));
  writeFileSync(
    resolve(f.root, "types/config.d.ts"),
    "export type Config = MissingType;\n",
  );
  f.config.include.push("types/**/*.ts");
  f.writeConfig();
  const result = inspectTypecheckCoverage(f.root);
  assert.deepEqual(result.missingFiles, []);
  assert.ok(
    result.declarationErrors.some(
      (error) => error.file === "types/config.d.ts" && error.code === 2304,
    ),
  );
});

test("runtime-dependent operator and smoke commands prepare the Node packages", () => {
  for (const command of [
    "manage:event-prize-withdrawals",
    "manage:invite-source",
    "recover:telegram",
    "smoke:api",
    "smoke:reactions",
    "smoke:wagers",
    "smoke:invite-lifecycle",
    "smoke:invite-metadata",
  ]) {
    assert.equal(
      validationCommands(undefined, command)[0],
      manifest.scripts["generate:runtime"],
      command,
    );
  }
});

test("the admin prestart build leaves stdout for address counts", (t) => {
  const root = temporaryRoot(t);
  const repository = resolve(import.meta.dirname, "..");
  for (const dir of [
    "scripts",
    "cloud/admin",
    "cloud/shared/src",
    "cloud/runtime/src",
  ])
    mkdirSync(resolve(root, dir), { recursive: true });
  for (const file of [
    "package.json",
    "scripts/runtime-generation.ts",
    "cloud/tsconfig.portable.json",
    "cloud/admin/package.json",
    "cloud/admin/listAddresses.ts",
    "cloud/shared/tsconfig.json",
    "cloud/runtime/tsconfig.json",
  ])
    copyFileSync(resolve(repository, file), resolve(root, file));
  symlinkSync(
    resolve(repository, "node_modules"),
    resolve(root, "node_modules"),
    "dir",
  );
  for (const workspace of ["shared", "runtime"])
    writeFileSync(
      resolve(root, `cloud/${workspace}/src/value.ts`),
      "export const value = 1;",
    );
  writeFileSync(
    resolve(root, "cloud/admin/_d1.ts"),
    "export const createProfileD1Reader = () => ({ listAddresses: async () => [] });",
  );
  const result = spawnSync(
    "npm",
    [
      "--silent",
      "--prefix",
      "cloud/admin",
      "start",
      "--",
      "--out-eth",
      "empty.txt",
    ],
    {
      cwd: root,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: root, npm_config_offline: "true" },
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stderr,
    /Runtime: 2 checked sources, 4 generated artifacts/,
  );
  assert.equal(result.stdout, "ETH addresses exported: 0\n");
});
