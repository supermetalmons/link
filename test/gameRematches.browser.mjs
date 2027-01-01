import { canonicalProfile } from "./fixtures/canonicalData.mjs";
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
  viewer,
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
  acknowledgeTimerClaim,
  agreedWager,
  assertCanProposeRematch,
  assertResultPending,
  claimedTurn,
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
          readScores: () => [{ matchId: inviteId, white: 0, black: 0 }],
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

for (const role of ["host", "guest", "watch"]) {
  test(
    `the ${role === "watch" ? "spectator" : role} sees both archived moves despite stale saved positions`,
    {
      smoke: role === "host",
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      const first = whiteOpening(["l10,5;l9,4"]);
      const second = whiteOpening(["l10,5;l9,4", "l9,4;l8,5"]);
      await fixture(
        async ({ page, coreSocketsReady, requests }) => {
          await withinDeadline(coreSocketsReady);
          await installGameStateProbe(page);
          const archive = page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button")
            .first();
          await archive.filter({ hasText: "00" }).waitFor();
          const histories = () =>
            requests.filter(({ path }) => path === "/matches/history");
          assert.equal(histories().length, 0);
          await archive.click();
          await page.waitForFunction(
            (id) => window.gameStateProbe().selectedMatchId === id,
            inviteId,
          );
          const result = await page.evaluate(async () => {
            const { connection } =
              await import("/src/connection/connection.ts");
            const { getFenForMoveHistoryIndex } =
              await import("/src/game/gameController.ts");
            return {
              role: connection.getActiveContextSnapshot()?.role,
              positions: [0, 1, 2].map(getFenForMoveHistoryIndex),
            };
          });
          assert.deepEqual(result, {
            role,
            positions: [record("white").fen, first.fen, second.fen],
          });
          assert.equal(histories().length, 1);
        },
        {
          ...rematchWithArchive,
          spectator: role === "watch",
          initialViewer:
            role === "guest" ? { ...viewer, role, actorUid: guestId } : viewer,
          readScores: () => [{ matchId: inviteId, white: 0, black: 0 }],
          historicalPairs: [
            {
              ...historicalPair,
              hostMatch: { ...record("black"), status: "surrendered" },
              guestMatch: { ...second, fen: first.fen },
            },
          ],
        },
      );
    },
  );
}

for (const host of [true, false]) {
  for (const ending of ["surrender", "timer victory"]) {
    test(
      `a legacy archive with duplicate colors restores the moves and the ${host ? "host" : "guest"}'s ${ending}`,
      {
        skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
        timeout: 30_000,
      },
      async () => {
        const { hostMatch, guestMatch } = host
          ? {
              hostMatch: record("black"),
              guestMatch: whiteOpening(["l10,5;l9,4", "l9,4;l8,5"]),
            }
          : manaTurn(4);
        const terminal = host ? hostMatch : guestMatch;
        const lastMove = host ? guestMatch : hostMatch;
        terminal.color = lastMove.color;
        if (ending === "surrender") terminal.status = "surrendered";
        else terminal.timer = { state: "finished" };
        await fixture(
          async ({ page, coreSocketsReady }) => {
            await withinDeadline(coreSocketsReady);
            await installGameStateProbe(page);
            await page
              .getByRole("group", { name: "Rematch series" })
              .getByRole("button")
              .first()
              .click();
            await page.waitForFunction(
              (id) => window.gameStateProbe().selectedMatchId === id,
              inviteId,
            );
            const { positions, markers } = await page.evaluate(async () => {
              const { getFenForMoveHistoryIndex, getVerboseTrackingEntities } =
                await import("/src/game/gameController.ts");
              const { player, opponent } = window.gameStateProbe().playerInfo;
              return {
                positions: getVerboseTrackingEntities().map((_, index) =>
                  getFenForMoveHistoryIndex(index),
                ),
                markers: [player.endOfGameMarker, opponent.endOfGameMarker],
              };
            });
            assert.equal(positions.length, host ? 3 : 7);
            assert.equal(positions.at(-1), lastMove.fen);
            const marker = ending === "surrender" ? "resign" : "victory";
            assert.deepEqual(
              markers,
              host ? [marker, "none"] : ["none", marker],
            );
          },
          {
            ...rematchWithArchive,
            readScores: () => [{ matchId: inviteId, white: 0, black: 0 }],
            historicalPairs: [
              {
                ...historicalPair,
                hostMatch: { ...hostMatch, fen: "" },
                guestMatch: { ...guestMatch, fen: "" },
              },
            ],
          },
        );
      },
    );
  }
}

/**
 * @param {ReturnType<typeof canonicalScoreMatchPair>} pair
 * @param {string} finalFen
 * @param {"white" | "black"} hostColor
 * @param {string[]} markers
 * @param {{summary?: boolean, expectReplay?: boolean, role?: "host" | "guest" | "watch"}} [options]
 */
async function checkArchivedResult(
  pair,
  finalFen,
  hostColor,
  markers,
  { summary = false, expectReplay = false, role = "host" } = {},
) {
  const { white, black } = present(Game.fromFen(finalFen)).scores;
  const guest = role === "guest";
  const players = guest ? [guestId, hostId] : [hostId, guestId];
  const playerIsWhite = (hostColor === "white") !== guest;
  const scores = (playerIsWhite ? [white, black] : [black, white]).map(String);
  const chipScores = scores.toReversed();
  await fixture(
    async ({ page, coreSocketsReady }) => {
      await withinDeadline(coreSocketsReady);
      await installGameStateProbe(page);
      const rounds = page
        .getByRole("group", { name: "Rematch series" })
        .getByRole("button");
      const chip = rounds.first().locator("span");
      if (summary) {
        await chip.nth(1).waitFor({ timeout: 4_000 });
        assert.deepEqual(await chip.allTextContents(), chipScores);
      }
      await rounds.first().click();
      await page.waitForFunction(
        (id) => window.gameStateProbe().selectedMatchId === id,
        inviteId,
      );
      const readBoard = () =>
        page.evaluate(async () => {
          const board = await import("/src/game/board.ts");
          const { connection } = await import("/src/connection/connection.ts");
          const { getFenForMoveHistoryIndex, getVerboseTrackingEntities } =
            await import("/src/game/gameController.ts");
          const { player, opponent } = window.gameStateProbe().playerInfo;
          const moves = getVerboseTrackingEntities().length - 1;
          return {
            role: connection.getActiveContextSnapshot()?.role,
            players: [board.getPlayerUid(), board.getOpponentUid()],
            scores: [player.scoreText, opponent.scoreText],
            markers: [player.endOfGameMarker, opponent.endOfGameMarker],
            fen: getFenForMoveHistoryIndex(moves),
            moves,
          };
        });
      const { moves, ...board } = await readBoard();
      assert.deepEqual(board, {
        role,
        players,
        scores,
        markers: guest ? markers.toReversed() : markers,
        fen: finalFen,
      });
      if (expectReplay) {
        assert.equal(
          moves,
          pair.hostMatch.flatMovesString.split("-").length +
            pair.guestMatch.flatMovesString.split("-").length,
        );
      }
      assert.deepEqual(await chip.allTextContents(), chipScores);
      await rounds.last().click();
      await page.waitForFunction(
        (id) => window.gameStateProbe().selectedMatchId === id,
        inviteId + "1",
      );
      const live = await readBoard();
      assert.equal(live.role, role);
      assert.deepEqual(live.players, players);
      assert.deepEqual(live.scores, ["0", "0"]);
      assert.deepEqual(live.markers, ["none", "none"]);
      assert.deepEqual(await chip.allTextContents(), chipScores);
    },
    {
      ...rematchWithArchive,
      spectator: role === "watch",
      initialViewer:
        role === "guest" ? { ...viewer, role, actorUid: guestId } : viewer,
      readScores: () =>
        summary ? [{ matchId: inviteId, white, black, hostColor }] : [],
      historicalPairs: [{ ...historicalPair, ...pair }],
    },
  );
}

const archiveResultOptions = {
  skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
  timeout: 30_000,
};

for (const ending of ["surrender", "timer victory"]) {
  test(
    `an archive without moves keeps the host's ${ending} on the series seat`,
    archiveResultOptions,
    async () => {
      const pair = canonicalScoreMatchPair();
      pair.hostMatch.flatMovesString = pair.guestMatch.flatMovesString = "";
      const surrendered = ending === "surrender";
      if (surrendered) pair.hostMatch.status = "surrendered";
      else pair.hostMatch.timer = { state: "finished" };
      await checkArchivedResult(pair, pair.hostMatch.fen, "black", [
        surrendered ? "resign" : "victory",
        "none",
      ]);
    },
  );
}

for (const role of /** @type {const} */ (["host", "guest", "watch"])) {
  for (const summary of [true, false]) {
    test(
      `the ${role === "watch" ? "spectator" : role} sees distinct archived colors override series seats ${summary ? "with" : "without"} a summary`,
      archiveResultOptions,
      async () => {
        const pair = canonicalScoreMatchPair();
        await checkArchivedResult(
          pair,
          pair.guestMatch.fen,
          "white",
          ["none", "victory"],
          { role, summary, expectReplay: true },
        );
      },
    );
  }
}

for (const source of ["truncated moves", "stale positions"]) {
  for (const ending of ["white timer win", "black resignation"]) {
    test(
      `archive result preserves a ${ending} with ${source}`,
      archiveResultOptions,
      async () => {
        const pair = canonicalScoreMatchPair({ hostColor: "black" });
        const { hostMatch: black, guestMatch: white } = pair;
        if (source === "truncated moves")
          black.flatMovesString = black.flatMovesString
            .split("-")
            .slice(0, -3)
            .join("-");
        else black.fen = white.fen;
        const timer = ending === "white timer win";
        if (timer) white.timer = { state: "finished" };
        else black.status = "surrendered";
        await checkArchivedResult(
          pair,
          white.fen,
          "black",
          timer ? ["none", "victory"] : ["resign", "none"],
        );
      },
    );
  }
}

for (const { positions, summary } of [
  { positions: 1, summary: false },
  { positions: 2, summary: false },
  { positions: 0, summary: true },
  { positions: 0, summary: false },
]) {
  const scenario =
    positions === 0
      ? `reversed series seats ${summary ? "with" : "without"} a summary`
      : positions === 1
        ? "one stale starting position"
        : "two stale starting positions";
  test(
    `archive result recovers duplicate colors with ${scenario}`,
    archiveResultOptions,
    async () => {
      const hostColor = positions ? "black" : "white";
      const pair = canonicalScoreMatchPair({ hostColor });
      const { hostMatch, guestMatch } = pair;
      const finalFen = (hostColor === "white" ? guestMatch : hostMatch).fen;
      hostMatch.color = guestMatch.color = "white";
      hostMatch.fen = positions ? record("white").fen : "";
      guestMatch.fen = positions === 2 ? record("white").fen : "";
      await checkArchivedResult(
        pair,
        finalFen,
        hostColor,
        hostColor === "white" ? ["none", "victory"] : ["victory", "none"],
        { summary, expectReplay: true },
      );
    },
  );
}

test(
  "a truncated duplicate-color archive places the guest's winning score without a summary",
  archiveResultOptions,
  async () => {
    const pair = canonicalScoreMatchPair();
    const { hostMatch, guestMatch } = pair;
    guestMatch.color = hostMatch.color;
    guestMatch.flatMovesString = guestMatch.flatMovesString
      .split("-")
      .slice(0, -1)
      .join("-");
    await checkArchivedResult(pair, guestMatch.fen, "white", [
      "none",
      "victory",
    ]);
  },
);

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

/** @param {import("playwright").Page} page @param {string} matchId */
function waitForSelectedRound(page, matchId) {
  return page.waitForFunction(async (id) => {
    const { getRematchSeriesNavigatorItems } =
      await import("/src/game/gameController.ts");
    return getRematchSeriesNavigatorItems().some(
      (item) => item.isSelected && item.matchId === id,
    );
  }, matchId);
}

function proposalReceipt(match = record("white")) {
  return {
    headers: { "Access-Control-Allow-Origin": "*" },
    json: {
      ok: true,
      inviteId,
      actorUid: hostId,
      matchId: inviteId + "1",
      rematches: { state: "open", indices: [1] },
      match,
    },
  };
}

/** @param {import("playwright").Page} page */
function installPlayerProfiles(page) {
  return page.route("**/profiles/lookup", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const { id } = route.request().postDataJSON();
    if (id !== hostId && id !== guestId) return route.fallback();
    const profile = canonicalProfile({
      id,
      username: id === hostId ? "Alice" : "Bob",
    });
    return route.fulfill({
      headers: { "Access-Control-Allow-Origin": "*" },
      json: { ok: true, profile },
    });
  });
}

function scoreBeforeResignation(takeback = false) {
  const { hostMatch: white, guestMatch: black } = canonicalScoreMatchPair();
  const opening = white.flatMovesString.split("-").slice(0, 10);
  const reply = black.flatMovesString.split("-").slice(0, 6);
  const game = new Game();
  for (const move of [...opening.slice(0, 5), ...reply])
    assert.equal(game.playFen(move).kind, "complete");
  const hostMatch = {
    ...record("black"),
    fen: game.toFen(),
    flatMovesString: reply.join("-"),
  };
  for (const move of opening.slice(5, -1))
    assert.equal(game.playFen(move).kind, "complete");
  const guestMatch = {
    ...record("white"),
    fen: game.toFen(),
    flatMovesString: opening.slice(0, -1).join("-"),
  };
  assert.deepEqual(game.scores, { white: 0, black: 0 });
  assert.equal(game.playFen(present(opening.at(-1))).kind, "complete");
  assert.deepEqual(game.scores, { white: 2, black: 0 });
  assert.equal(game.winner, undefined);
  const scored = {
    ...guestMatch,
    fen: game.toFen(),
    flatMovesString: opening.join("-"),
  };
  const archive = {
    ...historicalPair,
    hostMatch: { ...hostMatch, status: /** @type {const} */ ("surrendered") },
    guestMatch: scored,
  };
  if (takeback) {
    const undo = game.takeback();
    assert.equal(undo.kind, "complete");
    assert.equal(game.toFen(), guestMatch.fen);
    archive.guestMatch = {
      ...scored,
      fen: game.toFen(),
      flatMovesString: `${scored.flatMovesString}-${undo.inputFen}`,
    };
  }
  return { initialMatch: { hostMatch, guestMatch }, archive, scored };
}

for (const [scenario, title] of Object.entries({
  pending:
    "Play Again corrects a missed score when pending metadata precedes the receipt",
  confirmed:
    "a confirmed score survives a failed archive read after resignation",
  provisional:
    "a provisional resignation updates when the scoring move arrives in the full archive",
  live: "a late archive corrects the previous score without replacing the live rematch",
  takeback:
    "a summary matching the live score corrects an open provisional score before history arrives",
})) {
  const pending = scenario === "pending";
  const confirmed = scenario === "confirmed";
  const live = scenario === "live";
  const takeback = scenario === "takeback";
  test(title, archiveResultOptions, async () => {
    const { initialMatch, archive, scored } = scoreBeforeResignation(takeback);
    const summary = deferred();
    await fixture(
      async ({
        page,
        coreSocketsReady,
        publishNextRematch,
        publishMatch,
        requests,
      }) => {
        await withinDeadline(coreSocketsReady);
        const surrender = {
          headers: { "Access-Control-Allow-Origin": "*" },
          json: { ok: true, inviteId, matchId: inviteId, actorUid: hostId },
        };
        const rounds = page
          .getByRole("group", { name: "Rematch series" })
          .getByRole("button");
        const previous = rounds.first();
        const corrected = previous.filter({ hasText: takeback ? "00" : "20" });
        const release = deferred();
        const connected = deferred();
        await page.route("**/matches/surrender", (route) =>
          route.request().method() === "POST"
            ? route.fulfill(surrender)
            : route.fallback(),
        );
        await page.route("**/rematches/propose", async (route) => {
          if (route.request().method() !== "POST") return route.fallback();
          if (takeback) {
            publishMatch({ revision: 3, guestMatch: archive.guestMatch });
            publishMatch({ revision: 4, hostMatch: archive.hostMatch });
          }
          publishNextRematch({
            hostMatch: record("white"),
            guestMatch: pending ? null : record("black"),
          }).then(connected.resolve, connected.reject);
          await release.promise;
          await route.fulfill(proposalReceipt());
        });
        await page.getByRole("button", { name: "Resign", exact: true }).click();
        await Promise.all([
          page.waitForResponse("**/matches/surrender"),
          page.getByText("Resign", { exact: true }).click(),
        ]);
        if (takeback) {
          publishMatch({ revision: 2, guestMatch: scored });
          await page.waitForFunction(
            async ({ id, fen }) => {
              const { matchClient } =
                await import("/src/connection/connection.ts");
              return (
                matchClient.getCachedHistoricalMatchPair(id)?.guestMatch
                  ?.fen === fen
              );
            },
            { id: inviteId, fen: scored.fen },
          );
        }
        await page
          .getByRole("button", { name: "Play Again", exact: true })
          .click();
        try {
          await rounds.nth(1).waitFor();
          if (confirmed) await corrected.waitFor({ timeout: 4000 });
          if (pending)
            await page.evaluate(() => new Promise(requestAnimationFrame));
        } finally {
          release.resolve();
        }
        await withinDeadline(connected.promise);
        if (pending) {
          await corrected.waitFor({ timeout: 4000 });
          assert.deepEqual(await rounds.allTextContents(), ["20", ""]);
          assert.ok(!requests.some(({ path }) => path === "/matches/history"));
          return;
        }
        const retry = deferred();
        const resume = deferred();
        let reads = 0;
        await page.route("**/matches/history?*", async (route) => {
          if (route.request().method() !== "GET") return route.fallback();
          if (++reads === 1) return route.abort("connectionreset");
          retry.resolve();
          await resume.promise;
          await route.fallback();
        });
        try {
          await previous.click();
          await withinDeadline(retry.promise, 4000);
          assert.equal(
            await previous.textContent(),
            confirmed || takeback ? "20" : "00",
          );
          await waitForSelectedRound(
            page,
            confirmed ? inviteId + "1" : inviteId,
          );
          if (live) {
            await rounds.last().click();
            await waitForSelectedRound(page, inviteId + "1");
          }
          if (live || takeback) {
            await page.clock.fastForward(4_000);
            await page.evaluate(() => new Promise(requestAnimationFrame));
            assert.deepEqual(await rounds.allTextContents(), [
              takeback ? "20" : "00",
              "00",
            ]);
          }
          if (takeback) {
            summary.resolve();
            await corrected.waitFor({ timeout: 2_000 });
            await waitForSelectedRound(page, inviteId);
            return;
          }
        } finally {
          summary.resolve();
          resume.resolve();
        }
        await corrected.waitFor({ timeout: 4000 });
        await waitForSelectedRound(page, live ? inviteId + "1" : inviteId);
        const result = await page.evaluate(async () => {
          const { getBoardPlayerInfoOverlayState } =
            await import("/src/game/boardUiPort.ts");
          const { getFenForMoveHistoryIndex, getVerboseTrackingEntities } =
            await import("/src/game/gameController.ts");
          const { player, opponent } = getBoardPlayerInfoOverlayState();
          return [
            player.scoreText,
            opponent.scoreText,
            player.endOfGameMarker,
            getFenForMoveHistoryIndex(getVerboseTrackingEntities().length - 1),
          ];
        });
        if (live) {
          assert.deepEqual(await rounds.allTextContents(), ["20", "00"]);
          assert.deepEqual(result, ["0", "0", "none", record("white").fen]);
          return;
        }
        assert.deepEqual(result, ["0", "2", "resign", archive.guestMatch.fen]);
        await rounds.last().click();
        await waitForSelectedRound(page, inviteId + "1");
        assert.equal(await previous.textContent(), "20");
      },
      {
        healthyCoreSockets: true,
        holdExtras: false,
        initialMetadata: { hostColor: "black" },
        initialMatch,
        historicalPairs: [archive],
        async beforeNavigate(page) {
          if (!live && !takeback) return;
          await page.clock.install();
          await installPlayerProfiles(page);
        },
        async readScores() {
          if (scenario === "provisional" || live) return [];
          if (takeback) await summary.promise;
          return [
            {
              matchId: inviteId,
              white: takeback ? 0 : 2,
              black: 0,
              hostColor: "black",
            },
          ];
        },
      },
    );
  });
}

/**
 * @param {import("playwright").Page} page
 * @param {Promise<void>} sent
 */
async function queuePlayAgainAfterWinningMove(page, sent) {
  await page.getByRole("button", { name: "Resign", exact: true }).waitFor();
  await page.locator('.board-rect[x="100"][y="900"]').click();
  await page.locator('.board-rect[x="0"][y="1000"]').click();
  await withinDeadline(sent, 4000);
  await page
    .getByRole("button", { name: "Play Again", exact: true })
    .click({ timeout: 4000 });
  return holdMatchRepair(page);
}

for (const timer of [false, true]) {
  test(
    `ending a series during Play Again restores the ${timer ? "corrected timer loss" : "confirmed win"} after repair`,
    archiveResultOptions,
    async () => {
      const playing = canonicalScoreMatchPair({
        hostColor: "black",
        completed: false,
      });
      const scored = canonicalScoreMatchPair({ hostColor: "black" });
      const sent = deferred();
      await fixture(
        async ({ page, coreSocketsReady, publishMatch, publishMetadata }) => {
          await withinDeadline(coreSocketsReady);
          const repair = await queuePlayAgainAfterWinningMove(
            page,
            sent.promise,
          );
          publishMatch({
            revision: 2,
            hostMatch: scored.hostMatch,
            guestMatch: null,
          });
          await withinDeadline(repair.requested, 4000);
          publishMetadata({
            revision: 2,
            guestRematches: { state: "ended", indices: [] },
          });
          await page.waitForFunction(
            async () => {
              const { getGameControlsSnapshot } =
                await import("/src/game/gameControlsStore.ts");
              const { context } = getGameControlsSnapshot();
              return context.isSeriesEnded && context.isAwaitingMatchResult;
            },
            undefined,
            { timeout: 4000 },
          );
          if (timer) playing.guestMatch.timer = { state: "finished" };
          await repair.respond({ revision: 3, ...(timer ? playing : scored) });
          await page.waitForFunction(
            async () => {
              const { connection } =
                await import("/src/connection/connection.ts");
              return connection["live"]?.board.progress?.final?.revision === 3;
            },
            undefined,
            { timeout: 4000 },
          );
          const { context, playerInfo } = await page.evaluate(async () => {
            const { getGameControlsSnapshot } =
              await import("/src/game/gameControlsStore.ts");
            const { getBoardPlayerInfoOverlayState } =
              await import("/src/game/boardUiPort.ts");
            return {
              context: getGameControlsSnapshot().context,
              playerInfo: getBoardPlayerInfoOverlayState(),
            };
          });
          assert.equal(context.boardViewMode, "activeLive");
          assert.equal(context.isGameOver, true);
          assert.equal(context.isSeriesEnded, true);
          assert.equal(
            (timer ? playerInfo.opponent : playerInfo.player).endOfGameMarker,
            "victory",
          );
          assert.ok((await page.locator("#itemsLayer .item").count()) > 0);
          await page
            .getByRole("button", { name: "Finished", exact: true })
            .waitFor();
        },
        {
          healthyCoreSockets: true,
          initialMetadata: { hostColor: "black" },
          initialMatch: playing,
          onMove: () => sent.resolve(),
        },
      );
    },
  );
}

test(
  "Play Again queued behind a disputed win archives the corrected surrender when history is unavailable",
  { ...archiveResultOptions, smoke: true },
  async () => {
    const playing = canonicalScoreMatchPair({
      hostColor: "black",
      completed: false,
    });
    const scored = canonicalScoreMatchPair({ hostColor: "black" });
    const sent = deferred();
    await fixture(
      async ({ page, coreSocketsReady, publishMatch, publishNextRematch }) => {
        await withinDeadline(coreSocketsReady);
        const connected = deferred();
        await page.route("**/rematches/propose", async (route) => {
          if (route.request().method() !== "POST") return route.fallback();
          publishNextRematch({
            hostMatch: record("white"),
            guestMatch: null,
          }).then(connected.resolve, connected.reject);
          await route.fulfill(proposalReceipt());
        });
        const repair = await queuePlayAgainAfterWinningMove(page, sent.promise);
        publishMatch({
          revision: 2,
          hostMatch: { ...scored.hostMatch, status: "surrendered" },
        });
        await withinDeadline(repair.requested, 4000);
        await repair.respond({
          revision: 3,
          hostMatch: { ...playing.hostMatch, status: "surrendered" },
          guestMatch: playing.guestMatch,
        });
        await withinDeadline(connected.promise, 4000);
        const previous = page
          .getByRole("group", { name: "Rematch series" })
          .getByRole("button")
          .first();
        await previous.click({ timeout: 4000 });
        await waitForSelectedRound(page, inviteId);
        const { player, opponent } = await page.evaluate(async () => {
          const { getBoardPlayerInfoOverlayState } =
            await import("/src/game/boardUiPort.ts");
          return getBoardPlayerInfoOverlayState();
        });
        assert.deepEqual(
          [player.scoreText, opponent.scoreText, player.endOfGameMarker],
          ["4", "3", "resign"],
        );
      },
      {
        healthyCoreSockets: true,
        holdExtras: false,
        async beforeNavigate(page) {
          await installPlayerProfiles(page);
        },
        initialMetadata: { hostColor: "black" },
        initialMatch: playing,
        onMove: () => sent.resolve(),
      },
    );
  },
);

test(
  "a late Play Again receipt preserves the score order of an archive opened after approval",
  archiveResultOptions,
  async () => {
    const completed = canonicalScoreMatchPair();
    await fixture(
      async ({ page, coreSocketsReady, publishNextRematch }) => {
        await withinDeadline(coreSocketsReady);
        const release = deferred();
        const connected = deferred();
        const games = page
          .getByRole("group", { name: "Rematch series" })
          .getByRole("button");
        await page.route("**/rematches/propose", async (route) => {
          if (route.request().method() !== "POST") return route.fallback();
          const hostMatch = record("white");
          publishNextRematch({ hostMatch, guestMatch: record("black") }).then(
            connected.resolve,
            connected.reject,
          );
          await release.promise;
          await route.fulfill(proposalReceipt(hostMatch));
        });
        await page
          .getByRole("button", { name: "Play Again", exact: true })
          .click();
        const waitForArchive = (requireConnection = false) =>
          page.waitForFunction(async (connected) => {
            const { getGameControlsSnapshot } =
              await import("/src/game/gameControlsStore.ts");
            const { boardViewMode, didConnect } =
              getGameControlsSnapshot().context;
            return (
              boardViewMode === "historicalView" && (!connected || didConnect)
            );
          }, requireConnection);
        try {
          await games.first().click();
          await waitForArchive();
        } finally {
          release.resolve();
        }
        await withinDeadline(connected.promise);
        await waitForArchive(true);
        await games.last().filter({ hasText: "00" }).waitFor();
        assert.deepEqual(await games.allTextContents(), ["53", "00"]);
        await games.last().click();
        await waitForSelectedRound(page, inviteId + "1");
        assert.deepEqual(await games.allTextContents(), ["53", "00"]);
      },
      {
        healthyCoreSockets: true,
        holdExtras: false,
        initialMetadata: { hostColor: "black" },
        initialMatch: completed,
        readScores: () => [
          { matchId: inviteId, white: 3, black: 5, hostColor: "white" },
        ],
        historicalPairs: [{ ...historicalPair, ...completed }],
      },
    );
  },
);

for (const scenario of ["approved", "lost receipt", "same seats"]) {
  const loseReceipt = scenario === "lost receipt";
  const sameSeats = scenario === "same seats";
  test(
    sameSeats
      ? "Play Again preserves the previous score without a summary when the host plays white twice"
      : loseReceipt
        ? "Play Again retries a lost receipt after socket confirmation when bootstrap is unavailable"
        : "Play Again can start the approved board when bootstrap is unavailable",
    {
      skip: benchmark || (sameSeats && Boolean(process.env.MONS_LOADING_BUILD)),
      timeout: 60_000,
    },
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
            return route.fulfill(proposalReceipt(hostMatch));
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
          if (sameSeats) {
            const games = page
              .getByRole("group", { name: "Rematch series" })
              .getByRole("button");
            await games.first().filter({ hasText: "5" }).waitFor();
            assert.deepEqual(await games.allTextContents(), ["53", ""]);
            await games.first().click();
            await waitForSelectedRound(page, inviteId);
            assert.deepEqual(await games.allTextContents(), ["53", ""]);
            await games.last().click();
            await waitForSelectedRound(page, inviteId + "1");
            assert.deepEqual(await games.allTextContents(), ["53", ""]);
          }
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
          initialMatch: canonicalScoreMatchPair({
            hostColor: sameSeats ? "white" : "black",
          }),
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
 * @param {{ pendingMatchId: string } | { approvedMatchId: string }} target
 * @param {number} expectedStatus
 * @param {Promise<import("playwright").Request>} [bootstrapRead]
 */
async function submitRematchEnd(end, target, expectedStatus, bootstrapRead) {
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
    ...target,
  });
  if (expectedStatus === 409)
    assert.equal(
      jsonRecord(await response.json()).message,
      "pendingMatchId" in target
        ? "rematch-no-longer-pending"
        : "rematch-target-changed",
    );
}

/** @param {import("playwright").Page} page */
async function assertRematchEndSuperseded(page) {
  await page.waitForFunction(
    (key) => sessionStorage.getItem(key) === null,
    rematchEndDeliveryStorageKey({ loginUid: hostId, inviteId }),
  );
  await page.getByRole("button", { name: /^Resign$/ }).waitFor();
  await assertBoardAcceptsInput(page);
  assert.equal(
    await page.getByRole("button", { name: /^(End Match|Finished)$/ }).count(),
    0,
  );
}

function savedSeriesClose() {
  const key = rematchEndDeliveryStorageKey({
    loginUid: hostId,
    inviteId,
  });
  const saved = {
    loginUid: hostId,
    inviteId,
    matchId: inviteId,
    actorUid: hostId,
    opponentUid: guestId,
    inviteRevision: 1,
    operationId: crypto.randomUUID(),
    cancelPending: false,
  };
  return { key, saved };
}

test(
  "a rejected win keeps the game playable after a failed End Match lookup",
  { smoke: true, skip: benchmark, timeout: 30_000 },
  async () => {
    await fixture(
      async ({ page, requests, coreSocketsReady }) => {
        await withinDeadline(coreSocketsReady);
        const resign = page.getByRole("button", {
          name: "Resign",
          exact: true,
        });
        const close = savedSeriesClose();
        await resign.waitFor();
        await page.route("**/matches/move", async (route) => {
          if (route.request().method() !== "POST") return route.fallback();
          await page.evaluate(({ key, saved }) => {
            sessionStorage.setItem(
              key,
              JSON.stringify({ version: 1, record: saved }),
            );
            const read = Storage.prototype.getItem;
            Storage.prototype.getItem = function (name) {
              if (name !== key) return read.call(this, name);
              Storage.prototype.getItem = read;
              throw new Error("storage-unavailable");
            };
          }, close);
          await route.fulfill({
            status: 409,
            json: {
              ok: false,
              error: "failed-precondition",
              message: "match-state-revision-changed",
            },
          });
        });
        const piece = page.locator('.board-rect[x="100"][y="900"]');
        await piece.click();
        const [rejected] = await Promise.all([
          page.waitForResponse("**/matches/move"),
          page.locator('.board-rect[x="0"][y="1000"]').click(),
        ]);
        assert.equal(rejected.status(), 409);
        await resign.waitFor();
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
        await page.waitForFunction(
          (key) => sessionStorage.getItem(key) === null,
          close.key,
        );
        await piece.click();
        await page
          .locator("#highlightsLayer > *")
          .first()
          .waitFor({ state: "attached" });
        assert.equal(
          requests.some(({ path }) => path === "/rematches/end"),
          false,
        );
        assert.equal(
          await page.getByRole("button", { name: "Finished" }).count(),
          0,
        );
      },
      {
        healthyCoreSockets: true,
        holdExtras: false,
        sessionMode: "restored",
        initialMetadata: { hostColor: "black" },
        initialMatch: canonicalScoreMatchPair({
          hostColor: "black",
          completed: false,
        }),
      },
    );
  },
);

test(
  "returning to a finished board sends the close saved by another page exactly once",
  { smoke: true, skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, requests, coreSocketsReady }) => {
        await withinDeadline(coreSocketsReady);
        await page.getByRole("button", { name: "End Match" }).waitFor();
        const { key, saved } = savedSeriesClose();
        const [receipt] = await Promise.all([
          page.waitForResponse(
            (res) =>
              res.url().endsWith("/rematches/end") &&
              res.request().method() === "POST",
          ),
          page.evaluate(
            ({ key, saved }) => {
              sessionStorage.setItem(
                key,
                JSON.stringify({ version: 1, record: saved }),
              );
              window.dispatchEvent(
                new PageTransitionEvent("pageshow", { persisted: true }),
              );
              window.dispatchEvent(new Event("online"));
            },
            { key, saved },
          ),
        ]);
        assert.equal(receipt.status(), 200);
        assert.deepEqual(receipt.request().postDataJSON(), {
          inviteId,
          approvedMatchId: inviteId,
          operationId: saved.operationId,
        });
        await page.getByRole("button", { name: "Finished" }).waitFor();
        await page.waitForFunction((key) => !sessionStorage.getItem(key), key);
        assert.equal(
          requests.filter(({ path }) => path === "/rematches/end").length,
          1,
        );
      },
      {
        healthyCoreSockets: true,
        holdExtras: false,
        sessionMode: "restored",
        initialMatch: canonicalScoreMatchPair(),
      },
    );
  },
);

test(
  "End Match recovers the playable rematch approved after the metadata check without a socket update",
  { smoke: true, skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, requests, coreSocketsReady, publishNextRematch }) => {
        await withinDeadline(coreSocketsReady);
        await page.route("**/rematches/end", async (route) => {
          if (route.request().method() === "POST")
            await publishNextRematch({ notify: false });
          return route.fallback();
        });
        const end = page.getByRole("button", { name: /^End Match$/ });
        await submitRematchEnd(end, { approvedMatchId: inviteId }, 409);
        await assertRematchEndSuperseded(page);
        assert.equal(
          requests.filter(({ path }) => path === "/rematches/end").length,
          1,
        );
      },
      {
        healthyCoreSockets: true,
        holdExtras: false,
        sessionMode: "restored",
        initialMetadata: { hostColor: "black" },
        initialMatch: canonicalScoreMatchPair({ hostColor: "black" }),
      },
    );
  },
);

for (const beforeCheck of [true, false]) {
  test(
    `End Match returns from an archive to a playable rematch approved before ${beforeCheck ? "the metadata check" : "the conditional POST despite a failed metadata refresh"}`,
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
          const unavailable = {
            status: 503,
            headers: { "Access-Control-Allow-Origin": "*" },
            json: { ok: false, error: "unavailable" },
          };
          await page.route(`**/invites/${inviteId}/bootstrap**`, (route) => {
            if (route.request().method() !== "GET") return route.fallback();
            bootstrapReads++;
            return route.fulfill(unavailable);
          });
          const metadata = `**/invites/${inviteId}/metadata`;
          const check = page.waitForResponse(metadata);
          if (beforeCheck) {
            approvePendingRematch();
            await end.click();
          } else {
            await page.route("**/rematches/end", async (route) => {
              if (route.request().method() !== "POST") return route.fallback();
              approvePendingRematch();
              await page.route(metadata, (read) => read.fulfill(unavailable), {
                times: 1,
              });
              return route.fallback();
            });
            const refresh = check.then(() => page.waitForResponse(metadata));
            await submitRematchEnd(
              end,
              { pendingMatchId: inviteId + "1" },
              409,
            );
            assert.equal((await refresh).status(), 503);
            const retry = await page.waitForResponse(metadata, {
              timeout: 8_000,
            });
            assert.equal(retry.status(), 200);
          }
          const { snapshot } = jsonRecord(await (await check).json());
          assert.deepEqual(jsonRecord(snapshot).guestRematches, {
            state: "open",
            indices: beforeCheck ? [1] : [],
          });
          await assertRematchEndSuperseded(page);
          assert.equal(
            bootstrapReads,
            0,
            "Unexpected bootstrap during End Match",
          );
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
            await submitRematchEnd(
              end,
              { pendingMatchId: inviteId + "1" },
              200,
              bootstrapRead,
            );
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

test(
  "a rematch proposed in another tab keeps the completed score visible while awaiting a response",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    const completed = canonicalScoreMatchPair();
    await fixture(
      async ({
        page,
        sessionBootstrapGate,
        coreSocketsReady,
        publishNextRematch,
        bootstrapGate,
      }) => {
        sessionBootstrapGate.resolve();
        await withinDeadline(coreSocketsReady);
        await page
          .getByRole("button", { name: "Play Again", exact: true })
          .waitFor();
        await page.waitForFunction(
          () =>
            performance.getEntriesByName("main-game:initial-view-ready")
              .length > 0,
        );
        const rounds = page
          .getByRole("group", { name: "Rematch series" })
          .getByRole("button");
        const connected = publishNextRematch({ guestMatch: null });
        await rounds.nth(1).waitFor();
        bootstrapGate.resolve();
        await connected;
        await page.waitForFunction(async () => {
          const { getGameControlsSnapshot } =
            await import("/src/game/gameControlsStore.ts");
          return getGameControlsSnapshot().context.isWaitingForRematchResponse;
        });
        await rounds
          .first()
          .filter({ hasText: "53" })
          .waitFor({ timeout: 4000 });
        assert.deepEqual(await rounds.allTextContents(), ["53", ""]);
      },
      {
        healthyCoreSockets: true,
        holdSessionBootstrap: true,
        holdBootstrap: true,
        holdExtras: false,
        initialMatch: completed,
        readScores: () => [{ matchId: inviteId, white: 3, black: 5 }],
        historicalPairs: [{ ...historicalPair, ...completed }],
      },
    );
  },
);

for (const { pendingIndex, sameSeats, missingScore } of [
  { pendingIndex: 2 },
  { pendingIndex: 3 },
  { pendingIndex: 2, sameSeats: true },
  { pendingIndex: 2, sameSeats: true, missingScore: true },
]) {
  test(
    sameSeats
      ? `End Match keeps scores in order when the host played white twice, ${missingScore ? "without" : "with"} the final score summary`
      : `ending pending rematch ${pendingIndex} keeps each player's scores in place`,
    { skip: benchmark, timeout: 60_000 },
    async () => {
      const approved = pendingIndex === 2 ? [1] : [1, 2];
      const scores = sameSeats
        ? ["53", "53"]
        : ["53", "35", "53"].slice(0, pendingIndex);
      const completed = [0, ...approved].map((index) => ({
        ...historicalPair,
        matchId: index ? inviteId + index : inviteId,
        ...canonicalScoreMatchPair({
          hostColor: !sameSeats && index % 2 ? "black" : "white",
        }),
      }));
      await fixture(
        async ({ page, coreSocketsReady, requests }) => {
          await withinDeadline(coreSocketsReady);
          const games = page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button");
          await games
            .filter({ hasText: "5" })
            .nth(missingScore ? 0 : pendingIndex - 1)
            .waitFor();
          assert.deepEqual(
            await games.allTextContents(),
            missingScore ? ["53", "·", ""] : [...scores, ""],
          );
          assert.deepEqual(
            requests
              .filter(({ path }) => path === "/matches/scores")
              .map(({ query }) => new URLSearchParams(query).get("indices")),
            [[0, ...approved].join(",")],
          );
          assert.ok(!requests.some(({ path }) => path === "/matches/history"));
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
          if (!sameSeats || process.env.MONS_LOADING_BUILD) return;
          const checkRound = async (/** @type {string} */ matchId) => {
            await waitForSelectedRound(page, matchId);
            const seats = await page.evaluate(async () => {
              const board = await import("/src/game/board.ts");
              const { getBoardPlayerInfoOverlayState } =
                await import("/src/game/boardUiPort.ts");
              const { player, opponent } = getBoardPlayerInfoOverlayState();
              return {
                players: [board.getPlayerUid(), board.getOpponentUid()],
                scores: [player.scoreText, opponent.scoreText],
                markers: [player.endOfGameMarker, opponent.endOfGameMarker],
              };
            });
            assert.deepEqual(seats, {
              players: [hostId, guestId],
              scores: ["3", "5"],
              markers: ["none", "victory"],
            });
            assert.deepEqual(await games.allTextContents(), scores);
          };
          await checkRound(inviteId + "1");
          await games.first().click();
          await checkRound(inviteId);
          await games.last().click();
          await checkRound(inviteId + "1");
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
          readScores: () =>
            (missingScore ? completed.slice(0, 1) : completed).map(
              ({ matchId, hostMatch }) => ({
                matchId,
                white: 3,
                black: 5,
                hostColor: hostMatch.color,
              }),
            ),
          historicalPairs: completed,
        },
      );
    },
  );
}

test(
  "a score published after four seconds appears without opening the round",
  archiveResultOptions,
  async () => {
    const firstRead = deferred();
    let available = false;
    await fixture(
      async ({ page, requests }) => {
        const previous = page
          .getByRole("group", { name: "Rematch series" })
          .getByRole("button")
          .first();
        await withinDeadline(firstRead.promise);
        await previous.filter({ hasText: "·" }).waitFor();
        const retry = page.waitForResponse("**/matches/scores?*");
        await page.clock.runFor(4000);
        await (await retry).finished();
        available = true;
        await page.clock.runFor(3500);
        await previous.filter({ hasText: "35" }).waitFor({ timeout: 3000 });
        assert.equal(
          requests.filter(({ path }) => path === "/matches/scores").length,
          3,
        );
        assert.ok(!requests.some(({ path }) => path === "/matches/history"));
      },
      {
        ...rematchWithArchive,
        async beforeNavigate(page) {
          await page.clock.install();
          await installPlayerProfiles(page);
        },
        readScores() {
          firstRead.resolve();
          return available
            ? [{ matchId: inviteId, white: 3, black: 5, hostColor: "black" }]
            : [];
        },
      },
    );
  },
);

for (const [scenario, title] of Object.entries({
  summaryFirst:
    "an older history response cannot undo a winning score confirmed by a summary retry",
  historyFirst:
    "a summary retry corrects an older history response that arrives first",
  miss: "a history miss followed by a score conflict opens the corrected archive in one click",
})) {
  test(title, archiveResultOptions, async () => {
    const staleRead = scenario === "miss" ? 2 : 1;
    const stale = canonicalScoreMatchPair({
      hostColor: "black",
      completed: false,
    });
    stale.guestMatch.status = "surrendered";
    const final = canonicalScoreMatchPair({ hostColor: "black" });
    const firstSummary = deferred();
    const release = deferred();
    const delivered = deferred();
    let reads = 0;
    await fixture(
      async ({ page }) => {
        await withinDeadline(firstSummary.promise);
        await installGameStateProbe(page);
        const rounds = page
          .getByRole("group", { name: "Rematch series" })
          .getByRole("button");
        const requested = deferred();
        await page.route("**/matches/history?*", async (route) => {
          if (route.request().method() !== "GET" || ++reads > staleRead)
            return route.fallback();
          const pair =
            reads === staleRead ? { ...historicalPair, ...stale } : null;
          if (pair) {
            requested.resolve();
            await release.promise;
          }
          await route.fulfill({
            headers: { "Access-Control-Allow-Origin": "*" },
            json: { ok: true, pair },
          });
          if (pair) {
            await present(await route.request().response()).finished();
            delivered.resolve();
          }
        });
        try {
          await rounds.first().click();
          await withinDeadline(requested.promise, 4000);
          await page.clock.fastForward(4000);
          await rounds
            .first()
            .filter({ hasText: "35" })
            .waitFor({ timeout: 4000 });
        } finally {
          release.resolve();
        }
        const checkArchive = async () => {
          await waitForSelectedRound(page, inviteId);
          assert.deepEqual(await rounds.allTextContents(), ["35", "00"]);
          const { player, opponent } = await page.evaluate(
            () => window.gameStateProbe().playerInfo,
          );
          assert.deepEqual([player.scoreText, opponent.scoreText], ["5", "3"]);
          assert.deepEqual(
            [player.endOfGameMarker, opponent.endOfGameMarker],
            ["victory", "none"],
          );
          assert.equal(reads, staleRead + 1);
        };
        await page.waitForFunction(
          () =>
            window.gameStateProbe().playerInfo.player.endOfGameMarker ===
            "victory",
          undefined,
          { timeout: 4000 },
        );
        await checkArchive();
        await rounds.last().click();
        await waitForSelectedRound(page, inviteId + "1");
        await rounds.first().click();
        await checkArchive();
      },
      {
        ...rematchWithArchive,
        async beforeNavigate(page) {
          await page.clock.install();
          await installPlayerProfiles(page);
        },
        historicalPairs: [{ ...historicalPair, ...final }],
        async readScores() {
          if (reads < staleRead) {
            firstSummary.resolve();
            return [];
          }
          if (scenario === "historyFirst") {
            release.resolve();
            await delivered.promise;
          }
          return [
            { matchId: inviteId, white: 3, black: 5, hostColor: "black" },
          ];
        },
      },
    );
  });
}

test(
  "archives open while scores are pending or omitted and a late batch cannot replace a loaded score",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    const requested = deferred();
    const release = deferred();
    const indices = [1, 2, 3];
    await fixture(
      async ({ page, requests }) => {
        await withinDeadline(requested.promise);
        const games = page
          .getByRole("group", { name: "Rematch series" })
          .getByRole("button");
        const archives = () =>
          requests
            .filter(({ path }) => path === "/matches/history")
            .map(({ query }) => new URLSearchParams(query).get("matchId"));
        assert.deepEqual(archives(), []);
        await games.nth(1).click();
        await games.nth(1).filter({ hasText: "53" }).waitFor();
        await games.last().click();
        release.resolve();
        await games.first().filter({ hasText: "35" }).waitFor();
        assert.deepEqual(await games.allTextContents(), [
          "35",
          "53",
          "·",
          "00",
        ]);
        assert.deepEqual(archives(), [inviteId + "1"]);
        await games.nth(2).click();
        await games.nth(2).filter({ hasText: "35" }).waitFor();
        assert.deepEqual(archives(), [inviteId + "1", inviteId + "2"]);
      },
      {
        ...rematchWithArchive,
        initialMetadata: {
          hostColor: "black",
          hostRematches: { state: "open", indices },
          guestRematches: { state: "open", indices },
        },
        initialMatch: { matchId: inviteId + "3" },
        async readScores() {
          requested.resolve();
          await release.promise;
          return [
            { matchId: inviteId, white: 3, black: 5 },
            { matchId: inviteId + "1", white: 3, black: 4 },
          ];
        },
        historicalPairs: [
          {
            ...historicalPair,
            matchId: inviteId + "1",
            ...canonicalScoreMatchPair(),
          },
          {
            ...historicalPair,
            matchId: inviteId + "2",
            ...canonicalScoreMatchPair({ hostColor: "black" }),
          },
        ],
      },
    );
  },
);

test(
  "selecting an approved rematch from an open archive returns to live play once both records arrive",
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
        const connected = publishNextRematch({
          guestMatch: null,
          approved: true,
        });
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
        assert.equal(archive.context.didConnect, false);
        assert.equal(await completedActions.count(), 0);
        await series.nth(2).press("Enter");
        const pending = await page.evaluate(() => window.gameStateProbe());
        assert.equal(pending.selectedMatchId, inviteId);
        assert.equal(pending.context.boardViewMode, "historicalView");
        assert.equal(pending.context.didConnect, false);
        const resign = page.getByRole("button", {
          name: "Resign",
          exact: true,
        });
        assert.equal(await resign.count(), 0);
        publishMatch({ revision: 2, guestMatch: record("white") });
        await page.waitForFunction(
          () => window.gameStateProbe().context.didConnect,
        );
        const live = await page.evaluate(() => window.gameStateProbe());
        assert.equal(live.selectedMatchId, inviteId + "2");
        assert.equal(live.context.boardViewMode, "activeLive");
        assert.equal(live.context.isGameOver, false);
        await resign.waitFor();
        assert.equal(await completedActions.count(), 0);
      },
      { ...rematchWithArchive, holdMatchSnapshots: true },
    );
  },
);

/**
 * @param {string} winnerId
 * @param {string} loserId
 * @returns {import("@mons/shared/invite-wagers").PublicMatchWagerState}
 */
function settledWager(winnerId, loserId) {
  return {
    ...agreedWager,
    state: "settled",
    resolved: {
      winnerId,
      loserId,
      material: "dust",
      count: 3,
      total: 6,
      resolvedAt: 2,
    },
  };
}

/**
 * @param {import("./support/gameFixture.ts").LoadingFixtureContext} room
 * @param {boolean} win
 */
async function assertAnimatedPayout({ page, publishWagers }, win) {
  await page.waitForFunction(async () => {
    const { connection } = await import("/src/connection/connection.ts");
    return connection["live"]?.board.progress?.final?.revision === 2;
  });
  const board = present(await page.locator("#monsboard").boundingBox());
  await publishWagers({
    revision: 2,
    wagers: {
      [inviteId]: win
        ? settledWager(hostId, guestId)
        : settledWager(guestId, hostId),
    },
  });
  for (const below of [3, win ? 6 : 0])
    await page.waitForFunction(
      ({ middle, below }) => {
        const icons = [
          ...document.querySelectorAll('[data-wager-pile="winner"] img'),
        ];
        return (
          icons.length === 6 &&
          icons.filter((icon) => icon.getBoundingClientRect().y > middle)
            .length === below
        );
      },
      { middle: board.y + board.height / 2, below },
      { timeout: 3000 },
    );
}

for (const { win, timer, split } of [
  { win: true },
  { win: false },
  { win: true, timer: true },
  { win: false, timer: true },
  { win: true, split: true },
  { win: false, split: true },
]) {
  const timing = split
    ? " in two parts"
    : timer
      ? " alongside a timer start"
      : "";
  test(
    `confirming a local ${win ? "scoring win" : "resignation"}${timing} preserves the later wager animation`,
    archiveResultOptions,
    async () => {
      const playing = canonicalScoreMatchPair({
        hostColor: "black",
        completed: false,
      });
      const final = canonicalScoreMatchPair({
        hostColor: "black",
        completed: win,
      });
      if (!win) final.hostMatch.status = "surrendered";
      if (timer)
        final.guestMatch.timer = {
          state: "running",
          turnNumber: present(Game.fromFen(playing.hostMatch.fen)).turnNumber,
          deadlineAtMs: Date.now() + 90_500,
        };
      await fixture(
        async (room) => {
          const { page, coreSocketsReady, publishMatch } = room;
          await withinDeadline(coreSocketsReady);
          await page.locator('[data-wager-pile="player"] img').nth(2).waitFor();
          if (win) {
            await page.locator('.board-rect[x="100"][y="900"]').click();
            await page.locator('.board-rect[x="0"][y="1000"]').click();
          } else {
            await page.route("**/matches/surrender", (route) =>
              route.fulfill({
                json: {
                  ok: true,
                  inviteId,
                  matchId: inviteId,
                  actorUid: hostId,
                },
              }),
            );
            await page
              .getByRole("button", { name: "Resign", exact: true })
              .click();
            await page.getByText("Resign", { exact: true }).click();
          }
          await page.getByRole("button", { name: "Play Again" }).waitFor();
          const confirmed = { revision: 2, ...final };
          if (split) {
            const repair = await holdMatchRepair(page);
            publishMatch({ ...confirmed, guestMatch: null });
            await withinDeadline(repair.requested, 4000);
            await assertResultPending(page);
            assert.equal(
              await page.locator("#playerInfoLayer image").count(),
              0,
            );
            await repair.respond(confirmed);
          } else publishMatch(confirmed);
          await assertAnimatedPayout(room, win);
        },
        {
          healthyCoreSockets: true,
          initialMatch: playing,
          initialMetadata: { hostColor: "black" },
          initialWagers: { [inviteId]: agreedWager },
        },
      );
    },
  );
}

for (const { timer, missedMove } of [
  { timer: true },
  { timer: true, missedMove: true },
  { timer: false },
]) {
  test(
    missedMove
      ? "a timer victory confirmed with a missed opponent move animates the payout"
      : timer
        ? "a timer victory after the claim acknowledgement animates the payout"
        : "an opponent resignation before the move acknowledgement animates the payout",
    archiveResultOptions,
    async () => {
      const sent = deferred();
      const { hostMatch, guestMatch, ended } = claimedTurn();
      await fixture(
        async (room) => {
          const { page, coreSocketsReady, publishMatch } = room;
          await withinDeadline(coreSocketsReady);
          await page.locator('[data-wager-pile="player"] img').nth(2).waitFor();
          if (timer) {
            const repair = await acknowledgeTimerClaim(page);
            const confirmed = { revision: 2, hostMatch: ended, guestMatch };
            if (missedMove) await repair.respond(confirmed);
            else publishMatch(confirmed);
          } else {
            await page.locator('.board-rect[x="500"][y="1000"]').click();
            await page.locator('.board-rect[x="400"][y="900"]').click();
            await withinDeadline(sent.promise, 4000);
            publishMatch({
              revision: 2,
              hostMatch: whiteOpening(["l10,5;l9,4"]),
              guestMatch: { ...record("black"), status: "surrendered" },
            });
          }
          await page.getByRole("button", { name: "Play Again" }).waitFor();
          await assertAnimatedPayout(room, true);
        },
        {
          healthyCoreSockets: true,
          initialMatch: timer
            ? { hostMatch, ...(!missedMove && { guestMatch }) }
            : {},
          initialWagers: { [inviteId]: agreedWager },
          onMove: () => sent.resolve(),
        },
      );
    },
  );
}

for (const hostWins of [false, true]) {
  test(
    `a fresh pending rematch shows the archived ${hostWins ? "host" : "guest"} payout on the winner's side`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      const winnerId = hostWins ? hostId : guestId;
      const loserId = hostWins ? guestId : hostId;
      const white = whiteOpening(["l10,5;l9,5", "l9,5;l10,5"]);
      white.status = "surrendered";
      await fixture(
        async ({ page, coreSocketsReady }) => {
          await withinDeadline(coreSocketsReady);
          const rounds = page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button");
          const end = page.getByRole("button", {
            name: "End Match",
            exact: true,
          });
          const winner = page.locator('[data-wager-pile="winner"] img');
          await end.waitFor();
          await rounds.first().click();
          await installGameStateProbe(page);
          await page.waitForFunction(async () => {
            const { hasConfirmedWagerSnapshot } =
              await import("/src/game/wagerState.ts");
            return (
              hasConfirmedWagerSnapshot() &&
              window.gameStateProbe().wager?.resolved?.total === 6
            );
          });
          const archive = await page.evaluate(() => window.gameStateProbe());
          assert.equal(archive.selectedMatchId, inviteId);
          assert.equal(archive.wager?.resolved?.winnerId, winnerId);
          assert.equal(archive.context.isWaitingForRematchResponse, true);
          assert.equal(await canWagerInCurrentGame(page), false);
          assert.equal(
            await page
              .getByRole("button", { name: /^(Undo|Bot|Resign|Play Again)$/ })
              .count(),
            0,
          );
          await winner.nth(5).waitFor({ timeout: 3000 });
          assert.equal(await winner.count(), 6);
          const board = present(await page.locator("#monsboard").boundingBox());
          const pile = present(await winner.first().boundingBox());
          assert.equal(pile.y < board.y + board.height / 2, !hostWins);

          const history = await openHistoryAt(page, 1);
          await winner.first().waitFor({ state: "detached" });
          for (const side of ["player", "opponent"]) {
            const stake = page.locator(`[data-wager-pile="${side}"] img`);
            await stake.nth(2).waitFor();
            assert.equal(await stake.count(), 3);
          }
          assert.equal(await canWagerInCurrentGame(page), false);
          await rounds.nth(1).press("Enter");
          await history.waitFor({ state: "hidden" });
          await page
            .locator("[data-wager-pile] img")
            .first()
            .waitFor({ state: "detached" });
          assert.equal(await end.isVisible(), true);
          assert.equal(await canWagerInCurrentGame(page), false);
        },
        {
          pendingRematch: true,
          healthyCoreSockets: true,
          holdExtras: false,
          initialMetadata: { hostColor: hostWins ? "black" : "white" },
          initialMatch: { hostMatch: record(hostWins ? "white" : "black") },
          historicalPairs: [
            {
              ...historicalPair,
              hostMatch: hostWins ? record("black") : white,
              guestMatch: hostWins ? white : record("black"),
            },
          ],
          initialWagers: { [inviteId]: settledWager(winnerId, loserId) },
        },
      );
    },
  );
}

/**
 * @param {Parameters<typeof fixture>[0]} run
 * @param {Parameters<typeof fixture>[1]} options
 */
async function watchLoadingRematch(run, options) {
  await fixture(
    async (game) => {
      const { page, sessionBootstrapGate, bootstrapGate, coreSocketsReady } =
        game;
      await page.locator("#monsboard").waitFor();
      sessionBootstrapGate.resolve();
      await page.getByRole("button", { name: "Viewer", exact: true }).waitFor();
      bootstrapGate.resolve();
      await withinDeadline(coreSocketsReady);
      await run(game);
    },
    {
      ...rematchWithArchive,
      spectator: true,
      sessionMode: "restored",
      sessionBootstrapResult: "missing",
      holdSessionBootstrap: true,
      holdBootstrap: true,
      holdMatchSnapshots: true,
      initialMatch: { ...rematchWithArchive.initialMatch, guestMatch: null },
      async beforeNavigate(page) {
        const headers = { "Access-Control-Allow-Origin": "*" };
        const viewer = canonicalProfile({ username: "Viewer" });
        await page.route("**/auth/identity", (route) =>
          route.fulfill({ headers, json: { ok: true, profile: viewer } }),
        );
        await installPlayerProfiles(page);
      },
      ...options,
    },
  );
}

for (const [scenario, title] of Object.entries({
  recovered:
    "a signed-in spectator keeps recovered scores and seats while the live guest loads",
  liveFirst:
    "a spectator keeps the archived host at the bottom when reversed live seats load first",
  archiveFirst:
    "a spectator keeps the archived host at the bottom when reversed live seats load last",
})) {
  test(title, archiveResultOptions, async () => {
    const hostColor = scenario === "recovered" ? "white" : "black";
    const archive = canonicalScoreMatchPair({ hostColor });
    if (scenario === "recovered") {
      archive.hostMatch.color = archive.guestMatch.color = "black";
      archive.hostMatch.fen = archive.guestMatch.fen = "";
    }
    const live = canonicalScoreMatchPair({ hostColor, completed: false });
    const archivedScore = hostColor === "white" ? "53" : "35";
    const spectatorUid = "s".repeat(28);
    await watchLoadingRematch(
      async ({ page, publishMatch }) => {
        const rounds = page
          .getByRole("group", { name: "Rematch series" })
          .getByRole("button");
        const displayedRound = () =>
          page.evaluate(async () => {
            const board = await import("/src/game/board.ts");
            const { getRematchSeriesNavigatorItems } =
              await import("/src/game/gameController.ts");
            return [
              getRematchSeriesNavigatorItems().find((round) => round.isSelected)
                ?.matchId,
              board.getPlayerUid(),
              board.getOpponentUid(),
              board.isBoardFlipped(),
            ];
          });
        const loadGuest = async () => {
          publishMatch({ revision: 2, guestMatch: live.guestMatch });
          await rounds.last().locator("span").nth(1).waitFor({ timeout: 4000 });
        };
        if (scenario === "liveFirst")
          await page.route("**/matches/history?*", async (route) => {
            if (route.request().method() === "GET") await loadGuest();
            return route.fallback();
          });
        await rounds.first().locator("span").nth(1).waitFor({ timeout: 4000 });
        assert.deepEqual(await rounds.allTextContents(), [archivedScore, "·"]);
        assert.deepEqual(await displayedRound(), [
          inviteId + "1",
          spectatorUid,
          "",
          false,
        ]);
        await rounds.first().click();
        await waitForSelectedRound(page, inviteId);
        await page.getByText(/^Alice/).waitFor({ timeout: 4000 });
        await page.getByText(/^Bob/).waitFor({ timeout: 4000 });
        const selected = [inviteId, hostId, guestId, hostColor === "black"];
        if (scenario !== "liveFirst") {
          assert.deepEqual(await displayedRound(), selected);
          assert.deepEqual(await rounds.allTextContents(), [
            archivedScore,
            "·",
          ]);
          await loadGuest();
        }
        assert.deepEqual(await displayedRound(), selected);
        assert.deepEqual(await rounds.allTextContents(), [
          archivedScore,
          hostColor === "white" ? "43" : "34",
        ]);
      },
      {
        initialSessionUid: spectatorUid,
        initialMatch: {
          ...rematchWithArchive.initialMatch,
          hostMatch: live.hostMatch,
          guestMatch: null,
        },
        historicalPairs: [{ ...historicalPair, ...archive }],
        readScores: () => [
          { matchId: inviteId, white: 3, black: 5, hostColor },
        ],
      },
    );
  });
}

test(
  "a signed-in spectator keeps both archived players and the host's payout as the live guest arrives",
  archiveResultOptions,
  async () => {
    await watchLoadingRematch(
      async ({ page, publishMatch }) => {
        await page
          .getByRole("group", { name: "Rematch series" })
          .getByRole("button")
          .first()
          .click();
        await installGameStateProbe(page);
        const winner = page.locator('[data-wager-pile="winner"] img');
        const checkArchive = async () => {
          const { context, selectedMatchId, playerInfo } = await page.evaluate(
            () => window.gameStateProbe(),
          );
          assert.equal(context.boardViewMode, "historicalView");
          assert.equal(selectedMatchId, inviteId);
          assert.match(playerInfo.player.nameText, /^Alice/);
          assert.match(playerInfo.opponent.nameText, /^Bob/);
          assert.equal(await winner.count(), 6);
          const board = present(await page.locator("#monsboard").boundingBox());
          const pile = present(await winner.first().boundingBox());
          assert.ok(pile.y > board.y + board.height / 2);
        };
        await page.getByText(/^Alice/).waitFor({ timeout: 4000 });
        await page.getByText(/^Bob/).waitFor({ timeout: 4000 });
        await winner.nth(5).waitFor({ timeout: 4000 });
        assert.equal(
          await page.evaluate(() => window.gameStateProbe().context.didConnect),
          false,
        );
        await checkArchive();
        publishMatch({ revision: 2, guestMatch: record("black") });
        await page.waitForFunction(
          () => window.gameStateProbe().context.didConnect,
        );
        await checkArchive();
      },
      {
        historicalPairs: [
          {
            ...historicalPair,
            hostMatch: record("black"),
            guestMatch: { ...record("white"), status: "surrendered" },
          },
        ],
        initialWagers: { [inviteId]: settledWager(hostId, guestId) },
      },
    );
  },
);

for (const spectator of [false, true]) {
  test(
    `a ${spectator ? "spectator" : "player"} keeps the previous avatar until both approved rematch records arrive`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      await fixture(
        async ({
          page,
          coreSocketsReady,
          publishNextRematch,
          publishMatch,
        }) => {
          await withinDeadline(coreSocketsReady);
          await installGameStateProbe(page);
          const avatar = () =>
            page.evaluate(async () => {
              const board = await import("/src/game/board.ts");
              return [board.getPlayerUid(), board.getPlayersEmojiId()];
            });
          await page.waitForFunction(async () => {
            const board = await import("/src/game/board.ts");
            return board.getPlayersEmojiId() === 7;
          });
          assert.deepEqual(await avatar(), [hostId, 7]);

          await publishNextRematch({
            approved: true,
            hostMatch: { ...record("black"), emojiId: 6, aura: "none" },
            guestMatch: null,
          });
          await page.waitForFunction(
            async ({ matchId, guestId }) => {
              const { matchClient } =
                await import("/src/connection/connection.ts");
              const guest = matchClient.getMatchPresentation(matchId, guestId);
              return guest?.emojiId === 10;
            },
            { matchId: inviteId + "1", guestId },
          );
          const pending = await page.evaluate(() => window.gameStateProbe());
          assert.equal(pending.context.didConnect, false);
          assert.equal(pending.selectedMatchId, inviteId);
          assert.deepEqual(await avatar(), [hostId, 7]);

          publishMatch({ revision: 2, guestMatch: record("white") });
          await page.waitForFunction(
            () => window.gameStateProbe().context.didConnect,
          );
          assert.deepEqual(
            await avatar(),
            spectator ? [guestId, 10] : [hostId, 9],
          );
        },
        {
          spectator,
          healthyCoreSockets: true,
          holdMatchSnapshots: true,
          initialMatch: {
            hostMatch: { ...record("white"), status: "surrendered" },
          },
          presentationFor(matchId, actorUid) {
            const host = actorUid === hostId;
            return matchId === inviteId
              ? { emojiId: host ? 7 : 8, aura: "none", revision: 1 }
              : { emojiId: host ? 9 : 10, aura: "rainbow", revision: 1 };
          },
        },
      );
    },
  );
}

test(
  "a spectator keeps the host's seat when an archive missing the host record loads after the rematch",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    await fixture(
      async ({
        page,
        coreSocketsReady,
        extrasGate,
        publishNextRematch,
        publishMatch,
      }) => {
        await withinDeadline(coreSocketsReady);
        await installGameStateProbe(page);
        const archive = page
          .getByRole("group", { name: "Rematch series" })
          .getByRole("button")
          .first();
        const seats = () =>
          page.evaluate(async () => {
            const board = await import("/src/game/board.ts");
            return [
              board.getPlayerUid(),
              board.getOpponentUid(),
              board.isBoardFlipped(),
            ];
          });
        await publishNextRematch({ guestMatch: null, approved: true });
        await page.waitForFunction(
          () => !window.gameStateProbe().context.didConnect,
        );
        assert.deepEqual(await seats(), [hostId, guestId, false]);
        await archive.click();
        await archive.and(page.locator("button:disabled")).waitFor();
        publishMatch({ revision: 2, guestMatch: record("white") });
        await page.waitForFunction(
          () => window.gameStateProbe().context.didConnect,
        );
        assert.deepEqual(await seats(), [guestId, hostId, false]);

        extrasGate.resolve();
        await archive.and(page.locator("button:enabled")).waitFor();
        const state = await page.evaluate(() => window.gameStateProbe());
        assert.equal(state.selectedMatchId, inviteId);
        const { player, opponent } = state.playerInfo;
        assert.deepEqual([player.scoreText, opponent.scoreText], ["4", "3"]);
        assert.deepEqual(await seats(), [hostId, guestId, true]);
      },
      {
        ...rematchWithArchive,
        spectator: true,
        holdExtras: true,
        holdMatchSnapshots: true,
        initialMatch: {
          ...rematchWithArchive.initialMatch,
          hostMatch: { ...record("white"), status: "surrendered" },
        },
        historicalPairs: [
          {
            ...historicalPair,
            hostMatch: null,
            guestMatch: canonicalScoreMatchPair({ hostColor: "black" })
              .guestMatch,
          },
        ],
      },
    );
  },
);

test(
  "a complete rematch bootstrap updates the player's avatar before presentation arrives",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady, publishNextRematch }) => {
        await withinDeadline(coreSocketsReady);
        const avatar = () =>
          page
            .locator("#avatarLayer image")
            .last()
            .evaluate((image) => ({
              file: image
                .getAttributeNS("http://www.w3.org/1999/xlink", "href")
                ?.split("/")
                .pop(),
              aura: image.getAttribute("data-aura-visible"),
            }));
        await page.getByRole("button", { name: "Play Again" }).waitFor();
        assert.deepEqual(await avatar(), { file: "7.webp", aura: "0" });
        await publishNextRematch({
          hostMatch: { ...record("black"), emojiId: 9, aura: "rainbow" },
          guestMatch: record("white"),
        });
        await page.getByRole("button", { name: "Resign" }).waitFor();
        assert.deepEqual(await avatar(), { file: "9.webp", aura: "1" });
      },
      {
        healthyCoreSockets: true,
        initialMatch: {
          hostMatch: { ...record("white"), status: "surrendered", emojiId: 7 },
        },
        presentationFor: () => null,
      },
    );
  },
);

for (const dismiss of [false, true]) {
  test(
    dismiss
      ? "an approved rematch preserves the previous result when history closes before both players arrive"
      : "an approved rematch keeps the selected move and board together until both players arrive",
    { skip: benchmark, timeout: 30_000 },
    async () => {
      const opening = whiteOpening(["l10,5;l9,5", "l9,5;l10,5"]);
      const payout = settledWager(guestId, hostId);
      await fixture(
        async ({
          page,
          coreSocketsReady,
          publishNextRematch,
          publishMatch,
          publishWagers,
        }) => {
          await withinDeadline(coreSocketsReady);
          const replay = page.getByRole("button", {
            name: "Play Again",
            exact: true,
          });
          const selected = page.locator('[aria-current="step"]');
          const drainer = '#itemsLayer [data-asset-type="drainer"][x="500"]';
          const prior = page.locator(`${drainer}[y="900"]`);
          const winner = page.locator('[data-wager-pile="winner"] img');
          const result = page.locator(
            '#playerInfoLayer image[href$="/resign_1.webp"]',
          );
          const rounds = page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button");
          await replay.waitFor();
          await result.waitFor();
          const resultY = await result.getAttribute("y");
          if (!dismiss) await winner.nth(5).waitFor();
          const history = await openHistoryAt(page, 1);
          await prior.waitFor();
          await winner.first().waitFor({ state: "detached" });
          await result.waitFor({ state: "detached" });

          await publishNextRematch({ guestMatch: null, approved: true });
          await replay.waitFor({ state: "hidden" });
          assert.equal(await prior.isVisible(), true);
          assert.equal(
            await selected.getByText("1.", { exact: true }).isVisible(),
            true,
          );
          assert.equal(
            await page
              .getByRole("button", { name: /^(Undo|Bot|Resign)$/ })
              .count(),
            0,
          );

          await rounds.nth(1).filter({ hasText: "·" }).waitFor();
          for (const side of ["player", "opponent"]) {
            assert.equal(
              await page.locator(`[data-wager-pile="${side}"] img`).count(),
              3,
            );
          }
          if (dismiss) {
            await history.click();
            await selected.waitFor({ state: "detached" });
            await page
              .locator(`${drainer}[y="1000"]`)
              .waitFor({ timeout: 3000 });
            await result.waitFor({ timeout: 3000 });
            assert.equal(await result.getAttribute("y"), resultY);
            assert.equal(await winner.count(), 0);
            await publishWagers({
              revision: 2,
              wagers: { [inviteId]: payout },
            });
            await winner.nth(5).waitFor({ timeout: 3000 });
          } else {
            await rounds.nth(1).press("Enter");
            assert.equal(await prior.isVisible(), true);
            assert.equal(
              await selected.getByText("1.", { exact: true }).isVisible(),
              true,
            );
            assert.equal(await winner.count(), 0);
          }

          publishMatch({ revision: 2, guestMatch: opening });
          await page.locator(`${drainer}[y="0"]`).waitFor();
          await page
            .getByRole("button", { name: "Resign", exact: true })
            .waitFor();
          await page
            .locator("[data-wager-pile] img")
            .first()
            .waitFor({ state: "detached" });
          await result.waitFor({ state: "detached" });
          if (dismiss) await history.click();
          await selected.getByText("2.", { exact: true }).waitFor();
          assert.equal(await prior.count(), 0);
        },
        {
          healthyCoreSockets: true,
          holdMatchSnapshots: true,
          initialMatch: { hostMatch: { ...opening, status: "surrendered" } },
          initialWagers: { [inviteId]: dismiss ? agreedWager : payout },
        },
      );
    },
  );
}

test(
  "an archived move keeps both stakes through a live resignation and reconnect",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady, publishMatch, reconnectHost }) => {
        await withinDeadline(coreSocketsReady);
        await installGameStateProbe(page);
        const rounds = page
          .getByRole("group", { name: "Rematch series" })
          .getByRole("button");
        const selected = page.locator('[aria-current="step"]');
        const drainer = '#itemsLayer [data-asset-type="drainer"]';
        const winner = page.locator('[data-wager-pile="winner"] img');
        await rounds.first().click();
        await winner.first().waitFor();
        await openHistoryAt(page, 1);
        const previous = page.locator(`${drainer}[x="500"][y="100"]`);
        await previous.waitFor();
        await winner.first().waitFor({ state: "detached" });
        const assertArchive = async () => {
          assert.equal(await previous.isVisible(), true);
          assert.equal(
            await selected.getByText("1.", { exact: true }).isVisible(),
            true,
          );
          for (const side of ["player", "opponent"]) {
            assert.equal(
              await page.locator(`[data-wager-pile="${side}"] img`).count(),
              3,
            );
          }
          const state = await page.evaluate(() => window.gameStateProbe());
          assert.equal(state.selectedMatchId, inviteId);
          assert.equal(state.playerInfo.player.endOfGameMarker, "none");
          assert.equal(state.playerInfo.opponent.endOfGameMarker, "none");
        };
        publishMatch({
          revision: 2,
          hostMatch: whiteOpening(["l10,5;l9,4", "l9,4;l8,5", "l8,5;l7,4"]),
          guestMatch: { ...record("black"), status: "surrendered" },
        });
        await page.waitForFunction(
          () => window.gameStateProbe().context.isGameOver,
        );
        await assertArchive();
        await reconnectHost();
        await assertArchive();
        await rounds.nth(1).press("Enter");
        await selected.getByText("3.", { exact: true }).waitFor();
        await page.locator(`${drainer}[x="400"][y="700"]`).waitFor();
        await page
          .locator("[data-wager-pile] img")
          .first()
          .waitFor({ state: "detached" });
        const live = await page.evaluate(() => window.gameStateProbe());
        assert.equal(live.selectedMatchId, inviteId + "1");
        assert.equal(live.playerInfo.opponent.endOfGameMarker, "resign");
        assert.equal(live.wager, null);
      },
      {
        ...rematchWithArchive,
        historicalPairs: [
          {
            ...historicalPair,
            hostMatch: { ...record("black"), status: "surrendered" },
            guestMatch: whiteOpening(["l10,5;l9,5", "l9,5;l10,5"]),
          },
        ],
        initialWagers: { [inviteId]: settledWager(guestId, hostId) },
      },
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
            [inviteId]: settledWager(hostId, guestId),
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
