import { canonicalMatch, required } from "./fixtures/canonicalData.mjs";
import { canonicalScoreMatchPair } from "./fixtures/completedMatchPair.mjs";
import { createTestSession } from "./fixtures/gameSession.mjs";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";
import { Game, Color } from "mons-rules";

registerTypeScriptTestHooks();

const { getTrustedGameFromMatchPair } =
  await import("../src/game/historicalMatchModels.ts");

const { createGameModelController } =
  await import("../src/game/gameplaySession.ts");
const { createBoardInput } = await import("../src/game/boardOrientation.ts");
const { createOnlineRematchControls } =
  await import("../src/game/onlineRematchControls.ts");
const { createMatchHydration } = await import("../src/game/matchHydration.ts");
const { createMatchReplay, createMatchUpdates } =
  await import("../src/game/matchUpdates.ts");

/**
 * @typedef {import("@mons/shared/game-sessions").GameSessionMatch} Match
 * @typedef {import("../src/connection/connectionModels.ts").LiveMatchUpdate["ownChange"]} OwnChange
 * @typedef {Extract<import("mons-rules").InputResolution, {kind: "complete"}>} CompleteOutput
 * @typedef {{gameModel: Game; whiteMovesCount: number; blackMovesCount: number}} TrustedGame
 * @typedef {{receive(match: Match, id?: string): void; receiveBatch(matches: (Match | null)[], id?: string, isActive?: () => boolean, ownChange?: OwnChange): void; receivePlayer(opponent: Match | null, own: Match, ownChange: OwnChange): void; recordProcessedMove(color: Match["color"]): void; game(): Game; counts(): {white: number; black: number}; initialized(): boolean; install(game: Game): void}} ReplayApi
 * @typedef {ReplayApi & {invalidate(matchId?: string): void; installFresh(): void}} ReplayControl
 * @param {{historical?: boolean; connected?: boolean; isWatchOnly?: boolean; onOutput?: (output: CompleteOutput, api: ReplayControl) => void; trustedGame?: TrustedGame}} [options]
 */
function harness({
  historical = false,
  connected = true,
  isWatchOnly = true,
  onOutput,
  trustedGame,
} = {}) {
  let activeMatchId = "match";
  let sessionVersion = 0;
  let popupReloads = 0;
  let wagerUpdates = 0;
  /** @type {Array<string>} */
  const played = [];
  /** @type {string[]} */
  const rendered = [];
  /** @type {Array<{color: Match["color"]; fen: string}>} */
  const surrendered = [];
  /** @type {Array<{matches: readonly Pick<Match, "timer"|"color">[]; id: string}>} */
  const timers = [];
  /** @type {Match["timer"][]} */
  const stashedTimers = [];
  /** @type {Array<{canPlay: boolean; fen: string}>} */
  const contentReady = [];
  const spy = (/** @type {Game} */ game) => {
    const play = required(game).playFen.bind(game);
    required(game).playFen = (input) => {
      played.push(input);
      return play(input);
    };
    return game;
  };
  const noop = () => {};
  const session = createTestSession();
  session.didConnect = connected;
  session.transition({
    mode: isWatchOnly ? "spectator" : "onlinePlayer",
    boardViewMode: historical ? "historicalView" : "activeLive",
  });
  const dependencies = {
    /** @template T @param {() => T} work */
    batchGameControlsUpdates: (work) => work(),
    game: spy(new Game()),
    currentGameVariant: new Game().variant,
    playerSideColor: Color.White,
    session,
    restoreLiveBoardView: noop,
    prepareLiveBoardView: noop,
    playConnectionSound: noop,
    connection: {
      getActiveMatchId: () => activeMatchId,
      sendEndMatchIndicator: () => false,
      getRematchSeriesDescriptor: () => ({
        matches: [{ isActiveMatch: true, isPendingResponse: false }],
      }),
      rematchSeriesEndIsIndicated: () => false,
      isCurrentInviteEventOwned: () => false,
    },
    getSessionGuard: () => {
      const captured = sessionVersion;
      return () => captured === sessionVersion;
    },
    isMoveHistoryPopupOpen: () => false,
    getHistoricalWinnerByTimerColor: () => undefined,
    getHistoricalResignedColor: () => undefined,
    Board: {
      setBoardMetadataDisplaySwapped: noop,
      removeHighlights: noop,
      hideItemSelectionOrConfirmationOverlay: noop,
      setupPlayerId: noop,
      updateEmojiAndAuraIfNeeded: noop,
      stopMonsBoardAsDisplayAnimations: noop,
    },
    ensureBoardViewInvariants: noop,
    applyWagerState: () => wagerUpdates++,
    triggerMoveHistoryPopupReload: () => popupReloads++,
    matchTimers: {
      /** @type {ReturnType<typeof import("../src/game/matchTimerController.ts").createMatchTimerController>["setStash"]} */
      setStash: (_id, _color, timer) => {
        stashedTimers.push(timer);
      },
      update: (
        /** @type {boolean} */ _onConnect,
        /** @type {readonly Pick<Match, "timer"|"color">[]} */ matches,
        /** @type {string} */ id,
      ) => {
        timers.push({ matches, id });
        return matches.some(({ timer }) => timer.state === "finished");
      },
    },
    handleResignStatus: (
      /** @type {boolean} */ onConnect,
      /** @type {Match["color"] | "self"} */ color,
      shouldRenderLiveBoard = true,
    ) => {
      assert.equal(onConnect, false);
      assert.equal(shouldRenderLiveBoard, !historical);
      session.transition({ isGameOver: true });
      surrendered.push({
        color: color === "self" ? dependencies.playerSideColor : color,
        fen: dependencies.game.toFen(),
      });
    },
    /** @returns {import("../src/game/matchHydration.ts").InitialGameHydration} */
    prepareInitialGameHydration: (
      /** @type {Match} */ match,
      /** @type {import("@mons/shared/game-sessions").HistoricalMatchPair} */ pair,
    ) =>
      trustedGame
        ? {
            kind: "trusted",
            pair,
            trustedGame: {
              ...trustedGame,
              gameModel: spy(trustedGame.gameModel),
            },
          }
        : {
            kind: "provisional",
            gameModel: spy(required(Game.fromFen(match.fen))),
          },
    markMainGameContentReady: (/** @type {boolean} */ canPlay) =>
      contentReady.push({ canPlay, fen: api.game().toFen() }),
    showWaitingStateText: noop,
    setEndMatchVisible: noop,
    setAutomoveActionVisible: noop,
    showMoveHistoryButton: noop,
    setInviteLinkActionVisible: noop,
    setAutomatchVisible: noop,
    setBotGameOptionVisible: noop,
    setNavigationListButtonVisible: noop,
    showPrimaryAction: noop,
    updateUndoButtonBasedOnGameState: noop,
    setAutomoveActionEnabled: noop,
    setEndMatchConfirmed: noop,
  };
  const remoteMoveSync = createMatchReplay({
    getGame: () => dependencies.game,
    connection: dependencies.connection,
    getSessionGuard: dependencies.getSessionGuard,
    session,
    onReplayOutput: (output) => {
      assert.equal(output.kind, "complete");
      rendered.push(output.inputFen);
      onOutput?.(output, control);
    },
  });
  const context = Object.assign(
    dependencies,
    { remoteMoveSync },
    createBoardInput(dependencies),
    createOnlineRematchControls(dependencies),
  );
  const model = Object.assign(context, createGameModelController(context));
  const hydration = createMatchHydration(model);
  const updates = createMatchUpdates(
    Object.assign(model, {
      didConnectTo: (
        /** @type {Match} */ _match,
        /** @type {string} */ id,
        /** @type {import("../src/game/matchHydration.ts").InitialGameHydration} */ data,
      ) => hydration.installInitialGameHydration(id, data),
    }),
  );
  let revision = 0;
  /** @type {ReplayApi} */
  const api = {
    receive: (match, id) =>
      api.receiveBatch(match.color === "white" ? [match] : [null, match], id),
    receivePlayer: (opponent, own, ownChange) =>
      api.receiveBatch([opponent, own], "match", () => true, ownChange),
    receiveBatch: (matches, id = "match", isActive = () => true, ownChange) => {
      const [host, guest] = matches;
      updates.didReceiveMatchUpdates(
        {
          snapshot: {
            inviteId: "match",
            matchId: id,
            revision: ++revision,
            hostPlayerId: "host",
            guestPlayerId: "guest",
            hostMatch: host ?? null,
            guestMatch: guest ?? null,
          },
          actorUid: ownChange === undefined ? null : "guest",
          ownChange: ownChange ?? null,
        },
        isActive,
      );
    },
    recordProcessedMove: remoteMoveSync.recordProcessedMove,
    game: () => model.game,
    counts: () => ({
      white: remoteMoveSync.getProcessedCount("white"),
      black: remoteMoveSync.getProcessedCount("black"),
    }),
    initialized: () => remoteMoveSync.hasInitializedBothSides(),
    install: (nextGame) => {
      model.installCurrentGameModel(nextGame);
      remoteMoveSync.setProcessedCounts(0, 0);
      session.transition({ isGameOver: false });
    },
  };
  const control = Object.assign(api, {
    played,
    rendered,
    surrendered,
    timers,
    stashedTimers,
    contentReady,
    isGameOver: () => session.isGameOver,
    popupReloads: () => popupReloads,
    wagerUpdates: () => wagerUpdates,
    invalidate: (matchId = activeMatchId) => {
      activeMatchId = matchId;
      sessionVersion++;
    },
    installFresh: () => api.install(spy(new Game())),
  });
  return control;
}

/**
 * @param {Game} game
 */
function nextMove(game) {
  /** @type {import("mons-rules").Input[]} */
  const inputs = [];
  for (let step = 0; step < 8; step++) {
    const preview = game.preview(inputs);
    if (preview.kind === "complete") {
      const output = game.play(inputs);
      assert.equal(output.kind, "complete");
      return output;
    }
    /** @type {import("mons-rules").Input | undefined} */
    const input =
      preview.kind === "awaiting-start" && preview.positions[0]
        ? { kind: "position", position: preview.positions[0] }
        : preview.kind === "awaiting-input"
          ? preview.options[0]?.input
          : undefined;
    assert.ok(input);
    inputs.push(input);
  }
  assert.fail("no complete legal move");
}

/** @param {Game} game @param {Match["color"]} color @param {string[]} moves @param {Match["status"]} [status] @returns {Match} */
function record(game, color, moves, status = "active") {
  return canonicalMatch({
    version: 2,
    color,
    emojiId: 1,
    aura: "none",
    gameVariant: game.variant,
    fen: game.toFen(),
    flatMovesString: moves.join("-"),
    status,
    timer: { state: "idle" },
  });
}

function threeTurns() {
  const game = new Game();
  /** @type {Record<Match["color"], string[]>} */
  const moves = { white: [], black: [] };
  /** @type {Partial<Record<Match["color"], Match>>} */
  const snapshots = {};
  /** @type {string[]} */
  const ordered = [];
  while (game.turnNumber < 4) {
    const color = game.activeColor;
    const output = nextMove(game);
    moves[color].push(output.inputFen);
    ordered.push(output.inputFen);
    snapshots[color] = record(game, color, moves[color]);
    assert.ok(ordered.length < 40);
  }
  return {
    game,
    moves,
    snapshots: {
      white: required(snapshots.white),
      black: required(snapshots.black),
    },
    ordered,
  };
}

test("one paired revision replays both colors and updates wagers, timers and history once", () => {
  const { game, ordered, snapshots } = threeTurns();
  for (const pair of [
    [snapshots.white, snapshots.black],
    [snapshots.black, snapshots.white],
  ]) {
    const h = harness();
    h.receiveBatch(pair);
    assert.deepEqual(h.played, ordered);
    assert.equal(h.game().toFen(), game.toFen());
    assert.equal(h.wagerUpdates(), 1);
    assert.equal(h.popupReloads(), 1);
    assert.deepEqual(h.timers, [{ matches: pair, id: "match" }]);
  }
});

test("a replaced subscription stops a replay even when the match and session stay the same", () => {
  const { snapshots } = threeTurns();
  let active = true;
  const h = harness({
    onOutput: () => {
      active = false;
    },
  });
  h.receiveBatch([snapshots.white, snapshots.black], "match", () => active);
  assert.equal(h.played.length, 1);
  assert.deepEqual(h.timers, []);
  assert.equal(h.popupReloads(), 0);
});

test("combined snapshots replay the other actor's last move before surrender", () => {
  for (const surrenderedColor of /** @type {const} */ (["white", "black"])) {
    for (const historical of [false, true]) {
      const server = new Game();
      /** @type {Record<Match["color"], string[]>} */
      const moves = { white: [], black: [] };
      while (server.activeColor === surrenderedColor) {
        moves[surrenderedColor].push(nextMove(server).inputFen);
      }
      const before = {
        white: record(server, "white", moves.white),
        black: record(server, "black", moves.black),
      };
      const movingColor = server.activeColor;
      moves[movingColor].push(nextMove(server).inputFen);
      const moving = record(server, movingColor, moves[movingColor]);
      /** @type {Match} */
      const surrendered = {
        ...before[surrenderedColor],
        status: "surrendered",
      };
      for (const batch of [
        [surrendered, moving],
        [moving, surrendered],
      ]) {
        const h = harness({ historical });
        h.receive(before.white);
        h.receive(before.black);
        h.receiveBatch(batch);
        assert.equal(h.game().toFen(), server.toFen());
        assert.deepEqual(h.counts(), {
          white: moves.white.length,
          black: moves.black.length,
        });
        assert.ok(h.surrendered.length > 0);
        assert.ok(
          h.surrendered.every(
            (/** @type {{ fen: string; }} */ value) =>
              value.fen === server.toFen(),
          ),
        );
      }
    }
  }
});

test("combined snapshots stop when replay changes the session", () => {
  const fixture = threeTurns();
  const h = harness({
    onOutput: (_output, current) => current.invalidate("other-match"),
  });
  h.receiveBatch([fixture.snapshots.white, fixture.snapshots.black]);
  assert.equal(h.played.length, 1);
  assert.equal(h.surrendered.length, 0);
  const inactive = harness();
  inactive.receiveBatch(
    [fixture.snapshots.white, fixture.snapshots.black],
    "match",
    () => false,
  );
  assert.equal(inactive.played.length, 0);
});

test("cumulative snapshots drain both colors across three turns in either arrival order", () => {
  const fixture = threeTurns();
  assert.deepEqual(
    { white: fixture.moves.white.length, black: fixture.moves.black.length },
    { white: 12, black: 6 },
  );
  for (const colors of /** @type {const} */ ([
    ["white", "black"],
    ["black", "white"],
  ])) {
    const h = harness();
    h.receive(fixture.snapshots[colors[0]]);
    assert.notEqual(h.game().toFen(), fixture.game.toFen());
    h.receive(fixture.snapshots[colors[1]]);
    assert.equal(h.game().toFen(), fixture.game.toFen());
    assert.deepEqual(h.played, fixture.ordered);
    assert.deepEqual(h.counts(), { white: 12, black: 6 });
  }
});

test("a combined update replays only the suffix after local play from either side", () => {
  const { game, ordered, snapshots } = threeTurns();
  for (const actor of /** @type {const} */ (["white", "black"])) {
    const opponent = actor === "white" ? "black" : "white";
    for (const historical of [true, false]) {
      const h = harness({ historical, isWatchOnly: false });
      const local = h.game();
      if (local.activeColor !== actor) h.receive(snapshots[opponent]);
      assert.equal(local.activeColor, actor);
      const move = required(ordered[h.played.length]);
      assert.equal(local.playFen(move).kind, "complete");
      h.recordProcessedMove(actor);
      const remaining = ordered.slice(h.played.length);
      const reloads = h.popupReloads();
      h.played.length = 0;
      h.rendered.length = 0;
      h.receivePlayer(snapshots[opponent], snapshots[actor], "advanced");
      h.receive(snapshots[opponent]);
      assert.deepEqual(h.played, remaining);
      assert.deepEqual(h.rendered, historical ? [] : remaining);
      assert.equal(h.popupReloads(), reloads + 1);
      assert.equal(h.game().toFen(), game.toFen());
    }
  }
});

test("batched moves and takebacks replay every input even when the final FEN is unchanged", () => {
  const game = new Game();
  const originalFen = game.toFen();
  const moves = [nextMove(game).inputFen, nextMove(game).inputFen];
  moves.push(game.takeback().inputFen, game.takeback().inputFen);
  assert.deepEqual(moves.slice(-2), ["z", "z"]);
  assert.equal(game.toFen(), originalFen);
  const h = harness();
  h.receive(record(game, "white", moves));
  assert.deepEqual(h.played, moves);
  assert.deepEqual(h.rendered, moves);
  assert.equal(h.game().toFen(), originalFen);
  assert.deepEqual(h.counts(), { white: 4, black: 0 });
});

test("duplicate and stale snapshots never replay inputs or replace a longer pending prefix", () => {
  const fixture = threeTurns();
  const h = harness();
  h.receive(fixture.snapshots.white);
  assert.equal(h.played.length, 5);
  h.receive({
    ...fixture.snapshots.white,
    flatMovesString: fixture.moves.white.slice(0, 2).join("-"),
  });
  h.receive(fixture.snapshots.black);
  h.receive(fixture.snapshots.white);
  h.receive(fixture.snapshots.black);
  assert.deepEqual(h.played, fixture.ordered);
  assert.equal(h.game().toFen(), fixture.game.toFen());
});

test("divergent history cannot replace already buffered inputs", () => {
  const fixture = threeTurns();
  const h = harness();
  h.receive(fixture.snapshots.white);
  h.receive({
    ...fixture.snapshots.white,
    flatMovesString: `${fixture.moves.white[0]}-invalid`,
  });
  h.receive(fixture.snapshots.black);
  assert.deepEqual(h.played, fixture.ordered);
  assert.equal(h.game().toFen(), fixture.game.toFen());
});

test("surrender waits for buffered histories to finish across colors", () => {
  const fixture = threeTurns();
  const h = harness();
  h.receive({ ...fixture.snapshots.black, status: "surrendered" });
  h.receive(fixture.snapshots.black);
  assert.deepEqual(h.surrendered, []);
  h.receiveBatch([fixture.snapshots.white, fixture.snapshots.black]);
  assert.deepEqual(h.played, fixture.ordered);
  assert.deepEqual(h.surrendered, [
    { color: "black", fen: fixture.game.toFen() },
  ]);
});

for (const result of ["timer victory", "surrender"]) {
  test(`a player's ${result} waits for a missing or stale opponent history`, () => {
    const { game, moves, snapshots } = threeTurns();
    moves.black.push(nextMove(game).inputFen);
    const first = record(game, "black", moves.black);
    moves.black.push(nextMove(game).inputFen);
    const latest = record(game, "black", moves.black);
    const ending =
      result === "surrender"
        ? canonicalMatch({ ...snapshots.white, status: "surrendered" })
        : canonicalMatch({ ...snapshots.white, timer: { state: "finished" } });
    for (const historical of [false, true]) {
      for (const incomplete of [null, snapshots.black]) {
        const h = harness({ historical, isWatchOnly: false });
        h.receivePlayer(first, snapshots.white, "advanced");
        assert.equal(h.game().toFen(), first.fen);
        h.timers.length = 0;
        h.stashedTimers.length = 0;
        h.receivePlayer(incomplete, ending, "updated");
        assert.deepEqual(h.surrendered, []);
        assert.deepEqual(h.timers, []);
        assert.deepEqual(h.stashedTimers, []);
        h.receivePlayer(latest, ending, null);
        assert.equal(h.game().toFen(), latest.fen);
        if (result === "surrender") {
          assert.deepEqual(h.surrendered, [
            { color: "white", fen: latest.fen },
          ]);
        } else {
          assert.deepEqual(h.timers, [
            { matches: [latest, ending], id: "match" },
          ]);
        }
      }
    }
  });
}

test("a player's timer victory waits for buffered moves to drain before resolving", () => {
  const { game, snapshots, ordered } = threeTurns();
  const own = canonicalMatch({
    ...snapshots.white,
    timer: { state: "finished" },
  });
  const h = harness({ isWatchOnly: false });
  h.receivePlayer(record(new Game(), "black", []), own, "advanced");
  assert.equal(h.game().turnNumber, 2);
  assert.deepEqual(h.stashedTimers, []);
  assert.deepEqual(h.timers, []);
  h.receivePlayer(snapshots.black, own, null);
  assert.deepEqual(h.played, ordered);
  assert.equal(h.game().toFen(), game.toFen());
  assert.deepEqual(h.timers, [
    { matches: [snapshots.black, own], id: "match" },
  ]);
});

test("a running player timer is stashed until the opponent history arrives", () => {
  const { game, snapshots, moves } = threeTurns();
  const h = harness({ isWatchOnly: false });
  h.receivePlayer(snapshots.black, snapshots.white, "advanced");
  h.timers.length = 0;
  const own = canonicalMatch({
    ...snapshots.white,
    timer: {
      state: "running",
      turnNumber: game.turnNumber,
      deadlineAtMs: 90_000,
    },
  });
  h.receivePlayer(null, own, "updated");
  assert.deepEqual(h.stashedTimers, [own.timer]);
  assert.deepEqual(h.timers, []);
  moves.black.push(nextMove(game).inputFen);
  const opponent = record(game, "black", moves.black);
  h.receivePlayer(opponent, own, null);
  assert.equal(h.game().toFen(), opponent.fen);
  assert.deepEqual(h.stashedTimers, [own.timer]);
  assert.deepEqual(h.timers, [{ matches: [opponent], id: "match" }]);
});

test("opponent moves do not republish the player's unchanged idle timer", () => {
  const { game, snapshots, moves } = threeTurns();
  const h = harness({ isWatchOnly: false });
  h.receivePlayer(snapshots.black, snapshots.white, "advanced");
  h.timers.length = 0;
  h.stashedTimers.length = 0;
  moves.black.push(nextMove(game).inputFen);
  const opponent = record(game, "black", moves.black);
  h.receivePlayer(opponent, snapshots.white, null);
  assert.deepEqual(h.stashedTimers, []);
  assert.deepEqual(h.timers, [{ matches: [opponent], id: "match" }]);
});

test("spectators wait for both histories before resolving a timer victory or surrender", () => {
  const game = new Game();
  const black = record(game, "black", []);
  const moves = [nextMove(game).inputFen];
  const first = record(game, "white", moves);
  moves.push(nextMove(game).inputFen);
  const white = record(game, "white", moves);
  for (const historical of [false, true]) {
    for (const ending of [
      canonicalMatch({ ...black, status: "surrendered" }),
      canonicalMatch({ ...black, timer: { state: "finished" } }),
    ]) {
      const h = harness({ historical });
      h.receiveBatch([first, black]);
      h.timers.length = 0;
      h.receive(ending);
      h.receiveBatch([record(new Game(), "white", []), ending]);
      assert.deepEqual(h.surrendered, []);
      assert.deepEqual(h.timers, []);
      assert.deepEqual(h.stashedTimers, []);
      h.receiveBatch([white, ending]);
      assert.equal(h.game().toFen(), game.toFen());
      if (ending.status === "surrendered") {
        assert.deepEqual(h.surrendered, [
          { color: "black", fen: game.toFen() },
        ]);
      } else {
        assert.deepEqual(h.timers, [{ matches: [white, ending], id: "match" }]);
      }
    }
  }
});

test("a spectator timer waits for all moves even when both records are present", () => {
  const { game, snapshots, ordered } = threeTurns();
  const white = canonicalMatch({
    ...snapshots.white,
    timer: { state: "finished" },
  });
  for (const historical of [false, true]) {
    const h = harness({ historical });
    h.receiveBatch([white, record(new Game(), "black", [])]);
    assert.equal(h.game().turnNumber, 2);
    assert.deepEqual(h.stashedTimers, []);
    assert.deepEqual(h.timers, []);
    h.receiveBatch([white, snapshots.black]);
    assert.deepEqual(h.played, ordered);
    assert.equal(h.game().toFen(), game.toFen());
    assert.deepEqual(h.timers, [
      { matches: [white, snapshots.black], id: "match" },
    ]);
  }
});

test("historical view updates the live model without rendering each remote input", () => {
  const fixture = threeTurns();
  const h = harness({ historical: true });
  h.receive(fixture.snapshots.white);
  h.receive(fixture.snapshots.black);
  assert.equal(h.game().toFen(), fixture.game.toFen());
  assert.deepEqual(h.played, fixture.ordered);
  assert.deepEqual(h.rendered, []);
  assert.equal(h.popupReloads(), 2);
});

test("session changes during rendering stop the replay before touching the new session", () => {
  const fixture = threeTurns();
  const h = harness({
    onOutput: (_output, api) => api.invalidate("new-match"),
  });
  h.receive(fixture.snapshots.white);
  assert.equal(h.played.length, 1);
  assert.deepEqual(h.counts(), { white: 1, black: 0 });
  assert.deepEqual(h.timers, []);
  h.receive(fixture.snapshots.black);
  assert.equal(h.played.length, 1);
});

test("installing a recovered game clears old buffered histories before new snapshots arrive", () => {
  const fixture = threeTurns();
  const h = harness();
  h.receive(fixture.snapshots.white);
  assert.equal(h.played.length, 5);
  h.installFresh();
  h.played.length = 0;
  h.receive(fixture.snapshots.black);
  assert.deepEqual(h.played, []);
  h.receive(fixture.snapshots.white);
  assert.deepEqual(h.played, fixture.ordered);
});

test("a model replacement during rendering stops replay and stale timer handling", () => {
  const fixture = threeTurns();
  const h = harness({ onOutput: (_output, api) => api.installFresh() });
  h.receive(fixture.snapshots.white);
  assert.equal(h.played.length, 1);
  assert.equal(h.game().toFen(), new Game().toFen());
  assert.deepEqual(h.counts(), { white: 0, black: 0 });
  assert.deepEqual(h.timers, []);
});

test("a provisional initial snapshot seeds processed counts and is not replayed again", () => {
  const game = new Game();
  const moves = [nextMove(game).inputFen];
  const initial = record(game, "white", moves);
  const h = harness({ connected: false });
  assert.deepEqual(h.contentReady, []);
  h.receive(initial);
  h.receive(initial);
  assert.deepEqual(h.contentReady, [{ canPlay: false, fen: initial.fen }]);
  assert.deepEqual(h.played, []);
  assert.deepEqual(h.counts(), { white: 1, black: 0 });
  moves.push(nextMove(game).inputFen, game.takeback().inputFen);
  h.receive(record(game, "white", moves));
  assert.deepEqual(h.played, moves.slice(1));
  assert.equal(h.game().toFen(), game.toFen());
});

test("an invalid input stops the bounded replay without advancing its cursor", () => {
  const game = new Game();
  const h = harness();
  h.receive(record(game, "white", ["invalid", "z"]));
  assert.deepEqual(h.played, ["invalid"]);
  assert.deepEqual(h.counts(), { white: 0, black: 0 });
  assert.equal(h.game().toFen(), game.toFen());
});

test("trusted hydration seeds both move counts and never replays the verified snapshot", () => {
  const fixture = threeTurns();
  const h = harness({
    connected: false,
    trustedGame: {
      gameModel: fixture.game,
      whiteMovesCount: fixture.moves.white.length,
      blackMovesCount: fixture.moves.black.length,
    },
  });
  h.receiveBatch([fixture.snapshots.white, fixture.snapshots.black]);
  h.receiveBatch([fixture.snapshots.black, fixture.snapshots.white]);
  assert.equal(h.game(), fixture.game);
  assert.deepEqual(h.played, []);
  assert.deepEqual(h.counts(), { white: 12, black: 6 });
  assert.equal(h.initialized(), true);
});

test("restoring a scored game sets its result without replaying the winning move", () => {
  for (const completed of [true, false]) {
    const pair = canonicalScoreMatchPair({ completed });
    const trustedGame = required(
      getTrustedGameFromMatchPair(
        {
          matchId: "match",
          hostPlayerId: "host",
          guestPlayerId: "guest",
          ...pair,
        },
        (fen) => (typeof fen === "string" ? (Game.fromFen(fen) ?? null) : null),
      ),
    );
    for (const isWatchOnly of [true, false]) {
      const h = harness({ connected: false, trustedGame, isWatchOnly });
      h.receiveBatch([pair.hostMatch, pair.guestMatch]);
      assert.equal(h.isGameOver(), completed);
      assert.equal(
        required(h.contentReady[0]).canPlay,
        !completed && !isWatchOnly,
      );
      assert.deepEqual(h.played, []);
      assert.deepEqual(h.rendered, []);
    }
  }
});

test("trusted hydration initializes both sides even when their histories are empty", () => {
  const game = new Game();
  const h = harness({
    connected: false,
    trustedGame: {
      gameModel: game,
      whiteMovesCount: 0,
      blackMovesCount: 0,
    },
  });
  h.receive(record(game, "white", []));
  assert.deepEqual(h.counts(), { white: 0, black: 0 });
  assert.equal(h.initialized(), true);
  assert.deepEqual(h.played, []);
});
