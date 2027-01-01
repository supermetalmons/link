import assert from "node:assert/strict";
import { browserTest as test } from "./support/browserTest.ts";
import {
  bootstrap,
  deferred,
  fen,
  guestId,
  hostId,
  inviteId,
  jsonRecord,
  match,
  metadata,
  present,
  record,
  viewer,
  withinDeadline,
} from "./support/gameData.ts";
import { benchmark, fixture } from "./support/gameFixture.ts";
import {
  assertBoardAcceptsInput,
  canWagerInCurrentGame,
  installGameStateProbe,
  rateLimitedBootstrap,
  readReplacementState,
  revokeNextRefresh,
  waitForSilentRetry,
} from "./support/gameActions.ts";
import {
  historicalPair,
  holdMatchRepair,
  rematchWithArchive,
  timerMatch,
  whiteOpening,
} from "./support/matchScenarios.ts";
import { canonicalProfile } from "./fixtures/canonicalData.mjs";
import { canonicalScoreMatchPair } from "./fixtures/completedMatchPair.mjs";

/** @param {import("playwright").Page} page */
async function revokeLoadingSession(page) {
  await revokeNextRefresh(page);
  await page.evaluate(async () => {
    const { sessionAuth } = await import("/src/session/sessionAuth.ts");
    const user = sessionAuth.currentUser;
    if (!user) throw new Error("missing initial login");
    try {
      await user.getIdToken(true);
    } catch (error) {
      if (
        sessionAuth.currentUser !== user &&
        error instanceof Error &&
        "code" in error &&
        error.code === "session-revoked"
      )
        return;
      throw error;
    }
    throw new Error("expected the fixture session to be revoked");
  });
}

for (const { state, optimistic, blackHost, spectator } of [
  { state: "after an optimistic move", optimistic: true },
  { state: "on the opponent's turn", blackHost: true },
  { state: "while watching", spectator: true },
]) {
  test(
    `a replacement spectator receives live moves without input when the session is revoked ${state}`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      const sent = deferred();
      await fixture(
        async ({
          page,
          coreSocketsReady,
          nextMatchSocket,
          moveAttempts,
          publishMatch,
          requests,
          resources,
        }) => {
          await withinDeadline(coreSocketsReady);
          const drainer = (/** @type {number} */ x, /** @type {number} */ y) =>
            page.locator(
              `#itemsLayer [data-asset-type="drainer"][x="${x}"][y="${y}"]`,
            );
          if (optimistic) {
            await assertBoardAcceptsInput(page);
            await page.locator('.board-rect[x="400"][y="900"]').click();
            await withinDeadline(sent.promise, 3000);
            await drainer(400, 900).waitFor();
          } else {
            await page
              .getByRole("button", {
                name: blackHost ? "Resign" : "Watching",
                exact: true,
              })
              .waitFor();
            await drainer(500, blackHost ? 0 : 1000).waitFor();
          }
          const url = page.url();
          const spectatorUid = "w".repeat(28);
          const ready = nextMatchSocket(spectatorUid);
          await revokeLoadingSession(page);
          await withinDeadline(ready, 3000);
          await page.getByRole("button", { name: "Watching" }).waitFor();
          assert.equal(page.url(), url);
          const recovered = await readReplacementState(page);
          assert.equal(recovered.uid, spectatorUid);
          assert.equal(recovered.loginUid, spectatorUid);
          assert.equal(recovered.context.canWrite, false);
          assert.equal(await drainer(500, 1000).count(), 1);
          assert.equal(await drainer(400, 900).count(), 0);
          for (const name of [
            "Undo",
            "Bot",
            "Resign",
            "Timer",
            "Voice Reaction",
          ])
            assert.equal(
              await page.getByRole("button", { name, exact: true }).count(),
              0,
            );
          const opening = whiteOpening(["l10,5;l9,5"]);
          publishMatch({
            revision: 2,
            ...(blackHost ? { guestMatch: opening } : { hostMatch: opening }),
          });
          await drainer(500, 900).waitFor({ timeout: 3000 });
          assert.equal(moveAttempts.length, optimistic ? 1 : 0);
          assert.ok(
            !resources.some((path) => path.endsWith("/automoveWorker.ts")),
          );
          assert.ok(
            !requests.some(
              ({ path }) =>
                path === "/invites/join" || path === "/matches/move",
            ),
          );
        },
        {
          healthyCoreSockets: true,
          spectator: !!spectator,
          ...(blackHost
            ? {
                initialMetadata: { hostColor: "black" },
                initialMatch: {
                  hostMatch: record("black"),
                  guestMatch: record("white"),
                },
              }
            : {}),
          onMove: () => sent.resolve(),
        },
      );
    },
  );
}

test(
  "live moves reach both tabs, the remaining tab after close, and a returning tab",
  {
    smoke: true,
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    await fixture(
      async ({
        page,
        context,
        coreSocketsReady,
        nextMatchSocket,
        publishMatch,
        sockets,
        requests,
      }) => {
        /** @param {import("playwright").Page} tab @param {number} x @param {number} y */
        const drainer = (tab, x, y) =>
          tab
            .locator(
              `#itemsLayer [data-asset-type="drainer"][x="${x}"][y="${y}"]`,
            )
            .waitFor({ timeout: 3000 });
        await withinDeadline(coreSocketsReady);
        await drainer(page, 500, 1000);
        const { sessionId } = await readReplacementState(page);
        const openTab = async () => {
          const tab = await context.newPage();
          const ready = nextMatchSocket();
          await tab.goto(page.url(), { waitUntil: "commit" });
          await withinDeadline(ready);
          assert.equal((await readReplacementState(tab)).sessionId, sessionId);
          return tab;
        };
        const other = await openTab();
        await drainer(other, 500, 1000);
        const moves = ["l10,5;l9,4", "l9,4;l8,5", "l8,5;l7,4"];
        publishMatch({
          revision: 2,
          hostMatch: whiteOpening(moves.slice(0, 1)),
        });
        await Promise.all([drainer(page, 400, 900), drainer(other, 400, 900)]);
        await other.close();
        publishMatch({
          revision: 3,
          hostMatch: whiteOpening(moves.slice(0, 2)),
        });
        await drainer(page, 500, 800);
        const returning = await openTab();
        await drainer(returning, 500, 800);
        publishMatch({ revision: 4, hostMatch: whiteOpening(moves) });
        await Promise.all([
          drainer(page, 400, 700),
          drainer(returning, 400, 700),
        ]);
        assert.equal(
          sockets.filter((url) => new URL(url).pathname.endsWith("/live"))
            .length,
          3,
        );
        assert.ok(
          !requests.some(
            ({ path }) =>
              path.endsWith("/snapshot") || path.endsWith("/bootstrap"),
          ),
        );
      },
      {
        sessionMode: "restored",
        healthyCoreSockets: true,
        holdMatchSnapshots: true,
        spectator: true,
        initialSessionGame: {
          ...bootstrap,
          viewer: { ...viewer, role: "watch", actorUid: null },
        },
      },
    );
  },
);

test(
  "both tabs recover as spectators when a revoked session clears before its replacement arrives",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({
        page,
        context,
        coreSocketsReady,
        nextMatchSocket,
        requests,
      }) => {
        await withinDeadline(coreSocketsReady);
        const other = await context.newPage();
        const ready = nextMatchSocket();
        await other.goto(page.url(), { waitUntil: "commit" });
        await withinDeadline(ready);
        for (const tab of [page, other])
          await tab
            .getByRole("button", { name: "Resign", exact: true })
            .waitFor();
        const initial = await readReplacementState(page);
        assert.equal(
          (await readReplacementState(other)).sessionId,
          initial.sessionId,
        );

        const requested = deferred();
        const release = deferred();
        await page.route("**/auth/session/anonymous*", async (route) => {
          if (route.request().method() === "POST") {
            requested.resolve();
            await release.promise;
          }
          await route.fallback();
        });
        const spectatorUid = "w".repeat(28);
        const replacementReady = nextMatchSocket(spectatorUid);
        try {
          await revokeLoadingSession(page);
          await withinDeadline(requested.promise, 3000);
          const detached = await other.evaluateHandle(async () => {
            const { sessionAuth } = await import("/src/session/sessionAuth.ts");
            const { connection } =
              await import("/src/connection/connection.ts");
            return () =>
              sessionAuth.currentUser === null &&
              connection.getActiveContextSnapshot() === null;
          });
          await other.waitForFunction((check) => check(), detached);
        } finally {
          release.resolve();
        }

        await withinDeadline(replacementReady, 3000);
        const sessionIds = await Promise.all(
          [page, other].map(async (tab) => {
            await tab
              .getByRole("button", { name: "Watching" })
              .waitFor({ timeout: 3000 });
            const recovered = await readReplacementState(tab);
            assert.equal(recovered.uid, spectatorUid);
            assert.equal(recovered.loginUid, spectatorUid);
            assert.equal(recovered.context.canWrite, false);
            assert.notEqual(recovered.sessionId, initial.sessionId);
            return recovered.sessionId;
          }),
        );
        assert.equal(sessionIds[0], sessionIds[1]);
        assert.equal(
          requests.filter(({ path }) => path === "/auth/session/anonymous")
            .length,
          1,
        );
        assert.ok(!requests.some(({ path }) => path === "/invites/join"));
      },
      { sessionMode: "restored", healthyCoreSockets: true },
    );
  },
);

test(
  "a detached spectator recovers live updates when the sign-in role lookup exhausts retries",
  {
    smoke: true,
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({
        page,
        coreSocketsReady,
        nextMatchSocket,
        publishMatch,
        requests,
      }) => {
        await withinDeadline(coreSocketsReady);
        await page.getByRole("button", { name: "Watching" }).waitFor();
        const initial = await readReplacementState(page);
        const ready = nextMatchSocket();
        await page.evaluate(async () => {
          const { connection } = await import("/src/connection/connection.ts");
          connection.detachFromMatchSession();
          void connection.seeIfFreshlySignedInProfileIsOneOfThePlayers();
        });
        await withinDeadline(ready);
        assert.equal(
          requests.filter(({ path }) => path === "/invites/role/read").length,
          3,
        );
        const recovered = await readReplacementState(page);
        assert.equal(recovered.sessionId, initial.sessionId);
        assert.equal(recovered.loginUid, initial.loginUid);
        publishMatch({ revision: 2, hostMatch: whiteOpening(["l10,5;l9,5"]) });
        await page
          .locator('#itemsLayer [data-asset-type="drainer"][x="500"][y="900"]')
          .waitFor({ timeout: 3000 });
        assert.equal(
          await page.getByRole("button", { name: "Watching" }).count(),
          1,
        );
        assert.ok(!requests.some(({ path }) => path === "/invites/join"));
      },
      {
        healthyCoreSockets: true,
        spectator: true,
        holdExtras: false,
        inviteId: "auto_role_recovery",
      },
    );
  },
);

test(
  "a failed switch from spectator to guest shows the reload message",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady }) => {
        await withinDeadline(coreSocketsReady);
        const watching = page.getByRole("button", { name: "Watching" });
        await watching.waitFor();
        const headers = { "Access-Control-Allow-Origin": "*" };
        const guest = { ...viewer, role: "guest", actorUid: guestId };
        await page.route(`**/invites/${inviteId}/metadata`, (route) =>
          route.fulfill({
            headers,
            json: { ok: true, snapshot: metadata, viewer: guest },
          }),
        );
        await page.route(`**/invites/${inviteId}/bootstrap*`, (route) =>
          route.fulfill({
            status: 409,
            headers,
            json: {
              ok: false,
              error: "failed-precondition",
              message: "match-invalid",
            },
          }),
        );
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
        await page
          .getByText("Couldn't load this game. Reload to try again.", {
            exact: true,
          })
          .waitFor({ timeout: 3_000 });
        assert.equal(await watching.count(), 0);
      },
      { spectator: true, healthyCoreSockets: true, holdExtras: false },
    );
  },
);

const scoredArchive = {
  ...rematchWithArchive,
  historicalPairs: [
    { ...historicalPair, ...canonicalScoreMatchPair({ hostColor: "black" }) },
  ],
};

test(
  "rematch approval refreshes the archived opponent's profile on the same connection",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    const host = canonicalProfile({ id: "host", username: "Alice" });
    let guest = canonicalProfile({
      id: "guest",
      username: "Bob",
      rating: 1715,
      eth: "0x" + "2".repeat(40),
    });
    let guestLookups = 0;
    await fixture(
      async ({
        page,
        coreSocketsReady,
        sockets,
        approvePendingRematch,
        publishMatch,
        publishMetadata,
      }) => {
        await withinDeadline(coreSocketsReady);
        const originalSockets = [...sockets];
        await page
          .getByRole("button", { name: "End Match", exact: true })
          .waitFor();
        await page
          .getByRole("group", { name: "Rematch series" })
          .getByRole("button")
          .first()
          .click();
        const preview = page.getByText("Bob • 1715", { exact: true });
        const card = page.locator('[data-shiny-card="true"]');
        await preview.click({ timeout: 5_000 });
        await card
          .getByText("1715", { exact: true })
          .waitFor({ timeout: 5_000 });
        await preview.click();
        await card.waitFor({ state: "hidden" });
        assert.equal(guestLookups, 1);

        guest = { ...guest, username: "Robert", rating: 1725, nonce: 1 };
        approvePendingRematch();
        publishMatch({});
        publishMetadata({});
        await page
          .getByRole("button", { name: "Resign", exact: true })
          .waitFor();
        await page
          .getByText("Robert • 1725", { exact: true })
          .waitFor({ timeout: 5_000 });
        assert.equal(guestLookups, 2);
        assert.deepEqual(sockets, originalSockets);
      },
      {
        ...scoredArchive,
        pendingRematch: true,
        initialMetadata: { hostColor: "black" },
        beforeNavigate: async (page) => {
          await page.route("**/profiles/lookup", (route) => {
            const { id } = route.request().postDataJSON();
            if (id === guestId) guestLookups++;
            else if (id !== hostId) return route.fallback();
            return route.fulfill({
              headers: { "Access-Control-Allow-Origin": "*" },
              json: { ok: true, profile: id === guestId ? guest : host },
            });
          });
        },
      },
    );
  },
);

/** @type {import("./support/gameData.ts").Metadata} */
const nextRoundMetadata = {
  ...metadata,
  ...scoredArchive.initialMetadata,
  revision: 2,
  hostRematches: { state: "open", indices: [1, 2] },
  guestRematches: { state: "open", indices: [1, 2] },
};

const nextRoundMatch = {
  ...match,
  matchId: inviteId + "2",
  revision: 3,
  hostMatch: record("black"),
  guestMatch: record("white"),
};

/** @param {import("playwright").Page} page */
function seats(page) {
  return page.evaluate(async () => {
    const board = await import("/src/game/board.ts");
    return [
      board.getPlayerUid(),
      board.getOpponentUid(),
      board.isBoardFlipped(),
    ];
  });
}

/**
 * @param {import("playwright").Page} page
 * @param {import("./support/gameData.ts").Metadata} snapshot
 * @param {string} matchId
 * @param {"white" | "black"} color
 */
async function switchToGuest(page, snapshot, matchId, color) {
  const headers = { "Access-Control-Allow-Origin": "*" };
  const guest = { ...viewer, role: "guest", actorUid: guestId };
  await page.route(`**/invites/${inviteId}/metadata`, (route) =>
    route.fulfill({
      headers,
      json: { ok: true, snapshot, viewer: guest },
    }),
  );
  await page.route(`**/invites/${inviteId}/bootstrap*`, (route) =>
    route.fulfill({
      headers,
      json: {
        ...bootstrap,
        metadata: snapshot,
        viewer: guest,
        match: {
          ...match,
          matchId,
          revision: 2,
          hostMatch: null,
          guestMatch: record(color),
        },
      },
    }),
  );
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
}

/** @param {import("playwright").Page} page */
async function openArchiveWithProfiles(page) {
  await installGameStateProbe(page);
  await page
    .getByRole("group", { name: "Rematch series" })
    .getByRole("button")
    .first()
    .click();
  await page.waitForFunction(
    () => window.gameStateProbe().context.boardViewMode === "historicalView",
  );
  await page.evaluate(
    async (profiles) => {
      const { didGetPlayerProfile } = await import("/src/game/board.ts");
      for (const [uid, profile] of Object.entries(profiles))
        didGetPlayerProfile(profile, uid, false);
    },
    {
      [hostId]: canonicalProfile({
        id: "host",
        username: "Alice",
        eth: "0x" + "1".repeat(40),
      }),
      [guestId]: canonicalProfile({
        id: "guest",
        username: "Bob",
        eth: "0x" + "2".repeat(40),
      }),
    },
  );
}

/** @param {import("playwright").Page} page */
async function archiveProfileLinks(page) {
  const { selectedMatchId, playerInfo } = await page.evaluate(() =>
    window.gameStateProbe(),
  );
  assert.equal(selectedMatchId, inviteId);
  return [
    playerInfo.player.profileMetadataIsOpponent,
    playerInfo.opponent.profileMetadataIsOpponent,
  ];
}

/** @param {import("playwright").Page} page */
async function switchToGuestInNextRound(page) {
  const next = nextRoundMatch.matchId;
  const repair = await holdMatchRepair(page, next);
  await switchToGuest(page, nextRoundMetadata, next, "white");
  await withinDeadline(repair.requested);
  return async () => {
    await repair.respond(nextRoundMatch);
    await page.waitForFunction(
      () => window.gameStateProbe().context.didConnect,
    );
  };
}

for (const source of ["spectator", "host", "archive", "archive-early"]) {
  const earlyReturn = source === "archive-early";
  const archive = source === "archive" || earlyReturn;
  const spectator = source !== "host";
  test(
    archive
      ? `a spectator becoming the guest keeps archive seats and returns to live play ${earlyReturn ? "before" : "after"} the host record arrives`
      : `a ${source} switching to guest waits for the host record before gaining player controls`,
    {
      skip: benchmark || (archive && Boolean(process.env.MONS_LOADING_BUILD)),
      timeout: 60_000,
    },
    async () => {
      await fixture(
        async ({ page, coreSocketsReady, nextMatchSocket, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          const previous = page.getByRole("button", {
            name: spectator ? "Watching" : "Timer",
            exact: true,
          });
          const resign = page.getByRole("button", {
            name: "Resign",
            exact: true,
          });
          const voice = page.getByRole("button", { name: "Voice Reaction" });
          await previous.waitFor();
          const rounds = page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button");
          const checkArchive = async () => {
            assert.deepEqual(await seats(page), [hostId, guestId, true]);
            assert.equal(await rounds.first().textContent(), "35");
          };
          if (archive) {
            await openArchiveWithProfiles(page);
            assert.deepEqual(await archiveProfileLinks(page), [false, true]);
            await checkArchive();
          }
          const ready = nextMatchSocket();
          await switchToGuest(
            page,
            archive
              ? { ...metadata, ...scoredArchive.initialMetadata }
              : metadata,
            archive ? inviteId + "1" : inviteId,
            "black",
          );
          await withinDeadline(ready);
          await previous.waitFor({ state: "hidden" });
          assert.equal(
            await page.getByRole("button", { name: /^(Bot|Undo)$/ }).count(),
            0,
          );
          assert.equal(await resign.count(), 0);
          assert.equal(await voice.count(), 0);
          if (!process.env.MONS_LOADING_BUILD)
            assert.equal(await canWagerInCurrentGame(page), false);
          if (archive) {
            await checkArchive();
            assert.deepEqual(await archiveProfileLinks(page), [false, null]);
            if (earlyReturn) {
              await rounds.nth(1).click();
            }
          }
          if ((!archive || earlyReturn) && !process.env.MONS_LOADING_BUILD)
            assert.deepEqual(await seats(page), [hostId, guestId, false]);
          publishMatch({
            revision: 3,
            hostMatch: spectator ? record("white") : timerMatch().hostMatch,
          });
          await voice.waitFor();
          assert.equal(await voice.isEnabled(), true);
          if (archive) {
            await page.waitForFunction(
              () => window.gameStateProbe().context.didConnect,
            );
            if (!earlyReturn) {
              await checkArchive();
              await page.route(`**/invites/${inviteId}/reactions`, (route) =>
                route.fulfill({ json: { ok: true } }),
              );
              await voice.click();
              await page
                .getByRole("button", { name: "yo", exact: true })
                .click();
              const { player, opponent } = await page.evaluate(
                async ({ hostId, matchId }) => {
                  const { didReceiveInviteReactionUpdate } =
                    await import("/src/game/gameController.ts");
                  didReceiveInviteReactionUpdate(
                    {
                      matchId,
                      uuid: crypto.randomUUID(),
                      kind: "gg",
                      variation: 1,
                    },
                    hostId,
                  );
                  return window.gameStateProbe().playerInfo;
                },
                { hostId, matchId: inviteId + "1" },
              );
              assert.match(player.nameReactionText, /gg$/);
              assert.match(opponent.nameReactionText, /yo$/);
              assert.match(player.nameText, /^Alice/);
              assert.equal(player.profileMetadataIsOpponent, false);
              assert.match(opponent.nameText, /^Bob/);
              assert.equal(opponent.profileMetadataIsOpponent, null);
              await rounds.nth(1).click();
            }
            const { player, opponent } = await page.evaluate(
              () => window.gameStateProbe().playerInfo,
            );
            assert.match(player.nameText, /^Bob/);
            assert.equal(player.profileMetadataIsOpponent, null);
            assert.match(opponent.nameText, /^Alice/);
            assert.equal(opponent.profileMetadataIsOpponent, true);
          }
          if (!process.env.MONS_LOADING_BUILD)
            assert.deepEqual(await seats(page), [guestId, hostId, true]);
          await resign.waitFor();
          assert.equal(await resign.isEnabled(), true);
          if (!process.env.MONS_LOADING_BUILD)
            assert.equal(await canWagerInCurrentGame(page), true);
        },
        {
          spectator,
          initialSessionUid: "s".repeat(28),
          initialMatch: spectator ? {} : timerMatch(),
          ...(archive && scoredArchive),
          healthyCoreSockets: true,
          holdMatchSnapshots: true,
          holdExtras: false,
        },
      );
    },
  );
}

test(
  "an open archive switches profile links when the host becomes the guest in a new round",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady }) => {
        await withinDeadline(coreSocketsReady);
        await openArchiveWithProfiles(page);
        assert.deepEqual(await archiveProfileLinks(page), [null, true]);
        const finishSwitch = await switchToGuestInNextRound(page);
        assert.deepEqual(await archiveProfileLinks(page), [false, null]);
        await finishSwitch();
        assert.deepEqual(await archiveProfileLinks(page), [false, null]);
        assert.deepEqual(await seats(page), [hostId, guestId, true]);
      },
      {
        ...scoredArchive,
        initialSessionUid: "s".repeat(28),
        holdMatchSnapshots: true,
      },
    );
  },
);

test(
  "an archive opened while switching roles and rounds credits the host's victory to the host",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady }) => {
        await withinDeadline(coreSocketsReady);
        await installGameStateProbe(page);
        const finishSwitch = await switchToGuestInNextRound(page);
        await page
          .getByRole("group", { name: "Rematch series" })
          .getByRole("button")
          .first()
          .click();
        await page.waitForFunction(
          () =>
            window.gameStateProbe().context.boardViewMode === "historicalView",
        );
        const checkWinner = async () => {
          const { playerInfo, selectedMatchId } = await page.evaluate(() =>
            window.gameStateProbe(),
          );
          assert.equal(selectedMatchId, inviteId);
          assert.deepEqual(await seats(page), [guestId, hostId, false]);
          assert.equal(playerInfo.player.scoreText, "3");
          assert.equal(playerInfo.opponent.scoreText, "5");
          assert.equal(playerInfo.opponent.endOfGameMarker, "victory");
        };
        await checkWinner();
        await finishSwitch();
        await checkWinner();
      },
      { ...scoredArchive, spectator: true, holdMatchSnapshots: true },
    );
  },
);

for (const timing of ["before", "after"]) {
  test(
    `an archive selected during rematch loading keeps its seats if it arrives ${timing} the host reconnects as guest`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      await fixture(
        async ({ page, coreSocketsReady, extrasGate, publishNextRematch }) => {
          await withinDeadline(coreSocketsReady);
          await installGameStateProbe(page);
          const rounds = page
            .getByRole("group", { name: "Rematch series" })
            .getByRole("button");
          const archive = rounds.first();
          const state = () => page.evaluate(() => window.gameStateProbe());
          const releaseArchive = async () => {
            extrasGate.resolve();
            await archive.and(page.locator("button:enabled")).waitFor();
          };
          assert.equal((await readReplacementState(page)).actorUid, hostId);
          await publishNextRematch({ guestMatch: null, approved: true });
          await rounds.nth(2).waitFor();
          await page.waitForFunction(
            () => !window.gameStateProbe().context.didConnect,
          );
          await archive.click();
          await archive.and(page.locator("button:disabled")).waitFor();
          if (timing === "before") await releaseArchive();

          await page.route(`**/invites/${inviteId}/bootstrap*`, (route) =>
            route.fulfill({
              headers: { "Access-Control-Allow-Origin": "*" },
              json: {
                ...bootstrap,
                metadata: { ...nextRoundMetadata, revision: 3 },
                viewer: { ...viewer, role: "guest", actorUid: guestId },
                match: nextRoundMatch,
              },
            }),
          );
          await page.evaluate(async (id) => {
            const { connection } =
              await import("/src/connection/connection.ts");
            connection.signInIfNeededAndConnectToGame(id, false);
          }, inviteId);
          await page.waitForFunction((id) => {
            const { activeMatchId, context } = window.gameStateProbe();
            return activeMatchId === id && context.didConnect;
          }, nextRoundMatch.matchId);
          assert.equal((await readReplacementState(page)).actorUid, guestId);
          if (timing === "after") await releaseArchive();

          const { context, selectedMatchId, playerInfo } = await state();
          assert.equal(context.boardViewMode, "historicalView");
          assert.equal(selectedMatchId, inviteId);
          assert.deepEqual(await seats(page), [hostId, guestId, true]);
          assert.equal(playerInfo.player.scoreText, "5");
          assert.equal(playerInfo.opponent.scoreText, "3");
          assert.equal(await archive.textContent(), "35");

          await rounds.nth(2).click();
          const live = await state();
          assert.equal(live.selectedMatchId, nextRoundMatch.matchId);
          assert.equal(live.context.boardViewMode, "activeLive");
          assert.deepEqual(await seats(page), [guestId, hostId, false]);
        },
        {
          ...scoredArchive,
          initialSessionUid: "s".repeat(28),
          holdExtras: true,
          holdMatchSnapshots: true,
          initialMatch: {
            ...scoredArchive.initialMatch,
            hostMatch: { ...record("white"), status: "surrendered" },
          },
        },
      );
    },
  );
}

test(
  "replacing the same login during manual join restores Join Game without replaying the click",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    const uid = "s".repeat(28);
    await fixture(
      async ({ page, metadataSocketReady, registerSession, requests }) => {
        await withinDeadline(metadataSocketReady);
        const join = page.getByRole("button", {
          name: "Join Game",
          exact: true,
        });
        const started = deferred();
        const release = deferred();
        await page.route(
          `**/invites/${inviteId}/bootstrap*`,
          async (route) => {
            started.resolve();
            await release.promise;
            await route.fallback();
          },
          { times: 1 },
        );
        try {
          await join.click();
          await withinDeadline(started.promise);
          assert.equal(await join.count(), 0);
          const sessionId = crypto.randomUUID();
          registerSession(sessionId, uid);
          await page.evaluate(async (sessionId) => {
            const { sessionAuth } = await import("/src/session/sessionAuth.ts");
            const path = "/test/fixtures/loadingGlobals.ts";
            const { loadingSessionStore } =
              /** @type {typeof import("./fixtures/loadingGlobals.ts")} */ (
                await import(path)
              );
            await loadingSessionStore(sessionAuth).update((state) => {
              if (!state.session) throw new Error("missing fixture session");
              return {
                ...state,
                revision: state.revision + 1,
                generation: crypto.randomUUID(),
                session: { ...state.session, sessionId },
              };
            });
            await sessionAuth.reconcile();
          }, sessionId);
          await join.waitFor({ timeout: 5_000 });
          assert.equal(await join.isEnabled(), true);
          assert.ok(!requests.some(({ path }) => path === "/invites/join"));
        } finally {
          release.resolve();
        }
      },
      {
        initialSessionUid: uid,
        paired: false,
        spectator: true,
        healthyCoreSockets: true,
        holdExtras: false,
      },
    );
  },
);

test(
  "a failed manual join restores Join Game while the guest slot is open",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page, requests }) => {
        const join = page.getByRole("button", {
          name: "Join Game",
          exact: true,
        });
        const attempted = page.waitForResponse(
          (res) =>
            new URL(res.url()).pathname === "/invites/join" &&
            res.request().method() === "POST",
        );
        await join.click();
        assert.equal((await attempted).status(), 503);
        await page
          .getByRole("button", { name: /^(Watching|Join Game)$/ })
          .waitFor();
        assert.equal(await join.count(), 1);
        assert.equal(await join.isEnabled(), true);
        assert.equal(
          requests.filter(({ path }) => path.endsWith("/bootstrap")).length,
          2,
        );
        assert.equal(
          await page
            .getByRole("button", { name: "Watching", exact: true })
            .count(),
          0,
        );
      },
      { paired: false, spectator: true, holdExtras: false },
    );
  },
);

test(
  "a filled invitation hides Join Game before and during a rate-limited switch to watching",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({
        page,
        metadataSocketReady,
        publishMetadata,
        liveRequested,
        requests,
      }) => {
        await withinDeadline(metadataSocketReady);
        const join = page.getByRole("button", {
          name: "Join Game",
          exact: true,
        });
        await join.waitFor();
        const bootstrapPath = `**/invites/${inviteId}/bootstrap*`;
        await page.route(bootstrapPath, (route) =>
          route.fulfill({
            headers: { "Access-Control-Allow-Origin": "*" },
            json: {
              ...bootstrap,
              metadata: { ...metadata, revision: 2 },
              viewer: { ...viewer, role: "watch", actorUid: null },
              match: { ...match, revision: 2, guestMatch: null },
            },
          }),
        );
        /** @type {PromiseWithResolvers<import("playwright").Route>} */
        const pending = Promise.withResolvers();
        await page.route(bootstrapPath, (route) => pending.resolve(route), {
          times: 1,
        });
        publishMetadata({ revision: 2, guestId });
        const request = await withinDeadline(pending.promise);
        await page.evaluate(() => new Promise(requestAnimationFrame));
        assert.equal(await join.count(), 0);
        const limited = waitForSilentRetry(page);
        await request.fulfill(rateLimitedBootstrap(10));
        await limited;
        assert.equal(await join.isVisible(), false);
        await page.clock.fastForward(10_000);
        await withinDeadline(liveRequested);
        await page.getByRole("button", { name: "Watching" }).waitFor();
        assert.equal(await join.count(), 0);
        assert.ok(!requests.some(({ path }) => path === "/invites/join"));
      },
      {
        beforeNavigate: (page) => page.clock.install(),
        paired: false,
        spectator: true,
        healthyCoreSockets: true,
        holdMatchSnapshots: true,
      },
    );
  },
);

for (const [outcome, name] of Object.entries({
  open: "a rate-limited join silently restores the open invitation",
  missing: "a rate-limited join stops retrying when the invitation disappears",
  host: "a rate-limited join recovers silently when a linked account becomes the host",
})) {
  test(name, { skip: benchmark, timeout: 60_000 }, async () => {
    await fixture(
      async ({ page, requests }) => {
        const join = page.getByRole("button", {
          name: "Join Game",
          exact: true,
        });
        const bootstrapPath = `**/invites/${inviteId}/bootstrap*`;
        await join.waitFor();
        await page.route(
          bootstrapPath,
          (route) => route.fulfill(rateLimitedBootstrap(10)),
          { times: 1 },
        );
        await Promise.all([waitForSilentRetry(page), join.click()]);
        assert.equal(await join.isVisible(), false);
        const headers = { "Access-Control-Allow-Origin": "*" };
        const snapshot = { ...metadata, guestId: null };
        let metadataReads = 0;
        await page.route(`**/invites/${inviteId}/metadata`, (route) => {
          metadataReads++;
          if (outcome === "open") return route.fallback();
          if (outcome === "missing")
            return route.fulfill({
              status: 404,
              headers,
              json: { ok: false, error: "not-found" },
            });
          return route.fulfill({
            headers,
            json: { ok: true, snapshot, viewer },
          });
        });
        if (outcome === "host")
          await page.route(bootstrapPath, (route) =>
            route.fulfill({
              headers,
              json: {
                ...bootstrap,
                metadata: snapshot,
                match: { ...match, guestPlayerId: null, guestMatch: null },
              },
            }),
          );
        await page.clock.fastForward(10_000);
        if (outcome === "missing") {
          await page.getByText("Game not found.", { exact: true }).waitFor();
          await page.clock.fastForward(10_000);
          assert.equal(
            requests.some(({ path }) => path.endsWith("/bootstrap")),
            false,
          );
          if (!process.env.MONS_LOADING_BUILD)
            assert.equal(
              await page.evaluate(async () => {
                const { connection } =
                  await import("/src/connection/connection.ts");
                return connection.getActiveContextSnapshot();
              }),
              null,
            );
        } else if (outcome === "host") {
          await page
            .getByRole("button", { name: "Copy Link", exact: true })
            .waitFor();
        } else {
          await join.waitFor();
          assert.equal(await join.isEnabled(), true);
        }
        assert.equal(metadataReads, 1);
        assert.equal(
          await page.getByText(/Couldn't load this game/).count(),
          0,
        );
        assert.equal(
          requests.some(({ path }) => path === "/invites/join"),
          false,
        );
      },
      {
        beforeNavigate: (page) => page.clock.install(),
        paired: false,
        spectator: true,
        healthyCoreSockets: true,
      },
    );
  });
}

test(
  "an unjoined host settles the waiting view without enabling game input",
  { skip: benchmark, timeout: 60_000 },
  async () => {
    await fixture(
      async ({ page }) => {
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
      },
      { paired: false },
    );
  },
);

test(
  "an unjoined host keeps sharing during a retry and returns to the original grid when the invite is missing",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 60_000,
  },
  async () => {
    await fixture(
      async ({ page }) => {
        const copy = page.getByRole("button", {
          name: "Copy Link",
          exact: true,
        });
        const share = page.getByRole("button", { name: "Share", exact: true });
        await copy.waitFor();
        await share.waitFor();
        const grid = () =>
          page
            .locator("#board-grid > rect")
            .evaluateAll((tiles) =>
              tiles.map((tile) => tile.getAttribute("fill")),
            );
        const original = await grid();
        assert.ok(original.length > 0);
        await page.clock.runFor(2600);
        assert.notDeepEqual(await grid(), original);
        await page.route(`**/invites/${inviteId}/bootstrap*`, (route) =>
          route.fulfill(rateLimitedBootstrap(10)),
        );
        const limited = waitForSilentRetry(page);
        await page.evaluate(
          async ({ hostId, inviteId }) => {
            const { connection } =
              await import("/src/connection/connection.ts");
            connection.connectToGame(hostId, inviteId, false);
          },
          { hostId, inviteId },
        );
        await limited;
        assert.equal(await copy.isEnabled(), true);
        assert.equal(await share.isEnabled(), true);
        await page.route(`**/invites/${inviteId}/metadata`, (route) =>
          route.fulfill({
            status: 404,
            headers: { "Access-Control-Allow-Origin": "*" },
            json: { ok: false, error: "not-found" },
          }),
        );
        await page.clock.fastForward(10_000);
        await page.getByText("Game not found.", { exact: true }).waitFor();
        assert.equal(await copy.count(), 0);
        assert.equal(await share.count(), 0);
        assert.deepEqual(await grid(), original);
        assert.equal(await page.locator("#itemsLayer .item").count(), 0);
        await page
          .locator('.board-rect[x="500"][y="1000"]')
          .dispatchEvent("click");
        assert.equal(await page.locator("#highlightsLayer > *").count(), 0);
      },
      {
        beforeNavigate: (page) => page.clock.install(),
        paired: false,
        healthyCoreSockets: true,
        holdExtras: false,
      },
    );
  },
);

for (const {
  name,
  sessionMode,
  initialSessionStatus,
  uiReadyBeforeReplacement = false,
} of /** @type {{name: string, sessionMode: "fresh" | "restored", initialSessionStatus: number, uiReadyBeforeReplacement?: boolean}[]} */ ([
  {
    name: "a session replaced before board assets load fetches its own game",
    sessionMode: "restored",
    initialSessionStatus: 200,
  },
  {
    name: "a fresh anonymous session replacement stays playable after the old create succeeds",
    sessionMode: "fresh",
    initialSessionStatus: 200,
  },
  {
    name: "a fresh anonymous session replacement stays playable after the old create fails",
    sessionMode: "fresh",
    initialSessionStatus: 503,
  },
  {
    name: "an initialized UI keeps an anonymous session replacement playable after the old create succeeds",
    sessionMode: "fresh",
    initialSessionStatus: 200,
    uiReadyBeforeReplacement: true,
  },
  {
    name: "an initialized UI keeps an anonymous session replacement playable after the old create fails",
    sessionMode: "fresh",
    initialSessionStatus: 503,
    uiReadyBeforeReplacement: true,
  },
])) {
  test(
    name,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      await fixture(
        async ({
          page,
          registerSession,
          requests,
          bootstrapRequested,
          bootstrapGate,
          sessionBootstrapGate,
          selectedAssetsRequested,
          assetsGate,
        }) => {
          await withinDeadline(
            Promise.all([
              bootstrapRequested.promise,
              selectedAssetsRequested.promise,
            ]),
          );
          assert.equal(await page.locator("#monsboard").count(), 0);
          if (uiReadyBeforeReplacement) {
            assetsGate.resolve();
            await page.waitForFunction(
              () =>
                performance.getEntriesByName("main-game:route-prepared")
                  .length > 0,
            );
            assert.equal(await page.locator("#monsboard").count(), 1);
            assert.equal(await page.locator("#itemsLayer .item").count(), 0);
            assert.equal(
              requests.filter(({ path }) => path.endsWith("/bootstrap")).length,
              0,
            );
          }
          const replacementId = crypto.randomUUID();
          registerSession(replacementId, hostId);
          const replacementRead = page.waitForRequest(
            (request) =>
              request.method() === "GET" &&
              new URL(request.url()).pathname ===
                `/invites/${inviteId}/bootstrap`,
          );
          await page.evaluate(
            async ({ replacementId, uid, sessionMode }) => {
              const { sessionAuth } =
                await import("/src/session/sessionAuth.ts");
              const previous = sessionAuth.currentUser;
              if (sessionMode === "fresh" && previous !== null)
                throw new Error(
                  "anonymous-user-published-before-create-response",
                );
              const probePath = "/test/fixtures/loadingGlobals.ts";
              const { loadingOriginalSessionRequest, loadingSessionStore } =
                /** @type {typeof import("./fixtures/loadingGlobals.ts")} */ (
                  await import(probePath)
                );
              const originalRequest = loadingOriginalSessionRequest(
                sessionAuth,
                sessionMode,
              );
              if (!originalRequest)
                throw new Error("original-session-request-missing");
              globalThis.oldSessionRequestSettled = false;
              const settled = () => {
                globalThis.oldSessionRequestSettled = true;
              };
              void originalRequest.then(settled, settled);
              await loadingSessionStore(sessionAuth).update((state) => ({
                ...state,
                revision: state.revision + 1,
                generation: crypto.randomUUID(),
                session: {
                  sessionId: replacementId,
                  uid,
                  refreshSecret: "c".repeat(42) + "A",
                  revokeSecret: "d".repeat(42) + "A",
                },
              }));
              await sessionAuth.reconcile();
              if (sessionAuth.currentUser === previous)
                throw new Error("session-object-was-not-replaced");
            },
            { replacementId, uid: hostId, sessionMode },
          );
          assetsGate.resolve();
          const request = await replacementRead;
          const claims = jsonRecord(
            JSON.parse(
              Buffer.from(
                present(present(request.headers().authorization).split(".")[1]),
                "base64url",
              ).toString("utf8"),
            ),
          );
          assert.equal(claims.sid, replacementId);
          assert.equal(claims.sub, hostId);
          bootstrapGate.resolve();
          await assertBoardAcceptsInput(page);
          const before = await readReplacementState(page);
          assert.equal(before.sessionId, replacementId);
          assert.equal(before.tokenSessionId, replacementId);
          assert.equal(before.uid, hostId);
          assert.equal(before.loginUid, hostId);
          assert.equal(before.actorUid, hostId);
          assert.equal(before.context.canWrite, true);
          assert.equal(before.color, "white");
          assert.equal(before.fen, fen);
          assert.equal(before.canPlay, true);
          assert.equal(
            await page.evaluate(() => globalThis.oldSessionRequestSettled),
            false,
          );
          const completed = page.waitForResponse((response) => {
            const url = new URL(response.url());
            return (
              url.pathname ===
                `/auth/session/${sessionMode === "fresh" ? "anonymous" : "refresh"}` &&
              url.searchParams.has("bootstrapInviteId")
            );
          });
          sessionBootstrapGate.resolve();
          const oldResponse = await completed;
          assert.equal(oldResponse.status(), initialSessionStatus);
          await page.waitForFunction(
            () => globalThis.oldSessionRequestSettled === true,
          );
          assert.deepEqual(await readReplacementState(page), before);
          await page.evaluate(async () => {
            const { didClickOutsideBoard } =
              await import("/src/game/gameController.ts");
            didClickOutsideBoard();
          });
          assert.equal(await page.locator("#highlightsLayer > *").count(), 0);
          await assertBoardAcceptsInput(page);
          assert.equal(
            requests.filter(({ path }) => path.endsWith("/bootstrap")).length,
            1,
          );
          assert.equal(
            requests.filter(({ path }) => path.startsWith("/auth/session/"))
              .length,
            2,
          );
        },
        {
          holdBootstrap: true,
          holdSessionBootstrap: true,
          holdAssets: true,
          sessionMode,
          initialSessionUid: sessionMode === "fresh" ? guestId : hostId,
          initialSessionStatus,
          initialSessionGame:
            sessionMode === "fresh"
              ? {
                  ...bootstrap,
                  viewer: {
                    role: "guest",
                    actorUid: guestId,
                    automatchOperationId: null,
                  },
                }
              : undefined,
        },
      );
    },
  );
}
