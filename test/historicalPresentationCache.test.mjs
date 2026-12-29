import { required, canonicalMatch } from "./fixtures/canonicalData.mjs";
import { canonicalScoreMatchPair } from "./fixtures/completedMatchPair.mjs";
import { createTestSession } from "./fixtures/gameSession.mjs";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";
import { Game } from "mons-rules";
import { createRematchViewingHarness } from "./fixtures/rematchViewingHarness.mjs";
import { whiteOpening } from "./support/matchScenarios.ts";

registerTypeScriptTestHooks();

const { countRecordedMovesInHistoricalPair, getTrustedGameFromMatchPair } =
  await import("../src/game/historicalMatchModels.ts");
const { createGameControlsStore } =
  await import("../src/game/gameControlsStore.ts");

const { createBoardInput } = await import("../src/game/boardOrientation.ts");
const { createArchiveRefresh, createRematchNavigation } =
  await import("../src/game/rematchNavigation.ts");

/**
 * @typedef {import("@mons/shared/game-sessions").HistoricalMatchPair} HistoricalPair
 * @typedef {import("@mons/shared/game-sessions").GameSessionMatch} MatchRecord
 * @typedef {HistoricalPair & { hostMatch: MatchRecord, guestMatch: MatchRecord }} Pair
 * @typedef {{ select(pair: HistoricalPair): boolean, navigate: typeof import("../src/game/gameController.ts").didSelectRematchSeriesMatch, leave(): void }} HarnessApi
 */
/** @returns {Pair} */
const pair = (emojiId = 1) => ({
  matchId: "invite",
  hostPlayerId: "host",
  guestPlayerId: "guest",
  hostMatch: canonicalMatch({ emojiId, fen: "local-host" }),
  guestMatch: canonicalMatch({
    color: "black",
    emojiId: 2,
    fen: "local-guest",
  }),
});
/** @template [T=HistoricalPair | null] @returns {Pick<PromiseWithResolvers<T>, "promise" | "resolve">} */
const deferred = () => {
  /** @type {PromiseWithResolvers<T>} */
  const pending = Promise.withResolvers();
  return { promise: pending.promise, resolve: pending.resolve };
};
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** @param {(matchId: string) => Promise<HistoricalPair | null>} [load] @param {(pair: HistoricalPair) => Game} [buildGame] */
function harness(load = async () => null, buildGame = () => new Game()) {
  const controlsStore = createGameControlsStore({
    duration: 90,
    progress: 0,
    startedAt: { wallMs: 1, monotonicMs: 1 },
  });
  /** @type {({ id: number; callback: () => void; delay: number; })[]} */
  const timers = [];
  /**
   * @type {number[]}
   */
  const retryWaits = [];
  let nextTimerId = 0;
  let loads = 0;
  let paints = 0;
  const display = { flipped: false, boards: 0, wagers: 0 };
  let sessionVersion = 1;
  const session = createTestSession();
  const series = {
    activeMatchId: "invite2",
    latestApprovedMatchId: "invite2",
    pending: false,
  };
  session.boardView.installLiveMatch(series.activeMatchId, {
    player: "host",
    opponent: "guest",
  });
  const rematchViewing = createRematchViewingHarness({
    boardView: session.boardView,
    loadMatchPair: async (matchId) => {
      loads++;
      return load(matchId);
    },
    buildArchivedRound: (pair) => ({
      matchId: pair.matchId,
      pair,
      game: buildGame(pair),
    }),
    countRecordedMoves: countRecordedMovesInHistoricalPair,
    createSessionGuard: () => {
      const captured = sessionVersion;
      return () => captured === sessionVersion;
    },
    setTimeout: (callback, delay) => {
      const id = ++nextTimerId;
      timers.push({ id, callback, delay });
      return id;
    },
    clearTimeout: (id) => {
      const index = timers.findIndex((timer) => timer.id === id);
      if (index !== -1) timers.splice(index, 1);
    },
    wait: async (delay) => {
      retryWaits.push(delay);
    },
  });
  session.boardRenderSessionId = 1;
  session.transition({ mode: "onlinePlayer" });
  session.bindControls({
    getCurrentSessionId: () => sessionVersion,
    isAwaitingMatchResult: () => false,
    isSeriesEnded: () => false,
    updateGameControlsContext: controlsStore.updateContext,
  });
  const dependencies = {
    batchGameControlsUpdates: controlsStore.batchUpdates,
    session,
    restoreLiveBoardView: () => assert.fail("unexpected live view"),
    rematchViewing,
    bindDisplayedMatch: () => {},
    refreshDisplayedMatchPresentation: () => {
      paints++;
    },
    triggerMoveHistoryPopupReload: () => {},
    Board: {
      playerSideMetadata: { uid: "host" },
      setBoardFlipped: (/** @type {boolean} */ flipped) => {
        display.flipped = flipped;
      },
      setBoardMetadataDisplaySwapped: () => {},
      removeHighlights: () => {},
      hideItemSelectionOrConfirmationOverlay: () => {},
    },
    getArchivePlayerUid: () => "host",
    /** @type {Parameters<typeof createRematchNavigation>[0]["getViewedMatchBoardFlipped"]} */
    getViewedMatchBoardFlipped: (_, round, uid) =>
      (uid === round.hostPlayerId ? round.hostMatch : round.guestMatch)
        ?.color === "black",
    applyBoardUiForCurrentView: () => {},
    applyWagerState: () => display.wagers++,
    setNewBoard: () => display.boards++,
    boardViewDebugLogsEnabled: false,
    getActiveRematchSeriesDescriptor: () => ({
      ...series,
      matches: [
        {
          index: Number(series.activeMatchId.slice("invite".length)),
          matchId: series.activeMatchId,
          isActiveMatch: true,
          isPendingResponse: series.pending,
        },
      ],
    }),
  };
  const context = Object.assign(
    dependencies,
    createBoardInput(dependencies),
    createArchiveRefresh(dependencies),
  );
  const navigation = createRematchNavigation(context);
  /** @type {HarnessApi} */
  const api = {
    select: (pair) => {
      const sessionId = session.boardRenderSessionId;
      return navigation.enterHistoricalView(
        { matchId: pair.matchId, pair, game: buildGame(pair) },
        rematchViewing.beginSelection(() =>
          context.isBoardRenderSessionActive(sessionId),
        ),
        context.getArchivePlayerUid(),
      );
    },
    navigate: navigation.didSelectRematchSeriesMatch,
    leave: () => {
      context.nextBoardRenderSession();
      rematchViewing.clearSelection();
      session.refreshControls();
    },
  };
  return {
    ...api,
    display,
    session,
    series,
    state: () => ({
      boardRenderSessionId: session.boardRenderSessionId,
      boardViewMode: session.boardViewMode,
      isLivePosition: session.boardView.isLivePosition,
      currentInputs: [...session.currentInputs],
      flipOrigin: session.boardView.flipOrigin,
      context: controlsStore.getSnapshot().context,
    }),
    provisional: (/** @type {HistoricalPair} */ value) =>
      rematchViewing.seedProvisional(value.matchId, value, {
        white: 0,
        black: 0,
      }),
    cached: (/** @type {string} */ matchId) =>
      rematchViewing.getCachedSelection(matchId)?.pair ?? null,
    displayed: () => rematchViewing.getSelection()?.pair ?? null,
    displayedGame: () => rematchViewing.getSelection()?.game ?? null,
    timers,
    retryWaits,
    loads: () => loads,
    paints: () => paints,
    runTimer: async () => {
      const timer = timers.shift();
      assert.ok(timer);
      timer.callback();
      await flush();
    },
    invalidate: () => {
      sessionVersion++;
      rematchViewing.reset();
    },
  };
}

test("a pending archive preserves the live board until a successful switch", async () => {
  for (const result of [null, pair()]) {
    const pending = deferred();
    const h = harness(() => pending.promise);
    const { session } = h;
    session.boardView.flipOrigin = false;
    const before = h.state();
    const selection = h.navigate("invite");
    assert.deepEqual(h.state(), before);
    pending.resolve(result);
    assert.equal(await selection, !!result);
    if (result) {
      assert.equal(
        session.boardRenderSessionId,
        before.boardRenderSessionId + 1,
      );
      assert.equal(session.boardViewMode, "historicalView");
      assert.equal(session.boardView.archive?.pair, result);
      assert.equal(session.boardView.isLivePosition, false);
      assert.equal(session.boardView.flipOrigin, null);
      assert.equal(h.displayed(), result);
    } else {
      assert.deepEqual(h.state(), before);
      assert.equal(h.displayed(), null);
    }
  }
});

test("a late archive cannot replace a newly rendered live board", async () => {
  const pending = deferred();
  const h = harness(() => pending.promise);
  const selection = h.navigate("invite");
  h.session.beginBoardRender(() => {});
  const before = h.state();
  pending.resolve(pair());
  assert.equal(await selection, false);
  assert.deepEqual(h.state(), before);
  assert.equal(h.displayed(), null);
  assert.equal(h.paints(), 0);
});

test("a delayed archive request survives only the approved round and role it was selected for", async () => {
  for (const scenario of [
    "approved",
    "newer round",
    "next proposal",
    "role change",
    "pending proposal",
  ]) {
    const pending = deferred();
    const h = harness(() => pending.promise);
    h.series.activeMatchId = "invite3";
    if (scenario !== "pending proposal")
      h.series.latestApprovedMatchId = "invite3";
    if (scenario === "pending proposal") {
      h.series.pending = true;
      h.session.transition({ isWaitingForRematchResponse: true });
    }
    const selection = h.navigate("invite");
    h.session.beginBoardRender(() => {});
    h.session.boardView.installLiveMatch("invite3");
    if (scenario === "newer round") h.series.latestApprovedMatchId = "invite4";
    if (scenario === "next proposal") {
      h.series.activeMatchId = "invite4";
      h.series.pending = true;
      h.session.transition({ isWaitingForRematchResponse: true });
    }
    if (scenario === "role change") h.session.transition({ mode: "spectator" });
    const result = pair();
    pending.resolve(result);
    assert.equal(await selection, scenario === "approved", scenario);
    assert.equal(
      h.displayed(),
      scenario === "approved" ? result : null,
      scenario,
    );
  }
});

test("a late archive cannot replace a newer selection", async () => {
  for (const result of [pair(), null]) {
    const pending = deferred();
    const newer = { ...pair(), matchId: "invite1" };
    const h = harness(async (id) =>
      id === "invite" ? pending.promise : newer,
    );
    const restored = h.navigate("invite");
    assert.equal(await h.navigate(newer.matchId), true);
    pending.resolve(result);
    assert.equal(await restored, false);
    assert.equal(h.displayed(), newer);
  }
});

/** @returns {Pair} */
function takebackPair() {
  const game = new Game();
  const moves = ["l10,5;l9,4", "l9,4;l8,5"];
  for (const move of moves) {
    assert.equal(game.playFen(move).kind, "complete");
  }
  for (let index = 0; index < 2; index++) {
    const output = game.takeback();
    assert.equal(output.kind, "complete");
    moves.push(output.inputFen);
  }
  /** @type {MatchRecord} */
  const match = {
    schemaVersion: 1,
    version: 2,
    color: "white",
    emojiId: 1,
    aura: "none",
    gameVariant: game.variant,
    fen: game.toFen(),
    flatMovesString: moves.join("-"),
    status: "surrendered",
    timer: { state: "idle" },
  };
  return {
    ...pair(),
    hostMatch: match,
    guestMatch: {
      ...match,
      color: "black",
      emojiId: 2,
      flatMovesString: "",
      status: "active",
    },
  };
}

/** @param {HistoricalPair} value */
function verifiedGame(value) {
  const trusted = getTrustedGameFromMatchPair(value);
  assert.ok(trusted);
  return trusted.gameModel;
}

test("short takeback history adopts refreshed archive cosmetics without replacing equal gameplay", async () => {
  const seed = takebackPair();
  /** @type {Pair} */
  const archived = {
    ...seed,
    hostMatch: { ...seed.hostMatch, emojiId: 7 },
    guestMatch: { ...seed.guestMatch, emojiId: 1001, aura: "rainbow" },
  };
  const selectedGame = verifiedGame(seed);
  const refreshedGame = verifiedGame(archived);
  assert.equal(selectedGame.trackingEntries.length, 1);
  assert.equal(countRecordedMovesInHistoricalPair(seed), 4);
  let reads = 0;
  const h = harness(
    async () => (++reads === 1 ? null : archived),
    (value) => (value === seed ? selectedGame : refreshedGame),
  );
  h.provisional(seed);

  assert.equal(await h.navigate(seed.matchId), true);
  assert.equal(h.loads(), 2);
  assert.deepEqual(h.retryWaits, [250]);
  assert.deepEqual(h.displayed(), archived);
  assert.equal(h.displayedGame(), selectedGame);
  assert.equal(h.cached(seed.matchId), archived);
  assert.equal(h.timers.length, 0);
});

test("short takeback history still selects a refreshed model with more gameplay", async () => {
  const seed = takebackPair();
  const selectedGame = verifiedGame(seed);
  const refreshedGame = verifiedGame(seed);
  const move = "l10,5;l9,4";
  assert.equal(refreshedGame.playFen(move).kind, "complete");
  /** @type {Pair} */
  const archived = {
    ...seed,
    hostMatch: {
      ...seed.hostMatch,
      emojiId: 7,
      fen: refreshedGame.toFen(),
      flatMovesString: `${seed.hostMatch.flatMovesString}-${move}`,
    },
  };
  assert.equal(refreshedGame.trackingEntries.length, 2);
  let reads = 0;
  const h = harness(
    async () => (++reads === 1 ? null : archived),
    (value) => (value === seed ? selectedGame : refreshedGame),
  );
  h.provisional(seed);

  assert.equal(await h.navigate(seed.matchId), true);
  assert.equal(h.displayed(), archived);
  assert.equal(h.displayedGame(), refreshedGame);
  assert.equal(h.timers.length, 0);
});

test("short takeback history remains provisional when the archive is absent or fails", async () => {
  for (const unavailable of [null, new Error("archive-unavailable")]) {
    const seed = takebackPair();
    const selectedGame = verifiedGame(seed);
    let reads = 0;
    const h = harness(
      async () => {
        if (++reads > 1 && unavailable) throw unavailable;
        return null;
      },
      () => selectedGame,
    );
    h.provisional(seed);

    assert.equal(await h.navigate(seed.matchId), true);
    assert.equal(h.loads(), 2);
    assert.equal(h.displayed(), seed);
    assert.equal(h.displayedGame(), selectedGame);
    assert.equal(h.cached(seed.matchId), seed);
    assert.equal(h.timers.length, 1);
  }
});

test("instant provisional history retries archival and refreshes frozen cosmetics without replacing gameplay", async () => {
  let ready = false;
  /** @type {Pair} */
  const archived = {
    ...pair(1001),
    hostMatch: canonicalMatch({
      emojiId: 1001,
      aura: "rainbow",
      fen: "archived-rating-host",
    }),
  };
  const h = harness(async () => (ready ? archived : null));
  const seed = pair();
  h.provisional(seed);
  assert.equal(h.select(seed), true);
  assert.equal(h.state().context.boardViewMode, "historicalView");
  assert.equal(required(h.timers[0]).delay, 250);
  await h.runTimer();
  assert.equal(required(h.timers[0]).delay, 3000);
  ready = true;
  await h.runTimer();
  assert.equal(h.timers.length, 0);
  assert.equal(h.loads(), 2);
  assert.equal(h.paints(), 2);
  assert.deepEqual(required(h.displayed()).hostMatch, {
    ...seed.hostMatch,
    emojiId: 1001,
    aura: "rainbow",
  });
  assert.deepEqual(h.cached("invite"), archived);
});

test("confirming a spectator's flipped archive preserves the selected move and a pending switch", async () => {
  const seed = { ...pair(), ...canonicalScoreMatchPair({ completed: false }) };
  const confirmed = {
    ...pair(),
    ...canonicalScoreMatchPair({ hostColor: "black" }),
  };
  const next = deferred();
  const h = harness(
    async (id) => (id === seed.matchId ? confirmed : next.promise),
    verifiedGame,
  );
  const view = h.session.boardView;
  h.session.transition({ mode: "spectator" });
  h.provisional(seed);
  assert.equal(h.select(seed), true);
  const live = new Game();
  assert.equal(view.selectMove(live, 1), true);
  const pinned = view.displayedGame(live);
  view.flipOrigin = false;
  h.display.flipped = true;
  view.chooseRematchView("invite3", "archive");
  const switching = h.navigate("invite1");
  await h.runTimer();
  assert.deepEqual(h.displayedGame()?.scores, { white: 3, black: 5 });
  assert.equal(h.displayed()?.hostMatch?.color, "black");
  assert.equal(view.historySelection, 1);
  assert.equal(view.displayedGame(live), pinned);
  assert.equal(view.rematchChoiceFor("invite3"), "archive");
  assert.equal(view.flipOrigin, true);
  assert.deepEqual(h.display, { flipped: false, boards: 2, wagers: 2 });
  next.resolve({ ...seed, matchId: "invite1" });
  assert.equal(await switching, true);
  assert.equal(view.displayedMatchId, "invite1");
});

test("confirmation corrects a selected move even when both histories reach the same final position", async () => {
  const opening = (column = 4) =>
    whiteOpening([`l10,5;l9,${column}`, `l9,${column};l8,5`]);
  const live = new Game();
  const seed = {
    ...pair(),
    hostMatch: opening(),
    guestMatch: canonicalMatch({
      color: "black",
      fen: live.toFen(),
      status: "surrendered",
    }),
  };
  const confirmed = { ...seed, hostMatch: opening(5) };
  assert.equal(seed.hostMatch.fen, confirmed.hostMatch.fen);
  const h = harness(async () => confirmed, verifiedGame);
  h.provisional(seed);
  assert.equal(h.select(seed), true);
  const view = h.session.boardView;
  assert.equal(view.selectMove(live, 1), true);
  const original = view.displayedGame(live)?.toFen();
  await h.runTimer();
  assert.equal(view.historySelection, 1);
  assert.notEqual(view.displayedGame(live)?.toFen(), original);
  assert.equal(
    view.displayedGame(live)?.toFen(),
    required(verifiedGame(confirmed).trackingEntries[1]).fen,
  );
});

test("archive completion cannot repaint a different board view", async () => {
  const pending = deferred();
  const h = harness(() => pending.promise);
  h.provisional(pair());
  h.select(pair());
  await h.runTimer();
  assert.equal(h.loads(), 1);
  const paints = h.paints();
  h.leave();
  required(pending.resolve)(pair(1001));
  await flush();
  assert.equal(h.paints(), paints);
  assert.equal(h.timers.length, 0);
});

test("failed history navigation preserves the displayed match's archive refresh", async () => {
  let ready = false;
  const seed = { ...pair(), matchId: "invite1" };
  /** @type {Pair} */
  const archived = {
    ...seed,
    hostMatch: { ...seed.hostMatch, emojiId: 1001, aura: "rainbow" },
  };
  const h = harness(async (/** @type {string} */ matchId) =>
    matchId === seed.matchId && ready ? archived : null,
  );
  h.provisional(seed);
  h.select(seed);
  await h.runTimer();
  assert.equal(required(h.timers[0]).delay, 3000);
  assert.equal(await h.navigate("invite"), false);
  assert.equal(h.displayed(), seed);
  ready = true;
  await h.runTimer();
  assert.deepEqual(h.displayed(), archived);
  assert.equal(h.paints(), 2);
  assert.equal(h.timers.length, 0);
});

test("successful history navigation discards the previous view's pending archive response", async () => {
  const pending = deferred();
  const seed = { ...pair(), matchId: "invite1" };
  const older = pair(7);
  const h = harness(async (/** @type {string} */ matchId) =>
    matchId === seed.matchId ? pending.promise : older,
  );
  h.provisional(seed);
  h.select(seed);
  await h.runTimer();
  assert.equal(await h.navigate(older.matchId), true);
  assert.equal(h.displayed(), older);
  const paints = h.paints();
  required(pending.resolve)({
    ...seed,
    hostMatch: { ...seed.hostMatch, emojiId: 1001 },
  });
  await flush();
  assert.equal(h.displayed(), older);
  assert.equal(h.paints(), paints);
  assert.equal(h.timers.length, 0);
});

test("returning to the same cached historical pair does not revive the previous view's refresh", async () => {
  const pending = deferred();
  const seed = pair();
  const h = harness(() => pending.promise);
  h.provisional(seed);
  h.select(seed);
  await h.runTimer();
  h.leave();
  h.select(seed);
  const paints = h.paints();
  required(pending.resolve)(pair(1001));
  await flush();
  assert.equal(h.displayed(), seed);
  assert.equal(h.paints(), paints);
  await h.runTimer();
  assert.equal(required(required(h.displayed()).hostMatch).emojiId, 1001);
  assert.equal(h.paints(), paints + 1);
  assert.equal(h.timers.length, 0);
});

test("session invalidation stops a queued historical archive refresh before it loads", async () => {
  const h = harness(async () => pair(1001));
  h.provisional(pair());
  h.select(pair());
  const paints = h.paints();
  const queued = h.timers[0];
  h.invalidate();
  required(queued).callback();
  await flush();
  assert.equal(h.loads(), 0);
  assert.equal(h.paints(), paints);
  assert.equal(h.cached("invite"), null);
  assert.equal(h.timers.length, 0);
});
