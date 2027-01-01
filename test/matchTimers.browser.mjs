import {
  canonicalScoreMatchPair,
  manaTurn,
} from "./fixtures/completedMatchPair.mjs";
import assert from "node:assert/strict";
import { browserTest as test } from "./support/browserTest.ts";
import { MATCH_TIMER_DURATION_MS } from "@mons/shared/timers";
import { Game } from "mons-rules";
import { inviteId, record, withinDeadline } from "./support/gameData.ts";
import { benchmark, fixture } from "./support/gameFixture.ts";
import {
  installGameStateProbe,
  navigateWithinApp,
  openHistoryAt,
} from "./support/gameActions.ts";
import {
  acknowledgeTimerClaim,
  assertCanProposeRematch,
  assertResultPending,
  claimedTurn,
  holdMatchRepair,
  rematchWithArchive,
  timerMatch,
  whiteOpening,
} from "./support/matchScenarios.ts";

for (const expired of [true, false]) {
  test(
    `the first verified pair replaces the partial bootstrap timer with ${expired ? "an expired timer" : "an idle timer"}`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      const deadline = Date.now() - 5_000;
      await fixture(
        async ({ page, coreSocketsReady, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          publishMatch({
            revision: 2,
            ...timerMatch(expired ? deadline : undefined),
            guestMatch: record("black"),
          });
          await page
            .getByRole("button", { name: "Resign", exact: true })
            .waitFor();
          await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          const claim = page.getByRole("button", {
            name: "Claim Victory",
            exact: true,
          });
          const timer = page.getByRole("button", {
            name: "Timer",
            exact: true,
          });
          if (expired) {
            await claim.waitFor({ timeout: 3000 });
            assert.equal(await claim.isEnabled(), true);
          } else {
            await timer.waitFor({ timeout: 3000 });
            assert.equal(await timer.isDisabled(), true);
            assert.equal(await claim.count(), 0);
          }
        },
        {
          healthyCoreSockets: true,
          holdMatchSnapshots: true,
          initialMatch: {
            ...timerMatch(expired ? undefined : deadline),
            guestMatch: null,
          },
        },
      );
    },
  );
}

/** @param {import("playwright").Page} page @param {string} matchId */
async function waitForTimerAndSurrender(page, matchId) {
  await page.waitForFunction(
    async (id) => {
      const { matchClient } = await import("/src/connection/connection.ts");
      const pair = matchClient.getCachedHistoricalMatchPair(id);
      return (
        pair?.guestMatch?.status === "surrendered" &&
        pair.hostMatch?.timer.state === "finished"
      );
    },
    matchId,
    { timeout: 4000 },
  );
}

/** @param {import("playwright").Page} page */
async function assertTimerMarkers(page, victory = true) {
  await page
    .getByRole("button", { name: "Play Again", exact: true })
    .waitFor({ timeout: 4000 });
  const { player, opponent } = await page.evaluate(
    () => window.gameStateProbe().playerInfo,
  );
  assert.equal(player.endOfGameMarker, victory ? "victory" : "none");
  assert.equal(opponent.endOfGameMarker, victory ? "none" : "resign");
}

test(
  "an untimed event result can retain a timer win for the player to move",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    const hostMatch = record("white");
    hostMatch.timer = { state: "finished" };
    await fixture(
      async ({ page, coreSocketsReady }) => {
        await withinDeadline(coreSocketsReady);
        await page
          .getByRole("button", { name: "Finished", exact: true })
          .waitFor({ timeout: 4000 });
        await page.locator('image[href$="/victory.webp"]').waitFor();
      },
      {
        healthyCoreSockets: true,
        initialMetadata: { eventId: "NN3eRzoZo80", eventOwned: true },
        initialMatch: { hostMatch },
      },
    );
  },
);

for (const order of ["before", "with", "after"]) {
  test(
    `a timer victory survives reconnect when the opponent surrenders ${order} the timer update`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      const { hostMatch, ended, guestMatch } = claimedTurn();
      await fixture(
        async ({ page, coreSocketsReady, publishMatch, reconnectHost }) => {
          await withinDeadline(coreSocketsReady);
          await installGameStateProbe(page);
          const resigned = {
            ...guestMatch,
            status: /** @type {const} */ ("surrendered"),
          };
          if (order !== "with") {
            publishMatch({
              revision: 2,
              ...(order === "before"
                ? { guestMatch: resigned }
                : { hostMatch: ended }),
            });
            await assertTimerMarkers(page, order === "after");
          }
          publishMatch({
            revision: 3,
            hostMatch: ended,
            guestMatch: resigned,
          });
          await waitForTimerAndSurrender(page, inviteId);
          await assertTimerMarkers(page);
          await reconnectHost();
          await assertTimerMarkers(page);
        },
        { healthyCoreSockets: true, initialMatch: { hostMatch, guestMatch } },
      );
    },
  );
}

for (const surrenderFirst of [false, true]) {
  test(
    `reconnecting with a timer victory and ${surrenderFirst ? "earlier" : "simultaneous"} surrender keeps Play Again hidden over an archive`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      const matchId = inviteId + "1";
      const { hostMatch } = timerMatch(Date.now() - 5000);
      await fixture(
        async ({ page, coreSocketsReady, publishMatch, reconnectHost }) => {
          await withinDeadline(coreSocketsReady);
          await installGameStateProbe(page);
          const rounds = page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button");
          await rounds.first().click();
          await page.waitForFunction(
            (id) => window.gameStateProbe().selectedMatchId === id,
            inviteId,
          );
          const guestMatch = record("black");
          guestMatch.status = "surrendered";
          if (surrenderFirst) {
            publishMatch({ revision: 2, guestMatch });
            await page.waitForFunction(
              () => window.gameStateProbe().context.isGameOver,
            );
          }
          publishMatch({
            revision: 3,
            hostMatch: { ...hostMatch, timer: { state: "finished" } },
            guestMatch,
          });
          const assertArchive = async () => {
            await waitForTimerAndSurrender(page, matchId);
            assert.equal(
              await page.evaluate(
                () => window.gameStateProbe().selectedMatchId,
              ),
              inviteId,
            );
            await assertResultPending(page);
            assert.equal(
              await page.evaluate(
                () => window.gameStateProbe().context.isGameOver,
              ),
              false,
            );
          };
          await assertArchive();
          await reconnectHost();
          await assertArchive();
          await rounds.nth(1).click();
          await assertTimerMarkers(page);
        },
        { ...rematchWithArchive, initialMatch: { matchId, hostMatch } },
      );
    },
  );
}

test(
  "a wake unlocks an expired victory claim without a snapshot or a timeout callback",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    const deadline = Date.now() + 60_000;
    await fixture(
      async ({ page, coreSocketsReady }) => {
        await withinDeadline(coreSocketsReady);
        const claim = page.getByRole("button", {
          name: "Claim Victory",
          exact: true,
        });
        await page
          .getByRole("button", { name: "Timer", exact: true })
          .waitFor();
        await page.clock.setFixedTime(deadline + 1);
        assert.equal(await claim.count(), 0);
        await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
        await claim.click({ timeout: 3000 });
        const [request] = await Promise.all([
          page.waitForRequest("**/matches/timer/claim"),
          page.getByText("Claim Victory", { exact: true }).click(),
        ]);
        assert.equal(request.method(), "POST");
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        assert.equal(await claim.isDisabled(), true);
      },
      {
        healthyCoreSockets: true,
        holdMatchSnapshots: true,
        initialMatch: timerMatch(deadline),
      },
    );
  },
);

for (const resync of [false, true]) {
  test(
    resync
      ? "synchronizing a clock after reconnect cannot count the same cooldown time twice"
      : "a same-round reconnect preserves elapsed timer cooldown after the device clock moves backward",
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      await fixture(
        async ({ page, coreSocketsReady, reconnectHost }) => {
          await withinDeadline(coreSocketsReady);
          const timer = page.getByRole("button", {
            name: "Timer",
            exact: true,
          });
          await timer.waitFor();
          await page.clock.fastForward(15_000);
          await page.clock.setSystemTime(
            await page.evaluate(() => Date.now() - 30_000),
          );
          await reconnectHost();
          assert.equal(await timer.isDisabled(), true);
          await page.clock.fastForward(45_000);
          if (resync) {
            await page.clock.setSystemTime(
              await page.evaluate(() => Date.now() + 30_000),
            );
            await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          }
          assert.equal(await timer.isDisabled(), true);
          await page.clock.fastForward(MATCH_TIMER_DURATION_MS - 60_000 + 1);
          assert.equal(await timer.isEnabled(), true);
        },
        {
          healthyCoreSockets: true,
          initialMatch: timerMatch(),
          beforeNavigate: (page) => page.clock.install(),
        },
      );
    },
  );
}

for (const running of [false, true]) {
  test(
    `a false win on the same turn preserves the ${running ? "observed timer deadline" : "activation cooldown"}`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      const deadline = Date.now() + MATCH_TIMER_DURATION_MS + 500;
      const current = timerMatch(running ? deadline : undefined);
      await fixture(
        async ({ page, coreSocketsReady, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          const timer = page.getByRole("button", {
            name: "Timer",
            exact: true,
          });
          await timer.waitFor();
          await page.clock.fastForward(65_000);
          await page.clock.setSystemTime(
            await page.evaluate(() => Date.now() - 300_000),
          );
          const repair = await holdMatchRepair(page);
          publishMatch({
            revision: 2,
            guestMatch: {
              ...record("black"),
              fen: canonicalScoreMatchPair().guestMatch.fen,
            },
          });
          await withinDeadline(repair.requested, 4000);
          await assertResultPending(page);
          await repair.respond({ revision: 3, ...current });
          await timer.waitFor({ timeout: 3000 });
          assert.equal(await timer.isDisabled(), true);
          await page.clock.fastForward(MATCH_TIMER_DURATION_MS - 65_000 + 1000);
          const action = running
            ? page.getByRole("button", { name: "Claim Victory", exact: true })
            : timer;
          await action.waitFor({ timeout: 3000 });
          assert.equal(await action.isEnabled(), true);
        },
        {
          healthyCoreSockets: true,
          initialMatch: current,
          beforeNavigate: (page) => page.clock.install(),
        },
      );
    },
  );
}

for (const skew of [-300_000, 30_000]) {
  test(
    `synchronizing a ${skew < 0 ? "slow" : "fast"} clock keeps the countdown and claim on the same deadline`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      const start = Date.now();
      const deadline = start + MATCH_TIMER_DURATION_MS + 500;
      await fixture(
        async ({ page, coreSocketsReady }) => {
          await withinDeadline(coreSocketsReady);
          const claim = page.getByRole("button", {
            name: "Claim Victory",
            exact: true,
          });
          await page.getByText(/^\d+s$/).waitFor({ timeout: 4000 });
          await page.clock.setFixedTime(start + 10_000);
          await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          await page.getByText(/^80s$/).waitFor({ timeout: 3000 });
          assert.equal(await claim.count(), 0);
          await page.clock.setFixedTime(deadline);
          await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          await claim.waitFor({ timeout: 3000 });
          assert.equal(await claim.isEnabled(), true);
        },
        {
          beforeNavigate: (page) => page.clock.setFixedTime(start + skew),
          healthyCoreSockets: true,
          initialMatch: timerMatch(deadline),
        },
      );
    },
  );
}

for (const skew of [30_000, MATCH_TIMER_DURATION_MS]) {
  test(
    `correcting a clock ${skew / 1000}s ahead keeps the hourglass in sync with the running timer`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      await fixture(
        async ({ page, coreSocketsReady, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          await page
            .getByRole("button", { name: "Timer", exact: true })
            .waitFor();
          const paused = await page.evaluate(() => Date.now() + 1_000);
          await page.clock.pauseAt(paused);
          const start = paused - skew;
          const deadline = start + MATCH_TIMER_DURATION_MS + 500;
          publishMatch({ revision: 2, ...timerMatch(deadline) });
          await page.clock.runFor(100);
          await page
            .getByText(`${(MATCH_TIMER_DURATION_MS - skew) / 1000}s`, {
              exact: true,
            })
            .waitFor({ timeout: 3000 });

          await page.clock.setSystemTime(start + 10_000);
          await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          await page.clock.fastForward(61_000);
          await page.clock.runFor(100);
          await page
            .getByText("19s", { exact: true })
            .waitFor({ timeout: 3000 });
          const top = Number(
            await page.locator("#top-sand-clip rect").getAttribute("height"),
          );
          const bottom = Number(
            await page.locator("#bottom-sand-clip rect").getAttribute("height"),
          );
          const remainingMs = (MATCH_TIMER_DURATION_MS * top) / (top + bottom);
          assert.equal(Math.floor(remainingMs / 1000), 19);
          const claim = page.getByRole("button", {
            name: "Claim Victory",
            exact: true,
          });
          assert.equal(await claim.count(), 0);
          await page.clock.fastForward(19_500);
          await claim.waitFor({ timeout: 3000 });
          assert.equal(await claim.isEnabled(), true);
        },
        {
          beforeNavigate: (page) => page.clock.install(),
          healthyCoreSockets: true,
          initialMatch: timerMatch(),
        },
      );
    },
  );
}

for (const claim of [false, true]) {
  const label = claim ? "Claim Victory" : "Timer";
  const confirmation = claim ? label : "Start a Timer";
  const endpoint = claim ? "/matches/timer/claim" : "/matches/timer/start";
  test(
    `keyboard confirmation in move history leaves ${label} available on return`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      await fixture(
        async ({ page, coreSocketsReady, requests }) => {
          await withinDeadline(coreSocketsReady);
          const button = page.getByRole("button", { name: label, exact: true });
          await button.waitFor();
          if (!claim) {
            await page.clock.setFixedTime(
              Date.now() + MATCH_TIMER_DURATION_MS + 1000,
            );
            await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          }
          const history = await openHistoryAt(page, 1);
          const confirm = page.getByText(confirmation, { exact: true });
          await button.press("Enter");
          await confirm.press("Enter");
          await confirm.waitFor({ state: "hidden" });
          await history.click();
          assert.equal(
            requests.some(({ path }) => path === endpoint),
            false,
          );
          assert.equal(await button.isEnabled(), true);
          await button.click();
          await confirm.waitFor();
        },
        {
          healthyCoreSockets: true,
          initialMatch: timerMatch(claim ? Date.now() - 5000 : undefined),
        },
      );
    },
  );

  test(
    `${label} can be retried after a failed request without a new match revision`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      const url = `**${endpoint}`;
      const initialMatch = timerMatch(claim ? Date.now() - 5000 : undefined);
      await fixture(
        async ({ page, coreSocketsReady, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          const button = page.getByRole("button", { name: label, exact: true });
          await button.waitFor();
          const retryAt = Date.now() + MATCH_TIMER_DURATION_MS + 1000;
          if (!claim) {
            await page.clock.setFixedTime(retryAt);
            await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          }
          const confirm = page.getByText(confirmation, {
            exact: true,
          });
          await button.click();
          const [response] = await Promise.all([
            page.waitForResponse(url),
            confirm.click(),
          ]);
          assert.equal(response.status(), 503);
          await page.route(url, (route) =>
            route.fulfill({
              json: claim
                ? { ok: true }
                : {
                    ok: true,
                    timer: {
                      state: "running",
                      turnNumber: 2,
                      deadlineAtMs: retryAt + MATCH_TIMER_DURATION_MS,
                    },
                    duration: MATCH_TIMER_DURATION_MS,
                  },
            }),
          );
          await button.click({ timeout: 4000 });
          const [retry] = await Promise.all([
            page.waitForResponse(url),
            confirm.click(),
          ]);
          assert.equal(retry.status(), 200);
          if (claim) {
            publishMatch({
              revision: 2,
              hostMatch: {
                ...initialMatch.hostMatch,
                timer: { state: "finished" },
              },
            });
            await page
              .getByRole("button", { name: "Play Again", exact: true })
              .waitFor();
          } else await page.getByText(/^\d+s$/).waitFor();
        },
        {
          healthyCoreSockets: true,
          holdExtras: false,
          initialMatch,
        },
      );
    },
  );
}

test(
  "a spectator can retry a timer result when the repaired clocks disagree",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    const { hostMatch, ended, guestMatch } = claimedTurn();
    const disputed = { ...guestMatch, timer: ended.timer };
    await fixture(
      async ({ page, coreSocketsReady, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        publishMatch({
          revision: 2,
          hostMatch: {
            ...hostMatch,
            timer: {
              state: "running",
              turnNumber: 1,
              deadlineAtMs: Date.now() - 5000,
            },
          },
          guestMatch: disputed,
        });
        const retry = page.getByRole("button", {
          name: "Retry Loading Result",
          exact: true,
        });
        await retry.waitFor({ timeout: 7000 });
        await assertResultPending(page);
        const victory = page.locator('image[href$="/victory.webp"]');
        assert.equal(await victory.count(), 0);
        const repair = await holdMatchRepair(page);
        await retry.click();
        await withinDeadline(repair.requested, 2500);
        await retry.waitFor({ state: "hidden" });
        await repair.respond({ revision: 3, hostMatch: ended, guestMatch });
        await victory.waitFor({ state: "attached", timeout: 4000 });
        assert.equal(await retry.count(), 0);
      },
      {
        spectator: true,
        healthyCoreSockets: true,
        initialMatch: { hostMatch: null, guestMatch: disputed },
      },
    );
  },
);

for (const scenario of ["player", "spectator", "reopen"]) {
  const reopen = scenario === "reopen";
  test(
    reopen
      ? "reopening an invite after going home does not inherit a stalled result retry"
      : `a ${scenario} can retry loading a surrender when the first turn is incomplete`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      const { hostMatch: black, guestMatch: white } = manaTurn(4);
      const hostMatch = whiteOpening(
        white.flatMovesString.split("-").slice(0, -1),
      );
      const guestMatch = { ...black, version: 2 };
      guestMatch.status = "surrendered";
      await fixture(
        async ({ page, coreSocketsReady }) => {
          await withinDeadline(coreSocketsReady);
          const retry = page.getByRole("button", {
            name: "Retry Loading Result",
            exact: true,
          });
          await retry.waitFor({ timeout: 7000 });
          await assertResultPending(page);
          if (reopen) await navigateWithinApp(page, "/");
          const repair = await holdMatchRepair(page);
          if (reopen) await navigateWithinApp(page, "/" + inviteId);
          else await retry.click();
          await withinDeadline(repair.requested, reopen ? 4000 : 2500);
          await retry.waitFor({ state: "hidden" });
          await assertResultPending(page);
          await repair.respond({
            revision: 2,
            hostMatch: { ...white, version: 2 },
            guestMatch,
          });
          await page
            .locator('image[href$="/resign_1.webp"]')
            .waitFor({ state: "attached", timeout: 4000 });
          await page
            .locator(
              '#itemsLayer [data-asset-type="drainerB"][x="600"][y="100"]',
            )
            .waitFor({ timeout: 4000 });
          assert.equal(await retry.count(), 0);
          if (reopen) await assertCanProposeRematch(page);
        },
        {
          spectator: scenario === "spectator",
          healthyCoreSockets: true,
          initialMatch: { hostMatch, guestMatch },
        },
      );
    },
  );
}

/** @param {import("playwright").Page} page */
async function holdTimerClaim(page) {
  /** @type {PromiseWithResolvers<import("playwright").Route>} */
  const submitted = Promise.withResolvers();
  await page.route("**/matches/timer/claim", (route) =>
    submitted.resolve(route),
  );
  await page
    .getByRole("button", { name: "Claim Victory", exact: true })
    .click();
  await page.getByText("Claim Victory", { exact: true }).click();
  return withinDeadline(submitted.promise, 4000);
}

test(
  "a failed timer claim waits for verification of a disputed score before allowing another claim",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    const playing = canonicalScoreMatchPair({ completed: false });
    const game = Game.fromFen(playing.guestMatch.fen);
    assert.ok(game);
    playing.hostMatch.timer = {
      state: "running",
      turnNumber: game.turnNumber,
      deadlineAtMs: Date.now() - 5000,
    };
    await fixture(
      async ({ page, coreSocketsReady }) => {
        await withinDeadline(coreSocketsReady);
        const post = await holdTimerClaim(page);
        const readback = await holdMatchRepair(page);
        await post.abort();
        await withinDeadline(readback.requested, 4000);
        const repair = await holdMatchRepair(page);
        await readback.respond({
          revision: 2,
          hostMatch: playing.hostMatch,
          guestMatch: {
            ...canonicalScoreMatchPair().guestMatch,
            fen: playing.guestMatch.fen,
          },
        });
        await withinDeadline(repair.requested, 4000);
        await assertResultPending(page);
        await repair.respond({ revision: 3, ...playing });
        const claim = page.getByRole("button", {
          name: "Claim Victory",
          exact: true,
        });
        await claim.waitFor({ timeout: 4000 });
        assert.equal(await claim.isEnabled(), true);
      },
      { healthyCoreSockets: true, initialMatch: playing },
    );
  },
);

for (const { name, lost, reconnect, duringRead } of [
  {
    name: "a lost timer claim repairs a partial HTTP result without a socket update",
    lost: true,
  },
  {
    name: "a successful timer claim after a same-round reconnect refreshes the replacement board",
    reconnect: true,
  },
  {
    name: "a lost timer claim after a same-round reconnect repairs the replacement board",
    reconnect: true,
    lost: true,
  },
  {
    name: "a same-round reconnect during claim recovery requests a fresh final pair",
    reconnect: true,
    lost: true,
    duringRead: true,
  },
]) {
  test(
    name,
    {
      skip:
        benchmark || (!!reconnect && Boolean(process.env.MONS_LOADING_BUILD)),
      timeout: 30_000,
    },
    async () => {
      const { hostMatch, guestMatch, ended } = claimedTurn();
      await fixture(
        async ({ page, coreSocketsReady, reconnectHost }) => {
          await withinDeadline(coreSocketsReady);
          const post = await holdTimerClaim(page);
          if (reconnect && !duringRead) await reconnectHost();
          let repair = await holdMatchRepair(page);
          if (lost) {
            await post.abort();
            await withinDeadline(repair.requested, 4000);
            if (duringRead) await reconnectHost();
            const partial = repair;
            repair = await holdMatchRepair(page);
            await partial.respond({
              revision: 2,
              hostMatch: ended,
              guestMatch: duringRead ? guestMatch : null,
            });
          } else await post.fulfill({ json: { ok: true } });
          await withinDeadline(repair.requested, 4000);
          await assertResultPending(page);
          await repair.respond({
            revision: lost && !duringRead ? 3 : 2,
            hostMatch: ended,
            guestMatch,
          });
          await page
            .getByRole("button", { name: "Play Again", exact: true })
            .waitFor({ timeout: 4000 });
          await page
            .locator(
              '#itemsLayer [data-asset-type="drainerB"][x="600"][y="100"]',
            )
            .waitFor({ timeout: 4000 });
        },
        { healthyCoreSockets: true, initialMatch: { hostMatch } },
      );
    },
  );
}

for (const scenario of ["lost", "successful", "reconnect"]) {
  const reconnect = scenario === "reconnect";
  test(
    reconnect
      ? "a same-round reconnect cannot finish a claim with shorter opponent history"
      : `a timer claim keeps repairing a stale opponent history without a wake after a ${scenario} response`,
    {
      skip: benchmark || (reconnect && Boolean(process.env.MONS_LOADING_BUILD)),
      timeout: 30_000,
    },
    async () => {
      const { hostMatch, guestMatch, ended } = claimedTurn();
      await fixture(
        async ({ page, coreSocketsReady, reconnectHost }) => {
          await withinDeadline(coreSocketsReady);
          const drainer = '#itemsLayer [data-asset-type="drainerB"]';
          const previous = page.locator(`${drainer}[x="600"][y="100"]`);
          await previous.waitFor();
          let stale;
          if (scenario === "lost") {
            stale = await holdMatchRepair(page);
            await page.route("**/matches/timer/claim", (route) =>
              route.abort(),
            );
            await page
              .getByRole("button", { name: "Claim Victory", exact: true })
              .click();
            await page.getByText("Claim Victory", { exact: true }).click();
          } else {
            stale = await acknowledgeTimerClaim(page);
            if (reconnect) {
              stale = await holdMatchRepair(page);
              await reconnectHost();
            }
          }
          await withinDeadline(stale.requested, 4000);
          const fresh = await holdMatchRepair(page);
          await stale.respond({
            revision: 2,
            hostMatch: ended,
            guestMatch: record("black"),
          });
          await withinDeadline(fresh.requested, 4000);
          await assertResultPending(page);
          assert.equal(await previous.isVisible(), true);
          await fresh.respond({
            revision: 3,
            hostMatch: ended,
            guestMatch: { ...manaTurn(3).hostMatch, version: 2 },
          });
          await page
            .getByRole("button", { name: "Play Again", exact: true })
            .waitFor({ timeout: 4000 });
          await page
            .locator(`${drainer}[x="500"][y="200"]`)
            .waitFor({ timeout: 4000 });
        },
        { healthyCoreSockets: true, initialMatch: { hostMatch, guestMatch } },
      );
    },
  );
}

for (const { whileArchived, partial } of [
  { whileArchived: false },
  { whileArchived: true },
  { whileArchived: true, partial: true },
])
  test(
    partial
      ? "a partial timer victory before the claim response keeps Play Again hidden over an archive"
      : `returning from an archive keeps controls hidden when the final timer claim arrives ${whileArchived ? "before" : "after"} returning`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      const matchId = `${inviteId}1`;
      const { hostMatch } = timerMatch(Date.now() - 5000);
      await fixture(
        async ({ page, coreSocketsReady, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          const ended = {
            ...hostMatch,
            timer: /** @type {const} */ ({ state: "finished" }),
          };
          const post = await holdTimerClaim(page);
          const repair = await holdMatchRepair(page, matchId);
          const acknowledge = async () => {
            const [response] = await Promise.all([
              page.waitForResponse("**/matches/timer/claim"),
              post.fulfill({ json: { ok: true } }),
            ]);
            await response.finished();
            await withinDeadline(repair.requested, 4000);
          };
          if (!partial) await acknowledge();
          const rounds = page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button");
          const live = page.locator(
            '#itemsLayer [data-asset-type="drainer"][x="500"][y="900"]',
          );
          await live.waitFor();
          await rounds.first().click();
          await live.waitFor({ state: "detached", timeout: 4000 });
          if (partial) {
            publishMatch({ revision: 2, hostMatch: ended, guestMatch: null });
            await withinDeadline(repair.requested, 4000);
            await acknowledge();
          }
          const confirm = async () => {
            const [result] = await Promise.all([
              page.waitForResponse(
                `**/invites/${inviteId}/matches/${matchId}/snapshot`,
              ),
              repair.respond({
                revision: partial ? 3 : 2,
                hostMatch: ended,
              }),
            ]);
            await result.finished();
          };
          if (whileArchived) {
            await confirm();
            await assertResultPending(page);
          }
          await rounds.nth(1).click();
          await live.waitFor({ timeout: 4000 });
          if (!whileArchived) {
            await assertResultPending(page);
            await confirm();
          }
          await page
            .getByRole("button", { name: "Play Again", exact: true })
            .waitFor({ timeout: 4000 });
          await page.locator('image[href$="/victory.webp"]').waitFor({
            state: "attached",
            timeout: 4000,
          });
        },
        { ...rematchWithArchive, initialMatch: { matchId, hostMatch } },
      );
    },
  );

/** @param {import("playwright").Page} page */
async function holdTimerStart(page) {
  const button = page.getByRole("button", { name: "Timer", exact: true });
  await button.waitFor();
  const now = Date.now() + MATCH_TIMER_DURATION_MS + 1000;
  await page.clock.setFixedTime(now);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const url = "**/matches/timer/start";
  /** @type {PromiseWithResolvers<import("playwright").Route>} */
  const start = Promise.withResolvers();
  await page.route(url, (route) => start.resolve(route));
  await button.click();
  await page.getByText("Start a Timer", { exact: true }).click();
  const post = await withinDeadline(start.promise, 4000);
  return {
    now,
    async respond(/** @type {number} */ deadline) {
      const [response] = await Promise.all([
        page.waitForResponse(url),
        post.fulfill({
          json: {
            ok: true,
            timer: timerMatch(deadline).hostMatch.timer,
            duration: MATCH_TIMER_DURATION_MS,
          },
        }),
      ]);
      await response.finished();
      await page.evaluate(() => new Promise(requestAnimationFrame));
    },
  };
}

for (const before of [false, true]) {
  test(
    `a timer start acknowledged ${before ? "before" : "after"} a same-round reconnect keeps the server deadline`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      await fixture(
        async ({ page, coreSocketsReady, reconnectHost }) => {
          await withinDeadline(coreSocketsReady);
          const start = await holdTimerStart(page);
          const deadline = start.now + MATCH_TIMER_DURATION_MS;
          if (before) await start.respond(deadline);
          await reconnectHost();
          if (!before) await start.respond(deadline);
          await page.getByText(/^\d+s$/).waitFor({ timeout: 4000 });
          const claim = page.getByRole("button", {
            name: "Claim Victory",
            exact: true,
          });
          assert.equal(await claim.count(), 0);
          await page.clock.setFixedTime(deadline + 1);
          await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          await claim.waitFor({ timeout: 3000 });
          assert.equal(await claim.isEnabled(), true);
        },
        { healthyCoreSockets: true, initialMatch: timerMatch() },
      );
    },
  );
}

test(
  "a late timer start cannot restore controls after a successful claim",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        const start = await holdTimerStart(page);
        const deadline = start.now - 1;
        const { hostMatch } = timerMatch(deadline);
        publishMatch({ revision: 2, hostMatch });
        const repair = await acknowledgeTimerClaim(page);
        await start.respond(deadline);
        await assertResultPending(page);
        await repair.respond({
          revision: 3,
          hostMatch: { ...hostMatch, timer: { state: "finished" } },
        });
        await page
          .getByRole("button", { name: "Play Again", exact: true })
          .waitFor({ timeout: 4000 });
      },
      { healthyCoreSockets: true, initialMatch: timerMatch() },
    );
  },
);

for (const { name, partial, success } of [
  {
    name: "a lost timer claim response is confirmed by the match snapshot without a socket update",
  },
  {
    name: "a lost timer claim uses a newer snapshot after a partial socket update",
    partial: true,
  },
  {
    name: "a successful timer claim replays a missed move from the confirming snapshot without a socket update",
    success: true,
  },
  {
    name: "a successful timer claim waits for the missing final move before showing victory",
    partial: true,
    success: true,
  },
]) {
  test(name, { skip: benchmark, timeout: 30_000 }, async () => {
    const { hostMatch, guestMatch, ended } = claimedTurn();
    await fixture(
      async ({ page, coreSocketsReady, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        const claim = page.getByRole("button", {
          name: "Claim Victory",
          exact: true,
        });
        const again = page.getByRole("button", {
          name: "Play Again",
          exact: true,
        });
        const victory = page.locator('image[href$="/victory.webp"]');
        await claim.click();
        const repair = await holdMatchRepair(page);
        const url = "**/matches/timer/claim";
        /** @type {PromiseWithResolvers<import("playwright").Route>} */
        const submitted = Promise.withResolvers();
        let attempts = 0;
        await page.route(url, (route) => {
          attempts++;
          submitted.resolve(route);
        });
        await page.getByText("Claim Victory", { exact: true }).click();
        const post = await withinDeadline(submitted.promise, 4000);
        assert.equal(post.request().method(), "POST");
        if (!success) {
          await post.abort();
          await withinDeadline(repair.requested, 4000);
          assert.equal(await claim.isDisabled(), true);
        }
        if (partial) {
          const partialRead = page.waitForRequest(
            `**/invites/${inviteId}/matches/${inviteId}/snapshot`,
            { timeout: 4000 },
          );
          publishMatch({ revision: 2, hostMatch: ended, guestMatch: null });
          await partialRead;
        }
        if (success) {
          const [response] = await Promise.all([
            page.waitForResponse(url),
            post.fulfill({ json: { ok: true } }),
          ]);
          await response.finished();
          await withinDeadline(repair.requested, 4000);
          await page
            .getByRole("button", { name: "Resign", exact: true })
            .waitFor({ state: "hidden", timeout: 4000 });
        }
        assert.equal(await again.count(), 0);
        assert.equal(await victory.count(), 0);
        await repair.respond({
          revision: partial ? 3 : 2,
          hostMatch: ended,
          guestMatch,
        });
        await again.waitFor({ timeout: 4000 });
        await victory.waitFor({ state: "attached", timeout: 4000 });
        await page
          .locator('#itemsLayer [data-asset-type="drainerB"][x="600"][y="100"]')
          .waitFor({ timeout: 4000 });
        assert.equal(await claim.count(), 0);
        assert.equal(attempts, 1);
        await page
          .getByRole("button", { name: "Move History", exact: true })
          .click();
        await page.getByText("6.", { exact: true }).waitFor({ timeout: 4000 });
      },
      {
        healthyCoreSockets: true,
        holdMatchSnapshots: true,
        initialMatch: { hostMatch },
      },
    );
  });
}
