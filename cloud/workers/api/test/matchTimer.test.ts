import { formatMatchTimer } from "@mons/shared/timers";
import { matchDocumentFixture } from "./matchRecordFixture.ts";
import type { MatchDocument } from "../src/matchRecordCodec.ts";
import { retainedInviteSourceFixture } from "./inviteDocumentFixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { Game } from "mons-rules";
import { AuthApiFailure } from "../src/authErrors.ts";
import type { RequestIdentity } from "../src/requestIdentity.ts";
import type { GameplayRepository } from "../src/gameplayRepository.ts";
import type {
  ProfileOwnershipQuery,
  ProfileOwnershipSnapshot,
} from "../src/profileOwnership.ts";
import {
  buildOrderedMoveHistory,
  claimMatchVictoryByTimer,
  MAX_MATCH_FEN_BYTES,
  MAX_MATCH_HISTORY_BYTES,
  MAX_MATCH_HISTORY_ENTRIES,
  parseMatchTimerRecord,
  rawMatchTimerIsTerminal,
  resolveMatchTimerGame,
  startMatchTimer,
  type MatchTimerRecord,
} from "../src/matchTimer.ts";
import { buildEventProgressPlan } from "../src/eventProgressCodec.ts";

type TimerRepository = Pick<
  GameplayRepository,
  "readInviteMetadata" | "readProfileOwnershipSnapshot"
>;

const identity: RequestIdentity = { uid: "player-1" };
const request = {
  playerId: "player-1",
  opponentId: "player-2",
  matchId: "match-1",
  inviteId: "match-1",
};
const eventInvite = {
  hostId: "player-1",
  guestId: "player-2",
  eventOwned: true,
  eventId: "event-1",
};
const startResponse = {
  ok: true as const,
  timer: formatMatchTimer(7, 100500),
  duration: 90_000 as const,
};
const claimResponse = { ok: true as const };

function timerHarness(
  operation: "start" | "claim",
  {
    invite = eventInvite as unknown,
    ownerByUid = { "player-1": "profile-1", "login-2": "profile-1" },
    onRead = () => {},
    readFailure,
    canonicalFailure,
  }: {
    invite?: unknown;
    ownerByUid?: Readonly<Record<string, string | null>>;
    onRead?: () => void;
    readFailure?: Error;
    canonicalFailure?: Error;
  } = {},
) {
  const steps: string[] = [];
  const ownershipQueries: ProfileOwnershipQuery[] = [];
  const calls: Array<{ request: typeof request; invite?: unknown }> = [];
  const repository: TimerRepository = {
    async readInviteMetadata(inviteId, signal) {
      assert.equal(inviteId, request.inviteId);
      assert.ok(signal);
      signal.throwIfAborted();
      steps.push("invite");
      onRead();
      if (readFailure) throw readFailure;
      return retainedInviteSourceFixture(
        invite as Record<string, unknown> | null,
      );
    },
    async readProfileOwnershipSnapshot(query) {
      steps.push("ownership");
      ownershipQueries.push(query);
      return ownershipSnapshot(query, ownerByUid);
    },
  };
  return {
    repository,
    steps,
    calls,
    ownershipQueries,
    async run({
      actor = identity,
      input = request,
      signal,
      assertMutationAllowed = async () => {
        steps.push("admission");
      },
    }: {
      actor?: RequestIdentity;
      input?: typeof request;
      signal?: AbortSignal;
      assertMutationAllowed?: () => Promise<void>;
    } = {}) {
      return operation === "start"
        ? startMatchTimer(actor, input, repository, {
            ...(signal ? { signal } : {}),
            assertMutationAllowed,
            async startCanonical(value) {
              steps.push("canonical");
              calls.push({ request: value });
              if (canonicalFailure) throw canonicalFailure;
              return startResponse;
            },
          })
        : claimMatchVictoryByTimer(actor, input, repository, {
            ...(signal ? { signal } : {}),
            assertMutationAllowed,
            async claimCanonical(value, inviteValue) {
              steps.push("canonical");
              calls.push({ request: value, invite: inviteValue });
              if (canonicalFailure) throw canonicalFailure;
              return claimResponse;
            },
          });
    },
  };
}

function denied(error: unknown): boolean {
  assert.ok(error instanceof AuthApiFailure);
  assert.equal(error.status, 403);
  assert.equal(error.code, "permission-denied");
  return true;
}

for (const operation of ["start", "claim"] as const) {
  test(`${operation} timer forwards the authorized request after admission`, async () => {
    const h = timerHarness(operation);
    const response = await h.run();
    assert.equal(
      response,
      operation === "start" ? startResponse : claimResponse,
    );
    assert.deepEqual(h.steps, ["invite", "admission", "canonical"]);
    assert.deepEqual(h.ownershipQueries, []);
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0]!.request, request);
    if (operation === "claim")
      assert.deepEqual(
        h.calls[0]!.invite,
        retainedInviteSourceFixture(eventInvite),
      );
  });

  test(`${operation} timer authorizes a linked login using canonical ownership`, async () => {
    const h = timerHarness(operation);
    await h.run({ actor: { uid: "login-2" } });
    assert.deepEqual(h.steps, [
      "ownership",
      "invite",
      "admission",
      "canonical",
    ]);
    assert.deepEqual(h.ownershipQueries, [
      { loginUids: ["login-2", "player-1"], profileIds: [] },
    ]);
    assert.equal(h.calls[0]!.request.playerId, "player-1");
  });

  test(`${operation} timer rejects missing or unrelated ownership before invite reads`, async () => {
    for (const ownerByUid of [
      { "player-1": "profile-1", "login-2": "profile-2" },
      { "player-1": "profile-1", "login-2": null },
      { "player-1": null, "login-2": "profile-1" },
    ]) {
      const h = timerHarness(operation, { ownerByUid });
      await assert.rejects(h.run({ actor: { uid: "login-2" } }), denied);
      assert.deepEqual(h.steps, ["ownership"]);
      assert.deepEqual(h.calls, []);
    }
  });

  test(`${operation} timer rejects unrelated participants and match series`, async () => {
    for (const invite of [
      null,
      { hostId: "player-1", guestId: "someone-else" },
      { hostId: "player-2", guestId: "someone-else" },
    ]) {
      const h = timerHarness(operation, { invite });
      await assert.rejects(h.run(), denied);
      assert.deepEqual(h.steps, ["invite"]);
      assert.deepEqual(h.calls, []);
    }
    const h = timerHarness(operation);
    await assert.rejects(
      h.run({ input: { ...request, matchId: "unrelated-match" } }),
      denied,
    );
    assert.deepEqual(h.steps, ["invite"]);
    assert.deepEqual(h.calls, []);
  });

  test(`${operation} timer delegates unlisted rematches to canonical state`, async () => {
    const h = timerHarness(operation);
    const input = { ...request, matchId: `${request.inviteId}3` };
    await h.run({ input });
    assert.deepEqual(h.steps, ["invite", "admission", "canonical"]);
    assert.equal(h.calls[0]!.request, input);
    if (operation === "claim")
      assert.deepEqual(
        h.calls[0]!.invite,
        retainedInviteSourceFixture(eventInvite),
      );
  });

  test(`${operation} timer preserves ownership errors before invite validation`, async () => {
    for (const malformed of [false, true]) {
      const h = timerHarness(operation, { invite: null });
      const readOwnership = h.repository.readProfileOwnershipSnapshot;
      h.repository.readProfileOwnershipSnapshot = async (query) => {
        const snapshot = await readOwnership(query);
        if (!malformed) throw new Error("ownership-unavailable");
        return { ...snapshot, loginOwnerByUid: new Map() };
      };
      await assert.rejects(h.run({ actor: { uid: "login-2" } }), {
        status: 503,
        code: "unavailable",
        message: "profile-ownership-unavailable",
      });
      assert.deepEqual(h.steps, ["ownership"]);
      assert.deepEqual(h.calls, []);
    }
  });

  test(`${operation} timer rejects cancellation before linked ownership reads`, async () => {
    const reason = new Error("request-cancelled");
    const controller = new AbortController();
    controller.abort(reason);
    const h = timerHarness(operation);
    await assert.rejects(
      h.run({ actor: { uid: "login-2" }, signal: controller.signal }),
      (error) => error === reason,
    );
    assert.deepEqual(h.steps, []);
    assert.deepEqual(h.calls, []);
  });

  test(`${operation} timer validates the invite before checking cancellation after reads`, async () => {
    const controller = new AbortController();
    const h = timerHarness(operation, {
      invite: null,
      onRead: () => controller.abort(new Error("request-cancelled")),
    });
    await assert.rejects(h.run({ signal: controller.signal }), denied);
    assert.deepEqual(h.steps, ["invite"]);
    assert.deepEqual(h.calls, []);
  });

  test(`${operation} timer observes cancellation before mutation admission`, async () => {
    const reason = new Error("request-cancelled");
    const before = new AbortController();
    before.abort(reason);
    const early = timerHarness(operation);
    await assert.rejects(
      early.run({ signal: before.signal }),
      (error) => error === reason,
    );
    assert.deepEqual(early.steps, []);
    const during = new AbortController();
    const afterRead = timerHarness(operation, {
      onRead: () => during.abort(reason),
    });
    await assert.rejects(
      afterRead.run({ signal: during.signal }),
      (error) => error === reason,
    );
    assert.deepEqual(afterRead.steps, ["invite"]);
    assert.deepEqual(afterRead.calls, []);
  });

  test(`${operation} timer does not dispatch after a rejected admission`, async () => {
    const h = timerHarness(operation);
    const failure = new Error("writes-frozen");
    await assert.rejects(
      h.run({
        assertMutationAllowed: async () => {
          throw failure;
        },
      }),
      (error) => error === failure,
    );
    assert.deepEqual(h.steps, ["invite"]);
    assert.deepEqual(h.calls, []);
  });

  test(`${operation} timer preserves repository and canonical failures`, async () => {
    const readFailure = new Error("invite-unavailable");
    const unreadable = timerHarness(operation, { readFailure });
    await assert.rejects(unreadable.run(), (error) => error === readFailure);
    assert.deepEqual(unreadable.steps, ["invite"]);
    assert.deepEqual(unreadable.calls, []);
    for (const canonicalFailure of [
      new AuthApiFailure(409, "failed-precondition", "game is already over."),
      new Error("match-state-unavailable"),
    ]) {
      const h = timerHarness(operation, { canonicalFailure });
      await assert.rejects(h.run(), (error) => error === canonicalFailure);
      assert.deepEqual(h.steps, ["invite", "admission", "canonical"]);
      assert.equal(h.calls.length, 1);
    }
  });
}

test("timer record parsing rejects malformed and oversized game state", () => {
  for (const value of [
    null,
    [],
    match("black", { fen: " " }),
    match("black", { fen: "x".repeat(MAX_MATCH_FEN_BYTES + 1) }),
    match("black", {
      flatMovesString: "x".repeat(MAX_MATCH_HISTORY_BYTES + 1),
    }),
    { ...match("black"), color: "other" },
  ])
    assert.equal(parseMatchTimerRecord(value), null);
  const { color, fen, flatMovesString, status, timer } = match("black");
  assert.deepEqual(parseMatchTimerRecord(match("black")), {
    color,
    fen,
    flatMovesString,
    status,
    timer,
  });
  assert.deepEqual(
    parseMatchTimerRecord({ color: "white", fen: new Game().toFen() }),
    null,
  );
});

test("raw terminal detection does not depend on valid peer game state", () => {
  assert.equal(
    rawMatchTimerIsTerminal(
      match("black", { status: "surrendered", fen: "invalid" }),
    ),
    true,
  );
  assert.equal(
    rawMatchTimerIsTerminal(match("black", { timer: { state: "finished" } })),
    true,
  );
  assert.equal(rawMatchTimerIsTerminal(match("black")), false);
  assert.equal(rawMatchTimerIsTerminal(null), false);
});

test("event progress plans retain deterministic timer identities", async () => {
  assert.equal(
    (
      await buildEventProgressPlan({
        eventId: "event-1",
        sourceKey: "timer:match-1:match-1",
        reason: "timer-claimed",
      })
    ).outboxId,
    "ep_63b21a5345d223c4862730817dae4ae1899564b989fb8f057490ae277c5d5a16",
  );
  assert.equal(
    (
      await buildEventProgressPlan({
        eventId: "event-1",
        sourceKey: "timer:match-1:match-2",
        reason: "timer-claimed",
      })
    ).workflowId,
    "data1_event-progress-36ff8d469c3914ad9bab1a9ce4111ce21f4c9e48b578dd149de0dc4f32bbb763",
  );
});

function ownershipSnapshot(
  query: ProfileOwnershipQuery,
  ownerByUid: Readonly<Record<string, string | null>>,
): ProfileOwnershipSnapshot {
  const loginOwnerByUid = new Map(
    query.loginUids.map((uid) => {
      const profileId = ownerByUid[uid] || null;
      return [uid, profileId ? { profileId, revision: 1 } : null] as const;
    }),
  );
  const profileIds = new Set(
    [...loginOwnerByUid.values()].flatMap((owner) =>
      owner ? [owner.profileId] : [],
    ),
  );
  return {
    canonicalProfileIdByProfileId: new Map(),
    loginOwnerByUid,
    loginUidsByProfileId: new Map(
      [...profileIds].map((profileId) => [
        profileId,
        Object.entries(ownerByUid)
          .filter(([, value]) => value === profileId)
          .map(([uid]) => uid)
          .sort(),
      ]),
    ),
    profileById: new Map(
      [...profileIds].map((profileId) => [
        profileId,
        {
          profile: {
            aura: "none" as const,
            emoji: 0,
            eth: "",
            profileId,
            rating: 1500,
            sol: "",
            username: "",
          },
          revision: 1,
        },
      ]),
    ),
  };
}

function match(
  color: "white" | "black",
  overrides: Partial<MatchTimerRecord> = {},
): MatchDocument {
  return {
    ...matchDocumentFixture({ color, fen: new Game().toFen() }),
    ...overrides,
  };
}

test("orders move histories for both player colors", () => {
  assert.deepEqual(
    buildOrderedMoveHistory(
      match("white", { flatMovesString: "w1-w2" }),
      match("black", { flatMovesString: "b1-b2" }),
    ),
    { white: ["w1", "w2"], black: ["b1", "b2"] },
  );
  assert.deepEqual(
    buildOrderedMoveHistory(
      match("black", { flatMovesString: "b1-b2" }),
      match("white", { flatMovesString: "w1-w2" }),
    ),
    { white: ["w1", "w2"], black: ["b1", "b2"] },
  );
});

test("selects and verifies the later mons-rules state", () => {
  const initial = new Game();
  const later = new Game();
  const suggestion = later.suggestMove("fast");
  assert.ok(suggestion);
  assert.equal(later.play(suggestion.inputs).kind, "complete");
  const state = resolveMatchTimerGame(
    match("black", { fen: initial.toFen() }),
    match("white", {
      fen: later.toFen(),
      flatMovesString: suggestion.inputFen,
    }),
  );
  assert.equal(state.activeColor, "white");
  assert.equal(state.historyValid, true);
  assert.equal(state.winner, undefined);

  assert.throws(
    () =>
      resolveMatchTimerGame(match("black", { fen: "invalid" }), match("white")),
    (error: unknown) =>
      error instanceof AuthApiFailure && error.code === "failed-precondition",
  );
});

test("legacy timer verification follows a takeback past the joining player's saved board", () => {
  const game = new Game();
  const move = "l10,5;l9,4";
  assert.equal(game.playFen(move).kind, "complete");
  const joined = match("black", { fen: game.toFen() });
  assert.equal(game.takeback().kind, "complete");
  const actor = match("white", {
    fen: game.toFen(),
    flatMovesString: move + "-z",
  });
  for (const [a, b] of [
    [actor, joined],
    [joined, actor],
  ] as const)
    assert.deepEqual(resolveMatchTimerGame(a, b), {
      activeColor: "white",
      historyValid: true,
      turnNumber: 1,
      winner: undefined,
    });
  assert.equal(
    resolveMatchTimerGame({ ...actor, flatMovesString: move + "-z-z" }, joined)
      .historyValid,
    false,
  );
  assert.equal(game.playFen("l10,3;l9,2").kind, "complete");
  const unrelated = { ...joined, fen: game.toFen() };
  assert.equal(resolveMatchTimerGame(unrelated, actor).historyValid, false);
  assert.equal(resolveMatchTimerGame(actor, unrelated).historyValid, false);
  assert.throws(
    () =>
      resolveMatchTimerGame(actor, {
        ...joined,
        fen: new Game({ variant: "SwappedManaRows" }).toFen(),
      }),
    /game state/,
  );
});

test("rejects excessive move-history entries before splitting", () => {
  assert.throws(
    () =>
      buildOrderedMoveHistory(
        match("white", {
          flatMovesString: `${"x-".repeat(MAX_MATCH_HISTORY_ENTRIES)}x`,
        }),
        match("black"),
      ),
    (error: unknown) =>
      error instanceof AuthApiFailure && error.code === "failed-precondition",
  );
});
