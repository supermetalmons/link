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
