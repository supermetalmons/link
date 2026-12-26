import assert from "node:assert/strict";
import { basename } from "node:path";
import {
  after,
  afterEach,
  suite,
  test,
  type TestFn,
  type TestOptions,
} from "node:test";
import { pathToFileURL } from "node:url";

const smokeOnly = process.env.MONS_BROWSER_SMOKE === "1";
const pending = new Set<string>();

if (smokeOnly) {
  delete process.env.MONS_IDENTITY_BUILD;
  delete process.env.MONS_LOADING_BUILD;
  delete process.env.MONS_LOADING_BENCHMARK;
  const file = process.argv[1];
  assert.ok(file);
  // A file-level suite runs its cleanup before the outer checks even when no cases are selected.
  suite(basename(file), async () => {
    await import(pathToFileURL(file).href);
  });
  let ran = 0;
  afterEach(({ name }) => {
    if (pending.delete(name)) ran++;
  });
  after(() => {
    assert.equal(
      pending.size,
      0,
      `Browser smoke tests did not run: ${[...pending].join(", ")}`,
    );
    assert.ok(ran, "No browser smoke tests ran in this suite");
  });
}

function smokeTest(
  name: string,
  options: (TestOptions & { smoke?: boolean }) | TestFn,
  run?: TestFn,
) {
  if (typeof options === "function") return;
  const { smoke, ...settings } = options;
  if (!smoke) return;
  assert.ok(
    run && !settings.skip && !settings.todo,
    `Disabled browser smoke test: ${name}`,
  );
  assert.ok(!pending.has(name), `Duplicate browser smoke test: ${name}`);
  pending.add(name);
  return test(name, settings, run);
}

// Node identifies reruns by the registration call site.
export const browserTest = smokeOnly ? smokeTest : test;
