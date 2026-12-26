"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const {
  resolveMatchOutcome,
  buildOrderedMoveHistory,
} = require("../runtime/shared/match-protocol");

test("match reconstruction preserves color ordering and move parsing", () => {
  const player = {
    color: "black",
    fen: "player-fen",
    flatMovesString: "p1-p2",
  };
  const opponent = {
    color: "white",
    fen: "opponent-fen",
    flatMovesString: "o1-o2",
  };

  assert.deepEqual(buildOrderedMoveHistory(player, opponent), {
    white: ["o1", "o2"],
    black: ["p1", "p2"],
  });
  assert.deepEqual(
    resolveMatchOutcome(player, opponent, {
      Game: { fromFen: () => ({ winner: "black" }) },
      resolveMatch(submission) {
        assert.deepEqual(submission, {
          white: { fen: "opponent-fen", moves: ["o1", "o2"] },
          black: { fen: "player-fen", moves: ["p1", "p2"] },
        });
        return { kind: "winner", winner: "black" };
      },
    }),
    { winner: "player", reason: "winner-color" },
  );
  assert.deepEqual(
    buildOrderedMoveHistory(
      { color: "white", flatMovesString: null },
      { flatMovesString: "" },
    ),
    { white: [], black: [] },
  );
});
