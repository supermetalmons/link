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
  countRecordedMovesInHistoricalPair,
  getHistoricalResignedColor,
  getHistoricalWinnerByTimerColor,
  getMatchMovesByColor,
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
  assert.equal(isGameConnectionBound(), false);
  assert.throws(
    () => gameConnection.getActiveMatchId(),
    /game-connection-not-bound/,
  );

  /** @satisfies {import("../src/game/gameConnectionPort.ts").GameConnectionPort & {activeMatchId: string}} */
  const connection = {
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
    getSameProfileColorForMatch: () =>
      assert.fail("unexpected getSameProfileColorForMatch"),
    loadHistoricalMatchPair: () =>
      assert.fail("unexpected loadHistoricalMatchPair"),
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
    sendMove: () => assert.fail("unexpected sendMove"),
    finishMatch: () => assert.fail("unexpected finishMatch"),
    isAutomatch: () => assert.fail("unexpected isAutomatch"),
    isCurrentInviteEventOwned: () =>
      assert.fail("unexpected isCurrentInviteEventOwned"),
    getCurrentInviteEventId: () =>
      assert.fail("unexpected getCurrentInviteEventId"),
    getCachedHistoricalMatchPair: () =>
      assert.fail("unexpected getCachedHistoricalMatchPair"),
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
  assert.equal(gameConnection.canSendMove("match-7"), true);
  assert.equal(gameConnection.canSendMove("match-8"), false);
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

test("maps historical moves by stored colors and series fallback", () => {
  const storedColors = pair(
    match({ color: "black", flatMovesString: "b1-b2" }),
    match({ color: "white", flatMovesString: "w1" }),
  );
  assert.deepEqual(getMatchMovesByColor(storedColors, null), {
    whiteMoves: "w1",
    blackMoves: "b1-b2",
  });
  assert.equal(countRecordedMovesInHistoricalPair(storedColors, null), 3);

  const seriesColors = {
    ...pair(match(), match()),
    hostMatch: { ...match({ flatMovesString: "w1-w2" }), color: "legacy" },
    guestMatch: { ...match({ flatMovesString: "b1" }), color: "legacy" },
  };
  assert.deepEqual(
    Reflect.apply(getMatchMovesByColor, undefined, [seriesColors, "white"]),
    {
      whiteMoves: "w1-w2",
      blackMoves: "b1",
    },
  );
  assert.deepEqual(
    Reflect.apply(getMatchMovesByColor, undefined, [seriesColors, "black"]),
    {
      whiteMoves: "b1",
      blackMoves: "w1-w2",
    },
  );
});

test("trusts only verified, agreeing historical game candidates", () => {
  const historicalPair = pair(
    match({
      schemaVersion: 1,
      color: "white",
      fen: "host",
      flatMovesString: "w1-w2",
    }),
    match({
      schemaVersion: 1,
      color: "black",
      fen: "guest",
      flatMovesString: "b1",
    }),
  );
  /** @type {Array<Parameters<import("mons-rules").Game["verifyHistory"]>[0]>} */
  const receivedHistories = [];
  const candidateFor = (/** @type {unknown} */ fen) =>
    Object.assign(new MonsRules.Game(), {
      verifyHistory(
        /** @type {Parameters<import("mons-rules").Game["verifyHistory"]>[0]} */ history,
      ) {
        receivedHistories.push(history);
        return true;
      },
      toFen() {
        return "agreed";
      },
      source: fen,
    });

  const trusted = getTrustedGameFromMatchPair(historicalPair, candidateFor);
  const trustedModel = required(trusted).gameModel;
  assert.ok("source" in trustedModel);
  assert.equal(trustedModel.source, "host");
  assert.equal(trusted?.whiteMovesCount, 2);
  assert.equal(trusted?.blackMovesCount, 1);
  assert.deepEqual(receivedHistories, [
    { white: ["w1", "w2"], black: ["b1"] },
    { white: ["w1", "w2"], black: ["b1"] },
  ]);

  assert.equal(
    getTrustedGameFromMatchPair(historicalPair, (fen) =>
      Object.assign(new MonsRules.Game(), {
        verifyHistory: () => true,
        toFen: () => fen,
      }),
    ),
    null,
  );
  assert.equal(
    getTrustedGameFromMatchPair(
      pair(match({ color: "white" }), match({ color: "white" })),
      candidateFor,
    ),
    null,
  );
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
