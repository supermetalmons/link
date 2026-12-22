import { applicationStorageKey } from "../src/session/applicationDataStorage.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { preserveGlobals } from "./support/browserGlobals.mjs";

test.beforeEach((t) => {
  if (!("mock" in t)) return;
  preserveGlobals(t, ["window", "document"]);
  t.mock.method(console, "log", async () => {});
});

let callbackId = 0;

/**
 * @param {string} state
 * @param {{ pending?: unknown[], hash?: boolean }} [options]
 */
async function callback(state, { pending = [], hash = false } = {}) {
  const data = new Map([
    [applicationStorageKey("appleIntentByStateV1"), JSON.stringify(pending)],
  ]);
  const storage = {
    getItem: (/** @type {string} */ key) => data.get(key) ?? null,
    setItem: (/** @type {string} */ key, /** @type {string} */ value) =>
      data.set(key, value),
    removeItem: (/** @type {string} */ key) => data.delete(key),
  };
  const params = new URLSearchParams({ state, id_token: "apple-token" });
  const window = {
    location: new URL(
      `https://mons.link/invite?event=summer${hash ? `#${params}` : `&${params}`}`,
    ),
    sessionStorage: storage,
    localStorage: storage,
    history: {
      replaceState: (
        /** @type {unknown} */ _state,
        /** @type {string} */ _title,
        /** @type {string | URL} */ url,
      ) => {
        window.location = new URL(url, "https://mons.link");
      },
    },
  };
  Object.assign(globalThis, { window, document: { title: "Mons" } });
  /** @type {typeof import("../src/connection/appleConnection.ts")} */
  const api = await import(
    `../src/connection/appleConnection.ts?callback=${++callbackId}`
  );
  return { api, window, data };
}

const compactState = (expiresAtMs = Date.now() + 60_000) =>
  `apple.v1.state-token.intent-id.${expiresAtMs.toString(36)}.settings.account`;

for (const hash of [false, true]) {
  test(`old Apple envelopes cannot restore without a current intent from ${hash ? "hash" : "query"}`, async () => {
    const h = await callback(compactState(), { hash });
    assert.throws(() => h.api.consumeAppleRedirectResult(), /session expired/);
    assert.equal(h.api.consumeAppleRedirectResult(), null);
    assert.equal(
      h.window.location.href,
      "https://mons.link/invite?event=summer",
    );
  });
}

test("Apple callbacks retain pending intent recovery and consume its stored record", async () => {
  const h = await callback("pending-state", {
    pending: [
      {
        state: "pending-state",
        intentId: "pending-intent",
        consentSource: "signin",
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 60_000,
      },
    ],
  });
  assert.deepEqual(h.api.consumeAppleRedirectResult(), {
    idToken: "apple-token",
    intentId: "pending-intent",
    consentSource: "signin",
  });
  assert.equal(
    h.data.has(applicationStorageKey("appleIntentByStateV1")),
    false,
  );
});

test("expired, malformed and retired JSON Apple envelopes cannot restore without a pending intent", async () => {
  const retiredEnvelope = Buffer.from(
    JSON.stringify({
      state: "old-state",
      intentId: "old-intent",
      consentSource: "signin",
      expiresAtMs: Date.now() + 60_000,
    }),
  ).toString("base64url");
  for (const state of [
    compactState(Date.now() - 1),
    "apple.v1.%E0%A4%A.intent-id.zzz.signin",
    "apple.v1.incomplete",
    `apple.v1.${retiredEnvelope}`,
  ]) {
    const h = await callback(state);
    assert.throws(() => h.api.consumeAppleRedirectResult(), /session expired/);
    assert.equal(h.window.location.search, "?event=summer");
  }
});
