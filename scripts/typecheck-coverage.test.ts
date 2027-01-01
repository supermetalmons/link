import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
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
  for (const directory of [
    "test",
    "cloud/tests",
    "cloud/shared/src",
    "cloud/runtime/src",
  ])
    mkdirSync(resolve(root, directory), { recursive: true });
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

test("portable workspace sources require explicit compiler coverage", (t) => {
  const f = fixture(t);
  const files = ["cloud/runtime/src/value.ts", "cloud/shared/src/value.ts"];
  for (const file of files)
    writeFileSync(resolve(f.root, file), "export const value = 1;\n");
  assert.deepEqual(inspectTypecheckCoverage(f.root).missingFiles, files);
  f.config.include.push(...files);
  f.writeConfig();
  assert.deepEqual(inspectTypecheckCoverage(f.root).missingFiles, []);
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
  for (const name of ["shared", "runtime", "tests"])
    assert.ok(
      compilers.includes(`tsc --noEmit -p cloud/${name}/tsconfig.json`),
    );
  assert.ok(commands.includes(manifest.scripts["typecheck:coverage:core"]));
  assert.deepEqual(
    commands.filter((command) => command.startsWith("knip ")),
    validationCommands(undefined, "check:unused"),
  );
});

test("aggregate and standalone checks prepare bindings once before dependent compilers", () => {
  const portable = validationCommands(undefined, "typecheck:runtime");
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
      bindings <
        commands.findIndex(
          (command) =>
            command.startsWith("tsc ") && !portable.includes(command),
        ),
      entry,
    );
  }
  assert.ok(
    validationCommands(undefined, "typecheck:coverage").includes(
      manifest.scripts["typecheck:coverage:core"],
    ),
  );
});

test("only explicit commands contribute compiler coverage", (t) => {
  const root = temporaryRoot(t);
  const scripts = {
    "check:all": "npm run build",
    prebuild: "tsc --noEmit",
    build: "node build.mjs",
  };
  const projects = () => {
    writeFileSync(resolve(root, "package.json"), JSON.stringify({ scripts }));
    return checkedProjects(root);
  };
  assert.deepEqual(projects(), []);
  scripts["check:all"] = "npm run prebuild && npm run build";
  assert.deepEqual(projects(), [resolve(root, "tsconfig.json")]);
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

test("admin start leaves stdout for address counts", (t) => {
  const root = temporaryRoot(t);
  const admin = resolve(root, "cloud/admin");
  mkdirSync(admin, { recursive: true });
  for (const file of ["package.json", "listAddresses.ts"])
    copyFileSync(
      resolve(import.meta.dirname, "../cloud/admin", file),
      resolve(admin, file),
    );
  writeFileSync(
    resolve(admin, "_d1.ts"),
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
  assert.equal(result.stdout, "ETH addresses exported: 0\n");
});
