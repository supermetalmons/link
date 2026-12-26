import assert from "node:assert/strict";
import test from "node:test";
import { Game, resolveMatch } from "mons-rules";
import type { GameSessionMatch } from "@mons/shared/game-sessions";
import {
  resolveMatchOutcome,
  type MatchWinnerResolution,
} from "@mons/shared/match-protocol";
import { resolveMatchWinner } from "../../../runtime/matchOutcome.js";
import { isCompletedMatchPair } from "../../../../src/connection/matchCompletion.ts";
import { canonicalScoreMatchPair } from "../../../../test/fixtures/completedMatchPair.mjs";
import { completionVerdict } from "../src/matchCompletion.ts";
import { matchDocumentFixture } from "./matchRecordFixture.ts";
import { AuthApiFailure } from "../src/authErrors.ts";
import { resolveRatingResult } from "../src/ratingPlan.ts";
import { resolveWagerMatchResult } from "../src/wagerOutcome.ts";

async function checkPair(
  first: GameSessionMatch,
  second: GameSessionMatch,
  expected: MatchWinnerResolution,
) {
  for (const reverse of [false, true]) {
    const hostMatch = reverse ? second : first;
    const guestMatch = reverse ? first : second;
    const winner =
      !reverse || !expected.winner
        ? expected.winner
        : expected.winner === "player"
          ? "opponent"
          : "player";
    const outcome = { ...expected, winner };
    assert.deepEqual(
      resolveMatchOutcome(hostMatch, guestMatch, { Game, resolveMatch }),
      outcome,
    );
    if (hostMatch.fen && guestMatch.fen)
      assert.deepEqual(
        completionVerdict(
          matchDocumentFixture(hostMatch),
          matchDocumentFixture(guestMatch),
        ),
        outcome,
      );
    assert.deepEqual(await resolveMatchWinner(hostMatch, guestMatch), outcome);
    assert.equal(
      isCompletedMatchPair({ hostMatch, guestMatch }),
      winner !== null,
    );
    if (!winner) {
      assert.equal(resolveWagerMatchResult(hostMatch, guestMatch), "none");
      assert.throws(
        () => resolveRatingResult(hostMatch, guestMatch),
        (error: unknown) =>
          error instanceof AuthApiFailure && error.status === 409,
      );
      continue;
    }
    const result = winner === "player" ? "win" : "gg";
    assert.equal(resolveWagerMatchResult(hostMatch, guestMatch), result);
    assert.equal(resolveRatingResult(hostMatch, guestMatch), result);
  }
}

test("recovery, brackets, ratings and wagers agree in both player orders", async () => {
  const { hostMatch: white, guestMatch: black } = canonicalScoreMatchPair();
  await checkPair(white, black, { winner: "opponent", reason: "winner-color" });
  const unfinished = canonicalScoreMatchPair({ completed: false });
  await checkPair(unfinished.hostMatch, unfinished.guestMatch, {
    winner: null,
    reason: "pending",
  });
  await checkPair(
    white,
    { ...black, flatMovesString: "invalid" },
    { winner: null, reason: "invalid-game" },
  );
  await checkPair(
    white,
    { ...black, fen: "invalid" },
    { winner: null, reason: "invalid-game" },
  );
  await checkPair({ ...white, fen: "invalid" }, black, {
    winner: null,
    reason: "invalid-game",
  });
  await checkPair(
    white,
    { ...black, color: "white" },
    { winner: null, reason: "invalid-colors" },
  );
  await checkPair(
    white,
    { ...black, fen: "" },
    { winner: null, reason: "missing-fen" },
  );
  await checkPair(
    white,
    { ...black, status: "surrendered" },
    { winner: null, reason: "conflicting-results" },
  );
  await checkPair({ ...white, timer: { state: "finished" } }, black, {
    winner: null,
    reason: "conflicting-results",
  });
  await checkPair({ ...white, status: "surrendered" }, black, {
    winner: "opponent",
    reason: "surrender-or-timer",
  });
  await checkPair({ ...white, status: "surrendered", fen: "invalid" }, black, {
    winner: "opponent",
    reason: "surrender-or-timer",
  });
});

test("opposing terminal signals never award contradictory winners", async () => {
  const { hostMatch, guestMatch } = canonicalScoreMatchPair({
    completed: false,
  });
  const finished = { state: "finished" } as const;
  const invalid = { winner: null, reason: "conflicting-results" } as const;
  await checkPair(
    { ...hostMatch, status: "surrendered" },
    { ...guestMatch, status: "surrendered" },
    invalid,
  );
  await checkPair(
    { ...hostMatch, timer: finished },
    { ...guestMatch, timer: finished },
    invalid,
  );
  await checkPair(
    { ...hostMatch, timer: finished, status: "surrendered" },
    guestMatch,
    invalid,
  );
  await checkPair(
    { ...hostMatch, status: "surrendered" },
    { ...guestMatch, timer: finished },
    { winner: "opponent", reason: "surrender-or-timer" },
  );
});

test("ordinary positions avoid parsing either move history", () => {
  const { hostMatch, guestMatch } = canonicalScoreMatchPair({
    completed: false,
  });
  const withoutHistory = (match: GameSessionMatch) => ({
    ...match,
    get flatMovesString() {
      return assert.fail("unexpected history read");
    },
  });
  assert.deepEqual(
    resolveMatchOutcome(withoutHistory(hostMatch), withoutHistory(guestMatch), {
      Game,
      resolveMatch,
    }),
    { winner: null, reason: "pending" },
  );
});
