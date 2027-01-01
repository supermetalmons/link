import { createComponentFixture } from "./support/componentFixture.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { createSharedBrowser, startBrowser } from "./browserViteServer.mjs";

test("a failed launch reaches its callers and the next case can start a browser", async () => {
  const failure = new Error("launch failed");
  let attempts = 0;
  const acquire = createSharedBrowser(async () => {
    if (++attempts === 1) throw failure;
    return startBrowser(createServer());
  });

  await assert.rejects(acquire(), (error) => error === failure);
  assert.equal(attempts, 1);
  const [first, second] = await Promise.all([acquire(), acquire()]);
  assert.equal(first.browser, second.browser);
  assert.ok(first.browser.isConnected());
  assert.equal(attempts, 2);
});

test("a disconnected browser releases its server before the next launch", async () => {
  const server = createServer();
  let launches = 0;
  const acquire = createSharedBrowser(async () => {
    if (++launches === 1) return startBrowser(server);
    assert.equal(server.listening, false);
    return startBrowser(createServer());
  });

  const first = await acquire();
  assert.equal(server.listening, true);
  await first.browser.close();
  const next = await acquire();
  assert.notEqual(next.browser, first.browser);
  assert.ok(next.browser.isConnected());
  assert.equal(await acquire(), next);
  assert.equal(launches, 2);
});

const fixture = createComponentFixture({
  route: "/__isolation",
  harness: "browserAssertions.ts",
  ready: () => !!document.getElementById("root"),
});

test("component cases reuse a server and browser and close a failed case before the next run", async () => {
  const failure = new Error("fixture failed");
  /** @type {import("playwright").Page[]} */
  const pages = [];
  await assert.rejects(
    fixture(async (page) => {
      pages.push(page);
      await page.evaluate(() => localStorage.setItem("fixture", "first"));
      throw failure;
    }),
    (error) => error === failure,
  );
  const first = pages[0];
  assert.ok(first);
  assert.ok(first.isClosed());
  await fixture(async (page) => {
    pages.push(page);
    assert.equal(page.url(), first.url());
    assert.equal(page.context().browser(), first.context().browser());
    assert.notEqual(page.context(), first.context());
    assert.equal(
      await page.evaluate(() => localStorage.getItem("fixture")),
      null,
    );
  });
  assert.ok(pages[1]?.isClosed());
});

test("test teardown closes the context even while the fixture callback is pending", async (t) => {
  /** @type {PromiseWithResolvers<import("playwright").Page>} */
  const entered = Promise.withResolvers();
  /** @type {PromiseWithResolvers<void>} */
  const release = Promise.withResolvers();
  const pending = fixture(async (page) => {
    entered.resolve(page);
    await release.promise;
  });
  const page = await Promise.race([entered.promise, pending]);
  assert.ok(page);
  t.after(async () => {
    try {
      assert.ok(page.isClosed());
      assert.ok(!page.context().browser()?.contexts().includes(page.context()));
    } finally {
      release.resolve();
      await pending;
    }
  });
});
