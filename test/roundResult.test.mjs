import assert from "node:assert/strict";
import test from "node:test";
import { Game } from "mons-rules";
import { createTestSession, showTestArchive } from "./fixtures/gameSession.mjs";
import { resignationOutcome } from "../src/game/roundResult.ts";

function connectedRound() {
  const session = createTestSession();
  session.openInvite(false);
  session.beginConnection(true);
  session.boardView.installLiveMatch("round");
  session.completeConnection();
  return session;
}

test("a finish publishes its reason, winner and animation together, including after a dispute", () => {
  const session = connectedRound();
  let verifying = false;
  /** @type {unknown[]} */
  const publications = [];
  session.bindControls({
    getCurrentSessionId: () => 1,
    isAwaitingMatchResult: () => verifying,
    isSeriesEnded: () => false,
    updateGameControlsContext(context, facts) {
      publications.push([
        context.isGameOver,
        context.isAwaitingMatchResult,
        facts.matchRepairStalled,
        session.resignedColor,
        session.winnerByTimerColor,
        session.wagerOutcomeAnimationAllowed,
      ]);
    },
  });
  session.finishRound(resignationOutcome("white"), true);
  verifying = true;
  session.deferResult();
  session.setMatchRepairStalled(true);
  session.finishRound({ reason: "timer", winner: "black" });
  session.confirmResult();
  assert.deepEqual(publications, [
    [false, false, false, undefined, undefined, false],
    [true, false, false, "white", undefined, true],
    [false, true, false, "white", undefined, true],
    [false, true, true, "white", undefined, true],
    [true, false, false, undefined, "black", false],
  ]);
  assert.deepEqual(session.roundResult, {
    kind: "finished",
    outcome: { reason: "timer", winner: "black" },
    animateWager: false,
  });
});

test("only a matching repair can preserve an unplayed payout animation", () => {
  for (const change of [
    "none",
    "played",
    "position",
    "winner",
    "round",
    "reconnect",
    "resume",
  ]) {
    const session = connectedRound();
    const original = new Game();
    const next = new Game();
    session.finishRound(resignationOutcome("black"), true);
    if (change === "played") session.consumeWagerAnimation();
    session.deferResult();
    session.deferResult();
    if (change === "position")
      assert.equal(next.playFen("l10,3;l9,3").kind, "complete");
    if (change === "reconnect") session.recoverPlayer(true);
    session.restoreRound(
      change === "round" ? "other" : "round",
      original,
      next,
      change === "resume" ? undefined : change === "winner" ? "white" : "black",
    );
    assert.equal(
      session.wagerOutcomeAnimationAllowed,
      change === "none",
      change,
    );
    session.confirmResult();
    assert.equal(
      session.roundResult.kind,
      change === "resume" ? "playing" : "finished",
    );
    assert.equal(session.isGameOver, change !== "resume");
    session.consumeWagerAnimation();
    assert.equal(session.wagerOutcomeAnimationAllowed, false);
  }
});

test("a verified timer behind an archive replaces the resignation only when live play is displayed", () => {
  const session = connectedRound();
  showTestArchive(session);
  const archive = session.boardView.archive;
  session.finishRound(resignationOutcome("black"));
  session.deferTimerUntilLive();
  session.confirmResult();
  assert.equal(session.isGameOver, false);
  assert.equal(session.resignedColor, undefined);
  assert.equal(session.winnerByTimerColor, undefined);
  assert.equal(session.boardView.archive, archive);
  session.boardView.showLive();
  session.finishRound({ reason: "timer", winner: "white" });
  assert.equal(session.roundResult.kind, "finished");
  assert.equal(session.winnerByTimerColor, "white");
  session.resetRound();
  assert.deepEqual(session.roundResult, { kind: "playing" });
});

test("restoring a position without its result keeps verification until play resumes", () => {
  const session = connectedRound();
  const game = new Game();
  let awaiting = true;
  let retry = false;
  session.bindControls({
    getCurrentSessionId: () => 1,
    isAwaitingMatchResult: () => awaiting,
    isSeriesEnded: () => false,
    updateGameControlsContext(context, facts) {
      retry = context.isAwaitingMatchResult && facts.matchRepairStalled;
    },
  });
  session.finishRound(resignationOutcome("black"), true);
  session.deferResult();
  session.restoreRound("round", game, game, undefined);
  session.setMatchRepairStalled(true);
  assert.equal(retry, true);
  session.restoreRound("round", game, game, undefined);
  assert.equal(retry, true);
  assert.equal(session.roundResult.kind, "verifying");
  assert.equal(session.resignedColor, undefined);
  assert.equal(session.wagerOutcomeAnimationAllowed, false);
  awaiting = false;
  session.restoreRound("round", game, game, undefined);
  assert.equal(retry, false);
  assert.deepEqual(session.roundResult, { kind: "playing" });
});

test("an accepted rematch can wait on the current connection until its own position arrives", () => {
  const session = connectedRound();
  session.finishRound({ reason: "score", winner: "black" });
  session.confirmResult();
  session.waitForRematch("requested");
  assert.equal(session.didConnect, true);
  assert.equal(session.isGameOver, true);
  session.waitForRematch("created");
  session.resetRound();
  assert.equal(session.isReconnect, true);
  assert.equal(session.didConnect, false);
  assert.equal(session.isWaitingForRematchResponse, true);
  assert.equal(session.isGameOver, false);
  session.beginConnection(true);
  session.completeConnection();
  assert.equal(session.isWaitingForRematchResponse, false);
  assert.equal(session.didConnect, true);
  assert.deepEqual(session.roundResult, { kind: "playing" });
});

test("recovering a different round keeps its journal's verification and retry controls", () => {
  const session = connectedRound();
  let awaiting = true;
  let retry = false;
  session.bindControls({
    getCurrentSessionId: () => 1,
    isAwaitingMatchResult: () => awaiting,
    isSeriesEnded: () => false,
    updateGameControlsContext(context, facts) {
      retry = context.isAwaitingMatchResult && facts.matchRepairStalled;
    },
  });
  session.deferResult();
  session.recoverPlayer(true, true);
  session.resetRound();
  assert.equal(session.isAwaitingMatchResult, true);
  session.setMatchRepairStalled(true);
  assert.equal(retry, true);
  session.setMatchRepairStalled(false);
  assert.equal(retry, false);
  assert.equal(session.roundResult.kind, "verifying");
  awaiting = false;
  session.restoreRound("next", new Game(), new Game(), undefined);
  assert.equal(session.isAwaitingMatchResult, false);
  assert.deepEqual(session.roundResult, { kind: "playing" });
});
