import { canonicalScoreMatchPair } from "./fixtures/completedMatchPair.mjs";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { browserTest as test } from "./support/browserTest.ts";
import { APPLICATION_DATA_EPOCH } from "@mons/shared/data-contract";
import { applicationStorageKey } from "../src/session/applicationDataStorage.ts";
import {
  defaultInviteId,
  deferred,
  inviteId,
  present,
  withinDeadline,
} from "./support/gameData.ts";
import { benchmark, fixture } from "./support/gameFixture.ts";
import {
  assertBoardAcceptsInput,
  navigateWithinApp,
  rateLimitedBootstrap,
} from "./support/gameActions.ts";
/** @typedef {import("./support/gameData.ts").LoadingRequest} LoadingRequest */

/** @param {LoadingRequest[]} requests @param {"fresh" | "restored"} [sessionMode] */
function assertBundledBootstrap(requests, sessionMode = "fresh") {
  const sessions = requests.filter(({ path }) =>
    /^\/auth\/session\/(anonymous|refresh)$/.test(path),
  );
  assert.equal(sessions.length, 1);
  const first = present(sessions[0]);
  assert.equal(
    first.path,
    `/auth/session/${sessionMode === "fresh" ? "anonymous" : "refresh"}`,
  );
  assert.equal(
    new URLSearchParams(first.query).get("bootstrapInviteId"),
    inviteId,
  );
  assert.equal(
    requests.filter(({ path }) => path.endsWith("/bootstrap")).length,
    0,
  );
}

test(
  "the item style picker redraws the pieces when the sprite preference cannot be saved",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(async ({ page }) => {
      const drainer = '#itemsLayer [data-asset-type="drainer"] > div';
      await page.locator(`${drainer}[style*="pixelated"]`).waitFor();
      await page.getByRole("button", { name: "Appearance" }).click();
      const spritePreferenceKey = applicationStorageKey(
        "isExperimentingWithSprites",
      );
      await page.evaluate((spritePreferenceKey) => {
        localStorage.setItem(spritePreferenceKey, "true");
        const write = Storage.prototype.setItem;
        Storage.prototype.setItem = function (
          /** @type {string} */ key,
          /** @type {string} */ value,
        ) {
          if (key === spritePreferenceKey) {
            Storage.prototype.setItem = write;
            throw new DOMException("full", "QuotaExceededError");
          }
          write.call(this, key, value);
        };
      }, spritePreferenceKey);
      await page.getByRole("button", { name: "Original item style" }).click();
      await page.locator(`${drainer}:not([style*="pixelated"])`).waitFor();
      assert.equal(
        await page.evaluate(
          (key) => localStorage.getItem(key),
          applicationStorageKey("preferredAssetsSet"),
        ),
        JSON.stringify("Original"),
      );
      assert.equal(
        await page.evaluate(
          (key) => localStorage.getItem(key),
          spritePreferenceKey,
        ),
        "true",
      );
      await page.getByRole("button", { name: "Original item style" }).click();
      assert.equal(
        await page.evaluate(
          (key) => localStorage.getItem(key),
          spritePreferenceKey,
        ),
        "false",
      );
    });
  },
);

for (const recoverAfterLightPick of [false, true]) {
  test(
    recoverAfterLightPick
      ? "the picker saves both session palette edits when reads recover in dark mode"
      : "the picker saves explicit fallback selections and preserves the other mode after read recovery",
    { skip: benchmark, timeout: 60_000 },
    async () => {
      const keys = {
        style: applicationStorageKey("boardStyleSet"),
        assets: applicationStorageKey("preferredAssetsSet"),
        palettes: applicationStorageKey("boardColorSetsByTheme"),
      };
      const initialPalettes = { light: "default", dark: "default" };
      await fixture(
        async ({ page }) => {
          await page.getByRole("button", { name: "Appearance" }).click();
          assert.equal(
            await page.locator("html").getAttribute("data-board-style"),
            "Grid",
          );
          if (recoverAfterLightPick) {
            await page
              .getByRole("button", { name: "Dark board theme" })
              .click();
            assert.equal(
              await page
                .locator("html")
                .getAttribute("data-board-palette-light"),
              "darkAndYellow",
            );
          }
          await page.evaluate(() =>
            sessionStorage.setItem("paletteReadRecovered", "true"),
          );
          assert.deepEqual(
            await page.evaluate(
              (key) => JSON.parse(localStorage.getItem(key) ?? "null"),
              keys.palettes,
            ),
            initialPalettes,
          );
          if (recoverAfterLightPick) {
            await page.emulateMedia({ colorScheme: "dark" });
          }
          await page.getByRole("button", { name: "Dark board theme" }).click();
          assert.equal(
            await page.evaluate(
              (key) => localStorage.getItem(key),
              keys.assets,
            ),
            '"Original"',
          );
          await page.getByRole("button", { name: "Pixel item style" }).click();
          const expectedDark = recoverAfterLightPick
            ? "darkAndYellow"
            : "default";
          assert.equal(
            await page.locator("html").getAttribute("data-board-palette-dark"),
            expectedDark,
          );
          const stored = await page.evaluate(
            ({ style, assets, palettes }) => ({
              style: localStorage.getItem(style),
              assets: localStorage.getItem(assets),
              palettes: JSON.parse(localStorage.getItem(palettes) ?? "null"),
            }),
            keys,
          );
          assert.deepEqual(stored, {
            style: '"Grid"',
            assets: '"Pixel"',
            palettes: { light: "darkAndYellow", dark: expectedDark },
          });
        },
        {
          beforeNavigate: async (page) => {
            await page.emulateMedia({ colorScheme: "light" });
            await page.addInitScript(
              ({ keys, initialPalettes }) => {
                localStorage.setItem(keys.style, '"Pangchiu"');
                localStorage.setItem(keys.assets, '"Original"');
                localStorage.setItem(
                  keys.palettes,
                  JSON.stringify(initialPalettes),
                );
                const read = Storage.prototype.getItem;
                Storage.prototype.getItem = function (
                  /** @type {string} */ key,
                ) {
                  if (
                    this === localStorage &&
                    Object.values(keys).includes(key) &&
                    !sessionStorage.getItem("paletteReadRecovered")
                  )
                    throw new DOMException("unavailable", "SecurityError");
                  return read.call(this, key);
                };
              },
              { keys, initialPalettes },
            );
          },
        },
      );
    },
  );
}

for (const destination of ["invite", "home", "event"]) {
  test(
    `the saved board paints before the app module on the ${destination} page`,
    { skip: benchmark, timeout: 60_000 },
    async () => {
      const picture = destination === "home";
      const blocked = destination === "event";
      const entryGate = deferred();
      const artGate = deferred();
      let artRequests = 0;
      await fixture(
        async ({ page }) => {
          try {
            const board = page.locator("#board-backdrop");
            const visibleLayer = page.locator(
              picture ? "#board-picture" : "#board-grid",
            );
            await visibleLayer.waitFor({ state: "visible" });
            await page.waitForFunction(
              () => window.loadingProbe.backdropFrame !== null,
            );
            assert.equal(await page.locator("#root > *").count(), 0);
            assert.equal(await page.locator("#monsboard").count(), 0);
            assert.equal(
              await page.locator("#board-picture image[href]").count(),
              0,
            );
            assert.equal(artRequests, 0);
            const earlyNode = await board.elementHandle();
            assert.ok(earlyNode);
            const earlyBounds = await board.boundingBox();
            const tile = page.locator('#board-grid > rect[x="100"][y="100"]');
            const paintColor = () =>
              tile.evaluate((el) => getComputedStyle(el).fill);
            if (picture) {
              assert.equal(
                await page.locator("#board-grid").isVisible(),
                false,
              );
              assert.equal(
                await page
                  .locator("#board-picture rect")
                  .evaluate((el) => getComputedStyle(el).fill),
                "rgb(35, 35, 35)",
              );
            } else {
              assert.equal(
                await paintColor(),
                blocked ? "rgb(190, 190, 190)" : "rgb(24, 24, 24)",
              );
              assert.equal(await page.locator("#board-grid rect").count(), 121);
            }

            entryGate.resolve();
            if (blocked) {
              await page
                .getByRole("heading", {
                  name: "Mons is being updated",
                  exact: true,
                })
                .waitFor();
              assert.equal(await board.isVisible(), false);
              return;
            }
            await page.locator("#monsboard").waitFor({ state: "attached" });
            assert.equal(
              await earlyNode.evaluate(
                (el) => el === document.getElementById("board-backdrop"),
              ),
              true,
            );
            assert.deepEqual(await board.boundingBox(), earlyBounds);
            assert.deepEqual(
              await page.locator("svg:has(> #itemsLayer)").boundingBox(),
              earlyBounds,
            );
            if (picture) {
              await page
                .locator("#board-picture image[href]")
                .waitFor({ state: "attached" });
              const placeholder = page.locator("#board-picture rect");
              assert.equal(await placeholder.isVisible(), true);
              artGate.resolve();
              await page
                .locator("#board-picture image:not([href])")
                .waitFor({ state: "attached" });
              assert.equal(
                await placeholder.evaluate((el) => getComputedStyle(el).fill),
                "rgb(35, 35, 35)",
              );
              assert.equal(artRequests, 1);
              await page.getByRole("button", { name: "Appearance" }).click();
              await page
                .getByRole("button", { name: "Dark board theme" })
                .click();
              await page.locator("#board-grid").waitFor({ state: "visible" });
              assert.equal(await paintColor(), "rgb(24, 24, 24)");
              await page
                .getByRole("button", { name: "Pangchiu board theme" })
                .click();
              await page.locator("#board-picture image[data-loaded]").waitFor();
              assert.equal(artRequests, 2);
            } else {
              await page.emulateMedia({ colorScheme: "dark" });
              assert.equal(await paintColor(), "rgb(190, 190, 190)");
              await assertBoardAcceptsInput(page);
              assert.equal(artRequests, 0);
            }
          } finally {
            entryGate.resolve();
            artGate.resolve();
          }
        },
        {
          startFromHome: picture,
          inviteId: blocked ? "event/test-id" : defaultInviteId,
          beforeNavigate: async (page) => {
            await page.emulateMedia({
              colorScheme: picture ? "dark" : "light",
            });
            if (picture)
              await page.setViewportSize({ width: 390, height: 844 });
            await page.addInitScript(
              ({ styleKey, paletteKey, style, palettes }) => {
                localStorage.setItem(styleKey, style);
                localStorage.setItem(paletteKey, palettes);
              },
              {
                styleKey: applicationStorageKey("boardStyleSet"),
                paletteKey: applicationStorageKey("boardColorSetsByTheme"),
                style: blocked
                  ? "invalid JSON"
                  : JSON.stringify(picture ? "Pangchiu" : "Grid"),
                palettes: blocked
                  ? "{}"
                  : JSON.stringify({ light: "darkAndYellow", dark: "default" }),
              },
            );
            await page.route(
              /\/(?:src\/bootstrap\.ts|assets\/index-[^/]+\.js)$/,
              async (route) => {
                await entryGate.promise;
                await route.continue();
              },
            );
            await page.route(
              "**/boards/backgrounds/pangchiu.jpg",
              async (route) => {
                artRequests++;
                await artGate.promise;
                if (artRequests === 1) await route.abort();
                else
                  await route.fulfill({
                    contentType: "image/svg+xml",
                    body: '<svg xmlns="http://www.w3.org/2000/svg" width="1524" height="1612"><rect width="100%" height="100%" fill="tan"/></svg>',
                  });
              },
            );
            if (blocked) {
              await page.route("https://api.mons.link/release", (route) =>
                route.fulfill({
                  headers: { "Access-Control-Allow-Origin": "*" },
                  json: {
                    state: "maintenance",
                    dataEpoch: APPLICATION_DATA_EPOCH,
                    generation: 1,
                    retryAfterSeconds: 30,
                  },
                }),
              );
            }
          },
        },
      );
    },
  );
}

test(
  "production preloads session and route modules without running them before release",
  { skip: benchmark || !process.env.MONS_LOADING_BUILD, timeout: 60_000 },
  async () => {
    const release = deferred();
    const checking = deferred();
    await fixture(
      async ({ page, requests, resources }) => {
        try {
          await withinDeadline(checking.promise);
          const links = await page
            .locator('link[rel="modulepreload"]')
            .evaluateAll((nodes) =>
              nodes.map((link) => link.getAttribute("href")),
            );
          assert.equal(new Set(links).size, links.length);
          assert.equal(
            await page
              .locator('link[rel="modulepreload"][href^="/assets/react-"]')
              .getAttribute("fetchpriority"),
            "low",
          );
          for (const name of [
            "pendingLogoutWipeBootstrap",
            "logoutOrchestrator",
            "sessionAuth",
            "initialRequests",
            "startup",
          ]) {
            assert.ok(
              links.some((href) => href?.startsWith(`/assets/${name}-`)),
              name,
            );
          }
          await page.waitForFunction(() =>
            Array.from(
              document.querySelectorAll('link[rel="modulepreload"]'),
            ).every(
              (link) =>
                link instanceof HTMLLinkElement &&
                performance.getEntriesByName(link.href).length,
            ),
          );
          assert.deepEqual(requests, []);
          assert.ok(
            !resources.some((path) =>
              /^\/assets\/(src-|board-|connection-|gameController-|gameAssets)/.test(
                path,
              ),
            ),
          );
          assert.equal(
            await page.evaluate(() => localStorage.getItem("username")),
            "retired",
          );
        } finally {
          release.resolve();
        }
        await assertBoardAcceptsInput(page);
        assertBundledBootstrap(requests);
        assert.equal(
          await page.evaluate(() => localStorage.getItem("username")),
          null,
        );
      },
      {
        beforeNavigate: async (page) => {
          await page.addInitScript(() =>
            localStorage.setItem("username", "retired"),
          );
          await page.route("https://api.mons.link/release", async (route) => {
            checking.resolve();
            await release.promise;
            await route.fallback();
          });
        },
      },
    );
  },
);

test(
  "logout synchronization is active while the startup module downloads",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    const startup = deferred();
    const requested = deferred();
    await fixture(
      async ({ page, requests }) => {
        try {
          await withinDeadline(requested.promise);
          await page.waitForFunction(
            () => performance.getEntriesByName("mons-link-logout-sync").length,
          );
          assert.deepEqual(requests, []);
        } finally {
          startup.resolve();
        }
        await assertBoardAcceptsInput(page);
      },
      {
        beforeNavigate: async (page) => {
          await page.addInitScript(() => {
            window.BroadcastChannel = class extends BroadcastChannel {
              constructor(/** @type {string} */ name) {
                super(name);
                queueMicrotask(() => {
                  if (this.onmessage) performance.mark(name);
                });
              }
            };
          });
          await page.route(
            /\/(?:src\/services\/initialRequests\.ts|assets\/startup-[^/]+\.js)$/,
            async (route) => {
              requested.resolve();
              await startup.promise;
              await route.fallback();
            },
          );
        },
      },
    );
  },
);

test(
  "production loads the saved pieces while the main app is still downloading",
  { skip: benchmark || !process.env.MONS_LOADING_BUILD, timeout: 60_000 },
  async () => {
    const app = deferred();
    await fixture(
      async ({ page, resources }) => {
        try {
          await page.waitForFunction(() =>
            performance
              .getEntriesByType("resource")
              .some(({ name }) => name.includes("/gameAssetsOriginal-")),
          );
          assert.equal(await page.locator("#monsboard").count(), 0);
          assert.ok(
            !resources.some((path) =>
              /gameAssetsPixel|gameAssetsPangchiu/.test(path),
            ),
          );
        } finally {
          app.resolve();
        }
        await assertBoardAcceptsInput(page);
        assert.equal(
          resources.filter((path) => path.includes("/gameAssetsOriginal-"))
            .length,
          1,
        );
      },
      {
        beforeNavigate: async (page) => {
          await page.addInitScript(
            (key) => localStorage.setItem(key, '"Original"'),
            applicationStorageKey("preferredAssetsSet"),
          );
          await page.route(/\/assets\/src-[^/]+\.js$/, async (route) => {
            await app.promise;
            await route.fallback();
          });
        },
      },
    );
  },
);

test(
  "game bootstrap starts before board assets and is adopted once",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({
        page,
        requests,
        sockets,
        coreSocketsReady,
        resources,
        assetsGate,
        selectedAssetsRequested,
        bootstrapRequested,
      }) => {
        await withinDeadline(
          Promise.all([
            selectedAssetsRequested.promise,
            bootstrapRequested.promise,
          ]),
        ).catch((error) => {
          throw new Error(
            JSON.stringify({ requests, resources: resources.slice(-20) }),
            { cause: error },
          );
        });
        assert.equal(await page.locator("#monsboard").count(), 0);
        assetsGate.resolve();
        await assertBoardAcceptsInput(page);
        await withinDeadline(coreSocketsReady);
        assertBundledBootstrap(requests);
        assert.deepEqual(sockets, [
          `wss://api.mons.link/invites/${inviteId}/matches/${inviteId}/live`,
        ]);
        assert.equal(
          requests.some(
            ({ path }) =>
              path === "/matches/snapshot" ||
              path.endsWith("/metadata") ||
              path.endsWith("/presentation") ||
              path.endsWith("/wagers") ||
              path.endsWith("/snapshot"),
          ),
          false,
        );
      },
      { holdAssets: true, healthyCoreSockets: true },
    );
  },
);

test(
  "a populated game accepts input while wagers, profiles and sockets remain unresolved",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({
        page,
        bootstrapRequested,
        bootstrapGate,
        requests,
        resources,
        wagersRequested,
        profilesRequested,
        sockets,
      }) => {
        await withinDeadline(bootstrapRequested.promise);
        await page.waitForSelector("#monsboard");
        assert.equal(await page.locator("#itemsLayer .item").count(), 0);
        assert.deepEqual(
          resources.filter((path) =>
            /gameAssetsOriginal|gameAssetsPangchiu|monsSprites|IslandButton|particle-effects|\/boards\/backgrounds\/thumbs\//.test(
              path,
            ),
          ),
          [],
        );
        bootstrapGate.resolve();
        await assertBoardAcceptsInput(page);
        await withinDeadline(
          Promise.all([wagersRequested.promise, profilesRequested.promise]),
        );
        assert.ok(sockets.length > 0);
        assertBundledBootstrap(requests);
      },
      { holdBootstrap: true },
    );
  },
);

test(
  "spectator installs both sides without enabling player input",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, requests }) => {
        await page.waitForFunction(
          () => window.loadingProbe.populated !== null,
        );
        await page
          .locator('.board-rect[x="500"][y="1000"]')
          .dispatchEvent("click");
        assert.equal(await page.locator("#highlightsLayer > *").count(), 0);
        assert.equal(
          await page.evaluate(
            () =>
              performance.getEntriesByName("main-game:interaction-ready")
                .length,
          ),
          0,
        );
        assertBundledBootstrap(requests);
        assert.equal(
          requests.some(({ path }) => path.endsWith("/snapshot")),
          false,
        );
      },
      { spectator: true, healthyCoreSockets: true },
    );
  },
);

test(
  "a spectator sees Finished when opening a completed event game",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page }) => {
        await page.getByText("5", { exact: true }).waitFor();
        const status = page.getByRole("button", {
          name: /^(Watching|Finished)$/,
        });
        await status.waitFor();
        assert.deepEqual(await status.allTextContents(), ["Finished"]);
      },
      {
        spectator: true,
        healthyCoreSockets: true,
        initialMetadata: { eventId: "NN3eRzoZo80", eventOwned: true },
        initialMatch: canonicalScoreMatchPair(),
      },
    );
  },
);

test(
  "a restored session hydrates from its single combined refresh request",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, requests }) => {
        await assertBoardAcceptsInput(page);
        assertBundledBootstrap(requests, "restored");
      },
      { sessionMode: "restored" },
    );
  },
);

for (const sessionBootstrapResult of ["missing", { malformed: true }]) {
  test(
    `a ${sessionBootstrapResult === "missing" ? "legacy" : "malformed"} inline response keeps the session token and performs one GET fallback`,
    { skip: benchmark, timeout: 60_000 },
    async () => {
      await fixture(
        async ({ page, requests }) => {
          await assertBoardAcceptsInput(page);
          assert.equal(
            requests.filter(({ path }) => path.startsWith("/auth/session/"))
              .length,
            1,
          );
          assert.equal(
            requests.filter(({ path }) => path.endsWith("/bootstrap")).length,
            1,
          );
        },
        { sessionBootstrapResult },
      );
    },
  );
}

test(
  "a rate-limited inline automatch bootstrap shows an error without joining or retrying",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, requests }) => {
        await page
          .getByText("Couldn't load this game. Reload to try again.", {
            exact: true,
          })
          .waitFor();
        assert.equal(await page.locator("#itemsLayer .item").count(), 0);
        assert.ok(
          requests.some(
            ({ query }) =>
              new URLSearchParams(query).get("bootstrapInviteId") ===
              "auto_loading",
          ),
        );
        assert.deepEqual(
          requests.filter(
            ({ path }) =>
              path === "/invites/join" || path.endsWith("/bootstrap"),
          ),
          [],
        );
      },
      {
        inviteId: "auto_loading",
        holdExtras: false,
        sessionBootstrapResult: {
          ok: false,
          status: 429,
          retryAfterMs: 60_000,
        },
      },
    );
  },
);

test(
  "a rate-limited fallback GET completed before board startup is not repeated",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    let reads = 0;
    await fixture(
      async ({ page, assetsGate, requests }) => {
        await page.waitForFunction(() =>
          performance
            .getEntriesByType("resource")
            .some((entry) =>
              entry.name.includes("/invites/auto_loading/bootstrap"),
            ),
        );
        assert.equal(await page.locator("#monsboard").count(), 0);
        assetsGate.resolve();
        await page
          .getByText("Couldn't load this game. Reload to try again.", {
            exact: true,
          })
          .waitFor();
        assert.equal(reads, 1);
        assert.equal(
          requests.some(({ path }) => path === "/invites/join"),
          false,
        );
      },
      {
        inviteId: "auto_loading",
        sessionBootstrapResult: "missing",
        holdAssets: true,
        holdExtras: false,
        beforeNavigate: async (page) => {
          await page.route("**/invites/auto_loading/bootstrap*", (route) => {
            reads++;
            return route.fulfill(rateLimitedBootstrap(60));
          });
        },
      },
    );
  },
);

test(
  "an inline missing invite settles the error view without retrying bootstrap",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, requests }) => {
        await page.waitForFunction(
          () =>
            performance.getEntriesByName("main-game:initial-view-ready")
              .length > 0,
        );
        assert.equal(await page.locator("#itemsLayer .item").count(), 0);
        assert.equal(
          await page.evaluate(
            () =>
              performance.getEntriesByName("main-game:interaction-ready")
                .length,
          ),
          0,
        );
        assertBundledBootstrap(requests);
      },
      { sessionBootstrapResult: { ok: false, status: 404 } },
    );
  },
);

test(
  "navigation discards a delayed inline game while preserving the completed session",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, requests, bootstrapRequested, bootstrapGate }) => {
        await withinDeadline(bootstrapRequested.promise);
        await page.waitForSelector("#monsboard");
        await navigateWithinApp(page, "/");
        const completed = page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === "/auth/session/anonymous",
        );
        bootstrapGate.resolve();
        await (await completed).finished();
        await page.waitForFunction(
          () =>
            window.loadingProbe.populated !== null &&
            performance.getEntriesByName("main-game:interaction-ready").length >
              0 &&
            performance.getEntriesByName("main-game:initial-view-ready")
              .length > 0,
        );
        assert.equal(new URL(page.url()).pathname, "/");
        assert.equal(
          requests.some(({ path }) => path.startsWith(`/invites/${inviteId}/`)),
          false,
        );
        await navigateWithinApp(page, `/${inviteId}`);
        await assertBoardAcceptsInput(page);
        assert.equal(
          requests.filter(({ path }) => path.startsWith("/auth/session/"))
            .length,
          1,
        );
        assert.equal(
          requests.filter(({ path }) => path.endsWith("/bootstrap")).length,
          1,
        );
      },
      { holdBootstrap: true },
    );
  },
);

test(
  "production loading benchmark",
  { skip: !benchmark, timeout: 180_000 },
  async (t) => {
    /** @typedef {import("./fixtures/loadingGlobals.ts").LoadingProbe & {interactionReady: number, routePrepared: number, requests: Pick<LoadingRequest, "path" | "query" | "method">[]}} BenchmarkSample */
    /** @type {Record<string, {runs: BenchmarkSample[], medianBackdropFrameMs: number | null, medianShellMs: number, medianPopulatedMs: number, medianInteractionReadyMs: number, medianFirstInputMs: number}>} */
    const scenarios = {};
    for (const sessionMode of /** @type {const} */ (["fresh", "restored"])) {
      /** @type {BenchmarkSample[]} */
      const samples = [];
      for (let index = 0; index < 5; index++) {
        await fixture(
          async ({ page, requests }) => {
            await assertBoardAcceptsInput(page);
            if (await page.locator("#board-backdrop").count()) {
              await page.waitForFunction(
                () => window.loadingProbe.backdropFrame !== null,
              );
            }
            samples.push({
              ...(await page.evaluate(() => {
                const interaction = performance.getEntriesByName(
                  "main-game:interaction-ready",
                )[0];
                const prepared = performance.getEntriesByName(
                  "main-game:route-prepared",
                )[0];
                if (!interaction || !prepared)
                  throw new Error("loading-probe-timing-missing");
                return {
                  ...window.loadingProbe,
                  interactionReady: interaction.startTime,
                  routePrepared: prepared.startTime,
                };
              })),
              requests: requests.map(({ path, query, method }) => ({
                path,
                query,
                method,
              })),
            });
            t.diagnostic(
              JSON.stringify({
                sessionMode,
                sample: index + 1,
                backdropFrame: present(samples.at(-1)).backdropFrame,
                populated: present(samples.at(-1)).populated,
                interactionReady: present(samples.at(-1)).interactionReady,
              }),
            );
          },
          { apiDelayMs: 200, holdExtras: false, sessionMode },
        );
      }
      /** @param {"backdropFrame" | "shell" | "populated" | "interactionReady" | "firstInput"} key */
      const median = (key) =>
        present(
          samples
            .map((sample) => {
              const value = sample[key];
              assert.ok(typeof value === "number");
              return value;
            })
            .sort((a, b) => a - b)[2],
        );
      scenarios[sessionMode] = {
        runs: samples,
        medianBackdropFrameMs: samples.every(
          (sample) => sample.backdropFrame === null,
        )
          ? null
          : median("backdropFrame"),
        medianShellMs: median("shell"),
        medianPopulatedMs: median("populated"),
        medianInteractionReadyMs: median("interactionReady"),
        medianFirstInputMs: median("firstInput"),
      };
    }
    const report = {
      build: process.env.MONS_LOADING_BUILD,
      backdropFrameMetric:
        "Milliseconds from navigation to the first animation-frame callback with the selected HTML board background visible at its rendered size.",
      cpuSlowdown: 4,
      apiDelayMs: 200,
      staticAssets: "gzip",
      networkThrottle: "none",
      scenarios,
    };
    if (process.env.MONS_LOADING_REPORT) {
      const output = resolve(process.env.MONS_LOADING_REPORT);
      await mkdir(resolve(output, ".."), { recursive: true });
      await writeFile(output, JSON.stringify(report, null, 2) + "\n");
    }
    t.diagnostic(JSON.stringify(report));
  },
);
