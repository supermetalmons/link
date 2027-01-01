import { createComponentFixture } from "./support/componentFixture.ts";
import { required } from "./fixtures/canonicalData.mjs";
import { pixel } from "./fixtures/reactionImage.ts";
import assert from "node:assert/strict";
import test from "node:test";

const openPicker = createComponentFixture({
  route: "/__reaction",
  harness: "reactionPickerHarness.tsx",
  ready: () => !!window.reactionPickerHarness,
  replacements: {
    "reactionPickerEnvironment.ts": ["services/nftService", "utils/storage"],
  },
});
/** @param {(page: import("playwright").Page) => Promise<void>} run */
function fixture(run) {
  return openPicker(run, {
    externalRequest(route) {
      if (
        route
          .request()
          .url()
          .startsWith("https://cdn.lil.org/mons/emojipack/swagpack/64/")
      )
        return route.fulfill({
          contentType: "image/png",
          body: Buffer.from(pixel, "base64"),
        });
      return route.abort();
    },
  });
}

test(
  "fixed stickers remain usable when stored identity cannot be read",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      const fixedId = await page.evaluate(() => {
        const h = window.reactionPickerHarness;
        h.environment.rejectIdentityReads = true;
        h.render("", true);
        return h.required(h.fixed[0]);
      });
      await page.locator(`#sticker-${fixedId}`).click();
      assert.deepEqual(
        await page.evaluate(() => window.reactionPickerHarness.clicks),
        [{ id: fixedId, allowed: true }],
      );
    });
  },
);

test(
  "expired extra stickers are rejected without reading unavailable storage",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      const extraId = await page.evaluate(() => {
        const h = window.reactionPickerHarness;
        h.seed("a", [h.required(h.extra[0])], h.environment.now + 100);
        h.render();
        return h.required(h.extra[0]);
      });
      await page.locator(`#sticker-${extraId}`).click();
      await page.evaluate(() => {
        const h = window.reactionPickerHarness;
        h.environment.now += 100;
        h.environment.rejectIdentityReads = true;
      });
      await page.locator(`#sticker-${extraId}`).click();
      assert.deepEqual(
        await page.evaluate(() => window.reactionPickerHarness.clicks),
        [
          { id: extraId, allowed: true },
          { id: extraId, allowed: false },
        ],
      );
    });
  },
);

test(
  "reaction picker ignores delayed NFT responses after close, identity changes, and unmount",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      const result = await page.evaluate(async () => {
        const h = window.reactionPickerHarness;
        h.render();
        const mountRequests = h.environment.requests.length;
        h.render("a", false);
        for (let index = 0; index < mountRequests; index += 1)
          await h.resolve(index, [h.required(h.extra[0])]);
        const writesAfterClose = h.environment.writes.length;
        h.render();
        await h.resolve(h.environment.requests.length - 1, [
          h.required(h.extra[0]),
        ]);
        const reopened = h.snapshot();
        const ownedAllowed = h.canSend(h.required(h.extra[0]));
        h.render("a", false);
        h.render();
        const oldOwnerRequest = h.environment.requests.length - 1;
        h.setOwner("b");
        h.render("b");
        await h.resolve(oldOwnerRequest, [h.required(h.extra[0])]);
        const switched = h.snapshot();
        const writesAfterOldOwner = h.environment.writes.length;
        await h.resolve(h.environment.requests.length - 1, [
          h.required(h.extra[1]),
        ]);
        const currentOwner = h.snapshot();
        h.render("b", false);
        h.render("b");
        const unmountRequest = h.environment.requests.length - 1;
        h.dispose();
        await h.resolve(unmountRequest, [h.required(h.extra[2])]);
        return {
          fixed: h.fixed,
          extra: h.extra,
          mountRequests,
          writesAfterClose,
          reopened,
          ownedAllowed,
          switched,
          writesAfterOldOwner,
          currentOwner,
          writesAfterUnmount: h.environment.writes.length,
          leakingCommits: h.commits.filter(
            (state) =>
              state.profileId === "b" &&
              state.visibleStickerIds.includes(h.required(h.extra[0])),
          ),
        };
      });
      assert.equal(result.mountRequests, 2);
      assert.equal(result.writesAfterClose, 0);
      assert.deepEqual(result.reopened.visibleStickerIds, [
        ...result.fixed,
        result.extra[0],
      ]);
      assert.equal(result.reopened.hasFreshStickerEntitlement, true);
      assert.equal(result.ownedAllowed, true);
      assert.deepEqual(result.switched.visibleStickerIds, result.fixed);
      assert.equal(result.writesAfterOldOwner, 1);
      assert.deepEqual(result.currentOwner.visibleStickerIds, [
        ...result.fixed,
        result.extra[1],
      ]);
      assert.equal(result.writesAfterUnmount, 2);
      assert.deepEqual(result.leakingCommits, []);
    });
  },
);

test(
  "reaction picker keeps same-owner stale extras while enforcing current expiry and stored identity on clicks",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      await page.evaluate(() => {
        const h = window.reactionPickerHarness;
        h.seed("a", [h.required(h.extra[0])], h.environment.now + 100);
        h.render();
      });
      const ids = await page.evaluate(() => ({
        fixed: window.reactionPickerHarness.required(
          window.reactionPickerHarness.fixed[0],
        ),
        extra: window.reactionPickerHarness.required(
          window.reactionPickerHarness.extra[0],
        ),
      }));
      await page.locator(`#sticker-${ids.fixed}`).click();
      await page.locator(`#sticker-${ids.extra}`).click();
      await page.evaluate(() => {
        window.reactionPickerHarness.environment.now += 100;
      });
      await page.locator(`#sticker-${ids.extra}`).click();
      const stale = await page.evaluate(async () => {
        const h = window.reactionPickerHarness;
        h.render("a", false);
        h.render();
        for (let index = 0; index < h.environment.requests.length; index += 1)
          await h.resolve(index, [], 0, false);
        return {
          snapshot: h.snapshot(),
          clicks: [...h.clicks],
          writes: h.environment.writes.length,
        };
      });
      assert.deepEqual(stale.clicks, [
        { id: ids.fixed, allowed: true },
        { id: ids.extra, allowed: true },
        { id: ids.extra, allowed: false },
      ]);
      assert.equal(stale.snapshot.visibleStickerIds.includes(ids.extra), true);
      assert.equal(stale.snapshot.hasFreshStickerEntitlement, false);
      assert.equal(stale.writes, 0);
      await page.evaluate(() => {
        const h = window.reactionPickerHarness;
        h.seed("a", [h.required(h.extra[0])], h.environment.now + 1000);
        h.render("a", false);
        h.render();
      });
      await page.locator(`#sticker-${ids.extra}`).click();
      await page.evaluate(() => window.reactionPickerHarness.setOwner("b"));
      await page.locator(`#sticker-${ids.extra}`).click();
      await page.locator(`#sticker-${ids.fixed}`).click();
      assert.deepEqual(
        await page.evaluate(() =>
          window.reactionPickerHarness.clicks.slice(-3),
        ),
        [
          { id: ids.extra, allowed: true },
          { id: ids.extra, allowed: false },
          { id: ids.fixed, allowed: true },
        ],
      );
    });
  },
);

test(
  "reaction picker prefers a newer persisted entitlement and retries failed images on reopen",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      const ids = await page.evaluate(() => {
        const h = window.reactionPickerHarness;
        h.environment.failingImages.add(h.required(h.fixed[0]));
        h.seed("a", [h.required(h.extra[0])], h.environment.now + 100);
        h.render();
        return { fixed: h.required(h.fixed[0]), extra: h.extra };
      });
      await page.waitForFunction(
        (id) =>
          window.reactionPickerHarness.snapshot().stickerUrls[id] === null,
        ids.fixed,
      );
      await page.waitForFunction((id) => {
        const image = document.querySelector(`#sticker-${id} img`);
        if (!(image instanceof HTMLImageElement)) return false;
        return image.complete && image.naturalWidth === 1;
      }, ids.fixed);
      const beforeReopen = await page.evaluate(async () => {
        const h = window.reactionPickerHarness;
        h.seed("a", [h.required(h.extra[1])], h.environment.now + 200);
        await h.resolve(
          h.environment.requests.length - 1,
          [h.required(h.extra[2])],
          h.environment.now + 150,
        );
        const snapshot = h.snapshot();
        await h.resolve(0, [h.required(h.extra[2])], h.environment.now + 250);
        return {
          snapshot,
          afterStrictModeResponse: h.snapshot(),
          writes: h.environment.writes.length,
        };
      });
      assert.equal(
        beforeReopen.snapshot.visibleStickerIds.includes(
          required(ids.extra[1]),
        ),
        true,
      );
      assert.equal(
        beforeReopen.snapshot.visibleStickerIds.includes(
          required(ids.extra[2]),
        ),
        false,
      );
      assert.deepEqual(
        beforeReopen.afterStrictModeResponse.visibleStickerIds,
        beforeReopen.snapshot.visibleStickerIds,
      );
      assert.equal(beforeReopen.writes, 0);
      const attemptsBeforeReopen = await page.evaluate((id) => {
        const h = window.reactionPickerHarness;
        const attempts = h.environment.imageRequests.filter(
          (requested) => requested === id,
        ).length;
        h.environment.failingImages.delete(id);
        h.render("a", false);
        h.render();
        return attempts;
      }, ids.fixed);
      await page.waitForFunction(
        (id) =>
          window.reactionPickerHarness
            .snapshot()
            .stickerUrls[id]?.startsWith("blob:"),
        ids.fixed,
      );
      await page.waitForFunction((id) => {
        const image = document.querySelector(`#sticker-${id} img`);
        if (!(image instanceof HTMLImageElement)) return false;
        return (
          image.src.startsWith("blob:") &&
          image.complete &&
          image.naturalWidth === 1
        );
      }, ids.fixed);
      assert.equal(
        await page.evaluate(
          (id) =>
            window.reactionPickerHarness.environment.imageRequests.filter(
              (requested) => requested === id,
            ).length,
          ids.fixed,
        ),
        attemptsBeforeReopen + 1,
      );
    });
  },
);
