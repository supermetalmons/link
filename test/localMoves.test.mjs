import assert from "node:assert/strict";
import test from "node:test";
import { Game } from "mons-rules";
import { required } from "./fixtures/canonicalData.mjs";
import {
  canonicalScoreMatchPair,
  manaTurn,
} from "./fixtures/completedMatchPair.mjs";
import { createTestSession } from "./fixtures/gameSession.mjs";
import { suggestAutomove } from "../src/game/automoveWorkerProtocol.ts";
import { createLocalMoves } from "../src/game/localMoves.ts";
import { planMoveEffects } from "../src/game/moveEffects.ts";

/** @param {number} row @param {number} column @returns {import("mons-rules").Input} */
const at = (row, column) => ({ kind: "position", position: { row, column } });
const mana = [at(4, 7), at(3, 8)];

function earlyTurn(remaining = 4) {
  return manaTurn(remaining).game;
}

/** @param {Game} game */
function snapshot(game) {
  return {
    fen: game.toFen(),
    history: game.trackingEntries,
    verified: game.historyVerified,
    takebacks: game.takebackFens,
  };
}

const context = {
  isLivePosition: true,
  puzzleInProgress: false,
  playerColor: null,
};

function harness(game = earlyTurn(), online = true) {
  const session = createTestSession();
  if (online) {
    session.openInvite(false);
    session.beginConnection(true);
    session.completeConnection();
  } else session.beginLocalMatch("local");
  /** @type {import("../src/game/localMoves.ts").TurnConfirmation[]} */
  const prompts = [];
  /** @type {import("../src/game/moveEffects.ts").CommittedMove[]} */
  const committed = [];
  /** @type {unknown[]} */
  const calls = [];
  const gate = {
    session: true,
    live: true,
    match: online ? "m" : null,
    canSend: true,
  };
  const play = game.play.bind(game);
  game.play = (inputs) => {
    calls.push("play");
    return play(inputs);
  };
  /** @type {Parameters<typeof createLocalMoves>[0]} */
  const deps = {
    game,
    session,
    playerSideColor: game.activeColor,
    getSessionGuard: () => () => gate.session,
    canHandleLiveBoardInput: () => gate.live,
    handleStaleOnlineLocalOutput: (id) => gate.match !== id || !gate.canSend,
    showConfirmation: (prompt) => prompts.push(prompt),
    clearSelection: () => calls.push("clear"),
    remoteMoveSync: {
      recordProcessedMove: (color) => calls.push(["record", color]),
    },
    connection: { sendMove: (...args) => calls.push(["send", ...args]) },
    onCommitted: (move) => {
      calls.push("effects");
      committed.push(move);
    },
  };
  const moves = createLocalMoves(deps);
  return {
    gate,
    deps,
    game,
    session,
    prompts,
    committed,
    calls,
    play: moves.play,
    prepareAutomove: moves.prepareAutomove,
  };
}

test("manual early end-turn preview and cancellation preserve the exact live game and history", () => {
  const h = harness();
  const before = snapshot(h.game);
  assert.equal(h.play(mana.slice(0, 1), "manual", "m").kind, "awaiting-input");
  assert.equal(h.play(mana, "manual", "m").kind, "pending");
  assert.deepEqual(snapshot(h.game), before);
  assert.deepEqual(h.calls, []);
  const prompt = required(h.prompts[0]);
  assert.equal(prompt.color, "black");
  assert.deepEqual(prompt.to, { row: 3, column: 8 });
  assert.equal(prompt.showSource, false);
  prompt.cancel();
  prompt.confirm();
  prompt.cancel();
  assert.deepEqual(h.calls, ["clear"]);
  assert.deepEqual(snapshot(h.game), before);
});

test("confirmation plays once before recording progress, sending the new position, and publishing effects", () => {
  const h = harness();
  const expected = earlyTurn();
  const output = expected.play(mana);
  h.play(mana, "manual", "m");
  const prompt = required(h.prompts[0]);
  prompt.confirm();
  prompt.confirm();
  prompt.cancel();
  assert.deepEqual(snapshot(h.game), snapshot(expected));
  assert.deepEqual(h.calls, [
    "play",
    ["record", "black"],
    ["send", output.inputFen, expected.toFen(), "m"],
    "effects",
  ]);
  assert.deepEqual(h.committed, [{ output, source: "manual", color: "black" }]);
  const effects = planMoveEffects(required(h.committed[0]), context);
  assert.deepEqual(effects.sounds, ["EndTurn"]);
  assert.equal(effects.nextTurn, true);
  assert.deepEqual(effects.traces, []);
});

test("expired confirmation callbacks cannot commit, even after the same match is re-enabled", () => {
  /** @type {Record<string,(h: ReturnType<typeof harness>) => void>} */
  const changes = {
    session: (h) => (h.gate.session = false),
    match: (h) => (h.gate.match = "other"),
    admission: (h) => (h.gate.canSend = false),
    history: (h) => (h.gate.live = false),
    render: (h) => h.session.boardRenderSessionId++,
    disconnected: (h) => h.session.reportLoadFailure("retrying"),
    watch: (h) => h.session.admitOnlineBoard("spectator"),
    side: (h) => (h.deps.playerSideColor = "white"),
    terminal: (h) =>
      h.session.finishRound({ reason: "timer", winner: "white" }),
    replacement: (h) => (h.deps.game = earlyTurn()),
    advance: (h) => assert.equal(h.game.playFen("l1,6;l2,5").kind, "complete"),
    superseded: (h) => h.play(mana, "automove", "m"),
  };
  for (const [name, change] of Object.entries(changes)) {
    const h = harness();
    h.play(mana, "manual", "m");
    const prompt = required(h.prompts[0]);
    change(h);
    const before = snapshot(h.game);
    prompt.confirm();
    h.gate.canSend = true;
    prompt.confirm();
    assert.deepEqual(h.calls, [], name);
    assert.deepEqual(snapshot(h.game), before, name);
  }
});

test("a legal mystic action still warrants confirmation after the last mon move", () => {
  const h = harness(earlyTurn(5), false);
  for (const input of [
    "l0,3;l1,3",
    "l1,3;l2,3",
    "l2,3;l3,3",
    "l3,3;l2,3",
    "l2,3;l3,3",
  ]) {
    assert.equal(h.game.playFen(input).kind, "complete");
  }
  assert.equal(h.game.availableMoveCounts().monMoves, 0);
  assert.equal(h.play(mana, "manual", null).kind, "pending");
  required(h.prompts[0]).cancel();
  assert.equal(h.play([at(3, 3), at(5, 5)], "manual", null).kind, "committed");
  const effects = planMoveEffects(required(h.committed[0]), context);
  assert.deepEqual(effects.animations, [
    { kind: "electric", at: { row: 5, column: 5 } },
  ]);
  assert.deepEqual(effects.sounds, ["MysticAbility"]);
});

test("incomplete and illegal suggestions leave a pending manual turn untouched", () => {
  const h = harness();
  const before = snapshot(h.game);
  assert.equal(h.play(mana, "manual", "m").kind, "pending");
  for (const inputs of [mana.slice(0, 1), [at(4, 7), at(10, 0)]]) {
    assert.throws(
      () => h.prepareAutomove({ kind: "suggestion", inputs }),
      /complete legal move/,
    );
  }
  assert.equal(h.prepareAutomove({ kind: "other" }).kind, "other");
  assert.deepEqual(h.calls, []);
  assert.deepEqual(snapshot(h.game), before);
  required(h.prompts[0]).confirm();
  assert.equal(h.committed.length, 1);
});

test("only a player-requested automove prompts for a mana move with no remaining action", (t) => {
  const h = harness(earlyTurn(0), false);
  const before = snapshot(h.game);
  const preview = t.mock.method(h.game, "preview");
  const result = h.prepareAutomove(suggestAutomove(h.game, "fast"));
  assert.equal(result.kind, "suggestion");
  assert.equal(preview.mock.callCount(), 1);
  assert.equal(result.play("automove", null).kind, "pending");
  const prompt = required(h.prompts[0]);
  assert.equal(prompt.showSource, true);
  assert.deepEqual(h.calls, []);
  assert.deepEqual(snapshot(h.game), before);
  prompt.confirm();
  assert.equal(preview.mock.callCount(), 1);
  assert.deepEqual(h.calls, ["play", "effects"]);
  assert.equal(h.game.turnNumber, 3);
  assert.deepEqual(planMoveEffects(required(h.committed[0]), context).traces, [
    { from: prompt.from, to: prompt.to },
  ]);

  const manual = harness(earlyTurn(0), false);
  assert.equal(manual.play(mana, "manual", null).kind, "committed");
  const bots = harness(earlyTurn(), false);
  bots.session.openLocalBoard({ kind: "watch" });
  assert.equal(bots.play(mana, "bot", null).kind, "committed");
  assert.deepEqual(bots.prompts, []);
});

test("a winning mana move confirms on automove, scores once and preserves remote traces", () => {
  const { guestMatch } = canonicalScoreMatchPair({ completed: false });
  const game = () => required(Game.fromFen(guestMatch.fen));
  const inputs = [at(1, 9), at(0, 10)];
  const auto = harness(game(), false);
  const manual = harness(game(), false);
  assert.equal(manual.play(inputs, "manual", null).kind, "committed");
  assert.equal(auto.play(inputs, "automove", null).kind, "pending");
  assert.equal(auto.game.winner, undefined);
  required(auto.prompts[0]).confirm();
  assert.equal(auto.game.winner, "black");
  assert.deepEqual(snapshot(auto.game), snapshot(manual.game));
  const move = required(auto.committed[0]);
  const effects = planMoveEffects(move, context);
  const from = { row: 1, column: 9 },
    to = { row: 0, column: 10 };
  assert.deepEqual(effects.squares, [from, to]);
  assert.deepEqual(effects.animations, [{ kind: "splash", at: to }]);
  assert.deepEqual(effects.traces, [{ from, to }]);
  assert.deepEqual(effects.sounds, ["ScoreMana", "Victory"]);
  const replay = planMoveEffects(
    { source: "remote", output: move.output },
    { ...context, playerColor: "white", isLivePosition: false },
  );
  assert.deepEqual(replay.animations, []);
  assert.deepEqual(replay.squares, []);
  assert.deepEqual(replay.traces, []);
  assert.deepEqual(replay.sounds, ["ScoreMana", "Defeat"]);
  assert.equal(replay.winner, "black");
});

test("invalid inputs, selection, undo, and puzzle turn changes have separate outcomes", () => {
  const h = harness(new Game(), false);
  assert.equal(h.play([at(0, 0)], "manual", null).kind, "invalid");
  assert.deepEqual(h.calls, []);
  assert.equal(h.play([at(10, 5), at(9, 4)], "manual", null).kind, "committed");
  const move = required(h.committed[0]);
  assert.deepEqual(planMoveEffects(move, context).selection, {
    row: 9,
    column: 4,
  });
  const replay = planMoveEffects(
    { source: "remote", output: move.output },
    context,
  );
  assert.equal(replay.selection, undefined);
  assert.deepEqual(replay.traces, [
    { from: { row: 10, column: 5 }, to: { row: 9, column: 4 } },
  ]);
  assert.equal(
    h.play([{ kind: "takeback" }], "manual", null).kind,
    "committed",
  );
  assert.equal(h.game.toFen(), new Game().toFen());
  assert.equal(
    planMoveEffects(required(h.committed[1]), context).outcome,
    "takeback",
  );
  const puzzle = harness(earlyTurn(0), false);
  puzzle.play(mana, "manual", null);
  const effects = planMoveEffects(required(puzzle.committed[0]), {
    ...context,
    puzzleInProgress: true,
  });
  assert.equal(effects.outcome, "puzzle-failure");
  assert.equal(effects.nextTurn, false);
});
