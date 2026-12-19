import {
  createBrowserViteServer,
  startSharedBrowser,
} from "./browserViteServer.mjs";
import {
  canonicalAppearance,
  canonicalProfile,
  required,
} from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";

const environmentPath = fileURLToPath(
  new URL("./fixtures/leaderboardEnvironment.ts", import.meta.url),
);
/** @type {Awaited<ReturnType<typeof startSharedBrowser>>} */
let session;

before(async () => {
  const server = await createBrowserViteServer({
    resolve: {
      alias: [
        { find: /^.*\/utils\/ensResolver$/, replacement: environmentPath },
      ],
    },
    plugins: [
      {
        name: "leaderboard-browser-fixture",
        configureServer(server) {
          server.middlewares.use((request, response, next) => {
            if (request.url !== "/__leaderboard") return next();
            response.setHeader("Content-Type", "text/html");
            response.end(
              '<meta name="viewport" content="width=device-width,initial-scale=1"><style>body { margin: 32px; } #root { width: 360px; }</style><div id="root"></div><script type="module" src="/test/fixtures/leaderboardHarness.tsx"></script>',
            );
          });
        },
      },
    ],
  });
  session = await startSharedBrowser(server);
});

/** @param {(page: import("playwright").Page) => Promise<void>} run */
async function fixture(run) {
  const { browser, origin } = session;
  const page = await browser.newPage({
    viewport: { width: 900, height: 700 },
    hasTouch: true,
  });
  try {
    /** @type {string[]} */
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("https://cdn.lil.org/**", (route) =>
      route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="26" height="26"><rect width="26" height="26" fill="#789"/></svg>',
      }),
    );
    await page.goto(`${origin}/__leaderboard`);
    await page.waitForFunction(() => !!window.leaderboardHarness);
    await run(page);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

/** @param {string} name @param {(page: import("playwright").Page) => Promise<void>} run */
const mounted = (name, run) =>
  test(name, { timeout: 60000 }, () => fixture(run));
/**
 * @template {keyof typeof import("./fixtures/leaderboardHarness.tsx").leaderboardHarness} Method
 * @param {import("playwright").Page} page
 * @param {Method} method
 * @param {Parameters<typeof import("./fixtures/leaderboardHarness.tsx").leaderboardHarness[Method]>} args
 * @returns {Promise<Awaited<ReturnType<typeof import("./fixtures/leaderboardHarness.tsx").leaderboardHarness[Method]>>>}
 */
const call = (page, method, ...args) =>
  page.evaluate(
    ({ method, args }) =>
      Reflect.apply(
        window.leaderboardHarness[method],
        window.leaderboardHarness,
        args,
      ),
    { method, args },
  );
/** @param {import("playwright").Page} page */
const snapshot = (page) => call(page, "snapshot");
/** @param {import("playwright").Page} page */
const latestRequest = async (page) =>
  (await snapshot(page)).requests.length - 1;
/** @param {readonly {id: string}[] | null | undefined} entries */
const ids = (entries) => entries?.map((entry) => entry.id) ?? null;
/** @param {string} id @param {Partial<import("../src/connection/connectionModels").PlayerProfile>} [patch] @returns {import("../src/connection/connectionModels").PlayerProfile} */
const profile = (id, patch = {}) => ({
  ...canonicalAppearance(),
  id,
  eth: null,
  sol: null,
  username: id,
  emoji: 7,
  rating: 1500,
  totalManaPoints: 4,
  ...patch,
});
/** @param {string} id @param {Record<string, unknown>} patch @returns {Record<string, unknown>} */
const rawProfile = (id, patch) => ({ ...profile(id), ...patch });
/** @param {import("playwright").Page} page */
const refresh = async (page) => {
  await call(page, "render", { show: false });
  await call(page, "render", { show: true });
};

mounted(
  "cached rows hydrate while hidden and every visible selection refreshes",
  async (page) => {
    await call(page, "seedCache", "rating", [profile("cached-rating")]);
    await call(page, "render");
    assert.deepEqual(ids((await snapshot(page)).data), ["cached-rating"]);
    assert.deepEqual((await snapshot(page)).requests, []);

    await call(page, "render", { show: true });
    assert.deepEqual((await snapshot(page)).requests, ["rating"]);
    assert.deepEqual(ids((await snapshot(page)).data), ["cached-rating"]);
    await call(page, "complete", 0, [profile("fresh-rating")]);
    await call(page, "render", { show: false });
    assert.deepEqual(ids((await snapshot(page)).data), ["fresh-rating"]);

    await call(page, "seedCache", "mp", [profile("cached-mp")]);
    await call(page, "render", { leaderboardType: "mp" });
    assert.deepEqual(ids((await snapshot(page)).data), ["cached-mp"]);
    assert.equal((await snapshot(page)).requests.length, 1);
    await call(page, "render", { show: true });
    await call(page, "complete", 1, [profile("fresh-mp")]);
    await call(page, "render", { leaderboardType: "total" });
    assert.equal((await snapshot(page)).data, null);
    await call(page, "complete", 2, []);
    assert.deepEqual((await snapshot(page)).data, []);
    await refresh(page);
    assert.deepEqual((await snapshot(page)).requests, [
      "rating",
      "mp",
      "total",
      "total",
    ]);
  },
);

mounted(
  "replayed, superseded, hidden, and unmounted requests cannot commit",
  async (page) => {
    await call(page, "render", { show: true });
    assert.deepEqual((await snapshot(page)).requests, ["rating", "rating"]);
    await call(page, "complete", 0, [profile("strict-replay")]);
    assert.deepEqual((await snapshot(page)).cache, {});
    await call(page, "render", { leaderboardType: "mp" });
    await call(page, "complete", 1, [profile("old-type")]);
    assert.deepEqual((await snapshot(page)).cache, {});

    await call(page, "writeStorage", { profileId: "own", loginId: "login-a" });
    assert.equal((await snapshot(page)).currentProfileId, "");
    assert.equal((await snapshot(page)).requests.length, 3);
    await call(page, "render");
    await call(page, "complete", 2, [profile("old-identity")]);
    assert.deepEqual((await snapshot(page)).cache, {});
    await call(page, "complete", 3, [profile("current")]);
    assert.deepEqual(ids((await snapshot(page)).data), ["current", "own"]);
    await call(page, "writeStorage", { loginId: "login-b" });
    await call(page, "render");
    assert.equal((await snapshot(page)).requests.length, 5);
    await call(page, "render", { show: false });
    await call(page, "complete", 4, [profile("hidden")]);
    assert.deepEqual(ids((await snapshot(page)).cache.mp), ["current", "own"]);

    await call(page, "render", { show: true });
    await call(page, "dispose");
    const disposed = await snapshot(page);
    await call(page, "complete", 5, [profile("unmounted")]);
    assert.deepEqual(await snapshot(page), disposed);
  },
);

mounted(
  "own fallback reads current fields after flushing cosmetics and rejects another profile's stash",
  async (page) => {
    await call(page, "writeStorage", {
      profileId: "own",
      loginId: "login",
      username: "Before request",
      playerRating: 1677.6,
      playerNonce: 8,
      playerTotalManaPoints: 9,
      playerEmojiId: "invalid",
      playerEmojiAura: "rainbow",
      cardBackgroundId: 7,
      playerMiningMaterials: { dust: 5, slime: 0, gum: 0, metal: 0, ice: 0 },
    });
    await call(
      page,
      "stashProfile",
      "login",
      profile("someone-else", { rating: 9999 }),
    );
    await call(page, "render", { show: true });
    await call(page, "writeStorage", { username: "After request" });
    await call(page, "queueCosmetics", {
      cardBackgroundId: 0,
      profileMons: null,
    });
    assert.equal((await snapshot(page)).cosmeticWrites, 0);
    await call(page, "complete", await latestRequest(page), [
      profile("ranked"),
    ]);
    const result = await snapshot(page);
    assert.deepEqual(ids(result.data), ["ranked", "own"]);
    const own = required(required(result.data)[1]);
    assert.equal(own.username, "After request");
    assert.equal(own.rating, 1678);
    assert.equal(own.emoji, 1);
    assert.equal(own.aura, "rainbow");
    assert.equal(own.profile.nonce, 8);
    assert.equal(own.profile.cardBackgroundId, 0);
    assert.equal(own.profile.profileMons, null);
    assert.equal(result.cosmeticWrites, 2);
    assert.deepEqual(own.materials, {
      dust: 5,
      slime: 0,
      gum: 0,
      metal: 0,
      ice: 0,
    });
    assert.deepEqual(result.cache.rating, result.data);
  },
);

mounted(
  "matching stashed values retain nullish precedence and a server self row wins",
  async (page) => {
    await call(page, "writeStorage", {
      profileId: "own",
      loginId: "login",
      username: "stored",
      playerRating: 1777,
      playerEmojiAura: "rainbow",
      cardBackgroundId: 7,
      playerMiningMaterials: { dust: 5, slime: 0, gum: 0, metal: 0, ice: 0 },
    });
    await call(
      page,
      "stashRawProfile",
      "login",
      rawProfile("own", {
        username: "",
        rating: 0,
        win: false,
        nonce: 0,
        aura: "none",
        totalManaPoints: 0,
        cardBackgroundId: 0,
        profileMons: null,
        completedProblemIds: ["p1"],
        isTutorialCompleted: false,
        mining: { lastRockDate: null, materials: { slime: 3 } },
      }),
    );
    await call(page, "render", { show: true });
    await call(page, "complete", await latestRequest(page), []);
    const own = required(required((await snapshot(page)).data)[0]);
    assert.equal(own.username, "");
    assert.equal(own.rating, 0);
    assert.equal(own.win, false);
    assert.equal(own.aura, "none");
    assert.equal(own.mp, 0);
    assert.equal(own.profile.nonce, 0);
    assert.equal(own.profile.cardBackgroundId, 0);
    assert.deepEqual(own.profile.completedProblemIds, ["p1"]);
    assert.equal(own.profile.isTutorialCompleted, false);
    assert.equal(own.materials.dust, 0);
    assert.equal(own.materials.slime, 3);

    await refresh(page);
    await call(page, "queueCosmetics", { cardBackgroundId: 3 });
    const serverOwn = profile("own", { username: "Server own", rating: 1999 });
    await call(page, "complete", await latestRequest(page), [serverOwn]);
    const result = await snapshot(page);
    assert.equal(required(result.data).length, 1);
    assert.deepEqual(required(required(result.data)[0]).profile, serverOwn);
    assert.equal(result.cosmeticWrites, 1);
  },
);

mounted(
  "ENS enrichment accumulates by row and stale names cannot change another selection",
  async (page) => {
    await call(page, "render", { show: true });
    await call(page, "complete", await latestRequest(page), [
      profile("a", { username: null, eth: "0xa" }),
      profile("b", { username: "", eth: "0xb" }),
      profile("named", { eth: "0xnamed" }),
      profile("no-eth", { username: null, sol: "sol-address" }),
      profile("missing", { username: null, eth: "0xmissing" }),
    ]);
    assert.deepEqual((await snapshot(page)).ensRequests, [
      "0xa",
      "0xb",
      "0xmissing",
    ]);
    await call(page, "resolveEns", 1, "b.eth");
    await call(page, "resolveEns", 0, "a.eth");
    await call(page, "resolveEns", 2, null);
    let result = await snapshot(page);
    assert.deepEqual(
      required(result.data).map((row) => row.ensName),
      ["a.eth", "b.eth", null, null, null],
    );
    assert.deepEqual(result.cache.rating, result.data);

    await refresh(page);
    await call(page, "complete", await latestRequest(page), [
      profile("old", { username: null, eth: "0xold" }),
    ]);
    await call(page, "render", { leaderboardType: "mp" });
    await call(page, "complete", await latestRequest(page), [
      profile("new", { username: null, eth: "0xnew" }),
    ]);
    await call(page, "resolveEns", 3, "late-type.eth");
    assert.equal(
      required(required((await snapshot(page)).cache.rating)[0]).ensName,
      null,
    );
    await call(page, "render", { show: false });
    await call(page, "resolveEns", 4, "late-hidden.eth");
    result = await snapshot(page);
    assert.equal(required(required(result.data)[0]).ensName, null);
    assert.equal(required(required(result.cache.mp)[0]).ensName, null);

    await call(page, "render", { show: true });
    await call(page, "complete", await latestRequest(page), [
      profile("old-identity", { username: null, eth: "0xidentity" }),
    ]);
    await call(page, "writeStorage", { profileId: "own", loginId: "login" });
    await call(page, "render");
    await call(page, "complete", await latestRequest(page), [
      profile("last", { username: null, eth: "0xlast" }),
    ]);
    await call(page, "resolveEns", 5, "late-identity.eth");
    result = await snapshot(page);
    assert.deepEqual(ids(result.data), ["last", "own"]);
    assert.equal(required(required(result.data)[0]).ensName, null);
    assert.equal(required(required(result.cache.mp)[0]).ensName, null);
    assert.equal(required(required(result.cache.rating)[0]).ensName, null);
    await call(page, "dispose");
    const disposed = await snapshot(page);
    await call(page, "resolveEns", 6, "late-unmounted.eth");
    assert.deepEqual(await snapshot(page), disposed);
  },
);

mounted(
  "failures preserve rows or null and resetting the cache retains its existing nonreactive behavior",
  async (page) => {
    /** @type {string[]} */
    const logs = [];
    page.on("console", (message) => {
      if (message.type() === "error") logs.push(message.text());
    });
    await call(page, "render", { show: true });
    await call(page, "reject", await latestRequest(page));
    assert.equal((await snapshot(page)).data, null);
    assert.ok(
      logs.some((message) =>
        message.includes("Failed to fetch leaderboard data:"),
      ),
    );

    await call(page, "seedCache", "mp", [profile("cached")]);
    await call(page, "render", { leaderboardType: "mp" });
    await call(page, "reject", await latestRequest(page));
    assert.deepEqual(ids((await snapshot(page)).data), ["cached"]);
    await refresh(page);
    await call(page, "resetCache");
    assert.deepEqual((await snapshot(page)).cache, {});
    assert.deepEqual(ids((await snapshot(page)).data), ["cached"]);
    await call(page, "complete", await latestRequest(page), [
      profile("still-active", { username: null, eth: "0xactive" }),
    ]);
    assert.deepEqual(ids((await snapshot(page)).cache.mp), ["still-active"]);
    await call(page, "resetCache");
    await call(page, "resolveEns", 0, "active.eth");
    assert.equal(
      required(required((await snapshot(page)).cache.mp)[0]).ensName,
      "active.eth",
    );
  },
);

mounted(
  "a cold failure supports touch retry and a failed refresh keeps the verified rows",
  async (page) => {
    const retry = page.getByRole("button", { name: "Retry", exact: true });
    const failure = page.getByRole("status");
    const loading = page.getByText("UPDATING...", { exact: true });
    await call(page, "render", { mode: "view", show: true });
    await call(page, "render", { leaderboardType: "dust" });
    await call(page, "reject", 0);
    assert.ok(await loading.isVisible());
    assert.equal(await retry.count(), 0);

    await call(page, "reject", 1);
    assert.equal(await loading.count(), 0);
    assert.equal(await page.locator("table").count(), 0);
    assert.equal(await failure.textContent(), "Couldn’t load leaderboard.");
    await page.evaluate(() =>
      document.addEventListener(
        "touchstart",
        (event) => event.preventDefault(),
        {
          passive: false,
          once: true,
        },
      ),
    );
    await retry.tap();
    await loading.waitFor();
    assert.equal(await failure.count(), 0);
    assert.equal(await retry.count(), 0);
    assert.deepEqual((await snapshot(page)).requests, [
      "rating",
      "dust",
      "dust",
    ]);
    await call(page, "complete", 2, [
      canonicalProfile({ username: "Dust Leader" }),
    ]);
    assert.ok(await page.getByText("Dust Leader").isVisible());
    assert.equal(await loading.count(), 0);

    await refresh(page);
    await call(page, "reject", 3);
    assert.ok(await page.getByText("Dust Leader").isVisible());
    assert.equal(await failure.count(), 0);
    assert.equal(await retry.count(), 0);
  },
);

mounted(
  "Total and Dust refresh on every selection and keep their own verified balances",
  async (page) => {
    const player = canonicalProfile({ username: "Player" });
    player.mining.materials.dust = 100;
    player.mining.materials.ice = 5;
    const cells = page.locator("tbody td");
    await call(page, "render", {
      mode: "view",
      show: true,
      leaderboardType: "total",
    });
    await call(page, "complete", 0, [player]);
    assert.equal(await cells.last().textContent(), "105");
    assert.deepEqual(Object.keys((await snapshot(page)).cache), ["total"]);

    await call(page, "render", { leaderboardType: "dust" });
    assert.ok(await page.getByText("UPDATING...").isVisible());
    assert.equal(await cells.count(), 0);
    player.mining.materials.dust = 120;
    await call(page, "complete", 1, [player]);
    assert.equal(await cells.last().textContent(), "120");
    await call(page, "render", { leaderboardType: "total" });
    assert.equal(await cells.first().textContent(), "1");
    assert.equal(await cells.last().textContent(), "105");
    await call(page, "complete", 2, [player]);
    assert.equal(await cells.last().textContent(), "125");
    await call(page, "render", { leaderboardType: "dust" });
    assert.equal(await cells.last().textContent(), "120");
    assert.deepEqual((await snapshot(page)).requests, [
      "total",
      "dust",
      "total",
      "dust",
    ]);
  },
);

mounted(
  "Ice shares its pending request across a switch to Total and retries after failure",
  async (page) => {
    const loading = page.getByText("UPDATING...", { exact: true });
    const retry = page.getByRole("button", { name: "Retry" });
    await call(page, "render", {
      mode: "view",
      show: true,
      leaderboardType: "ice",
    });
    await call(page, "render", { leaderboardType: "total" });
    await call(page, "render", { leaderboardType: "ice" });
    assert.deepEqual((await snapshot(page)).requests, ["ice", "total"]);
    assert.ok(await loading.isVisible());
    await call(page, "reject", 0);
    assert.ok(await retry.isVisible());
    await retry.click();
    await loading.waitFor();
    await call(page, "render", { leaderboardType: "total" });
    await call(page, "render", { leaderboardType: "ice" });
    assert.deepEqual((await snapshot(page)).requests, ["ice", "total", "ice"]);
    await call(page, "complete", 2, [
      canonicalProfile({ username: "Ice Leader" }),
    ]);
    await call(page, "complete", 1, []);
    assert.ok(await page.getByText("Ice Leader").isVisible());
    assert.equal(await page.locator("tbody td:first-child").textContent(), "1");
    assert.equal(await retry.count(), 0);
    assert.deepEqual(Object.keys((await snapshot(page)).cache), ["ice"]);
  },
);

mounted(
  "empty and short leaderboards mark local fallback rows unranked and preserve server ranks",
  async (page) => {
    await call(page, "writeStorage", { profileId: "own" });
    await call(page, "render", { mode: "view", show: true });
    const rank = page.locator('tr[data-current="true"] td:first-child');
    const leader = canonicalProfile({ id: "first" });
    await call(page, "complete", 0, []);
    assert.equal(await rank.textContent(), "∅");
    await refresh(page);
    await call(page, "complete", 1, [leader]);
    assert.equal(await rank.textContent(), "∅");
    await refresh(page);
    await call(page, "complete", 2, [leader, canonicalProfile({ id: "own" })]);
    assert.equal(await rank.textContent(), "2");
  },
);

mounted(
  "the view retains own rank, card actions, and scroll resets across type and identity changes",
  async (page) => {
    const ranked = Array.from({ length: 99 }, (_, index) =>
      profile(`ranked-${index}`),
    );
    const own = profile("own", { username: "Own Player" });
    await call(page, "writeStorage", { profileId: "own", loginId: "login-a" });
    await call(page, "seedCache", "rating", [...ranked, own]);
    await call(page, "holdScrollResets");
    await call(page, "render", { mode: "view", show: true });
    const ownRow = page.locator('tr[data-current="true"]');
    assert.equal(await ownRow.locator("td").first().textContent(), "∅");
    assert.match(required(await ownRow.textContent()), /Own Player/);
    await ownRow.dispatchEvent("click");
    assert.deepEqual((await snapshot(page)).cards, [[own, "Own Player", true]]);
    await call(page, "flushScrollResets");

    await call(page, "scrollTo", 500);
    assert.equal((await snapshot(page)).scrollTop, 500);
    await call(page, "writeStorage", { loginId: "login-b" });
    await call(page, "render");
    assert.equal((await snapshot(page)).scrollResets, 1);
    assert.equal((await snapshot(page)).scrollTop, 500);
    await call(page, "render", { show: false });
    await call(page, "flushScrollResets");
    assert.equal((await snapshot(page)).scrollTop, 0);

    await call(page, "seedCache", "mp", [
      ...ranked,
      profile("own", { username: "Own MP", totalManaPoints: 321 }),
    ]);
    await call(page, "render", { show: true, leaderboardType: "mp" });
    assert.match(required(await ownRow.textContent()), /Own MP/);
    assert.equal(await ownRow.locator("td").last().textContent(), "321");
    assert.equal((await snapshot(page)).scrollTop, 0);
    await call(page, "flushScrollResets");
    await call(page, "scrollTo", 500);
    await call(page, "writeStorage", { profileId: "ranked-0" });
    await call(page, "render");
    assert.match(required(await ownRow.textContent()), /ranked-0/);
    assert.equal((await snapshot(page)).scrollResets, 1);
    await call(page, "flushScrollResets");
    assert.equal((await snapshot(page)).scrollTop, 0);

    await call(page, "render", { leaderboardType: "gum" });
    assert.equal(await page.locator("table").count(), 0);
    assert.equal(
      await page.getByText("UPDATING...", { exact: true }).count(),
      1,
    );
  },
);
