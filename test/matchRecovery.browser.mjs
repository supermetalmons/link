import {
  canonicalScoreMatchPair,
  manaTurn,
} from "./fixtures/completedMatchPair.mjs";
import assert from "node:assert/strict";
import { browserTest as test } from "./support/browserTest.ts";
import { countMoveHistory } from "@mons/shared/game-sessions";
import { Game } from "mons-rules";
import { readRoundCheckpoint } from "../src/connection/moveJournal.ts";
import { moveDeliveryStorageKey } from "../src/connection/moveDelivery.ts";
import {
  bootstrap,
  deferred,
  guestId,
  hostId,
  inviteId,
  match,
  present,
  record,
  roundWire,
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
  agreedWager,
  assertCanProposeRematch,
  assertResultPending,
  claimedTurn,
  confirmRejectedResignation,
  historicalPair,
  holdMatchRepair,
  rematchWithArchive,
  whiteOpening,
} from "./support/matchScenarios.ts";
/** @typedef {import("./support/gameData.ts").MatchSnapshot} MatchSnapshot */

function hasPendingMoveJournal() {
  return Object.keys(sessionStorage).some((key) =>
    key.includes(":pending-moves:"),
  );
}

/** @param {import("playwright").Page} page @param {"resign_1" | "victory"} icon @param {string} score */
async function assertResultByScore(page, icon, score, spectator = false) {
  if (!spectator)
    await page
      .getByRole("button", { name: "Play Again", exact: true })
      .waitFor({ timeout: 4000 });
  const marker = page.locator(`image[href$="/${icon}.webp"]`);
  await marker.waitFor({ timeout: 4000 });
  const points = present(
    await page.getByText(score, { exact: true }).boundingBox(),
  );
  assert.ok(
    Math.abs(present(await marker.boundingBox()).y - points.y) < points.height,
    `Expected the ${icon} marker beside the score of ${score}`,
  );
}

const guestViewer = /** @type {const} */ ({
  role: "guest",
  actorUid: guestId,
  automatchOperationId: null,
});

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
  "a scoring win with a trailing move from the loser shows Play Again without repair",
  { smoke: true, skip: benchmark, timeout: 30_000 },
  async () => {
    const final = canonicalScoreMatchPair();
    final.hostMatch.flatMovesString += "-l3,4;l2,3";
    await fixture(
      async ({ page, coreSocketsReady, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        await page
          .getByRole("button", { name: "Resign", exact: true })
          .waitFor();
        publishMatch({ ...final, revision: 2 });
        await assertResultByScore(page, "victory", "5");
        await assertCanProposeRematch(page);
      },
      {
        healthyCoreSockets: true,
        holdMatchSnapshots: true,
        initialMatch: canonicalScoreMatchPair({ completed: false }),
      },
    );
  },
);

for (const extraMove of [false, true]) {
  test(
    extraMove
      ? "an extra move after victory cannot block a corrected score"
      : "a scoring win conflicting with a timer claim waits for a corrected pair before showing a winner",
    { smoke: true, skip: benchmark, timeout: 30_000 },
    async () => {
      const final = canonicalScoreMatchPair();
      const disputed = structuredClone(final);
      if (extraMove) disputed.guestMatch.flatMovesString += "-l3,4;l2,3";
      else disputed.hostMatch.timer = { state: "finished" };
      await fixture(
        async ({ page, coreSocketsReady, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          await page
            .getByRole("button", { name: "Resign", exact: true })
            .waitFor();
          const repair = await holdMatchRepair(page);
          const marker = page.locator('image[href$="/victory.webp"]');
          publishMatch({ ...disputed, revision: 2 });
          await withinDeadline(repair.requested, 4000);
          await assertResultPending(page);
          assert.equal(await marker.count(), 0);
          await repair.respond({ ...final, revision: 3 });
          await assertResultByScore(page, "victory", "5");
        },
        {
          healthyCoreSockets: true,
          initialMatch: canonicalScoreMatchPair({ completed: false }),
        },
      );
    },
  );
}

for (const guest of [false, true]) {
  test(
    guest
      ? "a guest recovers a surrender when the bootstrap's disputed scoring move is removed"
      : "a stale saved position cannot hide a live scoring move that conflicts with surrender",
    { smoke: true, skip: benchmark, timeout: 30_000 },
    async () => {
      const playing = canonicalScoreMatchPair({ completed: false });
      const disputed = canonicalScoreMatchPair();
      disputed.guestMatch.status = "surrendered";
      if (!guest) disputed.guestMatch.fen = playing.guestMatch.fen;
      await fixture(
        async ({ page, bootstrapGate, coreSocketsReady, publishMatch }) => {
          const repair = await holdMatchRepair(page);
          bootstrapGate.resolve();
          await withinDeadline(coreSocketsReady);
          if (!guest) {
            await page
              .getByRole("button", { name: "Resign", exact: true })
              .waitFor();
            publishMatch({ ...disputed, revision: 2 });
          }
          await withinDeadline(repair.requested, 4000);
          await assertResultPending(page);
          assert.equal(await page.locator("#playerInfoLayer image").count(), 0);
          await repair.respond({
            revision: 3,
            hostMatch: playing.hostMatch,
            guestMatch: { ...playing.guestMatch, status: "surrendered" },
          });
          await assertResultByScore(page, "resign_1", "4");
        },
        {
          healthyCoreSockets: true,
          holdBootstrap: true,
          initialMatch: guest ? disputed : playing,
          ...(guest && { initialViewer: guestViewer }),
        },
      );
    },
  );
}

/**
 * @param {import("./support/gameFixture.ts").LoadingFixtureContext} room
 * @param {Partial<MatchSnapshot>} update
 */
async function reconnectGuest({ page, nextMatchSocket }, update) {
  const ready = nextMatchSocket();
  await page.route(`**/invites/${inviteId}/bootstrap*`, (route) =>
    route.fulfill({
      json: {
        ...bootstrap,
        viewer: guestViewer,
        match: { ...bootstrap.match, ...update },
      },
    }),
  );
  await page.evaluate(
    async ({ guestId, inviteId }) => {
      const { connection } = await import("/src/connection/connection.ts");
      connection.connectToGame(guestId, inviteId, false);
    },
    { guestId, inviteId },
  );
  await withinDeadline(ready, 4000);
}

/** @param {import("playwright").Page} page @param {number} revision */
async function waitForRevision(page, revision) {
  await page.waitForFunction(
    async (expected) => {
      const { connection } = await import("/src/connection/connection.ts");
      return connection["live"]?.board.snapshot?.revision === expected;
    },
    revision,
    { timeout: 4000 },
  );
}

const liveRecovery = {
  smoke: true,
  skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
  timeout: 30_000,
};

function savedRound() {
  const { hostMatch, guestMatch } = canonicalScoreMatchPair({
    hostColor: "black",
    completed: false,
  });
  const moves =
    countMoveHistory(hostMatch.flatMovesString) +
    countMoveHistory(guestMatch.flatMovesString);
  return { hostMatch, guestMatch, moves };
}

/**
 * @param {import("./support/gameFixture.ts").LoadingFixtureContext} room
 * @param {number} moves
 */
async function observeReplay(
  { page, bootstrapRequested, bootstrapGate, coreSocketsReady },
  moves,
) {
  await withinDeadline(bootstrapRequested.promise);
  const probe = await page.evaluateHandle(async () => {
    const { createGameModelForStoredVariant } =
      await import("/src/game/gameVariants.ts");
    /** @type {Game} */
    const prototype = Object.getPrototypeOf(
      createGameModelForStoredVariant("Classic"),
    );
    const play = prototype.playFen;
    let calls = 0;
    prototype.playFen = function (input) {
      calls++;
      return play.call(this, input);
    };
    return () => calls;
  });
  bootstrapGate.resolve();
  await withinDeadline(coreSocketsReady);
  return {
    replayed: () => probe.evaluate((read) => read()),
    history: () =>
      page.evaluate(async (index) => {
        const { getFenForMoveHistoryIndex } =
          await import("/src/game/gameController.ts");
        return [
          getFenForMoveHistoryIndex(index),
          getFenForMoveHistoryIndex(index + 1),
        ];
      }, moves),
  };
}

/** @param {import("playwright").Page} page */
function reconnectSpectator(page) {
  return page.evaluate(async (id) => {
    const { connection } = await import("/src/connection/connection.ts");
    connection.signInIfNeededAndConnectToGame(id, false);
  }, inviteId);
}

test(
  "a spectator reconnect advances the current board without rebuilding its history",
  liveRecovery,
  async () => {
    const { hostMatch, guestMatch, moves } = savedRound();
    await fixture(
      async (room) => {
        const { page, nextMatchSocket } = room;
        const { replayed, history } = await observeReplay(room, moves);
        assert.equal(await replayed(), 0);
        let revision = 1;
        await page.route(`**/invites/${inviteId}/bootstrap*`, (route) =>
          route.fulfill({
            json: {
              ...bootstrap,
              viewer: { ...bootstrap.viewer, role: "watch", actorUid: null },
              metadata: { ...bootstrap.metadata, hostColor: "black" },
              match: { ...bootstrap.match, hostMatch, guestMatch, revision },
            },
          }),
        );
        const reconnect = async () => {
          revision++;
          const ready = nextMatchSocket();
          await reconnectSpectator(page);
          await withinDeadline(ready, 4000);
          await waitForRevision(page, revision);
          assert.deepEqual(await history(), [hostMatch.fen, null]);
          return replayed();
        };
        const advanced = await reconnect();
        const unchanged = await reconnect();
        assert.deepEqual(
          { advanced, unchanged: unchanged - advanced },
          { advanced: 2 * moves, unchanged: 0 },
        );
      },
      {
        spectator: true,
        holdBootstrap: true,
        healthyCoreSockets: true,
        initialMetadata: { hostColor: "black" },
        initialMatch: {
          hostMatch: record("black"),
          guestMatch: record("white"),
        },
      },
    );
  },
);

test(
  "a saved round replays at most once per connection and keeps pending moves separate",
  liveRecovery,
  async () => {
    const { hostMatch, guestMatch, moves } = savedRound();
    /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").MoveCommand>} */
    const sent = Promise.withResolvers();
    await fixture(
      async (room) => {
        const { page, reconnectHost, publishMatch } = room;
        const { replayed, history } = await observeReplay(room, moves);
        await page
          .getByRole("button", { name: "Resign", exact: true })
          .waitFor();
        assert.equal(await replayed(), moves);
        await reconnectHost({ revision: 2 });
        await waitForRevision(page, 2);
        assert.ok((await replayed()) <= 2 * moves);

        await page.locator('.board-rect[x="700"][y="800"]').click();
        await page.locator('.board-rect[x="700"][y="700"]').click();
        const command = await withinDeadline(sent.promise, 4000);
        const [move, pendingFen] = present(command.actions[0]);
        assert.equal(move, "l2,3;l3,3");
        await reconnectHost({ revision: 3 });
        await waitForRevision(page, 3);
        assert.equal(await page.evaluate(hasPendingMoveJournal), true);
        assert.deepEqual(await history(), [hostMatch.fen, pendingFen]);

        publishMatch({
          revision: 4,
          guestMatch: { ...guestMatch, status: "surrendered" },
        });
        await page
          .getByRole("button", { name: "Play Again", exact: true })
          .waitFor({ timeout: 4000 });
        assert.deepEqual(await history(), [hostMatch.fen, null]);
      },
      {
        holdBootstrap: true,
        healthyCoreSockets: true,
        initialMetadata: { hostColor: "black" },
        initialMatch: { hostMatch, guestMatch },
        onMove: sent.resolve,
      },
    );
  },
);

for (const correction of [
  "repair",
  "reconnect",
  "a split repair",
  "stale score",
]) {
  const stale = correction === "stale score";
  test(
    stale
      ? "a stale score on reconnect cannot block the next move on the active branch"
      : `a false winning position permits verified ongoing play after ${correction}`,
    liveRecovery,
    async () => {
      const playing = canonicalScoreMatchPair({ completed: false });
      const { guestMatch } = playing;
      const game = present(Game.fromFen(guestMatch.fen));
      const move = "l1,9;l1,8";
      assert.equal(game.playFen(move).kind, "complete");
      assert.equal(game.activeColor, "white");
      const sent = deferred();
      const fresh = {
        revision: 3,
        hostMatch: playing.hostMatch,
        guestMatch: {
          ...guestMatch,
          flatMovesString: `${guestMatch.flatMovesString}-${move}`,
          fen: game.toFen(),
        },
      };
      await fixture(
        async ({ page, coreSocketsReady, publishMatch, reconnectHost }) => {
          await withinDeadline(coreSocketsReady);
          await page
            .getByRole("button", { name: "Resign", exact: true })
            .waitFor();
          const win = canonicalScoreMatchPair();
          if (stale) {
            await reconnectHost({ ...win, revision: 5 });
            publishMatch({ ...fresh, revision: 11 });
            await waitForRevision(page, 11);
          } else {
            let repair = await holdMatchRepair(page);
            publishMatch({
              revision: 2,
              guestMatch: { ...guestMatch, fen: win.guestMatch.fen },
            });
            await withinDeadline(repair.requested, 4000);
            if (correction === "a split repair") {
              const next = await holdMatchRepair(page);
              await repair.respond({ ...fresh, hostMatch: null });
              await withinDeadline(next.requested, 4000);
              await assertResultPending(page);
              repair = next;
            }
            if (correction === "reconnect") await reconnectHost(fresh);
            else await repair.respond(fresh);
          }
          await page
            .getByRole("button", { name: "Undo", exact: true })
            .waitFor({ timeout: 4000 });
          await page.locator('.board-rect[x="700"][y="300"]').click();
          await page.locator('.board-rect[x="700"][y="200"]').click();
          await withinDeadline(sent.promise, 4000);
        },
        {
          healthyCoreSockets: true,
          initialMatch: stale ? { ...fresh, revision: 10 } : playing,
          holdMatchSnapshots: stale,
          onMove: () => sent.resolve(),
        },
      );
    },
  );
}

for (const acknowledged of [false, true]) {
  test(
    acknowledged
      ? "correcting a false win waits for the acknowledged move before restoring controls"
      : "correcting a false win restores controls and keeps the unacknowledged move",
    liveRecovery,
    async () => {
      const sent = deferred();
      await fixture(
        async ({ page, coreSocketsReady, moveAttempts, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          await assertBoardAcceptsInput(page);
          await page.locator('.board-rect[x="500"][y="900"]').click();
          await withinDeadline(sent.promise, 4000);
          if (acknowledged)
            await page.waitForFunction(
              (key) => sessionStorage.getItem(key) === null,
              moveDeliveryStorageKey({
                loginUid: hostId,
                inviteId,
                matchId: inviteId,
                playerId: hostId,
              }),
              { timeout: 4000 },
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
          const next = acknowledged && (await holdMatchRepair(page));
          await repair.respond({
            revision: 3,
            hostMatch: record("white"),
            guestMatch: record("black"),
          });
          if (next) {
            await waitForRevision(page, 3);
            await assertResultPending(page);
            await withinDeadline(next.requested, 4000);
            await next.respond({
              revision: 4,
              hostMatch: whiteOpening(["l10,5;l9,5"]),
            });
          }
          const undo = page.getByRole("button", { name: "Undo", exact: true });
          await undo.waitFor({ timeout: 4000 });
          assert.equal(await undo.isEnabled(), true);
          assert.equal(
            await page
              .locator(
                '#itemsLayer [data-asset-type="drainer"][x="500"][y="900"]',
              )
              .isVisible(),
            true,
          );
          assert.equal(
            await page.evaluate(hasPendingMoveJournal),
            !acknowledged,
          );
          if (acknowledged) assert.equal(moveAttempts.length, 1);
        },
        {
          healthyCoreSockets: true,
          onMove({ inviteId, matchId, playerId }) {
            sent.resolve();
            if (acknowledged)
              return {
                ok: true,
                inviteId,
                matchId,
                actorUid: playerId,
                outcome: "applied",
              };
          },
        },
      );
    },
  );
}

test(
  "a conflicting partial host result cannot replace the guest's verified surrender",
  liveRecovery,
  async () => {
    await fixture(
      async ({ page, coreSocketsReady, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        await installGameStateProbe(page);
        const repair = await holdMatchRepair(page);
        publishMatch({
          revision: 2,
          hostMatch: {
            ...record("white"),
            status: "surrendered",
            timer: { state: "finished" },
          },
          guestMatch: null,
        });
        await withinDeadline(repair.requested, 4000);
        await repair.respond({
          revision: 3,
          guestMatch: { ...record("black"), status: "surrendered" },
        });
        await page
          .getByRole("button", { name: "Play Again", exact: true })
          .waitFor({ timeout: 4000 });
        const { player, opponent } = await page.evaluate(
          () => window.gameStateProbe().playerInfo,
        );
        assert.equal(player.endOfGameMarker, "none");
        assert.equal(opponent.endOfGameMarker, "resign");
      },
      { healthyCoreSockets: true },
    );
  },
);

test(
  "a shorter terminal reconnect keeps the verified victory visible during repair",
  liveRecovery,
  async () => {
    const playing = canonicalScoreMatchPair({ completed: false });
    const final = canonicalScoreMatchPair();
    await fixture(
      async ({ page, coreSocketsReady, publishMatch, reconnectHost }) => {
        await withinDeadline(coreSocketsReady);
        publishMatch({ ...final, revision: 2 });
        await assertResultByScore(page, "victory", "5");
        const repair = await holdMatchRepair(page);
        await reconnectHost({
          ...playing,
          guestMatch: { ...playing.guestMatch, status: "surrendered" },
          revision: 3,
        });
        await withinDeadline(repair.requested, 4000);
        await assertResultByScore(page, "victory", "5");
        await repair.respond({ ...final, revision: 4 });
        await waitForRevision(page, 4);
        await assertResultByScore(page, "victory", "5");
      },
      { healthyCoreSockets: true, initialMatch: playing },
    );
  },
);

for (const { title, reload, scored, echo } of [
  {
    title:
      "a pending guest win is withdrawn when repair confirms an earlier surrender",
  },
  {
    title:
      "a pending guest win survives reload until repair confirms an earlier surrender",
    reload: true,
  },
  {
    title:
      "a pending guest win survives reload until repair confirms the score",
    reload: true,
    scored: true,
  },
  {
    title:
      "a partial live echo of a pending guest win still permits an earlier surrender",
    echo: "live",
  },
  {
    title:
      "a partial reconnect echo of a pending guest win still permits an earlier surrender",
    echo: "reconnect",
  },
]) {
  test(
    title,
    {
      smoke: true,
      skip: benchmark || Boolean(echo && process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      const playing = canonicalScoreMatchPair({ completed: false });
      const final = canonicalScoreMatchPair();
      const sent = deferred();
      const key = moveDeliveryStorageKey({
        loginUid: guestId,
        inviteId,
        matchId: inviteId,
        playerId: guestId,
      });
      await fixture(
        async (room) => {
          const { page, coreSocketsReady, publishMatch } = room;
          await withinDeadline(coreSocketsReady);
          const journal = (suffix = "") =>
            page.evaluate((key) => sessionStorage.getItem(key), key + suffix);
          await page
            .getByRole("button", { name: "Resign", exact: true })
            .waitFor();
          await page.locator('.board-rect[x="100"][y="900"]').click();
          await page.locator('.board-rect[x="0"][y="1000"]').click();
          await withinDeadline(sent.promise, 4000);
          await assertResultByScore(page, "victory", "5");
          const pending = present(await journal());
          const assertPending = async () => {
            await assertResultPending(page);
            assert.equal(
              await page.locator("#playerInfoLayer image").count(),
              0,
            );
            assert.equal(await journal(), pending);
          };
          let repair = await holdMatchRepair(page);
          if (echo) {
            const partial = {
              revision: 2,
              hostMatch: null,
              guestMatch: final.guestMatch,
            };
            if (echo === "reconnect") await reconnectGuest(room, partial);
            else publishMatch(partial);
            await withinDeadline(repair.requested, 4000);
            assert.equal(await journal(), pending);
          }
          publishMatch({
            revision: 3,
            hostMatch: final.hostMatch,
            guestMatch: { ...final.guestMatch, status: "surrendered" },
          });
          if (echo) await waitForRevision(page, 3);
          else await withinDeadline(repair.requested, 4000);
          await assertPending();
          if (reload) {
            repair = await holdMatchRepair(page);
            await page.reload({ waitUntil: "commit" });
            await withinDeadline(repair.requested, 4000);
            await assertPending();
          }
          await repair.respond({
            revision: 4,
            hostMatch: playing.hostMatch,
            guestMatch: scored
              ? final.guestMatch
              : { ...playing.guestMatch, status: "surrendered" },
          });
          if (scored) {
            await assertResultByScore(page, "victory", "5");
            assert.equal(await journal(), null);
            assert.equal(await journal(":result"), null);
          } else {
            await assertResultByScore(page, "resign_1", "4");
            assert.equal(
              await page.locator('image[href$="/victory.webp"]').count(),
              0,
            );
            assert.equal(await journal(":finished"), pending);
            assert.deepEqual(
              readRoundCheckpoint(present(await journal(":result")), key),
              {
                hostPlayerId: hostId,
                guestPlayerId: guestId,
                hostMoves: playing.hostMatch.flatMovesString,
                guestMoves: playing.guestMatch.flatMovesString,
                revision: 4,
                recovery: "finish",
              },
            );
          }
        },
        {
          initialMatch: playing,
          initialViewer: guestViewer,
          healthyCoreSockets: true,
          onMove: () => sent.resolve(),
        },
      );
    },
  );
}

test(
  "repairing a partial surrender refreshes the event and navigation exactly once",
  {
    smoke: true,
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    const eventId = "NN3eRzoZo80";
    const guestMatch = record("black");
    guestMatch.status = "surrendered";
    await fixture(
      async ({ page, coreSocketsReady, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        await page
          .getByRole("button", { name: "Resign", exact: true })
          .waitFor();
        const refreshes = await page.evaluateHandle(async () => {
          const { eventClient, navigationClient } =
            await import("/src/connection/connection.ts");
          const calls = { events: /** @type {string[]} */ ([]), navigation: 0 };
          eventClient.refreshAfterMatch = (id) => calls.events.push(id);
          navigationClient.addInvalidationListener(() => calls.navigation++);
          return calls;
        });
        const repair = await holdMatchRepair(page);
        publishMatch({ revision: 2, hostMatch: null, guestMatch });
        await withinDeadline(repair.requested, 4000);
        await assertResultPending(page);
        assert.deepEqual(await refreshes.jsonValue(), {
          events: [],
          navigation: 0,
        });
        await repair.respond({ revision: 3, guestMatch });
        await page
          .getByRole("button", { name: "Finished", exact: true })
          .waitFor({ timeout: 4000 });
        const expected = { events: [eventId], navigation: 1 };
        assert.deepEqual(await refreshes.jsonValue(), expected);
        publishMatch({ revision: 4, hostMatch: record("white"), guestMatch });
        await waitForRevision(page, 4);
        assert.deepEqual(await refreshes.jsonValue(), expected);
      },
      {
        healthyCoreSockets: true,
        initialMetadata: { eventId, eventOwned: true },
      },
    );
  },
);

test(
  "a partial surrender rolls back an unacknowledged drainer move and its history on the connected board",
  {
    smoke: true,
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    const sent = deferred();
    const hostMatch = record("white");
    const guestMatch = record("black");
    guestMatch.status = "surrendered";
    const key = moveDeliveryStorageKey({
      loginUid: hostId,
      inviteId,
      matchId: inviteId,
      playerId: hostId,
    });
    await fixture(
      async ({ page, coreSocketsReady, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        const drainer = '#itemsLayer [data-asset-type="drainer"][x="500"]';
        const history = () =>
          page.evaluate(async () => {
            const { getFenForMoveHistoryIndex } =
              await import("/src/game/gameController.ts");
            return [getFenForMoveHistoryIndex(0), getFenForMoveHistoryIndex(1)];
          });
        const journal = (suffix = "") =>
          page.evaluate((key) => sessionStorage.getItem(key), key + suffix);
        await assertBoardAcceptsInput(page);
        await page.locator('.board-rect[x="500"][y="900"]').click();
        await withinDeadline(sent.promise, 4000);
        await page.locator(`${drainer}[y="900"]`).waitFor();
        const pending = present(await journal());
        assert.deepEqual(await history(), [
          hostMatch.fen,
          whiteOpening(["l10,5;l9,5"]).fen,
        ]);
        const repair = await holdMatchRepair(page);
        publishMatch({ revision: 2, hostMatch: null, guestMatch });
        await withinDeadline(repair.requested, 4000);
        await assertResultPending(page);
        assert.equal(await journal(), pending);
        await repair.respond({ revision: 3, hostMatch, guestMatch });
        await page
          .getByRole("button", { name: "Play Again", exact: true })
          .waitFor({ timeout: 4000 });
        await page
          .locator('image[href$="/resign_1.webp"]')
          .waitFor({ timeout: 4000 });
        await page.locator(`${drainer}[y="1000"]`).waitFor({ timeout: 4000 });
        assert.equal(await page.locator(`${drainer}[y="900"]`).count(), 0);
        assert.deepEqual(await history(), [hostMatch.fen, null]);
        assert.equal(await journal(":finished"), pending);
        assert.deepEqual(
          readRoundCheckpoint(present(await journal(":result")), key),
          {
            hostPlayerId: hostId,
            guestPlayerId: guestId,
            hostMoves: hostMatch.flatMovesString,
            guestMoves: guestMatch.flatMovesString,
            revision: 3,
            recovery: "finish",
          },
        );
      },
      { healthyCoreSockets: true, onMove: () => sent.resolve() },
    );
  },
);

test(
  "a spectator can accept a corrected surrender after an unreplayable repair with both players",
  { smoke: true, skip: benchmark, timeout: 30_000 },
  async () => {
    const playing = canonicalScoreMatchPair({ completed: false });
    const disputed = canonicalScoreMatchPair();
    disputed.hostMatch.timer = { state: "finished" };
    await fixture(
      async ({ page, coreSocketsReady, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        await page.getByText("4", { exact: true }).waitFor();
        const invalid = await holdMatchRepair(page);
        publishMatch({ ...disputed, revision: 2 });
        await withinDeadline(invalid.requested, 4000);
        const repair = await holdMatchRepair(page);
        await invalid.respond({
          revision: 3,
          hostMatch: {
            ...disputed.hostMatch,
            flatMovesString: `${disputed.hostMatch.flatMovesString}-l3,4;l2,3`,
          },
          guestMatch: playing.guestMatch,
        });
        await withinDeadline(repair.requested, 4000);
        assert.equal(await page.locator("#playerInfoLayer image").count(), 0);
        await repair.respond({
          revision: 4,
          hostMatch: playing.hostMatch,
          guestMatch: { ...playing.guestMatch, status: "surrendered" },
        });
        await assertResultByScore(page, "resign_1", "4", true);
      },
      { spectator: true, healthyCoreSockets: true, initialMatch: playing },
    );
  },
);

test(
  "an incomplete repair carrying the disputed scoring move still allows an earlier timer win",
  { smoke: true, skip: benchmark, timeout: 30_000 },
  async () => {
    const playing = canonicalScoreMatchPair({ completed: false });
    const disputed = canonicalScoreMatchPair();
    disputed.hostMatch.timer = { state: "finished" };
    await fixture(
      async ({ page, bootstrapGate, coreSocketsReady }) => {
        const partial = await holdMatchRepair(page);
        bootstrapGate.resolve();
        await withinDeadline(coreSocketsReady);
        await withinDeadline(partial.requested, 4000);
        const repair = await holdMatchRepair(page);
        await partial.respond({
          revision: 2,
          hostMatch: null,
          guestMatch: disputed.guestMatch,
        });
        await withinDeadline(repair.requested, 4000);
        await assertResultPending(page);
        assert.equal(await page.locator("#playerInfoLayer image").count(), 0);
        await repair.respond({
          revision: 3,
          hostMatch: disputed.hostMatch,
          guestMatch: playing.guestMatch,
        });
        await assertResultByScore(page, "victory", "3");
      },
      { healthyCoreSockets: true, holdBootstrap: true, initialMatch: disputed },
    );
  },
);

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
      await fixture(
        async ({
          page,
          coreSocketsReady,
          moveAttempts,
          publishMatch,
          requests,
        }) => {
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
          assert.equal(moveAttempts.length, 0);
          assert.ok(!requests.some(({ path }) => path === "/matches/move"));
        },
        { healthyCoreSockets: true },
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
              const { matchClient } =
                await import("/src/connection/connection.ts");
              return matchClient.canSendMove(inviteId) === enabled;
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
        assert.equal(
          (await readReplacementState(page)).fen,
          record("black").fen,
        );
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
        assert.equal((await readReplacementState(page)).fen, game.toFen());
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
  "a flipped history view stays on the opening position when another tab moves",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    const opening = ["l10,5;l9,4", "l9,4;l8,5"];
    await fixture(
      async ({ page, coreSocketsReady, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        const history = await openHistoryAt(page, 0);
        await page.getByRole("button", { name: "Flip Board" }).click();
        const drainer = '#itemsLayer [data-asset-type="drainer"]';
        const home = page.locator(`${drainer}[x="500"][y="0"]`);
        const latest = page.locator(`${drainer}[x="600"][y="300"]`);
        await home.waitFor();
        publishMatch({
          revision: 2,
          hostMatch: whiteOpening([...opening, "l8,5;l7,4"]),
        });
        const move = page.getByText("3.", { exact: true });
        await move.waitFor();
        assert.equal(await home.isVisible(), true);
        assert.equal(await latest.count(), 0);
        assert.equal(
          await page
            .locator('[aria-current="step"]')
            .getByText("0.", { exact: true })
            .isVisible(),
          true,
        );
        await move.locator("../..").click();
        await latest.waitFor();
        await history.click();
        assert.equal(await latest.isVisible(), true);
        await page.getByRole("button", { name: "Undo", exact: true }).click();
        await page.locator(`${drainer}[x="500"][y="200"]`).waitFor();
      },
      {
        healthyCoreSockets: true,
        initialMatch: { hostMatch: whiteOpening(opening) },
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
  "a reconnect follows live moves when takebacks remove the selected history entry",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    const opening = ["l10,5;l9,4", "l9,4;l8,5", "l8,5;l7,4"];
    const shortened = [...opening, "z", "z"];
    await fixture(
      async ({ page, coreSocketsReady, reconnectHost, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        await openHistoryAt(page, 2);
        const selected = page.locator('[aria-current="step"]');
        const drainer = '#itemsLayer [data-asset-type="drainer"]';
        const undo = page.getByRole("button", { name: "Undo", exact: true });
        await page.locator(`${drainer}[x="500"][y="800"]`).waitFor();
        assert.equal(await undo.isEnabled(), false);
        await reconnectHost({
          revision: 2,
          hostMatch: whiteOpening(shortened),
        });
        await selected.getByText("1.", { exact: true }).waitFor();
        await page.locator(`${drainer}[x="400"][y="900"]`).waitFor();
        assert.equal(await undo.isEnabled(), true);
        publishMatch({
          revision: 3,
          hostMatch: whiteOpening([...shortened, "l9,4;l9,5", "l9,5;l8,4"]),
        });
        await selected.getByText("3.", { exact: true }).waitFor();
        await page.locator(`${drainer}[x="400"][y="800"]`).waitFor();
        await undo.press("Enter");
        await selected.getByText("2.", { exact: true }).waitFor();
        await page.locator(`${drainer}[x="500"][y="900"]`).waitFor();
      },
      {
        healthyCoreSockets: true,
        initialMatch: { hostMatch: whiteOpening(opening) },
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
  "a spectator keeps a flipped move and both stakes until the approved rematch loads",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    const opening = whiteOpening(["l10,5;l9,5", "l9,5;l10,5"]);
    await fixture(
      async ({ page, coreSocketsReady, publishNextRematch, publishMatch }) => {
        await withinDeadline(coreSocketsReady);
        await installGameStateProbe(page);
        const winner = page.locator('[data-wager-pile="winner"] img');
        const selected = page.locator('[aria-current="step"]');
        const drainer = '#itemsLayer [data-asset-type="drainer"]';
        const flipped = page.locator(`${drainer}[x="500"][y="0"]`);
        await winner.nth(5).waitFor();
        await openHistoryAt(page, 0);
        await page.getByRole("button", { name: "Flip Board" }).click();
        await flipped.waitFor();
        await winner.first().waitFor({ state: "detached" });

        await publishNextRematch({ guestMatch: null, approved: true });
        const pending = await page.evaluate(() => window.gameStateProbe());
        assert.equal(pending.context.didConnect, false);
        assert.equal(pending.selectedMatchId, inviteId);
        assert.equal(
          await selected.getByText("0.", { exact: true }).isVisible(),
          true,
        );
        assert.equal(await flipped.isVisible(), true);
        assert.equal(pending.playerInfo.player.endOfGameMarker, "none");
        assert.equal(pending.playerInfo.opponent.endOfGameMarker, "none");
        assert.equal(await winner.count(), 0);
        for (const side of ["player", "opponent"]) {
          assert.equal(
            await page.locator(`[data-wager-pile="${side}"] img`).count(),
            3,
          );
        }

        publishMatch({ revision: 2, guestMatch: whiteOpening(["l10,5;l9,4"]) });
        await selected.getByText("1.", { exact: true }).waitFor();
        await page.locator(`${drainer}[x="400"][y="900"]`).waitFor();
        const live = await page.evaluate(() => window.gameStateProbe());
        assert.equal(live.selectedMatchId, inviteId + "1");
        assert.equal(live.context.isWatchOnly, true);
        assert.equal(live.context.didConnect, true);
        assert.equal(live.wager, null);
      },
      {
        spectator: true,
        healthyCoreSockets: true,
        holdMatchSnapshots: true,
        initialMatch: { hostMatch: { ...opening, status: "surrendered" } },
        initialWagers: {
          [inviteId]: {
            ...agreedWager,
            state: "settled",
            resolved: {
              winnerId: guestId,
              loserId: hostId,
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

for (const { name, archive, partial, reconnectAgain } of [
  { name: "from the live board" },
  { name: "with an archive open", archive: true },
  { name: "and picks an archive while it loads", partial: true },
  {
    name: "and keeps a later archive choice through another reconnect",
    partial: true,
    reconnectAgain: true,
  },
]) {
  test(
    `a spectator discovers an approved rematch on reconnect ${name}`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      const next = inviteId + "2";
      const guestMatch = whiteOpening(["l10,5;l9,4"]);
      await fixture(
        async ({ page, coreSocketsReady }) => {
          await withinDeadline(coreSocketsReady);
          await installGameStateProbe(page);
          const rounds = page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button");
          const state = () => page.evaluate(() => window.gameStateProbe());
          const openArchive = async () => {
            await rounds.first().click();
            await page.waitForFunction(
              (id) => window.gameStateProbe().selectedMatchId === id,
              inviteId,
            );
          };
          assert.equal((await state()).context.isGameOver, true);
          if (archive) await openArchive();
          const repair = partial && (await holdMatchRepair(page, next));
          const pair = {
            ...bootstrap.match,
            matchId: next,
            hostMatch: record("black"),
            guestMatch,
          };
          let snapshot = repair ? { ...pair, guestMatch: null } : pair;
          await page.route(`**/invites/${inviteId}/bootstrap*`, (route) =>
            route.fulfill({
              json: {
                ...bootstrap,
                viewer: { ...bootstrap.viewer, role: "watch", actorUid: null },
                metadata: {
                  ...bootstrap.metadata,
                  ...rematchWithArchive.initialMetadata,
                  revision: 2,
                  hostRematches: { state: "open", indices: [1, 2] },
                  guestRematches: { state: "open", indices: [1, 2] },
                },
                match: snapshot,
              },
            }),
          );
          await reconnectSpectator(page);
          if (repair) {
            await withinDeadline(repair.requested);
            const pending = await state();
            assert.equal(pending.context.didConnect, false);
            assert.equal(pending.selectedMatchId, inviteId + "1");
            await openArchive();
            if (reconnectAgain) {
              snapshot = { ...pair, revision: 2 };
              await reconnectSpectator(page);
            } else await repair.respond({ ...pair, revision: 2 });
          }
          await page.waitForFunction((id) => {
            const { activeMatchId, context } = window.gameStateProbe();
            return activeMatchId === id && context.didConnect;
          }, next);
          if (repair) {
            assert.equal((await state()).selectedMatchId, inviteId);
            await rounds.nth(2).click();
          }
          const live = await state();
          assert.equal(live.selectedMatchId, next);
          assert.equal(live.context.boardViewMode, "activeLive");
          assert.equal(live.context.isWatchOnly, true);
          assert.equal(live.context.isGameOver, false);
          assert.equal(live.playerInfo.player.endOfGameMarker, "none");
          assert.equal(live.playerInfo.opponent.endOfGameMarker, "none");
          assert.equal(
            await page.evaluate(async () => {
              const { getFenForMoveHistoryIndex } =
                await import("/src/game/gameController.ts");
              return getFenForMoveHistoryIndex(1);
            }),
            guestMatch.fen,
          );
          await page
            .locator(
              '#itemsLayer [data-asset-type="drainer"][x="400"][y="900"]',
            )
            .waitFor();
        },
        {
          ...rematchWithArchive,
          spectator: true,
          initialMatch: {
            ...rematchWithArchive.initialMatch,
            hostMatch: { ...record("white"), status: "surrendered" },
          },
        },
      );
    },
  );
}

for (const timing of [
  "before approval",
  "after approval",
  "after the board",
  "reselected",
]) {
  test(
    `a proposer's archive choice follows the approval timing (${timing})`,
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
          publishMatch,
          publishMetadata,
        }) => {
          await withinDeadline(coreSocketsReady);
          await installGameStateProbe(page);
          const rounds = page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button");
          const archive = rounds.first();
          const live = rounds.nth(1);
          const assertArchive = async () => {
            const state = await page.evaluate(() => window.gameStateProbe());
            assert.equal(state.selectedMatchId, inviteId);
            assert.equal(state.context.boardViewMode, "historicalView");
            assert.equal(state.playerInfo.player.endOfGameMarker, "victory");
          };
          const loadArchive = async () => {
            extrasGate.resolve();
            await archive.and(page.locator("button:enabled")).waitFor();
            await assertArchive();
          };
          await page
            .getByRole("button", { name: "End Match", exact: true })
            .waitFor();
          if (timing === "before approval" || timing === "reselected") {
            await archive.click();
            await loadArchive();
          }
          publishMetadata({
            revision: 2,
            guestRematches: { state: "open", indices: [1] },
          });
          await live.filter({ hasText: "00" }).waitFor();
          if (timing !== "before approval") {
            await archive.click();
            if (timing === "after approval") await loadArchive();
            if (timing === "after the board")
              await archive.and(page.locator("button:disabled")).waitFor();
          }
          publishMatch({ revision: 2, guestMatch: record("black") });
          await page.waitForFunction(
            () => window.gameStateProbe().context.didConnect,
          );
          if (timing !== "before approval") {
            if (timing === "after the board") await loadArchive();
            else await assertArchive();
            await live.click();
          }
          await assertBoardAcceptsInput(page);
        },
        {
          ...rematchWithArchive,
          pendingRematch: true,
          holdExtras: true,
          holdMatchSnapshots: true,
          initialMetadata: { hostColor: "black" },
          historicalPairs: [
            {
              ...historicalPair,
              ...canonicalScoreMatchPair({ hostColor: "black" }),
            },
          ],
        },
      );
    },
  );
}

for (const { source, archiveFirst } of [
  { source: "rematch bootstrap", archiveFirst: true },
  { source: "rematch bootstrap", archiveFirst: false },
  { source: "Play Again", archiveFirst: true },
  { source: "Play Again", archiveFirst: false },
]) {
  test(
    `a player keeps an archive chosen during ${source} when the ${archiveFirst ? "archive" : "rematch"} arrives first`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      await fixture(
        async ({
          page,
          coreSocketsReady,
          sessionBootstrapGate,
          bootstrapGate,
          extrasGate,
          publishNextRematch,
        }) => {
          sessionBootstrapGate.resolve();
          await withinDeadline(coreSocketsReady);
          await installGameStateProbe(page);
          const rounds = page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button");
          const archive = rounds.first();
          const loadArchive = async () => {
            extrasGate.resolve();
            await archive.and(page.locator("button:enabled")).waitFor();
          };
          const assertArchive = async () => {
            const state = await page.evaluate(() => window.gameStateProbe());
            assert.equal(state.selectedMatchId, inviteId);
            assert.equal(state.context.boardViewMode, "historicalView");
          };
          const proposing = source === "Play Again";
          const requested = page.waitForRequest(
            proposing
              ? "**/rematches/propose"
              : `**/invites/${inviteId}/bootstrap*`,
          );
          if (proposing) {
            await page.route("**/rematches/propose", async (route) => {
              if (route.request().method() !== "POST") return route.fallback();
              await bootstrapGate.promise;
              return route.fulfill({
                headers: { "Access-Control-Allow-Origin": "*" },
                json: {
                  ok: true,
                  inviteId,
                  actorUid: hostId,
                  matchId: inviteId + "2",
                  rematches: { state: "open", indices: [1, 2] },
                  match: record("black"),
                },
              });
            });
            await page
              .getByRole("button", { name: "Play Again", exact: true })
              .click();
            await requested;
          }
          const connected = publishNextRematch();
          try {
            if (!proposing) await requested;
            await rounds.nth(2).waitFor();
            assert.equal(
              await page.evaluate(() => window.gameStateProbe().activeMatchId),
              inviteId + "1",
            );
            await archive.click();
            await archive.and(page.locator("button:disabled")).waitFor();
            if (archiveFirst) {
              await loadArchive();
              await assertArchive();
            }
          } finally {
            bootstrapGate.resolve();
            await connected;
          }
          await page.waitForFunction((id) => {
            const { activeMatchId, context } = window.gameStateProbe();
            return activeMatchId === id && context.didConnect;
          }, inviteId + "2");
          if (!archiveFirst) await loadArchive();
          await assertArchive();
        },
        {
          ...rematchWithArchive,
          holdSessionBootstrap: true,
          holdBootstrap: true,
          holdExtras: true,
          initialMatch: {
            ...rematchWithArchive.initialMatch,
            hostMatch: { ...record("white"), status: "surrendered" },
          },
        },
      );
    },
  );
}

for (const { name, beforeApproval, delayed, reselect, followLive, asHost } of [
  {
    name: "a spectator leaves an earlier archive only when the approved rematch loads",
    beforeApproval: true,
  },
  {
    name: "a spectator follows the rematch when a pre-approval archive request finishes during loading",
    beforeApproval: true,
    delayed: true,
  },
  {
    name: "a spectator keeps the displayed archive and seat order when selecting it again during rematch loading",
    beforeApproval: true,
    reselect: true,
  },
  {
    name: "a spectator can switch back to following the loading rematch without replacing the archive early",
    followLive: true,
  },
  {
    name: "a spectator keeps an archive selected during rematch loading and returns to the new white player",
  },
  {
    name: "a spectator keeps the archive and seat order selected during loading even when the rematch arrives first",
    delayed: true,
  },
  {
    name: "a player follows the loading rematch after opening an archive during approval",
    asHost: true,
    followLive: true,
  },
  {
    name: "a player keeps the archive reselected after following the loading rematch",
    asHost: true,
    followLive: true,
    reselect: true,
  },
  {
    name: "a player keeps the archive selected during loading when the archive arrives first",
    asHost: true,
  },
  {
    name: "a player keeps the archive selected during loading when the rematch arrives first",
    asHost: true,
    delayed: true,
  },
]) {
  test(
    name,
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
          const rounds = page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button");
          const archive = rounds.first();
          const resign = page.getByRole("button", {
            name: "Resign",
            exact: true,
          });
          const selectArchive = async () => {
            await archive.click();
            if (delayed)
              return archive.and(page.locator("button:disabled")).waitFor();
            await page.waitForFunction(
              () =>
                window.gameStateProbe().context.boardViewMode ===
                "historicalView",
            );
          };
          const releaseArchive = async () => {
            extrasGate.resolve();
            await archive.and(page.locator("button:enabled")).waitFor();
          };
          const seats = () =>
            page.evaluate(async () => {
              const board = await import("/src/game/board.ts");
              return [
                board.getPlayerUid(),
                board.getOpponentUid(),
                board.isBoardFlipped(),
              ];
            });
          const assertArchive = async () => {
            const state = await page.evaluate(() => window.gameStateProbe());
            assert.equal(state.selectedMatchId, inviteId);
            if (asHost) assert.equal(await resign.isVisible(), false);
            assert.deepEqual(await seats(), [hostId, guestId, true]);
            const { opponent, player } = state.playerInfo;
            assert.deepEqual(
              [opponent.scoreText, player.scoreText],
              ["3", "5"],
            );
            assert.equal(
              await archive.textContent(),
              opponent.scoreText + player.scoreText,
            );
          };

          if (beforeApproval) await selectArchive();
          await publishNextRematch({ guestMatch: null, approved: true });
          await rounds.nth(2).filter({ hasText: "·" }).waitFor();
          if (!beforeApproval) await selectArchive();
          if (!delayed) await assertArchive();
          if (followLive) {
            await rounds.nth(2).click();
            await assertArchive();
          }
          if (reselect) await selectArchive();
          if (beforeApproval && delayed) await releaseArchive();

          publishMatch({ revision: 2, guestMatch: record("white") });
          await page.waitForFunction(
            () => window.gameStateProbe().context.didConnect,
          );
          if (reselect || (!beforeApproval && !followLive)) {
            if (delayed) await releaseArchive();
            await assertArchive();
            await rounds.nth(2).click();
          }
          const live = await page.evaluate(() => window.gameStateProbe());
          assert.equal(live.selectedMatchId, inviteId + "2");
          assert.equal(live.context.boardViewMode, "activeLive");
          assert.deepEqual(
            await seats(),
            asHost ? [hostId, guestId, true] : [guestId, hostId, false],
          );
          if (asHost) await resign.waitFor();
        },
        {
          ...rematchWithArchive,
          spectator: !asHost,
          holdExtras: Boolean(delayed),
          holdMatchSnapshots: true,
          initialMatch: {
            ...rematchWithArchive.initialMatch,
            hostMatch: { ...record("white"), status: "surrendered" },
          },
          historicalPairs: [
            {
              ...historicalPair,
              ...canonicalScoreMatchPair({ hostColor: "black" }),
            },
          ],
        },
      );
    },
  );
}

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
    let handledMoves = 0;
    await fixture(
      async ({ page, coreSocketsReady, moveAttempts, publishMatch }) => {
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
        assert.equal(moveAttempts.length, 2);
        assert.equal(reads, 1);
      },
      {
        beforeNavigate: (page) => page.clock.install(),
        healthyCoreSockets: true,
        onMove(command) {
          if (++handledMoves === 1)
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

/** @param {import("playwright").Page} page */
function canSendMove(page) {
  return page.evaluate(async (id) => {
    const { matchClient } = await import("/src/connection/connection.ts");
    return matchClient.canSendMove(id);
  }, inviteId);
}

for (const fault of [
  "turn marker",
  "buffered move",
  "revision hint",
  "cursor",
  "actor",
  "full snapshot",
  "surrender",
])
  test(
    `ordered recovery holds input through HTTP repair (${fault})`,
    {
      smoke: ["turn marker", "surrender", "cursor", "buffered move"].includes(
        fault,
      ),
      skip: benchmark,
      timeout: 30_000,
    },
    async () => {
      const first = "l10,5;l9,4";
      const second = "l9,4;l8,5";
      const gap = fault === "buffered move" || fault === "revision hint";
      const hostMatch = whiteOpening(gap ? [first, second] : [first]);
      const terminal = fault === "surrender";
      const guestMatch = record("black");
      if (terminal) guestMatch.status = "surrendered";
      const result = terminal
        ? /** @type {const} */ ({ winner: "white", reason: "surrender" })
        : null;
      const updated = { revision: gap ? 3 : 2, hostMatch, guestMatch };
      await fixture(
        async ({
          page,
          coreSocketsReady,
          publishMatch,
          matchSnapshotGate,
          requests,
          moveAttempts,
        }) => {
          await withinDeadline(coreSocketsReady);
          await page
            .getByRole("button", { name: "Resign", exact: true })
            .waitFor();
          const repairPath = `/invites/${inviteId}/matches/${inviteId}/snapshot`;
          const read = page.waitForRequest(
            (request) =>
              request.method() === "GET" &&
              new URL(request.url()).pathname === repairPath,
          );
          const { revision } = updated;
          if (fault === "revision hint") {
            publishMatch(updated, {
              schemaVersion: 2,
              type: "revision",
              inviteId,
              matchId: inviteId,
              revision,
            });
          } else
            publishMatch(
              updated,
              terminal || fault === "full snapshot"
                ? {
                    type: "snapshot",
                    schemaVersion: 3,
                    snapshot: roundWire(
                      { ...match, ...updated },
                      first + "|",
                      result,
                    ),
                  }
                : {
                    type: "delta",
                    schemaVersion: 3,
                    inviteId,
                    matchId: inviteId,
                    playerId: fault === "actor" ? guestId : hostId,
                    baseRevision: revision - 1,
                    revision,
                    from: gap || fault === "cursor" ? 1 : 0,
                    append: gap
                      ? second
                      : fault === "turn marker"
                        ? first + "|"
                        : first,
                    checkpoint: hostMatch.fen,
                  },
            );
          await withinDeadline(read, 4000);
          assert.equal(await canSendMove(page), false);
          const drainer = '#itemsLayer [data-asset-type="drainer"]';
          assert.equal(
            await page.locator(drainer + '[x="500"][y="1000"]').count(),
            1,
          );
          if (terminal) await assertResultPending(page);
          if (gap || fault === "cursor" || fault === "actor") {
            await page.locator('.board-rect[x="500"][y="1000"]').click();
            await page.locator('.board-rect[x="500"][y="900"]').click();
            assert.equal(
              await page.locator(drainer + '[x="500"][y="1000"]').count(),
              1,
            );
          }
          matchSnapshotGate.resolve();
          await page
            .locator(
              drainer + (gap ? '[x="500"][y="800"]' : '[x="400"][y="900"]'),
            )
            .waitFor({ timeout: 4000 });
          if (terminal)
            await page
              .getByRole("button", { name: "Play Again", exact: true })
              .waitFor({ timeout: 4000 });
          assert.equal(await canSendMove(page), !terminal);
          assert.equal(moveAttempts.length, 0);
          assert.equal(
            requests.filter((request) => request.path === repairPath).length,
            1,
          );
        },
        {
          healthyCoreSockets: true,
          holdMatchSnapshots: true,
          orderedRound: (pair) =>
            roundWire(
              pair,
              present(pair.hostMatch).flatMovesString,
              pair.revision === 2 ? result : null,
            ),
        },
      );
    },
  );

for (const reason of /** @type {const} */ (["surrender", "timer"])) {
  for (const partial of [true, false]) {
    test(
      `ordered recovery preserves a ${partial ? "partial legacy" : "disputed ordered"} ${reason} through an active successor`,
      {
        smoke: reason === "surrender",
        skip: benchmark,
        timeout: 30_000,
      },
      async () => {
        const first = "l10,5;l9,4";
        const hostMatch = whiteOpening([first]);
        const active = { ...match, hostMatch, revision: 2 };
        const guestMatch = record("black");
        if (reason === "surrender") guestMatch.status = "surrendered";
        else guestMatch.timer = { state: "finished" };
        const final = { ...active, guestMatch, revision: 3 };
        const result = {
          reason,
          winner:
            reason === "timer"
              ? /** @type {const} */ ("black")
              : /** @type {const} */ ("white"),
        };
        await fixture(
          async ({ page, coreSocketsReady, publishMatch }) => {
            await withinDeadline(coreSocketsReady);
            await page
              .getByRole("button", { name: "Resign", exact: true })
              .waitFor();
            const repair = await holdMatchRepair(page);
            const bad = roundWire(
              partial ? active : { ...active, guestMatch },
              first + "|",
              partial ? null : result,
            );
            publishMatch(active, {
              type: "snapshot",
              schemaVersion: 3,
              snapshot: bad,
            });
            await withinDeadline(repair.requested, 4000);
            if (partial)
              await repair.respond({ ...active, hostMatch: null, guestMatch });
            await assertResultPending(page);
            const successor = { ...active, revision: 3 };
            const next = await holdMatchRepair(page);
            publishMatch(successor);
            if (!partial) await repair.respond(successor);
            await withinDeadline(next.requested, 4000);
            await assertResultPending(page);
            assert.equal(await canSendMove(page), false);
            publishMatch(final, {
              type: "snapshot",
              schemaVersion: 3,
              snapshot: roundWire(final, first, result),
            });
            await page
              .getByRole("button", { name: "Play Again", exact: true })
              .waitFor({ timeout: 4000 });
            await next.respond(successor);
            assert.equal(await canSendMove(page), false);
          },
          {
            healthyCoreSockets: true,
            orderedRound: (pair) =>
              roundWire(pair, present(pair.hostMatch).flatMovesString),
          },
        );
      },
    );
  }
}

for (const terminal of [false, true])
  test(
    `ordered recovery keeps a confirmed prefix through a conflicting ${terminal ? "ending" : "position"}`,
    { skip: benchmark, timeout: 30000 },
    async () => {
      const first = "l10,5;l9,4";
      const hostMatch = whiteOpening([first, "l9,4;l8,5"]);
      const guestMatch = record("black");
      if (terminal) guestMatch.status = "surrendered";
      const final = { ...match, hostMatch, guestMatch, revision: 2 };
      const result = terminal
        ? /** @type {const} */ ({ winner: "white", reason: "surrender" })
        : null;
      const other = "l10,5;l9,5";
      await fixture(
        async ({ page, coreSocketsReady, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          const drainer = '#itemsLayer [data-asset-type="drainer"]';
          await page.locator(drainer + '[x="400"][y="900"]').waitFor();
          publishMatch(final, {
            schemaVersion: 3,
            type: "snapshot",
            snapshot: roundWire(
              { ...final, hostMatch: whiteOpening([other]) },
              other,
              result,
            ),
          });
          await page
            .locator(drainer + '[x="500"][y="800"]')
            .waitFor({ timeout: 4000 });
          if (terminal)
            await page
              .getByRole("button", { name: "Play Again", exact: true })
              .waitFor({ timeout: 4000 });
          assert.equal(await canSendMove(page), !terminal);
        },
        {
          healthyCoreSockets: true,
          initialMatch: { hostMatch: whiteOpening([first]) },
          orderedRound: (pair) =>
            roundWire(
              pair,
              present(pair.hostMatch).flatMovesString,
              pair.revision === 2 ? result : null,
            ),
        },
      );
    },
  );

for (const ordered of [false, true])
  for (const movesBeforeRepair of [0, 1])
    test(
      `a ${ordered ? "v3" : "v2"} variant repair replaces the visible history and the next command after ${movesBeforeRepair} moves`,
      { ...liveRecovery, smoke: ordered && movesBeforeRepair === 1 },
      async () => {
        const steps = ["l10,5;l9,4", "l9,4;l8,5", "l8,5;l7,4"];
        const opening = whiteOpening(steps.slice(0, movesBeforeRepair));
        const game = new Game({ variant: "SwappedManaRows" });
        const guestMatch = { ...record("black"), fen: game.toFen() };
        const actions = steps.slice(0, movesBeforeRepair + 1);
        for (const input of actions)
          assert.equal(game.playFen(input).kind, "complete");
        const hostMatch = {
          ...record("white"),
          fen: game.toFen(),
          flatMovesString: actions.join("-"),
        };
        const corrected = { ...match, hostMatch, guestMatch, revision: 2 };
        /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").MoveCommand>} */
        const sent = Promise.withResolvers();
        await fixture(
          async ({ page, coreSocketsReady, publishMatch }) => {
            await withinDeadline(coreSocketsReady);
            await page
              .getByRole("button", { name: "Resign", exact: true })
              .waitFor();
            const repair = await holdMatchRepair(page);
            publishMatch(corrected, {
              type: "revision",
              schemaVersion: 2,
              inviteId,
              matchId: inviteId,
              revision: 2,
            });
            const route = await withinDeadline(repair.requested, 4000);
            assert.equal(await canSendMove(page), false);
            await route.fulfill({
              json: {
                ok: true,
                snapshot: ordered
                  ? roundWire(corrected, hostMatch.flatMovesString)
                  : corrected,
              },
            });
            await waitForRevision(page, 2);
            const displayed = await page.evaluate(async (index) => {
              const { getFenForMoveHistoryIndex } =
                await import("/src/game/gameController.ts");
              return [
                getFenForMoveHistoryIndex(0),
                getFenForMoveHistoryIndex(index),
              ];
            }, actions.length);
            assert.deepEqual(displayed, [guestMatch.fen, hostMatch.fen]);
            assert.equal(await canSendMove(page), true);
            const cell = (/** @type {number} */ x, /** @type {number} */ y) =>
              page.locator(`.board-rect[x="${x}"][y="${y}"]`);
            if (movesBeforeRepair) {
              await cell(500, 800).click();
              await cell(400, 700).click();
            } else {
              await cell(400, 900).click();
              await cell(500, 800).click();
            }
            const input = present(steps[actions.length]);
            assert.equal(game.playFen(input).kind, "complete");
            const command = await withinDeadline(sent.promise, 3500);
            assert.equal(command.gameVariant, game.variant);
            assert.equal(command.base, actions.length);
            assert.deepEqual(command.actions, [[input, game.toFen()]]);
          },
          {
            healthyCoreSockets: true,
            initialMatch: { hostMatch: opening },
            orderedRound: (p) =>
              roundWire(p, present(p.hostMatch).flatMovesString),
            onMove: sent.resolve,
          },
        );
      },
    );

for (const fault of ["hint", "turn", "score", "surrender"])
  test(
    `a same-round reconnect verifies both saved positions (${fault})`,
    { ...liveRecovery, smoke: fault === "hint" },
    async () => {
      const first = "l10,5;l9,4";
      const other = "l10,5;l9,5";
      const ending = fault === "surrender";
      const revision = fault === "score" ? 3 : 2;
      const guestMatch = record("black");
      if (ending) guestMatch.status = "surrendered";
      const pair = {
        ...match,
        revision: 2,
        hostMatch: whiteOpening([first]),
        guestMatch,
      };
      const result = ending
        ? /** @type {const} */ ({ winner: "white", reason: "surrender" })
        : fault === "score"
          ? /** @type {const} */ ({ winner: "white", reason: "score" })
          : null;
      await fixture(
        async ({
          page,
          coreSocketsReady,
          publishMatch,
          reconnectHost,
          moveAttempts,
        }) => {
          await withinDeadline(coreSocketsReady);
          await page
            .getByRole("button", { name: "Resign", exact: true })
            .waitFor();
          const repairing = page.waitForRequest(
            "**/matches/" + inviteId + "/snapshot",
            { timeout: 4000 },
          );
          publishMatch(
            pair,
            fault === "hint"
              ? {
                  type: "revision",
                  schemaVersion: 2,
                  inviteId,
                  matchId: inviteId,
                  revision: 2,
                }
              : {
                  schemaVersion: 3,
                  type: "snapshot",
                  snapshot: roundWire(
                    pair,
                    fault === "score" ? first : first + "|",
                    result,
                  ),
                },
          );
          await repairing;
          assert.equal(await canSendMove(page), false);
          await reconnectHost({
            ...pair,
            revision,
            guestMatch: { ...guestMatch, fen: whiteOpening([other]).fen },
          });
          assert.equal(await canSendMove(page), false);
          if (result) await assertResultPending(page);
          const corrected = {
            ...pair,
            revision,
            hostMatch: whiteOpening([other]),
          };
          publishMatch(corrected);
          await waitForRevision(page, revision);
          await page
            .locator(
              '#itemsLayer [data-asset-type="drainer"][x="500"][y="900"]',
            )
            .waitFor({ timeout: 4000 });
          if (ending)
            await page
              .getByRole("button", { name: "Play Again", exact: true })
              .waitFor({ timeout: 4000 });
          assert.equal(await canSendMove(page), !ending);
          assert.equal(moveAttempts.length, 0);
        },
        {
          healthyCoreSockets: true,
          holdMatchSnapshots: true,
          orderedRound: (pair) =>
            pair.revision === 1 ? roundWire(pair, "") : undefined,
        },
      );
    },
  );

for (const reconnect of [false, true])
  test(
    `a broken terminal checkpoint preserves the confirmed result on ${reconnect ? "reconnect" : "the live socket"}`,
    { ...liveRecovery, smoke: false },
    async () => {
      const first = "l10,5;l9,4";
      const other = "l10,5;l9,5";
      const final = {
        ...match,
        revision: 2,
        hostMatch: whiteOpening([other]),
        guestMatch: {
          ...record("black"),
          status: /** @type {const} */ ("surrendered"),
        },
      };
      const invalid = {
        ...final,
        revision: 3,
        hostMatch: whiteOpening([first]),
      };
      await fixture(
        async ({ page, coreSocketsReady, publishMatch, reconnectHost }) => {
          await withinDeadline(coreSocketsReady);
          publishMatch(final);
          const again = page.getByRole("button", {
            name: "Play Again",
            exact: true,
          });
          await again.waitFor({ timeout: 4000 });
          const repair = await holdMatchRepair(page);
          if (reconnect) await reconnectHost(invalid);
          else publishMatch(invalid);
          await withinDeadline(repair.requested, 4000);
          assert.equal(
            await page.evaluate(async () => {
              const { matchClient } =
                await import("/src/connection/connection.ts");
              return matchClient.isAwaitingMatchResult();
            }),
            false,
          );
          assert.equal(await again.isVisible(), true);
          await repair.respond({ ...final, revision: 3 });
          await waitForRevision(page, 3);
          assert.equal(await again.isVisible(), true);
        },
        {
          healthyCoreSockets: true,
          orderedRound: (pair) =>
            pair.revision === 1
              ? roundWire(pair, "")
              : roundWire(pair, other, {
                  winner: "white",
                  reason: "surrender",
                }),
        },
      );
    },
  );

const conflictingOpening = {
  hostMatch: record("white"),
  guestMatch: {
    ...record("black"),
    fen: new Game({ variant: "SwappedManaRows" }).toFen(),
  },
};

test(
  "a conflicting opening on bootstrap requests a repair and accepts a verified pair at the same revision",
  { ...liveRecovery, smoke: false },
  async () => {
    await fixture(
      async ({ page, bootstrapGate, coreSocketsReady }) => {
        const read = await holdMatchRepair(page);
        bootstrapGate.resolve();
        await withinDeadline(coreSocketsReady);
        await withinDeadline(read.requested, 4000);
        assert.equal(await canSendMove(page), false);
        await read.respond(match);
        await page
          .getByRole("button", { name: "Resign", exact: true })
          .waitFor({ timeout: 4000 });
        assert.equal(await canSendMove(page), true);
      },
      {
        healthyCoreSockets: true,
        holdBootstrap: true,
        initialMatch: conflictingOpening,
      },
    );
  },
);

for (const { opening, update } of [
  { opening: "an incomplete", update: { guestMatch: null } },
  { opening: "a conflicting", update: conflictingOpening },
])
  for (const ordered of [true, false])
    test(
      `${opening} opening holds input until a same-revision ${ordered ? "ordered" : "legacy"} surrender arrives`,
      { ...liveRecovery, smoke: false },
      async () => {
        await fixture(
          async ({ page, coreSocketsReady, publishMatch }) => {
            await withinDeadline(coreSocketsReady);
            const read = await holdMatchRepair(page);
            publishMatch({ revision: 2, ...update });
            await withinDeadline(read.requested, 4000);
            assert.equal(await canSendMove(page), false);
            const final = {
              ...match,
              revision: 2,
              hostMatch: {
                ...record("white"),
                status: /** @type {const} */ ("surrendered"),
              },
            };
            if (ordered)
              publishMatch(final, {
                type: "snapshot",
                schemaVersion: 3,
                snapshot: roundWire(final, "", {
                  winner: "black",
                  reason: "surrender",
                }),
              });
            else await read.respond(final);
            await page
              .getByRole("button", { name: "Play Again", exact: true })
              .waitFor({ timeout: 4000 });
            assert.equal(await canSendMove(page), false);
            if (ordered) await read.respond(final);
          },
          {
            healthyCoreSockets: true,
            orderedRound: (pair) =>
              pair.revision === 1 ? roundWire(pair, "") : undefined,
          },
        );
      },
    );

for (const ordered of [true, false])
  for (const terminal of [true, false])
    test(
      `a verified ${ordered ? "ordered" : "legacy"} pair replaces a conflicting partial ${terminal ? "surrender" : "position"} at the same revision`,
      { ...liveRecovery, smoke: false },
      async () => {
        const first = "l10,5;l9,4";
        const hostMatch = whiteOpening([first, "l9,4;l8,5"]);
        const guestMatch = record("black");
        const conflict = whiteOpening(["l10,5;l9,5"]);
        if (terminal) {
          guestMatch.status = "surrendered";
          conflict.status = "surrendered";
        }
        const final = { ...match, revision: 2, hostMatch, guestMatch };
        const result = terminal
          ? /** @type {const} */ ({ winner: "white", reason: "surrender" })
          : null;
        await fixture(
          async ({ page, coreSocketsReady, publishMatch }) => {
            await withinDeadline(coreSocketsReady);
            const read = await holdMatchRepair(page);
            publishMatch({
              revision: 2,
              hostMatch: conflict,
              guestMatch: null,
            });
            await withinDeadline(read.requested, 4000);
            assert.equal(await canSendMove(page), false);
            if (terminal) await assertResultPending(page);
            if (ordered)
              publishMatch(final, {
                type: "snapshot",
                schemaVersion: 3,
                snapshot: roundWire(final, hostMatch.flatMovesString, result),
              });
            else await read.respond(final);
            await page
              .locator(
                '#itemsLayer [data-asset-type="drainer"][x="500"][y="800"]',
              )
              .waitFor({ timeout: 4000 });
            if (terminal)
              await page
                .getByRole("button", { name: "Play Again", exact: true })
                .waitFor({ timeout: 4000 });
            assert.equal(await canSendMove(page), !terminal);
            if (ordered) await read.respond(final);
          },
          {
            healthyCoreSockets: true,
            initialMatch: { hostMatch: whiteOpening([first]) },
            orderedRound: (pair) =>
              roundWire(
                pair,
                present(pair.hostMatch).flatMovesString,
                pair.revision === 1 ? null : result,
              ),
          },
        );
      },
    );

for (const ordered of [false, true])
  test(
    ordered
      ? "a legacy unsealed read clears an old finish after an ordered welcome"
      : "an old finished marker without a guest waits for room confirmation before restoring a playable board",
    {
      smoke: ordered,
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      const scope = {
        loginUid: hostId,
        playerId: hostId,
        inviteId,
        matchId: inviteId,
      };
      const key = moveDeliveryStorageKey(scope);
      const previous = whiteOpening(["l10,5;l9,4"]);
      const saved = JSON.stringify({
        version: 1,
        scope,
        pending: [],
        finished: true,
        confirmed: {
          fen: previous.fen,
          flatMovesString: previous.flatMovesString,
        },
      });
      const checked = deferred();
      const allow = deferred();
      await fixture(
        async ({ page }) => {
          await withinDeadline(checked.promise, 5000);
          try {
            assert.equal(await canSendMove(page), false);
          } finally {
            allow.resolve();
          }
          await page.waitForFunction(
            (key) => sessionStorage.getItem(key) === null,
            key,
            { timeout: 5000 },
          );
          assert.equal(await canSendMove(page), true);
          await assertBoardAcceptsInput(page);
        },
        {
          ...(ordered && { orderedRound: (pair) => roundWire(pair, "") }),
          healthyCoreSockets: true,
          sessionMode: "restored",
          beforeNavigate: async (page) => {
            await page.addInitScript(
              ({ key, saved }) => sessionStorage.setItem(key, saved),
              { key, saved },
            );
            await page.route(
              `**/invites/${inviteId}/matches/${inviteId}/snapshot?checkResult=1`,
              async (route) => {
                checked.resolve();
                await allow.promise;
                await route.fulfill({
                  json: { ok: true, snapshot: bootstrap.match, unsealed: true },
                });
              },
            );
          },
        },
      );
    },
  );

test(
  "a rejected undo stays blocked across a stale reload and recovers only the acknowledged opening",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    const input = "l10,5;l9,5";
    const opening = whiteOpening([input]);
    const key = moveDeliveryStorageKey({
      loginUid: hostId,
      inviteId,
      matchId: inviteId,
      playerId: hostId,
    });
    let handledActions = 0;
    const sent = deferred();
    await fixture(
      async ({ page, coreSocketsReady, moveAttempts }) => {
        const attemptedActions = () =>
          moveAttempts.map(({ actions }) => actions.map(([move]) => move));
        await withinDeadline(coreSocketsReady);
        await assertBoardAcceptsInput(page);
        await page.locator('.board-rect[x="500"][y="900"]').click();
        await withinDeadline(sent.promise);
        await page.waitForFunction((key) => !sessionStorage.getItem(key), key);
        await Promise.all([
          page.waitForResponse(`**/invites/${inviteId}/bootstrap*`),
          page.getByRole("button", { name: "Undo", exact: true }).click(),
        ]);
        const repair = await holdMatchRepair(page);
        await page.reload({ waitUntil: "commit" });
        await withinDeadline(repair.requested, 5000);
        const playable = () =>
          page.evaluate(async (id) => {
            const { matchClient } =
              await import("/src/connection/connection.ts");
            return matchClient.canSendMove(id);
          }, inviteId);
        assert.equal(await playable(), false);
        assert.equal(handledActions, 2);
        assert.deepEqual(attemptedActions(), [[input], ["z"]]);
        await repair.respond({ revision: 2, hostMatch: opening });
        await page
          .locator('#itemsLayer [data-asset-type="drainer"][x="500"][y="900"]')
          .waitFor({ timeout: 4000 });
        assert.equal(await playable(), true);
        assert.deepEqual(attemptedActions(), [[input], ["z"]]);
        assert.equal(
          await page.evaluate((key) => sessionStorage.getItem(key), key),
          null,
        );
      },
      {
        healthyCoreSockets: true,
        onMove(command) {
          handledActions += command.actions.length;
          if (handledActions > 1)
            return {
              ok: false,
              error: "failed-precondition",
              message: "match-move-illegal",
            };
          sent.resolve();
          return {
            ok: true,
            inviteId,
            matchId: inviteId,
            actorUid: hostId,
            outcome: "applied",
          };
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
              const { matchClient } =
                await import("/src/connection/connection.ts");
              const { didClickClaimVictoryByTimerButton } =
                await import("/src/game/gameController.ts");
              const finishMatch = matchClient.finishMatch.bind(matchClient);
              let completions = 0;
              matchClient.finishMatch = () => {
                completions++;
                return finishMatch();
              };
              /** @type {PromiseWithResolvers<{ok: true}>} */
              const reply = Promise.withResolvers();
              matchClient.claimVictoryByTimer = () => reply.promise;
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
