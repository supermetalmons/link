import { required } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  MATCH_TIMER_DURATION_MS,
  MATCH_TIMER_DURATION_SECONDS,
  MATCH_TIMER_TERMINAL,
  formatMatchTimer,
} from "@mons/shared/timers";
import { createMatchTimerHarness } from "./fixtures/matchTimerHarness.mjs";

const timer = (turn = 4, deadline = 10_500) => formatMatchTimer(turn, deadline);

/**
 * @param {number} wallMs
 * @param {number} monotonicMs
 */
const cooldownEvent = (wallMs, monotonicMs) => [
  "progress",
  0,
  MATCH_TIMER_DURATION_SECONDS,
  true,
  { startedAt: { wallMs, monotonicMs } },
];

test("timer stashes follow the inactive color and never cross matches", () => {
  const h = createMatchTimerHarness();
  h.controller.seed("match", [
    { color: "white", timer: timer() },
    { color: "black", timer: timer(4, 20_000) },
  ]);
  assert.equal(h.controller.restore(), true);
  assert.deepEqual(h.events[0], ["countdown", "white", 9.5]);
  h.context.activeColor = "white";
  h.events.length = 0;
  assert.equal(h.controller.restore(), true);
  assert.deepEqual(h.events[0], ["countdown", "black", 19]);
  h.context.activeMatchId = "next";
  h.events.length = 0;
  assert.equal(h.controller.restore(), false);
  assert.deepEqual(h.events, []);
  h.controller.setStash("next", "white", timer());
  h.context.activeColor = "black";
  assert.equal(h.controller.restore(), true);
  h.context.activeColor = "white";
  assert.equal(h.controller.restore(), false);
});

test("a paired update resolves only the final inactive timer and schedules one claim", () => {
  const h = createMatchTimerHarness({ isReconnect: true });
  h.controller.setStash("match", "white", MATCH_TIMER_TERMINAL);
  h.controller.update(
    false,
    [
      { color: "black", timer: { state: "idle" } },
      { color: "white", timer: timer() },
    ],
    "match",
  );
  assert.deepEqual(
    h.events.map(([event]) => event),
    ["countdown", "progress"],
  );
  assert.equal(h.timers.size, 1);
});

test("pair hydration fills missing stashes without replacing newer snapshots", () => {
  const h = createMatchTimerHarness();
  h.controller.setStash("match", "white", timer(4, 30_000));
  h.controller.seed("match", [
    { color: "white", timer: timer() },
    null,
    { color: "black", timer: timer() },
  ]);
  h.controller.restore();
  assert.deepEqual(h.events[0], ["countdown", "white", 29]);
});

for (const mode of ["isReconnect", "isWatchOnly"]) {
  test(`${mode} waits for both stashes without displaying fallback controls`, () => {
    const h = createMatchTimerHarness({ [mode]: true });
    h.controller.update(true, [{ color: "white", timer: timer() }], "match");
    assert.equal(h.controller.waitsForStashes(), true);
    assert.equal(h.controller.restore(), false);
    assert.deepEqual(h.events, []);
    h.controller.update(
      true,
      [{ color: "black", timer: { state: "idle" } }],
      "match",
    );
    assert.equal(h.controller.waitsForStashes(), false);
    assert.deepEqual(h.events[0], ["countdown", "white", 9.5]);
    assert.equal(h.timers.size, mode === "isWatchOnly" ? 0 : 1);
  });
}

test("historical and waiting views defer terminal delivery until active restoration", () => {
  const h = createMatchTimerHarness({ boardViewMode: "historicalView" });
  h.controller.update(
    true,
    [{ color: "white", timer: MATCH_TIMER_TERMINAL }],
    "match",
  );
  assert.deepEqual(h.events, []);
  h.context.boardViewMode = "waitingLive";
  assert.equal(h.controller.restore(), false);
  assert.deepEqual(h.events, []);
  h.context.boardViewMode = "activeLive";
  assert.equal(h.controller.restore(), true);
  assert.deepEqual(h.events, [["terminal", true, "white"]]);
  h.events.length = 0;
  h.controller.restore();
  assert.deepEqual(h.events, [["terminal", false, "white"]]);
});

test("only an accepted terminal timer can finish pending repair, and a late start cannot overwrite it", () => {
  const h = createMatchTimerHarness({ boardViewMode: "historicalView" });
  assert.equal(
    h.controller.update(
      false,
      [{ color: "black", timer: MATCH_TIMER_TERMINAL }],
      "match",
    ),
    false,
  );
  assert.equal(
    h.controller.update(
      false,
      [{ color: "white", timer: MATCH_TIMER_TERMINAL }],
      "match",
    ),
    true,
  );
  h.controller.acceptStart("match", "white", timer(), MATCH_TIMER_DURATION_MS);
  assert.deepEqual(h.events, []);
  h.context.boardViewMode = "activeLive";
  assert.equal(h.controller.restore(), true);
  assert.deepEqual(h.events, [["terminal", false, "white"]]);
});

test("live snapshots update history in the background and restore the latest countdown", () => {
  const h = createMatchTimerHarness({ boardViewMode: "historicalView" });
  h.controller.update(false, [{ color: "white", timer: timer() }], "match");
  h.advance(2_000);
  h.controller.update(
    false,
    [{ color: "white", timer: timer(4, 20_000) }],
    "match",
  );
  assert.deepEqual(h.events, []);
  h.context.boardViewMode = "activeLive";
  h.controller.restore();
  assert.deepEqual(h.events[0], ["countdown", "white", 17]);
});

test("cooldown preserves elapsed progress within a match and turn and resets across either boundary", () => {
  const h = createMatchTimerHarness();
  h.controller.restoreCooldown("match");
  assert.deepEqual(h.events.pop(), cooldownEvent(1_000, 0));
  h.advance(3_500);
  h.context.boardViewMode = "historicalView";
  h.context.boardViewMode = "activeLive";
  h.controller.restoreCooldown("match");
  assert.deepEqual(h.events.pop(), cooldownEvent(1_000, 0));
  h.context.turnNumber++;
  h.controller.restoreCooldown("match");
  assert.deepEqual(h.events.pop(), cooldownEvent(4_500, 3_500));
  h.advance(2_000);
  h.controller.restoreCooldown("next");
  assert.deepEqual(h.events.pop(), cooldownEvent(6_500, 5_500));
  h.advance(500_000);
  h.controller.restoreCooldown("next");
  assert.deepEqual(h.events.pop(), cooldownEvent(6_500, 5_500));
  h.setNow(0);
  h.controller.restoreCooldown("next");
  assert.deepEqual(h.events.pop(), cooldownEvent(6_500, 5_500));
});

test("a clock correction during history preserves elapsed cooldown time when live play resumes", () => {
  const h = createMatchTimerHarness();
  h.controller.startCooldown("match");
  h.context.boardViewMode = "historicalView";
  h.advance(5_000);
  h.setNow(-54_000);
  h.advance(2_500);
  h.context.boardViewMode = "activeLive";
  h.controller.syncTurnCooldown("restore", "match");
  assert.deepEqual(h.events, [cooldownEvent(1_000, 0)]);
});

test("the display duration cannot shorten the server's claim deadline", () => {
  const h = createMatchTimerHarness();
  const deadline = 1000 + MATCH_TIMER_DURATION_MS + 500;
  h.advance(100);
  assert.equal(
    h.controller.showCountdown(
      false,
      timer(4, deadline),
      "white",
      MATCH_TIMER_DURATION_MS,
    ),
    true,
  );
  assert.deepEqual(h.events, [
    ["countdown", "white", MATCH_TIMER_DURATION_SECONDS],
    [
      "progress",
      0,
      MATCH_TIMER_DURATION_SECONDS,
      false,
      { deadline: { wallMs: deadline, monotonicMs: 90_600 } },
    ],
  ]);
  const pending = [...h.timers.values()][0];
  assert.equal(required(pending).delay, MATCH_TIMER_DURATION_MS + 400);
  h.advance(MATCH_TIMER_DURATION_MS);
  required(pending).run();
  const remaining = required([...h.timers.values()][0]);
  assert.equal(remaining.delay, 400);
  assert.equal(h.events.length, 2);
  h.advance(400);
  remaining.run();
  assert.deepEqual(h.events.at(-1), ["claim"]);
  assert.equal(h.timers.size, 0);
  h.controller.showCountdown(false, timer(4, 1_000), "white");
  assert.deepEqual(h.events.at(-2), ["countdown", "white", 0]);
});

test("a slow clock cannot extend a timer across a refresh or history restore", () => {
  const h = createMatchTimerHarness();
  const running = timer(4, 1_000 + 300_000 + MATCH_TIMER_DURATION_MS + 500);
  h.controller.acceptStart("match", "white", running, MATCH_TIMER_DURATION_MS);
  assert.deepEqual(h.events[0], ["countdown", "white", 90]);
  assert.equal(required([...h.timers.values()][0]).delay, 90_500);

  h.controller.cancelVictoryClaim();
  h.advance(30_000);
  h.controller.setStash("match", "white", { ...running });
  h.controller.restore();
  assert.deepEqual(h.events.at(-2), ["countdown", "white", 60.5]);
  assert.equal(required([...h.timers.values()][0]).delay, 60_500);

  h.advance(60_000);
  h.controller.recheckClaimDeadline();
  assert.equal(required([...h.timers.values()][0]).delay, 500);
  h.advance(500);
  h.controller.recheckClaimDeadline();
  assert.deepEqual(h.events.at(-1), ["claim"]);
});

test("synchronizing a slow clock mid-countdown cannot unlock an early claim", () => {
  const h = createMatchTimerHarness();
  const serverStart = 1_000 + 300_000;
  const running = timer(4, serverStart + MATCH_TIMER_DURATION_MS + 500);
  h.controller.acceptStart("match", "white", running, MATCH_TIMER_DURATION_MS);
  h.events.length = 0;
  h.advance(10_000);
  h.setNow(serverStart + 10_000);
  h.controller.recheckClaimDeadline();
  assert.deepEqual(h.events, []);
  assert.equal(required([...h.timers.values()][0]).delay, 80_500);

  h.advance(80_500);
  h.controller.recheckClaimDeadline();
  assert.deepEqual(h.events, [["claim"]]);
});

test("a fast clock corrected during play or history restores the full remaining time", () => {
  const h = createMatchTimerHarness();
  const serverStart = 101_000;
  h.setNow(serverStart + 30_000);
  const running = timer(4, serverStart + MATCH_TIMER_DURATION_MS + 500);
  h.controller.acceptStart("match", "white", running, MATCH_TIMER_DURATION_MS);
  h.advance(10_000);
  h.setNow(serverStart + 10_000);
  h.controller.recheckClaimDeadline();
  assert.equal(required([...h.timers.values()][0]).delay, 80_500);

  h.controller.cancelVictoryClaim();
  h.controller.restore();
  assert.deepEqual(h.events.at(-2), ["countdown", "white", 80.5]);
  h.advance(50_500);
  h.controller.recheckClaimDeadline();
  const pending = required([...h.timers.values()][0]);
  assert.equal(pending.delay, 30_000);
  h.advance(pending.delay);
  pending.run();
  assert.deepEqual(h.events.at(-1), ["claim"]);
});

test("a backwards clock adjustment cannot extend the server's maximum timer window", () => {
  const h = createMatchTimerHarness();
  const running = timer(4, 1_000 + MATCH_TIMER_DURATION_MS + 500);
  h.controller.showCountdown(false, running, "white");
  h.advance(80_500);
  h.controller.showCountdown(false, running, "white");
  h.advance(4_000);
  h.setNow(81_500);
  h.controller.recheckClaimDeadline();
  const pending = required([...h.timers.values()][0]);
  assert.equal(pending.delay, 6_000);
  h.advance(pending.delay);
  pending.run();
  assert.deepEqual(h.events.at(-1), ["claim"]);
});

test("a wake reschedules the remaining time and unlocks an expired claim only once", () => {
  const h = createMatchTimerHarness();
  h.controller.showCountdown(false, timer(), "white");
  const beforeWake = required([...h.timers.values()][0]);
  h.events.length = 0;
  h.advance(9000);
  h.controller.recheckClaimDeadline();
  assert.equal(h.timers.size, 1);
  const remaining = required([...h.timers.values()][0]);
  assert.equal(remaining.delay, 500);
  assert.deepEqual(h.events, []);
  h.advance(501);
  h.controller.recheckClaimDeadline();
  assert.equal(h.timers.size, 0);
  assert.deepEqual(h.events, [["claim"]]);
  h.controller.captureCommandRecovery("match");
  h.controller.recheckClaimDeadline();
  beforeWake.run();
  remaining.run();
  assert.deepEqual(h.events, [["claim"]]);
});

test("a displayed zero does not unlock a claim before the deadline", () => {
  const h = createMatchTimerHarness();
  h.controller.showCountdown(false, timer(4, 1999), "white");
  assert.deepEqual(h.events[0], ["countdown", "white", 0.999]);
  assert.equal(required([...h.timers.values()][0]).delay, 999);
});

test("only the latest failed timer command restores the elapsed cooldown", () => {
  const h = createMatchTimerHarness();
  h.controller.update(
    true,
    [{ color: "white", timer: { state: "idle" } }],
    "match",
  );
  h.advance(MATCH_TIMER_DURATION_SECONDS * 1000);
  const earlier = h.controller.captureCommandRecovery("match");
  const latest = h.controller.captureCommandRecovery("match");
  h.events.length = 0;
  earlier();
  assert.deepEqual(h.events, []);
  latest();
  latest();
  assert.deepEqual(h.events, [cooldownEvent(1_000, 0)]);
});

test("a late failure cannot replace a newer countdown for the same turn", () => {
  const h = createMatchTimerHarness();
  const recover = h.controller.captureCommandRecovery("match");
  h.controller.update(false, [{ color: "white", timer: timer() }], "match");
  const pending = [...h.timers.values()];
  h.events.length = 0;
  recover();
  assert.deepEqual(h.events, []);
  assert.deepEqual([...h.timers.values()], pending);
});

test("claim controls use context updated synchronously by countdown presentation", () => {
  for (const flag of /** @type {const} */ ([
    "isWatchOnly",
    "isPlayerSideTurn",
  ])) {
    for (const initiallyBlocked of [false, true]) {
      /** @type {ReturnType<typeof createMatchTimerHarness>} */
      let h;
      h = createMatchTimerHarness(
        { [flag]: initiallyBlocked },
        undefined,
        ([event]) => {
          if (event === "countdown") {
            h.context[flag] = !initiallyBlocked;
          }
        },
      );
      h.controller.showCountdown(false, timer(), "white");
      assert.equal(h.timers.size, initiallyBlocked ? 1 : 0);
      assert.equal(
        h.events.some(([event]) => event === "progress"),
        initiallyBlocked,
      );
    }
  }
});

for (const [
  name,
  invalidate,
] of /** @type {[string, (h: ReturnType<typeof createMatchTimerHarness>) => void][]} */ ([
  ["match", (h) => (h.context.activeMatchId = "next")],
  ["session", (h) => h.invalidateSession()],
  ["turn", (h) => h.context.turnNumber++],
  ["historical view", (h) => (h.context.boardViewMode = "historicalView")],
  ["waiting view", (h) => (h.context.boardViewMode = "waitingLive")],
  [
    "reconnect",
    (h) => Object.assign(h.context, { isReconnect: true, didConnect: false }),
  ],
  ["game over", (h) => (h.context.isGameOver = true)],
  ["spectator", (h) => (h.context.isWatchOnly = true)],
  ["player turn", (h) => (h.context.isPlayerSideTurn = true)],
])) {
  test(`a pending claim cannot affect a changed ${name}`, () => {
    const h = createMatchTimerHarness();
    h.controller.showCountdown(false, timer(), "white");
    const pending = [...h.timers.values()][0];
    h.events.length = 0;
    required(invalidate)(h);
    h.advance(10_000);
    required(pending).run();
    assert.deepEqual(h.events, []);
  });
  test(`a wake cannot unlock an expired claim after a changed ${name}`, () => {
    const h = createMatchTimerHarness();
    h.controller.showCountdown(false, timer(), "white");
    h.events.length = 0;
    required(invalidate)(h);
    h.advance(10_000);
    h.controller.recheckClaimDeadline();
    assert.deepEqual(h.events, []);
    assert.equal(h.timers.size, 0);
  });
  test(`timer command failure cannot affect a changed ${name}`, () => {
    const h = createMatchTimerHarness();
    const recover = h.controller.captureCommandRecovery("match");
    required(invalidate)(h);
    recover();
    assert.deepEqual(h.events, []);
  });
}

test("an earlier timer leaves the new opponent turn's cooldown available during play and after history", () => {
  const h = createMatchTimerHarness({ turnNumber: 2 });
  const previous = timer(2);
  h.controller.update(false, [{ color: "white", timer: previous }], "match");
  assert.equal(h.timers.size, 1);
  h.events.length = 0;
  h.context.turnNumber = 4;
  h.controller.setStash("match", "white", previous);
  h.controller.startCooldown("match");
  h.advance(1_500);
  const opponent = /** @type {const} */ ({
    color: "black",
    timer: { state: "idle" },
  });
  h.controller.update(false, [opponent], "match");
  assert.equal(h.timers.size, 0);
  assert.deepEqual(h.events, [["hideCountdown"], cooldownEvent(1_000, 0)]);

  h.events.length = 0;
  h.context.boardViewMode = "historicalView";
  h.advance(2_000);
  h.controller.update(false, [opponent], "match");
  assert.deepEqual(h.events, []);
  h.context.boardViewMode = "activeLive";
  assert.equal(h.controller.restore(), false);
  h.controller.restoreCooldown("match");
  assert.deepEqual(h.events, [cooldownEvent(1_000, 0)]);
});

test("malformed and future timers hide controls instead of starting fallback cooldown", () => {
  for (const payload of ["malformed", "4;not-a-time", timer(5)]) {
    const h = createMatchTimerHarness();
    h.controller.showCountdown(false, timer(), "white");
    h.events.length = 0;
    Reflect.apply(h.controller.update, h.controller, [
      false,
      [{ color: "white", timer: payload }],
      "match",
    ]);
    assert.deepEqual(h.events, [["hideButtons"], ["hideCountdown"]]);
    assert.equal(h.timers.size, 0);
  }
});

test("empty stashes choose cooldown only for a live opponent turn without a terminal result", () => {
  const h = createMatchTimerHarness();
  h.controller.update(
    false,
    [{ color: "white", timer: { state: "idle" } }],
    "match",
  );
  assert.deepEqual(h.events, [cooldownEvent(1_000, 0)]);
  for (const flag of [
    "isGameOver",
    "hasWinner",
    "hasTimerWinner",
    "isPlayerSideTurn",
  ]) {
    const hidden = createMatchTimerHarness({ [flag]: true });
    hidden.controller.update(
      false,
      [{ color: "white", timer: { state: "idle" } }],
      "match",
    );
    assert.deepEqual(hidden.events, [["hideButtons"], ["hideCountdown"]]);
  }
  const spectator = createMatchTimerHarness({ isWatchOnly: true });
  spectator.controller.seed("match", [
    { color: "white", timer: { state: "idle" } },
    { color: "black", timer: { state: "idle" } },
  ]);
  spectator.controller.update(
    false,
    [{ color: "white", timer: { state: "idle" } }],
    "match",
  );
  assert.deepEqual(spectator.events, [["hideButtons"], ["hideCountdown"]]);
});

test("match selection respects active match, retained invite membership, and local fallback", () => {
  const h = createMatchTimerHarness({
    activeMatchId: null,
    fallbackMatchId: "local",
  });
  assert.equal(h.controller.getMatchId(), null);
  assert.equal(h.controller.getMatchId("preferred"), "preferred");
  h.controller.setStash("old", "white", timer());
  assert.equal(h.controller.getMatchId(), "old");
  h.allowMatches("other");
  assert.equal(h.controller.getMatchId(), null);
  h.context.activeMatchId = "active";
  assert.equal(h.controller.getMatchId(), "active");
  h.context.activeMatchId = null;
  h.context.isOnlineGame = false;
  assert.equal(h.controller.getMatchId(), "old");
  h.controller.reset(null);
  assert.equal(h.controller.getMatchId(), "local");
});

test("reset clears stashes, deferred resolution, cooldown and claim work without late effects", () => {
  const h = createMatchTimerHarness();
  h.controller.showCountdown(false, timer(), "white");
  const pending = [...h.timers.values()][0];
  h.context.boardViewMode = "historicalView";
  h.controller.update(
    true,
    [{ color: "white", timer: MATCH_TIMER_TERMINAL }],
    "match",
  );
  h.controller.startCooldown("match");
  h.advance(2_000);
  h.controller.reset(null);
  assert.equal(h.timers.size, 0);
  h.events.length = 0;
  required(pending).run();
  h.context.boardViewMode = "activeLive";
  assert.equal(h.controller.restore(), false);
  assert.deepEqual(h.events, []);
  h.controller.restoreCooldown("match");
  assert.deepEqual(h.events.pop(), cooldownEvent(3_000, 2_000));
  h.controller.setStash("match", "white", MATCH_TIMER_TERMINAL);
  h.controller.restore();
  assert.deepEqual(h.events.pop(), ["terminal", false, "white"]);
});

test("replaced and canceled claim callbacks cannot clear or enable a newer claim", () => {
  const h = createMatchTimerHarness();
  h.controller.showCountdown(false, timer(), "white");
  const old = [...h.timers.values()][0];
  h.controller.showCountdown(false, timer(4, 15_000), "white");
  const current = [...h.timers.values()][0];
  h.events.length = 0;
  required(old).run();
  assert.deepEqual(h.events, []);
  assert.equal(h.timers.size, 1);
  h.controller.cancelVictoryClaim();
  assert.equal(h.timers.size, 0);
  required(current).run();
  assert.deepEqual(h.events, []);
});
