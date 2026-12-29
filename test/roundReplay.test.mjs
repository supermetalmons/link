import assert from "node:assert/strict";
import test from "node:test";
import { Game, GameVariant } from "mons-rules";
import {
  RoundReplay,
  inspectMatchResult,
} from "../src/connection/matchCompletion.ts";
import { reconcileRound } from "../src/connection/roundReconciliation.ts";
import { required } from "./fixtures/canonicalData.mjs";
import {
  canonicalScoreMatchPair,
  manaTurn,
} from "./fixtures/completedMatchPair.mjs";
import { harness } from "./fixtures/inviteSession.ts";
import { match, record } from "./support/gameData.ts";
import { whiteOpening } from "./support/matchScenarios.ts";

const moves = [3, 4, 5, 6, 7].map((c) => `l10,${c};l9,${c}`);
const opening = { ...match, hostMatch: whiteOpening(moves.slice(0, 2)) };
const third = { ...match, hostMatch: whiteOpening(moves.slice(0, 3)) };
const fourth = { ...match, hostMatch: whiteOpening(moves.slice(0, 4)) };

/** @param {ReturnType<typeof inspectMatchResult>} result */
function position(result) {
  assert.ok("game" in result);
  return result.game;
}

/** @param {RoundReplay} replay @param {typeof match} frame */
function compareWithFullReplay(replay, frame) {
  const expected = inspectMatchResult(frame);
  const actual = replay.inspect(frame);
  assert.equal(actual.phase, expected.phase);
  if ("game" in expected) {
    const game = position(actual);
    assert.equal(game.gameModel.toFen(), expected.game.gameModel.toFen());
    assert.equal(game.whiteMovesCount, expected.game.whiteMovesCount);
    assert.equal(game.blackMovesCount, expected.game.blackMovesCount);
  }
  return actual;
}

test("a board owns its hydrated game and only new server moves advance the verifier", (t) => {
  const replay = new RoundReplay();
  const play = t.mock.method(Game.prototype, "playFen");
  assert.equal(replay.inspect(opening).phase, "ongoing");
  const board = required(replay.take(opening)).gameModel;
  assert.equal(board.historyVerified, true);
  assert.equal(play.mock.callCount(), 2);
  assert.equal(board.playFen(required(moves[4])).kind, "complete");
  play.mock.resetCalls();

  const same = position(replay.inspect(structuredClone(opening)));
  assert.equal(same.gameModel.toFen(), opening.hostMatch.fen);
  assert.notEqual(same.gameModel, board);
  assert.equal(play.mock.callCount(), 0);
  assert.equal(
    position(replay.inspect(third)).gameModel.toFen(),
    third.hostMatch.fen,
  );
  const advanced = position(replay.inspect(fourth));
  assert.equal(advanced.gameModel.toFen(), fourth.hostMatch.fen);
  assert.deepEqual(
    play.mock.calls.map((call) => call.arguments[0]),
    moves.slice(2, 4),
  );
  const restored = required(replay.take(fourth)).gameModel;
  assert.equal(restored.historyVerified, true);
  assert.equal(restored.trackingEntries.length, 5);
  assert.equal(restored.takeback().kind, "complete");
  assert.equal(restored.toFen(), third.hostMatch.fen);
});

test("a takeback crossing the board handoff rebuilds the missing undo history", () => {
  const replay = new RoundReplay();
  replay.inspect(opening);
  const board = required(replay.take(opening)).gameModel;
  const undo = board.takeback();
  assert.equal(undo.kind, "complete");
  const updated = {
    ...opening,
    hostMatch: {
      ...opening.hostMatch,
      flatMovesString: `${opening.hostMatch.flatMovesString}-${undo.inputFen}`,
      fen: board.toFen(),
    },
  };
  const reverted = position(replay.inspect(updated));
  assert.equal(reverted.whiteMovesCount, 3);
  assert.equal(reverted.gameModel.toFen(), board.toFen());
  assert.deepEqual(
    required(replay.take(updated)).gameModel.trackingEntries,
    board.trackingEntries,
  );
});

test("an interrupted catch-up stops at the missing move without replaying twice", (t) => {
  const { hostMatch, guestMatch } = canonicalScoreMatchPair({
    completed: false,
  });
  const interrupted = {
    ...match,
    hostMatch: {
      ...hostMatch,
      flatMovesString: hostMatch.flatMovesString
        .split("-")
        .slice(0, -1)
        .join("-"),
    },
    guestMatch,
  };
  const replay = new RoundReplay();
  replay.inspect(match);
  replay.take(match);
  const play = t.mock.method(Game.prototype, "playFen");
  assert.equal(inspectMatchResult(interrupted).phase, "unknown");
  const once = play.mock.callCount();
  assert.equal(once, 101);
  play.mock.resetCalls();
  assert.equal(replay.inspect(interrupted).phase, "unknown");
  assert.equal(play.mock.callCount(), once);
});

test("a rejected ordinary move after handoff does not rebuild undo history", (t) => {
  const replay = new RoundReplay();
  replay.inspect(opening);
  replay.take(opening);
  const invalid = {
    ...opening,
    hostMatch: {
      ...opening.hostMatch,
      flatMovesString: `${opening.hostMatch.flatMovesString}-${moves[0]}`,
    },
  };
  const play = t.mock.method(Game.prototype, "playFen");
  assert.equal(replay.inspect(invalid).phase, "unknown");
  assert.equal(play.mock.callCount(), 1);
});

test("a takeback cannot select one of two equally valid variants after handoff", () => {
  const replay = new RoundReplay();
  const move = required(moves[0]);
  const before = { ...match, hostMatch: whiteOpening([move]) };
  replay.inspect(before);
  replay.take(before);
  const variant = "SwappedManaRows";
  const disputed = {
    ...match,
    revision: 2,
    hostMatch: whiteOpening([move, "z"]),
    guestMatch: {
      ...required(match.guestMatch),
      gameVariant: variant,
      fen: new Game({ variant }).toFen(),
    },
  };
  assert.equal(inspectMatchResult(disputed).phase, "unknown");
  assert.equal(replay.inspect(disputed).phase, "unknown");
});

test("replay across turn changes and takebacks matches a full game for every variant and seat", () => {
  const updates = [
    [],
    moves.slice(0, 4),
    [...moves.slice(4), "l0,3;l1,3"],
    ["l0,4;l1,4", "z"],
    ["z", "l0,5;l1,5"],
  ];
  for (const variant of Object.values(GameVariant)) {
    for (const hostIsWhite of [true, false]) {
      const game = new Game({ variant });
      const seed = { gameVariant: variant, fen: game.toFen() };
      const white = { ...record("white"), ...seed };
      const black = { ...record("black"), ...seed };
      const frame = {
        ...match,
        hostMatch: hostIsWhite ? white : black,
        guestMatch: hostIsWhite ? black : white,
      };
      const replay = new RoundReplay();
      for (const batch of updates) {
        for (const input of batch) {
          const actor = game.activeColor === "white" ? white : black;
          assert.equal(game.playFen(input).kind, "complete");
          actor.fen = game.toFen();
          actor.flatMovesString += (actor.flatMovesString ? "-" : "") + input;
        }
        frame.revision++;
        assert.equal(compareWithFullReplay(replay, frame).phase, "ongoing");
        const board = required(replay.take(frame)).gameModel;
        assert.deepEqual(board.trackingEntries, game.trackingEntries);
      }
    }
  }
});

test("a changed pair, corrected input or interrupted append cannot inherit the wrong cursor", (t) => {
  const replay = new RoundReplay();
  const branch = {
    ...opening,
    hostMatch: whiteOpening([required(moves[4]), required(moves[3])]),
  };
  const play = t.mock.method(Game.prototype, "playFen");
  for (const frame of [
    opening,
    { ...opening, guestPlayerId: "replacement" },
    { ...opening, matchId: "next" },
    opening,
    branch,
  ]) {
    play.mock.resetCalls();
    assert.equal(
      position(replay.inspect(frame)).gameModel.toFen(),
      frame.hostMatch.fen,
    );
    assert.equal(play.mock.callCount(), 2);
  }
  replay.inspect(opening);
  const broken = {
    ...third,
    hostMatch: {
      ...third.hostMatch,
      flatMovesString: third.hostMatch.flatMovesString + "-invalid",
    },
  };
  assert.equal(replay.inspect(broken).phase, "unknown");
  assert.equal(
    position(replay.inspect(third)).gameModel.toFen(),
    third.hostMatch.fen,
  );
});

test("same-revision corrections, disputed wins and both seat assignments agree with a full replay", () => {
  for (const hostColor of /** @type {const} */ (["white", "black"])) {
    const playing = canonicalScoreMatchPair({ hostColor, completed: false });
    const won = canonicalScoreMatchPair({ hostColor });
    const pending = { ...match, ...playing };
    const final = { ...match, ...won };
    const replay = new RoundReplay();
    replay.inspect(pending);
    replay.take(pending);
    for (const frame of /** @satisfies {import("@mons/shared/match-sync").MatchSyncSnapshot[]} */ ([
      { ...pending, guestMatch: null },
      pending,
      {
        ...pending,
        hostMatch: { ...playing.hostMatch, timer: { state: "finished" } },
      },
      pending,
      {
        ...pending,
        guestMatch: { ...playing.guestMatch, status: "surrendered" },
      },
      pending,
      final,
      { ...final, hostMatch: { ...won.hostMatch, status: "surrendered" } },
      { ...final, guestMatch: { ...won.guestMatch, status: "surrendered" } },
      { ...final, guestMatch: { ...won.guestMatch, color: hostColor } },
      pending,
    ]))
      compareWithFullReplay(replay, frame);
  }
});

test("cached replay still checks revision floors and both journal histories", () => {
  const state = {
    replay: new RoundReplay(),
    observedRevision: 1,
    progress: null,
    recovery: null,
  };
  assert.equal(reconcileRound(opening, state).kind, "play");
  state.observedRevision++;
  assert.equal(reconcileRound(opening, state).kind, "stale");
  const journal = {
    resultCheckpoint: {
      revision: 1,
      hostPlayerId: opening.hostPlayerId,
      guestPlayerId: required(opening.guestPlayerId),
      hostMoves: opening.hostMatch.flatMovesString,
      guestMoves: manaTurn(4).hostMatch.flatMovesString,
      recovery: null,
    },
    scope: {
      inviteId: opening.inviteId,
      matchId: opening.matchId,
      playerId: opening.hostPlayerId,
    },
    confirmedMoves: opening.hostMatch.flatMovesString,
    hasPendingMoves: false,
    needsPair: true,
  };
  const current = { ...opening, revision: 2 };
  assert.equal(reconcileRound(current, state, journal).kind, "stale");
  assert.equal(reconcileRound(current, state).kind, "play");
});

test("only verified terminal updates mark a result confirmed", async (t) => {
  const h = harness({ readMatch: () => opening.hostMatch });
  t.after(() => h.instance.detachFromMatchSession());
  const updates = t.mock.method(
    h.instance["services"],
    "didReceiveMatchUpdates",
  );
  const latest = () => required(updates.mock.calls.at(-1)).arguments[0];
  await h.connect();
  const channel = required(h.events.matches[0]).options;
  const initial = required(channel.initialSnapshot);
  assert.equal(latest().confirmedResult, undefined);
  const replay = required(latest().replay);
  assert.equal(replay.kind, "initial");
  assert.equal(replay.takeGame()?.gameModel.toFen(), opening.hostMatch.fen);
  const ended = {
    ...required(initial.guestMatch),
    status: /** @type {const} */ ("surrendered"),
  };
  channel.onSnapshot({
    ...initial,
    revision: 2,
    hostMatch: null,
    guestMatch: ended,
  });
  assert.equal(updates.mock.callCount(), 1);
  channel.onSnapshot({ ...initial, revision: 2, guestMatch: ended });
  assert.equal(latest().confirmedResult, true);
  assert.equal(latest().snapshot.guestMatch?.status, "surrendered");
});

test("disputed snapshots are inspected once while revision and recovery checks still run", (t) => {
  const playing = canonicalScoreMatchPair({
    hostColor: "black",
    completed: false,
  });
  const won = canonicalScoreMatchPair({ hostColor: "black" });
  const disputed = {
    ...match,
    ...playing,
    hostMatch: { ...playing.hostMatch, fen: won.hostMatch.fen },
  };
  const state = {
    replay: new RoundReplay(),
    observedRevision: 1,
    progress: null,
    recovery: null,
  };
  const play = t.mock.method(Game.prototype, "playFen");
  assert.deepEqual(reconcileRound(disputed, state), {
    kind: "wait",
    recovery: { verifyAfter: 1 },
  });
  assert.equal(play.mock.callCount(), 104);
  play.mock.resetCalls();
  for (const revision of [1, 1, 2]) {
    const frame = { ...structuredClone(disputed), revision };
    assert.deepEqual(reconcileRound(frame, state), {
      kind: "wait",
      recovery: { verifyAfter: revision },
    });
  }
  assert.equal(play.mock.callCount(), 0);
  const repaired = { ...match, ...playing, revision: 2 };
  const decision = reconcileRound(repaired, state);
  assert.equal(decision.kind, "play");
  assert.equal(decision.game?.gameModel.toFen(), playing.hostMatch.fen);
});

test("a delayed board handoff cannot take the verifier's newer position", () => {
  const replay = new RoundReplay();
  assert.equal(replay.inspect(opening).phase, "ongoing");
  const newer = position(replay.inspect(third));
  const board = required(replay.take(opening)).gameModel;
  assert.equal(board.toFen(), opening.hostMatch.fen);
  assert.notEqual(board, newer.gameModel);
  assert.equal(board.playFen(required(moves[4])).kind, "complete");
  assert.equal(
    position(replay.inspect(third)).gameModel.toFen(),
    third.hostMatch.fen,
  );
});

test("an illegal takeback after a turn change cannot use undo history from the prior turn", (t) => {
  const replay = new RoundReplay();
  replay.inspect(opening);
  replay.take(opening);
  const nextTurn = {
    ...match,
    hostMatch: whiteOpening(moves),
    guestMatch: { ...required(match.guestMatch), flatMovesString: "z" },
  };
  const play = t.mock.method(Game.prototype, "playFen");
  assert.equal(replay.inspect(nextTurn).phase, "unknown");
  assert.equal(play.mock.callCount(), 4);
});
