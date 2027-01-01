import assert from "node:assert/strict";
import { unseenRoundInputs, roundInputs } from "@mons/shared/round-sync";
import test from "node:test";
import { Game, GameVariant } from "mons-rules";
import {
  isMatchSyncUpdate,
  isReadMatchSyncResponse,
  materializeMatch,
  applyMatchSyncDelta,
} from "@mons/shared/match-sync";
import {
  MAX_MATCH_HISTORY_ENTRIES,
  MAX_MATCH_HISTORY_BYTES,
} from "@mons/shared/match-protocol";
import {
  inspectMatchResult,
  RoundReplay,
} from "../src/connection/matchCompletion.ts";
import { LiveRoundSync } from "../src/connection/liveRoundSync.ts";
import {
  reconcileRound,
  resolveRound,
} from "../src/connection/roundReconciliation.ts";
import { canonicalMatch, required } from "./fixtures/canonicalData.mjs";
import { roundWire } from "./support/gameData.ts";
import { canonicalScoreMatchPair } from "./fixtures/completedMatchPair.mjs";

const players = {
  inviteId: "invite",
  matchId: "invite",
  hostPlayerId: "host",
  guestPlayerId: "guest",
};
const first = "l10,5;l9,4",
  second = "l9,4;l8,5";
/** @typedef {import("@mons/shared/game-sessions").GameSessionMatch} Match */
/** @typedef {import("@mons/shared/match-sync").MatchSyncSnapshot} Snapshot */
/** @typedef {import("@mons/shared/round-sync").RoundSnapshot} Wire */

/** @param {Match["color"]} hostColor @param {Game["variant"]} variant */
function run(hostColor = "white", variant = GameVariant.Classic) {
  const game = new Game({ variant });
  const seats = {
    white: canonicalMatch({ color: "white", fen: game.toFen() }),
    black: canonicalMatch({ color: "black", fen: game.toFen() }),
  };
  let revision = 1;
  let actions = "";
  const current = () => {
    const hostMatch = seats[hostColor];
    const guestMatch = seats[hostColor === "white" ? "black" : "white"];
    const pair = {
      ...players,
      hostMatch: { ...hostMatch },
      guestMatch: { ...guestMatch },
      revision,
    };
    const wire = roundWire(
      pair,
      actions,
      game.winner ? { winner: game.winner, reason: "score" } : null,
    );
    return { pair, wire };
  };
  /** @param {string} input */
  const advance = (input) => {
    const actor = game.activeColor;
    assert.equal(game.playFen(input).kind, "complete", input);
    const turn = game.activeColor !== actor && game.winner === undefined;
    actions +=
      (actions && !actions.endsWith("|") ? "-" : "") +
      input +
      (turn ? "|" : "");
    const seat = seats[actor];
    seat.flatMovesString = seat.flatMovesString
      ? seat.flatMovesString + "-" + input
      : input;
    seat.fen = game.toFen();
    revision++;
    return current();
  };
  return { current, advance, game };
}

/** @param {Wire} snapshot */
function read(snapshot) {
  assert.ok(isReadMatchSyncResponse({ ok: true, snapshot }));
  assert.ok(
    isMatchSyncUpdate({ schemaVersion: 3, type: "snapshot", snapshot }),
  );
  return materializeMatch(snapshot);
}
/** @param {Snapshot} snapshot */
function summary(snapshot) {
  const result = reconcileRound(snapshot);
  assert.ok(result.kind === "finish" || result.kind === "play");
  assert.ok(result.game);
  return {
    kind: result.kind,
    fen: result.game.gameModel.toFen(),
    winner: result.game.gameModel.winner,
    white: result.game.whiteMovesCount,
    black: result.game.blackMovesCount,
    hostMoves: result.progress.hostMoves,
    guestMoves: result.progress.guestMoves,
  };
}

for (const color of /** @type {const} */ (["white", "black"])) {
  test(
    "ordered and legacy recovery agree through every input of a scored game, host " +
      color,
    () => {
      const { hostMatch, guestMatch } = canonicalScoreMatchPair({
        hostColor: color,
      });
      const streams = {
        [hostMatch.color]: hostMatch.flatMovesString.split("-"),
        [guestMatch.color]: guestMatch.flatMovesString.split("-"),
      };
      const round = run(color);
      const replay = new RoundReplay();
      let { pair, wire } = round.current();
      let beforeWin = wire;
      for (;;) {
        const normalized = read(wire);
        const { ordered, ...records } = normalized;
        assert.deepEqual(records, pair);
        assert.deepEqual(summary(normalized), summary(pair));
        const result = replay.inspect(normalized);
        assert.equal(result.phase, round.game.winner ? "completed" : "ongoing");
        assert.ok("game" in result);
        assert.equal(result.game.gameModel.toFen(), round.game.toFen());
        if (round.game.winner) break;
        assert.ok(ordered);
        const input = required(
          required(streams[round.game.activeColor]).shift(),
        );
        const next = round.advance(input);
        if (!next.wire.result) {
          const delta = {
            ...players,
            schemaVersion: 3,
            type: "delta",
            baseRevision: wire.revision,
            revision: next.wire.revision,
            playerId: ordered.next === color ? "host" : "guest",
            from: ordered.count,
            append: next.wire.actions
              .slice(wire.actions.length)
              .replace(/^-/, ""),
            checkpoint: round.game.toFen(),
          };
          const {
            hostPlayerId: _host,
            guestPlayerId: _guest,
            ...update
          } = delta;
          assert.ok(isMatchSyncUpdate(update) && update.type === "delta");
          assert.deepEqual(
            applyMatchSyncDelta(normalized, update),
            read(next.wire),
          );
        }
        beforeWin = wire;
        ({ wire, pair } = next);
      }
      assert.deepEqual(wire.result, { winner: "black", reason: "score" });
      const missing = read({ ...wire, result: null });
      const active = read({ ...beforeWin, revision: wire.revision });
      const live = new LiveRoundSync();
      live.seed(read(beforeWin));
      assert.equal(live.accept(missing), null);
      assert.equal(live.awaitingResult, true);
      assert.equal(live.accept(active), null);
      assert.deepEqual(live.accept(read(wire)), read(wire));
      assert.deepEqual(reconcileRound(missing), {
        kind: "wait",
        recovery: { verifyAfter: wire.revision },
      });
      assert.equal(
        inspectMatchResult(
          read({ ...wire, result: { winner: "white", reason: "score" } }),
        ).phase,
        "unverified",
      );
      assert.deepEqual(Object.values(streams), [[], []]);
    },
  );
}

test("ordered and legacy recovery agree across variants even when a stored label is outdated", () => {
  const replay = new RoundReplay();
  for (const variant of Object.values(GameVariant)) {
    const round = run("white", variant);
    for (const { wire, pair } of [
      round.current(),
      round.advance(first),
      round.advance("z"),
    ]) {
      const ordered = read(wire);
      assert.deepEqual(summary(ordered), summary(pair));
      const verified = replay.inspect(ordered);
      assert.ok(verified.phase === "ongoing");
      assert.equal(verified.game.gameModel.variant, variant);
      assert.equal(verified.game.gameModel.toFen(), wire.checkpoint.white);
    }
  }
});

test("a takeback after board handoff replays only the confirmed branch", () => {
  const r = run();
  const replay = new RoundReplay();
  const before = read(r.advance(first).wire);
  replay.inspect(before);
  const handed = required(replay.take(before));
  assert.equal(handed.gameModel.playFen(second).kind, "complete");
  const undone = r.advance("z");
  const normalized = read(undone.wire);
  assert.equal(normalized.ordered?.count, 2);
  assert.equal(normalized.ordered?.actions, first + "-z");
  assert.deepEqual(summary(normalized), summary(undone.pair));
  const result = replay.inspect(normalized);
  assert.ok(result.phase === "ongoing");
  assert.equal(result.game.gameModel.toFen(), new Game().toFen());
  assert.notEqual(result.game.gameModel.toFen(), handed.gameModel.toFen());
  const decision = reconcileRound(normalized);
  assert.ok(decision.kind === "play");
  const stale = reconcileRound(
    { ...before, revision: 100 },
    {
      observedRevision: normalized.revision,
      progress: decision.progress,
      recovery: null,
    },
  );
  assert.equal(stale.kind, "stale");
});

test("a copied join checkpoint remains valid after takebacks but an unseen position from the same turn does not", () => {
  const round = run();
  const joined = round.advance(first).wire.checkpoint.white;
  round.advance(second);
  const replay = new RoundReplay();
  const prior = read(round.advance("l8,5;l7,4").wire);
  assert.equal(replay.inspect(prior).phase, "ongoing");
  const back = round.advance("z").wire;
  const copied = read({
    ...back,
    checkpoint: { ...back.checkpoint, black: joined },
  });
  const restored = replay.inspect(copied);
  assert.ok(restored.phase === "ongoing");
  assert.equal(restored.game.gameModel.toFen(), back.checkpoint.white);
  const alternate = run().advance("l10,5;l9,5").wire.checkpoint.white;
  const mismatch = read({
    ...back,
    checkpoint: { ...back.checkpoint, black: alternate },
  });
  assert.equal(replay.inspect(mismatch).phase, "unknown");
});

test("surrender and timer receipts require consistent players, checkpoints and explicit winners", () => {
  const r = run("black");
  const { wire, pair } = r.advance(first);
  for (const reason of /** @type {const} */ (["timer", "surrender"])) {
    const update =
      reason === "timer"
        ? {
            guestMatch: {
              ...wire.guestMatch,
              timer: { state: /** @type {const} */ ("finished") },
            },
          }
        : {
            hostMatch: {
              ...wire.hostMatch,
              status: /** @type {const} */ ("surrendered"),
            },
          };
    const final = {
      ...wire,
      ...update,
      result: { reason, winner: /** @type {const} */ ("white") },
    };
    const restored = read(final);
    assert.deepEqual(
      summary(restored),
      summary({
        ...pair,
        hostMatch: { ...pair.hostMatch, ...final.hostMatch },
        guestMatch: { ...pair.guestMatch, ...final.guestMatch },
      }),
    );
    assert.equal(inspectMatchResult(restored).phase, "completed");
    for (const result of [
      null,
      { reason, winner: "black" },
      { reason: "score", winner: "white" },
    ]) {
      assert.equal(
        isReadMatchSyncResponse({ ok: true, snapshot: { ...final, result } }),
        false,
      );
    }
  }
});

for (const reason of /** @type {const} */ (["timer", "surrender"])) {
  test(`an unverified ${reason} still requires a verified ending across protocol changes`, () => {
    const round = run();
    const { pair, wire } = round.advance(first);
    const ended = {
      ...pair,
      ...(reason === "timer"
        ? {
            guestMatch: {
              ...pair.guestMatch,
              timer: { state: /** @type {const} */ ("finished") },
            },
          }
        : {
            hostMatch: {
              ...pair.hostMatch,
              status: /** @type {const} */ ("surrendered"),
            },
          }),
    };
    const result = { reason, winner: /** @type {const} */ ("black") };
    const incomplete = {
      ...ended,
      hostMatch: { ...ended.hostMatch, fen: wire.checkpoint.black },
    };
    const ordered = read(roundWire(incomplete, first, result));
    const verified = read(roundWire({ ...ended, revision: 4 }, first, result));
    for (const disputed of [incomplete, ordered]) {
      const held = reconcileRound(disputed);
      assert.equal(held.kind, "wait");
      assert.equal(held.recovery, "finish");
      /** @type {import("../src/connection/roundReconciliation.ts").RoundState} */
      const state = {
        observedRevision: 2,
        progress: null,
        recovery: held.recovery,
      };
      for (const live of [pair, read(wire)])
        assert.deepEqual(reconcileRound({ ...live, revision: 3 }, state), held);
      assert.equal(reconcileRound(verified, state).kind, "finish");
    }
  });
}

test("unsealed evidence can cross formats only at the same verified position", () => {
  const { pair, wire } = run().advance(first);
  const ordered = read(wire);
  const wrongTurn = read({ ...wire, actions: first + "|" });
  const replay = new RoundReplay();
  assert.equal(replay.confirmsUnsealed(ordered, pair), true);
  assert.equal(replay.confirmsUnsealed(pair, ordered), true);
  assert.equal(replay.confirmsUnsealed(ordered, wrongTurn), false);
  assert.equal(replay.confirmsUnsealed(pair, wrongTurn), false);
  assert.equal(replay.confirmsUnsealed(wrongTurn, pair), false);
  for (const change of [
    { revision: pair.revision - 1 },
    { matchId: "invite1" },
    { guestPlayerId: "other" },
    { hostMatch: { ...pair.hostMatch, fen: pair.guestMatch.fen } },
    {
      guestMatch: {
        ...pair.guestMatch,
        timer: { state: /** @type {const} */ ("finished") },
      },
    },
    { hostMatch: null },
  ])
    assert.equal(
      replay.confirmsUnsealed(ordered, { ...pair, ...change }),
      false,
    );
});

test("malformed logs never become a partially verified position", () => {
  const r = run();
  const { wire } = r.advance(first);
  for (const actions of [
    "-x",
    "x--y",
    "x-",
    "|",
    "x||",
    "|x",
    "x-|y",
    "x|-y",
    "x".repeat(MAX_MATCH_HISTORY_BYTES + 1),
    "z-".repeat(MAX_MATCH_HISTORY_ENTRIES) + "z",
  ]) {
    assert.equal(
      isReadMatchSyncResponse({ ok: true, snapshot: { ...wire, actions } }),
      false,
    );
  }
  for (const patch of [
    { revision: -1 },
    { guestPlayerId: wire.hostPlayerId },
    { guestMatch: wire.hostMatch },
    { hostMatch: { ...wire.hostMatch, flatMovesString: first } },
    { checkpoint: { white: wire.checkpoint.white } },
    { result: { reason: "other", winner: "white" } },
    { extra: 1 },
  ])
    assert.equal(
      isReadMatchSyncResponse({ ok: true, snapshot: { ...wire, ...patch } }),
      false,
    );
  for (const corrupt of [
    { ...wire, actions: first + "|" },
    { ...wire, actions: "z" },
    { ...wire, actions: "opaque" },
    { ...wire, checkpoint: { ...wire.checkpoint, white: new Game().toFen() } },
    { ...wire, checkpoint: { ...wire.checkpoint, black: "unknown" } },
  ])
    assert.equal(reconcileRound(read(corrupt)).kind, "stale");
  const disputed = read({
    ...wire,
    result: { reason: "score", winner: "white" },
  });
  assert.equal(reconcileRound(disputed).kind, "wait");
});

test("one action cursor covers batched moves, skipped optimistic inputs and takebacks across turns", () => {
  const actions = "A-B-C|D-z-E|F-G-H|I";
  const all = [...roundInputs(actions)];
  for (const log of [actions, actions + "|"]) {
    const history = {
      actions: log,
      count: all.length,
      next: /** @type {const} */ ("white"),
      result: null,
    };
    for (let i = 0; i <= all.length + 1; i++) {
      assert.deepEqual(
        [...unseenRoundInputs(history, i)],
        [...roundInputs(log)].slice(i),
      );
    }
  }
});
test("a changed seat cannot reassign a confirmed action even when the log text matches", () => {
  const round = run("white");
  const accepted = read(round.advance(first).wire);
  const decision = reconcileRound(accepted);
  assert.ok(decision.kind === "play");
  const replacement = run("black").advance(first);
  const swapped = read({
    ...replacement.wire,
    revision: accepted.revision + 1,
  });
  assert.equal(
    reconcileRound(swapped, {
      observedRevision: accepted.revision,
      progress: decision.progress,
      recovery: null,
    }).kind,
    "stale",
  );
});
test("ordered deltas require the expected actor, cursor, revision, open round and complete input boundaries", () => {
  const r = run();
  const initial = read(r.current().wire);
  const step = r.advance(first);
  const delta = {
    type: /** @type {const} */ ("delta"),
    schemaVersion: /** @type {const} */ (3),
    inviteId: "invite",
    matchId: "invite",
    baseRevision: 1,
    revision: 2,
    playerId: "host",
    from: 0,
    append: first,
    checkpoint: step.wire.checkpoint.white,
  };
  assert.equal(applyMatchSyncDelta({ ...initial, revision: 8 }, delta), null);
  for (const patch of [
    { playerId: "guest" },
    { from: 1 },
    { baseRevision: 0 },
    { inviteId: "other", matchId: "other" },
    { baseRevision: 8, revision: 9 },
    { inviteId: "another" },
    { matchId: "invite1" },
    { revision: 4 },
  ])
    assert.equal(applyMatchSyncDelta(initial, { ...delta, ...patch }), null);
  for (const patch of [
    { from: -1 },
    { from: 1.1 },
    { append: "|a" },
    { append: "a-b-|" },
    { append: "a|b" },
    { append: "a--b" },
    { append: "" },
    { append: "a||" },
    { checkpoint: "" },
    { unexpected: true },
  ])
    assert.equal(isMatchSyncUpdate({ ...delta, ...patch }), false);
  const ended = read({
    ...r.current().wire,
    hostMatch: { ...step.wire.hostMatch, status: "surrendered" },
    result: { winner: "black", reason: "surrender" },
  });
  assert.equal(
    applyMatchSyncDelta(ended, {
      ...delta,
      revision: 3,
      baseRevision: 2,
      from: 1,
    }),
    null,
  );
  const { ordered: _ordered, ...legacy } = initial;
  assert.equal(applyMatchSyncDelta(legacy, delta), null);
  assert.deepEqual(applyMatchSyncDelta(initial, delta), read(step.wire));
});

test("a partial legacy echo retains a verified ordered result without raising the revision", () => {
  const { wire } = run().advance(first);
  const final = read({
    ...wire,
    hostMatch: { ...wire.hostMatch, status: "surrendered" },
    result: { reason: "surrender", winner: "black" },
  });
  const accepted = reconcileRound(final);
  assert.equal(accepted.kind, "finish");
  const state = {
    progress: accepted.progress,
    recovery: null,
    observedRevision: final.revision,
  };
  const { ordered: _ordered, ...pair } = final;
  const echo = { ...pair, revision: final.revision + 1, guestMatch: null };
  const { pair: restored, decision } = resolveRound(echo, state, null, "live");
  assert.equal(restored, final);
  assert.equal(decision?.kind, "finish");
  assert.equal(state.observedRevision, final.revision);
  const changed = {
    ...echo,
    hostMatch: { ...required(pair.hostMatch), fen: "different" },
  };
  assert.equal(resolveRound(changed, state, null, "live").pair, changed);
});
