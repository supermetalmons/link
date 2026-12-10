import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import {
  d1CoordinatesFromConfiguration,
  loadOperatorConfiguration,
  resolveD1Coordinates,
} from "./operator/configuration.ts";
import { createCloudflareRunner } from "./operator/runtime.ts";
import { parseConfig } from "../cloud/admin/_d1.ts";

const accountId = "a".repeat(32);
const databaseId = "11111111-1111-4111-8111-111111111111";
function fixture(t: test.TestContext, env: Record<string, unknown>) {
  const directory = mkdtempSync(resolve(tmpdir(), "d1-coordinates-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = resolve(directory, "cloudflare.config.mts");
  writeFileSync(
    path,
    `export default ${JSON.stringify({
      accountId,
      worker: {
        name: "fixture-worker",
        compatibilityDate: "2026-08-09",
        env,
      },
    })};\n`,
    { mode: 0o600 },
  );
  return path;
}

const profile = {
  type: "d1",
  id: databaseId,
  name: "mons-link-profiles-enam",
};

test("logical names and stable bindings resolve through typed configuration", async (t) => {
  const path = fixture(t, { PROFILE_DB: profile });
  assert.equal(
    (await resolveD1Coordinates("mons-link-profiles", path)).databaseId,
    databaseId,
  );
  assert.equal(
    (await resolveD1Coordinates("PROFILE_DB", path)).databaseName,
    "mons-link-profiles-enam",
  );
  assert.deepEqual(await parseConfig(path), { accountId, databaseId });
  let requested = "";
  const run = createCloudflareRunner({
    apiToken: "fixture-token",
    configPath: path,
    fetcher: async (input) => {
      requested = String(input);
      return Response.json({
        success: true,
        result: [{ success: true, results: [{ ok: 1 }] }],
      });
    },
  });
  assert.deepEqual(await run("SELECT 1 AS ok", "mons-link-profiles"), [
    { ok: 1 },
  ]);
  assert.match(requested, new RegExp(`/d1/database/${databaseId}/query$`));
});

test("operator and admin reject missing and non-D1 bindings", async (t) => {
  for (const env of [
    {},
    { PROFILE_DB: { type: "plain_text", value: "invalid" } },
  ]) {
    const path = fixture(t, env);
    await assert.rejects(
      resolveD1Coordinates("PROFILE_DB", path),
      /configuration|coordinates/,
    );
    await assert.rejects(parseConfig(path), /coordinates/);
  }
  const path = fixture(t, { PROFILE_DB: profile });
  await assert.rejects(resolveD1Coordinates("unowned-db", path), /unknown/);
  const duplicate = {
    binding: "PROFILE_DB",
    database_id: databaseId,
    database_name: profile.name,
  };
  assert.throws(
    () =>
      d1CoordinatesFromConfiguration("PROFILE_DB", {
        account_id: accountId,
        d1_databases: [duplicate, duplicate],
      }),
    /ambiguous/,
  );
});

test("configuration loading tracks imported source files and reevaluates changed values", async (t) => {
  const path = fixture(t, {});
  const dataPath = resolve(path, "../bindings.mts");
  writeFileSync(dataPath, `export default ${JSON.stringify(profile)};\n`);
  writeFileSync(
    path,
    `import profile from "./bindings.mts"; export default { accountId: "${accountId}", worker: { name: "fixture-worker", compatibilityDate: "2026-08-09", env: { PROFILE_DB: profile } } };\n`,
  );
  const first = await loadOperatorConfiguration(path);
  assert.ok(
    first.dependencies.some((file) => file.path === realpathSync(dataPath)),
  );
  writeFileSync(
    dataPath,
    `export default ${JSON.stringify({ ...profile, name: "changed-database" })};\n`,
  );
  const second = await loadOperatorConfiguration(path);
  assert.notDeepEqual(second.dependencies, first.dependencies);
  assert.equal(
    (await resolveD1Coordinates("PROFILE_DB", path)).databaseName,
    "changed-database",
  );
});
