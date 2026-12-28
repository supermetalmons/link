import assert from "node:assert/strict";
import { browserTest as test } from "./support/browserTest.ts";
import {
  bootstrap,
  deferred,
  fen,
  guestId,
  hostId,
  inviteId,
  jsonRecord,
  match,
  metadata,
  present,
  record,
  viewer,
  withinDeadline,
} from "./support/gameData.ts";
import { benchmark, fixture } from "./support/gameFixture.ts";
import {
  assertBoardAcceptsInput,
  canWagerInCurrentGame,
  rateLimitedBootstrap,
  readReplacementState,
  revokeNextRefresh,
  waitForSilentRetry,
} from "./support/gameActions.ts";
import { timerMatch, whiteOpening } from "./support/matchScenarios.ts";

/** @param {import("playwright").Page} page */
async function revokeLoadingSession(page) {
  await revokeNextRefresh(page);
  await page.evaluate(async () => {
    const { sessionAuth } = await import("/src/session/sessionAuth.ts");
    const user = sessionAuth.currentUser;
    if (!user) throw new Error("missing initial login");
    try {
      await user.getIdToken(true);
    } catch (error) {
      if (
        sessionAuth.currentUser !== user &&
        error instanceof Error &&
        "code" in error &&
        error.code === "session-revoked"
      )
        return;
      throw error;
    }
    throw new Error("expected the fixture session to be revoked");
  });
}

for (const { state, optimistic, blackHost, spectator } of [
  { state: "after an optimistic move", optimistic: true },
  { state: "on the opponent's turn", blackHost: true },
  { state: "while watching", spectator: true },
]) {
  test(
    `a replacement spectator receives live moves without input when the session is revoked ${state}`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      const sent = deferred();
      let submissions = 0;
      await fixture(
        async ({
          page,
          coreSocketsReady,
          nextMatchSocket,
          publishMatch,
          requests,
          resources,
        }) => {
          await withinDeadline(coreSocketsReady);
          const drainer = (/** @type {number} */ x, /** @type {number} */ y) =>
            page.locator(
              `#itemsLayer [data-asset-type="drainer"][x="${x}"][y="${y}"]`,
            );
          if (optimistic) {
            await assertBoardAcceptsInput(page);
            await page.locator('.board-rect[x="400"][y="900"]').click();
            await withinDeadline(sent.promise, 3000);
            await drainer(400, 900).waitFor();
          } else {
            await page
              .getByRole("button", {
                name: blackHost ? "Resign" : "Watching",
                exact: true,
              })
              .waitFor();
            await drainer(500, blackHost ? 0 : 1000).waitFor();
          }
          const url = page.url();
          const spectatorUid = "w".repeat(28);
          const ready = nextMatchSocket(spectatorUid);
          await revokeLoadingSession(page);
          await withinDeadline(ready, 3000);
          await page.getByRole("button", { name: "Watching" }).waitFor();
          assert.equal(page.url(), url);
          const recovered = await readReplacementState(page);
          assert.equal(recovered.uid, spectatorUid);
          assert.equal(recovered.loginUid, spectatorUid);
          assert.equal(recovered.context.canWrite, false);
          assert.equal(await drainer(500, 1000).count(), 1);
          assert.equal(await drainer(400, 900).count(), 0);
          for (const name of [
            "Undo",
            "Bot",
            "Resign",
            "Timer",
            "Voice Reaction",
          ])
            assert.equal(
              await page.getByRole("button", { name, exact: true }).count(),
              0,
            );
          const opening = whiteOpening(["l10,5;l9,5"]);
          publishMatch({
            revision: 2,
            ...(blackHost ? { guestMatch: opening } : { hostMatch: opening }),
          });
          await drainer(500, 900).waitFor({ timeout: 3000 });
          assert.equal(submissions, optimistic ? 1 : 0);
          assert.ok(
            !resources.some((path) => path.endsWith("/automoveWorker.ts")),
          );
          assert.ok(
            !requests.some(
              ({ path }) =>
                path === "/invites/join" || path === "/matches/move",
            ),
          );
        },
        {
          healthyCoreSockets: true,
          spectator: !!spectator,
          ...(blackHost
            ? {
                initialMetadata: { hostColor: "black" },
                initialMatch: {
                  hostMatch: record("black"),
                  guestMatch: record("white"),
                },
              }
            : {}),
          onMove() {
            submissions++;
            sent.resolve();
          },
        },
      );
    },
  );
}

test(
  "both tabs recover as spectators when a revoked session clears before its replacement arrives",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({
        page,
        context,
        coreSocketsReady,
        nextMatchSocket,
        requests,
      }) => {
        await withinDeadline(coreSocketsReady);
        const other = await context.newPage();
        const ready = nextMatchSocket();
        await other.goto(page.url(), { waitUntil: "commit" });
        await withinDeadline(ready);
        for (const tab of [page, other])
          await tab
            .getByRole("button", { name: "Resign", exact: true })
            .waitFor();
        const initial = await readReplacementState(page);
        assert.equal(
          (await readReplacementState(other)).sessionId,
          initial.sessionId,
        );

        const requested = deferred();
        const release = deferred();
        await page.route("**/auth/session/anonymous*", async (route) => {
          if (route.request().method() === "POST") {
            requested.resolve();
            await release.promise;
          }
          await route.fallback();
        });
        const spectatorUid = "w".repeat(28);
        const replacementReady = nextMatchSocket(spectatorUid);
        try {
          await revokeLoadingSession(page);
          await withinDeadline(requested.promise, 3000);
          const detached = await other.evaluateHandle(async () => {
            const { sessionAuth } = await import("/src/session/sessionAuth.ts");
            const { connection } =
              await import("/src/connection/connection.ts");
            return () =>
              sessionAuth.currentUser === null &&
              connection.getActiveContextSnapshot() === null;
          });
          await other.waitForFunction((check) => check(), detached);
        } finally {
          release.resolve();
        }

        await withinDeadline(replacementReady, 3000);
        const sessionIds = await Promise.all(
          [page, other].map(async (tab) => {
            await tab
              .getByRole("button", { name: "Watching" })
              .waitFor({ timeout: 3000 });
            const recovered = await readReplacementState(tab);
            assert.equal(recovered.uid, spectatorUid);
            assert.equal(recovered.loginUid, spectatorUid);
            assert.equal(recovered.context.canWrite, false);
            assert.notEqual(recovered.sessionId, initial.sessionId);
            return recovered.sessionId;
          }),
        );
        assert.equal(sessionIds[0], sessionIds[1]);
        assert.equal(
          requests.filter(({ path }) => path === "/auth/session/anonymous")
            .length,
          1,
        );
        assert.ok(!requests.some(({ path }) => path === "/invites/join"));
      },
      { sessionMode: "restored", healthyCoreSockets: true },
    );
  },
);

test(
  "a detached spectator recovers live updates when the sign-in role lookup exhausts retries",
  {
    smoke: true,
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({
        page,
        coreSocketsReady,
        nextMatchSocket,
        publishMatch,
        requests,
      }) => {
        await withinDeadline(coreSocketsReady);
        await page.getByRole("button", { name: "Watching" }).waitFor();
        const initial = await readReplacementState(page);
        const ready = nextMatchSocket();
        await page.evaluate(async () => {
          const { connection } = await import("/src/connection/connection.ts");
          const { handleFreshlySignedInProfileInGameIfNeeded } =
            await import("/src/game/gameController.ts");
          connection.detachFromMatchSession();
          handleFreshlySignedInProfileInGameIfNeeded();
        });
        await withinDeadline(ready);
        assert.equal(
          requests.filter(({ path }) => path === "/invites/role/read").length,
          3,
        );
        const recovered = await readReplacementState(page);
        assert.equal(recovered.sessionId, initial.sessionId);
        assert.equal(recovered.loginUid, initial.loginUid);
        publishMatch({ revision: 2, hostMatch: whiteOpening(["l10,5;l9,5"]) });
        await page
          .locator('#itemsLayer [data-asset-type="drainer"][x="500"][y="900"]')
          .waitFor({ timeout: 3000 });
        assert.equal(
          await page.getByRole("button", { name: "Watching" }).count(),
          1,
        );
        assert.ok(!requests.some(({ path }) => path === "/invites/join"));
      },
      {
        healthyCoreSockets: true,
        spectator: true,
        holdExtras: false,
        inviteId: "auto_role_recovery",
      },
    );
  },
);

test(
  "a failed switch from spectator to guest shows the reload message",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady }) => {
        await withinDeadline(coreSocketsReady);
        const watching = page.getByRole("button", { name: "Watching" });
        await watching.waitFor();
        const headers = { "Access-Control-Allow-Origin": "*" };
        const guest = { ...viewer, role: "guest", actorUid: guestId };
        await page.route(`**/invites/${inviteId}/metadata`, (route) =>
          route.fulfill({
            headers,
            json: { ok: true, snapshot: metadata, viewer: guest },
          }),
        );
        await page.route(`**/invites/${inviteId}/bootstrap*`, (route) =>
          route.fulfill({
            status: 409,
            headers,
            json: {
              ok: false,
              error: "failed-precondition",
              message: "match-invalid",
            },
          }),
        );
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
        await page
          .getByText("Couldn't load this game. Reload to try again.", {
            exact: true,
          })
          .waitFor({ timeout: 3_000 });
        assert.equal(await watching.count(), 0);
      },
      { spectator: true, healthyCoreSockets: true, holdExtras: false },
    );
  },
);

for (const spectator of [true, false]) {
  test(
    `a ${spectator ? "spectator" : "host"} switching to guest waits for the host record before gaining player controls`,
    { skip: benchmark, timeout: 60_000 },
    async () => {
      await fixture(
        async ({ page, coreSocketsReady, nextMatchSocket, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          const previous = page.getByRole("button", {
            name: spectator ? "Watching" : "Timer",
            exact: true,
          });
          const resign = page.getByRole("button", {
            name: "Resign",
            exact: true,
          });
          const voice = page.getByRole("button", { name: "Voice Reaction" });
          await previous.waitFor();
          const headers = { "Access-Control-Allow-Origin": "*" };
          const guest = { ...viewer, role: "guest", actorUid: guestId };
          await page.route(`**/invites/${inviteId}/metadata`, (route) =>
            route.fulfill({
              headers,
              json: { ok: true, snapshot: metadata, viewer: guest },
            }),
          );
          await page.route(`**/invites/${inviteId}/bootstrap*`, (route) =>
            route.fulfill({
              headers,
              json: {
                ...bootstrap,
                viewer: guest,
                match: { ...match, revision: 2, hostMatch: null },
              },
            }),
          );
          const ready = nextMatchSocket();
          await page.evaluate(() => window.dispatchEvent(new Event("online")));
          await withinDeadline(ready);
          await previous.waitFor({ state: "hidden" });
          assert.equal(
            await page.getByRole("button", { name: /^(Bot|Undo)$/ }).count(),
            0,
          );
          assert.equal(await resign.count(), 0);
          assert.equal(await voice.count(), 0);
          if (!process.env.MONS_LOADING_BUILD)
            assert.equal(await canWagerInCurrentGame(page), false);

          publishMatch({
            revision: 3,
            hostMatch: spectator ? record("white") : timerMatch().hostMatch,
          });
          await resign.waitFor();
          await voice.waitFor();
          assert.equal(await resign.isEnabled(), true);
          assert.equal(await voice.isEnabled(), true);
          if (!process.env.MONS_LOADING_BUILD)
            assert.equal(await canWagerInCurrentGame(page), true);
        },
        {
          spectator,
          initialSessionUid: "s".repeat(28),
          initialMatch: spectator ? {} : timerMatch(),
          healthyCoreSockets: true,
          holdMatchSnapshots: true,
          holdExtras: false,
        },
      );
    },
  );
}

test(
  "replacing the same login during manual join restores Join Game without replaying the click",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    const uid = "s".repeat(28);
    await fixture(
      async ({ page, metadataSocketReady, registerSession, requests }) => {
        await withinDeadline(metadataSocketReady);
        const join = page.getByRole("button", {
          name: "Join Game",
          exact: true,
        });
        const started = deferred();
        const release = deferred();
        await page.route(
          `**/invites/${inviteId}/bootstrap*`,
          async (route) => {
            started.resolve();
            await release.promise;
            await route.fallback();
          },
          { times: 1 },
        );
        try {
          await join.click();
          await withinDeadline(started.promise);
          assert.equal(await join.count(), 0);
          const sessionId = crypto.randomUUID();
          registerSession(sessionId, uid);
          await page.evaluate(async (sessionId) => {
            const { sessionAuth } = await import("/src/session/sessionAuth.ts");
            const path = "/test/fixtures/loadingGlobals.ts";
            const { loadingSessionStore } =
              /** @type {typeof import("./fixtures/loadingGlobals.ts")} */ (
                await import(path)
              );
            await loadingSessionStore(sessionAuth).update((state) => {
              if (!state.session) throw new Error("missing fixture session");
              return {
                ...state,
                revision: state.revision + 1,
                generation: crypto.randomUUID(),
                session: { ...state.session, sessionId },
              };
            });
            await sessionAuth.reconcile();
          }, sessionId);
          await join.waitFor({ timeout: 5_000 });
          assert.equal(await join.isEnabled(), true);
          assert.ok(!requests.some(({ path }) => path === "/invites/join"));
        } finally {
          release.resolve();
        }
      },
      {
        initialSessionUid: uid,
        paired: false,
        spectator: true,
        healthyCoreSockets: true,
        holdExtras: false,
      },
    );
  },
);

test(
  "a failed manual join restores Join Game while the guest slot is open",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, requests }) => {
        const join = page.getByRole("button", {
          name: "Join Game",
          exact: true,
        });
        const attempted = page.waitForResponse(
          (res) =>
            new URL(res.url()).pathname === "/invites/join" &&
            res.request().method() === "POST",
        );
        await join.click();
        assert.equal((await attempted).status(), 503);
        await page
          .getByRole("button", { name: /^(Watching|Join Game)$/ })
          .waitFor();
        assert.equal(await join.count(), 1);
        assert.equal(await join.isEnabled(), true);
        assert.equal(
          requests.filter(({ path }) => path.endsWith("/bootstrap")).length,
          2,
        );
        assert.equal(
          await page
            .getByRole("button", { name: "Watching", exact: true })
            .count(),
          0,
        );
      },
      { paired: false, spectator: true, holdExtras: false },
    );
  },
);

test(
  "a filled invitation hides Join Game before and during a rate-limited switch to watching",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({
        page,
        metadataSocketReady,
        publishMetadata,
        liveRequested,
        requests,
      }) => {
        await withinDeadline(metadataSocketReady);
        const join = page.getByRole("button", {
          name: "Join Game",
          exact: true,
        });
        await join.waitFor();
        const bootstrapPath = `**/invites/${inviteId}/bootstrap*`;
        await page.route(bootstrapPath, (route) =>
          route.fulfill({
            headers: { "Access-Control-Allow-Origin": "*" },
            json: {
              ...bootstrap,
              metadata: { ...metadata, revision: 2 },
              viewer: { ...viewer, role: "watch", actorUid: null },
              match: { ...match, revision: 2, guestMatch: null },
            },
          }),
        );
        /** @type {PromiseWithResolvers<import("playwright").Route>} */
        const pending = Promise.withResolvers();
        await page.route(bootstrapPath, (route) => pending.resolve(route), {
          times: 1,
        });
        publishMetadata({ revision: 2, guestId });
        const request = await withinDeadline(pending.promise);
        await page.evaluate(() => new Promise(requestAnimationFrame));
        assert.equal(await join.count(), 0);
        const limited = waitForSilentRetry(page);
        await request.fulfill(rateLimitedBootstrap(10));
        await limited;
        assert.equal(await join.isVisible(), false);
        await page.clock.fastForward(10_000);
        await withinDeadline(liveRequested);
        await page.getByRole("button", { name: "Watching" }).waitFor();
        assert.equal(await join.count(), 0);
        assert.ok(!requests.some(({ path }) => path === "/invites/join"));
      },
      {
        beforeNavigate: (page) => page.clock.install(),
        paired: false,
        spectator: true,
        healthyCoreSockets: true,
        holdMatchSnapshots: true,
      },
    );
  },
);

for (const [outcome, name] of Object.entries({
  open: "a rate-limited join silently restores the open invitation",
  missing: "a rate-limited join stops retrying when the invitation disappears",
  host: "a rate-limited join recovers silently when a linked account becomes the host",
})) {
  test(name, { skip: benchmark, timeout: 60_000 }, async () => {
    await fixture(
      async ({ page, requests }) => {
        const join = page.getByRole("button", {
          name: "Join Game",
          exact: true,
        });
        const bootstrapPath = `**/invites/${inviteId}/bootstrap*`;
        await join.waitFor();
        await page.route(
          bootstrapPath,
          (route) => route.fulfill(rateLimitedBootstrap(10)),
          { times: 1 },
        );
        await Promise.all([waitForSilentRetry(page), join.click()]);
        assert.equal(await join.isVisible(), false);
        const headers = { "Access-Control-Allow-Origin": "*" };
        const snapshot = { ...metadata, guestId: null };
        let metadataReads = 0;
        await page.route(`**/invites/${inviteId}/metadata`, (route) => {
          metadataReads++;
          if (outcome === "open") return route.fallback();
          if (outcome === "missing")
            return route.fulfill({
              status: 404,
              headers,
              json: { ok: false, error: "not-found" },
            });
          return route.fulfill({
            headers,
            json: { ok: true, snapshot, viewer },
          });
        });
        if (outcome === "host")
          await page.route(bootstrapPath, (route) =>
            route.fulfill({
              headers,
              json: {
                ...bootstrap,
                metadata: snapshot,
                match: { ...match, guestPlayerId: null, guestMatch: null },
              },
            }),
          );
        await page.clock.fastForward(10_000);
        if (outcome === "missing") {
          await page.getByText("Game not found.", { exact: true }).waitFor();
          await page.clock.fastForward(10_000);
          assert.equal(
            requests.some(({ path }) => path.endsWith("/bootstrap")),
            false,
          );
          if (!process.env.MONS_LOADING_BUILD)
            assert.equal(
              await page.evaluate(async () => {
                const { connection } =
                  await import("/src/connection/connection.ts");
                return connection.getActiveContextSnapshot();
              }),
              null,
            );
        } else if (outcome === "host") {
          await page
            .getByRole("button", { name: "Copy Link", exact: true })
            .waitFor();
        } else {
          await join.waitFor();
          assert.equal(await join.isEnabled(), true);
        }
        assert.equal(metadataReads, 1);
        assert.equal(
          await page.getByText(/Couldn't load this game/).count(),
          0,
        );
        assert.equal(
          requests.some(({ path }) => path === "/invites/join"),
          false,
        );
      },
      {
        beforeNavigate: (page) => page.clock.install(),
        paired: false,
        spectator: true,
        healthyCoreSockets: true,
      },
    );
  });
}

test(
  "an unjoined host settles the waiting view without enabling game input",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page }) => {
        await page.waitForFunction(
          () =>
            performance.getEntriesByName("main-game:initial-view-ready")
              .length > 0,
        );
        assert.equal(
          await page.evaluate(
            () =>
              performance.getEntriesByName("main-game:interaction-ready")
                .length,
          ),
          0,
        );
      },
      { paired: false },
    );
  },
);

test(
  "an unjoined host keeps sharing during a retry and loses it when the invite is missing",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({ page }) => {
        const copy = page.getByRole("button", {
          name: "Copy Link",
          exact: true,
        });
        const share = page.getByRole("button", { name: "Share", exact: true });
        await copy.waitFor();
        await share.waitFor();
        await page.route(`**/invites/${inviteId}/bootstrap*`, (route) =>
          route.fulfill(rateLimitedBootstrap(10)),
        );
        const limited = waitForSilentRetry(page);
        await page.evaluate(
          async ({ hostId, inviteId }) => {
            const { connection } =
              await import("/src/connection/connection.ts");
            connection.connectToGame(hostId, inviteId, false);
          },
          { hostId, inviteId },
        );
        await limited;
        assert.equal(await copy.isEnabled(), true);
        assert.equal(await share.isEnabled(), true);
        await page.route(`**/invites/${inviteId}/metadata`, (route) =>
          route.fulfill({
            status: 404,
            headers: { "Access-Control-Allow-Origin": "*" },
            json: { ok: false, error: "not-found" },
          }),
        );
        await page.clock.fastForward(10_000);
        await page.getByText("Game not found.", { exact: true }).waitFor();
        assert.equal(await copy.count(), 0);
        assert.equal(await share.count(), 0);
      },
      {
        beforeNavigate: (page) => page.clock.install(),
        paired: false,
        healthyCoreSockets: true,
        holdExtras: false,
      },
    );
  },
);

for (const {
  name,
  sessionMode,
  initialSessionStatus,
  uiReadyBeforeReplacement = false,
} of /** @type {{name: string, sessionMode: "fresh" | "restored", initialSessionStatus: number, uiReadyBeforeReplacement?: boolean}[]} */ ([
  {
    name: "a session replaced before board assets load fetches its own game",
    sessionMode: "restored",
    initialSessionStatus: 200,
  },
  {
    name: "a fresh anonymous session replacement stays playable after the old create succeeds",
    sessionMode: "fresh",
    initialSessionStatus: 200,
  },
  {
    name: "a fresh anonymous session replacement stays playable after the old create fails",
    sessionMode: "fresh",
    initialSessionStatus: 503,
  },
  {
    name: "an initialized UI keeps an anonymous session replacement playable after the old create succeeds",
    sessionMode: "fresh",
    initialSessionStatus: 200,
    uiReadyBeforeReplacement: true,
  },
  {
    name: "an initialized UI keeps an anonymous session replacement playable after the old create fails",
    sessionMode: "fresh",
    initialSessionStatus: 503,
    uiReadyBeforeReplacement: true,
  },
])) {
  test(
    name,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      await fixture(
        async ({
          page,
          registerSession,
          requests,
          bootstrapRequested,
          bootstrapGate,
          sessionBootstrapGate,
          selectedAssetsRequested,
          assetsGate,
        }) => {
          await withinDeadline(
            Promise.all([
              bootstrapRequested.promise,
              selectedAssetsRequested.promise,
            ]),
          );
          assert.equal(await page.locator("#monsboard").count(), 0);
          if (uiReadyBeforeReplacement) {
            assetsGate.resolve();
            await page.waitForFunction(
              () =>
                performance.getEntriesByName("main-game:route-prepared")
                  .length > 0,
            );
            assert.equal(await page.locator("#monsboard").count(), 1);
            assert.equal(await page.locator("#itemsLayer .item").count(), 0);
            assert.equal(
              requests.filter(({ path }) => path.endsWith("/bootstrap")).length,
              0,
            );
          }
          const replacementId = crypto.randomUUID();
          registerSession(replacementId, hostId);
          const replacementRead = page.waitForRequest(
            (request) =>
              request.method() === "GET" &&
              new URL(request.url()).pathname ===
                `/invites/${inviteId}/bootstrap`,
          );
          await page.evaluate(
            async ({ replacementId, uid, sessionMode }) => {
              const { sessionAuth } =
                await import("/src/session/sessionAuth.ts");
              const previous = sessionAuth.currentUser;
              if (sessionMode === "fresh" && previous !== null)
                throw new Error(
                  "anonymous-user-published-before-create-response",
                );
              const probePath = "/test/fixtures/loadingGlobals.ts";
              const { loadingOriginalSessionRequest, loadingSessionStore } =
                /** @type {typeof import("./fixtures/loadingGlobals.ts")} */ (
                  await import(probePath)
                );
              const originalRequest = loadingOriginalSessionRequest(
                sessionAuth,
                sessionMode,
              );
              if (!originalRequest)
                throw new Error("original-session-request-missing");
              globalThis.oldSessionRequestSettled = false;
              const settled = () => {
                globalThis.oldSessionRequestSettled = true;
              };
              void originalRequest.then(settled, settled);
              await loadingSessionStore(sessionAuth).update((state) => ({
                ...state,
                revision: state.revision + 1,
                generation: crypto.randomUUID(),
                session: {
                  sessionId: replacementId,
                  uid,
                  refreshSecret: "c".repeat(42) + "A",
                  revokeSecret: "d".repeat(42) + "A",
                },
              }));
              await sessionAuth.reconcile();
              if (sessionAuth.currentUser === previous)
                throw new Error("session-object-was-not-replaced");
            },
            { replacementId, uid: hostId, sessionMode },
          );
          assetsGate.resolve();
          const request = await replacementRead;
          const claims = jsonRecord(
            JSON.parse(
              Buffer.from(
                present(present(request.headers().authorization).split(".")[1]),
                "base64url",
              ).toString("utf8"),
            ),
          );
          assert.equal(claims.sid, replacementId);
          assert.equal(claims.sub, hostId);
          bootstrapGate.resolve();
          await assertBoardAcceptsInput(page);
          const before = await readReplacementState(page);
          assert.equal(before.sessionId, replacementId);
          assert.equal(before.tokenSessionId, replacementId);
          assert.equal(before.uid, hostId);
          assert.equal(before.loginUid, hostId);
          assert.equal(before.actorUid, hostId);
          assert.equal(before.context.canWrite, true);
          assert.equal(before.color, "white");
          assert.equal(before.fen, fen);
          assert.equal(before.canPlay, true);
          assert.equal(
            await page.evaluate(() => globalThis.oldSessionRequestSettled),
            false,
          );
          const completed = page.waitForResponse((response) => {
            const url = new URL(response.url());
            return (
              url.pathname ===
                `/auth/session/${sessionMode === "fresh" ? "anonymous" : "refresh"}` &&
              url.searchParams.has("bootstrapInviteId")
            );
          });
          sessionBootstrapGate.resolve();
          const oldResponse = await completed;
          assert.equal(oldResponse.status(), initialSessionStatus);
          await page.waitForFunction(
            () => globalThis.oldSessionRequestSettled === true,
          );
          assert.deepEqual(await readReplacementState(page), before);
          await page.evaluate(async () => {
            const { didClickOutsideBoard } =
              await import("/src/game/gameController.ts");
            didClickOutsideBoard();
          });
          assert.equal(await page.locator("#highlightsLayer > *").count(), 0);
          await assertBoardAcceptsInput(page);
          assert.equal(
            requests.filter(({ path }) => path.endsWith("/bootstrap")).length,
            1,
          );
          assert.equal(
            requests.filter(({ path }) => path.startsWith("/auth/session/"))
              .length,
            2,
          );
        },
        {
          holdBootstrap: true,
          holdSessionBootstrap: true,
          holdAssets: true,
          sessionMode,
          initialSessionUid: sessionMode === "fresh" ? guestId : hostId,
          initialSessionStatus,
          initialSessionGame:
            sessionMode === "fresh"
              ? {
                  ...bootstrap,
                  viewer: {
                    role: "guest",
                    actorUid: guestId,
                    automatchOperationId: null,
                  },
                }
              : undefined,
        },
      );
    },
  );
}
