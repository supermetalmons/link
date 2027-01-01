import { canonicalProfile } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import { browserTest as test } from "./support/browserTest.ts";
import { PROFILE_REVISION_HEADER } from "@mons/shared/data-contract";
import {
  resolveProfileSelection,
  isProfileCustomizationUpdateRequest,
} from "@mons/shared/profiles";
import {
  applicationStorageKey,
  pendingProfileEditPrefix,
} from "../src/session/applicationDataStorage.ts";
import { getAsciimojiAtIndex } from "../src/utils/asciimoji.ts";
import {
  guestId,
  hostId,
  present,
  withinDeadline,
} from "./support/gameData.ts";
import { benchmark, fixture } from "./support/gameFixture.ts";
import {
  mockWagerPlayer,
  storedRating,
  verifyDuringRatingRead,
} from "./support/profileScenarios.ts";

/**
 * @param {import("playwright").Page} page
 * @param {import("@mons/shared/profiles").CompletePlayerProfile} current
 */
async function assertOwnProfilePresentation(page, current) {
  const values = await page.evaluate(async (uid) => {
    const { getStashedPlayerProfile } =
      await import("/src/utils/playerMetadata.ts");
    const { storage } = await import("/src/utils/storage.ts");
    const cached = getStashedPlayerProfile(uid);
    return {
      cached: [
        cached?.username,
        cached?.emoji,
        cached?.cardBackgroundId,
        cached?.cardSubtitleId,
        cached?.profileCounter,
      ],
      stored: [
        storage.getUsername(""),
        storage.getPlayerEmojiId(1),
        storage.getCardBackgroundId(0),
        storage.getCardSubtitleId(0),
        storage.getProfileCounter("gp"),
      ],
    };
  }, hostId);
  const expected = [
    current.username,
    current.emoji,
    current.cardBackgroundId,
    current.cardSubtitleId,
    current.profileCounter,
  ];
  assert.deepEqual(values, { cached: expected, stored: expected });
  assert.equal(
    await page
      .getByRole("button", { name: present(current.username), exact: true })
      .isVisible(),
    true,
  );
}

const editableProfile = canonicalProfile({
  id: "host",
  username: "Alice",
  emoji: 2,
  cardBackgroundId: 7,
  profileMons: { angel: 0, demon: 0, mystic: 0, drainer: 0, spirit: 0 },
});

/**
 * @param {import("playwright").Page} page
 * @param {"lookup" | "custom" | "username"} path
 * @param {() => Promise<void>} action
 */
async function captureProfileRequest(page, path, action) {
  /** @type {PromiseWithResolvers<import("playwright").Route>} */
  const pending = Promise.withResolvers();
  const url = `**/profiles/${path}`;
  const intercept = (/** @type {import("playwright").Route} */ route) => {
    const request = route.request();
    if (
      request.method() !== "POST" ||
      (path === "lookup" && request.postDataJSON().id !== hostId)
    )
      return route.fallback();
    pending.resolve(route);
  };
  await page.route(url, intercept);
  try {
    await action();
    return await withinDeadline(pending.promise, 5000);
  } finally {
    await page.unroute(url, intercept);
  }
}

const profileHeaders = { "Access-Control-Allow-Origin": "*" };

const staleProfileEdit = {
  status: 409,
  headers: profileHeaders,
  json: {
    ok: false,
    error: "aborted",
    message: "profile-customization-stale",
  },
};

const revisionConflict = {
  ...staleProfileEdit,
  json: { ...staleProfileEdit.json, message: "profile-customization-conflict" },
};

/** @param {import("playwright").Route} route */
function guardedEdit(route) {
  const { ifProfileRevision, ifProfileId, ...edit } = route
    .request()
    .postDataJSON();
  assert.equal(ifProfileId, editableProfile.id);
  assert.ok(Number.isSafeInteger(ifProfileRevision) && ifProfileRevision > 0);
  return edit;
}

/**
 * @param {import("playwright").Route} route
 * @param {number} [revision]
 * @param {import("@mons/shared/profiles").ReadablePlayerProfile} [before]
 */
function savedProfileEdit(route, revision, before = editableProfile) {
  const { field, slot, ifCurrent, value, ifProfileRevision } = route
    .request()
    .postDataJSON();
  return {
    headers: profileHeaders,
    json:
      slot || ifCurrent !== undefined
        ? {
            ok: true,
            applied: { field, value },
            profileRevision: revision ?? ifProfileRevision + 1,
            ...(revision &&
              revision > ifProfileRevision + 1 && {
                profile: {
                  ...before,
                  ...(field === "emojiAndAura" ? value : { [field]: value }),
                  profileRevision: revision,
                },
              }),
          }
        : { ok: true },
  };
}

/**
 * @param {import("playwright").Route} route
 * @param {import("@mons/shared/profiles").ReadablePlayerProfile} [profile]
 * @param {number} [revision]
 */
async function replyToProfileRequest(route, profile, revision) {
  await route.fulfill(
    profile
      ? { headers: profileHeaders, json: { ok: true, profile } }
      : savedProfileEdit(route, revision),
  );
  await present(await route.request().response()).finished();
  await route
    .request()
    .frame()
    .page()
    .evaluate(() => new Promise(requestAnimationFrame));
}

/** @param {import("playwright").Page} page */
function waitForProfileSaves(page) {
  return page.waitForFunction(
    (prefix) =>
      !Object.keys(sessionStorage).some((key) => key.startsWith(prefix)),
    pendingProfileEditPrefix,
    { timeout: 5000 },
  );
}

/** @param {import("playwright").Page} page @param {import("@mons/shared/profiles").ReadablePlayerProfile} [initial] */
async function mockEditableProfile(page, initial = editableProfile) {
  const { profileRevision = 1, ...profile } = initial;
  const headers = await mockWagerPlayer(page, initial, false);
  await page.route("**/profiles/lookup", (route) => {
    const { id, includeProfileRevision } = route.request().postDataJSON();
    if (id === hostId && includeProfileRevision)
      return route.fulfill({
        headers,
        json: { ok: true, profile: { ...profile, profileRevision } },
      });
    return id === guestId
      ? route.fulfill({
          headers,
          json: {
            ok: true,
            profile: canonicalProfile({ id: "guest", username: "Bob" }),
          },
        })
      : route.fallback();
  });
}

/**
 * @param {string} title
 * @param {(page: import("playwright").Page, reconnect: () => Promise<import("playwright").Route>) => Promise<void>} run
 */
function testProfileReconnect(title, run) {
  test(
    title,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    () =>
      fixture(
        async ({ page, coreSocketsReady, reconnectHost }) => {
          await withinDeadline(coreSocketsReady);
          await page
            .getByText(`Alice • ${editableProfile.rating}`, { exact: true })
            .waitFor();
          await run(page, () =>
            captureProfileRequest(page, "lookup", reconnectHost),
          );
        },
        {
          sessionMode: "restored",
          healthyCoreSockets: true,
          holdExtras: false,
          beforeNavigate: mockEditableProfile,
        },
      ),
  );
}

/** @param {import("playwright").Page} page */
function cardBackground(page) {
  return page.locator('[data-shiny-card="true"] img[src*="/backgrounds/"]');
}

/** @param {import("playwright").Page} page @param {number} index */
function cardSubtitle(page, index) {
  return page.getByText(getAsciimojiAtIndex(index), { exact: true });
}

/** @param {import("playwright").Page} page */
async function openProfileEditor(page) {
  await page.getByRole("button", { name: "Alice", exact: true }).click();
  const background = cardBackground(page);
  await background.dispatchEvent("click");
  return async (/** @type {number} */ expected) => {
    const save = await captureProfileRequest(page, "custom", () =>
      background.dispatchEvent("click"),
    );
    assert.deepEqual(guardedEdit(save), {
      field: "cardBackgroundId",
      value: expected,
      ifCurrent: expected - 1,
    });
    return save;
  };
}

/** @param {import("playwright").Page} page */
function storedBackground(page) {
  return page.evaluate(
    (key) => localStorage.getItem(key),
    applicationStorageKey("cardBackgroundId"),
  );
}

/** @param {import("playwright").Page} page @param {number} value */
function waitForBackground(page, value) {
  return page
    .locator(`[data-shiny-card="true"] img[src$="/backgrounds/${value}.webp"]`)
    .waitFor({ state: "attached", timeout: 5000 });
}

/** @param {import("playwright").Page} page */
async function openSecondEditor(page) {
  const other = await page.context().newPage();
  await mockEditableProfile(other, { ...editableProfile, profileRevision: 1 });
  await other.goto(page.url());
  await openProfileEditor(other);
  return other;
}

/** @param {import("playwright").Page} page */
async function queueBackgroundEdit(page) {
  const change = await openProfileEditor(page);
  const pending = await change(8);
  await waitForBackground(page, 8);
  await cardBackground(page).dispatchEvent("click");
  await waitForBackground(page, 9);
  return pending;
}

/** @param {import("playwright").Page} page */
async function trackProfileWrites(page) {
  /** @type {unknown[]} */
  const writes = [];
  await page.route("**/profiles/custom", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    writes.push(route.request().postDataJSON());
    return route.fulfill(savedProfileEdit(route));
  });
  return writes;
}

/** @param {import("playwright").Page} page @param {string} field */
async function failNextCacheWrite(page, field) {
  await page.evaluate((key) => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (
      /** @type {string} */ k,
      /** @type {string} */ v,
    ) {
      if (this === localStorage && k === key) {
        Storage.prototype.setItem = write;
        throw new DOMException("full", "QuotaExceededError");
      }
      write.call(this, k, v);
    };
  }, applicationStorageKey(field));
}

const savedBackground = /** @type {const} */ ({
  ...editableProfile,
  cardBackgroundId: 8,
  profileRevision: 2,
});

/** @param {import("playwright").Page} page */
async function selectInventoryBackground(page) {
  const pending = await captureProfileRequest(page, "custom", () =>
    page.evaluate(async () => {
      const { setOwnershipVerifiedSpecialItem } =
        await import("/src/ui/shinyCardUiPort.ts");
      setOwnershipVerifiedSpecialItem(1);
    }),
  );
  assert.deepEqual(guardedEdit(pending), {
    field: "cardBackgroundId",
    value: 100,
    ifCurrent: 7,
  });
  await waitForBackground(page, 100);
  return pending;
}

for (const action of [
  "mining a rock",
  "finishing the tutorial",
  "unlinking X",
]) {
  testProfileReconnect(
    `the first background edit sticks after ${action}`,
    async (page, reconnect) => {
      await replyToProfileRequest(await reconnect(), {
        ...editableProfile,
        profileRevision: 1,
      });
      if (action === "mining a rock") {
        await page.route("**/mining/rock", (route) => {
          const { date, materials } = route.request().postDataJSON();
          return route.fulfill({
            headers: profileHeaders,
            json: { ok: true, mining: { lastRockDate: date, materials } },
          });
        });
        const { delta, materials } = await page.evaluate(async (id) => {
          const { rocksMiningService } =
            await import("/src/services/rocksMiningService.ts");
          const { inventory } =
            await import("/src/services/availableMaterials.ts");
          const { miningClient } =
            await import("/src/connection/connection.ts");
          const { delta } = rocksMiningService.didBreakRock(miningClient);
          await inventory.getPendingMine(id);
          return {
            delta,
            materials: inventory.readMining().materials,
          };
        }, editableProfile.id);
        assert.deepEqual(materials, delta);
      } else if (action === "finishing the tutorial") {
        await trackProfileWrites(page);
        const progress = ["completedProblems", "tutorialCompleted"].map(
          (field) =>
            page.waitForResponse(
              (res) =>
                res.url().endsWith("/profiles/custom") &&
                res.request().postDataJSON()?.field === field,
            ),
        );
        const ids = await page.evaluate(async () => {
          const { gameClients } = await import("/src/connection/connection.ts");
          const { problems } = await import("/src/content/problems.ts");
          const { storage } = await import("/src/utils/storage.ts");
          const ids = problems.map(({ id }) => id);
          const last = ids.at(-1);
          if (!last) throw new Error("missing-tutorial-problem");
          storage.setCompletedProblemIds(ids.slice(0, -1));
          gameClients.tutorial.markProblemCompleted(last);
          return ids;
        });
        assert.deepEqual(
          (await Promise.all(progress)).map((res) =>
            res.request().postDataJSON(),
          ),
          [
            { field: "completedProblems", value: ids },
            { field: "tutorialCompleted", value: true },
          ],
        );
      } else {
        await page.route("**/auth/methods/unlink", (route) => {
          assert.equal(route.request().postDataJSON().method, "x");
          return route.fulfill({
            headers: profileHeaders,
            json: {
              ok: true,
              profileId: editableProfile.id,
              linkedMethods: { apple: true, eth: false, sol: false, x: false },
              appleLinked: true,
            },
          });
        });
        await page.evaluate(async () => {
          const { authClient } = await import("/src/connection/connection.ts");
          (await authClient.unlinkAuthMethod("x")).read();
        });
      }
      const change = await openProfileEditor(page);
      const first = await change(8);
      assert.equal(first.request().postDataJSON().ifProfileRevision, 1);
      const revision = action === "finishing the tutorial" ? 4 : 3;
      await replyToProfileRequest(first, undefined, revision);
      await waitForProfileSaves(page);
      await waitForBackground(page, 8);
      await assertOwnProfilePresentation(page, savedBackground);
      const next = await change(9);
      assert.equal(next.request().postDataJSON().ifProfileRevision, revision);
      await replyToProfileRequest(next);
      await waitForProfileSaves(page);
      await waitForBackground(page, 9);
    },
  );
}

testProfileReconnect(
  "a rejected inventory edit affects only the editing tab",
  async (page) => {
    const peer = await openSecondEditor(page);
    const peerReads = await trackProfileLookups(peer, editableProfile);
    await openProfileEditor(page);
    const pending = await selectInventoryBackground(page);
    const pendingKeys = (/** @type {import("playwright").Page} */ tab) =>
      tab.evaluate((prefix) => {
        const matches = (/** @type {string} */ key) => key.startsWith(prefix);
        return {
          local: Object.keys(localStorage).filter(matches).length,
          session: Object.keys(sessionStorage).filter(matches).length,
        };
      }, pendingProfileEditPrefix);
    assert.deepEqual(await pendingKeys(page), { local: 0, session: 1 });
    assert.deepEqual(await pendingKeys(peer), { local: 0, session: 0 });
    await waitForBackground(peer, 7);
    await assertOwnProfilePresentation(peer, editableProfile);
    await pending.fulfill({
      status: 403,
      headers: profileHeaders,
      json: {
        ok: false,
        error: "permission-denied",
        message: "profile-customization-not-owned",
      },
    });
    await waitForProfileSaves(page);
    for (const tab of [page, peer]) {
      await waitForBackground(tab, 7);
      await assertOwnProfilePresentation(tab, editableProfile);
      assert.ok(await tab.locator(".shiny-card-undo-button").isDisabled());
    }
    assert.equal(peerReads(), 0);
    await peer.close();
  },
);

testProfileReconnect(
  "a background save refreshes the other tab's subtitle before its first edit",
  async (page) => {
    const peer = await openSecondEditor(page);
    const change = await openProfileEditor(page);
    const beforeSave = /** @type {const} */ ({
      ...editableProfile,
      cardSubtitleId: 4,
      profileRevision: 2,
    });
    const reads = await trackProfileLookups(page, beforeSave);
    const save = await change(8);
    assert.equal(save.request().postDataJSON().ifProfileRevision, 2);
    assert.equal(reads(), 1);
    const current = /** @type {const} */ ({
      ...beforeSave,
      cardBackgroundId: 8,
      profileRevision: 3,
    });
    const peerReads = await trackProfileLookups(peer, current);
    assert.ok(await cardSubtitle(page, 4).isVisible());
    await waitForBackground(peer, 7);
    assert.equal(await cardSubtitle(peer, 4).isVisible(), false);
    await replyToProfileRequest(save);
    await waitForProfileSaves(page);
    await waitForBackground(peer, 8);
    await assertOwnProfilePresentation(peer, current);
    assert.equal(peerReads(), 1);
    const next = await captureProfileRequest(peer, "custom", () =>
      cardSubtitle(peer, 4).dispatchEvent("click"),
    );
    assert.deepEqual(next.request().postDataJSON(), {
      field: "cardSubtitleId",
      value: 5,
      ifCurrent: 4,
      ifProfileRevision: 3,
      ifProfileId: editableProfile.id,
    });
    assert.equal(peerReads(), 1);
    await trackProfileLookups(page, {
      ...current,
      cardSubtitleId: 5,
      profileRevision: 4,
    });
    await replyToProfileRequest(next);
    await waitForProfileSaves(peer);
    await cardSubtitle(page, 5).waitFor();
    await peer.close();
  },
);

testProfileReconnect(
  "a peer without BroadcastChannel refreshes once when another tab saves a background",
  async (page) => {
    const peer = await page.context().newPage();
    await peer.addInitScript(() => {
      Reflect.deleteProperty(window, "BroadcastChannel");
    });
    await mockEditableProfile(peer);
    await peer.goto(page.url());
    await openProfileEditor(peer);
    await waitForBackground(peer, 7);
    const reads = await trackProfileLookups(peer, savedBackground);
    const change = await openProfileEditor(page);
    const pending = await change(8);
    assert.equal(reads(), 0);
    await replyToProfileRequest(pending);
    await waitForProfileSaves(page);
    await waitForBackground(peer, 8);
    await assertOwnProfilePresentation(peer, savedBackground);
    assert.equal(reads(), 1);
    await peer.close();
  },
);

testProfileReconnect(
  "a lost background reply refreshes both tabs only after the save is confirmed",
  async (page) => {
    const peer = await openSecondEditor(page);
    const change = await openProfileEditor(page);
    const save = await change(8);
    const peerReads = await trackProfileLookups(peer, savedBackground);
    const writes = await trackProfileWrites(page);
    const confirm = await captureProfileRequest(page, "lookup", () =>
      save.abort("connectionreset"),
    );
    await waitForBackground(peer, 7);
    await assertOwnProfilePresentation(peer, editableProfile);
    assert.equal(peerReads(), 0);
    await replyToProfileRequest(confirm, savedBackground);
    await waitForProfileSaves(page);
    for (const tab of [page, peer]) {
      await waitForBackground(tab, 8);
      await assertOwnProfilePresentation(tab, savedBackground);
    }
    assert.equal(peerReads(), 1);
    assert.deepEqual(writes, []);
    await peer.close();
  },
);

testProfileReconnect(
  "an unconfirmed background change clears only background Undo history",
  async (page) => {
    const change = await openProfileEditor(page);
    await replyToProfileRequest(await change(8));
    const subtitle = await captureProfileRequest(page, "custom", () =>
      cardSubtitle(page, 0).dispatchEvent("click"),
    );
    await replyToProfileRequest(subtitle);
    const current = /** @type {const} */ ({
      ...savedBackground,
      cardSubtitleId: 1,
      profileRevision: 3,
    });
    const pending = await change(9);
    await trackProfileLookups(page, current);
    await pending.abort("connectionreset");
    await waitForProfileSaves(page);
    await waitForBackground(page, 8);
    await assertOwnProfilePresentation(page, current);
    const button = page.locator(".shiny-card-undo-button");
    const undo = await captureProfileRequest(page, "custom", () =>
      button.dispatchEvent("click"),
    );
    assert.deepEqual(undo.request().postDataJSON(), {
      field: "cardSubtitleId",
      ifCurrent: 1,
      value: 0,
      ifProfileRevision: 3,
      ifProfileId: editableProfile.id,
    });
    await replyToProfileRequest(undo);
    await waitForProfileSaves(page);
    assert.ok(await button.isDisabled());
    await assertOwnProfilePresentation(page, savedBackground);
  },
);

testProfileReconnect(
  "rapid background clicks display locally and save only the latest queued selection",
  async (page) => {
    const first = await queueBackgroundEdit(page);
    const writes = await trackProfileWrites(page);
    await cardBackground(page).dispatchEvent("click");
    await waitForBackground(page, 10);
    assert.deepEqual(writes, []);
    assert.equal(await storedBackground(page), "7");
    await replyToProfileRequest(first);
    await waitForProfileSaves(page);
    assert.deepEqual(writes, [
      {
        field: "cardBackgroundId",
        value: 10,
        ifCurrent: 8,
        ifProfileRevision: 2,
        ifProfileId: editableProfile.id,
      },
    ]);
    await assertOwnProfilePresentation(page, {
      ...editableProfile,
      cardBackgroundId: 10,
    });
  },
);

testProfileReconnect(
  "concurrent background and subtitle edits in different tabs preserve both choices",
  async (page) => {
    const peer = await openSecondEditor(page);
    const first = await (await openProfileEditor(page))(8);
    await trackProfileLookups(peer, savedBackground);
    const next = await captureProfileRequest(peer, "custom", async () => {
      await cardSubtitle(peer, 0).dispatchEvent("click");
      await cardSubtitle(peer, 1).waitFor();
      await waitForBackground(peer, 7);
      assert.ok(await cardSubtitle(page, 0).isVisible());
      await replyToProfileRequest(first);
    });
    await waitForBackground(peer, 8);
    assert.deepEqual(next.request().postDataJSON(), {
      field: "cardSubtitleId",
      value: 1,
      ifCurrent: 0,
      ifProfileRevision: 1,
      ifProfileId: editableProfile.id,
    });
    const current = /** @type {const} */ ({
      ...savedBackground,
      cardSubtitleId: 1,
      profileRevision: 3,
    });
    await trackProfileLookups(page, current);
    await next.fulfill(savedProfileEdit(next, 3, savedBackground));
    await waitForProfileSaves(peer);
    for (const tab of [page, peer]) {
      await cardSubtitle(tab, 1).waitFor();
      await assertOwnProfilePresentation(tab, current);
    }
    await peer.close();
  },
);

testProfileReconnect(
  "reloading during a background edit's initial revision lookup replays the edit",
  async (page) => {
    await openProfileEditor(page);
    const initial = await captureProfileRequest(page, "lookup", () =>
      cardBackground(page).dispatchEvent("click"),
    );
    await waitForBackground(page, 8);
    const writes = await trackProfileWrites(page);
    await page.reload({ waitUntil: "commit" });
    await initial.abort().catch(() => {});
    await openProfileEditor(page);
    await waitForProfileSaves(page);
    assert.deepEqual(writes, [
      {
        field: "cardBackgroundId",
        value: 8,
        ifCurrent: 7,
        ifProfileRevision: 1,
        ifProfileId: editableProfile.id,
      },
    ]);
    await waitForBackground(page, 8);
  },
);

testProfileReconnect(
  "reopening a sent counter edit cannot undo another device's newer selection",
  async (page) => {
    await openProfileEditor(page);
    const counter = page.locator('[data-shiny-card="true"]').getByText(/^gp: /);
    const first = await captureProfileRequest(page, "custom", () =>
      counter.dispatchEvent("click"),
    );
    const request = first.request().postDataJSON();
    assert.deepEqual(request, {
      field: "profileCounter",
      value: "mp",
      ifCurrent: "gp",
      ifProfileRevision: 1,
      ifProfileId: editableProfile.id,
    });
    const url = page.url();
    await page.goto(new URL("/__loading-seed", url).href);
    await first.fulfill(savedProfileEdit(first, 2)).catch(() => {});

    await mockEditableProfile(page, { ...editableProfile, profileRevision: 3 });
    /** @type {unknown[]} */
    const attempts = [];
    await page.route("**/profiles/custom", (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      attempts.push(route.request().postDataJSON());
      return route.fulfill(revisionConflict);
    });
    await page.goto(url);
    await openProfileEditor(page);
    await waitForProfileSaves(page);
    assert.ok(attempts.length <= 1);
    if (attempts.length) assert.deepEqual(attempts[0], request);
    assert.ok(await counter.isVisible());
  },
);

testProfileReconnect(
  "reloading an in-flight save uses its original guards and never retries on a newer revision",
  async (page) => {
    const change = await openProfileEditor(page);
    const pending = await change(8);
    const replay = await captureProfileRequest(page, "custom", async () => {
      await page.reload({ waitUntil: "commit" });
    });
    assert.deepEqual(
      replay.request().postDataJSON(),
      pending.request().postDataJSON(),
    );
    await pending.fulfill(savedProfileEdit(pending)).catch(() => {});
    const writes = await trackProfileWrites(page);
    const reads = await trackProfileLookups(page, {
      ...editableProfile,
      profileRevision: 3,
    });
    await replay.fulfill(revisionConflict);
    await openProfileEditor(page);
    await waitForProfileSaves(page);
    await waitForBackground(page, 7);
    await assertOwnProfilePresentation(page, editableProfile);
    assert.deepEqual(writes, []);
    assert.equal(reads(), 1);
  },
);

for (const [source, queued] of /** @type {const} */ ([
  ["identity", false],
  ["identity", true],
  ["replay conflict", false],
  ["replay conflict", true],
  ["a second reload during replay", true],
  ["a second reload during confirmation", false],
])) {
  testProfileReconnect(
    `a reload notifies the other tab when the saved background is confirmed by ${source}${queued ? " with another click queued" : ""}`,
    async (page) => {
      const peer = await openSecondEditor(page);
      const reads = await trackProfileLookups(peer, savedBackground);
      const change = await openProfileEditor(page);
      const pending = await change(8);
      if (queued) {
        await cardBackground(page).dispatchEvent("click");
        await waitForBackground(page, 9);
      }
      const reload = async () => {
        await page.reload({ waitUntil: "commit" });
        await pending.abort().catch(() => {});
      };
      if (source === "identity") {
        await mockEditableProfile(page, savedBackground);
        await reload();
      } else {
        const replay = await captureProfileRequest(page, "custom", reload);
        if (source === "replay conflict") {
          await trackProfileLookups(page, savedBackground);
          await replay.fulfill(staleProfileEdit);
        } else {
          const interrupted =
            source === "a second reload during replay"
              ? replay
              : await captureProfileRequest(page, "lookup", () =>
                  replay.fulfill(staleProfileEdit),
                );
          await mockEditableProfile(page, savedBackground);
          await page.reload({ waitUntil: "commit" });
          await interrupted.abort().catch(() => {});
        }
      }
      await openProfileEditor(page);
      await waitForProfileSaves(page);
      await waitForBackground(page, 8);
      await waitForBackground(peer, 8);
      assert.equal(reads(), 1);
      await peer.close();
    },
  );
}

testProfileReconnect(
  "reloading keeps the original revision of an edit queued behind another field",
  async (page) => {
    await openProfileEditor(page);
    const subtitle = await captureProfileRequest(page, "custom", () =>
      cardSubtitle(page, 0).dispatchEvent("click"),
    );
    await cardBackground(page).dispatchEvent("click");
    await waitForBackground(page, 8);
    await mockEditableProfile(page, {
      ...editableProfile,
      cardSubtitleId: 1,
      profileRevision: 4,
    });
    const replay = await captureProfileRequest(page, "custom", async () => {
      await page.reload({ waitUntil: "commit" });
      await subtitle.abort().catch(() => {});
    });
    assert.deepEqual(replay.request().postDataJSON(), {
      field: "cardBackgroundId",
      value: 8,
      ifCurrent: 7,
      ifProfileRevision: 1,
      ifProfileId: editableProfile.id,
    });
    const writes = await trackProfileWrites(page);
    await replay.fulfill(revisionConflict);
    await openProfileEditor(page);
    await waitForProfileSaves(page);
    assert.deepEqual(writes, []);
    await waitForBackground(page, 7);
  },
);

testProfileReconnect(
  "a committed profile fills unrelated fields without a second lookup or write",
  async (page, reconnect) => {
    await replyToProfileRequest(await reconnect(), {
      ...editableProfile,
      profileRevision: 1,
    });
    const save = await (await openProfileEditor(page))(8);
    const reads = await trackProfileLookups(page, savedBackground);
    const writes = await trackProfileWrites(page);
    await save.fulfill(
      savedProfileEdit(save, 5, { ...editableProfile, cardSubtitleId: 3 }),
    );
    await waitForProfileSaves(page);
    await waitForBackground(page, 8);
    assert.ok(await cardSubtitle(page, 3).isVisible());
    assert.equal(reads(), 0);
    assert.deepEqual(writes, []);
  },
);

testProfileReconnect(
  "only an acknowledged edit to the same field advances a queued guard",
  async (page) => {
    const change = await openProfileEditor(page);
    const first = await change(8);
    await cardSubtitle(page, 0).dispatchEvent("click");
    await cardBackground(page).dispatchEvent("click");
    await waitForBackground(page, 9);
    const previous = /** @type {const} */ ({
      ...editableProfile,
      profileCounter: "mp",
    });
    const next = await captureProfileRequest(page, "custom", () =>
      first.fulfill(savedProfileEdit(first, 3, previous)),
    );
    assert.deepEqual(next.request().postDataJSON(), {
      field: "cardSubtitleId",
      value: 1,
      ifCurrent: 0,
      ifProfileRevision: 1,
      ifProfileId: editableProfile.id,
    });
    const saved = /** @type {const} */ ({ ...previous, cardBackgroundId: 8 });
    const last = await captureProfileRequest(page, "custom", () =>
      next.fulfill(savedProfileEdit(next, 4, saved)),
    );
    assert.deepEqual(last.request().postDataJSON(), {
      field: "cardBackgroundId",
      value: 9,
      ifCurrent: 8,
      ifProfileRevision: 3,
      ifProfileId: editableProfile.id,
    });
    await last.fulfill(
      savedProfileEdit(last, 5, { ...saved, cardSubtitleId: 1 }),
    );
    await waitForProfileSaves(page);
    await waitForBackground(page, 9);
    assert.ok(await cardSubtitle(page, 1).isVisible());
    await assertOwnProfilePresentation(page, {
      ...saved,
      cardSubtitleId: 1,
      cardBackgroundId: 9,
    });
  },
);

for (const restored of /** @type {const} */ ([7, 8, 10])) {
  testProfileReconnect(
    `reloading with background ${restored} replays the latest click only on the original background`,
    async (page) => {
      const pending = await queueBackgroundEdit(page);
      const current = {
        ...canonicalProfile({ ...editableProfile, cardBackgroundId: restored }),
        profileRevision: restored === 7 ? 1 : 2,
      };
      await mockEditableProfile(page, current);
      const writes = await trackProfileWrites(page);
      await page.reload({ waitUntil: "commit" });
      await pending.abort().catch(() => {});
      await openProfileEditor(page);
      await waitForProfileSaves(page);
      assert.deepEqual(
        writes,
        restored === 7
          ? [
              {
                field: "cardBackgroundId",
                value: 9,
                ifCurrent: 7,
                ifProfileRevision: 1,
                ifProfileId: editableProfile.id,
              },
            ]
          : [],
      );
      const cardBackgroundId = restored === 7 ? 9 : restored;
      await waitForBackground(page, cardBackgroundId);
      await assertOwnProfilePresentation(page, {
        ...current,
        cardBackgroundId,
      });
    },
  );
}

for (const outcome of ["rejected", "lost"]) {
  testProfileReconnect(
    `a ${outcome} reply cannot authorize a queued change over another device's matching value`,
    async (page) => {
      const save = await queueBackgroundEdit(page);
      const writes = await trackProfileWrites(page);
      const refresh = await captureProfileRequest(page, "lookup", () =>
        outcome === "lost"
          ? save.abort("connectionreset")
          : save.fulfill(staleProfileEdit),
      );
      await replyToProfileRequest(refresh, savedBackground);
      await waitForProfileSaves(page);
      assert.deepEqual(writes, []);
      await waitForBackground(page, 8);
      await assertOwnProfilePresentation(page, savedBackground);
    },
  );
}

testProfileReconnect(
  "another tab cannot replay an unfinished edit after the writer closes",
  async (page) => {
    const writer = await openSecondEditor(page);
    await captureProfileRequest(writer, "custom", () =>
      cardBackground(writer).dispatchEvent("click"),
    );
    await waitForBackground(writer, 8);
    await writer.close();
    const writes = await trackProfileWrites(page);
    await page.reload({ waitUntil: "commit" });
    await openProfileEditor(page);
    await waitForProfileSaves(page);
    assert.deepEqual(writes, []);
    await waitForBackground(page, 7);
    await assertOwnProfilePresentation(page, editableProfile);
  },
);

const newerBackground = /** @type {const} */ ({
  ...editableProfile,
  cardBackgroundId: 10,
  profileRevision: 5,
});

/** @param {import("playwright").Page} page */
async function assertNewerBackground(page) {
  await assertOwnProfilePresentation(page, newerBackground);
  await waitForBackground(page, newerBackground.cardBackgroundId);
  assert.ok(await page.locator(".shiny-card-undo-button").isDisabled());
}

/** @param {import("playwright").Page} page @param {import("@mons/shared/profiles").ReadablePlayerProfile} profile */
async function trackProfileLookups(page, profile) {
  let count = 0;
  await page.route("**/profiles/lookup", (route) => {
    const request = route.request();
    if (request.method() !== "POST" || request.postDataJSON().id !== hostId)
      return route.fallback();
    assert.equal(request.postDataJSON().includeProfileRevision, true);
    count++;
    return route.fulfill({
      headers: profileHeaders,
      json: { ok: true, profile },
    });
  });
  return () => count;
}

testProfileReconnect(
  "a stale edit refreshes the writer without notifying the other tab",
  async (page) => {
    const peer = await openSecondEditor(page);
    const peerLookups = await trackProfileLookups(peer, newerBackground);
    const change = await openProfileEditor(page);
    const save = await change(8);
    const refresh = await captureProfileRequest(page, "lookup", () =>
      save.fulfill(staleProfileEdit),
    );
    await replyToProfileRequest(refresh, newerBackground);
    await waitForProfileSaves(page);
    await assertNewerBackground(page);
    await waitForBackground(peer, 7);
    assert.equal(peerLookups(), 0);
    await peer.close();
  },
);

testProfileReconnect(
  "a tab awaiting identity keeps a background saved in another tab",
  async (page) => {
    const other = await page.context().newPage();
    await mockEditableProfile(other);
    /** @type {PromiseWithResolvers<import("playwright").Route>} */
    const identity = Promise.withResolvers();
    await other.route("**/auth/identity", (route) => identity.resolve(route), {
      times: 1,
    });
    await other.goto(page.url(), { waitUntil: "commit" });
    const delayed = await withinDeadline(identity.promise, 5000);
    const save = await (await openProfileEditor(page))(8);
    await replyToProfileRequest(save, undefined, 2);
    await waitForProfileSaves(page);
    const reads = await trackProfileLookups(other, savedBackground);
    await replyToProfileRequest(delayed, {
      ...editableProfile,
      profileRevision: 1,
    });
    const change = await openProfileEditor(other);
    for (const tab of [other, page]) {
      await waitForBackground(tab, 8);
      await assertOwnProfilePresentation(tab, savedBackground);
    }
    const next = await change(9);
    assert.equal(next.request().postDataJSON().ifProfileRevision, 2);
    await trackProfileLookups(page, {
      ...savedBackground,
      cardBackgroundId: 9,
      profileRevision: 3,
    });
    await replyToProfileRequest(next);
    await waitForProfileSaves(other);
    await waitForBackground(page, 9);
    assert.equal(reads(), 1);
    await other.close();
  },
);

testProfileReconnect(
  "a delayed peer save reaches a tab that opened before the write committed",
  async (page) => {
    const writer = await openSecondEditor(page);
    const save = await captureProfileRequest(writer, "custom", () =>
      cardBackground(writer).dispatchEvent("click"),
    );
    await page.reload({ waitUntil: "commit" });
    await openProfileEditor(page);
    await waitForBackground(page, 7);
    const lookups = await trackProfileLookups(page, savedBackground);
    await replyToProfileRequest(save);
    await waitForBackground(page, 8);
    await assertOwnProfilePresentation(page, savedBackground);
    assert.equal(lookups(), 1);
    await writer.close();
  },
);

for (const first of ["save", "lookup"]) {
  testProfileReconnect(
    `a newer reconnect background survives an older save (${first} first)`,
    async (page, reconnect) => {
      const change = await openProfileEditor(page);
      const save = await change(8);
      const lookup = await reconnect();
      if (first === "save") await replyToProfileRequest(save, undefined, 4);
      await replyToProfileRequest(lookup, newerBackground);
      if (first === "lookup") await replyToProfileRequest(save, undefined, 4);
      await assertNewerBackground(page);
    },
  );
}

for (const field of ["background", "counter"]) {
  testProfileReconnect(
    `a newer verified ${field} survives a delayed save for the same profile`,
    async (page) => {
      const change = await openProfileEditor(page);
      const card = page.locator('[data-shiny-card="true"]');
      const save =
        field === "background"
          ? await change(8)
          : await captureProfileRequest(page, "custom", () =>
              card.getByText(/^gp: /).dispatchEvent("click"),
            );
      if (field === "counter") await card.getByText(/^mp: /).waitFor();
      const newest = {
        ...canonicalProfile({ id: editableProfile.id, username: "Alicia" }),
        profileRevision: 4,
      };
      await verifyDuringRatingRead(
        page,
        newest,
        async () => {},
        hostId,
        newest.profileRevision,
      );
      await replyToProfileRequest(save, undefined, 2);
      await waitForProfileSaves(page);
      await waitForBackground(page, newest.cardBackgroundId);
      await assertOwnProfilePresentation(page, newest);
      await card.getByText(/^gp: /).waitFor({ timeout: 5000 });
    },
  );
}

testProfileReconnect(
  "versioned sign-in keeps the verified rating and loss through a stale reconnect and unranked row",
  async (page, reconnect) => {
    const older = {
      ...editableProfile,
      rating: 1400,
      win: true,
      profileRevision: 5,
    };
    const verified = { ...older, rating: 1500, win: false, profileRevision: 6 };
    await page.route("**/leaderboards/read", (route) =>
      route.fulfill({
        headers: profileHeaders,
        json: {
          ok: true,
          profiles: route.request().postDataJSON().type === "mp" ? [older] : [],
        },
      }),
    );
    /** @type {PromiseWithResolvers<import("playwright").Route>} */
    const lookup = Promise.withResolvers();
    await verifyDuringRatingRead(
      page,
      verified,
      async () => {
        await page.evaluate(async () => {
          const { profileClient } =
            await import("/src/connection/connection.ts");
          await profileClient.getLeaderboard("mp");
        });
        lookup.resolve(await reconnect());
      },
      hostId,
      verified.profileRevision,
    );
    await replyToProfileRequest(await lookup.promise, older);
    assert.equal((await storedRating(page))?.win, false);
    await page
      .getByText("Alicia • 1500", { exact: true })
      .waitFor({ timeout: 5000 });
    await page.locator('button:has(img[alt=""][src^="data:"])').hover();
    await page
      .locator('tr[data-current="true"]')
      .getByText("∅")
      .waitFor({ timeout: 5000 });
    const row = await page.evaluate(async () => {
      const { leaderboardCache } = await import("/src/ui/leaderboardCache.ts");
      return leaderboardCache.get("rating")?.[0];
    });
    assert.equal(row?.rating, 1500);
    assert.equal(row?.win, false);
  },
);

testProfileReconnect(
  "same-profile verification keeps the newer reconnect background over a delayed save",
  async (page, reconnect) => {
    const change = await openProfileEditor(page);
    const save = await change(8);
    const current = {
      ...canonicalProfile({ id: editableProfile.id, username: "Alicia" }),
      profileRevision: 6,
    };
    await replyToProfileRequest(await reconnect(), current);
    await verifyDuringRatingRead(
      page,
      current,
      async () => {},
      hostId,
      current.profileRevision,
    );
    await replyToProfileRequest(save, undefined, 5);
    await assertOwnProfilePresentation(page, current);
    await waitForBackground(page, current.cardBackgroundId);
  },
);

testProfileReconnect(
  "a failed edit that reveals a newer reconnect background cannot undo that remote change",
  async (page, reconnect) => {
    const change = await openProfileEditor(page);
    await replyToProfileRequest(await change(8), undefined, 3);
    const save = await change(9);
    await replyToProfileRequest(await reconnect(), newerBackground);
    const refresh = await captureProfileRequest(page, "lookup", () =>
      save.fulfill(staleProfileEdit),
    );
    await replyToProfileRequest(refresh, newerBackground);
    await assertNewerBackground(page);
  },
);

testProfileReconnect(
  "a single Mon edit preserves a selection loaded in another tab and applies the merged reply",
  async (page) => {
    const other = await page.context().newPage();
    const current = canonicalProfile({
      ...editableProfile,
      profileMons: { ...present(editableProfile.profileMons), angel: 2 },
    });
    await mockEditableProfile(other, current);
    await other.goto(page.url());
    await other.getByRole("button", { name: "Alice", exact: true }).waitFor();
    await page.bringToFront();
    await openProfileEditor(page);
    const save = await captureProfileRequest(page, "custom", () =>
      page
        .locator('[data-shiny-card="true"] img[src^="data:image/"]')
        .first()
        .dispatchEvent("click"),
    );
    const request = save.request().postDataJSON();
    assert.ok(
      isProfileCustomizationUpdateRequest(request) &&
        request.field === "profileMons" &&
        request.slot === "demon",
    );
    assert.equal(request.ifCurrent, 0);
    const applied = present(resolveProfileSelection(current, request));
    const expected = { ...current.profileMons, demon: 1 };
    assert.deepEqual(applied.value, expected);
    assert.equal(applied.field, "profileMons");
    await trackProfileLookups(other, {
      ...current,
      profileMons: applied.value,
      profileRevision: 4,
    });
    await save.fulfill({
      headers: { "Access-Control-Allow-Origin": "*" },
      json: {
        ok: true,
        applied,
        profileRevision: 4,
        profile: { ...current, profileMons: applied.value, profileRevision: 4 },
      },
    });
    await present(await save.request().response()).finished();
    for (const tab of [page, other]) {
      await tab.waitForFunction(
        async (expected) => {
          const { getOwnProfilePresentation } =
            await import("/src/connection/ownProfileStore.ts");
          const mons = getOwnProfilePresentation("host")?.profileMons;
          return (
            mons?.angel === expected.angel && mons?.demon === expected.demon
          );
        },
        expected,
        { timeout: 5000 },
      );
    }
    await other.close();
  },
);

testProfileReconnect(
  "two reconnects preserve a card background while its save is pending",
  async (page, reconnect) => {
    const change = await openProfileEditor(page);
    const save = await change(8);
    const initial = { ...editableProfile, profileRevision: 1 };
    await replyToProfileRequest(await reconnect(), initial);
    await replyToProfileRequest(await reconnect(), initial);
    await waitForBackground(page, 8);
    assert.equal(await storedBackground(page), "7");
    await replyToProfileRequest(save);
    await assertOwnProfilePresentation(page, savedBackground);
  },
);

testProfileReconnect(
  "a delayed reconnect cannot reverse a saved card background Undo",
  async (page, reconnect) => {
    const change = await openProfileEditor(page);
    await replyToProfileRequest(await change(8));
    const lookup = await reconnect();
    const undo = await captureProfileRequest(page, "custom", () =>
      page.locator(".shiny-card-undo-button").dispatchEvent("click"),
    );
    assert.deepEqual(guardedEdit(undo), {
      field: "cardBackgroundId",
      value: editableProfile.cardBackgroundId,
      ifCurrent: 8,
    });
    await replyToProfileRequest(undo, undefined, 3);
    await replyToProfileRequest(lookup, savedBackground);
    await assertOwnProfilePresentation(page, editableProfile);
  },
);

testProfileReconnect(
  "a delayed reconnect respects a later edit saved in another tab and invalidates Undo",
  async (page, reconnect) => {
    const peer = await openSecondEditor(page);
    const change = await openProfileEditor(page);
    await trackProfileLookups(peer, savedBackground);
    await replyToProfileRequest(await change(8));
    await waitForBackground(peer, 8);
    const lookup = await reconnect();
    const save = await captureProfileRequest(peer, "custom", () =>
      cardBackground(peer).dispatchEvent("click"),
    );
    await waitForBackground(peer, 9);
    await waitForBackground(page, 8);
    const undo = page.locator(".shiny-card-undo-button");
    assert.ok(await undo.isEnabled());
    const current = /** @type {const} */ ({
      ...savedBackground,
      cardBackgroundId: 9,
      profileRevision: 3,
    });
    await trackProfileLookups(page, current);
    await replyToProfileRequest(save);
    await waitForBackground(page, 9);
    assert.ok(await undo.isDisabled());
    await replyToProfileRequest(lookup, savedBackground);
    for (const tab of [page, peer]) {
      await waitForBackground(tab, 9);
      await assertOwnProfilePresentation(tab, current);
    }
    await peer.close();
  },
);

/** @param {import("playwright").Page} page @param {string} username */
async function submitProfileName(page, username) {
  await page.evaluate(async () => {
    const { handleEditDisplayName } =
      await import("/src/ui/identity/profileUiPort.ts");
    handleEditDisplayName();
  });
  await page.getByPlaceholder("Enter name").fill(username);
  await page.getByRole("button", { name: "Save", exact: true }).click();
}

testProfileReconnect(
  "a queued rename stops if a newer name arrives before dispatch",
  async (page, reconnect) => {
    const pending = await (await openProfileEditor(page))(8);
    await page.evaluate(async () => {
      const { hideShinyCard } = await import("/src/ui/shinyCardUiPort.ts");
      hideShinyCard();
    });
    const requests = [];
    await page.route("**/profiles/username", (route) => {
      requests.push(route.request().postDataJSON());
      return route.fulfill({ headers: profileHeaders, json: { ok: true } });
    });
    await submitProfileName(page, "NewAlice");
    await page.getByRole("button", { name: "Saving..." }).waitFor();
    await replyToProfileRequest(await reconnect(), {
      ...savedBackground,
      username: "Alicia",
      profileRevision: 3,
    });
    await replyToProfileRequest(pending);
    await page
      .getByText(/Your name changed elsewhere/)
      .waitFor({ timeout: 5000 });
    assert.equal(requests.length, 0);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page
      .getByRole("button", { name: "Alicia", exact: true })
      .waitFor({ timeout: 5000 });
  },
);

testProfileReconnect(
  "saving an unchanged username loads the committed cosmetics without a second read",
  async (page, reconnect) => {
    await replyToProfileRequest(await reconnect(), {
      ...editableProfile,
      profileRevision: 1,
    });
    const reads = await trackProfileLookups(page, savedBackground);
    const save = await captureProfileRequest(page, "username", () =>
      submitProfileName(page, "Alice"),
    );
    await save.fulfill({
      headers: profileHeaders,
      json: { ok: true, profileRevision: 2, profile: savedBackground },
    });
    await page.getByPlaceholder("Enter name").waitFor({ state: "hidden" });
    await openProfileEditor(page);
    await waitForBackground(page, 8);
    const subtitle = await captureProfileRequest(page, "custom", () =>
      cardSubtitle(page, 0).dispatchEvent("click"),
    );
    assert.equal(subtitle.request().postDataJSON().ifProfileRevision, 2);
    await replyToProfileRequest(subtitle);
    await waitForProfileSaves(page);
    await waitForBackground(page, 8);
    assert.equal(reads(), 0);
  },
);

testProfileReconnect(
  "a delayed username save cannot overwrite a newer name in either tab",
  async (page, reconnect) => {
    const save = await captureProfileRequest(page, "username", () =>
      submitProfileName(page, "NewAlice"),
    );
    const current = { ...editableProfile, username: "Alicia" };
    const latest = { ...current, profileRevision: 6 };
    await replyToProfileRequest(await reconnect(), latest);
    await mockEditableProfile(page, latest);
    const peer = await page.context().newPage();
    await mockEditableProfile(peer, latest);
    await peer.goto(page.url());
    await peer
      .getByText(`Alicia • ${current.rating}`, { exact: true })
      .waitFor();
    await save.fulfill({
      headers: profileHeaders,
      json: { ok: true, profileRevision: 5 },
    });
    await page.getByPlaceholder("Enter name").waitFor({ state: "hidden" });
    await assertOwnProfilePresentation(page, current);
    await assertOwnProfilePresentation(peer, current);
    await peer.close();
  },
);

testProfileReconnect(
  "a failed username cache write is retried on reconnect without reverting the account",
  async (page, reconnect) => {
    await failNextCacheWrite(page, "username");
    const current = { ...editableProfile, username: "Alicia", emoji: 5 };
    await replyToProfileRequest(await reconnect(), current);
    await page
      .getByRole("button", { name: current.username, exact: true })
      .waitFor({ timeout: 5000 });
    assert.equal(
      await page.evaluate(
        (key) => localStorage.getItem(key),
        applicationStorageKey("username"),
      ),
      JSON.stringify(editableProfile.username),
    );
    await replyToProfileRequest(await reconnect(), current);
    await assertOwnProfilePresentation(page, current);
  },
);

/** @param {import("playwright").Page} page */
async function openAnimatedProfileEditor(page) {
  await openProfileEditor(page);
  await page.evaluate(async () => {
    const { setAnimatedMonsEnabled } = await import("/src/game/board.ts");
    setAnimatedMonsEnabled(true);
  });
  const waitForAngel = async (/** @type {0 | 2} */ index) => {
    const sprite = await page.evaluate(async (index) => {
      const { getSpriteByKey } = await import("/src/assets/monsSprites.ts");
      const { getMonId } = await import("/src/utils/namedMons.ts");
      return getSpriteByKey(getMonId("angel", index));
    }, index);
    await page.waitForFunction(
      (sprite) => {
        const board = document.querySelector(
          '#itemsLayer [data-asset-type="angel"] div',
        );
        const card = document.querySelectorAll(
          '[data-shiny-card="true"] img[src^="data:image/"]',
        )[1];
        return (
          !!sprite &&
          board?.getAttribute("style")?.includes(sprite) &&
          card?.getAttribute("src")?.endsWith(sprite)
        );
      },
      sprite,
      { timeout: 5000 },
    );
  };
  await waitForAngel(0);
  const editDemon = async (
    profileMons = present(editableProfile.profileMons),
  ) => {
    const save = await captureProfileRequest(page, "custom", () =>
      page
        .locator('[data-shiny-card="true"] img[src^="data:image/"]')
        .first()
        .dispatchEvent("click"),
    );
    assert.deepEqual(guardedEdit(save), {
      field: "profileMons",
      slot: "demon",
      ifCurrent: 0,
      value: { ...profileMons, demon: 1 },
    });
    return save;
  };
  return { waitForAngel, editDemon };
}

for (const first of ["save", "lookup"]) {
  testProfileReconnect(
    `a newer reconnect selection survives an older Mon save (${first} first)`,
    async (page, reconnect) => {
      const { waitForAngel, editDemon } = await openAnimatedProfileEditor(page);
      const save = await editDemon();
      const lookup = await reconnect();
      const current = /** @type {const} */ ({
        ...editableProfile,
        profileRevision: 5,
        profileMons: {
          ...present(editableProfile.profileMons),
          demon: 1,
          angel: 2,
        },
      });
      if (first === "save") await replyToProfileRequest(save, undefined, 4);
      await replyToProfileRequest(lookup, current);
      if (first === "lookup") await replyToProfileRequest(save, undefined, 4);
      const states = await page.evaluate(async (uid) => {
        const { getStashedPlayerProfile } =
          await import("/src/utils/playerMetadata.ts");
        const { storage } = await import("/src/utils/storage.ts");
        return {
          cached: getStashedPlayerProfile(uid)?.profileMons,
          stored: storage.getProfileMons(null),
        };
      }, hostId);
      assert.deepEqual(states, {
        cached: current.profileMons,
        stored: current.profileMons,
      });
      await waitForAngel(2);
    },
  );
}

testProfileReconnect(
  "a failed Mons cache write preserves refreshed pieces on the board and in the next card edit",
  async (page, reconnect) => {
    const { waitForAngel, editDemon } = await openAnimatedProfileEditor(page);
    await failNextCacheWrite(page, "profileMons");
    const profileMons = {
      ...present(editableProfile.profileMons),
      angel: /** @type {const} */ (2),
    };
    await replyToProfileRequest(await reconnect(), {
      ...editableProfile,
      profileMons,
    });
    await waitForAngel(2);
    await replyToProfileRequest(await editDemon(profileMons));
    const undo = await captureProfileRequest(page, "custom", () =>
      page.locator(".shiny-card-undo-button").dispatchEvent("click"),
    );
    assert.deepEqual(guardedEdit(undo), {
      field: "profileMons",
      slot: "demon",
      ifCurrent: 1,
      value: profileMons,
    });
    await replyToProfileRequest(undo, undefined, 3);
    await waitForAngel(2);
  },
);

for (const [scenario, title] of Object.entries({
  identity:
    "a reconnect refreshes the account and board when the initial identity finishes first",
  edit: "a name save that skips a revision refreshes the emoji and survives an older reconnect",
  lookup:
    "a delayed initial identity keeps the newer name and emoji loaded by a reconnect",
  leaderboard:
    "a delayed initial identity keeps newer cosmetics without masking an overlapping leaderboard rating",
})) {
  const overlap = scenario === "leaderboard";
  const identityFirst = scenario === "identity" || scenario === "edit";
  test(
    title,
    {
      skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
      timeout: 30_000,
    },
    async () => {
      const older = canonicalProfile({
        id: "host",
        username: "Alice",
        emoji: 2,
        rating: 1800,
        nonce: 8,
      });
      const current = {
        ...older,
        username: scenario === "edit" ? "LocalName" : "Alicia",
        emoji: 5,
        ...(scenario === "edit" && { profileRevision: 3 }),
        ...(overlap && { rating: 1600, nonce: 7, profileRevision: 7 }),
      };
      /** @type {PromiseWithResolvers<import("playwright").Route>} */
      const identity = Promise.withResolvers();
      /** @type {PromiseWithResolvers<import("playwright").Route>} */
      const leaderboard = Promise.withResolvers();
      await fixture(
        async ({ page, coreSocketsReady, reconnectHost }) => {
          await withinDeadline(coreSocketsReady);
          const delayed = await withinDeadline(identity.promise);
          const ranking = overlap
            ? page.evaluate(async () => {
                const { profileClient } =
                  await import("/src/connection/connection.ts");
                return profileClient.getLeaderboard();
              })
            : null;
          const rankingRequest =
            ranking && (await withinDeadline(leaderboard.promise, 5000));
          /** @type {PromiseWithResolvers<import("playwright").Route>} */
          const lookup = Promise.withResolvers();
          if (identityFirst)
            await page.route("**/profiles/lookup", (route) =>
              route.request().postDataJSON().id === hostId
                ? lookup.resolve(route)
                : route.fallback(),
            );
          await reconnectHost();
          const board = page.getByText(
            `${current.username} • ${current.rating}`,
            { exact: true },
          );
          const pendingLookup =
            identityFirst && (await withinDeadline(lookup.promise, 5000));
          if (!pendingLookup) await board.waitFor();
          await delayed.fulfill({
            headers: profileHeaders,
            json: {
              ok: true,
              profile:
                scenario === "edit" ? { ...older, profileRevision: 1 } : older,
            },
          });
          if (pendingLookup) {
            const alice = page.getByRole("button", {
              name: "Alice",
              exact: true,
            });
            await alice.waitFor({ timeout: 5000 });
            await assertOwnProfilePresentation(page, older);
            const avatar = page.locator(
              '[data-shiny-card="true"] img[src*="/emojipack/regular/"]',
            );
            if (scenario === "identity") {
              await alice.click();
              assert.match(
                present(await avatar.getAttribute("src")),
                /\/2\.webp$/,
              );
            }
            if (scenario === "edit") {
              const save = await captureProfileRequest(page, "username", () =>
                submitProfileName(page, current.username),
              );
              assert.equal(
                await save.request().headerValue(PROFILE_REVISION_HEADER),
                "1",
              );
              const refresh = await captureProfileRequest(page, "lookup", () =>
                save.fulfill({
                  headers: profileHeaders,
                  json: { ok: true, profileRevision: 3 },
                }),
              );
              await replyToProfileRequest(refresh, current);
              await page
                .getByRole("button", { name: current.username, exact: true })
                .waitFor({ timeout: 5_000 });
              await assertOwnProfilePresentation(page, current);
              await replyToProfileRequest(pendingLookup, {
                ...current,
                username: "Alicia",
                profileRevision: 2,
              });
            } else {
              await pendingLookup.fallback();
              await present(
                await pendingLookup.request().response(),
              ).finished();
            }
            await board.waitFor({ timeout: 5000 });
            if (scenario === "identity")
              assert.match(
                present(await avatar.getAttribute("src")),
                /\/5\.webp$/,
              );
          } else {
            await page
              .getByRole("button", { name: /^(Alice|Alicia)$/ })
              .waitFor({ timeout: 5_000 });
          }
          await assertOwnProfilePresentation(page, current);
          if (rankingRequest && ranking) {
            const ranked = {
              ...current,
              rating: 1750,
              nonce: 8,
              profileRevision: 9,
            };
            await rankingRequest.fulfill({
              headers: { "Access-Control-Allow-Origin": "*" },
              json: { ok: true, profiles: [ranked] },
            });
            assert.deepEqual(await ranking, [ranked]);
            await assertOwnProfilePresentation(page, current);
          }
        },
        {
          sessionMode: "restored",
          healthyCoreSockets: true,
          holdExtras: false,
          beforeNavigate: async (page) => {
            await mockEditableProfile(page, current);
            if (overlap)
              await page.route(
                "**/leaderboards/read",
                (route) => leaderboard.resolve(route),
                { times: 1 },
              );
            await page.route(
              "**/auth/identity",
              (route) => identity.resolve(route),
              { times: 1 },
            );
          },
        },
      );
    },
  );
}

test(
  "a late partial-profile lookup cannot replace the verified name and emoji after a same-round reconnect",
  {
    skip: benchmark || Boolean(process.env.MONS_LOADING_BUILD),
    timeout: 30_000,
  },
  async () => {
    const host = canonicalProfile({ id: "host", username: "Alice", emoji: 2 });
    const current = { ...host, username: "Alicia", emoji: 5 };
    await fixture(
      async ({ page, coreSocketsReady, reconnectHost }) => {
        await withinDeadline(coreSocketsReady);
        await page
          .getByRole("button", { name: "Alice", exact: true })
          .waitFor();
        /** @type {PromiseWithResolvers<import("playwright").Route>} */
        const fallback = Promise.withResolvers();
        const headers = { "Access-Control-Allow-Origin": "*" };
        let reads = 0;
        await page.route("**/profiles/lookup", (route) => {
          if (route.request().postDataJSON().id !== hostId)
            return route.fallback();
          if (++reads === 1) return fallback.resolve(route);
          return route.fulfill({
            headers,
            json: { ok: true, profile: current },
          });
        });
        await page.evaluate(
          async ({ profile, uid }) => {
            const { setupLoggedInPlayerProfile } =
              await import("/src/game/board.ts");
            const { rating, nonce, ...partial } = profile;
            const { gameClients } =
              await import("/src/connection/connection.ts");
            setupLoggedInPlayerProfile(
              partial,
              uid,
              gameClients.updatePlayerMetadataWithProfile,
            );
          },
          { profile: host, uid: hostId },
        );
        const pending = await withinDeadline(fallback.promise, 5000);
        await reconnectHost();
        await page
          .getByText(`Alicia • ${current.rating}`, { exact: true })
          .waitFor();
        await page.evaluate(
          async ({ profile, uid }) => {
            const { applyVerifiedProfile } =
              await import("/src/connection/verifiedProfile.ts");
            applyVerifiedProfile(profile, uid);
          },
          { profile: current, uid: hostId },
        );
        const account = page.getByRole("button", {
          name: "Alicia",
          exact: true,
        });
        await account.waitFor();
        await pending.fulfill({ headers, json: { ok: true, profile: host } });
        await present(await pending.request().response()).finished();
        await page.evaluate(() => new Promise(requestAnimationFrame));
        await assertOwnProfilePresentation(page, current);
      },
      {
        healthyCoreSockets: true,
        holdExtras: false,
        sessionMode: "restored",
        beforeNavigate: async (page) => {
          await mockWagerPlayer(page, host, false);
        },
      },
    );
  },
);
