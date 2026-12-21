import assert from "node:assert/strict";
import test from "node:test";
import { createBrowserViteServer, withBrowser } from "./browserViteServer.mjs";

test("the turn confirmation animates after a delayed mount and stops on dismissal", async () => {
  const server = await createBrowserViteServer();
  await withBrowser(server, async ({ browser, origin }) => {
    const page = await browser.newPage();
    await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
    await page.route(`${origin}/confirmation`, (route) =>
      route.fulfill({ contentType: "text/html", body: "<svg></svg>" }),
    );
    await page.goto(`${origin}/confirmation`);
    const overlay = await page.evaluateHandle(async () => {
      const board = await import("/src/game/board.ts");
      const { Location } = await import("/src/utils/gameModels.ts");
      const { bindBoardUiHandlers } = await import("/src/game/boardUiPort.ts");
      const { getLifecycleCounters } =
        await import("/src/lifecycle/lifecycleDiagnostics.ts");
      const target = document.querySelector("svg");
      if (!target) throw new Error("missing overlay target");
      /** @type {SVGElement | null} */
      let pending = null;
      bindBoardUiHandlers({
        updateBoardComponentForBoardStyleChange() {},
        showRaibowAura() {},
        updateAuraForAvatarElement() {},
        updateWagerPlayerUids() {},
        setBoardPlayerInfoOverlayState() {},
        setTopBoardOverlayVisible(_, element) {
          target.replaceChildren();
          pending = element;
        },
      });
      return {
        show: () =>
          board.showEndTurnConfirmationOverlay(
            false,
            new Location(4, 4),
            () => {},
            () => {},
          ),
        mount: () => pending && target.append(pending),
        hide: board.hideItemSelectionOrConfirmationOverlay,
        frames: () => getLifecycleCounters().boardRaf,
      };
    });
    await overlay.evaluate((ui) => {
      ui.show();
      ui.show();
    });
    await page.clock.runFor(64);
    assert.equal(await overlay.evaluate((ui) => ui.frames()), 1);
    await overlay.evaluate((ui) => ui.mount());
    const button = page.locator("foreignObject.item");
    const start = await button.getAttribute("x");
    await page.clock.runFor(48);
    assert.notEqual(await button.getAttribute("x"), start);
    assert.equal(await overlay.evaluate((ui) => ui.frames()), 1);
    await overlay.evaluate((ui) => ui.hide());
    await page.clock.runFor(32);
    assert.equal(await overlay.evaluate((ui) => ui.frames()), 0);
    await overlay.evaluate((ui) => {
      ui.show();
      ui.hide();
    });
    await page.clock.runFor(32);
    assert.equal(await overlay.evaluate((ui) => ui.frames()), 0);
  });
});

test("board sparkles preserve motion and fade without per-frame writes or hidden effects", async () => {
  const server = await createBrowserViteServer();
  await withBrowser(server, async ({ browser, origin }) => {
    const page = await browser.newPage();
    await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
    await page.route(`${origin}/sparkles`, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><svg id="monsboard" shape-rendering="crispEdges" viewBox="0 0 1100 1100" width="550" height="550"><g id="itemsLayer"/></svg>',
      }),
    );
    await page.goto(`${origin}/sparkles`);
    const baseline = await page.evaluate(async () => {
      const board = await import("/src/game/board.ts");
      const { Location } = await import("/src/utils/gameModels.ts");
      const { getLifecycleCounters } =
        await import("/src/lifecycle/lifecycleDiagnostics.ts");
      const { bindGameInputRuntime } =
        await import("/src/game/gameInputPort.ts");
      const place = () =>
        board.putItem(
          { kind: "consumable", consumable: "bomb-or-potion" },
          new Location(5, 0),
        );
      bindGameInputRuntime({
        isOnlineGame: false,
        isWatchOnly: false,
        isGameWithBot: false,
        isWaitingForRematchResponse: false,
        didClickSquare() {},
        didClickOutsideBoard() {},
        didSelectInputModifier() {},
        canChangeEmoji: () => false,
        sendPlayerEmojiUpdate() {},
        getDisplayedMatchPresentation: () => null,
        showItemsAfterChangingAssetsStyle: place,
        cleanupCurrentInputs() {},
        didClickInviteBotIntoLocalGameButton() {},
        restoreBoardVariantAfterWaitingAnimation() {},
        showNextWaitingAnimationBoardVariant() {},
      });
      board.setupBoard();
      const initial = getLifecycleCounters();
      Math.random = () => 0.125;
      place();
      return initial;
    });
    const particles = page.locator("#itemsLayer g[mask] > svg");
    await page.clock.runFor(229);
    assert.equal(await particles.count(), 0);
    await page.clock.runFor(1);
    assert.equal(await particles.count(), 1);
    const pixel = await particles.evaluate(async (el) => {
      const { getLifecycleCounters } =
        await import("/src/lifecycle/lifecycleDiagnostics.ts");
      if (!(el instanceof SVGSVGElement)) throw new Error("missing sparkle");
      el.pauseAnimations();
      const riseEffect = el.querySelector('animate[attributeName="y"]');
      if (!(riseEffect instanceof SVGAnimateElement))
        throw new Error("missing sparkle animation");
      const begin = riseEffect.getStartTime();
      el.setCurrentTime(begin);
      const start = el.getBoundingClientRect().top;
      el.setCurrentTime(begin + 1);
      const rise = start - el.getBoundingClientRect().top;
      const opacity = Number(getComputedStyle(el).opacity).toFixed(4);
      el.setCurrentTime(begin + 2.5);
      const faded = getComputedStyle(el).opacity;
      const duration = riseEffect.getSimpleDuration();
      el.setCurrentTime(begin + duration + 0.01);
      return {
        rise,
        opacity,
        faded,
        duration,
        originalY: el.getAttribute("y"),
        raf: getLifecycleCounters().boardRaf,
      };
    });
    assert.deepEqual(pixel, {
      rise: 2.125,
      opacity: "0.2025",
      faded: "0",
      duration: 2.625,
      originalY: "512.5",
      raf: baseline.boardRaf,
    });
    await particles.waitFor({ state: "detached" });

    await page.clock.runFor(230);
    const hidden = await page.evaluate(async () => {
      const board = await import("/src/game/board.ts");
      const { setCurrentBoardStyleSet, BoardStyleSet } =
        await import("/src/content/boardStyles.ts");
      const { getLifecycleCounters } =
        await import("/src/lifecycle/lifecycleDiagnostics.ts");
      const prior = document.querySelector("#itemsLayer g[mask] > svg");
      setCurrentBoardStyleSet(BoardStyleSet.Pangchiu);
      await board.didToggleItemsStyleSet();
      return {
        prior: prior?.isConnected,
        intervals: getLifecycleCounters().boardIntervals,
      };
    });
    assert.deepEqual(hidden, {
      prior: false,
      intervals: baseline.boardIntervals,
    });
    await page.clock.runFor(500);
    assert.equal(await particles.count(), 0);
    assert.equal(
      await page.locator('[data-asset-type="bombOrPotion"]').count(),
      1,
    );

    await page.evaluate(async () => {
      const board = await import("/src/game/board.ts");
      const {
        setCurrentAssetsSet,
        AssetsSet,
        setCurrentBoardStyleSet,
        BoardStyleSet,
      } = await import("/src/content/boardStyles.ts");
      Math.random = () => 0.5;
      setCurrentBoardStyleSet(BoardStyleSet.Grid);
      setCurrentAssetsSet(AssetsSet.Original);
      await board.didToggleItemsStyleSet();
    });
    assert.equal(await particles.count(), 1);
    await page.clock.runFor(399);
    assert.equal(await particles.count(), 1);
    await page.clock.runFor(1);
    assert.equal(await particles.count(), 2);
    const smooth = await page.evaluate(async () => {
      const board = await import("/src/game/board.ts");
      const { getLifecycleCounters } =
        await import("/src/lifecycle/lifecycleDiagnostics.ts");
      const el = document.querySelector("#itemsLayer g[mask] > svg");
      const fade = el?.querySelector('animate[attributeName="opacity"]');
      if (
        !(el instanceof SVGSVGElement) ||
        !(fade instanceof SVGAnimateElement)
      )
        throw new Error("missing smooth sparkle");
      el.pauseAnimations();
      el.setCurrentTime(fade.getStartTime() + 2.8);
      const opacity = Number(getComputedStyle(el).opacity).toFixed(4);
      board.disposeBoardRuntime();
      return {
        opacity,
        removed: !el.isConnected,
        intervals: getLifecycleCounters().boardIntervals,
      };
    });
    assert.deepEqual(smooth, {
      opacity: "0.2300",
      removed: true,
      intervals: 0,
    });
  });
});
