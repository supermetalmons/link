"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const withdrawalPath =
  require.resolve("@mons/runtime/eventPrizes/withdrawalOrchestrator");
const assignmentValidationPath =
  require.resolve("@mons/runtime/eventPrizes/assignmentValidation");

test("preserves the withdrawal orchestrator prize assignment validator export", () => {
  assert.equal(
    require(withdrawalPath).validatePrizeAssignment,
    require(assignmentValidationPath).validatePrizeAssignment,
  );
});

test("loads prize assignment validation without execution modules", () => {
  const executionPaths = [
    "assets.ts",
    "prizeSdk.cjs",
    "solana.ts",
    "submissionRecovery.ts",
    "submittedTransactions.ts",
    "withdrawalOrchestrator.ts",
  ].map((filename) => path.join(path.dirname(withdrawalPath), filename));
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "-e",
      `
        const { fileURLToPath } = require("node:url");
        const forbidden = new Set(${JSON.stringify(executionPaths)});
        require("node:module").registerHooks?.({
          load(url, context, next) {
            if (url.startsWith("file:") && forbidden.has(fileURLToPath(url))) throw new Error(url);
            return next(url, context);
          }
        });
        require(${JSON.stringify(assignmentValidationPath)});
        const loaded = Object.keys(require.cache).filter((modulePath) =>
          forbidden.has(modulePath) ||
          modulePath.includes("/node_modules/@metaplex-foundation/") ||
          modulePath.includes("/node_modules/@solana/web3.js/")
        );
        if (loaded.length > 0) throw new Error(loaded.join("\\n"));
      `,
    ],
    { encoding: "utf8" },
  );

  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("keeps withdrawal orchestration independent of eager Solana SDK loading", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "-e",
      `
        require(${JSON.stringify(withdrawalPath)});
        const loaded = Object.keys(require.cache).filter((modulePath) =>
          modulePath.includes("/node_modules/@metaplex-foundation/") ||
          modulePath.includes("/node_modules/@solana/web3.js/")
        );
        if (loaded.length > 0) throw new Error(loaded.join("\\n"));
      `,
    ],
    { encoding: "utf8" },
  );

  assert.equal(result.status, 0, result.stderr || result.stdout);
});
