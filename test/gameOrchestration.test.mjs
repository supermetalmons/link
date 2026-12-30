import { canonicalMatch, required } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";

registerTypeScriptTestHooks();

const MonsRules = await import("mons-rules");
const { MATCH_TIMER_TERMINAL } = await import("@mons/shared/timers");
const { getNextBotAutomoveMode, normalizeBotAutomoveMode } =
  await import("../src/game/botAutomoveMode.ts");
const { getAutomoveWorkerFailurePolicy, getWatchAutomoveWorkerRetryDelayMs } =
  await import("../src/game/automoveWorkerFailurePolicy.ts");
const { bindGameConnection, gameConnection, isGameConnectionBound } =
  await import("../src/game/gameConnectionPort.ts");
const {
  buildArchivedRound,
  countRecordedMovesInHistoricalPair,
  getHistoricalResignedColor,
  getHistoricalWinnerByTimerColor,
  getTrustedGameFromMatchPair,
  movesArrayForHistoryVerification,
  movesArrayFromFlatString,
  normalizePersistedMoveHistory,
} = await import("../src/game/historicalMatchModels.ts");
const { createManagedGameTimeouts } =
  await import("../src/game/managedGameTimeouts.ts");
const { getLifecycleCounters } =
  await import("../src/lifecycle/lifecycleDiagnostics.ts");

const match = canonicalMatch;

/** @param {import("@mons/shared/game-sessions").GameSessionMatch} hostMatch @param {import("@mons/shared/game-sessions").GameSessionMatch} guestMatch @returns {import("@mons/shared/game-sessions").HistoricalMatchPair} */
const pair = (hostMatch, guestMatch) => ({
  matchId: "match-1",
  hostPlayerId: "host",
  guestPlayerId: "guest",
  hostMatch,
  guestMatch,
});

test("requires explicit game connection binding and forwards with receiver context", () => {
  let preparedMatchId = "";
  assert.equal(isGameConnectionBound(), false);
  assert.throws(
    () => gameConnection.getActiveMatchId(),
    /game-connection-not-bound/,
  );

  /** @satisfies {import("../src/game/gameConnectionPort.ts").GameConnectionPort & {activeMatchId: string}} */
  const connection = {
    isAwaitingMatchResult: () => false,
    getMatchPresentation: () => assert.fail("unexpected getMatchPresentation"),
    matchBelongsToCurrentInvite: () =>
      assert.fail("unexpected matchBelongsToCurrentInvite"),
    rematchSeriesEndIsIndicated: () =>
      assert.fail("unexpected rematchSeriesEndIsIndicated"),
    setWagerViewMatchId: () => assert.fail("unexpected setWagerViewMatchId"),
    getRematchSeriesDescriptor: () =>
      assert.fail("unexpected getRematchSeriesDescriptor"),
    signInIfNeededAndConnectToGame: () =>
      assert.fail("unexpected signInIfNeededAndConnectToGame"),
    getSameProfilePlayerUid: () =>
      assert.fail("unexpected getSameProfilePlayerUid"),
    getHostColorForMatch: () => assert.fail("unexpected getHostColorForMatch"),
    loadHistoricalMatchPair: () =>
      assert.fail("unexpected loadHistoricalMatchPair"),
    loadHistoricalMatchScores: () =>
      assert.fail("unexpected loadHistoricalMatchScores"),
    hasPendingInviteCreationFor: () =>
      assert.fail("unexpected hasPendingInviteCreationFor"),
    setupConnection: () => assert.fail("unexpected setupConnection"),
    tryNavigateWatchOnlyToLatestApprovedMatch: () =>
      assert.fail("unexpected tryNavigateWatchOnlyToLatestApprovedMatch"),
    sendRematchProposal: () => assert.fail("unexpected sendRematchProposal"),
    sendEndMatchIndicator: () =>
      assert.fail("unexpected sendEndMatchIndicator"),
    surrender: () => assert.fail("unexpected surrender"),
    updateEmoji: () => assert.fail("unexpected updateEmoji"),
    canSendMove(matchId) {
      return matchId === this.activeMatchId;
    },
    prepareMove(matchId) {
      preparedMatchId = matchId;
      return matchId === this.activeMatchId;
    },
    sendMove: () => assert.fail("unexpected sendMove"),
    finishMatch: () => assert.fail("unexpected finishMatch"),
    isCurrentInviteEventOwned: () =>
      assert.fail("unexpected isCurrentInviteEventOwned"),
    getPlayerColorForMatch: () =>
      assert.fail("unexpected getPlayerColorForMatch"),
    seeIfFreshlySignedInProfileIsOneOfThePlayers: () =>
      assert.fail("unexpected seeIfFreshlySignedInProfileIsOneOfThePlayers"),
    connectToAutomatch: () => assert.fail("unexpected connectToAutomatch"),
    automatch: () => assert.fail("unexpected automatch"),
    cancelAutomatch: () => assert.fail("unexpected cancelAutomatch"),
    claimVictoryByTimer: () => assert.fail("unexpected claimVictoryByTimer"),
    startTimer: () => assert.fail("unexpected startTimer"),
    getProfileByLoginId: () => assert.fail("unexpected getProfileByLoginId"),
    activeMatchId: "match-7",
    getActiveMatchId() {
      return this.activeMatchId;
    },
  };
  bindGameConnection(connection);

  assert.equal(isGameConnectionBound(), true);
  assert.equal(gameConnection.getActiveMatchId(), "match-7");
  assert.equal(gameConnection.isAwaitingMatchResult(), false);
  assert.equal(gameConnection.canSendMove("match-7"), true);
  assert.equal(gameConnection.canSendMove("match-8"), false);
  assert.equal(preparedMatchId, "");
  assert.equal(gameConnection.prepareMove("match-7"), true);
  assert.equal(preparedMatchId, "match-7");
  assert.equal(gameConnection.prepareMove("match-8"), false);
});

test("normalizes legacy bot modes and cycles in display order", () => {
  assert.equal(normalizeBotAutomoveMode("fast"), "fast");
  assert.equal(normalizeBotAutomoveMode("ultra"), "pro");
  assert.equal(normalizeBotAutomoveMode("unknown"), "normal");
  assert.equal(getNextBotAutomoveMode("fast"), "normal");
  assert.equal(getNextBotAutomoveMode("normal"), "pro");
  assert.equal(getNextBotAutomoveMode("pro"), "fast");
});

test("pauses watch automove instead of falling back to the main thread", () => {
  assert.equal(getAutomoveWorkerFailurePolicy(true), "pause-and-retry");
  assert.equal(getAutomoveWorkerFailurePolicy(false), "main-thread-fallback");
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5].map(getWatchAutomoveWorkerRetryDelayMs),
    [1_000, 2_000, 4_000, 8_000, 15_000, 15_000],
  );
});

test("normalizes persisted histories without accepting malformed values", () => {
  assert.equal(normalizePersistedMoveHistory(null), null);
  assert.equal(normalizePersistedMoveHistory(undefined), null);
  assert.equal(normalizePersistedMoveHistory("a--b"), "a--b");
  assert.equal(normalizePersistedMoveHistory({}), null);
  assert.deepEqual(movesArrayForHistoryVerification("a--b"), ["a", "", "b"]);
  assert.deepEqual(movesArrayFromFlatString("a--b"), ["a", "b"]);
  assert.deepEqual(movesArrayFromFlatString(null), []);
});

test("move counts include each available record once regardless of seat", () => {
  const first = match({ color: "black", flatMovesString: "b1-b2" });
  const second = match({ color: "white", flatMovesString: "w1" });
  for (const records of [pair(first, second), pair(second, first)])
    assert.equal(countRecordedMovesInHistoricalPair(records), 3);
  assert.equal(
    countRecordedMovesInHistoricalPair({
      ...pair(first, second),
      guestMatch: null,
    }),
    2,
  );
});

test("live reconstruction requires an agreeing position and rejects conflicting variants", () => {
  const game = new MonsRules.Game();
  const initial = game.toFen();
  const move = "l10,5;l9,4";
  assert.equal(game.playFen(move).kind, "complete");
  const white = match({ fen: game.toFen(), flatMovesString: move });
  const black = match({ color: "black", fen: initial });
  for (const value of [
    pair(white, black),
    pair(black, white),
    pair(white, { ...black, fen: white.fen }),
  ]) {
    const trusted = required(getTrustedGameFromMatchPair(value));
    assert.equal(trusted.gameModel.toFen(), game.toFen());
    assert.deepEqual(trusted.gameModel.trackingEntries, game.trackingEntries);
    assert.equal(trusted.gameModel.historyVerified, true);
    assert.equal(trusted.whiteMovesCount, 1);
    assert.equal(trusted.blackMovesCount, 0);
  }
  const other = new MonsRules.Game({ variant: "SwappedManaRows" });
  const conflicting = pair(match({ fen: initial }), {
    ...black,
    fen: other.toFen(),
  });
  assert.equal(getTrustedGameFromMatchPair(conflicting), null);
  assert.equal(getTrustedGameFromMatchPair(pair(white, white)), null);
  assert.equal(
    getTrustedGameFromMatchPair(
      pair({ ...white, flatMovesString: move + "-" }, black),
    ),
    null,
  );
});

test("archives replay both stale positions without making a writable match out of them", () => {
  const game = new MonsRules.Game();
  const initial = game.toFen();
  const moves = ["l10,5;l9,4", "l9,4;l8,5"];
  assert.equal(game.playFen(required(moves[0])).kind, "complete");
  const stale = game.toFen();
  assert.equal(game.playFen(required(moves[1])).kind, "complete");
  const white = match({ fen: stale, flatMovesString: moves.join("-") });
  const black = match({ fen: initial, color: "black" });
  for (const value of [pair(white, black), pair(black, white)]) {
    assert.equal(getTrustedGameFromMatchPair(value), null);
    const restored = required(buildArchivedRound(value)).game;
    assert.equal(restored.toFen(), game.toFen());
    assert.deepEqual(restored.trackingEntries, game.trackingEntries);
    assert.equal(
      buildArchivedRound({ ...value, hostMatch: null })?.game.toFen(),
      value.guestMatch?.fen,
    );
    assert.equal(
      getTrustedGameFromMatchPair({ ...value, hostMatch: null }),
      null,
    );
  }
});

test("truncated streams cannot rewind a saved archive", () => {
  const game = new MonsRules.Game();
  const first = "l10,5;l9,4";
  game.playFen(first);
  game.playFen("l9,4;l8,5");
  const saved = game.toFen();
  const archive = pair(
    match({ fen: saved, flatMovesString: first }),
    match({ fen: saved, color: "black" }),
  );
  assert.equal(getTrustedGameFromMatchPair(archive), null);
  assert.equal(buildArchivedRound(archive)?.game.toFen(), saved);
});

test("archives reject duplicate colors when neither stream can supply a legal opening", () => {
  const record = { ...match(), fen: "", flatMovesString: "l0,5;l1,6" };
  const archive = pair(record, record);
  assert.equal(buildArchivedRound(archive), null);
  assert.equal(getTrustedGameFromMatchPair(archive), null);
});

test("duplicate stored colors use the series seats for move counts and result markers", () => {
  for (const color of [MonsRules.Color.White, MonsRules.Color.Black]) {
    const archive = pair(
      match({ color, flatMovesString: "b", status: "surrendered" }),
      match({ color, flatMovesString: "w1-w2" }),
    );
    assert.equal(countRecordedMovesInHistoricalPair(archive), 3);
    assert.equal(getHistoricalResignedColor(archive, "black"), "black");
    const timed = pair(
      match({ color }),
      match({ color, timer: MATCH_TIMER_TERMINAL }),
    );
    assert.equal(getHistoricalWinnerByTimerColor(timed, "black"), "white");
  }
});

test("derives historical terminal colors from records and series fallback", () => {
  assert.equal(
    Reflect.apply(getHistoricalResignedColor, undefined, [
      {
        ...pair(match(), match()),
        hostMatch: { ...match({ status: "surrendered" }), color: "legacy" },
        guestMatch: { ...match(), color: "legacy" },
      },
      "black",
    ]),
    MonsRules.Color.Black,
  );
  assert.equal(
    getHistoricalWinnerByTimerColor(
      pair(
        match({ color: "white" }),
        match({ color: "black", timer: MATCH_TIMER_TERMINAL }),
      ),
      null,
    ),
    MonsRules.Color.Black,
  );
});

/** @param {import("node:test").TestContext} t */
function installGameClock(t) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  /** @type {Map<number, () => void>} */
  const callbacks = new Map();
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      setTimeout(/** @type {() => void} */ callback) {
        let id = 1;
        while (callbacks.has(id)) id++;
        callbacks.set(id, callback);
        return id;
      },
      clearTimeout: (/** @type {number} */ id) => callbacks.delete(id),
    },
  });
  const initialCount = getLifecycleCounters().gameTimeouts;
  t.after(() => {
    if (previousWindow) {
      Object.defineProperty(globalThis, "window", previousWindow);
    } else {
      Reflect.deleteProperty(globalThis, "window");
    }
    assert.equal(getLifecycleCounters().gameTimeouts, initialCount);
    assert.equal(callbacks.size, 0);
  });
  return {
    callbacks,
    count: () => getLifecycleCounters().gameTimeouts - initialCount,
    fire(/** @type {number} */ id) {
      const callback = required(callbacks.get(id));
      callbacks.delete(id);
      callback();
    },
  };
}

test("game timers release once and ignore canceled callbacks after ID reuse", (t) => {
  const clock = installGameClock(t);
  const { setManagedGameTimeout, clearManagedGameTimeout } =
    createManagedGameTimeouts();
  const run = t.mock.fn();
  const guard = t.mock.fn(() => true);
  const id = setManagedGameTimeout(run, 10, guard);
  const stale = required(clock.callbacks.get(id));
  assert.equal(clock.count(), 1);
  clearManagedGameTimeout(id);
  clearManagedGameTimeout(id);
  assert.equal(clock.count(), 0);

  assert.equal(
    setManagedGameTimeout(run, 10, () => false),
    id,
  );
  stale();
  assert.equal(guard.mock.callCount(), 0);
  assert.equal(clock.count(), 1);
  clock.fire(id);
  assert.equal(run.mock.callCount(), 0);
  assert.equal(clock.count(), 0);

  const next = setManagedGameTimeout(run, 10, guard);
  const duplicate = required(clock.callbacks.get(next));
  clock.fire(next);
  duplicate();
  assert.equal(run.mock.callCount(), 1);
  assert.equal(guard.mock.callCount(), 1);
});

test("disposing game timers leaves other sessions active and releases rematch waits", async (t) => {
  const clock = installGameClock(t);
  const first = createManagedGameTimeouts();
  const second = createManagedGameTimeouts();
  const run = t.mock.fn();
  const old = first.setManagedGameTimeout(run, 10);
  const stale = required(clock.callbacks.get(old));
  const wait = first.wait(250);
  const active = second.setManagedGameTimeout(run, 10);
  first.clearManagedGameTimeout(active);
  assert.equal(clock.count(), 3);
  first.dispose();
  first.dispose();
  await wait;
  assert.deepEqual([...clock.callbacks.keys()], [active]);
  assert.equal(clock.count(), 1);

  const reused = second.setManagedGameTimeout(run, 10);
  assert.equal(reused, old);
  first.clearManagedGameTimeout(old);
  stale();
  first.setManagedGameTimeout(run, 10);
  await first.wait(250);
  assert.equal(clock.count(), 2);
  assert.equal(run.mock.callCount(), 0);
  clock.fire(reused);
  clock.fire(active);
  assert.equal(run.mock.callCount(), 2);
  second.dispose();
});
