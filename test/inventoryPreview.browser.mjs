import { createBrowserViteServer, withBrowser } from "./browserViteServer.mjs";
import { required } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repository = fileURLToPath(new URL("../", import.meta.url));
const recipientAddress = "11111111111111111111111111111111";
const prizeTileLabel = "View place 1 prize from event NN3eRzoZo80";
const previewLabel = "Place 1 event prize";
const environmentSource = `
export const identity = profileId => ({
  authStatus: 'authenticated', profileId, solAddress: '${recipientAddress}', ethAddress: '',
});
export const environment = {
  now: 1000000,
  owner: identity('a'),
  selection: { avatarId: null, specialIds: new Set() },
  aura: 'none',
  writes: [],
  nftRequests: [],
  nftResponses: [],
  pendingNftRequests: [],
  deferNfts: false,
  hasEventPrizes: window.inventoryFixtureOptions?.eventPrizes ?? true,
  withdrawals: [],
  outsideDismissals: 0,
  inventoryDismissals: 0,
  bubbledEscapes: 0,
};
export const fetchNftsForIdentity = async identity => {
  environment.nftRequests.push(identity);
  if (environment.deferNfts) {
    const requestId = environment.nftRequests.length - 1;
    return new Promise((resolve, reject) => environment.pendingNftRequests.push({ identity, requestId, resolve, reject }));
  }
  const response = environment.nftResponses.shift();
  if (response?.error) throw new Error(response.error);
  if (response) return response;
  return {
    data: { ok: true, swagpack_avatars: [{ id: 9, count: 3 }, { id: 10, count: 1 }], specials: [{ id: 1, count: 1 }] },
    expiresAtMs: environment.now + 10000,
  };
};
export const getNftIdentityKey = identity => identity?.profileId
  ? JSON.stringify([identity.profileId, identity.solAddress, identity.ethAddress]) : null;
export const storage = {
  getAuthIdentity: () => environment.owner,
  getPlayerEmojiAura: () => environment.aura,
  getPreferredAssetsSet: fallback => fallback,
  getBoardStyleSet: fallback => fallback,
  setBoardStyleSet: () => {},
  getBoardColorSetsByTheme: fallback => fallback,
};
export const getOwnProfilePresentation = () => environment.selection;
export const subscribeOwnProfilePresentation = listener => {
  window.addEventListener('profile-change', listener);
  return () => window.removeEventListener('profile-change', listener);
};
export const getActiveInventoryItemSelection = () => environment.selection;
export const setOwnershipVerifiedIdCardEmoji = (id, aura) => {
  environment.writes.push(['avatar', id, aura]);
  environment.selection = { ...environment.selection, avatarId: id - 1000 };
  environment.aura = aura;
  window.dispatchEvent(new Event("profile-change"));
};
export const setOwnershipVerifiedSpecialItem = id => {
  environment.writes.push(['special', id]);
  environment.selection = { ...environment.selection, specialIds: new Set([id]) };
  window.dispatchEvent(new Event("profile-change"));
};
export const subscribeToProfileEventPrizes = (profileId, update) => {
  update(environment.hasEventPrizes
    ? { prize: { eventId: 'NN3eRzoZo80', prizeId: '1092', profileId, place: 1, assignedAtMs: 100 } }
    : {});
  return () => {};
};
export const withdrawProfileEventPrize = (eventId, prizeId, address) =>
  new Promise((resolve, reject) => environment.withdrawals.push({ eventId, prizeId, address, resolve, reject }));
`;
const harnessSource = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { InventoryModal } from '/src/ui/InventoryModal.tsx';
import { environment, identity, subscribeToProfileEventPrizes, withdrawProfileEventPrize } from 'inventory-environment';
const eventClient = {subscribeToProfileEventPrizes,withdrawEventPrize:withdrawProfileEventPrize};
Date.now = () => environment.now;
const root = createRoot(document.getElementById('root'));
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') environment.bubbledEscapes += 1;
});
window.inventoryHarness = {
  required(value) { if (value === null || value === undefined) throw new Error("picker-fixture-value-missing"); return value; },
  environment,
  render(profileId = 'a') {
    const authState = identity(profileId);
    environment.owner = authState;
    flushSync(() => root.render(React.createElement(React.StrictMode, null,
      React.createElement(InventoryModal, {eventClient,
        key: JSON.stringify([true, profileId, authState.solAddress, authState.ethAddress]),
        id: 'inventory', authState,
        onDismiss: () => environment.inventoryDismissals += 1,
        onPreviewOutsideDismiss: () => environment.outsideDismissals += 1,
      }))));
  },
  resolve(index, status = 'completed') {
    environment.withdrawals[index].resolve({ ok: true, status });
  },
  reject(index, code, message = '') {
    environment.withdrawals[index].reject({ code, message });
  },
  async resolveNfts(profileId, snapshot, requestId) {
    const matches = request => request.identity.profileId === profileId && (requestId === undefined || request.requestId === requestId);
    const requests = environment.pendingNftRequests.filter(matches);
    environment.pendingNftRequests = environment.pendingNftRequests.filter(request => !matches(request));
    for (const request of requests) request.resolve(snapshot);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  },
  dispose() { flushSync(() => root.unmount()); },
};
window.inventoryHarness.render();
`;

/** @param {(page: import("playwright").Page) => Promise<void>} run @param {{eventPrizes?: boolean}} [options] */
async function fixture(run, { eventPrizes = true } = {}) {
  const stubbedModules = new Set(
    [
      "services/nftService",
      "utils/storage",
      "ui/shinyCardUiPort",
      "connection/ownProfileStore",
    ].map((name) => path.join(repository, "src", name)),
  );
  const server = await createBrowserViteServer({
    optimizeDeps: {
      include: [
        "react",
        "react-dom/client",
        "styled-components",
        "@mons/shared/event-prizes",
        "@mons/shared/solana",
      ],
    },
    plugins: [
      {
        name: "inventory-preview-fixture",
        enforce: "pre",
        configureServer(server) {
          server.middlewares.use((request, response, next) => {
            if (request.url !== "/__inventory") return next();
            response.setHeader("Content-Type", "text/html");
            response.end(
              '<meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="/__inventory-harness.js"></script>',
            );
          });
        },
        resolveId(id, importer) {
          if (id === "/__inventory-harness.js") return "\0inventory-harness";
          if (id === "inventory-environment") return "\0inventory-environment";
          if (importer && id.startsWith(".")) {
            const resolved = path
              .resolve(path.dirname(importer), id)
              .replace(/\.(ts|tsx)$/, "");
            if (stubbedModules.has(resolved)) return "\0inventory-environment";
          }
        },
        load(id) {
          if (id === "\0inventory-harness") return harnessSource;
          if (id === "\0inventory-environment") return environmentSource;
        },
      },
    ],
  });
  await withBrowser(server, async ({ browser, origin }) => {
    const context = await browser.newContext({
      viewport: { width: 1000, height: 760 },
      reducedMotion: "reduce",
    });
    await context.addInitScript(
      (options) => {
        window.inventoryFixtureOptions = options;
      },
      { eventPrizes },
    );
    context.setDefaultTimeout(10000);
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin === origin) return route.continue();
      if (url.origin === "https://cdn.lil.org") {
        return route.fulfill({
          contentType: "image/svg+xml",
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="blue"/></svg>',
        });
      }
      return route.abort();
    });
    const page = await context.newPage();
    /** @type {string[]} */
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${origin}/__inventory`);
    try {
      await page
        .getByRole("button", { name: "View avatar 1009", exact: true })
        .waitFor();
      await run(page);
    } catch (error) {
      if (errors.length) throw new AggregateError([error, ...errors]);
      throw error;
    }
    assert.deepEqual(errors, []);
  });
}

/** @param {import("playwright").Page} page */
const preview = (page, name = previewLabel) =>
  page.getByRole("dialog", { name, exact: true });
/** @param {import("playwright").Page} page */
const openPrize = async (page) => {
  await page.getByRole("button", { name: prizeTileLabel, exact: true }).click();
  await page.getByRole("button", { name: "Withdraw", exact: true }).click();
  await page.getByRole("textbox", { name: "Solana address" }).waitFor();
};

/** @param {{id: number, count: number}[]} avatars @returns {import("./fixtures/pickerBrowserGlobals.ts").FixtureNftSnapshot} */
const nftSnapshot = (avatars, expiresAtMs = 1010000) => ({
  data: {
    ok: true,
    swagpack_avatars: avatars,
    specials: [],
    swagpack_reactions: [],
  },
  expiresAtMs,
});

test(
  "an open Collectibles preview follows the current profile selection without writing",
  { timeout: 30_000 },
  async () => {
    await fixture(async (page) => {
      const tile = page.getByRole("button", { name: /View collectible 1/ });
      await tile.click();
      const use = page.getByRole("button", {
        name: "Use card background",
        exact: true,
      });
      await use.waitFor();
      const select = (/** @type {boolean} */ active) =>
        page.evaluate((active) => {
          window.inventoryHarness.environment.selection = {
            avatarId: null,
            specialIds: new Set(active ? [1] : []),
          };
          window.dispatchEvent(new Event("profile-change"));
        }, active);
      await select(true);
      const current = page.getByRole("button", {
        name: "Current Background",
        exact: true,
      });
      assert.equal(await current.isDisabled(), true);
      assert.equal(
        await tile.getAttribute("aria-label"),
        "View collectible 1, current",
      );
      await select(false);
      assert.equal(await use.isEnabled(), true);
      assert.equal(await tile.getAttribute("aria-label"), "View collectible 1");
      assert.deepEqual(
        await page.evaluate(() => window.inventoryHarness.environment.writes),
        [],
      );
    });
  },
);

test(
  "inventory preview preserves apply rules, focus, Escape capture, and outside dismissal",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      const avatar = page.getByRole("button", {
        name: "View avatar 1009",
        exact: true,
      });
      await avatar.click();
      await page.waitForFunction(
        () =>
          document.activeElement?.getAttribute("aria-label") === "Avatar 1009",
      );
      assert.equal(
        await page.locator('[data-inventory-item-preview="true"]').count(),
        2,
      );
      await page.keyboard.press("Tab");
      assert.equal(
        await page
          .getByRole("button", { name: "Set avatar", exact: true })
          .evaluate((node) => node === document.activeElement),
        true,
      );
      await page.keyboard.press("Enter");
      await page
        .getByRole("button", { name: "Set avatar", exact: true })
        .waitFor({ state: "hidden" });
      assert.deepEqual(
        await page.evaluate(() => window.inventoryHarness.environment.writes),
        [["avatar", 1009, "rainbow"]],
      );
      await page.keyboard.press("Escape");
      await preview(page, "Avatar 1009").waitFor({ state: "hidden" });
      await page.waitForFunction(
        () =>
          document.activeElement?.getAttribute("aria-label") ===
          "View avatar 1009, current",
      );
      assert.deepEqual(
        await page.evaluate(() => [
          window.inventoryHarness.environment.bubbledEscapes,
          window.inventoryHarness.environment.inventoryDismissals,
        ]),
        [0, 0],
      );
      await page
        .getByRole("button", { name: "View collectible 1", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Use card background", exact: true })
        .click();
      assert.equal(
        await page
          .getByRole("button", { name: "Current Background", exact: true })
          .isDisabled(),
        true,
      );
      await preview(page, "Collectible 1")
        .locator("img")
        .click({ force: true });
      await preview(page, "Collectible 1").waitFor({ state: "hidden" });
      assert.equal(
        await page.evaluate(
          () => window.inventoryHarness.environment.outsideDismissals,
        ),
        1,
      );
      assert.equal(
        await page
          .getByRole("dialog", { name: "Collectibles", exact: true })
          .isVisible(),
        true,
      );
    });
  },
);

test(
  "inventory ownership and snapshot freshness remain required for applying items",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      await page
        .getByRole("button", { name: "View avatar 1009", exact: true })
        .click();
      await page.evaluate(() => {
        window.inventoryHarness.environment.owner = {
          ...window.inventoryHarness.environment.owner,
          profileId: "b",
        };
      });
      await page
        .getByRole("button", { name: "Set avatar", exact: true })
        .click();
      assert.deepEqual(
        await page.evaluate(() => window.inventoryHarness.environment.writes),
        [],
      );
      const requests = await page.evaluate(() => {
        window.inventoryHarness.environment.owner.profileId = "a";
        window.inventoryHarness.environment.now += 10001;
        return window.inventoryHarness.environment.nftRequests.length;
      });
      await page
        .getByRole("button", { name: "Set avatar", exact: true })
        .click();
      await page.waitForFunction(
        (count) =>
          window.inventoryHarness.environment.nftRequests.length > count,
        requests,
      );
      assert.deepEqual(
        await page.evaluate(() => window.inventoryHarness.environment.writes),
        [],
      );
      await page
        .getByRole("button", { name: "View avatar 1009", exact: true })
        .waitFor();
      await page
        .getByRole("button", { name: "Set avatar", exact: true })
        .click();
      assert.deepEqual(
        await page.evaluate(() => window.inventoryHarness.environment.writes),
        [["avatar", 1009, "rainbow"]],
      );
    });
  },
);

test(
  "prize withdrawal validates, traps focus, prevents duplicate submission, and supports retry and completion",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      await openPrize(page);
      const address = page.getByRole("textbox", { name: "Solana address" });
      assert.equal(await address.inputValue(), recipientAddress);
      assert.equal(
        await address.evaluate((node) => node === document.activeElement),
        true,
      );
      await page.keyboard.press("Tab");
      assert.equal(
        await page
          .getByRole("button", { name: "Send", exact: true })
          .evaluate((node) => node === document.activeElement),
        true,
      );
      await page.keyboard.press("Tab");
      assert.equal(
        await address.evaluate((node) => node === document.activeElement),
        true,
      );
      await page.keyboard.press("Shift+Tab");
      assert.equal(
        await page
          .getByRole("button", { name: "Send", exact: true })
          .evaluate((node) => node === document.activeElement),
        true,
      );
      await address.fill("bad");
      await address.press("Enter");
      assert.equal(await address.getAttribute("aria-invalid"), "true");
      assert.equal(
        await page.getByText("Enter a valid Solana address.").isVisible(),
        true,
      );
      assert.equal(
        await page.evaluate(
          () => window.inventoryHarness.environment.withdrawals.length,
        ),
        0,
      );
      await address.fill(`  ${recipientAddress}  `);
      await page.getByRole("button", { name: "Send", exact: true }).evaluate(
        /** @param {HTMLButtonElement} button */ (button) => {
          button.click();
          button.click();
          document.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "Escape",
              bubbles: true,
              cancelable: true,
            }),
          );
          const preview = document.querySelector(
            '[data-inventory-item-preview="true"]',
          );
          if (!(preview instanceof HTMLElement))
            throw new Error("preview-missing");
          preview.click();
        },
      );
      await page
        .getByRole("button", { name: "Sending...", exact: true })
        .waitFor();
      assert.equal(
        await page.evaluate(
          () => window.inventoryHarness.environment.withdrawals.length,
        ),
        1,
      );
      assert.equal(
        await page.evaluate(
          () =>
            window.inventoryHarness.required(
              window.inventoryHarness.environment.withdrawals[0],
            ).address,
        ),
        recipientAddress,
      );
      await page.keyboard.press("Escape");
      await page.mouse.click(5, 5);
      assert.equal(await preview(page).isVisible(), true);
      assert.equal(
        await page.evaluate(
          () => window.inventoryHarness.environment.outsideDismissals,
        ),
        0,
      );
      assert.equal(
        await page.evaluate(
          () => window.inventoryHarness.environment.bubbledEscapes,
        ),
        0,
      );
      await page.evaluate(() =>
        window.inventoryHarness.reject(
          0,
          "functions/failed-precondition",
          "Use the original destination",
        ),
      );
      await page
        .getByText("Retry with the original destination address.")
        .waitFor();
      assert.equal(await address.isEnabled(), true);
      assert.equal(
        await address.evaluate((node) => node === document.activeElement),
        true,
      );
      await address.fill(` ${recipientAddress} `);
      assert.equal(
        await page
          .getByText("Retry with the original destination address.")
          .count(),
        0,
      );
      await address.press("Enter");
      await page.waitForFunction(
        () => window.inventoryHarness.environment.withdrawals.length === 2,
      );
      await page.evaluate(() =>
        window.inventoryHarness.resolve(1, "processing"),
      );
      await page
        .getByText("Could not send the prize. Please try again.")
        .waitFor();
      assert.equal(
        await page
          .getByRole("button", { name: prizeTileLabel, exact: true })
          .count(),
        1,
      );
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await page.waitForFunction(
        () => window.inventoryHarness.environment.withdrawals.length === 3,
      );
      await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
      await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
      await page.evaluate(() => window.inventoryHarness.resolve(2));
      await page
        .getByRole("button", { name: "Success", exact: true })
        .waitFor();
      assert.equal(
        await page
          .getByRole("button", { name: prizeTileLabel, exact: true })
          .count(),
        0,
      );
      await page.keyboard.press("Escape");
      assert.equal(await preview(page).isVisible(), true);
      await page.clock.runFor(999);
      assert.equal(await preview(page).isVisible(), true);
      assert.equal(
        await page
          .getByRole("button", { name: "Success", exact: true })
          .isDisabled(),
        true,
      );
      await page.clock.runFor(1);
      await preview(page).waitFor({ state: "hidden" });
      assert.equal(
        await page
          .getByRole("dialog", { name: "Collectibles", exact: true })
          .isVisible(),
        true,
      );
      assert.equal(
        await page.evaluate(
          () => window.inventoryHarness.environment.outsideDismissals,
        ),
        0,
      );
    });
  },
);

test(
  "prize withdrawal preserves server error messages and restores editing for retry",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      await openPrize(page);
      const address = page.getByRole("textbox", { name: "Solana address" });
      const cases = /** @type {const} */ ([
        [
          { code: "functions/invalid-argument" },
          "Enter a valid Solana address.",
        ],
        [
          {
            code: "invalid-argument",
            message: "Choose a destination other than the current owner",
          },
          "Choose a different destination address.",
        ],
        [{ code: "not-found" }, "This prize is no longer available."],
        [
          { code: "functions/permission-denied" },
          "This prize is no longer available.",
        ],
        [
          { code: "aborted" },
          "Withdrawal is already being processed. Try again shortly.",
        ],
        [
          { code: "functions/failed-precondition", message: "Unavailable" },
          "This prize cannot be withdrawn right now.",
        ],
        [
          { code: 42, message: 42 },
          "Could not send the prize. Please try again.",
        ],
        [null, "Could not send the prize. Please try again."],
      ]);
      for (const [index, [error, message]] of cases.entries()) {
        await address.fill(`${recipientAddress}${" ".repeat(index + 1)}`);
        assert.equal(await preview(page).getByRole("status").textContent(), "");
        await page.getByRole("button", { name: "Send", exact: true }).click();
        await page.evaluate(
          ({ index, error }) =>
            window.inventoryHarness
              .required(window.inventoryHarness.environment.withdrawals[index])
              .reject(error),
          { index, error },
        );
        await page.getByText(message, { exact: true }).waitFor();
        assert.equal(await address.inputValue(), recipientAddress);
        assert.equal(await address.getAttribute("aria-invalid"), "true");
        assert.equal(await address.isEnabled(), true);
        assert.equal(
          await address.evaluate((node) => node === document.activeElement),
          true,
        );
        assert.equal(
          await page
            .getByRole("button", { name: prizeTileLabel, exact: true })
            .count(),
          1,
        );
      }
      await page.keyboard.press("Escape");
      await preview(page).waitFor({ state: "hidden" });
    });
  },
);

test(
  "prize preview resets on reopen and follows compact visual viewports",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      await page.setViewportSize({ width: 390, height: 430 });
      await openPrize(page);
      const address = page.getByRole("textbox", { name: "Solana address" });
      await page.waitForFunction(
        () =>
          getComputedStyle(
            window.inventoryHarness.required(
              document.querySelector('[aria-modal="true"]'),
            ),
          ).display === "grid",
      );
      const bounds = required(await address.boundingBox());
      assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 430);
      const viewport = await preview(page).boundingBox();
      assert.deepEqual(viewport, { x: 0, y: 0, width: 390, height: 430 });
      await address.fill("invalid");
      await address.press("Enter");
      await page.keyboard.press("Escape");
      await page
        .getByRole("button", { name: prizeTileLabel, exact: true })
        .click();
      assert.equal(
        await page.getByRole("textbox", { name: "Solana address" }).count(),
        0,
      );
      await page.getByRole("button", { name: "Withdraw", exact: true }).click();
      assert.equal(await address.inputValue(), recipientAddress);
      assert.equal(
        await page.getByText("Enter a valid Solana address.").count(),
        0,
      );
      await page.setViewportSize({ width: 1000, height: 760 });
      await page.waitForFunction(
        () =>
          getComputedStyle(
            window.inventoryHarness.required(
              document.querySelector('[aria-modal="true"]'),
            ),
          ).display === "flex",
      );
    });
  },
);

test(
  "late withdrawal completion cannot dismiss or mutate a new identity's preview",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      await openPrize(page);
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await page.waitForFunction(
        () => window.inventoryHarness.environment.withdrawals.length === 1,
      );
      await page.evaluate(() => window.inventoryHarness.render("b"));
      await openPrize(page);
      await page.clock.install();
      await page.evaluate(() => window.inventoryHarness.resolve(0));
      await page.clock.fastForward(2000);
      assert.equal(await preview(page).isVisible(), true);
      assert.equal(
        await page
          .getByRole("button", { name: "Send", exact: true })
          .isEnabled(),
        true,
      );
      assert.equal(
        await page
          .getByRole("button", { name: prizeTileLabel, exact: true })
          .count(),
        1,
      );
      assert.equal(
        await page
          .getByRole("textbox", { name: "Solana address" })
          .evaluate((node) => node === document.activeElement),
        true,
      );
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await page.evaluate(() => window.inventoryHarness.resolve(1));
      await page
        .getByRole("button", { name: "Success", exact: true })
        .waitFor();
      await page.evaluate(() => window.inventoryHarness.render("c"));
      await openPrize(page);
      await page.clock.fastForward(2000);
      assert.equal(await preview(page).isVisible(), true);
      assert.equal(
        await page
          .getByRole("button", { name: "Send", exact: true })
          .isEnabled(),
        true,
      );
      assert.equal(
        await page
          .getByRole("textbox", { name: "Solana address" })
          .evaluate((node) => node === document.activeElement),
        true,
      );
    });
  },
);

test(
  "late withdrawal rejection cannot change a new identity's preview or an unmounted modal",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      await openPrize(page);
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await page.evaluate(() => window.inventoryHarness.render("b"));
      await openPrize(page);
      const address = page.getByRole("textbox", { name: "Solana address" });
      await address.fill(` ${recipientAddress} `);
      await page.evaluate(async () => {
        window.inventoryHarness.reject(0, "functions/permission-denied");
        await new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        );
      });
      assert.equal(await preview(page).isVisible(), true);
      assert.equal(await preview(page).getByRole("status").textContent(), "");
      assert.equal(await address.inputValue(), ` ${recipientAddress} `);
      assert.equal(
        await address.evaluate((node) => node === document.activeElement),
        true,
      );
      assert.equal(
        await page
          .getByRole("button", { name: "Send", exact: true })
          .isEnabled(),
        true,
      );
      assert.equal(
        await page
          .getByRole("button", { name: prizeTileLabel, exact: true })
          .count(),
        1,
      );
      await address.press("Enter");
      await page.evaluate(async () => {
        window.inventoryHarness.dispose();
        window.inventoryHarness.reject(1, "functions/aborted");
        await new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        );
      });
      assert.equal(await page.locator("#root").innerHTML(), "");
      assert.equal(await preview(page).count(), 0);
      assert.deepEqual(
        await page.evaluate(() => [
          window.inventoryHarness.environment.outsideDismissals,
          window.inventoryHarness.environment.inventoryDismissals,
        ]),
        [0, 0],
      );
    });
  },
);

test(
  "late inventory responses cannot overwrite a newer request for the same mounted identity",
  { timeout: 60000 },
  async () => {
    await fixture(
      async (page) => {
        await page.evaluate(() => {
          window.inventoryHarness.environment.deferNfts = true;
          window.inventoryHarness.render();
        });
        await page.waitForFunction(
          () =>
            window.inventoryHarness.environment.pendingNftRequests.length === 1,
        );
        const olderRequest = await page.evaluate(
          () =>
            window.inventoryHarness.required(
              window.inventoryHarness.environment.pendingNftRequests[0],
            ).requestId,
        );
        await page.evaluate(() => window.inventoryHarness.render());
        await page.waitForFunction(
          () =>
            window.inventoryHarness.environment.pendingNftRequests.length === 2,
        );
        const newerRequest = await page.evaluate(
          () =>
            window.inventoryHarness.required(
              window.inventoryHarness.environment.pendingNftRequests[1],
            ).requestId,
        );
        await page.evaluate(
          ({ snapshot, requestId }) =>
            window.inventoryHarness.resolveNfts("a", snapshot, requestId),
          {
            snapshot: nftSnapshot([{ id: 12, count: 1 }]),
            requestId: newerRequest,
          },
        );
        await page
          .getByRole("button", { name: "View avatar 1012", exact: true })
          .waitFor();
        await page.evaluate(
          ({ snapshot, requestId }) =>
            window.inventoryHarness.resolveNfts("a", snapshot, requestId),
          {
            snapshot: nftSnapshot([{ id: 11, count: 1 }]),
            requestId: olderRequest,
          },
        );
        assert.equal(
          await page
            .getByRole("button", { name: "View avatar 1012", exact: true })
            .count(),
          1,
        );
        assert.equal(
          await page
            .getByRole("button", { name: "View avatar 1011", exact: true })
            .count(),
          0,
        );
      },
      { eventPrizes: false },
    );
  },
);

test(
  "late inventory responses cannot replace a new identity's items or update an unmounted modal",
  { timeout: 60000 },
  async () => {
    await fixture(
      async (page) => {
        await page.evaluate(() => {
          window.inventoryHarness.environment.deferNfts = true;
          window.inventoryHarness.render();
        });
        await page.getByText("LOADING...", { exact: true }).waitFor();
        await page.waitForFunction(() =>
          window.inventoryHarness.environment.pendingNftRequests.some(
            (request) => request.identity.profileId === "a",
          ),
        );
        await page.evaluate(() => window.inventoryHarness.render("b"));
        await page.waitForFunction(() =>
          window.inventoryHarness.environment.pendingNftRequests.some(
            (request) => request.identity.profileId === "b",
          ),
        );
        await page.evaluate(
          (snapshot) => window.inventoryHarness.resolveNfts("b", snapshot),
          nftSnapshot([{ id: 11, count: 1 }]),
        );
        await page
          .getByRole("button", { name: "View avatar 1011", exact: true })
          .waitFor();
        await page.evaluate(
          (snapshot) => window.inventoryHarness.resolveNfts("a", snapshot),
          nftSnapshot([{ id: 9, count: 3 }]),
        );
        assert.equal(
          await page
            .getByRole("button", { name: "View avatar 1011", exact: true })
            .count(),
          1,
        );
        assert.equal(
          await page
            .getByRole("button", { name: "View avatar 1009", exact: true })
            .count(),
          0,
        );
        await page.evaluate(() => window.inventoryHarness.render("b"));
        await page.getByText("LOADING...", { exact: true }).waitFor();
        await page.waitForFunction(() =>
          window.inventoryHarness.environment.pendingNftRequests.some(
            (request) => request.identity.profileId === "b",
          ),
        );
        const requestsAtUnmount = await page.evaluate(() => {
          window.inventoryHarness.dispose();
          return window.inventoryHarness.environment.nftRequests.length;
        });
        await page.evaluate(
          (snapshot) => window.inventoryHarness.resolveNfts("b", snapshot),
          nftSnapshot([{ id: 12, count: 1 }], 999999),
        );
        assert.equal(
          await page.evaluate(
            () => window.inventoryHarness.environment.nftRequests.length,
          ),
          requestsAtUnmount,
        );
        assert.equal(await page.locator("#root").innerHTML(), "");
        assert.deepEqual(
          await page.evaluate(() => window.inventoryHarness.environment.writes),
          [],
        );
      },
      { eventPrizes: false },
    );
  },
);

test(
  "inventory retries an expired positive snapshot once and displays the fresh result",
  { timeout: 60000 },
  async () => {
    await fixture(
      async (page) => {
        const requests = await page.evaluate(
          (responses) => {
            const environment = window.inventoryHarness.environment;
            const requests = environment.nftRequests.length;
            environment.nftResponses = [...responses];
            window.inventoryHarness.render();
            return requests;
          },
          [
            nftSnapshot([{ id: 11, count: 1 }], 999999),
            nftSnapshot([{ id: 12, count: 1 }]),
          ],
        );
        await page
          .getByRole("button", { name: "View avatar 1012", exact: true })
          .waitFor();
        assert.equal(
          await page.evaluate(
            () => window.inventoryHarness.environment.nftRequests.length,
          ),
          requests + 2,
        );
        assert.equal(
          await page
            .getByRole("button", { name: "View avatar 1011", exact: true })
            .count(),
          0,
        );
      },
      { eventPrizes: false },
    );
  },
);

test(
  "inventory rejects snapshots that remain expired or were invalidated",
  { timeout: 60000 },
  async () => {
    await fixture(
      async (page) => {
        const expired = nftSnapshot([{ id: 11, count: 1 }], 999999);
        const invalidated = nftSnapshot([{ id: 11, count: 1 }], 0);
        for (const responses of /** @type {const} */ ([
          [expired, expired],
          [invalidated],
        ])) {
          const requests = await page.evaluate((responses) => {
            const environment = window.inventoryHarness.environment;
            const requests = environment.nftRequests.length;
            environment.nftResponses = [...responses];
            window.inventoryHarness.render();
            return requests;
          }, responses);
          await page.waitForFunction(
            (count) =>
              window.inventoryHarness.environment.nftRequests.length >= count,
            requests + responses.length,
          );
          await page.getByText("Failed to load.", { exact: true }).waitFor();
          assert.equal(
            await page.evaluate(
              () => window.inventoryHarness.environment.nftRequests.length,
            ),
            requests + responses.length,
          );
          assert.equal(
            await page.getByRole("button", { name: /^View avatar / }).count(),
            0,
          );
          assert.equal(
            await page.getByRole("link", { name: "Get Swag Pack" }).count(),
            0,
          );
        }
      },
      { eventPrizes: false },
    );
  },
);

test(
  "inventory distinguishes a failed request from a successful empty inventory",
  { timeout: 60000 },
  async () => {
    await fixture(
      async (page) => {
        await page.evaluate(() => {
          window.inventoryHarness.environment.nftResponses = [
            { error: "Inventory unavailable" },
          ];
          window.inventoryHarness.render();
        });
        await page.getByText("Failed to load.", { exact: true }).waitFor();
        assert.equal(
          await page.getByText("LOADING...", { exact: true }).count(),
          0,
        );
        assert.equal(
          await page.getByRole("button", { name: /^View avatar / }).count(),
          0,
        );
        await page.evaluate((snapshot) => {
          window.inventoryHarness.environment.nftResponses = [snapshot];
          window.inventoryHarness.render();
        }, nftSnapshot([]));
        await page.getByRole("link", { name: "Get Swag Pack" }).waitFor();
        assert.equal(
          await page.getByText("Failed to load.", { exact: true }).count(),
          0,
        );
        assert.equal(
          await page.getByText("LOADING...", { exact: true }).count(),
          0,
        );
      },
      { eventPrizes: false },
    );
  },
);
