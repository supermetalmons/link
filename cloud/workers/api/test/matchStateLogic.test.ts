import { readMatchDocument } from "../src/matchRecordCodec.ts";
import { readRetainedTimerClaim } from "../src/matchClaimCodec.ts";
import { retainedInviteSourceFixture } from "./inviteDocumentFixture.ts";
import { timerClaimFixture } from "./matchClaimFixture.ts";
import { matchDocumentFixture } from "./matchRecordFixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { Game } from "mons-rules";
import {
  compactMove,
  isMoveCommand,
  isMoveInput,
  isSocketMoveCommand,
  type SubmitMoveRequest,
} from "@mons/shared/game-sessions";
import {
  MAX_MATCH_FEN_BYTES,
  MAX_MATCH_HISTORY_BYTES,
  MAX_MATCH_HISTORY_ENTRIES,
} from "@mons/shared/match-protocol";
import { advanceRound, restoreRound } from "../src/matchRound.ts";
import {
  canonicalMatchStateJson,
  planMatchMove,
  isCommittedMatchStateClaim,
  normalizeCreatedMatchState,
} from "../src/matchStateLogic.ts";
import { formatMatchTimer } from "@mons/shared/timers";
import { submitMove } from "../src/matchMove.ts";
import { surrenderMatch } from "../src/matchSurrender.ts";
import {
  claimMatchVictoryByTimer,
  startMatchTimer,
} from "../src/matchTimer.ts";
import type { GameplayRepository } from "../src/gameplayRepository.ts";

const request = {
  inviteId: "invite-one",
  matchId: "invite-one",
  playerId: "host-login",
  previousFlatMovesString: "",
  flatMovesString: "a",
  fen: "first",
};

test("move plans isolate unverified actions and reject variant changes", () => {
  const source = matchDocumentFixture({
    timer: formatMatchTimer(7, 123),
    sessionCreation: "creation",
  });
  const next = planMatchMove(source, request);
  assert.deepEqual(next, { outcome: "append", actions: [["a", "first"]] });
  assert.equal(source.flatMovesString, "");
  assert.throws(
    () => planMatchMove(source, { ...request, gameVariant: "Other" }),
    /variant/,
  );
});

test("cumulative decisions reject an intermediate FEN mismatch", () => {
  assert.throws(
    () =>
      planMatchMove(
        matchDocumentFixture({ fen: "different", flatMovesString: "a" }),
        {
          ...request,
          fen: "second",
          flatMovesString: "a-b",
          previousStates: [
            { moveCount: 0, fen: "initial" },
            { moveCount: 1, fen: "first" },
          ],
        },
      ),
    /move-chain-conflict/,
  );
});

test("canonical JSON rejects values that cannot be retained exactly", () => {
  assert.equal(
    canonicalMatchStateJson({ b: [2, null], a: true }),
    '{"a":true,"b":[2,null]}',
  );
  assert.throws(
    () => canonicalMatchStateJson({ missing: undefined }),
    /match-state-invalid-json/,
  );
  assert.throws(
    () => canonicalMatchStateJson({ invalid: Infinity }),
    /match-state-invalid-json/,
  );
});

test("new creation normalization preserves a complete canonical record", () => {
  const input = matchDocumentFixture({
    sessionCreation: "creation",
    aura: "none",
  });
  assert.deepEqual(normalizeCreatedMatchState(input), input);
  const malformed = { ...input, custom: true };
  assert.throws(() => normalizeCreatedMatchState(malformed), /invalid/);
});

test("committed fences require complete terminal claim evidence", () => {
  const claim = timerClaimFixture({
    inviteId: "invite-one",
    playerId: "host-login",
    opponentId: "guest-login",
    status: "claimed",
    timer: formatMatchTimer(7, 123_000),
    turnNumber: 7,
    claimedAtMs: 123_001,
    expiresAtMs: null,
  });
  assert.equal(isCommittedMatchStateClaim(claim, "invite-one"), true);
  assert.throws(
    () => readRetainedTimerClaim({ ...claim, expiresAtMs: 123_010 }),
    /invalid-claim/,
  );
  assert.throws(
    () => readRetainedTimerClaim({ ...claim, turnNumber: 8 }),
    /invalid-claim/,
  );
  assert.equal(isCommittedMatchStateClaim(claim, "other-invite"), false);
});

function canonicalRepository(guestId = "guest-login") {
  const paths: string[] = [];
  const repository = {
    async readInviteMetadata(inviteId: string, signal?: AbortSignal) {
      signal?.throwIfAborted();
      paths.push(`invites/${inviteId}`);
      assert.equal(inviteId, "invite-one");
      return retainedInviteSourceFixture({
        hostId: "host-login",
        guestId,
        hostRematches: "",
        guestRematches: "",
        eventRoundIndex: 0,
        eventMatchKey: "0_0",
        eventOwned: true,
        eventId: "event-one",
      });
    },
    async readProfileOwnershipSnapshot() {
      throw new Error("unexpected-ownership-read");
    },
  } satisfies Pick<
    GameplayRepository,
    "readInviteMetadata" | "readProfileOwnershipSnapshot"
  >;
  return { repository, paths };
}

test("move and surrender authorize once before their canonical operations", async () => {
  const { repository, paths } = canonicalRepository();
  let checks = 0;
  const identity = { uid: request.playerId };
  const base = {
    ok: true as const,
    inviteId: request.inviteId,
    matchId: request.matchId,
    actorUid: request.playerId,
  };
  const deps = {
    assertMutationAllowed: async () => {
      checks++;
    },
  };
  assert.deepEqual(
    await submitMove(identity, request, repository, {
      ...deps,
      submitCanonical: async (input) => {
        assert.deepEqual(input, { ...request, opponentId: "guest-login" });
        return { ...base, outcome: "applied" };
      },
    }),
    { ...base, outcome: "applied" },
  );
  const surrender = {
    inviteId: request.inviteId,
    matchId: request.matchId,
    playerId: request.playerId,
  };
  assert.deepEqual(
    await surrenderMatch(identity, surrender, repository, {
      ...deps,
      surrenderCanonical: async () => base,
    }),
    base,
  );
  assert.equal(checks, 2);
  assert.deepEqual(paths, ["invites/invite-one", "invites/invite-one"]);
});

test("timer operations read the invite and forward its event identity", async () => {
  const { repository, paths } = canonicalRepository();
  const input = {
    inviteId: request.inviteId,
    matchId: request.matchId,
    playerId: request.playerId,
    opponentId: "guest-login",
  };
  const identity = { uid: request.playerId };
  const timer = formatMatchTimer(7, 123_000);
  assert.deepEqual(
    await startMatchTimer(identity, input, repository, {
      startCanonical: async (value) => {
        assert.deepEqual(value, input);
        return { ok: true, timer, duration: 90_000 };
      },
    }),
    { ok: true, timer, duration: 90_000 },
  );
  assert.deepEqual(
    await claimMatchVictoryByTimer(identity, input, repository, {
      claimCanonical: async (value, invite) => {
        assert.deepEqual(value, input);
        assert.equal((invite as Record<string, unknown>).eventId, "event-one");
        return { ok: true };
      },
    }),
    { ok: true },
  );
  assert.deepEqual(paths, ["invites/invite-one", "invites/invite-one"]);
});

test("unauthorized timer participants never reach the canonical operation", async () => {
  const { repository } = canonicalRepository("different-guest");
  await assert.rejects(
    startMatchTimer(
      { uid: request.playerId },
      {
        inviteId: request.inviteId,
        matchId: request.matchId,
        playerId: request.playerId,
        opponentId: "guest-login",
      },
      repository,
      {
        startCanonical: async () => {
          throw new Error("unexpected-canonical-call");
        },
      },
    ),
    /permission-denied/,
  );
});

function cumulativeMove(): SubmitMoveRequest {
  return {
    ...request,
    gameVariant: "Classic",
    previousFlatMovesString: "moves",
    flatMovesString: "moves-a-z-next",
    fen: "after-next",
    previousStates: [
      { moveCount: 1, fen: "fen" },
      { moveCount: 2, fen: "after-a" },
      { moveCount: 3, fen: "fen" },
    ],
  };
}

test("move decisions retain a stored variant when the request omits it", () => {
  const source = matchDocumentFixture({ gameVariant: "Custom" });
  const next = planMatchMove(source, request);
  assert.equal(next.outcome, "append");
  assert.equal(source.gameVariant, "Custom");
});

test("a stale opening reports the board variant conflict even when both labels agree", async () => {
  const actual = new Game({ variant: "SwappedManaRows" });
  const actor = matchDocumentFixture({
    version: 1,
    gameVariant: "Classic",
    fen: actual.toFen(),
  });
  for (const game of [new Game(), actual]) {
    const before = game.toFen();
    const move = game.playFen("l10,5;l9,4");
    assert.equal(move.kind, "complete");
    const raw = {
      ...request,
      gameVariant: actor.gameVariant,
      flatMovesString: move.inputFen,
      fen: game.toFen(),
    };
    const batch = { ...raw, previousStates: [{ moveCount: 0, fen: before }] };
    for (const input of [await compactMove(batch, before), batch, raw]) {
      if (game === actual) {
        assert.equal(planMatchMove(actor, input).outcome, "append");
      } else {
        assert.throws(() => planMatchMove(actor, input), {
          code: "failed-precondition",
          message: "match-state-game-variant-conflict",
        });
      }
    }
  }
});

test("a different position in the same legacy variant stays a history conflict", async () => {
  const game = new Game({ variant: "SwappedManaRows" });
  const actor = matchDocumentFixture({
    gameVariant: "Classic",
    fen: game.toFen(),
  });
  assert.equal(game.playFen("l10,3;l9,2").kind, "complete");
  const before = game.toFen();
  const move = game.playFen("l10,5;l9,4");
  assert.equal(move.kind, "complete");
  const batch = {
    ...request,
    gameVariant: actor.gameVariant,
    previousStates: [{ moveCount: 0, fen: before }],
    flatMovesString: move.inputFen,
    fen: game.toFen(),
  };
  for (const input of [batch, await compactMove(batch, before)]) {
    assert.throws(() => planMatchMove(actor, input), /move-chain-conflict/);
  }
});

test("cumulative moves apply from the base or any matching checkpoint", () => {
  const input = cumulativeMove();
  for (const [flatMovesString, fen] of [
    ["moves", "fen"],
    ["moves-a", "after-a"],
    ["moves-a-z", "fen"],
  ] as const) {
    const source = matchDocumentFixture({
      flatMovesString,
      fen,
      timer: formatMatchTimer(7, 123),
      status: "surrendered",
    });
    const next = planMatchMove(source, input);
    assert.equal(next.outcome, "append");
    const actions = [
      ["a", "after-a"],
      ["z", "fen"],
      ["next", "after-next"],
    ];
    assert.deepEqual(
      next.actions,
      actions.slice(flatMovesString.split("-").length - 1),
    );
    assert.equal(source.flatMovesString, flatMovesString);
  }
});

test("newer cumulative state supersedes late prefixes and preserves exact replay semantics", () => {
  const latest = cumulativeMove();
  const source = matchDocumentFixture({
    fen: latest.fen,
    flatMovesString: latest.flatMovesString,
    timer: formatMatchTimer(7, 123),
  });
  const older = {
    ...latest,
    fen: "after-a",
    flatMovesString: "moves-a",
    previousStates: latest.previousStates!.slice(0, 1),
  };
  const late = planMatchMove(source, older);
  assert.equal(late.outcome, "superseded");
  assert.deepEqual(late.value, source);
  const replay = planMatchMove(source, latest);
  assert.equal(replay.outcome, "already-applied");
  assert.deepEqual(replay.value, source);
  const legacyOlder: SubmitMoveRequest = { ...older };
  delete legacyOlder.previousStates;
  assert.throws(
    () => planMatchMove(source, legacyOlder),
    /move-chain-conflict/,
  );
  const legacyNext = {
    ...latest,
    previousFlatMovesString: latest.flatMovesString,
    flatMovesString: `${latest.flatMovesString}-last`,
    fen: "last-fen",
  };
  delete legacyNext.previousStates;
  const next = planMatchMove(source, legacyNext);
  assert.deepEqual(next, {
    outcome: "append",
    actions: [["last", "last-fen"]],
  });
});

test("cumulative moves reject divergent histories, partial-entry prefixes and mismatching FEN", () => {
  const input = cumulativeMove();
  for (const [flatMovesString, fen] of [
    ["moves-other", "after-a"],
    ["moves-aa", "after-a"],
    ["move", "fen"],
    ["", "fen"],
    ["moves", "other-base"],
    ["moves-a", "other-prefix"],
    ["moves-a-z-next", "other-target"],
  ]) {
    const source = matchDocumentFixture({
      fen,
      flatMovesString,
      timer: formatMatchTimer(7, 123),
    });
    assert.throws(() => planMatchMove(source, input), /move-chain-conflict/);
    assert.equal(source.fen, fen);
    assert.equal(source.flatMovesString, flatMovesString);
  }
  const legacy = { ...input };
  delete legacy.previousStates;
  assert.throws(
    () =>
      planMatchMove(
        matchDocumentFixture({ fen: "after-a", flatMovesString: "moves-a" }),
        legacy,
      ),
    /move-chain-conflict/,
  );
});

test("legacy moves without checkpoints can submit 65 legal actions in one turn", () => {
  const game = new Game();
  const fen = game.toFen();
  const actor = matchDocumentFixture({ color: "white", fen });
  const { round } = restoreRound([
    { uid: request.playerId, match: actor },
    {
      uid: "guest-login",
      match: matchDocumentFixture({ color: "black", fen }),
    },
  ]);
  const moves = Array.from({ length: 65 }, (_, i) =>
    i % 2 ? "z" : "l10,5;l9,4",
  );
  const previousStates = moves.map((move, moveCount) => {
    const state = { moveCount, fen: game.toFen() };
    assert.equal(game.playFen(move).kind, "complete");
    return state;
  });
  const input = {
    ...request,
    flatMovesString: moves.join("-"),
    fen: game.toFen(),
  };
  assert.ok(isMoveInput(input));
  assert.equal(isMoveInput({ ...input, previousStates }), false);
  const plan = planMatchMove(actor, input);
  assert.equal(plan.outcome, "append");
  const { value } = advanceRound(round, request.playerId, plan.actions);
  assert.equal(value.flatMovesString, input.flatMovesString);
  assert.equal(value.fen, input.fen);
  assert.equal(round.counts.white, 65);
});

test("legacy moves without checkpoints still enforce both history limits", () => {
  for (const flatMovesString of [
    "z-".repeat(MAX_MATCH_HISTORY_ENTRIES) + "z",
    "x".repeat(MAX_MATCH_HISTORY_BYTES + 1),
  ])
    assert.equal(isMoveInput({ ...request, flatMovesString }), false);
});

test("real moves and takebacks retain distinct history when the board repeats", () => {
  const game = new Game();
  const baseFen = game.toFen();
  const first = game.play([
    { kind: "position", position: { row: 10, column: 3 } },
    { kind: "position", position: { row: 9, column: 2 } },
  ]);
  assert.equal(first.kind, "complete");
  const firstFen = game.toFen();
  const undone = game.takeback();
  assert.equal(undone.kind, "complete");
  assert.equal(undone.inputFen, "z");
  assert.equal(game.toFen(), baseFen);
  const next = game.playFen(first.inputFen);
  assert.equal(next.kind, "complete");
  assert.equal(game.toFen(), firstFen);
  const final: SubmitMoveRequest = {
    ...request,
    previousFlatMovesString: "",
    flatMovesString: `${first.inputFen}-z-${next.inputFen}`,
    fen: firstFen,
    previousStates: [
      { moveCount: 0, fen: baseFen },
      { moveCount: 1, fen: firstFen },
      { moveCount: 2, fen: baseFen },
    ],
  };
  const undoOnly = {
    ...final,
    flatMovesString: `${first.inputFen}-z`,
    fen: baseFen,
    previousStates: final.previousStates!.slice(0, 2),
  };
  const undoneState = planMatchMove(
    matchDocumentFixture({
      fen: baseFen,
      flatMovesString: "",
      sessionCreation: "original-marker",
    }),
    undoOnly,
  );
  assert.deepEqual(undoneState, {
    outcome: "append",
    actions: [
      [first.inputFen, firstFen],
      ["z", baseFen],
    ],
  });
  const afterUndo = matchDocumentFixture({
    fen: baseFen,
    flatMovesString: undoOnly.flatMovesString,
  });
  assert.deepEqual(planMatchMove(afterUndo, final), {
    outcome: "append",
    actions: [[next.inputFen, firstFen]],
  });
  const stored = matchDocumentFixture({
    fen: firstFen,
    flatMovesString: final.flatMovesString,
  });
  assert.deepEqual(planMatchMove(stored, undoOnly), {
    outcome: "superseded",
    value: stored,
  });
});

test("the storage boundary rejects oversized fields before move planning", () => {
  for (const source of [
    {
      fen: "f".repeat(MAX_MATCH_FEN_BYTES + 1),
      flatMovesString: "moves-a-z-next-extra",
    },
    {
      fen: "fen",
      flatMovesString: `moves-a-z-next-${"a".repeat(MAX_MATCH_HISTORY_BYTES)}`,
    },
  ])
    assert.equal(
      readMatchDocument({ ...matchDocumentFixture({}), ...source }),
      null,
    );
});

test("move decisions reject missing and malformed stored records", () => {
  for (const value of [null, undefined])
    assert.throws(() => planMatchMove(value, request), /match-not-found/);
  for (const value of [
    [],
    false,
    {},
    { fen: "" },
    { fen: "fen", flatMovesString: 1 },
  ])
    assert.equal(readMatchDocument(value), null);
});

test("compact commands match cumulative semantics through overlapping sends, takebacks and late replies", async () => {
  const full = cumulativeMove();
  const command = await compactMove(full, "fen");
  assert.deepEqual(command.actions, [
    ["a", "after-a"],
    ["z", "fen"],
    ["next", "after-next"],
  ]);
  assert.ok(isSocketMoveCommand({ type: "move", id: "m1", command }));
  for (const [flatMovesString, fen] of [
    ["moves", "fen"],
    ["moves-a", "after-a"],
    ["moves-a-z", "fen"],
    ["moves-a-z-next", "after-next"],
    ["moves-a-z-next-next", "later"],
  ] as const) {
    const value = matchDocumentFixture({ flatMovesString, fen });
    assert.deepEqual(planMatchMove(value, command), planMatchMove(value, full));
  }
  for (const [flatMovesString, fen] of [
    ["moves", "wrong"],
    ["moves-a", "wrong"],
    ["other-a-z", "fen"],
    ["moves-x-z", "fen"],
    ["", "fen"],
  ] as const) {
    assert.throws(
      () =>
        planMatchMove(matchDocumentFixture({ flatMovesString, fen }), command),
      /move-chain-conflict/,
    );
  }
  for (const patch of [
    { v: 1 },
    { proof: "" },
    { base: -1 },
    { base: 2048 },
    { actions: [] },
    { actions: [["a-b", "fen"]] },
    { actions: [["a", ""]] },
    { actions: Array(65).fill(["a", "b"]) },
    { flatMovesString: "a" },
  ]) {
    assert.equal(isMoveCommand({ ...command, ...patch }), false);
  }
});

test("compact commands bind long prefixes without transmitting them or exceeding the history cap", async () => {
  const history = "m".repeat(MAX_MATCH_HISTORY_BYTES - 2);
  const input = {
    ...request,
    previousFlatMovesString: history,
    flatMovesString: history + "-a",
    previousStates: [{ moveCount: 1, fen: "initial" }],
  };
  const command = await compactMove(input, "initial");
  assert.ok(JSON.stringify(command).length < 300);
  const state = matchDocumentFixture({
    flatMovesString: history,
    fen: "initial",
  });
  assert.equal(planMatchMove(state, command).outcome, "append");
  assert.throws(
    () => planMatchMove(state, { ...command, actions: [["ab", "next"]] }),
    /invalid-request/,
  );
});
