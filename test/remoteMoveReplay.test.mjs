import { canonicalMatch, required } from "./fixtures/canonicalData.mjs";
import { canonicalScoreMatchPair } from "./fixtures/completedMatchPair.mjs";
import { createTestSession, showTestArchive } from "./fixtures/gameSession.mjs";
import {
  harness as inviteSession,
  response,
  settle,
  snapshot,
} from "./fixtures/inviteSession.ts";
import {
  MoveJournalStore,
  moveDeliveryStorageKey,
} from "../src/connection/moveJournal.ts";
import { resignationOutcome } from "../src/game/roundResult.ts";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";
import { isHistoricalMatchPair } from "@mons/shared/game-sessions";
import { resolveMatchOutcome } from "@mons/shared/match-protocol";
import { Game, Color, resolveMatch } from "mons-rules";

registerTypeScriptTestHooks();

const {
  getTrustedGameFromMatchPair,
  buildArchivedRound,
  getHistoricalResignedColor,
  getHistoricalWinnerByTimerColor,
} = await import("../src/game/historicalMatchModels.ts");
const { classifyTransitionHistoricalMatchPair, getHistoricalMatchScore } =
  await import("../cloud/workers/api/src/historicalMatches.ts");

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
 * @typedef {import("@mons/shared/game-sessions").HistoricalMatchPair} Pair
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
  let completions = 0;
  let wagerUpdates = 0;
  let cancelledClaims = 0;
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
  if (historical) showTestArchive(session);
  session.admitOnlineBoard(isWatchOnly ? "spectator" : "onlinePlayer");
  if (connected) {
    session.beginConnection(true);
    session.completeConnection();
  }
  const dependencies = {
    /** @template T @param {() => T} work */
    batchGameControlsUpdates: (work) => work(),
    game: spy(new Game()),
    currentGameVariant: new Game().variant,
    playerSideColor: Color.White,
    session,
    restoreLiveBoardView: noop,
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
    getHistoricalResignedColor: (
      /** @type {string} */ _id,
      /** @type {Pair} */ pair,
    ) => getHistoricalResignedColor(pair, null),
    Board: {
      setBoardMetadataDisplaySwapped: noop,
      removeHighlights: noop,
      hideItemSelectionOrConfirmationOverlay: noop,
      setupPlayerId: noop,
      updateEmojiAndAuraIfNeeded: noop,
      stopMonsBoardAsDisplayAnimations: noop,
    },
    finishOnlineMatch: () => completions++,
    applyWagerState: () => wagerUpdates++,
    triggerMoveHistoryPopupReload: () => popupReloads++,
    matchTimers: {
      cancelVictoryClaim: () => cancelledClaims++,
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
        const winner = matches.find(({ timer }) => timer.state === "finished");
        if (winner && session.boardView.isLiveRound && !session.isGameOver) {
          session.finishRound({ reason: "timer", winner: winner.color });
        }
        return !!winner;
      },
    },
    handleResignStatus: (
      /** @type {boolean} */ onConnect,
      /** @type {Match["color"] | "self"} */ color,
    ) => {
      assert.equal(onConnect, false);
      const loser = color === "self" ? dependencies.playerSideColor : color;
      session.finishRound(resignationOutcome(loser));
      surrendered.push({
        color: loser,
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
      session.resetRound();
    },
  };
  const control = Object.assign(api, {
    session,
    didReceiveMatchUpdates: updates.didReceiveMatchUpdates,
    cancelledClaims: () => cancelledClaims,
    repair: (/** @type {Pair} */ pair) =>
      updates.didReceiveMatchUpdates(
        {
          snapshot: { ...pair, inviteId: pair.matchId, revision: ++revision },
          actorUid: isWatchOnly ? null : "guest",
          ownChange: null,
          confirmedResult: true,
          replay: {
            kind: "repair",
            game: required(getTrustedGameFromMatchPair(pair)),
          },
        },
        () => true,
      ),
    played,
    rendered,
    surrendered,
    timers,
    stashedTimers,
    contentReady,
    isGameOver: () => session.isGameOver,
    popupReloads: () => popupReloads,
    completions: () => completions,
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

for (const result of ["surrender", "timer", "score"]) {
  test(`a connected player replaces a provisional move with a verified ${result} without replay effects`, () => {
    const pair = {
      matchId: "match",
      hostPlayerId: "host",
      guestPlayerId: "guest",
      ...canonicalScoreMatchPair({ completed: result !== "score" }),
    };
    const h = harness({
      connected: false,
      isWatchOnly: false,
      trustedGame: required(getTrustedGameFromMatchPair(pair)),
    });
    h.receivePlayer(pair.hostMatch, pair.guestMatch, null);
    assert.equal(h.isGameOver(), result !== "score");
    assert.equal(
      h.session.roundResult.kind,
      result === "score" ? "playing" : "provisional",
    );
    if (result === "score") {
      assert.equal(h.game().playFen("l1,9;l0,8").kind, "complete");
      h.recordProcessedMove("black");
    }
    const corrected = {
      ...pair,
      ...canonicalScoreMatchPair({ completed: result === "score" }),
    };
    if (result === "surrender") corrected.guestMatch.status = "surrendered";
    if (result === "timer") corrected.hostMatch.timer = { state: "finished" };
    assert.equal(h.repair(corrected), true);
    assert.deepEqual(h.session.roundResult, {
      kind: "finished",
      outcome: {
        reason: result === "surrender" ? "resignation" : result,
        winner: result === "score" ? Color.Black : Color.White,
      },
      animateWager: false,
    });
    assert.equal(h.game().toFen(), corrected.guestMatch.fen);
    assert.deepEqual(h.counts(), {
      white: corrected.hostMatch.flatMovesString.split("-").length,
      black: corrected.guestMatch.flatMovesString.split("-").length,
    });
    assert.equal(h.game().winner, result === "score" ? Color.Black : undefined);
    assert.equal(
      h.session.resignedColor,
      result === "surrender" ? Color.Black : undefined,
    );
    assert.equal(
      h.session.winnerByTimerColor,
      result === "timer" ? Color.White : undefined,
    );
    assert.equal(h.cancelledClaims(), 1);
    assert.equal(h.contentReady.length, 1);
    assert.equal(h.completions(), 0);
    assert.deepEqual(h.rendered, []);
    assert.deepEqual(h.surrendered, []);
  });
}

test("repairing a spectator's live round preserves the selected archive and its move", () => {
  const h = harness({ historical: true });
  const view = h.session.boardView;
  view.showArchive({ ...required(view.archive), game: threeTurns().game });
  assert.equal(view.selectMove(h.game(), 1), true);
  const selected = view.displayedGame(h.game());
  const pair = {
    matchId: "match",
    hostPlayerId: "host",
    guestPlayerId: "guest",
    ...canonicalScoreMatchPair(),
  };
  assert.equal(h.repair(pair), true);
  assert.equal(h.game().winner, Color.Black);
  assert.equal(view.historySelection, 1);
  assert.equal(view.displayedGame(h.game()), selected);
  assert.deepEqual(h.rendered, []);
  assert.equal(h.wagerUpdates(), 0);
  assert.equal(h.completions(), 0);
});

for (const hostColor of [Color.White, Color.Black]) {
  /** @param {Match} white @param {Match} black */
  const archivePair = (white, black) => ({
    matchId: "invite",
    hostPlayerId: "host",
    guestPlayerId: "guest",
    hostMatch: hostColor === Color.White ? white : black,
    guestMatch: hostColor === Color.Black ? white : black,
  });

  const opposite = hostColor === Color.White ? Color.Black : Color.White;

  /** @param {ReturnType<typeof archivePair>} archive */
  function checkedArchive(archive) {
    const round = required(buildArchivedRound(archive, opposite));
    assert.equal(round.recoveredHostColor, hostColor);
    assert.equal(round.pair.hostMatch?.color, hostColor);
    assert.equal(round.pair.guestMatch?.color, opposite);
    assert.deepEqual(getHistoricalMatchScore(archive), {
      ...round.game.scores,
      hostColor,
    });
    return round;
  }

  test(`the verified ${hostColor} host seat overrides the series even before the first move`, () => {
    const game = new Game();
    const archive = archivePair(
      record(game, Color.White, [], "surrendered"),
      record(game, Color.Black, []),
    );
    const round = checkedArchive(archive);
    assert.deepEqual(round.game.scores, { white: 0, black: 0 });
    assert.equal(getHistoricalResignedColor(round.pair, opposite), Color.White);
  });

  test(`a partial archive cannot show the same ${hostColor} player surrendering and winning on time`, () => {
    const { hostMatch: white, guestMatch: black } = canonicalScoreMatchPair({
      completed: false,
    });
    const pair = archivePair(white, black);
    const player = pair.hostMatch;
    player.status = "surrendered";
    player.timer = { state: "finished" };
    for (const archive of [
      { ...pair, guestMatch: null },
      { ...pair, hostMatch: null, guestMatch: player },
    ]) {
      assert.ok(isHistoricalMatchPair(archive));
      assert.equal(buildArchivedRound(archive, opposite), null);
      assert.equal(getHistoricalMatchScore(archive), null);
    }
  });

  test(`the ${hostColor} host seat and final score survive stale positions and truncated moves`, () => {
    const { hostMatch: white, guestMatch: black } = canonicalScoreMatchPair();
    const pair = archivePair(white, black);
    const final = required(getTrustedGameFromMatchPair(pair)).gameModel;
    const start = new Game().toFen();
    const stale = archivePair(
      { ...white, fen: start },
      { ...black, fen: start },
    );
    const movesOnly = archivePair({ ...white, fen: "" }, { ...black, fen: "" });
    const truncated = archivePair(
      { ...white, fen: black.fen },
      {
        ...black,
        flatMovesString: black.flatMovesString
          .split("-")
          .slice(0, -1)
          .join("-"),
      },
    );
    assert.equal(classifyTransitionHistoricalMatchPair(pair).status, "ready");
    for (const archive of [pair, stale, movesOnly, truncated]) {
      const { game } = checkedArchive(archive);
      assert.equal(game.toFen(), final.toFen());
      assert.deepEqual(game.scores, { white: 3, black: 5 });
      if (archive !== truncated)
        assert.deepEqual(game.trackingEntries, final.trackingEntries);
      if (archive !== pair) {
        assert.equal(getTrustedGameFromMatchPair(archive), null);
        assert.equal(
          classifyTransitionHistoricalMatchPair(archive).status,
          "unavailable",
        );
      }
    }
  });

  test(`only the loser's surplus moves can follow a verified win with a ${hostColor} host`, () => {
    const { hostMatch: white, guestMatch: black } = canonicalScoreMatchPair();
    const final = required(
      getTrustedGameFromMatchPair(archivePair(white, black)),
    );
    const loser = {
      ...white,
      flatMovesString: white.flatMovesString + "-l3,4;l2,3-unused",
    };
    const pair = archivePair(loser, black);
    const settled = resolveMatchOutcome(pair.hostMatch, pair.guestMatch, {
      Game,
      resolveMatch,
    });
    assert.equal(
      settled.winner,
      hostColor === Color.Black ? "player" : "opponent",
    );
    const live = required(getTrustedGameFromMatchPair(pair));
    assert.equal(live.gameModel.toFen(), black.fen);
    assert.equal(live.gameModel.historyVerified, true);
    assert.deepEqual(
      live.gameModel.trackingEntries,
      final.gameModel.trackingEntries,
    );
    assert.equal(live.whiteMovesCount, final.whiteMovesCount + 2);
    assert.equal(live.blackMovesCount, final.blackMovesCount);
    assert.deepEqual(
      checkedArchive(pair).game.trackingEntries,
      final.gameModel.trackingEntries,
    );
    assert.equal(classifyTransitionHistoricalMatchPair(pair).status, "ready");

    for (const invalid of [
      archivePair(loser, {
        ...black,
        flatMovesString: black.flatMovesString + "-unused",
      }),
      archivePair({ ...loser, fen: black.fen }, { ...black, fen: white.fen }),
      archivePair(loser, { ...black, status: "surrendered" }),
    ]) {
      assert.equal(getTrustedGameFromMatchPair(invalid), null);
      assert.equal(
        classifyTransitionHistoricalMatchPair(invalid).status,
        "unavailable",
      );
    }
  });

  test(`a truncated replay with a ${hostColor} host keeps the only playable variant`, () => {
    const { hostMatch: white, guestMatch: black } = canonicalScoreMatchPair();
    const opening = white.flatMovesString.split("-").slice(0, 5);
    const reply = black.flatMovesString.split("-").slice(0, 6);
    const other = new Game({ variant: "SwappedManaRows" });
    for (const move of [...opening, ...reply.slice(0, -1)])
      assert.equal(other.playFen(move).kind, "complete");
    assert.equal(other.playFen(required(reply.at(-1))).kind, "invalid");
    const archive = archivePair(
      record(other, Color.White, opening, "surrendered"),
      { ...black, flatMovesString: reply.join("-") },
    );
    assert.equal(checkedArchive(archive).game.toFen(), black.fen);
    assert.equal(getTrustedGameFromMatchPair(archive), null);
    assert.equal(
      classifyTransitionHistoricalMatchPair(archive).status,
      "unavailable",
    );
  });

  test(`opposing saved winners with no moves are omitted with a ${hostColor} host`, () => {
    const { hostMatch: white, guestMatch: black } = canonicalScoreMatchPair();
    white.fen = black.fen.replace(/^3 5 /, "5 3 ");
    white.flatMovesString = black.flatMovesString = "";
    assert.equal(Game.fromFen(white.fen)?.winner, Color.White);
    assert.equal(Game.fromFen(black.fen)?.winner, Color.Black);
    const archive = archivePair(white, black);
    assert.equal(buildArchivedRound(archive), null);
    assert.equal(getHistoricalMatchScore(archive), null);
  });

  test(`a missing final turn cannot rewind a saved archive win with a ${hostColor} host`, () => {
    const { hostMatch: white, guestMatch: black } = canonicalScoreMatchPair();
    const earlier = required(Game.fromFen(white.fen));
    const blackMoves = black.flatMovesString.split("-").slice(0, -3);
    assert.equal(
      earlier.verifyHistory({
        white: white.flatMovesString.split("-"),
        black: blackMoves,
      }),
      true,
    );
    assert.deepEqual(earlier.scores, { white: 3, black: 4 });
    const truncated = { ...black, flatMovesString: blackMoves.join("-") };
    const archive = archivePair(white, truncated);
    const { game: restored } = checkedArchive(archive);
    assert.equal(restored.toFen(), black.fen);
    assert.equal(restored.winner, Color.Black);
    assert.equal(
      getTrustedGameFromMatchPair(archive)?.gameModel.winner,
      undefined,
    );
    assert.equal(
      classifyTransitionHistoricalMatchPair(archive).status,
      "unavailable",
    );
  });

  for (const ending of ["surrender", "timer"]) {
    const withoutBlack =
      hostColor === Color.White ? { guestMatch: null } : { hostMatch: null };
    const marker =
      ending === "surrender"
        ? getHistoricalResignedColor
        : getHistoricalWinnerByTimerColor;

    test(`${ending} markers follow the series when the stored ${hostColor} host seat is unverified`, () => {
      const { hostMatch: white, guestMatch: black } = canonicalScoreMatchPair({
        completed: false,
      });
      white.flatMovesString = black.flatMovesString = "";
      if (ending === "surrender") white.status = "surrendered";
      else white.timer = { state: "finished" };
      for (const archive of [
        archivePair({ ...white, fen: "" }, { ...black, fen: "" }),
        archivePair({ ...white, flatMovesString: "invalid" }, black),
        { ...archivePair(white, black), ...withoutBlack },
      ]) {
        assert.ok(isHistoricalMatchPair(archive));
        const original = structuredClone(archive);
        const round = required(buildArchivedRound(archive, opposite));
        assert.equal(round.recoveredHostColor, undefined);
        assert.equal(marker(round.pair, opposite), Color.Black);
        assert.deepEqual(getHistoricalMatchScore(archive), round.game.scores);
        assert.deepEqual(archive, original);
      }
    });

    test(`a saved win cannot override a ${ending} when the ${hostColor} host seat is unverified`, () => {
      const { hostMatch: white, guestMatch: black } = canonicalScoreMatchPair();
      if (ending === "surrender") white.status = "surrendered";
      else black.timer = { state: "finished" };
      for (const flatMovesString of ["", "invalid"]) {
        const archive = archivePair(
          { ...white, flatMovesString },
          { ...black, flatMovesString },
        );
        const round = required(buildArchivedRound(archive, opposite));
        assert.equal(round.recoveredHostColor, undefined);
        assert.equal(round.game.toFen(), white.fen);
        assert.equal(round.game.winner, undefined);
        assert.equal(
          marker(round.pair, opposite),
          ending === "surrender" ? Color.Black : Color.White,
        );
        assert.deepEqual(getHistoricalMatchScore(archive), {
          white: 3,
          black: 4,
        });
      }
    });

    test(`full and partial ${hostColor} host archives omit a ${ending} with no safe board`, () => {
      const { hostMatch: white, guestMatch: black } = canonicalScoreMatchPair();
      white.fen = black.fen;
      white.flatMovesString = black.flatMovesString = "";
      if (ending === "surrender") white.status = "surrendered";
      else white.timer = { state: "finished" };
      const pair = archivePair(white, black);
      for (const archive of [pair, { ...pair, ...withoutBlack }]) {
        assert.ok(isHistoricalMatchPair(archive));
        assert.equal(buildArchivedRound(archive, opposite), null);
        assert.equal(getHistoricalMatchScore(archive), null);
      }
    });

    const result =
      ending === "surrender" ? "Black's surrender" : "White's timer win";
    test(`${result} conflicts with a verified black win after duplicate colors reveal a ${hostColor} host`, () => {
      const { hostMatch: white, guestMatch: black } = canonicalScoreMatchPair();
      if (ending === "surrender") black.status = "surrendered";
      else white.timer = { state: "finished" };
      const archive = archivePair(
        { ...white, color: hostColor },
        { ...black, color: hostColor },
      );
      const original = structuredClone(archive);
      assert.ok(isHistoricalMatchPair(archive));
      assert.equal(buildArchivedRound(archive, opposite), null);
      assert.equal(getHistoricalMatchScore(archive), null);
      assert.deepEqual(archive, original);
      const stale = archivePair(
        { ...white, color: hostColor },
        { ...black, color: hostColor, fen: white.fen },
      );
      const { game } = checkedArchive(stale);
      assert.equal(game.toFen(), white.fen);
      assert.equal(game.winner, undefined);
    });

    for (const lag of ["truncated moves", "a stale position"]) {
      test(`${result} survives ${lag} in the archive with a ${hostColor} host`, () => {
        const { hostMatch: white, guestMatch: black } =
          canonicalScoreMatchPair();
        if (lag === "truncated moves") {
          black.flatMovesString = black.flatMovesString
            .split("-")
            .slice(0, -3)
            .join("-");
        } else {
          black.fen = canonicalScoreMatchPair({
            completed: false,
          }).guestMatch.fen;
        }
        if (ending === "surrender") black.status = "surrendered";
        else white.timer = { state: "finished" };
        const archive = archivePair(white, black);
        assert.deepEqual(
          resolveMatchOutcome(archive.hostMatch, archive.guestMatch, {
            Game,
            resolveMatch,
          }),
          {
            winner: hostColor === Color.White ? "player" : "opponent",
            reason: "surrender-or-timer",
          },
        );
        const live = getTrustedGameFromMatchPair(archive);
        if (lag === "truncated moves")
          assert.equal(required(live).gameModel.toFen(), white.fen);
        else assert.equal(live, null);
        assert.equal(
          classifyTransitionHistoricalMatchPair(archive).status,
          "unavailable",
        );
        const { game, pair } = checkedArchive(archive);
        assert.equal(game.winner, undefined);
        assert.ok(game.toFen() === white.fen || game.toFen() === black.fen);
        assert.deepEqual(game.scores, { white: 3, black: 4 });
        assert.equal(
          marker(pair, opposite),
          ending === "surrender" ? Color.Black : Color.White,
        );
      });
    }

    test(`a ${hostColor} host's ${ending} archive distinguishes a truncated score from a real takeback`, () => {
      const game = new Game();
      const { hostMatch, guestMatch } = canonicalScoreMatchPair();
      const whiteMoves = hostMatch.flatMovesString.split("-").slice(0, 10);
      const blackMoves = guestMatch.flatMovesString.split("-").slice(0, 6);
      const opening = whiteMoves.slice(0, 5);
      for (const move of [...opening, ...blackMoves])
        assert.equal(game.playFen(move).kind, "complete");
      const black = record(game, Color.Black, blackMoves);
      for (const move of whiteMoves.slice(5))
        assert.equal(game.playFen(move).kind, "complete");
      const white = record(game, Color.White, opening);
      assert.deepEqual(game.scores, { white: 2, black: 0 });
      assert.equal(game.winner, undefined);
      if (ending === "surrender") white.status = "surrendered";
      else black.timer = { state: "finished" };
      const archive = archivePair(white, black);
      assert.equal(checkedArchive(archive).game.toFen(), white.fen);
      assert.equal(
        required(getTrustedGameFromMatchPair(archive)).gameModel.toFen(),
        black.fen,
      );
      assert.equal(
        classifyTransitionHistoricalMatchPair(archive).status,
        "unavailable",
      );

      const history = [...whiteMoves];
      for (let i = opening.length; i < whiteMoves.length; i++) {
        const undo = game.takeback();
        assert.equal(undo.kind, "complete");
        history.push(undo.inputFen);
      }
      white.flatMovesString = history.join("-");
      assert.equal(game.toFen(), black.fen);
      assert.deepEqual(game.scores, { white: 0, black: 0 });
      const restored = checkedArchive(archive).game;
      assert.equal(restored.toFen(), black.fen);
      assert.deepEqual(restored.trackingEntries, game.trackingEntries);
      assert.equal(
        classifyTransitionHistoricalMatchPair(archive).status,
        "ready",
      );
    });
  }

  test(`a truncated replay keeps the recovered ${hostColor} host when the saved board supplies the win`, () => {
    const { hostMatch: white, guestMatch: black } = canonicalScoreMatchPair();
    for (const missing of [1, 2]) {
      const archive = archivePair(white, {
        ...black,
        color: white.color,
        flatMovesString: black.flatMovesString
          .split("-")
          .slice(0, -missing)
          .join("-"),
      });
      const round = checkedArchive(archive);
      assert.equal(round.game.toFen(), black.fen);
      assert.equal(round.game.winner, Color.Black);
      assert.equal(getTrustedGameFromMatchPair(archive), null);
      assert.equal(
        classifyTransitionHistoricalMatchPair(archive).status,
        "unavailable",
      );
    }
  });

  for (const positions of ["neither", "host", "guest", "both"]) {
    test(`only archives recover duplicate colors (${hostColor} host, stale positions from ${positions})`, () => {
      const pair = {
        matchId: "invite",
        hostPlayerId: "host",
        guestPlayerId: "guest",
        ...canonicalScoreMatchPair({ hostColor }),
      };
      const final = required(getTrustedGameFromMatchPair(pair)).gameModel;
      const stale = canonicalScoreMatchPair({ hostColor, completed: false });
      const hostFen =
        positions === "host" || positions === "both" ? stale.hostMatch.fen : "";
      const guestFen =
        positions === "guest" || positions === "both"
          ? stale.guestMatch.fen
          : "";
      for (const color of [Color.White, Color.Black]) {
        const archive = {
          ...pair,
          hostMatch: { ...pair.hostMatch, color, fen: hostFen },
          guestMatch: { ...pair.guestMatch, color, fen: guestFen },
        };
        assert.equal(isHistoricalMatchPair(archive), true);
        const { game: restored } = checkedArchive(archive);
        assert.equal(archive.hostMatch.color, color);
        assert.equal(archive.guestMatch.color, color);
        assert.equal(restored.toFen(), final.toFen());
        assert.deepEqual(restored.trackingEntries, final.trackingEntries);
        assert.equal(getTrustedGameFromMatchPair(archive), null);
        assert.equal(
          classifyTransitionHistoricalMatchPair(archive).status,
          "unavailable",
        );
      }
    });
  }
}

test("live hydration, transition, archive and settlement reject the same conflicting winners", () => {
  const scored = canonicalScoreMatchPair();
  const playing = canonicalScoreMatchPair({ completed: false });
  const finished = /** @type {const} */ ({ state: "finished" });
  const surrendered = /** @type {const} */ ({ status: "surrendered" });
  for (const [white, black] of /** @type {const} */ ([
    [scored.hostMatch, { ...scored.guestMatch, ...surrendered }],
    [{ ...scored.hostMatch, timer: finished }, scored.guestMatch],
    [
      { ...playing.hostMatch, timer: finished },
      { ...playing.guestMatch, timer: finished },
    ],
    [
      { ...playing.hostMatch, ...surrendered },
      { ...playing.guestMatch, ...surrendered },
    ],
    [
      { ...playing.hostMatch, ...surrendered, timer: finished },
      playing.guestMatch,
    ],
  ])) {
    for (const reverse of [false, true]) {
      const pair = {
        matchId: "invite",
        hostPlayerId: "host",
        guestPlayerId: "guest",
        hostMatch: reverse ? black : white,
        guestMatch: reverse ? white : black,
      };
      assert.equal(
        resolveMatchOutcome(pair.hostMatch, pair.guestMatch, {
          Game,
          resolveMatch,
        }).reason,
        "conflicting-results",
      );
      assert.equal(getTrustedGameFromMatchPair(pair), null);
      assert.equal(
        classifyTransitionHistoricalMatchPair(pair).status,
        "unavailable",
      );
      assert.equal(buildArchivedRound(pair), null);
      assert.equal(getHistoricalMatchScore(pair), null);
    }
  }
});

test("invalid histories and missing players retain the saved score without claiming a verified seat", () => {
  const { hostMatch, guestMatch } = canonicalScoreMatchPair();
  const pair = {
    matchId: "invite",
    hostPlayerId: "host",
    guestPlayerId: "guest",
    hostMatch,
    guestMatch: { ...guestMatch, flatMovesString: "invalid" },
  };
  const duplicate = {
    ...pair,
    guestMatch: { ...pair.guestMatch, color: hostMatch.color },
  };
  for (const archive of [
    pair,
    duplicate,
    {
      ...pair,
      hostMatch: { ...hostMatch, flatMovesString: "" },
      guestMatch: { ...guestMatch, flatMovesString: "" },
    },
    { ...pair, hostMatch: null, guestMatch },
    { ...pair, hostMatch: guestMatch, guestMatch: null },
  ]) {
    const round = required(buildArchivedRound(archive, Color.Black));
    assert.equal(round.recoveredHostColor, undefined);
    if (archive === duplicate)
      assert.equal(round.pair.hostMatch?.color, Color.Black);
    assert.deepEqual(getHistoricalMatchScore(archive), { white: 3, black: 5 });
  }
});

test("empty histories without a verified seat leave the series colors in effect", () => {
  const empty = { ...canonicalMatch(), color: Color.White, fen: "" };
  const archive = {
    matchId: "invite",
    hostPlayerId: "host",
    guestPlayerId: "guest",
    hostMatch: empty,
    guestMatch: empty,
  };
  const distinct = {
    ...archive,
    guestMatch: { ...empty, color: Color.Black },
  };
  const start = { ...empty, fen: new Game().toFen() };
  const duplicate = { ...archive, hostMatch: start, guestMatch: start };
  for (const pair of [archive, distinct, duplicate]) {
    assert.deepEqual(getHistoricalMatchScore(pair), { white: 0, black: 0 });
    assert.equal(
      required(buildArchivedRound(pair, Color.Black)).recoveredHostColor,
      undefined,
    );
  }
  for (const hostColor of [Color.White, Color.Black]) {
    const { pair } = required(buildArchivedRound(archive, hostColor));
    assert.equal(pair.hostMatch?.color, hostColor);
    assert.equal(
      pair.guestMatch?.color,
      hostColor === Color.White ? Color.Black : Color.White,
    );
  }
});

test("an external result cannot import a later board from another variant", () => {
  const game = new Game({ variant: "SwappedManaRows" });
  assert.equal(game.playFen("l10,5;l9,4").kind, "complete");
  const archive = {
    matchId: "invite",
    hostPlayerId: "host",
    guestPlayerId: "guest",
    hostMatch: record(game, Color.White, [], "surrendered"),
    guestMatch: record(new Game(), Color.Black, []),
  };
  assert.equal(
    required(buildArchivedRound(archive)).game.toFen(),
    archive.guestMatch.fen,
  );
});

test("restoring a scored game sets its result without replaying the winning move", () => {
  for (const completed of [true, false]) {
    const pair = canonicalScoreMatchPair({ completed });
    const trustedGame = required(
      getTrustedGameFromMatchPair({
        matchId: "match",
        hostPlayerId: "host",
        guestPlayerId: "guest",
        ...pair,
      }),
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

test("one local Retry restores a verified scoring win without replay or a server refresh", async (t) => {
  const pair = {
    inviteId: "invite",
    matchId: "invite",
    hostPlayerId: "host",
    guestPlayerId: "guest",
    revision: 10,
    ...canonicalScoreMatchPair({ hostColor: "black" }),
  };
  const ui = harness({
    connected: false,
    isWatchOnly: false,
    trustedGame: required(getTrustedGameFromMatchPair(pair)),
  });
  ui.invalidate(pair.matchId);
  const h = inviteSession({
    initial: response(
      snapshot({ hostColor: "black", revision: pair.revision }),
    ),
  });
  t.after(() => h.instance.detachFromMatchSession());
  const api = h.instance["services"];
  const bootstrap = api.readGameBootstrapViaApi;
  api.readGameBootstrapViaApi = async (...args) => ({
    ...(await bootstrap(...args)),
    match: pair,
  });
  api.didReceiveMatchUpdates = ui.didReceiveMatchUpdates;
  api.didDeferMatchResult = () => ui.session.deferResult();
  api.setMatchRepairStalled = (value) =>
    ui.session.setMatchRepairStalled(value);
  const read = t.mock.method(api, "readMatchSyncViaApi");

  const storage = api.window.sessionStorage;
  Object.assign(api.window, { sessionStorage: undefined });
  h.instance.connectToGame("login", pair.inviteId, false);
  await settle();
  const result = ui.session.roundResult;
  assert.equal(result.kind, "finished");
  assert.deepEqual(result.outcome, { reason: "score", winner: Color.Black });

  const { scope, latest, lastProgress } = required(h.events.deliveries.at(-1));
  const journal = new MoveJournalStore(
    moveDeliveryStorageKey(scope),
    (error) => {
      throw error;
    },
  );
  journal.bind({ storage });
  journal.save(
    { version: 1, scope, confirmed: latest, pending: [], finished: true },
    required(lastProgress),
    "full",
  );
  Object.assign(api.window, { sessionStorage: storage });
  const { getItem } = storage;
  storage.getItem = (key) => {
    if (key.endsWith(":result")) throw new Error("storage-unavailable");
    return getItem(key);
  };
  assert.equal(h.instance.sendEndMatchIndicator(), false);
  await settle();
  assert.equal(ui.session.roundResult.kind, "verifying");
  assert.equal(ui.session.roundResult.stalled, true);

  storage.getItem = getItem;
  h.instance.retryMatchResult();
  await settle();
  assert.deepEqual(ui.session.roundResult, result);
  assert.deepEqual(ui.rendered, []);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(required(h.events.matches.at(-1)).scheduledRefreshes, 0);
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

test("a score behind an archive finishes the live round once without painting the archived board", () => {
  for (const isWatchOnly of [false, true]) {
    const h = harness({ historical: true, isWatchOnly });
    const { hostMatch, guestMatch } = canonicalScoreMatchPair();
    h.receiveBatch([hostMatch, guestMatch]);
    h.receiveBatch([hostMatch, guestMatch]);
    assert.equal(h.isGameOver(), true);
    assert.deepEqual(h.rendered, []);
    assert.equal(h.completions(), isWatchOnly ? 0 : 1);
  }
});
