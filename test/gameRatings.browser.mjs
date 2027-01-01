import { canonicalProfile } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import { browserTest as test } from "./support/browserTest.ts";
import { applicationStorageKey } from "../src/session/applicationDataStorage.ts";
import { getOutsideTapDismissThresholdMs } from "../src/ui/controls/controlTiming.ts";
import {
  deferred,
  guestId,
  hostId,
  jsonRecord,
  present,
  record,
  withinDeadline,
} from "./support/gameData.ts";
import { benchmark, fixture } from "./support/gameFixture.ts";
import { installGameStateProbe } from "./support/gameActions.ts";
import {
  mockWagerPlayer,
  storedRating,
  verifyDuringRatingRead,
} from "./support/profileScenarios.ts";

/**
 * @param {import("playwright").Page} page
 * @param {Required<import("@mons/shared/ratings").MatchRatingStats>} rating
 */
async function saveRatingInAnotherTab(page, rating) {
  const tab = await page.context().newPage();
  await tab.goto(new URL("/__loading-seed", page.url()).href);
  await tab.evaluate(async (stats) => {
    const { storage } = await import("/src/utils/storage.ts");
    storage.setPlayerRating(stats.rating);
    storage.setPlayerNonce(stats.nonce);
    storage.setPlayerTotalManaPoints(stats.totalManaPoints);
    storage.setPlayerRatingSnapshot(stats);
  }, rating);
  await tab.close();
  assert.deepEqual(await storedRating(page), rating);
}

test(
  "a delayed identity restores the name and keeps a rating another tab saved during startup",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    const host = canonicalProfile({ username: "Alice", nonce: 4 });
    const rating = {
      id: host.id,
      rating: 1720,
      profileRevision: 5,
      nonce: host.nonce,
      totalManaPoints: host.totalManaPoints,
      win: true,
    };
    const requested = deferred();
    const release = deferred();
    await fixture(
      async ({ page, coreSocketsReady }) => {
        try {
          await withinDeadline(coreSocketsReady);
          await withinDeadline(requested.promise, 5_000);
          await saveRatingInAnotherTab(page, rating);
          release.resolve();
          await page.waitForFunction(
            (key) => localStorage.getItem(key) === JSON.stringify("Alice"),
            applicationStorageKey("username"),
            { timeout: 5_000 },
          );
          assert.deepEqual(await storedRating(page), rating);
          await page
            .getByText("Alice • 1720", { exact: true })
            .waitFor({ timeout: 5_000 });
        } finally {
          release.resolve();
        }
      },
      {
        inviteId: "auto_abcdefghijk",
        healthyCoreSockets: true,
        sessionMode: "restored",
        holdExtras: false,
        beforeNavigate: async (page) => {
          await page.evaluate(
            async ({ host, hostId }) => {
              const { storage } = await import("/src/utils/storage.ts");
              storage.setLoginId(hostId);
              storage.setProfileId(host.id);
              storage.setUsername("Cached");
              storage.setPlayerRating(host.rating);
              storage.setPlayerNonce(host.nonce);
              storage.setPlayerTotalManaPoints(host.totalManaPoints);
            },
            { host, hostId },
          );
          const headers = await mockWagerPlayer(page, host, false);
          await page.route("**/profiles/lookup", (route) =>
            route.request().postDataJSON().id === guestId
              ? route.fulfill({
                  headers,
                  json: {
                    ok: true,
                    profile: canonicalProfile({ id: "other" }),
                  },
                })
              : route.fallback(),
          );
          await page.route("**/auth/identity", async (route) => {
            requested.resolve();
            await release.promise;
            return route.fallback();
          });
        },
      },
    );
  },
);

for (const [scenario, title] of /** @type {const} */ ([
  ["card", "updates an open opponent card and preserves the game count"],
  ["rematch", "refreshes ratings on the first snapshot of an accepted rematch"],
  [
    "lost-rematch",
    "refreshes ratings after every reply to the accepted rematch is lost",
  ],
  [
    "identity",
    "refreshes ratings when the restored identity arrives after the game ends",
  ],
  [
    "merged",
    "waits for the restored identity to correct a stale cached profile before refreshing ratings",
  ],
  [
    "opponent",
    "keeps confirmed ratings when a stale opponent profile arrives late",
  ],
  [
    "opponent-merge",
    "updates the player while a merged opponent's board and card wait for the new profile",
  ],
  [
    "opponent-merge-reconnect",
    "keeps an open opponent card in sync across a reconnect during a profile merge",
  ],
])) {
  test(
    `an early automatch surrender ${title}`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      const host = canonicalProfile({
        username: "Alice",
        rating: 1500,
        nonce: 4,
        eth: "0x" + "1".repeat(40),
      });
      const guest = canonicalProfile({
        id: "other",
        username: "Bob",
        rating: 1400,
        nonce: 8,
        eth: "0x" + "2".repeat(40),
      });
      const reconnectDuringMerge = scenario === "opponent-merge-reconnect";
      const mergedGuest =
        scenario === "opponent-merge" || reconnectDuringMerge
          ? canonicalProfile({
              ...guest,
              id: "merged-guest",
              username: "Robert",
              emoji: 5,
              rating: 1272,
              nonce: 12,
              totalManaPoints: 7,
            })
          : null;
      const inviteId = "auto_abcdefghijk";
      const pending = deferred();
      const releasePending = deferred();
      const identityRequested = deferred();
      const releaseIdentity = deferred();
      const guestRequested = deferred();
      const releaseGuest = deferred();
      const mergedGuestRequested = deferred();
      const releaseMergedGuest = deferred();
      let guestLookups = 0;
      const lostRematch = scenario === "lost-rematch";
      const rematch = scenario === "rematch" || lostRematch;
      const delayedIdentity = scenario === "identity" || scenario === "merged";
      const cachedId =
        scenario === "merged"
          ? JSON.stringify("cached-before-canonical-merge")
          : null;
      if (scenario !== "opponent") releaseGuest.resolve();
      if (!delayedIdentity) releaseIdentity.resolve();
      const ratingRequest = {
        inviteId,
        matchId: rematch ? inviteId + "1" : inviteId,
        playerId: hostId,
        opponentId: guestId,
      };
      /** @type {unknown[]} */
      const reads = [];
      await fixture(
        async ({
          page,
          coreSocketsReady,
          publishMatch,
          publishNextRematch,
          reconnectHost,
          requests,
        }) => {
          try {
            await withinDeadline(coreSocketsReady);
            await installGameStateProbe(page);
            const alice = page.getByText("Alice • 1500", { exact: true });
            const bob = page.getByText("Bob • 1400", { exact: true });
            await withinDeadline(identityRequested.promise, 5_000);
            if (!delayedIdentity) await alice.waitFor();
            await withinDeadline(guestRequested.promise);
            if (scenario !== "opponent") await bob.waitFor();
            if (rematch) {
              const connected = deferred();
              const hostMatch = record("black");
              /** @type {Record<string, unknown>[]} */
              const proposals = [];
              await page.route("**/rematches/propose", async (route) => {
                if (route.request().method() !== "POST")
                  return route.fallback();
                proposals.push(jsonRecord(route.request().postDataJSON()));
                if (proposals.length === 1)
                  publishNextRematch({
                    hostMatch,
                    guestMatch: { ...record("white"), status: "surrendered" },
                  }).then(connected.resolve, connected.reject);
                if (lostRematch) return route.abort("connectionreset");
                return route.fulfill({
                  headers: { "Access-Control-Allow-Origin": "*" },
                  json: {
                    ok: true,
                    inviteId,
                    actorUid: hostId,
                    matchId: ratingRequest.matchId,
                    rematches: { state: "open", indices: [1] },
                    match: hostMatch,
                  },
                });
              });
              await page
                .getByRole("button", { name: "Play Again", exact: true })
                .click();
              await withinDeadline(connected.promise, 5_000);
              if (lostRematch) {
                const proposal = present(proposals[0]);
                assert.equal(proposal.matchId, ratingRequest.matchId);
                assert.deepEqual(proposals, [proposal, proposal, proposal]);
                assert.ok(
                  requests.some(
                    ({ path }) => path === `/invites/${inviteId}/bootstrap`,
                  ),
                );
              }
            } else {
              publishMatch({
                revision: 2,
                guestMatch: { ...record("black"), status: "surrendered" },
              });
            }
            await page.waitForFunction(
              (id) =>
                window.gameStateProbe().activeMatchId === id &&
                window.gameStateProbe().context.isGameOver,
              ratingRequest.matchId,
            );
            if (delayedIdentity) {
              await page.clock.fastForward(1_000);
              await page.evaluate(() => new Promise(requestAnimationFrame));
              assert.equal(
                await page.evaluate(
                  (key) => localStorage.getItem(key),
                  applicationStorageKey("profileId"),
                ),
                cachedId,
              );
              assert.deepEqual(reads, []);
              releaseIdentity.resolve();
              await alice.waitFor({ timeout: 5_000 });
            }
            await withinDeadline(pending.promise, 5_000);
            assert.ok(await alice.isVisible());
            const card = page.locator('[data-shiny-card="true"]');
            if (scenario === "card" || mergedGuest) {
              await bob.click({ timeout: 5_000 });
              await card
                .getByText("1400", { exact: true })
                .waitFor({ timeout: 5_000 });
            }
            const originalGuest = mergedGuest
              ? await page.evaluateHandle(async (uid) => {
                  const { getStashedPlayerProfile } =
                    await import("/src/utils/playerMetadata.ts");
                  return getStashedPlayerProfile(uid);
                }, guestId)
              : null;
            const openCard =
              scenario === "card" ? present(await card.elementHandle()) : null;
            releasePending.resolve();
            const confirmed = page.getByText("Alice • 1631", { exact: true });
            await confirmed.waitFor({ timeout: 5_000 });
            if (originalGuest) {
              await withinDeadline(mergedGuestRequested.promise, 5_000);
              assert.ok(await bob.isVisible());
              assert.ok(
                await card.getByText("1400", { exact: true }).isVisible(),
              );
              assert.equal(
                await page.evaluate(
                  (key) => localStorage.getItem(key),
                  applicationStorageKey("playerRating"),
                ),
                "1631",
              );
              if (reconnectDuringMerge) await reconnectHost();
              releaseMergedGuest.resolve();
            }
            releaseGuest.resolve();
            await page
              .getByText(`${mergedGuest?.username ?? guest.username} • 1272`, {
                exact: true,
              })
              .waitFor({ timeout: 5_000 });
            if (openCard || mergedGuest) {
              await card
                .getByText("1272", { exact: true })
                .waitFor({ timeout: 5_000 });
            }
            if (mergedGuest && originalGuest) {
              assert.equal(guestLookups, reconnectDuringMerge ? 3 : 2);
              assert.ok(
                await card.getByText("Robert", { exact: true }).isVisible(),
              );
              assert.ok(
                await card.getByText("gp: 13", { exact: true }).isVisible(),
              );
              const avatar = card.locator('img[src*="/emojipack/regular/"]');
              const displayed = present(await avatar.getAttribute("src"));
              assert.match(displayed, /\/1\.webp$/);
              await page.evaluate(async () => {
                const { hideShinyCard } =
                  await import("/src/ui/shinyCardUiPort.ts");
                hideShinyCard();
              });
              await page
                .getByText("Robert • 1272", { exact: true })
                .click({ timeout: 5_000 });
              assert.equal(await avatar.getAttribute("src"), displayed);
              assert.equal(
                await page.evaluate(async (uid) => {
                  const { getStashedPlayerProfile } =
                    await import("/src/utils/playerMetadata.ts");
                  return getStashedPlayerProfile(uid)?.emoji;
                }, guestId),
                mergedGuest.emoji,
              );
              assert.deepEqual(
                await originalGuest.evaluate((profile) => [
                  profile?.id,
                  profile?.username,
                  profile?.rating,
                  profile?.nonce,
                ]),
                [guest.id, guest.username, guest.rating, guest.nonce],
              );
              await originalGuest.dispose();
            }
            if (openCard) {
              assert.ok(
                await openCard.evaluate(
                  (element) =>
                    element ===
                    document.querySelector('[data-shiny-card="true"]'),
                ),
              );
              assert.ok(
                await card.getByText("gp: 9", { exact: true }).isVisible(),
              );
            }
            assert.ok(await confirmed.isVisible());
            assert.deepEqual(reads, [ratingRequest, ratingRequest]);
            assert.deepEqual(
              await page.evaluate(
                (keys) => keys.map((key) => localStorage.getItem(key)),
                [
                  applicationStorageKey("profileId"),
                  applicationStorageKey("playerRating"),
                  applicationStorageKey("playerNonce"),
                  applicationStorageKey("playerTotalManaPoints"),
                ],
              ),
              [JSON.stringify(host.id), "1631", "4", "0"],
            );
            assert.equal(
              requests.some(({ path }) => path === "/ratings/update"),
              false,
            );
          } finally {
            releaseIdentity.resolve();
            releasePending.resolve();
            releaseGuest.resolve();
            releaseMergedGuest.resolve();
          }
        },
        {
          inviteId,
          healthyCoreSockets: true,
          sessionMode: "restored",
          holdExtras: false,
          ...(rematch && {
            initialMatch: {
              hostMatch: { ...record("white"), status: "surrendered" },
            },
            initialMetadata: {
              guestRematches: { state: "open", indices: [1] },
            },
          }),
          beforeNavigate: async (page) => {
            if (delayedIdentity) await page.clock.install();
            if (cachedId)
              await page.evaluate(
                ({ id, key, login, loginKey }) => {
                  localStorage.setItem(key, id);
                  localStorage.setItem(loginKey, JSON.stringify(login));
                },
                {
                  id: cachedId,
                  key: applicationStorageKey("profileId"),
                  login: hostId,
                  loginKey: applicationStorageKey("loginId"),
                },
              );
            const headers = await mockWagerPlayer(page, host, false);
            await page.route("**/auth/identity", async (route) => {
              identityRequested.resolve();
              await releaseIdentity.promise;
              return route.fallback();
            });
            await page.route("**/profiles/lookup", async (route) => {
              const { id } = route.request().postDataJSON();
              if (id === hostId)
                return route.fulfill({
                  headers,
                  json: { ok: true, profile: { ...host, profileRevision: 1 } },
                });
              if (id !== guestId) return route.fallback();
              if (++guestLookups > 1 && mergedGuest) {
                mergedGuestRequested.resolve();
                await releaseMergedGuest.promise;
                return route.fulfill({
                  headers,
                  json: {
                    ok: true,
                    profile: { ...mergedGuest, profileRevision: 2 },
                  },
                });
              }
              guestRequested.resolve();
              await releaseGuest.promise;
              return route.fulfill({
                headers,
                json: { ok: true, profile: { ...guest, profileRevision: 1 } },
              });
            });
            await page.route("**/ratings/read", async (route) => {
              const request = route.request().postDataJSON();
              reads.push(request);
              if (reads.length === 1) {
                pending.resolve();
                await releasePending.promise;
                return route.fulfill({
                  headers,
                  json: { ...request, ok: true, state: "pending" },
                });
              }
              return route.fulfill({
                headers,
                json: {
                  ...request,
                  ok: true,
                  state: "settled",
                  player: {
                    id: host.id,
                    profileRevision: 2,
                    nonce: host.nonce,
                    rating: 1631,
                    totalManaPoints: 0,
                    win: true,
                  },
                  opponent: {
                    id: mergedGuest?.id ?? guest.id,
                    profileRevision: 2,
                    nonce: mergedGuest?.nonce ?? guest.nonce,
                    rating: 1272,
                    totalManaPoints: mergedGuest?.totalManaPoints ?? 0,
                    win: false,
                  },
                },
              });
            });
          },
        },
      );
    },
  );
}

for (const spectator of [false, true]) {
  test(
    `a ${spectator ? "spectator" : "linked login"} without a cached profile opens its owner card with the verified rating`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      const login = "l".repeat(28);
      const inviteId = "auto_abcdefghijk";
      const identity = deferred();
      const owner = canonicalProfile({
        username: "Alice",
        rating: 2500,
        nonce: 4,
      });
      const ranked = { ...owner, profileRevision: 2 };
      const host = spectator
        ? { ...ranked, id: "host", username: "Carol" }
        : ranked;
      const guest = {
        ...canonicalProfile({ id: "other", username: "Bob" }),
        profileRevision: 1,
      };
      await fixture(
        async ({ page, coreSocketsReady }) => {
          try {
            await withinDeadline(coreSocketsReady);
            const hostLabel = page.getByText(`${host.username} • 2500`, {
              exact: true,
            });
            await hostLabel.waitFor({ timeout: 5_000 });
            identity.resolve();
            await page
              .getByRole("button", { name: "Alice", exact: true })
              .waitFor();
            if (spectator) {
              await page
                .locator('button:has(img[alt=""][src^="data:"])')
                .hover();
              await page
                .locator('tr[data-current="true"]')
                .getByText("2500")
                .waitFor({ timeout: 5_000 });
              await page.mouse.move(1, 1);
            }
            await verifyDuringRatingRead(
              page,
              ranked,
              async () => {
                assert.ok(await hostLabel.isVisible());
              },
              login,
            );
            if (spectator) {
              assert.ok(await hostLabel.isVisible());
              assert.ok(
                await page.getByText("Bob • 1500", { exact: true }).isVisible(),
              );
            } else {
              await page
                .getByText("Alicia • 1500", { exact: true })
                .waitFor({ timeout: 5_000 });
            }
            await page
              .getByRole("button", { name: "Alicia", exact: true })
              .click();
            const card = page.locator('[data-shiny-card="true"]');
            await card.waitFor({ timeout: 5_000 });
            assert.ok(
              await card.getByText("1500", { exact: true }).isVisible(),
            );
          } finally {
            identity.resolve();
          }
        },
        {
          inviteId,
          spectator,
          healthyCoreSockets: true,
          sessionMode: "restored",
          initialSessionUid: login,
          holdExtras: false,
          beforeNavigate: async (page) => {
            const headers = { "Access-Control-Allow-Origin": "*" };
            await page.route("**/auth/identity", async (route) => {
              await identity.promise;
              await route.fulfill({
                headers,
                json: { ok: true, profile: owner },
              });
            });
            await page.route("**/profiles/lookup", (route) => {
              const profile =
                route.request().postDataJSON().id === hostId ? host : guest;
              return route.fulfill({ headers, json: { ok: true, profile } });
            });
            if (!spectator) return;
            await page.route("**/leaderboards/read", (route) =>
              route.fulfill({
                headers,
                json: { ok: true, profiles: [ranked] },
              }),
            );
            await page.route("**/invites/role/read", (route) =>
              route.fulfill({
                headers,
                json: {
                  ok: true,
                  inviteId,
                  hostId,
                  guestId,
                  actorUid: null,
                  role: "watch",
                },
              }),
            );
          },
        },
      );
    },
  );
}

test(
  "a leaderboard refresh during play updates both board labels and the open and reopened card",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    const alice = canonicalProfile({ username: "Alice", rating: 1500 });
    const bob = {
      ...canonicalProfile({
        id: "other",
        username: "Bob",
        eth: "0x" + "2".repeat(40),
        rating: 2500,
      }),
      profileRevision: 2,
    };
    const requested = deferred();
    const release = deferred();
    await fixture(
      async ({ page, coreSocketsReady, requests }) => {
        try {
          await withinDeadline(coreSocketsReady);
          const name = page.getByText(/^Bob • /);
          const card = page.locator('[data-shiny-card="true"]');
          await page.getByText("Alice • 1500", { exact: true }).waitFor();
          await page.getByText("Bob • 2500", { exact: true }).waitFor();
          await page.locator('button:has(img[alt=""][src^="data:"])').hover();
          await withinDeadline(requested.promise, 5_000);
          await page.mouse.move(1, 1);
          await page.clock.fastForward(getOutsideTapDismissThresholdMs(false));
          await name.click();
          await card.getByText("2500").waitFor({ timeout: 5_000 });
          release.resolve();
          await card.getByText("2440").waitFor({ timeout: 5_000 });
          assert.equal(await name.textContent(), "Bob • 2440");
          assert.equal(
            await page.getByText(/^Alice • /).textContent(),
            "Alice • 1530",
          );
          await name.click();
          await card.waitFor({ state: "hidden", timeout: 5_000 });
          await page.clock.fastForward(getOutsideTapDismissThresholdMs(false));
          await name.click();
          await card.waitFor({ timeout: 5_000 });
          assert.ok(await card.getByText("2440").isVisible());
          assert.equal(await name.textContent(), "Bob • 2440");
          assert.ok(!requests.some(({ path }) => path === "/ratings/read"));
        } finally {
          release.resolve();
        }
      },
      {
        inviteId: "auto_abcdefghijk",
        healthyCoreSockets: true,
        sessionMode: "restored",
        holdExtras: false,
        beforeNavigate: async (page) => {
          await page.clock.install();
          const headers = await mockWagerPlayer(page, alice, false);
          await page.route("**/profiles/lookup", (route) =>
            route.request().postDataJSON().id === guestId
              ? route.fulfill({ headers, json: { ok: true, profile: bob } })
              : route.fallback(),
          );
          await page.route("**/leaderboards/read", async (route) => {
            requested.resolve();
            await release.promise;
            const profiles = [
              { ...bob, rating: 2440, profileRevision: 3 },
              { ...alice, rating: 1530, profileRevision: 2 },
            ];
            await route.fulfill({ headers, json: { ok: true, profiles } });
          });
        },
      },
    );
  },
);

for (const [latestSource, tabRevision, reconnect] of /** @type {const} */ ([
  ["during verification"],
  ["during verification", undefined, true],
  ["verification first", undefined, true],
  ["saved before verification", 5],
  ["after verification"],
  ["leaderboard"],
  ["late leaderboard"],
  ["newer tab", 5],
  ["older tab", 3],
  ["newer tab", 5, true],
  ["older tab", 3, true],
  ["API rollback", 5, true],
  ["API rollback with higher counters", 5, true],
  ["match"],
  ["fallback"],
])) {
  const verificationFirst = latestSource === "verification first";
  const verifying = latestSource.includes("verification");
  const delayedLookup = verifying && reconnect ? deferred() : null;
  const title = () => {
    if (verificationFirst)
      return "an earlier reconnect preserves the verified name when a match settles during verification";
    if (delayedLookup)
      return "a reconnect lookup arriving after settlement and verification keeps the verified name and rating";
    if (latestSource === "saved before verification")
      return "a delayed leaderboard cannot make a previously saved rating supersede verification";
    if (verifying)
      return `an earlier match rating arriving ${latestSource} preserves the newly verified rating`;
    if (reconnect)
      return `a delayed own profile lookup on reconnect keeps the latest rating after an early surrender (${latestSource})`;
    return `a leaderboard card and the board keep the latest ratings after early surrenders (${latestSource})`;
  };
  test(
    title(),
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      const fallback = latestSource === "fallback";
      const lateLeaderboard =
        latestSource === "late leaderboard" || tabRevision !== undefined;
      const matchIsNewer = latestSource === "match" || fallback;
      const host = canonicalProfile({
        username: "Alice",
        rating: 2500,
        nonce: 4,
      });
      const guest = canonicalProfile({
        id: "other",
        username: "Bob",
        rating: matchIsNewer ? 2272 : 2400,
        nonce: 8,
        eth: "0x" + "2".repeat(40),
      });
      const first = {
        id: guest.id,
        profileRevision: 2,
        nonce: 8,
        totalManaPoints: 0,
        rating: 2272,
        win: false,
      };
      const second = { ...first, profileRevision: 3, rating: 2175 };
      const leaderboard = { ...guest, ...(matchIsNewer ? first : second) };
      const settledHost = {
        id: host.id,
        profileRevision: 2,
        nonce: host.nonce,
        totalManaPoints: 0,
        rating: matchIsNewer ? 2598 : 2631,
        win: true,
      };
      const rankedHost = {
        ...settledHost,
        profileRevision: tabRevision ? 4 : 3,
        rating: 2698,
      };
      const otherTab = tabRevision && {
        ...settledHost,
        profileRevision: tabRevision,
        rating: 2520,
        win: false,
        ...(latestSource === "API rollback with higher counters" && {
          nonce: host.nonce + 1,
          totalManaPoints: 4,
        }),
      };
      const expectedHost = matchIsNewer
        ? settledHost
        : otherTab?.profileRevision === 5
          ? otherTab
          : rankedHost;
      const profiles = matchIsNewer
        ? [leaderboard]
        : [{ ...host, ...rankedHost }, leaderboard];
      const expectedCardRating = String(
        fallback || otherTab ? expectedHost.rating : second.rating,
      );
      const initialRating = lateLeaderboard
        ? first.rating
        : fallback
          ? host.rating
          : leaderboard.rating;
      const delayedRead = lateLeaderboard
        ? "**/leaderboards/read"
        : "**/ratings/read";
      /** @type {unknown} */
      let leaderboardRequest;
      let ratingReads = 0;
      const requested = deferred();
      const release = deferred();
      await fixture(
        async ({ page, coreSocketsReady, publishMatch, reconnectHost }) => {
          try {
            await withinDeadline(coreSocketsReady);
            await page
              .getByText(`Bob • ${guest.rating}`, { exact: true })
              .waitFor();
            if (delayedLookup) {
              const started = deferred();
              await page.route("**/profiles/lookup", async (route) => {
                if (route.request().postDataJSON().id !== hostId)
                  return route.fallback();
                started.resolve();
                await delayedLookup.promise;
                await route.fulfill({
                  headers: { "Access-Control-Allow-Origin": "*" },
                  json: { ok: true, profile: { ...host, profileRevision: 1 } },
                });
              });
              await reconnectHost();
              await withinDeadline(started.promise, 5_000);
            }
            const bob = page.getByText("Bob • 2272", { exact: true });
            const surrender = async () => {
              publishMatch({
                revision: 2,
                guestMatch: { ...record("black"), status: "surrendered" },
              });
              if (lateLeaderboard) await bob.waitFor({ timeout: 5_000 });
              else await withinDeadline(requested.promise, 5_000);
            };
            if (!verificationFirst) await surrender();
            if (verifying) {
              const ranking = otherTab
                ? page.evaluate(async () => {
                    const { profileClient } =
                      await import("/src/connection/connection.ts");
                    return profileClient.getLeaderboard();
                  })
                : null;
              if (otherTab) {
                await withinDeadline(requested.promise, 5_000);
                await saveRatingInAnotherTab(page, otherTab);
              }
              await verifyDuringRatingRead(page, settledHost, async () => {
                if (latestSource === "after verification") return;
                if (verificationFirst) await surrender();
                release.resolve();
                if (ranking) await ranking;
                else await bob.waitFor({ timeout: 5_000 });
                assert.deepEqual(
                  await storedRating(page),
                  otherTab ?? settledHost,
                );
              });
              release.resolve();
              if (!ranking) await bob.waitFor({ timeout: 5_000 });
              await page.getByText(/^Alicia • /).waitFor({ timeout: 5_000 });
              const expected = verificationFirst ? settledHost.rating : 1500;
              const label = page.getByText(/^Alic.* • /);
              assert.equal(await label.textContent(), `Alicia • ${expected}`);
              if (delayedLookup) {
                const lookup = page.waitForResponse(
                  (response) =>
                    response.url().endsWith("/profiles/lookup") &&
                    response.request().postDataJSON().id === hostId,
                );
                delayedLookup.resolve();
                await (await lookup).finished();
                await page.evaluate(() => new Promise(requestAnimationFrame));
                assert.equal(await label.textContent(), `Alicia • ${expected}`);
              }
              assert.deepEqual(
                await storedRating(page),
                verificationFirst ? settledHost : null,
              );
              assert.equal(
                await page.evaluate(
                  (key) => localStorage.getItem(key),
                  applicationStorageKey("playerRating"),
                ),
                String(expected),
              );
              assert.equal(ratingReads, 1);
              return;
            }
            const menu = page.locator('button:has(img[alt=""][src^="data:"])');
            const card = page.locator('[data-shiny-card="true"]');
            const row = page
              .locator("tr")
              .filter({ hasText: fallback || otherTab ? "Alice" : "Bob" });
            const rollback = latestSource.startsWith("API rollback");
            /** @type {unknown[]} */
            const lookups = [];
            if (reconnect) {
              await page.route("**/profiles/lookup", async (route) => {
                const request = route.request().postDataJSON();
                if (request.id !== hostId) return route.fallback();
                lookups.push(request);
                const headers = { "Access-Control-Allow-Origin": "*" };
                if (rollback && request.includeProfileRevision)
                  return route.fulfill({
                    status: 400,
                    headers,
                    json: {
                      ok: false,
                      error: "invalid-argument",
                      message: "invalid-request",
                    },
                  });
                requested.resolve();
                await release.promise;
                const { profileRevision, ...stats } = rankedHost;
                await route.fulfill({
                  headers,
                  json: {
                    ok: true,
                    profile: {
                      ...host,
                      ...stats,
                      ...(!rollback && { profileRevision }),
                      username: "Alicia",
                    },
                  },
                });
              });
              await reconnectHost();
            } else await menu.hover();
            if (lateLeaderboard) await withinDeadline(requested.promise, 5_000);
            if (otherTab) {
              assert.ok(await page.getByText("Alice • 2631").isVisible());
              assert.deepEqual(await storedRating(page), settledHost);
              await saveRatingInAnotherTab(page, otherTab);
              if (reconnect) {
                const request = { kind: "login", id: hostId };
                assert.deepEqual(lookups, [
                  { ...request, includeProfileRevision: true },
                  ...(rollback ? [request] : []),
                ]);
                release.resolve();
                await page
                  .getByText(`Alicia • ${expectedHost.rating}`, { exact: true })
                  .waitFor({ timeout: 5_000 });
                assert.deepEqual(await storedRating(page), expectedHost);
                return;
              }
            } else {
              await (lateLeaderboard ? bob : row).click({ timeout: 5_000 });
              await card
                .getByText(String(initialRating), { exact: true })
                .waitFor({ timeout: 5_000 });
            }
            const response = page.waitForResponse(delayedRead);
            release.resolve();
            await (await response).finished();
            await page.evaluate(() => new Promise(requestAnimationFrame));
            assert.deepEqual(leaderboardRequest, {
              type: "rating",
              includeProfileRevision: true,
            });
            await page
              .getByText(`Alice • ${expectedHost.rating}`, { exact: true })
              .waitFor({ timeout: 5_000 });
            assert.ok(
              await page.getByText("Bob • 2175", { exact: true }).isVisible(),
            );
            assert.deepEqual(await storedRating(page), expectedHost);
            if (otherTab) {
              assert.equal(await row.locator("td").first().textContent(), "1");
            } else {
              assert.ok(
                await card
                  .getByText(expectedCardRating, { exact: true })
                  .isVisible(),
              );
              assert.ok(
                await card
                  .getByText(fallback ? "gp: 5" : "gp: 9", { exact: true })
                  .isVisible(),
              );
              if (lateLeaderboard) await menu.hover();
            }
            await row
              .getByText(expectedCardRating, { exact: true })
              .waitFor({ timeout: 5_000 });
            await page.evaluate(async () => {
              const { hideShinyCard } =
                await import("/src/ui/shinyCardUiPort.ts");
              hideShinyCard();
            });
            await row.click({ timeout: 5_000 });
            await card
              .getByText(expectedCardRating, { exact: true })
              .waitFor({ timeout: 5_000 });
          } finally {
            delayedLookup?.resolve();
            release.resolve();
          }
        },
        {
          inviteId: "auto_abcdefghijk",
          healthyCoreSockets: true,
          sessionMode: "restored",
          holdExtras: false,
          beforeNavigate: async (page) => {
            const headers = await mockWagerPlayer(page, host, false);
            await page.route("**/profiles/lookup", (route) =>
              route.request().postDataJSON().id === guestId
                ? route.fulfill({ headers, json: { ok: true, profile: guest } })
                : route.fallback(),
            );
            await page.route("**/leaderboards/read", (route) => {
              leaderboardRequest = route.request().postDataJSON();
              return route.fulfill({
                headers,
                json: { ok: true, profiles },
              });
            });
            await page.route("**/ratings/read", (route) => {
              ratingReads++;
              const request = route.request().postDataJSON();
              return route.fulfill({
                headers,
                json: {
                  ...request,
                  ok: true,
                  state: "settled",
                  player: settledHost,
                  opponent: matchIsNewer ? second : first,
                },
              });
            });
            await page.route(delayedRead, async (route) => {
              requested.resolve();
              await release.promise;
              return route.fallback();
            });
          },
        },
      );
    },
  );
}
