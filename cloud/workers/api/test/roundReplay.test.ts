import { encodeMoveLog, decodeMoveLog } from "../src/matchRoundStorage.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { createSeededRandom } from "@mons/shared/ids";
import { Game, GameVariant, type Input } from "mons-rules/rules";
import {
  advanceRound,
  replayStoredRound,
  restoreRound,
} from "../src/matchRound.ts";
import { matchDocumentFixture } from "./matchRecordFixture.ts";

function play(game: Game, random: () => number) {
  if (game.canTakeback(game.activeColor) && random() < 0.15)
    return game.takeback();
  const inputs: Input[] = [];
  for (;;) {
    const preview = game.preview(inputs);
    switch (preview.kind) {
      case "awaiting-start": {
        const options = preview.positions;
        inputs.push({
          kind: "position",
          position: options[Math.floor(random() * options.length)]!,
        });
        break;
      }
      case "awaiting-input":
        inputs.push(
          preview.options[Math.floor(random() * preview.options.length)]!.input,
        );
        break;
      case "complete":
        return game.play(inputs);
      default:
        assert.fail("The rules engine offered an invalid continuation");
    }
  }
}

for (const variant of Object.values(GameVariant)) {
  test(`turn checkpoints agree with continuous play, including takebacks (${variant})`, () => {
    const random = createSeededRandom("match-round-" + variant);
    const reference = new Game({ variant });
    const seats = (["black", "white"] as const).map((color) => ({
      uid: color,
      match: matchDocumentFixture({
        color,
        gameVariant: variant,
        fen: reference.toFen(),
        sessionCreation: color + "-created",
        emojiId: color === "white" ? 2 : 1,
        aura: "rainbow",
      }),
    }));
    let { round } = restoreRound(structuredClone(seats));
    let log = "";
    for (let index = 0; index < 96 && !reference.winner; index++) {
      const actor = reference.activeColor;
      const move = play(reference, random);
      assert.equal(move.kind, "complete");
      const fen = reference.toFen();
      const { append, finished } = advanceRound(round, actor, [
        [move.inputFen, fen],
      ]);
      log += encodeMoveLog(append);
      const active = seats.find((side) => side.uid === actor)!.match;
      active.fen = fen;
      active.flatMovesString = [active.flatMovesString, move.inputFen]
        .filter(Boolean)
        .join("-");
      assert.deepEqual(round.seats[actor].match, active);
      assert.equal(finished?.result.winnerUid, reference.winner);
      if (index % 17 === 0 || move.inputFen === "z") {
        const imported = restoreRound(structuredClone(seats));
        assert.equal(imported.prefix, decodeMoveLog(log));
        assert.equal(imported.round.game.toFen(), fen);
        assert.equal(imported.round.turnFen, round.turnFen);
        assert.deepEqual(imported.round.counts, round.counts);
        assert.equal(
          imported.round.game.canTakeback(reference.activeColor),
          reference.canTakeback(reference.activeColor),
        );
      }
      if (index % 3 === 0 || move.inputFen === "z") {
        const cold = restoreRound(structuredClone(seats), {
          move_log: log,
          turn_fen: round.turnFen,
        });
        assert.deepEqual(cold.round.counts, round.counts);
        round = cold.round;
      }
      assert.equal(round.game.toFen(), fen);
      assert.equal(
        round.game.canTakeback(reference.activeColor),
        reference.canTakeback(reference.activeColor),
      );
    }
  });
}

test("a cold turn start validates the waiting player's saved position without replaying prior turns", (t) => {
  const game = new Game();
  const initial = game.toFen();
  const moves = [3, 4, 5, 6, 7].map((col) => `l10,${col};l9,${col}`);
  assert.equal(game.playFen(moves[0]!).kind, "complete");
  const joined = game.toFen();
  for (const move of moves.slice(1))
    assert.equal(game.playFen(move).kind, "complete");
  const turnFen = game.toFen();
  const history = moves.join("-");
  const log = { move_log: encodeMoveLog(history + "|"), turn_fen: turnFen };
  const white = matchDocumentFixture({
    fen: turnFen,
    flatMovesString: history,
  });
  const restore = (fen: string) =>
    restoreRound(
      [
        { uid: "white", match: white },
        { uid: "black", match: matchDocumentFixture({ color: "black", fen }) },
      ],
      log,
    );

  assert.equal(game.playFen("l0,5;l1,4").kind, "complete");
  const unlogged = game.toFen();
  assert.equal(game.playFen("l4,3;l3,3").kind, "complete");
  const future = game.toFen();
  const plays = t.mock.method(Game.prototype, "playFen");
  for (const fen of [initial, joined, turnFen])
    assert.equal(restore(fen).round.game.toFen(), turnFen);
  for (const fen of [
    "broken",
    new Game({ variant: "SwappedManaRows" }).toFen(),
    initial.replace(/^0/, "5"),
    initial.replace(" w ", " b "),
    unlogged,
    future,
  ])
    assert.throws(() => restore(fen), /match-invalid/);
  assert.equal(plays.mock.callCount(), 0);
});

test("the stored log round-trips every square, both modifiers, turn changes, undos and uncompressed history", () => {
  const squares = Array.from(
    { length: 121 },
    (_, i) => `l${Math.floor(i / 11)},${i % 11}`,
  );
  const plain = squares.join(";") + "-z|l10,10;l1,0;mp-l0,10;l10,0;mb";
  const encoded = encodeMoveLog(plain);
  assert.ok(encoded.endsWith("-z|KK;BA;mp-AK;KA;mb"));
  assert.equal(decodeMoveLog(encoded), plain);
  assert.equal(decodeMoveLog(plain), plain);
  assert.equal(decodeMoveLog("l10,5;l9,4-" + encoded), "l10,5;l9,4-" + plain);
  assert.throws(() => decodeMoveLog("AK;K"), /match-invalid/);
  assert.throws(() => decodeMoveLog("AK;AZ"), /match-invalid/);
});

test("legacy imports retain only the active turn's undo state after a long game", () => {
  const game = new Game();
  const positions = { white: game.toFen(), black: game.toFen() };
  const moves: Record<"white" | "black", string[]> = { white: [], black: [] };
  const step = (input: string) => {
    const color = game.activeColor;
    assert.equal(game.playFen(input).kind, "complete");
    moves[color].push(input);
    positions[color] = game.toFen();
  };
  for (let col = 3; col <= 7; col++) step(`l10,${col};l9,${col}`);
  for (let i = 0; i < 1000; i++) {
    step(i % 2 ? "l3,3;l4,3" : "l4,3;l3,3");
    step(i % 2 ? "l7,3;l6,3" : "l6,3;l7,3");
  }
  const turnFen = game.toFen();
  for (let i = 0; i < 480; i++) {
    step("l0,5;l1,4");
    step("z");
  }
  step("l0,5;l1,4");
  const imported = replayStoredRound(game.variant, positions, moves);
  assert.equal(imported.turnFen, turnFen);
  assert.equal(imported.game.toFen(), game.toFen());
  assert.deepEqual(imported.counts, { white: 1005, black: 1961 });
  assert.ok(imported.game.trackingEntries.length <= 2);
  assert.equal(imported.game.takeback().kind, "complete");
  assert.equal(imported.game.toFen(), turnFen);
  assert.equal(imported.game.canTakeback("black"), false);
});
