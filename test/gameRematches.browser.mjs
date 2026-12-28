import {
  canonicalScoreMatchPair,
  manaTurn,
} from "./fixtures/completedMatchPair.mjs";
import assert from "node:assert/strict";
import { browserTest as test } from "./support/browserTest.ts";
import { Game } from "mons-rules";
import { GAME_SESSION_OPERATION_ID_PATTERN } from "@mons/shared/game-sessions";
import { rematchEndDeliveryStorageKey } from "../src/connection/rematchEndDelivery.ts";
import {
  deferred,
  guestId,
  hostId,
  inviteId,
  jsonRecord,
  match,
  present,
  record,
  stringValue,
  withinDeadline,
} from "./support/gameData.ts";
import { benchmark, fixture } from "./support/gameFixture.ts";
import {
  assertBoardAcceptsInput,
  canWagerInCurrentGame,
  installGameStateProbe,
  navigateWithinApp,
  openHistoryAt,
  rateLimitedBootstrap,
  waitForSilentRetry,
} from "./support/gameActions.ts";
import {
  agreedWager,
  assertCanProposeRematch,
  historicalPair,
  holdMatchRepair,
  rematchWithArchive,
  timerMatch,
  whiteOpening,
} from "./support/matchScenarios.ts";

test(
  "an existing rematch proposal settles while the opponent response remains pending",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page }) => {
        await page
          .getByRole("button", { name: "End Match", exact: true })
          .waitFor({ state: "visible" });
        await page.waitForFunction(
          () =>
            performance.getEntriesByName("main-game:initial-view-ready")
              .length > 0,
        );
        assert.equal(
          await page.evaluate(
            () =>
              performance.getEntriesByName("main-game:interaction-ready")
                .length,
          ),
          0,
        );
        await page
          .locator('.board-rect[x="500"][y="1000"]')
          .dispatchEvent("click");
        assert.equal(await page.locator("#highlightsLayer > *").count(), 0);
      },
      { pendingRematch: true },
    );
  },
);

test(
  "leaving a pending rematch clears online and waiting modes",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({ page }) => {
        const readMode = () =>
          page.evaluate(async () => {
            const { getGameControlsSnapshot } =
              await import("/src/game/gameControlsStore.ts");
            const { isOnlineGame, isWaitingForRematchResponse } =
              getGameControlsSnapshot().context;
            return { isOnlineGame, isWaitingForRematchResponse };
          });
        await page
          .getByRole("button", { name: "End Match", exact: true })
          .waitFor();
        assert.deepEqual(await readMode(), {
          isOnlineGame: true,
          isWaitingForRematchResponse: true,
        });
        await navigateWithinApp(page, "/");
        assert.deepEqual(await readMode(), {
          isOnlineGame: false,
          isWaitingForRematchResponse: false,
        });
      },
      { pendingRematch: true },
    );
  },
);

for (const moves of [[], ["l10,5;l9,5"]]) {
  test(
    moves.length
      ? "a pending rematch only offers Move History while viewing an archived game"
      : "a pending rematch can open an archived resignation before the first move in a new tab",
    { skip: benchmark, timeout: 30_000 },
    async () => {
      const opening = whiteOpening(moves);
      await fixture(
        async ({ page, context }) => {
          const rounds = page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button");
          const history = page.getByRole("button", {
            name: "Move History",
            exact: true,
          });
          const selected = page.locator('[aria-current="step"]');
          await page
            .getByRole("button", { name: "End Match", exact: true })
            .waitFor();
          await rounds.first().filter({ hasText: "00" }).waitFor();
          assert.equal(await history.count(), 0);

          await rounds.first().click();
          await history.click();
          await selected.filter({ hasText: `${moves.length}.` }).dblclick();
          const [snapshot] = await Promise.all([
            context.waitForEvent("page", { timeout: 4_000 }),
            page.getByText("Open in new tab", { exact: true }).click(),
          ]);
          assert.equal(
            new URL(snapshot.url()).pathname,
            `/snapshot/${encodeURIComponent(opening.fen)}`,
          );
          await snapshot.close();
          await selected.waitFor();

          await rounds.nth(1).press("Enter");
          await history.waitFor({ state: "hidden" });
          await selected.waitFor({ state: "hidden" });

          await rounds.first().press("Enter");
          await history.waitFor();
          assert.equal(await selected.count(), 0);
        },
        {
          pendingRematch: true,
          healthyCoreSockets: true,
          holdExtras: false,
          initialMatch: { hostMatch: record("black") },
          historicalPairs: [
            {
              ...historicalPair,
              hostMatch: { ...opening, status: "surrendered" },
            },
          ],
        },
      );
    },
  );
}

test(
  "Play Again works after reconnecting during timer claim recovery and again after a scoring win",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    const initialMatch = canonicalScoreMatchPair({
      completed: false,
      hostColor: "white",
    });
    initialMatch.hostMatch.timer = {
      state: "running",
      turnNumber: present(Game.fromFen(initialMatch.guestMatch.fen)).turnNumber,
      deadlineAtMs: Date.now() - 5000,
    };
    const final = { ...canonicalScoreMatchPair(), revision: 2 };
    final.hostMatch.timer = initialMatch.hostMatch.timer;
    await fixture(
      async ({ page, coreSocketsReady, reconnectHost, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        await page.route("**/matches/timer/claim", (route) =>
          route.fulfill({
            status: 409,
            json: {
              ok: false,
              error: "failed-precondition",
              message: "The opponent has already scored.",
            },
          }),
        );
        await page
          .getByRole("button", { name: "Claim Victory", exact: true })
          .click();
        const recovery = await holdMatchRepair(page);
        await page.getByText("Claim Victory", { exact: true }).click();
        await withinDeadline(recovery.requested, 4000);
        await reconnectHost();
        const replacement = await holdMatchRepair(page);
        await recovery.respond(final);
        await withinDeadline(replacement.requested, 4000);
        await replacement.respond(final);
        const again = page.getByRole("button", {
          name: "Play Again",
          exact: true,
        });
        await again.waitFor({ timeout: 4000 });
        publishMatch(final);
        await reconnectHost();
        await assertCanProposeRematch(page);
      },
      { healthyCoreSockets: true, initialMatch },
    );
  },
);

test(
  "a rematch already won by scoring in another tab remains over and ineligible for wagers",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady, publishNextRematch }) => {
        await withinDeadline(coreSocketsReady);
        await installGameStateProbe(page);
        await page
          .getByRole("button", { name: "Play Again", exact: true })
          .waitFor();
        assert.equal(
          await page.evaluate(() => window.gameStateProbe().context.isGameOver),
          true,
        );
        await publishNextRematch(
          canonicalScoreMatchPair({ hostColor: "black" }),
        );
        const state = await page.evaluate(() => window.gameStateProbe());
        assert.equal(state.activeMatchId, inviteId + "1");
        assert.equal(state.playerInfo.player.endOfGameMarker, "victory");
        assert.equal(state.context.isGameOver, true);
        assert.equal(await canWagerInCurrentGame(page), false);
      },
      {
        healthyCoreSockets: true,
        initialMatch: {
          hostMatch: { ...record("white"), status: "surrendered" },
        },
      },
    );
  },
);

for (const turn of ["opening", "after a move", "expired opponent timer"]) {
  test(
    `live controls match direct loading after reconnect and archive return (${turn})`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      const claim = turn === "expired opponent timer";
      const hostMatch = claim
        ? timerMatch(Date.now() - 5000).hostMatch
        : whiteOpening(turn === "opening" ? [] : ["l10,5;l9,5"]);
      await fixture(
        async ({ page, coreSocketsReady, reconnectHost }) => {
          await withinDeadline(coreSocketsReady);
          const rounds = page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button");
          const readControls = () =>
            page
              .getByRole("button", {
                name: /^(Bot|Undo|Timer|Claim Victory|Resign|Play Again|End Match|Move History|Voice Reaction)$/,
              })
              .filter({ visible: true })
              .evaluateAll((buttons) =>
                Object.fromEntries(
                  buttons.map((button) => [
                    button.getAttribute("aria-label") ??
                      button.textContent?.trim(),
                    !button.matches(":disabled"),
                  ]),
                ),
              );
          const archived = { "Move History": true, "Voice Reaction": true };
          const live = {
            ...archived,
            Resign: true,
            ...(claim
              ? { "Claim Victory": true }
              : { Undo: turn !== "opening", Bot: true }),
          };
          const assertLiveControls = async () => {
            await page
              .getByRole("button", {
                name: claim ? "Claim Victory" : "Undo",
                exact: true,
              })
              .waitFor({ timeout: 4000 });
            assert.deepEqual(await readControls(), live);
          };
          await assertLiveControls();
          await reconnectHost();
          await assertLiveControls();
          await rounds.first().click();
          await page
            .getByRole("button", { name: "Resign" })
            .waitFor({ state: "hidden" });
          assert.deepEqual(await readControls(), archived);
          await reconnectHost();
          assert.deepEqual(await readControls(), archived);
          await rounds.nth(1).click();
          await assertLiveControls();
        },
        {
          ...rematchWithArchive,
          initialMatch: { matchId: inviteId + "1", hostMatch },
        },
      );
    },
  );
}

for (const loseReceipt of [false, true]) {
  test(
    loseReceipt
      ? "Play Again retries a lost receipt after socket confirmation when bootstrap is unavailable"
      : "Play Again can start the approved board when bootstrap is unavailable",
    { skip: benchmark, timeout: 60_000 },
    async () => {
      await fixture(
        async ({
          page,
          coreSocketsReady,
          publishNextRematch,
          approvePendingRematch,
          publishMetadata,
          publishMatch,
        }) => {
          await withinDeadline(coreSocketsReady);
          const connected = deferred();
          const hostMatch = record("white");
          /** @type {Record<string, unknown>[]} */
          const proposals = [];
          let bootstrapReads = 0;
          await page.route(`**/invites/${inviteId}/bootstrap**`, (route) => {
            if (route.request().method() !== "GET") return route.fallback();
            bootstrapReads++;
            return route.fulfill({
              status: 503,
              headers: { "Access-Control-Allow-Origin": "*" },
              json: { ok: false, error: "unavailable" },
            });
          });
          await page.route("**/rematches/propose", async (route) => {
            if (route.request().method() !== "POST") return route.fallback();
            proposals.push(jsonRecord(route.request().postDataJSON()));
            if (proposals.length === 1) {
              publishNextRematch({ hostMatch, guestMatch: null }).then(
                connected.resolve,
                connected.reject,
              );
              if (loseReceipt) {
                await page
                  .getByRole("group", { name: "Rematch series" })
                  .waitFor({ timeout: 5_000 })
                  .catch(connected.reject);
                return route.abort("connectionreset");
              }
            }
            return route.fulfill({
              headers: { "Access-Control-Allow-Origin": "*" },
              json: {
                ok: true,
                inviteId,
                actorUid: hostId,
                matchId: inviteId + "1",
                rematches: { state: "open", indices: [1] },
                match: hostMatch,
              },
            });
          });
          await page
            .getByRole("button", { name: "Play Again", exact: true })
            .click();
          await withinDeadline(connected.promise);
          const first = present(proposals[0]);
          assert.equal(first.matchId, inviteId + "1");
          assert.match(
            stringValue(first.operationId),
            GAME_SESSION_OPERATION_ID_PATTERN,
          );
          assert.deepEqual(proposals, loseReceipt ? [first, first] : [first]);
          approvePendingRematch();
          publishMetadata({});
          publishMatch({});
          await assertBoardAcceptsInput(page);
          assert.equal(bootstrapReads, 0);
        },
        {
          healthyCoreSockets: true,
          holdExtras: false,
          initialMetadata: { hostColor: "black" },
          initialMatch: canonicalScoreMatchPair({ hostColor: "black" }),
        },
      );
    },
  );
}

test(
  "ending a series during Play Again restores the completed board before the proposal returns",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady, publishMetadata, extrasGate }) => {
        await withinDeadline(coreSocketsReady);
        const proposal = page.waitForRequest(
          (request) =>
            request.method() === "POST" &&
            request.url().endsWith("/rematches/propose"),
        );
        await page
          .getByRole("button", { name: "Play Again", exact: true })
          .click();
        await proposal;
        publishMetadata({
          revision: 2,
          guestRematches: { state: "ended", indices: [] },
        });
        await page
          .getByRole("button", { name: "Finished", exact: true })
          .waitFor();
        await page.getByText("5", { exact: true }).waitFor();
        assert.ok((await page.locator("#itemsLayer .item").count()) > 0);
        extrasGate.resolve();
      },
      {
        healthyCoreSockets: true,
        initialMatch: canonicalScoreMatchPair(),
      },
    );
  },
);

/**
 * @param {import("playwright").Locator} end
 * @param {number} expectedStatus
 * @param {Promise<import("playwright").Request>} [bootstrapRead]
 */
async function submitPendingRematchEnd(end, expectedStatus, bootstrapRead) {
  const page = end.page();
  const posted = page.waitForResponse(
    (response) =>
      response.url().endsWith("/rematches/end") &&
      response.request().method() === "POST",
  );
  const [response] = await Promise.all([
    bootstrapRead
      ? Promise.race([posted, bootstrapRead.then(() => null)])
      : posted,
    end.click(),
  ]);
  assert.ok(response, "Bootstrap requested before End Match was confirmed");
  assert.equal(response.status(), expectedStatus);
  const body = jsonRecord(response.request().postDataJSON());
  assert.match(
    stringValue(body.operationId),
    GAME_SESSION_OPERATION_ID_PATTERN,
  );
  assert.deepEqual(body, {
    inviteId,
    operationId: body.operationId,
    pendingMatchId: inviteId + "1",
  });
}

for (const beforeCheck of [true, false]) {
  test(
    `End Match returns from an archive to a playable rematch approved before ${beforeCheck ? "the metadata check" : "the conditional POST"}`,
    { skip: benchmark, timeout: 60_000 },
    async () => {
      await fixture(
        async ({ page, requests, coreSocketsReady, approvePendingRematch }) => {
          await withinDeadline(coreSocketsReady);
          const end = page.getByRole("button", { name: /^End Match$/ });
          await end.waitFor();
          await page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button")
            .first()
            .click();
          await page
            .locator('#itemsLayer [data-asset-type="drainer"]')
            .first()
            .waitFor();
          let bootstrapReads = 0;
          await page.route(`**/invites/${inviteId}/bootstrap**`, (route) => {
            if (route.request().method() !== "GET") return route.fallback();
            bootstrapReads++;
            return route.fulfill({
              status: 503,
              headers: { "Access-Control-Allow-Origin": "*" },
              json: {
                ok: false,
                error: "unavailable",
                message: "Bootstrap unavailable",
              },
            });
          });
          const check = page.waitForResponse(
            (response) =>
              response.url().endsWith(`/invites/${inviteId}/metadata`) &&
              response.request().method() === "GET",
          );
          if (beforeCheck) {
            approvePendingRematch();
            await end.click();
          } else {
            await page.route("**/rematches/end", (route) => {
              if (route.request().method() === "POST") approvePendingRematch();
              return route.fallback();
            });
            await submitPendingRematchEnd(end, 409);
          }
          const { snapshot } = jsonRecord(await (await check).json());
          assert.deepEqual(jsonRecord(snapshot).guestRematches, {
            state: "open",
            indices: beforeCheck ? [1] : [],
          });
          await page.waitForFunction(
            (key) => sessionStorage.getItem(key) === null,
            rematchEndDeliveryStorageKey({ loginUid: hostId, inviteId }),
          );
          assert.equal(
            bootstrapReads,
            0,
            "Unexpected bootstrap during End Match",
          );
          await page
            .getByRole("button", { name: "Resign", exact: true })
            .waitFor();
          await assertBoardAcceptsInput(page);
          assert.equal(
            await page
              .getByRole("button", { name: /^(End Match|Finished)$/ })
              .count(),
            0,
          );
          assert.equal(bootstrapReads, 0);
          assert.equal(
            requests.filter(({ path }) => path === "/rematches/end").length,
            beforeCheck ? 0 : 1,
          );
        },
        {
          ...rematchWithArchive,
          sessionMode: "restored",
          pendingRematch: true,
          initialMetadata: { hostColor: "black" },
        },
      );
    },
  );
}

for (const local of [true, false]) {
  test(
    `ending a pending rematch ${local ? "locally" : "remotely"} restores the approved game without an archive`,
    { skip: benchmark, timeout: 60_000 },
    async () => {
      await fixture(
        async ({
          page,
          coreSocketsReady,
          sessionBootstrapGate,
          bootstrapGate,
          approvedSocketReady,
          publishMatch,
          publishMetadata,
        }) => {
          sessionBootstrapGate.resolve();
          await withinDeadline(coreSocketsReady);
          if (!process.env.MONS_LOADING_BUILD)
            await installGameStateProbe(page);
          const end = page.getByRole("button", {
            name: "End Match",
            exact: true,
          });
          await end.waitFor();
          const bootstrapRead = page.waitForRequest(
            (request) =>
              request.method() === "GET" &&
              new URL(request.url()).pathname ===
                `/invites/${inviteId}/bootstrap`,
          );
          if (local) {
            await submitPendingRematchEnd(end, 200, bootstrapRead);
          } else {
            publishMetadata({
              revision: 2,
              guestRematches: { state: "ended", indices: [] },
            });
          }
          const url = new URL((await bootstrapRead).url());
          assert.equal(url.searchParams.get("selection"), "approved");
          publishMatch({ revision: 2, guestMatch: record("white") });
          const finished = page.getByRole("button", {
            name: "Finished",
            exact: true,
          });
          await finished.waitFor();
          if (!process.env.MONS_LOADING_BUILD)
            assert.equal(await canWagerInCurrentGame(page), false);
          bootstrapGate.resolve();
          await withinDeadline(approvedSocketReady);
          const history = page.getByRole("button", {
            name: "Move History",
            exact: true,
          });
          await history.waitFor();
          await page.getByText("5", { exact: true }).waitFor();
          await finished.waitFor();
          assert.equal(
            await page
              .getByRole("button", {
                name: /^(Resign|Play Again|Undo|End Match)$/,
              })
              .count(),
            0,
          );
          if (!process.env.MONS_LOADING_BUILD) {
            const state = await page.evaluate(() => window.gameStateProbe());
            assert.equal(state.activeMatchId, inviteId);
            assert.equal(state.context.boardViewMode, "activeLive");
            assert.equal(state.context.isGameOver, true);
            assert.equal(state.context.isSeriesEnded, true);
            assert.equal(state.playerInfo.opponent.endOfGameMarker, "victory");
            assert.equal(await canWagerInCurrentGame(page), false);
          }
          await history.click();
          await page
            .locator('[aria-current="step"]')
            .filter({ hasText: /^[1-9]\d*\./ })
            .waitFor();
        },
        {
          pendingRematch: true,
          healthyCoreSockets: true,
          holdSessionBootstrap: true,
          holdBootstrap: true,
          holdExtras: local,
          initialMatch: { hostMatch: record("black") },
          approvedMatch: { ...match, ...canonicalScoreMatchPair() },
        },
      );
    },
  );
}

for (const retry of [false, true]) {
  test(
    `End Match for a pending rematch preserves the archive selected by keyboard with move history open${retry ? " after an automatic retry" : ""}`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      const opening = whiteOpening(["l10,5;l9,5", "l9,5;l10,5"]);
      await fixture(
        async ({ page, coreSocketsReady, publishNextRematch }) => {
          await withinDeadline(coreSocketsReady);
          await installGameStateProbe(page);
          const history = await openHistoryAt(page, 0);
          await page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button")
            .first()
            .press("Enter");
          await page
            .locator('[aria-current="step"]')
            .filter({ hasText: "2." })
            .waitFor();
          const archive = await page.evaluate(() => window.gameStateProbe());
          assert.equal(archive.context.boardViewMode, "historicalView");
          assert.equal(archive.selectedMatchId, inviteId);
          assert.equal(archive.playerInfo.player.endOfGameMarker, "resign");
          await history.click();
          await publishNextRematch({ guestMatch: null });
          assert.equal(
            await page.evaluate(() => window.gameStateProbe().activeMatchId),
            inviteId + "2",
          );
          let approvedReads = 0;
          await page.route(
            `**/invites/${inviteId}/bootstrap?selection=approved`,
            (route) => {
              if (route.request().method() !== "GET") return route.fallback();
              approvedReads++;
              if (!retry || approvedReads > 1) return route.fallback();
              return route.fulfill(rateLimitedBootstrap(10));
            },
          );
          const limited = retry ? waitForSilentRetry(page) : null;
          await page
            .getByRole("button", { name: "End Match", exact: true })
            .click();
          if (limited) {
            await limited;
            await page.clock.fastForward(10_000);
          }
          await page.waitForFunction(
            (approvedId) =>
              window.gameStateProbe().activeMatchId === approvedId,
            inviteId + "1",
          );
          assert.equal(
            await page.getByText(/Couldn't load this game/).count(),
            0,
          );
          await page
            .getByRole("button", { name: "Finished", exact: true })
            .waitFor();
          await history.waitFor();
          const state = await page.evaluate(() => window.gameStateProbe());
          assert.equal(approvedReads, retry ? 2 : 1);
          assert.equal(state.context.isSeriesEnded, true);
          assert.equal(state.context.boardViewMode, "historicalView");
          assert.equal(state.selectedMatchId, inviteId);
          assert.equal(state.playerInfo.player.endOfGameMarker, "resign");
          assert.equal(await canWagerInCurrentGame(page), false);
        },
        {
          ...rematchWithArchive,
          beforeNavigate: async (page) => {
            if (retry) await page.clock.install();
          },
          initialMatch: {
            ...rematchWithArchive.initialMatch,
            hostMatch: { ...opening, status: "surrendered" },
          },
          historicalPairs: [
            {
              ...historicalPair,
              hostMatch: { ...record("black"), status: "surrendered" },
              guestMatch: opening,
            },
          ],
        },
      );
    },
  );
}

for (const pendingIndex of [2, 3]) {
  test(
    `ending pending rematch ${pendingIndex} keeps each player's scores in place`,
    { skip: benchmark, timeout: 60_000 },
    async () => {
      const approved = pendingIndex === 2 ? [1] : [1, 2];
      const scores = ["53", "35", "53"].slice(0, pendingIndex);
      const completed = [0, ...approved].map((index) => ({
        ...historicalPair,
        matchId: index ? inviteId + index : inviteId,
        ...canonicalScoreMatchPair({
          hostColor: index % 2 ? "black" : "white",
        }),
      }));
      await fixture(
        async ({ page, coreSocketsReady }) => {
          await withinDeadline(coreSocketsReady);
          const games = page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button");
          await games
            .filter({ hasText: "5" })
            .nth(pendingIndex - 1)
            .waitFor();
          assert.deepEqual(await games.allTextContents(), [...scores, ""]);
          await page
            .getByRole("button", { name: "End Match", exact: true })
            .click();
          await page
            .getByRole("button", { name: "Finished", exact: true })
            .waitFor();
          await page
            .getByRole("button", { name: "Move History", exact: true })
            .waitFor();
          assert.deepEqual(await games.allTextContents(), scores);
        },
        {
          pendingRematch: true,
          healthyCoreSockets: true,
          holdExtras: false,
          initialMetadata: {
            hostRematches: {
              state: "open",
              indices: [...approved, pendingIndex],
            },
            guestRematches: { state: "open", indices: approved },
          },
          initialMatch: {
            matchId: inviteId + pendingIndex,
            hostMatch: record(pendingIndex % 2 ? "black" : "white"),
          },
          approvedMatch: { ...match, ...present(completed.at(-1)) },
          historicalPairs: completed,
        },
      );
    },
  );
}

test(
  "accepting another rematch while viewing an archive clears completed-game actions on return",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady, publishMatch, publishNextRematch }) => {
        await withinDeadline(coreSocketsReady);
        await installGameStateProbe(page);
        const series = page
          .getByRole("group", { name: "Rematch series" })
          .getByRole("button");
        const completedActions = page.getByRole("button", {
          name: /^(Play Again|End Match)$/,
        });
        publishMatch({
          revision: 2,
          hostMatch: { ...record("white"), status: "surrendered" },
        });
        await completedActions.nth(1).waitFor();
        await series.first().click();
        await page.waitForFunction(
          () =>
            window.gameStateProbe().context.boardViewMode === "historicalView",
        );
        const loading = deferred();
        const release = deferred();
        await page.route(
          `**/invites/${inviteId}/bootstrap**`,
          async (route) => {
            if (route.request().method() === "GET") {
              loading.resolve();
              await release.promise;
            }
            await route.fallback();
          },
        );
        const connected = publishNextRematch();
        try {
          await withinDeadline(loading.promise);
          assert.equal(
            await page.evaluate(() => window.gameStateProbe().activeMatchId),
            inviteId + "1",
          );
          assert.equal(await completedActions.count(), 0);
          assert.deepEqual(
            await page.evaluate(async () => {
              const game = await import("/src/game/gameController.ts");
              return [
                game.didClickEndMatchButton(),
                game.didClickPrimaryActionButton("rematch"),
              ];
            }),
            [false, false],
          );
        } finally {
          release.resolve();
          await connected;
        }
        const archive = await page.evaluate(() => window.gameStateProbe());
        assert.equal(archive.activeMatchId, inviteId + "2");
        assert.equal(archive.selectedMatchId, inviteId);
        assert.equal(await completedActions.count(), 0);
        await series.nth(2).click();
        await page
          .getByRole("button", { name: "Resign", exact: true })
          .waitFor();
        const live = await page.evaluate(() => window.gameStateProbe());
        assert.equal(live.selectedMatchId, inviteId + "2");
        assert.equal(live.context.isGameOver, false);
        assert.equal(await completedActions.count(), 0);
      },
      rematchWithArchive,
    );
  },
);

for (const partial of [false, true]) {
  test(
    `an archive keeps its payout while reconnect repairs a ${partial ? "partial" : "stale"} live round`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      const matchId = inviteId + "1";
      const { guestMatch: white, hostMatch: black } = manaTurn(4);
      const hostMatch = { ...white, version: 2 };
      const guestMatch = { ...black, version: 2 };
      await fixture(
        async ({ page, coreSocketsReady, reconnectHost }) => {
          await withinDeadline(coreSocketsReady);
          await installGameStateProbe(page);
          const rounds = page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button");
          const winner = page.locator('[data-wager-pile="winner"] img');
          await rounds.first().click();
          await winner.first().waitFor({ timeout: 4000 });
          const repair = await holdMatchRepair(page, matchId);
          const revision = partial ? 3 : 1;
          await reconnectHost({
            revision,
            guestMatch: partial ? null : record("black"),
          });
          await withinDeadline(repair.requested, 4000);
          const archive = await page.evaluate(() => window.gameStateProbe());
          assert.equal(archive.selectedMatchId, inviteId);
          assert.equal(archive.wager?.state, "settled");
          assert.equal(await winner.count(), 6);
          await repair.respond({
            revision: revision + 1,
            hostMatch,
            guestMatch,
          });
          await rounds.nth(1).click();
          await page.waitForFunction(
            (id) =>
              window.gameStateProbe().selectedMatchId === id &&
              window.gameStateProbe().wager?.state === "agreed",
            matchId,
          );
          await winner.first().waitFor({ state: "detached", timeout: 4000 });
        },
        {
          ...rematchWithArchive,
          initialMatch: { matchId, hostMatch, guestMatch, revision: 2 },
          initialWagers: {
            [matchId]: agreedWager,
            [inviteId]: {
              ...agreedWager,
              state: "settled",
              resolved: {
                winnerId: hostId,
                loserId: guestId,
                material: "dust",
                count: 3,
                total: 6,
                resolvedAt: 2,
              },
            },
          },
        },
      );
    },
  );
}

test(
  "real game owners preserve historical wagers while live timers update and clean up on navigation",
  {
    smoke: true,
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    const liveMatchId = `${inviteId}1`;
    /** @param {number} count @returns {import("@mons/shared/invite-wagers").PublicMatchWagerState} */
    const proposals = (count) => ({
      schemaVersion: 1,
      state: "proposed",
      proposals: { [hostId]: { material: "dust", count, createdAt: 1 } },
      proposedBy: { [hostId]: true },
      agreed: null,
      resolved: null,
      blocked: null,
    });
    await fixture(
      async ({ page, coreSocketsReady, publishMatch, publishWagers }) => {
        await withinDeadline(coreSocketsReady);
        await installGameStateProbe(page);
        await page.waitForFunction(
          (hostId) =>
            window.gameStateProbe().wager?.proposals?.[hostId]?.count === 3,
          hostId,
        );
        const series = page.getByRole("group", { name: "Rematch series" });
        await series.getByRole("button").nth(0).click();
        await page.waitForFunction(
          (inviteId) =>
            window.gameStateProbe().context.boardViewMode ===
              "historicalView" &&
            window.gameStateProbe().selectedMatchId === inviteId,
          inviteId,
        );
        assert.equal(
          await page.evaluate((hostId) => {
            const proposal = window.gameStateProbe().wager?.proposals?.[hostId];
            if (!proposal) throw new Error("loading-probe-wager-missing");
            return proposal.count;
          }, hostId),
          7,
        );
        /** @type {import("@mons/shared/timers").MatchTimer} */
        const timer = {
          state: "running",
          turnNumber: new Game({ variant: "Classic" }).turnNumber,
          deadlineAtMs: Date.now() + 60_000,
        };
        publishMatch({
          revision: 2,
          guestMatch: { ...record("black"), timer },
        });
        await publishWagers({
          revision: 2,
          wagers: {
            [inviteId]: proposals(9),
            [liveMatchId]: proposals(4),
          },
        });
        await page.waitForFunction(
          (hostId) =>
            window.gameStateProbe().wager?.proposals?.[hostId]?.count === 9,
          hostId,
        );
        const historical = await page.evaluate(() => window.gameStateProbe());
        assert.equal(historical.activeMatchId, liveMatchId);
        assert.equal(historical.context.boardViewMode, "historicalView");
        assert.equal(historical.timer.mode, "hidden");
        assert.equal(historical.playerInfo.player.timerVisible, false);
        assert.equal(historical.playerInfo.opponent.timerVisible, false);

        await series.getByRole("button").nth(1).click();
        await page.waitForFunction(
          ({ liveMatchId, hostId }) => {
            const state = window.gameStateProbe();
            return (
              state.context.boardViewMode === "activeLive" &&
              state.selectedMatchId === liveMatchId &&
              state.wager?.proposals?.[hostId]?.count === 4
            );
          },
          { liveMatchId, hostId },
        );
        const restored = await page.evaluate(() => window.gameStateProbe());
        assert.equal(
          restored.playerInfo.player.timerVisible,
          true,
          JSON.stringify(restored),
        );
        assert.equal(restored.timer.mode, "hidden");
        assert.match(restored.playerInfo.player.timerText, /^\d+s$/);
        assert.ok(parseInt(restored.playerInfo.player.timerText, 10) <= 60);

        await navigateWithinApp(page, "/");
        await page.waitForFunction(() => {
          const state = window.gameStateProbe();
          return (
            state.activeMatchId === null &&
            state.counters.connectionObservers === 0 &&
            state.counters.gameTimeouts === 0
          );
        });
        const disposed = await page.evaluate(() => window.gameStateProbe());
        assert.equal(disposed.wager, null);
        assert.equal(disposed.timer.mode, "hidden");
        assert.equal(disposed.playerInfo.player.timerVisible, false);
        assert.equal(disposed.playerInfo.opponent.timerVisible, false);
      },
      {
        healthyCoreSockets: true,
        holdExtras: false,
        initialMetadata: {
          hostColor: "black",
          hostRematches: { state: "open", indices: [1] },
          guestRematches: { state: "open", indices: [1] },
        },
        initialMatch: {
          matchId: liveMatchId,
          hostMatch: record("white"),
          guestMatch: record("black"),
        },
        historicalPairs: [
          {
            ...historicalPair,
            hostMatch: record("black"),
            guestMatch: record("white"),
          },
        ],
        initialWagers: {
          [inviteId]: proposals(7),
          [liveMatchId]: proposals(3),
        },
      },
    );
  },
);

test(
  "a pending rematch repairs a missing player when the guest is approved",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady, publishMatch, publishMetadata }) => {
        await withinDeadline(coreSocketsReady);
        const end = page.getByRole("button", {
          name: "End Match",
          exact: true,
        });
        await end.waitFor();
        const repair = await holdMatchRepair(page, `${inviteId}1`);
        publishMatch({
          revision: 2,
          hostMatch: null,
          guestMatch: record("black"),
        });
        publishMetadata({
          revision: 2,
          guestRematches: { state: "open", indices: [1] },
        });
        await withinDeadline(repair.requested, 4000);
        await repair.respond({ revision: 3 });
        await assertBoardAcceptsInput(page);
        assert.equal(await end.count(), 0);
      },
      {
        pendingRematch: true,
        healthyCoreSockets: true,
        initialMetadata: { hostColor: "black" },
      },
    );
  },
);

test(
  "switching to an approved rematch waits for both players before exposing play controls",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady, publishNextRematch, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        const replay = page.getByRole("button", {
          name: "Play Again",
          exact: true,
        });
        const actions = page.getByRole("button", {
          name: /^(Undo|Bot|Resign)$/,
        });
        await replay.waitFor();
        await publishNextRematch({ guestMatch: null, approved: true });
        await replay.waitFor({ state: "hidden", timeout: 3000 });
        assert.equal(await actions.count(), 0);
        publishMatch({ revision: 2, guestMatch: record("black") });
        await assertBoardAcceptsInput(page);
        assert.equal(await actions.count(), 3);
      },
      {
        healthyCoreSockets: true,
        holdMatchSnapshots: true,
        initialMetadata: { hostColor: "black" },
        initialMatch: {
          hostMatch: { ...record("black"), status: "surrendered" },
          guestMatch: record("white"),
        },
      },
    );
  },
);

test(
  "rematch approval hides End Match while the guest board is still loading",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({
        page,
        coreSocketsReady,
        publishMetadata,
        publishMatch,
        requests,
      }) => {
        await withinDeadline(coreSocketsReady);
        const games = page
          .getByRole("group", { name: "Rematch series" })
          .getByRole("button");
        const end = page.getByRole("button", { name: /^End Match$/ });
        const assertWaitingForBoard = async () => {
          assert.equal(await end.count(), 0);
          await page
            .locator('.board-rect[x="500"][y="1000"]')
            .dispatchEvent("click");
          assert.equal(await page.locator("#highlightsLayer > *").count(), 0);
        };
        await end.waitFor();
        publishMetadata({
          revision: 2,
          guestRematches: { state: "open", indices: [1] },
        });
        await games.nth(1).filter({ hasText: "00" }).waitFor();
        await assertWaitingForBoard();
        if (!process.env.MONS_LOADING_BUILD) {
          assert.equal(
            await page.evaluate(async () => {
              const { didClickEndMatchButton } =
                await import("/src/game/gameController.ts");
              return didClickEndMatchButton();
            }),
            false,
          );
        }
        const drainer = page
          .locator('#itemsLayer [data-asset-type="drainer"]')
          .first();
        await games.first().click();
        await drainer.waitFor();
        assert.equal(await end.count(), 0);
        await games.nth(1).click();
        await drainer.waitFor({ state: "hidden" });
        await assertWaitingForBoard();
        assert.equal(
          requests.some(({ path }) => path === "/rematches/end"),
          false,
        );
        publishMatch({ revision: 2, guestMatch: record("black") });
        await assertBoardAcceptsInput(page);
      },
      {
        ...rematchWithArchive,
        pendingRematch: true,
        holdMatchSnapshots: true,
        initialMetadata: { hostColor: "black" },
      },
    );
  },
);

test(
  "an incoming rematch acceptance restores the real live view from historical selection",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady, publishMatch, publishMetadata }) => {
        await withinDeadline(coreSocketsReady);
        await installGameStateProbe(page);
        await page.waitForFunction(
          () => window.gameStateProbe().context.boardViewMode === "waitingLive",
        );
        publishMatch({ revision: 2, guestMatch: record("white") });
        await page
          .getByRole("group", { name: "Rematch series" })
          .getByRole("button")
          .nth(0)
          .click();
        await page.waitForFunction(
          () =>
            window.gameStateProbe().context.boardViewMode === "historicalView",
        );
        assert.equal(
          await page.evaluate(
            () => window.gameStateProbe().context.isWaitingForRematchResponse,
          ),
          true,
        );
        assert.equal(
          await page.evaluate(() => window.gameStateProbe().selectedMatchId),
          inviteId,
        );
        publishMetadata({
          revision: 2,
          guestRematches: { state: "open", indices: [1] },
        });
        await page.waitForFunction((liveMatchId) => {
          const state = window.gameStateProbe();
          return (
            state.context.boardViewMode === "activeLive" &&
            state.activeMatchId === liveMatchId &&
            state.selectedMatchId === liveMatchId
          );
        }, `${inviteId}1`);
        assert.equal(
          await page.evaluate(
            () => window.gameStateProbe().context.isWaitingForRematchResponse,
          ),
          false,
        );
        assert.equal(
          (await page.locator("#itemsLayer .item").count()) >= 20,
          true,
        );
      },
      {
        pendingRematch: true,
        healthyCoreSockets: true,
        holdExtras: false,
        initialMatch: { hostMatch: record("black") },
        historicalPairs: [historicalPair],
      },
    );
  },
);
