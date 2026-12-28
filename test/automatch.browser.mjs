import {
  canonicalNavigationGame,
  canonicalProfile,
} from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import { browserTest as test } from "./support/browserTest.ts";
import { Game } from "mons-rules";
import { getNavigationSortBucket } from "@mons/shared/navigation";
import { BOARD_GRID_SIZE } from "../src/game/boardSquareTypes.ts";
import { applicationStorageKey } from "../src/session/applicationDataStorage.ts";
import { getOutsideTapDismissThresholdMs } from "../src/ui/controls/controlTiming.ts";
import {
  deferred,
  fen,
  guestId,
  hostId,
  present,
  record,
  withinDeadline,
} from "./support/gameData.ts";
import { benchmark, fixture } from "./support/gameFixture.ts";
import {
  assertBoardAcceptsInput,
  navigateWithinApp,
  rateLimitedBootstrap,
} from "./support/gameActions.ts";
import { mockWagerPlayer } from "./support/profileScenarios.ts";

/** @param {import("playwright").Page} page */
async function holdAutomatchStart(page, { fail = false } = {}) {
  const started = deferred();
  const release = deferred();
  await page.route("**/automatch/start**", async (route) => {
    if (route.request().method() === "POST") {
      started.resolve();
      await release.promise;
      if (fail) return route.abort();
    }
    await route.fallback();
  });
  return { started: started.promise, release: release.resolve };
}

/** @param {import("playwright").Page} page */
async function startAutomatchAndWaitForGame(page) {
  const readyCount = await page.evaluate(
    () => performance.getEntriesByName("main-game:interaction-ready").length,
  );
  await page.getByRole("button", { name: "Automatch", exact: true }).click();
  await page.waitForFunction(
    (count) =>
      performance.getEntriesByName("main-game:interaction-ready").length >
      count,
    readyCount,
  );
}

test(
  "Back restores one playable grid after repeated failed automatch handoffs",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({ page, requests, coreSocketsReady }) => {
        const automatch = page.getByRole("button", {
          name: "Automatch",
          exact: true,
        });
        await automatch.waitFor();
        const cells = page.locator("#itemsLayer .board-rect");
        const cellCount = BOARD_GRID_SIZE ** 2;
        assert.equal(await cells.count(), cellCount);
        const readLayout = await page.evaluateHandle(
          () => () =>
            Array.from(
              document.querySelectorAll("#board-grid > rect"),
              (tile) => tile.getAttribute("fill"),
            ),
        );
        const homeLayout = await readLayout.evaluate((read) => read());
        assert.equal(homeLayout.length, cellCount);
        const start = await holdAutomatchStart(page);
        const failedHandoffs = 2;
        for (let attempt = 0; attempt < failedHandoffs; attempt++) {
          const failed = await page.evaluateHandle(async () => {
            const { storage } = await import("/src/utils/storage.ts");
            const { isTransitionInProgress } =
              await import("/src/session/AppSessionManager.ts");
            const original = storage.getBotAutomoveMode;
            let failures = 0;
            storage.getBotAutomoveMode = (fallback) => {
              if (window.location.pathname !== "/auto_loading")
                return original(fallback);
              if (++failures === 2) storage.getBotAutomoveMode = original;
              throw new Error("fixture-controller-construction-failed");
            };
            return () => failures === 2 && !isTransitionInProgress();
          });
          await automatch.click();
          if (attempt === 0) {
            try {
              await withinDeadline(start.started);
              await page.waitForFunction(
                ({ read, initial }) =>
                  read().some((fill, i) => fill !== initial[i]),
                { read: readLayout, initial: homeLayout },
              );
            } finally {
              start.release();
            }
          }
          await page.waitForFunction((done) => done(), failed);
          assert.equal(await cells.count(), 0);
          assert.deepEqual(
            await readLayout.evaluate((read) => read()),
            homeLayout,
          );
          await page.goBack();
          await page.getByRole("button", { name: "New Link Game" }).waitFor();
          assert.equal(new URL(page.url()).pathname, "/");
          assert.equal(
            await page.getByRole("button", { name: "Automatching" }).count(),
            0,
          );
          assert.equal(
            await page.getByRole("button", { name: "Cancel" }).count(),
            0,
          );
          assert.equal(await automatch.isEnabled(), true);
          assert.equal(await cells.count(), cellCount);
        }
        await assertBoardAcceptsInput(page);
        await automatch.click();
        await withinDeadline(coreSocketsReady);
        assert.equal(new URL(page.url()).pathname, "/auto_loading");
        assert.equal(
          requests.filter(({ path }) => path === "/automatch/start").length,
          failedHandoffs + 1,
        );
        assert.equal(await cells.count(), cellCount);
      },
      {
        inviteId: "auto_loading",
        startFromHome: true,
        paired: false,
        healthyCoreSockets: true,
      },
    );
  },
);

for (const status of [200, 503]) {
  test(
    `automatch failure (HTTP ${status}) restores a playable lobby and permits retry`,
    { skip: benchmark, timeout: 60_000 },
    async () => {
      await fixture(
        async ({ page, requests }) => {
          const automatch = page.getByRole("button", {
            name: "Automatch",
            exact: true,
          });
          let failedOperation = "";
          await page.route("**/automatch/start**", (route) => {
            if (route.request().method() !== "POST") return route.fallback();
            failedOperation =
              new URL(route.request().url()).searchParams.get("operationId") ??
              "";
            return route.fulfill({
              status,
              headers: {
                "Access-Control-Allow-Origin": new URL(page.url()).origin,
              },
              json:
                status === 200
                  ? { ok: false }
                  : { ok: false, error: "unavailable", message: "Try again" },
            });
          });
          await automatch.click();
          await page
            .getByRole("button", { name: "New Link Game" })
            .waitFor({ timeout: 5000 });
          assert.equal(await automatch.isEnabled(), true);
          await assertBoardAcceptsInput(page);
          await page.unroute("**/automatch/start**");
          await startAutomatchAndWaitForGame(page);
          assert.equal(new URL(page.url()).pathname, "/auto_loading");
          const retry = present(
            requests.find(({ path }) => path === "/automatch/start"),
          );
          const retryOperation = new URLSearchParams(retry.query).get(
            "operationId",
          );
          assert.ok(failedOperation && retryOperation);
          assert.equal(retryOperation === failedOperation, status === 503);
        },
        {
          inviteId: "auto_loading",
          startFromHome: true,
          healthyCoreSockets: true,
        },
      );
    },
  );
}

for (const sessionMode of /** @type {const} */ (["fresh", "restored"])) {
  test(
    `Cancel during automatch startup restores a playable lobby without a canceled metadata update (${sessionMode} session)`,
    { skip: benchmark, timeout: 60_000 },
    async () => {
      const releaseIdentity = deferred();
      const username = "RestoredPlayer";
      await fixture(
        async ({ page }) => {
          const start = await holdAutomatchStart(page);
          const canceling = deferred();
          const releaseCancel = deferred();
          const automatch = page.getByRole("button", {
            name: "Automatch",
            exact: true,
          });
          await page.route("**/automatch/cancel**", async (route) => {
            if (route.request().method() !== "POST") return route.fallback();
            canceling.resolve();
            await releaseCancel.promise;
            await route.fulfill({
              headers: {
                "Access-Control-Allow-Origin": new URL(page.url()).origin,
              },
              json: { ok: true },
            });
          });
          try {
            await automatch.click();
            await withinDeadline(start.started);
            await page.evaluate(() => {
              const now = Date.now;
              Date.now = () => now() + 10_001;
              window.dispatchEvent(new Event("focus"));
              Date.now = now;
            });
            await page
              .getByRole("button", { name: "Cancel", exact: true })
              .click();
            await page.getByRole("button", { name: "Canceling" }).waitFor();
            start.release();
            await withinDeadline(canceling.promise);
            assert.equal(new URL(page.url()).pathname, "/");
            if (sessionMode === "restored") {
              releaseIdentity.resolve();
              await page
                .getByRole("button", { name: username, exact: true })
                .waitFor();
            }
            assert.equal(
              await page.getByRole("button", { name: "Canceling" }).isVisible(),
              true,
            );
            releaseCancel.resolve();
            await automatch.waitFor({ timeout: 5000 });
            assert.equal(new URL(page.url()).pathname, "/");
            assert.equal(await automatch.isEnabled(), true);
            await assertBoardAcceptsInput(page);
          } finally {
            start.release();
            releaseIdentity.resolve();
            releaseCancel.resolve();
          }
        },
        {
          sessionMode,
          beforeNavigate: async (page) => {
            if (sessionMode !== "restored") return;
            await page.route("**/auth/identity", async (route) => {
              if (route.request().method() !== "GET") return route.fallback();
              await releaseIdentity.promise;
              await route.fulfill({
                headers: {
                  "Access-Control-Allow-Origin": new URL(page.url()).origin,
                },
                json: { ok: true, profile: canonicalProfile({ username }) },
              });
            });
          },
          inviteId: "auto_loading",
          startFromHome: true,
          paired: false,
          healthyCoreSockets: true,
        },
      );
    },
  );
}

for (const ok of [false, true]) {
  test(
    `Cancel across pending automatch admission ${ok ? "returns home on success" : "allows retry on failure"}`,
    { skip: benchmark, timeout: 60_000 },
    async () => {
      const id = "auto_abcdefghijk";
      const host = canonicalProfile({ id: "host-profile", username: "Alice" });
      await fixture(
        async ({
          page,
          bootstrapRequested,
          bootstrapGate,
          metadataSocketReady,
        }) => {
          const button = (/** @type {string} */ name) =>
            page.getByRole("button", { name, exact: true });
          await button("Alice").waitFor();
          const start = await holdAutomatchStart(page);
          /** @type {PromiseWithResolvers<import("playwright").Route>} */
          const cancellation = Promise.withResolvers();
          await page.route("**/automatch/cancel**", (route) => {
            if (route.request().method() !== "POST") return route.fallback();
            cancellation.resolve(route);
          });
          try {
            await button("Automatch").click();
            await withinDeadline(start.started);
            await page.clock.fastForward(4_000);
            start.release();
            await withinDeadline(bootstrapRequested.promise);
            await page.clock.fastForward(6_001);
            await button("Cancel").click();
            const request = await withinDeadline(cancellation.promise);
            bootstrapGate.resolve();
            await withinDeadline(metadataSocketReady);
            assert.equal(await button("Canceling").isDisabled(), true);
            await request.fulfill({
              headers: { "Access-Control-Allow-Origin": "*" },
              json: { ok },
            });
            const next = button(ok ? "Automatch" : "Cancel");
            await next.waitFor({ timeout: 5000 });
            assert.equal(await next.isEnabled(), true);
            assert.equal(await button("Canceling").count(), 0);
            assert.equal(new URL(page.url()).pathname, ok ? "/" : `/${id}`);
          } finally {
            start.release();
            bootstrapGate.resolve();
          }
        },
        {
          inviteId: id,
          startFromHome: true,
          sessionMode: "restored",
          paired: false,
          healthyCoreSockets: true,
          holdBootstrap: true,
          beforeNavigate: async (page) => {
            await page.clock.install();
            await mockWagerPlayer(page, host, false);
          },
        },
      );
    },
  );
}

test(
  "automatch failure preserves an event reopened with Back and restores the board underneath",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page }) => {
        const event = page.getByRole("button", {
          name: "Copy Link",
          exact: true,
        });
        const automatch = page.getByRole("button", {
          name: "Automatch",
          exact: true,
        });
        const start = await holdAutomatchStart(page, { fail: true });
        await event.waitFor();
        await page.mouse.click(10, 10);
        const dismissedAt = await page.evaluate(() => Date.now());
        await page.waitForURL("**/");
        try {
          await automatch.click();
          await withinDeadline(start.started);
          await page.goBack();
          await event.waitFor();
        } finally {
          start.release();
        }
        await page
          .getByRole("button", { name: "New Link Game" })
          .waitFor({ timeout: 5000 });
        assert.equal(new URL(page.url()).pathname, "/event/tournament");
        assert.equal(await event.isVisible(), true);
        await page.goForward();
        await page.waitForURL("**/");
        await page.waitForFunction(
          (deadline) => Date.now() >= deadline,
          dismissedAt + getOutsideTapDismissThresholdMs(false),
        );
        await assertBoardAcceptsInput(page);
      },
      { inviteId: "event/tournament" },
    );
  },
);

test(
  "Back restores a playable snapshot while an automatch request is pending",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    const inviteId = "auto_loading";
    await fixture(
      async ({ page }) => {
        const snapshot = `/snapshot/${encodeURIComponent(fen)}`;
        const automatch = page.getByRole("button", {
          name: "Automatch",
          exact: true,
        });
        const start = await holdAutomatchStart(page);
        const waiting = () =>
          page.evaluate(async () => {
            const { hasMonsBoardDisplayAnimationRunning } =
              await import("/src/game/board.ts");
            return hasMonsBoardDisplayAnimationRunning();
          });
        await automatch.waitFor();
        await navigateWithinApp(page, snapshot);
        await assertBoardAcceptsInput(page);
        await navigateWithinApp(page, "/");
        await automatch.click();
        await withinDeadline(start.started);
        try {
          assert.equal(await waiting(), true);
          await page.evaluate(() =>
            performance.clearMarks("main-game:route-prepared"),
          );
          await page.goBack();
          await page.waitForFunction(
            () =>
              performance.getEntriesByName("main-game:route-prepared").length >
              0,
          );
          assert.equal(await waiting(), false);
          assert.equal(await page.locator("#highlightsLayer > *").count(), 0);
          await assertBoardAcceptsInput(page);
        } finally {
          start.release();
        }
        await page.waitForFunction(
          async ({ hostId, inviteId }) => {
            const { storage } = await import("/src/utils/storage.ts");
            return (
              storage.getPendingAutomatchOperation(hostId)?.resolvedInviteId ===
              inviteId
            );
          },
          { hostId, inviteId },
        );
        assert.equal(new URL(page.url()).pathname, snapshot);
        assert.equal(await waiting(), false);
      },
      { inviteId, startFromHome: true, paired: false },
    );
  },
);

test(
  "an immediate automatch becomes playable from its response without a bootstrap GET",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, requests }) => {
        await startAutomatchAndWaitForGame(page);
        await assertBoardAcceptsInput(page);
        assert.equal(
          requests.filter(({ path }) => path === "/automatch/start").length,
          1,
        );
        assert.equal(
          requests.some(({ path }) => path.endsWith("/bootstrap")),
          false,
        );
        assert.equal(
          requests.some(({ path }) => path.endsWith("/snapshot")),
          false,
        );
      },
      {
        inviteId: "auto_loading",
        startFromHome: true,
        holdBootstrap: true,
        healthyCoreSockets: true,
      },
    );
  },
);

test(
  "a new automatch client still loads a legacy server response through bootstrap",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, requests }) => {
        await startAutomatchAndWaitForGame(page);
        await assertBoardAcceptsInput(page);
        assert.equal(
          requests.filter(({ path }) => path === "/automatch/start").length,
          1,
        );
        assert.equal(
          requests.filter(
            ({ path }) => path === "/invites/auto_loading/bootstrap",
          ).length,
          1,
        );
      },
      {
        inviteId: "auto_loading",
        startFromHome: true,
        inlineAutomatchBootstrap: false,
        healthyCoreSockets: true,
      },
    );
  },
);

const pendingAutoId = "auto_abcdefghijk";

/** @param {import("playwright").Page} page */
async function mockPendingAutomatchNavigation(page) {
  const host = canonicalProfile({ id: "host-profile", username: "Alice" });
  const pending = canonicalNavigationGame({
    id: pendingAutoId,
    inviteId: pendingAutoId,
    kind: "auto",
    status: "pending",
    sortBucket: getNavigationSortBucket("pending"),
    listSortAtMs: Date.now(),
    hostLoginId: hostId,
    automatchStateHint: "pending",
    isPendingAutomatch: true,
  });
  await page.clock.install();
  const headers = await mockWagerPlayer(page, host, false);
  await page.route("**/navigation/games/read", (route) =>
    route.fulfill({
      headers,
      json: { ok: true, items: [pending], nextCursor: null, hasMore: false },
    }),
  );
}

/** @param {import("playwright").Page} page */
async function selectPendingAutomatch(page) {
  await Promise.all([
    page.waitForResponse("**/navigation/games/read"),
    page.getByRole("button", { name: "Navigation" }).click(),
  ]);
  await page.getByText("NOW", { exact: true }).click();
}

for (const status of [429, 404, 200]) {
  test(
    `selecting a pending automatch while loading only restores Cancel if unavailable (HTTP ${status})`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      /** @type {PromiseWithResolvers<import("playwright").Route>} */
      const pending = Promise.withResolvers();
      let reads = 0;
      await fixture(
        async ({ page, requests }) => {
          const request = await withinDeadline(pending.promise);
          await page.waitForFunction(
            (key) => !!localStorage.getItem(key),
            applicationStorageKey("username"),
          );
          const cancel = page.getByRole("button", {
            name: "Cancel",
            exact: true,
          });
          await selectPendingAutomatch(page);
          assert.equal(await cancel.count(), 0);
          if (status === 200) {
            await request.fallback();
            await page
              .getByRole("button", { name: "Resign", exact: true })
              .waitFor();
          } else {
            await request.fulfill(
              status === 429
                ? rateLimitedBootstrap(60)
                : {
                    status,
                    headers: { "Access-Control-Allow-Origin": "*" },
                    json: { ok: false, error: "not-found" },
                  },
            );
            await page
              .getByText(
                status === 404
                  ? "Game not found."
                  : "Couldn't load this game. Reload to try again.",
                { exact: true },
              )
              .waitFor();
          }
          assert.equal(await cancel.count(), status === 429 ? 1 : 0);
          if (status === 429) assert.equal(await cancel.isEnabled(), true);
          assert.equal(reads, 1);
          assert.ok(!requests.some(({ path }) => path === "/automatch/cancel"));
        },
        {
          inviteId: pendingAutoId,
          sessionMode: "restored",
          sessionBootstrapResult: "missing",
          healthyCoreSockets: true,
          holdExtras: false,
          beforeNavigate: async (page) => {
            await mockPendingAutomatchNavigation(page);
            await page.route(
              `**/invites/${pendingAutoId}/bootstrap*`,
              (route) => {
                if (route.request().method() !== "GET") return route.fallback();
                if (++reads === 1) return pending.resolve(route);
                return route.fallback();
              },
            );
          },
        },
      );
    },
  );
}

for (const status of [429, 404]) {
  test(
    status === 429
      ? "selecting an unavailable pending automatch restores Cancel without retrying bootstrap"
      : "selecting a missing automatch from a stale pending row keeps Cancel hidden",
    { skip: benchmark, timeout: 30_000 },
    async () => {
      await fixture(
        async ({ page, requests }) => {
          const missing = status === 404;
          await page
            .getByText(
              missing
                ? "Game not found."
                : "Couldn't load this game. Reload to try again.",
              { exact: true },
            )
            .waitFor();
          await page.waitForFunction(
            (key) => !!localStorage.getItem(key),
            applicationStorageKey("username"),
          );
          const cancel = page.getByRole("button", {
            name: "Cancel",
            exact: true,
          });
          assert.equal(await cancel.count(), 0);
          await selectPendingAutomatch(page);
          assert.equal(await cancel.count(), missing ? 0 : 1);
          if (!missing) {
            /** @type {PromiseWithResolvers<import("playwright").Route>} */
            const pending = Promise.withResolvers();
            await page.route("**/automatch/cancel", (route) => {
              if (route.request().method() !== "POST") return route.fallback();
              pending.resolve(route);
            });
            await cancel.click({ timeout: 3000 });
            const request = await withinDeadline(pending.promise);
            await selectPendingAutomatch(page);
            assert.equal(
              await page
                .getByRole("button", { name: "Canceling" })
                .isDisabled(),
              true,
            );
            await request.fulfill({
              headers: { "Access-Control-Allow-Origin": "*" },
              json: { ok: true },
            });
            await page
              .getByRole("button", { name: "Automatch", exact: true })
              .waitFor({ timeout: 5000 });
            assert.equal(new URL(page.url()).pathname, "/");
          }
          assert.ok(
            !requests.some(
              ({ path }) =>
                path === "/invites/join" || path.endsWith("/bootstrap"),
            ),
          );
        },
        {
          inviteId: pendingAutoId,
          paired: false,
          sessionMode: "restored",
          sessionBootstrapResult:
            status === 404
              ? { ok: false, status: 404 }
              : { ok: false, status: 429, retryAfterMs: 60_000 },
          holdExtras: false,
          beforeNavigate: mockPendingAutomatchNavigation,
        },
      );
    },
  );
}

for (const paired of [false, true]) {
  test(
    paired
      ? "selecting a stale pending automatch for the current invite cannot offer Cancel during play"
      : "reopening the current pending automatch immediately reveals Cancel",
    { skip: benchmark, timeout: 30_000 },
    async () => {
      await fixture(
        async ({
          page,
          coreSocketsReady,
          metadataSocketReady,
          publishMetadata,
          publishMatch,
          requests,
        }) => {
          await page.waitForFunction(
            (key) => !!localStorage.getItem(key),
            applicationStorageKey("username"),
          );
          if (paired) await withinDeadline(coreSocketsReady);
          else {
            await page
              .getByRole("button", { name: "Automatch", exact: true })
              .click();
            await withinDeadline(metadataSocketReady);
          }
          const cancel = page.getByRole("button", {
            name: "Cancel",
            exact: true,
          });
          const controls = page.getByRole("button", {
            name: /^(Automatching|Cancel|Canceling)$/,
          });
          assert.equal(await cancel.count(), 0);
          await selectPendingAutomatch(page);
          if (paired) assert.equal(await controls.count(), 0);
          else {
            assert.equal(await cancel.count(), 1);
            assert.equal(await cancel.isEnabled(), true);
            publishMetadata({
              revision: 2,
              guestId,
              automatchStateHint: "matched",
            });
          }
          publishMatch({
            revision: 2,
            guestPlayerId: guestId,
            guestMatch: record("black"),
          });
          await page.getByRole("button", { name: "Resign" }).waitFor();
          await page.clock.fastForward(10_001);
          assert.equal(await controls.count(), 0);
          await page.locator('.board-rect[x="500"][y="1000"]').click();
          await page
            .locator("#highlightsLayer > *")
            .first()
            .waitFor({ timeout: 3000 });
          assert.ok(!requests.some(({ path }) => path === "/automatch/cancel"));
        },
        {
          inviteId: pendingAutoId,
          startFromHome: !paired,
          paired,
          initialMatch: { guestMatch: null },
          healthyCoreSockets: true,
          holdMatchSnapshots: true,
          sessionMode: "restored",
          beforeNavigate: mockPendingAutomatchNavigation,
        },
      );
    },
  );
}

for (const [state, name] of Object.entries({
  matched: "a rate-limited bootstrap hides controls for a matched game",
  pending: "a rate-limited bootstrap keeps Cancel for a pending automatch",
  missing:
    "a missing automatch clears the search and its delayed Cancel button",
})) {
  test(name, { skip: benchmark, timeout: 60_000 }, async () => {
    await fixture(
      async ({ page, requests }) => {
        const button = (/** @type {string} */ name) =>
          page.getByRole("button", { name, exact: true });
        const missing = state === "missing";
        await page.route("**/invites/auto_loading/bootstrap*", (route) =>
          route.fulfill(
            missing
              ? {
                  status: 404,
                  headers: { "Access-Control-Allow-Origin": "*" },
                  json: { ok: false, error: "not-found" },
                }
              : rateLimitedBootstrap(60),
          ),
        );
        await button("Automatch").click();
        await page
          .getByText(
            missing
              ? "Game not found."
              : "Couldn't load this game. Reload to try again.",
            {
              exact: true,
            },
          )
          .waitFor();
        assert.equal(new URL(page.url()).pathname, "/auto_loading");
        await page.clock.fastForward(10_001);
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        const pending = state === "pending";
        assert.equal(await button("Automatch").count(), 0);
        assert.equal(await button("Automatching").isVisible(), pending);
        assert.equal(await button("Cancel").isVisible(), pending);
        if (pending) assert.equal(await button("Cancel").isEnabled(), true);
        assert.ok(!requests.some(({ path }) => path === "/automatch/cancel"));
      },
      {
        beforeNavigate: (page) => page.clock.install(),
        inviteId: "auto_loading",
        startFromHome: true,
        inlineAutomatchBootstrap: false,
        paired: state === "matched",
      },
    );
  });
}

for (const { metadataFirst, stallLive } of [
  { metadataFirst: false, stallLive: false },
  { metadataFirst: true, stallLive: false },
  { metadataFirst: true, stallLive: true },
]) {
  test(
    stallLive
      ? "a waiting automatch host receives the guest match while the shared socket stalls"
      : `a waiting automatch host switches to one shared socket when ${metadataFirst ? "metadata" : "the pair"} arrives first`,
    { skip: benchmark, timeout: 60_000 },
    async () => {
      await fixture(
        async ({
          page,
          requests,
          sockets,
          coreSocketsReady,
          liveRequested,
          legacyClosed,
          publishMetadata,
          publishMatch,
        }) => {
          await withinDeadline(coreSocketsReady);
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
          await page.getByRole("button", { name: "Navigation" }).click();
          const lesson = page.getByRole("button", { name: "Moving & Scoring" });
          await lesson.waitFor();
          const sendMetadata = () =>
            publishMetadata({
              revision: 2,
              guestId,
              automatchStateHint: "matched",
            });
          const sendMatch = () =>
            publishMatch({
              revision: 2,
              guestPlayerId: guestId,
              guestMatch: record(stallLive ? "black" : "white"),
            });
          if (metadataFirst) sendMetadata();
          else sendMatch();
          await page.evaluate(
            () =>
              /** @type {Promise<number>} */ (
                new Promise((resolve) =>
                  requestAnimationFrame(() => requestAnimationFrame(resolve)),
                )
              ),
          );
          assert.equal(
            await page.evaluate(
              () =>
                performance.getEntriesByName("main-game:interaction-ready")
                  .length,
            ),
            0,
          );
          if (metadataFirst) {
            await withinDeadline(liveRequested);
            sendMatch();
          } else {
            sendMetadata();
            await withinDeadline(liveRequested);
          }
          await page.waitForFunction(
            () =>
              performance.getEntriesByName("main-game:interaction-ready")
                .length > 0,
            undefined,
            { timeout: 3_000 },
          );
          await lesson.waitFor({ state: "hidden", timeout: 3_000 });
          if (!stallLive) {
            await withinDeadline(legacyClosed, 3_000);
            const drainer = '#itemsLayer [data-asset-type="drainer"][x="500"]';
            await page.locator(`${drainer}[y="0"]`).waitFor({ timeout: 3_000 });
            const game = new Game({ variant: "Classic" });
            const moves = [3, 4, 5, 6, 7].map(
              (column) => `l10,${column};l9,${column}`,
            );
            for (const move of moves)
              assert.equal(game.playFen(move).kind, "complete");
            assert.equal(game.activeColor, "black");
            publishMatch({
              revision: 3,
              guestMatch: {
                ...record("white"),
                fen: game.toFen(),
                flatMovesString: moves.join("-"),
              },
            });
            await page
              .locator(`${drainer}[y="100"]`)
              .waitFor({ timeout: 3_000 });
          }
          await assertBoardAcceptsInput(page);
          assert.deepEqual(sockets.map((url) => new URL(url).pathname).sort(), [
            "/invites/auto_loading/matches/auto_loading/live",
            "/invites/auto_loading/matches/auto_loading/socket",
            "/invites/auto_loading/metadata/socket",
            "/invites/auto_loading/wagers/socket",
          ]);
          assert.equal(
            requests.some(({ path }) => path.endsWith("/bootstrap")),
            false,
          );
          if (!metadataFirst)
            assert.equal(
              requests.some(({ path }) => path.endsWith("/snapshot")),
              false,
            );
        },
        {
          inviteId: "auto_loading",
          paired: false,
          initialMetadata: { hostColor: stallLive ? "white" : "black" },
          initialMatch: { hostMatch: record(stallLive ? "white" : "black") },
          healthyCoreSockets: true,
          stallLive,
          holdMatchSnapshots: true,
        },
      );
    },
  );
}
