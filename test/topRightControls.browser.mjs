import { devices } from "./browserViteServer.mjs";
import {
  createComponentFixture,
  serveCdnImage,
} from "./support/componentFixture.ts";
import { required } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import { browserTest as test } from "./support/browserTest.ts";

const openControls = createComponentFixture({
  route: "/__top-right",
  harness: "topRightControlsHarness.tsx",
  html: '<meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><div id="outside" style="position:fixed;left:5px;bottom:80px;width:60px;height:40px">Outside</div><button id="outside-button" style="position:fixed;left:5px;bottom:130px">Other button</button><input id="outside-input" aria-label="Other input" style="position:fixed;left:5px;bottom:180px;width:80px"><button id="prevented" style="position:fixed;left:5px;bottom:230px">Prevented</button>',
  ready: () => !!window.topRightHarness,
  replacements: {
    "topRightControlsEnvironment.tsx": [
      "services/nftService",
      "utils/storage",
      "ui/shinyCardUiPort",
      "connection/ownProfileStore",
      "content/music",
      "hooks/useGameAssets",
      "hooks/useMaterialImages",
      "ui/Leaderboard",
      "ui/event/EventCreateForm",
      "ui/event/useEventCreateForm",
    ],
  },
});

/** @param {(page: import("playwright").Page, activate: (locator: import("playwright").Locator) => Promise<void>) => Promise<void>} run @param {{mobile?: boolean, mainMenu?: boolean}} [options] */
async function fixture(run, { mobile = false, mainMenu = false } = {}) {
  await openControls(
    async (page) => {
      await page.locator("#top-right-more-button").waitFor();
      assert.equal(
        await page.evaluate(() => window.topRightHarness.isMobile),
        mobile,
      );
      await run(page, async (locator) =>
        mobile ? locator.tap() : locator.click(),
      );
    },
    {
      context: {
        ...(mobile
          ? devices["iPhone 13"]
          : { viewport: { width: 1000, height: 800 } }),
        reducedMotion: "reduce",
      },
      timeout: 10000,
      setup: (page) =>
        page.addInitScript(
          (options) => {
            window.fixtureOptions = options;
          },
          { mainMenu },
        ),
      externalRequest: serveCdnImage,
    },
  );
}

/** @param {import("playwright").Page} page */
const state = (page) => page.evaluate(() => window.topRightHarness.getState());
/** @param {import("playwright").Page} page */
const calls = (page) => page.evaluate(() => window.topRightHarness.calls);
/** @param {import("playwright").Page} page @param {string} name */
const trigger = (page, name) => page.locator(`#top-right-${name}-button`);
/** @param {import("playwright").Page} page @param {string} name */
const popover = (page, name) => page.locator(`#top-right-${name}-popover`);
/** @param {import("playwright").Page} page @param {string} selector */
const focusIs = (page, selector) =>
  page.waitForFunction(
    (selector) => document.activeElement === document.querySelector(selector),
    selector,
  );
/** @param {import("playwright").Page} page */
const frames = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
/** @param {import("playwright").Page} page */
const clearCalls = (page) =>
  page.evaluate(() => window.topRightHarness.clearCalls());
/** @param {import("playwright").Page} page @param {Parameters<typeof window.topRightHarness.invoke>[0]} name */
const invoke = (page, name) =>
  page.evaluate((name) => window.topRightHarness.invoke(name), name);
/** @param {import("playwright").Page} page @param {string} name @param {(locator: import("playwright").Locator) => Promise<void>} [activate] */
const open = async (page, name, activate = (locator) => locator.click()) => {
  await activate(trigger(page, name));
  await focusIs(
    page,
    name === "music"
      ? '[aria-label="Previous track"]'
      : `#top-right-${name === "gem" ? "inventory" : name}-popover`,
  );
};

test(
  "top-right controls preserve IDs, ARIA, toggle semantics, and current callback ordering",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      for (const [name, label, controlled] of /** @type {const} */ ([
        ["more", "More", "more"],
        ["music", "Music", "music"],
        ["gem", "Collectibles", "inventory"],
      ])) {
        assert.equal(
          await trigger(page, name).getAttribute("aria-label"),
          label,
        );
        assert.equal(
          await trigger(page, name).getAttribute("aria-haspopup"),
          "dialog",
        );
        assert.equal(
          await trigger(page, name).getAttribute("aria-controls"),
          `top-right-${controlled}-popover`,
        );
        assert.equal(
          await trigger(page, name).getAttribute("aria-expanded"),
          "false",
        );
        assert.equal(
          await trigger(page, name).getAttribute("class"),
          `${name}-button`,
        );
      }
      await clearCalls(page);
      await open(page, "more");
      assert.deepEqual(await calls(page), [
        ["before-open", 1, false],
        ["profile-close"],
        ["bottom-close"],
        ["after-before-open", false],
      ]);
      assert.equal((await state(page)).visible, true);
      await trigger(page, "more").click();
      assert.equal((await state(page)).visible, false);
      assert.equal(
        (await calls(page)).filter((call) => call[0] === "before-open").length,
        1,
      );
      await open(page, "more");
      await open(page, "music");
      assert.deepEqual((await state(page)).expanded, [
        "top-right-music-button",
      ]);
      await page.evaluate(() =>
        window.topRightHarness.render({ callbackVersion: 2 }),
      );
      await open(page, "more");
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      assert.deepEqual((await calls(page)).at(-1), [
        "settings",
        "top-right-more-button",
        2,
        false,
      ]);
      await open(page, "more");
      await page.getByRole("button", { name: "Log Out", exact: true }).click();
      assert.deepEqual((await calls(page)).at(-1), [
        "logout",
        "top-right-more-button",
        2,
        false,
      ]);
    });
  },
);

test("help includes all three status icons on the first render", async () => {
  await fixture(async (page) => {
    assert.equal(
      await page.evaluate(() => window.topRightHarness.initialStatusIconCount),
      3,
    );
  });
});

test(
  "opening and Escape focus each dialog and its matching trigger",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      for (const name of /** @type {const} */ (["more", "music", "gem"])) {
        await open(page, name);
        await page.keyboard.press("Escape");
        await focusIs(page, `#top-right-${name}-button`);
        assert.equal((await state(page)).visible, false);
      }
      await page.evaluate(() =>
        window.topRightHarness.setIdentity({ authStatus: "unauthenticated" }),
      );
      assert.equal(
        await trigger(page, "info").getAttribute("aria-label"),
        "Info",
      );
      assert.equal(
        await trigger(page, "info").getAttribute("aria-controls"),
        "top-right-info-popover",
      );
      await trigger(page, "info").focus();
      await page.keyboard.press("Enter");
      await focusIs(page, "#top-right-info-popover");
      await page.keyboard.press("Escape");
      await focusIs(page, "#top-right-info-button");
      assert.equal((await state(page)).visible, false);
    });
  },
);

test(
  "outside input restores abandoned focus without stealing focus claimed elsewhere",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      await open(page, "more");
      await page.locator("#outside").click();
      await focusIs(page, "#top-right-more-button");
      assert.equal((await state(page)).outsideDismissed, true);
      for (const id of /** @type {const} */ ([
        "outside-button",
        "outside-input",
      ])) {
        await open(page, "music");
        await page.locator(`#${id}`).click();
        await frames(page);
        await focusIs(page, `#${id}`);
        assert.equal((await state(page)).visible, false);
      }
      await open(page, "more");
      await page.locator("#prevented").click();
      await focusIs(page, "#top-right-more-button");
      await open(page, "more");
      await page.locator("#outside-input").focus();
      const outsideBox = required(await page.locator("#outside").boundingBox());
      await page.mouse.move(outsideBox.x + 5, outsideBox.y + 5);
      await page.mouse.down();
      await page.mouse.up();
      await frames(page);
      assert.notEqual((await state(page)).activeId, "top-right-more-button");
      await open(page, "music");
      await page.locator("#outside-button").focus();
      await invoke(page, "closeMenuAndInfoIfAny");
      await frames(page);
      await focusIs(page, "#outside-button");
      await open(page, "more");
      await page.evaluate(() => {
        window.topRightHarness
          .required(document.getElementById("outside"))
          .addEventListener(
            "mousedown",
            () => window.topRightHarness.unmount(),
            {
              once: true,
            },
          );
      });
      await page.locator("#outside").click();
      await frames(page);
      assert.equal((await state(page)).visible, false);
      assert.equal(await trigger(page, "more").count(), 0);
    });
  },
);

for (const mobile of /** @type {const} */ ([false, true])) {
  test(
    `inventory portal keeps its parent open and supports two-stage Escape (${mobile ? "touch" : "mouse"})`,
    { timeout: 60000 },
    async () => {
      await fixture(
        async (page, activate) => {
          await open(page, "gem", activate);
          const tile = page.getByRole("button", {
            name: "View avatar 1009",
            exact: true,
          });
          await activate(tile);
          const preview = page.getByRole("dialog", {
            name: "Avatar 1009",
            exact: true,
          });
          await preview.waitFor();
          await focusIs(page, '[role="dialog"][aria-label="Avatar 1009"]');
          assert.equal(await popover(page, "inventory").isVisible(), true);
          await activate(
            page.getByRole("button", { name: "Set avatar", exact: true }),
          );
          assert.equal((await state(page)).visible, true);
          assert.deepEqual(
            (await calls(page)).find((call) => call[0] === "avatar"),
            ["avatar", 1009, "rainbow"],
          );
          await page.keyboard.press("Escape");
          await preview.waitFor({ state: "hidden" });
          await focusIs(page, '[aria-label="View avatar 1009, current"]');
          assert.equal((await state(page)).visible, true);
          await page.keyboard.press("Escape");
          await focusIs(page, "#top-right-gem-button");
          assert.equal((await state(page)).visible, false);
          await open(page, "gem", activate);
          await page.keyboard.press("Enter");
          await focusIs(page, "#top-right-gem-button");
          assert.equal((await state(page)).visible, false);
          assert.equal((await state(page)).outsideDismissed, true);
        },
        { mobile },
      );
    },
  );
}

test(
  "inventory preview outside dismissal restores its tile and preserves the parent",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      await open(page, "gem");
      await page
        .getByRole("button", { name: "View collectible 1", exact: true })
        .click();
      const preview = page.getByRole("dialog", {
        name: "Collectible 1",
        exact: true,
      });
      await preview.waitFor();
      await preview.locator("img").click({ force: true });
      await preview.waitFor({ state: "hidden" });
      await focusIs(page, '[aria-label="View collectible 1"]');
      assert.equal((await state(page)).visible, true);
      assert.equal((await state(page)).outsideDismissed, true);
    });
  },
);

test(
  "auth and visibility changes invalidate only the currently incompatible popover",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      await open(page, "more");
      await page.evaluate(() =>
        window.topRightHarness.setIdentity({ authStatus: "unauthenticated" }),
      );
      assert.equal((await state(page)).visible, false);
      await open(page, "info");
      await page.evaluate(() =>
        window.topRightHarness.setIdentity({ authStatus: "authenticated" }),
      );
      assert.equal((await state(page)).visible, false);
      await open(page, "music");
      await page.evaluate(() =>
        window.topRightHarness.setIdentity({ authStatus: "unauthenticated" }),
      );
      assert.deepEqual((await state(page)).expanded, [
        "top-right-music-button",
      ]);
      await page.evaluate(() =>
        window.topRightHarness.render({ isVisible: false }),
      );
      assert.equal((await state(page)).visible, false);
      assert.equal(await page.locator(".small-top-control-buttons").count(), 0);
      await page.evaluate(() =>
        window.topRightHarness.render({ isVisible: true }),
      );
      assert.equal((await state(page)).visible, false);
      await open(page, "gem");
      await page.evaluate(() =>
        window.topRightHarness.setIdentity({ authStatus: "authenticated" }),
      );
      assert.deepEqual((await state(page)).expanded, ["top-right-gem-button"]);
      await page.evaluate(() =>
        window.topRightHarness.render({ isVisible: false }),
      );
      assert.equal(await popover(page, "inventory").count(), 0);
      await page.evaluate(() =>
        window.topRightHarness.render({ isVisible: true }),
      );
      assert.equal((await state(page)).visible, false);
    });
  },
);

test(
  "the parent preserves inventory on rerender and resets it for each identity key field",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      await open(page, "gem");
      const preview = page.getByRole("dialog", {
        name: "Avatar 1009",
        exact: true,
      });
      const openPreview = async () => {
        await page
          .getByRole("button", { name: "View avatar 1009", exact: true })
          .click();
        await preview.waitFor();
      };
      await openPreview();
      await page.evaluate(() =>
        window.topRightHarness.render({ callbackVersion: 2 }),
      );
      assert.equal(await preview.isVisible(), true);
      for (const patch of /** @type {const} */ ([
        { profileId: "profile-b" },
        { solAddress: "22222222222222222222222222222222" },
        { ethAddress: "0x1234" },
        { authStatus: "unauthenticated" },
      ])) {
        await page.evaluate(
          (patch) => window.topRightHarness.setIdentity(patch),
          patch,
        );
        await preview.waitFor({ state: "hidden" });
        assert.equal((await state(page)).visible, true);
        assert.equal(await popover(page, "inventory").isVisible(), true);
        await openPreview();
      }
    });
  },
);

test(
  "a parent identity replacement ignores late inventory data from the previous identity",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      await page.evaluate(() => {
        window.topRightHarness.environment.deferNfts = true;
      });
      await open(page, "gem");
      await page.waitForFunction(() =>
        window.topRightHarness.environment.pendingNftRequests.some(
          (request) => request.identity.profileId === "profile-a",
        ),
      );
      await page.evaluate(() =>
        window.topRightHarness.setIdentity({ profileId: "profile-b" }),
      );
      await page.waitForFunction(() =>
        window.topRightHarness.environment.pendingNftRequests.some(
          (request) => request.identity.profileId === "profile-b",
        ),
      );
      await page.evaluate(() =>
        window.topRightHarness.resolveNfts("profile-b", 11),
      );
      await page
        .getByRole("button", { name: "View avatar 1011", exact: true })
        .waitFor();
      await page.evaluate(() =>
        window.topRightHarness.resolveNfts("profile-a", 9),
      );
      await frames(page);
      assert.equal(
        await page
          .getByRole("button", { name: "View avatar 1009", exact: true })
          .count(),
        0,
      );
      assert.equal(
        await page
          .getByRole("button", { name: "View avatar 1011", exact: true })
          .count(),
        1,
      );
    });
  },
);

test(
  "music follows external playback, mute props, and StrictMode subscription cleanup",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      assert.equal((await state(page)).activeMusicSubscriptions, 1);
      const initialCounts = await page.evaluate(
        () =>
          /** @type {const} */ ([
            window.topRightHarness.environment.subscriptionStarts,
            window.topRightHarness.environment.subscriptionStops,
          ]),
      );
      assert.ok(initialCounts[0] >= 2);
      assert.equal(initialCounts[0] - initialCounts[1], 1);
      await open(page, "music");
      await clearCalls(page);
      await page
        .getByRole("button", { name: "Previous track", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Next track", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Play music", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Stop music", exact: true })
        .click();
      assert.deepEqual(await calls(page), [
        ["previous"],
        ["next"],
        ["play"],
        ["stop"],
      ]);
      await page.evaluate(() => window.topRightHarness.setPlaying(true));
      await page
        .getByRole("button", { name: "Stop music", exact: true })
        .waitFor();
      await page.evaluate(() => window.topRightHarness.setPlaying(false));
      await page
        .getByRole("button", { name: "Play music", exact: true })
        .waitFor();
      await clearCalls(page);
      await page
        .getByRole("button", { name: "Mute all audio", exact: true })
        .click();
      assert.deepEqual(await calls(page), [
        ["toggle-mute", 1],
        ["muted", true],
      ]);
      assert.equal(
        await page
          .getByRole("button", { name: "Unmute all audio", exact: true })
          .getAttribute("aria-pressed"),
        "true",
      );
      await page.evaluate(() =>
        window.topRightHarness.render({ isMuted: false, callbackVersion: 3 }),
      );
      assert.equal(
        await page
          .getByRole("button", { name: "Mute all audio", exact: true })
          .getAttribute("aria-pressed"),
        "false",
      );
      await page.evaluate(() => window.topRightHarness.unmount());
      assert.equal((await state(page)).activeMusicSubscriptions, 0);
      assert.equal((await state(page)).visible, false);
      await page.evaluate(() => {
        window.topRightHarness.setPlaying(true);
        window.topRightHarness.render();
      });
      assert.equal((await state(page)).activeMusicSubscriptions, 1);
      assert.equal((await state(page)).visible, false);
      await open(page, "music");
      await page
        .getByRole("button", { name: "Stop music", exact: true })
        .waitFor();
    });
  },
);

test(
  "menu commands, conditional closing, and transient reset retain live bindings through remounts",
  { smoke: true, timeout: 60000 },
  async () => {
    await fixture(
      async (page) => {
        for (const command of /** @type {const} */ ([
          "closeMenuAndInfoIfAny",
          "closeAllKindsOfPopups",
          "closeTransientUi",
        ])) {
          await open(page, "music");
          await clearCalls(page);
          const result = await invoke(page, command);
          assert.equal(result.visible, false);
          if (command === "closeAllKindsOfPopups")
            assert.deepEqual(await calls(page), [
              ["profile-close"],
              ["bottom-close"],
            ]);
          if (command === "closeTransientUi")
            assert.deepEqual(await calls(page), [
              ["bottom-transient", { preserveNavigationSelection: true }],
              ["match-clear"],
              ["profile-transient"],
              ["notification-close"],
              ["shiny-close"],
              ["board-transient", false],
            ]);
        }
        await open(page, "more");
        const unchanged = await page.evaluate(() =>
          window.topRightHarness.conditionalClose("outside"),
        );
        assert.equal(unchanged.visible, true);
        const rock = page
          .locator("button")
          .filter({ has: page.locator('img[alt=""]') });
        await rock.hover();
        await page.waitForFunction(
          () => document.getElementById("leaderboard")?.dataset.open === "true",
        );
        assert.deepEqual((await state(page)).expanded, []);
        assert.equal((await state(page)).visible, true);
        await page.evaluate(() =>
          window.topRightHarness.conditionalClose("leaderboard"),
        );
        assert.equal((await state(page)).visible, true);
        await page.evaluate(() =>
          window.topRightHarness.conditionalClose("outside"),
        );
        assert.equal((await state(page)).visible, false);
        await open(page, "gem");
        await page.evaluate(() => window.topRightHarness.unmount());
        assert.equal((await state(page)).visible, false);
        assert.equal((await state(page)).activePrizeSubscriptions, 0);
        for (const command of /** @type {const} */ ([
          "closeMenuAndInfoIfAny",
          "closeAllKindsOfPopups",
          "closeTransientUi",
        ]))
          await invoke(page, command);
        await page.evaluate(() => window.topRightHarness.render());
        assert.equal((await state(page)).visible, false);
        await open(page, "more");
        await invoke(page, "closeTransientUi");
        assert.equal((await state(page)).visible, false);
        await open(page, "music");
        await page.evaluate(() => window.topRightHarness.setMainMenu(false));
        assert.equal((await state(page)).visible, true);
        await invoke(page, "closeMenuAndInfoIfAny");
        assert.equal((await state(page)).visible, false);
      },
      { mainMenu: true },
    );
  },
);
