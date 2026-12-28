import {
  canonicalScoreMatchPair,
  manaTurn,
} from "./fixtures/completedMatchPair.mjs";
import assert from "node:assert/strict";
import { browserTest as test } from "./support/browserTest.ts";
import { BOARD_GRID_SIZE } from "../src/game/boardSquareTypes.ts";
import {
  deferred,
  fen,
  inviteId,
  present,
  withinDeadline,
} from "./support/gameData.ts";
import { benchmark, fixture } from "./support/gameFixture.ts";
import {
  assertBoardAcceptsInput,
  navigateWithinApp,
  openHistoryAt,
} from "./support/gameActions.ts";
import { whiteOpening } from "./support/matchScenarios.ts";

test(
  "the first local move replaces lobby actions with playable game controls",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page }) => {
        const button = (/** @type {string} */ name) =>
          page.getByRole("button", { name, exact: true });
        await button("Automatch").waitFor();
        await button("New Link Game").waitFor();
        await assertBoardAcceptsInput(page);
        await page.locator('.board-rect[x="400"][y="900"]').click();
        await button("Resign").waitFor();
        assert.equal(await button("Undo").isEnabled(), true);
        assert.equal(await button("Move History").isVisible(), true);
        assert.equal(await button("Automatch").isVisible(), false);
        assert.equal(await button("New Link Game").isVisible(), false);
        assert.equal(await button("Navigation").isVisible(), true);
      },
      { startFromHome: true },
    );
  },
);

test(
  "a winning snapshot offers Play Again on load and after flipping the board",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    const { guestMatch } = canonicalScoreMatchPair();
    await fixture(
      async ({ page }) => {
        const button = (/** @type {string} */ name) =>
          page.getByRole("button", { name, exact: true });
        const assertFinished = async () => {
          await button("Play Again").waitFor({ timeout: 3_000 });
          assert.equal(await button("Play Again").isEnabled(), true);
          assert.equal(await button("Undo").isVisible(), false);
          assert.equal(await button("Bot").isVisible(), false);
        };
        await page.getByText("5", { exact: true }).waitFor();
        await assertFinished();
        await button("Move History").click();
        await button("Flip Board").click();
        await assertFinished();
      },
      { inviteId: `snapshot/${encodeURIComponent(guestMatch.fen)}` },
    );
  },
);

test(
  "the first puzzle move enables Undo and keeps the lesson controls",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page }) => {
        const button = (/** @type {string} */ name) =>
          page.getByRole("button", { name, exact: true });
        await button("Automatch").waitFor();
        await button("Navigation").click();
        await button("Moving & Scoring").click();
        assert.equal(await button("Undo").isEnabled(), false);
        await page.locator('.board-rect[x="500"][y="700"]').click();
        await page.locator('.board-rect[x="400"][y="800"]').click();
        assert.equal(await button("Undo").isEnabled(), true);
        assert.equal(await button("Navigation").isVisible(), true);
        for (const name of ["Resign", "Move History", "Bot"]) {
          assert.equal(await button(name).isVisible(), false, name);
        }
      },
      { startFromHome: true },
    );
  },
);

test(
  "returning to the home board clears puzzle mode and the selected lesson",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({ page }) => {
        const readPuzzle = () =>
          page.evaluate(async () => {
            const { getGameControlsSnapshot } =
              await import("/src/game/gameControlsStore.ts");
            const { puzzleMode, selectedPuzzleId } =
              getGameControlsSnapshot().context;
            return { puzzleMode, selectedPuzzleId };
          });
        const navigation = page.getByRole("button", { name: "Navigation" });
        const automatch = page.getByRole("button", {
          name: "Automatch",
          exact: true,
        });
        await automatch.waitFor();
        await navigation.click();
        await page.getByRole("button", { name: "Moving & Scoring" }).click();
        await page.getByRole("button", { name: "Undo" }).waitFor();
        assert.deepEqual(await readPuzzle(), {
          puzzleMode: true,
          selectedPuzzleId: "drainer",
        });
        await navigation.click();
        await page.getByRole("button", { name: "Home Board" }).click();
        await automatch.waitFor();
        assert.deepEqual(await readPuzzle(), {
          puzzleMode: false,
          selectedPuzzleId: null,
        });
      },
      { startFromHome: true },
    );
  },
);

/** @param {import("playwright").Page} page */
function mockAutomoveWorker(page) {
  return page.route("**/automoveWorker.ts*", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `self.onmessage = async ({ data: { id } }) => {
        const inputs = await (await fetch("/__suggestion")).json();
        self.postMessage({ type: "result", id, result: { kind: "suggestion", inputs } });
      };`,
    }),
  );
}

for (const scenario of ["incomplete", "illegal", "watch"]) {
  test(
    scenario === "watch"
      ? "watch mode retries an incomplete suggestion in the worker"
      : `a bot game falls back after an ${scenario} worker suggestion`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      const watch = scenario === "watch";
      let attempts = 0;
      let fallbacks = 0;
      await fixture(
        async ({ page }) => {
          if (!watch)
            await page
              .getByRole("button", { name: "Bot Game", exact: true })
              .click();
          await page.waitForFunction(
            () => window.loadingProbe.populated !== null,
          );
          const history = await page.evaluateHandle(async () => {
            const controller = await import("/src/game/gameController.ts");
            return () => controller.getVerboseTrackingEntities().length;
          });
          await page.waitForFunction((count) => count() > 1, history, {
            timeout: 6000,
          });
          assert.equal(fallbacks, watch ? 0 : 1);
          assert.equal(attempts, watch ? 2 : 1);
        },
        {
          startFromHome: !watch,
          inviteId: "watch",
          beforeNavigate: async (page) => {
            page.on("console", (message) => {
              if (
                message.text().includes("falling back to main-thread automove")
              )
                fallbacks++;
            });
            await mockAutomoveWorker(page);
            await page.route("**/__suggestion", (route) => {
              attempts++;
              const inputs = [
                { kind: "position", position: { row: 10, column: 5 } },
              ];
              if (attempts > 1)
                inputs.push({
                  kind: "position",
                  position: { row: 9, column: 4 },
                });
              else if (scenario === "illegal")
                inputs.push({
                  kind: "position",
                  position: { row: 0, column: 0 },
                });
              return route.fulfill({ json: inputs });
            });
          },
        },
      );
    },
  );
}

test(
  "delayed Bot moves survive appearance redraws, respect new input and recover from invalid coordinates",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({ page }) => {
        await assertBoardAcceptsInput(page);
        const first = page.locator('.board-rect[x="400"][y="900"]');
        await first.click();
        const bot = page.getByRole("button", { name: "Bot", exact: true });
        const appearance = page.getByRole("button", { name: "Appearance" });
        const drainer = '#itemsLayer [data-asset-type="drainer"][y="900"]';
        await mockAutomoveWorker(page);
        async function requestBot(column = 4, row = 9) {
          const requested = deferred();
          const release = deferred();
          await page.route(
            "**/__suggestion",
            async (route) => {
              requested.resolve();
              await release.promise;
              await route.fulfill({
                json: [
                  { kind: "position", position: { row: 9, column } },
                  { kind: "position", position: { row, column: column + 1 } },
                ],
              });
            },
            { times: 1 },
          );
          await bot.click();
          await withinDeadline(requested.promise, 3000);
          return async () => {
            release.resolve();
            await bot.and(page.locator(":enabled")).waitFor({ timeout: 3000 });
          };
        }

        const highlights = page.locator("#highlightsLayer > *");
        for (const row of [9, 0]) {
          if (row === 0) await first.click();
          assert.ok((await highlights.count()) > 0);
          const finishCanceled = await requestBot(4, row);
          try {
            await first.click();
          } finally {
            await finishCanceled();
          }
          assert.equal(await page.locator(`${drainer}[x="400"]`).count(), 1);
          assert.equal(await highlights.count(), 0);
        }

        for (const { style, column, selected } of [
          { style: "Original", column: 4, selected: false },
          { style: "Pixel", column: 5, selected: true },
        ]) {
          if (selected) {
            await page.locator('.board-rect[x="500"][y="900"]').click();
            assert.ok((await highlights.count()) > 0);
          }
          const finish = await requestBot(column);
          try {
            await appearance.click();
            await page
              .getByRole("button", { name: `${style} item style` })
              .click();
            const pixels = '[style*="pixelated"]';
            const filter = style === "Pixel" ? pixels : `:not(${pixels})`;
            await page.locator(`${drainer} > div${filter}`).waitFor();
            assert.equal((await highlights.count()) > 0, selected);
            await appearance.click();
          } finally {
            await finish();
          }
          const x = (column + 1) * 100;
          assert.equal(await page.locator(`${drainer}[x="${x}"]`).count(), 1);
        }

        const historyLength = () =>
          page.evaluate(async () => {
            const controller = await import("/src/game/gameController.ts");
            return controller.getVerboseTrackingEntities().length;
          });
        const before = await historyLength();
        const finishInvalid = await requestBot(6, BOARD_GRID_SIZE);
        const fallback = page.waitForEvent("console", (message) =>
          message.text().includes("falling back to main-thread automove"),
        );
        await Promise.all([finishInvalid(), fallback]);
        assert.equal(await historyLength(), before + 1);
      },
      { startFromHome: true },
    );
  },
);

test(
  "inviting a bot during a delayed player automove gives Black a fresh bot turn",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    const requested = deferred();
    const release = deferred();
    await fixture(
      async ({ page }) => {
        await assertBoardAcceptsInput(page);
        for (const [x, y] of [
          [400, 900],
          [500, 800],
          [400, 700],
          [500, 600],
          [500, 500],
        ]) {
          await page.locator(`.board-rect[x="${x}"][y="${y}"]`).click();
        }
        const bot = page.getByRole("button", { name: "Bot", exact: true });
        await bot.click();
        try {
          await withinDeadline(requested.promise, 3000);
          await page
            .getByRole("button", { name: "Invite Bot", exact: true })
            .click();
        } finally {
          release.resolve();
        }
        await page
          .locator('#itemsLayer [data-asset-type="manaB"][x="800"][y="300"]')
          .waitFor({ timeout: 3000 });
        const { game } = manaTurn(5);
        assert.equal(game.playFen("l4,7;l3,8").kind, "complete");
        assert.equal(
          await page.evaluate(async () => {
            const controller = await import("/src/game/gameController.ts");
            return controller.getFenForMoveHistoryIndex(
              controller.getVerboseTrackingEntities().length - 1,
            );
          }),
          game.toFen(),
        );
        assert.equal(await bot.isEnabled(), true);
      },
      {
        startFromHome: true,
        beforeNavigate: async (page) => {
          await page.route("**/automoveWorker.ts*", async (route) => {
            requested.resolve();
            await release.promise;
            await route.fulfill({
              contentType: "text/javascript",
              body: `self.onmessage = ({ data: { id, preference } }) => {
                const positions = preference === "fast" ? [[0, 5], [1, 6]] : [[4, 7], [3, 8]];
                const inputs = positions.map(([row, column]) => ({ kind: "position", position: {row, column} }));
                self.postMessage({type:"result", id, result:{kind:"suggestion", inputs}});
              };`,
            });
          });
        },
      },
    );
  },
);

/** @param {import("playwright").Page} page */
function turnConfirmationButtons(page) {
  return page.locator('div:has(> svg[viewBox="0 0 1100 1100"]) + div > button');
}

/** @param {import("playwright").Page} page */
async function previewBlackManaMove(page) {
  await page.locator('.board-rect[x="300"][y="600"]').click();
  await page.locator('.board-rect[x="200"][y="700"]').click();
}

test(
  "a pending or missing archive leaves live end-turn confirmation usable",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    const { hostMatch, guestMatch } = manaTurn(4);
    const sent = deferred();
    let submissions = 0;
    await fixture(
      async ({ page, coreSocketsReady, extrasGate }) => {
        await withinDeadline(coreSocketsReady);
        await page.getByRole("button", { name: "Bot", exact: true }).waitFor();
        const buttons = turnConfirmationButtons(page);
        const series = page.getByRole("group", { name: "Rematch series" });
        await previewBlackManaMove(page);
        await buttons.first().waitFor();
        await series.getByRole("button").first().click();
        await series.locator("button:disabled").first().waitFor();
        await buttons.first().click();
        await buttons.first().waitFor({ state: "detached" });
        assert.equal(await page.locator("#highlightsLayer > *").count(), 0);
        assert.equal(submissions, 0);

        await previewBlackManaMove(page);
        await buttons.first().waitFor();
        extrasGate.resolve();
        await series.locator("button:enabled").first().waitFor();
        await buttons.nth(1).click();
        await withinDeadline(sent.promise, 3000);
        assert.equal(submissions, 1);
        assert.equal(await page.locator("#highlightsLayer > *").count(), 0);
      },
      {
        healthyCoreSockets: true,
        initialMetadata: {
          hostRematches: { state: "open", indices: [1] },
          guestRematches: { state: "open", indices: [1] },
        },
        initialMatch: { matchId: inviteId + "1", hostMatch, guestMatch },
        onMove() {
          submissions++;
          sent.resolve();
        },
      },
    );
  },
);

for (const source of ["manual", "worker", "fallback"]) {
  test(
    `end-turn confirmation leaves the live board untouched until accepted (${source})`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      const { game, hostMatch, guestMatch } = manaTurn(
        source === "manual" ? 4 : 0,
      );
      /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").MoveCommand>} */
      const sent = Promise.withResolvers();
      let submissions = 0;
      let usedFallback = false;
      let requestedWorker = false;
      await fixture(
        async ({ page, coreSocketsReady }) => {
          await withinDeadline(coreSocketsReady);
          const bot = page.getByRole("button", { name: "Bot", exact: true });
          await bot.waitFor();
          const buttons = turnConfirmationButtons(page);
          const liveFen = () =>
            page.evaluate(async () => {
              const controller = await import("/src/game/gameController.ts");
              return controller.getFenForMoveHistoryIndex(
                controller.getVerboseTrackingEntities().length - 1,
              );
            });
          const original = await liveFen();
          assert.equal(original, hostMatch.fen);
          for (const accept of [false, true]) {
            if (source === "manual") {
              await previewBlackManaMove(page);
            } else {
              await bot.click();
            }
            await buttons.first().waitFor({ timeout: 5_000 });
            assert.equal(await liveFen(), original);
            assert.equal(submissions, 0);
            await buttons.nth(accept ? 1 : 0).click();
            await buttons.first().waitFor({ state: "detached" });
            if (!accept) assert.equal(await liveFen(), original);
          }
          const command = await withinDeadline(sent.promise, 3_000);
          const [moveFen, nextFen] = present(command.actions[0]);
          if (source === "manual") assert.equal(moveFen, "l4,7;l3,8");
          assert.equal(
            command.base,
            hostMatch.flatMovesString.split("-").length,
          );
          assert.equal(command.actions.length, 1);
          assert.equal(game.playFen(moveFen).kind, "complete");
          assert.equal(nextFen, game.toFen());
          assert.equal(await liveFen(), nextFen);
          assert.equal(submissions, 1);
          assert.equal(requestedWorker, source !== "manual");
          assert.equal(usedFallback, source === "fallback");
        },
        {
          healthyCoreSockets: true,
          initialMetadata: { hostColor: "black" },
          initialMatch: { hostMatch, guestMatch },
          beforeNavigate: async (page) => {
            page.on("console", (message) => {
              if (
                message.text().includes("falling back to main-thread automove")
              )
                usedFallback = true;
            });
            await page.route("**/automoveWorker.ts*", (route) => {
              requestedWorker = true;
              return source === "fallback" ? route.abort() : route.fallback();
            });
          },
          onMove(command) {
            submissions++;
            sent.resolve(command);
          },
        },
      );
    },
  );
}

test(
  "Back closes the old move history while sign-in is loading and preserves the new one",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    const identityRequested = deferred();
    const releaseIdentity = deferred();
    await fixture(
      async ({ page }) => {
        const home = page.getByRole("button", {
          name: "Automatch",
          exact: true,
        });
        const signIn = page.getByRole("button", {
          name: "Sign In",
          exact: true,
        });
        const selected = page.locator('[aria-current="step"]');
        const playAndOpenHistory = async () => {
          await assertBoardAcceptsInput(page);
          await page.locator('.board-rect[x="500"][y="900"]').click();
          await openHistoryAt(page, 0);
        };
        try {
          await withinDeadline(identityRequested.promise);
          await home.waitFor();
          await navigateWithinApp(page, `/snapshot/${encodeURIComponent(fen)}`);
          await playAndOpenHistory();
          await page.goBack();
          await home.waitFor();
          assert.equal(await signIn.count(), 0);
          assert.equal(await selected.count(), 0);
          await playAndOpenHistory();
        } finally {
          releaseIdentity.resolve();
        }
        await signIn.waitFor();
        await page.getByText("1.", { exact: true }).locator("../..").click();
        await selected.getByText("1.", { exact: true }).waitFor();
      },
      {
        startFromHome: true,
        beforeNavigate: async (page) => {
          await page.route("**/auth/identity", async (route) => {
            if (route.request().method() !== "GET") return route.fallback();
            identityRequested.resolve();
            await releaseIdentity.promise;
            await route.fulfill({
              headers: { "Access-Control-Allow-Origin": "*" },
              json: { ok: true, profile: null },
            });
          });
        },
      },
    );
  },
);

for (const { initial, replacement } of [
  { initial: ["l10,5;l9,5", "l9,5;l10,5"], replacement: ["z", "l9,5;l9,4"] },
  {
    initial: ["l10,5;l9,5", "l9,5;l10,5", "l10,5;l9,5"],
    replacement: ["z", "z", "l9,5;l10,5", "l10,5;l9,4"],
  },
]) {
  test(
    "move history follows the final position after replacing move " +
      initial.length +
      " in a batch",
    { skip: benchmark, timeout: 60_000 },
    async () => {
      await fixture(
        async ({ page, coreSocketsReady, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          const popup = await openHistoryAt(page, initial.length - 1);
          publishMatch({
            revision: 2,
            hostMatch: whiteOpening([...initial, ...replacement]),
          });
          const drainer = page.locator(
            '#itemsLayer [data-asset-type="drainer"][y="900"][x="400"]',
          );
          await drainer.waitFor();
          await page
            .locator('[aria-current="step"]')
            .filter({ hasText: String(initial.length) + "." })
            .waitFor();
          await popup.click();
          assert.equal(await drainer.isVisible(), true);
          assert.equal(
            await page
              .getByRole("button", { name: "Undo", exact: true })
              .isEnabled(),
            true,
          );
        },
        {
          healthyCoreSockets: true,
          initialMatch: { hostMatch: whiteOpening(initial) },
        },
      );
    },
  );
}
