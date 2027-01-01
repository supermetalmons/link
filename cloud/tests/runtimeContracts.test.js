"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

/** @param {unknown} value @returns {Record<string, unknown>} */
function object(value) {
  assert.ok(
    value !== null && typeof value === "object" && !Array.isArray(value),
  );
  return /** @type {Record<string, unknown>} */ (value);
}
/** @param {string} source */
function jsonObject(source) {
  return object(/** @type {unknown} */ (JSON.parse(source)));
}

const runtimeDirectory = path.resolve(__dirname, "../runtime");
const sharedDirectory = path.resolve(__dirname, "../shared");
const expectedSharedExports = Object.fromEntries(
  [
    "api-errors",
    "appearance",
    "data-contract",
    "api-contracts",
    "auth",
    "event-prizes",
    "events",
    "game-bootstrap",
    "game-sessions",
    "game-socket",
    "game-variants",
    "ids",
    "invite-metadata",
    "invite-records",
    "invite-wagers",
    "match-protocol",
    "match-presentation",
    "match-replay",
    "match-sync",
    "mining",
    "navigation",
    "nfts",
    "profile-game-projections",
    "profiles",
    "ratings",
    "reactions",
    "rematches",
    "round-sync",
    "session-auth",
    "session-bootstrap",
    "solana",
    "timers",
    "usernames",
    "wagers",
    "x-redirect",
  ].map((name) => ["./" + name, "./src/" + name + ".ts"]),
);

test("preserves the @mons/shared public subpaths", () => {
  const manifest = jsonObject(
    fs.readFileSync(path.join(sharedDirectory, "package.json"), "utf8"),
  );
  assert.deepEqual(manifest.exports, expectedSharedExports);
});

test("keeps standard-specific Solana SDKs out of portable module loading", () => {
  const script = `
    require(${JSON.stringify(require.resolve("@mons/runtime/eventPrizes/solana"))});
    const forbidden = [
      "/node_modules/@metaplex-foundation/mpl-core/",
      "/node_modules/@metaplex-foundation/mpl-bubblegum/",
    ];
    const loaded = Object.keys(require.cache).filter((modulePath) =>
      forbidden.some((fragment) => modulePath.includes(fragment))
    );
    if (loaded.length > 0) {
      throw new Error(loaded.join("\\n"));
    }
  `;
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "-e", script],
    {
      encoding: "utf8",
    },
  );

  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("preserves every portable runtime and shared value export", () => {
  const expected = jsonObject(
    fs.readFileSync(
      path.join(__dirname, "fixtures/runtime-value-exports.json"),
      "utf8",
    ),
  );
  /** @type {Record<string, string[]>} */
  const actual = {};
  for (const { root, prefix } of [
    { root: runtimeDirectory, prefix: "" },
    { root: sharedDirectory, prefix: "shared/" },
  ]) {
    const source = path.join(root, "src");
    for (const file of fs.readdirSync(source, {
      recursive: true,
      encoding: "utf8",
    })) {
      if (!/\.(ts|cjs)$/.test(file)) continue;
      const name = prefix + file.split(path.sep).join("/");
      actual[name] = Object.keys(require(path.join(source, file))).sort();
    }
  }
  assert.deepEqual(actual, expected);
});

test("preserves event command identities, replacement order, and serialized plans", () => {
  const fixture = jsonObject(
    fs.readFileSync(
      path.join(__dirname, "fixtures/runtime-wire-compatibility.json"),
      "utf8",
    ),
  );
  const {
    eventCommandIdentity,
    eventField,
    getEventField,
    mergeEventPlans,
  } = require("@mons/runtime/eventCommands");
  const eventPlan = fixture.eventPlan;
  assert.ok(Array.isArray(eventPlan));
  assert.deepEqual(
    eventPlan.map((/** @type {unknown} */ command) =>
      Reflect.apply(eventCommandIdentity, undefined, [command]),
    ),
    fixture.eventCommandIdentities,
  );
  const replacement = eventField("event-é", "status", "ended");
  assert.deepEqual(replacement, fixture.replacement);
  const merged = /** @type {unknown} */ (
    Reflect.apply(mergeEventPlans, undefined, [eventPlan, [replacement]])
  );
  assert.equal(JSON.stringify(merged), fixture.mergedPlanJson);
  assert.equal(
    Reflect.apply(getEventField, undefined, [merged, "event-é", "status"]),
    "ended",
  );
  assert.equal(
    Reflect.apply(getEventField, undefined, [merged, "missing", "status"]),
    undefined,
  );
});

test("preserves Telegram business hashes while versioning fresh task identities", () => {
  const fixture = jsonObject(
    fs.readFileSync(
      path.join(__dirname, "fixtures/runtime-wire-compatibility.json"),
      "utf8",
    ),
  );
  const {
    buildTelegramDeliveryTaskId,
    normalizeTaskPayload,
  } = require("@mons/runtime/telegram/taskIdentity");
  assert.ok(Array.isArray(fixture.telegramTasks));
  const tasks = fixture.telegramTasks.map((/** @type {unknown} */ value) => {
    const row = object(value);
    const payload = normalizeTaskPayload(row.payload);
    assert.deepEqual(payload, row.payload);
    return { payload, taskId: row.taskId };
  });
  for (const { payload, taskId } of tasks) {
    assert.equal(buildTelegramDeliveryTaskId(payload), taskId);
    assert.deepEqual(normalizeTaskPayload(payload), payload);
  }
  assert.ok(tasks[0]);
  const { payload } = tasks[0];
  assert.throws(
    () => normalizeTaskPayload({ ...payload, taskKind: "rate-limit-proof" }),
    { message: "complete rate-limit proof is required" },
  );
});

test("shared sources run as an isolated package without external dependencies", () => {
  const directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "mons-shared-consumer-")),
  );
  try {
    fs.copyFileSync(
      path.join(sharedDirectory, "package.json"),
      path.join(directory, "package.json"),
    );
    fs.cpSync(path.join(sharedDirectory, "src"), path.join(directory, "src"), {
      recursive: true,
    });
    const consumer = path.join(directory, "consumer.cjs");
    fs.writeFileSync(
      consumer,
      String.raw`
const assert = require("node:assert/strict");
const path = require("node:path");
const expected = ${JSON.stringify(expectedSharedExports)};
for (const [subpath, target] of Object.entries(expected)) {
  const name = "@mons/shared/" + subpath.slice(2);
  assert.equal(require.resolve(name), path.resolve(__dirname, target));
  assert.equal(typeof require(name), "object", name);
}
const ids = require("@mons/shared/ids");
assert.equal(ids.buildAutoInviteId(() => 0), "auto_aaaaaaaaaaa");
assert.equal(ids.isSafeRecordKey("valid_key"), true);
assert.equal(ids.isSafeRecordKey("bad/key"), false);
const events = require("@mons/shared/events");
assert.equal(events.getEventBracketSize(5), 8);
assert.equal(events.buildEventMatchKey(2, 3), "2_3");
assert.equal(require("@mons/shared/usernames").buildUsernameLookupKey(" Player "), "player");
assert.deepEqual(require("@mons/shared/match-protocol").buildFreshMatchRecord({
  color: "white", emojiId: 7, aura: "none", seed: { gameVariant: "Classic", fen: "seed" },
}), {
  schemaVersion: 1, version: 2, color: "white", emojiId: 7, aura: "none", gameVariant: "Classic", fen: "seed",
  status: "active", flatMovesString: "", timer: { state: "idle" },
});
`,
    );
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--permission",
        `--allow-fs-read=${directory}`,
        consumer,
      ],
      {
        cwd: directory,
        env: { ...process.env, NODE_PATH: "", NODE_OPTIONS: "" },
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
