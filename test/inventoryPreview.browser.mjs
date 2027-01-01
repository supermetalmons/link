import {
  createComponentFixture,
  serveCdnImage,
} from "./support/componentFixture.ts";
import { required } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import test from "node:test";

const recipientAddress = "11111111111111111111111111111111";
const prizeTileLabel = "View place 1 prize from event NN3eRzoZo80";
const previewLabel = "Place 1 event prize";

const openInventory = createComponentFixture({
  route: "/__inventory",
  harness: "inventoryPreviewHarness.tsx",
  html: '<meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div>',
  ready: () => !!window.inventoryHarness,
  replacements: {
    "inventoryPreviewEnvironment.ts": [
      "services/nftService",
      "utils/storage",
      "ui/shinyCardUiPort",
      "connection/ownProfileStore",
    ],
  },
});

/** @param {(page: import("playwright").Page) => Promise<void>} run @param {{eventPrizes?: boolean}} [options] */
function fixture(run, { eventPrizes = true } = {}) {
  return openInventory(
    async (page) => {
      await page
        .getByRole("button", { name: "View avatar 1009", exact: true })
        .waitFor();
      await run(page);
    },
    {
      context: {
        viewport: { width: 1000, height: 760 },
        reducedMotion: "reduce",
      },
      timeout: 10000,
      setup: (page) =>
        page.addInitScript(
          (options) => {
            window.inventoryFixtureOptions = options;
          },
          { eventPrizes },
        ),
      externalRequest: serveCdnImage,
    },
  );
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

/** @param {{id: number, count: number}[]} avatars @returns {import("../src/services/nftService.ts").NftFetchSnapshot} */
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
