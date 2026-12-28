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
  "verified appearance updates the local fallback without refetching or replacing a ranked row",
  async (page) => {
    const stashed = canonicalProfile({
      id: "own",
      username: "Old",
      rating: 1680,
    });
    await call(page, "writeStorage", {
      profileId: stashed.id,
      loginId: "login",
      username: "Stale",
    });
    await call(page, "stashProfile", "login", stashed);
    await call(page, "render", { mode: "view", show: true });
    await call(page, "complete", await latestRequest(page), []);
    const row = page.locator('tr[data-current="true"]');
    await row.getByText("Old", { exact: true }).waitFor();
    await page.evaluate(
      async (value) => {
        const { ownProfileStore } =
          await import("/src/connection/ownProfileStore.ts");
        ownProfileStore.verify(
          {
            uid: "login",
            sessionId: "test",
            generation: "generation",
            getIdToken: async () => "token",
          },
          value,
        );
      },
      {
        ...stashed,
        username: "New",
        emoji: 0,
        rating: 1400,
        profileRevision: 2,
      },
    );
    await row.getByText("New", { exact: true }).waitFor();
    const state = await snapshot(page);
    assert.deepEqual(state.requests, ["rating"]);
    const fallback = required(state.cache.rating?.[0]);
    assert.equal(fallback.isLocalFallback, true);
    assert.equal(fallback.profile.emoji, 0);
    assert.equal(fallback.rating, stashed.rating);
    await refresh(page);
    const ranked = { ...stashed, username: "Ranked" };
    await call(page, "complete", await latestRequest(page), [ranked]);
    await page.evaluate(async () => {
      const { ownProfileStore } =
        await import("/src/connection/ownProfileStore.ts");
      ownProfileStore.apply({
        edit: { field: "cardBackgroundId", value: 7 },
        token: "edit",
        status: "pending",
      });
    });
    const latest = await snapshot(page);
    assert.deepEqual(latest.requests, ["rating", "rating"]);
    assert.deepEqual(latest.cache.rating?.[0]?.profile, ranked);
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
  "a cached fallback opens the current player's latest card and cannot cross identities",
  async (page) => {
    await call(page, "writeStorage", {
      profileId: "own",
      loginId: "login",
      username: "Alice",
      playerRating: 1500,
      playerNonce: 4,
    });
    await call(page, "render", { mode: "view", show: true });
    await call(page, "complete", await latestRequest(page), []);
    const row = page.locator('tr[data-current="true"]');
    const rating = row.locator("td").last();
    assert.equal(await rating.textContent(), "1500");
    const updated = canonicalProfile({
      id: "own",
      username: "Alice",
      rating: 1390,
      nonce: 4,
    });
    await call(page, "stashProfile", "login", updated);
    await row.click();
    assert.equal(await rating.textContent(), "1390");
    const settled = await snapshot(page);
    const entry = required(settled.cache.rating?.[0]);
    assert.equal(entry.isLocalFallback, true);
    assert.equal(entry.profile.rating, 1390);
    assert.deepEqual(settled.cards, [[entry.profile, "Alice", true]]);

    await call(page, "stashProfile", "login", profile("someone-else"));
    await call(page, "writeStorage", { playerRating: 1620 });
    await row.click();
    const fresh = await snapshot(page);
    assert.equal(await rating.textContent(), "1620");
    assert.equal(fresh.cards.length, 2);
    assert.equal(fresh.requests.length, 1);
    await call(page, "writeStorage", { profileId: "replacement" });
    await row.dispatchEvent("click");
    assert.deepEqual((await snapshot(page)).cards, fresh.cards);
  },
);

mounted(
  "a server row uses the newest confirmed revision without reranking or substituting local stats",
  async (page) => {
    await call(page, "writeStorage", {
      profileId: "own",
      loginId: "login",
      playerRating: 2200,
    });
    const own = profile("own", { nonce: 4, profileRevision: 5 });
    await call(page, "seedCache", "rating", [own, profile("guest")]);
    await call(page, "render", { mode: "view", show: true });
    const row = page.locator('tr[data-current="true"]');
    await row.click();
    assert.deepEqual((await snapshot(page)).cards, [[own, "own", true]]);
    const latest = {
      id: "own",
      rating: 1390,
      nonce: 4,
      totalManaPoints: 4,
      win: false,
      profileRevision: 6,
    };
    await page.evaluate(async (stats) => {
      const { rememberServerRating } =
        await import("/src/utils/playerRatings.ts");
      rememberServerRating(stats);
    }, latest);
    await row.getByText("1390", { exact: true }).waitFor({ timeout: 2000 });
    await row.click();
    const state = await snapshot(page);
    assert.equal(await row.locator("td").last().textContent(), "1390");
    assert.deepEqual(state.cards.at(-1), [{ ...own, ...latest }, "own", true]);
    assert.deepEqual(ids(state.cache.rating), ["own", "guest"]);
    assert.equal(state.requests.length, 1);
  },
);

const rankedStats = {
  id: "own",
  rating: 1640,
  nonce: 4,
  totalManaPoints: 8,
  win: true,
  profileRevision: 5,
};
const savedStats = {
  ...rankedStats,
  rating: 1390,
  win: false,
  profileRevision: 7,
};
/** @param {import("playwright").Page} page @param {typeof rankedStats} stats */
const saveSnapshot = (page, stats) =>
  call(page, "writeStorage", {
    playerRating: stats.rating,
    playerNonce: stats.nonce,
    playerTotalManaPoints: stats.totalManaPoints,
    playerRatingSnapshot: stats,
  });

for (const scenario of [
  "fresh",
  "in flight",
  "saved before",
  "saved in flight",
  "older counters",
]) {
  mounted(
    `an unversioned leaderboard reconciles cached ratings on reopen and click (${scenario})`,
    async (page) => {
      const owner = scenario.startsWith("saved");
      const initial = { ...rankedStats, id: owner ? "own" : "guest" };
      const latest = { ...savedStats, id: initial.id };
      const publish = (/** @type {typeof initial} */ value) =>
        page.evaluate(async (stats) => {
          const { rememberServerRating } =
            await import("/src/utils/playerRatings.ts");
          rememberServerRating(stats);
        }, value);
      if (owner) {
        await call(page, "writeStorage", {
          profileId: "own",
          loginId: "login",
        });
        await saveSnapshot(page, initial);
      }
      await call(page, "render", { mode: "view", show: true });
      await call(page, "complete", 0, [{ ...canonicalProfile(), ...initial }]);
      const row = page.locator("tbody tr");
      const rating = row.locator("td").last();
      assert.equal(await rating.textContent(), String(initial.rating));
      if (scenario === "saved before") await saveSnapshot(page, latest);
      await refresh(page);
      if (scenario === "in flight") {
        await publish(latest);
        await refresh(page);
      }
      if (scenario === "saved in flight") await saveSnapshot(page, latest);
      const fresh = canonicalProfile({
        id: initial.id,
        username: "Alice",
        nonce: scenario === "older counters" ? 3 : initial.nonce,
        totalManaPoints: initial.totalManaPoints,
        rating: 1550,
      });
      await call(page, "complete", 1, [fresh]);
      const expected =
        scenario === "fresh" || scenario === "saved before"
          ? fresh
          : { ...fresh, ...(scenario === "older counters" ? initial : latest) };
      assert.equal(await rating.textContent(), String(expected.rating));
      await refresh(page);
      assert.equal(await rating.textContent(), String(expected.rating));
      await row.click();
      assert.deepEqual((await snapshot(page)).cards, [
        [expected, "Alice", true],
      ]);
      const next = { ...latest, rating: 1700, profileRevision: 8 };
      await publish(next);
      await row.getByText("1700", { exact: true }).waitFor({ timeout: 2000 });
      await row.click();
      assert.deepEqual((await snapshot(page)).cards.at(-1), [
        { ...fresh, ...next },
        "Alice",
        true,
      ]);
    },
  );
}

mounted(
  "a late ranked response keeps a newer saved rating only on the matching player",
  async (page) => {
    await call(page, "writeStorage", { profileId: "own", loginId: "login" });
    await call(page, "render", { show: true });
    await saveSnapshot(page, savedStats);
    const ranked = profile("own", { ...rankedStats, profileRevision: 6 });
    const guest = profile("guest", { ...rankedStats, id: "guest" });
    await call(page, "complete", await latestRequest(page), [ranked, guest]);
    const result = await snapshot(page);
    assert.deepEqual(
      result.data?.map((row) => row.profile),
      [{ ...ranked, ...savedStats }, guest],
    );
    assert.deepEqual(result.cache.rating, result.data);
  },
);

mounted(
  "a ranked player's row and reopened card follow newer saved ratings without changing rank or cosmetics",
  async (page) => {
    const own = profile("own", { ...rankedStats, username: "Alice", emoji: 9 });
    const guest = profile("guest", { rating: 1550 });
    const publish = (/** @type {typeof rankedStats} */ stats) =>
      page.evaluate(async (value) => {
        const { rememberServerRating } =
          await import("/src/utils/playerRatings.ts");
        rememberServerRating(value);
      }, stats);
    await call(page, "writeStorage", {
      profileId: "own",
      loginId: "login",
      username: "Local name",
      playerEmojiId: 12,
      cardBackgroundId: 7,
    });
    await call(page, "seedCache", "rating", [own, guest]);
    await saveSnapshot(page, savedStats);
    await call(page, "render", { mode: "view", show: true });
    const row = page.locator('tr[data-current="true"]');
    const rating = row.locator("td").last();
    assert.equal(await rating.textContent(), "1390");
    await row.click();
    const next = { ...rankedStats, rating: 1420, profileRevision: 8 };
    await saveSnapshot(page, next);
    await row.click();
    assert.equal(await rating.textContent(), "1420");
    assert.deepEqual((await snapshot(page)).cards, [
      [{ ...own, ...savedStats }, "Alice", true],
      [{ ...own, ...next }, "Alice", true],
    ]);

    const latest = {
      ...savedStats,
      rating: 1370,
      nonce: 5,
      totalManaPoints: 10,
      profileRevision: 10,
    };
    await saveSnapshot(page, latest);
    await publish({ ...next, rating: 1430, profileRevision: 9 });
    await row.getByText("1370", { exact: true }).waitFor({ timeout: 2000 });
    const confirmed = { ...latest, rating: 1490, profileRevision: 11 };
    await publish(confirmed);
    await row.getByText("1490", { exact: true }).waitFor({ timeout: 2000 });
    await row.click();
    await saveSnapshot(page, {
      ...latest,
      id: "guest",
      rating: 1999,
      profileRevision: 12,
    });
    await row.click();
    const result = await snapshot(page);
    assert.equal(await row.locator("td").first().textContent(), "1");
    assert.deepEqual(ids(result.cache.rating), ["own", "guest"]);
    assert.deepEqual(result.cache.rating?.[1]?.profile, guest);
    const expected = { ...own, ...confirmed };
    assert.deepEqual(result.cache.rating?.[0]?.profile, expected);
    assert.equal(result.cache.rating?.[0]?.mp, 10);
    assert.deepEqual(result.cards.slice(-2), [
      [expected, "Alice", true],
      [expected, "Alice", true],
    ]);
    assert.equal(result.requests.length, 1);
  },
);

for (const change of ["live", "other tab", "stale tab", "local", "login"]) {
  mounted(
    `a rollback rating follows the player into an unranked MP card until a later update (${change})`,
    async (page) => {
      const local = canonicalProfile({
        id: "own",
        username: "Alice",
        rating: 1500,
        nonce: 4,
        totalManaPoints: 8,
        emoji: 5,
      });
      await call(page, "writeStorage", {
        profileId: local.id,
        loginId: "login",
        username: local.username,
        playerRating: local.rating,
        playerNonce: local.nonce,
        playerTotalManaPoints: local.totalManaPoints,
        playerEmojiId: local.emoji,
      });
      if (change === "other tab") await saveSnapshot(page, rankedStats);
      if (change === "live") await call(page, "stashProfile", "login", local);
      await call(page, "render", { mode: "view", show: true });
      await call(page, "complete", 0, [{ ...local, ...rankedStats }]);
      const fresh = { ...local, username: "Ranked", emoji: 9, rating: 1550 };
      await refresh(page);
      await call(page, "complete", 1, [fresh]);
      const row = page.locator('tr[data-current="true"]');
      assert.equal(await row.locator("td").last().textContent(), "1550");
      await call(page, "render", { leaderboardType: "mp" });
      await call(page, "complete", 2, []);
      const fallback = { ...local, rating: fresh.rating, win: fresh.win };
      const check = async () => {
        assert.deepEqual(
          (await snapshot(page)).cache.mp?.[0]?.profile,
          fallback,
        );
        await row.click();
        const state = await snapshot(page);
        assert.equal(state.cache.mp?.[0]?.isLocalFallback, true);
        assert.deepEqual(state.cards.at(-1), [fallback, "Alice", true]);
      };
      await check();
      await refresh(page);
      await check();
      await call(page, "complete", 3, []);
      await check();
      await call(page, "render", { leaderboardType: "rating" });
      await row.click();
      assert.deepEqual((await snapshot(page)).cards.at(-1), [
        fresh,
        "Ranked",
        true,
      ]);
      await call(page, "render", { leaderboardType: "mp" });
      await check();
      if (change === "stale tab") {
        await saveSnapshot(page, rankedStats);
        await refresh(page);
        await check();
        return;
      }
      if (change === "live") {
        await page.evaluate(async (stats) => {
          const { rememberServerRating } =
            await import("/src/utils/playerRatings.ts");
          rememberServerRating(stats);
        }, savedStats);
      } else if (change === "other tab") await saveSnapshot(page, savedStats);
      else {
        await call(
          page,
          "writeStorage",
          change === "login" ? { loginId: "other" } : { playerRating: 1700 },
        );
        await call(page, "render");
      }
      await refresh(page);
      await row.click();
      const expected =
        change === "local" || change === "login"
          ? {
              ...local,
              rating: change === "local" ? 1700 : local.rating,
              win: true,
            }
          : { ...local, ...savedStats };
      assert.deepEqual((await snapshot(page)).cards.at(-1), [
        expected,
        "Alice",
        true,
      ]);
    },
  );
}

mounted(
  "an unranked row and card keep a fresh verification with the same stats as the original login",
  async (page) => {
    const owner = canonicalProfile({
      id: "own",
      username: "Alice",
      rating: 1500,
      nonce: 4,
      totalManaPoints: 8,
      win: true,
    });
    const verify = () =>
      page.evaluate(async (profile) => {
        const { captureIdentityHydration } =
          await import("/src/services/identityHydration.ts");
        window.leaderboardHarness.stashProfile(
          "login",
          captureIdentityHydration()("login", profile),
        );
      }, owner);
    await call(page, "writeStorage", { profileId: owner.id, loginId: "login" });
    await verify();
    await call(page, "render", { mode: "view", show: true });
    await call(page, "complete", await latestRequest(page), [
      { ...owner, ...rankedStats },
    ]);
    const row = page.locator('tr[data-current="true"]');
    const rating = row.locator("td").last();
    assert.equal(await rating.textContent(), "1640");
    await call(page, "render", { show: false });
    await verify();
    await call(page, "render", { show: true });
    await call(page, "complete", await latestRequest(page), []);
    assert.equal(await row.locator("td").first().textContent(), "∅");
    assert.equal(await rating.textContent(), "1500");
    await row.click();
    assert.deepEqual((await snapshot(page)).cards, [[owner, "Alice", true]]);
  },
);

for (const stashed of [true, false]) {
  mounted(
    `an unranked MP card keeps the same-count Elo result over unversioned ${stashed ? "sign-in" : "storage"} stats`,
    async (page) => {
      const local = canonicalProfile({
        id: "own",
        username: "Alice",
        rating: 1500,
        nonce: 4,
        totalManaPoints: 8,
      });
      await call(page, "writeStorage", {
        profileId: local.id,
        loginId: "login",
        username: local.username,
        playerRating: local.rating,
        playerNonce: local.nonce,
        playerTotalManaPoints: local.totalManaPoints,
      });
      if (stashed) {
        await call(page, "stashProfile", "login", local);
        await page.evaluate(async (stats) => {
          const { rememberServerRating } =
            await import("/src/utils/playerRatings.ts");
          rememberServerRating(stats);
        }, rankedStats);
      }
      await call(page, "render", { mode: "view", show: true });
      await call(page, "complete", await latestRequest(page), [
        { ...local, ...rankedStats, username: "Ranked" },
      ]);
      const row = page.locator('tr[data-current="true"]');
      assert.equal(await row.locator("td").last().textContent(), "1640");
      await call(page, "render", { leaderboardType: "mp" });
      await call(page, "complete", await latestRequest(page), []);
      const fallback = required((await snapshot(page)).cache.mp?.[0]);
      assert.equal(fallback.isLocalFallback, true);
      assert.equal(fallback.rating, rankedStats.rating);
      assert.equal(
        fallback.profile.profileRevision,
        rankedStats.profileRevision,
      );
      assert.equal(fallback.profile.username, local.username);
      await row.click();
      const result = await snapshot(page);
      assert.deepEqual(result.cards, [[fallback.profile, "Alice", true]]);
      assert.deepEqual(result.requests, ["rating", "mp"]);
    },
  );
}

for (const source of [
  "a versioned profile",
  "a fresh lookup",
  "storage",
  "versioned storage",
]) {
  mounted(
    `the fallback uses newer ratings from ${source} and the next live result when counters stay equal`,
    async (page) => {
      const initial = {
        id: "own",
        rating: 1500,
        nonce: 4,
        totalManaPoints: 8,
        win: false,
        profileRevision: 5,
      };
      const publish = (/** @type {typeof initial} */ update) =>
        page.evaluate(async (stats) => {
          const { rememberServerRating } =
            await import("/src/utils/playerRatings.ts");
          rememberServerRating(stats);
        }, update);
      await call(page, "writeStorage", {
        profileId: initial.id,
        loginId: "login",
        username: "Alice",
        playerRating: initial.rating,
        playerNonce: initial.nonce,
        playerTotalManaPoints: initial.totalManaPoints,
      });
      await publish(initial);
      await call(page, "render", { mode: "view", show: true });
      await call(page, "complete", await latestRequest(page), []);
      const row = page.locator('tr[data-current="true"]');
      const rating = row.locator("td").last();
      assert.equal(await rating.textContent(), "1500");

      const fresh = { ...initial, rating: 1620, profileRevision: 6 };
      const { profileRevision, ...fields } = fresh;
      const own = canonicalProfile({ ...fields, username: "Alice" });
      if (source === "storage" || source === "versioned storage") {
        await call(page, "writeStorage", {
          playerRating: fresh.rating,
          ...(source === "versioned storage" && {
            playerRatingSnapshot: fresh,
          }),
        });
      } else if (source === "a versioned profile") {
        await call(page, "stashProfile", "login", { ...own, profileRevision });
      } else {
        await page.evaluate(async (profile) => {
          const { captureRatingRead } =
            await import("/src/utils/playerRatings.ts");
          window.leaderboardHarness.stashProfile(
            "login",
            captureRatingRead().reconcile(profile).value,
          );
        }, own);
      }
      await refresh(page);
      assert.equal(await rating.textContent(), "1620");
      await call(page, "complete", await latestRequest(page), []);
      assert.equal(await rating.textContent(), "1620");
      await row.click();
      const refreshed = await snapshot(page);
      const current = required(refreshed.cache.rating?.[0]);
      assert.equal(current.profile.rating, 1620);
      if (source.includes("versioned"))
        assert.equal(current.profile.profileRevision, 6);
      assert.deepEqual(refreshed.cards, [[current.profile, "Alice", true]]);
      await publish({ ...fresh, rating: 1710, profileRevision: 7 });
      await row.getByText("1710", { exact: true }).waitFor({ timeout: 2000 });
      await row.click();
      const after = await snapshot(page);
      const updated = required(after.cache.rating?.[0]);
      assert.equal(updated.profile.rating, 1710);
      assert.equal(updated.profile.profileRevision, 7);
      assert.deepEqual(after.cards.at(-1), [updated.profile, "Alice", true]);
      assert.equal(after.requests.length, 2);
    },
  );
}

for (const scenario of [
  "matching sign-in",
  "unchanged counters",
  "increased counters",
  "newer stashed profile",
]) {
  mounted(
    `the fallback reconciles another tab's snapshot before a late leaderboard notification (${scenario})`,
    async (page) => {
      const initial = {
        id: "own",
        rating: 1500,
        nonce: 4,
        totalManaPoints: 8,
        win: false,
      };
      const saved = {
        ...initial,
        rating: 1620,
        win: true,
        profileRevision: 7,
        ...(scenario === "increased counters" && {
          nonce: 5,
          totalManaPoints: 11,
        }),
      };
      const newer = { ...saved, rating: 1710, profileRevision: 8 };
      const expected = scenario === "newer stashed profile" ? newer : saved;
      const matching = scenario === "matching sign-in";
      const signedIn = matching
        ? { ...initial, rating: 1620, win: true }
        : initial;
      const stash = scenario === "newer stashed profile" ? newer : signedIn;
      await call(page, "stashProfile", "login", {
        ...canonicalProfile({ username: "Alice" }),
        ...stash,
      });
      const snapshotFields = {
        playerRating: saved.rating,
        playerNonce: saved.nonce,
        playerTotalManaPoints: saved.totalManaPoints,
        playerRatingSnapshot: saved,
      };
      await call(page, "writeStorage", {
        profileId: initial.id,
        loginId: "login",
        playerRating: signedIn.rating,
        playerNonce: signedIn.nonce,
        playerTotalManaPoints: signedIn.totalManaPoints,
        ...(matching && snapshotFields),
      });
      await call(page, "render", { mode: "view", show: true });
      await call(page, "complete", await latestRequest(page), []);
      const row = page.locator('tr[data-current="true"]');
      const rating = row.locator("td").last();
      assert.equal(await rating.textContent(), String(stash.rating));
      if (!matching) await call(page, "writeStorage", snapshotFields);
      await page.evaluate(
        async (stats) => {
          const { rememberServerRating } =
            await import("/src/utils/playerRatings.ts");
          rememberServerRating(stats);
        },
        { ...initial, rating: 1390, profileRevision: 6 },
      );
      const visible = required((await snapshot(page)).cache.rating?.[0]);
      assert.deepEqual(visible.profile, { ...visible.profile, ...expected });
      await row
        .getByText(String(expected.rating), { exact: true })
        .waitFor({ timeout: 2000 });
      await row.click();
      const after = await snapshot(page);
      const current = required(after.cache.rating?.[0]);
      assert.deepEqual(current.profile, visible.profile);
      assert.deepEqual(after.cards, [[current.profile, "Alice", true]]);
      assert.equal(after.requests.length, 1);
    },
  );
}

mounted(
  "live ratings update the visible fallback without a click or a request and stop on identity change",
  async (page) => {
    await call(page, "writeStorage", {
      profileId: "own",
      loginId: "login",
      username: "Alice",
      playerRating: 1500,
      playerNonce: 4,
      cardBackgroundId: 7,
    });
    await call(page, "render", { mode: "view", show: true });
    await call(page, "complete", await latestRequest(page), []);
    const own = page.locator('tr[data-current="true"]');
    const stats = {
      id: "own",
      rating: 1390,
      nonce: 4,
      totalManaPoints: 8,
      win: false,
      profileRevision: 5,
    };
    const publish = (/** @type {typeof stats} */ update) =>
      page.evaluate(async (value) => {
        const { rememberServerRating } =
          await import("/src/utils/playerRatings.ts");
        rememberServerRating(value);
      }, update);
    await publish(stats);
    await own.getByText("1390", { exact: true }).waitFor({ timeout: 2000 });
    const row = required((await snapshot(page)).cache.rating?.[0]);
    assert.equal(row.isLocalFallback, true);
    assert.equal(row.mp, 8);
    assert.equal(row.profile.cardBackgroundId, 7);
    assert.equal(row.profile.profileRevision, 5);
    await own.click();
    assert.deepEqual((await snapshot(page)).cards, [
      [row.profile, "Alice", true],
    ]);
    await call(page, "writeStorage", { loginId: "other-login" });
    await publish({ ...stats, profileRevision: 6, rating: 1800 });
    const after = await snapshot(page);
    assert.deepEqual(after.cache.rating, [row]);
    assert.equal(after.requests.length, 1);
  },
);

mounted(
  "rating updates preserve ENS, ignore stale snapshots and stop when hidden or unmounted",
  async (page) => {
    await call(page, "render", { show: true });
    await call(page, "complete", await latestRequest(page), [
      profile("a", {
        username: null,
        eth: "0xa",
        nonce: 3,
        profileRevision: 4,
      }),
      profile("b"),
    ]);
    await call(page, "resolveEns", 0, "alice.eth");
    const initial = await snapshot(page);
    const publish = (/** @type {number} */ profileRevision, nonce = 3) =>
      page.evaluate(
        async (stats) => {
          const { rememberServerRating } =
            await import("/src/utils/playerRatings.ts");
          rememberServerRating(stats);
        },
        {
          id: "a",
          profileRevision,
          nonce,
          rating: 1600 + profileRevision,
          win: true,
          totalManaPoints: 7,
        },
      );
    await publish(5);
    await page.waitForFunction(
      () => window.leaderboardHarness.snapshot().data?.[0]?.rating === 1605,
      undefined,
      { timeout: 2000 },
    );
    await publish(4);
    await publish(6, 2);
    const updated = await snapshot(page);
    assert.equal(updated.data?.[0]?.rating, 1605);
    assert.equal(updated.data?.[0]?.ensName, "alice.eth");
    assert.deepEqual(updated.data?.[1], initial.data?.[1]);
    assert.deepEqual(updated.requests, initial.requests);
    assert.deepEqual(updated.cache.rating, updated.data);
    await call(page, "render", { show: false });
    await publish(7);
    assert.deepEqual((await snapshot(page)).cache, updated.cache);
    await call(page, "render", { show: true });
    const reopened = await snapshot(page);
    assert.equal(reopened.data?.[0]?.rating, 1607);
    assert.deepEqual(reopened.cache.rating, reopened.data);
    await call(page, "dispose");
    const disposed = await snapshot(page);
    await publish(8);
    assert.deepEqual((await snapshot(page)).cache, disposed.cache);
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

for (const changed of [false, true]) {
  mounted(
    `a fallback row ${changed ? "drops" : "keeps"} its ENS name when reopened with ${changed ? "a different" : "the same"} address and refresh fails`,
    async (page) => {
      const original = "0x" + "a".repeat(40);
      const address = changed ? "0x" + "b".repeat(40) : original;
      await call(page, "writeStorage", {
        profileId: "own",
        loginId: "login",
        ethAddress: original,
      });
      await call(page, "render", { mode: "view", show: true });
      await call(page, "complete", await latestRequest(page), []);
      await call(page, "resolveEns", 0, "alice.eth");
      const row = page.locator('tr[data-current="true"]');
      assert.ok(await row.getByText("alice.eth", { exact: true }).isVisible());
      await call(page, "render", { show: false });
      await call(page, "writeStorage", { ethAddress: address });
      await call(page, "render", { show: true });
      await call(page, "reject", await latestRequest(page));
      const cached = required((await snapshot(page)).cache.rating?.[0]);
      assert.equal(cached.eth, address);
      assert.equal(cached.ensName, changed ? null : "alice.eth");
      const name = changed ? "0xbb...bbbb" : "alice.eth";
      assert.ok(await row.getByText(name, { exact: true }).isVisible());
      await row.click();
      assert.deepEqual((await snapshot(page)).cards, [
        [cached.profile, name, true],
      ]);
    },
  );
}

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
