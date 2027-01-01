import { createComponentFixture } from "./support/componentFixture.ts";
import assert from "node:assert/strict";
import test from "node:test";

const openNavigation = createComponentFixture({
  route: "/__navigation",
  harness: "navigationGamesHarness.tsx",
  ready: () => !!window.navigationHarness,
  replacements: {
    "navigationGamesEnvironment.ts": [
      "content/problems",
      "hooks/useGameAssets",
    ],
  },
});
/** @param {(page: import("playwright").Page) => Promise<void>} run */
const fixture = (run) =>
  openNavigation(run, { context: { viewport: { width: 1200, height: 900 } } });

test(
  "navigation hook survives StrictMode replay and isolates profile rows, guards, and avatar consumers",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      const result = await page.evaluate(() => {
        const h = window.navigationHarness;
        h.seed("a", [h.event("a"), h.game("a-game")]);
        h.seed("b", [h.event("b"), h.game("b-game")]);
        h.render("a", true);
        const initial = h.snapshot();
        const activeAfterMount = h.subscriptions.filter(
          (subscription) => subscription.active,
        ).length;
        const mountStarts = h.subscriptions.length;
        const guard = h.guard();
        const oldSubscription = h.subscriptions.find(
          (subscription) => subscription.active,
        );
        h.render("b", true);
        const profileB = h.snapshot();
        const guardAfterSwitch = guard();
        h.deliverItems(h.required(oldSubscription), [h.game("stale-a")]);
        const afterStale = h.snapshot();
        h.render("a", true);
        const guardAfterRoundTrip = guard();
        const closingGuard = h.guard();
        h.render("a", false);
        const closed = h.snapshot();
        const guardAfterClose = closingGuard();
        const activeClosed = h.subscriptions.filter(
          (subscription) => subscription.active,
        ).length;
        h.render("a", true);
        const reopened = h.snapshot();
        const leakingCommits = h.commits.filter(
          (commit) => commit.profileId === "b" && commit.top.includes("a-game"),
        );
        h.render("", false);
        h.setOptimistic({
          ...h.game("anonymous-pending"),
          status: "pending",
          kind: "auto",
          isOptimistic: true,
        });
        const anonymous = h.snapshot();
        const unmountGuard = h.guard();
        h.dispose();
        return {
          initial,
          activeAfterMount,
          mountStarts,
          profileB,
          afterStale,
          guardAfterSwitch,
          guardAfterRoundTrip,
          closed,
          guardAfterClose,
          activeClosed,
          reopened,
          leakingCommits,
          anonymous,
          guardAfterUnmount: unmountGuard(),
        };
      });
      assert.equal(result.activeAfterMount, 1);
      assert.equal(result.mountStarts, 2);
      assert.deepEqual(result.initial.avatars, ["a"]);
      assert.deepEqual(result.profileB.avatars, ["b"]);
      assert.equal(result.guardAfterSwitch, false);
      assert.equal(result.guardAfterRoundTrip, false);
      assert.equal(result.guardAfterClose, true);
      assert.equal(result.activeClosed, 0);
      assert.equal(result.closed.loading, false);
      assert.equal(result.reopened.loading, true);
      assert.equal(result.guardAfterUnmount, false);
      assert.deepEqual(result.leakingCommits, []);
      assert.deepEqual(result.anonymous.top, ["anonymous-pending"]);
      assert.equal(result.afterStale.top.includes("stale-a"), false);
    });
  },
);

test(
  "navigation picker can load the next page after scrolling during a warm cache refresh",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      await page.evaluate(() => {
        const h = window.navigationHarness;
        const top = Array.from({ length: 35 }, (_, index) =>
          h.game(`top_${index}`, index),
        );
        const paged = Array.from({ length: 10 }, (_, index) =>
          h.game(`page_${index}`, 100 + index),
        );
        h.seed("a", top, paged);
        h.render("a", true, true);
        h.update(top, { items: top, hasMore: true, nextCursor: h.cursor(1) });
      });
      const scrollToBottom = () =>
        page.evaluate(() => {
          const scrollable = Array.from(document.querySelectorAll("div")).find(
            (element) => getComputedStyle(element).overflowY === "auto",
          );
          if (!scrollable) throw new Error("navigation-scrollable-missing");
          scrollable.scrollTop = scrollable.scrollHeight;
          scrollable.dispatchEvent(new Event("scroll", { bubbles: true }));
          return {
            pageRequests: window.navigationHarness.pages.length,
            isScrollable: scrollable.scrollHeight > scrollable.clientHeight,
          };
        });
      assert.deepEqual(await scrollToBottom(), {
        pageRequests: 1,
        isScrollable: true,
      });
      await page.evaluate(async () => {
        const h = window.navigationHarness;
        await h.resolvePage(0, {
          items: Array.from({ length: 10 }, (_, index) =>
            h.game(`page_${index}`, 200 + index),
          ),
          hasMore: true,
          nextCursor: h.cursor(2),
        });
      });
      await scrollToBottom();
      await page.waitForFunction(
        () => window.navigationHarness.pages.length === 2,
      );
      const nextPage = await page.evaluate(() => ({
        request: window.navigationHarness.required(
          window.navigationHarness.pages[1],
        ).cursor,
        expected: window.navigationHarness.cursor(2),
        snapshot: window.navigationHarness.snapshot(),
      }));
      assert.deepEqual(nextPage.request, nextPage.expected);
      assert.equal(nextPage.snapshot.loadingMore, true);
    });
  },
);

/** @param {import("playwright").Page} page */
const settleScroll = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );

/** @param {import("playwright").Page} page @param {number | "bottom"} [top] */
const dispatchScroll = (page, top = "bottom") =>
  page.evaluate((position) => {
    const h = window.navigationHarness;
    const list = h.required(h.scrollable());
    list.scrollTop = position === "bottom" ? list.scrollHeight : position;
    list.dispatchEvent(new Event("scroll", { bubbles: true }));
    return h.interactions.loads;
  }, top);

test(
  "navigation rows preserve grouping, selection, and action payloads",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      const initial = await page.evaluate(() => {
        const h = window.navigationHarness;
        h.setProblems(
          [
            { id: "learn-a", icon: "mana", label: "Learn A" },
            { id: "learn-b", icon: "mana", label: "Learn B" },
          ],
          ["learn-a"],
        );
        h.renderPicker({
          showsHomeNavigation: true,
          selectedNavigationItemId: "active",
          selectedProblemId: "learn-a",
          topGames: [
            {
              ...h.game("active"),
              status: /** @type {const} */ ("active"),
              opponentName: "Top active",
            },
            h.game("waiting-top"),
            { ...h.event("a"), status: "waiting" },
            { ...h.game("pending"), status: "pending" },
            { ...h.event("a"), id: "event-dismissed", status: "dismissed" },
          ],
          pagedGames: [
            h.game("waiting-page"),
            {
              ...h.game("ended"),
              status: "ended",
              opponentName: "Paged ended",
            },
          ],
        });
        const list = h.required(h.scrollable());
        const rows = [
          ...list.querySelectorAll(
            'button:not([aria-label="Remove waiting game"])',
          ),
        ].map((row) => {
          if (!(row instanceof HTMLButtonElement))
            throw new Error("navigation-button-missing");
          return row;
        });
        return {
          labels: rows.map((row) => row.textContent),
          selected: rows
            .filter((row) => row.dataset.navigationSelected === "true")
            .map((row) => row.textContent),
          primary: rows
            .filter((row) => row.dataset.navigationSelectedPrimary === "true")
            .map((row) => row.textContent),
          completionIconsDiffer:
            h.required(h.required(rows[5]).querySelector("svg")).innerHTML !==
            h.required(h.required(rows[6]).querySelector("svg")).innerHTML,
        };
      });
      assert.deepEqual(initial.labels, [
        "Waiting for opponent",
        "Waiting for opponent",
        "Top active",
        "SOON",
        "AutomatchingNOW",
        "Learn A",
        "Learn B",
        "Paged endedlong ago",
      ]);
      assert.deepEqual(initial.selected, ["Top active", "Learn A"]);
      assert.deepEqual(initial.primary, ["Top active"]);
      assert.equal(initial.completionIconsDiffer, true);

      await page
        .getByRole("button", { name: "Top active", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Automatching NOW", exact: true })
        .click();
      await page.getByRole("button", { name: "SOON", exact: true }).click();
      await page.getByRole("button", { name: "Learn B", exact: true }).click();
      await page
        .getByRole("button", { name: "Home Board →", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Remove waiting game", exact: true })
        .first()
        .click();
      const actions = await page.evaluate(
        () => window.navigationHarness.interactions,
      );
      assert.deepEqual(actions.selections, [
        { id: "active", options: { status: "active" } },
        { id: "pending", options: { status: "pending" } },
        { id: "event_e", options: undefined },
      ]);
      assert.deepEqual(actions.removals, ["waiting-top"]);
      assert.deepEqual(actions.problems, ["learn-b"]);
      assert.equal(actions.home, 1);

      const selectedEvent = await page.evaluate(() => {
        const h = window.navigationHarness;
        h.updatePicker({
          selectedNavigationItemId: "event_e",
          removingGameInviteIds: new Set(["waiting-top"]),
        });
        const active = h.required(
          h
            .required(h.scrollable())
            .querySelector('[data-navigation-active="true"]'),
        );
        if (!(active instanceof HTMLElement))
          throw new Error("navigation-active-missing");
        return {
          text: active.textContent,
          selected: active.dataset.navigationSelected ?? null,
          background: getComputedStyle(active).backgroundColor,
        };
      });
      assert.deepEqual(selectedEvent, {
        text: "SOON",
        selected: null,
        background: "rgba(0, 0, 0, 0)",
      });
      assert.equal(
        await page
          .getByRole("button", { name: "Remove waiting game", exact: true })
          .first()
          .isDisabled(),
        true,
      );
    });
  },
);

test(
  "navigation event rows retain avatar limits, overflow, and the waiting slot",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      const previews = await page.evaluate(() => {
        const h = window.navigationHarness;
        /** @param {string} id @param {number} count @param {unknown[]} ids @param {ReturnType<typeof h.event>["status"]} [status] @returns {ReturnType<typeof h.event>} */
        const makeEvent = (id, count, ids, status = "waiting") => ({
          ...h.event("a"),
          id,
          participantCount: count,
          status,
          participantPreview: ids.map((emojiId) => ({
            profileId: null,
            displayName: null,
            aura: null,
            emojiId: /** @type {number|null} */ (emojiId),
          })),
        });
        h.renderPicker({
          topGames: [
            makeEvent("one", 1, [1]),
            makeEvent("six", 6, [1, 2, 3, 4, 5, 6]),
            makeEvent("seven", 7, [1, 2, 3, 4, 5, 6, 7]),
            makeEvent("invalid", 7, [null, -2, "bad", 3.9, "4", 5, 6, 7, 8]),
          ],
        });
        return [...h.required(h.scrollable()).querySelectorAll("button")].map(
          (row) => ({
            images: row.querySelectorAll("img").length,
            hasWaitingSlot: !!row.querySelector('svg[stroke="currentColor"]'),
            text: row.textContent,
          }),
        );
      });
      assert.deepEqual(previews, [
        { images: 1, hasWaitingSlot: true, text: "SOON" },
        { images: 6, hasWaitingSlot: false, text: "SOON" },
        { images: 5, hasWaitingSlot: false, text: "+2SOON" },
        { images: 5, hasWaitingSlot: false, text: "+2SOON" },
      ]);
    });
  },
);

test(
  "navigation initial scrolling prioritizes selection and ignores later changes",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      const initial = await page.evaluate(() => {
        const h = window.navigationHarness;
        const games = Array.from({ length: 45 }, (_, index) => ({
          ...h.game(`game-${index}`),
          status: /** @type {const} */ ("active"),
          opponentName: `Game ${index}`,
        }));
        h.setProblems([{ id: "learn", icon: "mana", label: "Learn" }]);
        h.renderPicker({
          topGames: games,
          selectedNavigationItemId: "game-40",
          selectedProblemId: "learn",
          hasMoreGames: true,
        });
        const list = h.required(h.scrollable());
        const row = h.required(
          list.querySelector('[data-navigation-selected-primary="true"]'),
        );
        return {
          scroll: list.scrollTop,
          rowBottom: row.getBoundingClientRect().bottom,
          bottom: list.getBoundingClientRect().bottom,
          rowText: row.textContent,
        };
      });
      assert.ok(initial.scroll > 0);
      assert.equal(initial.rowText, "Game 40");
      assert.ok(initial.rowBottom <= initial.bottom - 7);
      await settleScroll(page);
      assert.equal(
        await page.evaluate(() => window.navigationHarness.interactions.loads),
        0,
      );
      const later = await page.evaluate(() => {
        const h = window.navigationHarness;
        const previous = h.required(h.scrollable()).scrollTop;
        h.updatePicker({ selectedNavigationItemId: "game-0" });
        return { previous, next: h.required(h.scrollable()).scrollTop };
      });
      assert.equal(later.next, later.previous);

      const reopened = await page.evaluate(() => {
        const h = window.navigationHarness;
        h.closePicker();
        h.updatePicker({ selectedNavigationItemId: "game-0" });
        return h.required(h.scrollable()).scrollTop;
      });
      assert.equal(reopened, 0);
      await settleScroll(page);
      assert.equal(
        await page.evaluate(() => window.navigationHarness.interactions.loads),
        0,
      );
    });
  },
);

test(
  "navigation initial scrolling uses active events and does not chase async rows",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      const result = await page.evaluate(() => {
        const h = window.navigationHarness;
        const games = Array.from({ length: 40 }, (_, index) => ({
          ...h.game(`game-${index}`),
          status: /** @type {const} */ ("active"),
          opponentName: `Game ${index}`,
        }));
        const activeEvent = { ...h.event("a"), id: "selected-event" };
        h.renderPicker({
          topGames: [...games, activeEvent],
          selectedNavigationItemId: "selected-event",
        });
        const eventScroll = h.required(h.scrollable()).scrollTop;
        h.closePicker();
        h.renderPicker({ selectedNavigationItemId: "game-39" });
        h.updatePicker({ topGames: games });
        return {
          eventScroll,
          asyncScroll: h.required(h.scrollable()).scrollTop,
        };
      });
      assert.ok(result.eventScroll > 0);
      assert.equal(result.asyncScroll, 0);
    });
  },
);

test(
  "navigation paging requires scrolling, respects loading, and allows one follow-up",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      await page.evaluate(() => {
        const h = window.navigationHarness;
        h.renderPicker({
          topGames: Array.from({ length: 45 }, (_, index) =>
            h.game(`game-${index}`),
          ),
          hasMoreGames: true,
        });
      });
      await settleScroll(page);
      assert.equal(
        await page.evaluate(() => window.navigationHarness.interactions.loads),
        0,
      );
      assert.equal(await dispatchScroll(page, 1), 0);
      assert.equal(await dispatchScroll(page), 1);
      assert.equal(await dispatchScroll(page), 1);
      await page.evaluate(() =>
        window.navigationHarness.updatePicker({ isLoadingMoreGames: true }),
      );
      assert.equal(await dispatchScroll(page), 1);
      await page.evaluate(() =>
        window.navigationHarness.updatePicker({ isLoadingMoreGames: false }),
      );
      assert.equal(
        await page.evaluate(() => window.navigationHarness.interactions.loads),
        2,
      );
      await page.evaluate(() =>
        window.navigationHarness.updatePicker({ isLoadingMoreGames: true }),
      );
      await page.evaluate(() =>
        window.navigationHarness.updatePicker({ isLoadingMoreGames: false }),
      );
      assert.equal(
        await page.evaluate(() => window.navigationHarness.interactions.loads),
        2,
      );
      assert.equal(await dispatchScroll(page), 3);
      await page.evaluate(() =>
        window.navigationHarness.updatePicker({
          isLoadingMoreGames: true,
          hasMoreGames: false,
        }),
      );
      await page.evaluate(() =>
        window.navigationHarness.updatePicker({ isLoadingMoreGames: false }),
      );
      assert.equal(await dispatchScroll(page), 3);
    });
  },
);

test(
  "navigation fills short lists after loading and resets paging gates when reopened",
  { timeout: 60000 },
  async () => {
    await fixture(async (page) => {
      await page.evaluate(() =>
        window.navigationHarness.renderPicker({
          hasMoreGames: true,
          isGamesLoading: true,
        }),
      );
      assert.equal(
        await page.evaluate(() => window.navigationHarness.interactions.loads),
        0,
      );
      await page.evaluate(() =>
        window.navigationHarness.updatePicker({ isGamesLoading: false }),
      );
      assert.equal(
        await page.evaluate(() => window.navigationHarness.interactions.loads),
        1,
      );
      await page.evaluate(() =>
        window.navigationHarness.updatePicker({ isLoadingMoreGames: true }),
      );
      await page.evaluate(() =>
        window.navigationHarness.updatePicker({ isLoadingMoreGames: false }),
      );
      assert.equal(
        await page.evaluate(() => window.navigationHarness.interactions.loads),
        2,
      );
      await page.evaluate(() => {
        const h = window.navigationHarness;
        h.closePicker();
        h.renderPicker({
          topGames: Array.from({ length: 45 }, (_, index) =>
            h.game(`game-${index}`),
          ),
          hasMoreGames: true,
        });
      });
      await settleScroll(page);
      assert.equal(
        await page.evaluate(() => window.navigationHarness.interactions.loads),
        2,
      );
      assert.equal(await dispatchScroll(page), 3);
    });
  },
);
