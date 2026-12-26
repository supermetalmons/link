import { timerClaimFixture } from "./matchClaimFixture.ts";
import {
  matchDocumentFixture,
  matchRecordFixture,
} from "./matchRecordFixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { MATCH_TIMER_TERMINAL, formatMatchTimer } from "@mons/shared/timers";
import type { MatchTimerRecord } from "../src/matchTimer.ts";
import {
  buildMatchStateTimerStartCandidate,
  decideMatchStateTimerClaim,
  decideMatchStateTimerStartCommit,
  prepareMatchStateTimerStart,
  validateEventTimer,
  type TimerPair,
} from "../src/matchStateTimerPolicy.ts";
import type { MatchStateClaimTimerRequest } from "../src/matchStateTypes.ts";

const nowMs = 200_000;
const request: MatchStateClaimTimerRequest = {
  inviteId: "invite-one",
  matchId: "invite-one",
  epoch: 1,
  playerId: "host-login",
  opponentId: "guest-login",
};
const marker = { timer: formatMatchTimer(7, nowMs), turnNumber: 7 };

function timerPair(
  playerFields: Partial<MatchTimerRecord> = {},
  opponentFields: Partial<MatchTimerRecord> = {},
): TimerPair {
  const base: MatchTimerRecord = {
    color: "white",
    fen: "initial",
    flatMovesString: "",
    status: "active",
    timer: { state: "idle" },
  };
  const player = { ...base, ...playerFields };
  const opponent: MatchTimerRecord = {
    ...base,
    color: "black",
    ...opponentFields,
  };
  return {
    pair: {
      ...request,
      revision: 4,
      playerMatch: matchDocumentFixture({
        ...player,
        version: 2,
      }),
      opponentMatch: matchDocumentFixture({ ...opponent, version: 2 }),
      claim: null,
    },
    player,
    opponent,
    game: {
      activeColor: "black",
      historyValid: true,
      turnNumber: 7,
      winner: undefined,
    },
  };
}

test("timer start creates the current deadline for idle or older timers", () => {
  for (const timer of [
    { state: "idle" as const },
    formatMatchTimer(6, nowMs - 1000),
  ]) {
    const current = timerPair({ timer });
    const before = structuredClone(current);
    const prepared = prepareMatchStateTimerStart(current);
    assert.deepEqual(buildMatchStateTimerStartCandidate(prepared, nowMs), {
      timer: formatMatchTimer(7, nowMs + 90_500),
      turnNumber: 7,
    });
    assert.deepEqual(current, before);
  }
});

test("timer start preserves an existing current-turn deadline when the clock advances", () => {
  const current = timerPair({ timer: marker.timer });
  const before = structuredClone(current);
  const prepared = prepareMatchStateTimerStart(current);
  assert.deepEqual(
    buildMatchStateTimerStartCandidate(prepared, nowMs + 5000),
    marker,
  );
  assert.deepEqual(current, before);
});

test("timer start rejects a stored timer ahead of the current turn", () => {
  const current = timerPair({ timer: formatMatchTimer(8, nowMs) });
  const before = structuredClone(current);
  for (const decide of [
    () => prepareMatchStateTimerStart(current),
    () => decideMatchStateTimerStartCommit(current, marker),
  ]) {
    assert.throws(decide, {
      status: 409,
      code: "failed-precondition",
      message: "game state changed.",
    });
  }
  assert.deepEqual(current, before);
});

test("timer start applies and replays a timer while preserving non-timer fields", () => {
  const initial = timerPair();
  const current = timerPair(
    { timer: marker.timer },
    { timer: formatMatchTimer(6, nowMs - 1000) },
  );
  const before = structuredClone(current);
  const decision = decideMatchStateTimerStartCommit(current, marker);
  assert.equal(decision.changed, false);
  assert.equal(decision.timer, marker.timer);
  assert.deepEqual(decision.playerMatch, current.pair.playerMatch);
  assert.deepEqual(current, before);

  const first = decideMatchStateTimerStartCommit(initial, marker);
  assert.equal(first.changed, true);
  assert.deepEqual(first.playerMatch, {
    ...matchRecordFixture(initial.pair.playerMatch),
    timer: marker.timer,
  });
  assert.deepEqual(initial.player.timer, { state: "idle" });
  assert.deepEqual(matchRecordFixture(initial.pair.playerMatch)?.timer, {
    state: "idle",
  });
});

test("timer start distinguishes ahead markers from malformed or mismatched markers", () => {
  const current = timerPair();
  for (const timer of [formatMatchTimer(8, nowMs)]) {
    assert.throws(
      () =>
        decideMatchStateTimerStartCommit(current, {
          timer,
          turnNumber: 8,
        }),
      {
        status: 409,
        code: "failed-precondition",
        message: "game state changed.",
      },
    );
  }
  for (const invalid of [
    { timer: "malformed", turnNumber: 7 },
    { timer: formatMatchTimer(6, nowMs), turnNumber: 7 },
    { timer: formatMatchTimer(6, nowMs), turnNumber: 6 },
  ]) {
    assert.throws(
      () => decideMatchStateTimerStartCommit(current, invalid as never),
      {
        status: 503,
        code: "unavailable",
        message: "gameplay-service-unavailable",
      },
    );
  }
});

test("timer decisions preserve terminal, history, then turn error precedence", () => {
  const current = timerPair({ timer: marker.timer });
  current.game.historyValid = false;
  current.game.activeColor = "white";
  current.game.winner = "white";
  const start = () => decideMatchStateTimerStartCommit(current, marker);
  const prepare = () => prepareMatchStateTimerStart(current);
  const claim = () => decideMatchStateTimerClaim(current, request, nowMs);
  for (const decide of [prepare, start, claim]) {
    assert.throws(decide, { message: "game is already over." });
  }
  current.game.winner = undefined;
  for (const decide of [prepare, start, claim]) {
    assert.throws(decide, { message: "something is wrong with the moves." });
  }
  current.game.historyValid = true;
  for (const decide of [prepare, start])
    assert.throws(decide, { message: "can't start a timer on your own turn." });
  assert.throws(claim, {
    message: "can't claim timer victory on your own turn.",
  });
});

test("timer claim accepts the exact deadline and preserves unrelated state", () => {
  const current = timerPair({ timer: marker.timer });
  const before = structuredClone(current);
  assert.throws(() => decideMatchStateTimerClaim(current, request, nowMs - 1), {
    status: 409,
    code: "failed-precondition",
    message: "can't claim yet, 1 ms remaining",
  });
  const decision = decideMatchStateTimerClaim(current, request, nowMs);
  assert.equal(decision.changed, true);
  assert.equal(decision.claimedAtMs, nowMs);
  assert.deepEqual(decision.playerMatch, {
    ...matchRecordFixture(current.pair.playerMatch),
    timer: MATCH_TIMER_TERMINAL,
  });
  assert.deepEqual(decision.claim, {
    schemaVersion: 1,
    status: "claimed",
    playerId: request.playerId,
    opponentId: request.opponentId,
    inviteId: request.inviteId,
    timer: marker.timer,
    turnNumber: marker.turnNumber,
    claimedAtMs: nowMs,
    expiresAtMs: null,
  });
  assert.deepEqual(current, before);
});

test("timer claim honors pending fences until their exact expiry", () => {
  const current = timerPair({ timer: marker.timer });
  current.pair.claim = timerClaimFixture({
    status: "pending",
    inviteId: request.inviteId,
    playerId: request.playerId,
    opponentId: request.opponentId,
    expiresAtMs: nowMs + 1,
  });
  assert.throws(() => decideMatchStateTimerClaim(current, request, nowMs), {
    message: "game state changed.",
  });
  assert.equal(
    decideMatchStateTimerClaim(current, request, nowMs + 1).changed,
    true,
  );
});

test("only matching pending clocks or expired earlier turns permit a live claim", () => {
  const current = timerPair({ timer: marker.timer });
  const pending = {
    status: "pending",
    inviteId: request.inviteId,
    playerId: request.playerId,
    opponentId: request.opponentId,
    ...marker,
    expiresAtMs: nowMs,
  };
  for (const change of [
    { inviteId: "other" },
    { playerId: request.opponentId, opponentId: request.playerId },
    { timer: formatMatchTimer(7, nowMs - 1) },
    { timer: formatMatchTimer(7, nowMs + 1) },
    { timer: formatMatchTimer(8, nowMs), turnNumber: 8 },
  ]) {
    current.pair.claim = timerClaimFixture({ ...pending, ...change });
    const before = structuredClone(current);
    assert.throws(() => decideMatchStateTimerClaim(current, request, nowMs), {
      message: "match-state-event-claim-conflict",
    });
    assert.deepEqual(current, before);
  }
  for (const turnNumber of [6, 7]) {
    current.pair.claim = timerClaimFixture({
      ...pending,
      timer: formatMatchTimer(turnNumber, nowMs),
      turnNumber,
    });
    const { claim } = decideMatchStateTimerClaim(current, request, nowMs);
    assert.deepEqual(claim.timer, marker.timer);
    assert.equal(claim.turnNumber, marker.turnNumber);
  }
});

test("terminal claim replay retains the committed timestamp and original timer", () => {
  const initial = timerPair({ timer: marker.timer });
  const first = decideMatchStateTimerClaim(initial, request, nowMs);
  const replay = timerPair({ timer: MATCH_TIMER_TERMINAL });
  replay.pair.claim = first.claim;
  replay.game.activeColor = "white";
  replay.game.historyValid = false;
  replay.game.winner = "white";
  const before = structuredClone(replay);

  const decision = decideMatchStateTimerClaim(replay, request, nowMs + 5000);
  assert.equal(decision.changed, false);
  assert.equal(decision.claimedAtMs, nowMs);
  assert.deepEqual(decision.claim, first.claim);
  assert.deepEqual(decision.playerMatch, replay.pair.playerMatch);
  assert.deepEqual(replay, before);
});

test("an expired timer repair requires the same game, winner, opponent and turn", () => {
  const sealedAtMs = nowMs - 5;
  const pending = {
    status: "pending",
    inviteId: request.inviteId,
    playerId: request.playerId,
    opponentId: request.opponentId,
    ...marker,
    expiresAtMs: nowMs,
  };
  for (const change of [
    { inviteId: "other" },
    { playerId: "other" },
    { opponentId: "other" },
    { timer: formatMatchTimer(6, nowMs), turnNumber: 6 },
    { expiresAtMs: nowMs + 1 },
  ]) {
    const replay = timerPair({ timer: MATCH_TIMER_TERMINAL });
    replay.pair.claim = timerClaimFixture({ ...pending, ...change });
    const before = structuredClone(replay);
    assert.throws(
      () => decideMatchStateTimerClaim(replay, request, nowMs, sealedAtMs),
      { message: "match-state-event-claim-conflict" },
    );
    assert.deepEqual(replay, before);
  }
});

test("event timers require the defending player to be on move with valid history and compatible timing evidence", () => {
  const { player, opponent, game } = timerPair({ timer: marker.timer });
  const claim = decideMatchStateTimerClaim(
    timerPair({ timer: marker.timer }),
    request,
    nowMs,
  ).claim;
  const validate = (
    state = game,
    local: typeof marker.timer | null = marker.timer,
    evidence = claim,
    actor = player,
  ) => validateEventTimer(actor, opponent, state, local, evidence, nowMs);
  assert.deepEqual(validate(), marker.timer);
  assert.deepEqual(validate(game, null), marker.timer);
  for (const reject of [
    () => validate({ ...game, activeColor: player.color }),
    () => validate({ ...game, historyValid: false }),
    () => validate({ ...game, winner: opponent.color }),
    () => validate({ ...game, turnNumber: 9 }),
    () => validate(game, formatMatchTimer(7, nowMs - 1)),
    () =>
      validate(game, null, { ...claim, timer: formatMatchTimer(7, nowMs - 1) }),
    () => validate(game, null, { ...claim, claimedAtMs: nowMs - 1 }),
    () => validate(game, null, { ...claim, claimedAtMs: nowMs + 1 }),
    () => validate(game, null, claim, { ...player, timer: { state: "idle" } }),
    () =>
      validate(
        game,
        null,
        { ...claim, turnNumber: 8, timer: MATCH_TIMER_TERMINAL },
        { ...player, timer: MATCH_TIMER_TERMINAL },
      ),
  ])
    assert.throws(reject, { message: "match-state-event-claim-conflict" });
});

test("event timers reject competing clocks without confusing an earlier turn for the current one", () => {
  const { player, opponent, game } = timerPair({ timer: marker.timer });
  const validate = (turn: number, source: "record" | "marker") => {
    const competing = formatMatchTimer(turn, nowMs + 500);
    return validateEventTimer(
      player,
      source === "record" ? { ...opponent, timer: competing } : opponent,
      game,
      marker.timer,
      null,
      nowMs,
      source === "marker" ? competing : undefined,
    );
  };
  for (const source of ["record", "marker"] as const) {
    assert.equal(validate(6, source), marker.timer);
    for (const turn of [7, 8])
      assert.throws(() => validate(turn, source), {
        message: "match-state-event-claim-conflict",
      });
  }
});

test("the opponent's clock alone can never establish an elapsed timeout", () => {
  const { player, opponent, game } = timerPair({ timer: MATCH_TIMER_TERMINAL });
  const terminal = decideMatchStateTimerClaim(
    timerPair({ timer: MATCH_TIMER_TERMINAL }),
    request,
    nowMs,
  ).claim;
  for (const source of ["event", "local"] as const) {
    for (const claim of [null, terminal]) {
      for (const deadline of [nowMs - 1, nowMs + 1]) {
        const old = formatMatchTimer(game.turnNumber - 1, deadline);
        for (const form of ["marker", "document", "both"] as const) {
          const validate = (own: typeof marker.timer | null) =>
            validateEventTimer(
              player,
              form === "marker" ? opponent : { ...opponent, timer: old },
              game,
              own,
              claim,
              nowMs,
              form === "document" ? undefined : old,
              source,
            );
          assert.throws(() => validate(null), {
            message: "match-state-event-claim-conflict",
          });
          assert.equal(validate(marker.timer), marker.timer);
        }
      }
    }
  }
});

test("only a matching local timeout can disambiguate copied same-turn markers", () => {
  const pair = timerPair({ timer: marker.timer });
  const { game, opponent, player } = pair;
  const { claim } = decideMatchStateTimerClaim(pair, request, nowMs);
  for (const timer of [marker.timer, MATCH_TIMER_TERMINAL]) {
    const validate = (
      evidence: Parameters<typeof validateEventTimer>[4],
      own: typeof marker.timer | null = marker.timer,
      other = marker.timer,
      defender = opponent,
      source: "event" | "local" = "local",
    ) =>
      validateEventTimer(
        { ...player, timer },
        defender,
        game,
        own,
        evidence,
        nowMs,
        other,
        source,
      );
    assert.deepEqual(validate(claim), marker.timer);
    for (const reject of [
      () => validate(null),
      () =>
        validate({
          ...claim,
          status: "pending",
          claimedAtMs: null,
          expiresAtMs: nowMs,
          timer: marker.timer,
        }),
      () => validate({ ...claim, timer: MATCH_TIMER_TERMINAL }),
      () => validate({ ...claim, claimedAtMs: nowMs - 1 }),
      () => validate(claim, null),
      () => validate(claim, formatMatchTimer(7, nowMs - 1)),
      () => validate(claim, marker.timer, formatMatchTimer(8, nowMs)),
      () =>
        validate(claim, marker.timer, marker.timer, {
          ...opponent,
          timer: marker.timer,
        }),
      () => validate(claim, marker.timer, marker.timer, opponent, "event"),
    ])
      assert.throws(reject, { message: "match-state-event-claim-conflict" });
  }
});
