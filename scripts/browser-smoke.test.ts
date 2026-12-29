import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const root = new URL("../", import.meta.url);
const helper = new URL("test/support/browserTest.ts", root).href;

function runNode(options: string, ...args: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: options };
  delete env.NODE_TEST_CONTEXT;
  delete env.MONS_BROWSER_SMOKE;
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
      ...args,
    ],
    { cwd: root, encoding: "utf8", env },
  );
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout + result.stderr };
}

test("the local multiplayer check rejects filters that skip the scenario", () => {
  for (const filter of [
    "--test-name-pattern=nonexistent",
    '--test-"name-pattern"=nonexistent',
  ]) {
    const result = runNode(filter, "scripts/check-multiplayer.ts");
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /Remove --test-name-pattern and retry/);
  }
});

test("the local multiplayer check fails if a preload hides a test filter", () => {
  const result = runNode(
    "--test-name-pattern=nonexistent",
    "--import=data:text/javascript,delete%20process.env.NODE_OPTIONS",
    "scripts/check-multiplayer.ts",
  );
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /The local multiplayer check did not run/);
});

test("browser reruns keep failures distinct across files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mons-rerun-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = ["first", "second"].map((name) => {
    const file = join(dir, `${name}.browser.mjs`);
    writeFileSync(
      file,
      `
      import { browserTest as test } from ${JSON.stringify(helper)};
      test("${name}", { smoke: true }, () => {
        console.log("ran-${name}");
        ${name === "second" ? 'throw new Error("still broken");' : ""}
      });
      `,
    );
    return file;
  });
  const run = () =>
    runNode(
      "",
      "--test",
      "--test-concurrency=1",
      `--test-rerun-failures=${join(dir, "reruns.json")}`,
      ...files,
    );
  const initial = run();
  assert.equal(initial.status, 1, initial.output);
  assert.match(initial.output, /ran-first/);
  assert.match(initial.output, /ran-second/);
  const retry = run();
  assert.equal(retry.status, 1, retry.output);
  assert.doesNotMatch(retry.output, /ran-first/);
  assert.match(retry.output, /ran-second/);
});

test("the browser gate requires all selected cases from every suite", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mons-smoke-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const suite = join(dir, "checks.browser.mjs");
  const empty = join(dir, "empty.browser.mjs");
  function writeSuite(reconnect = "") {
    writeFileSync(
      suite,
      `
      import { browserTest as test } from ${JSON.stringify(helper)};
      test("menu", { smoke: true }, () => console.log("ran-menu"));
      test("reconnect", { smoke: true }, t => { console.log("ran-reconnect"); ${reconnect} });
      test("extended", () => { throw new Error("unexpected full run"); });
    `,
    );
  }
  writeFileSync(
    empty,
    'import { test } from "node:test"; test("untagged", () => {});',
  );

  function run(options: string, ...files: string[]) {
    return runNode(options, "test/support/runBrowserSmoke.ts", ...files);
  }

  writeSuite();
  const full = run("", suite);
  assert.equal(full.status, 0, full.output);
  assert.match(full.output, /ran-menu/);
  assert.match(full.output, /ran-reconnect/);
  for (const filter of [
    "--test-name-pattern=^menu",
    '--test-"name-pattern"=^menu',
    '--test-"name\\-pattern"=^menu',
    "--test-skip-pattern=^reconnect",
    "--test-shard=2/2",
    `--test-rerun-failures="${join(dir, "reruns.json")}"`,
    "--test-only",
  ]) {
    const filtered = run(filter, suite);
    assert.equal(filtered.status, 1, filtered.output);
    assert.doesNotMatch(filtered.output, /ran-menu|ran-reconnect/);
  }
  const untagged = run("", suite, empty);
  assert.equal(untagged.status, 1, untagged.output);
  assert.match(untagged.output, /No browser smoke tests ran/);

  await t.test("a suite without smoke cases releases its shared server", () => {
    const shared = join(dir, "shared.browser.mjs");
    writeFileSync(
      shared,
      `
      import { once } from "node:events";
      import { createServer } from "node:http";
      import { before, after } from "node:test";
      import { browserTest as test } from ${JSON.stringify(helper)};
      const server = createServer();
      let watchdog;
      before(async () => {
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        console.log("opened-server");
        watchdog = setTimeout(() => {
          console.error("leaked-server");
          server.unref();
        }, 2000).unref();
      });
      after(async () => {
        await server[Symbol.asyncDispose]();
        clearTimeout(watchdog);
        console.log("closed-server");
      });
      test("extended", () => { throw new Error("unexpected full run"); });
      `,
    );
    const result = run("", shared);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /No browser smoke tests ran/);
    assert.match(result.output, /opened-server[\s\S]*closed-server/);
    assert.doesNotMatch(result.output, /leaked-server/);
  });

  await t.test(
    "a timed-out suite closes a late browser before removing the Vite cache",
    () => {
      const late = join(dir, "late.browser.mjs");
      const harness = new URL("test/browserViteServer.mjs", root).href;
      writeFileSync(
        late,
        `
      import { EventEmitter } from "node:events";
      import { mkdirSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { after } from "node:test";
      import { browserTest as test } from ${JSON.stringify(helper)};
      import { createSharedBrowser } from ${JSON.stringify(harness)};
      const cache = join("node_modules", ".vite-browser-tests", String(process.pid));
      const ready = Promise.withResolvers();
      const acquire = createSharedBrowser(async () => {
        await ready.promise;
        return {
          browser: Object.assign(new EventEmitter(), { isConnected: () => true }),
          async close() {
            await new Promise(setImmediate);
            console.log("closed-late-session");
          },
        };
      });
      after(() => {
        console.log("suite-cleanup-finished");
        setImmediate(() => {
          mkdirSync(cache, { recursive: true });
          writeFileSync(join(cache, "late-optimizer"), "done");
          console.log("cache-written", process.pid);
        });
      });
      test("slow launch", { smoke: true, timeout: 30 }, async (t) => {
        t.signal.addEventListener("abort", () => setImmediate(ready.resolve), { once: true });
        const watchdog = setTimeout(() => ready.reject(new Error("no teardown")), 2000);
        try {
          await acquire();
        } catch (error) {
          console.log(error.message);
        } finally {
          clearTimeout(watchdog);
        }
      });
      `,
      );
      const result = run("", late);
      assert.equal(result.status, 1, result.output);
      assert.match(result.output, /test timed out/);
      assert.match(
        result.output,
        /closed-late-session[\s\S]*browser-suite-closed/,
      );
      assert.match(
        result.output,
        /closed-late-session[\s\S]*suite-cleanup-finished/,
      );
      const pid = result.output.match(/cache-written (\d+)/)?.[1];
      assert.ok(pid, result.output);
      const cache = new URL(`node_modules/.vite-browser-tests/${pid}`, root);
      assert.equal(existsSync(cache), false, result.output);
    },
  );

  await t.test("a missing suite prevents the entire run", () => {
    const missing = run("", suite, join(dir, "missing.browser.mjs"));
    assert.equal(missing.status, 1, missing.output);
    assert.match(missing.output, /missing\.browser\.mjs/);
    assert.doesNotMatch(missing.output, /ran-menu|ran-reconnect/);
  });

  await t.test("a clean exit without a suite result fails the gate", () => {
    const early = join(dir, "early.browser.mjs");
    writeFileSync(early, "process.exit(0);");
    const result = run("", suite, early);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /early\.browser\.mjs/);
  });

  await t.test("an expected failure cannot satisfy the smoke gate", () => {
    const file = join(dir, "expected.browser.mjs");
    writeFileSync(
      file,
      `
      import { browserTest as test } from ${JSON.stringify(helper)};
      test("broken", { smoke: true, expectFailure: true }, () => {
        throw new Error("broken browser");
      });
      `,
    );
    const result = run("", file);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /expectFailure/);
  });

  for (const group of [
    "describe",
    "describe.skip",
    "describe.todo",
    "describe.expectFailure",
  ]) {
    await t.test(`${group} alongside a passing smoke case`, () => {
      const grouped = join(dir, "grouped.browser.mjs");
      writeFileSync(
        grouped,
        `
        import { describe } from "node:test";
        import { browserTest as test } from ${JSON.stringify(helper)};
        test("menu", { smoke: true }, () => console.log("ran-menu"));
        ${group}("navigation", () => {
          ${group === "describe.todo" || group === "describe.expectFailure" ? 'throw new Error("broken setup");' : ""}
          test("page", { smoke: true }, () => console.log("ran-page"));
        });
        `,
      );
      const result = run("", grouped);
      assert.match(result.output, /ran-menu/);
      assert.equal(result.status, group === "describe" ? 0 : 1, result.output);
      if (group === "describe") assert.match(result.output, /ran-page/);
      if (group === "describe.skip")
        assert.doesNotMatch(result.output, /ran-page/);
    });
  }

  for (const [name, body] of [
    ["skip", 't.skip("unavailable")'],
    ["todo", 't.todo("pending")'],
    ["failing todo", 't.todo("pending"); throw new Error("broken")'],
    [
      "nested expected failure",
      'return t.test("child", { expectFailure: "" }, () => { throw new Error("broken"); });',
    ],
  ]) {
    await t.test(`the gate rejects a ${name} alongside a passing case`, () => {
      writeSuite(body);
      const result = run("", suite);
      assert.match(result.output, /ran-menu/);
      assert.match(result.output, /ran-reconnect/);
      assert.equal(result.status, 1, result.output);
    });
  }
});
