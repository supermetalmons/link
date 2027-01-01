import { canonicalProfile } from "./fixtures/canonicalData.mjs";
import { canonicalScoreMatchPair } from "./fixtures/completedMatchPair.mjs";
import assert from "node:assert/strict";
import { createEmptyMaterials, sumMaterials } from "@mons/shared/mining";
import { browserTest as test } from "./support/browserTest.ts";
import { applicationStorageKey } from "../src/session/applicationDataStorage.ts";
import {
  deferred,
  guestId,
  hostId,
  inviteId,
  present,
  record,
  withinDeadline,
} from "./support/gameData.ts";
import { benchmark, fixture } from "./support/gameFixture.ts";
import {
  installGameStateProbe,
  navigateWithinApp,
} from "./support/gameActions.ts";
import {
  acknowledgeTimerClaim,
  agreedWager,
  assertResultPending,
  claimedTurn,
  confirmRejectedResignation,
  holdMatchRepair,
  whiteOpening,
} from "./support/matchScenarios.ts";
import { mockWagerPlayer } from "./support/profileScenarios.ts";
/** @typedef {import("./support/gameData.ts").MatchSnapshot} MatchSnapshot */
/** @typedef {import("./support/gameFixture.ts").LoadingOptions} LoadingOptions */
/** @typedef {import("./support/gameFixture.ts").LoadingFixtureContext} LoadingFixtureContext */

for (const eventId of [null, "NN3eRzoZo80"]) {
  test(
    `a server-settled ${eventId ? "event-owned game" : "regular automatch"} waits for a confirmed payout without browser settlement writes`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      const inviteId = "auto_abcdefghijk";
      await fixture(
        async ({
          page,
          requests,
          coreSocketsReady,
          publishMatch,
          publishWagers,
        }) => {
          await withinDeadline(coreSocketsReady);
          await installGameStateProbe(page);
          await page.waitForFunction(
            () => window.gameStateProbe().wager?.agreed?.count === 3,
          );
          const eventSnapshot =
            eventId &&
            `https://api.mons.link/events/snapshot?eventId=${eventId}`;
          if (
            eventSnapshot &&
            !requests.some(({ path }) => path === "/events/snapshot")
          )
            await page.waitForRequest(eventSnapshot);
          const refresh =
            eventSnapshot &&
            page.waitForRequest(eventSnapshot, { timeout: 3_000 });
          publishMatch({
            revision: 2,
            guestMatch: { ...record("black"), status: "surrendered" },
          });
          if (refresh) assert.equal((await refresh).method(), "GET");
          await page.waitForFunction(
            () => window.gameStateProbe().context.isGameOver,
          );
          assert.equal(
            await page.evaluate(() => window.gameStateProbe().wager?.resolved),
            null,
          );
          await publishWagers({
            revision: 2,
            wagers: { [inviteId]: { ...agreedWager, state: "settling" } },
          });
          await page.waitForFunction(
            () => window.gameStateProbe().wager?.state === "settling",
          );
          assert.equal(
            await page.evaluate(() => window.gameStateProbe().wager?.resolved),
            null,
          );
          await publishWagers({
            revision: 3,
            wagers: {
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
          });
          await page.waitForFunction(
            () => window.gameStateProbe().wager?.resolved?.resolvedAt === 2,
          );
          const state = await page.evaluate(() => window.gameStateProbe());
          assert.equal(state.context.isGameOver, true);
          assert.equal(state.wager?.resolved?.winnerId, hostId);
          assert.deepEqual(
            requests.filter(({ path }) =>
              [
                "/ratings/update",
                "/wagers/outcomes/resolve",
                "/events/state/sync",
              ].includes(path),
            ),
            [],
          );
        },
        {
          inviteId,
          healthyCoreSockets: true,
          initialMetadata: eventId
            ? { eventId, eventOwned: true, automatchStateHint: null }
            : {},
          initialWagers: { [inviteId]: agreedWager },
        },
      );
    },
  );
}

/** @param {string} actor @returns {typeof agreedWager} */
function offerBy(actor) {
  return {
    ...agreedWager,
    state: "proposed",
    agreed: null,
    proposals: { [actor]: { material: "dust", count: 3, createdAt: 1 } },
    proposedBy: { [actor]: true },
  };
}

const offeredWager = offerBy(hostId);

/**
 * @param {ReturnType<typeof canonicalProfile>} profile
 * @param {number} dust
 * @param {number} revision
 */
function wagerBalanceResponse(profile, dust, revision) {
  return {
    ok: true,
    playerUid: hostId,
    revision,
    frozen: { ...createEmptyMaterials(), dust },
    inventory: { profileId: profile.id, mining: profile.mining },
  };
}

/**
 * @param {import("playwright").Page} page
 * @param {number} dust
 */
async function readyWagerBalance(page, dust) {
  await installGameStateProbe(page);
  const balance = await page.evaluateHandle(async () => {
    const { readAvailableMaterials } =
      await import("/src/services/availableMaterials.ts");
    return () => {
      const {
        availableMaterials,
        hasConfirmedSnapshot,
        frozenMaterialsStatus,
      } = readAvailableMaterials();
      return {
        active: window.gameStateProbe().activeMatchId,
        dust: availableMaterials.dust,
        hasConfirmedSnapshot,
        frozenMaterialsStatus,
      };
    };
  });
  await page.waitForFunction(
    ({ read, dust }) => {
      const state = read();
      return state.frozenMaterialsStatus === "ready" && state.dust === dust;
    },
    { read: balance, dust },
  );
  return balance;
}

for (const [kind, phase, expectedReads] of /** @type {const} */ ([
  ["loss", "agreed", 2],
  ["loss", "settling", 2],
  ["loss", "settled", 1],
  ["loss", "settled", 0],
  ["win", "reopened", 1],
  ["win", "missed partial acceptance", 2],
  ["win", "accepted in another tab", 1],
  ["offer", "reopened", 1],
  ["offer", "equal unrelated hold", 1],
  ["offer", "proposed", 1],
  ["offer", "settling", 1],
  ["offer", "settled", 1],
  ["offer", "send", 1],
  ["offer", "cancel", 1],
])) {
  const polled = expectedReads === 0;
  const reopened = phase === "reopened";
  const partial = phase === "missed partial acceptance";
  const crossTab = phase === "accepted in another tab";
  const mutation = phase === "send" || phase === "cancel";
  test(
    kind === "loss"
      ? `a loss reaches home inventory with unrelated holds intact (${phase}, ${polled ? "after" : "before"} the final balance read)`
      : kind === "win"
        ? `a win reaches home inventory with unrelated holds intact (${phase})`
        : `home refreshes a proposal balance before the final match read (${phase})`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      const inventoryRead = deferred();
      const release = deferred();
      const headers = { "Access-Control-Allow-Origin": "*" };
      const initial = canonicalProfile();
      initial.mining.materials.dust = 8;
      const final = structuredClone(initial);
      const sending = phase === "send";
      const initialWager = crossTab
        ? offerBy(guestId)
        : kind === "offer" || partial
          ? offeredWager
          : agreedWager;
      const pendingWager = structuredClone(
        kind === "offer" ? offeredWager : agreedWager,
      );
      if (phase === "settling") pendingWager.state = phase;
      const { agreed } = pendingWager;
      if (partial) Object.assign(present(agreed), { count: 1, total: 2 });
      if (crossTab) {
        pendingWager.proposedBy = initialWager.proposedBy;
        Object.assign(present(agreed), {
          proposerId: guestId,
          accepterId: hostId,
        });
      }
      /** @type {typeof initialWager} */
      const settledWager = {
        ...pendingWager,
        state: "settled",
        proposals: {},
        resolved: agreed && {
          winnerId: kind === "win" ? hostId : guestId,
          loserId: kind === "win" ? guestId : hostId,
          material: agreed.material,
          count: agreed.count,
          total: agreed.total,
          resolvedAt: 2,
        },
      };
      if (agreed)
        final.mining.materials.dust +=
          kind === "win" ? agreed.count : -agreed.count;
      const unrelated = phase === "equal unrelated hold" ? 3 : 1;
      const initialHeld = unrelated + (sending ? 0 : 3);
      const finalHeld = unrelated + (sending ? 3 : 0);
      /** @type {Partial<MatchSnapshot>} */
      const terminal =
        kind === "win"
          ? { guestMatch: { ...record("black"), status: "surrendered" } }
          : { hostMatch: { ...record("white"), status: "surrendered" } };
      const storageKey = applicationStorageKey("playerMiningMaterials");
      let changed = false;
      let profileReads = 0;
      /** @type {string[]} */
      const homeReads = [];
      let settled = expectedReads < 2;
      await fixture(
        async ({ page, coreSocketsReady, publishWagers, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          const balance = await readyWagerBalance(page, 8 - initialHeld);
          if (!sending)
            await page.waitForFunction(
              (state) => window.gameStateProbe().wager?.state === state,
              initialWager.state,
            );
          try {
            if (mutation) {
              await page.route(
                `**/wagers/proposals/${phase}?inventory=1`,
                async (route) => {
                  await publishWagers({
                    revision: 2,
                    wagers: sending ? { [inviteId]: offeredWager } : {},
                  });
                  changed = true;
                  await route.fulfill({
                    headers,
                    json: sending ? { ok: true, count: 3 } : { ok: true },
                  });
                },
              );
              const response = await page.evaluate(async (sending) => {
                const { wagerClient } =
                  await import("/src/connection/connection.ts");
                return sending
                  ? wagerClient.sendWagerProposal("dust", 3)
                  : wagerClient.cancelWagerProposal();
              }, sending);
              assert.equal(response.ok, true);
            } else {
              if (!reopened) publishMatch({ revision: 2, ...terminal });
              await page.waitForFunction(
                () => window.gameStateProbe().context.isGameOver,
              );
              changed = true;
              if (phase === "settling" || phase === "settled") {
                await publishWagers({
                  revision: 2,
                  wagers: {
                    [inviteId]:
                      phase === "settled" ? settledWager : pendingWager,
                  },
                });
                await page.waitForFunction(
                  (phase) => window.gameStateProbe().wager?.state === phase,
                  phase,
                );
              }
            }
            if (mutation || phase === "settling" || phase === "settled")
              await withinDeadline(inventoryRead.promise, 5000);
            if (polled)
              await page.waitForFunction(
                (key) =>
                  JSON.parse(localStorage.getItem(key) ?? "{}").dust === 5,
                storageKey,
              );
            await navigateWithinApp(page, "/");
            if (!mutation && !crossTab)
              assert.deepEqual(await balance.evaluate((read) => read()), {
                active: null,
                dust: 8 - initialHeld,
                hasConfirmedSnapshot: false,
                frozenMaterialsStatus: polled ? "idle" : "updating",
              });
          } finally {
            release.resolve();
          }
          const available = final.mining.materials.dust - finalHeld;
          await page.waitForFunction(
            ({ read, dust, total, key }) => {
              const state = read();
              return (
                JSON.parse(localStorage.getItem(key) ?? "{}").dust === total &&
                state.dust === dust &&
                state.frozenMaterialsStatus === "idle"
              );
            },
            {
              read: balance,
              dust: available,
              total: final.mining.materials.dust,
              key: storageKey,
            },
            { timeout: 8_000 },
          );
          assert.deepEqual(await balance.evaluate((read) => read()), {
            active: null,
            dust: available,
            hasConfirmedSnapshot: false,
            frozenMaterialsStatus: "idle",
          });
          assert.equal(profileReads, 0);
          const attempt =
            mutation || phase === "settled"
              ? ["balance"]
              : ["wagers", "balance"];
          assert.deepEqual(
            homeReads,
            Array(expectedReads).fill(attempt).flat(),
          );
        },
        {
          sessionMode: "restored",
          healthyCoreSockets: true,
          holdExtras: false,
          ...(reopened && { initialMatch: terminal }),
          initialWagers: sending ? {} : { [inviteId]: initialWager },
          beforeNavigate: async (page) => {
            await page.route("**/auth/identity", (route) =>
              route.fulfill({ headers, json: { ok: true, profile: initial } }),
            );
            await page.route("**/profiles/lookup", async (route) => {
              if (route.request().postDataJSON().id !== hostId)
                return route.fallback();
              if (changed) {
                profileReads++;
                await release.promise;
              }
              await route.fulfill({
                headers,
                json: { ok: true, profile: changed ? final : initial },
              });
            });
            await page.route(`**/invites/${inviteId}/wagers`, async (route) => {
              if (mutation || new URL(page.url()).pathname !== "/")
                return route.fallback();
              homeReads.push("wagers");
              await release.promise;
              await route.fulfill({
                headers,
                json: {
                  ok: true,
                  snapshot: {
                    inviteId,
                    revision: settled ? 3 : 2,
                    wagers: {
                      [inviteId]: settled ? settledWager : pendingWager,
                    },
                  },
                },
              });
            });
            await page.route(
              "**/wagers/frozen/read?inventory=1",
              async (route) => {
                const home = new URL(page.url()).pathname === "/";
                if (changed && !home) {
                  inventoryRead.resolve();
                  if (!polled) {
                    await release.promise;
                    return route.abort();
                  }
                }
                if (home) {
                  homeReads.push("balance");
                  await release.promise;
                }
                const released = changed && settled;
                if (home) settled = true;
                await route.fulfill({
                  headers,
                  json: wagerBalanceResponse(
                    released ? final : initial,
                    released
                      ? finalHeld
                      : home && partial
                        ? unrelated + 1
                        : initialHeld,
                    released ? 3 : home && partial ? 2 : 1,
                  ),
                });
              },
            );
          },
        },
      );
    },
  );
}

/** @param {string} [proposer] @returns {LoadingOptions} */
function wagerControlsFixture(proposer, withIsland = false) {
  const host = canonicalProfile({ id: "host-profile", username: "Alice" });
  const guest = canonicalProfile({ id: "guest-profile", username: "Bob" });
  host.mining.materials.dust = 8;
  return {
    healthyCoreSockets: true,
    holdExtras: false,
    sessionMode: "restored",
    initialWagers: proposer ? { [inviteId]: offerBy(proposer) } : {},
    beforeNavigate: async (page) => {
      const headers = await mockWagerPlayer(page, host, withIsland);
      await page.route("**/profiles/lookup", (route) =>
        route.request().postDataJSON().id === guestId
          ? route.fulfill({ headers, json: { ok: true, profile: guest } })
          : route.fallback(),
      );
      await page.route("**/wagers/frozen/read?inventory=1", (route) =>
        route.fulfill({
          headers,
          json: wagerBalanceResponse(host, proposer === hostId ? 3 : 0, 1),
        }),
      );
    },
  };
}

test(
  "the open wager picker applies a changed total and hold together",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady }) => {
        await withinDeadline(coreSocketsReady);
        await page
          .getByRole("button", { name: "Voice Reaction", exact: true })
          .click();
        await page.getByText("Propose a Wager", { exact: true }).click();
        const original = page.getByRole("button", { name: "8", exact: true });
        const amounts = await original.evaluateHandle((button) => {
          const values = new Set([button.textContent]);
          const observer = new MutationObserver(() =>
            values.add(button.textContent),
          );
          observer.observe(button, {
            childList: true,
            subtree: true,
            characterData: true,
          });
          return () => {
            observer.disconnect();
            return [...values];
          };
        });
        const latest = canonicalProfile({
          id: "host-profile",
          username: "Alice",
        });
        latest.mining.materials.dust = 12;
        await page.route("**/wagers/frozen/read?inventory=1", (route) =>
          route.fulfill({
            headers: { "Access-Control-Allow-Origin": "*" },
            json: wagerBalanceResponse(latest, 3, 2),
          }),
        );
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
        await page
          .getByRole("button", { name: "9", exact: true, disabled: false })
          .waitFor();
        assert.deepEqual(await amounts.evaluate((collect) => collect()), [
          "8",
          "9",
        ]);
      },
      {
        ...wagerControlsFixture(),
        initialMatch: { hostMatch: claimedTurn().hostMatch },
      },
    );
  },
);

for (const cancelledHere of [true, false]) {
  test(
    cancelledHere
      ? "a paired cancellation keeps the displayed partial acceptance usable when polling fails"
      : "a remote release disables acceptance until the new balance is verified",
    { skip: benchmark, timeout: 30_000 },
    async () => {
      await fixture(
        async ({ page, coreSocketsReady, publishWagers }) => {
          await withinDeadline(coreSocketsReady);
          const headers = { "Access-Control-Allow-Origin": "*" };
          const host = canonicalProfile({
            id: "host-profile",
            username: "Alice",
          });
          host.mining.materials.dust = 8;
          const offer = offerBy(guestId);
          present(offer.proposals[guestId]).count = 8;
          offer.proposedBy[hostId] = true;
          const update = { revision: 3, wagers: { [inviteId]: offer } };
          const poll = "**/wagers/frozen/read?inventory=1";
          const failed = deferred();
          await page.locator('[data-wager-pile="player"]').last().waitFor();
          await page.route(poll, async (route) => {
            await route.abort();
            failed.resolve();
          });
          if (cancelledHere) {
            await page.route(
              "**/wagers/proposals/cancel?inventory=1",
              async (route) => {
                await publishWagers(update);
                await route.fulfill({
                  headers,
                  json: { ok: true, balance: wagerBalanceResponse(host, 3, 3) },
                });
              },
            );
            await page.locator('[data-wager-pile="player"]').last().click();
            await page.getByRole("button", { name: "Cancel Proposal" }).click();
          } else {
            await publishWagers(update);
          }
          await withinDeadline(failed.promise, 4000);
          await page.locator('[data-wager-pile="opponent"]').last().click();
          if (!cancelledHere) {
            await page
              .getByRole("button", {
                name: "Balance unavailable",
                disabled: true,
              })
              .waitFor({ timeout: 4000 });
            await page
              .getByRole("button", { name: "Decline", disabled: false })
              .waitFor();
            await page.route(poll, (route) =>
              route.fulfill({
                headers,
                json: wagerBalanceResponse(host, 0, 2),
              }),
            );
            await page.evaluate(() =>
              window.dispatchEvent(new Event("online")),
            );
          }
          const accepted = deferred();
          const maxCount = cancelledHere ? 5 : 8;
          await page.route(
            "**/wagers/proposals/accept?inventory=1",
            async (route) => {
              assert.deepEqual(route.request().postDataJSON(), {
                inviteId,
                matchId: inviteId,
                maxCount,
              });
              await route.fulfill({
                headers,
                json: { ok: true, count: maxCount },
              });
              accepted.resolve();
            },
          );
          await page
            .getByRole("button", {
              name: cancelledHere ? "Accept (5)" : "Accept",
              exact: true,
              disabled: false,
            })
            .click({ timeout: 4000 });
          await withinDeadline(accepted.promise, 4000);
        },
        {
          ...wagerControlsFixture(hostId),
          initialMatch: { hostMatch: claimedTurn().hostMatch },
        },
      );
    },
  );
}

test(
  "Island marks an offer from another tab unverified until its hold arrives",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady, publishWagers }) => {
        await withinDeadline(coreSocketsReady);
        await readyWagerBalance(page, 8);
        const poll = "**/wagers/frozen/read?inventory=1";
        await page.route(poll, (route) => route.abort());
        await publishWagers({
          revision: 2,
          wagers: { [inviteId]: offeredWager },
        });
        await page.getByRole("button", { name: "Island", exact: true }).click();
        const warning = page.getByText("Balance unverified", { exact: true });
        await warning.waitFor({ timeout: 4000 });
        const host = canonicalProfile({ id: "host-profile" });
        host.mining.materials.dust = 8;
        await page.route(poll, (route) =>
          route.fulfill({
            headers: { "Access-Control-Allow-Origin": "*" },
            json: wagerBalanceResponse(host, 3, 2),
          }),
        );
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
        await warning.waitFor({ state: "hidden", timeout: 4000 });
        const counters = page.getByRole("group", { name: "Island materials" });
        assert.equal(await counters.locator("span").first().innerText(), "5");
      },
      {
        ...wagerControlsFixture(undefined, true),
        initialMatch: { hostMatch: claimedTurn().hostMatch },
      },
    );
  },
);

for (const scenario of ["paired", "missing", "mining"]) {
  const withBalance = scenario === "paired";
  test(
    withBalance
      ? "Island uses the balance returned by a replayed offer when the next poll fails"
      : scenario === "mining"
        ? "Island updates a verified wager balance while mined drops await collection"
        : "Island marks a wager balance unverified until the next successful poll",
    { skip: benchmark, timeout: 30_000 },
    async () => {
      await fixture(
        async ({ page, coreSocketsReady, publishWagers }) => {
          await withinDeadline(coreSocketsReady);
          await page
            .getByRole("button", { name: "Voice Reaction", exact: true })
            .click();
          await page.getByText("Propose a Wager", { exact: true }).click();
          await page.getByRole("button", { name: "8", exact: true }).waitFor();
          const host = canonicalProfile({
            id: "host-profile",
            username: "Alice",
          });
          host.mining.materials.dust = withBalance ? 26 : 8;
          const headers = { "Access-Control-Allow-Origin": "*" };
          const refresh = deferred();
          let sent = false;
          await page.route(
            "**/wagers/frozen/read?inventory=1",
            async (route) => {
              if (!sent)
                return route.fulfill({
                  headers,
                  json: wagerBalanceResponse(host, 3, 2),
                });
              await route.abort();
              refresh.resolve();
            },
          );
          await page.route(
            "**/wagers/proposals/send?inventory=1",
            async (route) => {
              sent = true;
              await publishWagers({
                revision: 2,
                wagers: { [inviteId]: offeredWager },
              });
              await route.fulfill({
                headers,
                json: {
                  ok: true,
                  count: 3,
                  balance: withBalance
                    ? wagerBalanceResponse(host, 4, 3)
                    : null,
                },
              });
            },
          );
          await page.evaluate(() => window.dispatchEvent(new Event("online")));
          await page
            .getByRole("button", {
              name: withBalance ? "23" : "5",
              exact: true,
            })
            .click({ clickCount: 3 });
          await page.getByText("Propose", { exact: true }).click();
          await withinDeadline(refresh.promise, 5_000);
          if (scenario === "mining") {
            await page.route("**/rocks/{gan,materials}/*.webp", (route) =>
              route.fulfill({
                headers,
                contentType: "image/svg+xml",
                body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"/>',
              }),
            );
            await page.route("**/mining/rock", (route) => {
              const { date, materials } = route.request().postDataJSON();
              host.mining = {
                lastRockDate: date,
                materials: sumMaterials(host.mining.materials, materials),
              };
              return route.fulfill({
                headers,
                json: { ok: true, mining: host.mining },
              });
            });
          }
          await page
            .getByRole("button", { name: "Island", exact: true })
            .click();
          const warning = page.getByText("Balance unverified", { exact: true });
          if (withBalance) {
            await page
              .getByText("22", { exact: true })
              .waitFor({ timeout: 4_000 });
            assert.equal(await warning.isVisible(), false);
            return;
          }
          await warning.waitFor({ timeout: 4_000 });
          if (scenario === "mining") {
            await page.evaluate(() => {
              Math.random = () => 0.5;
            });
            await page
              .locator('img[src*="/rocks/gan/"]')
              .click({ clickCount: 7 });
            await page
              .locator('[data-fx="material-drop"]')
              .first()
              .waitFor({ timeout: 4_000 });
          }
          await page.route("**/wagers/frozen/read?inventory=1", (route) =>
            route.fulfill({ headers, json: wagerBalanceResponse(host, 6, 3) }),
          );
          await page.evaluate(() => window.dispatchEvent(new Event("online")));
          await warning.waitFor({ state: "hidden", timeout: 4_000 });
          const counters = page.getByRole("group", {
            name: "Island materials",
          });
          assert.deepEqual(await counters.locator("span").allTextContents(), [
            "2",
            "0",
            "0",
            "0",
            "0",
          ]);
        },
        {
          ...wagerControlsFixture(undefined, true),
          initialMatch: { hostMatch: claimedTurn().hostMatch },
        },
      );
    },
  );
}

test(
  "home keeps an acknowledged offer when cancellation fails after navigation",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    await fixture(
      async ({ page, coreSocketsReady, publishWagers }) => {
        await withinDeadline(coreSocketsReady);
        const balance = await readyWagerBalance(page, 8);
        const headers = { "Access-Control-Allow-Origin": "*" };
        const homeRefresh = deferred();
        let sent = false;
        await page.route("**/wagers/frozen/read?inventory=1", async (route) => {
          if (!sent) return route.fallback();
          const home = new URL(page.url()).pathname === "/";
          await route.abort();
          if (home) homeRefresh.resolve();
        });
        await page.route(
          "**/wagers/proposals/send?inventory=1",
          async (route) => {
            sent = true;
            await publishWagers({
              revision: 2,
              wagers: { [inviteId]: offeredWager },
            });
            await route.fulfill({ headers, json: { ok: true, count: 3 } });
          },
        );
        /** @type {PromiseWithResolvers<import("playwright").Route>} */
        const cancellation = Promise.withResolvers();
        await page.route("**/wagers/proposals/cancel?inventory=1", (route) =>
          cancellation.resolve(route),
        );
        await page
          .getByRole("button", { name: "Voice Reaction", exact: true })
          .click();
        await page.getByText("Propose a Wager", { exact: true }).click();
        await page
          .getByRole("button", { name: "8", exact: true })
          .click({ clickCount: 3 });
        await page.getByText("Propose", { exact: true }).click();
        await page.waitForFunction(
          (read) =>
            read().dust === 5 && read().frozenMaterialsStatus === "unavailable",
          balance,
        );
        await page.locator('[data-wager-pile="player"]').last().click();
        await page
          .getByRole("button", { name: "Cancel Proposal", exact: true })
          .click();
        const request = await withinDeadline(cancellation.promise, 4000);
        assert.equal(await balance.evaluate((read) => read().dust), 8);
        await navigateWithinApp(page, "/");
        assert.equal(await balance.evaluate((read) => read().dust), 5);
        await request.fulfill({
          headers,
          json: { ok: false, reason: "manual-review-required" },
        });
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
        await withinDeadline(homeRefresh.promise, 5000);
        assert.equal(await balance.evaluate((read) => read().dust), 5);
      },
      {
        ...wagerControlsFixture(),
        initialMatch: { hostMatch: claimedTurn().hostMatch },
      },
    );
  },
);

for (const score of [false, true]) {
  test(
    `a ${score ? "scoring win" : "timer victory"} during a wager request prevents a second submission`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      const { hostMatch, guestMatch, ended } = claimedTurn();
      await fixture(
        async ({ page, coreSocketsReady, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          /** @type {PromiseWithResolvers<import("playwright").Route>} */
          const submitted = Promise.withResolvers();
          let attempts = 0;
          await page.route("**/wagers/proposals/send?inventory=1", (route) => {
            if (++attempts > 1) return route.abort();
            submitted.resolve(route);
          });
          await page
            .getByRole("button", { name: "Voice Reaction", exact: true })
            .click();
          await page.getByText("Propose a Wager", { exact: true }).click();
          await page.getByRole("button", { name: "8", exact: true }).click();
          await page.getByText("Propose", { exact: true }).click();
          const post = await withinDeadline(submitted.promise, 4000);
          const again = page.getByRole("button", {
            name: "Play Again",
            exact: true,
          });
          const repair = score ? null : await holdMatchRepair(page);
          if (repair) {
            publishMatch({ revision: 2, hostMatch: ended, guestMatch: null });
            await withinDeadline(repair.requested, 4000);
            await assertResultPending(page);
          } else {
            publishMatch({
              revision: 2,
              ...canonicalScoreMatchPair({ hostColor: "white" }),
            });
            await again.waitFor();
          }
          const refreshed = page.waitForResponse(
            `**/invites/${inviteId}/wagers`,
            {
              timeout: 4000,
            },
          );
          await post.fulfill({
            status: 503,
            json: { ok: false, error: "unavailable" },
          });
          await refreshed;
          assert.equal(attempts, 1);
          await repair?.respond({ revision: 3, hostMatch: ended, guestMatch });
          await again.waitFor();
        },
        { ...wagerControlsFixture(), initialMatch: { hostMatch } },
      );
    },
  );
}

test(
  "an acknowledged timer claim locks new and incoming wagers until the next round",
  { skip: benchmark, timeout: 30_000 },
  async () => {
    const { hostMatch, guestMatch, ended } = claimedTurn();
    await fixture(
      async ({ page, coreSocketsReady, publishNextRematch }) => {
        await withinDeadline(coreSocketsReady);
        const reaction = page.getByRole("button", {
          name: "Voice Reaction",
          exact: true,
        });
        const propose = page.getByText("Propose a Wager", { exact: true });
        const pile = page.locator('[data-wager-pile="opponent"]').last();
        const actions = page.getByRole("button", {
          name: /^(Accept|Decline)/,
          disabled: false,
        });
        await reaction.click();
        await propose.waitFor();
        await reaction.click();
        await pile.click();
        await actions.filter({ hasText: "Accept" }).waitFor();
        assert.equal(await actions.count(), 2);

        const repair = await acknowledgeTimerClaim(page);
        await reaction.click();
        await page.getByText("yo", { exact: true }).waitFor();
        assert.equal(await propose.count(), 0);
        await reaction.click();
        await pile.click();
        assert.equal(await actions.count(), 0);
        await repair.respond({ revision: 2, hostMatch: ended, guestMatch });
        await page
          .getByRole("button", { name: "Play Again", exact: true })
          .waitFor();
        await reaction.click();
        await page.getByText("yo", { exact: true }).waitFor();
        assert.equal(await propose.count(), 0);
        await reaction.click();

        await publishNextRematch();
        await page
          .getByRole("button", { name: "Resign", exact: true })
          .waitFor();
        await reaction.click();
        await propose.waitFor({ timeout: 4000 });
      },
      { ...wagerControlsFixture(guestId), initialMatch: { hostMatch } },
    );
  },
);

for (const [panel, proposer] of /** @type {const} */ ([
  ["wager picker", undefined],
  ["incoming offer", guestId],
  ["outgoing offer", hostId],
])) {
  test(
    `a result from another tab locks the open ${panel}`,
    { skip: benchmark, timeout: 30_000 },
    async () => {
      const { hostMatch, guestMatch, ended } = claimedTurn();
      await fixture(
        async ({ page, coreSocketsReady, publishMatch }) => {
          await withinDeadline(coreSocketsReady);
          if (proposer) {
            const side = proposer === hostId ? "player" : "opponent";
            await page.locator(`[data-wager-pile="${side}"]`).last().click();
          } else {
            await page
              .getByRole("button", { name: "Voice Reaction", exact: true })
              .click();
            await page.getByText("Propose a Wager", { exact: true }).click();
            await page.getByRole("button", { name: "8", exact: true }).click();
          }
          const actions = page.getByRole("button", {
            name: /^(Propose|Accept|Decline|Cancel Proposal)/,
            disabled: false,
          });
          await actions.first().waitFor();
          const repair = await holdMatchRepair(page);
          publishMatch({ revision: 2, hostMatch: ended, guestMatch: null });
          await withinDeadline(repair.requested, 4000);
          await assertResultPending(page);
          await actions.first().waitFor({ state: "hidden", timeout: 2000 });
          await repair.respond({ revision: 3, hostMatch: ended, guestMatch });
          await page
            .getByRole("button", { name: "Play Again", exact: true })
            .waitFor();
          assert.equal(await actions.count(), 0);
        },
        { ...wagerControlsFixture(proposer), initialMatch: { hostMatch } },
      );
    },
  );
}

/**
 * @param {LoadingFixtureContext} game
 * @param {Awaited<ReturnType<typeof readyWagerBalance>>} balance
 * @param {typeof agreedWager.state} state
 */
async function recoverRejectedResignation(
  { page, nextMatchSocket },
  balance,
  state,
) {
  const resign = page.getByRole("button", { name: "Resign", exact: true });
  await resign.click();
  const reconnected = nextMatchSocket();
  await confirmRejectedResignation(page);
  await withinDeadline(reconnected, 5000);
  await resign.waitFor();
  await page.waitForFunction(
    ({ read, state }) => {
      const game = window.gameStateProbe();
      return (
        !game.context.isGameOver &&
        game.wager?.state === state &&
        read().frozenMaterialsStatus === "ready"
      );
    },
    { read: balance, state },
  );
}

for (const [action, name, rejectResignation] of /** @type {const} */ ([
  [
    "accepted",
    "home verifies an acceptance from another tab after a delayed surrender",
  ],
  ["timer", "home verifies a win after a delayed timer claim"],
  [
    "timer accepted",
    "home verifies an acceptance from another tab after a delayed timer claim",
  ],
  ["timer", "a rejected resignation preserves an earlier timer claim", true],
  [
    "timer accepted",
    "a rejected resignation preserves an earlier timer claim with a cross-tab acceptance",
    true,
  ],
  [
    "inventory",
    "opening Island refreshes an unrelated hold during a delayed surrender",
  ],
])) {
  test(
    name,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      const timer = action === "timer" || action === "timer accepted";
      const inventory = action === "inventory";
      const endpoint = timer
        ? "**/matches/timer/claim"
        : "**/matches/surrender";
      const button = timer ? "Claim Victory" : "Resign";
      const initial = action === "timer" ? agreedWager : offerBy(guestId);
      const held = inventory || initial.agreed ? 3 : 0;
      const profile = canonicalProfile();
      profile.mining.materials.dust = 8;
      const winnerId = timer ? hostId : guestId;
      const loserId = timer ? guestId : hostId;
      /** @type {typeof agreedWager} */
      const settled = {
        ...initial,
        state: "settled",
        proposals: {},
        agreed: inventory
          ? null
          : (initial.agreed ?? {
              ...present(agreedWager.agreed),
              proposerId: guestId,
              accepterId: hostId,
            }),
        resolved: inventory
          ? null
          : {
              winnerId,
              loserId,
              material: "dust",
              count: 3,
              total: 6,
              resolvedAt: 2,
            },
      };
      const release = deferred();
      const statusRead = deferred();
      /** @type {string[]} */
      const reads = [];
      let committed = false;
      await fixture(
        async (game) => {
          const { page, coreSocketsReady } = game;
          await withinDeadline(coreSocketsReady);
          const balance = await readyWagerBalance(page, 8 - held);
          await page.waitForFunction(
            (state) => window.gameStateProbe().wager?.state === state,
            initial.state,
          );
          try {
            await page
              .getByRole("button", { name: button, exact: true })
              .click();
            await Promise.all([
              page.waitForRequest(endpoint),
              page.getByText(button, { exact: true }).click(),
            ]);
            if (rejectResignation)
              await recoverRejectedResignation(game, balance, initial.state);
            await navigateWithinApp(page, "/");
            if (inventory) {
              await page
                .getByRole("button", { name: "Island", exact: true })
                .click();
              await page.waitForFunction((read) => read().dust === 8, balance, {
                timeout: 4000,
              });
              assert.deepEqual(reads, ["balance"]);
            }
          } finally {
            release.resolve();
          }
          await withinDeadline(statusRead.promise, 5000);
          const dust = inventory ? 8 : timer ? 11 : 5;
          await page.waitForFunction(
            ({ read, dust }) =>
              read().dust === dust && read().frozenMaterialsStatus === "idle",
            { read: balance, dust },
            { timeout: 4000 },
          );
          assert.deepEqual(await balance.evaluate((read) => read()), {
            active: null,
            dust,
            hasConfirmedSnapshot: false,
            frozenMaterialsStatus: "idle",
          });
          assert.deepEqual(
            reads,
            inventory ? ["balance", "wagers"] : ["wagers", "balance"],
          );
        },
        {
          sessionMode: "restored",
          healthyCoreSockets: true,
          holdExtras: false,
          ...(timer && {
            initialMatch: {
              hostMatch: {
                ...whiteOpening(
                  [3, 4, 5, 6, 7].map((column) => `l10,${column};l9,${column}`),
                ),
                timer: {
                  state: "running",
                  turnNumber: 2,
                  deadlineAtMs: Date.now() - 5000,
                },
              },
            },
          }),
          initialWagers: { [inviteId]: initial },
          beforeNavigate: async (page) => {
            const headers = await mockWagerPlayer(page, profile, inventory);
            await page.route(endpoint, async (route) => {
              await release.promise;
              committed = true;
              if (!inventory) profile.mining.materials.dust += timer ? 3 : -3;
              await route.fulfill({
                headers,
                json: timer
                  ? { ok: true }
                  : { ok: true, inviteId, matchId: inviteId, actorUid: hostId },
              });
            });
            await page.route(`**/invites/${inviteId}/wagers`, async (route) => {
              if (new URL(page.url()).pathname !== "/") return route.fallback();
              reads.push("wagers");
              const confirmed = committed;
              await route.fulfill({
                headers,
                json: {
                  ok: true,
                  snapshot: {
                    inviteId,
                    revision: confirmed ? 2 : 1,
                    wagers: { [inviteId]: confirmed ? settled : initial },
                  },
                },
              });
              if (confirmed) statusRead.resolve();
            });
            await page.route("**/wagers/frozen/read?inventory=1", (route) => {
              const home = new URL(page.url()).pathname === "/";
              if (home) reads.push("balance");
              const released = committed || (inventory && home);
              return route.fulfill({
                headers,
                json: wagerBalanceResponse(
                  profile,
                  released ? 0 : held,
                  released ? 2 : 1,
                ),
              });
            });
          },
        },
      );
    },
  );
}

for (const [scenario, wager, wake, failFirst] of /** @type {const} */ ([
  ["opponent declines after navigation", offeredWager, "online"],
  [
    "opponent declines while a home read spans a tab switch",
    offeredWager,
    "visible again",
  ],
  ["opening the island after a decline", offeredWager, "inventory"],
  ["Island refresh fails after a decline", offeredWager, "inventory", true],
  ["opponent surrenders after navigation", agreedWager, "pageshow"],
  ["rejected resignation restores play", agreedWager, null],
])) {
  test(
    `leaving an active match keeps home inventory current (${scenario})`,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 60_000,
    },
    async () => {
      const profile = canonicalProfile();
      profile.mining.materials.dust = 8;
      const staleRead = deferred();
      const release = deferred();
      let held = 3;
      /** @type {string[]} */
      const reads = [];
      await fixture(
        async (game) => {
          const { page, coreSocketsReady } = game;
          await withinDeadline(coreSocketsReady);
          const balance = await readyWagerBalance(page, 5);
          await page.waitForFunction(
            (state) => window.gameStateProbe().wager?.state === state,
            wager.state,
          );
          if (!wake)
            await recoverRejectedResignation(game, balance, wager.state);
          await navigateWithinApp(page, "/");
          if (wake) {
            if (wake === "visible again") {
              try {
                await page.evaluate(() =>
                  window.dispatchEvent(new Event("pageshow")),
                );
                await withinDeadline(staleRead.promise, 4000);
                held = 0;
                await page.evaluate(() => {
                  Object.defineProperty(document, "visibilityState", {
                    configurable: true,
                    value: "hidden",
                  });
                  document.dispatchEvent(new Event("visibilitychange"));
                  Reflect.deleteProperty(document, "visibilityState");
                  document.dispatchEvent(new Event("visibilitychange"));
                });
              } finally {
                release.resolve();
              }
            } else {
              held = 0;
              if (wager.agreed)
                profile.mining.materials.dust += wager.agreed.count;
              if (wake === "inventory") {
                await page
                  .getByRole("button", { name: "Island", exact: true })
                  .click();
                if (failFirst) {
                  await withinDeadline(staleRead.promise, 4000);
                  const warning = page.getByText("Balance unverified", {
                    exact: true,
                  });
                  await warning.waitFor({ timeout: 4000 });
                  await page.evaluate(() =>
                    window.dispatchEvent(new Event("online")),
                  );
                  await page
                    .getByText("8", { exact: true })
                    .waitFor({ timeout: 4000 });
                  await warning.waitFor({ state: "hidden", timeout: 4000 });
                }
              } else
                await page.evaluate(
                  (name) => window.dispatchEvent(new Event(name)),
                  wake,
                );
            }
            await page.waitForFunction(
              ({ read, dust }) => read().dust === dust,
              { read: balance, dust: profile.mining.materials.dust },
              { timeout: 4_000 },
            );
          }
          assert.deepEqual(await balance.evaluate((read) => read()), {
            active: null,
            dust: profile.mining.materials.dust - held,
            hasConfirmedSnapshot: false,
            frozenMaterialsStatus: "idle",
          });
          assert.deepEqual(
            reads,
            wake === "visible again" || failFirst
              ? ["balance", "balance"]
              : wake
                ? ["balance"]
                : [],
          );
        },
        {
          sessionMode: "restored",
          healthyCoreSockets: true,
          holdExtras: false,
          initialWagers: { [inviteId]: wager },
          beforeNavigate: async (page) => {
            const headers = await mockWagerPlayer(
              page,
              profile,
              wake === "inventory",
            );
            await page.route(`**/invites/${inviteId}/wagers`, (route) => {
              if (new URL(page.url()).pathname === "/") reads.push("wagers");
              return route.fallback();
            });
            await page.route(
              "**/wagers/frozen/read?inventory=1",
              async (route) => {
                const json = wagerBalanceResponse(profile, held, held ? 1 : 2);
                if (new URL(page.url()).pathname === "/") {
                  reads.push("balance");
                  if (failFirst && reads.length === 1) {
                    await route.abort();
                    staleRead.resolve();
                    return;
                  }
                  if (wake === "visible again" && reads.length === 1) {
                    staleRead.resolve();
                    await release.promise;
                  }
                }
                return route.fulfill({ headers, json });
              },
            );
          },
        },
      );
    },
  );
}
