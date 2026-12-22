import assert from "node:assert/strict";
import test from "node:test";
import { restoreSessionRedirects } from "../src/connection/sessionRedirects.ts";

/** @param {string | null} restoredSessionId @param {string} currentSessionId */
function redirects(restoredSessionId, currentSessionId) {
  /** @type {string[]} */
  const events = [];
  const cleanup = restoreSessionRedirects({
    sessionAuth: {
      authStateReady: async () => {},
      currentUser: { sessionId: currentSessionId },
      restoredSessionId,
    },
    clearAppleSignInTransientState: () => events.push("clear Apple"),
    clearXSignInTransientState: () => events.push("clear X"),
    consumeAppleRedirectResult: () => {
      events.push("consume Apple");
      return null;
    },
    consumeXRedirectResult: () => {
      events.push("consume X");
      return null;
    },
    completeApple: async () => assert.fail("unexpected Apple verification"),
    completeX: async () => assert.fail("unexpected X verification"),
  });
  return { events, cleanup };
}

for (const [label, restoredId, currentId] of /** @type {const} */ ([
  ["new guest", null, "new-session"],
  ["replacement session", "old-session", "new-session"],
])) {
  test(`Apple and X callbacks from before cutoff are discarded after a ${label}`, async () => {
    const { events, cleanup } = redirects(restoredId, currentId);
    await new Promise(setImmediate);
    assert.deepEqual(events, ["clear Apple", "clear X"]);
    cleanup();
  });
}

test("Apple and X redirect restoration accept the persisted current session", async () => {
  const { events, cleanup } = redirects("existing-session", "existing-session");
  await new Promise(setImmediate);
  assert.deepEqual(events, ["consume Apple", "consume X"]);
  cleanup();
});

test("cancellation before session readiness leaves both callbacks untouched", async () => {
  const { events, cleanup } = redirects("existing-session", "existing-session");
  cleanup();
  await new Promise(setImmediate);
  assert.deepEqual(events, []);
});

test("active Apple and X redirects retain separate results and observe cleanup during verification", async () => {
  const { promise, resolve } = /** @type {PromiseWithResolvers<void>} */ (
    Promise.withResolvers()
  );
  /** @type {string[]} */
  const events = [];
  const cleanup = restoreSessionRedirects({
    sessionAuth: {
      authStateReady: async () => {},
      currentUser: { sessionId: "restored" },
      restoredSessionId: "restored",
    },
    clearAppleSignInTransientState: () => events.push("clear Apple"),
    clearXSignInTransientState: () => events.push("clear X"),
    consumeAppleRedirectResult: () => ({
      idToken: "token",
      intentId: "intent",
      consentSource: "signin",
    }),
    consumeXRedirectResult: () => ({
      flowId: "flow",
      status: "ready",
      consentSource: "settings",
      errorCode: "",
    }),
    completeApple: async (result, cancelled) => {
      events.push(result.intentId);
      await promise;
      if (!cancelled()) events.push("Apple verified");
    },
    completeX: async (result, cancelled) => {
      events.push(result.flowId);
      await promise;
      if (!cancelled()) events.push("X verified");
    },
  });
  await new Promise(setImmediate);
  assert.deepEqual(events, ["intent", "flow"]);
  cleanup();
  resolve();
  await new Promise(setImmediate);
  assert.deepEqual(events, ["intent", "flow"]);
});
