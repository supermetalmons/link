import { createBrowserViteServer, startBrowser } from "./browserViteServer.mjs";
import assert from "node:assert/strict";
import test from "node:test";

const noticeText =
  "Your session was reset. Sign in again to restore your profile.";
const noticeKey = "__mons_link_session_reset_notice__";
const uid = "m".repeat(28);
/** @returns {PromiseWithResolvers<void>} */
const deferred = () => Promise.withResolvers();

test(
  "the real React sign-in popup stays silent after a legacy session reset, including an old pending notice",
  { timeout: 60_000 },
  async () => {
    const server = await createBrowserViteServer();
    const releaseCreate = deferred();
    const { browser, origin, close } = await startBrowser(server);
    try {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 1000 },
        storageState: {
          cookies: [],
          origins: [
            {
              origin,
              localStorage: [
                { name: "loginId", value: JSON.stringify("old-login") },
                { name: "profileId", value: JSON.stringify("old-profile") },
                { name: "isMuted", value: "true" },
              ],
            },
          ],
        },
      });
      const createStarted = deferred();
      const sessions = new Map();
      await context.route("**/*", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin === origin) return route.continue();
        if (url.origin !== "https://api.mons.link") return route.abort();
        const headers = {
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Headers":
            "Content-Type, Authorization, X-Mons-Data-Epoch",
          "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
        };
        if (request.method() === "OPTIONS")
          return route.fulfill({ status: 204, headers });
        if (url.pathname === "/release")
          return route.fulfill({
            status: 200,
            headers,
            json: { state: "active", dataEpoch: 1, generation: 1 },
          });
        if (url.pathname === "/auth/session/anonymous") {
          const session = request.postDataJSON();
          sessions.set(session.sessionId, session);
          createStarted.resolve();
          await releaseCreate.promise;
          const expiresAt = Math.floor(Date.now() / 1000) + 300;
          const accessToken = `header.${Buffer.from(JSON.stringify({ iat: expiresAt - 300, exp: expiresAt })).toString("base64url")}.signature`;
          return route.fulfill({
            status: 200,
            headers,
            json: {
              ok: true,
              uid,
              sessionId: session.sessionId,
              accessToken,
              accessExpiresAtMs: expiresAt * 1000,
            },
          });
        }
        if (url.pathname === "/auth/session/refresh") {
          const authorization = request.headers().authorization;
          assert.ok(authorization);
          const sessionId = authorization.split(".")[1];
          assert.ok(sessionId);
          assert.ok(sessions.has(sessionId));
          const expiresAt = Math.floor(Date.now() / 1000) + 300;
          return route.fulfill({
            status: 200,
            headers,
            json: {
              ok: true,
              uid,
              sessionId,
              accessToken: `header.${Buffer.from(JSON.stringify({ iat: expiresAt - 300, exp: expiresAt })).toString("base64url")}.signature`,
              accessExpiresAtMs: expiresAt * 1000,
            },
          });
        }
        return route.fulfill({
          status: 503,
          headers,
          json: {
            ok: false,
            error: "unavailable",
            message: "Local UI fixture",
          },
        });
      });
      const page = await context.newPage();
      await page.goto(origin, { waitUntil: "domcontentloaded" });
      await createStarted.promise;
      const signIn = page.getByRole("button", { name: "Sign In", exact: true });
      await signIn.waitFor({ state: "visible" });
      assert.equal(
        await page.evaluate(() =>
          localStorage.getItem("mons:data:v1:profileId"),
        ),
        null,
      );
      assert.equal(
        await page.evaluate(() => localStorage.getItem("isMuted")),
        null,
      );
      await page.waitForFunction(
        () => localStorage.getItem("mons:data:v1:isMuted") === "false",
      );
      assert.equal(
        await page.evaluate(() => localStorage.getItem("mons:data:v1:isMuted")),
        "false",
      );
      assert.equal(
        await page.evaluate((key) => localStorage.getItem(key), noticeKey),
        null,
      );
      assert.equal(
        await page.getByText(noticeText, { exact: true }).count(),
        0,
      );
      await signIn.click();
      const notice = page.getByText(noticeText, { exact: true });
      const ethereum = page.getByRole("button", {
        name: "Ethereum",
        exact: true,
      });
      await ethereum.waitFor({ state: "visible" });
      assert.equal(await notice.count(), 0);
      releaseCreate.resolve();
      await page.evaluate(async () => {
        const { sessionAuth } = await import("/src/session/sessionAuth.ts");
        globalThis.testSessionAuth = sessionAuth;
      });
      await page.waitForFunction(
        (expected) => globalThis.testSessionAuth.currentUser?.uid === expected,
        uid,
      );
      assert.equal(await notice.count(), 0);
      await signIn.click();
      await ethereum.waitFor({ state: "hidden" });
      await signIn.click();
      await ethereum.waitFor({ state: "visible" });
      assert.equal(await notice.count(), 0);
      await page.evaluate((key) => localStorage.setItem(key, "1"), noticeKey);
      await page.reload({ waitUntil: "domcontentloaded" });
      await signIn.click();
      await ethereum.waitFor({ state: "visible" });
      assert.equal(await notice.count(), 0);
    } finally {
      releaseCreate.resolve();
      await close();
    }
  },
);
