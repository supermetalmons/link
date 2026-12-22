import {
  createBrowserViteServer,
  startSharedBrowser,
} from "./browserViteServer.mjs";
import { required } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";

const environmentPath = fileURLToPath(
  new URL("./fixtures/eventModalEnvironment.ts", import.meta.url),
);
/** @type {Awaited<ReturnType<typeof startSharedBrowser>>} */
let session;

before(async () => {
  const server = await createBrowserViteServer({
    resolve: {
      alias: [
        { find: /^.*\/connection\/connection$/, replacement: environmentPath },
        { find: /^.*\/identity\/profileUiPort$/, replacement: environmentPath },
        { find: /^.*\/shinyCardUiPort$/, replacement: environmentPath },
        { find: /^.*\/utils\/playerMetadata$/, replacement: environmentPath },
      ],
    },
    plugins: [
      {
        name: "event-modal-browser-fixture",
        configureServer(server) {
          server.middlewares.use((request, response, next) => {
            if (request.url !== "/__event-modal") return next();
            response.setHeader("Content-Type", "text/html");
            response.end(
              '<link rel="stylesheet" href="/src/index.css"><div id="root"></div><script type="module" src="/test/fixtures/eventModalHarness.tsx"></script>',
            );
          });
        },
      },
    ],
  });
  session = await startSharedBrowser(server);
});

/**
 * @typedef {typeof import("./fixtures/eventModalHarness.tsx").harness} EventHarness
 */
/**
 * @template {keyof Omit<EventHarness, "prizeEventId">} K
 * @param {import("playwright").Page} page
 * @param {K} method
 * @param {Parameters<EventHarness[K]>} args
 * @returns {Promise<Awaited<ReturnType<EventHarness[K]>>>}
 */
const call = (page, method, ...args) =>
  page.evaluate(
    ({ method, args }) =>
      Reflect.apply(window.eventHarness[method], window.eventHarness, args),
    { method, args },
  );
/** @param {import("playwright").Page} page */
const snapshot = (page) => call(page, "snapshot");
/** @param {import("playwright").Page} page @param {string} kind */
const calls = async (page, kind) =>
  (await snapshot(page)).requests
    .filter((request) => request.kind === kind)
    .map((request) => request.args);
/** @param {(page: import("playwright").Page) => Promise<void>} run */
async function fixture(run) {
  const { browser, origin } = session;
  const page = await browser.newPage();
  try {
    /** @type {string[]} */
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", (route) => {
      if (new URL(route.request().url()).origin === origin)
        return route.continue();
      if (route.request().resourceType() === "image")
        return route.fulfill({
          contentType: "image/svg+xml",
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="blue"/></svg>',
        });
      return route.abort();
    });
    await page.goto(`${origin}/__event-modal`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForFunction(() => !!window.eventHarness);
    await run(page);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}
/** @param {unknown} profile */
const profileId = (profile) => {
  assert.ok(
    profile !== null &&
      typeof profile === "object" &&
      "id" in profile &&
      typeof profile.id === "string",
  );
  return profile.id;
};
/** @param {string} name @param {(page: import("playwright").Page) => Promise<void>} run */
const mounted = (name, run) =>
  test(name, { timeout: 60000 }, () => fixture(run));
/** @param {import("playwright").Page} page @param {import("./fixtures/eventModalHarness.tsx").ActionsPatch} [overrides] @param {Parameters<EventHarness["mount"]>[0]} [options] */
const mountActions = (page, overrides = {}, options = {}) =>
  call(page, "mount", { mode: "actions", overrides, ...options });
/** @param {import("playwright").Page} page @param {string} [id] @param {import("./fixtures/eventModalHarness.tsx").EventPatch} [patch] */
async function openEvent(page, id = "event-a", patch = {}) {
  await call(page, "open", id);
  await call(page, "receive", id, patch);
}

mounted(
  "creator actions open in a top-left menu and preserve the event on dismissal",
  async (page) => {
    await call(page, "mount", {
      mode: "view",
      profileId: "p1",
      loginUid: "p1-login",
    });
    await call(page, "receive", "event-a");
    const trigger = page.getByRole("button", { name: "Event administration" });
    const administration = page.getByRole("menu", {
      name: "Event administration",
    });
    await trigger.waitFor();
    assert.equal(await administration.count(), 0);
    assert.equal(await page.getByText("Postpone", { exact: true }).count(), 0);
    for (const viewport of [
      { width: 1200, height: 900 },
      { width: 360, height: 740 },
    ]) {
      await page.setViewportSize(viewport);
      const triggerBounds = await trigger.boundingBox();
      assert.ok(triggerBounds && triggerBounds.x < 20 && triggerBounds.y < 20);
      await trigger.click();
      assert.equal(await trigger.getAttribute("aria-expanded"), "true");
      const menuBounds = await administration.boundingBox();
      assert.ok(menuBounds && menuBounds.x === triggerBounds.x);
      assert.ok(menuBounds.y >= triggerBounds.y + triggerBounds.height);
      assert.ok(menuBounds.x + menuBounds.width <= viewport.width);
      assert.equal(await administration.getByRole("menuitem").count(), 2);
      if (process.env.MONS_EVENT_SCREENSHOT_DIRECTORY) {
        await page.screenshot({
          path: `${process.env.MONS_EVENT_SCREENSHOT_DIRECTORY}/event-admin-${viewport.width}.png`,
        });
      }
      await page.keyboard.press("Escape");
      assert.equal(await administration.count(), 0);
      assert.equal(
        await trigger.evaluate((element) => element === document.activeElement),
        true,
      );
      assert.equal((await snapshot(page)).modalState.isOpen, true);
    }
    await trigger.press("ArrowDown");
    const postpone = administration.getByRole("menuitem", {
      name: "Postpone",
      exact: true,
    });
    const remove = administration.getByRole("menuitem", {
      name: "Remove Participant",
      exact: true,
    });
    assert.equal(
      await postpone.evaluate((element) => element === document.activeElement),
      true,
    );
    await page.keyboard.press("Escape");
    await trigger.press("ArrowUp");
    assert.equal(
      await remove.evaluate((element) => element === document.activeElement),
      true,
    );
    await page.keyboard.press("Escape");
    await trigger.click();
    assert.equal(
      await postpone.evaluate((element) => element === document.activeElement),
      true,
    );
    await page.keyboard.press("ArrowDown");
    assert.equal(
      await remove.evaluate((element) => element === document.activeElement),
      true,
    );
    await page.keyboard.press("Home");
    assert.equal(
      await postpone.evaluate((element) => element === document.activeElement),
      true,
    );
    await trigger.focus();
    await trigger.press("ArrowUp");
    assert.equal(
      await remove.evaluate((element) => element === document.activeElement),
      true,
    );
    await page.mouse.click(5, 5);
    assert.equal(await administration.count(), 0);
    assert.equal((await snapshot(page)).modalState.isOpen, true);
    await trigger.click();
    await call(page, "responses", ["5"], [true]);
    await postpone.click();
    assert.deepEqual(await calls(page, "postpone"), [["event-a", 5]]);
    assert.equal(await administration.count(), 0);
    await trigger.click();
    assert.equal(await postpone.isDisabled(), true);
    await call(page, "complete", "postpone");
    await call(page, "responses", ["1"], [true]);
    await remove.click();
    assert.deepEqual(await calls(page, "remove"), [["event-a", "p2"]]);
    assert.equal(await administration.count(), 0);
    await trigger.click();
    assert.equal(await remove.isDisabled(), true);
    await call(page, "complete", "remove");
    await page.keyboard.press("Escape");
    await call(page, "advance", 1500);
    await page.mouse.click(5, 5);
    assert.equal((await snapshot(page)).modalState.isOpen, false);
  },
);

mounted(
  "crowded mobile event participants stay above the bottom controls",
  async (page) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await call(page, "mount", {
      mode: "view",
      profileId: "p1",
      loginUid: "p1-login",
    });
    const participants = await page.evaluate(() =>
      Object.fromEntries(
        Array.from({ length: 22 }, (_, index) => {
          const id = `p${index + 1}`;
          const name = `Participant${String(index + 1).padStart(3, "0")}`;
          return [
            id,
            {
              ...window.eventHarness.participant(id),
              username: name,
              displayName: name,
              joinedAtMs: index + 1,
            },
          ];
        }),
      ),
    );
    await call(page, "receive", "event-a", { participants });
    const copyLink = page.getByRole("button", {
      name: "Copy Link",
      exact: true,
    });
    await copyLink.waitFor();
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    const bottomTop = await copyLink.evaluate((element) => {
      const parent = element.parentElement?.parentElement;
      if (!parent) throw new Error("missing controls parent");
      return parent.getBoundingClientRect().top;
    });
    const last = page.locator('button[data-player-card-trigger="true"]').last();
    const bounds = await last.boundingBox();
    assert.ok(bounds && bounds.y + bounds.height <= bottomTop);
    assert.equal(
      await last.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return element.contains(
          document.elementFromPoint(
            rect.x + rect.width / 2,
            rect.y + rect.height / 2,
          ),
        );
      }),
      true,
    );
  },
);

mounted(
  "the live event view hides administration from ordinary viewers and retains admin disqualification",
  async (page) => {
    await call(page, "mount", {
      mode: "view",
      profileId: "viewer",
      loginUid: "viewer-login",
    });
    await call(page, "receive", "event-a");
    await page.getByRole("button", { name: "Join", exact: true }).waitFor();
    assert.equal(
      await page.getByRole("button", { name: "Event administration" }).count(),
      0,
    );
    if (process.env.MONS_EVENT_SCREENSHOT_DIRECTORY) {
      await page.screenshot({
        path: `${process.env.MONS_EVENT_SCREENSHOT_DIRECTORY}/event-viewer.png`,
      });
    }
    await call(page, "mount", {
      mode: "view",
      profileId: "p1",
      loginUid: "p1-login",
      username: "ivan",
    });
    await call(page, "receive", "event-a");
    const trigger = page.getByRole("button", { name: "Event administration" });
    await trigger.click();
    await call(page, "receive", "event-a", {
      status: "active",
      startedAtMs: 999_000,
      currentRoundIndex: 0,
      bracketSize: 2,
      roundCount: 1,
      rounds: {
        0: {
          roundIndex: 0,
          status: "active",
          createdAtMs: 999_000,
          completedAtMs: null,
          matches: {
            "0_0": {
              matchKey: "0_0",
              inviteId: "match-a",
              status: "pending",
              hostProfileId: "p1",
              guestProfileId: "p2",
              hostDisplayName: "Host",
              guestDisplayName: "Guest",
            },
          },
        },
      },
    });
    const disqualify = page.getByRole("menuitem", {
      name: "Disqualify",
      exact: true,
    });
    await disqualify.waitFor();
    assert.equal(await disqualify.isEnabled(), true);
    assert.equal(
      await disqualify.evaluate(
        (element) => element === document.activeElement,
      ),
      true,
    );
    await page.keyboard.press("Escape");
    assert.equal(await page.getByRole("menu").count(), 0);
    await trigger.click();
    await call(page, "responses", ["1"], [true]);
    await disqualify.click();
    assert.deepEqual(await calls(page, "disqualify"), [["event-a", "0_0"]]);
    await trigger.click();
    assert.equal(await disqualify.isDisabled(), true);
    await call(page, "complete", "disqualify");
    assert.equal(
      await disqualify.evaluate(
        (element) => element === document.activeElement,
      ),
      true,
    );
    await trigger.focus();
    await trigger.press("ArrowDown");
    assert.equal(
      await disqualify.evaluate(
        (element) => element === document.activeElement,
      ),
      true,
    );
  },
);

mounted(
  "leaving suppresses duplicate requests until the post-success refresh",
  async (page) => {
    await mountActions(page);
    await call(page, "invoke", "leave");
    await call(page, "invoke", "leave");
    assert.deepEqual(await calls(page, "leave"), [["event-a"]]);
    assert.equal((await snapshot(page)).isLeaving, true);
    await call(page, "override", { isEventFresh: false });
    await call(page, "complete", "leave");
    assert.equal((await snapshot(page)).isLeaving, true);
    await call(page, "invoke", "leave");
    await call(page, "invoke", "join");
    assert.deepEqual(await calls(page, "leave"), [["event-a"]]);
    assert.deepEqual(await calls(page, "join"), []);
    await call(page, "override", { isEventFresh: true });
    assert.equal((await snapshot(page)).isLeaving, false);
    assert.deepEqual((await snapshot(page)).alerts, []);
  },
);

mounted(
  "leaving immediately uses the sharing colors while freshness and profiles resolve",
  async (page) => {
    for (const colorScheme of /** @type {const} */ (["light", "dark"])) {
      await page.mouse.move(0, 0);
      await page.emulateMedia({ colorScheme });
      await call(page, "mount", {
        mode: "view",
        fresh: false,
        deferredCanonicalIds: true,
      });
      await call(page, "receive", "event-a");
      const leave = page.getByRole("button", { name: "Leave", exact: true });
      const copy = page.getByRole("button", { name: "Copy Link", exact: true });
      await leave.waitFor();
      assert.equal(await leave.isDisabled(), false);
      /** @param {Element} element */
      const colors = (element) => {
        const style = getComputedStyle(element);
        return {
          color: style.color,
          backgroundColor: style.backgroundColor,
          opacity: style.opacity,
        };
      };
      assert.deepEqual(
        await leave.evaluate(colors),
        await copy.evaluate(colors),
      );
      await leave.click();
      assert.deepEqual(await calls(page, "leave"), [["event-a"]]);
      assert.equal(await leave.isDisabled(), true);
      await call(page, "receive", "event-a");
      await call(page, "fresh", "event-a", true);
      assert.equal(await leave.isDisabled(), true);
      await call(page, "fresh", "event-a", false);
      await call(page, "complete", "leave");
      assert.equal(await leave.isDisabled(), true);
      const participants = await page.evaluate(() => ({
        p1: window.eventHarness.participant("p1"),
      }));
      await call(page, "receive", "event-a", { participants });
      await call(page, "fresh", "event-a", true);
      assert.equal(await leave.count(), 0);
      const join = page.getByRole("button", { name: "Join", exact: true });
      assert.equal(await join.isDisabled(), false);
      await join.click();
      assert.deepEqual(await calls(page, "join"), [["event-a"]]);
    }
  },
);

mounted(
  "leaving rechecks the start boundary and blocks loading or unrelated events",
  async (page) => {
    for (const overrides of [
      { isLoading: true },
      { eventRecord: { eventId: "old-event", startAtMs: 1_100_000 } },
    ]) {
      await mountActions(page, overrides);
      await call(page, "invoke", "leave");
      assert.deepEqual(await calls(page, "leave"), []);
    }
    await mountActions(page);
    await call(page, "invoke", "join");
    await call(page, "invoke", "leave");
    assert.deepEqual(await calls(page, "leave"), []);
    await mountActions(page, {}, { profileId: "p1", loginUid: "p1-login" });
    await call(page, "invoke", "leave");
    assert.deepEqual(await calls(page, "leave"), []);
    await mountActions(page);
    await call(page, "setNow", 1_100_000);
    await call(page, "invoke", "leave");
    assert.deepEqual(await calls(page, "leave"), []);
  },
);

mounted(
  "leaving waits for queued prize mutations and then blocks new prize actions",
  async (page) => {
    const id = await page.evaluate(() => window.eventHarness.prizeEventId);
    await call(page, "mount", { eventId: id });
    await call(page, "receive", id);
    await call(page, "invoke", "selectPrize", "1092");
    await call(page, "invoke", "selectPrize", "1111");
    await call(page, "invoke", "leave");
    assert.deepEqual(await calls(page, "leave"), []);
    await call(page, "complete", "prize", 0, "resolve", "1092");
    await call(page, "invoke", "leave");
    assert.deepEqual(await calls(page, "leave"), []);
    assert.deepEqual(await calls(page, "prize"), [
      [id, "1092"],
      [id, "1111"],
    ]);
    await call(page, "complete", "prize", 1, "resolve", "1111");
    await call(page, "invoke", "leave");
    assert.deepEqual(await calls(page, "leave"), [[id]]);
    await call(page, "invoke", "selectPrize", "1514");
    assert.equal((await calls(page, "prize")).length, 2);
    await call(page, "complete", "leave");
  },
);

mounted(
  "joining is blocked while leaving or saving prize selections",
  async (page) => {
    await mountActions(page);
    await call(page, "invoke", "leave");
    await call(page, "invoke", "join");
    assert.deepEqual(await calls(page, "join"), []);
    const id = await page.evaluate(() => window.eventHarness.prizeEventId);
    await call(page, "mount", { eventId: id });
    await call(page, "receive", id);
    await call(page, "invoke", "selectPrize", "1092");
    await call(page, "invoke", "join");
    assert.deepEqual(await calls(page, "join"), []);
  },
);

mounted(
  "joining remains blocked when another event fails to replace displayed content",
  async (page) => {
    for (const profileId of /** @type {const} */ (["p2", ""])) {
      await call(page, "mount", { profileId });
      await call(page, "receive", "event-a");
      assert.equal((await snapshot(page)).joinDisabled, false);
      await call(page, "open", "event-b");
      await call(page, "fail", "event-b");
      const state = await snapshot(page);
      assert.equal(
        required(required(state.session).eventRecord).eventId,
        "event-a",
      );
      assert.equal(required(state.session).isLoading, false);
      assert.equal(state.joinDisabled, true);
      await call(page, "invoke", "join");
      assert.deepEqual(await calls(page, "join"), []);
      assert.deepEqual((await snapshot(page)).popups, []);
    }
  },
);

mounted(
  "joining the displayed event stays enabled during freshness and profile refresh",
  async (page) => {
    await call(page, "mount", { fresh: false, deferredCanonicalIds: true });
    await call(page, "receive", "event-a");
    assert.equal((await snapshot(page)).resolvingProfiles, true);
    assert.equal((await snapshot(page)).joinDisabled, false);
    await call(page, "invoke", "join");
    assert.deepEqual(await calls(page, "join"), [["event-a"]]);
    assert.equal((await snapshot(page)).joinDisabled, true);
  },
);

mounted(
  "joining hides Leave for this opening regardless of response and snapshot order",
  async (page) => {
    const participants = await page.evaluate(() => ({
      p1: window.eventHarness.participant("p1"),
    }));
    for (const snapshotFirst of [false, true]) {
      await call(page, "mount", { mode: "view" });
      await call(page, "receive", "event-a", { participants });
      const join = page.getByRole("button", { name: "Join", exact: true });
      const leave = page.getByRole("button", { name: "Leave", exact: true });
      await join.click();
      await call(page, "fresh", "event-a", false);
      assert.equal(await join.isDisabled(), true);
      assert.equal(await leave.count(), 0);
      if (snapshotFirst) {
        await call(page, "receive", "event-a");
        await call(page, "fresh", "event-a", true);
        assert.equal(await join.count(), 0);
        assert.equal(await leave.count(), 0);
      }
      await call(page, "complete", "join");
      if (!snapshotFirst) {
        assert.equal(await join.isDisabled(), true);
        await call(page, "receive", "event-a");
        await call(page, "fresh", "event-a", true);
      }
      assert.equal(await join.count(), 0);
      assert.equal(await leave.count(), 0);
      assert.deepEqual(await calls(page, "join"), [["event-a"]]);
      await call(page, "receive", "event-a", { participants });
      await join.click();
      if (snapshotFirst) await call(page, "receive", "event-a");
      await call(page, "complete", "join", 1, "reject");
      if (!snapshotFirst) await call(page, "receive", "event-a");
      assert.equal(await join.count(), 0);
      assert.equal(await leave.count(), 0);
      await call(page, "close");
      await openEvent(page, "event-a");
      assert.equal(await leave.isEnabled(), true);
    }
  },
);

mounted(
  "switching events clears Leave suppression without reviving an old join",
  async (page) => {
    await call(page, "mount", { mode: "view" });
    const participants = await page.evaluate(() => ({
      p1: window.eventHarness.participant("p1"),
    }));
    await call(page, "receive", "event-a", { participants });
    await page.getByRole("button", { name: "Join", exact: true }).click();
    await openEvent(page, "event-b");
    const leave = page.getByRole("button", { name: "Leave", exact: true });
    assert.equal(await leave.isEnabled(), true);
    await call(page, "complete", "join");
    assert.equal(await leave.isEnabled(), true);
    await openEvent(page, "event-a");
    assert.equal(await leave.isEnabled(), true);
  },
);

mounted(
  "failed joins can retry while stale and still hide Leave after succeeding",
  async (page) => {
    await call(page, "mount", { mode: "view" });
    const participants = await page.evaluate(() => ({
      p1: window.eventHarness.participant("p1"),
    }));
    await call(page, "receive", "event-a", { participants });
    const join = page.getByRole("button", { name: "Join", exact: true });
    const leave = page.getByRole("button", { name: "Leave", exact: true });
    await join.click();
    await call(page, "fresh", "event-a", false);
    await call(page, "complete", "join", 0, "reject");
    assert.equal(await join.isEnabled(), true);
    await join.click();
    assert.deepEqual(await calls(page, "join"), [["event-a"], ["event-a"]]);
    await call(page, "complete", "join", 1);
    assert.equal(await join.isDisabled(), true);
    await call(page, "receive", "event-a");
    await call(page, "fresh", "event-a", true);
    assert.equal(await join.count(), 0);
    assert.equal(await leave.count(), 0);
  },
);

for (const order of ["before", "after"]) {
  mounted(
    `a lost Join response ${order} the new roster cannot turn a repeated click into Leave`,
    async (page) => {
      await call(page, "mount", { mode: "view" });
      const p1 = await call(page, "participant", "p1");
      await call(page, "receive", "event-a", { participants: { p1 } });
      const join = page.getByRole("button", { name: "Join", exact: true });
      const leave = page.getByRole("button", { name: "Leave", exact: true });
      const box = required(await join.boundingBox());
      const clickJoinPosition = () =>
        page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await clickJoinPosition();
      assert.deepEqual(await calls(page, "join"), [["event-a"]]);
      const p2 = {
        ...(await call(page, "participant", "p2")),
        joinedAtMs: 1_000_000,
      };
      const receiveMember = () =>
        call(page, "receive", "event-a", { participants: { p1, p2 } });
      if (order === "after") await receiveMember();
      await call(page, "complete", "join", 0, "reject", "Request timed out");
      if (order === "before") await receiveMember();
      await clickJoinPosition();
      assert.deepEqual(await calls(page, "leave"), []);
      assert.equal(await join.count(), 0);
      assert.equal(await leave.count(), 0);
      await call(page, "close");
      await openEvent(page, "event-a", { participants: { p1, p2 } });
      assert.equal(await leave.isEnabled(), true);
    },
  );

  mounted(
    `a merged member can leave when Join fails ${order} membership resolves`,
    async (page) => {
      await call(page, "mount", {
        mode: "view",
        profileId: "p2",
        loginUid: "another-login",
        deferredCanonicalIds: true,
      });
      const participants = await page.evaluate(() => ({
        p1: window.eventHarness.participant("p1"),
        "retired-profile": window.eventHarness.participant("retired-profile"),
      }));
      await call(page, "receive", "event-a", { participants });
      const join = page.getByRole("button", { name: "Join", exact: true });
      const leave = page.getByRole("button", { name: "Leave", exact: true });
      await join.click();
      assert.deepEqual(await calls(page, "join"), [["event-a"]]);
      const rejectJoin = () => call(page, "complete", "join", 0, "reject");
      const resolveMember = () =>
        call(page, "complete", "canonical", 0, "resolve", ["p1", "p2"]);
      if (order === "before") {
        await rejectJoin();
        assert.equal(await join.isEnabled(), true);
        await resolveMember();
      } else {
        await resolveMember();
        assert.equal(await leave.count(), 0);
        await rejectJoin();
      }
      assert.equal(await join.count(), 0);
      assert.equal(await leave.isVisible(), true);
      await call(page, "responses", [], [true]);
      await leave.click();
      assert.deepEqual((await snapshot(page)).confirmations, [
        "Leave this event?",
      ]);
      assert.deepEqual(await calls(page, "leave"), [["event-a"]]);
      await call(page, "complete", "leave");
    },
  );

  mounted(
    `a lost Join response ${order} a stale membership lookup cannot turn a repeated click into Leave`,
    async (page) => {
      await call(page, "mount", {
        mode: "view",
        fresh: false,
        loginUid: "another-login",
        deferredCanonicalIds: true,
      });
      const p1 = await call(page, "participant", "p1");
      const previous = await call(page, "participant", "retired-profile");
      await call(page, "receive", "event-a", {
        participants: { p1, "retired-profile": previous },
      });
      const join = page.getByRole("button", { name: "Join", exact: true });
      const leave = page.getByRole("button", { name: "Leave", exact: true });
      const box = required(await join.boundingBox());
      const clickJoinPosition = () =>
        page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await clickJoinPosition();
      const resolveMember = () =>
        call(page, "complete", "canonical", 0, "resolve", ["p1", "p2"]);
      if (order === "after") await resolveMember();
      await call(page, "complete", "join", 0, "reject", "Request timed out");
      if (order === "before") await resolveMember();
      await call(page, "responses", [], [false]);
      await clickJoinPosition();
      assert.deepEqual(await calls(page, "leave"), []);
      assert.deepEqual((await snapshot(page)).confirmations, [
        "Leave this event?",
      ]);
      assert.equal(await leave.isEnabled(), true);
      const p2 = {
        ...(await call(page, "participant", "p2")),
        joinedAtMs: 1_000_000,
      };
      await call(page, "receive", "event-a", { participants: { p1, p2 } });
      await call(page, "fresh", "event-a", true);
      assert.equal(await leave.count(), 0);
    },
  );
}

mounted(
  "a new join time for the same merged profile keeps Leave hidden after a lost response",
  async (page) => {
    await call(page, "mount", {
      mode: "view",
      loginUid: "another-login",
      deferredCanonicalIds: true,
    });
    const p1 = await call(page, "participant", "p1");
    const previous = await call(page, "participant", "retired-profile");
    await call(page, "receive", "event-a", {
      participants: { p1, "retired-profile": previous },
    });
    const join = page.getByRole("button", { name: "Join", exact: true });
    const leave = page.getByRole("button", { name: "Leave", exact: true });
    await join.click();
    await call(page, "complete", "join", 0, "reject", "Request timed out");
    const participants = {
      p1,
      "retired-profile": { ...previous, joinedAtMs: 1_000_000 },
    };
    await call(page, "receive", "event-a", { participants });
    await call(page, "complete", "canonical", 0, "resolve", ["p1", "p2"]);
    assert.equal(await join.count(), 0);
    assert.equal(await leave.count(), 0);
    await call(page, "close");
    await openEvent(page, "event-a", { participants });
    await call(page, "complete", "canonical", 1, "resolve", ["p1", "p2"]);
    assert.equal(await leave.isEnabled(), true);
  },
);

mounted(
  "a corrupt roster splits immediately and a new arrival reuses pending lookups",
  async (page) => {
    await call(page, "mount", {
      mode: "view",
      profileId: "p2",
      loginUid: "another-login",
      deferredCanonicalIds: true,
    });
    const participants = await page.evaluate(() => ({
      p1: window.eventHarness.participant("p1"),
      "retired-profile": window.eventHarness.participant("retired-profile"),
      unrelated: window.eventHarness.participant("unrelated"),
    }));
    await call(page, "receive", "event-a", { participants });
    const roster = ["p1", "retired-profile", "unrelated"];
    assert.deepEqual(await calls(page, "canonical"), [[roster]]);
    await call(
      page,
      "complete",
      "canonical",
      0,
      "reject",
      "profile-id-batch-unresolvable",
    );
    const split = [[roster], [["p1", "retired-profile"]], [["unrelated"]]];
    assert.deepEqual(await calls(page, "canonical"), split);
    const arrival = await call(page, "participant", "arrival");
    await call(page, "receive", "event-a", {
      participants: { ...participants, arrival },
    });
    assert.deepEqual(await calls(page, "canonical"), [...split, [["arrival"]]]);
    await call(page, "complete", "canonical", 3, "resolve", ["arrival"]);
    await call(page, "complete", "canonical", 1, "resolve", ["p1", "p2"]);
    const leave = page.getByRole("button", { name: "Leave", exact: true });
    const join = page.getByRole("button", { name: "Join", exact: true });
    assert.equal(await leave.isVisible(), true);
    assert.equal(await join.count(), 0);
    await call(page, "complete", "canonical", 2, "reject");
    await call(page, "advance", 1999);
    assert.equal((await calls(page, "canonical")).length, 4);
    await call(page, "advance", 1);
    const retries = (await calls(page, "canonical")).slice(4);
    assert.deepEqual(retries, [[["unrelated"]]]);
    assert.equal(await leave.isVisible(), true);
    assert.equal(await join.count(), 0);
    await leave.click();
    assert.deepEqual(await calls(page, "leave"), [["event-a"]]);
    const error = "profile-ownership-unavailable";
    await call(page, "complete", "leave", 0, "reject", error);
    assert.deepEqual((await snapshot(page)).alerts, [error]);
    assert.equal(await leave.isEnabled(), true);
    await call(page, "complete", "canonical", 4, "resolve", ["unrelated"]);
    await leave.click();
    assert.deepEqual(await calls(page, "leave"), [["event-a"], ["event-a"]]);
    await call(page, "complete", "leave", 1);
    await call(page, "receive", "event-a", {
      participants: {
        p1: participants.p1,
        unrelated: participants.unrelated,
        arrival,
      },
    });
    assert.equal(await leave.count(), 0);
    assert.equal(await join.isEnabled(), true);
  },
);

mounted(
  "a profile service outage retries the intact roster with exponential backoff",
  async (page) => {
    await call(page, "mount", {
      profileId: "spectator",
      loginUid: "spectator-login",
      deferredCanonicalIds: true,
    });
    const participants = await page.evaluate(() =>
      Object.fromEntries(
        Array.from({ length: 32 }, (_, i) => {
          const id = `player-${i}`;
          return [id, window.eventHarness.participant(id)];
        }),
      ),
    );
    await call(page, "receive", "event-a", { participants });
    const roster = ["p1", ...Object.keys(participants)].sort();
    const expected = [[roster]];
    for (const delay of [2000, 4000, 8000, 16000, 30000, 30000]) {
      await call(
        page,
        "complete",
        "canonical",
        expected.length - 1,
        "reject",
        "profile-service-unavailable",
      );
      await call(page, "advance", delay - 1);
      assert.deepEqual(await calls(page, "canonical"), expected);
      await call(page, "advance", 1);
      expected.push([roster]);
      assert.deepEqual(await calls(page, "canonical"), expected);
    }
    await call(
      page,
      "complete",
      "canonical",
      expected.length - 1,
      "resolve",
      roster,
    );
    assert.equal((await snapshot(page)).resolvingProfiles, false);
  },
);

mounted(
  "replacing the account or modal cancels canonical retries and discards late replies",
  async (page) => {
    for (const change of ["profile", "login", "event", "reopen"]) {
      await call(page, "mount", {
        profileId: "spectator",
        loginUid: "spectator-login",
        deferredCanonicalIds: true,
      });
      await call(page, "receive", "event-a", { participants: {} });
      await call(page, "receive", "event-a");
      await call(page, "complete", "canonical", 0, "reject");
      const hasRetry = async () =>
        (await snapshot(page)).timers.some((timer) => timer.delay === 2000);
      assert.equal(await hasRetry(), true, change);
      if (change === "event") await openEvent(page, "event-b");
      else if (change === "reopen") await call(page, "reopen");
      else {
        await call(
          page,
          "auth",
          change === "profile" ? "other-profile" : "spectator",
          change === "login" ? "other-login" : "spectator-login",
        );
        await call(page, "receive", "event-a");
      }
      assert.equal(await hasRetry(), false, change);
      const expected = [[["p1"]], [["p2"]], [["p1", "p2"]]];
      assert.deepEqual(await calls(page, "canonical"), expected, change);
      await call(page, "complete", "canonical", 1, "resolve", ["spectator"]);
      const pending = await snapshot(page);
      assert.deepEqual(pending.profileIds, {}, change);
      assert.equal(pending.resolvingProfiles, true, change);
      await call(page, "complete", "canonical", 2, "resolve", ["p1", "p2"]);
      await call(page, "advance", 2000);
      assert.deepEqual(await calls(page, "canonical"), expected, change);
      const current = await snapshot(page);
      assert.equal(current.resolvingProfiles, false, change);
      assert.deepEqual(current.profileIds, { p1: "p1", p2: "p2" }, change);
    }
  },
);

mounted(
  "closing or unmounting the modal cancels pending canonical retries",
  async (page) => {
    for (const action of /** @type {const} */ (["close", "unmount"])) {
      await call(page, "mount", { deferredCanonicalIds: true });
      await call(page, "receive", "event-a");
      await call(page, "complete", "canonical", 0, "reject");
      assert.ok(
        (await snapshot(page)).timers.some((timer) => timer.delay === 2000),
      );
      await call(page, action);
      assert.deepEqual((await snapshot(page)).timers, [], action);
      await call(page, "advance", 2000);
      assert.deepEqual(await calls(page, "canonical"), [[["p1"]]], action);
    }
  },
);

mounted(
  "successful joins wait for fresh canonical membership and allow a resolved nonmember to retry",
  async (page) => {
    for (const canonicalId of /** @type {const} */ ([
      "p2",
      "retired-profile",
    ])) {
      await call(page, "mount", {
        fresh: false,
        deferredCanonicalIds: true,
        loginUid: "another-login",
      });
      const participants = await page.evaluate(() => ({
        p1: window.eventHarness.participant("p1"),
        "retired-profile": window.eventHarness.participant("retired-profile"),
      }));
      await call(page, "receive", "event-a", { participants });
      await call(page, "capture", "join");
      await call(page, "invoke", "join");
      await call(page, "complete", "join");
      assert.equal((await snapshot(page)).isJoining, true);
      await call(page, "invokeSaved", "join");
      await call(page, "invoke", "join");
      assert.deepEqual(await calls(page, "join"), [["event-a"]]);
      await call(page, "fresh", "event-a", true);
      assert.equal((await snapshot(page)).isJoining, true);
      assert.deepEqual(await calls(page, "canonical"), [
        [["p1", "retired-profile"]],
      ]);
      assert.equal((await snapshot(page)).resolvingProfiles, true);
      await call(page, "complete", "canonical", 0, "resolve", [
        "p1",
        canonicalId,
      ]);
      assert.equal((await snapshot(page)).resolvingProfiles, false);
      assert.equal((await snapshot(page)).isJoining, false);
      if (canonicalId !== "p2") {
        await call(page, "invoke", "join");
        assert.deepEqual(await calls(page, "join"), [["event-a"], ["event-a"]]);
      }
    }
  },
);

mounted(
  "join callbacks from a previous or closed modal cannot submit",
  async (page) => {
    for (const next of /** @type {const} */ (["open", "close"])) {
      await call(page, "mount");
      await call(page, "receive", "event-a");
      await call(page, "capture", "join");
      if (next === "open") await call(page, "open", "event-b");
      else await call(page, "close");
      await call(page, "invokeSaved", "join");
      assert.deepEqual(await calls(page, "join"), []);
    }
  },
);

mounted(
  "joining after sign-in waits for matching event content",
  async (page) => {
    await call(page, "mount", { profileId: "" });
    await call(page, "receive", "event-a");
    await call(page, "invoke", "join");
    assert.deepEqual((await snapshot(page)).popups, ["signin"]);
    assert.equal((await snapshot(page)).suppressLeave, false);
    await openEvent(page, "event-b");
    await call(page, "open", "event-a");
    await call(page, "fail", "event-a");
    await call(page, "auth", "p2");
    assert.equal(
      required(required((await snapshot(page)).session).eventRecord).eventId,
      "event-b",
    );
    assert.equal((await snapshot(page)).intervals, 0);
    assert.deepEqual(await calls(page, "join"), []);
    await call(page, "receive", "event-a");
    assert.equal((await snapshot(page)).intervals, 1);
    await call(page, "advance", 350);
    assert.deepEqual(await calls(page, "join"), [["event-a"]]);
    assert.equal((await snapshot(page)).suppressLeave, true);
  },
);

mounted(
  "a pending sign-in join cannot submit after the modal changes",
  async (page) => {
    await call(page, "mount", { profileId: "" });
    await call(page, "receive", "event-a");
    await call(page, "invoke", "join");
    assert.equal((await snapshot(page)).intervals, 1);
    await call(page, "open", "event-b");
    await call(page, "auth", "p2");
    await call(page, "advance", 350);
    assert.deepEqual(await calls(page, "join"), []);
  },
);

mounted(
  "pending joins survive background refreshes and prevent repeat submissions",
  async (page) => {
    for (const profileId of /** @type {const} */ (["p2", ""]))
      for (const refresh of /** @type {const} */ (["receive", "fail"]))
        for (const outcome of /** @type {const} */ (["resolve", "reject"])) {
          await call(page, "mount", { profileId });
          await call(page, "receive", "event-a");
          await call(page, "capture", "join");
          await call(page, "invoke", "join");
          if (!profileId) {
            await call(page, "auth", "p2");
            await call(page, "advance", 350);
          }
          assert.equal((await snapshot(page)).joinDisabled, true);
          await call(page, refresh, "event-a");
          assert.equal(
            required((await snapshot(page)).session).isLoading,
            false,
          );
          assert.equal((await snapshot(page)).joinDisabled, true);
          await call(page, "invokeSaved", "join");
          await call(page, "invoke", "join");
          assert.deepEqual(await calls(page, "join"), [["event-a"]]);
          await call(page, "complete", "join", 0, outcome);
          assert.equal((await snapshot(page)).joinDisabled, false);
          await call(page, "invoke", "join");
          assert.deepEqual(await calls(page, "join"), [
            ["event-a"],
            ["event-a"],
          ]);
        }
  },
);

mounted(
  "late join completions cannot release a newer modal's pending join",
  async (page) => {
    for (const outcome of /** @type {const} */ (["resolve", "reject"])) {
      await call(page, "mount");
      await call(page, "receive", "event-a");
      await call(page, "invoke", "join");
      await openEvent(page, "event-b");
      assert.equal((await snapshot(page)).joinDisabled, false);
      await call(page, "invoke", "join");
      await call(page, "complete", "join", 0, outcome);
      assert.equal((await snapshot(page)).joinDisabled, true);
      assert.equal((await snapshot(page)).suppressLeave, true);
      await call(page, "invoke", "join");
      assert.deepEqual(await calls(page, "join"), [["event-a"], ["event-b"]]);
      await call(page, "complete", "join", 1);
      assert.equal((await snapshot(page)).joinDisabled, false);
    }
  },
);

mounted("prize actions require a fresh idle event", async (page) => {
  for (const overrides of [{ isLoading: true }, { isEventFresh: false }]) {
    await mountActions(page, overrides);
    await call(page, "invoke", "selectPrize", "1092");
    assert.deepEqual(await calls(page, "prize"), []);
  }
  await mountActions(page);
  await call(page, "invoke", "join");
  await call(page, "invoke", "selectPrize", "1092");
  assert.deepEqual(await calls(page, "prize"), []);
});

mounted(
  "leaving checks the resolved canonical participant map",
  async (page) => {
    await mountActions(
      page,
      { eventProfileIds: { "retired-profile": "p2" } },
      { loginUid: "another-login" },
    );
    await page.evaluate(async () => {
      const h = window.eventHarness;
      await h.override({
        eventRecord: {
          schemaVersion: 3,
          eventId: "event-a",
          status: "scheduled",
          startAtMs: 1_100_000,
          createdByProfileId: "p1",
          createdByLoginUid: "p1-login",
          participants: { "retired-profile": h.participant("retired-profile") },
          rounds: {},
        },
      });
    });
    await call(page, "invoke", "leave");
    assert.deepEqual(await calls(page, "leave"), [["event-a"]]);
    await call(page, "complete", "leave");
  },
);

mounted(
  "leave failures report errors and release the pending action",
  async (page) => {
    await mountActions(page);
    await call(page, "invoke", "leave");
    await call(
      page,
      "complete",
      "leave",
      0,
      "reject",
      "Event has already started.",
    );
    assert.deepEqual((await snapshot(page)).alerts, [
      "Event has already started.",
    ]);
    assert.equal((await snapshot(page)).isLeaving, false);
    await call(page, "invoke", "leave");
    assert.equal((await calls(page, "leave")).length, 2);
  },
);

mounted(
  "late leave responses cannot update another modal or a newer request",
  async (page) => {
    for (const outcome of /** @type {const} */ (["resolve", "reject"])) {
      await mountActions(page);
      await call(page, "invoke", "leave");
      await call(page, "open", "event-b");
      await call(page, "complete", "leave", 0, outcome);
      assert.deepEqual((await snapshot(page)).alerts, []);
      assert.equal((await snapshot(page)).isLeaving, true);
    }
    await call(page, "mount");
    await call(page, "receive", "event-a");
    await call(page, "invoke", "leave");
    await openEvent(page, "event-b");
    await call(page, "invoke", "leave");
    await call(page, "complete", "leave", 0, "reject", "Old request failed.");
    assert.deepEqual((await snapshot(page)).alerts, []);
    assert.equal((await snapshot(page)).isLeaving, true);
    await call(page, "invoke", "leave");
    assert.deepEqual(await calls(page, "leave"), [["event-a"], ["event-b"]]);
  },
);

mounted(
  "leave errors are suppressed after an authentication change",
  async (page) => {
    for (const sameLogin of [false, true]) {
      await mountActions(page);
      await call(page, "invoke", "leave");
      if (!sameLogin) await call(page, "auth", "p3");
      await call(
        page,
        "complete",
        "leave",
        0,
        "reject",
        sameLogin ? "authentication-changed" : "Old request failed.",
      );
      assert.deepEqual((await snapshot(page)).alerts, []);
    }
  },
);

mounted(
  "event Share and Copy use the same current game and overlay URL",
  async (page) => {
    await mountActions(page);
    await call(page, "setRoute", "/exact-match?event=event-a");
    await call(page, "configureShare", "success");
    await call(page, "invoke", "copy");
    await call(page, "invoke", "share");
    const state = await snapshot(page);
    assert.deepEqual(state.copies, [
      `${session.origin}/exact-match?event=event-a`,
    ]);
    assert.deepEqual(state.shared, [
      { url: state.copies[0], title: "Play Mons" },
    ]);
    assert.equal(state.copyState, "copied");
    await call(page, "advance", 1200);
    assert.equal((await snapshot(page)).copyState, "idle");
  },
);
for (const behavior of /** @type {const} */ ([
  "unavailable",
  "unsupported",
  "rejected",
]))
  mounted(
    `event Share falls back to the same view URL when ${behavior}`,
    async (page) => {
      await mountActions(page);
      await call(page, "setRoute", "/exact-match?event=event-a");
      await call(page, "configureShare", behavior);
      await call(page, "invoke", "share");
      assert.deepEqual((await snapshot(page)).copies, [
        `${session.origin}/exact-match?event=event-a`,
      ]);
    },
  );
mounted(
  "a delayed Share rejection copies its original view after navigation",
  async (page) => {
    await mountActions(page);
    await call(page, "setRoute", "/exact-match?event=event-a");
    await call(page, "configureShare", "delayed");
    await call(page, "invoke", "share");
    await call(page, "setRoute", "/another-match?event=event-b");
    await call(page, "rejectShare");
    assert.deepEqual((await snapshot(page)).copies, [
      `${session.origin}/exact-match?event=event-a`,
    ]);
  },
);
mounted("canceling native Share does not copy an event URL", async (page) => {
  await mountActions(page);
  await call(page, "configureShare", "aborted");
  await call(page, "invoke", "share");
  assert.deepEqual((await snapshot(page)).copies, []);
});
mounted(
  "opening the match already underneath uses the latest route and only dismisses",
  async (page) => {
    await mountActions(page);
    await call(page, "capture", "openMatch");
    await call(page, "setRoute", "/selected-match?event=event-a");
    await call(page, "invokeSaved", "openMatch", "selected-match");
    const state = await snapshot(page);
    assert.deepEqual(state.connections, []);
    assert.equal(state.modalState.isOpen, false);
    assert.equal(state.modalState.lastCloseReason, "launch_game");
  },
);
mounted(
  "opening a different match prepares one navigation without an intermediate close",
  async (page) => {
    await mountActions(page);
    await call(page, "setRoute", "/selected-match?event=event-a");
    await call(page, "invoke", "openMatch", "different-match");
    assert.deepEqual((await snapshot(page)).connections, ["different-match"]);
    assert.equal((await snapshot(page)).modalState.isOpen, true);
    await call(page, "setRoute", "/different-match");
    await call(page, "syncRoute");
    assert.equal(
      (await snapshot(page)).modalState.lastCloseReason,
      "launch_game",
    );
  },
);

mounted(
  "mounted lifecycle balances subscriptions, marks first content and cleans up on close and unmount",
  async (page) => {
    await call(page, "mount", { strict: true, fresh: false });
    let state = await snapshot(page);
    assert.deepEqual(state.activeEvents, ["event-a"]);
    assert.deepEqual(state.activeFreshness, ["event-a"]);
    await call(page, "receive", "event-a");
    assert.ok(
      (await snapshot(page)).performanceMarks.includes("event:first-content"),
    );
    await call(page, "fresh", "event-a", true);
    assert.ok(
      (await snapshot(page)).performanceMarks.includes(
        "event:first-fresh-content",
      ),
    );
    await openEvent(page, "event-b");
    assert.deepEqual((await snapshot(page)).activeEvents, ["event-b"]);
    await call(page, "close");
    state = await snapshot(page);
    assert.deepEqual(state.activeEvents, []);
    assert.deepEqual(state.activeFreshness, []);
    assert.equal(required(state.session).eventRecord, null);
    assert.equal(required(state.session).isEventFresh, false);
    await call(page, "open", "event-c");
    await call(page, "unmount");
    state = await snapshot(page);
    assert.deepEqual(state.activeEvents, []);
    assert.deepEqual(state.timers, []);
  },
);

mounted(
  "sign-in polling expires and the event clock refreshes at boundaries and focus",
  async (page) => {
    await call(page, "mount", { profileId: "" });
    await call(page, "receive", "event-a", { startAtMs: 1_061_000 });
    assert.ok(
      (await snapshot(page)).timers.some((timer) => timer.delay === 1050),
    );
    await call(page, "invoke", "join");
    await call(page, "advance", 60_200);
    assert.equal((await snapshot(page)).intervals, 0);
    await call(page, "auth", "p2");
    await call(page, "advance", 350);
    assert.deepEqual(await calls(page, "join"), []);
    await call(page, "setNow", 1_070_000);
    await call(page, "focus");
    assert.equal(required((await snapshot(page)).session).nowMs, 1_070_000);
  },
);

mounted(
  "event recovery retains freshness, creator, delay and attempt limits",
  async (page) => {
    await call(page, "mount", {
      profileId: "p1",
      loginUid: "p1-login",
      fresh: false,
    });
    await call(page, "receive", "event-a", { startAtMs: 999_000 });
    await call(page, "advance", 1000);
    assert.deepEqual(await calls(page, "sync"), []);
    await call(page, "fresh", "event-a", true);
    await call(page, "advance", 999);
    assert.deepEqual(await calls(page, "sync"), []);
    await call(page, "advance", 1);
    assert.deepEqual(await calls(page, "sync"), [["event-a"]]);
    await call(page, "complete", "sync");
    await call(page, "advance", 3000);
    assert.equal((await calls(page, "sync")).length, 1);
    await call(page, "advance", 6000);
    assert.equal((await calls(page, "sync")).length, 2);
    await call(page, "complete", "sync", 1);
    await call(page, "advance", 10000);
    assert.equal((await calls(page, "sync")).length, 2);
    await call(page, "mount");
    await call(page, "receive", "event-a", { startAtMs: 999_000 });
    await call(page, "advance", 1000);
    assert.deepEqual(await calls(page, "sync"), []);
  },
);

mounted(
  "participant cards use stashed profiles, modal cache, TTL and login fallback",
  async (page) => {
    await call(page, "mount");
    const participant = await call(page, "participant", "p3");
    await call(page, "stash", "p3-login", { id: "p3", username: "cached" });
    await call(page, "invoke", "participant", participant);
    assert.deepEqual(await calls(page, "profile"), []);
    assert.equal(
      profileId(required((await snapshot(page)).cards[0]).profile),
      "p3",
    );
    await call(page, "stash", "p3-login", null);
    await call(page, "invoke", "participant", participant);
    assert.deepEqual(await calls(page, "profile"), []);
    await call(page, "advance", 30_001);
    await call(page, "invoke", "participant", participant);
    assert.deepEqual(await calls(page, "profile"), [["p3"]]);
    await call(page, "complete", "profile", 0, "reject", "temporary");
    assert.deepEqual(await calls(page, "login"), [["p3-login"]]);
    await call(page, "complete", "login", 0, "resolve", { id: "p3" });
    assert.equal((await snapshot(page)).cards.length, 3);
    await openEvent(page, "event-b");
    await call(page, "invoke", "participant", participant);
    assert.equal((await calls(page, "profile")).length, 2);
  },
);

mounted(
  "participant lookups retain same-group clicks and suppress superseded, closed and unmounted results",
  async (page) => {
    await call(page, "mount");
    const p3 = await call(page, "participant", "p3");
    const p4 = await call(page, "participant", "p4");
    await call(page, "invoke", "participant", p3);
    await call(page, "invoke", "participant", {
      ...p3,
      displayName: "Latest name",
    });
    await call(page, "complete", "profile", 1, "resolve", { id: "p3" });
    await call(page, "complete", "profile", 0, "resolve", { id: "p3" });
    assert.deepEqual((await snapshot(page)).cards, [
      { profile: { id: "p3" }, name: "Latest name" },
    ]);
    await call(page, "mount");
    await call(page, "invoke", "participant", p3);
    await call(page, "invoke", "participant", p4);
    await call(page, "complete", "profile", 0, "resolve", { id: "p3" });
    assert.deepEqual((await snapshot(page)).cards, []);
    await call(page, "complete", "profile", 1, "resolve", { id: "p4" });
    assert.equal(
      profileId(required((await snapshot(page)).cards[0]).profile),
      "p4",
    );
    for (const close of /** @type {const} */ (["close", "unmount"])) {
      await call(page, "mount");
      await call(page, "invoke", "participant", p3);
      await call(page, close);
      await call(page, "complete", "profile", 0, "resolve", { id: "p3" });
      assert.deepEqual((await snapshot(page)).cards, []);
    }
  },
);

mounted(
  "admin actions preserve prompts, duplicate suppression and reported errors",
  async (page) => {
    await mountActions(page, {}, { profileId: "p1", loginUid: "p1-login" });
    await call(page, "responses", ["7", "10"], [true]);
    await call(page, "invoke", "postpone");
    assert.deepEqual((await snapshot(page)).alerts, [
      "Please enter 5, 10, or 15.",
    ]);
    await call(page, "invoke", "postpone");
    await call(page, "invoke", "postpone");
    assert.deepEqual(await calls(page, "postpone"), [["event-a", 10]]);
    assert.equal((await snapshot(page)).isPostponing, true);
    await call(page, "complete", "postpone", 0, "reject", "Postpone failed");
    assert.equal((await snapshot(page)).isPostponing, false);
    assert.equal((await snapshot(page)).alerts.at(-1), "Postpone failed");
    await call(page, "responses", ["1"], [true]);
    await call(page, "invoke", "removeParticipant");
    assert.deepEqual(await calls(page, "remove"), [["event-a", "p2"]]);
    await call(page, "complete", "remove");
    assert.equal((await snapshot(page)).isRemovingParticipant, false);
  },
);

mounted(
  "disqualification keeps match selection, confirmation and pending behavior",
  async (page) => {
    await mountActions(page);
    await page.evaluate(async () => {
      await window.eventHarness.override({
        eventRecord: {
          eventId: "event-a",
          status: "active",
          participants: {},
          rounds: {
            0: {
              roundIndex: 0,
              matches: {
                "0_0": {
                  matchKey: "0_0",
                  status: "pending",
                  inviteId: "selected-match",
                  winnerDisqualified: false,
                  hostDisplayName: "Host",
                  guestDisplayName: "Guest",
                },
              },
            },
          },
        },
      });
    });
    await call(page, "responses", ["1"], [true]);
    await call(page, "invoke", "disqualify");
    await call(page, "invoke", "disqualify");
    assert.deepEqual(await calls(page, "disqualify"), [["event-a", "0_0"]]);
    assert.deepEqual((await snapshot(page)).confirmations, [
      "disqualify Host and Guest?",
    ]);
    assert.equal((await snapshot(page)).isDisqualifying, true);
    await call(
      page,
      "complete",
      "disqualify",
      0,
      "reject",
      "Disqualification failed",
    );
    assert.equal((await snapshot(page)).isDisqualifying, false);
    assert.deepEqual((await snapshot(page)).alerts, [
      "Disqualification failed",
    ]);
  },
);
