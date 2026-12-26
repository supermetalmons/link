import { required } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";

registerTypeScriptTestHooks();

const { createAutomoveWorkerClient } =
  await import("../src/game/automoveWorkerClient.ts");

class FakeWorker {
  /** @type {FakeWorker[]} */
  static instances = [];

  /** @param {string | URL} url @param {WorkerOptions} [options] */
  constructor(url, options) {
    this.url = url;
    this.options = options;
    /** @type {import("../src/game/automoveWorkerProtocol.ts").WorkerAutomoveRequest[]} */
    this.messages = [];
    /** @type {((event: MessageEvent<import("../src/game/automoveWorkerProtocol.ts").WorkerAutomoveResponse>) => void) | null} */
    this.onmessage = null;
    /** @type {((event: { message: string }) => void) | null} */
    this.onerror = null;
    /** @type {(() => void) | null} */
    this.onmessageerror = null;
    this.terminated = false;
    FakeWorker.instances.push(this);
  }

  /** @param {import("../src/game/automoveWorkerProtocol.ts").WorkerAutomoveRequest} message */
  postMessage(message) {
    this.messages.push(message);
  }

  terminate() {
    assert.equal(this.terminated, false);
    this.terminated = true;
  }

  /** @param {import("../src/game/automoveWorkerProtocol.ts").WorkerAutomoveResult} result */
  resolveLast(result) {
    const request = required(this.messages.at(-1));
    this.onmessage?.(
      new MessageEvent("message", {
        data: {
          type: "result",
          id: request.id,
          result,
        },
      }),
    );
  }

  /** @param {string} message */
  fail(message) {
    this.onerror?.({ message });
  }
}

const previousWorker = Object.getOwnPropertyDescriptor(globalThis, "Worker");

test.beforeEach(() => {
  FakeWorker.instances.length = 0;
  Object.defineProperty(globalThis, "Worker", {
    configurable: true,
    value: FakeWorker,
  });
});

test.afterEach(() => {
  if (previousWorker) {
    Object.defineProperty(globalThis, "Worker", previousWorker);
  } else {
    Reflect.deleteProperty(globalThis, "Worker");
  }
});

test("disposing an unused client permanently prevents worker creation", async () => {
  const client = createAutomoveWorkerClient();
  client.dispose();
  client.dispose();
  await assert.rejects(client.requestSmartAutomoveFromWorker("fen", "fast"), {
    name: "AbortError",
  });
  assert.equal(FakeWorker.instances.length, 0);
});

test("a session shares pending requests by FEN and cancels only its own work on disposal", async () => {
  const first = createAutomoveWorkerClient();
  const second = createAutomoveWorkerClient();
  const pending = first.requestSmartAutomoveFromWorker("fen", "pro");
  assert.equal(first.requestSmartAutomoveFromWorker("fen", "fast"), pending);
  const other = first.requestSmartAutomoveFromWorker("other", "normal");
  const current = second.requestSmartAutomoveFromWorker("fen", "fast");
  assert.notEqual(current, pending);
  const oldWorker = required(FakeWorker.instances[0]);
  const newWorker = required(FakeWorker.instances[1]);
  assert.deepEqual(
    oldWorker.messages.map(({ preference }) => preference),
    ["pro", "normal"],
  );
  assert.equal(newWorker.messages.length, 1);
  const lateReply = required(oldWorker.onmessage);
  const lateError = required(oldWorker.onerror);
  first.dispose();
  first.dispose();
  assert.equal(oldWorker.terminated, true);
  assert.equal(oldWorker.onmessage, null);
  assert.equal(oldWorker.onerror, null);
  assert.equal(oldWorker.onmessageerror, null);
  for (const request of [
    pending,
    other,
    first.requestSmartAutomoveFromWorker("fen", "fast"),
  ]) {
    await assert.rejects(request, { name: "AbortError", message: /disposed/ });
  }
  assert.equal(FakeWorker.instances.length, 2);
  lateReply(
    new MessageEvent("message", {
      data: {
        type: "error",
        id: required(oldWorker.messages[0]).id,
        message: "obsolete reply",
      },
    }),
  );
  lateError({ message: "obsolete failure" });
  assert.equal(newWorker.terminated, false);
  newWorker.resolveLast({ kind: "other" });
  assert.deepEqual(await current, { kind: "other" });
  second.dispose();
  assert.equal(newWorker.terminated, true);
});

test("uses module workers, cleans up rejections, and restarts after failure", async (t) => {
  /** @type {unknown[]} */
  const unhandledRejections = [];
  const handleUnhandledRejection = (/** @type {unknown} */ reason) => {
    unhandledRejections.push(reason);
  };
  process.on("unhandledRejection", handleUnhandledRejection);

  try {
    const { requestSmartAutomoveFromWorker, dispose } =
      createAutomoveWorkerClient();
    t.after(dispose);

    const firstRequest = requestSmartAutomoveFromWorker("fen-1", "normal");
    const firstWorker = required(FakeWorker.instances[0]);
    assert.ok(firstWorker.url instanceof URL);
    assert.deepEqual(firstWorker.options, { type: "module" });
    firstWorker.resolveLast({ kind: "other" });
    assert.deepEqual(await firstRequest, { kind: "other" });

    const failedRequest = requestSmartAutomoveFromWorker("fen-2", "normal");
    firstWorker.fail("synthetic worker failure");
    await assert.rejects(failedRequest, /synthetic worker failure/);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandledRejections, []);
    assert.equal(firstWorker.terminated, true);

    const restartedRequest = requestSmartAutomoveFromWorker("fen-3", "fast");
    const restartedWorker = required(FakeWorker.instances[1]);
    assert.notStrictEqual(restartedWorker, firstWorker);
    const suggestion = /** @type {const} */ ({
      kind: "suggestion",
      inputs: [
        { kind: "position", position: { row: 10, column: 0 } },
        { kind: "position", position: { row: 0, column: 10 } },
        { kind: "modifier", modifier: "select-bomb" },
      ],
    });
    restartedWorker.resolveLast(suggestion);
    assert.deepEqual(await restartedRequest, suggestion);

    const invalid = requestSmartAutomoveFromWorker("fen-4", "fast");
    restartedWorker.resolveLast({ kind: "suggestion", inputs: [] });
    await assert.rejects(invalid, /invalid response/);
    assert.equal(restartedWorker.terminated, true);

    for (const position of [
      { row: -1, column: 0 },
      { row: 11, column: 0 },
      { row: 0, column: -1 },
      { row: 0, column: 11 },
      { row: 0, column: 1.5 },
    ]) {
      const request = requestSmartAutomoveFromWorker("fen-5", "fast");
      const worker = required(FakeWorker.instances.at(-1));
      worker.resolveLast({
        kind: "suggestion",
        inputs: [suggestion.inputs[0], { kind: "position", position }],
      });
      await assert.rejects(request, /invalid response/);
      assert.equal(worker.terminated, true);
    }
  } finally {
    process.off("unhandledRejection", handleUnhandledRejection);
  }
});
