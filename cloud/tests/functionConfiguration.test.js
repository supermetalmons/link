"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const { getRpcUrl } = require("@mons/runtime/eventPrizes/solana");

/** @param {string} source */
const runModuleLoadingCheck = (source) => {
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "-e", source],
    {
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
};

test("builds the Helius RPC URL from an injected secret value", () => {
  assert.equal(
    getRpcUrl(" key/+value "),
    "https://mainnet.helius-rpc.com/?api-key=key%2F%2Bvalue",
  );
  assert.throws(
    () => getRpcUrl(""),
    (error) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "failed-precondition",
  );
});

test("shared Solana loading excludes standard-specific SDKs", () => {
  const solanaPath = require.resolve("@mons/runtime/eventPrizes/solana");
  runModuleLoadingCheck(`
    const { loadSolanaDependencies } = require(${JSON.stringify(solanaPath)});
    loadSolanaDependencies();
    const loaded = Object.keys(require.cache).filter((modulePath) =>
      modulePath.includes("/node_modules/@metaplex-foundation/mpl-core/") ||
      modulePath.includes("/node_modules/@metaplex-foundation/mpl-bubblegum/")
    );
    if (loaded.length > 0) {
      throw new Error(loaded.join("\\n"));
    }
  `);
});

test("Core Solana loading excludes Bubblegum", () => {
  const solanaPath = require.resolve("@mons/runtime/eventPrizes/solana");
  runModuleLoadingCheck(`
    const { loadSolanaDependencies } = require(${JSON.stringify(solanaPath)});
    loadSolanaDependencies("core");
    const loaded = Object.keys(require.cache);
    const hasCore = loaded.some((modulePath) =>
      modulePath.includes("/node_modules/@metaplex-foundation/mpl-core/")
    );
    const hasBubblegum = loaded.some((modulePath) =>
      modulePath.includes("/node_modules/@metaplex-foundation/mpl-bubblegum/")
    );
    if (!hasCore || hasBubblegum) {
      throw new Error(JSON.stringify({ hasCore, hasBubblegum }));
    }
  `);
});

test("compressed Solana loading excludes Core", () => {
  const solanaPath = require.resolve("@mons/runtime/eventPrizes/solana");
  runModuleLoadingCheck(`
    const { loadSolanaDependencies } = require(${JSON.stringify(solanaPath)});
    loadSolanaDependencies("compressed");
    const loaded = Object.keys(require.cache);
    const hasCore = loaded.some((modulePath) =>
      modulePath.includes("/node_modules/@metaplex-foundation/mpl-core/")
    );
    const hasBubblegum = loaded.some((modulePath) =>
      modulePath.includes("/node_modules/@metaplex-foundation/mpl-bubblegum/")
    );
    if (hasCore || !hasBubblegum) {
      throw new Error(JSON.stringify({ hasCore, hasBubblegum }));
    }
  `);
});
