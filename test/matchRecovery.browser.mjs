import {
  canonicalScoreMatchPair,
  manaTurn,
} from "./fixtures/completedMatchPair.mjs";
import assert from "node:assert/strict";
import { browserTest as test } from "./support/browserTest.ts";
import { Game } from "mons-rules";
import {
  bootstrap,
  deferred,
  hostId,
  inviteId,
  present,
  record,
  withinDeadline,
} from "./support/gameData.ts";
import { benchmark, fixture } from "./support/gameFixture.ts";
import {
  assertBoardAcceptsInput,
  installGameStateProbe,
  openHistoryAt,
  rateLimitedBootstrap,
  readReplacementState,
  revokeNextRefresh,
  waitForSilentRetry,
} from "./support/gameActions.ts";
import {
  assertCanProposeRematch,
  assertResultPending,
  claimedTurn,
  confirmRejectedResignation,
  holdMatchRepair,
  whiteOpening,
} from "./support/matchScenarios.ts";
/** @typedef {import("./support/gameData.ts").MatchSnapshot} MatchSnapshot */

function hasPendingMoveJournal() {
  return Object.keys(sessionStorage).some((key) =>
    key.includes(":pending-moves:"),
  );
}

for (const spectator of [true, false]) {
  test(
    `a ${spectator ? "spectator" : "player"} repairs a stale opponent history without a local claim`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      const { hostMatch, guestMatch, ended } = claimedTurn();
      /** @type {ReturnType<typeof record>} */
      const final = spectator ? ended : { ...hostMatch, status: "surrendered" };
      await fixture(
        async ({ page, coreSocketsReady, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          const drainer = '#itemsLayer [data-asset-type="drainerB"]';
          await page.locator(`${drainer}[x="600"][y="100"]`).waitFor();
          const marker = page.locator(
            `image[href$="/${spectator ? "victory" : "resign_1"}.webp"]`,
          );
          const repair = await holdMatchRepair(page);
          publishMatch({
            revision: 2,
            hostMatch: final,
            guestMatch: record("black"),
          });
          await withinDeadline(repair.requested, 4000);
          await assertResultPending(page);
          assert.equal(await marker.count(), 0);
          await repair.respond({
            revision: 3,
            hostMatch: final,
            guestMatch: { ...manaTurn(3).hostMatch, version: 2 },
          });
          await marker.waitFor({ state: "attached", timeout: 4000 });
          await page
            .locator(`${drainer}[x="500"][y="200"]`)
            .waitFor({ timeout: 4000 });
        },
        {
          spectator,
          healthyCoreSockets: true,
          initialMatch: { hostMatch, guestMatch },
        },
      );
    },
  );
}

test(
  "a surrender from another tab includes the player's last move before Play Again",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        await page
          .getByRole("button", { name: "Resign", exact: true })
          .waitFor();
        publishMatch({
          revision: 2,
          hostMatch: { ...whiteOpening(["l10,5;l9,4"]), status: "surrendered" },
        });
        await page
          .locator('image[href$="/resign_1.webp"]')
          .waitFor({ state: "attached", timeout: 4000 });
        await page
          .locator('#itemsLayer [data-asset-type="drainer"][x="400"][y="900"]')
          .waitFor({ timeout: 4000 });
        await assertCanProposeRematch(page);
      },
      { healthyCoreSockets: true },
    );
  },
);

for (const surrender of [false, true]) {
  test(
    `an opponent's ${surrender ? "surrender" : "timer victory"} blocks local moves while the player's history is missing`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      const guestMatch = record("black");
      if (surrender) guestMatch.status = "surrendered";
      else guestMatch.timer = { state: "finished" };
      let submissions = 0;
      await fixture(
        async ({ page, coreSocketsReady, publishMatch, requests }) => {
          await withinDeadline(coreSocketsReady);
          await page
            .getByRole("button", { name: "Resign", exact: true })
            .waitFor();
          const repair = await holdMatchRepair(page);
          publishMatch({ revision: 2, hostMatch: null, guestMatch });
          await withinDeadline(repair.requested, 4000);
          await page.locator('.board-rect[x="500"][y="1000"]').click();
          await page.locator('.board-rect[x="400"][y="900"]').click();
          assert.equal(await page.evaluate(hasPendingMoveJournal), false);
          await assertResultPending(page);
          await repair.respond({
            revision: 3,
            hostMatch: whiteOpening(["l10,5;l9,5"]),
            guestMatch,
          });
          await page
            .getByRole("button", { name: "Play Again", exact: true })
            .waitFor({ timeout: 4000 });
          await page
            .locator(
              '#itemsLayer [data-asset-type="drainer"][x="500"][y="900"]',
            )
            .waitFor({ timeout: 4000 });
          assert.equal(submissions, 0);
          assert.ok(!requests.some(({ path }) => path === "/matches/move"));
        },
        {
          healthyCoreSockets: true,
          onMove() {
            submissions++;
          },
        },
      );
    },
  );

  test(
    `a player waits for the opponent's final move before showing a ${surrender ? "surrender" : "timer victory"}`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      const { hostMatch, guestMatch } = claimedTurn();
      await fixture(
        async ({ page, coreSocketsReady, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          const history = page.getByRole("button", {
            name: "Move History",
            exact: true,
          });
          await page
            .getByRole("button", { name: "Claim Victory", exact: true })
            .waitFor();
          const again = page.getByRole("button", {
            name: "Play Again",
            exact: true,
          });
          const marker = page.locator(
            `image[href$="/${surrender ? "resign_1" : "victory"}.webp"]`,
          );
          const repair = await holdMatchRepair(page);
          /** @type {MatchSnapshot["hostMatch"]} */
          const ended = surrender
            ? { ...hostMatch, status: "surrendered" }
            : { ...hostMatch, timer: { state: "finished" } };
          publishMatch({ revision: 2, hostMatch: ended, guestMatch: null });
          await withinDeadline(repair.requested, 4000);
          await assertResultPending(page);
          assert.equal(await marker.count(), 0);
          await repair.respond({
            revision: 3,
            hostMatch: ended,
            guestMatch,
          });
          await again.waitFor({ timeout: 4000 });
          await marker.waitFor({ state: "attached", timeout: 4000 });
          await history.click();
          await page
            .getByText("6.", { exact: true })
            .waitFor({ timeout: 4000 });
        },
        { healthyCoreSockets: true, initialMatch: { hostMatch } },
      );
    },
  );
}

test(
  "a spectator waits for the missing player's moves before showing a timer victory",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    const { game, hostMatch: black, guestMatch: white } = manaTurn(0);
    const endTurn = "l4,7;l3,8";
    assert.equal(game.playFen(endTurn).kind, "complete");
    await fixture(
      async ({ page, coreSocketsReady, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        const history = page.getByRole("button", {
          name: "Move History",
          exact: true,
        });
        await history.waitFor();
        const victory = page.locator('image[href$="/victory.webp"]');
        const repair = page.waitForRequest(
          `**/invites/${inviteId}/matches/${inviteId}/snapshot`,
        );
        publishMatch({
          revision: 2,
          hostMatch: null,
          guestMatch: {
            ...black,
            version: 2,
            fen: game.toFen(),
            flatMovesString: `${black.flatMovesString}-${endTurn}`,
            timer: { state: "finished" },
          },
        });
        await repair;
        assert.equal(await victory.count(), 0);
        publishMatch({ revision: 3, hostMatch: { ...white, version: 2 } });
        await victory.waitFor({ state: "attached", timeout: 4000 });
        await history.click();
        await page.getByText("11.", { exact: true }).waitFor({ timeout: 4000 });
      },
      { spectator: true, healthyCoreSockets: true, holdMatchSnapshots: true },
    );
  },
);

for (const spectator of [true, false]) {
  test(
    `a ${spectator ? "spectator" : "player with a pending move"} catches up on both sides and returns from history to a timer victory`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      const { game, guestMatch: white, hostMatch: black } = manaTurn(4);
      const sent = deferred();
      await fixture(
        async ({ page, coreSocketsReady, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          await installGameStateProbe(page);
          if (!spectator) {
            await assertBoardAcceptsInput(page);
            await page.locator('.board-rect[x="400"][y="900"]').click();
            await withinDeadline(sent.promise);
            assert.equal(await page.evaluate(hasPendingMoveJournal), true);
          }
          publishMatch({
            revision: 8,
            hostMatch: {
              ...white,
              version: 2,
              timer: {
                state: "running",
                turnNumber: game.turnNumber,
                deadlineAtMs: Date.now() + 60_000,
              },
            },
            guestMatch: { ...black, version: 2 },
          });
          const drainer = '#itemsLayer [data-asset-type="drainerB"]';
          await page.getByText(/^\d+s$/).waitFor();
          await page.locator(`${drainer}[x="600"][y="100"]`).waitFor();
          const live = await page.evaluate(() => window.gameStateProbe());
          assert.equal(await page.evaluate(hasPendingMoveJournal), false);
          assert.equal(live.playerInfo.opponent.timerVisible, true);
          assert.equal(live.playerInfo.player.timerVisible, false);
          assert.equal(live.timer.mode, spectator ? "hidden" : "progressing");

          const history = await openHistoryAt(page, 5);
          publishMatch({
            revision: 10,
            hostMatch: { ...white, version: 2, timer: { state: "finished" } },
            guestMatch: { ...manaTurn(3).hostMatch, version: 2 },
          });
          await page.getByText("7.", { exact: true }).waitFor();
          await page.waitForFunction(
            () => window.gameStateProbe().context.isGameOver,
          );
          assert.equal(
            await page.locator(`${drainer}[y="0"]`).isVisible(),
            true,
          );
          await history.click();
          await page.locator(`${drainer}[x="500"][y="200"]`).waitFor();
          const result = await page.evaluate(() => window.gameStateProbe());
          assert.equal(result.playerInfo.player.endOfGameMarker, "victory");
          assert.equal(result.playerInfo.opponent.timerVisible, false);
          assert.equal(result.context.isWatchOnly, spectator);
        },
        {
          spectator,
          healthyCoreSockets: true,
          onMove() {
            sent.resolve();
          },
        },
      );
    },
  );
}

test(
  "a stale reconnect blocks board moves and undo until a matching snapshot restores play",
  {
    smoke: true,
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    const moves = ["l10,5;l9,5", "l9,5;l10,5"];
    const opening = whiteOpening(moves);
    /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").MoveCommand>} */
    const sent = Promise.withResolvers();
    await fixture(
      async ({ page, coreSocketsReady }) => {
        await withinDeadline(coreSocketsReady);
        const home = page.locator(
          '#itemsLayer [data-asset-type="drainer"][x="500"][y="1000"]',
        );
        const undo = page.getByRole("button", { name: "Undo", exact: true });
        await home.waitFor();
        assert.equal(await undo.isEnabled(), true);
        await page.route(`**/invites/${inviteId}/bootstrap*`, (route) =>
          route.fulfill({ json: bootstrap }),
        );
        await page.evaluate(
          async ({ hostId, inviteId }) => {
            const { connection } =
              await import("/src/connection/connection.ts");
            connection.connectToGame(hostId, inviteId, false);
          },
          { hostId, inviteId },
        );
        const waitForMoves = (/** @type {boolean} */ enabled) =>
          page.waitForFunction(
            async ({ inviteId, enabled }) => {
              const { connection } =
                await import("/src/connection/connection.ts");
              return connection.canSendMove(inviteId) === enabled;
            },
            { inviteId, enabled },
          );
        await waitForMoves(false);
        const assertUnchanged = async () => {
          assert.equal(await home.isVisible(), true);
          assert.deepEqual(
            await page.evaluate(async () => {
              const { getFenForMoveHistoryIndex } =
                await import("/src/game/gameController.ts");
              return [
                getFenForMoveHistoryIndex(2),
                getFenForMoveHistoryIndex(3),
              ];
            }),
            [opening.fen, null],
          );
        };
        const moveDrainer = async () => {
          await page.locator('.board-rect[x="500"][y="1000"]').click();
          await page.locator('.board-rect[x="500"][y="900"]').click();
        };
        await moveDrainer();
        await assertUnchanged();
        if (await undo.isEnabled()) await undo.click();
        await assertUnchanged();

        await page.clock.fastForward(15_000);
        await waitForMoves(true);
        await moveDrainer();
        const command = await withinDeadline(sent.promise);
        const next = "l10,5;l9,5";
        assert.equal(command.base, moves.length);
        assert.deepEqual(command.actions, [
          [next, whiteOpening([...moves, next]).fen],
        ]);
      },
      {
        beforeNavigate: (page) => page.clock.install(),
        healthyCoreSockets: true,
        initialMatch: { revision: 2, hostMatch: opening },
        onMove: sent.resolve,
      },
    );
  },
);

test(
  "a reconnect keeps the previous board until both histories verify the new position and timer",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    const opening = whiteOpening(["l10,5;l9,4"]);
    const { game, hostMatch, guestMatch } = manaTurn(0);
    const endTurn = "l4,7;l3,8";
    assert.equal(game.playFen(endTurn).kind, "complete");
    await fixture(
      async ({ page, coreSocketsReady, reconnectHost, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        await installGameStateProbe(page);
        const probe = await page.evaluateHandle(async () => {
          const load = await import("/src/game/mainGameLoadState.ts");
          const { getFenForMoveHistoryIndex, getVerboseTrackingEntities } =
            await import("/src/game/gameController.ts");
          load.resetMainGameLoadedState();
          return () => {
            const { player, opponent } = window.gameStateProbe().playerInfo;
            return {
              fen: getFenForMoveHistoryIndex(
                getVerboseTrackingEntities().length - 1,
              ),
              ready: load.getMainGameLoadState().contentReady,
              timers: [player.timerVisible, opponent.timerVisible],
            };
          };
        });
        const board = () => probe.evaluate((read) => read());
        await reconnectHost({
          revision: 2,
          hostMatch: {
            ...hostMatch,
            version: 2,
            fen: game.toFen(),
            flatMovesString: `${hostMatch.flatMovesString}-${endTurn}`,
            timer: {
              state: "running",
              turnNumber: game.turnNumber,
              deadlineAtMs: Date.now() + 60_000,
            },
          },
        });
        assert.equal((await readReplacementState(page)).fen, game.toFen());
        assert.deepEqual(await board(), {
          fen: opening.fen,
          ready: false,
          timers: [false, false],
        });
        publishMatch({
          revision: 3,
          guestMatch: { ...guestMatch, version: 2 },
        });
        await page.getByText(/^\d+s$/).waitFor();
        await page
          .locator('#itemsLayer [data-asset-type="drainerB"][x="400"][y="500"]')
          .waitFor();
        assert.deepEqual(await board(), {
          fen: game.toFen(),
          ready: true,
          timers: [false, true],
        });
      },
      {
        healthyCoreSockets: true,
        initialMetadata: { hostColor: "black" },
        initialMatch: { hostMatch: record("black"), guestMatch: opening },
      },
    );
  },
);

test(
  "a reconnect redraws a selected history entry replaced by another tab",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    const initial = ["l10,5;l9,5", "l9,5;l10,5"];
    await fixture(
      async ({ page, coreSocketsReady, reconnectHost }) => {
        await withinDeadline(coreSocketsReady);
        await openHistoryAt(page, 1);
        const drainer = '#itemsLayer [data-asset-type="drainer"][y="900"]';
        await page.locator(`${drainer}[x="500"]`).waitFor();
        await reconnectHost({
          revision: 2,
          hostMatch: whiteOpening([
            ...initial,
            "z",
            "z",
            "l10,5;l9,4",
            "l9,4;l10,5",
          ]),
        });
        await page.locator(`${drainer}[x="400"]`).waitFor();
        assert.equal(
          await page
            .locator('[aria-current="step"]')
            .filter({ hasText: "1." })
            .isVisible(),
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

test(
  "a reconnect preserves the viewed move and result while a new rematch follows its own latest move",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    const opening = whiteOpening(["l10,5;l9,5", "l9,5;l10,5"]);
    await fixture(
      async ({ page, coreSocketsReady, reconnectHost, publishNextRematch }) => {
        await withinDeadline(coreSocketsReady);
        await installGameStateProbe(page);
        await page.waitForFunction(
          () => window.gameStateProbe().context.isGameOver,
        );
        await openHistoryAt(page, 1);
        const drainer = '#itemsLayer [data-asset-type="drainer"][x="500"]';
        const prior = page.locator(`${drainer}[y="900"]`);
        await prior.waitFor();
        await reconnectHost();
        assert.equal(await prior.isVisible(), true);
        assert.equal(
          await page.evaluate(() => window.gameStateProbe().context.isGameOver),
          true,
        );
        await publishNextRematch({ guestMatch: opening });
        await page.locator(`${drainer}[y="0"]`).waitFor();
        await page
          .locator('[aria-current="step"]')
          .filter({ hasText: "2." })
          .waitFor();
        assert.equal(
          await page.evaluate(() => window.gameStateProbe().context.isGameOver),
          false,
        );
      },
      {
        healthyCoreSockets: true,
        initialMatch: { hostMatch: { ...opening, status: "surrendered" } },
      },
    );
  },
);

test(
  "a takeback from another tab keeps move history visible and resumes live play on the same socket",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    const moves = ["l10,5;l9,5", "l9,5;l10,5"];
    await fixture(
      async ({ page, coreSocketsReady, publishMatch, requests, sockets }) => {
        await withinDeadline(coreSocketsReady);
        await page.waitForFunction(
          () =>
            performance.getEntriesByName("main-game:interaction-ready").length >
            0,
        );
        const drainer = '#itemsLayer [data-asset-type="drainer"][x="500"]';
        const home = page.locator(`${drainer}[y="1000"]`);
        const undo = page.getByRole("button", { name: "Undo", exact: true });
        await home.waitFor();
        assert.equal(await undo.isEnabled(), true);
        const popup = await openHistoryAt(page, 0);
        moves.push("z");
        const afterTakeback = whiteOpening(moves);
        publishMatch({ revision: 2, hostMatch: afterTakeback });
        await page.waitForFunction(async (fen) => {
          const controller = await import("/src/game/gameController.ts");
          return (
            controller.getFenForMoveHistoryIndex(1) === fen &&
            controller.getFenForMoveHistoryIndex(2) === null
          );
        }, afterTakeback.fen);
        assert.equal(await home.isVisible(), true);
        await popup.click();
        await page.locator(`${drainer}[y="900"]`).waitFor();
        assert.equal(await undo.isEnabled(), true);
        moves.push("l9,5;l10,5");
        publishMatch({ revision: 3, hostMatch: whiteOpening(moves) });
        await home.waitFor();
        await assertBoardAcceptsInput(page);
        await page.locator('.board-rect[x="500"][y="900"]').click();
        await page.locator(`${drainer}[y="900"]`).waitFor();
        moves.push("l10,5;l9,5", "z");
        publishMatch({ revision: 4, hostMatch: whiteOpening(moves) });
        await home.waitFor();
        assert.equal(await page.evaluate(hasPendingMoveJournal), false);
        assert.equal(sockets.length, 1);
        assert.equal(
          requests.some(
            ({ path }) =>
              path.endsWith("/snapshot") ||
              path.endsWith("/bootstrap") ||
              path.endsWith("/move"),
          ),
          false,
        );
      },
      {
        healthyCoreSockets: true,
        initialMatch: { hostMatch: whiteOpening(moves) },
      },
    );
  },
);

test(
  "a live update after a superseded move preserves the next selection across the retry deadline",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    const move = "l10,5;l9,5";
    const remote = whiteOpening([move, "l9,5;l10,5"]);
    /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").MoveCommand>} */
    const next = Promise.withResolvers();
    let moves = 0;
    await fixture(
      async ({ page, coreSocketsReady, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        await page
          .getByRole("button", { name: "Resign", exact: true })
          .waitFor();
        const url = `**/invites/${inviteId}/bootstrap*`;
        let reads = 0;
        await page.route(url, (route) =>
          ++reads === 1 ? route.fulfill({ status: 503 }) : route.fallback(),
        );
        const home = page.locator('.board-rect[x="500"][y="1000"]');
        const destination = page.locator('.board-rect[x="500"][y="900"]');
        const drainer = '#itemsLayer [data-asset-type="drainer"][x="500"]';
        await home.click();
        const [failed] = await Promise.all([
          page.waitForResponse(url),
          destination.click(),
        ]);
        assert.equal(failed.status(), 503);
        await page.locator(`${drainer}[y="900"]`).waitFor();
        publishMatch({ revision: 2, hostMatch: remote });
        await page.locator(`${drainer}[y="1000"]`).waitFor();
        await home.click();
        const highlight = page.locator("#highlightsLayer > *").first();
        await highlight.waitFor();
        await page.clock.fastForward(5_000);
        await page.evaluate(() => new Promise(requestAnimationFrame));
        assert.equal(await highlight.isVisible(), true);
        await destination.click();
        const command = await withinDeadline(next.promise, 3_000);
        assert.equal(command.base, 2);
        assert.equal(command.actions[0]?.[0], move);
        assert.equal(moves, 2);
        assert.equal(reads, 1);
      },
      {
        beforeNavigate: (page) => page.clock.install(),
        healthyCoreSockets: true,
        onMove(command) {
          if (++moves === 1)
            return {
              ok: true,
              inviteId,
              matchId: inviteId,
              actorUid: hostId,
              outcome: "superseded",
              fen: remote.fen,
              flatMovesString: remote.flatMovesString,
            };
          next.resolve(command);
        },
      },
    );
  },
);

test(
  "undo retries a failed reconnect after a move conflict without changing the board",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    const local = whiteOpening(["l10,5;l9,5"]);
    const remote = whiteOpening(["l10,5;l9,4"]);
    await fixture(
      async ({ page, coreSocketsReady }) => {
        await withinDeadline(coreSocketsReady);
        await assertBoardAcceptsInput(page);
        const bootstrapUrl = `**/invites/${inviteId}/bootstrap*`;
        const release = deferred();
        let attempts = 0;
        await page.route(bootstrapUrl, async (route) => {
          if (++attempts === 1) return route.fulfill({ status: 503 });
          await release.promise;
          await route.fallback();
        });
        const [failed] = await Promise.all([
          page.waitForResponse(bootstrapUrl),
          page.locator('.board-rect[x="500"][y="900"]').click(),
        ]);
        assert.equal(failed.status(), 503);
        await page.clock.setFixedTime(Date.now() + 3_000);
        const drainer = '#itemsLayer [data-asset-type="drainer"][y="900"]';
        const history = () =>
          page.evaluate(async () => {
            const { getFenForMoveHistoryIndex } =
              await import("/src/game/gameController.ts");
            return [getFenForMoveHistoryIndex(1), getFenForMoveHistoryIndex(2)];
          });
        try {
          await Promise.all([
            page.waitForRequest(bootstrapUrl),
            page.getByRole("button", { name: "Undo", exact: true }).click(),
          ]);
          assert.equal(
            await page.locator(`${drainer}[x="500"]`).isVisible(),
            true,
          );
          assert.deepEqual(await history(), [local.fen, null]);
        } finally {
          release.resolve();
        }
        await page.locator(`${drainer}[x="400"]`).waitFor();
        assert.deepEqual(await history(), [remote.fen, null]);
        assert.equal(attempts, 2);
      },
      {
        healthyCoreSockets: true,
        conflictingHostMatch: remote,
      },
    );
  },
);

/** @param {import("playwright").Page} page */
async function holdFailedBootstrap(page) {
  const url = `**/invites/${inviteId}/bootstrap*`;
  const requested = deferred();
  const release = deferred();
  await page.route(
    url,
    async (route) => {
      requested.resolve();
      await release.promise;
      await route.fulfill({ status: 503 });
    },
    { times: 1 },
  );
  return {
    requested: requested.promise,
    async failAndWaitForRetry() {
      const failed = page.waitForResponse(url);
      release.resolve();
      assert.equal((await failed).status(), 503);
      await Promise.all([
        page.waitForResponse(`**/invites/${inviteId}/metadata`, {
          timeout: 3_000,
        }),
        page.waitForResponse(url, { timeout: 3_000 }),
        page.clock.fastForward(5_000),
      ]);
    },
  };
}

for (const operation of [
  "an approved rematch switch",
  "a rejected resignation",
]) {
  test(
    `a revoked session resumes watching without joining during ${operation}`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      const rematch = operation === "an approved rematch switch";
      await fixture(
        async ({
          page,
          coreSocketsReady,
          nextMatchSocket,
          publishNextRematch,
          publishMatch,
          requests,
        }) => {
          await withinDeadline(coreSocketsReady);
          const action = page.getByRole("button", {
            name: rematch ? "Play Again" : "Resign",
            exact: true,
          });
          await action.waitFor();
          const url = page.url();
          const spectatorUid = "w".repeat(28);
          const ready = nextMatchSocket(spectatorUid);
          await revokeNextRefresh(page);
          await page.route(
            `**/invites/${inviteId}/bootstrap*`,
            (route) =>
              route.fulfill({
                status: 401,
                headers: { "Access-Control-Allow-Origin": "*" },
                json: { ok: false, error: "unauthenticated" },
              }),
            { times: 1 },
          );
          if (rematch) await publishNextRematch();
          else {
            await action.click();
            await confirmRejectedResignation(page);
            await withinDeadline(ready, 3000);
          }
          await page
            .getByRole("button", { name: "Watching" })
            .waitFor({ timeout: 3000 });
          const { context } = await readReplacementState(page);
          assert.equal(context.loginUid, spectatorUid);
          assert.equal(context.canWrite, false);
          assert.equal(context.matchId, rematch ? inviteId + "1" : inviteId);
          assert.equal(page.url(), url);
          assert.ok(!requests.some(({ path }) => path === "/invites/join"));
          const opening = whiteOpening(["l10,5;l9,5"]);
          publishMatch({
            revision: 2,
            ...(rematch ? { guestMatch: opening } : { hostMatch: opening }),
          });
          await page
            .locator(
              '#itemsLayer [data-asset-type="drainer"][x="500"][y="900"]',
            )
            .waitFor({ timeout: 3000 });
        },
        {
          healthyCoreSockets: true,
          holdExtras: false,
          ...(rematch ? { initialMatch: canonicalScoreMatchPair() } : {}),
        },
      );
    },
  );
}

test(
  "a terminal metadata error stops recovery after a rejected resignation on a live board",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady }) => {
        await withinDeadline(coreSocketsReady);
        const url = `**/invites/${inviteId}`;
        let reads = 0;
        await page.route(url + "/bootstrap*", (route) =>
          route.fulfill(rateLimitedBootstrap(10)),
        );
        await page.route(url + "/metadata", (route) => {
          reads++;
          return route.fulfill({
            status: 409,
            headers: { "Access-Control-Allow-Origin": "*" },
            json: {
              ok: false,
              error: "failed-precondition",
              message: "invite-invalid",
            },
          });
        });
        await page.getByRole("button", { name: "Resign", exact: true }).click();
        await Promise.all([
          waitForSilentRetry(page),
          confirmRejectedResignation(page),
        ]);
        await Promise.all([
          page.waitForResponse(url + "/metadata"),
          page.clock.fastForward(10_000),
        ]);
        await page
          .getByText("Couldn't load this game. Reload to try again.", {
            exact: true,
          })
          .waitFor({ timeout: 3_000 });
        await page.clock.fastForward(30_000);
        assert.equal(
          await page
            .getByRole("button", { name: /^(Play Again|End Match)$/ })
            .count(),
          0,
        );
        assert.equal(reads, 1);
      },
      {
        beforeNavigate: (page) => page.clock.install(),
        healthyCoreSockets: true,
        holdExtras: false,
      },
    );
  },
);

test(
  "a rejected resignation during a failed reconnect automatically restores play",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady }) => {
        await withinDeadline(coreSocketsReady);
        const resign = page.getByRole("button", {
          name: "Resign",
          exact: true,
        });
        await resign.waitFor();
        const reconnect = await holdFailedBootstrap(page);
        await page.evaluate(
          async ({ hostId, inviteId }) => {
            const { connection } =
              await import("/src/connection/connection.ts");
            connection.connectToGame(hostId, inviteId, false);
          },
          { hostId, inviteId },
        );
        await withinDeadline(reconnect.requested);
        await resign.click();
        await confirmRejectedResignation(page);
        const playAgain = page.getByRole("button", { name: "Play Again" });
        await playAgain.waitFor();
        await reconnect.failAndWaitForRetry();
        await resign.waitFor();
        assert.equal(await resign.isEnabled(), true);
        assert.equal(await playAgain.count(), 0);
        await page.locator('.board-rect[x="500"][y="1000"]').click();
        await page.locator("#highlightsLayer > *").first().waitFor();
      },
      {
        beforeNavigate: (page) => page.clock.install(),
        healthyCoreSockets: true,
        holdExtras: false,
      },
    );
  },
);

for (const retry of [false, true]) {
  test(
    `a rejected winning move restores the active game committed in another tab${retry ? " after an automatic retry" : ""}`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      const pair = canonicalScoreMatchPair({
        hostColor: "black",
        completed: false,
      });
      const other = present(Game.fromFen(pair.hostMatch.fen));
      const move = "l1,9;l1,8";
      assert.equal(other.playFen(move).kind, "complete");
      assert.equal(other.winner, undefined);
      await fixture(
        async ({ page, coreSocketsReady }) => {
          await withinDeadline(coreSocketsReady);
          const resign = page.getByRole("button", { name: "Resign" });
          await resign.waitFor();
          const reconnect = retry ? await holdFailedBootstrap(page) : null;
          const completedActions = page.getByRole("button", {
            name: /^(Play Again|End Match)$/,
          });
          await page.route("**/matches/snapshot**", async (route) => {
            await completedActions.nth(1).waitFor();
            await route.fallback();
          });
          await page.locator('.board-rect[x="100"][y="900"]').click();
          await page.locator('.board-rect[x="0"][y="1000"]').click();
          await reconnect?.failAndWaitForRetry();
          await page
            .locator('#itemsLayer [data-asset-type="manaB"][x="200"][y="900"]')
            .waitFor();
          assert.equal(
            await page.evaluate(async () => {
              const { getGameControlsSnapshot } =
                await import("/src/game/gameControlsStore.ts");
              return getGameControlsSnapshot().context.isGameOver;
            }),
            false,
          );
          await resign.waitFor();
          assert.equal(await completedActions.count(), 0);
        },
        {
          beforeNavigate: async (page) => {
            if (retry) await page.clock.install();
          },
          healthyCoreSockets: true,
          initialMetadata: { hostColor: "black" },
          initialMatch: pair,
          conflictingHostMatch: {
            ...pair.hostMatch,
            flatMovesString: `${pair.hostMatch.flatMovesString}-${move}`,
            fen: other.toFen(),
          },
        },
      );
    },
  );
}

for (const ending of ["surrender", "timer victory"]) {
  for (const split of [false, true]) {
    test(
      `a player's ${ending} in another tab resolves once ${split ? "after" : "with"} their moves and leaves the rematch playable`,
      {
        skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
        timeout: 60_000,
      },
      async () => {
        const won = ending === "timer victory";
        const actor = whiteOpening(
          [3, 4, 5, 6, 7].map((column) => `l10,${column};l9,${column}`),
        );
        assert.equal(Game.fromFen(actor.fen)?.activeColor, "black");
        await fixture(
          async ({
            page,
            coreSocketsReady,
            publishMatch,
            publishNextRematch,
            sockets,
          }) => {
            await withinDeadline(coreSocketsReady);
            await installGameStateProbe(page);
            const probe = await page.evaluateHandle(async () => {
              const { connection } =
                await import("/src/connection/connection.ts");
              const { didClickClaimVictoryByTimerButton } =
                await import("/src/game/gameController.ts");
              const finishMatch = connection.finishMatch.bind(connection);
              let completions = 0;
              connection.finishMatch = () => {
                completions++;
                return finishMatch();
              };
              /** @type {PromiseWithResolvers<{ok: true}>} */
              const reply = Promise.withResolvers();
              connection.claimVictoryByTimer = () => reply.promise;
              return {
                completions: () => completions,
                claim: didClickClaimVictoryByTimerButton,
                reply,
              };
            });
            const drainer = page.locator(
              '#itemsLayer [data-asset-type="drainer"][x="500"][y="900"]',
            );
            if (split) {
              publishMatch({ revision: 2, hostMatch: actor });
              await drainer.waitFor();
              if (won) await probe.evaluate(({ claim }) => claim());
            }
            const history = split ? await openHistoryAt(page, 0) : null;
            publishMatch({
              revision: 3,
              hostMatch: won
                ? { ...actor, timer: { state: "finished" } }
                : { ...actor, status: "surrendered" },
            });
            await page.waitForFunction(
              () => window.gameStateProbe().context.isGameOver,
            );
            if (history) {
              assert.equal(await drainer.isVisible(), false);
              const past = await page.evaluate(
                () => window.gameStateProbe().playerInfo,
              );
              assert.equal(past.player.endOfGameMarker, "none");
              assert.equal(past.opponent.endOfGameMarker, "none");
              assert.equal(
                await probe.evaluate(({ completions }) => completions()),
                1,
              );
              await history.click();
            }
            await drainer.waitFor();
            assert.equal(
              await page.evaluate(
                () => window.gameStateProbe().playerInfo.player.endOfGameMarker,
              ),
              won ? "victory" : "resign",
            );
            if (split && won)
              await probe.evaluate(({ reply }) => reply.resolve({ ok: true }));
            assert.equal(
              await probe.evaluate(({ completions }) => completions()),
              1,
            );
            assert.equal(sockets.length, 1);

            await publishNextRematch();
            const fresh = await page.evaluate(() => window.gameStateProbe());
            assert.equal(fresh.activeMatchId, `${inviteId}1`);
            assert.equal(fresh.context.isGameOver, false);
            assert.equal(fresh.playerInfo.player.endOfGameMarker, "none");
            assert.equal(fresh.playerInfo.opponent.endOfGameMarker, "none");
            publishMatch({ revision: 2, guestMatch: actor });
            await page
              .locator(
                '#itemsLayer [data-asset-type="drainer"][x="500"][y="100"]',
              )
              .waitFor();
            await assertBoardAcceptsInput(page);
          },
          { healthyCoreSockets: true },
        );
      },
    );
  }
}
