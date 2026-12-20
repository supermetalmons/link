import assert from "node:assert/strict";
import test from "node:test";
import {
  refreshToolSession,
  revokeToolSession,
  SessionRequestError,
} from "./cloudflare/sessions.ts";

const api = "https://example.invalid";
const session = { uid: "user", sessionId: "session", refreshToken: "refresh" };

test("an errored body cannot mask a permanent refresh rejection", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(new TypeError("Connection reset"));
    },
  });
  await assert.rejects(
    refreshToolSession(
      api,
      session,
      async () => new Response(body, { status: 403 }),
    ),
    new SessionRequestError("Cloudflare session refresh returned 403.", false),
  );
});

test("only rate-limited logouts expose a bounded retry delay", async () => {
  for (const [header, delay] of [
    ["2", 2_000],
    ["60", 60_000],
    [undefined, 60_000],
    ["invalid", 60_000],
    ["9999999", 60_000],
  ] as const) {
    const limited = async () =>
      new Response(null, {
        status: 429,
        headers: header ? { "Retry-After": header } : {},
      });
    await assert.rejects(
      revokeToolSession(api, "revoke", limited),
      new SessionRequestError(
        "Cloudflare session logout returned 429.",
        false,
        delay,
      ),
    );
    await assert.rejects(
      refreshToolSession(api, session, limited),
      new SessionRequestError(
        "Cloudflare session refresh returned 429.",
        false,
      ),
    );
  }
});

test(
  "logout reports a retryable 503 without waiting for body cancellation",
  { timeout: 1000 },
  async () => {
    const body = new ReadableStream<Uint8Array>({
      cancel: () => new Promise<void>(() => undefined),
    });
    const response = new Response(body, { status: 503 });
    await assert.rejects(
      revokeToolSession(api, "revoke", async () => response),
      new SessionRequestError("Cloudflare session logout returned 503.", true),
    );
    assert.ok(response.bodyUsed);
  },
);

test(
  "oversized refresh responses fail without waiting for reader cancellation",
  { timeout: 1000 },
  async () => {
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(16_385));
      },
      cancel() {
        canceled = true;
        return new Promise<void>(() => undefined);
      },
    });
    await assert.rejects(
      refreshToolSession(api, session, async () => new Response(body)),
      /Cloudflare session response was invalid/,
    );
    assert.ok(canceled);
    assert.equal(body.locked, false);
  },
);
