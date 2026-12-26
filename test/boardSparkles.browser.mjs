import assert from "node:assert/strict";
import test from "node:test";
import { createBrowserViteServer, withBrowser } from "./browserViteServer.mjs";

async function createTestBoard() {
  const { createBoardRenderer } = await import("/src/game/board.ts");
  const { Location } = await import("/src/utils/gameModels.ts");
  const { getLifecycleCounters } =
    await import("/src/lifecycle/lifecycleDiagnostics.ts");
  let board = createBoardRenderer();
  const place = () =>
    board.putItem(
      { kind: "consumable", consumable: "bomb-or-potion" },
      new Location(5, 0),
    );
  const { bindGameInputRuntime } = await import("/src/game/gameInputPort.ts");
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
  return {
    get board() {
      return board;
    },
    /** @param {string} [inviteId] */
    mount(inviteId) {
      board = createBoardRenderer(inviteId);
      board.setupBoard();
    },
    counters: getLifecycleCounters,
    place,
    Location,
  };
}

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
    const runtime = await page.evaluateHandle(createTestBoard);
    const overlay = await runtime.evaluateHandle(
      async ({ board, Location, counters }) => {
        const { bindBoardUiHandlers } =
          await import("/src/game/boardUiPort.ts");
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
          frames: () => counters().boardRaf,
        };
      },
    );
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
    await runtime.evaluate(({ board }) => board.dispose());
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
    const runtime = await page.evaluateHandle(createTestBoard);
    const baseline = await runtime.evaluate(({ counters, place }) => {
      const initial = counters();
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
    const hidden = await runtime.evaluate(async ({ board, counters }) => {
      const { setCurrentBoardStyleSet, BoardStyleSet } =
        await import("/src/content/boardStyles.ts");
      const prior = document.querySelector("#itemsLayer g[mask] > svg");
      setCurrentBoardStyleSet(BoardStyleSet.Pangchiu);
      await board.didToggleItemsStyleSet();
      return {
        prior: prior?.isConnected,
        intervals: counters().boardIntervals,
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

    await runtime.evaluate(async ({ board }) => {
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
    const smooth = await runtime.evaluate(({ board, counters }) => {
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
      board.dispose();
      return {
        opacity,
        removed: !el.isConnected,
        intervals: counters().boardIntervals,
      };
    });
    assert.deepEqual(smooth, {
      opacity: "0.2300",
      removed: true,
      intervals: 0,
    });
  });
});

test("both sides animate when a profile edit overlaps the first sprite import", async () => {
  const server = await createBrowserViteServer();
  await withBrowser(server, async ({ browser, origin }) => {
    const page = await browser.newPage();
    await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
    await page.route(`${origin}/sprites`, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<svg id="monsboard"><g id="itemsLayer"/></svg>',
      }),
    );
    await page.goto(`${origin}/sprites`);
    const runtime = await page.evaluateHandle(createTestBoard);
    await runtime.evaluate(async ({ board, Location }) => {
      const { setAnimatedMonsEnabled, didUpdateIdCardMons } =
        await import("/src/game/board.ts");
      const { storage } = await import("/src/utils/storage.ts");
      storage.setProfileId("player");
      setAnimatedMonsEnabled(true);
      storage.setProfileMons({
        demon: 0,
        angel: 0,
        drainer: 5,
        spirit: 0,
        mystic: 0,
      });
      await didUpdateIdCardMons();
      for (const black of [false, true]) {
        board.putItem(
          {
            kind: "mon",
            mon: {
              kind: "drainer",
              color: black ? "black" : "white",
              cooldown: 0,
            },
          },
          new Location(black ? 0 : 10, 5),
        );
      }
    });
    const drainers = page.locator('#itemsLayer [data-asset-type^="drainer"]');
    const offsets = () =>
      drainers.evaluateAll((items) =>
        items.map((item) => item.getAttribute("x")),
      );
    assert.deepEqual(await offsets(), ["500", "500"]);
    await page.clock.runFor(400);
    assert.deepEqual(await offsets(), ["400", "400"]);
    await runtime.evaluate(({ board }) => board.dispose());
  });
});

test("only the matching invite resumes the waiting frame and its remaining time", async () => {
  const server = await createBrowserViteServer();
  await withBrowser(server, async ({ browser, origin }) => {
    const page = await browser.newPage();
    await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
    await page.route(`${origin}/waiting`, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<svg id="monsboard"><g id="itemsLayer"/></svg>',
      }),
    );
    await page.goto(`${origin}/waiting`);
    const runtime = await page.evaluateHandle(createTestBoard);
    const pixels = page.locator('#itemsLayer [data-asset-type="mana"]');
    const grid = page.locator("#itemsLayer .board-rect");
    const timeouts = () =>
      runtime.evaluate(({ counters }) => counters().boardTimeouts);
    await runtime.evaluate(({ board }) => {
      board.setupPlayerId("previous-opponent", true);
      board.setBoardFlipped(true);
      board.showVoiceReactionText("hello", true);
      board.runMonsBoardAsDisplayWaitingAnimation();
    });
    await page.clock.runFor(280);
    assert.equal(await pixels.count(), 5);
    assert.equal(await timeouts(), 2);
    await runtime.evaluate(({ board }) => board.dispose("matching"));
    assert.equal(await timeouts(), 0);
    await runtime.evaluate(({ mount }) => mount("matching"));
    assert.deepEqual(
      await runtime.evaluate(({ board }) => [
        board.opponentSideMetadata.uid,
        board.isFlipped,
      ]),
      ["", false],
    );
    assert.equal(await grid.count(), 121);
    assert.equal(await timeouts(), 1);
    assert.equal(await pixels.count(), 5);
    await page.clock.runFor(119);
    assert.equal(await pixels.count(), 5);
    await page.clock.runFor(1);
    assert.equal(await pixels.count(), 8);
    await runtime.evaluate(({ board, mount }) => {
      board.dispose("matching");
      mount("unrelated");
    });
    assert.equal(await grid.count(), 121);
    assert.equal(await timeouts(), 0);
    await page.clock.runFor(200);
    assert.equal(await pixels.count(), 0);
    await runtime.evaluate(({ board }) => board.dispose());
  });
});

test("potion bubbles follow a board flip during the delay", async () => {
  const server = await createBrowserViteServer();
  await withBrowser(server, async ({ browser, origin }) => {
    const page = await browser.newPage();
    await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
    await page.route(`${origin}/potion`, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<svg id="monsboard"><g id="effectsLayer"/></svg>',
      }),
    );
    await page.goto(`${origin}/potion`);
    const runtime = await page.evaluateHandle(createTestBoard);
    await runtime.evaluate(async ({ board, Location }) => {
      const { setIsMuted } = await import("/src/runtime/muteStore.ts");
      setIsMuted(true);
      await board.indicatePotionUsage(new Location(3, 2));
    });
    const bubbles = page.locator("#effectsLayer circle");
    await page.clock.runFor(299);
    assert.equal(await bubbles.count(), 0);
    await runtime.evaluate(({ board }) => board.toggleBoardFlipped());
    await page.clock.runFor(1);
    assert.equal(await bubbles.first().getAttribute("cx"), "850");
    assert.equal(await bubbles.first().getAttribute("cy"), "750");
    await runtime.evaluate(({ board }) => board.dispose());
  });
});

test("a delayed particle import cannot replay an explosion on a remounted board", async () => {
  const server = await createBrowserViteServer();
  await withBrowser(server, async ({ browser, origin }) => {
    const page = await browser.newPage();
    await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
    await page.route(`${origin}/particles`, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<svg id="monsboard"><g id="itemsLayer"/><g id="effectsLayer"/></svg>',
      }),
    );
    await page.goto(`${origin}/particles`);
    const runtime = await page.evaluateHandle(createTestBoard);
    await page.route(
      "**/src/game/particle-effects.ts*",
      async (route) => {
        try {
          await runtime.evaluate(({ board, mount }) => {
            board.dispose();
            mount();
          });
        } finally {
          await route.continue();
        }
      },
      { times: 1 },
    );
    const explosions = page.locator("#effectsLayer > g");
    const explode = () =>
      runtime.evaluate(({ board, Location }) =>
        board.indicateBombExplosion(new Location(4, 4)),
      );
    const frames = () =>
      runtime.evaluate(({ counters }) => counters().boardRaf);
    await explode();
    assert.equal(await explosions.count(), 0);
    assert.equal(await frames(), 0);
    await explode();
    assert.equal(await explosions.count(), 1);
    await page.clock.runFor(32);
    assert.equal(await frames(), 1);
    await runtime.evaluate(async ({ board, Location }) => {
      await board.indicatePotionUsage(new Location(1, 1));
      board.resetForNewGame();
    });
    assert.equal(await frames(), 0);
    await page.clock.runFor(300);
    assert.equal(await explosions.count(), 0);
    await explode();
    assert.equal(await explosions.count(), 1);
    await runtime.evaluate(({ board }) => board.dispose());
    assert.equal(await explosions.count(), 0);
    assert.equal(await frames(), 0);
  });
});

test("board disposal detaches tutorial text and cancels wager timers before remount", async () => {
  const server = await createBrowserViteServer();
  await withBrowser(server, async ({ browser, origin }) => {
    const page = await browser.newPage();
    await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
    await page.route(`${origin}/tutorial`, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<svg id="monsboard"><g id="boardBackgroundLayer"/><g id="controlsLayer"/><g id="itemsLayer"/></svg>',
      }),
    );
    await page.goto(`${origin}/tutorial`);
    const runtime = await page.evaluateHandle(createTestBoard);
    const tutorial = await runtime.evaluateHandle(async (ui) => {
      const { board } = ui;
      const { setWagerRenderHandler } = await import("/src/game/board.ts");
      board.showInstructionsText("Z🪨");
      const text = document.querySelector("#controlsLayer g foreignObject div");
      if (!text) throw new Error("missing tutorial text");
      let wagerCount = 0;
      setWagerRenderHandler((state) => {
        wagerCount = state.player?.count ?? 0;
      });
      const pile = { material: /** @type {const} */ ("dust"), count: 1 };
      board.setWagerPiles({ player: pile, opponent: pile });
      board.markWagerInitialStateReceived();
      board.setWagerPiles({});
      return {
        text: () => text.textContent,
        counters: ui.counters,
        dispose: () => ui.board.dispose(),
        fastForward: board.fastForwardInstructionsIfNeeded,
        wagerCount: () => wagerCount,
        remount() {
          ui.mount();
          ui.board.showInstructionsText("B");
          ui.board.setWagerPiles({ player: { ...pile, count: 2 } });
        },
      };
    });
    assert.equal(
      await tutorial.evaluate((ui) => ui.counters().boardTimeouts),
      3,
    );
    await page.clock.runFor(23);
    assert.equal(await tutorial.evaluate((ui) => ui.text()), "Z");
    await tutorial.evaluate((ui) => ui.dispose());
    const counters = await tutorial.evaluate((ui) => ui.counters());
    assert.equal(counters.boardTimeouts, 0);
    assert.equal(counters.boardRaf, 0);
    assert.equal(await tutorial.evaluate((ui) => ui.fastForward()), false);
    await tutorial.evaluate((ui) => ui.remount());
    await page.clock.runFor(300);
    assert.equal(await tutorial.evaluate((ui) => ui.wagerCount()), 2);
    assert.equal(await tutorial.evaluate((ui) => ui.text()), "Z");
    assert.equal(
      await page.locator("#controlsLayer g foreignObject div").textContent(),
      "B",
    );
    await tutorial.evaluate((ui) => ui.dispose());
  });
});
