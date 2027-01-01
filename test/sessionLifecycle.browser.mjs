import { createBrowserViteServer, withBrowser } from "./browserViteServer.mjs";
import { manaTurn } from "./fixtures/completedMatchPair.mjs";
import { createEmptyMaterials } from "@mons/shared/mining";
import { isSessionCreateRequest } from "@mons/shared/session-auth";
import assert from "node:assert/strict";
import test from "node:test";

/**
 * @typedef {{sessionId: string, uid: string}} FixtureSession
 * @param {(fixture: {context: import("playwright").BrowserContext, open: () => Promise<import("playwright").Page>, origin: string, sessions: Map<string, FixtureSession>, refreshes: string[], revoked: Set<string>}) => Promise<void>} run
 */
async function fixture(run) {
  const server = await createBrowserViteServer();
  await withBrowser(server, async ({ browser, origin }) => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 1000 },
    });
    context.setDefaultTimeout(15_000);
    await context.addInitScript(() => {
      globalThis.requireSessionUser = (auth = globalThis.testSessionAuth) => {
        const user = auth.currentUser;
        if (!user) throw new Error("fixture-session-user-missing");
        return user;
      };
      globalThis.sessionStoreForTest = (auth) => {
        /** @type {unknown} */
        const dependencies = Reflect.get(auth, "dependencies");
        if (
          !dependencies ||
          typeof dependencies !== "object" ||
          !("store" in dependencies)
        )
          throw new Error("fixture-session-store-missing");
        /** @param {unknown} value @returns {value is import("../src/session/sessionStore.ts").SessionStore} */
        const isStore = (value) =>
          value !== null &&
          typeof value === "object" &&
          "update" in value &&
          typeof value.update === "function";
        if (!isStore(dependencies.store))
          throw new Error("fixture-session-store-invalid");
        return dependencies.store;
      };
      globalThis.connectionLoginUidForTest = (connection) => {
        const context = connection.getActiveContextSnapshot();
        if (!context) throw new Error("fixture-active-context-missing");
        return context.loginUid;
      };
      globalThis.connectionSubscriptionsForTest = (connection) => {
        const live = connection["live"];
        return {
          metadata: live?.metadata ?? null,
          wagers: connection.wagerClient["inviteWagersSubscription"],
          match: live?.board.observing ? live.board : null,
        };
      };
      globalThis.failSessionStorage = (once = false) => {
        const open = indexedDB.open;
        const transaction = IDBDatabase.prototype.transaction;
        const restore = () => {
          indexedDB.open = open;
          IDBDatabase.prototype.transaction = transaction;
        };
        const fail = () => {
          if (once) restore();
          throw new DOMException("Temporary storage failure", "UnknownError");
        };
        indexedDB.open = function (...args) {
          if (args[0] === "mons-link-sessions-v1") fail();
          return open.apply(this, args);
        };
        /** @this {IDBDatabase} @param {Parameters<IDBDatabase["transaction"]>} args */
        function trackedTransaction(...args) {
          if (this.name === "mons-link-sessions-v1") fail();
          return transaction.apply(this, args);
        }
        IDBDatabase.prototype.transaction = trackedTransaction;
        return restore;
      };
    });
    /** @type {Map<string, FixtureSession>} */
    const sessions = new Map();
    /** @type {Set<string>} */
    const revoked = new Set();
    /** @type {string[]} */
    const refreshes = [];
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
      if (url.pathname === "/auth/session/logout") {
        const authorization = request.headers().authorization;
        assert.ok(authorization);
        const sessionId = authorization.split(".")[1];
        assert.ok(sessionId);
        revoked.add(sessionId);
        return route.fulfill({ status: 204, headers });
      }
      /** @type {FixtureSession | undefined} */
      let session;
      if (url.pathname === "/auth/session/anonymous") {
        /** @type {unknown} */
        const input = request.postDataJSON();
        assert.ok(isSessionCreateRequest(input));
        session = sessions.get(input.sessionId);
        if (!session) {
          session = {
            sessionId: input.sessionId,
            uid: `m${String(sessions.size + 1).padStart(27, "0")}`,
          };
          sessions.set(input.sessionId, session);
        }
      } else if (url.pathname === "/auth/session/refresh") {
        const authorization = request.headers().authorization;
        assert.ok(authorization);
        const sessionId = authorization.split(".")[1];
        assert.ok(sessionId);
        refreshes.push(sessionId);
        session = sessions.get(sessionId);
      }
      if (session && !revoked.has(session.sessionId)) {
        const expiresAt = Math.floor(Date.now() / 1000) + 300;
        return route.fulfill({
          status: 200,
          headers,
          json: {
            ok: true,
            ...session,
            accessToken: `header.${Buffer.from(JSON.stringify({ iat: expiresAt - 300, exp: expiresAt })).toString("base64url")}.signature`,
            accessExpiresAtMs: expiresAt * 1000,
          },
        });
      }
      return route.fulfill({
        status: session ? 401 : 503,
        headers,
        json: {
          ok: false,
          error: "unavailable",
          message: "Local browser fixture",
        },
      });
    });
    const open = async () => {
      const page = await context.newPage();
      await page.goto(origin, { waitUntil: "domcontentloaded" });
      await page.evaluate(async () => {
        const { sessionAuth } = await import("/src/session/sessionAuth.ts");
        globalThis.testSessionAuth = sessionAuth;
      });
      await page.waitForFunction(() =>
        Boolean(globalThis.testSessionAuth.currentUser?.uid),
      );
      await page
        .getByRole("button", { name: "Sign In", exact: true })
        .waitFor({ state: "visible" });
      return page;
    };
    await run({ context, open, origin, sessions, refreshes, revoked });
  });
}

test(
  "clearing native IndexedDB invalidates cached and forced tokens in two live tabs before a new guest can sign in",
  { timeout: 60_000 },
  async () => {
    await fixture(async ({ open, refreshes, sessions }) => {
      const page = await open();
      const old = await page.evaluate(async () => {
        const { sessionAuth } = await import("/src/session/sessionAuth.ts");
        globalThis.oldSessionUser = globalThis.requireSessionUser(sessionAuth);
        await globalThis.oldSessionUser.getIdToken();
        return {
          uid: globalThis.requireSessionUser(sessionAuth).uid,
          sessionId: globalThis.requireSessionUser(sessionAuth).sessionId,
        };
      });
      const second = await open();
      const secondSessionId = await second.evaluate(async () => {
        const { sessionAuth } = await import("/src/session/sessionAuth.ts");
        globalThis.oldSessionUser = globalThis.requireSessionUser(sessionAuth);
        await globalThis.oldSessionUser.getIdToken();
        return globalThis.requireSessionUser(sessionAuth).sessionId;
      });
      assert.equal(secondSessionId, old.sessionId);
      const previousRefreshes = refreshes.length;
      await page.evaluate(
        () =>
          new Promise(
            /** @param {(value?: void) => void} resolve */ (
              resolve,
              reject,
            ) => {
              const request = indexedDB.deleteDatabase("mons-link-sessions-v1");
              request.onsuccess = () => resolve();
              request.onerror = () =>
                reject(new Error("native-session-clear-failed"));
              request.onblocked = () =>
                reject(new Error("native-session-clear-blocked"));
            },
          ),
      );
      for (const tab of [page, second]) {
        const cleared = await tab.evaluate(async () => {
          const { sessionAuth } = await import("/src/session/sessionAuth.ts");
          const outcomes = [];
          for (const force of [false, true]) {
            try {
              await globalThis.oldSessionUser.getIdToken(force);
              outcomes.push("token-returned");
            } catch (error) {
              if (!(error instanceof Error)) throw error;
              outcomes.push(error.message);
            }
          }
          return { outcomes, user: sessionAuth.currentUser?.uid ?? null };
        });
        assert.deepEqual(cleared, {
          outcomes: ["authentication-changed", "authentication-changed"],
          user: null,
        });
      }
      assert.equal(refreshes.length, previousRefreshes);
      const replacement = await page.evaluate(async () => {
        const { authClient } = await import("/src/connection/connection.ts");
        const { sessionAuth } = await import("/src/session/sessionAuth.ts");
        await authClient.signIn();
        return {
          uid: sessionAuth.currentUser?.uid,
          sessionId: sessionAuth.currentUser?.sessionId,
        };
      });
      assert.notEqual(replacement.uid, old.uid);
      assert.notEqual(replacement.sessionId, old.sessionId);
      assert.equal(sessions.size, 2);
      await page.getByRole("button", { name: "Sign In", exact: true }).click();
      await page
        .getByRole("button", { name: "Ethereum", exact: true })
        .waitFor({ state: "visible" });
    });
  },
);

test(
  "device clock skew and clock changes do not prevent session creation or extend cached token lifetime",
  { timeout: 60_000 },
  async () => {
    await fixture(async ({ context, open, refreshes }) => {
      await context.addInitScript(() => {
        const realNow = Date.now.bind(Date);
        globalThis.testClockSkew = 10 * 60_000;
        Date.now = () => realNow() + globalThis.testClockSkew;
      });
      const page = await open();
      const first = await page.evaluate(async () => {
        const auth = globalThis.testSessionAuth;
        const token = await globalThis.requireSessionUser(auth).getIdToken();
        return { token, remaining: auth.getTokenRemainingMs(token) };
      });
      assert.ok(first.remaining > 250_000 && first.remaining <= 299_000);
      const count = refreshes.length;
      const afterClockChange = await page.evaluate(async () => {
        globalThis.testClockSkew = -24 * 60 * 60_000;
        const auth = globalThis.testSessionAuth;
        const token = await globalThis.requireSessionUser(auth).getIdToken();
        return { token, remaining: auth.getTokenRemainingMs(token) };
      });
      assert.equal(afterClockChange.token, first.token);
      assert.equal(refreshes.length, count);
      assert.ok(afterClockChange.remaining <= first.remaining);
      await page.evaluate(async () => {
        const { connection } = await import("/src/connection/connection.ts");
        await connection.signOut();
      });
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.evaluate(async () => {
        globalThis.testClockSkew = -10 * 60_000;
        const { sessionAuth } = await import("/src/session/sessionAuth.ts");
        await sessionAuth.signInAnonymously();
        const token = await globalThis
          .requireSessionUser(sessionAuth)
          .getIdToken(true);
        if (sessionAuth.getTokenRemainingMs(token) <= 0)
          throw new Error("clock-skew-token-unusable");
      });
    });
  },
);

test(
  "failed logout exposes a retry and clears the original session after storage recovers",
  { timeout: 60_000 },
  async () => {
    await fixture(async ({ open, revoked }) => {
      const page = await open();
      /** @type {string[]} */
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.clock.install();
      const original = await page.evaluate(async () => {
        const auth = globalThis.testSessionAuth;
        await auth.flushRevocations();
        localStorage.setItem(
          "mons:data:v1:loginId",
          JSON.stringify(globalThis.requireSessionUser(auth).uid),
        );
        localStorage.setItem(
          "mons:data:v1:profileId",
          JSON.stringify("prior-linked-profile"),
        );
        const { setAuthStatusGlobally } =
          await import("/src/connection/authentication.ts");
        const { handleLogout } =
          await import("/src/ui/identity/profileUiPort.ts");
        setAuthStatusGlobally("authenticated");
        handleLogout();
        const restoreSessionStorage = globalThis.failSessionStorage();
        const setItem = Storage.prototype.setItem;
        globalThis.restoreLogoutStorage = () => {
          restoreSessionStorage();
          Storage.prototype.setItem = setItem;
        };
        /** @this {Storage} @param {string} key @param {string} value */
        function trackedSetItem(key, value) {
          if (key.startsWith("__mons_link_session_logout__:"))
            throw new DOMException(
              "Storage quota exhausted",
              "QuotaExceededError",
            );
          return setItem.call(this, key, value);
        }
        Storage.prototype.setItem = trackedSetItem;
        return {
          uid: globalThis.requireSessionUser(auth).uid,
          sessionId: globalThis.requireSessionUser(auth).sessionId,
        };
      });
      await page.getByRole("button", { name: "Log Out", exact: true }).click();
      const dialog = page.getByRole("alertdialog", { name: "Log out failed" });
      await dialog.waitFor({ state: "visible" });
      assert.equal(
        await page
          .getByRole("button", { name: "Sign In", exact: true })
          .count(),
        0,
      );
      const retry = dialog.getByRole("button", {
        name: "Retry Log Out",
        exact: true,
      });
      await retry.click();
      await page.waitForFunction(() =>
        Array.from(document.querySelectorAll("button")).some(
          (button) =>
            button.textContent === "Retry Log Out" && !button.disabled,
        ),
      );
      await page.clock.fastForward(18_000);
      assert.equal(await dialog.isVisible(), true);
      assert.equal(revoked.has(original.sessionId), false);
      await page.evaluate(() => {
        globalThis.restoreLogoutStorage();
        window.dispatchEvent(new Event("online"));
        window.dispatchEvent(new Event("pageshow"));
      });
      const navigation = page.waitForEvent("framenavigated", {
        predicate: (frame) => frame === page.mainFrame(),
      });
      await retry.click();
      await navigation;
      const restored = await page.evaluate(async () => {
        const { sessionAuth } = await import("/src/session/sessionAuth.ts");
        const { storage } = await import("/src/utils/storage.ts");
        await sessionAuth.signInAnonymously();
        await sessionAuth.flushRevocations();
        return {
          uid: globalThis.requireSessionUser(sessionAuth).uid,
          profileId: storage.getProfileId(""),
        };
      });
      assert.notEqual(restored.uid, original.uid);
      assert.equal(restored.profileId, "");
      assert.equal(revoked.has(original.sessionId), true);
      await page
        .getByRole("button", { name: "Sign In", exact: true })
        .waitFor({ state: "visible" });
      assert.deepEqual(errors, []);
    });
  },
);

test(
  "a logout that cannot access IndexedDB clears the original session and profile before restoring after reload",
  { timeout: 60_000 },
  async () => {
    await fixture(async ({ open, revoked }) => {
      const page = await open();
      const original = await page.evaluate(async () => {
        const auth = globalThis.testSessionAuth;
        await auth.flushRevocations();
        localStorage.setItem(
          "mons:data:v1:loginId",
          JSON.stringify(globalThis.requireSessionUser(auth).uid),
        );
        localStorage.setItem(
          "mons:data:v1:profileId",
          JSON.stringify("prior-linked-profile"),
        );
        localStorage.setItem(
          "mons:data:v1:username",
          JSON.stringify("Prior player"),
        );
        localStorage.setItem(
          "mons:data:v1:playerMiningMaterials",
          JSON.stringify({ dust: 7 }),
        );
        return {
          uid: globalThis.requireSessionUser(auth).uid,
          sessionId: globalThis.requireSessionUser(auth).sessionId,
          generation: auth.generation,
        };
      });
      const navigation = page.waitForEvent("framenavigated", {
        predicate: (frame) => frame === page.mainFrame(),
      });
      await page.evaluate(async (generation) => {
        const { connection } = await import("/src/connection/connection.ts");
        const { performLogoutCleanupAndReload } =
          await import("/src/session/logoutOrchestrator.ts");
        globalThis.failSessionStorage();
        await connection.signOut().catch(() => {});
        if (
          localStorage.getItem("__mons_link_session_logout__:" + generation) !==
          "1"
        )
          throw new Error("logout-intent-not-persisted");
        void performLogoutCleanupAndReload().catch(() => {});
      }, original.generation);
      await navigation;
      const restored = await page.evaluate(async () => {
        const { sessionAuth } = await import("/src/session/sessionAuth.ts");
        const { storage } = await import("/src/utils/storage.ts");
        const { inventory } =
          await import("/src/services/availableMaterials.ts");
        await sessionAuth.signInAnonymously();
        await sessionAuth.flushRevocations();
        return {
          uid: globalThis.requireSessionUser(sessionAuth).uid,
          sessionId: globalThis.requireSessionUser(sessionAuth).sessionId,
          loginId: storage.getLoginId(""),
          profileId: storage.getProfileId(""),
          username: storage.getUsername(""),
          dust: inventory.readMining().materials.dust,
        };
      });
      assert.notEqual(restored.uid, original.uid);
      assert.notEqual(restored.sessionId, original.sessionId);
      assert.equal(restored.loginId, "");
      assert.equal(restored.profileId, "");
      assert.equal(restored.username, "");
      assert.equal(restored.dust, 0);
      assert.equal(revoked.has(original.sessionId), true);
    });
  },
);

test(
  "a stopped logout recovers after a transient native storage-access failure",
  { timeout: 60_000 },
  async () => {
    await fixture(async ({ open }) => {
      const page = await open();
      const oldUid = await page.evaluate(async () => {
        const { connection } = await import("/src/connection/connection.ts");
        const auth = globalThis.testSessionAuth;
        const uid = globalThis.requireSessionUser(auth).uid;
        localStorage.setItem("mons:data:v1:loginId", JSON.stringify(uid));
        localStorage.setItem(
          "mons:data:v1:profileId",
          JSON.stringify("prior-linked-profile"),
        );
        localStorage.setItem(
          "mons:data:v1:playerMiningMaterials",
          JSON.stringify({ dust: 7 }),
        );
        await connection.signOut();
        await auth.flushRevocations();
        return uid;
      });
      const navigation = page.waitForEvent("framenavigated", {
        predicate: (frame) => frame === page.mainFrame(),
      });
      await page.evaluate(async () => {
        const { performLogoutCleanupAndReload } =
          await import("/src/session/logoutOrchestrator.ts");
        globalThis.failSessionStorage(true);
        void performLogoutCleanupAndReload().catch(() => {});
      });
      await navigation;
      const restored = await page.evaluate(async () => {
        const { sessionAuth } = await import("/src/session/sessionAuth.ts");
        const { storage } = await import("/src/utils/storage.ts");
        const { inventory } =
          await import("/src/services/availableMaterials.ts");
        await sessionAuth.signInAnonymously();
        return {
          uid: globalThis.requireSessionUser(sessionAuth).uid,
          stopped: sessionAuth.isStoppedForLogout,
          loginId: storage.getLoginId(""),
          profileId: storage.getProfileId(""),
          dust: inventory.readMining().materials.dust,
        };
      });
      assert.notEqual(restored.uid, oldUid);
      assert.equal(restored.stopped, false);
      assert.equal(restored.loginId, "");
      assert.equal(restored.profileId, "");
      assert.equal(restored.dust, 0);
    });
  },
);

test(
  "a completed logout finalizer reloads into a newer other-tab session without erasing it",
  { timeout: 60_000 },
  async () => {
    await fixture(async ({ open, revoked }) => {
      const first = await open();
      const original = await first.evaluate(async () => {
        const { connection } = await import("/src/connection/connection.ts");
        const { sessionAuth } = await import("/src/session/sessionAuth.ts");
        const sessionId = globalThis.requireSessionUser(sessionAuth).sessionId;
        const applied = await connection.signOut();
        await sessionAuth.flushRevocations();
        return { applied, sessionId, stopped: sessionAuth.isStoppedForLogout };
      });
      assert.equal(original.applied, true);
      assert.equal(original.stopped, true);
      assert.equal(revoked.has(original.sessionId), true);
      const second = await open();
      const replacement = await second.evaluate(async () => {
        const { sessionAuth } = await import("/src/session/sessionAuth.ts");
        localStorage.setItem("new-session-marker", "preserve");
        return {
          uid: globalThis.requireSessionUser(sessionAuth).uid,
          sessionId: globalThis.requireSessionUser(sessionAuth).sessionId,
        };
      });
      assert.notEqual(replacement.sessionId, original.sessionId);
      const navigation = first.waitForEvent("framenavigated", {
        predicate: (frame) => frame === first.mainFrame(),
      });
      await first.evaluate(() => {
        void import("/src/session/logoutOrchestrator.ts").then(
          ({ performLogoutCleanupAndReload }) =>
            performLogoutCleanupAndReload(),
        );
      });
      await navigation;
      await first.evaluate(async () => {
        const { sessionAuth } = await import("/src/session/sessionAuth.ts");
        globalThis.testSessionAuth = sessionAuth;
      });
      await first.waitForFunction((sessionId) => {
        return (
          globalThis.testSessionAuth.currentUser?.sessionId === sessionId &&
          !globalThis.testSessionAuth.isStoppedForLogout
        );
      }, replacement.sessionId);
      const restored = await first.evaluate(async () => {
        const { sessionAuth } = await import("/src/session/sessionAuth.ts");
        await globalThis.requireSessionUser(sessionAuth).getIdToken(true);
        return {
          uid: globalThis.requireSessionUser(sessionAuth).uid,
          marker: localStorage.getItem("new-session-marker"),
        };
      });
      assert.deepEqual(restored, { uid: replacement.uid, marker: "preserve" });
      assert.equal(revoked.has(replacement.sessionId), false);
      await first.getByRole("button", { name: "Sign In", exact: true }).click();
      await first
        .getByRole("button", { name: "Ethereum", exact: true })
        .waitFor({ state: "visible" });
    });
  },
);

/**
 * @param {import("playwright").BrowserContext} context
 * @param {string} origin
 * @param {string} inviteId
 * @param {string} [playerId]
 * @param {Pick<ReturnType<typeof manaTurn>, "hostMatch" | "guestMatch">} [pair]
 */
async function mockInvite(context, origin, inviteId, playerId, pair) {
  const hostId = playerId ?? "host";
  const guestId = "guest";
  const { hostMatch, guestMatch } = playerId
    ? (pair ?? manaTurn(4))
    : { hostMatch: null, guestMatch: null };
  const metadata = {
    inviteId,
    revision: 1,
    hostId,
    guestId,
    hostColor: hostMatch?.color ?? "white",
    hostRematches: { state: "open", indices: [] },
    guestRematches: { state: "open", indices: [] },
    automatchStateHint: null,
    eventId: null,
    eventOwned: false,
  };
  const viewer = {
    role: playerId ? "host" : "watch",
    actorUid: playerId ?? null,
    automatchOperationId: null,
  };
  const match = {
    inviteId,
    matchId: inviteId,
    revision: 1,
    hostPlayerId: hostId,
    guestPlayerId: guestId,
    hostMatch,
    guestMatch,
  };
  const base = `/invites/${inviteId}`;
  const reads = {
    [`${base}/metadata`]: { ok: true, snapshot: metadata, viewer },
    [`${base}/wagers`]: {
      ok: true,
      snapshot: { inviteId, revision: 1, wagers: {} },
    },
    [`${base}/matches/${inviteId}/snapshot`]: { ok: true, snapshot: match },
  };
  await context.route(`https://api.mons.link${base}/**`, (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    const headers = {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Headers":
        "Content-Type, Authorization, X-Mons-Data-Epoch",
      "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    };
    if (request.method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    const json =
      pathname === `${base}/bootstrap`
        ? {
            ok: true,
            schemaVersion: 1,
            metadata,
            viewer,
            hasPendingProposal: false,
            match,
          }
        : reads[pathname];
    return json ? route.fulfill({ headers, json }) : route.fallback();
  });
  return Object.keys(reads);
}

test(
  "resetting the profile on the same invite restarts the player session and frozen balance polling",
  { timeout: 30_000 },
  async () => {
    await fixture(async ({ context, open, origin }) => {
      await context.routeWebSocket("**/*", (socket) => socket.close());
      const page = await open();
      const inviteId = "profile-reset";
      const hostId = await page.evaluate(
        () => globalThis.requireSessionUser().uid,
      );
      await mockInvite(context, origin, inviteId, hostId);
      let revision = 1;
      await page.route("**/wagers/frozen/read?inventory=1", (route) => {
        if (route.request().method() === "OPTIONS") return route.fallback();
        return route.fulfill({
          headers: { "Access-Control-Allow-Origin": origin },
          json: {
            ok: true,
            playerUid: hostId,
            revision,
            frozen: { ...createEmptyMaterials(), dust: revision },
          },
        });
      });
      const app = await page.evaluateHandle(async (inviteId) => {
        const { connection, inviteClient } =
          await import("/src/connection/connection.ts");
        const { getGameControlsSnapshot } =
          await import("/src/game/gameControlsStore.ts");
        const { getCurrentRouteState } =
          await import("/src/navigation/routeState.ts");
        const { inventory } =
          await import("/src/services/availableMaterials.ts");
        const { transition } =
          await import("/src/session/AppSessionManager.ts");
        inviteClient.connectToInvite(inviteId);
        return {
          sessionId: () => getGameControlsSnapshot().context.sessionId,
          reset: () =>
            transition(getCurrentRouteState(), { resetProfileScope: true }),
          readyDust: () => {
            const context = connection.getActiveContextSnapshot();
            const balance = inventory.read();
            if (
              context?.inviteId === inviteId &&
              context.canWrite &&
              balance.frozenMaterialsStatus === "ready"
            )
              return balance.frozen.dust;
          },
        };
      }, inviteId);
      await page.waitForFunction((app) => app.readyDust() === 1, app);
      const initial = await app.evaluate((app) => app.sessionId());
      revision = 2;
      await app.evaluate((app) => app.reset());
      assert.notEqual(await app.evaluate((app) => app.sessionId()), initial);
      await page.waitForFunction((app) => app.readyDust() === 2, app);
    });
  },
);

test(
  "overlays and reconnects preserve play while a full transition discards history and late timer claims",
  { timeout: 60_000 },
  async () => {
    await fixture(async ({ context, open, origin }) => {
      await context.routeWebSocket("**/*", (socket) => socket.close());
      const page = await open();
      const inviteId = "session-invite";
      const hostId = await page.evaluate(
        () => globalThis.requireSessionUser().uid,
      );
      const { guestMatch: hostMatch, hostMatch: guestMatch } = manaTurn(4);
      hostMatch.timer = {
        state: "running",
        turnNumber: 2,
        deadlineAtMs: Date.now() - 1000,
      };
      await mockInvite(context, origin, inviteId, hostId, {
        hostMatch,
        guestMatch,
      });
      /** @type {string[]} */
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        if (
          /match-scope-counters-not-baseline|lifecycle-counter-negative/.test(
            message.text(),
          )
        )
          errors.push(message.text());
      });
      const app = await page.evaluateHandle(
        async ({ hostId, inviteId }) => {
          const { connection, inviteClient } =
            await import("/src/connection/connection.ts");
          const controller = await import("/src/game/gameController.ts");
          const { getGameControlsSnapshot } =
            await import("/src/game/gameControlsStore.ts");
          const { openEventModal, closeEventModal } =
            await import("/src/ui/event/modalState.ts");
          const { getLifecycleCounters } =
            await import("/src/lifecycle/lifecycleDiagnostics.ts");
          const { transitionToHome } =
            await import("/src/session/AppSessionManager.ts");
          const { browserServices } =
            await import("/src/connection/browserConnectionServices.ts");
          /** @type {PromiseWithResolvers<{ok: true}>} */
          const claim = Promise.withResolvers();
          let claims = 0;
          browserServices.claimMatchVictoryByTimerViaApi = (
            _request,
            _token,
            options,
          ) => {
            options?.assertCanSend?.();
            claims++;
            return claim.promise;
          };
          return {
            enter: () => inviteClient.connectToInvite(inviteId),
            reconnect: () => connection.connectToGame(hostId, inviteId, false),
            contextId: () => connection.getActiveContextSnapshot()?.contextId,
            home: () => transitionToHome(),
            openEventModal,
            closeEventModal,
            request: controller.didClickClaimVictoryByTimerButton,
            claims: () => claims,
            resolve: () => claim.resolve({ ok: true }),
            state: () => {
              const { sessionId, isGameOver } =
                getGameControlsSnapshot().context;
              return {
                sessionId,
                isGameOver,
                pendingClaim:
                  !!connection["live"]?.round().pendingTimerClaim?.dispatched,
                selected: controller.getMoveHistorySelection(),
                firstMove: controller.getFenForMoveHistoryIndex(1),
              };
            },
            counters: getLifecycleCounters,
          };
        },
        { hostId, inviteId },
      );
      const baseline = await app.evaluate((app) => app.counters());
      const state = () => app.evaluate((app) => app.state());
      const enter = async () => {
        await app.evaluate((app) => app.enter());
        await page
          .getByRole("button", { name: "Resign", exact: true })
          .waitFor();
      };
      await enter();
      const initial = await state();
      assert.ok(initial.firstMove);
      await app.evaluate((app) => app.openEventModal("tournament"));
      await page.waitForURL(`${origin}/${inviteId}?event=tournament`);
      assert.deepEqual(await state(), initial);
      await app.evaluate((app) => app.closeEventModal());
      assert.equal(await app.evaluate((app) => app.request()), true);
      await page.waitForFunction((app) => app.claims() === 1, app);
      await page
        .getByRole("button", { name: "Move History", exact: true })
        .click();
      await page.getByText("1.", { exact: true }).locator("../..").click();
      const prior = await app.evaluate((app) => app.contextId());
      await app.evaluate((app) => app.reconnect());
      await page.waitForFunction(
        ({ app, prior }) => {
          const id = app.contextId();
          return id !== undefined && id !== prior;
        },
        { app, prior },
      );
      assert.deepEqual(await state(), {
        ...initial,
        selected: 1,
        pendingClaim: true,
      });
      assert.equal(await app.evaluate((app) => app.claims()), 1);
      const selectedMove = page.locator('[aria-current="step"]');
      await selectedMove.waitFor();
      await app.evaluate((app) => app.home());
      await selectedMove.waitFor({ state: "detached" });
      const home = await state();
      assert.notEqual(home.sessionId, initial.sessionId);
      assert.equal(home.pendingClaim, false);
      assert.equal(home.selected, null);
      assert.equal(home.firstMove, null);
      const counters = await app.evaluate((app) => app.counters());
      assert.equal(counters.connectionObservers, baseline.connectionObservers);
      assert.equal(counters.boardDomListeners, baseline.boardDomListeners);
      assert.equal(counters.gameTimeouts, baseline.gameTimeouts);
      await enter();
      const reopened = await state();
      assert.notEqual(reopened.sessionId, initial.sessionId);
      assert.deepEqual(reopened, { ...initial, sessionId: reopened.sessionId });
      await app.evaluate((app) => app.resolve());
      assert.deepEqual(await state(), reopened);
      const resign = page.getByRole("button", { name: "Resign", exact: true });
      assert.equal(await resign.isVisible(), true);
      assert.equal(await app.evaluate((app) => app.request()), true);
      await resign.waitFor({ state: "hidden" });
      assert.equal(await app.evaluate((app) => app.claims()), 2);
      assert.equal((await state()).isGameOver, false);
      await page.route(
        `**/invites/${inviteId}/matches/${inviteId}/snapshot`,
        (route) =>
          route.fulfill({
            headers: { "Access-Control-Allow-Origin": origin },
            json: {
              ok: true,
              snapshot: {
                inviteId,
                matchId: inviteId,
                revision: 2,
                hostPlayerId: hostId,
                guestPlayerId: "guest",
                hostMatch: { ...hostMatch, timer: { state: "finished" } },
                guestMatch,
              },
            },
          }),
      );
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await page.waitForFunction((app) => app.state().isGameOver, app);
      assert.deepEqual(errors, []);
    });
  },
);

test(
  "resetting the same starting position terminates its pending bot worker and accepts a fresh move",
  { timeout: 30_000 },
  async () => {
    await fixture(async ({ open }) => {
      const page = await open();
      await page.route("**/automoveWorker.ts*", (route) =>
        route.fulfill({
          contentType: "text/javascript",
          body: `self.onmessage = async ({data: {id, fen}}) => {
            const response = await fetch("/__suggestion", {method: "POST", body: fen});
            if (response.status === 204) return;
            const inputs = await response.json();
            self.postMessage({type: "result", id, result: {kind: "suggestion", inputs}});
          };`,
        }),
      );
      let requests = 0;
      await page.route("**/__suggestion", (route) =>
        ++requests === 1
          ? route.fulfill({ status: 204 })
          : route.fulfill({
              json: [
                { kind: "position", position: { row: 10, column: 5 } },
                { kind: "position", position: { row: 9, column: 4 } },
              ],
            }),
      );
      const app = await page.evaluateHandle(async () => {
        const controller = await import("/src/game/gameController.ts");
        const { transitionToHome } =
          await import("/src/session/AppSessionManager.ts");
        return {
          play: controller.didClickAutomoveButton,
          reset: () => transitionToHome({ forceMatchScopeReset: true }),
          firstMove: () => controller.getFenForMoveHistoryIndex(1),
        };
      });
      const play = () =>
        Promise.all([
          page.waitForEvent("worker", (worker) =>
            worker.url().includes("automoveWorker"),
          ),
          page.waitForResponse("**/__suggestion"),
          app.evaluate((app) => app.play()),
        ]);
      const [first, pending] = await play();
      assert.equal(pending.status(), 204);
      const fen = pending.request().postData();
      assert.ok(fen);
      await Promise.all([
        first.waitForEvent("close", { timeout: 3_000 }),
        app.evaluate((app) => app.reset()),
      ]);
      assert.equal(await app.evaluate((app) => app.firstMove()), null);
      const [second, response] = await play();
      assert.notEqual(first, second);
      assert.equal(response.request().postData(), fen);
      await page
        .locator('#itemsLayer [data-asset-type="drainer"][x="400"][y="900"]')
        .waitFor();
      assert.ok(await app.evaluate((app) => app.firstMove()));
      assert.equal(requests, 2);
    });
  },
);

for (const [scenario, name] of [
  [
    "failed",
    "retrying logout after another tab replaces the session reconnects the current invite",
  ],
  [
    "concurrent",
    "ordinary concurrent logout reconnects the invite under the replacement session",
  ],
  [
    "signal",
    "superseded background logout reconnects the invite under the replacement session",
  ],
  [
    "finalizer",
    "superseded local logout finalizer reconnects the invite under the replacement session",
  ],
  [
    "late-signal",
    "late logout signal reconnects the invite under the replacement session",
  ],
]) {
  test(name, { timeout: 60_000 }, async () => {
    await fixture(async ({ context, open, origin, revoked }) => {
      const inviteId = "recovery-invite";
      await context.routeWebSocket("**/*", (socket) => socket.close());
      const readPaths = await mockInvite(context, origin, inviteId);
      const first = await open();
      /** @type {string[]} */
      const errors = [];
      first.on("pageerror", (error) => errors.push(error.message));
      await first.evaluate(async (inviteId) => {
        const { connection, inviteClient } =
          await import("/src/connection/connection.ts");
        globalThis.testSessionConnection = connection;
        inviteClient.connectToInvite(inviteId);
      }, inviteId);
      await first.waitForFunction(
        (inviteId) =>
          globalThis.testSessionConnection.getActiveContextSnapshot()
            ?.matchId === inviteId &&
          globalThis.connectionSubscriptionsForTest(
            globalThis.testSessionConnection,
          ).match !== null,
        inviteId,
      );
      const original = await first.evaluate(async () => {
        const auth = globalThis.testSessionAuth;
        await auth.flushRevocations();
        const { getWatchOnlySnapshot } =
          await import("/src/game/gameControlsStore.ts");
        return {
          uid: globalThis.requireSessionUser(auth).uid,
          sessionId: globalThis.requireSessionUser(auth).sessionId,
          watching: getWatchOnlySnapshot(),
        };
      });
      assert.equal(original.watching, true);
      const second = await open();
      await first.evaluate(async (scenario) => {
        const auth = globalThis.testSessionAuth;
        localStorage.setItem(
          "mons:data:v1:loginId",
          JSON.stringify(globalThis.requireSessionUser(auth).uid),
        );
        localStorage.setItem(
          "mons:data:v1:profileId",
          JSON.stringify("original-profile"),
        );
        const { setAuthStatusGlobally } =
          await import("/src/connection/authentication.ts");
        const { handleLogout } =
          await import("/src/ui/identity/profileUiPort.ts");
        setAuthStatusGlobally("authenticated");
        if (scenario === "failed" || scenario === "concurrent") {
          handleLogout();
        }
        if (scenario === "finalizer") {
          await globalThis.testSessionConnection.signOut();
          await auth.flushRevocations();
        }
        if (scenario !== "failed") {
          const store = globalThis.sessionStoreForTest(auth);
          const update = store.update.bind(store);
          const waitForStopped =
            scenario === "signal" || scenario === "finalizer";
          const heldOperation = scenario === "finalizer" ? 2 : 1;
          let operations = 0;
          store.update = (change) => {
            if (
              (!waitForStopped || auth.isStoppedForLogout) &&
              ++operations === heldOperation
            ) {
              return new Promise(
                /** @param {(value?: void) => void} resolve */ (resolve) => {
                  globalThis.resumeLogoutStorage = resolve;
                },
              ).then(() => update(change));
            }
            return update(change);
          };
          if (scenario === "finalizer") {
            const { performLogoutCleanupAndReload } =
              await import("/src/session/logoutOrchestrator.ts");
            void performLogoutCleanupAndReload();
          }
          return;
        }
        const restoreSessionStorage = globalThis.failSessionStorage();
        const setItem = Storage.prototype.setItem;
        globalThis.resumeLogoutStorage = () => {
          restoreSessionStorage();
          Storage.prototype.setItem = setItem;
        };
        /** @this {Storage} @param {string} key @param {string} value */
        function trackedSetItem(key, value) {
          if (key.startsWith("__mons_link_session_logout__:"))
            throw new DOMException(
              "Storage quota exhausted",
              "QuotaExceededError",
            );
          return setItem.call(this, key, value);
        }
        Storage.prototype.setItem = trackedSetItem;
      }, scenario);
      if (scenario === "failed" || scenario === "concurrent") {
        await first
          .getByRole("button", { name: "Log Out", exact: true })
          .click();
      }
      const dialog = first.getByRole("alertdialog", {
        name: "Log out failed",
      });
      const waitForStoppedLogout = () =>
        first.waitForFunction(
          () =>
            globalThis.resumeLogoutStorage &&
            globalThis.testSessionAuth.isStoppedForLogout &&
            !globalThis.connectionSubscriptionsForTest(
              globalThis.testSessionConnection,
            ).metadata &&
            !globalThis.connectionSubscriptionsForTest(
              globalThis.testSessionConnection,
            ).wagers &&
            !globalThis.connectionSubscriptionsForTest(
              globalThis.testSessionConnection,
            ).match,
        );
      if (scenario !== "signal" && scenario !== "late-signal") {
        await waitForStoppedLogout();
      }
      if (scenario === "failed") {
        await dialog.waitFor({ state: "visible" });
        assert.equal(
          await first.evaluate(() =>
            globalThis.testSessionConnection.getActiveContextSnapshot(),
          ),
          null,
        );
      } else {
        assert.equal(await dialog.count(), 0);
      }
      const secondReload = second.waitForEvent("framenavigated", {
        predicate: (frame) => frame === second.mainFrame(),
      });
      await second.evaluate(async () => {
        const { connection } = await import("/src/connection/connection.ts");
        const { performLogoutCleanupAndReload } =
          await import("/src/session/logoutOrchestrator.ts");
        await connection.signOut();
        void performLogoutCleanupAndReload();
      });
      await secondReload;
      const replacement = await second.evaluate(async () => {
        const { sessionAuth } = await import("/src/session/sessionAuth.ts");
        await sessionAuth.signInAnonymously();
        await sessionAuth.flushRevocations();
        localStorage.setItem("new-session-marker", "preserve");
        return {
          uid: globalThis.requireSessionUser(sessionAuth).uid,
          sessionId: globalThis.requireSessionUser(sessionAuth).sessionId,
        };
      });
      assert.notEqual(replacement.uid, original.uid);
      if (scenario === "signal") {
        await waitForStoppedLogout();
      } else if (scenario === "late-signal") {
        await first.waitForFunction(() => globalThis.resumeLogoutStorage);
        assert.equal(
          await first.evaluate(
            () => globalThis.testSessionAuth.isStoppedForLogout,
          ),
          false,
        );
      }
      const firstReload = first.waitForEvent("framenavigated", {
        predicate: (frame) => frame === first.mainFrame(),
      });
      const resumedReads = readPaths.map((path) =>
        first.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === path &&
            response.request().method() === "GET" &&
            response.status() === 200,
        ),
      );
      await first.evaluate(() => {
        if (!globalThis.resumeLogoutStorage)
          throw new Error("fixture-logout-resume-missing");
        globalThis.resumeLogoutStorage();
      });
      if (scenario === "failed") {
        await dialog
          .getByRole("button", { name: "Retry Log Out", exact: true })
          .click();
      }
      await firstReload;
      await Promise.all(resumedReads);
      await first.evaluate(async () => {
        const { connection } = await import("/src/connection/connection.ts");
        globalThis.testSessionConnection = connection;
      });
      await first.waitForFunction(
        (inviteId) =>
          globalThis.testSessionConnection.getActiveContextSnapshot()
            ?.matchId === inviteId &&
          Boolean(
            globalThis.connectionSubscriptionsForTest(
              globalThis.testSessionConnection,
            ).metadata,
          ) &&
          Boolean(
            globalThis.connectionSubscriptionsForTest(
              globalThis.testSessionConnection,
            ).wagers,
          ) &&
          Boolean(
            globalThis.connectionSubscriptionsForTest(
              globalThis.testSessionConnection,
            ).match,
          ),
        inviteId,
      );
      const restored = await first.evaluate(async () => {
        const { sessionAuth } = await import("/src/session/sessionAuth.ts");
        const { getWatchOnlySnapshot } =
          await import("/src/game/gameControlsStore.ts");
        const { getCurrentRouteState } =
          await import("/src/navigation/routeState.ts");
        await globalThis.requireSessionUser(sessionAuth).getIdToken(true);
        return {
          uid: globalThis.requireSessionUser(sessionAuth).uid,
          sessionId: globalThis.requireSessionUser(sessionAuth).sessionId,
          contextUid: globalThis.connectionLoginUidForTest(
            globalThis.testSessionConnection,
          ),
          stopped: sessionAuth.isStoppedForLogout,
          inviteId: getCurrentRouteState().inviteId,
          watching: getWatchOnlySnapshot(),
          marker: localStorage.getItem("new-session-marker"),
        };
      });
      assert.deepEqual(restored, {
        ...replacement,
        contextUid: replacement.uid,
        stopped: false,
        inviteId,
        watching: true,
        marker: "preserve",
      });
      assert.equal(revoked.has(original.sessionId), true);
      assert.equal(revoked.has(replacement.sessionId), false);
      assert.deepEqual(errors, []);
    });
  });
}
